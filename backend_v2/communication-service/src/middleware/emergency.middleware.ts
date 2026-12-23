/**
 * Where to turn in an emergency, on every answer of the assistant and the symptom checker. The controllers put the line in
 * the texts they write; carryEmergencyLine covers what comes from elsewhere on the way (sign-in, identity check, request
 * limits, form checks, faults), so no refusal leaves a person without it. Both read the language from the message itself.
 */
import express, { ErrorRequestHandler, NextFunction, Request, Response, Router } from 'express';
import { randomUUID } from 'crypto';
import { writeAuditLog } from '../../../shared/audit';
import { safeError } from '../../../shared/logger';
import { assistantCopy, guessLanguage } from '../utils/assistant-content';
import { EmergencyMatch, detectEmergency, emergencyGuidance, emergencyLine } from '../utils/emergency';
import { authMiddleware } from './auth.middleware';

/** The two routes a person may describe an emergency to. */
const EMERGENCY_ROUTES = ['/chatbot/message', '/ai/symptoms'];

const typedText = (req: Request): string => [req.body?.message, req.body?.text].find((value): value is string => typeof value === 'string') ?? '';
export const emergencyRegion = (req: Request): 'US' | 'EU' => /^eu/i.test(String((req as any).user?.region ?? req.headers['x-user-region'] ?? '').trim()) ? 'EU' : 'US';
export const languageOf = (req: Request) => guessLanguage(typedText(req));

export const withEmergencyLine = (req: Request, text: string): string => {
    const line = emergencyLine(emergencyRegion(req), languageOf(req));
    return text.includes(line) ? text : `${text}\n\n${line}`;
};

/** Texts for refusals that carry none of their own; `error` stays as the machine-readable part. */
function refusalText(req: Request, status: number, error: unknown): string {
    const { errors, symptoms } = assistantCopy, language = languageOf(req);
    if (status === 403) return errors[language].identity;
    if (status === 429) return errors[language].tooMany;
    if (status < 500 && typeof error === 'string' && error.includes(' ')) return error;
    if (status >= 500) return req.body?.text !== undefined ? symptoms[language].unavailable : errors[language].unavailable;
    return errors[language].invalid;
}

/** Must run after the body is parsed and before anything on these routes can answer. */
function carryEmergencyLine(req: Request, res: Response, next: NextFunction) {
    const send = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode < 400 || !body || typeof body !== 'object') return send(body);
        const { error } = body;
        return send({
            ...body,
            // Clients that show `error` get the line too when it is a sentence rather than a code.
            ...(typeof error === 'string' && error.includes(' ') ? { error: withEmergencyLine(req, error) } : {}),
            message: withEmergencyLine(req, typeof body.message === 'string' && body.message ? body.message : refusalText(req, res.statusCode, error)),
        });
    };
    next();
}

/** The fixed guidance in the normal answer shape of the symptom checker, so every client shows it. */
export const symptomEmergencyBody = (req: Request, emergency: EmergencyMatch) =>
    ({ success: true, status: 'available', intent: 'emergency', analysis: { risk: 'Critical', reason: emergencyGuidance(emergencyRegion(req), emergency) } });

/** At most this many emergencies of one person in this time are written to the audit log, so repeating one costs nothing. */
const AUDITED = { count: 20, windowMs: 15 * 60 * 1000 };
const audited = new Map<string, { count: number; until: number }>();
function mayAudit(userId: string): boolean {
    const now = Date.now();
    if (audited.size > 10_000) for (const [id, { until }] of audited) if (until < now) audited.delete(id);
    const entry = audited.get(userId);
    if (!entry || entry.until < now) { audited.set(userId, { count: 1, until: now + AUDITED.windowMs }); return true; }
    return ++entry.count <= AUDITED.count;
}

/**
 * C1: answers a signed-in person who describes an emergency before any request limit, identity check, setting or database
 * can delay or refuse it. Nothing here waits for a store: the audit entry is written behind the answer.
 */
function answerEmergency(req: Request, res: Response, next: NextFunction) {
    const emergency = detectEmergency(typedText(req));
    if (!emergency) return next();
    const userId = String((req as any).user.sub), isSymptomCheck = typeof req.body.message !== 'string', region = emergencyRegion(req);
    if (mayAudit(userId)) {
        writeAuditLog(userId, isSymptomCheck ? 'AI_SYSTEM' : userId, isSymptomCheck ? 'SYMPTOM_CHECK' : 'CHATBOT_MESSAGE', 'Intent: emergency, fixed guidance shown', { region, ipAddress: req.ip })
            .catch((err: any) => safeError('[EMERGENCY] Audit write failed', { error: err?.message }));
    }
    return res.json(isSymptomCheck ? symptomEmergencyBody(req, emergency)
        : { sessionId: typeof req.body.sessionId === 'string' && req.body.sessionId ? req.body.sessionId : randomUUID(), message: emergencyGuidance(region, emergency), intent: 'emergency', cached: false, sources: [] });
}

/** A body that is no JSON or far too long: an answer in the usual form instead of the framework's error page. */
const unreadable: ErrorRequestHandler = (err, _req, res, next) =>
    err?.status >= 400 && err.status < 500 ? res.status(err.status).json({ error: 'INVALID_MESSAGE', message: 'This message could not be read.' }) : next(err);

/** For the two routes a person may describe an emergency to, and the picture tool, whose refusals carry the line as well; mount it before every request limit. */
export const emergencyFirst = Router();
emergencyFirst.use([...EMERGENCY_ROUTES, '/ai/imaging'], carryEmergencyLine);
emergencyFirst.post(EMERGENCY_ROUTES, express.json({ limit: '64kb' }), authMiddleware, answerEmergency);
emergencyFirst.use(EMERGENCY_ROUTES, unreadable);
