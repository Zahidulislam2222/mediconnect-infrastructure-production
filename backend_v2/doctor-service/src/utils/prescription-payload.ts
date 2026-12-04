/**
 * The exact bytes a prescription signature covers (T8-10). Issuance signs the issued record with plaintext names;
 * refills and payments later change refillsRemaining and paymentStatus on the stored row, so verification must
 * rebuild the issuance values instead of reading the current ones. Signer and verifier both use this module, so
 * the payload cannot drift between them. Field order is part of the format: do not reorder.
 */

export interface IssuedPrescription {
    prescriptionId: string;
    patientName: string;
    doctorName: string;
    medication: string;
    dosage: string;
    instructions: string;
    timestamp: string;
    price: number;
    refillsRemaining: number;
    paymentStatus: string;
}

/** Payment status every prescription is issued with (prescription.controller.ts createPrescription). */
export const ISSUED_PAYMENT_STATUS = 'UNPAID';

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

/**
 * Rebuild the issuance payload from a stored prescription row. Names must already be decrypted. The issued refill
 * count comes from the immutable FHIR resource (dispenseRequest.numberOfRepeatsAllowed), not the live counter.
 */
export function issuedPayloadFromRecord(
    item: Record<string, any>,
    names: { patientName: string; doctorName: string },
): string {
    const issuedRefills = item.resource?.dispenseRequest?.numberOfRepeatsAllowed;
    if (!Number.isInteger(issuedRefills)) throw new Error('PRESCRIPTION_RECORD_INCOMPLETE: issued refill count missing');
    return signedPrescriptionPayload({
        prescriptionId: item.prescriptionId,
        patientName: names.patientName,
        doctorName: names.doctorName,
        medication: item.medication,
        dosage: item.dosage,
        instructions: item.instructions,
        timestamp: item.timestamp,
        price: item.price,
        refillsRemaining: issuedRefills,
        paymentStatus: ISSUED_PAYMENT_STATUS,
    });
}
