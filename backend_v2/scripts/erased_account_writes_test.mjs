// Review of 544fe28, 2026-12-23: a sign-in from before an erasure stays valid until it expires. With it, the identity check
// put a face photo and a verified identity back on the erased row, and nothing would ever have removed them. Real handlers,
// one stored row, conditions evaluated the way DynamoDB does. No AWS call is made.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { holds } from './fixtures/dynamodb-conditions.mjs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1]) ? `test-${match[1].toLowerCase()}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js'), crypto = require('./dist/shared/kms-crypto.js');
const controller = require('./dist/patient-service/src/controllers/patient.controller.js');

const ME = 'test-patient';
const person = (more = {}) => ({ patientId: ME, name: 'x', status: 'ACTIVE', isIdentityVerified: false, resource: { meta: {}, name: [] }, ...more });
const APPROVED = { erasure: { requestId: 'r1', state: 'REVIEW_REQUIRED' }, erasureApproval: { requestId: 'r1', decision: 'APPROVED' } };
const ERASED = { ...APPROVED, status: 'ERASED_WITH_RETENTION', erasure: { requestId: 'r1', state: 'COMPLETED' } };

/** `meanwhile`: what another request does to the row while the photos are compared. */
async function run(handler, row, body, meanwhile) {
  const files = new Map(), changed = []; let version = 0;
  mock.method(audit, 'writeAuditLog', async () => {});
  for (const name of ['encryptPHI', 'decryptPHI']) mock.method(crypto, name, async fields => ({ ...fields }));
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
    if (!input.UpdateExpression) return { Item: structuredClone(row) };
    if (handler === 'updateProfile') Object.assign(row, meanwhile);
    if (!holds(row, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw Object.assign(new Error('refused'), { name: 'ConditionalCheckFailedException' });
    changed.push(input.UpdateExpression); return { Attributes: structuredClone(row) };
  } }));
  mock.method(aws, 'getRegionalS3Client', () => ({ send: async ({ input, constructor: { name } }) => {
    if (name === 'PutObjectCommand') { const VersionId = `v${++version}`; files.set(`${input.Key}@${VersionId}`, input.Tagging ?? ''); return { VersionId }; }
    assert.equal(name, 'DeleteObjectCommand'); assert.ok(files.delete(`${input.Key}@${input.VersionId}`), 'exactly the version written here'); return {};
  } }));
  mock.method(aws, 'getRegionalRekognitionClient', () => ({ send: async () => { Object.assign(row, meanwhile); return { FaceMatches: [{}] }; } }));
  const answer = { status: 200 }, res = { set() { return this; }, status(code) { answer.status = code; return this; }, json(value) { answer.body = value; return this; } };
  try {
    await new Promise((resolve, reject) => {
      const done = { ...res, json(value) { res.json(value); resolve(); return this; }, status(code) { answer.status = code; return this; } };
      controller[handler]({ user: { id: ME, region: 'US' }, params: { id: ME }, body, headers: { 'x-user-region': 'US' } }, done, reject);
    });
    return { ...answer, files: [...files.keys()], changed };
  } finally { mock.restoreAll(); }
}
const PHOTOS = { selfieImage: 'aGVsbG8=', idImage: 'aGVsbG8=', gender: 'other' };

test('identity check: works for an open account, also after a refused erasure', async () => {
  for (const row of [person(), person({ status: undefined }), person({ erasureApproval: { requestId: 'r1', decision: 'REFUSED' } })]) {
    const { status, body, files, changed } = await run('verifyIdentity', row, PHOTOS);
    assert.deepEqual([status, body.verified, files.length, changed.length], [200, true, 2, 1], JSON.stringify(row));
  }
});
test('identity check: an account being erased, erased or suspended gets no photo and no identity back', async () => {
  for (const [row, code] of [[person(APPROVED), 'ACCOUNT_CLOSING'], [person(ERASED), 'ACCOUNT_CLOSING'], [person({ status: 'SUSPENDED' }), 'ACCOUNT_SUSPENDED']]) {
    const { status, body, files, changed } = await run('verifyIdentity', row, PHOTOS);
    assert.deepEqual([status, body.code ?? body.error, files, changed], [403, code, [], []]);
  }
});
test('identity check: an erasure approved while the photos are compared wins, and the photos written here are removed', async () => {
  for (const meanwhile of [APPROVED, ERASED, { erasureOwner: 'worker' }]) {
    const { status, body, files, changed } = await run('verifyIdentity', person(), PHOTOS, meanwhile);
    assert.deepEqual([status, body.code, files, changed], [403, 'ACCOUNT_CLOSING', [], []], JSON.stringify(meanwhile));
  }
});
test('profile change: an erasure that wins the race leaves nothing written', async () => {
  for (const meanwhile of [APPROVED, ERASED, { erasureOwner: 'worker' }]) {
    const { status, body, changed } = await run('updateProfile', person(), { name: 'New Name' }, meanwhile);
    assert.deepEqual([status, body.code, changed], [403, 'ACCOUNT_CLOSING', []]);
  }
  assert.equal((await run('updateProfile', person(), { name: 'New Name' })).status, 200);
});
