// GET /appointments. Review of cb82992: the index has no sort key, so one page of 50 was an arbitrary part of the visits, and a
// visit of today could be missing from it. The table answers in small unsorted pages here.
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
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js');
const { getAppointments } = require('./dist/booking-service/src/controllers/booking.controller.js');

const HOUR = 3600_000, now = Date.now();
const visit = (n, hours) => ({ appointmentId: `v-${String(n).padStart(3, '0')}`, patientId: 'test-patient', doctorId: 'test-doctor', status: 'CONFIRMED', timeSlot: new Date(now + hours * HOUR).toISOString() });
const shuffled = rows => rows.map((row, n) => [(n * 37) % 101, row]).sort((a, b) => a[0] - b[0]).map(([, row]) => row);
function visits(rows) {
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
    assert.match(input.IndexName, /^(Patient|Doctor)Index$/);
    const at = input.ExclusiveStartKey?.at ?? 0, size = Math.min(input.Limit ?? 20, 20);
    return { Items: structuredClone(rows.slice(at, at + size)), LastEvaluatedKey: at + size < rows.length ? { at: at + size } : undefined };
  } }));
  const invoke = controllerHttpHarness();
  return (query, user) => invoke(getAppointments, { query, user: { region: 'US', ...user } });
}
const patient = [{ patientId: 'test-patient' }, { sub: 'test-patient' }], doctor = [{ doctorId: 'test-doctor' }, { sub: 'test-doctor', isDoctor: true }];
const ids = answer => answer.body.existingBookings.map(row => row.appointmentId);

for (const [who, [query, user]] of [['patient', patient], ['doctor', doctor]]) test(`${who}: everything from yesterday on comes first, then the past page by page, nothing twice or missing`, async () => {
  try {
    // 70 visits ahead (more than one page of the table and of the old answer), one today that has begun, 120 past ones.
    const ahead = Array.from({ length: 70 }, (_, n) => visit(n, 24 * (70 - n))), today = visit(70, -2), past = Array.from({ length: 120 }, (_, n) => visit(71 + n, -25 - n));
    const all = [...ahead, today, ...past], read = visits(shuffled(all)), seen = [];
    const first = await read(query, user);
    assert.deepEqual(ids(first), all.slice(0, 121).map(row => row.appointmentId));
    for (let answer = first; ; answer = await read({ ...query, startKey: JSON.stringify(answer.body.lastEvaluatedKey) }, user)) {
      assert.equal(answer.status, 200); seen.push(...ids(answer)); if (!answer.body.lastEvaluatedKey) break;
    }
    assert.deepEqual(seen, all.map(row => row.appointmentId));
  } finally { mock.restoreAll(); }
});

test('visits at the same time are not lost between two pages; a page mark that is not ours asks to reload', async () => {
  try {
    const same = Array.from({ length: 80 }, (_, n) => ({ ...visit(n, 0), timeSlot: '2026-01-01T10:00:00.000Z' })), read = visits(shuffled(same));
    const first = await read(...patient), second = await read({ ...patient[0], startKey: encodeURIComponent(JSON.stringify(first.body.lastEvaluatedKey)) }, patient[1]);
    assert.deepEqual([...ids(first), ...ids(second)], same.map(row => row.appointmentId)); assert.equal(second.body.lastEvaluatedKey, undefined);
    for (const startKey of ['nonsense', '%', JSON.stringify({ appointmentId: 'v-001', patientId: 'test-patient' })]) {
      const answer = await read({ ...patient[0], startKey }, patient[1]); assert.deepEqual([answer.status, answer.body.code], [400, 'INVALID_CURSOR'], startKey);
    }
  } finally { mock.restoreAll(); }
});
