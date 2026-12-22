import type { Request } from 'express';
import rateLimit, { ipKeyGenerator, type Store } from 'express-rate-limit';
import { getBookingRateLimitSettings } from '../../../shared/settings';
import { RATE_LIMIT_COPY } from '../content/booking';

/** The limits are configured per minute (BOOKING_*_RATE_LIMIT_PER_MINUTE), so the counting window is one minute. */
const WINDOW_MS = 60 * 1000;

/**
 * Rate-limit key of a request that passed authMiddleware: the signed-in account. Accounts that share an address
 * (a clinic or hospital network behind one NAT) are limited independently (T8-85). The address is only a fallback for
 * a request that reached the limiter without an account, which the route order is meant to prevent.
 */
export function accountRateLimitKey(prefix: string) {
    return (req: Request): string => {
        const user = (req as { user?: { id?: string; sub?: string } }).user;
        const account = user?.id || user?.sub;
        return account ? `${prefix}:${account}` : `${prefix}:ip:${ipKeyGenerator(req.ip ?? '')}`;
    };
}

/** Transactional booking requests per account per minute; the limit is read from configuration on each request. */
export function createTransactionalLimiter(store?: Store) {
    return rateLimit({
        windowMs: WINDOW_MS,
        limit: () => getBookingRateLimitSettings().perMinute,
        keyGenerator: accountRateLimitKey('txn'),
        message: { error: RATE_LIMIT_COPY.transactional },
        standardHeaders: true,
        legacyHeaders: false,
        store,
    });
}

/** New bookings per account per minute: each one authorises a card, so it has its own lower limit (card testing). */
export function createBookingLimiter(store?: Store) {
    return rateLimit({
        windowMs: WINDOW_MS,
        limit: () => getBookingRateLimitSettings().createPerMinute,
        keyGenerator: accountRateLimitKey('book'),
        message: () => ({ error: RATE_LIMIT_COPY.booking(getBookingRateLimitSettings().createPerMinute) }),
        standardHeaders: true,
        legacyHeaders: false,
        store,
    });
}

/**
 * Payment attempts (card testing) per account per minute. Stacks with the transactional limiter; the stricter wins.
 * Covers /billing/pay and the subscription create and plan-change requests.
 */
export function createPaymentLimiter(store?: Store) {
    return rateLimit({
        windowMs: WINDOW_MS,
        limit: () => getBookingRateLimitSettings().paymentPerMinute,
        keyGenerator: accountRateLimitKey('pay'),
        message: () => ({ error: RATE_LIMIT_COPY.payment(getBookingRateLimitSettings().paymentPerMinute) }),
        standardHeaders: true,
        legacyHeaders: false,
        store,
    });
}
