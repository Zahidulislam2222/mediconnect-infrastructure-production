import '../fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../verify_booking_startup_settings.mjs', import.meta.url));
const valid = {
  TABLE_PATIENTS: 'test-patients',
  TABLE_TRANSACTIONS: 'test-transactions',
  TABLE_SUBSCRIPTIONS: 'test-subscriptions',
  TABLE_WEBHOOK_EVENTS: 'test-webhook-events',
  WEBHOOK_CLAIM_TTL_SECONDS: '300',
  WEBHOOK_EVENT_RETENTION_SECONDS: '2592000',
  BILLING_STRIPE_PARAMETER_PATH: '/test/keys',
  WEBHOOK_STRIPE_PARAMETER_PATH: '/test/webhook',
  STRIPE_API_VERSION: '2023-10-16',
  STRIPE_API_HOST: 'api.example.test',
  STRIPE_REQUEST_TIMEOUT_MS: '80000',
  STRIPE_MAX_NETWORK_RETRIES: '0',
  CANCELLATION_CLAIM_TTL_SECONDS: '137',
  CANCELLATION_REFUND_MAX_PAGES: '7',
  BOOKING_RATE_LIMIT_PER_MINUTE: '30',
  BOOKING_CREATE_RATE_LIMIT_PER_MINUTE: '5',
  BOOKING_PAYMENT_RATE_LIMIT_PER_MINUTE: '2',
  SUBSCRIPTION_STRIPE_PARAMETER_PATH: '/test/subscription-key',
  SUBSCRIPTION_PLUS_PRICE_PARAMETER_PATH: '/test/plus-price',
  SUBSCRIPTION_PREMIUM_PRICE_PARAMETER_PATH: '/test/premium-price',
  SUBSCRIPTION_PORTAL_CONFIGURATION_PARAMETER_PATH: '/test/portal-configuration',
  FRONTEND_URL: 'https://app.example.test',
};
const run = overrides => spawnSync(process.execPath, [cli], {
  env: { ...process.env, ...valid, ...overrides }, encoding: 'utf8',
});

test('preflight accepts configured resources without printing their values', () => {
  const result = run({});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /verified/i);
  for (const value of ['test-patients', 'test-transactions']) assert.ok(!result.stdout.includes(value));
});

test('preflight fails closed when a required resource is absent', () => {
  const result = run({ TABLE_PATIENTS: '' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid booking startup configuration/i);
  assert.ok(!result.stderr.includes('test-transactions'));
});

test('preflight fails closed without the subscriptions table or a booking limit (no silent full price, no unlimited card attempts)', () => {
  for (const name of ['TABLE_SUBSCRIPTIONS', 'BOOKING_CREATE_RATE_LIMIT_PER_MINUTE', 'BOOKING_PAYMENT_RATE_LIMIT_PER_MINUTE']) {
    for (const value of ['', name.startsWith('TABLE_') ? 'test/table' : '0']) assert.equal(run({ [name]: value }).status, 1, `${name}=${value}`);
  }
});

test('preflight refuses malformed resources and policy bounds without reflecting values', () => {
  for (const overrides of [{ TABLE_TRANSACTIONS: 'test/table' }, { CANCELLATION_REFUND_MAX_PAGES: '0' }]) {
    const result = run(overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid booking startup configuration/i);
    assert.ok(!result.stderr.includes('test/table'));
  }
});

test('preflight rejects whitespace, reserved markers and invalid table lengths before rendering', () => {
  for (const name of Object.keys(valid)) {
    for (const value of [` ${valid[name]}`, `${valid[name]}\n`, '__TABLE_TRANSACTIONS__']) {
      const result = run({ [name]: value });
      assert.equal(result.status, 1, `${name}: unsafe rendering value passed`);
    }
  }
  for (const value of ['a', 'a'.repeat(256)]) {
    assert.equal(run({ TABLE_PATIENTS: value }).status, 1);
  }
});

test('preflight accepts DynamoDB table-name length boundaries', () => {
  for (const value of ['abc', 'a'.repeat(255)]) {
    assert.equal(run({ TABLE_PATIENTS: value }).status, 0);
  }
});

test('preflight refuses a Stripe API version other than the one the handlers are written for (T8-37)', () => {
  // 2025-03-31 changed invoice/subscription shapes; any other date, even a well-formed one, must stop the release.
  for (const version of ['2025-03-31.basil', '2024-06-20', '2023-10-15']) {
    const result = run({ STRIPE_API_VERSION: version });
    assert.equal(result.status, 1, `${version} accepted`);
    assert.match(result.stderr, /invalid booking startup configuration/i);
  }
});
