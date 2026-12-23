// S3/S7 (memory/safe-followups-acceptance-20260925.md): the Stripe refund webhooks tell the patient only what is true
// and hand a failed appointment refund to a person. Genuinely signed local test events and an in-memory DynamoDB
// double; no provider requests.
import './fixtures/no-cloud.mjs';
import { test, mock, afterEach } from 'node:test';
import { once } from 'node:events';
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
// DYNAMO_TABLE names a different table in each service; the booking webhook must not depend on it (R5).
delete process.env.DYNAMO_TABLE;
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const Stripe = require('stripe');
const express = require('express');
const servers = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const notifications = require('./dist/shared/notifications.js');
const billing = require('./dist/booking-service/src/controllers/billing.controller.js');
const logger = require('./dist/shared/logger.js');
const kms = require('./dist/shared/kms-crypto.js');
const { ANALYTICS_KEY_EXHAUSTED } = require('./dist/shared/analytics-sink.js');
const { REFUND_NOTICES } = require('./dist/booking-service/src/content/cancellation.js');

const WEBHOOK_SECRET = 'whsec_test_secret';
const APPOINTMENTS = process.env.TABLE_APPOINTMENTS, BILLS = process.env.TABLE_TRANSACTIONS, EVENTS = process.env.TABLE_WEBHOOK_EVENTS;
// The patient's contact email lives only on the patient profile (TABLE_PATIENTS), KMS-encrypted by the patient service.
const PATIENTS = process.env.TABLE_PATIENTS;
const KEYS = { [APPOINTMENTS]: ['appointmentId'], [BILLS]: ['billId'], [EVENTS]: ['eventId'], [PATIENTS]: ['patientId'] };
const STORED_EMAIL = 'phi:kms:patient@example.test', PATIENT_EMAIL = 'patient@example.test';

// Evaluates only the expression forms these handlers use; anything else throws so it cannot silently pass.
const resolve = (path, names = {}) => path.startsWith('#') ? names[path] : path;
// A document path such as refundAnalyticsPending.#ref (T3-4 outbox) reads nested attributes.
const read = (item, path, names = {}) => path.split('.').reduce((value, part) => value?.[resolve(part, names)], item);
function holds(item, expression, names = {}, values = {}) {
  if (!expression) return true;
  return expression.split(/\s+AND\s+/).every(clause => {
    let m;
    if ((m = clause.match(/^attribute_not_exists\((\S+)\)$/))) return read(item, m[1], names) === undefined;
    if ((m = clause.match(/^(\S+)\s*=\s*(:\w+)$/))) return item !== undefined && read(item, m[1], names) === values[m[2]];
    throw new Error(`Test double cannot evaluate condition: ${clause}`);
  });
}
/** Real DynamoDB rejects expression placeholders that the expressions do not use. */
function assertPlaceholdersUsed(spec) {
  const text = [spec.UpdateExpression, spec.ConditionExpression].filter(Boolean).join(' ');
  for (const name of Object.keys(spec.ExpressionAttributeNames ?? {})) assert.ok(text.includes(name), `unused name ${name}`);
  for (const value of Object.keys(spec.ExpressionAttributeValues ?? {})) assert.ok(new RegExp(`${value}(?!\\w)`).test(text), `unused value ${value}`);
}
function apply(item, expression, names = {}, values = {}) {
  const [setPart, removePart] = expression.split(/\s*\bREMOVE\s+/i);
  if (removePart !== undefined) { if (setPart.trim()) apply(item, setPart, names, values); for (const name of removePart.split(',')) delete item[resolve(name.trim(), names)]; return; }
  // list_append(if_not_exists(x, :empty), :more) (refund analytics given up on, review 3 #2)
  const append = expression.match(/^SET\s+(\S+)\s*=\s*list_append\(if_not_exists\((\S+),\s*(:\w+)\),\s*(:\w+)\)$/i);
  if (append) {
    assert.equal(append[1], append[2], 'list_append reads the attribute it writes');
    item[resolve(append[1], names)] = [...(item[resolve(append[1], names)] ?? structuredClone(values[append[3]])), ...structuredClone(values[append[4]])];
    return;
  }
  for (const assignment of expression.replace(/^SET\s+/i, '').split(',')) {
    const [target, source] = assignment.split('=').map(s => s.trim());
    if (!/^:\w+$/.test(source)) throw new Error(`Test double cannot apply update: ${assignment}`);
    item[resolve(target, names)] = structuredClone(values[source]);
  }
}
const cancelled = codes => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException', CancellationReasons: codes.map(Code => ({ Code })) });

function harness({ appointment = {}, refundRow = {}, withoutRefundRow = false, failTransactions = 0, withoutPatientEmail = false, failDecrypt = false, chargeBill = {}, ledgerReadBarrier = 0, denyEventCompletion = 0, denyClaim = 0, denyRelease = 0 } = {}) {
  const rows = new Map();
  const key = (table, item) => `${table}|${KEYS[table].map(k => item[k]).join('|')}`;
  const put = (table, item) => rows.set(key(table, item), structuredClone(item));
  const get = (table, k) => rows.get(key(table, k));
  if (!withoutPatientEmail) put(PATIENTS, { patientId: 'test-patient', name: 'phi:kms:Test Patient', email: STORED_EMAIL });
  put(APPOINTMENTS, { appointmentId: 'test-apt', patientId: 'test-patient', status: 'REFUNDED',
    refundId: 're_test_1', refundStatus: 'ISSUED', ...appointment });
  if (!withoutRefundRow) put(BILLS, { billId: 'refund-test-apt', referenceId: 'test-apt', type: 'REFUND', amount: -50, status: 'PROCESSED',
    refundId: 're_test_1', refundStatus: 'ISSUED', ...refundRow });
  put(BILLS, { billId: 'test-bill', type: 'BOOKING_FEE', referenceId: 'test-apt', status: 'PAID', patientId: 'test-patient', doctorId: 'test-doctor', ...chargeBill });
  // ledgerReadBarrier n: the first n reads of the charge's bill all complete before any of them returns, so n
  // overlapping deliveries are proven to read the same ledger state before either writes (review 3 #7).
  let barrierReads = 0, openBarrier; const barrier = new Promise(done => { openBarrier = done; });
  const ledgerReads = { overlapped: 0 };
  let transactionFailures = failTransactions;
  const regions = [], notices = [], intentLookups = [];
  // T3-4: a failed refund's bill comes from its PaymentIntent. Stub the provider read so no request leaves the test.
  const provider = require('./dist/booking-service/src/providers/stripe.js'), payment = providerRefunds();
  mock.method(provider, 'createStripeClient', key => {
    const client = new Stripe(key);
    client.refunds.list = payment.list;
    client.paymentIntents.retrieve = async id => { intentLookups.push(id); return { id, metadata: { billId: 'test-bill', patientId: 'test-patient', doctorId: 'test-doctor' }, invoice: null }; };
    return client;
  });
  mock.method(aws, 'getSSMParameter', async name => name.includes('webhook') ? WEBHOOK_SECRET : 'sk_test_key');
  const effects = { audit: mock.method(audit, 'writeAuditLog', async () => {}), errors: mock.method(logger, 'safeError', () => {}) };
  effects.revenue = mock.method(billing, 'pushRevenueToBigQuery', async () => {});
  mock.method(billing, 'pushAppointmentToBigQuery', async () => {});
  mock.method(notifications, 'sendNotification', async notice => { notices.push(notice); });
  const decrypts = mock.method(kms, 'decryptPHI', async (fields, region) => {
    if (failDecrypt) throw new Error('KMS unavailable');
    assert.equal(region, 'EU', 'decrypted with the refund region key');
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v).replace(/^phi:kms:/, '')]));
  });
  mock.method(aws, 'getRegionalClient', selected => { regions.push(selected); return { send: async command => {
    await new Promise(done => setImmediate(done));
    const input = command.input, kind = command.constructor.name;
    if (kind === 'GetCommand') {
      const item = get(input.TableName, input.Key);
      if (ledgerReadBarrier && input.TableName === BILLS && input.Key.billId === 'test-bill' && barrierReads < ledgerReadBarrier) {
        if (++barrierReads === ledgerReadBarrier) openBarrier();
        await barrier; ledgerReads.overlapped++;
      }
      return { Item: item && structuredClone(item) };
    }
    if (kind === 'PutCommand') {
      if (input.TableName === EVENTS && denyClaim > 0) { denyClaim--; throw Object.assign(new Error('test not authorized for test-patient'), { name: 'AccessDeniedException' }); }
      if (!holds(get(input.TableName, input.Item), input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues))
        throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      put(input.TableName, input.Item); return {};
    }
    if (kind === 'UpdateCommand' && (input.TableName === EVENTS || input.TableName === BILLS)) {
      assertPlaceholdersUsed(input);
      // Live 2026-12-11: the runtime role could insert and delete receipts but not update them.
      if (input.TableName === EVENTS && denyEventCompletion > 0) { denyEventCompletion--; throw Object.assign(new Error('test not authorized for test-patient'), { name: 'AccessDeniedException' }); }
      const item = get(input.TableName, input.Key);
      if (!item || !holds(item, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues))
        throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      apply(item, input.UpdateExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues); return {};
    }
    if (kind === 'DeleteCommand') {
      if (input.TableName === EVENTS && denyRelease > 0) { denyRelease--; throw Object.assign(new Error('test throttled for test-patient'), { name: 'ProvisionedThroughputExceededException' }); }
      rows.delete(key(input.TableName, input.Key)); return {};
    }
    if (kind === 'TransactWriteCommand') {
      if (transactionFailures > 0) { transactionFailures--; throw cancelled(input.TransactItems.map(() => 'ThrottlingError')); }
      const staged = input.TransactItems.map(entry => {
        const [op, spec] = Object.entries(entry)[0];
        assert.equal(op, 'Update', `Unexpected transaction operation ${op}`);
        assertPlaceholdersUsed(spec);
        const item = get(spec.TableName, spec.Key);
        // A conditional update of a missing item fails; an unconditional one creates it, like DynamoDB.
        return { spec, item, ok: spec.ConditionExpression ? !!item && holds(item, spec.ConditionExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues) : true };
      });
      if (staged.some(s => !s.ok)) throw cancelled(staged.map(s => s.ok ? 'None' : 'ConditionalCheckFailed'));
      for (const s of staged) {
        const next = s.item ? structuredClone(s.item) : { ...s.spec.Key };
        apply(next, s.spec.UpdateExpression, s.spec.ExpressionAttributeNames, s.spec.ExpressionAttributeValues);
        put(s.spec.TableName, next);
      }
      return {};
    }
    throw new Error(`Unexpected command ${kind}`);
  } }; });
  const { handleStripeWebhook } = require('./dist/booking-service/src/controllers/webhook.controller.js');
  const app = express();
  app.post('/webhook', express.raw({ type: 'application/json' }), (req, res, next) => {
    Promise.resolve(handleStripeWebhook(req, res)).catch(next);
  });
  const server = app.listen(0, '127.0.0.1');
  const listening = once(server, 'listening');
  servers.push(server);

  const stripe = new Stripe('sk_test_key');
  let sequence = 0;
  async function deliver(type, object, eventId = `evt_test_${++sequence}`, apiVersion = '2023-10-16', created = undefined) {
    payment.observe(type, object);
    const payload = JSON.stringify({ id: eventId, object: 'event', type, api_version: apiVersion, ...(created === undefined ? {} : { created }), data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    await listening;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload,
    });
    return { status: response.status, body: await response.text() };
  }
  return { payment, chargeBill: () => get(BILLS, { billId: 'test-bill' }), setBill: bill => put(BILLS, bill), deliver, effects, notices, regions, decrypts, intentLookups, ledgerReads, apt: () => get(APPOINTMENTS, { appointmentId: 'test-apt' }), refundRow: () => get(BILLS, { billId: 'refund-test-apt' }) };
}

// The refund's own metadata region (EU) routes processing inside the EU service.
const failedRefund = (overrides = {}) => ({ id: 're_test_1', object: 'refund', status: 'failed', failure_reason: 'expired_or_canceled_card',
  payment_intent: 'pi_test', amount: 5000, currency: 'usd', metadata: { appointmentRefund: 'test-apt', region: 'EU' }, ...overrides });

// S3: charge.refunded can arrive while the card refund is still pending, so the patient is never told it was processed.
test('a charge.refunded notice says a refund was requested, never that it was processed', async () => {
  try {
    const h = harness();
    const charge = { id: 'ch_test', object: 'charge', amount_refunded: 5000,
      metadata: { appointmentId: 'test-apt', patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge)).status, 200);
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].recipientEmail, PATIENT_EMAIL, 'sent to the decrypted email on the patient profile');
    const text = `${h.notices[0].subject} ${h.notices[0].message}`;
    assert.doesNotMatch(text, /processed|succeeded|completed|successful/i, text);
    assert.match(h.notices[0].message, /requested/i);
    assert.match(h.notices[0].message, /\$50\.00/);
  } finally { mock.restoreAll(); }
});

// S7b: a failed refund returns the money to the merchant balance, so the records and the patient must say a person
// will refund it.
test('refund.failed hands our appointment refund to a person and tells the patient', async () => {
  try {
    const h = harness();
    assert.equal((await h.deliver('refund.failed', failedRefund())).status, 200);
    assert.equal(h.apt().refundStatus, 'REQUIRES_MANUAL_REFUND');
    assert.equal(h.apt().status, 'REFUNDED', 'the appointment status itself is left alone');
    assert.equal(h.refundRow().status, 'FAILED_REQUIRES_MANUAL_REFUND');
    assert.equal(h.refundRow().refundStatus, 'REQUIRES_MANUAL_REFUND');
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].message, REFUND_NOTICES.REQUIRES_MANUAL_REFUND);
    assert.equal(h.notices[0].recipientEmail, PATIENT_EMAIL, 'sent to the decrypted email on the patient profile');
    assert.deepEqual([...new Set(h.regions)], ['EU']);
  } finally { mock.restoreAll(); }
});

test('refund.failed that does not match the recorded appointment refund changes nothing and is logged', async () => {
  for (const [label, options, refund] of [
    ['another refund id', {}, failedRefund({ id: 're_test_other' })],
    ['refund row records another refund', { refundRow: { refundId: 're_test_other' } }, failedRefund()],
    ['no refund row', { withoutRefundRow: true }, failedRefund()],
    ['database unavailable', { failTransactions: 1 }, failedRefund()],
  ]) {
    try {
      const h = harness(options);
      assert.equal((await h.deliver('refund.failed', refund)).status, options.failTransactions || options.withoutRefundRow ? 503 : 200, label);
      assert.equal(h.apt().refundStatus, 'ISSUED', label);
      if (!options.withoutRefundRow) assert.equal(h.refundRow().status, 'PROCESSED', label);
      assert.equal(h.notices.length, 0, label);
      assert.ok(h.effects.errors.mock.calls.some(call => (options.failTransactions ? /provider sends the event again/ : /manual/i).test(String(call.arguments[0]))), `${label}: logged`);
    } finally { mock.restoreAll(); }
  }
});

// T8-35: on a shared Stripe account a failed refund carrying no MediConnect field is another application's.
test('refund.failed without any MediConnect marker is acknowledged and changes nothing', async () => {
  try {
    const h = harness({});
    const response = await h.deliver('refund.failed', failedRefund({ metadata: { region: 'EU' } }));
    assert.equal(response.status, 200); assert.match(response.body, /NOT_MEDICONNECT/);
    assert.equal(h.apt().refundStatus, 'ISSUED'); assert.equal(h.refundRow().status, 'PROCESSED');
    assert.equal(h.notices.length, 0); assert.equal(h.effects.audit.mock.callCount(), 0);
  } finally { mock.restoreAll(); }
});

// T8-39: the refund of a booking that could not be stored is created without metadata, so only its PaymentIntent says
// whose it is. The money is still ours to return: the failure must reach a person, not be acknowledged as foreign.
test('a failed compensation refund without metadata is found through its PaymentIntent and handed to a person', async () => {
  try {
    const h = harness({ withoutRefundRow: true, chargeBill: { status: 'REFUNDED', refundedAmountMinor: 5000 } });
    const provider = require('./dist/booking-service/src/providers/stripe.js');
    provider.createStripeClient.mock.mockImplementation(key => {
      const client = new Stripe(key); client.refunds.list = h.payment.list;
      client.paymentIntents.retrieve = async id => ({ id, metadata: { billId: 'test-bill', patientId: 'test-patient', doctorId: 'test-doctor', region: 'EU' }, invoice: null });
      return client;
    });
    const response = await h.deliver('refund.failed', failedRefund({ metadata: {} }));
    assert.equal(response.status, 200); assert.doesNotMatch(response.body, /ignored/);
    assert.ok(h.effects.errors.mock.calls.some(call => /re_test_1 failed.*manual refund follow-up required/.test(String(call.arguments[0]))));
    assert.deepEqual(revenueRows(h).map(({ billId, amount, status }) => ({ billId, amount, status })), [{ billId: 'test-bill', amount: 50, status: 'REFUND_FAILED' }]);
    assert.equal(h.apt().refundStatus, 'ISSUED', 'no appointment is named, so none is changed'); assert.deepEqual([...new Set(h.regions)], ['EU']);
    // The other region's endpoint receives the same event on the shared account: covered by webhook_routing_test (OTHER_REGION).
  } finally { mock.restoreAll(); }
});

test('refund.failed without a patient email still records the manual refund and logs the missed notice', async () => {
  try {
    const h = harness({ withoutPatientEmail: true });
    assert.equal((await h.deliver('refund.failed', failedRefund())).status, 200);
    assert.equal(h.apt().refundStatus, 'REQUIRES_MANUAL_REFUND');
    assert.equal(h.notices.length, 0);
    assert.ok(h.effects.errors.mock.calls.some(call => /test-apt.*not notified/i.test(String(call.arguments[0]))), 'missed notice logged');
  } finally { mock.restoreAll(); }
});

test('a throttled refund.failed write logs its cause and redelivery records the refund', async () => {
  try {
    const h = harness({ failTransactions: 1 });
    assert.equal((await h.deliver('refund.failed', failedRefund(), 'evt_test_retry')).status, 503);
    assert.equal(h.apt().refundStatus, 'ISSUED');
    assert.equal((await h.deliver('refund.failed', failedRefund(), 'evt_test_retry')).status, 200);
    assert.equal(h.apt().refundStatus, 'REQUIRES_MANUAL_REFUND');
    assert.ok(h.effects.errors.mock.calls.some(call => /ThrottlingError/.test(String(call.arguments[0]))), 'reason codes logged');
  } finally { mock.restoreAll(); }
});

// R5: the profile email is KMS ciphertext; a notice must never go to it, and a decrypt failure must not throw.
test('a refund notice is never sent to the stored ciphertext, and a decrypt failure is logged', async () => {
  const charge = { id: 'ch_test', object: 'charge', amount_refunded: 5000,
    metadata: { appointmentId: 'test-apt', patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
  for (const [label, type, object] of [['charge.refunded', 'charge.refunded', charge], ['refund.failed', 'refund.failed', failedRefund()]]) {
    try {
      const h = harness({ failDecrypt: true });
      assert.equal((await h.deliver(type, object)).status, 200, label);
      assert.ok(h.decrypts.mock.callCount() >= 1, `${label}: the stored email was decrypted`);
      assert.equal(h.notices.length, 0, `${label}: no notice to an undecrypted address`);
      assert.ok(h.effects.errors.mock.calls.some(call => /not notified|notice.*failed|follow-up.*failed/i.test(String(call.arguments[0]))), `${label}: logged`);
      if (type === 'refund.failed') assert.equal(h.apt().refundStatus, 'REQUIRES_MANUAL_REFUND', 'the manual refund is still recorded');
    } finally { mock.restoreAll(); }
  }
});

test('charge.refunded database failure is retried without sending an unrecorded refund notice', async () => {
  try {
    const h = harness({ failTransactions: 1 });
    const charge = { id: 'ch_test', amount_refunded: 5000, metadata: { appointmentId: 'test-apt', patientId: 'test-patient', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_charge_retry')).status, 503);
    assert.equal(h.notices.length, 0);
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_charge_retry')).status, 200);
    assert.equal(h.notices.length, 1);
  } finally { mock.restoreAll(); }
});

test('a denied receipt completion is retried and logs only the error name and event type (live 2026-12-11)', async () => {
  try {
    const h = harness({ denyEventCompletion: 1 });
    const charge = { id: 'ch_test', amount_refunded: 5000, metadata: { appointmentId: 'test-apt', patientId: 'test-patient', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_denied')).status, 503);
    const logged = h.effects.errors.mock.calls.find(call => /Durable processing failed/.test(String(call.arguments[0])));
    assert.ok(logged, 'failure logged');
    assert.deepEqual(logged.arguments[1], { errorName: 'AccessDeniedException', eventType: 'charge.refunded' });
    assert.doesNotMatch(JSON.stringify(logged.arguments), /test-patient|test-apt|ch_test|not authorized/);
    const noticesAfterFirst = h.notices.length;
    assert.equal(noticesAfterFirst, 1, 'the work ran once before the denied completion');
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_denied')).status, 200, 'redelivery completes');
    assert.equal(h.notices.length, noticesAfterFirst, 'the redelivery sends no second patient notice');
  } finally { mock.restoreAll(); }
});

test('a denied claim or a failed release is retried and logs only the error name and event type', async () => {
  try {
    const charge = { id: 'ch_test', amount_refunded: 5000, metadata: { appointmentId: 'test-apt', patientId: 'test-patient', region: 'EU' } };
    const logged = (h, text) => h.effects.errors.mock.calls.find(call => String(call.arguments[0]).includes(text));
    const denied = harness({ denyClaim: 1 });
    assert.equal((await denied.deliver('charge.refunded', charge, 'evt_test_claim_denied')).status, 503);
    assert.deepEqual(logged(denied, 'Claim store unavailable')?.arguments[1], { errorName: 'AccessDeniedException', eventType: 'charge.refunded' });
    assert.equal(denied.notices.length, 0, 'no work without a claim');
    mock.restoreAll();
    const stuck = harness({ denyEventCompletion: 1, denyRelease: 1 });
    assert.equal((await stuck.deliver('charge.refunded', charge, 'evt_test_release_failed')).status, 503);
    assert.deepEqual(logged(stuck, 'Claim release failed')?.arguments[1], { errorName: 'ProvisionedThroughputExceededException', eventType: 'charge.refunded' });
    for (const h of [denied, stuck]) assert.doesNotMatch(JSON.stringify(h.effects.errors.mock.calls.map(call => call.arguments)), /test-patient|not authorized|throttled/);
  } finally { mock.restoreAll(); }
});

test('a late full refund preserves the cancellation reason and lifecycle', async () => {
  for (const status of ['CANCELLED', 'CANCELLED_NO_SHOW', 'CANCELLED_DOCTOR_FAULT']) {
    try {
      const h = harness({ appointment: { status } });
      assert.equal((await h.deliver('charge.refunded', { id: 'ch_test', amount: 5000, amount_refunded: 5000, refunded: true,
        metadata: { appointmentId: 'test-apt', patientId: 'test-patient', region: 'EU' } })).status, 200);
      assert.equal(h.apt().status, status);
      assert.equal(h.apt().paymentStatus, 'refunded');
    } finally { mock.restoreAll(); }
  }
});

test('refund.updated records provider completion without reopening a cancelled appointment', async () => {
  for (const type of ['refund.updated', 'charge.refund.updated']) {
    try {
      const h = harness({ appointment: { status: 'CANCELLED', refundStatus: 'PENDING' }, refundRow: { refundStatus: 'PENDING' } });
      const refund = { ...failedRefund(), status: 'succeeded' };
      assert.equal((await h.deliver(type, refund)).status, 200);
      assert.equal(h.apt().status, 'CANCELLED');
      assert.equal(h.apt().refundStatus, 'ISSUED');
      assert.equal(h.refundRow().refundStatus, 'ISSUED');
      assert.equal((await h.deliver(type, { ...refund, status: 'pending' })).status, 200);
      assert.equal(h.apt().refundStatus, 'ISSUED');
    } finally { mock.restoreAll(); }
  }
});

test('refund.updated transient failure is retried instead of losing completion', async () => {
  try {
    const h = harness({ appointment: { refundStatus: 'PENDING' }, refundRow: { refundStatus: 'PENDING' }, failTransactions: 1 });
    const refund = { ...failedRefund(), status: 'succeeded' };
    assert.equal((await h.deliver('refund.updated', refund, 'evt_test_updated')).status, 503);
    assert.equal(h.apt().refundStatus, 'PENDING');
    assert.equal((await h.deliver('refund.updated', refund, 'evt_test_updated')).status, 200);
    assert.equal(h.apt().refundStatus, 'ISSUED');
  } finally { mock.restoreAll(); }
});

test('a partial refund does not claim the whole payment was refunded', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED' } });
    assert.equal((await h.deliver('charge.refunded', { id: 'ch_test_partial', amount: 5000, amount_refunded: 1000, refunded: false,
      metadata: { appointmentId: 'test-apt', region: 'EU' } })).status, 200);
    assert.equal(h.apt().status, 'CONFIRMED');
    assert.equal(h.apt().paymentStatus, 'partially_refunded');
  } finally { mock.restoreAll(); }
});

test('a late partial-refund snapshot never regresses a full refund', async () => {
  try {
    const h = harness({ appointment: { status: 'CANCELLED' } });
    const charge = { id: 'ch_test_same', amount: 5000, amount_refunded: 5000, refunded: true,
      metadata: { appointmentId: 'test-apt', patientId: 'test-patient', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge)).status, 200);
    assert.equal((await h.deliver('charge.refunded', { ...charge, amount_refunded: 1000, refunded: false })).status, 200);
    assert.equal(h.apt().paymentStatus, 'refunded');
  } finally { mock.restoreAll(); }
});

test('a bill-only full refund never regresses when an older partial snapshot arrives', async () => {
  try {
    const h = harness({ chargeBill: { type: 'PHARMACY', referenceId: 'test-rx' } });
    const charge = { id: 'ch_test_ledger', amount: 5000, refunded: true, amount_refunded: 5000, metadata: { billId: 'test-bill', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge)).status, 200);
    assert.equal((await h.deliver('charge.refunded', { ...charge, amount_refunded: 1000, refunded: false })).status, 200);
    assert.equal(h.chargeBill().status, 'REFUNDED');
    assert.equal(h.chargeBill().refundedAmountMinor, 5000);
  } finally { mock.restoreAll(); }
});

test('pharmacy refund metadata cannot mutate an unrelated appointment', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', paymentStatus: 'paid' }, chargeBill: { type: 'PHARMACY', referenceId: 'test-apt' } });
    assert.equal((await h.deliver('charge.refunded', { id: 'ch_test_pharmacy', amount: 5000, amount_refunded: 5000, refunded: true,
      metadata: { billId: 'test-bill', referenceId: 'test-apt', region: 'EU' } })).status, 200);
    assert.equal(h.apt().paymentStatus, 'paid');
    assert.equal(h.chargeBill().status, 'REFUNDED');
  } finally { mock.restoreAll(); }
});

for (const state of ['succeeded', 'failed']) test(`refund ${state} arriving before cancellation finalization is retried`, async () => {
  try {
    const h = harness({ appointment: { refundId: undefined, refundStatus: undefined }, refundRow: { refundId: undefined, refundStatus: undefined } });
    const refund = { id: 're_test_early', status: state, metadata: { appointmentRefund: 'test-apt', region: 'EU' } };
    const type = state === 'failed' ? 'refund.failed' : 'refund.updated';
    assert.equal((await h.deliver(type, refund, 'evt_test_early')).status, 503);
    Object.assign(h.apt(), { refundId: refund.id, refundStatus: 'PENDING' });
    Object.assign(h.refundRow(), { refundId: refund.id, refundStatus: 'PENDING' });
    assert.equal((await h.deliver(type, refund, 'evt_test_early')).status, 200);
    assert.equal(h.apt().refundStatus, state === 'failed' ? 'REQUIRES_MANUAL_REFUND' : 'ISSUED');
  } finally { mock.restoreAll(); }
});

// T3-4: refund revenue analytics come only from Stripe's refund webhooks (one convention: a negative REFUND row of the
// newly refunded part), whoever started the refund; the cancellation paths record the ledger but push no analytics.
const revenueRows = h => h.effects.revenue.mock.calls.map(call => call.arguments[0]);
const revenueSummary = h => revenueRows(h).map(({ billId, amount, status, type, eventRef }) => ({ billId, amount, status, type, eventRef }));
test('a refund issued by a MediConnect cancellation is counted once, by charge.refunded', async () => {
  for (const appointment of [{ cancellationId: 'claim-1', status: 'CANCELLED' }, { cancellationClaim: 'claim-1', status: 'CONFIRMED' }]) {
    try {
      const h = harness({ appointment });
      const charge = { id: 'ch_test_cancel', amount: 5000, amount_refunded: 5000, refunded: true,
        metadata: { appointmentId: 'test-apt', patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
      assert.equal((await h.deliver('charge.refunded', charge)).status, 200);
      assert.deepEqual(revenueSummary(h), [{ billId: 'test-bill', amount: -50, status: 'REFUNDED', type: 'REFUND', eventRef: 'refunded-to:5000' }],
        `one refund row (${Object.keys(appointment)[0]})`);
      assert.deepEqual(revenueRows(h).length && h.effects.revenue.mock.calls[0].arguments[2], { required: true }, 'a failed load is not swallowed');
      assert.equal(h.chargeBill().status, 'REFUNDED', 'the ledger records the refund');
      assert.equal((await h.deliver('charge.refunded', charge)).status, 200, 'a redelivered snapshot');
      assert.equal(revenueRows(h).length, 1, 'adds nothing');
    } finally { mock.restoreAll(); }
  }
});

test('two equal partial refunds are two rows with distinct event references', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true });
    const base = { id: 'ch_test_equal', amount: 5000, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 1000 })).status, 200);
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 2000 })).status, 200);
    assert.deepEqual(revenueSummary(h), [
      { billId: 'test-bill', amount: -10, status: 'PARTIALLY_REFUNDED', type: 'REFUND', eventRef: 'refunded-to:1000' },
      { billId: 'test-bill', amount: -10, status: 'PARTIALLY_REFUNDED', type: 'REFUND', eventRef: 'refunded-to:2000' },
    ]);
  } finally { mock.restoreAll(); }
});

test('a refund whose analytics load fails stays pending on the bill and is loaded by the redelivery (outbox, review 2)', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true });
    let failures = 1;
    h.effects.revenue.mock.mockImplementation(async () => { if (failures-- > 0) throw new Error('ANALYTICS_LOAD_STATUS_503'); });
    const charge = { id: 'ch_test_bqdown', amount: 5000, amount_refunded: 5000, refunded: true,
      metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_bqdown')).status, 503, 'Stripe redelivers');
    assert.equal(h.chargeBill().status, 'REFUNDED', 'the ledger records the refund');
    assert.equal(h.chargeBill().refundAnalyticsPending?.ref, 'refunded-to:5000', 'with its analytics row pending in the same write');
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_bqdown')).status, 200);
    assert.equal(h.chargeBill().refundAnalyticsPending, undefined, 'cleared once loaded');
    assert.deepEqual(revenueRows(h).map(row => [row.eventRef, row.amount]), [['refunded-to:5000', -50], ['refunded-to:5000', -50]],
      'the same key twice: the sink keeps one row');
    // Review 3 #1: the failed load did not cost the audit entry or the patient notice, and the retry did not repeat them.
    const refundAudits = h.effects.audit.mock.calls.filter(call => call.arguments[2] === 'CHARGE_REFUNDED');
    assert.equal(refundAudits.length, 1, 'one CHARGE_REFUNDED audit entry across both deliveries');
    assert.equal(h.notices.length, 1, 'one refund notice across both deliveries');
    // Review 3 #4: the late row keeps the time the refund was recorded.
    assert.deepEqual(revenueRows(h).map(row => row.timestamp), [h.chargeBill().refundedAt, h.chargeBill().refundedAt]);
  } finally { mock.restoreAll(); }
});

test("the revenue row carries Stripe's event time; a refund with no email on file still loads its row (review 4)", async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true, withoutPatientEmail: true });
    let failures = 1;
    h.effects.revenue.mock.mockImplementation(async () => { if (failures-- > 0) throw new Error('ANALYTICS_LOAD_STATUS_503'); });
    const charge = { id: 'ch_test_noemail', amount: 5000, amount_refunded: 5000, refunded: true,
      metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    const created = Date.parse('2026-12-31T23:59:00Z') / 1000;
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_noemail', '2023-10-16', created)).status, 503,
      'the load still ran after the notice step returned early (no email), and its failure is retried');
    assert.equal(h.notices.length, 0);
    assert.equal(h.chargeBill().refundAnalyticsPending?.occurredAt, '2026-12-31T23:59:00.000Z', 'event time, not processing time');
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_noemail', '2023-10-16', created)).status, 200);
    assert.deepEqual(revenueRows(h).map(row => row.timestamp), ['2026-12-31T23:59:00.000Z', '2026-12-31T23:59:00.000Z']);
    assert.equal(h.chargeBill().refundAnalyticsPending, undefined);
  } finally { mock.restoreAll(); }
});

test('the pending row holds no patient id: the load reads the bill, so an erasure before the load is honoured (review 3 #5)', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true });
    let failures = 1;
    h.effects.revenue.mock.mockImplementation(async () => { if (failures-- > 0) throw new Error('ANALYTICS_LOAD_STATUS_503'); });
    const charge = { id: 'ch_test_erased', amount: 5000, amount_refunded: 5000, refunded: true,
      metadata: { patientId: 'test-patient', doctorId: 'test-doctor', billId: 'test-bill', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_erased')).status, 503);
    assert.equal(JSON.stringify(h.chargeBill().refundAnalyticsPending).includes('test-patient'), false, 'no patient id in the pending row');
    assert.equal(revenueRows(h)[0].patientId, 'test-patient', 'the first load used the bill');
    // The patient's erasure anonymises the bill before Stripe redelivers.
    const bill = h.chargeBill(); bill.patientId = 'ANONYMIZED_GDPR';
    h.setBill(bill);
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_erased')).status, 200);
    assert.equal(revenueRows(h)[1].patientId, 'ANONYMIZED_GDPR', 'the late load uses the anonymised bill, never the raw id');
    assert.equal(revenueRows(h)[1].doctorId, 'test-doctor');
  } finally { mock.restoreAll(); }
});

test('a refund row the analytics sink has given up on is set aside for reconciliation and never blocks later refunds (review 3 #2)', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true });
    let failures = 1;
    h.effects.revenue.mock.mockImplementation(async () => { if (failures-- > 0) throw new Error('ANALYTICS_LOAD_STATUS_503'); });
    const base = { id: 'ch_test_stuck', amount: 5000, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 1000 })).status, 503);
    assert.equal(h.chargeBill().refundAnalyticsPending?.ref, 'refunded-to:1000');
    // Every later load of that key is refused: the sink has used its attempts (a job failed inside BigQuery three times).
    h.effects.revenue.mock.mockImplementation(async row => { if (row.eventRef === 'refunded-to:1000') throw new Error(ANALYTICS_KEY_EXHAUSTED); });
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 3000 })).status, 200, 'the next refund is recorded');
    assert.equal(h.chargeBill().refundedAmountMinor, 3000);
    assert.equal(h.chargeBill().refundAnalyticsPending, undefined);
    assert.deepEqual(h.chargeBill().refundAnalyticsFailed.map(row => [row.ref, row.amountMinor]), [['refunded-to:1000', 1000]], 'kept for reconciliation');
    assert.deepEqual(revenueRows(h).at(-1).eventRef, 'refunded-to:3000');
    assert.equal(revenueRows(h).at(-1).amount, -20, 'the new part only');
    assert.ok(h.effects.errors.mock.calls.some(call => String(call.arguments[0]).includes('REFUND_ANALYTICS_RECONCILIATION_REQUIRED')), 'logged for a person');
    // A transient failure is still retried, never set aside.
    h.effects.revenue.mock.mockImplementation(async () => { throw new Error('ANALYTICS_LOAD_STATUS_503'); });
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 4000 })).status, 503);
    assert.equal(h.chargeBill().refundAnalyticsPending?.ref, 'refunded-to:4000');
    assert.equal(h.chargeBill().refundAnalyticsFailed.length, 1);
  } finally { mock.restoreAll(); }
});

test('overlapping refund events for one charge are counted once: the ledger write decides the delta (review 2 #1)', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true, ledgerReadBarrier: 2 });
    const base = { id: 'ch_test_overlap', amount: 5000, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    // Both read the empty ledger before either writes; the later cumulative wins the conditional write.
    const [first, second] = await Promise.all([
      h.deliver('charge.refunded', { ...base, amount_refunded: 500 }, 'evt_test_overlap_1'),
      h.deliver('charge.refunded', { ...base, amount_refunded: 1000 }, 'evt_test_overlap_2'),
    ]);
    assert.equal(h.ledgerReads.overlapped, 2, 'both deliveries read the ledger before either wrote');
    assert.deepEqual([first.status, second.status], [200, 200], 'the one that lost reads again by itself');
    assert.equal(h.notices.length, 1, 'one notice, about the whole amount');
    // Both may load the row; the store keeps one per reference.
    const total = [...new Map(revenueRows(h).map(row => [row.eventRef, row.amount])).values()].reduce((sum, amount) => sum + amount, 0);
    assert.equal(Math.round(total * 100), -1000, `refunds of 10 total, never more (${JSON.stringify(revenueRows(h))})`);
    assert.equal(h.chargeBill().refundedAmountMinor, 1000);
  } finally { mock.restoreAll(); }
});

test('a failed refund reverses its analytics once for refund.failed and refund.updated, bill from the PaymentIntent', async () => {
  try {
    const h = harness({ chargeBill: { status: 'REFUNDED', refundedAmountMinor: 5000 } });
    assert.equal((await h.deliver('refund.failed', failedRefund())).status, 200);
    assert.deepEqual(h.intentLookups, ['pi_test'], 'the refund carries no bill; its PaymentIntent does');
    assert.equal((await h.deliver('refund.updated', failedRefund())).status, 200);
    assert.deepEqual(revenueSummary(h), [
      { billId: 'test-bill', amount: 50, status: 'REFUND_FAILED', type: 'REFUND_REVERSAL', eventRef: 'refunded-to:0:v1' },
    ]);
    assert.ok(revenueRows(h).every(row => row.patientId === 'test-patient' && row.doctorId === 'test-doctor'),
      'the reversal carries the parties of the REFUND row it reverses (review 2 #5)');
    assert.ok(h.effects.revenue.mock.calls.every(call => call.arguments[2]?.required === true));
  } finally { mock.restoreAll(); }
});

// T8-71 and the review of 9ec0cf7: bill, visit and income must end at what the provider holds, whatever happened to a payment and
// in whatever order, how often or how late its events arrive. Each round invents a history and shuffles its events.
test('refunds, failures and refunds made again: any order of the events ends in the right amounts', async () => {
  let seed = 20261223; const random = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let round = 0; round < 400; round++) {
    try {
      const h = harness({ chargeBill: { amount: 50 } }), events = []; h.payment.follow = false;
      let clock = 1000, owed = 0; const sum = () => h.payment.refunds.filter(one => one.status !== 'failed').reduce((total, one) => total + one.amount, 0);
      const happen = (type, object) => events.push({ type, object: structuredClone(object), created: clock, id: `evt_${round}_${events.length}` });
      const deliver = async one => {
        const { status } = await h.deliver(one.type, one.object, one.id, '2023-10-16', one.created); assert.ok([200, 503].includes(status)); return status;
      };
      for (let step = 0; step < 2 + random(4); step++) {
        clock += 100; const alive = h.payment.refunds.filter(one => one.status !== 'failed');
        if (alive.length && random(2)) {
          const one = alive[random(alive.length)]; one.status = 'failed'; one.failedAt = clock; owed += one.amount;
          happen('refund.failed', { ...failedRefund(), ...one }); if (random(2)) happen('refund.updated', { ...failedRefund(), ...one });
        } else if (sum() < 5000) {
          h.payment.refunds.push({ id: `re_${step}`, amount: random(3) ? Math.min(5000 - sum(), 1000 * (1 + random(3))) : 5000 - sum(), status: 'succeeded', created: clock });
          owed = Math.max(0, owed - h.payment.refunds.at(-1).amount);
          happen('charge.refunded', { id: 'ch_test', amount: 5000, amount_refunded: sum(), refunded: sum() === 5000, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } });
        }
        // Some events arrive while the story still goes on.
        if (events.length && !random(3)) await deliver(events[random(events.length)]);
      }
      if (!random(4)) h.effects.revenue.mock.mockImplementationOnce(async () => { throw new Error('ANALYTICS_LOAD_STATUS_503'); });
      let waiting = [...events, ...events.filter(() => !random(3)).map(one => ({ ...one, id: `${one.id}_twice` }))];
      for (let pass = 0; waiting.length; pass++) {
        assert.ok(pass < 10, 'no event is refused for ever');
        const order = waiting.map(one => [random(1000), one]).sort((x, y) => x[0] - y[0]).map(([, one]) => one); waiting = [];
        for (let i = 0; i < order.length;) {
          const together = order.slice(i, i += 1 + random(3)); // up to three at once
          const answers = await Promise.all(together.map(deliver)); waiting.push(...together.filter((_, n) => answers[n] !== 200));
        }
      }
      const label = `round ${round}: ${JSON.stringify(h.payment.refunds)}`, left = sum() || undefined;
      const status = !events.some(one => one.type === 'charge.refunded') ? 'PAID' : sum() === 5000 ? 'REFUNDED' : sum() ? 'PARTIALLY_REFUNDED' : 'PAID';
      assert.deepEqual([h.chargeBill().status, h.chargeBill().refundedAmountMinor, h.apt().refundedAmountMinor], [status, left, left], label);
      const still = Math.min(owed, 5000 - sum()), returned = sum() + still; // the visit never looks paid while money is owed
      assert.deepEqual([h.chargeBill().refundOwedMinor, h.apt().paymentStatus], [still || undefined, returned === 5000 ? 'refunded' : 'partially_refunded'], label);
      const loaded = new Map(h.effects.revenue.mock.calls.filter(call => !call.error).map(call => [call.arguments[0].eventRef, call.arguments[0].amount])); // the store keeps one row per reference
      assert.equal(Math.round([...loaded.values()].reduce((total, amount) => total + amount, 0) * 100) + 0, -sum() + 0, `${label} ${JSON.stringify([...loaded])}`);
      assert.equal(h.chargeBill().refundAnalyticsPending, undefined, label);
    } finally { mock.restoreAll(); }
  }
});

test('a slower delivery with an older list never replaces a newer one', async () => {
  try {
    const h = harness({ chargeBill: { amount: 50 } }); h.payment.follow = false;
    const charge = { id: 'ch_test', amount: 5000, amount_refunded: 5000, refunded: true, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    h.payment.refunds = [{ id: 're_test_1', amount: 5000, status: 'succeeded', created: 1 }];
    let release; const held = new Promise(done => { release = done; }); h.payment.beforeList = async count => { if (count === 1) await held; };
    const slow = h.deliver('charge.refunded', charge);
    while (!h.payment.listed) await new Promise(done => setImmediate(done));
    h.payment.refunds[0].status = 'failed';
    assert.equal((await h.deliver('refund.failed', failedRefund())).status, 200);
    release(); assert.equal((await slow).status, 200);
    assert.deepEqual([h.chargeBill().status, h.chargeBill().refundedAmountMinor, h.chargeBill().refundOwedMinor, revenueRows(h).length], ['PAID', undefined, 5000, 0]);
    assert.equal(h.notices.filter(one => /requested/i.test(one.message)).length, 0, 'nobody is told about money that did not go back');
  } finally { mock.restoreAll(); }
});

test('the same total again after a failure still outranks a slower delivery that saw only the failure', async () => {
  try {
    const h = harness({ chargeBill: { amount: 50 } }); h.payment.follow = false;
    const charge = { id: 'ch_test', amount: 5000, amount_refunded: 5000, refunded: true, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    h.payment.refunds = [{ id: 're_test_1', amount: 5000, status: 'succeeded', created: 1 }]; await h.deliver('charge.refunded', charge);
    h.payment.refunds[0].status = 'failed';
    let release; const held = new Promise(done => { release = done; }); h.payment.beforeList = async count => { if (count === 2) await held; };
    const slow = h.deliver('refund.failed', failedRefund());
    while (h.payment.listed < 2) await new Promise(done => setImmediate(done));
    h.payment.refunds.push({ id: 're_again', amount: 5000, status: 'succeeded', created: 2 });
    assert.equal((await h.deliver('charge.refunded', charge)).status, 200);
    release(); assert.equal((await slow).status, 200);
    assert.deepEqual([h.chargeBill().status, h.chargeBill().refundedAmountMinor, h.chargeBill().refundOwedMinor], ['REFUNDED', 5000, undefined]);
    assert.equal(revenueRows(h).reduce((sum, row) => sum + row.amount, 0), -50);
  } finally { mock.restoreAll(); }
});

test('what a failed refund still owes is kept on the bill until it is paid again; notices name the amount of their own refund', async () => {
  try {
    const h = harness({ chargeBill: { amount: 50 } }), charge = refundedMinor => ({ id: 'ch_test', amount: 5000, amount_refunded: refundedMinor, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } });
    await h.deliver('charge.refunded', charge(3000)); await h.deliver('refund.failed', failedRefund({ amount: 3000 })); assert.equal(h.chargeBill().refundOwedMinor, 3000);
    await h.deliver('charge.refunded', charge(1000)); assert.equal(h.chargeBill().refundOwedMinor, 2000);
    await h.deliver('charge.refunded', charge(3000)); assert.equal(h.chargeBill().refundOwedMinor, undefined);
    assert.deepEqual(h.notices.filter(one => /requested/i.test(one.message)).map(one => one.message.match(/\$[\d.]+/)?.[0]), ['$30.00', '$10.00', '$20.00']);
  } finally { mock.restoreAll(); }
});

// Review of cb82992: a refund that was already there when another one failed does not repay it.
test('two refunds, and one fails days later: it is owed, whichever of the two it was', async () => {
  for (const failing of [0, 1]) try {
    const h = harness({ chargeBill: { amount: 100 } }); h.payment.follow = false;
    const charge = amount => ({ id: 'ch_test', amount: 10000, amount_refunded: amount, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } });
    for (const n of [0, 1]) { h.payment.refunds.push({ id: `re_${n}`, amount: 3000, status: 'succeeded', created: 100 + n }); await h.deliver('charge.refunded', charge(3000 * (n + 1))); }
    Object.assign(h.payment.refunds[failing], { status: 'failed', failedAt: 5000 }); await h.deliver('refund.failed', failedRefund({ id: `re_${failing}`, amount: 3000 }));
    assert.deepEqual([h.chargeBill().refundedAmountMinor, h.chargeBill().refundOwedMinor, h.apt().paymentStatus], [3000, 3000, 'partially_refunded']);
    h.payment.refunds.push({ id: 're_2', amount: 3000, status: 'succeeded', created: 6000 }); await h.deliver('charge.refunded', charge(6000));
    assert.deepEqual([h.chargeBill().refundedAmountMinor, h.chargeBill().refundOwedMinor], [6000, undefined], 'paid again');
  } finally { mock.restoreAll(); }
});

test('a failure without a known moment: one arrived refund of the same amount each, or the whole payment, clears it', async () => {
  try {
    const refund = (id, amount, created, status = 'succeeded') => ({ id, amount, status, created }), lost = refund('re_a', 2000, 1, 'canceled');
    for (const [refunds, owed] of [
      [[lost], 2000], [[lost, refund('re_b', 1000, 9)], 2000], [[lost, refund('re_b', 2000, 9)], undefined], [[refund('re_b', 2000, 0), lost], 2000],
      [[lost, refund('re_a2', 2000, 2, 'canceled'), refund('re_b', 2000, 9)], 2000], [[lost, refund('re_a2', 2000, 2, 'canceled'), refund('re_b', 2000, 9), refund('re_c', 2000, 9)], undefined], [[lost, refund('re_a2', 2000, 2, 'canceled')], 4000],
      // One arrived refund makes up for one lost one; a later refund of another amount is for something else.
      [[lost, refund('re_a2', 2000, 2, 'canceled'), refund('re_b', 2000, 9), refund('re_d', 1000, 10)], 2000], [[lost, refund('re_b', 5000, 9)], undefined],
    ]) {
      const h = harness({ chargeBill: { amount: 50 } }); h.payment.follow = false; h.payment.refunds = structuredClone(refunds);
      const back = refunds.filter(one => one.status === 'succeeded').reduce((sum, one) => sum + one.amount, 0);
      await h.deliver('charge.refunded', { id: 'ch_test', amount: 5000, amount_refunded: back, refunded: back === 5000, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } });
      assert.equal(h.chargeBill().refundOwedMinor, owed, JSON.stringify(refunds)); mock.restoreAll();
    }
  } finally { mock.restoreAll(); }
});

test('a refund first seen through the failure of another one is announced and audited once', async () => {
  try {
    const h = harness({ chargeBill: { amount: 50 } }); h.payment.follow = false;
    const charge = amount => ({ id: 'ch_test', amount: 5000, amount_refunded: amount, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } });
    h.payment.refunds = [{ id: 're_a', amount: 1000, status: 'failed', created: 1, failedAt: 5 }, { id: 're_b', amount: 1000, status: 'succeeded', created: 9 }];
    assert.equal((await h.deliver('refund.failed', failedRefund({ id: 're_a', amount: 1000 }))).status, 200); await h.deliver('charge.refunded', charge(1000));
    assert.deepEqual(h.notices.filter(one => /requested/i.test(one.message)).map(one => one.message.match(/\$[\d.]+/)?.[0]), ['$10.00']);
    assert.equal(h.effects.audit.mock.calls.filter(call => call.arguments[2] === 'CHARGE_REFUNDED').length, 1);
  } finally { mock.restoreAll(); }
});

test('a payment with more refunds than one page is counted whole', async () => {
  try {
    const h = harness({ chargeBill: { amount: 50 } }); h.payment.follow = false;
    h.payment.refunds = Array.from({ length: 230 }, (_, n) => ({ id: `re_${n}`, amount: 10, status: 'succeeded', created: n }));
    await h.deliver('charge.refunded', { id: 'ch_test', amount: 5000, amount_refunded: 2300, refunded: false, metadata: { billId: 'test-bill', region: 'EU' } });
    assert.deepEqual([h.chargeBill().refundedAmountMinor, h.payment.listed], [2300, 3]);
  } finally { mock.restoreAll(); }
});

test('a failed partial refund takes back its own part only; the visit is not payable meanwhile', async () => {
  try {
    const h = harness(), base = { id: 'ch_test_parts', amount: 5000, refunded: false, metadata: { patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    await h.deliver('charge.refunded', { ...base, amount_refunded: 1000 }, 'evt_a', '2023-10-16', 1001); await h.deliver('charge.refunded', { ...base, amount_refunded: 3000 }, 'evt_b', '2023-10-16', 1101);
    assert.equal((await h.deliver('refund.failed', failedRefund({ amount: 2000, created: 1100 }), 'evt_c', '2023-10-16', 1300)).status, 200);
    assert.deepEqual([h.chargeBill().status, h.chargeBill().refundedAmountMinor, h.apt().refundedAmountMinor, h.apt().paymentStatus], ['PARTIALLY_REFUNDED', 1000, 1000, 'partially_refunded']);
    assert.equal(revenueRows(h).reduce((sum, row) => sum + row.amount, 0), -10);
  } finally { mock.restoreAll(); }
});

test('a canceled refund changes no revenue analytics and asks a person to reconcile (review 2 #6)', async () => {
  try {
    const h = harness();
    assert.equal((await h.deliver('refund.updated', failedRefund({ status: 'canceled' }))).status, 200);
    assert.equal(revenueRows(h).length, 0);
    assert.ok(h.effects.errors.mock.calls.some(call => /canceled; a person checks/.test(String(call.arguments[0]))));
  } finally { mock.restoreAll(); }
});

test('a failed refund with no bill anywhere is logged for reconciliation and still handed to a person', async () => {
  try {
    const h = harness();
    const provider = require('./dist/booking-service/src/providers/stripe.js');
    provider.createStripeClient.mock.mockImplementation(key => {
      const client = new Stripe(key); client.refunds.list = h.payment.list;
      client.paymentIntents.retrieve = async id => ({ id, metadata: {}, invoice: null });
      return client;
    });
    assert.equal((await h.deliver('refund.failed', failedRefund())).status, 200);
    assert.equal(revenueRows(h).length, 0);
    assert.ok(h.effects.errors.mock.calls.some(call => /no bill found.*reconciliation/.test(String(call.arguments[0]))));
    assert.equal(h.apt().refundStatus, 'REQUIRES_MANUAL_REFUND');
  } finally { mock.restoreAll(); }
});

test('a refund made outside MediConnect is pushed once as a negative REFUND; a later partial adds only the new part', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED', refundId: undefined, refundStatus: undefined }, withoutRefundRow: true });
    const base = { id: 'ch_test_dash', amount: 5000, metadata: { appointmentId: 'test-apt', patientId: 'test-patient', billId: 'test-bill', doctorId: 'test-doctor', region: 'EU' } };
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 1000, refunded: false })).status, 200);
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 5000, refunded: true })).status, 200);
    assert.deepEqual(revenueRows(h).map(({ billId, amount, status, type }) => ({ billId, amount, status, type })), [
      { billId: 'test-bill', amount: -10, status: 'PARTIALLY_REFUNDED', type: 'REFUND' },
      { billId: 'test-bill', amount: -40, status: 'REFUNDED', type: 'REFUND' },
    ]);
    // A replayed snapshot adds nothing.
    assert.equal((await h.deliver('charge.refunded', { ...base, amount_refunded: 5000, refunded: true })).status, 200);
    assert.equal(revenueRows(h).length, 2);
  } finally { mock.restoreAll(); }
});

test('an event rendered in another Stripe API version is refused for retry and changes nothing (T8-37)', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED' }, withoutRefundRow: true });
    const charge = { id: 'ch_test_version', amount: 5000, amount_refunded: 5000, refunded: true,
      metadata: { appointmentId: 'test-apt', patientId: 'test-patient', billId: 'test-bill', region: 'EU' } };
    const refused = await h.deliver('charge.refunded', charge, 'evt_test_version', '2025-03-31.basil');
    assert.equal(refused.status, 503, 'Stripe retries while the endpoint version is fixed');
    assert.equal(h.chargeBill().status, 'PAID', 'nothing recorded');
    assert.equal(h.notices.length, 0);
    assert.ok(h.effects.errors.mock.calls.some(call => /2025-03-31\.basil/.test(String(call.arguments[0]))), 'the mismatch is reported');
    // The same event in the expected version is processed (claim not taken by the refused delivery).
    assert.equal((await h.deliver('charge.refunded', charge, 'evt_test_version')).status, 200);
    assert.equal(h.chargeBill().status, 'REFUNDED');
  } finally { mock.restoreAll(); }
});

test('an event without an API version is refused for retry before any routing read (T8-37)', async () => {
  try {
    const h = harness({ appointment: { status: 'CONFIRMED' }, withoutRefundRow: true });
    const response = await h.deliver('refund.failed', { ...failedRefund(), metadata: {} }, 'evt_test_noversion', null);
    assert.equal(response.status, 503);
    assert.deepEqual(h.intentLookups, [], 'no provider read for an event the handlers cannot read');
    assert.equal(h.apt().refundStatus, 'ISSUED');
  } finally { mock.restoreAll(); }
});
