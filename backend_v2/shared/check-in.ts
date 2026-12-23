/**
 * The patient check-in rule, one owner for the booking service (PUT /appointments) and the communication service (joining
 * the video visit). The arrival decides who pays for a visit that did not happen (a patient no-show is not refunded, a
 * checked-in patient who was never seen is), so only the patient records it and, for a confirmed visit, only near its start.
 */

/**
 * O4 no-show policy: a patient who has not checked in this many minutes after the start is a no-show. The system
 * cleanup, the doctor's "mark no-show" and the doctor-fault refund use the same value.
 */
export const NO_SHOW_AFTER_START_MINUTES = 10;
/** A patient who checked in and was still not seen this many minutes after the start is a doctor-fault cancellation. */
export const DOCTOR_FAULT_AFTER_START_MINUTES = 30;

/**
 * Check-in: only the patient records it, from this many minutes before the start until DOCTOR_FAULT_AFTER_START_MINUTES
 * after it (later, the check-in itself would turn a missed visit into a doctor-fault refund). A visit the doctor has
 * already started stays joinable. The website offers Join at any time, so an earlier click is refused until this opens.
 */
export const CHECK_IN_OPENS_BEFORE_START_MINUTES = 60;
export const CHECK_IN_STATUSES: readonly string[] = ["CONFIRMED", "IN_PROGRESS"];

/** The statuses a doctor may set directly, each with the statuses it may follow. */
export const VISIT_PROGRESS: Record<string, readonly string[]> = { IN_PROGRESS: ["CONFIRMED"], COMPLETED: ["CONFIRMED", "IN_PROGRESS"] };

/**
 * The statuses from which ending the video call completes the visit: one in progress at any time, a confirmed one only from
 * its start. This is the rule PUT /appointments applies to COMPLETED (visitProgressRefusal in the booking service).
 */
export function completableFrom(apt: Record<string, any>, now = Date.now()): string[] {
    const started = now >= Date.parse(apt.timeSlot); // false for a missing or unreadable time
    return VISIT_PROGRESS.COMPLETED.filter(status => status !== "CONFIRMED" || started);
}

/** Answers to a check-in that is refused. */
export const CHECK_IN_COPY = {
    patientOnly: "Only the patient can check in to an appointment.",
    cannotUndo: "A check-in cannot be undone.",
    notEligible: "You can check in only to a confirmed appointment or one in progress.",
    tooEarly: (minutes: number) => `Check-in opens ${minutes} minutes before the appointment start.`,
    closed: "The check-in time for this appointment has passed. Please contact support.",
};

/** True only for the appointment's patient (never for someone who is also its doctor). */
export const isAppointmentPatient = (apt: Record<string, any>, userId: string | undefined): boolean =>
    !!userId && userId === apt.patientId && userId !== apt.doctorId;

/**
 * False for a patient who checked in only after the no-show limit: they may still join a doctor who waited, but a visit
 * that then does not happen is their no-show, not the doctor's fault. Rows from before arrival times count as in time.
 */
export function arrivedInTime(apt: Record<string, any>): boolean {
    if (apt.patientArrived !== true) return false;
    const arrived = Date.parse(apt.patientArrivedAt), start = Date.parse(apt.timeSlot);
    return !Number.isFinite(arrived) || !Number.isFinite(start) || arrived < start + NO_SHOW_AFTER_START_MINUTES * 60_000;
}

/** Why the patient cannot check in or rejoin now; undefined when they can. A patient already checked in may rejoin. */
export function checkInRefusal(apt: Record<string, any>, now = Date.now()): { code: string; message: string } | undefined {
    if (!CHECK_IN_STATUSES.includes(apt.status)) return { code: 'CHECK_IN_NOT_ELIGIBLE', message: CHECK_IN_COPY.notEligible };
    if (apt.patientArrived === true || apt.status !== "CONFIRMED") return undefined;
    const startMs = Date.parse(apt.timeSlot);
    if (!Number.isFinite(startMs) || now < startMs - CHECK_IN_OPENS_BEFORE_START_MINUTES * 60_000) {
        return { code: 'CHECK_IN_TOO_EARLY', message: CHECK_IN_COPY.tooEarly(CHECK_IN_OPENS_BEFORE_START_MINUTES) };
    }
    if (now >= startMs + DOCTOR_FAULT_AFTER_START_MINUTES * 60_000) return { code: 'CHECK_IN_CLOSED', message: CHECK_IN_COPY.closed };
    return undefined;
}
