// T8-10: the integrity verifier must rebuild exactly the bytes the prescription signer covered. Local keys only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync, sign, verify } from 'node:crypto';

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const { signedPrescriptionPayload, issuedPayloadFromRecord, ISSUED_PAYMENT_STATUS } =
  require('./dist/doctor-service/src/utils/prescription-payload.js');

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaSign = payload => sign('sha256', Buffer.from(payload), privateKey).toString('base64');
const rsaVerify = (payload, sig) => verify('sha256', Buffer.from(payload), publicKey, Buffer.from(sig, 'base64'));

// Mirrors prescription.controller.ts createPrescription: rxData holds encrypted names, the signer gets plaintext ones.
function issue() {
  const rxData = {
    prescriptionId: 'rx-synthetic-1', patientName: 'phi:aes1:k:CIPHER-P', doctorName: 'phi:aes1:k:CIPHER-D',
    medication: 'amoxicillin', dosage: '500 mg', instructions: 'three times daily', timestamp: '2026-12-04T06:00:00.000Z',
    price: 15, refillsRemaining: 2, paymentStatus: 'UNPAID',
  };
  const signed = { ...rxData, patientName: 'Synthetic Patient', doctorName: 'Synthetic Doctor' };
  const stored = { ...rxData, signature: rsaSign(JSON.stringify(signed)), status: 'ISSUED',
    resource: { resourceType: 'MedicationRequest', id: rxData.prescriptionId, dispenseRequest: { numberOfRepeatsAllowed: 2 } } };
  return { rxData, signed, stored };
}

test('the shared builder produces the bytes the controller previously signed', () => {
  const { signed } = issue();
  assert.equal(signedPrescriptionPayload(signed), JSON.stringify(signed));
});

test('a refilled and paid prescription still verifies against its issuance payload', () => {
  const { stored } = issue();
  const later = { ...stored, refillsRemaining: 0, paymentStatus: 'PAID', status: 'COLLECTED' };
  const payload = issuedPayloadFromRecord(later, { patientName: 'Synthetic Patient', doctorName: 'Synthetic Doctor' });
  assert.equal(rsaVerify(payload, later.signature), true);
  assert.equal(ISSUED_PAYMENT_STATUS, 'UNPAID');
});

test('tampered clinical fields fail verification', () => {
  const { stored } = issue();
  const tampered = { ...stored, dosage: '5000 mg' };
  const payload = issuedPayloadFromRecord(tampered, { patientName: 'Synthetic Patient', doctorName: 'Synthetic Doctor' });
  assert.equal(rsaVerify(payload, tampered.signature), false);
});

test('the old verifier input (the FHIR resource) never matched the signature', () => {
  const { stored } = issue();
  assert.equal(rsaVerify(JSON.stringify(stored.resource), stored.signature), false);
});

test('a row without the issued refill count is reported, not silently verified', () => {
  const { stored } = issue();
  const incomplete = { ...stored, resource: {} };
  assert.throws(() => issuedPayloadFromRecord(incomplete, { patientName: 'a', doctorName: 'b' }), /PRESCRIPTION_RECORD_INCOMPLETE/);
});
