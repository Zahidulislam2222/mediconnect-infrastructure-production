/** Storage of the AI assistant: today's usage, the plan its limits follow, and the conversation. Injected into the turn. */
import { randomInt } from 'crypto';
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from '../../../shared/aws-config';
import { safeError } from '../../../shared/logger';
import { AssistantSettings, setting } from '../../../shared/settings';
import { subscriptionsTable } from '../../../shared/subscription';

const TABLE_CHAT_SESSIONS = setting("TABLE_CHAT_SESSIONS");
const TABLE_CHATBOT_USAGE = setting("TABLE_CHATBOT_USAGE");
const DAY_SECONDS = 24 * 60 * 60;

export interface PlanLimits { messages: number; tokens: number }
export interface Usage { messagesUsed?: number; tokensUsed?: number; unansweredCalls?: number }
export interface HistoryMessage { role: string; content: string }
/** `question` is scrubbed by the caller: what a person typed is never stored as typed. Without `answer` the person saw a fixed text. */
export interface StoredTurn { sessionId: string; patientId: string; startedAt: number; question: string; answer?: string; intent: string; cached: boolean }

export interface AssistantStore {
    /** The patient's effective plan id; anything unknown or unreadable is "free". */
    plan(patientId: string): Promise<string>;
    usage(patientId: string, date: string): Promise<Usage | undefined>;
    /** Claims one message and `tokens` in one step; the new message count, or which limit refused it. Throws when the store fails. */
    claim(patientId: string, date: string, limits: PlanLimits, tokens: number): Promise<number | 'messages' | 'tokens' | 'unanswered'>;
    /** Replaces a claim with what the turn used; { messages: 0, tokens: 0 } gives it back. `unanswered`: model calls nobody answered. Best effort. */
    settle(patientId: string, date: string, reserved: number, used: { messages: 0 | 1; tokens: number; unanswered?: number }): Promise<void>;
    /** The latest messages of this patient's own session, oldest first. */
    history(sessionId: string, patientId: string, limit: number): Promise<HistoryMessage[]>;
    saveTurn(turn: StoredTurn): Promise<void>;
}

/**
 * C5: the row key of a turn comes from its start time, not from a daily counter that starts again at midnight, so a
 * conversation continued on another day never overwrites earlier messages. The last three digits keep turns of the same
 * millisecond apart (even = question, odd = answer); the write is conditional and picks new digits on a collision.
 * Rows written before this change have small indexes and still sort first.
 */
export const turnIndex = (startedAt: number): number => startedAt * 1000 + randomInt(0, 500) * 2;
const SAVE_ATTEMPTS = 4;

export function createAssistantStore(region: string, settings: Pick<AssistantSettings, 'limits' | 'sessionTtlDays' | 'usageTtlDays' | 'maxUnansweredCalls'>): AssistantStore {
    const db = getRegionalClient(region);
    return {
        async plan(patientId) {
            try {
                const { Item } = await db.send(new GetCommand({
                    TableName: subscriptionsTable(), Key: { patientId },
                    ProjectionExpression: 'planId, #status, disputeFrozen', ExpressionAttributeNames: { '#status': 'status' },
                }));
                const effective = Item?.status === 'active' && !Item.disputeFrozen && typeof Item.planId === 'string' && Object.hasOwn(settings.limits, Item.planId);
                return effective ? Item!.planId : 'free';
            } catch (err: any) {
                safeError(`Assistant plan lookup failed, free limits apply: ${err?.name}`);
                return 'free';
            }
        },

        async usage(patientId, date) {
            const { Item } = await db.send(new GetCommand({ TableName: TABLE_CHATBOT_USAGE, Key: { patientId, date } }));
            return Item;
        },

        // T8-58: one conditional write, so parallel requests cannot pass either limit on the same reading.
        async claim(patientId, date, limits, tokens) {
            const Key = { patientId, date };
            try {
                const result = await db.send(new UpdateCommand({
                    TableName: TABLE_CHATBOT_USAGE,
                    Key,
                    UpdateExpression: 'SET messagesUsed = if_not_exists(messagesUsed, :zero) + :one, tokensUsed = if_not_exists(tokensUsed, :zero) + :tokens, #ttl = if_not_exists(#ttl, :ttl)',
                    ConditionExpression: '(attribute_not_exists(messagesUsed) OR messagesUsed < :maxMessages) AND (attribute_not_exists(tokensUsed) OR tokensUsed <= :tokenCeiling) AND (attribute_not_exists(unansweredCalls) OR unansweredCalls < :maxUnanswered)',
                    ExpressionAttributeNames: { '#ttl': 'ttl' },
                    ExpressionAttributeValues: {
                        ':zero': 0, ':one': 1, ':tokens': tokens, ':maxMessages': limits.messages, ':tokenCeiling': limits.tokens - tokens, ':maxUnanswered': settings.maxUnansweredCalls,
                        ':ttl': Math.floor(Date.now() / 1000) + settings.usageTtlDays * DAY_SECONDS,
                    },
                    ReturnValues: 'UPDATED_NEW',
                }));
                return Number(result?.Attributes?.messagesUsed ?? limits.messages);
            } catch (err: any) {
                if (err?.name !== 'ConditionalCheckFailedException') throw err;
                const { Item } = await db.send(new GetCommand({ TableName: TABLE_CHATBOT_USAGE, Key, ConsistentRead: true }));
                return (Item?.unansweredCalls ?? 0) >= settings.maxUnansweredCalls ? 'unanswered' : (Item?.messagesUsed ?? 0) >= limits.messages ? 'messages' : 'tokens';
            }
        },

        // The condition keeps the counts from going below zero and does not recreate a row erased meanwhile.
        async settle(patientId, date, reserved, used) {
            try {
                await db.send(new UpdateCommand({
                    TableName: TABLE_CHATBOT_USAGE,
                    Key: { patientId, date },
                    UpdateExpression: 'SET messagesUsed = messagesUsed - :unusedMessages, tokensUsed = tokensUsed + :tokenChange, unansweredCalls = if_not_exists(unansweredCalls, :zero) + :unanswered',
                    ConditionExpression: 'messagesUsed >= :one AND tokensUsed >= :reserved',
                    ExpressionAttributeValues: { ':unusedMessages': 1 - used.messages, ':tokenChange': used.tokens - reserved, ':one': 1, ':reserved': reserved, ':zero': 0, ':unanswered': used.unanswered ?? 0 },
                }));
            } catch (err: any) {
                if (err?.name !== 'ConditionalCheckFailedException') safeError(`Usage settlement failed: ${err.message}`);
            }
        },

        async history(sessionId, patientId, limit) {
            const { Items } = await db.send(new QueryCommand({
                TableName: TABLE_CHAT_SESSIONS,
                KeyConditionExpression: 'sessionId = :sid',
                // The session id comes from the request: never put another person's conversation into this prompt.
                FilterExpression: 'patientId = :pid',
                ExpressionAttributeValues: { ':sid': sessionId, ':pid': patientId },
                // Newest first, or a long conversation would only ever show the model its beginning.
                ScanIndexForward: false,
                Limit: limit,
            }));
            // Rows from before 2026-12-23 hold the typed text in `content` and a scrubbed copy.
            return (Items ?? []).map((item: any) => ({ role: item.role, content: item.scrubbedContent || item.content })).reverse();
        },

        async saveTurn(turn) {
            const shared = { sessionId: turn.sessionId, patientId: turn.patientId, createdAt: new Date(turn.startedAt).toISOString(),
                ttl: Math.floor(Date.now() / 1000) + settings.sessionTtlDays * DAY_SECONDS };
            try {
                for (let attempt = 1; ; attempt++) {
                    const messageIndex = turnIndex(turn.startedAt);
                    const put = (Item: Record<string, unknown>) => ({ Put: { TableName: TABLE_CHAT_SESSIONS, Item, ConditionExpression: 'attribute_not_exists(sessionId)' } });
                    try {
                        // Both rows or none, and never over an existing row, whoever it belongs to.
                        await db.send(new TransactWriteCommand({ TransactItems: [
                            put({ ...shared, messageIndex, role: 'user', content: turn.question }),
                            ...(turn.answer === undefined ? [] : [put({ ...shared, messageIndex: messageIndex + 1, role: 'assistant', content: turn.answer, intent: turn.intent, cached: turn.cached })]),
                        ] }));
                        return;
                    } catch (err: any) {
                        if (err?.name !== 'TransactionCanceledException' || attempt >= SAVE_ATTEMPTS) throw err;
                    }
                }
            } catch (err: any) {
                safeError(`Chat save failed: ${err?.name}`);
            }
        },
    };
}
