/**
 * The exact bytes a prescription signature covers (T8-10). Issuance signs the issued record with plaintext names;
 * refills and payments later change refillsRemaining and paymentStatus on the stored row, so verification must
 * rebuild the issuance values instead of reading the current ones. Signer and verifier both use this module, so
 * the payload cannot drift between them. Field order is part of the format: do not reorder.
 */

import { ERASED_DOCTOR_MARKER, ERASED_MARKER } from '../../../shared/erasure';

export interface IssuedPrescription {
    prescriptionId: string;
    patientName?: string;
    doctorName?: string;
    medication: string;
    dosage?: string;
    instructions?: string;
    timestamp: string;
    price: number;
    refillsRemaining: number;
    paymentStatus: string;
}

/** Payment status every prescription is issued with (prescription.controller.ts createPrescription). */
export const ISSUED_PAYMENT_STATUS = 'UNPAID';

/** Names written over a prescription by GDPR erasure (patient.controller.ts, doctor.controller.ts). */
export const ERASED_NAME_MARKERS = [ERASED_MARKER, ERASED_DOCTOR_MARKER];

/** JSON.stringify drops undefined values, exactly as it did when the controller signed its object literal. */
export function signedPrescriptionPayload(rx: IssuedPrescription): string {
    return JSON.stringify({
        prescriptionId: rx.prescriptionId,
        patientName: rx.patientName,
        doctorName: rx.doctorName,
        medication: rx.medication,
        dosage: rx.dosage,
        instructions: rx.instructions,
        timestamp: rx.timestamp,
        price: rx.price,
        refillsRemaining: rx.refillsRemaining,
        paymentStatus: rx.paymentStatus,
    });
}

// The document client stores '' as NULL (convertEmptyValues) and drops undefined (removeUndefinedValues).
// A stored NULL text field was therefore signed as ''; an absent one was not in the payload at all.
const issuedText = (stored: unknown): string | undefined =>
    stored === undefined ? undefined : stored === null ? '' : String(stored);

// An empty name reaches storage as NULL whether the request omitted it or sent '', so both are honest
// reconstructions. Either still needs the signing key to match, so accepting both does not weaken the check.
const issuedNameOptions = (decrypted: string | null | undefined): Array<string | undefined> =>
    decrypted ? [decrypted] : [undefined, ''];

/**
 * Every payload the issuance could have signed for a stored row, given its decrypted names. Throws
 * PRESCRIPTION_ERASED when GDPR erasure replaced a name (the original bytes no longer exist) and
 * PRESCRIPTION_RECORD_INCOMPLETE when the issued refill count is missing. Both are logged as verification failures,
 * never as passes. Limit: the erasure marker is taken from the row itself, so a writer who also sets a marker gets
 * "erased" instead of "tampered"; confirming erasure against the patient or doctor record is a follow-up.
 */
export function issuedPayloadCandidates(
    item: Record<string, any>,
    names: { patientName?: string | null; doctorName?: string | null },
): string[] {
    if (ERASED_NAME_MARKERS.includes(item.patientName) || ERASED_NAME_MARKERS.includes(item.doctorName)) {
        throw new Error('PRESCRIPTION_ERASED: a name was erased under GDPR, so the signature can no longer be checked');
    }
    const issuedRefills = item.resource?.dispenseRequest?.numberOfRepeatsAllowed;
    if (typeof issuedRefills !== 'number' || !Number.isFinite(issuedRefills)) {
        throw new Error('PRESCRIPTION_RECORD_INCOMPLETE: issued refill count missing');
    }
    const payloads = new Set<string>();
    for (const patientName of issuedNameOptions(names.patientName)) {
        for (const doctorName of issuedNameOptions(names.doctorName)) {
            payloads.add(signedPrescriptionPayload({
                prescriptionId: item.prescriptionId,
                patientName,
                doctorName,
                medication: item.medication,
                dosage: issuedText(item.dosage),
                instructions: issuedText(item.instructions),
                timestamp: item.timestamp,
                price: item.price,
                refillsRemaining: issuedRefills,
                paymentStatus: ISSUED_PAYMENT_STATUS,
            }));
        }
    }
    return [...payloads];
}
