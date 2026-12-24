/** Ledger statuses that /billing/pay may charge. The payment webhook and prescription cancellation must agree with it. */
export const PAYABLE_BILL_STATUSES: readonly string[] = ['PENDING', 'DUE', 'UNPAID', 'FAILED'];
/** A booking payment that is being taken: written before the money moves, never payable by hand, settled by the webhook. */
export const BOOKING_PAYMENT_PROCESSING = 'PROCESSING';
/** Money taken for which there is no visit: it is waiting to be returned and nobody earned it. */
export const PAID_WITHOUT_VISIT_REASONS: readonly string[] = ['BOOKING_NOT_SAVED', 'APPOINTMENT_NOT_PAYABLE'];

/** A booking fee that counts as income. admin-service/routers/analytics.py applies the same rule. */
export const isCollectedFee = (row: Record<string, any>): boolean => row.type === 'BOOKING_FEE' && row.status !== BOOKING_PAYMENT_PROCESSING
    && !PAYABLE_BILL_STATUSES.includes(row.status) && !PAID_WITHOUT_VISIT_REASONS.includes(row.reviewReason);
