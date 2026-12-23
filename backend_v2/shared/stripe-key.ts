import { getStripeLiveModeAllowed } from './settings';

/** Stripe secret keys for test mode start with this prefix (docs.stripe.com/keys). */
const TEST_SECRET_KEY_PREFIX = 'sk_test_';

/** Stripe TEST mode only (owner, 2026-12-12): any other key is refused unless STRIPE_LIVE_MODE_ALLOWED=true. */
export const stripeKeyAllowed = (key: string): boolean => key.startsWith(TEST_SECRET_KEY_PREFIX) || getStripeLiveModeAllowed();

/** For every place that builds a client: a refused key fails before any request leaves the service. */
export function assertStripeKeyAllowed(key: string): void {
    if (!stripeKeyAllowed(key)) throw new Error('STRIPE_LIVE_MODE_NOT_ALLOWED');
}
