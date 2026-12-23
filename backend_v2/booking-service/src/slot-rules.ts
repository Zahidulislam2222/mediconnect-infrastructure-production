/**
 * Which start times may be booked with a doctor. The website offers only such times, but the request comes from the
 * browser, so the server decides: inside the doctor's saved working hours, on the slot grid, and not too far ahead.
 * The website computes the same grid from the same schedule (hub src/lib/booking-availability.ts).
 */

/** Length of one visit; starts are this far apart, counted from the start of the doctor's working day. */
export const SLOT_MINUTES = 30;
/** How far ahead a visit may be booked. */
export const BOOKING_HORIZON_DAYS = 365;
const MINUTE_MS = 60_000;

/** Canonical stored form: UTC, whole seconds. Undefined when it is not a date. */
export function canonicalStart(value: string): string | undefined {
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
}

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

/** Working hours of one weekday in minutes; undefined when the doctor does not work or has saved nothing usable. */
function shiftOf(schedule: unknown, weekday: string): [number, number] | undefined {
    if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return undefined;
    const value = Object.entries(schedule as Record<string, unknown>).find(([day]) => day.toLowerCase() === weekday)?.[1];
    // Older rows hold { startTime, endTime } instead of "HH:MM-HH:MM".
    const parts = typeof value === 'string' ? value.split('-')
        : value && typeof value === 'object' ? [(value as { startTime?: unknown }).startTime, (value as { endTime?: unknown }).endTime] : [];
    if (parts.length !== 2 || !parts.every(part => typeof part === 'string' && CLOCK.test(part))) return undefined;
    const [start, end] = (parts as string[]).map(minutes);
    return start < end ? [start, end] : undefined;
}

export function isBookableStart(doctor: { schedule?: unknown; timezone?: unknown }, start: string, now: number): boolean {
    const time = Date.parse(start);
    if (!(time > now) || time > now + BOOKING_HORIZON_DAYS * 24 * 60 * MINUTE_MS || time % MINUTE_MS !== 0) return false;
    let parts: Record<string, string>;
    try {
        parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: typeof doctor.timezone === 'string' && doctor.timezone ? doctor.timezone : 'UTC',
            weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(time).map(part => [part.type, part.value]));
    } catch { return false; } // a time zone that does not exist: no verified hours
    const shift = shiftOf(doctor.schedule, parts.weekday.toLowerCase());
    if (!shift) return false;
    const local = Number(parts.hour) * 60 + Number(parts.minute);
    return local >= shift[0] && local + SLOT_MINUTES <= shift[1] && (local - shift[0]) % SLOT_MINUTES === 0;
}

/** Bounds (exclusive) between which another visit's start would overlap a visit starting at `start`. */
export const overlapBounds = (start: string): [string, string] =>
    [-SLOT_MINUTES, SLOT_MINUTES].map(offset => canonicalStart(new Date(Date.parse(start) + offset * MINUTE_MS).toISOString())!) as [string, string];
