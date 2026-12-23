// GET /relationships: the patient and an approved doctor who treats them see the care network; a refusal is audited.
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
const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js');
const controller = Object.values(require('./dist/doctor-service/src/modules/clinical/relationship.controller.js')).find(value => typeof value === 'function');

test('care network: patient and treating doctor only, and every refusal is audited', async () => {
  const audits = [], status = { good: 'APPROVED', other: 'APPROVED', held: 'SUSPENDED' };
  mock.method(audit, 'writeAuditLog', async (actor, subject, action) => { audits.push(`${actor}>${subject}:${action}`); });
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input, constructor: { name } }) => {
    if (name === 'QueryCommand') return { Items: [{ PK: 'PATIENT#p', SK: 'DOCTOR#good', relationship: 'isTreatedBy' }] };
    const { doctorId, PK, SK } = input.Key;
    if (doctorId) return { Item: { doctorId, verificationStatus: status[doctorId] } };
    if (PK) return { Item: /good|held/.test(PK + SK) ? { relationship: 'isTreatedBy' } : undefined };
    return { Item: { patientId: 'p', isIdentityVerified: true, status: 'ACTIVE' } };
  } }));
  const ask = async (user, entityId) => {
    const answer = { status: 200 }, res = { set() { return this; }, setHeader() {}, status(code) { answer.status = code; return this; }, json(body) { answer.body = body; return this; } };
    audits.length = 0; await controller({ user: { sub: user.id, region: 'US', ...user }, query: { entityId }, headers: { 'x-user-region': 'US' } }, res); return answer.status;
  };
  try {
    assert.equal(await ask({ id: 'p', isPatient: true }, 'PATIENT'), 200); assert.equal(await ask({ id: 'p', isPatient: true }, 'PATIENT#p'), 200);
    assert.equal(await ask({ id: 'good', isDoctor: true }, 'PATIENT#p'), 200);
    for (const user of [{ id: 'q', isPatient: true }, { id: 'other', isDoctor: true }, { id: 'held', isDoctor: true }]) {
      assert.equal(await ask(user, 'PATIENT#p'), 403, user.id); assert.ok(audits.includes(`${user.id}>p:UNAUTHORIZED_GRAPH_ACCESS`), audits.join());
    }
    for (const id of ['DOCTOR#good', 'x', ['PATIENT#p', 'PATIENT#q']]) assert.equal(await ask({ id: 'good', isDoctor: true }, id), 400);
  } finally { mock.restoreAll(); }
});
