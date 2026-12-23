// T8-35: which regional booking service owns a verified Stripe event. One endpoint per region receives every event of
// a Stripe account that other applications share, so ownership must come from MediConnect's own metadata.
import './fixtures/no-cloud.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const { routeWebhookEvent } = require('./dist/booking-service/src/webhook-routing.js');

const US = 'us-east-1', EU = 'eu-central-1';
// intents: PaymentIntent id -> metadata (or Error, or { metadata, invoice }); invoices: invoice id -> subscription metadata.
const lookup = (intents = {}, invoices = {}) => {
  const calls = [];
  return {
    calls,
    paymentIntent: async id => {
      calls.push(id); const value = intents[id];
      if (value instanceof Error) throw value;
      if (value === undefined) return undefined;
      return 'metadata' in value ? value : { metadata: value, invoice: null };
    },
    invoiceSubscriptionMetadata: async id => { calls.push(id); return invoices[id]; },
  };
};

test('a subscription invoice is routed by its subscription metadata (Stripe does not copy it to the invoice)', async () => {
  const invoice = { object: 'invoice', metadata: {}, subscription_details: { metadata: { patientId: 'test-patient', planId: 'test-plan', region: 'EU' } } };
  assert.deepEqual(await routeWebhookEvent('invoice.paid', invoice, EU, lookup()), { kind: 'process', region: 'EU' });
  assert.deepEqual(await routeWebhookEvent('invoice.paid', invoice, US, lookup()), { kind: 'ignore', reason: 'OTHER_REGION' });
});

test('a dispute takes region and bill from its PaymentIntent and is handled by one region only', async () => {
  const intents = { pi_test_eu: { billId: 'test-bill', region: 'eu-central-1', patientId: 'test-patient', doctorId: 'test-doctor' } };
  const dispute = () => ({ object: 'dispute', metadata: {}, payment_intent: 'pi_test_eu' });
  const eu = dispute(), us = dispute();
  assert.deepEqual(await routeWebhookEvent('charge.dispute.created', eu, EU, lookup(intents)), { kind: 'process', region: 'eu-central-1' });
  assert.equal(eu.metadata.billId, 'test-bill', 'the dispute handler can find its bill');
  assert.equal(eu.metadata.patientId, 'test-patient'); assert.equal(eu.metadata.doctorId, 'test-doctor');
  assert.deepEqual(await routeWebhookEvent('charge.dispute.created', us, US, lookup(intents)), { kind: 'ignore', reason: 'OTHER_REGION' });
});

test('another application\'s refund, charge or dispute on the shared account is never processed', async () => {
  const intents = { pi_other: { orderId: 'other-app-order' } };
  for (const [type, obj] of [
    ['refund.failed', { object: 'refund', metadata: {}, payment_intent: 'pi_other' }],
    ['charge.refunded', { object: 'charge', metadata: { orderId: 'x' }, payment_intent: { id: 'pi_other' } }],
    ['charge.dispute.created', { object: 'dispute', metadata: {}, payment_intent: 'pi_other' }],
    ['payment_intent.payment_failed', { object: 'payment_intent', metadata: { orderId: 'x' } }],
  ]) assert.deepEqual(await routeWebhookEvent(type, obj, US, lookup(intents)), { kind: 'ignore', reason: 'NOT_MEDICONNECT' }, type);
});

test('a refund or dispute on a subscription payment is routed through the invoice subscription', async () => {
  const intents = { pi_test_sub: { metadata: {}, invoice: 'in_test_sub' } };
  const invoices = { in_test_sub: { patientId: 'test-patient', planId: 'premium', region: 'EU' } };
  const dispute = { object: 'dispute', metadata: {}, payment_intent: 'pi_test_sub' };
  assert.deepEqual(await routeWebhookEvent('charge.dispute.created', dispute, EU, lookup(intents, invoices)), { kind: 'process', region: 'EU' });
  assert.equal(dispute.metadata.patientId, 'test-patient');
  const refund = { object: 'charge', metadata: {}, payment_intent: 'pi_test_sub' };
  assert.deepEqual(await routeWebhookEvent('charge.refunded', refund, US, lookup(intents, invoices)), { kind: 'ignore', reason: 'OTHER_REGION' });
  const otherApp = lookup({ pi_other_sub: { metadata: {}, invoice: 'in_other' } }, { in_other: { tenant: 'x' } });
  assert.deepEqual(await routeWebhookEvent('charge.refunded', { object: 'charge', metadata: {}, payment_intent: 'pi_other_sub' }, US, otherApp),
    { kind: 'ignore', reason: 'NOT_MEDICONNECT' });
});

test('a MediConnect refund created without metadata (compensation) is routed through its PaymentIntent', async () => {
  const intents = { pi_test_us: { billId: 'test-bill', region: 'US' } };
  const refund = { object: 'refund', metadata: {}, payment_intent: 'pi_test_us' };
  assert.deepEqual(await routeWebhookEvent('refund.failed', refund, US, lookup(intents)), { kind: 'process', region: 'US' });
  assert.deepEqual(await routeWebhookEvent('refund.failed', refund, EU, lookup(intents)), { kind: 'ignore', reason: 'OTHER_REGION' });
  assert.equal(refund.metadata.billId, 'test-bill', 'a refund without metadata receives its bill id for the failed-refund reversal (T3-4)');
  assert.equal(refund.metadata.region, undefined, 'the region is used for routing only, never copied');
});

test('an object that already carries its region needs no lookup; a failed lookup propagates for retry', async () => {
  const noLookup = lookup();
  const refund = { object: 'refund', metadata: { appointmentRefund: 'test-apt', region: 'EU' }, payment_intent: 'pi_test' };
  assert.deepEqual(await routeWebhookEvent('refund.updated', refund, EU, noLookup), { kind: 'process', region: 'EU' });
  assert.deepEqual(noLookup.calls, []);
  const failing = lookup({ pi_down: new Error('provider unavailable') });
  await assert.rejects(routeWebhookEvent('charge.refunded', { object: 'charge', metadata: {}, payment_intent: 'pi_down' }, US, failing), /provider unavailable/);
});

test('a MediConnect payment without region is reported, not guessed; an unknown region is not processed', async () => {
  const none = lookup();
  assert.deepEqual(await routeWebhookEvent('payment_intent.succeeded', { object: 'payment_intent', metadata: { billId: 'test-bill' } }, US, none),
    { kind: 'ignore', reason: 'UNTAGGED_MEDICONNECT' });
  assert.deepEqual(none.calls, [], 'a PaymentIntent is never looked up for itself');
  assert.deepEqual(await routeWebhookEvent('payment_intent.succeeded', { object: 'payment_intent', metadata: { billId: 'test-bill', region: 'ap-south-1' } }, US, none),
    { kind: 'ignore', reason: 'UNSUPPORTED_REGION' });
});

// T8-36: an invoice (subscription) charge carries no metadata; its refund and dispute get the patient and plan copied
// from the subscription so the handlers can freeze the right subscription and audit the right patient.
test('a subscription charge refund or dispute gets the patient and plan copied from its subscription', async () => {
  const intents = { pi_test_sub: { metadata: {}, invoice: 'in_test_sub' } };
  const invoices = { in_test_sub: { patientId: 'test-patient', planId: 'test-plan', region: 'EU' } };
  for (const [type, object] of [['charge.refunded', { object: 'charge', metadata: {}, payment_intent: 'pi_test_sub' }],
    ['charge.dispute.created', { object: 'dispute', metadata: {}, payment_intent: 'pi_test_sub' }]]) {
    assert.deepEqual(await routeWebhookEvent(type, object, EU, lookup(intents, invoices)), { kind: 'process', region: 'EU' }, type);
    assert.equal(object.metadata.patientId, 'test-patient', `${type}: patient copied`);
    assert.equal(object.metadata.planId, 'test-plan', `${type}: plan copied`);
  }
  // A payment intent's own metadata is never overwritten by the copy.
  const own = { object: 'charge', metadata: { patientId: 'own-patient' }, payment_intent: 'pi_test_sub' };
  await routeWebhookEvent('charge.refunded', own, EU, lookup(intents, invoices));
  assert.equal(own.metadata.patientId, 'own-patient');
});
