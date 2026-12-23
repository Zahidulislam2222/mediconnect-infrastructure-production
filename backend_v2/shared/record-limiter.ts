import { createHash } from 'node:crypto';
import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createRateLimitStore } from './rate-limit-store';

/** Requests for records per minute and signed-in person. One page takes up to five, so this leaves room for normal work. */
export const RECORD_REQUESTS_PER_MINUTE = 60;

/**
 * This limit runs before the sign-in is checked, so it counts per presented token: people behind one address (a clinic) do
 * not share it, and nobody can use up someone else's, as with a user id that anybody could write into a false token. A
 * request without a token counts for its address; false tokens are refused by the sign-in check and the general limit.
 */
const perSignIn = (req: Request): string => {
    const header = req.headers.authorization;
    return header ? `token:${createHash('sha256').update(header).digest('hex')}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;
};

export const createRecordLimiter = (name: string, message: string) => rateLimit({
    windowMs: 60_000,
    limit: RECORD_REQUESTS_PER_MINUTE,
    keyGenerator: perSignIn,
    message: { error: message },
    standardHeaders: true,
    legacyHeaders: false,
    store: createRateLimitStore(name),
});
