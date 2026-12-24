/**
 * At most five chat messages a minute per person, like the other AI routes. The daily allowance does not count answers that
 * needed no model (a cached answer, a greeting, a refusal), so this is what keeps anyone from repeating them without end.
 * Emergencies are answered before it (emergencyFirst).
 */
import rateLimit from 'express-rate-limit';
import { createRateLimitStore } from '../../../shared/rate-limit-store';

const MINUTE_MS = 60_000;
const MESSAGES_PER_MINUTE = 5;

/** Mount behind authMiddleware: people are counted by their account, never by a shared address. */
export const chatLimiter = rateLimit({
    windowMs: MINUTE_MS, max: MESSAGES_PER_MINUTE, standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req: any) => `chat:${req.user.sub}`,
    message: { error: 'TOO_MANY_REQUESTS' },
    store: createRateLimitStore('comm:chat'),
});
