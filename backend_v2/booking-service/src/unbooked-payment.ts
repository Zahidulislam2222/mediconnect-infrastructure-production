import type Stripe from 'stripe';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { BOOKING_PAYMENT_PROCESSING } from '../../shared/billing-status';
import { requiredResourceName, setting } from '../../shared/settings';
import { safeError } from '../../shared/logger';

/**
 * A booking request ends long before this. Until then a taken payment without a visit may belong to a booking that is being
 * saved right now; afterwards nobody will save it any more.
 */
export const BOOKING_SAVE_GRACE_MS = 10 * 60_000;

/** One key for every place that returns the money of a booking that was never saved, so it is returned once. */
export const compensationRefundKey = (paymentIntentId: string): string => `booking-compensation-refund:${paymentIntentId}`;

/** The delivery is answered with 503, and Stripe sends the event again later. */
export class BookingMayBeSaving extends Error { override name = 'BookingMayBeSaving'; }

type Database = { send(command: any): Promise<any> };

/**
 * The provider says a booking payment was taken while its ledger row still says PROCESSING: the answer of the capture was
 * lost, or the process stopped. Without a visit the money goes back. Returns false when a visit exists after all.
 */
export async function returnUnbookedPayment(refunds: Pick<Stripe.RefundsResource, 'create'>, db: Database, bill: Record<string, any>,
    paymentIntentId: string, now = Date.now()): Promise<boolean> {
    const { Item: visit } = await db.send(new GetCommand({ TableName: setting('TABLE_APPOINTMENTS'), Key: { appointmentId: bill.referenceId }, ConsistentRead: true }));
    if (visit) return false;
    // outcomeUnknownAt: the booking request itself gave up and answered the patient, so nothing is being saved.
    if (!bill.outcomeUnknownAt && now - Date.parse(bill.createdAt) < BOOKING_SAVE_GRACE_MS) throw new BookingMayBeSaving();

    const refund = await refunds.create({ payment_intent: paymentIntentId }, { idempotencyKey: compensationRefundKey(paymentIntentId) });
    const refused = !['succeeded', 'pending'].includes(refund.status ?? '');
    safeError(`[WEBHOOK] Booking payment without a visit: ${refused ? 'the refund was refused, a person must return the money' : 'refund requested'}`,
        { billId: bill.billId, paymentIntentId, refundStatus: refund.status });
    try {
        // The refund webhook turns the row into REFUNDED; it may already have done so.
        await db.send(new UpdateCommand({
            TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId: bill.billId },
            UpdateExpression: 'SET #s = :paid, paymentIntentId = :pid, paidAt = :now, reviewReason = :reason',
            ConditionExpression: '#s = :processing', ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':paid': 'PAID', ':processing': BOOKING_PAYMENT_PROCESSING, ':pid': paymentIntentId,
                ':now': new Date(now).toISOString(), ':reason': 'BOOKING_NOT_SAVED' },
        }));
    } catch (error) {
        if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
    }
    return true;
}
