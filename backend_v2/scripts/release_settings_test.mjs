// The list a release needs (scripts/release_settings.mjs). Review of cb82992: the hand-written one had left out settings
// without which a service does not start or a function of it fails.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { settingsReadBy } from './release_settings.mjs';

const script = fileURLToPath(new URL('./release_settings.mjs', import.meta.url));
const compare = (service, names) => spawnSync(process.execPath, [script, service], { encoding: 'utf8',
  input: JSON.stringify({ spec: { template: { spec: { containers: [{ env: names.map(name => ({ name, value: 'not-to-be-shown' })) }] } } } }) });

test('each service lists the settings it reads, and not those of other services', () => {
  for (const [service, reads, not] of [
    ['booking-service', ['BOOKING_PAYMENT_RATE_LIMIT_PER_MINUTE', 'TABLE_TRANSACTIONS', 'STRIPE_LIVE_MODE_ALLOWED'], ['ASSISTANT_ENABLED', 'DICOM_UPLOAD_TIMEOUT_MS']],
    ['communication-service', ['AI_PROMPT_MAX_LENGTH', 'ASSISTANT_ENABLED', 'TABLE_APPOINTMENTS'], ['BOOKING_RATE_LIMIT_PER_MINUTE']],
    ['doctor-service', ['DOCTOR_REVIEW_LINK_SECONDS', 'DICOM_UPLOAD_TIMEOUT_MS'], ['ASSISTANT_ENABLED', 'PRIVACY_UPLOAD_SETTLE_SECONDS']],
    ['patient-service', ['PRIVACY_UPLOAD_SETTLE_SECONDS', 'DICOM_UPLOAD_TIMEOUT_MS'], ['ASSISTANT_ENABLED']],
    ['dicom-service', ['TABLE_PATIENTS', 'BUCKET_NAME_DICOM'], ['TABLE_TRANSACTIONS']],
    ['admin-service', ['PHI_DATA_KEY_PARAMETER', 'TABLE_TRANSACTIONS'], ['BUCKET_NAME_DICOM']],
  ]) {
    const found = settingsReadBy(service);
    assert.deepEqual(reads.filter(name => !found.includes(name)), [], service); assert.deepEqual(not.filter(name => found.includes(name)), [], service);
  }
});

test('only what the running service lacks is named, and no value is shown', () => {
  const all = settingsReadBy('dicom-service'), result = compare('dicom-service', all.filter(name => name !== 'TABLE_PATIENTS'));
  assert.deepEqual([result.status, result.stdout.trim()], [0, 'TABLE_PATIENTS'], result.stderr);
  assert.equal(compare('dicom-service', all).stdout.trim(), 'Nothing is missing.');
  assert.equal(compare('../dicom-service', all).status, 2);
});
