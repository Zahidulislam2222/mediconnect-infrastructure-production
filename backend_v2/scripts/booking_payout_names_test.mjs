// T8-80 (e): the admin payout review names the doctor from the decrypted profile name, never its ciphertext.
// payout.controller is not mounted yet; this drives its handler directly. DynamoDB and KMS are test doubles.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { controllerHttpHarness } from './helpers/controller-http.mjs';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js');
const kms = require('./dist/shared/kms-crypto.js');
const audit = require('./dist/shared/audit.js');
const Stripe = require('stripe');

function harness({ doctors, failDecrypt = false }) {
  mock.method(kms, 'decryptPHI', async fields => {
    if (failDecrypt) throw new Error('KMS unavailable');
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v).replace(/^phi:kms:/, '')]));
  });
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    const input = command.input;
    // createdAt is the sort key of StatusIndex: DynamoDB refuses it in a FilterExpression.
    if (input.IndexName === 'StatusIndex') assert.ok(/createdAt <= :cutoff/.test(input.KeyConditionExpression) && !/createdAt/.test(input.FilterExpression));
    if (input.IndexName === 'StatusIndex') return { Items: Object.keys(doctors).map((doctorId, i) => ({ appointmentId: `apt-${i}`, doctorId, amountPaid: 50 })) };
    if (input.TableName === process.env.TABLE_DOCTORS) {
      const doctorId = input.ExpressionAttributeValues[':did'];
      return { Items: doctors[doctorId] === undefined ? [] : [{ doctorId, tier: 'new', name: doctors[doctorId] }] };
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  } }));
  const { getPendingPayouts } = require('./dist/booking-service/src/controllers/payout.controller.js');
  const invoke = controllerHttpHarness();
  return () => invoke(getPendingPayouts, { user: { sub: 'test-admin', region: 'US', isAdmin: true } });
}

test('payout summaries show decrypted doctor names; unreadable or missing names show the neutral label', async () => {
  try {
    const run = harness({ doctors: { 'doc-encrypted': 'phi:kms:Dr Test', 'doc-legacy-plain': 'Dr Plain', 'doc-double': 'phi:kms:phi:kms:Dr Double', 'doc-missing': undefined } });
    const result = await run();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const names = Object.fromEntries(result.body.doctors.map(d => [d.doctorId, d.doctorName]));
    assert.deepEqual(names, { 'doc-encrypted': 'Dr Test', 'doc-legacy-plain': 'Dr Plain', 'doc-double': 'Unknown', 'doc-missing': 'Unknown' });
    assert.doesNotMatch(JSON.stringify(result.body), /phi:/);
  } finally { mock.restoreAll(); }
  try {
    const run = harness({ doctors: { 'doc-encrypted': 'phi:kms:Dr Test' }, failDecrypt: true });
    const result = await run();
    assert.equal(result.status, 200);
    assert.equal(result.body.doctors[0].doctorName, 'Unknown');
    assert.doesNotMatch(JSON.stringify(result.body), /phi:/);
  } finally { mock.restoreAll(); }
});

test('payout review stays admin-only', async () => {
  try {
    mock.method(aws, 'getRegionalClient', () => ({ send: async () => { throw new Error('no data access expected'); } }));
    const { getPendingPayouts } = require('./dist/booking-service/src/controllers/payout.controller.js');
    const result = await controllerHttpHarness()(getPendingPayouts, { user: { sub: 'test-patient', region: 'US' } });
    assert.equal(result.status, 403);
  } finally { mock.restoreAll(); }
});

// ── Review 2026-12-22 #10: hold from the visit, every page read, each appointment paid at most once, test keys only ──
const DAY = 86_400_000;
const at = days => new Date(Date.now() + days * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z');
const visit = (appointmentId, daysAgo, extra = {}) => ({ appointmentId, doctorId: 'doc-1', status: 'COMPLETED', paymentStatus: 'paid', amountPaid: 50, createdAt: at(-60), timeSlot: at(-daysAgo), ...extra });

/** DynamoDB double with one appointment per StatusIndex page; transactions check the claim condition for real. */
function payoutHarness({ appointments, key = 'sk_test_double', transfer = () => ({ id: 'tr_test' }), account = 'acct_test', beforeClaim } = {}) {
  const rows = new Map(appointments.map(a => [a.appointmentId, structuredClone(a)])), records = new Map(), transfers = [], pages = [];
  mock.method(kms, 'decryptPHI', async fields => fields);
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(aws, 'getSSMParameter', async () => key);
  mock.method(Stripe.prototype, '_prepResources', function () {
    this.transfers = { create: async (params, options) => { transfers.push({ params, options }); return transfer(params, options); } };
  });
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    const input = command.input, kind = command.constructor.name, v = input.ExpressionAttributeValues;
    if (input.IndexName === 'StatusIndex') {
      assert.equal(input.FilterExpression, 'timeSlot <= :cutoff AND paymentStatus IN (:paid, :subscriptionFree) AND (attribute_not_exists(payoutProcessed) OR payoutProcessed = :false)');
      const all = [...rows.values()], index = input.ExclusiveStartKey?.index ?? 0, row = all[index];
      pages.push(index);
      const match = row && row.createdAt <= v[':cutoff'] && row.timeSlot <= v[':cutoff'] && !row.payoutProcessed && [v[':paid'], v[':subscriptionFree']].includes(row.paymentStatus);
      return { Items: match ? [structuredClone(row)] : [], ...(index + 1 < all.length ? { LastEvaluatedKey: { index: index + 1 } } : {}) };
    }
    if (input.TableName === process.env.TABLE_DOCTORS) return { Items: [{ doctorId: v[':did'], tier: 'new', name: 'Dr Test', stripeConnectAccountId: account }] };
    if (kind === 'TransactWriteCommand') {
      assert.ok(input.TransactItems.length <= 100);
      if (beforeClaim) { const hook = beforeClaim; beforeClaim = undefined; await hook(rows); }
      const [{ Put: record }, ...claims] = input.TransactItems;
      const recordId = `${record.Item.doctorId}|${record.Item.periodEndPayoutId}`;
      const free = claims.every(({ Update: u }) => /attribute_not_exists\(payoutProcessed\) OR payoutProcessed = :false/.test(u.ConditionExpression)
        && u.ConditionExpression.includes('paymentStatus IN (:paid, :subscriptionFree)') && ['paid', 'subscription_free'].includes(rows.get(u.Key.appointmentId).paymentStatus)
        && !rows.get(u.Key.appointmentId).payoutProcessed && rows.get(u.Key.appointmentId).status === 'COMPLETED');
      if (records.has(recordId) || !free) throw Object.assign(new Error('test cancelled'), { name: 'TransactionCanceledException' });
      records.set(recordId, structuredClone(record.Item));
      for (const { Update: u } of claims) Object.assign(rows.get(u.Key.appointmentId), { payoutProcessed: true, payoutId: u.ExpressionAttributeValues[':pid'] });
      return {};
    }
    if (kind === 'UpdateCommand' && input.TableName === process.env.TABLE_DOCTOR_PAYOUTS) {
      Object.assign(records.get(`${input.Key.doctorId}|${input.Key.periodEndPayoutId}`), { status: v[':status'], stripeTransferId: v[':transfer'] }); return {};
    }
    throw new Error(`Unexpected command ${kind} ${input.TableName}`);
  } }));
  const controller = require('./dist/booking-service/src/controllers/payout.controller.js'), invoke = controllerHttpHarness();
  const as = handler => () => invoke(handler, { user: { sub: 'test-admin', region: 'US', isAdmin: true } });
  return { pending: as(controller.getPendingPayouts), execute: as(controller.executePayouts), rows, records: () => [...records.values()], transfers, pages };
}

test('the hold counts from the visit, not the booking, and every index page is read', async () => {
  try {
    // apt-recent was booked two months ago but happened yesterday: a refund is still possible, so it is held.
    const h = payoutHarness({ appointments: [visit('apt-recent', 1), visit('apt-old-1', 8), visit('apt-boundary', 6.9), visit('apt-old-2', 30), visit('apt-paid', 30, { payoutProcessed: true })] });
    const result = await h.pending();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.doctors.map(d => d.appointments), [['apt-old-1', 'apt-old-2']]);
    assert.deepEqual(h.pages, [0, 1, 2, 3, 4]);
  } finally { mock.restoreAll(); }
});

test('a payout claims its appointments, transfers once with a deterministic key and pays nothing on a second run', async () => {
  try {
    const appointments = [visit('apt-b', 10), visit('apt-a', 9)];
    const h = payoutHarness({ appointments });
    const first = await h.execute();
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.results[0].status, 'paid');
    assert.equal(h.transfers.length, 1);
    const { params, options } = h.transfers[0];
    assert.equal(params.amount, 8000, '80% of $100'); assert.match(options.idempotencyKey, /^doctor-payout:[0-9a-f]{32}$/);
    assert.deepEqual(h.records().map(r => [r.status, r.stripeTransferId, r.totalVisits]), [['paid', 'tr_test', 2]]);
    assert.ok(Math.abs(Date.now() - Date.parse(h.records()[0].createdAt)) < 60_000, 'the history sorts by it');
    assert.deepEqual((await h.execute()).body.results, []); assert.equal(h.transfers.length, 1);
    mock.restoreAll();
    const again = payoutHarness({ appointments: [...appointments].reverse() });
    await again.execute();
    assert.equal(again.transfers[0].options.idempotencyKey, options.idempotencyKey, 'same appointments, same key');
  } finally { mock.restoreAll(); }
});

test('an appointment another run claimed is never paid twice', async () => {
  try {
    const h = payoutHarness({ appointments: [visit('apt-1', 10), visit('apt-2', 10)], beforeClaim: rows => { rows.get('apt-2').payoutProcessed = true; } });
    const result = await h.execute();
    assert.equal(result.body.results[0].status, 'skipped'); assert.equal(h.transfers.length, 0);
    assert.equal(h.rows.get('apt-1').payoutProcessed, undefined, 'the rest stays eligible'); assert.equal(h.records().length, 0);
  } finally { mock.restoreAll(); }
  try {
    const h = payoutHarness({ appointments: [visit('apt-1', 10)] });
    const results = await Promise.all([h.execute(), h.execute()]);
    assert.equal(h.transfers.length, 1, JSON.stringify(results.map(r => r.body)));
  } finally { mock.restoreAll(); }
});

test('a refused transfer is recorded as failed, an unknown outcome stays pending, and neither is paid again by the next run', async () => {
  for (const [error, status] of [[{ type: 'StripeInvalidRequestError', statusCode: 400 }, 'failed'], [{ type: 'StripeConnectionError' }, 'pending'], [{ type: 'StripeAPIError', statusCode: 500 }, 'pending'],
    [{ type: 'StripeInvalidRequestError', code: 'idempotency_key_in_use', statusCode: 409 }, 'pending']]) {
    try {
      const h = payoutHarness({ appointments: [visit('apt-1', 10)], transfer: () => { throw Object.assign(new Error('test transfer failure'), error); } });
      assert.equal((await h.execute()).body.results[0].status, status);
      assert.deepEqual(h.records().map(r => r.status), [status]);
      await h.execute(); assert.equal(h.transfers.length, 1);
    } finally { mock.restoreAll(); }
  }
});

test('without a Connect account nothing is claimed; more than 99 visits are split into separate payouts', async () => {
  try {
    const h = payoutHarness({ appointments: [visit('apt-1', 10)], account: null });
    assert.equal((await h.execute()).body.results[0].status, 'pending');
    assert.equal(h.rows.get('apt-1').payoutProcessed, undefined, 'paid once an account is linked'); assert.equal(h.records().length, 0);
  } finally { mock.restoreAll(); }
  try {
    const h = payoutHarness({ appointments: Array.from({ length: 120 }, (_, i) => visit(`apt-${i}`, 10)) });
    assert.deepEqual((await h.execute()).body.results.map(r => [r.visits, r.status]), [[99, 'paid'], [21, 'paid']]);
    assert.equal(new Set(h.transfers.map(t => t.options.idempotencyKey)).size, 2);
  } finally { mock.restoreAll(); }
});

test('payouts refuse a non-test Stripe key', async () => {
  try {
    const h = payoutHarness({ appointments: [visit('apt-1', 10)], key: 'sk_live_double' });
    const result = await h.execute();
    assert.equal(result.status, 503); assert.equal(result.body.error, 'PAYOUTS_UNAVAILABLE');
    assert.equal(h.transfers.length, 0); assert.equal(h.rows.get('apt-1').payoutProcessed, undefined);
  } finally { mock.restoreAll(); }
});

test('a refunded visit is never paid out, also when the refund lands between the read and the claim', async () => {
  try {
    const h = payoutHarness({ appointments: [visit('apt-ok', 10), visit('apt-free', 10, { paymentStatus: 'subscription_free' }), visit('apt-refunded', 10, { paymentStatus: 'refunded' }), visit('apt-part', 10, { paymentStatus: 'partially_refunded' })] });
    assert.deepEqual((await h.pending()).body.doctors.map(d => d.appointments), [['apt-ok', 'apt-free']]);
  } finally { mock.restoreAll(); }
  try {
    const h = payoutHarness({ appointments: [visit('apt-1', 10)], beforeClaim: rows => { rows.get('apt-1').paymentStatus = 'refunded'; } });
    assert.equal((await h.execute()).body.results[0].status, 'skipped'); assert.equal(h.transfers.length, 0);
  } finally { mock.restoreAll(); }
});
