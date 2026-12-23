// GET /billing. Found 2026-12-23 with a patient of 63 entries: one arbitrary page of 50 was read, so open bills were missing from
// the balance and the pharmacy page could not tell which bill to pay. The table answers in small unsorted pages here.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { controllerHttpHarness } from './helpers/controller-http.mjs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js');
const { getPatientBilling } = require('./dist/booking-service/src/controllers/billing.controller.js');

const row = (n, extra = {}) => ({ billId: `b-${n}`, patientId: 'test-patient', amount: 12.5, status: 'PAID', createdAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(), ...extra });
const shuffled = rows => rows.map((value, n) => [(n * 37) % 101, value]).sort((a, b) => a[0] - b[0]).map(([, value]) => value);
function billing(rows) {
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
    assert.equal(input.ExpressionAttributeValues[':pid'], 'test-patient');
    const at = input.ExclusiveStartKey?.at ?? 0, size = Math.min(input.Limit ?? 20, 20);
    return { Items: rows.slice(at, at + size), LastEvaluatedKey: at + size < rows.length ? { at: at + size } : undefined };
  } }));
  const invoke = controllerHttpHarness();
  return (query = {}, sub = 'test-patient') => invoke(getPatientBilling, { query: { patientId: 'test-patient', ...query }, user: { sub, region: 'US' } });
}
const ids = result => result.body.transactions.map(({ billId }) => billId);

test('the balance covers every row and equals what may be paid; the newest entries come first, page by page', async () => {
  try {
    const rows = Array.from({ length: 63 }, (_, n) => row(n));
    Object.assign(rows[0], { status: 'PENDING' }); Object.assign(rows[1], { status: 'DUE', amount: 0.1 }); Object.assign(rows[2], { status: 'FAILED', amount: 0.2 });
    Object.assign(rows[3], { status: 'PROCESSING' }); Object.assign(rows[4], { status: 'FAILED', reviewReason: 'CHECK' }); Object.assign(rows[5], { status: 'PENDING', amount: -50, type: 'REFUND' });
    const ask = billing(shuffled(rows)), first = await ask();
    assert.equal(first.status, 200); assert.equal(first.body.outstandingBalance, 12.8);
    assert.deepEqual(ids(first), Array.from({ length: 50 }, (_, n) => `b-${62 - n}`));
    // Each client returns the cursor as JSON; the website encodes it once more.
    for (const startKey of [JSON.stringify(first.body.lastEvaluatedKey), encodeURIComponent(JSON.stringify(first.body.lastEvaluatedKey))]) {
      const second = await ask({ startKey });
      assert.deepEqual(ids(second), Array.from({ length: 13 }, (_, n) => `b-${12 - n}`)); assert.equal(second.body.lastEvaluatedKey, undefined); assert.equal(second.body.outstandingBalance, 12.8);
    }
  } finally { mock.restoreAll(); }
});
test('the bills of one prescription are found wherever they are stored, all of them', async () => {
  try {
    const ask = billing([...Array.from({ length: 90 }, (_, n) => row(n + 10)), row(1, { referenceId: 'rx-1', status: 'PENDING' }), row(2, { referenceId: 'rx-1' })]);
    const found = await ask({ referenceId: 'rx-1' });
    assert.deepEqual(ids(found), ['b-2', 'b-1']); assert.equal(found.body.lastEvaluatedKey, undefined);
    assert.deepEqual(ids(await ask({ referenceId: 'rx-none' })), []);
  } finally { mock.restoreAll(); }
});
test('a page that cannot be found is refused, not answered with the first one; another person sees nothing', async () => {
  try {
    const ask = billing([row(1)]);
    for (const startKey of ['not json', '{"billId":"gone"}', '{}', 'null']) assert.deepEqual([(await ask({ startKey })).status, startKey], [400, startKey]);
    const other = await ask({}, 'other-patient'); assert.equal(other.status, 403); assert.equal(other.body.transactions, undefined);
  } finally { mock.restoreAll(); }
});
