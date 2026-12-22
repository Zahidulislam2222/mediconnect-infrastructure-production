/** Patient-facing cancellation copy. Each refund notice describes only what actually happened to the money. */
export type RefundStatus = "ISSUED" | "PENDING" | "REQUIRES_MANUAL_REFUND" | "NOT_APPLICABLE";

export const REFUND_NOTICES: Record<RefundStatus, string> = {
    ISSUED: "A refund has been issued.",
    PENDING: "A refund has been requested and is being processed by the payment provider.",
    REQUIRES_MANUAL_REFUND: "Your refund could not be completed automatically; our support team will process it.",
    NOT_APPLICABLE: "",
};

export const CANCELLATION_COPY = {
    patientResponse: "Appointment cancelled.",
    doctorResponse: "Appointment cancelled and schedule unlocked.",
    conflict: "This appointment is already cancelled or can no longer be cancelled.",
    changeConflict: "A cancellation of this appointment is in progress. Refresh before trying again.",
    noticeSubjectPatient: "Booking Cancelled",
    noticeSubjectSystem: "Appointment Cancelled",
    notice: (appointmentId: string) => `Your appointment (${appointmentId}) has been cancelled.`,
    // The no-show refund policy is an owner decision, so this notice promises nothing about money.
    noShowNotice: (appointmentId: string) =>
        `Your appointment (${appointmentId}) was recorded as missed. If you have questions about your payment, please contact support.`,
    ledgerPatient: { refunded: "User requested cancellation", manual: "Refund Failed - Contact Support" },
    ledgerNoShow: "No-show cancellation",
    // Doctor "mark no-show" (O4): no automatic refund; a paid visit goes to staff review.
    noShowResponse: "Appointment recorded as a no-show. Any payment is reviewed by our support team.",
    noShowNotYourAppointment: "Only the appointment's doctor can record a no-show.",
    noShowNotConfirmed: "Only a confirmed appointment that has not started can be recorded as a no-show.",
    noShowTooEarly: (minutes: number) => `A no-show can be recorded ${minutes} minutes after the appointment start.`,
    noShowPatientArrived: "The patient has checked in, so this appointment cannot be recorded as a no-show.",
    ledgerSystem: "System cancellation",
};

/** Answers to a check-in (PUT /appointments with patientArrived) that is refused. */
export { CHECK_IN_COPY } from '../../../shared/check-in';

/** Shown on a receipt instead of a name that cannot be read. */
export const RECEIPT_NAME_FALLBACK = { patient: "Patient", doctor: "Doctor" };

/** Receipt kind and status line for a cancelled appointment. */
export const RECEIPT_STATUS = {
    refunded: "REFUNDED",
    refundPending: "REFUND PENDING",
    underReview: "REFUND UNDER REVIEW",
    cancelled: "CANCELLED",
    noShow: "NO-SHOW",
    paid: "PAID",
};

/**
 * Stripe refund webhooks. charge.refunded can arrive while a card refund is still pending, and a refund can later fail
 * (docs.stripe.com/refunds), so the notice says only that a refund was requested.
 */
export const REFUND_WEBHOOK_COPY = {
    requestedSubject: "Refund Requested",
    requested: (amount: string) =>
        `A refund of $${amount} to your original payment method has been requested. Your bank may take several business days to show it.`,
    manualSubject: "Refund Needs Attention",
};
