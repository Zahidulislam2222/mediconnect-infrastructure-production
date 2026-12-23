// Signed Express HTTP subscription deliveries; strict synthetic DynamoDB/provider boundaries only.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import { holds } from './fixtures/dynamodb-conditions.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (m) process.env[m[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(m[1]) ? `test-${m[1].toLowerCase()}` : m[2] || `test-${m[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
// EU events go to the EU regional service, which verifies them with its own endpoint secret (T8-35).
process.env.AWS_REGION = 'eu-central-1';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const express = require('express'), Stripe = require('stripe');
const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js'), logger = require('./dist/shared/logger.js');
const contact = require('./dist/booking-service/src/patient-contact.js');
const EVENTS = process.env.TABLE_WEBHOOK_EVENTS, SUBS = process.env.TABLE_SUBSCRIPTIONS, BILLS = process.env.TABLE_TRANSACTIONS;
const PRICES = { plus: 'price_testplus', premium: 'price_testpremium' };
const secret = 'whsec_test_secret', stripe = new Stripe('sk_test_key');
const conditional = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });

// Stripe-shaped invoices (API 2023-10-16). The invoice's own period_start/period_end describe the billing period BEFORE
// the one a renewal pays for, and are equal on the first invoice; the paid cycle is the subscription line's period.
const JAN = 1767225600, FEB = 1769904000, MAR = 1772323200, APR = 1775001600;
const iso = seconds => new Date(seconds * 1000).toISOString();
const subscriptionLine = (start, end, price = PRICES.premium) => ({ id: 'il_test_plan', object: 'line_item', type: 'subscription', proration: false, amount: 3900,
  subscription: 'sub_test', subscription_item: 'si_test', price: { id: price, object: 'price' }, period: { start, end } });
const prorationLine = (start, end, price = PRICES.premium) => ({ id: 'il_test_proration', object: 'line_item', type: 'invoiceitem', proration: true, amount: -500,
  invoice_item: 'ii_test', subscription: 'sub_test', subscription_item: 'si_test', price: { id: price, object: 'price' }, period: { start, end } });
const invoiceBase = { object: 'invoice', subscription: 'sub_test', amount_paid: 3900, metadata: {},
  // As Stripe sends it: the subscription's metadata (set at creation) rides on subscription_details, not on the invoice.
  subscription_details: { metadata: { patientId: 'test-patient', planId: 'premium', region: 'EU' } } };
const lines = (...data) => ({ object: 'list', has_more: false, data });
const firstInvoice = (start, end, extra = {}) => ({ ...invoiceBase, id: 'in_test_first', billing_reason: 'subscription_create', period_start: start, period_end: start,
  lines: lines(subscriptionLine(start, end)), ...extra });
const renewalInvoice = (previousStart, start, end, extra = {}) => ({ ...invoiceBase, id: 'in_test', billing_reason: 'subscription_cycle', period_start: previousStart, period_end: start,
  lines: lines(prorationLine(start - 86400, start), subscriptionLine(start, end)), ...extra });

function update(row, spec) {
  for (const assignment of spec.UpdateExpression.replace(/^SET /, '').split(',')) {
    const m = assignment.trim().match(/^(\S+)\s*=\s*(:\w+)$/);
    assert.ok(m, `Unsupported update: ${assignment}`);
    row[spec.ExpressionAttributeNames?.[m[1]] ?? m[1]] = structuredClone(spec.ExpressionAttributeValues[m[2]]);
  }
}

async function harness(options = {}) {
  const events = new Map(), reviews = new Map(), notices = [];
  let subscription = options.empty ? undefined : { patientId: 'test-patient', stripeSubscriptionId: 'sub_test', planId: 'premium', status: 'active', freeGpVisitsRemaining: 0, familyMembers: ['test-family'], cycleStart: '2026-01-01T00:00:00.000Z', ...options.subscription };
  let auditFailures = options.auditFailures ?? 0, completionFailures = options.completionFailures ?? 0, lostReplies = options.lostReplies ?? 0;
  let writes = 0, businessCalls = 0, resume;
  const blocked = options.blockFirst ? new Promise(resolve => { resume = resolve; }) : undefined;
  mock.method(logger, 'safeLog', () => {}); mock.method(logger, 'safeError', () => {});
  mock.method(contact, 'notifyPatient', async (_db, patientId, _region, label, notice) => { notices.push({ patientId, label, ...notice }); });
  // Price ids per plan (T3-9); with prices: null the parameters hold no price id, so the price map is unavailable.
  const prices = options.prices === undefined ? { ...PRICES } : options.prices;
  const pricePaths = { get [process.env.SUBSCRIPTION_PLUS_PRICE_PARAMETER_PATH]() { return prices?.plus; }, get [process.env.SUBSCRIPTION_PREMIUM_PRICE_PARAMETER_PATH]() { return prices?.premium; } };
  mock.method(aws, 'getSSMParameter', async path => path.includes('webhook') ? secret : Object.hasOwn(pricePaths, path) ? pricePaths[path] : 'sk_test_key');
  mock.method(audit, 'writeAuditLog', async () => { if (auditFailures-- > 0) throw new Error('test audit unavailable'); });
  const get = spec => spec.TableName === EVENTS ? events.get((spec.Key ?? spec.Item).eventId)
    : spec.TableName === BILLS ? reviews.get((spec.Key ?? spec.Item).billId) : subscription;
  const apply = (kind, spec) => {
    if (kind === 'Put') {
      if (spec.TableName === SUBS) subscription = structuredClone(spec.Item);
      else if (spec.TableName === BILLS) reviews.set(spec.Item.billId, structuredClone(spec.Item));
      else events.set(spec.Item.eventId, structuredClone(spec.Item));
    } else if (kind === 'Update') {
      let row = get(spec);
      if (!row && spec.TableName === SUBS) subscription = row = { ...spec.Key };
      assert.ok(row); update(row, spec);
    }
    if (spec.TableName === SUBS && kind !== 'ConditionCheck') writes++;
  };
  mock.method(aws, 'getRegionalClient', region => {
    assert.equal(region, 'EU');
    return { send: async command => {
      const input = command.input, kind = command.constructor.name;
      if (kind === 'GetCommand') { assert.equal(input.ConsistentRead, true); return { Item: get(input) && structuredClone(get(input)) }; }
      if (kind === 'DeleteCommand') {
        if (!holds(get(input), input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw conditional();
        events.delete(input.Key.eventId); return {};
      }
      if (kind === 'TransactWriteCommand') {
        if (input.TransactItems.some(item => (item.Update ?? item.Put)?.TableName === SUBS) && ++businessCalls === 1) await blocked;
        const codes = input.TransactItems.map(item => { const spec = Object.values(item)[0]; return holds(get(spec), spec.ConditionExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues) ? 'None' : 'ConditionalCheckFailed'; });
        if (codes.some(code => code !== 'None')) throw Object.assign(new Error('test cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map(Code => ({ Code })) });
        for (const item of input.TransactItems) apply(Object.keys(item)[0], Object.values(item)[0]);
        if (lostReplies-- > 0) throw new Error('test committed reply lost');
        return {};
      }
      if (input.TableName === SUBS && ++businessCalls === 1) await blocked;
      if (!holds(get(input), input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw conditional();
      if (input.TableName === EVENTS && kind === 'UpdateCommand' && input.ExpressionAttributeValues?.[':completed'] && completionFailures-- > 0) throw new Error('test receipt unavailable');
      apply(kind.replace('Command', ''), input);
      if (input.TableName === SUBS && lostReplies-- > 0) throw new Error('test committed reply lost');
      return {};
    } };
  });
  const { handleStripeWebhook } = require('./dist/booking-service/src/controllers/webhook.controller.js');
  const app = express(); app.post('/webhook', express.raw({ type: 'application/json' }), (req, res, next) => { Promise.resolve(handleStripeWebhook(req, res)).catch(next); });
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const invoice = renewalInvoice(JAN, FEB, MAR);
  async function deliver({ id = 'evt_test_invoice', type = 'invoice.paid', object = invoice, created = 1772323200 } = {}) {
    const payload = JSON.stringify({ id, created, object: 'event', api_version: '2023-10-16', type, data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload });
    return response.status;
  }
  return { deliver, invoice, events, prices, notices, reviews: () => [...reviews.values()], sub: () => subscription, writes: () => writes, calls: () => businessCalls, resume: () => resume?.(), close: async () => { resume?.(); await new Promise(resolve => server.close(resolve)); mock.restoreAll(); } };
}

/** Waits for the blocked business write; bounded, so a handler that never writes fails the test instead of hanging it. */
async function firstWrite(h) {
  for (let i = 0; i < 20_000 && !h.calls(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.calls(), 'the subscription write was never reached');
}
for (const fault of ['auditFailures', 'completionFailures', 'lostReplies']) test(`invoice retry after ${fault} never replenishes a consumed allowance`, async () => {
  const h = await harness({ [fault]: 1 });
  try {
    // A lost reply can be resolved immediately by the handler's strongly consistent marker read.
    assert.equal(await h.deliver(), fault === 'lostReplies' ? 200 : 503); assert.equal(h.sub().freeGpVisitsRemaining, 1);
    h.sub().freeGpVisitsRemaining = 0;
    assert.equal(await h.deliver(), 200); assert.equal(h.sub().freeGpVisitsRemaining, 0);
    assert.equal(h.writes(), 1);
  } finally { await h.close(); }
});
for (const [label, paid] of [['an older cycle', renewalInvoice(JAN - 2678400, JAN, FEB)], ['the current cycle', renewalInvoice(JAN, FEB, MAR)]]) test(`markerless legacy cycle cannot be replenished by an invoice for ${label}`, async () => {
  const h = await harness({ subscription: { cycleStart: '2026-02-01T00:00:00.000Z', cycleEnd: '2026-03-01T00:00:00.000Z' } });
  try {
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ object: paid }), 200);
    assert.deepEqual(h.sub(), before); assert.equal(h.writes(), 0);
  } finally { await h.close(); }
});
const lifecycleObject = { id: 'sub_test', status: 'active', current_period_start: 1769904000, current_period_end: 1772323200, cancel_at_period_end: false, metadata: { patientId: 'test-patient', region: 'EU' } };
for (const type of ['customer.subscription.updated', 'customer.subscription.deleted', 'invoice.payment_failed']) {
  test(`obsolete subscription ${type} never modifies its replacement`, async () => {
    const h = await harness({ subscription: { stripeSubscriptionId: 'sub_replacement' } });
    try {
      const before = structuredClone(h.sub());
      assert.equal(await h.deliver({ type, object: type.startsWith('invoice') ? h.invoice : lifecycleObject }), 200);
      assert.deepEqual(h.sub(), before); assert.equal(h.writes(), 0);
    } finally { await h.close(); }
  });
  test(`cancelled subscription remains terminal after ${type}`, async () => {
    const h = await harness({ subscription: { status: 'cancelled' } });
    try {
      assert.equal(await h.deliver({ type, object: type.startsWith('invoice') ? h.invoice : lifecycleObject }), 200);
      assert.equal(await h.deliver({ id: 'evt_paid_after_terminal' }), 200);
      assert.equal(h.sub().status, 'cancelled'); assert.equal(h.sub().freeGpVisitsRemaining, 0); assert.equal(h.writes(), 0);
    } finally { await h.close(); }
  });
}
test('failed payment for an already paid invoice cannot regress paid state', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver(), 200); h.sub().freeGpVisitsRemaining = 0;
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_old_failure', type: 'invoice.payment_failed' }), 200);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('lifecycle updates delivered before creation retry without creating a row', async () => {
  const h = await harness({ empty: true });
  try {
    assert.equal(await h.deliver({ type: 'customer.subscription.updated', object: lifecycleObject }), 503);
    assert.equal(h.sub(), undefined);
  } finally { await h.close(); }
});
test('a superseded lifecycle worker cannot cancel a subscription', async () => {
  const h = await harness({ blockFirst: true }); let first;
  try {
    first = h.deliver({ type: 'customer.subscription.deleted', object: lifecycleObject });
    await firstWrite(h);
    h.events.get('evt_test_invoice').claimToken = 'test-replacement-worker'; h.resume();
    assert.equal(await first, 503); assert.equal(h.sub().status, 'active'); assert.equal(h.writes(), 0);
  } finally { h.resume(); await first; await h.close(); }
});
test('an older lifecycle event cannot overwrite a newer lifecycle snapshot', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver({ id: 'evt_new_lifecycle', type: 'customer.subscription.updated', object: { ...lifecycleObject, status: 'past_due' }, created: 1772323202 }), 200);
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_older_lifecycle', type: 'customer.subscription.updated', object: lifecycleObject, created: 1772323201 }), 200);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('terminal provider deletion still cancels after a newer nonterminal snapshot', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver({ id: 'evt_recent_status', type: 'customer.subscription.updated', object: { ...lifecycleObject, status: 'past_due' }, created: 1772323202 }), 200);
    assert.equal(await h.deliver({ id: 'evt_terminal_delete', type: 'customer.subscription.deleted', object: lifecycleObject, created: 1772323201 }), 200);
    assert.equal(h.sub().status, 'cancelled'); assert.equal(h.sub().freeGpVisitsRemaining, 0);
  } finally { await h.close(); }
});
test('a lifecycle failure snapshot older than paid confirmation cannot regress active state', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver({ created: 1772323202 }), 200);
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_status_before_paid', type: 'customer.subscription.updated', object: { ...lifecycleObject, status: 'past_due' }, created: 1772323201 }), 200);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('a same-second conflicting lifecycle snapshot fails closed after paid confirmation', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver({ created: 1772323202 }), 200);
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_status_equal_paid', type: 'customer.subscription.updated', object: { ...lifecycleObject, status: 'past_due' }, created: 1772323202 }), 503);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('an earlier paid event cannot overwrite a newer lifecycle status', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver({ id: 'evt_status_newer_paid', type: 'customer.subscription.updated', object: { ...lifecycleObject, status: 'past_due' }, created: 1772323202 }), 200);
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ created: 1772323201 }), 503);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('invoice commit cannot overwrite a lifecycle snapshot committed after its read', async () => {
  const h = await harness({ blockFirst: true }); let first;
  try {
    first = h.deliver({ created: 1772323201 });
    await firstWrite(h);
    const newer = { ...lifecycleObject, current_period_start: 1772323200, current_period_end: 1775001600 };
    assert.equal(await h.deliver({ id: 'evt_concurrent_new_cycle', type: 'customer.subscription.updated', object: newer, created: 1772323202 }), 200);
    const before = structuredClone(h.sub()); h.resume();
    assert.equal(await first, 503); assert.deepEqual(h.sub(), before); assert.equal(h.writes(), 1);
  } finally { h.resume(); await first; await h.close(); }
});
test('terminal cancelled status is not dropped because its provider period is older', async () => {
  const h = await harness({ subscription: { cycleStart: '2026-02-01T00:00:00.000Z', cycleEnd: '2026-03-01T00:00:00.000Z' } });
  try {
    assert.equal(await h.deliver({ type: 'customer.subscription.updated', object: { ...lifecycleObject, status: 'canceled', current_period_start: 1767225600, current_period_end: 1769904000 } }), 200);
    assert.equal(h.sub().status, 'cancelled');
  } finally { await h.close(); }
});
test('different event IDs for one invoice and an older invoice never reset benefits', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver(), 200); h.sub().freeGpVisitsRemaining = 0;
    assert.equal(await h.deliver({ id: 'evt_test_duplicate' }), 200);
    assert.equal(await h.deliver({ id: 'evt_test_same_cycle', object: { ...h.invoice, id: 'in_test_same_cycle' } }), 200);
    assert.equal(await h.deliver({ id: 'evt_test_old', object: renewalInvoice(JAN - 2678400, JAN, FEB, { id: 'in_test_old' }) }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0); assert.equal(h.writes(), 1);
  } finally { await h.close(); }
});
test('a genuinely newer cycle grants once and ignores a proration invoice', async () => {
  const h = await harness();
  try {
    assert.equal(await h.deliver(), 200); h.sub().freeGpVisitsRemaining = 0;
    assert.equal(await h.deliver({ id: 'evt_test_proration', object: { ...invoiceBase, id: 'in_test_adjustment', billing_reason: 'subscription_update', period_start: FEB, period_end: FEB,
      lines: lines(prorationLine(FEB + 86400, MAR, PRICES.plus), prorationLine(FEB + 86400, MAR)) } }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0);
    const next = renewalInvoice(FEB, MAR, APR, { id: 'in_test_next' });
    assert.equal(await h.deliver({ id: 'evt_test_next', object: next }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 1); assert.equal(h.writes(), 2);
    h.sub().freeGpVisitsRemaining = 0;
    assert.equal(await h.deliver({ id: 'evt_test_next_duplicate', object: next }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0);
  } finally { await h.close(); }
});
test('a superseded worker cannot apply subscription benefits after lease takeover', async () => {
  const h = await harness({ blockFirst: true }); let first;
  try {
    first = h.deliver(); await firstWrite(h);
    h.events.get('evt_test_invoice').leaseUntil = 1;
    assert.equal(await h.deliver(), 200); h.sub().freeGpVisitsRemaining = 0;
    h.resume(); assert.equal(await first, 503);
    assert.equal(h.sub().freeGpVisitsRemaining, 0); assert.equal(h.writes(), 1);
  } finally { h.resume(); await first; await h.close(); }
});
test('a paid invoice before subscription creation retries without manufacturing a subscription', async () => {
  const h = await harness({ empty: true });
  try { assert.equal(await h.deliver(), 503); assert.equal(h.sub(), undefined); }
  finally { await h.close(); }
});
test('a late invoice cannot reactivate a cancelled subscription', async () => {
  const h = await harness({ subscription: { status: 'cancelled' } });
  try { assert.equal(await h.deliver(), 200); assert.equal(h.sub().status, 'cancelled'); assert.equal(h.writes(), 0); }
  finally { await h.close(); }
});
test('subscription creation and its replay do not grant benefits or erase family state', async () => {
  const h = await harness({ empty: true });
  const object = { id: 'sub_test', status: 'incomplete', customer: 'cus_test', current_period_start: 1769904000, current_period_end: 1772323200, metadata: { patientId: 'test-patient', planId: 'premium', region: 'EU' }, items: { data: [] } };
  try {
    assert.equal(await h.deliver({ id: 'evt_test_created', type: 'customer.subscription.created', object }), 200);
    assert.equal(h.sub().status, 'incomplete'); assert.equal(h.sub().freeGpVisitsRemaining, 0);
    assert.equal(await h.deliver({ object: firstInvoice(FEB, MAR) }), 200); h.sub().freeGpVisitsRemaining = 0; h.sub().familyMembers = ['test-family'];
    assert.equal(await h.deliver({ id: 'evt_test_created_again', type: 'customer.subscription.created', object }), 200);
    assert.equal(h.sub().status, 'active'); assert.equal(h.sub().freeGpVisitsRemaining, 0); assert.deepEqual(h.sub().familyMembers, ['test-family']);
  } finally { await h.close(); }
});

// T8-36 (T3 review item 6): a replacement subscription keeps the patient's dispute state, and a dispute event landing
// between the handler's read and its write makes the write retry instead of losing the freeze.
const replacementObject = { id: 'sub_test', status: 'incomplete', customer: 'cus_test', current_period_start: 1769904000, current_period_end: 1772323200, metadata: { patientId: 'test-patient', planId: 'premium', region: 'EU' }, items: { data: [] } };
const frozenCancelled = { stripeSubscriptionId: 'sub_old', status: 'cancelled', cycleStart: '2025-12-31T00:00:00.000Z', cycleEnd: '2026-01-31T00:00:00.000Z', disputeFrozen: true,
  blockingDisputeIds: new Set(['dp_test_open']), releasedDisputeIds: new Set(['dp_test_won']), disputedAt: '2026-01-20T00:00:00.000Z' };
test('a replacement subscription keeps an open dispute freeze', async () => {
  const h = await harness({ subscription: frozenCancelled });
  try {
    assert.equal(await h.deliver({ id: 'evt_test_replacement', type: 'customer.subscription.created', object: replacementObject }), 200);
    assert.equal(h.sub().stripeSubscriptionId, 'sub_test');
    assert.equal(h.sub().disputeFrozen, true);
    assert.deepEqual([...h.sub().blockingDisputeIds], ['dp_test_open']);
    assert.deepEqual([...h.sub().releasedDisputeIds], ['dp_test_won']);
  } finally { await h.close(); }
});
test('a dispute recorded between the read and the replacement write makes the write retry', async () => {
  const h = await harness({ subscription: { ...frozenCancelled, disputeFrozen: false, blockingDisputeIds: undefined }, blockFirst: true });
  try {
    const pending = h.deliver({ id: 'evt_test_replacement_race', type: 'customer.subscription.created', object: replacementObject });
    let settled = false; pending.finally(() => { settled = true; });
    for (let i = 0; i < 10_000 && h.calls() < 1 && !settled; i++) await new Promise(done => setImmediate(done));
    assert.equal(h.calls(), 1, 'the replacement write is waiting');
    Object.assign(h.sub(), { disputeFrozen: true, blockingDisputeIds: new Set(['dp_test_new']), disputedAt: '2026-02-01T00:00:01.000Z' });
    h.resume();
    assert.equal(await pending, 503, 'the stale write is refused and Stripe redelivers');
    assert.equal(h.sub().stripeSubscriptionId, 'sub_old');
    assert.equal(await h.deliver({ id: 'evt_test_replacement_race', type: 'customer.subscription.created', object: replacementObject }), 200);
    assert.equal(h.sub().disputeFrozen, true);
    assert.deepEqual([...h.sub().blockingDisputeIds], ['dp_test_new']);
  } finally { await h.close(); }
});
test('an unfreeze landing between the read and the replacement write makes the write retry (review 2 #3)', async () => {
  // Release step 1 already ran (no blocking dispute left, resolved time set); step 2 clears the flag in between.
  const h = await harness({ subscription: { ...frozenCancelled, blockingDisputeIds: undefined, disputeResolvedAt: '2026-01-25T00:00:00.000Z' }, blockFirst: true });
  try {
    const pending = h.deliver({ id: 'evt_test_replacement_unfreeze', type: 'customer.subscription.created', object: replacementObject });
    let settled = false; pending.finally(() => { settled = true; });
    for (let i = 0; i < 10_000 && h.calls() < 1 && !settled; i++) await new Promise(done => setImmediate(done));
    assert.equal(h.calls(), 1, 'the replacement write is waiting');
    h.sub().disputeFrozen = false;
    h.resume();
    assert.equal(await pending, 503, 'a stale frozen flag is never copied');
    assert.equal(await h.deliver({ id: 'evt_test_replacement_unfreeze', type: 'customer.subscription.created', object: replacementObject }), 200);
    assert.equal(h.sub().disputeFrozen, false);
  } finally { await h.close(); }
});
// Phase 4 review #8: an admin freeze (ADMIN_FREEZE in the blocking set, adminFrozenAt) travels with the replacement,
// and an admin freeze landing between the read and the replacement write makes the write retry.
test('a replacement keeps the admin freeze, and an admin freeze in between makes the write retry', async () => {
  const adminFrozen = { ...frozenCancelled, blockingDisputeIds: new Set(['ADMIN_FREEZE']), adminFrozenAt: '2026-01-20T00:00:00.000Z',
    adminFrozenBy: 'admin-1', adminFreezeReason: 'Card testing pattern' };
  let h = await harness({ subscription: adminFrozen });
  try {
    assert.equal(await h.deliver({ id: 'evt_test_replacement_admin', type: 'customer.subscription.created', object: replacementObject }), 200);
    assert.equal(h.sub().disputeFrozen, true);
    assert.deepEqual([...h.sub().blockingDisputeIds], ['ADMIN_FREEZE']);
    assert.equal(h.sub().adminFrozenBy, 'admin-1');
    assert.equal(h.sub().adminFreezeReason, 'Card testing pattern');
  } finally { await h.close(); }
  h = await harness({ subscription: { ...frozenCancelled, disputeFrozen: false, blockingDisputeIds: undefined }, blockFirst: true });
  try {
    const pending = h.deliver({ id: 'evt_test_replacement_admin_race', type: 'customer.subscription.created', object: replacementObject });
    let settled = false; pending.finally(() => { settled = true; });
    for (let i = 0; i < 10_000 && h.calls() < 1 && !settled; i++) await new Promise(done => setImmediate(done));
    assert.equal(h.calls(), 1, 'the replacement write is waiting');
    // The admin freeze writes the set, the flag and adminFrozenAt together (routers/subscriptions.py freeze).
    Object.assign(h.sub(), { blockingDisputeIds: new Set(['ADMIN_FREEZE']), adminFrozenAt: '2026-02-01T00:00:02.000Z' });
    h.resume();
    assert.equal(await pending, 503, 'the stale write is refused and Stripe redelivers');
    assert.equal(await h.deliver({ id: 'evt_test_replacement_admin_race', type: 'customer.subscription.created', object: replacementObject }), 200);
    assert.deepEqual([...h.sub().blockingDisputeIds], ['ADMIN_FREEZE']);
    assert.equal(h.sub().adminFrozenAt, '2026-02-01T00:00:02.000Z');
  } finally { await h.close(); }
});

// ── T3-9: the plan follows the subscription's Stripe price (portal changes, paid upgrades), never request metadata ──
const priced = price => ({ ...lifecycleObject, items: { data: [{ id: 'si_test', price: { id: price } }] } });
test('a paid upgrade seen on subscription.updated moves the plan to the price and grants the discount, not a free visit mid-cycle', async () => {
  const h = await harness({ prices: PRICES, subscription: { planId: 'plus', discountPercent: 20, stripePriceId: PRICES.plus, freeGpVisitsRemaining: 0 } });
  try {
    assert.equal(await h.deliver({ id: 'evt_test_upgrade', type: 'customer.subscription.updated', object: priced(PRICES.premium) }), 200);
    assert.equal(h.sub().planId, 'premium'); assert.equal(h.sub().stripePriceId, PRICES.premium);
    assert.equal(h.sub().discountPercent, 30); assert.equal(h.sub().freeGpVisitsRemaining, 0);
    // The next paid cycle grants the Premium allowance even though the creation metadata still says plus.
    const next = renewalInvoice(JAN, FEB, MAR, { id: 'in_test_after_upgrade', subscription_details: { metadata: { patientId: 'test-patient', planId: 'plus', region: 'EU' } } });
    assert.equal(await h.deliver({ id: 'evt_test_paid_after_upgrade', object: next, created: 1772323300 }), 200);
    assert.equal(h.sub().planId, 'premium'); assert.equal(h.sub().freeGpVisitsRemaining, 1);
  } finally { await h.close(); }
});
test('a downgrade lowers the discount and caps the free visits at once', async () => {
  const h = await harness({ prices: PRICES, subscription: { planId: 'premium', discountPercent: 30, stripePriceId: PRICES.premium, freeGpVisitsRemaining: 1 } });
  try {
    assert.equal(await h.deliver({ id: 'evt_test_downgrade', type: 'customer.subscription.updated', object: priced(PRICES.plus) }), 200);
    assert.equal(h.sub().planId, 'plus'); assert.equal(h.sub().discountPercent, 20); assert.equal(h.sub().freeGpVisitsRemaining, 0);
  } finally { await h.close(); }
});
test('an unpaid subscription changing price gains no discount until it is paid', async () => {
  const h = await harness({ prices: PRICES, subscription: { planId: 'plus', discountPercent: 0, stripePriceId: PRICES.plus, status: 'incomplete', benefitsPendingInvoice: true } });
  try {
    assert.equal(await h.deliver({ id: 'evt_test_unpaid_change', type: 'customer.subscription.updated', object: { ...priced(PRICES.premium), status: 'incomplete' } }), 200);
    assert.equal(h.sub().planId, 'premium'); assert.equal(h.sub().discountPercent, 0);
  } finally { await h.close(); }
});
test('a price that is not a MediConnect plan removes benefits on update and grants none on payment', async () => {
  const h = await harness({ prices: PRICES, subscription: { planId: 'premium', discountPercent: 30, stripePriceId: PRICES.premium, freeGpVisitsRemaining: 1 } });
  try {
    assert.equal(await h.deliver({ id: 'evt_test_foreign', type: 'customer.subscription.updated', object: priced('price_otherapp') }), 200);
    assert.deepEqual([h.sub().planId, h.sub().discountPercent, h.sub().freeGpVisitsRemaining], ['free', 0, 0]);
    const writes = h.writes();
    const foreign = renewalInvoice(JAN, FEB, MAR, { id: 'in_test_foreign', lines: lines(subscriptionLine(FEB, MAR, 'price_otherapp')) });
    assert.equal(await h.deliver({ id: 'evt_test_foreign_paid', object: foreign, created: 1772323300 }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0); assert.equal(h.writes(), writes, 'no benefits written');
  } finally { await h.close(); }
});
test('a priced event while the price map is unavailable retries instead of guessing', async () => {
  const h = await harness({ prices: null, subscription: { planId: 'plus', discountPercent: 20, stripePriceId: PRICES.plus } });
  try {
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_test_no_map', type: 'customer.subscription.updated', object: priced(PRICES.premium) }), 503);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('creation records the plan the price buys and a replacement may follow a never-paid cancelled subscription', async () => {
  const unpaid = { stripeSubscriptionId: 'sub_unpaid', planId: 'plus', status: 'cancelled', benefitsPendingInvoice: true, freeGpVisitsRemaining: 0,
    cycleStart: '2026-01-15T00:00:00.000Z', cycleEnd: '2026-02-15T00:00:00.000Z' };
  const h = await harness({ prices: PRICES, subscription: unpaid });
  try {
    const object = { ...replacementObject, metadata: { ...replacementObject.metadata, planId: 'plus' }, items: { data: [{ id: 'si_test', price: { id: PRICES.premium } }] } };
    assert.equal(await h.deliver({ id: 'evt_test_replace_unpaid', type: 'customer.subscription.created', object }), 200);
    assert.equal(h.sub().stripeSubscriptionId, 'sub_test'); assert.equal(h.sub().planId, 'premium');
    assert.equal(h.sub().status, 'incomplete'); assert.equal(h.sub().freeGpVisitsRemaining, 0);
  } finally { await h.close(); }
});

// ── Review 2026-12-22 #2: the paid cycle is the subscription line's period, never the invoice's own period ─────────
const createdObject = { ...replacementObject, created: FEB, items: { data: [{ id: 'si_test', price: { id: PRICES.premium } }] } };
const cycleUpdate = (start, end, status = 'active') => ({ ...priced(PRICES.premium), status, current_period_start: start, current_period_end: end });
test('a first payment then a renewal: each paid cycle resets the free visit once and follows the subscription line period', async () => {
  const h = await harness({ empty: true });
  try {
    assert.equal(await h.deliver({ id: 'evt_1', type: 'customer.subscription.created', object: createdObject, created: FEB }), 200);
    assert.equal(await h.deliver({ id: 'evt_2', object: firstInvoice(FEB, MAR), created: FEB + 60 }), 200);
    assert.deepEqual([h.sub().status, h.sub().discountPercent, h.sub().freeGpVisitsRemaining], ['active', 30, 1]);
    assert.deepEqual([h.sub().cycleStart, h.sub().cycleEnd], [iso(FEB), iso(MAR)], 'period_start equals period_end on the first invoice');
    h.sub().freeGpVisitsRemaining = 0;
    // Stripe moves the subscription to the new period first; the renewal invoice is paid about an hour later.
    assert.equal(await h.deliver({ id: 'evt_3', type: 'customer.subscription.updated', object: cycleUpdate(MAR, APR), created: MAR }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0, 'nothing before the renewal is paid');
    const renewal = renewalInvoice(FEB, MAR, APR, { id: 'in_test_renewal' });
    assert.equal(await h.deliver({ id: 'evt_4', object: renewal, created: MAR + 3600 }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 1, 'the renewal grants the new allowance');
    assert.deepEqual([h.sub().cycleStart, h.sub().cycleEnd], [iso(MAR), iso(APR)]);
    // Replays, a second event for the same invoice and a late first invoice change nothing.
    h.sub().freeGpVisitsRemaining = 0;
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_4', object: renewal, created: MAR + 3600 }), 200);
    assert.equal(await h.deliver({ id: 'evt_5', object: renewal, created: MAR + 3601 }), 200);
    assert.equal(await h.deliver({ id: 'evt_6', object: firstInvoice(FEB, MAR), created: MAR + 3602 }), 200);
    assert.deepEqual(h.sub(), before);
  } finally { await h.close(); }
});
test('the newer Stripe line shape (parent and pricing) gives the same cycle; its proration line is ignored', async () => {
  const h = await harness();
  try {
    const line = (parentType, detail, period) => ({ id: 'il_new', object: 'line_item', period,
      pricing: { type: 'price_details', price_details: { price: PRICES.premium, product: 'prod_test' } }, parent: { type: parentType, [parentType]: detail } });
    const invoice = renewalInvoice(JAN, FEB, MAR, { lines: lines(
      line('subscription_item_details', { proration: true, subscription: 'sub_test' }, { start: FEB + 86400, end: APR }),
      line('subscription_item_details', { proration: false, subscription: 'sub_test' }, { start: FEB, end: MAR })) });
    assert.equal(await h.deliver({ object: invoice }), 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 1);
    assert.deepEqual([h.sub().cycleStart, h.sub().cycleEnd, h.sub().stripePriceId], [iso(FEB), iso(MAR), PRICES.premium]);
  } finally { await h.close(); }
});
for (const [label, data] of [['no lines', []], ['only a proration line', [prorationLine(FEB, MAR)]], ['another subscription\'s line', [{ ...subscriptionLine(FEB, MAR), subscription: 'sub_other' }]],
  ['a line without a period', [{ ...subscriptionLine(FEB, MAR), period: undefined }]]]) {
  test(`a paid cycle invoice with ${label} is retried, never guessed from the invoice period`, async () => {
    const h = await harness();
    try {
      const before = structuredClone(h.sub());
      assert.equal(await h.deliver({ object: renewalInvoice(JAN, FEB, MAR, { lines: lines(...data) }) }), 503);
      assert.deepEqual(h.sub(), before);
    } finally { await h.close(); }
  });
}
test('a declined renewal marks the subscription past due and notifies once, also when Stripe reports both events in one second', async () => {
  for (const order of [['invoice', 'subscription'], ['subscription', 'invoice']]) {
    const h = await harness({ subscription: { cycleStart: iso(FEB), cycleEnd: iso(MAR), stripePriceId: PRICES.premium, discountPercent: 30, cancelAtPeriodEnd: false,
      benefitsPendingInvoice: false, lastRenewalInvoiceId: 'in_test_first', lastRenewalPeriodStart: FEB, lastPaidEventCreated: FEB } });
    try {
      assert.equal(await h.deliver({ id: 'evt_roll', type: 'customer.subscription.updated', object: cycleUpdate(MAR, APR), created: MAR }), 200);
      const renewal = renewalInvoice(FEB, MAR, APR, { id: 'in_test_declined', attempt_count: 1 });
      const events = { invoice: { id: 'evt_declined', type: 'invoice.payment_failed', object: renewal, created: MAR + 3600 },
        subscription: { id: 'evt_past_due', type: 'customer.subscription.updated', object: cycleUpdate(MAR, APR, 'past_due'), created: MAR + 3600 } };
      for (const name of order) assert.equal(await h.deliver(events[name]), 200, `${order.join(' then ')}: ${name}`);
      assert.equal(h.sub().status, 'past_due', order.join());
      assert.equal(h.notices.length, 1, order.join());
      // The retried payment succeeds: active again with the new cycle's allowance.
      assert.equal(await h.deliver({ id: 'evt_recovered', object: renewal, created: MAR + 90000 }), 200);
      assert.deepEqual([h.sub().status, h.sub().freeGpVisitsRemaining, h.sub().cycleStart], ['active', 1, iso(MAR)]);
    } finally { await h.close(); }
  }
});

// ── Review 2026-12-22 #4: a declined FIRST payment is not a lapsed subscription ───────────────────────────────────
test('a declined first payment leaves the subscription incomplete, sends no past-due notice, and a later payment activates it', async () => {
  const h = await harness({ empty: true });
  try {
    // Stripe may deliver the failure before the creation.
    assert.equal(await h.deliver({ id: 'evt_f0', type: 'invoice.payment_failed', object: firstInvoice(FEB, MAR, { attempt_count: 1 }), created: FEB + 5 }), 200);
    assert.equal(h.sub(), undefined);
    assert.equal(await h.deliver({ id: 'evt_c', type: 'customer.subscription.created', object: createdObject, created: FEB }), 200);
    const before = structuredClone(h.sub());
    assert.equal(await h.deliver({ id: 'evt_f1', type: 'invoice.payment_failed', object: firstInvoice(FEB, MAR, { attempt_count: 1 }), created: FEB + 10 }), 200);
    // The row, not only the billing reason, says that nothing was ever paid.
    assert.equal(await h.deliver({ id: 'evt_f2', type: 'invoice.payment_failed', object: renewalInvoice(JAN, FEB, MAR), created: FEB + 20 }), 200);
    assert.deepEqual(h.sub(), before); assert.equal(h.sub().status, 'incomplete');
    assert.deepEqual(h.notices, []);
    assert.equal(await h.deliver({ id: 'evt_p', object: firstInvoice(FEB, MAR), created: FEB + 30 }), 200);
    assert.deepEqual([h.sub().status, h.sub().freeGpVisitsRemaining], ['active', 1]);
  } finally { await h.close(); }
});

// ── Review 2026-12-22 #7: several price ids per plan; an unknown price is recorded for a person ───────────────────
test('every price id listed for a plan is recognised, so a rotated price keeps its subscribers', async () => {
  const h = await harness({ prices: { plus: PRICES.plus, premium: `price_newpremium, ${PRICES.premium}` } });
  try {
    assert.equal(await h.deliver(), 200);
    assert.deepEqual([h.sub().planId, h.sub().discountPercent, h.sub().freeGpVisitsRemaining], ['premium', 30, 1]);
    assert.equal(h.sub().stripePriceId, PRICES.premium); assert.deepEqual(h.reviews(), []);
  } finally { await h.close(); }
});
test('a price list with a malformed entry or a price on both plans is refused, never half-used', async () => {
  for (const prices of [{ plus: PRICES.plus, premium: `${PRICES.premium},sk_test_double` }, { plus: PRICES.plus, premium: `${PRICES.premium},` }, { plus: PRICES.plus, premium: `${PRICES.premium},${PRICES.plus}` }]) {
    const h = await harness({ prices });
    try { assert.equal(await h.deliver(), 503, prices.premium); assert.equal(h.writes(), 0); }
    finally { await h.close(); }
  }
});
test('a subscription on an unknown price is acknowledged throughout, grants nothing and leaves one review record per problem', async () => {
  const h = await harness({ empty: true });
  const object = { ...createdObject, items: { data: [{ id: 'si_test', price: { id: 'price_rotatedaway' } }] } };
  const paid = firstInvoice(FEB, MAR, { lines: lines(subscriptionLine(FEB, MAR, 'price_rotatedaway')), currency: 'usd' });
  try {
    assert.equal(await h.deliver({ id: 'evt_c', type: 'customer.subscription.created', object, created: FEB }), 200);
    assert.equal(await h.deliver({ id: 'evt_u', type: 'customer.subscription.updated', object: { ...object, status: 'active', cancel_at_period_end: false }, created: FEB + 1 }), 200);
    assert.equal(await h.deliver({ id: 'evt_p', object: paid, created: FEB + 1 }), 200);
    assert.equal(await h.deliver({ id: 'evt_p2', object: paid, created: FEB + 2 }), 200);
    assert.equal(await h.deliver({ id: 'evt_f', type: 'invoice.payment_failed', object: renewalInvoice(FEB, MAR, APR, { lines: lines(subscriptionLine(MAR, APR, 'price_rotatedaway')) }), created: MAR }), 200);
    assert.equal(await h.deliver({ id: 'evt_d', type: 'customer.subscription.deleted', object, created: MAR + 1 }), 200);
    assert.equal(h.sub(), undefined, 'no benefits row');
    assert.deepEqual(h.reviews().map(r => [r.reviewReason, r.status, r.stripeSubscriptionId, r.stripePriceId, r.stripeInvoiceId, r.amountMinor]), [
      ['SUBSCRIPTION_PRICE_UNKNOWN', 'REVIEW', 'sub_test', 'price_rotatedaway', undefined, undefined],
      ['SUBSCRIPTION_PRICE_UNKNOWN', 'PAID', 'sub_test', 'price_rotatedaway', 'in_test_first', 3900]]);
    assert.doesNotMatch(JSON.stringify(h.reviews()), /test-patient/, 'found through Stripe, no patient identifier copied');
  } finally { await h.close(); }
});
test('once an unknown price is added to its plan, the next subscription event restores the plan', async () => {
  const h = await harness({ prices: { ...PRICES }, subscription: { discountPercent: 30, stripePriceId: PRICES.premium, benefitsPendingInvoice: false, cycleEnd: iso(FEB) } });
  try {
    const moved = priced('price_newpremium');
    assert.equal(await h.deliver({ id: 'evt_a', type: 'customer.subscription.updated', object: moved, created: FEB + 1 }), 200);
    assert.deepEqual([h.sub().planId, h.sub().discountPercent], ['free', 0]); assert.equal(h.reviews().length, 1);
    h.prices.premium = `price_newpremium,${PRICES.premium}`;
    assert.equal(await h.deliver({ id: 'evt_b', type: 'customer.subscription.updated', object: moved, created: FEB + 2 }), 200);
    assert.deepEqual([h.sub().planId, h.sub().discountPercent], ['premium', 30]);
  } finally { await h.close(); }
});
test('the consent time recorded for a subscription is when Stripe created it, not when the event was processed', async () => {
  const h = await harness({ empty: true });
  try {
    assert.equal(await h.deliver({ id: 'evt_c', type: 'customer.subscription.created', object: { ...createdObject, created: FEB - 30 }, created: FEB }), 200);
    assert.equal(h.sub().consentTimestamp, iso(FEB - 30));
  } finally { await h.close(); }
});

// ── Fresh review 2026-12-22: orders of events that lost a paid plan or a paid subscription ────────────────────────────
for (const [from, to, discount, visits] of [['premium', 'plus', 20, 0], ['plus', 'premium', 30, 0]]) {
  test(`a renewal invoiced on ${from} but paid after the change to ${to} renews the cycle and keeps ${to}`, async () => {
    const h = await harness({ prices: PRICES, subscription: { planId: from, stripePriceId: PRICES[from], discountPercent: from === 'plus' ? 20 : 30, freeGpVisitsRemaining: 0, cycleEnd: iso(FEB) } });
    const renewal = renewalInvoice(JAN, FEB, MAR, { created: FEB, lines: lines(subscriptionLine(FEB, MAR, PRICES[from])) });
    try {
      assert.equal(await h.deliver({ id: 'evt_cycle', type: 'customer.subscription.updated', object: { ...priced(PRICES[from]), current_period_start: FEB, current_period_end: MAR }, created: FEB + 1 }), 200);
      assert.equal(await h.deliver({ id: 'evt_change', type: 'customer.subscription.updated', object: { ...priced(PRICES[to]), current_period_start: FEB, current_period_end: MAR }, created: FEB + 600 }), 200);
      assert.equal(h.sub().planId, to);
      assert.equal(await h.deliver({ id: 'evt_paid', object: renewal, created: FEB + 3600 }), 200);
      assert.deepEqual([h.sub().planId, h.sub().stripePriceId, h.sub().discountPercent, h.sub().freeGpVisitsRemaining, h.sub().status, h.sub().cycleStart, h.sub().cycleEnd],
        [to, PRICES[to], discount, visits, 'active', iso(FEB), iso(MAR)]);
      // The next renewal is invoiced on the new price and grants that plan in full.
      const next = renewalInvoice(FEB, MAR, APR, { id: 'in_test_later', created: MAR, lines: lines(subscriptionLine(MAR, APR, PRICES[to])) });
      assert.equal(await h.deliver({ id: 'evt_next', object: next, created: MAR + 3600 }), 200);
      assert.deepEqual([h.sub().planId, h.sub().discountPercent, h.sub().freeGpVisitsRemaining], [to, discount, to === 'premium' ? 1 : 0]);
    } finally { await h.close(); }
  });
}
test('a patient who resubscribes after a renewal that was never paid gets the new subscription', async () => {
  // The unpaid renewal had already moved the stored cycle end to March when Stripe cancelled the old subscription.
  const old = { stripeSubscriptionId: 'sub_old', status: 'cancelled', cycleStart: iso(JAN), cycleEnd: iso(MAR), lastRenewalInvoiceId: 'in_old', lastRenewalPeriodStart: JAN, benefitsPendingInvoice: false };
  const start = FEB + 10 * 86400, end = MAR + 10 * 86400;
  const h = await harness({ prices: PRICES, subscription: old });
  try {
    assert.equal(await h.deliver({ id: 'evt_new', type: 'customer.subscription.created', object: { ...createdObject, created: start, current_period_start: start, current_period_end: end }, created: start }), 200);
    assert.deepEqual([h.sub().stripeSubscriptionId, h.sub().status, h.sub().freeGpVisitsRemaining], ['sub_test', 'incomplete', 0], 'nothing before the payment');
    assert.equal(await h.deliver({ id: 'evt_new_paid', object: firstInvoice(start, end), created: start + 5 }), 200);
    assert.deepEqual([h.sub().status, h.sub().planId, h.sub().discountPercent, h.sub().freeGpVisitsRemaining], ['active', 'premium', 30, 1]);
  } finally { await h.close(); }
  const late = await harness({ prices: PRICES, subscription: { ...old, cycleStart: iso(MAR), cycleEnd: iso(APR) } });
  try {
    assert.equal(await late.deliver({ id: 'evt_old_created', type: 'customer.subscription.created', object: createdObject, created: FEB }), 503, 'an older subscription delivered late never replaces a newer one');
    assert.equal(late.sub().stripeSubscriptionId, 'sub_old');
  } finally { await late.close(); }
});
test('switching plan before paying does not depend on the cancellation event of the unpaid one arriving first', async () => {
  const unpaid = { stripeSubscriptionId: 'sub_old', status: 'incomplete', benefitsPendingInvoice: true, freeGpVisitsRemaining: 0, discountPercent: 0, cycleStart: iso(FEB), cycleEnd: iso(MAR) };
  const start = FEB + 60, end = MAR + 60, next = { ...createdObject, created: start, current_period_start: start, current_period_end: end };
  const h = await harness({ prices: PRICES, subscription: unpaid });
  try {
    assert.equal(await h.deliver({ id: 'evt_new', type: 'customer.subscription.created', object: next, created: start }), 200);
    assert.deepEqual([h.sub().stripeSubscriptionId, h.sub().status], ['sub_test', 'incomplete']);
  } finally { await h.close(); }
  for (const [label, row] of [['same start: the order is unknown', { ...unpaid, cycleStart: iso(start) }], ['later start', { ...unpaid, cycleStart: iso(start + 60) }],
    ['a paid one', { ...unpaid, status: 'active', benefitsPendingInvoice: false }]]) {
    const other = await harness({ prices: PRICES, subscription: row });
    try {
      assert.equal(await other.deliver({ id: 'evt_new', type: 'customer.subscription.created', object: next, created: start }), 503, label);
      assert.equal(other.sub().stripeSubscriptionId, 'sub_old', label);
    } finally { await other.close(); }
  }
});
test('a plan switch first seen while its payment is overdue gives the higher discount once Stripe reports it active', async () => {
  const h = await harness({ prices: PRICES, subscription: { planId: 'plus', stripePriceId: PRICES.plus, discountPercent: 20, freeGpVisitsRemaining: 0 } });
  try {
    assert.equal(await h.deliver({ id: 'evt_overdue', type: 'customer.subscription.updated', object: { ...priced(PRICES.premium), status: 'past_due' }, created: FEB + 1 }), 200);
    assert.deepEqual([h.sub().planId, h.sub().discountPercent, h.sub().status], ['premium', 20, 'past_due']);
    assert.equal(await h.deliver({ id: 'evt_settled', type: 'customer.subscription.updated', object: priced(PRICES.premium), created: FEB + 60 }), 200);
    assert.deepEqual([h.sub().planId, h.sub().discountPercent, h.sub().status, h.sub().freeGpVisitsRemaining], ['premium', 30, 'active', 0]);
  } finally { await h.close(); }
});
test('a subscription created on an unknown price is recorded by its next event once the price is configured', async () => {
  const h = await harness({ empty: true });
  const object = { ...createdObject, items: { data: [{ id: 'si_test', price: { id: 'price_newpremium' } }] } };
  const active = { ...object, status: 'active', cancel_at_period_end: false };
  try {
    assert.equal(await h.deliver({ id: 'evt_c', type: 'customer.subscription.created', object, created: FEB }), 200);
    assert.equal(h.sub(), undefined);
    h.prices.premium = `price_newpremium,${PRICES.premium}`;
    assert.equal(await h.deliver({ id: 'evt_u', type: 'customer.subscription.updated', object: active, created: FEB + 60 }), 200);
    assert.deepEqual([h.sub().planId, h.sub().status, h.sub().discountPercent], ['premium', 'incomplete', 0], 'no benefits from an event alone');
    assert.equal(await h.deliver({ id: 'evt_p', object: renewalInvoice(FEB, MAR, APR, { lines: lines(subscriptionLine(MAR, APR, 'price_newpremium')) }), created: MAR + 1 }), 200);
    assert.deepEqual([h.sub().status, h.sub().discountPercent, h.sub().freeGpVisitsRemaining], ['active', 30, 1]);
  } finally { await h.close(); }
});
