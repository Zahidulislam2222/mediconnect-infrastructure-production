import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.TABLE_GRAPH = 'test-graph';
process.env.DYNAMO_TABLE = 'test-patients';
process.env.TABLE_PATIENTS = 'test-patients';
process.env.DYNAMO_TABLE_VITALS = 'test-vitals';
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const express = require('express');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const { getVitals } = require('./dist/patient-service/src/modules/iot/vitals.js');
const blueButton = require('./dist/patient-service/src/modules/clinical/blue-button.controller.js');

test('Blue Button reads, status and disconnect deny non-owners before any database or token access', async () => {
  const access = mock.method(aws, 'getRegionalClient', () => { throw new Error('Unauthorized database access'); });
  let user = { id: 'test-other-patient', region: 'EU' };
  const app = express(); app.use((req, _res, next) => { req.user = user; next(); });
  const actions = ['getBlueButtonPatient', 'getBlueButtonEOB', 'getBlueButtonCoverage', 'getBlueButtonStatus', 'disconnectBlueButton'];
  for (const action of actions) app.get(`/${action}/:patientId`, blueButton[action]);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    for (user of [{ id: 'test-other-patient', region: 'EU' }, { id: 'test-doctor', region: 'EU', isDoctor: true }, { id: 'test-admin', region: 'EU', isAdmin: true }]) {
      for (const action of actions) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/${action}/test-patient`);
        assert.equal(response.status, 403, action);
      }
    }
    assert.equal(access.mock.callCount(), 0);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

test('Vitals enforce patient relationship, record state, real measurements, bounded limits and persisted read audit', async () => {
  let user = { id: 'test-other-patient', region: 'EU' };
  let decision, stopped; let linked = false, erasureState = undefined, auditFails = false;
  let rows = [{ timestamp: '2026-01-01T00:00:00Z' }];
  let vitalsQueries = 0;
  mock.method(aws, 'getRegionalClient', region => {
    assert.equal(region, 'EU');
    return { send: async command => {
      if (command.input.TableName === process.env.DYNAMO_TABLE_DOCTORS) return { Item: { verificationStatus: 'APPROVED' } };
      if (command.constructor.name === 'QueryCommand') { vitalsQueries++; return { Items: rows }; }
      if (command.input.TableName === process.env.TABLE_GRAPH) {
        assert.deepEqual(command.input.Key, { PK: 'PATIENT#test-patient', SK: `DOCTOR#${user.id}` });
        return { Item: linked ? { relationship: 'isTreatedBy' } : undefined };
      }
      return { Item: { isIdentityVerified: true, erasure: { requestId: 'r1', state: erasureState, ...stopped }, erasureApproval: decision && { requestId: 'r1', decision } } };
    } };
  });
  mock.method(audit, 'writeAuditLog', async (_actor, _subject, _action, _details, metadata) => {
    assert.equal(metadata.requirePersistence, true);
    if (auditFails) throw new Error('test audit failure');
  });
  const app = express(); app.use((req, _res, next) => { req.user = user; next(); });
  app.get('/vitals', getVitals);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const request = (limit = '1') => fetch(`http://127.0.0.1:${server.address().port}/vitals?patientId=test-patient&limit=${limit}`, { headers: { 'x-user-region': 'EU' } });
  try {
    assert.equal((await request()).status, 403); assert.equal(vitalsQueries, 0);
    user = { id: 'test-doctor', region: 'EU', isDoctor: true };
    assert.equal((await request()).status, 403); assert.equal(vitalsQueries, 0);
    linked = true;
    const missing = await request(); assert.equal(missing.status, 200);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    const missingBody = await missing.json(); assert.equal(missingBody.fhirBundle.total, 0); assert.deepEqual(missingBody.fhirBundle.entry, []);
    rows = [{ timestamp: '2026-01-01T00:00:00Z', heartRate: 0, temperature: 36.5 }, { heartRate: 'bad' }];
    const present = await request(); assert.equal(present.status, 200);
    const { fhirBundle } = await present.json();
    assert.equal(fhirBundle.total, 2); assert.equal(fhirBundle.entry[0].resource.valueQuantity.value, 0, 'An actual recorded zero is retained');
    for (const entry of fhirBundle.entry) assert.match(entry.fullUrl, /^urn:uuid:[0-9a-f-]{36}$/);
    user = { id: 'test-patient', region: 'EU' };
    assert.equal((await request()).status, 200);
    for (erasureState of ['IN_PROGRESS', 'RETRY_REQUIRED', 'COMPLETED']) assert.equal((await request()).status, 403);
    // An approval alone keeps nobody out: nothing starts the erasure by itself, and the doctors still treat this person.
    erasureState = 'REVIEW_REQUIRED'; assert.equal((await request()).status, 200, 'asked for, not decided');
    decision = 'REFUSED'; assert.equal((await request()).status, 200); decision = 'APPROVED'; assert.equal((await request()).status, 200);
    // Stopped at an owed refund with nothing of the record touched: still open. Any other stop, or a later one, is not.
    for (const [failedStage, completed, status] of [['refund-owed', ['subscription'], 200], ['refund-owed', ['subscription', 'appointments'], 403], ['subscription', [], 403], ['refund-owed', undefined, 403]]) {
      erasureState = 'RETRY_REQUIRED'; stopped = { failedStage, completed }; assert.equal((await request()).status, status, JSON.stringify(stopped));
    }
    erasureState = undefined; decision = undefined; stopped = undefined;
    for (const limit of ['-1', '0', 'NaN', '1.5', '999999']) assert.equal((await request(limit)).status, 400);
    auditFails = true;
    const unavailable = await request(); assert.equal(unavailable.status, 503);
    assert.equal(JSON.stringify(await unavailable.json()).includes('36.5'), false);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

// T8-27: the verified-requester gate must not lock a patient out of their own record. A new patient has no row (404
// lets the hub register them) and an unverified one must still read their own profile to reach identity verification.
test('Patient profile read: own record before verification, other records still gated', async () => {
  const controller = require('./dist/patient-service/src/controllers/patient.controller.js');
  const crypto = require('./dist/shared/kms-crypto.js');
  let user = { id: 'test-new-patient', region: 'US' };
  // Review 3 #1 and #3: admin ids on the row and a photo value naming another user's object never come back.
  const rows = { 'test-unverified': { patientId: 'test-unverified', name: 'enc-name', isIdentityVerified: false,
      suspendedBy: 'admin-1', reactivatedBy: 'admin-2', avatar: 'patient/test-verified/id_card.jpg?x=test-unverified',
      // Review 4 F1: the erasure review records hold the reviewing administrator's id as well.
      erasureApproval: { requestId: 'r1', decision: 'REFUSED', reviewedBy: 'admin-3', reviewedAt: '2026-12-01T00:00:00Z' },
      erasureReviews: [{ requestId: 'r1', decision: 'REFUSED', reviewedBy: 'admin-4' }] },
    'test-verified': { patientId: 'test-verified', name: 'enc-name', isIdentityVerified: true, suspendReason: 'text of an administrator' } };
  let doctorApproved = false, relationship = false; const reads = []; const audits = [];
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    const { TableName, Key } = command.input;
    // Only the care link counts: a former doctor still has a row of the visit that was missed or refunded.
    if (command.constructor.name === 'QueryCommand') return { Items: [{ appointmentId: 'a1', status: 'CANCELLED_NO_SHOW' }] };
    if (Key.PK) return { Item: relationship ? { relationship: 'isTreatedBy' } : undefined };
    if (Key.doctorId) return { Item: doctorApproved ? { verificationStatus: 'APPROVED' } : { verificationStatus: 'PENDING' } };
    reads.push(Key.patientId); return { Item: rows[Key.patientId] ? { ...rows[Key.patientId] } : undefined };
  } }));
  mock.method(crypto, 'decryptPHI', async fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v && 'Synthetic Name'])));
  // A real client with synthetic static keys: signing is local, so an own photo really yields a signed link.
  const { S3Client } = require('@aws-sdk/client-s3');
  mock.method(aws, 'getRegionalS3Client', () => new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret' } }));
  mock.method(audit, 'writeAuditLog', async (actor, subject, action) => { audits.push(`${actor}>${subject}:${action}`); });
  const app = express(); app.use((req, _res, next) => { req.user = user; next(); });
  app.get('/patients/:id', controller.getPatientById);
  app.get('/profile/:id', controller.getProfile);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const read = id => fetch(`http://127.0.0.1:${server.address().port}/patients/${id}`, { headers: { 'x-user-region': 'US' } });
  try {
    assert.equal((await read('test-new-patient')).status, 404, 'missing own profile must allow registration');
    user = { id: 'test-unverified', region: 'US' };
    const own = await read('test-unverified'); assert.equal(own.status, 200);
    const body = await own.json(); assert.equal(body.isIdentityVerified, false); assert.equal(body.name, 'Synthetic Name');
    const profile = await (await fetch(`http://127.0.0.1:${server.address().port}/profile/test-unverified`, { headers: { 'x-user-region': 'US' } })).json();
    for (const [route, seen] of [['GET /patients/:id', body], ['profile read', profile]]) {
      assert.equal(seen.patientId, 'test-unverified', route);
      assert.equal('suspendedBy' in seen || 'reactivatedBy' in seen, false, `${route}: admin ids stay internal`);
      assert.doesNotMatch(JSON.stringify(seen), /admin-\d/, `${route}: no administrator id anywhere in the answer`);
      assert.deepEqual(seen.erasureApproval, { requestId: 'r1', decision: 'REFUSED', reviewedAt: '2026-12-01T00:00:00Z' },
        `${route}: the patient still sees the decision, only the reviewer id is removed`);
      assert.deepEqual(seen.erasureReviews, [{ requestId: 'r1', decision: 'REFUSED' }], route);
      assert.equal(seen.erasureReviews.length, 1, route);
      assert.equal(seen.avatar, null, `${route}: another user's object is never signed as the photo`);
    }
    rows['test-unverified'].avatar = 'patient/test-unverified/profile_picture.png';
    const ownPhoto = await (await read('test-unverified')).json();
    assert.match(String(ownPhoto.avatar), /\/patient\/test-unverified\/profile_picture\.png\?.*X-Amz-Signature=/, 'the own photo is signed');
    rows['test-unverified'].avatar = 'https://photos.example/a.jpg';
    assert.equal((await (await read('test-unverified')).json()).avatar, 'https://photos.example/a.jpg', 'an older external URL is returned as stored');
    delete rows['test-unverified'].avatar;
    assert.ok(audits.includes('test-unverified>test-unverified:READ_PATIENT_BY_ID'), 'own read is audited');
    reads.length = 0;
    assert.equal((await read('test-verified')).status, 403, 'unverified patient cannot read another patient');
    assert.equal(reads.includes('test-verified'), false, 'the other patient row is never read');
    user = { id: 'test-verified', region: 'US' };
    reads.length = 0;
    assert.equal((await read('test-unverified')).status, 403, 'verified patient cannot read another patient');
    assert.equal(reads.includes('test-unverified'), false, 'the other patient row is never read');
    user = { region: 'US' };
    assert.equal((await read('undefined')).status, 403, 'a requester without an id never gets the own-record path');
    user = { id: 'test-unverified', region: 'US', isDoctor: true };
    assert.equal((await read('test-unverified')).status, 200, 'a doctor who is also a patient reads their own patient record');
    user = { id: 'test-doctor', region: 'US', isDoctor: true };
    relationship = true; assert.equal((await read('test-verified')).status, 403, 'a doctor who is not approved'); relationship = false;
    doctorApproved = true;
    assert.equal((await read('test-verified')).status, 403, 'an approved doctor without a care link, although a missed visit exists');
    relationship = true;
    const treated = await read('test-verified'); assert.equal(treated.status, 200, 'approved doctor with a care link');
    assert.equal('suspendReason' in await treated.json(), false, 'what an administrator wrote stays internal');
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

// Phase 4 review 5: the list of a patient's record links (readable by the patient) does not name the staff member
// who linked the records.
test('record links: the linking staff id is not returned', async () => {
  const { getPatientLinks } = require('./dist/patient-service/src/modules/clinical/mpi.controller.js');
  mock.method(aws, 'getRegionalClient', () => ({ send: async () => ({ Items: [{ linkId: 'l1', linkType: 'duplicate', status: 'active',
    sourcePatientId: 'test-patient', targetPatientId: 'test-patient-2', linkedBy: 'admin-9', createdAt: '2026-12-01T00:00:00Z' }] }) }));
  const app = express(); app.use((req, _res, next) => { req.user = { id: 'test-patient', region: 'US' }; next(); });
  app.get('/mpi/links/:patientId', getPatientLinks);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mpi/links/test-patient`, { headers: { 'x-user-region': 'US' } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.entry, [{ linkId: 'l1', type: 'duplicate', status: 'active', source: { reference: 'Patient/test-patient' },
      target: { reference: 'Patient/test-patient-2' }, createdAt: '2026-12-01T00:00:00Z' }]);
    assert.doesNotMatch(JSON.stringify(body), /admin-9/);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

// T7-25: the live table's key is mpiId; a row without it is refused by DynamoDB, so no link could ever be stored.
test('record links: a new link carries the key of the live table; the same or a missing record is refused', async () => {
  const { linkPatients } = require('./dist/patient-service/src/modules/clinical/mpi.controller.js');
  const audit = require('./dist/shared/audit.js'); const keys = JSON.parse(await readFile(new URL('./fixtures/live-dynamodb-keys.json', import.meta.url), 'utf8'));
  const table = Object.values(keys).flatMap(value => [value, ...Object.values(value ?? {})]).find(value => JSON.stringify(value)?.includes('mpiId'));
  assert.ok(table, 'the fixture still names mpiId');
  const written = []; mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => { written.push(command.input.Item); return {}; } }));
  const app = express(); app.use(express.json(), (req, _res, next) => { req.user = { id: 'test-doctor', region: 'US', isDoctor: true }; next(); }); app.post('/mpi/link', linkPatients);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const link = async body => fetch(`http://127.0.0.1:${server.address().port}/mpi/link`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-region': 'US' }, body: JSON.stringify(body) });
  try {
    const response = await link({ sourcePatientId: 'p1', targetPatientId: 'p2' }); assert.equal(response.status, 201);
    assert.ok(written[0].mpiId); assert.equal(written[0].mpiId, (await response.json()).meta.linkId);
    for (const body of [{ sourcePatientId: 'p1', targetPatientId: 'p1' }, { sourcePatientId: 'p1' }, { sourcePatientId: { a: 1 }, targetPatientId: 'p2' }]) assert.equal((await link(body)).status, 400);
    assert.equal(written.length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

// Phase 4 review 2 #1 and #4: a patient's profile photo must be an object directly in their own folder (the old
// "contains my id" test let another user's key through, which the profile read then signed for download), and
// admin ids recorded on the row never come back.
test('patient profile photo: own folder only; admin ids are not returned', async () => {
  const { updateProfile } = require('./dist/patient-service/src/controllers/patient.controller.js');
  const writes = [], audits = [];
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    writes.push(command.input);
    return { Attributes: { patientId: 'test-patient', avatar: command.input.ExpressionAttributeValues?.[':avatar'],
      suspendedBy: 'admin-1', reactivatedBy: 'admin-2', erasureApproval: { decision: 'REFUSED', reviewedBy: 'admin-3' },
      erasureReviews: [{ decision: 'REFUSED', reviewedBy: 'admin-4' }] } };
  } }));
  mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args[2]); });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 'test-patient', region: 'US' }; next(); });
  app.put('/patients/:id', updateProfile);
  app.use((_err, _req, res, _next) => res.status(500).json({ error: 'Internal Server Error' }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const put = async body => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/patients/test-patient`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    for (const avatar of ['patient/test-other/id_card.jpg?x=test-patient', 'doctor/test-doctor/id_card.jpg#test-patient',
      'https://bucket.example/patient/test-other/selfie_verified.jpg?sig=test-patient', 'patient/test-patient/sub/x.jpg']) {
      writes.length = 0;
      const refused = await put({ avatar });
      assert.equal(refused.status, 403, `${avatar}: ${JSON.stringify(refused.body)}`);
      assert.equal(writes.length, 0, `${avatar}: nothing written`);
    }
    assert.deepEqual(audits, Array(4).fill('SPOOF_ATTEMPT'), 'each refusal is audited (review 3 #4)');
    for (const [avatar, stored] of [['patient/test-patient/profile_picture.png', 'patient/test-patient/profile_picture.png'],
      ['https://bucket.example/patient/test-patient/profile_picture.jpg?X-Amz-Signature=1', 'patient/test-patient/profile_picture.jpg']]) {
      writes.length = 0;
      const saved = await put({ avatar });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(writes.at(-1).ExpressionAttributeValues[':avatar'], stored);
      for (const name of writes.at(-1).UpdateExpression.match(/#\w+/g)) assert.ok(writes.at(-1).ExpressionAttributeNames[name], `${name} is defined (DynamoDB refuses the update otherwise)`);
      assert.equal('suspendedBy' in saved.body.profile || 'reactivatedBy' in saved.body.profile, false, 'admin ids stay internal');
      assert.doesNotMatch(JSON.stringify(saved.body), /admin-\d/, 'no administrator id anywhere in the answer (review 4 F1)');
    }
    writes.length = 0;
    const external = await put({ avatar: 'test-patient-initials', preferences: { theme: 'dark' } });
    assert.equal(external.status, 200, JSON.stringify(external.body));
    assert.equal(Object.values(writes.at(-1).ExpressionAttributeValues ?? {}).includes('test-patient-initials'), false,
      'a value that is no stored object is not saved as the photo');
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

test('the HL7 interface is for administrators: nobody else can file or list messages (found 2026-12-23)', async () => {
  const auth = require('./dist/patient-service/src/middleware/auth.middleware.js');
  let user, calls = 0;
  mock.method(auth, 'authMiddleware', (req, _res, next) => { req.user = user; next(); });
  mock.method(audit, 'writeAuditLog', async () => undefined);
  mock.method(aws, 'getRegionalClient', () => ({ send: async () => { calls++; return { Items: [] }; } }));
  const router = require('./dist/patient-service/src/routes/patient.routes.js').default;
  const app = express(); app.use(express.json()); app.use(router);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`, headers = { 'content-type': 'application/json', 'x-user-region': 'EU' };
  const send = () => fetch(`${url}/hl7/receive`, { method: 'POST', headers, body: JSON.stringify({ message: 'MSH|^~\\&|LAB|LAB1|MC|MC|20260101||ZZZ^Z01|1|P|2.5.1' }) });
  try {
    for (user of [{ id: 'test-patient', sub: 'test-patient', region: 'EU' }, { id: 'test-doctor', sub: 'test-doctor', region: 'EU', isDoctor: true }]) {
      assert.equal((await send()).status, 403); assert.equal((await fetch(`${url}/hl7/messages`, { headers })).status, 403);
    }
    assert.equal(calls, 0, 'nothing read or stored');
    user = { id: 'test-admin', sub: 'test-admin', region: 'EU', isAdmin: true };
    assert.equal((await send()).status, 422, 'an unknown message type is refused by the handler itself');
    assert.equal((await fetch(`${url}/hl7/messages`, { headers })).status, 200);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

test('a case report is found on a later page: DynamoDB cuts the page before it filters (found 2026-12-23)', async () => {
  const pages = [{ Items: [], LastEvaluatedKey: { at: 1 } }, { Items: [{ reportId: 'ecr-1', authorId: 'test-doctor', patientId: 'test-patient' }] }]; const starts = [];
  mock.method(audit, 'writeAuditLog', async () => undefined);
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => { assert.equal(input.Limit, undefined); starts.push(input.ExclusiveStartKey); return input.ExclusiveStartKey ? pages[1] : pages[0]; } }));
  const { getECR } = require('./dist/patient-service/src/modules/clinical/ecr.controller.js');
  const app = express(); app.use((req, _res, next) => { req.user = { id: 'test-doctor', region: 'EU', isDoctor: true }; next(); }); app.get('/ecr/:reportId', getECR);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/ecr/ecr-1`, { headers: { 'x-user-region': 'EU' } });
    assert.equal(response.status, 200, await response.text()); assert.deepEqual(starts, [undefined, { at: 1 }]);
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

// Found 2026-12-23 when the route test began to call every write as a permitted person: the handler read a `role` that the
// sign-in never sets, so an alert by the treating doctor was always refused.
test('emergency alert: the patient and the doctor who treats them; nobody else', async () => {
  const { triggerEmergency } = require('./dist/patient-service/src/modules/iot/emergency.js');
  let user, linked, doctor, stored; const audits = [];
  mock.method(audit, 'writeAuditLog', async (_actor, _subject, action) => { audits.push(action); });
  mock.method(require('./dist/shared/event-bus.js'), 'publishEvent', async () => {});
  let refused = false;
  mock.method(aws, 'getRegionalSNSClient', () => ({ send: async () => { if (refused) throw new Error('test: not allowed'); return {}; } }));
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
    if (input.Item) { stored.push(input.Item); return {}; }
    if (input.TableName === process.env.DYNAMO_TABLE_DOCTORS) return { Item: doctor };
    if (input.TableName === process.env.TABLE_GRAPH) return { Item: linked ? { relationship: 'isTreatedBy' } : undefined };
    return { Item: { isIdentityVerified: true, status: 'SUSPENDED' } };
  } }));
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.user = user; next(); }); app.post('/emergency', triggerEmergency);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const press = async () => { stored = []; audits.length = 0; const { status } = await fetch(`http://127.0.0.1:${server.address().port}/emergency`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-region': 'EU' }, body: JSON.stringify({ patientId: 'test-patient', heartRate: 0, type: 'MANUAL_OVERRIDE' }) }); return [status, stored.length]; };
  process.env.SNS_TOPIC_ARN_EU = 'test-topic';
  const treating = { id: 'test-doctor', region: 'EU', isDoctor: true };
  try {
    user = { id: 'test-patient', region: 'EU', isPatient: true }; assert.deepEqual(await press(), [201, 1], 'also when the account is suspended');
    process.env.SNS_TOPIC_ARN_EU = ''; assert.deepEqual([...await press(), audits.includes('EMERGENCY_NOT_DISPATCHED')], [503, 1, true], 'recorded, but nobody was told');
    process.env.SNS_TOPIC_ARN_EU = 'test-topic'; refused = true;
    assert.deepEqual([...await press(), audits.includes('EMERGENCY_NOT_DISPATCHED'), audits.includes('EMERGENCY_DISPATCH')], [503, 1, true, false], 'the channel refused the message'); refused = false;
    process.env.SNS_TOPIC_ARN_EU = 'test-topic';
    for (const [who, link, state, expected] of [[treating, true, 'APPROVED', [201, 1]], [treating, false, 'APPROVED', [403, 0]], [treating, true, 'SUSPENDED', [403, 0]],
      [treating, true, 'PENDING_OFFICER_APPROVAL', [403, 0]], [{ id: 'test-other-patient', region: 'EU', isPatient: true }, false, 'APPROVED', [403, 0]]]) {
      user = who; linked = link; doctor = { verificationStatus: state, isIdentityVerified: true };
      assert.deepEqual(await press(), expected, `${who.id} ${link} ${state}`);
      assert.equal(audits.includes('UNAUTHORIZED_EMERGENCY'), expected[0] === 403);
    }
  } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
});

// D-47, 2026-12-23: the file went to the wrong address, under a wrong field name and without the caller's sign-in, so no scan
// was ever stored. The real handler of both services against a stand-in imaging service that checks all three.
for (const service of ['patient', 'doctor']) test(`${service}-service: a scan reaches the imaging service with the caller's own sign-in and lands in their record`, async () => {
  const from = createRequire(new URL(`../${service}-service/package.json`, import.meta.url)), multer = from('multer'), web = from('express');
  const awsOf = from('./dist/shared/aws-config.js'), auditOf = from('./dist/shared/audit.js'), stored = [];
  const { uploadDicom } = from(`./dist/${service}-service/src/modules/clinical/imaging.controller.js`);
  mock.method(auditOf, 'writeAuditLog', async () => {});
  let closed = false;
  mock.method(awsOf, 'getRegionalClient', region => ({ send: async ({ input }) => {
    const [{ ConditionCheck }, { Put }] = input.TransactItems; assert.deepEqual([ConditionCheck.TableName, ConditionCheck.Key], [process.env.TABLE_PATIENTS, { patientId: 'test-patient' }]);
    if (closed) throw Object.assign(new Error('test'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
    stored.push([region, Put.Item]); return {};
  } }));
  let answer = [200, { success: true, fhirResource: { resourceType: 'ImagingStudy' } }]; const seen = [];
  const imaging = web(); imaging.post('/api/v1/upload', multer().single('file'), (req, res) => { seen.push([req.headers.authorization, req.headers['x-user-region'], req.file?.buffer.toString(), req.file?.originalname]); if (answer) res.status(answer[0]).json(answer[1]); });
  const app = web(); app.post('/upload-scan', (req, _res, next) => { req.user = { sub: 'test-patient', id: 'test-patient', region: 'EU' }; next(); }, multer().single('dicom'), uploadDicom);
  const servers = await Promise.all([imaging, app].map(async one => { const server = one.listen(0, '127.0.0.1'); await once(server, 'listening'); return server; }));
  process.env.DICOM_SERVICE_URL = `http://127.0.0.1:${servers[0].address().port}`;
  const send = async (withFile = true) => { const form = new FormData(); if (withFile) form.append('dicom', new Blob(['scan']), 'ct.dcm');
    const response = await fetch(`http://127.0.0.1:${servers[1].address().port}/upload-scan`, { method: 'POST', body: form, headers: { authorization: 'Bearer test-token' } }); return [response.status, await response.json()]; };
  try {
    assert.equal((await send())[0], 200); assert.deepEqual(seen, [['Bearer test-token', 'EU', 'scan', 'ct.dcm']]);
    assert.deepEqual([stored.length, stored[0][0], stored[0][1].patientId, stored[0][1].type, stored[0][1].resource.resourceType], [1, 'EU', 'test-patient', 'IMAGING_STUDY', 'ImagingStudy']);
    answer = [403, { detail: 'ACCOUNT_CLOSING' }]; assert.deepEqual(await send(), [403, { error: 'ACCOUNT_CLOSING' }]);
    answer = [400, { detail: 'This is not a DICOM file.' }]; assert.equal((await send())[0], 400);
    for (answer of [[500, { detail: 'secret detail' }], [200, {}]]) { const [status, body] = await send(); assert.deepEqual([status, body], [500, { error: 'Failed to process DICOM' }]); }
    answer = [429, { error: 'Too many requests.' }]; assert.deepEqual(await send(), [429, { error: 'Too many requests.' }]);
    answer = [200, { fhirResource: { resourceType: 'ImagingStudy' } }]; closed = true; assert.deepEqual([(await send())[0]], [403], 'closed while the scan was stored'); closed = false;
    process.env.DICOM_UPLOAD_TIMEOUT_MS = '50'; answer = undefined; assert.equal((await send())[0], 500, 'an imaging service that never answers'); process.env.DICOM_UPLOAD_TIMEOUT_MS = '60000';
    assert.equal((await send(false))[0], 400); assert.equal(stored.length, 1, 'only the accepted scan is recorded');
  } finally { for (const server of servers) { server.closeAllConnections(); server.close(); } mock.restoreAll(); }
});
