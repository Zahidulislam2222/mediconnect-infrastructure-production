/**
 * Whole years between a date of birth and now (UTC calendar). The value must start with an ISO date (YYYY-MM-DD);
 * anything else, a date that does not exist, a future date or an age no person has gives undefined, so a bad
 * profile value never becomes a number in the queue.
 */
export function ageInYears(dob: unknown, now: Date = new Date()): number | undefined {
    if (typeof dob !== 'string' || !dob) return undefined;
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(dob);
    if (!iso) return undefined;
    const born = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
    // Date.UTC rolls 2001-02-30 over to March: a date that does not exist is not a date of birth.
    if (born.getUTCMonth() !== Number(iso[2]) - 1 || born.getUTCDate() !== Number(iso[3]) || born.getTime() > now.getTime()) return undefined;
    let age = now.getUTCFullYear() - born.getUTCFullYear();
    const beforeBirthday = now.getUTCMonth() < born.getUTCMonth()
        || (now.getUTCMonth() === born.getUTCMonth() && now.getUTCDate() < born.getUTCDate());
    if (beforeBirthday) age--;
    return age <= 130 ? age : undefined;
}
