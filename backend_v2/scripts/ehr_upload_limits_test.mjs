// T8-50: an EHR upload link is issued only for allowlisted content types, and binds the declared type (and the size,
// when the client states it) into the signature, so S3 refuses a different or larger upload. Presigning is local:
// fake credentials, no network request.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] && match[2] !== 'replace-me' ? match[2] : `test-${match[1].toLowerCase().replaceAll('_', '-')}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const { S3Client } = require('@aws-sdk/client-s3');
const aws = require('./dist/shared/aws-config.js');
const access = require('./dist/shared/patient-access-http.js');
const audit = require('./dist/shared/audit.js');
const { getUploadUrl } = require('./dist/doctor-service/src/modules/clinical/ehr.controller.js');

let patient = {}, patientReads = [];
const patientRow = () => mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => { patientReads.push(input); return { Item: patient }; } }));
function invoke(body) {
  patientRow();
  mock.method(aws, 'getRegionalS3Client', () => new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret' } }));
  mock.method(access, 'requirePatientClinicalAccess', async () => true);
  const audits = [];
  mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args); });
  return new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { resolve({ status: this.statusCode, body: payload, audits }); } };
    getUploadUrl({ body, user: { sub: 'test-patient', region: 'us-east-1' }, headers: {}, ip: '127.0.0.1', get: () => undefined }, res).catch(reject);
  }).finally(() => mock.restoreAll());
}
const signed = url => new URL(url).searchParams.get('X-Amz-SignedHeaders').split(';');

test('an allowlisted type with its size gets a link that signs both', async () => {
  const { status, body, audits } = await invoke({ patientId: 'test-patient', fileName: 'lab result (1).pdf', fileType: 'application/pdf', fileSize: 1024 });
  assert.equal(status, 200, JSON.stringify(body));
  // Reviews 2 #7 and 3 #2: the audit names the object by its random id and type; a file name can carry PHI.
  assert.equal(audits.length, 1);
  assert.match(audits[0][3], /^Object: [0-9a-f-]{36} \(application\/pdf\)$/);
  assert.doesNotMatch(JSON.stringify(audits), /lab|result/);
  assert.deepEqual(signed(body.uploadUrl).sort(), ['content-length', 'content-type', 'host']);
  assert.match(body.s3Key, /^test-patient\/[0-9a-f-]{36}$/, 'the key holds nothing from the file name');
});

// Reviews of c8a501d and 602512f: a link given out after the approval could be used after the files were deleted.
test('from the approval of an erasure on, no upload link is given out; asked for or refused, it still is', async () => {
  const ask = () => invoke({ patientId: 'test-patient', fileName: 'x.pdf', fileType: 'application/pdf' }), erasure = { requestId: 'r1', state: 'REVIEW_REQUIRED' };
  try {
    for (const [row, status] of [[{ erasure }, 200], [{ erasure, erasureApproval: { requestId: 'r1', decision: 'REFUSED' } }, 200],
      [{ erasure, erasureApproval: { requestId: 'r1', decision: 'APPROVED' } }, 403], [{ status: 'ERASED_WITH_RETENTION' }, 403], [undefined, 403]]) {
      patient = row; const answer = await ask();
      assert.deepEqual([answer.status, Boolean(answer.body.uploadUrl), answer.audits.length], [status, status === 200, status === 200 ? 1 : 0], JSON.stringify(row));
    }
    assert.ok(patientReads.every(read => read.ConsistentRead === true));
  } finally { patient = {}; }
});

test('without a size (current hub) the type is still signed', async () => {
  const { status, body } = await invoke({ patientId: 'test-patient', fileName: 'scan.png', fileType: 'image/png' });
  assert.equal(status, 200);
  assert.deepEqual(signed(body.uploadUrl).sort(), ['content-type', 'host']);
});

test('other types, empty, oversized or non-integer sizes are refused before any link is made', async () => {
  for (const [body, code] of [
    [{ fileType: 'text/html' }, 415], [{ fileType: 'application/x-msdownload' }, 415], [{ fileType: undefined }, 415],
    [{ fileType: 'application/pdf', fileSize: 0 }, 413], [{ fileType: 'application/pdf', fileSize: 20971521 }, 413],
    [{ fileType: 'application/pdf', fileSize: 1.5 }, 413], [{ fileType: 'application/pdf', fileSize: '100' }, 413],
  ]) {
    const result = await invoke({ patientId: 'test-patient', fileName: 'x.pdf', ...body });
    assert.equal(result.status, code, JSON.stringify(body));
    assert.equal(result.body.uploadUrl, undefined);
  }
});

test('the limit also holds through the real route: its body check passes the size on (D-18)', async () => {
  const express = require('express');
  const auth = require('./dist/doctor-service/src/middleware/auth.middleware.js');
  const signIn = (req, _res, next) => { req.user = { id: 'test-patient', sub: 'test-patient', region: 'US', isPatient: true }; next(); };
  for (const guard of ['authMiddleware', 'patientRecordsAuthMiddleware', 'patientOwnedPharmacyAuthMiddleware']) mock.method(auth, guard, signIn);
  mock.method(aws, 'getRegionalS3Client', () => new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret' } }));
  mock.method(access, 'requirePatientClinicalAccess', async () => true); patientRow();
  mock.method(audit, 'writeAuditLog', async () => {});
  const routes = require('./dist/doctor-service/src/modules/clinical/clinical.routes.js');
  const app = express(); app.use(express.json()); app.use(routes.clinicalRoutes ?? routes.default);
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const ask = async fileSize => (await fetch(`http://127.0.0.1:${server.address().port}/ehr`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'request_upload', patientId: 'test-patient', fileName: 'x.pdf', fileType: 'application/pdf', fileSize }) })).status;
  try {
    assert.deepEqual([await ask(1024), await ask(5_000_000_000), await ask('100'), await ask(undefined)], [200, 413, 413, 200]);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});
