// Signed requests through Express, using a strict in-memory regional claim store. No provider calls.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
// The EU regional service receives these EU events, as deployed (one endpoint and signing secret per region, T8-35).
process.env.AWS_REGION = 'eu-central-1';
process.env.WEBHOOK_CLAIM_TTL_SECONDS = '30';
process.env.WEBHOOK_EVENT_RETENTION_SECONDS = '2592000';
process.env.WEBHOOK_STRIPE_PARAMETER_PATH = '/test/webhook';
process.env.STRIPE_API_VERSION = '2023-10-16';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const express = require('express');
const Stripe = require('stripe');
const aws = require('./dist/shared/aws-config.js');
const logger = require('./dist/shared/logger.js');
// Analytics loads are stubbed: no test may reach BigQuery or Google auth.
const billing = require('./dist/booking-service/src/controllers/billing.controller.js');
const EVENTS = process.env.TABLE_WEBHOOK_EVENTS;
const BILLS = process.env.TABLE_TRANSACTIONS;
const SUBSCRIPTIONS = process.env.TABLE_SUBSCRIPTIONS;
const secret = 'whsec_test_secret';
const stripe = new Stripe('sk_test_key');
const conditional = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });

// A minimal DynamoDB stand-in for the subscription row: evaluates exactly the clause forms the dispute freeze uses
// (attribute_exists / attribute_not_exists / NOT contains joined by AND; ADD and DELETE on string sets; SET a = :v),
// so the tests check the row that results, not the text of the request. Anything else fails the test.
function applySubscriptionUpdate(row, input) {
  const v = input.ExpressionAttributeValues ?? {};
  if (row && Object.keys(row).length === 0) row = undefined;
  for (const clause of (input.ConditionExpression ?? '').split(' AND ').filter(Boolean)) {
    let m, ok;
    if ((m = /^attribute_exists\((\w+)\)$/.exec(clause))) ok = row?.[m[1]] !== undefined;
    else if ((m = /^attribute_not_exists\((\w+)\)$/.exec(clause))) ok = row?.[m[1]] === undefined;
    else if ((m = /^NOT contains\((\w+), (:\w+)\)$/.exec(clause))) ok = !(row?.[m[1]] instanceof Set && row[m[1]].has(v[m[2]]));
    else throw new Error(`Unsupported condition ${clause}`);
    if (!ok) throw conditional();
  }
  const next = { ...row };
  for (const [, action, body] of input.UpdateExpression.matchAll(/(ADD|DELETE|SET) (.+?)(?= (?:ADD|DELETE|SET) |$)/g)) {
    for (const part of body.split(', ')) {
      if (action === 'SET') { const [name, value] = part.split(' = '); next[name] = v[value]; continue; }
      const [name, value] = part.split(' ');
      const set = new Set(next[name] ?? []);
      for (const id of v[value]) action === 'ADD' ? set.add(id) : set.delete(id);
      if (set.size) next[name] = set; else delete next[name];
    }
  }
  return next;
}

async function harness(options = {}) {
  const events = new Map(Object.entries(options.events ?? {}));
  let failClaims = options.failClaims ?? 0, failRelease = options.failRelease ?? 0;
  let failCompletion = options.failCompletion ?? 0, businessReads = 0;
  let releaseBusiness;
  const block = options.block ? new Promise(resolve => { releaseBusiness = resolve; }) : undefined;
  const clients = [], parameters = [];
  const lookups = [], billUpdates = [], subscriptionUpdates = [];
  if (options.intents) {
    const provider = require('./dist/booking-service/src/providers/stripe.js');
    mock.method(provider, 'createStripeClient', key => {
      const client = new Stripe(key); client.refunds.list = async () => ({ data: options.refunds ?? [], has_more: false });
      client.paymentIntents.retrieve = async id => {
        lookups.push(id);
        const value = options.intents[id];
        if (value instanceof Error) throw value;
        return { id, metadata: value ?? {}, invoice: null };
      };
      return client;
    });
  }
  mock.method(logger, 'safeLog', () => {});
  const revenue = mock.method(billing, 'pushRevenueToBigQuery', async () => {});
  mock.method(billing, 'pushAppointmentToBigQuery', async () => {});
  const errors = mock.method(logger, 'safeError', () => {});
  mock.method(aws, 'getSSMParameter', async (path, region) => {
    parameters.push({ path, region });
    return path.includes('webhook') ? secret : 'sk_test_key';
  });
  mock.method(aws, 'getRegionalClient', region => {
    clients.push(region);
    return { send: async command => {
      const { input } = command, kind = command.constructor.name;
      if (input.TableName === SUBSCRIPTIONS && kind === 'UpdateCommand') {
        subscriptionUpdates.push(input);
        if (options.noSubscription) throw conditional();
        if (options.subscriptionRow) {
          const next = applySubscriptionUpdate(options.subscriptionRow, input);
          for (const key of Object.keys(options.subscriptionRow)) delete options.subscriptionRow[key];
          Object.assign(options.subscriptionRow, next);
        }
        return {};
      }
      if (kind === 'TransactWriteCommand') {
        assert.ok(input.TransactItems.every(entry => entry.Update?.TableName === BILLS), 'only the bill is written here');
        billUpdates.push(...input.TransactItems.map(entry => entry.Update)); return {};
      }
      if (input.TableName === BILLS && kind === 'UpdateCommand') {
        if (options.billUpdateFailure) throw new Error('database unavailable');
        billUpdates.push(input); return {};
      }
      if (input.TableName === BILLS && kind === 'GetCommand') {
        businessReads++;
        if (options.businessFailure) throw new Error('database unavailable');
        await block;
        return { Item: { billId: 'test-bill', status: 'PAID', ...options.bill } };
      }
      assert.equal(input.TableName, EVENTS, `Unexpected ${kind}`);
      const id = input.Key?.eventId ?? input.Item?.eventId;
      const current = events.get(id);
      if (kind === 'GetCommand') { assert.equal(input.ConsistentRead, true); return { Item: current && structuredClone(current) }; }
      if (kind === 'PutCommand') {
        if (failClaims-- > 0) throw new Error('claim store unavailable');
        assert.equal(input.ConditionExpression, 'attribute_not_exists(eventId)');
        if (current) throw conditional();
        events.set(id, structuredClone(input.Item)); return {};
      }
      if (kind === 'DeleteCommand') {
        if (failRelease-- > 0) throw new Error('release unavailable');
        if (input.ConditionExpression && current?.claimToken !== input.ExpressionAttributeValues[':token']) throw conditional();
        events.delete(id); return {};
      }
      if (kind === 'UpdateCommand') {
        const values = input.ExpressionAttributeValues;
        if (!current || current.claimToken !== values[':token']) throw conditional();
        if (input.UpdateExpression.includes('leaseUntil')) {
          if (current.status !== 'PROCESSING' || !(current.leaseUntil < values[':now'])) throw conditional();
          Object.assign(current, { claimToken: values[':next'], leaseUntil: values[':lease'], expiresAt: values[':ttl'] });
        } else {
          if (failCompletion-- > 0) throw new Error('completion unavailable');
          assert.equal(current.status, 'PROCESSING');
          Object.assign(current, { status: 'COMPLETED', processedAt: values[':now'] });
        }
        return {};
      }
      throw new Error(`Unexpected ${kind}`);
    } };
  });
  const { handleStripeWebhook } = require('./dist/booking-service/src/controllers/webhook.controller.js');
  const app = express();
  app.post('/webhook', express.raw({ type: 'application/json' }), (req, res, next) => {
    Promise.resolve(handleStripeWebhook(req, res)).catch(next);
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function deliver({ id = 'evt_test_delivery', region = 'EU', valid = true, type = 'payment_intent.succeeded', object } = {}) {
    const metadata = region === null ? { billId: 'test-bill' } : { billId: 'test-bill', region };
    const payload = JSON.stringify({ id, object: 'event', api_version: '2023-10-16', type,
      data: { object: object ?? { id: 'pi_test', object: 'payment_intent', metadata } } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: valid ? secret : 'whsec_test_wrong' });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload,
    });
    return { status: response.status, body: await response.text() };
  }
  return { deliver, events, clients, parameters, lookups, billUpdates, subscriptionUpdates, errors, revenue, reads: () => businessReads, unblock: () => releaseBusiness?.(),
    close: async () => { releaseBusiness?.(); await new Promise(resolve => server.close(resolve)); mock.restoreAll(); } };
}

test('a completed event is durably marked and a duplicate is acknowledged without business work', async () => {
  const h = await harness();
  try {
    assert.equal((await h.deliver()).status, 200);
    assert.equal(h.events.get('evt_test_delivery').status, 'COMPLETED');
    assert.equal((await h.deliver()).status, 200);
    assert.equal(h.reads(), 1);
  } finally { await h.close(); }
});

test('a concurrent delivery is retried until the first delivery completes', async () => {
  const h = await harness({ block: true });
  let first;
  try {
    first = h.deliver();
    while (h.reads() === 0) await new Promise(resolve => setImmediate(resolve));
    assert.equal((await h.deliver()).status, 503);
    h.unblock(); assert.equal((await first).status, 200);
    assert.equal((await h.deliver()).status, 200);
    assert.equal(h.reads(), 1);
  } finally { h.unblock(); await first; await h.close(); }
});

test('a claim-store failure refuses processing and asks for retry', async () => {
  const h = await harness({ failClaims: 1 });
  try { assert.equal((await h.deliver()).status, 503); assert.equal(h.reads(), 0); }
  finally { await h.close(); }
});

test('an expired lease can recover a crashed delivery', async () => {
  const h = await harness({ events: { evt_test_delivery: { eventId: 'evt_test_delivery', status: 'PROCESSING', claimToken: 'test-old', leaseUntil: 1 } } });
  try { assert.equal((await h.deliver()).status, 200); assert.equal(h.events.get('evt_test_delivery').status, 'COMPLETED'); }
  finally { await h.close(); }
});

test('a failed completion never acknowledges unfinished durable state', async () => {
  const h = await harness({ failCompletion: 1 });
  try { assert.equal((await h.deliver()).status, 503); assert.notEqual(h.events.get('evt_test_delivery')?.status, 'COMPLETED'); }
  finally { await h.close(); }
});

test('a failed claim release retains a recoverable lease and duplicate is not acknowledged', async () => {
  const h = await harness({ businessFailure: true, failRelease: 1 });
  try {
    assert.equal((await h.deliver()).status, 503);
    assert.equal(h.events.get('evt_test_delivery').status, 'PROCESSING');
    assert.equal((await h.deliver()).status, 503);
  } finally { await h.close(); }
});

test('ambiguous legacy claims remain retryable for reconciliation during rollout', async () => {
  const h = await harness({ events: { evt_test_delivery: { eventId: 'evt_test_delivery', processedAt: 'test-legacy-time' } } });
  try { assert.equal((await h.deliver()).status, 503); assert.equal(h.reads(), 0); }
  finally { await h.close(); }
});

test('invalid signatures and unsupported regional metadata never claim events', async () => {
  const h = await harness();
  try {
    assert.equal((await h.deliver({ valid: false })).status, 400);
    // Verified but not for any MediConnect region: acknowledged so the provider stops retrying, never processed.
    const unsupported = await h.deliver({ region: 'unknown-region' });
    assert.equal(unsupported.status, 200); assert.match(unsupported.body, /UNSUPPORTED_REGION/);
    assert.equal(h.events.size, 0); assert.deepEqual(h.clients, []);
  } finally { await h.close(); }
});

// T8-35: Stripe sends every event to both regional endpoints. Each service verifies with its own secret only.
test('an event for the other region is verified with this region secret, acknowledged and left alone', async () => {
  const h = await harness();
  try {
    for (const region of ['US', 'us-east-1']) {
      const other = await h.deliver({ id: `evt_test_other_${region}`, region });
      assert.equal(other.status, 200); assert.match(other.body, /OTHER_REGION/);
    }
    assert.equal(h.events.size, 0, 'no claim'); assert.deepEqual(h.clients, [], 'no database client for any region');
    assert.equal(h.reads(), 0);
    assert.ok(h.parameters.length > 0 && h.parameters.every(p => p.region === 'eu-central-1'), 'secrets read for the own region only');
  } finally { await h.close(); }
});

test('the secret is never chosen by unverified payload region', async () => {
  const h = await harness();
  try {
    await h.deliver({ id: 'evt_test_us_claim', region: 'US', valid: false });
    assert.ok(h.parameters.length > 0 && h.parameters.every(p => p.region === 'eu-central-1'));
  } finally { await h.close(); }
});

test('a MediConnect payment without region is acknowledged for reconciliation, never processed by both regions', async () => {
  const h = await harness();
  try {
    const untagged = await h.deliver({ id: 'evt_test_no_region', region: null });
    assert.equal(untagged.status, 200); assert.match(untagged.body, /UNTAGGED_MEDICONNECT/);
    assert.equal(h.events.size, 0); assert.deepEqual(h.clients, []);
  } finally { await h.close(); }
});

// T8-35 over HTTP: a dispute carries no region; ownership comes from its PaymentIntent through the real provider client.
test('a dispute is routed through its PaymentIntent and handled only by the owning region', async () => {
  const dispute = { id: 'dp_test', object: 'dispute', metadata: {}, payment_intent: 'pi_test_eu', charge: 'ch_test', reason: 'fraudulent', amount: 5000 };
  const h = await harness({ intents: { pi_test_eu: { billId: 'test-bill', region: 'EU' } } });
  try {
    const owned = await h.deliver({ id: 'evt_test_dispute', type: 'charge.dispute.created', object: dispute });
    assert.equal(owned.status, 200); assert.deepEqual(h.lookups, ['pi_test_eu']);
    assert.equal(h.events.get('evt_test_dispute').status, 'COMPLETED');
    assert.equal(h.billUpdates.length, 1, 'the bill named by the PaymentIntent is marked disputed');
    assert.deepEqual(h.billUpdates[0].Key, { billId: 'test-bill' });
    assert.equal(h.billUpdates[0].ExpressionAttributeValues[':s'], 'DISPUTED');
    assert.equal(h.billUpdates[0].ConditionExpression, 'attribute_exists(billId)', 'never creates a partial bill');
  } finally { await h.close(); }
  const other = await harness({ intents: { pi_test_us: { billId: 'test-bill', region: 'US' } } });
  try {
    const response = await other.deliver({ id: 'evt_test_dispute_us', type: 'charge.dispute.created', object: { ...dispute, payment_intent: 'pi_test_us' } });
    assert.equal(response.status, 200); assert.match(response.body, /OTHER_REGION/);
    assert.equal(other.events.size, 0); assert.deepEqual(other.clients, []);
  } finally { await other.close(); }
});

test('a dispute whose bill update fails is retried, never acknowledged without its dispute state', async () => {
  const dispute = { id: 'dp_test_retry', object: 'dispute', metadata: {}, payment_intent: 'pi_test_eu', charge: 'ch_test', reason: 'fraudulent', amount: 5000 };
  const h = await harness({ intents: { pi_test_eu: { billId: 'test-bill', region: 'EU' } }, billUpdateFailure: true });
  try {
    assert.equal((await h.deliver({ id: 'evt_test_dispute_retry', type: 'charge.dispute.created', object: dispute })).status, 503);
    assert.notEqual(h.events.get('evt_test_dispute_retry')?.status, 'COMPLETED');
  } finally { await h.close(); }
});

test('a failed ownership lookup asks Stripe to retry and claims nothing', async () => {
  const h = await harness({ intents: { pi_test_down: new Error('provider unavailable') } });
  try {
    const response = await h.deliver({ id: 'evt_test_lookup_down', type: 'charge.refunded',
      object: { id: 'ch_test', object: 'charge', metadata: {}, payment_intent: 'pi_test_down', amount: 5000, amount_refunded: 5000 } });
    assert.equal(response.status, 503); assert.equal(h.events.size, 0); assert.deepEqual(h.clients, []);
  } finally { await h.close(); }
});

test('a refund of another application on the shared account is acknowledged after the lookup and never processed', async () => {
  const h = await harness({ intents: { pi_other: { orderId: 'other-app' } } });
  try {
    const response = await h.deliver({ id: 'evt_test_other_app', type: 'charge.refunded',
      object: { id: 'ch_other', object: 'charge', metadata: {}, payment_intent: 'pi_other', amount: 100, amount_refunded: 100 } });
    assert.equal(response.status, 200); assert.match(response.body, /NOT_MEDICONNECT/);
    assert.equal(h.events.size, 0); assert.deepEqual(h.clients, []);
  } finally { await h.close(); }
});

// T8-36: a dispute on a subscription (invoice) charge has no bill; it freezes the patient's subscription benefits,
// which unfreeze only when no dispute still blocks them (T3 review items 6 and 7).
const subscriptionDispute = id => ({ id, object: 'dispute', metadata: {}, payment_intent: 'pi_test_sub', charge: 'ch_test_sub', reason: 'fraudulent', amount: 1999 });
const subscriptionIntents = { pi_test_sub: { patientId: 'test-patient', planId: 'plus', region: 'EU' } };
let disputeEvent = 0;
const disputeDelivery = (h, type, dispute, status) =>
  h.deliver({ id: `evt_test_sub_${++disputeEvent}`, type, object: status ? { ...dispute, status } : dispute });

test('a subscription charge dispute freezes the subscription; a lost closure keeps it frozen; a won one unfreezes it', async () => {
  const row = { patientId: 'test-patient', status: 'ACTIVE', disputeFrozen: false };
  const h = await harness({ intents: subscriptionIntents, subscriptionRow: row });
  try {
    const a = subscriptionDispute('dp_test_a');
    assert.equal((await disputeDelivery(h, 'charge.dispute.created', a)).status, 200);
    assert.equal(h.billUpdates.length, 0, 'no bill exists for a subscription charge');
    assert.deepEqual(h.subscriptionUpdates[0].Key, { patientId: 'test-patient' });
    assert.equal(row.disputeFrozen, true);
    assert.deepEqual([...row.blockingDisputeIds], ['dp_test_a']);
    assert.equal((await disputeDelivery(h, 'charge.dispute.closed', a, 'lost')).status, 200);
    assert.equal(row.disputeFrozen, true, 'a lost dispute keeps the benefits frozen');
    assert.equal((await disputeDelivery(h, 'charge.dispute.closed', a, 'won')).status, 200);
    assert.equal(row.disputeFrozen, false);
    assert.equal(row.blockingDisputeIds, undefined);
  } finally { await h.close(); }
});

test('two open subscription disputes: winning one keeps the row frozen until the other is won too', async () => {
  const row = { patientId: 'test-patient', status: 'ACTIVE', disputeFrozen: false };
  const h = await harness({ intents: subscriptionIntents, subscriptionRow: row });
  try {
    const a = subscriptionDispute('dp_test_a'), b = subscriptionDispute('dp_test_b');
    await disputeDelivery(h, 'charge.dispute.created', a);
    await disputeDelivery(h, 'charge.dispute.created', b);
    assert.equal((await disputeDelivery(h, 'charge.dispute.closed', b, 'won')).status, 200);
    assert.equal(row.disputeFrozen, true, 'dispute A is still open');
    assert.deepEqual([...row.blockingDisputeIds], ['dp_test_a']);
    assert.equal((await disputeDelivery(h, 'charge.dispute.closed', a, 'warning_closed')).status, 200);
    assert.equal(row.disputeFrozen, false, "an inquiry closed without a chargeback is in the merchant's favour");
  } finally { await h.close(); }
});

test('a won closure delivered before its creation event leaves the row unfrozen; a lost one delivered first freezes it', async () => {
  const row = { patientId: 'test-patient', status: 'ACTIVE', disputeFrozen: false };
  const h = await harness({ intents: subscriptionIntents, subscriptionRow: row });
  try {
    const won = subscriptionDispute('dp_test_early_won'), lost = subscriptionDispute('dp_test_early_lost');
    assert.equal((await disputeDelivery(h, 'charge.dispute.closed', won, 'won')).status, 200);
    assert.equal((await disputeDelivery(h, 'charge.dispute.created', { ...won, status: 'needs_response' })).status, 200);
    assert.equal(row.disputeFrozen, false, 'the late creation event does not freeze a dispute already won');
    assert.equal((await disputeDelivery(h, 'charge.dispute.closed', lost, 'lost')).status, 200);
    assert.equal(row.disputeFrozen, true);
    assert.equal((await disputeDelivery(h, 'charge.dispute.created', { ...lost, status: 'needs_response' })).status, 200);
    assert.equal(row.disputeFrozen, true);
  } finally { await h.close(); }
});

test('a subscription dispute with no subscription row is logged for reconciliation and acknowledged', async () => {
  const dispute = { id: 'dp_test_nosub', object: 'dispute', metadata: {}, payment_intent: 'pi_test_sub', charge: 'ch_test_sub', reason: 'fraudulent', amount: 1999 };
  const h = await harness({ intents: { pi_test_sub: { patientId: 'test-patient', planId: 'plus', region: 'EU' } }, noSubscription: true });
  try {
    assert.equal((await h.deliver({ id: 'evt_test_nosub', type: 'charge.dispute.created', object: dispute })).status, 200);
    assert.equal(h.events.get('evt_test_nosub').status, 'COMPLETED');
  } finally { await h.close(); }
});

test('a booking charge dispute (bill present) does not touch any subscription', async () => {
  const dispute = { id: 'dp_test_bill', object: 'dispute', metadata: {}, payment_intent: 'pi_test_eu', charge: 'ch_test', reason: 'fraudulent', amount: 5000 };
  const h = await harness({ intents: { pi_test_eu: { billId: 'test-bill', patientId: 'test-patient', planId: 'plus', region: 'EU' } } });
  try {
    assert.equal((await h.deliver({ id: 'evt_test_bill_dispute', type: 'charge.dispute.created', object: dispute })).status, 200);
    assert.equal(h.subscriptionUpdates.length, 0);
    assert.equal(h.billUpdates.length, 1);
  } finally { await h.close(); }
});

// T8-39: a booking compensation refund is created without metadata (booking.controller compensation path). If it
// fails, its PaymentIntent routes it to the owning region, and it is handed to a person - never dropped silently.
test('a failed compensation refund (no metadata) is routed via its PaymentIntent and handed to manual refund follow-up', async () => {
  const refund = { id: 're_test_comp', object: 'refund', status: 'failed', failure_reason: 'expired_or_canceled_card',
    metadata: {}, payment_intent: 'pi_test_comp', amount: 5000, currency: 'usd' };
  const h = await harness({ intents: { pi_test_comp: { billId: 'test-bill', region: 'EU' } }, bill: { status: 'REFUNDED', refundedAmountMinor: 5000 }, refunds: [refund] });
  try {
    const response = await h.deliver({ id: 'evt_test_comp_failed', type: 'refund.failed', object: refund });
    assert.equal(response.status, 200, response.body);
    assert.deepEqual(h.lookups, ['pi_test_comp'], 'ownership came from the PaymentIntent, read once');
    assert.deepEqual(h.revenue.mock.calls.map(call => [call.arguments[0].billId, call.arguments[0].amount, call.arguments[0].type]),
      [['test-bill', 50, 'REFUND_REVERSAL']], 'the reversal uses the bill copied from the PaymentIntent (T3-4)');
    assert.equal(h.events.get('evt_test_comp_failed').status, 'COMPLETED');
    assert.ok(h.errors.mock.calls.some(call => /re_test_comp.*manual refund follow-up required/.test(String(call.arguments[0]))),
      'an operator-visible error asks a person to refund it');
  } finally { await h.close(); }
  const other = await harness({ intents: { pi_test_comp: { billId: 'test-bill', region: 'US' } } });
  try {
    const response = await other.deliver({ id: 'evt_test_comp_us', type: 'refund.failed', object: refund });
    assert.equal(response.status, 200); assert.match(response.body, /OTHER_REGION/);
    assert.equal(other.events.size, 0);
  } finally { await other.close(); }
});
