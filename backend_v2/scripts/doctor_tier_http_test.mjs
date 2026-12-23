// T3-11, 2026-12-12: GET /doctors/me/tier, GET /doctors/me/earnings and PUT /doctors/me/rate through the real
// doctor-service router (auth, doctor role, credential verification, body validation) against an in-memory DynamoDB
// double. No provider requests: Cognito verification, audit and events are test doubles; fetch is limited to loopback.
// The subscription table settings are removed before the router loads: the doctor service must not need them.
import './fixtures/no-cloud.mjs';
import { test, mock, after } from 'node:test';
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
process.env.COGNITO_USER_POOL_ID_US = 'us-east-1_test';
process.env.COGNITO_USER_POOL_ID_EU = 'eu-central-1_test';
delete process.env.REDIS_URL;
// The doctor deployment has no subscription tables: loading the tier routes must not read them (T3-11 crash risk).
delete process.env.TABLE_SUBSCRIPTIONS;
delete process.env.TABLE_DOCTOR_PAYOUTS;

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const express = require('express');
const { CognitoJwtVerifier } = require('aws-jwt-verify');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const eventBus = require('./dist/shared/event-bus.js');
const { DOCTOR_TIERS } = require('./dist/shared/subscription.js');

const DOCTORS = process.env.DYNAMO_TABLE, BILLS = process.env.TABLE_TRANSACTIONS;
const identities = {
  'doc-1': { sub: 'doc-1', 'cognito:groups': ['doctor'] },
  'doc-2': { sub: 'doc-2', 'cognito:groups': ['doctor'] },
  'doc-x': { sub: 'doc-x', 'cognito:groups': ['doctor'] },
  'pat-1': { sub: 'pat-1', 'cognito:groups': ['patient'] },
};
let doctors, ledger, failQuery = false, beforeUpdate = null;
const queried = [];
const audits = [];
const dynamoError = name => Object.assign(new Error(`${name}: test`), { name });

/** Evaluates exactly the rate-update condition forms; anything else throws so an unmodelled expression cannot pass. */
function holds(row, expression, names, values) {
  return expression.split(/\s+AND\s+/).every(clause => {
    let m;
    if ((m = clause.match(/^attribute_exists\((\w+)\)$/))) return row?.[m[1]] !== undefined;
    if ((m = clause.match(/^attribute_not_exists\((\w+)\)$/))) return row?.[m[1]] === undefined;
    if ((m = clause.match(/^size\((\w+)\)\s*=\s*(:\w+)$/))) return Array.isArray(row?.[m[1]]) && row[m[1]].length === values[m[2]];
    if ((m = clause.match(/^([#\w]+)\s*=\s*(:\w+)$/))) return row?.[names?.[m[1]] ?? m[1]] === values[m[2]];
    throw new Error(`test double cannot evaluate: ${clause}`);
  });
}

mock.method(CognitoJwtVerifier, 'create', () => ({ verify: async token => {
  if (!identities[token]) throw new Error('test: invalid token');
  return identities[token];
} }));
mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
  await new Promise(resolve => setImmediate(resolve)); // let concurrent requests interleave
  const input = command.input, kind = command.constructor.name;
  if (kind === 'GetCommand') {
    assert.equal(input.TableName, DOCTORS, 'only doctor rows are read by key');
    const row = doctors.get(input.Key.doctorId);
    return { Item: row ? structuredClone(row) : undefined };
  }
  if (kind === 'QueryCommand') {
    if (failQuery) throw dynamoError('ProvisionedThroughputExceededException');
    assert.equal(input.TableName, BILLS); assert.equal(input.IndexName, 'DoctorIndex');
    assert.equal(input.KeyConditionExpression, 'doctorId = :did');
    queried.push(input.ExpressionAttributeValues[':did']);
    // Two rows per page so the handler must follow LastEvaluatedKey.
    const rows = ledger.filter(row => row.doctorId === input.ExpressionAttributeValues[':did']);
    const start = input.ExclusiveStartKey?.offset ?? 0;
    // Like the real table: only the named fields come back.
    const fields = input.ProjectionExpression.split(',').map(name => input.ExpressionAttributeNames[name.trim()] ?? name.trim());
    return { Items: rows.slice(start, start + 2).map(row => Object.fromEntries(fields.filter(name => name in row).map(name => [name, structuredClone(row[name])]))),
      LastEvaluatedKey: start + 2 < rows.length ? { offset: start + 2 } : undefined };
  }
  if (kind === 'UpdateCommand') {
    assert.equal(input.TableName, DOCTORS);
    const competing = beforeUpdate; beforeUpdate = null; competing?.();
    const row = doctors.get(input.Key.doctorId);
    if (!holds(row, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw dynamoError('ConditionalCheckFailedException');
    assert.equal(input.UpdateExpression, 'SET consultationFee = :rate, rateHistory = list_append(if_not_exists(rateHistory, :empty), :change), updatedAt = :now');
    const values = input.ExpressionAttributeValues;
    Object.assign(row, { consultationFee: values[':rate'], rateHistory: [...(row.rateHistory ?? values[':empty']), ...values[':change']], updatedAt: values[':now'] });
    return {};
  }
  throw new Error(`Unexpected command ${kind}`);
} }));
mock.method(audit, 'writeAuditLog', async (_actor, _subject, action) => { audits.push(action); });
mock.method(eventBus, 'publishEvent', async () => {});
const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', (url, options) => {
  assert.ok(String(url).startsWith('http://127.0.0.1:'), 'Provider fetch forbidden'); return realFetch(url, options);
});

// Loading the router must not throw without the subscription table settings.
const router = require('./dist/doctor-service/src/routes/doctor.routes.js').default;
const tier = require('./dist/doctor-service/src/controllers/tier.controller.js');
const app = express(); app.use(express.json()); app.use(router);
const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
after(async () => { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); });
const call = async (actor, method, path, body) => {
  const response = await realFetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'x-user-region': 'US', ...(actor ? { Authorization: `Bearer ${actor}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => undefined) };
};
const daysAgo = days => new Date(Date.now() - days * 24 * 3600_000).toISOString();
function seed() {
  doctors = new Map([
    ['doc-1', { doctorId: 'doc-1', isIdentityVerified: true, verificationStatus: 'APPROVED', consultationFee: 50, createdAt: daysAgo(400), rating: 4.8 }],
    ['doc-2', { doctorId: 'doc-2', isIdentityVerified: false, verificationStatus: 'UNVERIFIED', consultationFee: 50 }],
  ]);
  ledger = [];
  queried.length = 0; audits.length = 0; failQuery = false; beforeUpdate = null;
}
const ROUTES = [['GET', '/doctors/me/tier'], ['GET', '/doctors/me/earnings'], ['PUT', '/doctors/me/rate', { newRate: 52 }]];

test('the tier routes need a signed-in, verified doctor: 401 without a token, 403 for patients and unverified doctors', async () => {
  seed();
  for (const [method, path, body] of ROUTES) {
    assert.equal((await call(undefined, method, path, body)).status, 401, `${method} ${path} without a token`);
    assert.equal((await call('not-a-token', method, path, body)).status, 401, `${method} ${path} with a bad token`);
    assert.equal((await call('pat-1', method, path, body)).status, 403, `${method} ${path} as a patient`);
    assert.equal((await call('doc-2', method, path, body)).status, 403, `${method} ${path} as an unverified doctor`);
    assert.equal((await call('doc-x', method, path, body)).status, 403, `${method} ${path} with no doctor record`);
  }
  assert.equal(doctors.get('doc-1').consultationFee, 50);
  assert.deepEqual(queried, [], 'no ledger read for a refused caller');
});

test('GET /doctors/me/tier answers the website shape for the signed-in doctor only', async () => {
  seed();
  doctors.get('doc-1').rateHistory = [{ rate: 50, effectiveDate: daysAgo(200), approvedBy: 'doc-1' }];
  const response = await call('doc-1', 'GET', '/doctors/me/tier');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(Object.keys(response.body).sort(), ['consultationFee', 'doctorPercentage', 'monthsOnPlatform', 'platformPercentage',
    'rateHistory', 'rating', 'tier', 'upgradeEligibleTo'].sort());
  assert.equal(response.body.tier, 'new');
  assert.equal(response.body.doctorPercentage, DOCTOR_TIERS.new.doctorPercentage);
  assert.equal(response.body.platformPercentage, DOCTOR_TIERS.new.platformPercentage);
  assert.equal(response.body.consultationFee, 50);
  assert.ok(response.body.monthsOnPlatform >= 13, 'months counted from the stored createdAt');
  assert.deepEqual(response.body.rateHistory, [{ rate: 50, effectiveDate: doctors.get('doc-1').rateHistory[0].effectiveDate }], 'approver ids are not echoed');
  doctors.get('doc-1').verificationStatus = 'DELETED';
  assert.equal((await call('doc-1', 'GET', '/doctors/me/tier')).status, 404, 'an erased doctor has no tier');
});

test('GET /doctors/me/earnings derives earnings from the booking ledger; payouts stay empty (none were ever made)', async () => {
  seed();
  const fee = (appointment, amount, status, extra = {}) => ledger.push({ billId: `fee-${appointment}`, referenceId: appointment, doctorId: 'doc-1', type: 'BOOKING_FEE', amount, status, createdAt: daysAgo(10), ...extra });
  const refund = (appointment, amount, status) => ledger.push({ billId: `refund-${appointment}`, referenceId: appointment, doctorId: 'doc-1', type: 'REFUND', amount: -amount, status, createdAt: daysAgo(9) });
  fee('a', 50, 'PAID');                                                  // kept 50
  fee('b', 40, 'REFUNDED', { refundedAmountMinor: 4000 }); refund('b', 40, 'PROCESSED'); // returned once, not twice
  fee('c', 30, 'PAID'); refund('c', 30, 'PROCESSED');                   // refund recorded, Stripe not yet confirmed
  fee('d', 20, 'PARTIALLY_REFUNDED', { refundedAmountMinor: 500 });      // kept 15
  fee('e', 25, 'DISPUTED');                                              // held
  fee('f', 10, 'PAID'); refund('f', 10, 'FAILED_REQUIRES_MANUAL_REFUND'); // held: money is owed back
  fee('g', 60, 'PENDING');                                               // never captured
  fee('h', 35, 'REFUNDED');                                              // dispute lost: no refund amount, all returned
  fee('i', 50, 'REFUNDED', { refundedAmountMinor: 2000, disputeOutcome: 'lost' }); // partly refunded, then the dispute was lost: all returned
  fee('j', 50, 'PAID', { reviewReason: 'APPOINTMENT_NOT_PAYABLE' }); fee('k', 50, 'PAID', { reviewReason: 'BOOKING_NOT_SAVED' }); // paid, but there is no visit
  fee('free', 0, 'PAID');                                                // free GP visit: no money
  ledger.push({ billId: 'rx-bill', referenceId: 'rx-1', doctorId: 'doc-1', type: 'PHARMACY', amount: 15, status: 'PAID' });
  ledger.push({ billId: 'other', referenceId: 'z', doctorId: 'doc-9', type: 'BOOKING_FEE', amount: 100, status: 'PAID' });

  const response = await call('doc-1', 'GET', '/doctors/me/earnings');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.payouts, [], 'no payout records exist: never invented');
  const share = DOCTOR_TIERS.new.doctorPercentage;
  assert.deepEqual(response.body.summary, {
    totalEarnings: Math.round(65 * share) / 100, totalVisits: 2, periodsCovered: 0,
    grossCollected: 260, refunded: 160, onHold: 35, netCollected: 65, doctorPercentage: share, basis: 'booking-ledger-estimate',
  });
  assert.deepEqual(queried.filter(id => id !== 'doc-1'), [], 'only the signed-in doctor\'s ledger is read');
  assert.ok(queried.length > 1, 'every page is read');
  assert.ok(audits.includes('READ_EARNINGS'));
});

test('earnings: an empty ledger is an honest zero; a ledger failure is 503, never a zero', async () => {
  seed();
  const empty = await call('doc-1', 'GET', '/doctors/me/earnings');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.payouts, []);
  assert.equal(empty.body.summary.totalEarnings, 0); assert.equal(empty.body.summary.totalVisits, 0); assert.equal(empty.body.summary.periodsCovered, 0);
  failQuery = true;
  const failed = await call('doc-1', 'GET', '/doctors/me/earnings');
  assert.equal(failed.status, 503);
  assert.equal(failed.body.summary, undefined, 'no figures when the ledger cannot be read');
  assert.doesNotMatch(JSON.stringify(failed.body), /Provisioned|test/, 'no database text in the response');
});

test('PUT /doctors/me/rate: validated body, 10% per quarter cap, concurrent increases cannot both pass', async () => {
  seed();
  for (const body of [{}, { newRate: 'abc' }, { newRate: -5 }, { newRate: 0 }, { newRate: 0.004 }, { newRate: 0.99 }, { newRate: 50.555 }, { newRate: 10001 }]) {
    assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(doctors.get('doc-1').consultationFee, 50);
  const tooMuch = await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 60 });
  assert.equal(tooMuch.status, 403); assert.equal(tooMuch.body.code, 'RATE_INCREASE_BLOCKED');
  assert.match(tooMuch.body.error, /exceeds maximum 10% per quarter/, 'the website shows `error`: a sentence, not a code'); assert.equal(tooMuch.body.maxAllowed, 55);
  const raised = await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 55 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.equal(raised.body.previousRate, 50); assert.equal(raised.body.newRate, 55);
  assert.equal(doctors.get('doc-1').consultationFee, 55);
  assert.equal(doctors.get('doc-1').rateHistory.length, 1);
  assert.ok(audits.includes('DOCTOR_RATE_UPDATED'));
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 56 })).status, 403, 'one increase per quarter');
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 45 })).status, 200, 'a decrease is always allowed');
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 44.99 })).status, 200, 'cents are fine');
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 44.55 })).status, 200, 'cents without an exact binary value too');
  doctors.get('doc-1').consultationFee = 45;
  assert.equal(doctors.get('doc-1').consultationFee, 45);

  seed();
  const racing = await Promise.all([54, 55].map(newRate => call('doc-1', 'PUT', '/doctors/me/rate', { newRate })));
  const statuses = racing.map(r => r.status).sort();
  // The loser fails the write condition (409) or, if it read after the winner, the quarterly cap (403).
  assert.equal(statuses[0], 200, `two concurrent increases: one lands (${statuses})`);
  assert.ok([403, 409].includes(statuses[1]), `two concurrent increases: the other is refused (${statuses})`);
  assert.equal(doctors.get('doc-1').rateHistory.length, 1);

  // Deterministic: an increase committed between this request's read and its write makes the write fail.
  seed();
  beforeUpdate = () => Object.assign(doctors.get('doc-1'), { consultationFee: 55, rateHistory: [{ rate: 55, effectiveDate: new Date().toISOString(), approvedBy: 'doc-1' }] });
  const raced = await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 54 });
  assert.equal(raced.status, 409, 'a concurrent increase makes the second write fail, not stack a second 10%');
  assert.equal(doctors.get('doc-1').consultationFee, 55);
  assert.equal(doctors.get('doc-1').rateHistory.length, 1);

  seed();
  beforeUpdate = () => { doctors.get('doc-1').verificationStatus = 'SUSPENDED'; };
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 52 })).status, 409, 'a suspension that lands meanwhile wins');
  assert.equal(doctors.get('doc-1').consultationFee, 50);
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 40 })).status, 403, 'a suspended doctor cannot change the rate');
  doctors.get('doc-1').verificationStatus = 'DELETED';
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 40 })).status, 404, 'nor an erased one');
  assert.equal(doctors.get('doc-1').consultationFee, 50);
});

test('PUT /doctors/me/rate: a doctor without a fee sets the first one; a started erasure blocks every tier route', async () => {
  for (const fee of [0, undefined]) {
    seed();
    doctors.get('doc-1').consultationFee = fee;
    const first = await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 60 });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(doctors.get('doc-1').consultationFee, 60);
  }
  seed();
  beforeUpdate = () => { doctors.get('doc-1').erasureStartedAt = '2026-12-22T00:00:00Z'; };
  assert.equal((await call('doc-1', 'PUT', '/doctors/me/rate', { newRate: 52 })).status, 409, 'an erasure that starts meanwhile wins');
  for (const [method, path, body] of ROUTES) assert.ok([403, 404].includes((await call('doc-1', method, path, body)).status), `${method} ${path} after erasure started`);
  assert.equal(doctors.get('doc-1').consultationFee, 50);
});

test('a failed refund that nobody made again is held back, once, also when the cancellation says the same', () => {
  const fee = { type: 'BOOKING_FEE', referenceId: 'a', amount: 50, status: 'PAID', refundOwedMinor: 5000 };
  for (const rows of [[fee], [fee, { type: 'REFUND', referenceId: 'a', amount: -50, status: 'FAILED_REQUIRES_MANUAL_REFUND' }]]) {
    const { onHold, netCollected, totalEarnings } = tier.summarizeDoctorLedger(rows, 80); assert.deepEqual([onHold, netCollected, totalEarnings], [50, 0, 0]);
  }
  assert.equal(tier.summarizeDoctorLedger([{ ...fee, status: 'PARTIALLY_REFUNDED', refundedAmountMinor: 1000, refundOwedMinor: 2000 }], 80).netCollected, 20);
});

test('summarizeDoctorLedger never counts a refund twice and never earns more than was collected', () => {
  const rows = [
    { type: 'BOOKING_FEE', referenceId: 'a', amount: '20', status: 'PAID', refundedAmountMinor: 500 },
    { type: 'REFUND', referenceId: 'a', amount: -30, status: 'PROCESSED' },
    { type: 'BOOKING_FEE', referenceId: 'b', amount: 'not-a-number', status: 'PAID' },
  ];
  const summary = tier.summarizeDoctorLedger(rows, 80);
  assert.equal(summary.refunded, 20, 'refund capped at the fee');
  assert.equal(summary.netCollected, 0); assert.equal(summary.totalEarnings, 0); assert.equal(summary.totalVisits, 0);
});
