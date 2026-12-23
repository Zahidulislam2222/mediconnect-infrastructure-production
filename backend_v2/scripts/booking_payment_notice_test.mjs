// F3 (memory/followups-2-acceptance-20260926.md): payment notices go to the decrypted email on the patient profile,
// never to a field no writer sets; a notice that cannot be addressed is logged and never breaks the webhook.
// Genuinely signed local test events and an in-memory DynamoDB double; no provider requests.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import { holds } from './fixtures/dynamodb-conditions.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { providerRefunds } from './fixtures/provider-refunds.mjs';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
// EU events go to the EU regional service, which verifies them with its own endpoint secret (T8-35).
process.env.AWS_REGION = 'eu-central-1';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const Stripe = require('stripe');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const notifications = require('./dist/shared/notifications.js');
const billing = require('./dist/booking-service/src/controllers/billing.controller.js');
const logger = require('./dist/shared/logger.js');
const kms = require('./dist/shared/kms-crypto.js');
const provider = require('./dist/booking-service/src/providers/stripe.js');

const WEBHOOK_SECRET = 'whsec_test_secret';
const APPOINTMENTS = process.env.TABLE_APPOINTMENTS, BILLS = process.env.TABLE_TRANSACTIONS, EVENTS = process.env.TABLE_WEBHOOK_EVENTS;
const PATIENTS = process.env.TABLE_PATIENTS, SUBS = process.env.TABLE_SUBSCRIPTIONS;
const PATIENT_EMAIL = 'patient@example.test';

const rowKey = (table, key) => `${table}|${JSON.stringify(Object.entries(key).sort())}`;
function apply(item, expression, names = {}, values = {}) {
  const [set, remove] = expression.split(/\sREMOVE\s+/i);
  if (remove) { apply(item, set, names, values); return apply(item, `REMOVE ${remove}`, names); }
  if (/^REMOVE\s/i.test(expression)) { for (const name of expression.replace(/^REMOVE\s+/i, '').split(',').map(one => one.trim())) delete item[names[name] ?? name]; return; }
  for (const assignment of expression.replace(/^SET\s+/i, '').split(',')) {
    const [target, source] = assignment.split('=').map(s => s.trim());
    if (!/^:\w+$/.test(source)) throw new Error(`Test double cannot apply update: ${assignment}`);
    item[target.startsWith('#') ? names[target] : target] = structuredClone(values[source]);
  }
}

function harness({ profile = { email: `phi:kms:${PATIENT_EMAIL}` }, failDecrypt = false, bill = null, withoutVisit = false, refund = async () => ({ status: 'succeeded' }) } = {}) {
  const rows = new Map();
  const put = (table, key, item) => rows.set(rowKey(table, key), structuredClone({ ...item, ...key }));
  const get = (table, key) => rows.get(rowKey(table, key));
  if (profile) put(PATIENTS, { patientId: 'test-patient' }, profile);
  if (!withoutVisit) put(APPOINTMENTS, { appointmentId: 'test-apt' }, { patientId: 'test-patient', status: 'PENDING_PAYMENT' });
  put(BILLS, { billId: 'test-bill' }, { referenceId: 'test-apt', patientId: 'test-patient', amount: 50, type: 'BOOKING_FEE', status: 'PENDING', ...bill });
  put(SUBS, { patientId: 'test-patient' }, { stripeSubscriptionId: 'sub_test', status: 'active', planId: 'premium', cycleStart: '2026-01-01T00:00:00.000Z' });
  const notices = [], decryptRegions = [];
  mock.method(aws, 'getSSMParameter', async name => name.includes('webhook') ? WEBHOOK_SECRET : 'sk_test_key');
  const errors = mock.method(logger, 'safeError', () => {});
  mock.method(logger, 'safeLog', () => {});
  mock.method(audit, 'writeAuditLog', async () => {});
  const revenue = mock.method(billing, 'pushRevenueToBigQuery', async () => {}), refunds = [];
  const { createStripeClient } = provider, payment = providerRefunds();
  mock.method(provider, 'createStripeClient', key => { const client = createStripeClient(key); mock.method(client.refunds, 'list', payment.list); mock.method(client.refunds, 'create', async (body, options) => { refunds.push([body.payment_intent, options.idempotencyKey]); return refund(options.idempotencyKey); }); return client; });
  mock.method(billing, 'pushAppointmentToBigQuery', async () => {});
  mock.method(notifications, 'sendNotification', async notice => { notices.push(notice); });
  mock.method(kms, 'decryptPHI', async (fields, keyRegion) => {
    decryptRegions.push(keyRegion);
    if (failDecrypt) throw new Error('KMS unavailable');
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v).replace(/^phi:kms:/, '')]));
  });
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    await new Promise(done => setImmediate(done));
    const input = command.input, kind = command.constructor.name;
    if (kind === 'GetCommand') {
      const item = get(input.TableName, input.Key);
      if (!item || !input.ProjectionExpression) return { Item: item && structuredClone(item) };
      return { Item: Object.fromEntries(input.ProjectionExpression.split(',').map(f => f.trim()).filter(f => f in item).map(f => [f, item[f]])) };
    }
    if (kind === 'PutCommand') {
      assert.equal(input.TableName, EVENTS, 'only the event claim is put');
      if (get(EVENTS, { eventId: input.Item.eventId })) throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      put(EVENTS, { eventId: input.Item.eventId }, input.Item); return {};
    }
    if (kind === 'TransactWriteCommand') {
      const failed = input.TransactItems.map(entry => { const spec = Object.values(entry)[0]; return !holds(get(spec.TableName, spec.Key), spec.ConditionExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues); });
      if (failed.some(Boolean)) throw Object.assign(new Error('test conditional'), { name: 'TransactionCanceledException', CancellationReasons: failed.map(no => ({ Code: no ? 'ConditionalCheckFailed' : 'None' })) });
    }
    if (kind === 'DeleteCommand' || kind === 'UpdateCommand') {
      if (!holds(get(input.TableName, input.Key), input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      if (kind === 'DeleteCommand') { rows.delete(rowKey(input.TableName, input.Key)); return {}; }
    }
    const updates = kind === 'TransactWriteCommand' ? input.TransactItems.filter(entry => entry.Update).map(entry => entry.Update)
      : kind === 'UpdateCommand' ? [input] : null;
    if (!updates) throw new Error(`Unexpected command ${kind}`);
    for (const spec of updates) {
      assert.ok(spec, 'only Update transaction items are expected');
      const next = structuredClone(get(spec.TableName, spec.Key) ?? {});
      apply(next, spec.UpdateExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues);
      put(spec.TableName, spec.Key, next);
    }
    return {};
  } }));
  const { handleStripeWebhook } = require('./dist/booking-service/src/controllers/webhook.controller.js');
  const stripe = new Stripe('sk_test_key');
  let sequence = 0;
  async function deliver(type, object, created) {
    payment.observe(type, object);
    const payload = JSON.stringify({ id: `evt_test_${++sequence}`, object: 'event', api_version: '2023-10-16', type, created: created ?? 1772323200 + sequence, data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    const result = { status: 200 };
    const res = { status(code) { result.status = code; return this; }, json(body) { result.body = body; return this; }, send(body) { result.body = body; return this; } };
    await handleStripeWebhook({ body: Buffer.from(payload), headers: { 'stripe-signature': signature } }, res);
    for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done));
    return result;
  }
  const notLogged = () => errors.mock.calls.some(call => /not notified/i.test(String(call.arguments[0])));
  return { payment, deliver, notices, decryptRegions, notLogged, refunds, revenue: () => revenue.mock.calls, errors: () => errors.mock.calls.map(call => String(call.arguments[0])), bill: () => get(BILLS, { billId: 'test-bill' }), visit: () => get(APPOINTMENTS, { appointmentId: 'test-apt' }) };
}

// EU differs from the default AWS_REGION, so the decrypt region comes from the event's own metadata.
const metadata = { billId: 'test-bill', referenceId: 'test-apt', type: 'BOOKING_FEE', patientId: 'test-patient', region: 'EU' };
const EVENTS_UNDER_TEST = [
  ['payment_intent.payment_failed', 'PAYMENT_FAILED', { id: 'pi_test', object: 'payment_intent', amount: 5000, currency: 'usd',
    status: 'requires_payment_method', last_payment_error: { message: 'Your card was declined.' }, metadata }],
  ['payment_intent.succeeded', 'PAYMENT_SUCCESS', { id: 'pi_test', object: 'payment_intent', amount: 5000, currency: 'usd',
    status: 'succeeded', metadata }],
  ['invoice.payment_failed', 'PAYMENT_FAILED', { id: 'in_test', object: 'invoice', subscription: 'sub_test', attempt_count: 1,
    // A declined renewal: the invoice names the previous period, its subscription line the unpaid one.
    billing_reason: 'subscription_cycle', period_start: 1767225600, period_end: 1769904000, lines: { object: 'list', has_more: false, data: [{ id: 'il_test',
      object: 'line_item', type: 'subscription', proration: false, subscription: 'sub_test', price: { id: 'price_testpremium' }, period: { start: 1769904000, end: 1772323200 } }] },
    metadata: { patientId: 'test-patient', region: 'EU' } }],
];

for (const [type, noticeType, object] of EVENTS_UNDER_TEST) {
  test(`${type}: the notice goes to the decrypted email on the patient profile`, async () => {
    try {
      const h = harness();
      assert.equal((await h.deliver(type, object)).status, 200);
      assert.deepEqual(h.notices.map(n => [n.type, n.recipientEmail]), [[noticeType, PATIENT_EMAIL]]);
      assert.ok(h.decryptRegions.length > 0 && h.decryptRegions.every(r => r === 'EU'), `decrypted with the event region: ${h.decryptRegions}`);
    } finally { mock.restoreAll(); }
  });

  for (const [label, options] of [['no profile email', { profile: { name: 'phi:kms:Test Patient' } }], ['decrypt failure', { failDecrypt: true }]]) {
    test(`${type}: ${label} sends nothing, is logged, and the event is still acknowledged`, async () => {
      try {
        const h = harness(options);
        assert.equal((await h.deliver(type, object)).status, 200);
        assert.equal(h.notices.length, 0, 'no notice without a real recipient');
        assert.ok(h.notLogged(), 'the unnotified patient is logged');
      } finally { mock.restoreAll(); }
    });
  }
}

test('payment_intent.succeeded: the bill\'s own patient is notified, not the patient named in event metadata', async () => {
  try {
    const h = harness();
    const [, , object] = EVENTS_UNDER_TEST[1];
    assert.equal((await h.deliver('payment_intent.succeeded', { ...object, metadata: { ...metadata, patientId: 'test-other-patient' } })).status, 200);
    assert.deepEqual(h.notices.map(n => n.recipientEmail), [PATIENT_EMAIL]);
  } finally { mock.restoreAll(); }
});

// Phase 3-4 reviews 2026-12-23: the provider took a booking payment, but no visit was saved (the answer was lost, or the
// process stopped). The money goes back by itself, once, and never while the booking may still be being saved.
const paid = { ...EVENTS_UNDER_TEST[1][2], metadata: (({ referenceId: _none, ...sent }) => sent)(metadata) }; // the booking's payment carries no reference
const refunded = { id: 'ch_test', object: 'charge', amount: 5000, amount_refunded: 5000, refunded: true, captured: true, currency: 'usd', payment_intent: 'pi_test', metadata: paid.metadata };
const processing = (minutes, more = {}) => ({ status: 'PROCESSING', paymentIntentId: 'pi_test', createdAt: new Date(Date.now() - minutes * 60_000).toISOString(), ...more });
for (const [label, bill] of [['the process stopped after the capture', processing(11)], ['the answer of the capture was lost', processing(0, { outcomeUnknownAt: new Date().toISOString() })]]) {
  test(`a booking payment without a visit is returned: ${label}`, async () => {
    try {
      const h = harness({ bill, withoutVisit: true });
      assert.equal((await h.deliver('payment_intent.succeeded', paid)).status, 200);
      assert.deepEqual(h.refunds, [['pi_test', 'booking-compensation-refund:pi_test']]);
      assert.deepEqual([h.bill().status, h.bill().reviewReason], ['PAID', 'BOOKING_NOT_SAVED']);
      assert.equal((await h.deliver('payment_intent.succeeded', paid)).status, 200); assert.equal(h.refunds.length, 1, 'a second event returns nothing more');
      assert.equal((await h.deliver('charge.refunded', refunded)).status, 200);
      assert.equal(h.bill().status, 'REFUNDED'); assert.equal(h.visit(), undefined);
      assert.equal(h.revenue().length, 0, 'it never counted as income, so nothing is taken back');
    } finally { mock.restoreAll(); }
  });
}
test('a refund of a payment without a visit that fails later adds no income, and the bill no longer says "refunded"', async () => {
  try {
    const h = harness({ bill: processing(0, { outcomeUnknownAt: new Date().toISOString() }), withoutVisit: true });
    // The refund event can arrive before the row says that no visit exists.
    assert.equal((await h.deliver('charge.refunded', refunded)).status, 200);
    assert.deepEqual([h.bill().status, h.bill().reviewReason], ['REFUNDED', 'BOOKING_NOT_SAVED']);
    const failed = { id: 're_test', object: 'refund', amount: 5000, status: 'failed', payment_intent: 'pi_test', metadata: paid.metadata };
    for (const type of ['refund.failed', 'refund.updated']) assert.equal((await h.deliver(type, failed)).status, 200);
    assert.deepEqual([h.revenue().length, h.bill().status, h.bill().refundedAmountMinor], [0, 'PAID', undefined]);
    assert.ok(h.errors().some(text => /a person must return the money/.test(text)));
    assert.equal((await h.deliver('charge.refunded', refunded)).status, 200, 'the refund made by hand');
    h.payment.follow = false; assert.equal((await h.deliver('refund.updated', failed)).status, 200, 'the old failure, delivered again');
    assert.deepEqual([h.bill().status, h.revenue().length], ['REFUNDED', 0]);
  } finally { mock.restoreAll(); }
});
test('the payment event arriving again after the refund changes nothing', async () => {
  try {
    const h = harness({ bill: { status: 'REFUNDED', paymentIntentId: 'pi_test', refundedAmountMinor: 5000 }, withoutVisit: true });
    assert.equal((await h.deliver('payment_intent.succeeded', paid)).status, 200);
    assert.deepEqual([h.bill().status, h.refunds, h.visit()], ['REFUNDED', [], undefined]);
  } finally { mock.restoreAll(); }
});
test('a booking that may still be being saved is left alone, and Stripe is asked to come back', async () => {
  try {
    const h = harness({ bill: processing(1), withoutVisit: true });
    assert.equal((await h.deliver('payment_intent.succeeded', paid)).status, 503);
    assert.deepEqual([h.refunds, h.bill().status], [[], 'PROCESSING']);
  } finally { mock.restoreAll(); }
});
test('a refund the provider refuses or cannot answer: marked for a person, or tried again', async () => {
  try {
    const refused = harness({ bill: processing(11), withoutVisit: true, refund: async () => ({ status: 'failed' }) });
    assert.equal((await refused.deliver('payment_intent.succeeded', paid)).status, 200);
    assert.deepEqual([refused.bill().status, refused.bill().reviewReason], ['PAID', 'BOOKING_NOT_SAVED']);
    assert.ok(refused.errors().some(text => /a person must return the money/.test(text)));
    mock.restoreAll();
    const down = harness({ bill: processing(11), withoutVisit: true, refund: async () => { throw new Error('test: provider down'); } });
    assert.equal((await down.deliver('payment_intent.succeeded', paid)).status, 503); assert.equal(down.bill().status, 'PROCESSING');
    assert.equal(down.refunds.length, 1, 'no answer at all: the same key again at the next delivery'); assert.ok(down.errors().some(text => /CRITICAL.*could not be requested/.test(text)));
  } finally { mock.restoreAll(); }
});
test('a server error that the provider repeats for its key does not block the refund: a new key asks again, and the money goes back once', async () => {
  const first = 'booking-compensation-refund:pi_test', serverError = () => Object.assign(new Error('test'), { type: 'StripeAPIError' });
  for (const second of [async () => ({ status: 'succeeded' }), async () => { throw Object.assign(new Error('test'), { type: 'StripeInvalidRequestError', code: 'charge_already_refunded' }); }]) {
    try {
      const h = harness({ bill: processing(11), withoutVisit: true, refund: async key => { if (key === first) throw serverError(); return second(); } });
      assert.equal((await h.deliver('payment_intent.succeeded', paid)).status, 200);
      assert.equal(h.refunds.length, 2); assert.notEqual(h.refunds[1][1], first); assert.ok(h.refunds[1][1].startsWith(`${first}:`));
      assert.deepEqual([h.bill().status, h.bill().reviewReason], ['PAID', 'BOOKING_NOT_SAVED']);
    } finally { mock.restoreAll(); }
  }
});
test('a refund without a visit that fails before its own event arrives, or fails twice, never leaves "refunded" behind', async () => {
  try {
    const h = harness({ bill: { status: 'PAID', paymentIntentId: 'pi_test', reviewReason: 'BOOKING_NOT_SAVED' }, withoutVisit: true });
    const failed = (id, created) => ({ id, object: 'refund', amount: 5000, status: 'failed', payment_intent: 'pi_test', metadata: paid.metadata, created });
    assert.equal((await h.deliver('refund.failed', failed('re_1', 1000), 1300)).status, 200); h.payment.follow = false;
    assert.equal((await h.deliver('charge.refunded', refunded, 1001)).status, 200, 'the older event, delivered later');
    assert.deepEqual([h.bill().status, h.bill().refundedAmountMinor], ['PAID', undefined]);
    h.payment.follow = true; assert.equal((await h.deliver('charge.refunded', refunded, 2001)).status, 200, 'refunded again by hand'); assert.equal(h.bill().status, 'REFUNDED');
    assert.equal((await h.deliver('refund.failed', failed('re_2', 2000), 2300)).status, 200, 'that one fails too');
    assert.deepEqual([h.bill().status, h.bill().refundedAmountMinor, h.revenue().length], ['PAID', undefined, 0]);
  } finally { mock.restoreAll(); }
});
test('a hold that ended without taking money closes its row and records no refund', async () => {
  try {
    const h = harness({ bill: processing(60), withoutVisit: true });
    assert.equal((await h.deliver('charge.refunded', { ...refunded, captured: false })).status, 200); assert.equal(h.bill().status, 'PROCESSING');
    assert.equal((await h.deliver('payment_intent.canceled', { ...paid, id: 'pi_other', status: 'canceled' })).status, 200); assert.ok(h.bill(), 'another payment of the same bill');
    assert.equal((await h.deliver('payment_intent.canceled', { ...paid, status: 'canceled' })).status, 200); assert.equal(h.bill(), undefined);
    assert.equal((await h.deliver('charge.refunded', { ...refunded, captured: false })).status, 200, 'the row is already gone');
    mock.restoreAll();
    const settled = harness({ bill: { status: 'PAID', paymentIntentId: 'pi_test' } });
    assert.equal((await settled.deliver('payment_intent.canceled', { ...paid, status: 'canceled' })).status, 200); assert.equal(settled.bill().status, 'PAID');
  } finally { mock.restoreAll(); }
});
