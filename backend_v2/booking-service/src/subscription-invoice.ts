import type Stripe from 'stripe';

/** What a subscription invoice charges for one cycle: the plan's price and the paid period (Unix seconds). */
export interface SubscriptionCycleLine { priceId: string | undefined; start: number; end: number }

type Ref = string | { id?: string } | null | undefined;
const idOf = (ref: Ref): string | undefined => (typeof ref === 'string' ? ref : ref?.id) || undefined;

/** The two documented line shapes: `type`/`price`/`proration`, and `parent`/`pricing` (Stripe API from 2025-03-31). */
type LineShape = {
    type?: string; proration?: boolean; subscription?: Ref; price?: Ref; period?: { start?: number; end?: number } | null;
    pricing?: { price_details?: { price?: Ref } | null } | null;
    parent?: { type?: string; subscription_item_details?: { proration?: boolean; subscription?: Ref } | null } | null;
};

/**
 * The invoice line for the subscription's own cycle. An invoice's period_start/period_end are NOT that cycle: they are
 * equal on the first invoice and name the previous cycle on a renewal, so only the line's period says what was paid
 * (docs.stripe.com/api/invoices/object#invoice_object-period_end). Prorations of a plan change and other subscriptions'
 * lines are skipped. Undefined when the invoice has no such line.
 */
export function subscriptionCycleLine(invoice: Stripe.Invoice, subscriptionId: string): SubscriptionCycleLine | undefined {
    let latest: SubscriptionCycleLine | undefined;
    for (const line of (invoice.lines?.data ?? []) as unknown as LineShape[]) {
        const details = line.parent?.subscription_item_details;
        if (line.type !== 'subscription' && line.parent?.type !== 'subscription_item_details') continue;
        if (line.proration === true || details?.proration === true) continue;
        const owner = idOf(line.subscription) ?? idOf(details?.subscription);
        if (owner !== undefined && owner !== subscriptionId) continue;
        const { start, end } = line.period ?? {};
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start! <= 0 || end! <= start!) continue;
        if (!latest || start! > latest.start) {
            latest = { priceId: idOf(line.price) ?? idOf(line.pricing?.price_details?.price), start: start!, end: end! };
        }
    }
    return latest;
}
