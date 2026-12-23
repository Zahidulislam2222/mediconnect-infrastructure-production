/** Patient-facing booking copy and the title of the doctor calendar event. */
export const BOOKING_COPY = {
    // Nothing about the patient leaves MediConnect for the doctor's Google account (owner decision open, T8-83).
    calendarTitle: 'MediConnect consultation',
    calendarDescription: 'Managed by MediConnect',
    accountClosing: 'Your account is being deleted, so new visits cannot be booked.',
    slotUnavailable: 'This time cannot be booked with this doctor. Please choose one of the offered times.',
    confirmationSubject: 'Booking Confirmed',
    confirmation: (doctor: string, when: string) => `Your appointment with ${doctor} on ${when} has been confirmed.`,
};

/** Answers when a booking could not be paid. */
export const BOOKING_PAYMENT_COPY = {
    declined: "Your card was declined. You have not been charged. Try another card.",
    unavailable: "The payment service could not be reached. You have not been charged. Please try again in a few minutes.",
    notCharged: "The payment did not go through. You have not been charged.",
    unknown: "We could not confirm your payment. Check Billing before you try again, so that you do not pay twice.",
    bookingUnknown: "We could not confirm your booking. Look at your appointments and at Billing before you try again. A payment without a visit is returned automatically.",
};

/** Answers when a doctor sets a visit status that does not follow from the visit. */
export const VISIT_PROGRESS_COPY = {
    notAllowed: "The visit cannot be changed to this status.",
    tooEarly: "The visit has not started yet.",
};

/** Answers of the per-account rate limits (429). */
export const RATE_LIMIT_COPY = {
    transactional: "Fraud Prevention: Too many transactional attempts.",
    booking: (perMinute: number) => `Too many booking attempts. Maximum ${perMinute} per minute.`,
    payment: (perMinute: number) => `Payment rate limit exceeded. Maximum ${perMinute} payment attempts per minute.`,
};
