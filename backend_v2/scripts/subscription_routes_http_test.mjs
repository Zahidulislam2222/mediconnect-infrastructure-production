// B5 / T3-9 (memory/phase34-finish-20261212/ACCEPTANCE.md): the mounted /subscriptions routes over HTTP through the real
// booking app. Cognito, DynamoDB, Parameter Store and the Stripe SDK resources are test doubles; no provider requests.
import './fixtures/no-cloud.mjs';
import { test, mock, after, beforeEach } from 'node:test';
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
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const Stripe = require('stripe');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const kms = require('./dist/shared/kms-crypto.js');
const logger = require('./dist/shared/logger.js');
const { CognitoJwtVerifier } = require('aws-jwt-verify');

const PATIENTS = process.env.TABLE_PATIENTS, SUBS = process.env.TABLE_SUBSCRIPTIONS, DOCTORS = process.env.TABLE_DOCTORS;
const PRICES = { plus: 'price_testplus', premium: 'price_testpremium' };
const PATHS = { key: process.env.SUBSCRIPTION_STRIPE_PARAMETER_PATH, plus: process.env.SUBSCRIPTION_PLUS_PRICE_PARAMETER_PATH,
  premium: process.env.SUBSCRIPTION_PREMIUM_PRICE_PARAMETER_PATH, portal: process.env.SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH };

// ── State reset per test ────────────────────────────────────────────────────────────────────────────────────────
let rows, ssm, stripe, audits;
const restoreEnv = {};
const setEnv = (name, value) => { if (!(name in restoreEnv)) restoreEnv[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; };
beforeEach(() => {
  for (const [name, value] of Object.entries(restoreEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; delete restoreEnv[name]; }
  rows = new Map(); audits = [];
  ssm = { [PATHS.key]: 'sk_test_double', [PATHS.plus]: PRICES.plus, [PATHS.premium]: PRICES.premium, [PATHS.portal]: 'bpc_testmediconnect' };
  stripe = { calls: [], subscriptions: [], customers: 0, keyInUse: null, keys: new Map(), listGate: null, pendingUpdate: null };
});
const key = (table, k) => `${table}|${k.patientId ?? k.doctorId}`;
const put = (table, item) => rows.set(key(table, item), structuredClone(item));
const adult = (id, extra = {}) => put(PATIENTS, { patientId: id, isIdentityVerified: true, dob: 'phi:kms:1990-06-15', ...extra });

mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args); });
mock.method(logger, 'safeLog', () => {});
mock.method(logger, 'safeError', () => {});
mock.method(kms, 'decryptPHI', async fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v).replace(/^phi:kms:/, '')])));
mock.method(aws, 'getSSMParameter', async path => ssm[path]);
mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
  const kind = command.constructor.name, input = command.input;
  if (kind === 'GetCommand') { const item = rows.get(key(input.TableName, input.Key)); return { Item: item && structuredClone(item) }; }
  if (kind === 'UpdateCommand' && input.TableName === SUBS) {
    const item = rows.get(key(SUBS, input.Key)); if (!item) throw new Error('missing row');
    item.cancelAtPeriodEnd = true; return {};
  }
  throw new Error(`Unexpected command ${kind} ${input.TableName}`);
} }));
mock.method(CognitoJwtVerifier, 'create', () => ({ verify: async token => {
  const match = /^test-token-([a-z0-9-]+?)(-doctor)?$/.exec(token);
  if (!match) throw new Error('test token rejected');
  return { sub: match[1], email: `${match[1]}@example.test`, 'cognito:groups': match[2] ? ['doctors'] : ['patients'] };
} }));
const stripeSubscription = (id, status, price, extra = {}) => ({ id, status, items: { data: [{ id: `si_${id}`, price: { id: price } }] },
  latest_invoice: { id: `in_${id}`, payment_intent: { id: `pi_${id}`, client_secret: `pi_${id}_secret_test` } }, pending_update: null, ...extra });
// The SDK's own error objects, built from the bodies Stripe sends: 409 idempotency_key_in_use while the first request with a
// key is still running, 400 idempotency_error when a finished key is reused with other parameters.
const keyInUse = () => Stripe.errors.StripeError.generate({ type: 'invalid_request_error', code: 'idempotency_key_in_use', statusCode: 409, message: 'test key in use' });
const keyReused = () => Stripe.errors.StripeError.generate({ type: 'idempotency_error', statusCode: 400, message: 'test key reused with other parameters' });
async function idempotent(name, params, options, make) {
  if (stripe.keyInUse === name) throw keyInUse();
  const id = options.idempotencyKey, seen = stripe.keys.get(id), body = JSON.stringify(params);
  if (seen?.running) throw keyInUse();
  if (seen) { if (seen.body !== body) throw keyReused(); return structuredClone(seen.result); }
  stripe.keys.set(id, { running: true });
  await new Promise(done => setImmediate(done));
  const result = make(); stripe.keys.set(id, { body, result: structuredClone(result) }); return result;
}
mock.method(Stripe.prototype, '_prepResources', function () {
  const record = (name, args) => { stripe.calls.push({ name, args: structuredClone(args) }); };
  this.customers = { create: async (params, options) => { record('customers.create', [params, options]); return idempotent('customers.create', params, options, () => ({ id: `cus_test_${++stripe.customers}` })); } };
  this.subscriptions = {
    list: async params => { record('subscriptions.list', [params]); const data = stripe.subscriptions.map(s => structuredClone(s)); await stripe.listGate?.(); return { data, has_more: false }; },
    create: async (params, options) => {
      record('subscriptions.create', [params, options]);
      return idempotent('subscriptions.create', params, options, () => {
        const created = stripeSubscription(`sub_new_${stripe.calls.length}`, 'incomplete', params.items[0].price);
        stripe.subscriptions.push(created); return structuredClone(created);
      });
    },
    cancel: async id => { record('subscriptions.cancel', [id]); const s = stripe.subscriptions.find(x => x.id === id); s.status = 'canceled'; return structuredClone(s); },
    retrieve: async id => { record('subscriptions.retrieve', [id]); return structuredClone(stripe.subscriptions.find(x => x.id === id)); },
    update: async (id, params) => {
      record('subscriptions.update', [id, params]);
      const s = structuredClone(stripe.subscriptions.find(x => x.id === id));
      return { ...s, pending_update: stripe.pendingUpdate };
    },
  };
  this.billingPortal = { sessions: { create: async params => { record('billingPortal.sessions.create', [params]); return { url: 'https://billing.example.test/session' }; } } };
});

const { app } = require('./dist/booking-service/src/index.js');
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
after(async () => { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); });
const base = `http://127.0.0.1:${server.address().port}`;
async function call(method, path, account, body) {
  const response = await fetch(`${base}/subscriptions${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-user-region': 'US', ...(account ? { authorization: `Bearer test-token-${account}` } : {}) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}
// The payment limiter allows 2 attempts per account per minute, so every scenario signs in as its own account.
let accounts = 0;
const fresh = (role = '') => `patient-${++accounts}${role}`;
const stripeCalls = name => stripe.calls.filter(c => c.name === name);
const createBody = { planId: 'premium', consentTermsVersion: '2026-12' };

test('every subscription route requires sign-in (401)', async () => {
  for (const [method, path] of [['GET', '/status'], ['POST', '/create'], ['POST', '/upgrade'], ['POST', '/cancel'], ['GET', '/portal'], ['POST', '/family/add'], ['POST', '/family/remove']]) {
    assert.equal((await call(method, path, undefined, {})).status, 401, `${method} ${path}`);
  }
  assert.equal(stripe.calls.length, 0);
});

test('a doctor may read status but cannot create, change, cancel or open the portal (403)', async () => {
  const doctor = fresh('-doctor');
  put(DOCTORS, { doctorId: doctor.replace(/-doctor$/, ''), isIdentityVerified: true, verificationStatus: 'APPROVED' });
  assert.deepEqual((await call('GET', '/status', doctor)).body, { planId: 'free', status: 'none', discountPercent: 0 });
  for (const [method, path, body] of [['POST', '/create', createBody], ['POST', '/upgrade', { newPlanId: 'plus' }], ['POST', '/cancel', {}], ['GET', '/portal']]) {
    const result = await call(method, path, doctor, body);
    assert.equal(result.status, 403, `${path}`); assert.equal(result.body.error, 'PATIENT_ONLY');
  }
  assert.equal(stripe.calls.length, 0);
});

test('create requires identity verification and an adult age from the stored encrypted date of birth', async () => {
  const unverified = fresh(); adult(unverified, { isIdentityVerified: false });
  assert.equal((await call('POST', '/create', unverified, createBody)).status, 403);
  const minor = fresh(); adult(minor, { dob: `phi:kms:${new Date().getUTCFullYear() - 16}-01-01` });
  assert.equal((await call('POST', '/create', minor, createBody)).body.error, 'MINIMUM_AGE_REQUIRED');
  const noDob = fresh(); adult(noDob, { dob: undefined });
  const unknown = await call('POST', '/create', noDob, createBody);
  assert.equal(unknown.status, 403); assert.equal(unknown.body.error, 'AGE_UNVERIFIED');
  const invalid = fresh(); adult(invalid);
  assert.equal((await call('POST', '/create', invalid, { planId: 'free', consentTermsVersion: '2026-12' })).status, 400, 'only paid plans');
  for (const erased of [{ erasureApproval: { decision: 'APPROVED' } }, { status: 'ERASED_WITH_RETENTION' }]) {
    const leaving = fresh(); adult(leaving, erased);
    assert.equal((await call('POST', '/create', leaving, createBody)).body.error, 'PATIENT_PROFILE_REQUIRED', 'an account being erased starts no subscription');
  }
  assert.equal(stripe.calls.length, 0, 'no provider call for a refused request');
});

test('create makes one incomplete subscription for the plan price with an idempotency key and writes nothing locally', async () => {
  const patient = fresh(); adult(patient);
  const result = await call('POST', '/create', patient, createBody);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.clientSecret, `pi_${result.body.subscriptionId}_secret_test`);
  const [[params, options]] = stripeCalls('subscriptions.create').map(c => c.args);
  assert.deepEqual(params.items, [{ price: PRICES.premium }]);
  assert.equal(params.payment_behavior, 'default_incomplete');
  assert.equal(params.metadata.patientId, patient); assert.equal(params.metadata.planId, 'premium');
  assert.match(options.idempotencyKey, new RegExp(`^subscription-create:${patient}:[0-9a-f]{64}$`));
  assert.equal(stripeCalls('customers.create')[0].args[1].idempotencyKey, `subscription-customer:${patient}`);
  assert.equal(rows.has(`${SUBS}|${patient}`), false, 'benefits and the row come only from the webhook');
  assert.ok(audits.some(([, , action]) => action === 'SUBSCRIPTION_INITIATED'));
});

test('create never makes a second subscription: active (409), incomplete same plan (reused), incomplete other plan (cancelled first)', async () => {
  const active = fresh(); adult(active); put(SUBS, { patientId: active, status: 'active', planId: 'plus', stripeCustomerId: 'cus_existing' });
  const exists = await call('POST', '/create', active, createBody);
  assert.equal(exists.status, 409); assert.equal(exists.body.error, 'SUBSCRIPTION_EXISTS');
  assert.equal(stripe.calls.length, 0);

  const lagging = fresh(); adult(lagging); // the webhook has not recorded the provider's active subscription yet
  stripe.subscriptions.push(stripeSubscription('sub_live', 'active', PRICES.plus));
  assert.equal((await call('POST', '/create', lagging, createBody)).status, 409);
  assert.equal(stripeCalls('subscriptions.create').length, 0);

  stripe.subscriptions = [stripeSubscription('sub_unpaid_same', 'incomplete', PRICES.premium)];
  const same = fresh(); adult(same);
  const reused = await call('POST', '/create', same, createBody);
  assert.equal(reused.status, 200); assert.equal(reused.body.reused, true); assert.equal(reused.body.subscriptionId, 'sub_unpaid_same');
  assert.equal(stripeCalls('subscriptions.create').length, 0);

  stripe.subscriptions = [stripeSubscription('sub_unpaid_plus', 'incomplete', PRICES.plus)];
  const other = fresh(); adult(other);
  assert.equal((await call('POST', '/create', other, createBody)).status, 201);
  assert.deepEqual(stripeCalls('subscriptions.cancel').map(c => c.args[0]), ['sub_unpaid_plus']);
  assert.equal(stripeCalls('subscriptions.create').length, 1);
});

test('a create that meets a running request with the same key, on either Stripe call, is told to wait (409)', async () => {
  for (const name of ['customers.create', 'subscriptions.create']) {
    const patient = fresh(); adult(patient);
    stripe.keyInUse = name;
    const result = await call('POST', '/create', patient, createBody);
    assert.equal(result.status, 409, `${name}: ${JSON.stringify(result.body)}`); assert.equal(result.body.error, 'SUBSCRIPTION_IN_PROGRESS');
  }
});

test('Plus and Premium requested at the same moment make one incomplete subscription, never two', async () => {
  const patient = fresh(); adult(patient);
  put(SUBS, { patientId: patient, status: 'cancelled', planId: 'plus', stripeCustomerId: 'cus_existing' });
  // Both requests read the same provider state before either creates.
  let waiting = 0, open; const both = new Promise(done => { open = done; });
  stripe.listGate = () => { if (++waiting === 2) open(); return both; };
  const results = await Promise.all(['plus', 'premium'].map(planId => call('POST', '/create', patient, { ...createBody, planId })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409], JSON.stringify(results.map(r => r.body)));
  assert.equal(results.find(r => r.status === 409).body.error, 'SUBSCRIPTION_IN_PROGRESS');
  assert.equal(stripe.subscriptions.length, 1);
});

test('a declined first payment can be tried again at once: the unpaid subscription is reused, also for a row marked past due before the fix', async () => {
  for (const status of ['incomplete', 'past_due']) {
    const patient = fresh(); adult(patient);
    put(SUBS, { patientId: patient, status, benefitsPendingInvoice: true, planId: 'premium', stripeCustomerId: 'cus_existing', stripeSubscriptionId: 'sub_declined' });
    stripe.subscriptions = [stripeSubscription('sub_declined', 'incomplete', PRICES.premium)];
    const result = await call('POST', '/create', patient, createBody);
    assert.equal(result.status, 200, `${status}: ${JSON.stringify(result.body)}`); assert.equal(result.body.reused, true);
    assert.equal(result.body.clientSecret, 'pi_sub_declined_secret_test');
  }
  const lapsed = fresh(); adult(lapsed); put(SUBS, { patientId: lapsed, status: 'past_due', planId: 'premium', stripeCustomerId: 'cus_existing' });
  assert.equal((await call('POST', '/create', lapsed, createBody)).status, 409, 'a paid subscription that lapsed still exists');
});

test('with several price ids configured, the first is used for a new subscription and an unpaid one on an older price is replaced', async () => {
  ssm[PATHS.premium] = `price_newpremium, ${PRICES.premium}`;
  stripe.subscriptions = [stripeSubscription('sub_unpaid_old', 'incomplete', PRICES.premium)];
  const patient = fresh(); adult(patient);
  assert.equal((await call('POST', '/create', patient, createBody)).status, 201);
  assert.deepEqual(stripeCalls('subscriptions.create')[0].args[0].items, [{ price: 'price_newpremium' }]);
  assert.deepEqual(stripeCalls('subscriptions.cancel').map(c => c.args[0]), ['sub_unpaid_old']);
});

test('a non-test Stripe key is refused (503) unless live mode is explicitly allowed', async () => {
  ssm[PATHS.key] = 'sk_live_double';
  const patient = fresh(); adult(patient);
  const refused = await call('POST', '/create', patient, createBody);
  assert.equal(refused.status, 503); assert.equal(refused.body.error, 'SUBSCRIPTIONS_UNAVAILABLE');
  assert.equal(stripe.calls.length, 0, 'no provider call with a live key');
  setEnv('STRIPE_LIVE_MODE_ALLOWED', 'false');
  assert.equal((await call('POST', '/create', patient, createBody)).status, 503);
  setEnv('STRIPE_LIVE_MODE_ALLOWED', 'true');
  const allowed = fresh(); adult(allowed);
  assert.equal((await call('POST', '/create', allowed, createBody)).status, 201, 'explicit owner setting');
});

test('missing subscription configuration is 503, never a guess', async () => {
  for (const [label, change] of [['provider key', () => { delete ssm[PATHS.key]; }], ['plan price', () => { delete ssm[PATHS.premium]; }],
    ['price ids that are not prices', () => { ssm[PATHS.plus] = 'sk_test_double'; ssm[PATHS.premium] = 'sk_test_double'; }]]) {
    ssm = { [PATHS.key]: 'sk_test_double', [PATHS.plus]: PRICES.plus, [PATHS.premium]: PRICES.premium, [PATHS.portal]: 'bpc_testmediconnect' };
    change();
    const patient = fresh(); adult(patient);
    const result = await call('POST', '/create', patient, createBody);
    assert.equal(result.status, 503, label); assert.equal(result.body.error, 'SUBSCRIPTIONS_UNAVAILABLE', label);
  }
});

test('upgrade requests a payment-gated plan change and grants nothing locally', async () => {
  const patient = fresh(); adult(patient);
  const row = { patientId: patient, status: 'active', planId: 'plus', discountPercent: 20, freeGpVisitsRemaining: 0, stripeSubscriptionId: 'sub_plus', stripeCustomerId: 'cus_test' };
  put(SUBS, row);
  stripe.subscriptions = [stripeSubscription('sub_plus', 'active', PRICES.plus)];
  stripe.pendingUpdate = { expires_at: 1 };
  const result = await call('POST', '/upgrade', patient, { newPlanId: 'premium' });
  assert.equal(result.status, 202, JSON.stringify(result.body));
  assert.equal(result.body.status, 'payment_required'); assert.equal(result.body.planId, 'plus'); assert.equal(result.body.requestedPlanId, 'premium');
  assert.equal(result.body.clientSecret, 'pi_sub_plus_secret_test');
  const [[id, params]] = stripeCalls('subscriptions.update').map(c => c.args);
  assert.equal(id, 'sub_plus');
  assert.deepEqual(params.items, [{ id: 'si_sub_plus', price: PRICES.premium }]);
  assert.equal(params.payment_behavior, 'pending_if_incomplete'); assert.equal(params.proration_behavior, 'always_invoice');
  assert.equal(params.metadata, undefined, 'the plan is derived from the price by the webhook');
  assert.deepEqual(rows.get(`${SUBS}|${patient}`), row, 'no plan or discount before payment');
});

test('the same plan change again gets its open payment back, nothing is charged anew; another change must wait', async () => {
  for (const [asked, expected] of [[PRICES.premium, 202], ['price_other', 409]]) {
    const patient = fresh(); adult(patient);
    put(SUBS, { patientId: patient, status: 'active', planId: 'plus', stripeSubscriptionId: 'sub_open' });
    stripe.subscriptions = [stripeSubscription('sub_open', 'active', PRICES.plus, { pending_update: { expires_at: 1, subscription_items: [{ id: 'si_sub_open', price: { id: asked } }] } })];
    const result = await call('POST', '/upgrade', patient, { newPlanId: 'premium' });
    assert.equal(result.status, expected, JSON.stringify(result.body));
    assert.deepEqual([result.body.status, result.body.clientSecret], expected === 202 ? ['payment_required', 'pi_sub_open_secret_test'] : [undefined, undefined]);
    assert.equal(stripeCalls('subscriptions.update').length, 0);
  }
});

test('upgrade refusals: none (404), not active or frozen or pending (409), same plan (400)', async () => {
  const none = fresh(); adult(none);
  assert.equal((await call('POST', '/upgrade', none, { newPlanId: 'premium' })).status, 404);
  for (const [label, rowChanges, provider, expected] of [
    ['unpaid', { status: 'incomplete', benefitsPendingInvoice: true }, null, 409],
    ['past due', { status: 'past_due' }, null, 409],
    ['frozen', { disputeFrozen: true }, null, 409],
    ['same plan', { planId: 'premium' }, null, 400],
    ['pending change', {}, { pending_update: { expires_at: 1 } }, 409],
    ['provider not active', {}, { status: 'past_due' }, 409],
  ]) {
    const patient = fresh(); adult(patient);
    put(SUBS, { patientId: patient, status: 'active', planId: 'plus', stripeSubscriptionId: `sub_${label.replace(/ /g, '_')}`, ...rowChanges });
    stripe.subscriptions = [stripeSubscription(`sub_${label.replace(/ /g, '_')}`, 'active', PRICES.plus, provider ?? {})];
    const result = await call('POST', '/upgrade', patient, { newPlanId: 'premium' });
    assert.equal(result.status, expected, `${label}: ${JSON.stringify(result.body)}`);
  }
  assert.equal(stripeCalls('subscriptions.update').length, 0);
});

test('the portal opens only with the MediConnect configuration and returns to /subscription', async () => {
  const patient = fresh(); adult(patient);
  put(SUBS, { patientId: patient, status: 'active', planId: 'plus', stripeCustomerId: 'cus_portal', stripeSubscriptionId: 'sub_portal' });
  const opened = await call('GET', '/portal', patient);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const [[params]] = stripeCalls('billingPortal.sessions.create').map(c => c.args);
  assert.deepEqual(params, { customer: 'cus_portal', configuration: 'bpc_testmediconnect', return_url: `${process.env.FRONTEND_URL}/subscription` });

  for (const [label, change] of [['setting unset', () => setEnv('SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH', undefined)],
    ['setting empty', () => setEnv('SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH', ' ')],
    ['parameter missing', () => { delete ssm[PATHS.portal]; }], ['not a portal configuration id', () => { ssm[PATHS.portal] = 'default'; }]]) {
    ssm[PATHS.portal] = 'bpc_testmediconnect'; change();
    const before = stripeCalls('billingPortal.sessions.create').length;
    const result = await call('GET', '/portal', patient);
    assert.equal(result.status, 503, label); assert.equal(result.body.error, 'SUBSCRIPTIONS_UNAVAILABLE', label);
    assert.equal(stripeCalls('billingPortal.sessions.create').length, before, `${label}: never the default configuration`);
    setEnv('SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH', PATHS.portal);
  }
  ssm[PATHS.portal] = 'bpc_testmediconnect';
  const noCustomer = fresh(); adult(noCustomer);
  assert.equal((await call('GET', '/portal', noCustomer)).status, 404);
});

test('family sharing routes answer 501 until consent exists', async () => {
  const patient = fresh(); adult(patient);
  for (const path of ['/family/add', '/family/remove']) {
    const result = await call('POST', path, patient, { memberId: '00000000-0000-4000-8000-000000000000', relationship: 'child' });
    assert.equal(result.status, 501, path); assert.equal(result.body.error, 'FAMILY_SHARING_UNAVAILABLE');
  }
});

test('status reads the stored subscription; cancel sets cancel-at-period-end', async () => {
  const patient = fresh(); adult(patient);
  put(SUBS, { patientId: patient, status: 'active', planId: 'premium', discountPercent: 30, freeGpVisitsRemaining: 1, stripeSubscriptionId: 'sub_status', cycleEnd: '2027-01-01T00:00:00.000Z' });
  const status = await call('GET', '/status', patient);
  assert.equal(status.status, 200); assert.equal(status.body.planId, 'premium'); assert.equal(status.body.freeGpVisitsRemaining, 1);
  stripe.subscriptions = [stripeSubscription('sub_status', 'active', PRICES.premium)];
  const cancelled = await call('POST', '/cancel', patient, { reason: 'Synthetic private health detail' });
  assert.equal(cancelled.status, 200); assert.equal(cancelled.body.accessUntil, '2027-01-01T00:00:00.000Z');
  assert.equal(rows.get(`${SUBS}|${patient}`).cancelAtPeriodEnd, true);
  assert.doesNotMatch(JSON.stringify([stripe.calls, audits]), /private health detail/, 'free text stays out of Stripe and the audit log');
  assert.ok(audits.some(([, , action]) => action === 'SUBSCRIPTION_CANCEL_REQUESTED'));
  const none = fresh(); adult(none);
  assert.equal((await call('POST', '/cancel', none, {})).status, 404);
});
