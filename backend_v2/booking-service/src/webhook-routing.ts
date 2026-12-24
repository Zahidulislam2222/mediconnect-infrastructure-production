/**
 * Which regional service owns a verified Stripe event (T8-35).
 *
 * Each region has its own Stripe endpoint, and Stripe sends every event of the account to every endpoint. The test
 * account is also shared with other applications. So a verified event is processed only when it is MediConnect's
 * and belongs to this service's jurisdiction; everything else is acknowledged without processing, so Stripe stops
 * retrying and no region handles another's (or another app's) data.
 *
 * Region comes from the object's own metadata, an invoice's subscription metadata, or, for refunds, charges and
 * disputes that carry none, from the PaymentIntent they belong to (every MediConnect PaymentIntent records its region).
 */
import { resolveAuthRegion } from '../../shared/region-context';

/** Metadata keys MediConnect writes on its Stripe objects. Generic names: a dedicated Stripe sandbox removes the overlap risk. */
export const MEDICONNECT_MARKERS = ['billId', 'appointmentRefund', 'appointmentId', 'erasureRequestId', 'patientId'] as const;

export type WebhookRouting =
    | { kind: 'process'; region: string }
    | { kind: 'ignore'; reason: 'OTHER_REGION' | 'UNSUPPORTED_REGION' | 'NOT_MEDICONNECT' | 'UNTAGGED_MEDICONNECT' };

type Metadata = Record<string, string | undefined>;

/** Provider reads used only for verified refunds, charges and disputes that carry no region of their own. */
export interface OwnershipLookups {
    /** The PaymentIntent's metadata and, for a subscription payment, its invoice id. */
    paymentIntent(id: string): Promise<{ metadata?: Metadata | null; invoice?: string | { id?: string } | null } | undefined>;
    /** The metadata of the subscription an invoice belongs to (set by MediConnect when it created the subscription). */
    invoiceSubscriptionMetadata(id: string): Promise<Metadata | undefined>;
}
type EventObject = {
    object?: string;
    metadata?: Metadata | null;
    payment_intent?: string | { id?: string } | null;
    subscription_details?: { metadata?: Metadata | null } | null;
};

const paymentIntentOf = (obj: EventObject): string | undefined => {
    if (obj.object === 'payment_intent') return undefined;
    const ref = obj.payment_intent;
    return typeof ref === 'string' ? ref : ref?.id;
};

/**
 * Decide ownership. The lookups are only called for refunds, charges and disputes without a region;
 * a failure propagates so the delivery is retried. For a dispute, the PaymentIntent's billId is copied onto the
 * dispute's metadata (Stripe creates disputes with empty metadata) so the dispute handler can find its bill.
 */
export async function routeWebhookEvent(
    eventType: string,
    obj: EventObject,
    ownRegion: string,
    lookups: OwnershipLookups,
): Promise<WebhookRouting> {
    const ownJurisdiction = resolveAuthRegion(ownRegion);
    let meta: Metadata = { ...(obj.subscription_details?.metadata ?? {}), ...(obj.metadata ?? {}) };

    const paymentIntentId = paymentIntentOf(obj);
    if (!meta.region && paymentIntentId) {
        const intent = await lookups.paymentIntent(paymentIntentId);
        let intentMeta: Metadata = { ...(intent?.metadata ?? {}) };
        // A subscription payment carries no metadata of its own; its subscription (via the invoice) does.
        const invoiceId = typeof intent?.invoice === 'string' ? intent.invoice : intent?.invoice?.id;
        if (!MEDICONNECT_MARKERS.some(key => intentMeta[key]) && invoiceId) {
            intentMeta = { ...((await lookups.invoiceSubscriptionMetadata(invoiceId)) ?? {}), ...intentMeta };
        }
        meta = { ...intentMeta, ...meta };
        if (eventType.startsWith('charge.dispute.') || eventType === 'charge.refunded' || eventType.startsWith('refund.')
            || eventType === 'charge.refund.updated') {
            // Stripe creates disputes with empty metadata, and an invoice (subscription) charge carries none of its
            // own: give the handler its bill and parties, and planId so a subscription charge is recognised (T8-36).
            // A refund created without metadata (booking compensation) gets its bill the same way (T3-4).
            const copied: Metadata = { ...(obj.metadata ?? {}) };
            for (const key of ['billId', 'patientId', 'doctorId', 'planId'] as const) if (intentMeta[key] && !copied[key]) copied[key] = intentMeta[key];
            obj.metadata = copied;
        }
    }

    if (!MEDICONNECT_MARKERS.some(key => meta[key])) return { kind: 'ignore', reason: 'NOT_MEDICONNECT' };
    if (!meta.region) return { kind: 'ignore', reason: 'UNTAGGED_MEDICONNECT' };

    let eventJurisdiction: string;
    try { eventJurisdiction = resolveAuthRegion(meta.region); } catch { return { kind: 'ignore', reason: 'UNSUPPORTED_REGION' }; }
    if (eventJurisdiction !== ownJurisdiction) return { kind: 'ignore', reason: 'OTHER_REGION' };
    return { kind: 'process', region: meta.region };
}
