// T8-31: the doctor registration schema must accept exactly what the hub sends on a doctor's first sign-in
// (mediconnect-hub src/pages/Auth.tsx strictVerifyAndRedirect -> POST /register-doctor). createDoctor defaults a
// missing specialization, so requiring it rejected every new doctor with 400 "Validation Failed".
import './fixtures/no-cloud.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const { CreateDoctorBody } = require('./dist/shared/validation.js');

const hubBody = {
  name: 'Synthetic Doctor', email: 'doctor@example.test', role: 'doctor',
  consentDetails: { agreedToTerms: true, policyVersion: 'v1.0', timestamp: '2026-12-05T00:00:00.000Z' },
};

test('the hub first-sign-in registration body is accepted', () => {
  const result = CreateDoctorBody.safeParse(hubBody);
  assert.equal(result.success, true, JSON.stringify(result.error?.issues));
});

test('a provided specialization is kept; an empty one is still rejected', () => {
  assert.equal(CreateDoctorBody.parse({ ...hubBody, specialization: 'Cardiology' }).specialization, 'Cardiology');
  assert.equal(CreateDoctorBody.safeParse({ ...hubBody, specialization: '' }).success, false);
  assert.equal(CreateDoctorBody.safeParse({ ...hubBody, specialization: '   ' }).success, false, 'whitespace only');
  assert.equal(CreateDoctorBody.parse({ ...hubBody, specialization: ' Cardiology ' }).specialization, 'Cardiology');
});

test('consent and email are still required', () => {
  const { consentDetails, ...noConsent } = hubBody;
  assert.equal(CreateDoctorBody.safeParse(noConsent).success, false);
  assert.equal(CreateDoctorBody.safeParse({ ...hubBody, consentDetails: { agreedToTerms: false } }).success, false);
  assert.equal(CreateDoctorBody.safeParse({ ...hubBody, email: 'not-an-email' }).success, false);
});
