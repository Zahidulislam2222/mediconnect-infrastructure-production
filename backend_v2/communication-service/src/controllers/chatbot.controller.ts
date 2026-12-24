/**
 * AI assistant over HTTP: sign-in, region and the real dependencies around one assistant turn
 * (services/assistant-turn.ts holds the pipeline and its rules).
 *
 * Privacy: messages are scrubbed of recognisable personal details before retrieval, models and logs; the first message
 * and the website say that this is an AI and not a medical professional.
 */
import { Request, Response, NextFunction } from 'express';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from '../../../shared/aws-config';
import { getRedisClient, isRedisConnected } from '../../../shared/redis';
import { writeAuditLog } from '../../../shared/audit';
import { safeError } from '../../../shared/logger';
import { publishEvent } from '../../../shared/event-bus';
import { publishMetric } from '../../../shared/metrics';
import { resolveAuthRegion } from '../../../shared/region-context';
import { getAssistantSettings, setting } from '../../../shared/settings';
import { createAssistantStore } from '../services/assistant-store';
import { planOf } from '../services/daily-allowance';
import { AssistantDependencies, runAssistantTurn } from '../services/assistant-turn';
import { assistantCopy } from '../utils/assistant-content';
import { languageOf, withEmergencyLine } from '../middleware/emergency.middleware';
import { modelRouter } from '../utils/model-router';

const LIGHTRAG_URL = setting("LIGHTRAG_URL");
const TABLE_CHAT_SESSIONS = setting("TABLE_CHAT_SESSIONS");

const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

/** The signed-in user's region; the request header only when the token has none. Never throws: an emergency must be answered. */
const getRegion = (req: Request): 'US' | 'EU' => {
    try { return resolveAuthRegion((req as any).user?.region); } catch { /* no verified region */ }
    const raw = req.headers['x-user-region'];
    return /^eu/i.test(String(Array.isArray(raw) ? raw[0] : raw ?? '').trim()) ? 'EU' : 'US';
};

/** The signed-in user's id. Without one the request is answered 401 here and the caller must stop. */
function signedInUser(req: Request, res: Response): string | undefined {
    const user = (req as any).user;
    const id = user?.sub || user?.id;
    if (!id) res.status(401).json({ error: 'Unauthorized' });
    return id;
}

// ─── Optional answer cache (the Redis of the rate limiter) ──────────────

/** Longest wait for the cache; a fixed limit, a person waits for it. */
const CACHE_WAIT_MS = 500;
async function fromCache<T>(use: (client: NonNullable<ReturnType<typeof getRedisClient>>) => Promise<T>): Promise<T | null> {
    const client = isRedisConnected() ? getRedisClient() : null;
    if (!client) return null;
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([use(client), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), CACHE_WAIT_MS); })]); }
    catch { return null; }
    finally { clearTimeout(timer); }
}

/** Without Redis every question is answered afresh. */
export const cache: AssistantDependencies['cache'] = {
    get: key => fromCache(client => client.get(`chatbot:${key}`)),
    set: async (key, value, ttlSeconds) => { await fromCache(client => client.set(`chatbot:${key}`, value, 'EX', ttlSeconds)); },
};

/** Optional retrieval service. It returns '' when it has nothing or cannot be reached; the approved entries still answer. */
async function queryLightRAG(question: string, mode: 'naive' | 'mix', timeoutMs: number): Promise<string> {
    try {
        const response = await fetch(`${LIGHTRAG_URL}/query`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Source passages only: without this the service returns an answer written by its own model.
            body: JSON.stringify({ query: question, mode, only_need_context: true }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
            safeError(`LightRAG query failed: HTTP ${response.status}`);
            return '';
        }
        const data: any = await response.json();
        const text = data?.response || data?.result;
        return typeof text === 'string' ? text : '';
    } catch (err: any) {
        safeError(`LightRAG unavailable: ${err.message}`);
        return '';
    }
}

const dependencies = (region: 'US' | 'EU'): AssistantDependencies => ({
    settings: getAssistantSettings,
    store: settings => createAssistantStore(region, settings),
    retrieve: queryLightRAG,
    models: modelRouter,
    cache,
    audit: async (patientId, action, details) => {
        try { await writeAuditLog(patientId, patientId, action, details, { region }); } catch (err: any) { safeError(`Assistant audit write failed: ${err?.message}`); }
    },
    event: (type, payload) => { publishEvent(type, payload, region).catch(() => {}); },
    metric: (name, value, unit, dimensions) => { publishMetric(name, value, unit, dimensions, region).catch(() => {}); },
});

/** POST /chatbot/message: { message: string | null, sessionId? } */
export const sendMessage = catchAsync(async (req: Request, res: Response) => {
    const patientId = signedInUser(req, res);
    if (!patientId) return;
    const region = getRegion(req);
    const { message, sessionId } = req.body ?? {};
    try {
        const { status, body } = await runAssistantTurn(
            { patientId, region, message, sessionId: typeof sessionId === 'string' && sessionId ? sessionId : undefined, isDoctor: (req as any).user?.isDoctor === true }, dependencies(region));
        return res.status(status).json(body);
    } catch (err: any) {
        safeError(`Assistant turn failed: ${err?.message}`);
        return res.status(503).json({ error: 'ASSISTANT_UNAVAILABLE', message: withEmergencyLine(req, assistantCopy.errors[languageOf(req)].unavailable) });
    }
});

/** GET /chatbot/history/:sessionId: the caller's own messages of a session. */
export const getHistory = catchAsync(async (req: Request, res: Response) => {
    const patientId = signedInUser(req, res);
    if (!patientId) return;
    const db = getRegionalClient(getRegion(req));
    const result = await db.send(new QueryCommand({
        TableName: TABLE_CHAT_SESSIONS,
        KeyConditionExpression: 'sessionId = :sid',
        FilterExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':sid': req.params.sessionId, ':pid': patientId },
        ScanIndexForward: true,
    }));
    res.json({ messages: result.Items || [] });
});

/** GET /chatbot/usage: today's use against the limits of the caller's plan. */
export const getUsage = catchAsync(async (req: Request, res: Response) => {
    const patientId = signedInUser(req, res);
    if (!patientId) return;
    const settings = getAssistantSettings();
    const store = createAssistantStore(getRegion(req), settings);
    const tier = await planOf(store, settings, { sub: patientId, isDoctor: (req as any).user?.isDoctor === true });
    const limits = settings.limits[tier] ?? settings.limits.public;
    const usage = await store.usage(patientId, new Date().toISOString().split('T')[0]);
    res.json({
        tier,
        messagesUsed: usage?.messagesUsed || 0,
        messagesLimit: limits.messages,
        tokensUsed: usage?.tokensUsed || 0,
        tokensLimit: limits.tokens,
        remaining: Math.max(0, limits.messages - (usage?.messagesUsed || 0)),
    });
});
