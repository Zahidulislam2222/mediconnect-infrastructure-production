/** Patient-facing booking copy and the title of the doctor calendar event. */
export const BOOKING_COPY = {
    // Nothing about the patient leaves MediConnect for the doctor's Google account (owner decision open, T8-83).
    calendarTitle: 'MediConnect consultation',
    calendarDescription: 'Managed by MediConnect',
    confirmationSubject: 'Booking Confirmed',
    confirmation: (doctor: string, when: string) => `Your appointment with ${doctor} on ${when} has been confirmed.`,
};
