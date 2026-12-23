import type Stripe from 'stripe';
import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { requiredResourceName, setting } from '../../shared/settings';

type Row = Record<string, any>;
type Database = { send(command: any): Promise<any> };

/** A refund whose money came back, kept on its bill under the refund id. Times are the provider's, in seconds. */
export interface FailedRefund {
    amountMinor: number;
    requestedAt: number;
    failedAt: number;
    /** True when the bill had already counted this refund, so that counting had to be undone. */
    counted: boolean;
}
const failuresOf = (bill: Row | undefined): Record<string, FailedRefund> => bill?.refundFailures ?? {};

export const refundFailureCount = (bill: Row | undefined): number => Object.keys(failuresOf(bill)).length;

/** For every write that depends on the failures read before: another delivery must not have added one meanwhile. */
export const sameRefundFailures = (bill: Row | undefined) => refundFailureCount(bill)
    ? { condition: 'refundFailureCount = :failuresRead', values: { ':failuresRead': refundFailureCount(bill) } }
    : { condition: 'attribute_not_exists(refundFailureCount)', values: {} };

/**
 * The part of a "refunded so far" total that came back after the provider reported it. Events can arrive in the wrong
 * order: a total from before a failure still contains the failed refund, a later total does not.
 */
export const failedSince = (bill: Row | undefined, reportedAt: number | undefined): number => reportedAt === undefined ? 0
    : Object.values(failuresOf(bill)).filter(one => one.requestedAt <= reportedAt && reportedAt <= one.failedAt)
        .reduce((sum, one) => sum + one.amountMinor, 0);

/**
 * A newer event with a total that is not higher than the recorded one: a refund failed in between and another was made.
 * The same total only gets its new time. A lower one waits until the failure itself has been recorded.
 */
export async function noteNewerTotal(db: Database, bill: Row | undefined, refundedMinor: number, reportedAt: number | undefined): Promise<void> {
    if (!bill || reportedAt === undefined || typeof bill.refundCountedAt !== 'number' || reportedAt <= bill.refundCountedAt) return;
    if (refundedMinor < bill.refundedAmountMinor) throw new Error('A newer refund total is lower than the recorded one; its failed refund is not recorded yet');
    await db.send(new UpdateCommand({
        TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId: bill.billId }, UpdateExpression: 'SET refundCountedAt = :at',
        ConditionExpression: 'refundCountedAt = :before AND refundedAmountMinor = :same',
        ExpressionAttributeValues: { ':at': reportedAt, ':before': bill.refundCountedAt, ':same': bill.refundedAmountMinor },
    }));
}

/**
 * Notes a failed refund on its bill, once per refund, and takes it out of the refunded amount when it was counted there, so
 * that a refund made again counts again. The visit keeps its payment status: nobody is paid for it until a person has
 * settled the refund. Returns whether the refund had been counted (also when the same failure is delivered again).
 */
export async function recordFailedRefund(db: Database, bill: Row, refund: Stripe.Refund, reportedAt: number | undefined): Promise<boolean> {
    const known = failuresOf(bill)[refund.id];
    if (known) return known.counted;

    const now = new Date(), requestedAt = refund.created ?? 0, amountMinor = refund.amount || 0;
    const failedAt = reportedAt ?? Math.floor(now.getTime() / 1000);
    const refunded = typeof bill.refundedAmountMinor === 'number' ? bill.refundedAmountMinor : 0;
    // The amount on the bill contains this refund when it was reported between the request and the failure.
    const countedAt = bill.refundCountedAt, counted = refunded > 0 && (typeof countedAt !== 'number' || (requestedAt <= countedAt && countedAt <= failedAt));
    const left = Math.max(0, refunded - amountMinor), unchanged = sameRefundFailures(bill);
    const failures = { ...failuresOf(bill), [refund.id]: { amountMinor, requestedAt, failedAt, counted } };
    // A disputed bill keeps its status.
    const reopened = counted && ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(bill.status);

    const set = ['refundFailures = :failures', 'refundFailureCount = :count', 'refundFailedAt = :now',
        ...(reopened ? ['#s = :status'] : []), ...(counted && left ? ['refundedAmountMinor = :left'] : [])];
    const items: any[] = [{ Update: {
        TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId: bill.billId },
        UpdateExpression: `SET ${set.join(', ')}${counted && !left ? ' REMOVE refundedAmountMinor, refundedAt, refundId' : ''}`,
        ConditionExpression: `billId = :bill AND ${unchanged.condition} AND ${typeof bill.refundedAmountMinor === 'number' ? 'refundedAmountMinor = :refunded' : 'attribute_not_exists(refundedAmountMinor)'}`,
        ...(reopened ? { ExpressionAttributeNames: { '#s': 'status' } } : {}),
        ExpressionAttributeValues: { ':failures': failures, ':count': Object.keys(failures).length, ':now': now.toISOString(), ':bill': bill.billId,
            ...unchanged.values, ...(typeof bill.refundedAmountMinor === 'number' ? { ':refunded': refunded } : {}),
            ...(reopened ? { ':status': left ? 'PARTIALLY_REFUNDED' : 'PAID' } : {}), ...(counted && left ? { ':left': left } : {}) },
    } }];

    if (counted && bill.type === 'BOOKING_FEE' && bill.referenceId) {
        const TableName = setting('TABLE_APPOINTMENTS'), Key = { appointmentId: bill.referenceId };
        const { Item: visit } = await db.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
        if (typeof visit?.refundedAmountMinor === 'number') {
            const kept = Math.max(0, visit.refundedAmountMinor - amountMinor);
            items.push({ Update: {
                TableName, Key, UpdateExpression: kept ? 'SET refundedAmountMinor = :kept' : 'REMOVE refundedAmountMinor',
                ConditionExpression: 'refundedAmountMinor = :before',
                ExpressionAttributeValues: { ':before': visit.refundedAmountMinor, ...(kept ? { ':kept': kept } : {}) },
            } });
        }
    }
    // A lost race fails the delivery; the provider sends it again and it reads the new state.
    await db.send(items.length === 1 ? new UpdateCommand(items[0].Update) : new TransactWriteCommand({ TransactItems: items }));
    return counted;
}
