import Stripe from 'stripe';
import { getStripeLiveModeAllowed, getStripeSettings } from '../../../shared/settings';

/** Stripe secret keys for test mode start with this prefix (docs.stripe.com/keys). */
const TEST_SECRET_KEY_PREFIX = 'sk_test_';

/** Stripe TEST mode only (owner, 2026-12-12): any other key is refused unless STRIPE_LIVE_MODE_ALLOWED=true. */
export const stripeKeyAllowed = (key: string): boolean => key.startsWith(TEST_SECRET_KEY_PREFIX) || getStripeLiveModeAllowed();

/**
 * True when Stripe refused a call because of its idempotency key: 409 idempotency_key_in_use while the first request with
 * the key is still running, or an idempotency error when a finished key is reused with other parameters.
 */
export const isIdempotencyConflict = (error: unknown): boolean =>
    (error as { code?: string })?.code === 'idempotency_key_in_use' || (error as { type?: string })?.type === 'StripeIdempotencyError';

/** All billing consumers share one explicitly configured SDK transport and API version. */
export function createStripeClient(key: string): Stripe {
    const config = getStripeSettings();
    return new Stripe(key, {
        apiVersion: config.apiVersion as Stripe.LatestApiVersion,
        host: config.host,
        timeout: config.timeoutMs,
        maxNetworkRetries: config.maxNetworkRetries,
    });
}
