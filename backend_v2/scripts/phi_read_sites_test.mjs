// T8-80, 2026-12-12: read sites that used stored PHI ciphertext as if it were plain text. Names, dates of birth, phone
// numbers and emails are field-encrypted at rest ("phi:" + ciphertext). Each site below must decrypt (or, where the
// value cannot be read, hide) the value; none may answer or mail ciphertext. In-memory doubles only: decryptPHI
// is replaced, DynamoDB is a fake, notifications are captured; no provider request is made.
import './fixtures/no-cloud.mjs';
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
delete process.env.REDIS_URL;

const patientRequire = createRequire(new URL('../patient-service/package.json', import.meta.url));
const doctorRequire = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const staffRequire = createRequire(new URL('../staff-service/package.json', import.meta.url));
const express = patientRequire('express');
const shared = load => ({ aws: load('./dist/shared/aws-config.js'), audit: load('./dist/shared/audit.js'), kms: load('./dist/shared/kms-crypto.js'),
  notifications: load('./dist/shared/notifications.js') });
const patientShared = shared(patientRequire), doctorShared = shared(doctorRequire), staffShared = shared(staffRequire);
const { generatePatientCDA } = patientRequire('./dist/patient-service/src/modules/clinical/cda.controller.js');
const { getDemographics } = patientRequire('./dist/patient-service/src/controllers/patient.controller.js');
const { getStaffDirectory } = staffRequire('./dist/staff-service/src/controllers/staff.controller.js');
const { notifyPrescriptionIssued, createPrescription } = doctorRequire('./dist/doctor-service/src/modules/clinical/prescription.controller.js');
const { ageInYears } = patientRequire('./dist/shared/patient-age.js');

// The stored format: "phi:aes1:<keyId>:<data>" (shared/kms-crypto.ts). The double "decrypts" by dropping the prefix.
const PREFIX = 'phi:aes1:testkey:';
const enc = value => `${PREFIX}${value}`;
const fakeDecrypt = async fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' && v.startsWith(PREFIX) ? v.slice(PREFIX.length) : v]));
const failingDecrypt = async () => { throw new Error('test: data key unavailable'); };

/** A DynamoDB double over named tables: Get by the table's key, Query by partition key, Scan of all rows. */
function fakeDb(tables) {
  return { send: async command => {
    const input = command.input, kind = command.constructor.name, rows = tables[input.TableName] ?? [];
    if (kind === 'GetCommand') {
      const [[attribute, value]] = Object.entries(input.Key);
      return { Item: structuredClone(rows.find(row => row[attribute] === value)) };
    }
    if (kind === 'QueryCommand') {
      const value = Object.values(input.ExpressionAttributeValues)[0];
      return { Items: structuredClone(rows.filter(row => Object.values(row).includes(value))) };
    }
    if (kind === 'ScanCommand') return { Items: structuredClone(rows) };
    throw new Error(`test fake does not handle ${kind}`);
  } };
}

function serve(handler, user) {
  const app = express();
  app.use((req, _res, next) => { req.user = user; next(); });
  app.get('/', handler);
  app.use((error, _req, res, _next) => res.status(500).json({ error: 'test controlled error' }));
  return app;
}
async function get(app, query = '') {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/${query}`, { headers: { 'x-user-region': 'US' } });
    return { status: response.status, text: await response.text() };
  } finally { server.close(); }
}

afterEach(() => mock.restoreAll());
const reapplyAuditMocks = () => { for (const s of [patientShared, doctorShared, staffShared]) mock.method(s.audit, 'writeAuditLog', async () => undefined); };

test('CDA export (c): demographics are decrypted; a value that cannot be decrypted produces no document', async () => {
  reapplyAuditMocks();
  const PATIENTS = process.env.DYNAMO_TABLE;
  const tables = { [PATIENTS]: [{ patientId: 'test-patient', name: enc('Jane Q Public'), dob: enc('1980-02-01'), phone: enc('+15550100'),
    email: enc('jane@example.test'), gender: 'female',
    resource: { name: [{ text: enc('Jane Q Public'), family: enc('Jane Q Public'), given: [enc('Jane Q Public')] }], birthDate: enc('1980-02-01') } }] };
  mock.method(patientShared.aws, 'getRegionalClient', () => fakeDb(tables));
  mock.method(patientShared.kms, 'decryptPHI', fakeDecrypt);
  // The handler takes the patient from the path (patientFromPath authorizes it in the service router).
  const routed = express();
  routed.use((req, _res, next) => { req.user = { sub: 'test-patient', id: 'test-patient', region: 'US' }; next(); });
  routed.get('/patients/:patientId/cda', generatePatientCDA);
  const server = routed.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/patients/test-patient/cda`;
    const xml = await (await fetch(url, { headers: { 'x-user-region': 'US' } })).text();
    assert.match(xml, /<given>Jane Q<\/given>/);
    assert.match(xml, /<family>Public<\/family>/);
    assert.match(xml, /<birthTime value="19800201/);
    assert.match(xml, /tel:\+15550100/); assert.match(xml, /mailto:jane@example\.test/);
    assert.doesNotMatch(xml, /phi:/, 'no ciphertext in the document');
    patientShared.kms.decryptPHI.mock.mockImplementation(failingDecrypt);
    const failed = await fetch(url, { headers: { 'x-user-region': 'US' } });
    assert.equal(failed.status, 503);
    assert.doesNotMatch(await failed.text(), /phi:|Jane/);
  } finally { server.close(); }
});

test('demographics (d): ages come from the decrypted date of birth; an unreadable data key is 503, not an empty chart', async () => {
  reapplyAuditMocks();
  const PATIENTS = process.env.DYNAMO_TABLE, DOCTORS = process.env.DYNAMO_TABLE_DOCTORS;
  const born = years => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - years, 0, 1); return d.toISOString().slice(0, 10); };
  const tables = {
    [DOCTORS]: [{ doctorId: 'test-doctor', verificationStatus: 'APPROVED' }],
    [PATIENTS]: [
      { patientId: 'p1', role: 'patient', dob: enc(born(25)) }, { patientId: 'p2', role: 'patient', dob: enc(born(45)) },
      { patientId: 'p3', role: 'patient', dob: enc(born(65)) }, { patientId: 'p4', role: 'patient', dob: enc(born(80)) },
      { patientId: 'p5', role: 'patient', dob: born(35) },             // legacy plain value
      { patientId: 'p6', role: 'patient', dob: enc('not-a-date') },     // invalid: left out
      { patientId: 'd1', role: 'doctor', dob: enc(born(50)) },          // not a patient
    ],
  };
  mock.method(patientShared.aws, 'getRegionalClient', () => fakeDb(tables));
  mock.method(patientShared.kms, 'decryptPHI', fakeDecrypt);
  const app = serve(getDemographics, { id: 'test-doctor', sub: 'test-doctor', isDoctor: true, region: 'US' });
  const response = await get(app);
  assert.equal(response.status, 200, response.text);
  const body = JSON.parse(response.text);
  assert.equal(ageInYears(born(25)), 25, 'fixture ages are exact');
  assert.deepEqual(body.demographicData, [{ name: '18-30', value: 1 }, { name: '31-50', value: 2 }, { name: '51-70', value: 1 }, { name: '70+', value: 1 }]);
  assert.equal(body.totalPatients, 5);
  patientShared.kms.decryptPHI.mock.mockImplementation(failingDecrypt);
  tables[PATIENTS] = tables[PATIENTS].filter(row => row.patientId !== 'p5');
  const failed = await get(app);
  assert.equal(failed.status, 503, 'every value unreadable: no false empty chart');
});

test('staff directory (f): encrypted names are read; one that cannot be read is null, never ciphertext, and hides no one else; erased accounts are left out', async () => {
  reapplyAuditMocks();
  const rows = [
    { doctorId: 'd1', name: enc('Dr Encrypted'), specialization: 'Cardiology', verificationStatus: 'APPROVED' },
    { doctorId: 'd2', name: 'Dr Legacy Plain', verificationStatus: 'APPROVED' },
    { doctorId: 'd3', name: 'phi:aes1:otherkey:broken', verificationStatus: 'APPROVED' },
    { doctorId: 'd4', verificationStatus: 'PENDING' },
    { doctorId: 'd5', name: enc(enc('Dr Twice')), verificationStatus: 'APPROVED' },
    { doctorId: 'd6', name: 'ANONYMIZED_GDPR', verificationStatus: 'DELETED' },
    { doctorId: 'd7', name: enc('Dr Leaving'), verificationStatus: 'APPROVED', erasureStartedAt: '2026-12-24T00:00:00.000Z' },
  ];
  const regions = new Set();
  mock.method(staffShared.kms, 'decryptPHI', async (fields, region) => {
    regions.add(region);
    if (Object.values(fields).some(value => value.includes('otherkey'))) return failingDecrypt();
    return fakeDecrypt(fields);
  });
  mock.method(staffShared.aws, 'getRegionalClient', () => ({ send: async command => {
    assert.equal(command.constructor.name, 'ScanCommand');
    return { Items: structuredClone(rows) };
  } }));
  const app = serve(getStaffDirectory, { id: 'test-staff', sub: 'test-staff', region: 'US' });
  const response = await get(app);
  assert.equal(response.status, 200, response.text);
  const body = JSON.parse(response.text);
  assert.deepEqual([...regions], ['US']);
  assert.deepEqual(body.staff.map(s => [s.id, s.name]), [['d1', 'Dr Encrypted'], ['d2', 'Dr Legacy Plain'], ['d3', null], ['d4', null], ['d5', null]]);
  assert.doesNotMatch(response.text, /phi:/);
});

test('prescription email (a): sent to the decrypted address with the stored doctor name; never to or with ciphertext', async () => {
  reapplyAuditMocks();
  const PATIENTS = process.env.TABLE_PATIENTS, DOCTORS = process.env.DYNAMO_TABLE;
  const tables = { [PATIENTS]: [{ patientId: 'test-patient', email: enc('patient@example.test') }], [DOCTORS]: [{ doctorId: 'test-doctor', name: enc('Ana Ruiz') }] };
  const sent = [];
  mock.method(doctorShared.notifications, 'sendNotification', async options => { sent.push(options); });
  mock.method(doctorShared.kms, 'decryptPHI', fakeDecrypt);
  const rx = { patientId: 'test-patient', doctorId: 'test-doctor', prescriptionId: 'test-rx', medication: 'Amoxicillin' };
  await notifyPrescriptionIssued(fakeDb(tables), 'US', rx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].recipientEmail, 'patient@example.test');
  assert.match(sent[0].message, /issued by Dr\. Ana Ruiz/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /phi:/);

  // The name cannot be decrypted: the notice still goes out, naming no one.
  doctorShared.kms.decryptPHI.mock.mockImplementation(async fields => {
    if ('name' in fields) throw new Error('test: name unreadable');
    return fakeDecrypt(fields);
  });
  await notifyPrescriptionIssued(fakeDb(tables), 'US', rx);
  assert.equal(sent.length, 2);
  assert.match(sent[1].message, /issued by your doctor/);

  // The address cannot be decrypted, or there is none: no email at all, and nothing is thrown.
  doctorShared.kms.decryptPHI.mock.mockImplementation(failingDecrypt);
  await notifyPrescriptionIssued(fakeDb(tables), 'US', rx);
  await notifyPrescriptionIssued(fakeDb({}), 'US', rx);
  assert.equal(sent.length, 2, 'no email to an unreadable or missing address');
});

test('a new prescription is signed with the stored names, never the names the browser sent; unreadable names sign nothing', async () => {
  reapplyAuditMocks();
  const PATIENTS = process.env.TABLE_PATIENTS, DOCTORS = process.env.DYNAMO_TABLE;
  const { PDFGenerator } = doctorRequire('./dist/doctor-service/src/utils/pdf-generator.js');
  const GRAPH = process.env.TABLE_GRAPH, treated = { PK: 'PATIENT#test-patient', SK: 'DOCTOR#test-doctor', relationship: 'isTreatedBy' };
  const run = async ({ patient = { patientId: 'test-patient', name: enc('Jane Stored') }, doctor = {}, care = [treated], isDoctor = true, failing, tables = {}, body = {}, decrypt = fakeDecrypt }) => {
    mock.restoreAll(); reapplyAuditMocks();
    const written = [], signed = [];
    const reads = fakeDb({ [PATIENTS]: patient ? [patient] : [],
      [DOCTORS]: [{ doctorId: 'test-doctor', name: enc('Dr Stored'), verificationStatus: 'APPROVED', isIdentityVerified: true, ...doctor }], [GRAPH]: care, ...tables });
    mock.method(doctorShared.aws, 'getRegionalClient', () => ({ send: async command => {
      if (command.constructor.name === 'TransactWriteCommand') { written.push(...command.input.TransactItems); return {}; }
      if (failing && command.input.TableName === failing) throw new Error('test: table down');
      return reads.send(command);
    } }));
    mock.method(doctorShared.kms, 'decryptPHI', decrypt);
    mock.method(doctorShared.kms, 'encryptPHI', async fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, enc(v)])));
    mock.method(doctorShared.notifications, 'sendNotification', async () => undefined);
    mock.method(PDFGenerator.prototype, 'generatePrescriptionPDF', async data => { signed.push(data); return { pdfUrl: 'https://files.example.test/rx.pdf?x=1', signature: 'test-signature' }; });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.user = { sub: 'test-doctor', id: 'test-doctor', region: 'US', isDoctor }; next(); });
    app.post('/', createPrescription);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-region': 'US' },
        body: JSON.stringify({ doctorId: 'test-doctor', patientId: 'test-patient', medication: 'test-med', dosage: '1',
          patientName: 'Patient (name unavailable)', doctorName: 'Someone Else', ...body }) });
      return { status: response.status, text: await response.text(), written, signed };
    } finally { server.close(); }
  };
  const ok = await run({ patient: { patientId: 'test-patient', name: enc('Jane Stored') } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.signed[0].patientName, 'Jane Stored'); assert.equal(ok.signed[0].doctorName, 'Dr Stored');
  const row = ok.written.map(entry => entry.Put?.Item).find(item => item?.prescriptionId);
  assert.equal(row.patientName, enc('Jane Stored')); assert.equal(row.doctorName, enc('Dr Stored'));

  for (const [label, options, status] of [
    ['unknown patient', { patient: null }, 404],
    ['erased patient', { patient: { patientId: 'test-patient', name: 'REMOVED', status: 'ERASED_WITH_RETENTION' } }, 404],
    ['patient whose erasure was approved', { patient: { patientId: 'test-patient', name: enc('Jane Stored'), erasure: { requestId: 'r1', state: 'IN_PROGRESS' }, erasureApproval: { requestId: 'r1', decision: 'APPROVED' } } }, 404],
    ['patient without a name', { patient: { patientId: 'test-patient' } }, 503],
    ['a name encrypted twice', { patient: { patientId: 'test-patient', name: enc(enc('Jane Stored')) } }, 503],
    ['data key unavailable', { patient: { patientId: 'test-patient', name: enc('Jane Stored') }, decrypt: failingDecrypt }, 503],
  ]) {
    const refused = await run(options);
    assert.equal(refused.status, status, label);
    assert.equal(refused.signed.length, 0, `${label}: nothing signed`); assert.equal(refused.written.length, 0, `${label}: nothing stored`);
    assert.doesNotMatch(refused.text, /phi:|Jane/);
  }

  // Found 2026-12-23: the doctor role comes with the sign-up, so a pending or refused doctor could sign for any patient.
  for (const [label, options] of Object.entries({ 'pending doctor': { doctor: { verificationStatus: 'PENDING_OFFICER_APPROVAL' } }, 'refused doctor': { doctor: { verificationStatus: 'REJECTED' } },
    'suspended doctor': { doctor: { verificationStatus: 'SUSPENDED' } }, 'identity not verified': { doctor: { isIdentityVerified: false } }, 'not their patient': { care: [] },
    'another relationship': { care: [{ ...treated, relationship: 'takesMedication' }] }, 'a patient': { isDoctor: false } })) {
    const refused = await run(options);
    assert.equal(refused.status, 403, `${label}: ${refused.text}`); assert.equal(refused.signed.length + refused.written.length, 0, label);
  }
  // A safety check that could not run is not "no problem found".
  for (const failing of [DOCTORS, process.env.TABLE_ALLERGIES, process.env.TABLE_DRUG_INTERACTIONS, process.env.TABLE_PRESCRIPTIONS]) {
    assert.ok(failing); const refused = await run({ failing });
    assert.equal(refused.status, 503, `${failing}: ${refused.text}`); assert.equal(refused.signed.length + refused.written.length, 0, failing);
  }
  const allergic = await run({ tables: { [process.env.TABLE_ALLERGIES]: [{ patientId: 'test-patient', substance: 'test-med' }] } });
  assert.equal(allergic.status, 409); assert.equal(allergic.signed.length, 0);

  for (const [refills, stored] of [[0, 0], ['0', 0], [3, 3], ['12', 12], [undefined, 0], ['', 0]]) {
    const issued = await run({ body: { refills } }); assert.equal(issued.status, 200, issued.text);
    const item = issued.written.map(entry => entry.Put?.Item).find(entry => entry?.prescriptionId);
    assert.deepEqual([item.refillsRemaining, item.resource.dispenseRequest.numberOfRepeatsAllowed, issued.signed[0].refillsRemaining], [stored, stored, stored], `refills ${refills}`);
  }
  for (const refills of [-1, 13, 1.5, 'many']) assert.equal((await run({ body: { refills } })).status, 400, `refills ${refills}`);
});

test('a lab report is filed only by an approved doctor who treats the patient (found 2026-12-23)', async () => {
  const { createELR } = doctorRequire('./dist/doctor-service/src/modules/clinical/elr.controller.js');
  const care = { PK: 'PATIENT#test-patient', SK: 'DOCTOR#test-doctor', relationship: 'isTreatedBy' };
  for (const [label, { isDoctor = true, status = 'APPROVED', graph = [care] }, expected] of [['treating doctor', {}, 201], ['pending doctor', { status: 'PENDING_OFFICER_APPROVAL' }, 403],
    ['not their patient', { graph: [] }, 403], ['a patient', { isDoctor: false }, 403]]) {
    mock.restoreAll(); reapplyAuditMocks();
    const doctor = { doctorId: 'test-doctor', verificationStatus: status, isIdentityVerified: true };
    const reads = fakeDb({ [process.env.TABLE_PATIENTS]: [{ patientId: 'test-patient', isIdentityVerified: true }], [process.env.DYNAMO_TABLE]: [doctor], [process.env.DYNAMO_TABLE_DOCTORS]: [doctor], [process.env.TABLE_GRAPH]: graph });
    const written = [];
    mock.method(doctorShared.aws, 'getRegionalClient', () => ({ send: async command => {
      if (command.constructor.name === 'PutCommand') { written.push(command.input); return {}; }
      return reads.send(command);
    } }));
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.user = { sub: 'test-doctor', id: 'test-doctor', region: 'US', isDoctor }; next(); });
    app.post('/', createELR);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-region': 'US' },
        body: JSON.stringify({ patientId: 'test-patient', testLoinc: '94500-6', resultValue: 'Detected' }) });
      assert.equal(response.status, expected, `${label}: ${await response.text()}`);
      assert.equal(written.length, expected === 201 ? 1 : 0, label);
    } finally { server.close(); mock.restoreAll(); }
  }
});

test('announcements: the newest 50 active ones, read over every page (found 2026-12-23)', async () => {
  mock.restoreAll();
  const { getAnnouncements } = staffRequire('./dist/staff-service/src/controllers/staff.controller.js');
  const at = n => new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString();
  const pages = [[], Array.from({ length: 40 }, (_, n) => ({ announcementId: `old-${n}`, createdAt: at(n) })), Array.from({ length: 20 }, (_, n) => ({ announcementId: `new-${n}`, createdAt: at(100 + n) }))];
  mock.method(staffShared.aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
    assert.equal(input.Limit, undefined); const page = input.ExclusiveStartKey?.page ?? 0;
    return { Items: pages[page], LastEvaluatedKey: page < 2 ? { page: page + 1 } : undefined };
  } }));
  try {
    let answer; await getAnnouncements({ headers: { 'x-user-region': 'US' }, user: { region: 'US' }, query: {} }, { json: body => { answer = body; }, status() { return this; } }, error => { throw error; });
    for (let i = 0; i < 20 && !answer; i++) await new Promise(done => setImmediate(done));
    assert.equal(answer.announcements.length, 50); assert.equal(answer.announcements[0].announcementId, 'new-19');
  } finally { mock.restoreAll(); }
});
