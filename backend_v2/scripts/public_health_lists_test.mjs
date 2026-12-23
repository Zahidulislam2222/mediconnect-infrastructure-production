// Lab and case report lists (GET /public-health/elr and /ecr). Found 2026-12-23: a Limit is applied before the filter, so a
// clinician's reports past the first 50 rows of the table were never listed. The table answers in small pages here.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1]) ? `test-${match[1].toLowerCase()}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';

const PAGE = 25;
const report = (n, authorId, patientId = 'other-patient') => ({ reportId: `r-${n}`, authorId, patientId, reportDate: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString() });

for (const [service, path, list] of [['doctor', 'modules/clinical/elr.controller.js', 'listELRs'], ['patient', 'modules/clinical/ecr.controller.js', 'listECRs']]) {
  test(`${list}: every page is read, only the caller's own reports are listed, the newest 50 first`, async () => {
    const require = createRequire(new URL(`../${service}-service/package.json`, import.meta.url));
    const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js');
    let rows = [], scans = 0;
    mock.method(audit, 'writeAuditLog', async () => {});
    mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
      scans++;
      const values = input.ExpressionAttributeValues ?? {}, at = input.ExclusiveStartKey?.at ?? 0, size = Math.min(input.Limit ?? PAGE, PAGE);
      const own = row => !values[':uid'] || row.authorId === values[':uid'] || row.patientId === values[':uid'];
      assert.equal(/:uid/.test(input.FilterExpression ?? ''), ':uid' in values);
      return { Items: rows.slice(at, at + size).filter(row => own(row) && (!values[':pid'] || row.patientId === values[':pid'])), LastEvaluatedKey: at + size < rows.length ? { at: at + size } : undefined };
    } }));
    const controller = require(`./dist/${service}-service/src/${path}`);
    const ask = async (user, query = {}) => {
      const answer = { status: 200 }, res = { status(code) { answer.status = code; return this; }, json(body) { answer.body = body; return this; } };
      scans = 0; await controller[list]({ user: { region: 'US', ...user }, query, headers: { 'x-user-region': 'US' } }, res);
      assert.equal(answer.status, 200, JSON.stringify(answer.body)); return answer.body.reports.map(({ reportId }) => reportId);
    };
    try {
      rows = [...Array.from({ length: 120 }, (_, n) => report(n, 'someone-else')), report(500, 'the-doctor'), report(400, 'someone-else', 'the-patient')];
      assert.deepEqual(await ask({ id: 'the-doctor', isDoctor: true }), ['r-500'], 'behind 120 reports of others'); assert.ok(scans > 1);
      assert.deepEqual(await ask({ id: 'the-patient' }), ['r-400']);
      assert.deepEqual(await ask({ id: 'nobody' }), []);
      rows = Array.from({ length: 80 }, (_, n) => report(n, 'the-doctor'));
      const newest = await ask({ id: 'the-doctor', isDoctor: true });
      assert.deepEqual([newest.length, newest[0], newest.at(-1)], [50, 'r-79', 'r-30']);
    } finally { mock.restoreAll(); }
  });
}

test('filing a case report finds the patient by the key of the live table', async () => {
  const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
  const aws = require('./dist/shared/aws-config.js'); mock.method(require('./dist/shared/audit.js'), 'writeAuditLog', async () => {});
  const { createECR, getReportableConditions } = require('./dist/patient-service/src/modules/clinical/ecr.controller.js'), saved = [];
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input }) => {
    if (input.Item) { saved.push(input.Item); return {}; }
    assert.deepEqual(Object.keys(input.Key), ['patientId']); return { Item: { patientId: 'the-patient' } };
  } }));
  const answer = {}, res = { set() { return this; }, status(code) { answer.status = code; return this; }, json(body) { answer.body = body; return this; } };
  try {
    await getReportableConditions({ user: { region: 'US' }, query: {}, headers: {} }, res);
    const conditionCode = JSON.stringify(answer.body).match(/"code":"([^"]+)"/)[1];
    await createECR({ user: { id: 'the-doctor', region: 'US', isDoctor: true }, body: { patientId: 'the-patient', conditionCode }, query: {}, headers: { 'x-user-region': 'US' } }, res);
    assert.equal(answer.status, 201, JSON.stringify(answer.body)); assert.equal(saved[0].patientId, 'the-patient');
  } finally { mock.restoreAll(); }
});
