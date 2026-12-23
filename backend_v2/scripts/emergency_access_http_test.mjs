// T8-48: break-glass overrides live in the table, so they survive a restart, hold on every instance and end everywhere
// when revoked. Two copies of the module stand for two instances; the table evaluates the conditions the code sends.
import './fixtures/no-cloud.mjs';
import { test, mock, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
Object.assign(process.env, { AWS_EC2_METADATA_DISABLED: 'true', TABLE_EMERGENCY_ACCESS: 'test-emergency', DYNAMO_TABLE_DOCTORS: 'test-doctors' });
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const breach = require('./dist/shared/breach-detection.js');
const load = () => { const path = require.resolve('./dist/shared/emergency-access.js'); delete require.cache[path]; return require(path); };
const first = load(); const second = load();
assert.notEqual(first.requestEmergencyAccess, second.requestEmergencyAccess);

const doctors = { 'doctor-1': 'APPROVED', 'doctor-2': 'APPROVED', 'doctor-new': 'PENDING_OFFICER_APPROVAL' };
let tables; let down; const audits = []; let beforeTransaction;
const cancelled = () => Object.assign(new Error('test'), { name: 'TransactionCanceledException' });
mock.method(aws, 'getRegionalClient', region => ({ send: async command => {
  const { input } = command; const kind = command.constructor.name; const table = tables[region];
  if (input.TableName === 'test-doctors') return { Item: { verificationStatus: doctors[input.Key.doctorId] } };
  if (down) throw new Error('test: table unavailable');
  if (kind === 'GetCommand') { assert.equal(input.ConsistentRead, true); return { Item: structuredClone(table.get(input.Key.overrideId)) }; }
  if (kind === 'ScanCommand') {
    const values = input.ExpressionAttributeValues; const all = [...table.values()]; const from = input.ExclusiveStartKey?.index ?? 0;
    const page = all.slice(from, from + 1).filter(row => row.overrideId.startsWith(values[':active']) && row.expiresAtMs > values[':now'] && (!values[':actor'] || row.actorId === values[':actor']));
    return { Items: structuredClone(page), ...(from + 1 < all.length ? { LastEvaluatedKey: { index: from + 1 } } : {}) };
  }
  assert.equal(kind, 'TransactWriteCommand');
  beforeTransaction?.(table);
  for (const { Delete, Update } of input.TransactItems) {
    if (Delete && table.get(Delete.Key.overrideId)?.grantId !== Delete.ExpressionAttributeValues[':grant']) throw cancelled();
    if (Update && !table.has(Update.Key.overrideId)) throw cancelled();
  }
  for (const { Put, Delete, Update } of input.TransactItems) {
    if (Put) table.set(Put.Item.overrideId, structuredClone(Put.Item));
    if (Delete) table.delete(Delete.Key.overrideId);
    if (Update) Object.assign(table.get(Update.Key.overrideId), { status: Update.ExpressionAttributeValues[':s'], revokedBy: Update.ExpressionAttributeValues[':rb'] });
  }
  return {};
} }));
mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args); });
mock.method(breach, 'checkForBreach', async () => {});
after(() => mock.restoreAll());
beforeEach(() => { tables = { US: new Map(), EU: new Map() }; down = false; beforeTransaction = undefined; audits.length = 0; mock.timers.reset(); });

const doctor = (id = 'doctor-1', region = 'US') => ({ id, region, isDoctor: true });
const admin = { id: 'admin-1', region: 'US', isAdmin: true };
const call = async (handler, user, { body = {}, params = {} } = {}) => {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ user, body, params, headers: {}, ip: '192.0.2.1' }, res); return { status: res.statusCode, body: res.body };
};
const grant = async (user = doctor(), extra = {}) => (await call(first.requestEmergencyAccess, user, { body: { patientId: 'patient-1', reasonCode: 'unconscious', ...extra } })).body.id;
const active = async (instance, user = doctor(), patientId = 'patient-1') => {
  const req = { user, params: { patientId }, headers: {} }; let next = 0;
  await instance.emergencyAccessMiddleware(req, {}, () => { next++; }); assert.equal(next, 1); return req.emergencyOverride?.overrideId;
};

test('a grant on one instance counts on another, only for that doctor, patient and region, and stops at its end time', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const id = await grant(doctor(), { durationMinutes: 10 });
  assert.equal(await active(second), id);
  assert.equal(await active(second, doctor('doctor-2')), undefined);
  assert.equal(await active(second, doctor(), 'patient-2'), undefined);
  assert.equal(await active(second, doctor('doctor-1', 'EU')), undefined);
  mock.timers.tick(10 * 60_000 + 1);
  assert.equal(await active(second), undefined);
  assert.deepEqual((await call(second.getActiveOverrides, admin)).body, { total: 0, overrides: [] });
  assert.equal(tables.US.get(id).status, 'active', 'the record itself is kept');
});

test('a revocation holds on every instance at once and keeps the record', async () => {
  const id = await grant();
  assert.equal((await call(second.revokeEmergencyAccess, doctor('doctor-2'), { params: { overrideId: id } })).status, 404, 'not another doctor');
  assert.equal((await call(second.revokeEmergencyAccess, admin, { params: { overrideId: id } })).status, 200);
  assert.equal(await active(first), undefined);
  assert.deepEqual([tables.US.size, tables.US.get(id).status, tables.US.get(id).revokedBy], [1, 'revoked', 'admin-1']);
  assert.equal((await call(first.revokeEmergencyAccess, admin, { params: { overrideId: id } })).status, 404);
});

test('an older grant id never ends a newer grant, also when the newer one arrives in between', async () => {
  const older = await grant(); const newer = await grant();
  assert.equal((await call(first.revokeEmergencyAccess, admin, { params: { overrideId: older } })).status, 404);
  assert.equal(await active(second), newer);
  beforeTransaction = table => { for (const row of table.values()) if (row.grantId === newer) row.grantId = 'newest'; };
  assert.equal((await call(first.revokeEmergencyAccess, admin, { params: { overrideId: newer } })).status, 409);
  assert.equal(await active(second), 'newest'); assert.equal(tables.US.get(newer).status, 'active');
});

test('the list shows a doctor only their own overrides, across pages, and an administrator all', async () => {
  const mine = await grant(); const other = await grant(doctor('doctor-2'));
  const ids = async user => (await call(second.getActiveOverrides, user)).body.overrides.map(entry => entry.overrideId).sort();
  assert.deepEqual(await ids(doctor()), [mine]); assert.deepEqual(await ids(admin), [mine, other].sort());
});

test('without the table there is no override and no grant; unapproved doctors and patients get none', async () => {
  await grant(); down = true;
  assert.equal(await active(first), undefined);
  assert.equal((await call(first.requestEmergencyAccess, doctor(), { body: { patientId: 'patient-1', reasonCode: 'unconscious' } })).status, 500);
  assert.equal((await call(first.getActiveOverrides, admin)).status, 503);
  down = false; tables.US.clear();
  for (const user of [doctor('doctor-new'), { id: 'patient-9', region: 'US', isPatient: true }]) {
    assert.equal((await call(first.requestEmergencyAccess, user, { body: { patientId: 'patient-1', reasonCode: 'unconscious' } })).status, 403);
  }
  assert.equal(tables.US.size, 0);
});

test('the duration must be a sensible number', async () => {
  for (const durationMinutes of [-5, 0.5, 'abc', Infinity]) {
    assert.equal((await call(first.requestEmergencyAccess, doctor(), { body: { patientId: 'patient-1', reasonCode: 'unconscious', durationMinutes } })).status, 400, String(durationMinutes));
  }
  const id = await grant(doctor(), { durationMinutes: 500 });
  assert.equal(tables.US.get(id).durationMinutes, 120, 'capped');
});
