// A new doctor becomes bookable only through an administrator's credential review (found 2026-12-23: no route could ever
// approve one). Real HTTP through the doctor-service router; the table evaluates the conditions the code sends.
import './fixtures/no-cloud.mjs';
import { test, mock, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
Object.assign(process.env, { AWS_EC2_METADATA_DISABLED: 'true', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', BUCKET_NAME: 'test-doctors', DYNAMO_TABLE: 'test-doctors-table',
  COGNITO_USER_POOL_ID_US: 'us-east-1_test', COGNITO_USER_POOL_ID_EU: 'eu-central-1_test', COGNITO_CLIENT_ID_US_ADMIN: 'admin-us', COGNITO_CLIENT_ID_EU_ADMIN: 'admin-eu' });
const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const { S3Client } = require('@aws-sdk/client-s3');
const { CognitoJwtVerifier } = require('aws-jwt-verify');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const crypto = require('./dist/shared/kms-crypto.js');
const sink = require('./dist/shared/analytics-sink.js');

const TOKENS = { admin: { client: 'admin-us', sub: 'admin-1', groups: ['admin'] }, adminEu: { client: 'admin-eu', sub: 'admin-2', groups: ['Admin'] },
  staffOnPortal: { client: 'admin-us', sub: 'staff-1', groups: ['staff'] }, doctor: { client: 'doctor-us', sub: 'doctor-1', groups: ['doctor'] },
  selfAdmin: { client: 'admin-us', sub: 'doctor-1', groups: ['admin', 'doctor'] } };
mock.method(CognitoJwtVerifier, 'create', ({ clientId }) => ({ verify: async token => {
  const found = TOKENS[token]; if (!found || ![clientId].flat().includes(found.client)) throw new Error('test: token refused');
  return { sub: found.sub, 'cognito:groups': found.groups };
} }));
const audits = []; let auditFails = false;
mock.method(audit, 'writeAuditLog', async (...args) => { if (auditFails && args[4]?.requirePersistence) throw new Error('test: audit store down'); audits.push(args); });
mock.method(crypto, 'decryptPHI', async fields => { if (fields.name === 'phi:broken') throw new Error('test'); return { name: fields.name.replace('phi:', '') }; });
mock.method(sink, 'loadAnalyticsRow', async () => {});
const s3 = new S3Client({ region: 'us-east-1' });
mock.method(aws, 'getRegionalS3Client', () => s3);

let rows; let beforeWrite;
const holds = (text, names, values, row) => text.split(' AND ').every(part => {
  let match; const read = name => row?.[names[name] ?? name];
  if ((match = part.match(/^\(attribute_not_exists\((\S+)\) OR (\S+) <> (:\w+)\)$/))) return read(match[1]) === undefined || read(match[2]) !== values[match[3]];
  if ((match = part.match(/^attribute_(not_)?exists\((\S+)\)$/))) return (read(match[2]) === undefined) === Boolean(match[1]);
  if ((match = part.match(/^(\S+) = (:\w+)$/))) return read(match[1]) === values[match[2]];
  throw new Error(`test double cannot evaluate: ${part}`);
});
mock.method(aws, 'getRegionalClient', region => ({ send: async command => {
  const { input } = command; const table = rows[region];
  if (command.constructor.name === 'GetCommand') return { Item: structuredClone(table[input.Key.doctorId]) };
  if (command.constructor.name === 'ScanCommand') return { Items: Object.values(table).filter(row => holds(input.FilterExpression, {}, input.ExpressionAttributeValues, row)).map(row => structuredClone(row)) };
  assert.equal(command.constructor.name, 'UpdateCommand');
  beforeWrite?.(table); const row = table[input.Key.doctorId]; const values = input.ExpressionAttributeValues;
  if (!holds(input.ConditionExpression, input.ExpressionAttributeNames, values, row)) throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
  for (const part of input.UpdateExpression.replace(/^SET /, '').split(', ')) {
    const [target, value] = part.split(' = ');
    if (target === '#res.active') row.resource.active = values[value]; else row[target] = values[value];
  }
  return {};
} }));

const waiting = (id, extra = {}) => ({ doctorId: id, name: 'phi:Synthetic Doctor', email: 'doctor@example.invalid', specialization: 'Cardiology', licenseNumber: 'TEST-1', verificationStatus: 'PENDING_OFFICER_APPROVAL',
  isIdentityVerified: true, isDiplomaAutoVerified: true, isOfficerApproved: false, diplomaUrl: `s3://test-doctors/doctor/${id}/diploma.pdf`, aiExtractedText: 'Doctor of Medicine', googleRefreshToken: 'secret', resource: { active: false }, ...extra });
let server; let base;
before(async () => {
  const express = require('express'); const app = express(); app.use(express.json()); app.use(require('./dist/doctor-service/src/routes/doctor.routes.js').default);
  app.use((error, _req, res, _next) => res.status(500).json({ error: 'failed' }));
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}/doctors/credential-reviews`;
});
after(() => { server.closeAllConnections(); server.close(); mock.restoreAll(); });
beforeEach(() => { audits.length = 0; auditFails = false; beforeWrite = undefined; rows = { US: { 'doctor-1': waiting('doctor-1'), other: waiting('other', { verificationStatus: 'APPROVED' }) }, EU: {} }; });
const call = async (token, path = '', body, region = 'US') => {
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'x-user-region': region, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};
const decide = async (decision, { token = 'admin', id = 'doctor-1', reviewVersion } = {}) =>
  call(token, `/${id}`, { decision, note: 'Checked against the register', reviewVersion: reviewVersion ?? (await call('admin', `/${id}`)).body.reviewVersion });

test('only an administrator signed in through the admin portal, in the right region, gets in', async () => {
  for (const [token, status] of [[undefined, 401], ['doctor', 401], ['adminEu', 401], ['staffOnPortal', 403]]) {
    for (const path of ['', '/doctor-1']) assert.equal((await call(token, path)).status, status, `${token} ${path}`);
    assert.equal((await call(token, '/doctor-1', { decision: 'APPROVE', note: 'x'.repeat(10), reviewVersion: '0'.repeat(64) })).status, status);
  }
  assert.equal(rows.US['doctor-1'].verificationStatus, 'PENDING_OFFICER_APPROVAL');
  assert.equal((await call('adminEu', '', undefined, 'EU')).status, 200);
});

test('the queue lists only waiting doctors, readable and without secrets', async () => {
  rows.US.unreadable = waiting('unreadable', { name: 'phi:broken' });
  const { status, body } = await call('admin');
  assert.equal(status, 200);
  assert.deepEqual(body.reviews.map(({ doctorId, name }) => [doctorId, name]), [['doctor-1', 'Synthetic Doctor'], ['unreadable', null]]);
  const detail = await call('admin', '/doctor-1');
  assert.match(detail.body.diplomaViewUrl, /doctor-1\/diploma\.pdf\?.*X-Amz-Expires=300/);
  assert.equal(JSON.stringify([body, detail.body]).includes('secret'), false);
});

test('approve makes the doctor bookable, on record before it takes effect', async () => {
  assert.deepEqual(await decide('APPROVE'), { status: 200, body: { doctorId: 'doctor-1', verificationStatus: 'APPROVED' } });
  const row = rows.US['doctor-1'];
  assert.deepEqual([row.verificationStatus, row.isOfficerApproved, row.resource.active, row.credentialReviewedBy], ['APPROVED', true, true, 'admin-1']);
  const entry = audits.find(args => args[2] === 'CREDENTIAL_REVIEW_DECIDED');
  assert.deepEqual([entry[0], entry[1], entry[3], entry[4].requirePersistence], ['admin-1', 'doctor-1', 'Approved', true]);
  assert.equal((await decide('REJECT')).body.error, 'NOT_WAITING_FOR_REVIEW', 'a second decision changes nothing');
});

test('reject keeps the doctor out and stores the reason for them', async () => {
  assert.equal((await decide('REJECT')).body.verificationStatus, 'REJECTED_AUTO');
  const row = rows.US['doctor-1'];
  assert.deepEqual([row.isOfficerApproved, row.resource.active, row.credentialReviewNote], [false, false, 'Checked against the register']);
});

test('a decision counts only for exactly what was reviewed', async () => {
  const { reviewVersion } = (await call('admin', '/doctor-1')).body;
  rows.US['doctor-1'].licenseNumber = 'CHANGED';
  assert.equal((await decide('APPROVE', { reviewVersion })).body.error, 'REVIEW_CHANGED');
  // A new file lands under the same key, so only its upload time tells the two apart.
  for (const change of [{ aiExtractedText: 'new diploma' }, { diplomaUploadedAt: '2026-12-23T00:00:00.000Z' }, { verificationStatus: 'SUSPENDED' }, { erasureStartedAt: 1 }, { isIdentityVerified: false }]) {
    rows.US['doctor-1'] = waiting('doctor-1'); beforeWrite = table => Object.assign(table['doctor-1'], change);
    const result = await decide('APPROVE');
    assert.deepEqual([result.status, result.body.error], [409, 'REVIEW_CHANGED'], JSON.stringify(change));
    assert.notEqual(rows.US['doctor-1'].verificationStatus, 'APPROVED');
    assert.ok(audits.some(args => args[2] === 'CREDENTIAL_REVIEW_NOT_APPLIED'));
  }
});

test('no approval without a verified identity, the doctor’s own diploma, another reviewer, or a stored record', async () => {
  for (const [change, error] of [[{ isIdentityVerified: false }, 'IDENTITY_NOT_VERIFIED'], [{ diplomaUrl: undefined }, 'DIPLOMA_MISSING'],
    [{ diplomaUrl: 's3://test-doctors/doctor/other/diploma.pdf' }, 'DIPLOMA_MISSING'], [{ diplomaUrl: 's3://elsewhere/doctor/doctor-1/diploma.pdf' }, 'DIPLOMA_MISSING']]) {
    rows.US['doctor-1'] = waiting('doctor-1', change);
    assert.equal((await decide('APPROVE')).body.error, error);
  }
  rows.US['doctor-1'] = waiting('doctor-1');
  assert.equal((await decide('APPROVE', { token: 'selfAdmin' })).status, 403);
  auditFails = true;
  assert.equal((await decide('APPROVE')).status, 500);
  assert.equal(rows.US['doctor-1'].verificationStatus, 'PENDING_OFFICER_APPROVAL');
  assert.equal((await call('admin', '/doctor-1', { decision: 'APPROVE', note: 'short', reviewVersion: '0'.repeat(64) })).status, 400);
  assert.equal((await call('admin', '/nobody')).status, 404);
});
