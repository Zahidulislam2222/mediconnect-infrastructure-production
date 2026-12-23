/**
 * Suspension of a patient account by an administrator (admin-service/routers/users.py writes the status). Until 2026-12-23
 * nothing read it. A suspended patient starts nothing new: no visit, membership, upload, profile change, message or
 * assistant. What stays open protects the person: reading and exporting their records, erasure, attending, cancelling or
 * paying for what already exists, and medicines they already take.
 */
export const PATIENT_SUSPENDED_STATUS = 'SUSPENDED';

export const isPatientSuspended = (row: Record<string, any> | undefined): boolean => row?.status === PATIENT_SUSPENDED_STATUS;

export const ACCOUNT_SUSPENDED = {
    error: 'ACCOUNT_SUSPENDED',
    message: 'Your account is suspended. You can still read and export your records, attend or cancel a booked visit, pay an open bill and end your membership. To have the suspension reviewed, use the Contact page.',
};
