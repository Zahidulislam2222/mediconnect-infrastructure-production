// B1 / T8-85 (memory/phase34-finish-20261212/ACCEPTANCE.md): the transactional and payment limiters run after sign-in and
// key on the account, so two accounts behind one address are limited independently; the limit comes from
// BOOKING_RATE_LIMIT_PER_MINUTE. Drives the real booking app over HTTP with test doubles for Cognito and DynamoDB only.
import './fixtures/no-cloud.mjs';
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.REDIS_URL = ''; // in-memory limiter stores: no network
process.env.BOOKING_RATE_LIMIT_PER_MINUTE = '3';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const logger = require('./dist/shared/logger.js');
const { CognitoJwtVerifier } = require('aws-jwt-verify');

mock.method(audit, 'writeAuditLog', async () => {});
mock.method(logger, 'safeLog', () => {});
mock.method(logger, 'safeError', () => {});
// Token "test-token-<account>[-doctor]" verifies as that account; anything else is rejected.
let verifyCalls = 0;
mock.method(CognitoJwtVerifier, 'create', () => ({ verify: async token => {
  verifyCalls++;
  const match = /^test-token-([a-z0-9-]+?)(-doctor)?$/.exec(token);
  if (!match) throw new Error('test token rejected');
  return { sub: match[1], 'cognito:groups': match[2] ? ['doctors'] : ['patients'] };
} }));
const verifications = [];
mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
  if (command.constructor.name === 'GetCommand' && command.input.TableName === process.env.TABLE_PATIENTS) {
    verifications.push(command.input.Key.patientId);
    return { Item: { patientId: command.input.Key.patientId, isIdentityVerified: true } };
  }
  if (command.constructor.name === 'GetCommand') return {};
  throw new Error(`Unexpected command ${command.constructor.name}`);
} }));

const { app } = require('./dist/booking-service/src/index.js');
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
after(() => new Promise(resolve => server.close(resolve)));
const base = `http://127.0.0.1:${server.address().port}`;
const call = (path, { account, method = 'POST', body = {} } = {}) => fetch(`${base}${path}`, {
  method, headers: { 'content-type': 'application/json', 'x-user-region': 'US', ...(account ? { authorization: `Bearer test-token-${account}` } : {}) },
  ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
}).then(response => response.status);

test('two accounts on one address are limited independently at the configured per-account limit', async () => {
  const first = [];
  for (let i = 0; i < 3; i++) first.push(await call('/appointments', { account: 'patient-a' }));
  assert.deepEqual(first, [400, 400, 400], 'within the limit: the request reached validation');
  assert.equal(await call('/appointments', { account: 'patient-a' }), 429, 'the 4th request of account A is limited');
  // Same address, another account: its own budget.
  assert.equal(await call('/appointments', { account: 'patient-b' }), 400);
  assert.equal(await call('/billing/cpt/categories', { account: 'patient-b', method: 'GET' }), 200, 'the budget covers every transactional prefix');
  assert.equal(await call('/appointments', { account: 'patient-a' }), 429, 'account A stays limited');
});

test('an unauthenticated request is refused by sign-in, not counted against an account or address budget', async () => {
  for (let i = 0; i < 5; i++) assert.equal(await call('/appointments', {}), 401);
  assert.equal(await call('/appointments', { account: 'patient-c' }), 400, 'a fresh account on the same address is unaffected');
});

test('the limit is read from configuration on each request', async () => {
  process.env.BOOKING_RATE_LIMIT_PER_MINUTE = '5';
  try {
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push(await call('/eligibility/payers', { account: 'patient-d', method: 'GET' }));
    assert.equal(statuses.filter(s => s === 429).length, 1, statuses.join());
    assert.equal(statuses.at(-1), 429);
  } finally { process.env.BOOKING_RATE_LIMIT_PER_MINUTE = '3'; }
});

test('the token is verified once per request although sign-in also guards the route', async () => {
  const before = verifyCalls;
  assert.equal(await call('/appointments', { account: 'patient-e' }), 400);
  assert.equal(verifyCalls - before, 1);
});

test('payment attempts are limited per account (2 per minute), subscriptions included', async () => {
  // /subscriptions/upgrade fails validation (400) once inside the limit; the third attempt of the account is limited.
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push(await call('/subscriptions/upgrade', { account: 'patient-f' }));
  assert.deepEqual(statuses, [400, 400, 429]);
  assert.equal(await call('/subscriptions/upgrade', { account: 'patient-g' }), 400, 'another account on the same address');
  assert.equal(await call('/billing/pay', { account: 'patient-f' }), 429, 'one payment budget per account across payment routes');
});

test('subscription status, read on every page, has no transactional limit', async () => {
  for (let i = 0; i < 12; i++) {
    const status = await call('/subscriptions/status', { account: 'patient-h', method: 'GET' });
    assert.equal(status, 200, `request ${i + 1}`);
  }
});

// Review 2026-12-22 #9: each POST /appointments authorises a card, so it has its own lower limit; other requests keep the general one.
test('new bookings have their own configured limit per account; lists, check-in and cancellation keep the general one', async () => {
  const previous = process.env.BOOKING_CREATE_RATE_LIMIT_PER_MINUTE;
  assert.equal(previous, '5', 'documented default');
  process.env.BOOKING_RATE_LIMIT_PER_MINUTE = '30';
  try {
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push(await call('/appointments', { account: 'patient-i' }));
    assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);
    assert.equal(await call('/appointments/', { account: 'patient-i' }), 429, 'the same budget for the same route');
    assert.equal(await call('/appointments', { account: 'patient-j' }), 400, 'another account on the same address');
    for (const [method, path] of [['PUT', '/appointments'], ['POST', '/appointments/cancel'], ['GET', '/appointments']]) {
      assert.notEqual(await call(path, { account: 'patient-i', method }), 429, `${method} ${path}`);
    }
    process.env.BOOKING_CREATE_RATE_LIMIT_PER_MINUTE = '1';
    assert.equal(await call('/appointments', { account: 'patient-k' }), 400);
    assert.equal(await call('/appointments', { account: 'patient-k' }), 429, 'read from configuration');
  } finally { process.env.BOOKING_CREATE_RATE_LIMIT_PER_MINUTE = previous; process.env.BOOKING_RATE_LIMIT_PER_MINUTE = '3'; }
});
