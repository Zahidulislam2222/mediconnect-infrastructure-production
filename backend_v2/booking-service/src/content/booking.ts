/** Patient-facing booking copy and the title of the doctor calendar event. */
export const BOOKING_COPY = {
    // Nothing about the patient leaves MediConnect for the doctor's Google account (owner decision open, T8-83).
    calendarTitle: 'MediConnect consultation',
    calendarDescription: 'Managed by MediConnect',
    confirmationSubject: 'Booking Confirmed',
    confirmation: (doctor: string, when: string) => `Your appointment with ${doctor} on ${when} has been confirmed.`,
};

/** Answers of the per-account rate limits (429). */
export const RATE_LIMIT_COPY = {
    transactional: "Fraud Prevention: Too many transactional attempts.",
    booking: (perMinute: number) => `Too many booking attempts. Maximum ${perMinute} per minute.`,
    payment: (perMinute: number) => `Payment rate limit exceeded. Maximum ${perMinute} payment attempts per minute.`,
};
