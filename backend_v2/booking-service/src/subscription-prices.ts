import { getSSMParameter } from '../../shared/aws-config';
import { getSubscriptionProviderSettings } from '../../shared/settings';
import { PlanId } from '../../shared/subscription';

/** Stripe price ids look like price_1AbC...; anything else in the parameter is a configuration error. */
const PRICE_ID = /^price_[A-Za-z0-9]+$/;

/** The price map cannot be read or is ambiguous: a webhook must retry instead of guessing a plan. */
export class SubscriptionPriceMapUnavailable extends Error {
    constructor() { super('Subscription price map unavailable'); this.name = 'SubscriptionPriceMapUnavailable'; }
}

/**
 * Which plan a Stripe price buys (T3-9). The plan is derived from what the patient actually pays for, never from
 * metadata a request wrote: a plan change through the Customer Portal or a pending upgrade changes the price only.
 * The price ids live in Parameter Store per region (SUBSCRIPTION_*_PRICE_PARAMETER_PATH). A parameter may list several,
 * separated by commas: the first is sold to new subscribers, the others keep existing subscribers' plans after a price
 * change. A malformed entry or a price listed for both plans refuses the whole map.
 */
export async function subscriptionPriceMap(region: string): Promise<ReadonlyMap<string, PlanId>> {
    const settings = getSubscriptionProviderSettings();
    const [plus, premium] = await Promise.all([
        getSSMParameter(settings.plusPricePath, region),
        getSSMParameter(settings.premiumPricePath, region),
    ]).catch(() => [undefined, undefined]);
    const plans = new Map<string, PlanId>();
    for (const [value, plan] of [[plus, PlanId.PLUS], [premium, PlanId.PREMIUM]] as const) {
        for (const price of (value ?? '').split(',').map(id => id.trim())) {
            if (!PRICE_ID.test(price) || (plans.get(price) ?? plan) !== plan) throw new SubscriptionPriceMapUnavailable();
            plans.set(price, plan);
        }
    }
    return plans;
}

/** The plan a price buys, or null for a price that is not a MediConnect plan (another product on the account). */
export async function planForPrice(priceId: string, region: string): Promise<PlanId | null> {
    return (await subscriptionPriceMap(region)).get(priceId) ?? null;
}

/** The plan's current Stripe price id (the first listed), for creating or changing a subscription. */
export async function priceForPlan(planId: PlanId, region: string): Promise<string> {
    for (const [price, plan] of await subscriptionPriceMap(region)) if (plan === planId) return price;
    throw new SubscriptionPriceMapUnavailable();
}
