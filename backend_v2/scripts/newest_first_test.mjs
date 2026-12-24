// D-50, 2026-12-23: the consent table is sorted by a random id, and the first row counted as the latest. A consent just
// given could not be withdrawn, and a withdrawn one could still count. The stand-in returns rows the way the table does:
// in the order of its key, in pages, never in the order of time.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
const PAGE = 2;

/** A table with one partition, sorted by `sortKey` (undefined: an index without a sort key, any order). */
function table(rows, sortKey) {
  const sorted = () => [...rows].sort((a, b) => (a[sortKey] < b[sortKey] ? -1 : 1));
  return ({ ScanIndexForward = true, Limit = PAGE, ExclusiveStartKey }) => {
    const all = sorted(); if (!ScanIndexForward) all.reverse();
    const start = ExclusiveStartKey?.at ?? 0, end = start + Math.min(Limit, PAGE);
    return { Items: structuredClone(all.slice(start, end)), LastEvaluatedKey: end < all.length ? { at: end } : undefined };
  };
}
function call(handler, request) {
  return new Promise((resolve, reject) => {
    const answer = { status: 200 }, res = { status(code) { answer.status = code; return this; }, json(body) { resolve({ ...answer, body }); return this; } };
    handler({ headers: { 'x-user-region': 'US' }, body: {}, query: {}, ...request }, res, reject);
  });
}

test('only the latest record of a consent counts, whatever its random id', async () => {
  const from = createRequire(new URL('../patient-service/package.json', import.meta.url));
  const aws = from('./dist/shared/aws-config.js'), consent = from('./dist/patient-service/src/modules/gdpr/consent.controller.js');
  mock.method(from('./dist/shared/audit.js'), 'writeAuditLog', async () => {}); mock.method(from('./dist/shared/event-bus.js'), 'publishEvent', async () => {});
  const req = { user: { id: 'test-patient', region: 'US' } }, times = ['2026-12-01T10:00:00.000Z', '2026-12-02T10:00:00.000Z', '2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.000Z'];
  const history = [['granted', 0], ['withdrawn', 1], ['granted', 2], ['withdrawn', 3]];
  try {
    // Every order of the random ids, for a history that ends as given (3 records) and one that ends as withdrawn (4, the last two in one moment).
    const orders = size => size === 1 ? [[0]] : orders(size - 1).flatMap(order => Array.from({ length: size }, (_, at) => [...order.slice(0, at), size - 1, ...order.slice(at)]));
    for (const size of [1, 2, 3, 4]) for (const order of orders(size)) {
      const rows = history.slice(0, size).map(([status, at], i) => ({ patientId: 'test-patient', consentId: `id-${order[i]}`, consentType: 'x', policyVersion: '1', status, timestamp: times[at] }));
      const read = table(rows, 'consentId'), given = size % 2 === 1;
      mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
        if (command.constructor.name === 'QueryCommand') { assert.equal(command.input.ConsistentRead, true); return read(command.input); }
        if (command.constructor.name === 'PutCommand') { rows.push(command.input.Item); return {}; }
        return { Item: { patientId: 'test-patient', status: 'ACTIVE' } };
      } }));
      const { body } = await call(consent.getConsent, req);
      assert.deepEqual([body.activeConsents.length, body.history.length, body.history[0].status], [given ? 1 : 0, size, given ? 'granted' : 'withdrawn'], `${size}: ${order}`);
      assert.equal((await call(consent.withdrawConsent, req)).status, given ? 200 : 404, `withdraw ${size}: ${order}`);
      assert.equal((await call(consent.getConsent, req)).body.activeConsents.length, 0, `after withdrawing ${size}: ${order}`);
    }
  } finally { mock.restoreAll(); }
});

test("a person's shifts: the newest fifty of all of them", async () => {
  const from = createRequire(new URL('../staff-service/package.json', import.meta.url));
  const rows = Array.from({ length: 61 }, (_, i) => ({ shiftId: String((i * 37) % 61).padStart(2, '0'), staffId: 'test-staff', createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() })), read = table(rows, 'shiftId');
  mock.method(from('./dist/shared/aws-config.js'), 'getRegionalClient', () => ({ send: async ({ input }) => read(input) }));
  try {
    const { body } = await call(from('./dist/staff-service/src/controllers/staff.controller.js').getShifts, { user: { id: 'test-admin', isAdmin: true, region: 'US' }, query: { staffId: 'test-staff' } });
    assert.deepEqual(body.shifts.map(row => row.createdAt), rows.map(row => row.createdAt).reverse().slice(0, 50));
  } finally { mock.restoreAll(); }
});

for (const [what, service, load, sortKey, date, size] of [
  ['processed HL7 messages', 'patient', from => from('./dist/patient-service/src/modules/clinical/hl7.controller.js').getHL7Messages, 'messageId', 'receivedAt', 50],
  ['payouts', 'booking', from => from('./dist/booking-service/src/controllers/payout.controller.js').getPayoutHistory, 'payoutId', 'periodEnd', 100],
]) test(`${what}: the newest ${size} of all of them`, async () => {
  const from = createRequire(new URL(`../${service}-service/package.json`, import.meta.url));
  const rows = Array.from({ length: 113 }, (_, i) => ({ [sortKey]: String((i * 37) % 113).padStart(3, '0'), [date]: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() })), read = table(rows, sortKey);
  mock.method(from('./dist/shared/aws-config.js'), 'getRegionalClient', () => ({ send: async ({ input }) => read(input) }));
  try {
    const { body } = await call(load(from), { user: { id: 'test-admin', isAdmin: true, region: 'US' } });
    assert.deepEqual((body.messages ?? body.payouts).map(row => row[date]), rows.map(row => row[date]).reverse().slice(0, size));
  } finally { mock.restoreAll(); }
});

test('payouts with and without a creation time are sorted together', async () => {
  const from = createRequire(new URL('../booking-service/package.json', import.meta.url));
  const read = table([{ payoutId: 'a', periodEnd: '2026-11-30' }, { payoutId: 'b', periodEnd: '2026-12-10', createdAt: '2026-12-12T08:00:00.000Z' }, { payoutId: 'c', periodEnd: '2026-12-11' }], 'payoutId');
  mock.method(from('./dist/shared/aws-config.js'), 'getRegionalClient', () => ({ send: async ({ input }) => read(input) }));
  try {
    const { body } = await call(from('./dist/booking-service/src/controllers/payout.controller.js').getPayoutHistory, { user: { id: 'test-admin', isAdmin: true, region: 'US' } });
    assert.deepEqual(body.payouts.map(row => row.payoutId), ['b', 'c', 'a']);
  } finally { mock.restoreAll(); }
});
