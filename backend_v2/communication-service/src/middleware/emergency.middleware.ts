/**
 * Where to turn in an emergency, on every answer of the assistant and the symptom checker. The controllers put the line in
 * the texts they write; carryEmergencyLine covers what comes from elsewhere on the way (sign-in, identity check, request
 * limits, form checks, faults), so no refusal leaves a person without it. Both read the language from the message itself.
 */
import express, { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { safeLog } from '../../../shared/logger';
import { assistantCopy, guessLanguage } from '../utils/assistant-content';
import { EmergencyMatch, detectEmergency, emergencyGuidance, emergencyLine } from '../utils/emergency';
import { authMiddleware } from './auth.middleware';

/** The two routes a person may describe an emergency to. */
export const EMERGENCY_ROUTES = ['/chatbot/message', '/ai/symptoms'];
const isEmergencyRoute = (req: Request) => req.method === 'POST' && EMERGENCY_ROUTES.includes(req.path.toLowerCase().replace(/\/+$/, ''));

const typedText = (req: Request): string => [req.body?.message, req.body?.text].find((value): value is string => typeof value === 'string') ?? '';
const regionOf = (req: Request): 'US' | 'EU' => /^eu/i.test(String((req as any).user?.region ?? req.headers['x-user-region'] ?? '').trim()) ? 'EU' : 'US';
export const languageOf = (req: Request) => guessLanguage(typedText(req));

export const withEmergencyLine = (req: Request, text: string): string => {
    const line = emergencyLine(regionOf(req), languageOf(req));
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
export function carryEmergencyLine(req: Request, res: Response, next: NextFunction) {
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
    ({ success: true, status: 'available', intent: 'emergency', analysis: { risk: 'Critical', reason: emergencyGuidance(regionOf(req), emergency) } });

const smallJson = express.json({ limit: '64kb' });
/**
 * The answer once an address used up its requests. People behind one clinic share an address, so a signed-in person who
 * describes an emergency still gets the guidance; it needs no database, model or audit write, so repeating it costs nothing.
 */
export function overLimit(req: Request, res: Response, _next: NextFunction, options: { statusCode: number; message: unknown }) {
    const refuse = () => res.status(options.statusCode).json(options.message);
    if (!isEmergencyRoute(req)) return refuse();
    // The limit runs before the body is read; a body that cannot be read is simply refused.
    smallJson(req, res, () => carryEmergencyLine(req, res, () => { void authMiddleware(req, res, () => {
        const emergency = detectEmergency(typedText(req));
        if (!emergency) return refuse();
        safeLog('[RATE] Emergency guidance shown over the request limit');
        return res.json('text' in req.body && !('message' in req.body) ? symptomEmergencyBody(req, emergency)
            : { sessionId: typeof req.body.sessionId === 'string' && req.body.sessionId ? req.body.sessionId : randomUUID(), message: emergencyGuidance(regionOf(req), emergency), intent: 'emergency', cached: false, sources: [] });
    }); }));
}
