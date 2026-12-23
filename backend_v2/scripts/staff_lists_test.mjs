// Found 2026-12-23: "my tasks" asked for an index the live table does not have, so the staff dashboard never showed a task; and
// a filtered list looked only at the first 100 rows of the table. Real handlers; the table answers in small pages.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../staff-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js'), staff = require('./dist/staff-service/src/controllers/staff.controller.js');
const PAGE = 40, row = (n, more = {}) => ({ taskId: `t-${n}`, shiftId: `t-${n}`, createdAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(), assignedTo: 'someone', status: 'Pending', department: 'ER', ...more });

test('tasks and shifts: every page is read, then filtered, newest first', async () => {
  const rows = [...Array.from({ length: 150 }, (_, n) => row(n)), row(500, { assignedTo: 'me' }), row(400, { assignedTo: 'me', status: 'Done', department: 'ICU' })];
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input, constructor: { name } }) => {
    assert.equal(name, 'ScanCommand'); assert.equal(input.IndexName, undefined); assert.equal(input.Limit, undefined);
    const at = input.ExclusiveStartKey?.at ?? 0;
    const wanted = (input.FilterExpression?.split(' AND ') ?? []).map(part => { const [field, value] = part.split(' = '); return [input.ExpressionAttributeNames[field], input.ExpressionAttributeValues[value]]; });
    return { Items: rows.slice(at, at + PAGE).filter(item => wanted.every(([field, value]) => item[field] === value)), LastEvaluatedKey: at + PAGE < rows.length ? { at: at + PAGE } : undefined };
  } }));
  const ask = (handler, query) => new Promise((resolve, reject) => { const res = { json: body => resolve(Object.values(body)[0].map(item => item.taskId)) }; staff[handler]({ user: { id: 'me', region: 'US' }, query, headers: { 'x-user-region': 'US' } }, res, reject); });
  try {
    assert.deepEqual(await ask('getTasks', { assignedTo: 'me' }), ['t-500', 't-400']);
    assert.deepEqual(await ask('getTasks', { assignedTo: 'me', status: 'Done' }), ['t-400']);
    assert.deepEqual(await ask('getShifts', { department: 'ICU' }), ['t-400']);
    const all = await ask('getTasks', {}); assert.deepEqual([all.length, all[0]], [100, 't-500']);
  } finally { mock.restoreAll(); }
});
