import { ACCOUNT_SUSPENDED, PATIENT_SUSPENDED_STATUS, isPatientSuspended } from './account-status';

/**
 * Value the patient-service erasure workflow writes over identifying fields (for example a prescription's patientName
 * and a bill's patientId). Services that must recognise erased records compare against this definition; the erasure
 * workflow in patient-service writes this constant.
 */
export const ERASED_MARKER = 'ANONYMIZED_GDPR';

/** Value the doctor-service erasure workflow writes over a doctor's name (doctor.controller.ts still writes the literal). */
export const ERASED_DOCTOR_MARKER = 'ANONYMIZED_DOCTOR';

/**
 * What stays of the consent record after an erasure: that the terms were accepted, which version and when. The address the
 * person used, and anything else a client once sent along, is not needed as proof and goes with the other personal data.
 */
export function keptConsent(consent: unknown): Record<string, unknown> | null {
    if (!consent || typeof consent !== 'object') return null;
    const record = consent as Record<string, unknown>;
    return Object.fromEntries(['agreedToTerms', 'policyVersion', 'recordedAt'].filter(name => record[name] !== undefined).map(name => [name, record[name]]));
}

/** Status patient-service gives a patient row at the end of an approved erasure (patient.controller "profile" stage). */
export const PATIENT_ERASED_STATUS = 'ERASED_WITH_RETENTION';
/** Status doctor-service gives an erased doctor row (doctor.controller deleteDoctor). */
export const DOCTOR_ERASED_STATUS = 'DELETED';

/**
 * A patient row whose erasure was approved (in progress or finished). A review that refused the erasure also writes
 * erasureApproval (decision REFUSED), so only an APPROVED decision for the current request counts (Phase 4 review #4).
 */
export const patientErasureConfirmed = (row: Record<string, any> | undefined): boolean => {
    if (!row) return false;
    if (row.status === PATIENT_ERASED_STATUS) return true;
    const approval = row.erasureApproval;
    if (approval?.decision !== 'APPROVED') return false;
    const requested = row.erasure?.requestId;
    return requested === undefined || approval.requestId === requested;
};
/** The same rule for a write: it fails once the erasure is approved, running or done, so the account cannot come back. */
export const PATIENT_NOT_ERASED = {
    condition: 'attribute_exists(patientId) AND attribute_not_exists(erasureOwner)'
        + ' AND (attribute_not_exists(#accountStatus) OR (#accountStatus <> :erasedStatus AND #accountStatus <> :deletedStatus))'
        + ' AND (attribute_not_exists(erasureApproval) OR erasureApproval.decision <> :erasureApproved)',
    names: { '#accountStatus': 'status' },
    values: { ':erasedStatus': PATIENT_ERASED_STATUS, ':deletedStatus': 'DELETED', ':erasureApproved': 'APPROVED' },
} as const;
/** As above, and an administrator has not suspended the account either: for writes that start something new. */
export const PATIENT_OPEN = {
    condition: `${PATIENT_NOT_ERASED.condition} AND (attribute_not_exists(#accountStatus) OR #accountStatus <> :suspendedStatus)`,
    names: PATIENT_NOT_ERASED.names,
    values: { ...PATIENT_NOT_ERASED.values, ':suspendedStatus': PATIENT_SUSPENDED_STATUS },
} as const;
/** Why this patient row may not start something new; undefined when it may. The same rule as PATIENT_OPEN, for a row already read. */
export const closedAccount = (row: Record<string, any> | undefined) =>
    !row || row.status === 'DELETED' || row.erasureOwner !== undefined || patientErasureConfirmed(row) ? ACCOUNT_CLOSING : isPatientSuspended(row) ? ACCOUNT_SUSPENDED : undefined;
/** Answer to someone who still changes an account that is being erased. */
export const ACCOUNT_CLOSING = { code: 'ACCOUNT_CLOSING', error: 'This account is being closed and can no longer be changed.' } as const;
/** A doctor row that was erased (status DELETED, or the erasure marker that is never removed). */
export const doctorErasureConfirmed = (row: Record<string, any> | undefined): boolean =>
    !!row && (row.verificationStatus === DOCTOR_ERASED_STATUS || row.erasureStartedAt !== undefined);
