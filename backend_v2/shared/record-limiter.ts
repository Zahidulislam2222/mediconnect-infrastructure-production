import { createHash } from 'node:crypto';
import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createRateLimitStore } from './rate-limit-store';

/** Requests for records per minute and signed-in person. One page takes up to five, so this leaves room for normal work. */
export const RECORD_REQUESTS_PER_MINUTE = 60;

/**
 * This limit runs before the sign-in is checked, so it counts per presented token: people behind one address (a clinic) do
 * not share it, and nobody can use up someone else's, as with a user id that anybody could write into a false token. Only
 * the token's signed content counts, read the way the sign-in reads it, so a word after the token or another spelling of
 * its signature is not a new person. A request without a token counts for its address; false tokens are refused by the
 * sign-in check and the general limit.
 */
const perSignIn = (req: Request): string => {
    const content = req.headers.authorization?.split(' ')[1]?.split('.')[1];
    return content ? `token:${createHash('sha256').update(content).digest('hex')}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;
};

export const createSignInLimiter = (name: string, message: string, windowMs: number, limit: number) => rateLimit({
    windowMs,
    limit,
    keyGenerator: perSignIn,
    message: { error: message },
    standardHeaders: true,
    legacyHeaders: false,
    store: createRateLimitStore(name),
});

export const createRecordLimiter = (name: string, message: string) => createSignInLimiter(name, message, 60_000, RECORD_REQUESTS_PER_MINUTE);

/** Face and document checks are paid per call, and few people need more than two tries. */
export const PAID_CHECKS_PER_HOUR = 10;

/** For the routes that start such a check. Must run after the sign-in check: it counts per account. */
export const createPaidCheckLimiter = (name: string) => rateLimit({
    windowMs: 60 * 60_000,
    limit: PAID_CHECKS_PER_HOUR,
    keyGenerator: (req: Request) => {
        const { sub, id } = (req as { user?: { sub?: string; id?: string } }).user ?? {};
        return `account:${sub ?? id ?? ipKeyGenerator(req.ip ?? '')}`;
    },
    message: { error: 'You have tried this too often. Please try again in an hour.' },
    standardHeaders: true,
    legacyHeaders: false,
    store: createRateLimitStore(name),
});
