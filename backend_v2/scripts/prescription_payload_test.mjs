// T8-10: the integrity verifier must rebuild exactly the bytes the prescription signer covered. Local keys only.
// Stored rows go through the real DynamoDB marshaller with the service's options (shared/aws-config.ts), so empty
// and omitted fields are stored exactly as in production.
import './fixtures/no-cloud.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync, sign, verify } from 'node:crypto';

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const { signedPrescriptionPayload, issuedPayloadCandidates, ISSUED_PAYMENT_STATUS } =
  require('./dist/doctor-service/src/utils/prescription-payload.js');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaSign = payload => sign('sha256', Buffer.from(payload), privateKey).toString('base64');
const rsaVerify = (payload, sig) => verify('sha256', Buffer.from(payload), publicKey, Buffer.from(sig, 'base64'));
const anyVerifies = (payloads, sig) => payloads.some(p => rsaVerify(p, sig));
const store = row => unmarshall(marshall(row, { removeUndefinedValues: true, convertEmptyValues: true }));
const encrypt = value => (value ? `phi:aes1:k:CIPHER-${value}` : value);
const decrypt = value => (value ? value.replace('phi:aes1:k:CIPHER-', '') : value);

// Mirrors prescription.controller.ts createPrescription: names encrypted with encryptPHI (empty stays empty), the
// signer gets the request's own names, refills = Number(refills) || 2, and the FHIR resource repeats that count.
function issue(body = {}) {
  const req = { patientName: 'Synthetic Patient', doctorName: 'Synthetic Doctor', dosage: '500 mg',
    instructions: 'three times daily', refills: 2, ...body };
  const refills = Number(req.refills) || 2;
  const rxData = {
    prescriptionId: 'rx-synthetic-1', patientName: encrypt(req.patientName || ''), doctorName: encrypt(req.doctorName || ''),
    medication: 'amoxicillin', dosage: req.dosage, instructions: req.instructions, timestamp: '2026-12-04T06:00:00.000Z',
    price: 15, refillsRemaining: refills, paymentStatus: 'UNPAID',
  };
  const signed = { ...rxData, patientName: req.patientName, doctorName: req.doctorName };
  const stored = store({ ...rxData, signature: rsaSign(JSON.stringify(signed)), status: 'ISSUED',
    resource: { resourceType: 'MedicationRequest', id: rxData.prescriptionId, dispenseRequest: { numberOfRepeatsAllowed: refills } } });
  return { signed, stored };
}
const candidates = (row, owners) => issuedPayloadCandidates(row, { patientName: decrypt(row.patientName || ''), doctorName: decrypt(row.doctorName || '') }, owners);

test('the shared builder produces the bytes the controller previously signed', () => {
  const { signed } = issue();
  assert.equal(signedPrescriptionPayload(signed), JSON.stringify(signed));
  const { signed: sparse } = issue({ patientName: undefined, dosage: undefined, instructions: '' });
  assert.equal(signedPrescriptionPayload(sparse), JSON.stringify(sparse));
});

test('a refilled and paid prescription still verifies against its issuance payload', () => {
  const { stored } = issue();
  const later = { ...stored, refillsRemaining: 0, paymentStatus: 'PAID', status: 'COLLECTED' };
  assert.equal(anyVerifies(candidates(later), later.signature), true);
  assert.equal(ISSUED_PAYMENT_STATUS, 'UNPAID');
});

test('omitted or empty names, dosage and instructions still verify after storage', () => {
  for (const body of [
    { patientName: undefined }, { patientName: '' }, { doctorName: undefined, patientName: '' },
    { dosage: undefined }, { dosage: '' }, { instructions: '' }, { instructions: undefined, dosage: '' },
  ]) {
    const { stored } = issue(body);
    assert.equal(anyVerifies(candidates(stored), stored.signature), true, JSON.stringify(body));
  }
});

test('a fractional refill count verifies (the request schema accepts it)', () => {
  const { stored } = issue({ refills: '1.5' });
  assert.equal(anyVerifies(candidates(stored), stored.signature), true);
});

test('tampered clinical fields fail verification', () => {
  const { stored } = issue();
  for (const change of [{ dosage: '5000 mg' }, { medication: 'oxycodone' }, { price: 1 }, { instructions: null }]) {
    const tampered = { ...stored, ...change };
    assert.equal(anyVerifies(candidates(tampered), tampered.signature), false, JSON.stringify(change));
  }
});

test('the old verifier input (the FHIR resource) never matched the signature', () => {
  const { stored } = issue();
  assert.equal(rsaVerify(JSON.stringify(stored.resource), stored.signature), false);
});

test('rows that cannot be checked are reported as such, not as tampering', () => {
  const { stored } = issue();
  assert.throws(() => candidates({ ...stored, resource: {} }), /PRESCRIPTION_RECORD_INCOMPLETE/);
  // T8-19: an erasure marker counts only when the named person's record confirms the erasure.
  const erasedDoctor = { doctor: { doctorId: 'test-doctor', verificationStatus: 'DELETED' } };
  const erasedPatient = { patient: { patientId: 'test-patient', status: 'ERASED_WITH_RETENTION' } };
  assert.throws(() => candidates({ ...stored, doctorName: 'ANONYMIZED_DOCTOR' }, erasedDoctor), /PRESCRIPTION_ERASED/);
  assert.throws(() => candidates({ ...stored, patientName: 'ANONYMIZED_GDPR' }, erasedPatient), /PRESCRIPTION_ERASED/);
  assert.throws(() => candidates({ ...stored, patientName: 'ANONYMIZED_GDPR' }, { patient: { patientId: 'test-patient',
    erasure: { requestId: 'req-1' }, erasureApproval: { requestId: 'req-1', decision: 'APPROVED' } } }),
    /PRESCRIPTION_ERASED/, 'an approved erasure still in progress');
  assert.throws(() => candidates({ ...stored, doctorName: 'ANONYMIZED_DOCTOR' }, { doctor: { doctorId: 'test-doctor', erasureStartedAt: 1 } }), /PRESCRIPTION_ERASED/);
});

test('an erasure marker the patient or doctor record does not confirm is reported as tampering (T8-19)', () => {
  const { stored } = issue();
  for (const [row, owners] of [
    [{ ...stored, patientName: 'ANONYMIZED_GDPR' }, {}],
    [{ ...stored, patientName: 'ANONYMIZED_GDPR' }, { patient: { patientId: 'test-patient', status: 'active' } }],
    // Phase 4 review #4: reviewErasure writes erasureApproval for a refusal too; a refused or stale approval confirms nothing.
    [{ ...stored, patientName: 'ANONYMIZED_GDPR' }, { patient: { patientId: 'test-patient', erasure: { requestId: 'req-1' },
      erasureApproval: { requestId: 'req-1', decision: 'REFUSED' } } }],
    [{ ...stored, patientName: 'ANONYMIZED_GDPR' }, { patient: { patientId: 'test-patient', erasure: { requestId: 'req-2' },
      erasureApproval: { requestId: 'req-1', decision: 'APPROVED' } } }],
    [{ ...stored, patientName: 'ANONYMIZED_GDPR' }, { patient: { patientId: 'test-patient', erasureApproval: {} } }],
    [{ ...stored, doctorName: 'ANONYMIZED_DOCTOR' }, { doctor: { doctorId: 'test-doctor', verificationStatus: 'APPROVED' } }],
    [{ ...stored, patientName: 'ANONYMIZED_GDPR', doctorName: 'ANONYMIZED_DOCTOR' }, { patient: { status: 'ERASED_WITH_RETENTION' } }],
  ]) assert.throws(() => candidates(row, owners), /PRESCRIPTION_TAMPERED/, JSON.stringify(owners));
});
