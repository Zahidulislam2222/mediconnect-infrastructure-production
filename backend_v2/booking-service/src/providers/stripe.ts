import Stripe from 'stripe';
import { getStripeSettings } from '../../../shared/settings';
import { assertStripeKeyAllowed, stripeKeyAllowed } from '../../../shared/stripe-key';

export { stripeKeyAllowed };

/**
 * True when Stripe refused a call because of its idempotency key: 409 idempotency_key_in_use while the first request with
 * the key is still running, or an idempotency error when a finished key is reused with other parameters.
 */
export const isIdempotencyConflict = (error: unknown): boolean =>
    (error as { code?: string })?.code === 'idempotency_key_in_use' || (error as { type?: string })?.type === 'StripeIdempotencyError';

/** All billing consumers share one explicitly configured SDK transport and API version. */
export function createStripeClient(key: string): Stripe {
    assertStripeKeyAllowed(key);
    const config = getStripeSettings();
    return new Stripe(key, {
        apiVersion: config.apiVersion as Stripe.LatestApiVersion,
        host: config.host,
        timeout: config.timeoutMs,
        maxNetworkRetries: config.maxNetworkRetries,
    });
}
