import { createHash, randomUUID } from 'crypto';
import { requestJurisdiction } from '../../../shared/region-context';
import { Request, Response, NextFunction } from "express";
import {
    ApiGatewayManagementApi,
    PostToConnectionCommand
} from "@aws-sdk/client-apigatewaymanagementapi";
import { PutCommand, QueryCommand, GetCommand, DeleteCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { getRegionalClient } from '../../../shared/aws-config';
import { mapToFHIRCommunication } from "../utils/fhir-mapper";
import { scrubChatText } from "../utils/pii-scrubber";
import { writeAuditLog } from "../../../shared/audit";
import { ACCOUNT_SUSPENDED, isPatientSuspended } from "../../../shared/account-status";
import { safeLog, safeError } from "../../../shared/logger";
import { encryptPHI, decryptPHI, isEncrypted, isPhiCiphertext } from '../../../shared/kms-crypto';
import { TABLE_NAMES, setting } from '../../../shared/settings';

const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

const DB_TABLES = {
    get HISTORY() { return TABLE_NAMES.chatHistory; },
    get CONNECTIONS() { return TABLE_NAMES.chatConnections; },
    get GRAPH() { return setting('TABLE_GRAPH'); },
};

/**
 * T8-54: a history item carries the message twice - text and the FHIR Communication copy
 * (resource.payload[].contentString) - both encrypted at rest. Every copy is answered decrypted. A value that cannot be
 * decrypted is withheld (text null, payload entry dropped), never answered as ciphertext, and the item says so.
 */
async function readableHistoryItem(item: any, region: string) {
    let withheld = false;
    const opened = new Map<string, string | null>(); // both copies normally hold the same ciphertext: decrypt it once
    const readable = async (value: unknown): Promise<unknown> => {
        if (typeof value !== 'string' || !value) return value;
        let plain = opened.get(value);
        if (plain === undefined) {
            plain = await decryptPHI({ text: value }, region).then(fields => fields.text, () => null);
            // Still encrypted (stored under two layers), or a key failure on an encrypted value.
            if (plain === null || isPhiCiphertext(plain) || isEncrypted(plain)) plain = null;
            opened.set(value, plain);
        }
        if (plain === null) withheld = true;
        return plain;
    };

    const answer = { ...item };
    if (item.text !== undefined) answer.text = await readable(item.text);
    if (Array.isArray(item.resource?.payload)) {
        const payload = [];
        for (const entry of item.resource.payload) {
            const contentString = await readable(entry?.contentString);
            if (contentString !== null) payload.push(contentString === undefined ? entry : { ...entry, contentString });
        }
        answer.resource = { ...item.resource, payload };
    }
    if (withheld) {
        safeError("[CHAT] A history message could not be decrypted; withheld", { region });
        answer.textUnavailable = true;
    }
    return answer;
}

const generateConversationId = (userA: string, userB: string): string => {
    const sorted = [userA, userB].sort();
    return `CONV#${sorted[0]}#${sorted[1]}`;
};

// Use only the authenticated regional context.
export const extractRegion = (req: Request): string => requestJurisdiction(req);

// An answer to "anything new?" reaches back this far: a line gets its time before it is written, and a write that is tried
// again can take over ten seconds. It also covers small clock differences between two running copies of this service.
const NEW_LINES_OVERLAP_MS = 30000;
const HISTORY_PAGE = 50;

/**
 * GET /chat/history?recipientId=...            the last 50 messages, as a list
 * GET /chat/history?recipientId=...&since=...  only what was stored since then, as { messages, checkedAt }; the caller sends
 *   checkedAt back the next time and may get a line twice; when there are more than one answer holds, checkedAt continues after
 *   the last line sent. Used beside a video call, which asks every few seconds: an answer
 *   without messages shows nothing of the record, so it is not written to the audit log as a reading of it.
 */
export const getChatHistory = catchAsync(async (req: Request, res: Response) => {
    try {
        const region = extractRegion(req);
        const regionalDb = getRegionalClient(region);
        
        const { recipientId } = req.query;
        const requesterId = (req as any).user?.sub;

        if (!requesterId || !recipientId) return res.status(400).json({ error: "Missing recipientId or authentication." });
        const { since } = req.query;
        const sinceMs = since === undefined ? undefined : Date.parse(String(since));
        if (sinceMs !== undefined && Number.isNaN(sinceMs)) return res.status(400).json({ error: "since must be a date and time." });
        const askedAt = new Date().toISOString();

        const conversationId = generateConversationId(requesterId, String(recipientId));
        // T8-54 fix: the auth middleware sets isDoctor (there is no role field), so doctors used the patient edge and got 403.
        const isDoctor = (req as any).user?.isDoctor === true;
        
        const pk = isDoctor ? `DOCTOR#${requesterId}` : `PATIENT#${requesterId}`;
        const sk = isDoctor ? `PATIENT#${recipientId}` : `DOCTOR#${recipientId}`;

        const relationship = await regionalDb.send(new GetCommand({
            TableName: DB_TABLES.GRAPH,
            Key: { PK: pk, SK: sk }
        }));

        if (!relationship.Item) {
            await writeAuditLog(requesterId, "SYSTEM", "UNAUTHORIZED_HISTORY_ACCESS", "No Care Network Link", { target: recipientId, region, ipAddress: req.ip });
            return res.status(403).json({ error: "Unauthorized to view this conversation." });
        }

        const history = await regionalDb.send(new QueryCommand({
            TableName: DB_TABLES.HISTORY,
            ...(sinceMs === undefined ? { KeyConditionExpression: "conversationId = :cid", ExpressionAttributeValues: { ":cid": conversationId } } : {
                KeyConditionExpression: "conversationId = :cid AND #at > :since", ExpressionAttributeNames: { "#at": "timestamp" }, ConsistentRead: true,
                ExpressionAttributeValues: { ":cid": conversationId, ":since": new Date(sinceMs - NEW_LINES_OVERLAP_MS).toISOString() } }),
            Limit: HISTORY_PAGE,
            ScanIndexForward: sinceMs !== undefined
        }));

        if (sinceMs === undefined || history.Items?.length) {
            await writeAuditLog(requesterId, String(recipientId), "READ_CHAT_HISTORY", "History accessed", { region, ipAddress: req.ip });
        }

        // Decrypt PHI-encrypted message text (migration-safe: plaintext passes through)
        const items = sinceMs === undefined ? (history.Items || []).reverse() : history.Items || [];
        const decryptedItems = await Promise.all(items.map((item: any) => readableHistoryItem(item, region)));

        if (sinceMs === undefined) return res.json(decryptedItems);
        const more = history.LastEvaluatedKey && items.length;
        res.json({ messages: decryptedItems, checkedAt: more ? new Date(Date.parse(items[items.length - 1].timestamp) + NEW_LINES_OVERLAP_MS).toISOString() : askedAt });

    } catch (error: any) {
        safeError("[CHAT] Failed to fetch chat history", { error: error.message });
        res.status(500).json({ error: "Failed to fetch history" });
    }
});

// A write is retried only when the key was taken by another message in the same millisecond, or a concurrent resend held it.
const STORE_ATTEMPTS = 5;

/**
 * T8-56: the record that makes a client message id usable once. The table key is conversationId + timestamp and the
 * timestamp is the server's, so a condition on the message row alone never recognises a resend. This row has a key made
 * only from the sender, the conversation and the id, in its own partition: chat history never returns it, another
 * sender's id cannot collide with it, and it names no participant (a digest, so export and erasure have nothing to find).
 */
const messageIdKey = (senderId: string, conversationId: string, messageId: string) => ({
    conversationId: `MSGID#${createHash('sha256').update(JSON.stringify([senderId, conversationId, messageId])).digest('hex')}`,
    timestamp: 'MSGID',
});

/**
 * Stores a message and, when the client sent an id, its id record in one transaction, both conditional on the live key.
 * Returns the message's timestamp, or the first message's timestamp when this id was already stored.
 */
async function storeMessage(db: any, message: any, clientMessageId?: string): Promise<{ timestamp: string; duplicate: boolean }> {
    const TableName = DB_TABLES.HISTORY;
    const unusedKey = 'attribute_not_exists(conversationId)';
    const idKey = clientMessageId ? messageIdKey(message.senderId, message.conversationId, clientMessageId) : undefined;
    const startedAt = Date.now();
    for (let attempt = 0; ; attempt++) {
        const timestamp = new Date(startedAt + attempt).toISOString();
        try {
            await db.send(new TransactWriteCommand({ TransactItems: [
                { Put: { TableName, Item: { ...message, timestamp }, ConditionExpression: unusedKey } },
                ...(idKey ? [{ Put: { TableName, Item: { ...idKey, messageTimestamp: timestamp }, ConditionExpression: unusedKey } }] : []),
            ] }));
            return { timestamp, duplicate: false };
        } catch (error: any) {
            if (error?.name !== 'TransactionCanceledException') throw error;
            const [messageReason, idReason] = (error.CancellationReasons ?? []).map((reason: any) => reason?.Code);
            if (idKey && idReason === 'ConditionalCheckFailed') {
                const { Item } = await db.send(new GetCommand({ TableName, Key: idKey, ConsistentRead: true }));
                return { timestamp: Item.messageTimestamp, duplicate: true };
            }
            const retryable = [messageReason, idReason].some(code => code === 'ConditionalCheckFailed' || code === 'TransactionConflict');
            if (!retryable || attempt + 1 >= STORE_ATTEMPTS) throw error;
        }
    }
}

/** False only when the stored message is readable and says something else: then the client reused an id. */
async function isSameMessage(db: any, conversationId: string, timestamp: string, text: string, region: string): Promise<boolean> {
    const { Item } = await db.send(new GetCommand({ TableName: DB_TABLES.HISTORY, Key: { conversationId, timestamp }, ConsistentRead: true }));
    if (!Item?.text) return true;
    return decryptPHI({ text: Item.text }, region).then(stored => stored.text === text, () => true);
}

/**
 * T7-26: live push is a courtesy after the message is stored; the recipient also reads it from history. Nothing here may
 * fail the send, including a missing gateway endpoint (no WebSocket gateway is configured today).
 */
async function pushToRecipient(db: any, region: string, recipientId: string, data: object): Promise<void> {
    const isEU = region.toUpperCase() === 'EU' || region === 'eu-central-1';
    const endpoint = isEU ? process.env.AWS_WS_GATEWAY_ENDPOINT_EU : process.env.AWS_WS_GATEWAY_ENDPOINT_US;
    if (!endpoint) return safeLog("[CHAT] Live push is not configured; message stored without push", { region });
    const failed = (error: any) => safeError("[CHAT] Live push failed; the message is stored", { region, reason: error?.name });
    try {
        // One attempt over the database client's HTTP handler, whose timeouts bound how long the sender waits.
        const apigw = new ApiGatewayManagementApi({ endpoint, region: isEU ? 'eu-central-1' : 'us-east-1', maxAttempts: 1,
            ...(db.config?.requestHandler ? { requestHandler: db.config.requestHandler } : {}) });
        const connections = await db.send(new QueryCommand({
            TableName: DB_TABLES.CONNECTIONS,
            IndexName: "UserIdIndex",
            KeyConditionExpression: "userId = :uid",
            ExpressionAttributeValues: { ":uid": recipientId }
        }));
        await Promise.all((connections.Items || []).map(async (conn: any) => {
            try {
                await apigw.send(new PostToConnectionCommand({ ConnectionId: conn.connectionId, Data: JSON.stringify(data) }));
            } catch (error: any) {
                if (error?.name !== 'GoneException' && error?.statusCode !== 410) return failed(error);
                await db.send(new DeleteCommand({ TableName: DB_TABLES.CONNECTIONS, Key: { connectionId: conn.connectionId } }));
            }
        }));
    } catch (error: any) {
        failed(error);
    }
}

export const handleWsEventHttp = catchAsync(async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        if (!user?.sub) return res.status(401).json({ message: "Unauthorized" });
        // HTTP callers cannot supply gateway identity or connection lifecycle events.
        if (req.body.type !== 'message') {
            return res.status(501).json({ code: 'CHAT_ACTION_NOT_IMPLEMENTED' });
        }
        const result = await handleWebSocketEvent({
            routeKey: 'sendMessage', userId: user.sub, userRole: user.isDoctor ? 'doctor' : 'patient',
            region: requestJurisdiction(req),
            body: { recipientId: req.body.recipientId, text: req.body.content, messageId: req.body.messageId },
        });
        res.status(result.statusCode).json(result.body);
    } catch (error: any) {
        safeError("[CHAT] WebSocket event handling failed", { error: error.message });
        res.status(500).json({ error: "Internal Server Error" });
    }
});

export const handleWebSocketEvent = async (event: any) => {
    const { routeKey, connectionId, userId, userRole, body, region } = event;
    const regionalDb = getRegionalClient(region);

    switch (routeKey) {
        case "$connect":
            if (!connectionId) return { statusCode: 200, body: { message: "REST Bridge Active" } };

            try {
                await writeAuditLog(userId, "SYSTEM", "WS_CONNECT", "Secure Session", { region });
            } catch (auditErr) {
                safeError("[CHAT] Audit log failed for WS_CONNECT", auditErr);
            }
            try {
                await regionalDb.send(new PutCommand({
                    TableName: DB_TABLES.CONNECTIONS,
                    Item: { connectionId, userId, ttl: Math.floor(Date.now() / 1000) + 7200 }
                }));
            } catch (connErr) {
                safeError("[CHAT] Failed to write connection record", connErr);
            }
            return { statusCode: 200, body: {} };

        case "sendMessage":{
            const data = body.body || body; 
            const { recipientId, text } = data;

            if (!recipientId || !text) return { statusCode: 400, body: { error: "Missing data" } };

            const conversationId = generateConversationId(userId, recipientId);

            const relations = await Promise.all([
                regionalDb.send(new GetCommand({ TableName: DB_TABLES.GRAPH, Key: { PK: `PATIENT#${userId}`, SK: `DOCTOR#${recipientId}` } })),
                regionalDb.send(new GetCommand({ TableName: DB_TABLES.GRAPH, Key: { PK: `DOCTOR#${userId}`, SK: `PATIENT#${recipientId}` } })),
                regionalDb.send(new GetCommand({ TableName: DB_TABLES.GRAPH, Key: { PK: `PATIENT#${recipientId}`, SK: `DOCTOR#${userId}` } })),
                regionalDb.send(new GetCommand({ TableName: DB_TABLES.GRAPH, Key: { PK: `DOCTOR#${recipientId}`, SK: `PATIENT#${userId}` } }))
            ]);

            if (!relations.some(r => !!r.Item)) {
                await writeAuditLog(userId, "SYSTEM", "UNAUTHORIZED_MESSAGE", "Blocked: No Graph Link", { region });
                return { statusCode: 403, body: { error: "Blocked: No established care relationship." } };
            }

            if (userRole !== 'doctor') {
                const sender = await regionalDb.send(new GetCommand({ TableName: setting("TABLE_PATIENTS"), Key: { patientId: userId },
                    ProjectionExpression: "#status", ExpressionAttributeNames: { "#status": "status" } }));
                if (isPatientSuspended(sender.Item)) return { statusCode: 403, body: ACCOUNT_SUSPENDED };
            }

            const senderType = userRole === 'doctor' ? "Practitioner" : "Patient";
            const recipientType = userRole === 'doctor' ? "Patient" : "Practitioner";

            const fhirResource = mapToFHIRCommunication(userId, senderType, recipientId, recipientType, text);

            // Encrypt message text as PHI before storage
            const scrubbedText = scrubChatText(text);
            let encryptedText: string;
            try {
                const encrypted = await encryptPHI({ text: scrubbedText }, region);
                encryptedText = encrypted.text;
            } catch {
                return { statusCode: 503, body: { code: 'PHI_ENCRYPTION_UNAVAILABLE' } };
            }

            // T8-56: with a client message id a resend is answered with the first message instead of stored again.
            const messageId = data.messageId || randomUUID();
            const { timestamp, duplicate } = await storeMessage(regionalDb, {
                conversationId, senderId: userId, recipientId,
                text: encryptedText, resource: { ...fhirResource, payload: [{ contentString: encryptedText }] }, isRead: false,
                messageId
            }, data.messageId);
            if (duplicate) {
                if (!await isSameMessage(regionalDb, conversationId, timestamp, scrubbedText, region)) {
                    return { statusCode: 409, body: { code: 'MESSAGE_ID_REUSED', error: "This message id was already used for a different message." } };
                }
                return { statusCode: 200, body: { status: "Already sent", conversationId, messageId, timestamp, deduplicated: true } };
            }

            // Audit log for message creation
            writeAuditLog(userId, recipientId, "CREATE_MESSAGE", "Chat message sent", { region }).catch(() => {});

            await pushToRecipient(regionalDb, region, recipientId, { type: "message", senderId: userId, text: scrubbedText, conversationId, timestamp, messageId });
            return { statusCode: 200, body: { status: "Sent", conversationId, messageId, timestamp } };
}

        case "$disconnect":
            await regionalDb.send(new DeleteCommand({ TableName: DB_TABLES.CONNECTIONS, Key: { connectionId } }));
            try {
                await writeAuditLog(userId || "unknown", "SYSTEM", "WS_DISCONNECT", `WebSocket disconnected: ${connectionId}`, { region, connectionId });
            } catch { /* Non-blocking audit */ }
            return { statusCode: 200, body: {} };

        default:
            return { statusCode: 400, body: { error: "Unknown Route" } };
    }
};
