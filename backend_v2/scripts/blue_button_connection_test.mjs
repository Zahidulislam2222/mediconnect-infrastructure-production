// Found 2026-12-23 by holding every request against the recorded keys: the live connections table is keyed by connection AND
// patient, so asking it by patient alone always failed: a connection could be made but never used or ended. Real handlers, a
// table that enforces its key; the provider is a stand-in.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { holds } from './fixtures/dynamodb-conditions.mjs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.TABLE_BB_CONNECTIONS = 'mediconnect-bluebutton-connections';
const { key: KEY } = JSON.parse(readFileSync(new URL('./fixtures/live-dynamodb-keys.json', import.meta.url), 'utf8')).tables[process.env.TABLE_BB_CONNECTIONS];
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js'), kms = require('./dist/shared/kms-crypto.js');
const bb = require('./dist/patient-service/src/modules/clinical/blue-button.controller.js');

test('a patient connects, reads, reconnects and disconnects; nobody else can', async () => {
  const rows = new Map(), asked = []; let person = { patientId: 'the-patient', status: 'ACTIVE' };
  const at = key => { assert.deepEqual(Object.keys(key).sort(), [...KEY].sort(), 'the whole key of the live table'); return KEY.map(name => key[name]).join('|'); };
  mock.method(require('./dist/shared/audit.js'), 'writeAuditLog', async () => {});
  mock.method(kms, 'encryptToken', async token => `sealed:${token}`); mock.method(kms, 'decryptToken', async token => token.replace('sealed:', ''));
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input, constructor: { name } }) => {
    if (name === 'TransactWriteCommand') {
      const [{ ConditionCheck: check }, { Put: { Item } }] = input.TransactItems; assert.deepEqual([check.TableName, check.Key], [process.env.DYNAMO_TABLE, { patientId: 'the-patient' }]);
      if (!holds(person, check.ConditionExpression, check.ExpressionAttributeNames, check.ExpressionAttributeValues)) throw Object.assign(new Error('refused'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
      rows.set(at(Object.fromEntries(KEY.map(k => [k, Item[k]]))), Item); return {};
    }
    if (name === 'GetCommand') return { Item: rows.get(at(input.Key)) };
    assert.equal(name, 'UpdateCommand'); Object.assign(rows.get(at(input.Key)), { status: input.ExpressionAttributeValues[':s'], accessToken: null, refreshToken: null }); return {};
  } }));
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') return Response.json({ access_token: 'token-1', refresh_token: 'token-2', expires_in: 3600, patient: 'cms-7', scope: 'patient' });
    asked.push([new URL(url).pathname.split('/fhir')[1], options.headers.Authorization]); return Response.json({ id: 'from-the-provider' });
  });
  const ask = async (handler, { id = 'the-patient', params = { patientId: 'the-patient' }, query = {} } = {}) => {
    const answer = { status: 200 }, res = { set() { return this; }, status(code) { answer.status = code; return this; }, json(body) { answer.body = body; return this; } };
    await bb[handler]({ user: { id, sub: id, region: 'US', isPatient: true }, params, query, headers: { 'x-user-region': 'US' } }, res); return answer;
  };
  const connect = async () => {
    const { body } = await ask('startBlueButtonAuth');
    return ask('handleBlueButtonCallback', { query: { code: 'c', state: new URL(body.authorizationUrl).searchParams.get('state') } });
  };
  try {
    assert.equal((await ask('getBlueButtonStatus')).body.status, 'disconnected');
    for (const closed of [{ status: 'SUSPENDED' }, { status: 'ERASED_WITH_RETENTION' }, { erasureOwner: 'worker' }, { erasureApproval: { decision: 'APPROVED' } }]) {
      person = { patientId: 'the-patient', status: 'ACTIVE', ...closed }; const { status, body } = await connect();
      assert.deepEqual([status, body.code, rows.size], [403, 'ACCOUNT_CLOSING', 0], 'closed while the provider answered');
    }
    person = { patientId: 'the-patient' };
    assert.equal((await connect()).status, 200); assert.equal((await connect()).status, 200); assert.equal(rows.size, 1, 'one connection per patient');
    assert.match([...rows.values()][0].accessToken, /^sealed:/);
    assert.deepEqual([(await ask('getBlueButtonStatus')).body.status, (await ask('getBlueButtonStatus')).body.cmsPatientId], ['connected', 'cms-7']);
    for (const handler of ['getBlueButtonPatient', 'getBlueButtonEOB', 'getBlueButtonCoverage']) {
      assert.deepEqual([(await ask(handler)).status, asked.at(-1)[1]], [200, 'Bearer token-1'], handler);
      const calls = asked.length; assert.equal((await ask(handler, { id: 'someone-else' })).status, 403, handler); assert.equal(asked.length, calls);
    }
    assert.equal((await ask('disconnectBlueButton', { id: 'someone-else' })).status, 403);
    assert.equal((await ask('disconnectBlueButton')).status, 200); assert.equal([...rows.values()][0].accessToken, null);
    assert.equal((await ask('getBlueButtonPatient')).status, 404); assert.equal((await ask('getBlueButtonStatus')).body.status, 'disconnected');
  } finally { mock.restoreAll(); }
});
