import type Stripe from 'stripe';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { BOOKING_PAYMENT_PROCESSING, isCollectedFee } from '../../shared/billing-status';
import { requiredResourceName, setting } from '../../shared/settings';

/**
 * What a bill and its visit say about refunds comes from the provider's list of refunds, read again for every refund event.
 * Events arrive late, twice and in any order, and a total in an old event can contain a refund that failed since; the list
 * cannot. refundVersion orders the writes: a write counts only when nobody wrote after its bill was read, and the list is
 * read after the bill, so an older answer never replaces a newer one.
 */
type Row = Record<string, any>;
type Database = { send(command: any): Promise<any> };
export type PaymentRef = { charge: string } | { payment_intent: string };

export interface RefundTotals {
    /** Refunded and not failed. */
    refundedMinor: number;
    /** Refunds that failed and were not made again: a person still owes this to the customer. */
    owedMinor: number;
    anyFailed: boolean;
}

export async function refundTotals(refunds: Pick<Stripe.RefundsResource, 'list'>, payment: PaymentRef): Promise<RefundTotals> {
    const all: Stripe.Refund[] = [];
    for (let page: Stripe.ApiList<Stripe.Refund> | undefined; !page || page.has_more;) {
        page = await refunds.list({ ...payment, limit: 100, expand: ['data.failure_balance_transaction'], ...(all.length ? { starting_after: all[all.length - 1].id } : {}) });
        if (page.has_more && !page.data.length) throw new Error('The refund list has no next page');
        all.push(...page.data);
    }
    const failed = (one: Stripe.Refund) => one.status === 'failed' || one.status === 'canceled';
    // A refund can fail days after it was made. The provider books the money back at that moment, so only a refund made
    // after it repays the customer; one that was already there does not. Without that booking the moment is unknown: then
    // each later refund of the same amount that arrived makes up for one lost refund. Anything else stays owed, so that a person looks.
    const oldestFirst = [...all].reverse(), madeUpBy = new Map<Stripe.Refund, Stripe.Refund>();
    const knownFailure = (one: Stripe.Refund) => typeof one.failure_balance_transaction === 'object' ? one.failure_balance_transaction?.created : undefined;
    for (const [index, lost] of oldestFirst.entries()) {
        if (!failed(lost) || knownFailure(lost)) continue;
        const again = oldestFirst.slice(index + 1).find(later => !failed(later) && later.amount === lost.amount && ![...madeUpBy.values()].includes(later));
        if (again) madeUpBy.set(lost, again);
    }
    // Half a second before the refund that made up for it: the provider counts in whole seconds.
    const failedAt = (one: Stripe.Refund) => knownFailure(one) || (madeUpBy.has(one) ? (madeUpBy.get(one)!.created ?? 0) - 0.5 : Infinity);
    const steps = oldestFirst.flatMap(one => [{ at: one.created ?? 0, owed: -one.amount }, ...(failed(one) ? [{ at: failedAt(one), owed: one.amount }] : [])]).sort((x, y) => x.at - y.at);
    const owedMinor = steps.reduce((owed, step) => Math.max(0, owed + step.owed), 0);
    return { refundedMinor: all.filter(one => !failed(one)).reduce((sum, one) => sum + one.amount, 0), owedMinor, anyFailed: all.some(failed) };
}

/**
 * An analytics row recorded with the bill and loaded afterwards (outbox). It holds no patient identifier: the bill's own is
 * read when it is loaded, so an erasure in between is respected. A negative amount is money that came back to us.
 */
export interface PendingRefundAnalytics { ref: string; amountMinor: number; status: string; doctorId: string; occurredAt: string }

export interface RefundWrite {
    bill?: Row; visit?: Row; totals: RefundTotals;
    /** The whole payment in minor units; undefined when nobody says. */
    paidMinor?: number;
    /** Used only when paidMinor is unknown. */
    fullyRefunded: boolean;
    refundId: string; doctorId: string; occurredAt: string;
}

/** Brings bill and visit to the provider's totals in one transaction. Returns the change of the refunded amount and the analytics row to load. */
export async function recordRefunds(db: Database, { bill, visit, totals, paidMinor, fullyRefunded, refundId, doctorId, occurredAt }: RefundWrite): Promise<{ changeMinor: number; pending?: PendingRefundAnalytics }> {
    const now = new Date().toISOString(), { refundedMinor, anyFailed } = totals;
    // Never more than what has not come back yet.
    const owedMinor = paidMinor === undefined ? totals.owedMinor : Math.min(totals.owedMinor, Math.max(0, paidMinor - refundedMinor));
    const amountOn = (row: Row | undefined): number => typeof row?.refundedAmountMinor === 'number' ? row.refundedAmountMinor : 0;
    const changeMinor = refundedMinor - amountOn(bill ?? visit);
    const full = refundedMinor > 0 && (paidMinor === undefined ? fullyRefunded : refundedMinor >= paidMinor);
    // A dispute lost to the customer took the whole payment, without a refund.
    if (bill?.status === 'REFUNDED' && changeMinor > 0 && !full) return { changeMinor: 0 };

    const items: any[] = [];
    let pending: PendingRefundAnalytics | undefined;
    // With a failed refund in the list even an unchanged amount is written, so that a slower delivery with an older list loses.
    if (bill && (changeMinor || (bill.refundOwedMinor ?? 0) !== owedMinor || anyFailed)) {
        const version = (bill.refundVersion ?? 0) + 1;
        const status = changeMinor > 0 ? (full ? 'REFUNDED' : 'PARTIALLY_REFUNDED')
            : changeMinor < 0 && ['REFUNDED', 'PARTIALLY_REFUNDED'].includes(bill.status) && !bill.disputeOutcome ? (refundedMinor ? 'PARTIALLY_REFUNDED' : 'PAID') : undefined;
        // A booking fee that never counted as income (no visit) has nothing to take back or to put back.
        if (changeMinor && (bill.type !== 'BOOKING_FEE' || isCollectedFee(bill))) pending = {
            // Without a failure every total is reached once; after one the same total can come again.
            ref: `refunded-to:${refundedMinor}${anyFailed ? `:v${version}` : ''}`, amountMinor: changeMinor,
            status: changeMinor < 0 ? 'REFUND_FAILED' : full ? 'REFUNDED' : 'PARTIALLY_REFUNDED', doctorId, occurredAt,
        };
        const set: Record<string, unknown> = {
            refundVersion: version,
            ...(refundedMinor ? { refundedAmountMinor: refundedMinor } : {}),
            ...(changeMinor > 0 ? { refundedAt: now, refundId } : {}),
            ...(owedMinor ? { refundOwedMinor: owedMinor } : {}),
            ...(status ? { status } : {}),
            ...(pending ? { refundAnalyticsPending: pending } : {}),
            // Returned before its visit was saved: should this refund fail later, the money must not count as income.
            ...(changeMinor > 0 && bill.status === BOOKING_PAYMENT_PROCESSING ? { reviewReason: 'BOOKING_NOT_SAVED' } : {}),
        };
        const remove = [...(refundedMinor ? [] : ['refundedAmountMinor', 'refundedAt', 'refundId']), ...(owedMinor ? [] : ['refundOwedMinor'])].filter(name => bill[name] !== undefined);
        items.push(update(requiredResourceName('TABLE_TRANSACTIONS'), { billId: bill.billId }, set, remove, bill, ['status', 'refundVersion', 'refundedAmountMinor', 'refundAnalyticsPending']));
    }
    // What is still owed counts as given back on the visit: it is no longer a paid visit, whichever event came first, and a
    // payout to the doctor takes paid visits only.
    const returned = refundedMinor + owedMinor;
    const paymentStatus = returned ? (paidMinor === undefined ? full : returned >= paidMinor) ? 'refunded' : 'partially_refunded' : undefined;
    if (visit && (amountOn(visit) !== refundedMinor || (paymentStatus && visit.paymentStatus !== paymentStatus))) {
        items.push(update(setting('TABLE_APPOINTMENTS'), { appointmentId: visit.appointmentId },
            { lastUpdated: now, ...(refundedMinor ? { refundedAmountMinor: refundedMinor } : {}), ...(paymentStatus ? { paymentStatus } : {}) },
            refundedMinor || visit.refundedAmountMinor === undefined ? [] : ['refundedAmountMinor'], visit, ['refundedAmountMinor', 'paymentStatus']));
    }
    if (items.length) await db.send(new TransactWriteCommand({ TransactItems: items }));
    return { changeMinor, pending };
}

/** An update that only happens while the watched fields are as they were read. refundAnalyticsPending has been loaded and removed before. */
function update(TableName: string, Key: Row, set: Record<string, unknown>, remove: string[], read: Row, watched: string[]) {
    const names: Record<string, string> = {}, values: Record<string, unknown> = {};
    const name = (field: string) => { names[`#${field}`] = field; return `#${field}`; };
    const value = (label: string, content: unknown) => { values[`:${label}`] = content; return `:${label}`; };
    const [idName] = Object.keys(Key);
    const conditions = [`${name(idName)} = ${value('id', Key[idName])}`, ...watched.map(field => field === 'refundAnalyticsPending' || read[field] === undefined
        ? `attribute_not_exists(${name(field)})` : `${name(field)} = ${value(`was_${field}`, read[field])}`)];
    return { Update: {
        TableName, Key,
        UpdateExpression: `SET ${Object.entries(set).map(([field, content]) => `${name(field)} = ${value(field, content)}`).join(', ')}${remove.length ? ` REMOVE ${remove.map(name).join(', ')}` : ''}`,
        ConditionExpression: conditions.join(' AND '), ExpressionAttributeNames: names, ExpressionAttributeValues: values,
    } };
}
