// T8-45, 2026-12-05: doctor-service and booking-service handlers against a DynamoDB fake that enforces the LIVE key
// schemas (scripts/fixtures/live-dynamodb-keys.json). Before the fix, referral creation, medication-reconciliation
// history/detail, prior-authorization and eligibility reads used keys or indexes the live tables do not have, and the lab
// order lookup used Scan + Limit 1 (the limit applies before the filter). The same change made the reads work, so
// each patient-scoped route must also refuse a caller who may not see the patient: those cases are asserted too.
// Every command the fake rejects is recorded, so a handler that swallows the error still fails the test.
import './fixtures/no-cloud.mjs';
import { test, mock, beforeEach, afterEach } from 'node:test';
import dns from 'node:dns';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
delete process.env.REDIS_URL;
// Live table names per setting (fixture, not literals), so the fake applies each table's live schema.
const LIVE = JSON.parse(await readFile(new URL('./fixtures/live-table-settings.json', import.meta.url), 'utf8')).settings;
Object.assign(process.env, LIVE);
// The doctor-service condition behind the TABLE_PATIENTS change: there DYNAMO_TABLE is the doctors table.
process.env.DYNAMO_TABLE = LIVE.DYNAMO_TABLE_DOCTORS;
process.env.DYNAMO_TABLE_PATIENTS = LIVE.TABLE_PATIENTS;
const SCHEMA = JSON.parse(await readFile(new URL('./fixtures/live-dynamodb-keys.json', import.meta.url), 'utf8')).tables;

const doctorRequire = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const bookingRequire = createRequire(new URL('../booking-service/package.json', import.meta.url));
const express = doctorRequire('express');
// Each service compiles its own copy of shared/: both copies are mocked.
const services = [doctorRequire, bookingRequire].map(load => ({
  aws: load('./dist/shared/aws-config.js'), audit: load('./dist/shared/audit.js'), crypto: load('./dist/shared/kms-crypto.js'),
  breach: load('./dist/shared/breach-detection.js'),
}));
const referral = doctorRequire('./dist/doctor-service/src/modules/clinical/referral.controller.js');
const recon = doctorRequire('./dist/doctor-service/src/modules/clinical/med-reconciliation.controller.js');
const lab = doctorRequire('./dist/doctor-service/src/modules/clinical/lab.controller.js');
const cds = doctorRequire('./dist/doctor-service/src/modules/clinical/cds-hooks.controller.js');
const ehr = doctorRequire('./dist/doctor-service/src/modules/clinical/ehr.controller.js');
const imaging = doctorRequire('./dist/doctor-service/src/modules/clinical/imaging.controller.js');
const doctorController = doctorRequire('./dist/doctor-service/src/controllers/doctor.controller.js');
const erasureRetry = doctorRequire('./dist/doctor-service/src/controllers/erasure-retry.controller.js');
const { GoogleAuth } = doctorRequire('google-auth-library');
const analyticsSink = doctorRequire('./dist/shared/analytics-sink.js');
const eventBus = doctorRequire('./dist/shared/event-bus.js');
const emergency = doctorRequire('./dist/shared/emergency-access.js');
const priorAuth = bookingRequire('./dist/booking-service/src/controllers/prior-auth.controller.js');
const eligibility = bookingRequire('./dist/booking-service/src/controllers/eligibility.controller.js');

const PATIENT = 'test-patient', DOCTOR = 'test-doctor', TARGET = 'test-target', STRANGER = 'test-stranger', OUTSIDER = 'test-outsider';
const ADMIN = 'test-admin';
const PENDING = 'test-pending-doctor';
const dynamoError = (name, message) => Object.assign(new Error(message), { name });

const realLookup = dns.lookup.bind(dns);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
let tables, rejected, beforeUpdate, outbound, blockedHosts;
const rowsOf = name => { if (!tables.has(name)) tables.set(name, []); return tables.get(name); };
const schemaOf = name => {
  const schema = SCHEMA[name];
  if (!schema) throw dynamoError('ResourceNotFoundException', `Requested resource not found: ${name}`);
  return schema;
};
const sameKey = (schema, row, key) => schema.key.every(attribute => row[attribute] === key[attribute]);
function assertKey(name, key) {
  const expected = [...schemaOf(name).key].sort();
  if (JSON.stringify(Object.keys(key ?? {}).sort()) !== JSON.stringify(expected)) {
    throw dynamoError('ValidationException', `The provided key element does not match the schema of ${name}`);
  }
}
/** The condition forms these handlers use: =, <>, <, attribute_(not_)exists, AND, OR, parentheses. */
function matches(expression, values = {}, names = {}, row) {
  if (!expression) return true;
  const strip = term => term.trim().replace(/^\(+/, '').replace(/\)+$/, '').trim();
  // Parenthesised OR groups inside an AND chain: evaluate each group first.
  const groups = [];
  expression = expression.replace(/\(((?:[^()]|\([^()]*\))*\s+OR\s+(?:[^()]|\([^()]*\))*)\)/gi, (_, inner) => { groups.push(inner); return `__group${groups.length - 1}__`; });
  const evalTerm = raw => {
    const group = raw.trim().match(/^__group(\d+)__$/);
    return group ? matches(groups[Number(group[1])], values, names, row) : null;
  };
  return expression.split(/\s+OR\s+/i).some(part => part.split(/\s+AND\s+/i).every(raw => {
    const grouped = evalTerm(raw);
    if (grouped !== null) return grouped;
    const exists = raw.trim().match(/^\(*attribute_(not_)?exists\(\s*([#\w.]+)\s*\)\)*$/);
    const term = strip(raw);
    if (exists) return (row[names[exists[2]] ?? exists[2]] === undefined) === Boolean(exists[1]);
    const size = raw.trim().match(/^size\(\s*([#\w.]+)\s*\)\s*>\s*(:\w+)$/);
    if (size) return (row[names[size[1]] ?? size[1]]?.length ?? -1) > values[size[2]];
    const starts = raw.trim().match(/^begins_with\(\s*([#\w.]+)\s*,\s*(:\w+)\s*\)$/);
    if (starts) return String(row[names[starts[1]] ?? starts[1]] ?? '').startsWith(values[starts[2]]);
    const order = term.match(/^([#\w.]+)\s*([<>])\s*(:\w+)$/);
    if (order) { const actual = row[names[order[1]] ?? order[1]]; return order[2] === '<' ? actual < values[order[3]] : actual > values[order[3]]; }
    const found = term.match(/^([#\w.]+)\s*(=|<>)\s*(:\w+)$/);
    if (!found) throw new Error('test fake cannot evaluate: ' + raw);
    const equal = row[names[found[1]] ?? found[1]] === values[found[3]];
    return found[2] === '=' ? equal : !equal;
  }));
}
const clone = value => structuredClone(value);

/** Real DynamoDB returns only the attributes a ProjectionExpression lists (top level; #names resolved). */
function project(row, input) {
  if (!row || !input.ProjectionExpression) return row;
  const attributes = input.ProjectionExpression.split(',').map(part => {
    const top = part.trim().split(/[.[]/)[0];
    return input.ExpressionAttributeNames?.[top] ?? top;
  });
  return Object.fromEntries(attributes.filter(attribute => attribute in row).map(attribute => [attribute, row[attribute]]));
}

/** Real DynamoDB rejects a request that references an undefined :value or #name, or defines one it never uses. */
function checkPlaceholders(input) {
  const text = ['UpdateExpression', 'ConditionExpression', 'KeyConditionExpression', 'FilterExpression', 'ProjectionExpression']
    .map(field => input[field] ?? '').join(' ');
  for (const [prefix, defined] of [[':', input.ExpressionAttributeValues ?? {}], ['#', input.ExpressionAttributeNames ?? {}]]) {
    const used = new Set(text.match(new RegExp(`${prefix}[A-Za-z0-9_]+`, 'g')) ?? []);
    for (const token of used) if (!(token in defined)) throw dynamoError('ValidationException', `An expression attribute ${prefix === ':' ? 'value' : 'name'} used in expression is not defined; ${token}`);
    for (const token of Object.keys(defined)) if (!used.has(token)) throw dynamoError('ValidationException', `Value provided in ExpressionAttribute${prefix === ':' ? 'Values' : 'Names'} unused in expressions: ${token}`);
  }
}

/** Real DynamoDB writes all of a request or nothing (T8-70): on any error the touched tables are put back. */
function execute(command) {
  const { input } = command, items = command.constructor.name === 'TransactWriteCommand' ? input.TransactItems.map(item => Object.entries(item)[0]) : undefined;
  const touched = (items ? items.map(([, spec]) => spec.TableName) : [input.TableName]).filter(Boolean);
  const before = new Map(touched.map(name => [name, rowsOf(name).map(row => [row, clone(row)])]));
  try {
    if (!items) return executeOne(command.constructor.name, input);
    const CancellationReasons = items.map(([kind, spec]) => {
      try { executeOne(kind === 'ConditionCheck' ? kind : `${kind}Command`, spec); return { Code: 'None' }; }
      catch (error) { if (error.name !== 'ConditionalCheckFailedException') throw error; return { Code: 'ConditionalCheckFailed' }; }
    });
    if (CancellationReasons.some(({ Code }) => Code !== 'None')) throw Object.assign(dynamoError('TransactionCanceledException', 'Transaction cancelled'), { CancellationReasons });
    return {};
  } catch (error) {
    // A failed condition of a single write has changed nothing (and a hook may have written as another caller by then).
    if (error.name !== 'ConditionalCheckFailedException') for (const [name, rows] of before) {
      for (const [row, content] of rows) { for (const field of Object.keys(row)) delete row[field]; Object.assign(row, content); } // same objects: tests hold them
      rowsOf(name).splice(0, Infinity, ...rows.map(([row]) => row));
    }
    throw error;
  }
}
function executeOne(kind, input) {
  if (kind !== 'BatchWriteCommand') checkPlaceholders(input);
  if (kind === 'BatchWriteCommand') {
    for (const [name, requests] of Object.entries(input.RequestItems)) {
      const schema = schemaOf(name); const rows = rowsOf(name);
      for (const request of requests) {
        if (request.DeleteRequest) {
          assertKey(name, request.DeleteRequest.Key);
          const index = rows.findIndex(row => sameKey(schema, row, request.DeleteRequest.Key));
          if (index >= 0) rows.splice(index, 1);
        }
      }
    }
    return { UnprocessedItems: {} };
  }
  const schema = schemaOf(input.TableName);
  const rows = rowsOf(input.TableName);
  if (kind === 'GetCommand') {
    assertKey(input.TableName, input.Key);
    return { Item: clone(project(rows.find(row => sameKey(schema, row, input.Key)), input)) };
  }
  if (kind === 'PutCommand') {
    for (const attribute of schema.key) if (input.Item[attribute] === undefined) throw dynamoError('ValidationException', `Missing the key ${attribute}`);
    const index = rows.findIndex(row => sameKey(schema, row, input.Item));
    if (!matches(input.ConditionExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, index >= 0 ? rows[index] : {})) {
      throw dynamoError('ConditionalCheckFailedException', 'The conditional request failed');
    }
    if (index >= 0) rows.splice(index, 1);
    rows.push(clone(input.Item));
    return {};
  }
  if (kind === 'QueryCommand') {
    const found = input.KeyConditionExpression.match(/^\s*([#\w]+)\s*=\s*(:\w+)\s*$/);
    if (!found) throw new Error('test fake cannot evaluate key condition: ' + input.KeyConditionExpression);
    const attribute = input.ExpressionAttributeNames?.[found[1]] ?? found[1];
    const hash = input.IndexName ? schema.indexes[input.IndexName] : schema.key[0];
    if (!hash) throw dynamoError('ValidationException', 'The table does not have the specified index: ' + input.IndexName);
    if (attribute !== hash) throw dynamoError('ValidationException', 'Query condition missed key schema element: ' + hash);
    const items = rows.filter(row => row[hash] === input.ExpressionAttributeValues[found[2]])
      .filter(row => matches(input.FilterExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, row));
    return { Items: clone((input.Limit ? items.slice(0, input.Limit) : items).map(row => project(row, input))) };
  }
  if (kind === 'ScanCommand') {
    // One row per page, so pagination is exercised; Limit applies before the filter, as in DynamoDB.
    const start = input.ExclusiveStartKey ? rows.findIndex(row => sameKey(schema, row, input.ExclusiveStartKey)) + 1 : 0;
    const read = rows.slice(start, start + Math.min(input.Limit ?? 1, 1));
    const last = start + read.length < rows.length ? Object.fromEntries(schema.key.map(a => [a, read.at(-1)[a]])) : undefined;
    return {
      Items: clone(read.filter(row => matches(input.FilterExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, row))
        .map(row => project(row, input))),
      LastEvaluatedKey: last,
    };
  }
  if (kind === 'ConditionCheck' || kind === 'DeleteCommand') {
    assertKey(input.TableName, input.Key);
    const index = rows.findIndex(row => sameKey(schema, row, input.Key));
    if (!matches(input.ConditionExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, rows[index] ?? {})) throw dynamoError('ConditionalCheckFailedException', 'The conditional request failed');
    if (kind === 'DeleteCommand' && index >= 0) rows.splice(index, 1);
    return {};
  }
  if (kind === 'UpdateCommand') {
    assertKey(input.TableName, input.Key);
    beforeUpdate?.(input);
    const row = rows.find(candidate => sameKey(schema, candidate, input.Key));
    if (!matches(input.ConditionExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, row ?? {})) {
      if (input.ConditionExpression) throw dynamoError('ConditionalCheckFailedException', 'The conditional request failed');
    }
    const target = row ?? (rows.push(clone(input.Key)), rows.at(-1));
    // SET path = :value[, ...] and REMOVE path[, ...] (keywords in any case); a path may be nested (#res.#gen, #res.active).
    // Review 2 of T8-62: the old fake took "set avatar" as one attribute name and ignored REMOVE.
    const pathOf = raw => raw.trim().split('.').map(part => input.ExpressionAttributeNames?.[part] ?? part);
    // Real DynamoDB rejects SET on a nested path whose parent map is missing; REMOVE of a missing path is a no-op.
    const parent = (path, strict) => {
      let node = target;
      for (const part of path.slice(0, -1)) {
        if (node[part] === null || typeof node[part] !== 'object') {
          if (strict) throw dynamoError('ValidationException', 'The document path provided in the update expression is invalid for update');
          return undefined;
        }
        node = node[part];
      }
      return node;
    };
    const clauses = [...input.UpdateExpression.matchAll(/\b(SET|REMOVE)\s+([\s\S]*?)(?=\s+(?:SET|REMOVE)\s|$)/gi)];
    if (clauses.length === 0) throw new Error('test fake cannot evaluate update: ' + input.UpdateExpression);
    const written = clauses.flatMap(([, , body]) => body.split(/,\s*/).map(part => pathOf(part.split('=')[0]).join('.')));
    for (const [i, one] of written.entries()) for (const other of written.slice(i + 1)) {
      if (`${one}.`.startsWith(`${other}.`) || `${other}.`.startsWith(`${one}.`)) throw dynamoError('ValidationException', `Two document paths overlap with each other: ${one}, ${other}`);
    }
    for (const [, keyword, body] of clauses) {
      for (const part of body.split(/,\s*/)) {
        if (keyword.toUpperCase() === 'REMOVE') {
          const path = pathOf(part);
          const node = parent(path, false);
          if (node) delete node[path.at(-1)];
          continue;
        }
        const found = part.match(/^\s*([#\w.]+)\s*=\s*(:\w+)\s*$/);
        if (!found) throw new Error('test fake cannot evaluate update part: ' + part);
        const path = pathOf(found[1]);
        if (path.length === 1 && schema.key.includes(path[0])) throw dynamoError('ValidationException', `Cannot update attribute ${path[0]}. This attribute is part of the key`);
        parent(path, true)[path.at(-1)] = input.ExpressionAttributeValues[found[2]];
      }
    }
    // Real DynamoDB returns the whole updated item for ALL_NEW (updateDoctor answers with it); other modes stay unmodelled.
    return input.ReturnValues === 'ALL_NEW' ? { Attributes: clone(target) } : {};
  }
  throw new Error(`test fake does not handle ${kind}`);
}

beforeEach(() => {
  rejected = [];
  beforeUpdate = undefined;
  outbound = [];
  blockedHosts = [];
  tables = new Map();
  rowsOf(LIVE.TABLE_PATIENTS).push({ patientId: PATIENT, isIdentityVerified: true }, { patientId: OUTSIDER, isIdentityVerified: true });
  rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).push(
    { doctorId: DOCTOR, name: 'enc:Mehz', verificationStatus: 'APPROVED' },
    { doctorId: TARGET, name: 'enc:Dr. Ana Ruiz', verificationStatus: 'APPROVED' },
    { doctorId: STRANGER, name: 'enc:Not Treating', verificationStatus: 'APPROVED' },
    { doctorId: PENDING, name: 'enc:Pending', verificationStatus: 'PENDING_OFFICER_APPROVAL' });
  rowsOf(LIVE.TABLE_GRAPH).push({ PK: `PATIENT#${PATIENT}`, SK: `DOCTOR#${DOCTOR}`, relationship: 'isTreatedBy' });
  rowsOf(LIVE.TABLE_MED_RECON).push(
    { reconId: 'recon-other', patientId: OUTSIDER, createdAt: '2026-12-01T00:00:00Z' },
    { reconId: 'recon-1', patientId: PATIENT, createdAt: '2026-12-02T00:00:00Z' },
    { reconId: 'recon-2', patientId: PATIENT, createdAt: '2026-12-03T00:00:00Z' });
  rowsOf(LIVE.TABLE_LAB_ORDERS).push(
    { orderId: 'order-other', patientId: OUTSIDER, orderingProviderId: STRANGER },
    { orderId: 'order-1', patientId: PATIENT, orderingProviderId: DOCTOR, status: 'ordered', tests: [] });
  rowsOf(LIVE.TABLE_PRIOR_AUTH).push(
    { authId: 'auth-other', patientId: OUTSIDER, status: 'pending', createdAt: '2026-12-01T00:00:00Z', items: [] },
    { authId: 'auth-1', patientId: PATIENT, status: 'pending', category: 'imaging', categoryDisplay: 'Imaging',
      requestedBy: TARGET, requestingProviderId: TARGET, createdAt: '2026-12-02T00:00:00Z', items: [] },
    { authId: 'auth-own', patientId: PATIENT, status: 'pending', category: 'imaging', categoryDisplay: 'Imaging',
      requestedBy: DOCTOR, requestingProviderId: DOCTOR, createdAt: '2026-12-03T00:00:00Z', items: [] });
  // Notes written by add_clinical_note carry isLocked and no uploadedBy (as live rows do).
  rowsOf(LIVE.TABLE_EHR).push({ patientId: PATIENT, recordId: 'note-1', type: 'NOTE', summary: 'Synthetic note', isLocked: true },
    { patientId: PATIENT, recordId: 'own-file', type: 'DOCUMENT', uploadedBy: PATIENT },
    { patientId: PATIENT, recordId: 'own-locked', type: 'DOCUMENT', uploadedBy: PATIENT, isLocked: true },
    // A clinician's unlocked upload, and an upload saved before uploadedBy existed (commit 669e966).
    { patientId: PATIENT, recordId: 'doctor-file', type: 'DOCUMENT', uploadedBy: DOCTOR },
    { patientId: PATIENT, recordId: 'legacy-file', type: 'DOCUMENT' });
  rowsOf(LIVE.TABLE_ELIGIBILITY).push(
    { checkId: 'check-other', patientId: OUTSIDER, createdAt: '2026-12-01T00:00:00Z', result: {} },
    { checkId: 'check-1', patientId: PATIENT, payerId: 'BCBS-001', createdAt: '2026-12-02T00:00:00Z', result: { eligible: true } });
  mock.restoreAll();
  // Network guard: a breach alert once reached real AWS SNS from this test (rejected, nothing sent). Every host name
  // lookup now fails and is recorded, and afterEach fails the test, so no path can leave the machine unnoticed.
  mock.method(dns, 'lookup', (host, ...args) => {
    if (LOOPBACK.has(host)) return realLookup(host, ...args);
    blockedHosts.push(host);
    process.nextTick(args.at(-1), Object.assign(new Error(`network disabled in test: ${host}`), { code: 'ENOTFOUND' }));
  });
  // Google and analytics clients are replaced: no local credential file is ever used by these tests.
  mock.method(GoogleAuth.prototype, 'getClient', async () => { throw new Error('test: Google auth disabled'); });
  mock.method(analyticsSink, 'loadAnalyticsRows', async () => { outbound.push('loadAnalyticsRows'); });
  mock.method(analyticsSink, 'loadAnalyticsRow', async () => { outbound.push('loadAnalyticsRow'); });
  mock.method(eventBus, 'publishEvent', async () => { outbound.push('publishEvent'); });
  for (const service of services) {
    mock.method(service.aws, 'getRegionalClient', () => ({ send: async command => {
      try { return execute(command); } catch (error) {
        if (error.name !== 'ConditionalCheckFailedException') rejected.push(`${command.constructor.name} ${command.input.TableName}: ${error.message}`);
        throw error;
      }
    } }));
    mock.method(service.audit, 'writeAuditLog', async () => undefined);
    mock.method(service.breach, 'checkForBreach', async () => { outbound.push('checkForBreach'); });
    for (const factory of ['getRegionalSNSClient', 'getRegionalS3Client', 'getRegionalSESClient', 'getRegionalCognitoClient']) {
      if (typeof service.aws[factory] === 'function') {
        mock.method(service.aws, factory, () => ({ send: async command => { outbound.push(command.constructor.name); return {}; } }));
      }
    }
    mock.method(service.crypto, 'decryptPHI', async fields =>
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/^enc:/, '') : v])));
  }
});

afterEach(() => assert.deepEqual(blockedHosts, [], 'no network access from these handlers'));

function app(routes) {
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    const id = req.get('x-test-user');
    req.user = { id, sub: id, region: req.get('x-test-region') || 'us-east-1', isDoctor: id !== PATIENT && id !== OUTSIDER && id !== ADMIN, isAdmin: id === ADMIN };
    next();
  });
  for (const [method, path, ...handlers] of routes) server[method](path, ...handlers);
  // Like the services' own error middleware: an unhandled error answers JSON 500 (no stack, no details).
  server.use((_err, _req, res, _next) => res.status(500).json({ error: 'Internal Server Error' }));
  return server;
}
async function call(server, method, path, user, body, region) {
  const listener = server.listen(0, '127.0.0.1'); await once(listener, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}${path}`, {
      method, headers: { 'content-type': 'application/json', 'x-test-user': user, ...(region ? { 'x-test-region': region } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally { listener.close(); }
}
const assertNoRejected = () => assert.deepEqual(rejected, [], 'every command matches the live key schema');

test('referral creation looks doctors up by doctorId and stores their decrypted names', async () => {
  const server = app([['post', '/referrals', referral.createReferral], ['get', '/referrals/patient/:patientId', referral.getPatientReferrals]]);
  const created = await call(server, 'POST', '/referrals', DOCTOR, { patientId: PATIENT, specialtyCode: '394579002', targetDoctorId: TARGET });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const stored = rowsOf(LIVE.TABLE_REFERRALS).at(-1);
  assert.equal(stored.requestingDoctorName, 'Dr. Mehz');
  assert.equal(stored.targetDoctorName, 'Dr. Ana Ruiz');
  const listed = await call(server, 'GET', `/referrals/patient/${PATIENT}`, DOCTOR);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.total, 1);
  assertNoRejected();
});

test('referrals: a doctor who does not treat the patient, or another patient, is refused', async () => {
  const server = app([['post', '/referrals', referral.createReferral], ['get', '/referrals/patient/:patientId', referral.getPatientReferrals]]);
  assert.equal((await call(server, 'POST', '/referrals', STRANGER, { patientId: PATIENT, specialtyCode: '394579002' })).status, 403);
  assert.equal((await call(server, 'GET', `/referrals/patient/${PATIENT}`, OUTSIDER)).status, 403);
  assert.equal(rowsOf(LIVE.TABLE_REFERRALS).length, 0);
});

test('medication reconciliation history and detail read the live (reconId, patientId) table', async () => {
  const server = app([['get', '/med-reconciliation/:patientId', recon.getReconciliationHistory],
    ['get', '/med-reconciliation/detail/:reconId', recon.getReconciliation]]);
  const history = await call(server, 'GET', `/med-reconciliation/${PATIENT}`, DOCTOR);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.deepEqual(history.body.entry.map(entry => entry.reconId), ['recon-2', 'recon-1'], 'all pages, newest first, own rows only');
  const detail = await call(server, 'GET', '/med-reconciliation/detail/recon-1', DOCTOR);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.reconId, 'recon-1');
  assert.equal((await call(server, 'GET', '/med-reconciliation/detail/missing', DOCTOR)).status, 404);
  assertNoRejected();
});

test('medication reconciliation is refused to callers who may not see the patient', async () => {
  const server = app([['get', '/med-reconciliation/:patientId', recon.getReconciliationHistory],
    ['get', '/med-reconciliation/detail/:reconId', recon.getReconciliation]]);
  assert.equal((await call(server, 'GET', `/med-reconciliation/${PATIENT}`, STRANGER)).status, 403);
  assert.equal((await call(server, 'GET', `/med-reconciliation/${PATIENT}`, OUTSIDER)).status, 403);
  assert.equal((await call(server, 'GET', '/med-reconciliation/detail/recon-1', OUTSIDER)).status, 403);
  assert.equal((await call(server, 'GET', `/med-reconciliation/${PATIENT}`, PATIENT)).status, 200, 'the patient reads their own');
});

test('a lab order that is not the first row scanned is still found (Query on orderId)', async () => {
  const server = app([['get', '/lab/orders/:orderId', lab.getLabOrder]]);
  const found = await call(server, 'GET', '/lab/orders/order-1', DOCTOR);
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.equal(found.body.order.orderId, 'order-1');
  assertNoRejected();
});

test('CDS patient-view reads the patient by patientId and refuses unrelated callers', async () => {
  const server = app([['post', '/cds-hooks/:hookId', cds.invokeCDSHook]]);
  const allowed = await call(server, 'POST', '/cds-hooks/mediconnect-patient-alerts', DOCTOR, { context: { patientId: PATIENT } });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assertNoRejected();
  assert.equal((await call(server, 'POST', '/cds-hooks/mediconnect-patient-alerts', STRANGER, { context: { patientId: PATIENT } })).status, 403);
});

// Fresh review 2026-12-22 #17: a failed allergy read used to end as "No prescription safety concerns identified".
test('CDS checks that could not run are shown to the clinician, never as an all-clear', async () => {
  const aws = doctorRequire('./dist/shared/aws-config.js'), real = aws.getRegionalClient;
  const allergiesDown = mock.method(aws, 'getRegionalClient', (...args) => { const client = real(...args); return { send: async command => {
    if (command.input.TableName === LIVE.TABLE_ALLERGIES) throw Object.assign(new Error('test: store unavailable'), { name: 'ServiceUnavailable' });
    return client.send(command); } }; });
  try {
    const server = app([['post', '/cds-hooks/:hookId', cds.invokeCDSHook]]);
    for (const hook of ['mediconnect-patient-alerts', 'mediconnect-rx-safety']) {
      const response = await call(server, 'POST', `/cds-hooks/${hook}`, DOCTOR, { context: { patientId: PATIENT, medications: [{ name: 'Testmed' }] } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.ok(response.body.cards.some(c => /^Could not check .*allergies/.test(c.summary) && c.indicator === 'warning'), hook);
      assert.doesNotMatch(JSON.stringify(response.body), /No prescription safety concerns|store unavailable/, hook);
    }
  } finally { allergiesDown.mock.restore(); }
});

// T8-80 (b): the stored date of birth is encrypted; the age card used to be computed from ciphertext (NaN, no card).
test('CDS patient-view decrypts the date of birth for age-based screening; an undecryptable one gives no age card', async () => {
  const { ageInYears } = doctorRequire('./dist/shared/patient-age.js');
  const patient = rowsOf(LIVE.TABLE_PATIENTS).find(row => row.patientId === PATIENT);
  Object.assign(patient, { dob: 'enc:1960-03-15', gender: 'female', phone: 'enc:+15550100' });
  const server = app([['post', '/cds-hooks/:hookId', cds.invokeCDSHook]]);
  const response = await call(server, 'POST', '/cds-hooks/mediconnect-patient-alerts', DOCTOR, { context: { patientId: PATIENT } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const age = ageInYears('1960-03-15');
  const card = response.body.cards.find(c => /Age-Based Screening/.test(c.summary));
  assert.ok(card, 'the age card is shown from the decrypted date of birth');
  assert.equal(card.summary, `Age-Based Screening Recommendations (Age ${age})`);
  assert.match(card.detail, /Mammography/, 'gender and age both apply');
  assert.doesNotMatch(JSON.stringify(response.body), /NaN|enc:/);
  services[0].crypto.decryptPHI.mock.mockImplementation(async () => { throw new Error('test: data key unavailable'); });
  const unreadable = await call(server, 'POST', '/cds-hooks/mediconnect-patient-alerts', DOCTOR, { context: { patientId: PATIENT } });
  assert.equal(unreadable.status, 200);
  assert.equal(unreadable.body.cards.some(c => /Age-Based Screening/.test(c.summary)), false, 'no age card from an unreadable value');
  assertNoRejected();
});

test('prior authorizations: list, detail and review use the live (authId, patientId) key', async () => {
  const server = app([['get', '/prior-auth/:patientId', priorAuth.getPatientPriorAuths],
    ['get', '/prior-auth/detail/:authId', priorAuth.getPriorAuth], ['put', '/prior-auth/:authId/review', priorAuth.reviewPriorAuth]]);
  const list = await call(server, 'GET', `/prior-auth/${PATIENT}`, PATIENT);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.total, 2);
  assert.equal((await call(server, 'GET', '/prior-auth/detail/auth-1', DOCTOR)).status, 200);
  const reviewed = await call(server, 'PUT', '/prior-auth/auth-1/review', DOCTOR, { decision: 'approved' });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const row = rowsOf(LIVE.TABLE_PRIOR_AUTH).find(candidate => candidate.authId === 'auth-1');
  assert.equal(row.status, 'approved');
  assert.equal(row.reviewedBy, DOCTOR);
  assert.equal((await call(server, 'PUT', '/prior-auth/auth-1/review', DOCTOR, { decision: 'denied' })).status, 400, 'reviewed once');
  assertNoRejected();
});

test('prior authorizations are refused to callers who may not see the patient; errors carry no database text', async () => {
  const server = app([['get', '/prior-auth/:patientId', priorAuth.getPatientPriorAuths],
    ['get', '/prior-auth/detail/:authId', priorAuth.getPriorAuth], ['put', '/prior-auth/:authId/review', priorAuth.reviewPriorAuth]]);
  assert.equal((await call(server, 'GET', `/prior-auth/${PATIENT}`, OUTSIDER)).status, 403);
  assert.equal((await call(server, 'GET', '/prior-auth/detail/auth-1', OUTSIDER)).status, 403);
  assert.equal((await call(server, 'PUT', '/prior-auth/auth-1/review', STRANGER, { decision: 'approved' })).status, 403);
  assert.equal(rowsOf(LIVE.TABLE_PRIOR_AUTH).find(row => row.authId === 'auth-1').status, 'pending');
  const failing = app([['get', '/prior-auth/detail/:authId', priorAuth.getPriorAuth]]);
  for (const service of services) mock.method(service.aws, 'getRegionalClient', () => ({ send: async () => { throw dynamoError('ValidationException', 'internal detail'); } }));
  const failed = await call(failing, 'GET', '/prior-auth/detail/auth-1', DOCTOR);
  assert.equal(failed.status, 500);
  assert.equal(JSON.stringify(failed.body).includes('internal detail'), false);
});

test('eligibility history reads the live checkId table, own rows only, and refuses other callers', async () => {
  const server = app([['get', '/eligibility/:patientId', eligibility.getEligibilityHistory],
    ['post', '/eligibility/check', eligibility.checkEligibility]]);
  const history = await call(server, 'GET', `/eligibility/${PATIENT}`, PATIENT);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.equal(history.body.total, 1);
  assertNoRejected();
  assert.equal((await call(server, 'GET', `/eligibility/${PATIENT}`, OUTSIDER)).status, 403);
  assert.equal((await call(server, 'POST', '/eligibility/check', OUTSIDER,
    { patientId: PATIENT, payerId: 'BCBS-001', memberId: 'M-1' })).status, 403);
  assert.equal(rowsOf(LIVE.TABLE_ELIGIBILITY).length, 2, 'nothing written for a refused caller');
});

test('prior authorization: the requesting clinician cannot review it, and a concurrent review gets 409', async () => {
  const server = app([['put', '/prior-auth/:authId/review', priorAuth.reviewPriorAuth]]);
  assert.equal((await call(server, 'PUT', '/prior-auth/auth-own/review', DOCTOR, { decision: 'approved' })).status, 403);
  beforeUpdate = input => {
    if (input.TableName === LIVE.TABLE_PRIOR_AUTH) rowsOf(LIVE.TABLE_PRIOR_AUTH).find(row => row.authId === 'auth-1').status = 'denied';
  };
  const raced = await call(server, 'PUT', '/prior-auth/auth-1/review', DOCTOR, { decision: 'approved' });
  assert.equal(raced.status, 409, JSON.stringify(raced.body));
  assert.equal(rowsOf(LIVE.TABLE_PRIOR_AUTH).find(row => row.authId === 'auth-1').status, 'denied', 'the first decision stands');
});

test('EHR actions: the patient and a treating approved doctor only; a file key must be the patient\'s own', async () => {
  const server = app([['post', '/ehr', ehr.handleEhrAction]]);
  const own = await call(server, 'POST', '/ehr', DOCTOR, { action: 'list_records', patientId: PATIENT });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal((await call(server, 'POST', '/ehr', PATIENT, { action: 'list_records', patientId: PATIENT })).status, 200);
  for (const caller of [STRANGER, PENDING, OUTSIDER]) {
    assert.equal((await call(server, 'POST', '/ehr', caller, { action: 'list_records', patientId: PATIENT })).status, 403, caller);
    assert.equal((await call(server, 'POST', '/ehr', caller, { action: 'delete_record', patientId: PATIENT, recordId: 'note-1' })).status, 403, caller);
  }
  const foreign = await call(server, 'POST', '/ehr', DOCTOR,
    { action: 'save_record_metadata', patientId: PATIENT, fileName: 'x.pdf', fileType: 'application/pdf', s3Key: `${OUTSIDER}/x.pdf` });
  assert.equal(foreign.status, 400);
  assertNoRejected();
});

test('referrals: the receiving doctor may act on the referral; incoming list needs an approved doctor', async () => {
  const server = app([['post', '/referrals', referral.createReferral], ['put', '/referrals/:referralId', referral.updateReferral],
    ['get', '/referrals/incoming', referral.getIncomingReferrals]]);
  assert.equal((await call(server, 'POST', '/referrals', DOCTOR, { patientId: PATIENT, specialtyCode: '394579002', targetDoctorId: PENDING })).status, 400,
    'a referral cannot be sent to a doctor who is not approved');
  const created = await call(server, 'POST', '/referrals', DOCTOR, { patientId: PATIENT, specialtyCode: '394579002', targetDoctorId: TARGET });
  assert.equal(created.status, 201);
  const referralId = rowsOf(LIVE.TABLE_REFERRALS).at(-1).referralId;
  const incoming = await call(server, 'GET', '/referrals/incoming', TARGET);
  assert.equal(incoming.status, 200);
  assert.equal(incoming.body.total, 1);
  assert.equal((await call(server, 'GET', '/referrals/incoming', PENDING)).status, 403);
  assert.equal((await call(server, 'PUT', `/referrals/${referralId}`, STRANGER, { status: 'completed' })).status, 403);
  const done = await call(server, 'PUT', `/referrals/${referralId}`, TARGET, { status: 'completed' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(rowsOf(LIVE.TABLE_REFERRALS).at(-1).status, 'completed');
  // The party shortcut replaces only the care link: an unverified patient stays closed, and a down audit store gives 503.
  const patientRow = rowsOf(LIVE.TABLE_PATIENTS).find(row => row.patientId === PATIENT);
  patientRow.isIdentityVerified = false;
  assert.equal((await call(server, 'PUT', `/referrals/${referralId}`, TARGET, { status: 'revoked' })).status, 403);
  patientRow.isIdentityVerified = true;
  services[0].audit.writeAuditLog.mock.mockImplementation(async () => { throw new Error('audit store unavailable'); });
  assert.equal((await call(server, 'PUT', `/referrals/${referralId}`, TARGET, { status: 'revoked' })).status, 503);
  assert.equal(rowsOf(LIVE.TABLE_REFERRALS).at(-1).status, 'completed', 'nothing changed without the audit record');
  assertNoRejected();
});

test('lab order list reads every page (the old Limit 50 applied before the filter)', async () => {
  const server = app([['get', '/lab/orders', lab.getLabOrders], ['get', '/lab/orders/:orderId', lab.getLabOrder]]);
  const mine = await call(server, 'GET', '/lab/orders', PATIENT);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.deepEqual(mine.body.orders.map(order => order.orderId), ['order-1']);
  assert.equal((await call(server, 'GET', '/lab/orders/order-1', OUTSIDER)).status, 403);
  assertNoRejected();
});

test('imaging scans: refused without the care rule; an approved doctor\'s break-glass override opens them; unapproved doctors cannot break glass', async () => {
  rowsOf(LIVE.TABLE_EHR).push({ patientId: PATIENT, recordId: 'scan-1', type: 'IMAGING_STUDY' },
    { patientId: PATIENT, recordId: 'scan-removed', type: 'IMAGING_STUDY', isDeleted: true });
  const server = app([['get', '/ehr/:patientId/scans', emergency.emergencyAccessMiddleware, imaging.getPatientScans],
    ['post', '/emergency-access', emergency.requestEmergencyAccess]]);
  for (const caller of [STRANGER, PENDING, OUTSIDER]) {
    assert.equal((await call(server, 'GET', `/ehr/${PATIENT}/scans`, caller)).status, 403, caller);
  }
  const treating = await call(server, 'GET', `/ehr/${PATIENT}/scans`, DOCTOR);
  assert.equal(treating.status, 200);
  assert.equal(treating.body.length, 1, 'removed scans are not served');
  assert.equal((await call(server, 'POST', '/emergency-access', PENDING, { patientId: PATIENT, reasonCode: 'life_threatening' })).status, 403);
  const reasons = emergency.EMERGENCY_REASONS ?? [];
  const reasonCode = reasons[0]?.code ?? 'life_threatening';
  const granted = await call(server, 'POST', '/emergency-access', STRANGER, { patientId: PATIENT, reasonCode });
  assert.ok([200, 201].includes(granted.status), JSON.stringify(granted.body));
  assert.equal((await call(server, 'GET', `/ehr/${PATIENT}/scans`, STRANGER)).status, 200, 'break-glass override honoured');
});

test('POST /ehr through the real doctor-service router: validation keeps every field, patients may use their vault', async () => {
  const { CognitoJwtVerifier } = doctorRequire('aws-jwt-verify');
  // Only the token check is replaced: the real auth middleware, body validation and handler run.
  mock.method(CognitoJwtVerifier, 'create', () => ({ verify: async token => {
    const [, user] = token.split(':');
    return { sub: user, 'cognito:groups': user === PATIENT || user === OUTSIDER ? [] : ['doctor'] };
  } }));
  const router = doctorRequire('./dist/doctor-service/src/modules/clinical/clinical.routes.js').default;
  const server = express(); server.use(express.json()); server.use(router);
  const listener = server.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const post = async (user, body) => {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}/ehr`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer token:${user}`, 'x-user-region': 'us-east-1' },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    assert.equal((await post(PATIENT, { action: 'list_records', patientId: PATIENT })).status, 200, 'patient reads own vault');
    const saved = await post(PATIENT, { action: 'save_record_metadata', patientId: PATIENT, fileName: 'scan.pdf',
      fileType: 'application/pdf', s3Key: `${PATIENT}/scan.pdf`, description: 'Self-uploaded' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const stored = rowsOf(LIVE.TABLE_EHR).find(row => row.s3Key === `${PATIENT}/scan.pdf`);
    assert.ok(stored, 's3Key survives validation and is stored');
    assert.equal(stored.description, 'Self-uploaded');
    // Review 3 #2: the audit names the new record by its id and type, never by the client's file name.
    const uploadAudits = services[0].audit.writeAuditLog.mock.calls.map(entry => entry.arguments).filter(args => args[2] === 'UPLOAD_FILE');
    assert.equal(uploadAudits.length, 1, 'the saved upload is audited once');
    assert.equal(uploadAudits[0][3], `Record: ${stored.recordId}`, 'no client text (file name or type) in the audit (review 4 F3)');
    const byDoctor = await post(DOCTOR, { action: 'save_record_metadata', patientId: PATIENT, fileName: 'x.pdf',
      fileType: 'application/pdf', s3Key: `${PATIENT}/x.pdf`, description: 'Imaging uploaded by the doctor' });
    assert.equal(byDoctor.status, 200, JSON.stringify(byDoctor.body));
    assert.equal((await post(DOCTOR, { action: 'save_record_metadata', patientId: PATIENT, fileName: 'x.pdf',
      fileType: 'application/pdf', s3Key: `${OUTSIDER}/x.pdf` })).status, 400);
    assert.equal((await post(PATIENT, { action: 'add_clinical_note', patientId: PATIENT, note: 'x', fileName: 'x' })).status, 403,
      'patients do not author clinical notes');
    const removed = await post(DOCTOR, { action: 'delete_record', patientId: PATIENT, recordIdToDelete: 'own-file' });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(rowsOf(LIVE.TABLE_EHR).find(row => row.recordId === 'own-file').isDeleted, true, 'recordIdToDelete reaches the handler');
    // Upload without a type and a note titled through fileName (the hub's field) keep their data (T8-45 review 3/4).
    const untyped = await post(PATIENT, { action: 'save_record_metadata', patientId: PATIENT, fileName: 'scan.dcm', s3Key: `${PATIENT}/scan.dcm` });
    assert.equal(untyped.status, 200, JSON.stringify(untyped.body));
    assert.equal(rowsOf(LIVE.TABLE_EHR).find(row => row.s3Key === `${PATIENT}/scan.dcm`).fileType, 'application/octet-stream');
    const note = await post(DOCTOR, { action: 'add_clinical_note', patientId: PATIENT, note: 'Synthetic follow-up', fileName: 'Follow-up visit' });
    assert.ok([200, 201].includes(note.status), JSON.stringify(note.body));
    assert.ok(rowsOf(LIVE.TABLE_EHR).some(row => row.title === 'Follow-up visit' && row.isLocked === true), 'the hub title is kept');
    assert.equal((await post(STRANGER, { action: 'get_view_url', s3Key: `${PATIENT}/scan.pdf` })).status, 403,
      'a view link without patientId passes validation and meets the shared rule');
    assert.equal((await post(OUTSIDER, { action: 'list_records', patientId: PATIENT })).status, 403);
    assert.equal((await post(DOCTOR, { action: 'unknown_action', patientId: PATIENT })).status, 400);
    assertNoRejected();
  } finally { listener.close(); }
});

test('EHR delete: a patient removes only their own unlocked upload; locked records stay for everyone; no phantom rows', async () => {
  const server = app([['post', '/ehr', ehr.handleEhrAction]]);
  const remove = (caller, recordIdToDelete) => call(server, 'POST', '/ehr', caller, { action: 'delete_record', patientId: PATIENT, recordIdToDelete });
  const lockedAnswer = await remove(PATIENT, 'note-1');
  assert.equal(lockedAnswer.status, 403);
  assert.match(lockedAnswer.body.error, /Locked/);
  for (const recordId of ['doctor-file', 'legacy-file']) {
    const answer = await remove(PATIENT, recordId);
    assert.equal(answer.status, 403, `${recordId}: a patient removes only files they uploaded`);
    assert.match(answer.body.error, /only files you uploaded/);
    assert.equal(rowsOf(LIVE.TABLE_EHR).find(row => row.recordId === recordId).isDeleted, undefined, recordId);
  }
  assert.equal((await remove(DOCTOR, 'note-1')).status, 403, 'a locked clinician note cannot be hidden by another clinician');
  assert.equal(rowsOf(LIVE.TABLE_EHR).find(row => row.recordId === 'note-1').isDeleted, undefined);
  assert.equal((await remove(PATIENT, 'own-locked')).status, 403, "the lock applies to the patient's own upload too");
  assert.equal((await remove(PATIENT, 'own-file')).status, 200);
  const first = rowsOf(LIVE.TABLE_EHR).find(row => row.recordId === 'own-file').deletedBy;
  assert.equal((await remove(DOCTOR, 'own-file')).status, 404, 'an already removed record is not removed again');
  assert.equal(rowsOf(LIVE.TABLE_EHR).find(row => row.recordId === 'own-file').deletedBy, first, 'the first remover stays recorded');
  assert.equal((await call(server, 'POST', '/ehr', PATIENT, { action: 'delete_record', patientId: PATIENT, recordIdToDelete: 'made-up' })).status, 404,
    'a missing record is 404 for the patient too (only their own record set is visible to them)');
  assert.equal((await call(server, 'POST', '/ehr', DOCTOR, { action: 'delete_record', patientId: PATIENT, recordIdToDelete: 'made-up' })).status, 404);
  assert.equal(rowsOf(LIVE.TABLE_EHR).some(row => row.recordId === 'made-up'), false, 'no phantom row');
});

test('break-glass: overrides are listed and revoked per holder; a suspended doctor loses the override at once', async () => {
  const server = app([['get', '/ehr/:patientId/scans', emergency.emergencyAccessMiddleware, imaging.getPatientScans],
    ['post', '/emergency-access', emergency.requestEmergencyAccess], ['get', '/emergency-access/active', emergency.getActiveOverrides],
    ['delete', '/emergency-access/:overrideId', emergency.revokeEmergencyAccess]]);
  rowsOf(LIVE.TABLE_EHR).push({ patientId: PATIENT, recordId: 'scan-2', type: 'IMAGING_STUDY' });
  const reasonCode = emergency.EMERGENCY_REASONS[0].code;
  const granted = await call(server, 'POST', '/emergency-access', TARGET, { patientId: PATIENT, reasonCode });
  assert.ok([200, 201].includes(granted.status), JSON.stringify(granted.body));
  const overrideId = granted.body.id;
  assert.ok(overrideId, "the grant returns its id");
  const othersView = await call(server, 'GET', '/emergency-access/active', STRANGER);
  assert.equal(othersView.status, 200);
  assert.equal(othersView.body.overrides.some(o => o.actorId === TARGET), false, 'another doctor does not see it');
  assert.equal((await call(server, 'GET', '/emergency-access/active', PENDING)).status, 403);
  assert.equal((await call(server, "DELETE", `/emergency-access/${overrideId}`, STRANGER)).status, 404, 'cannot revoke another doctor\'s override');
  assert.equal((await call(server, 'GET', `/ehr/${PATIENT}/scans`, TARGET)).status, 200);
  rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === TARGET).verificationStatus = 'SUSPENDED';
  assert.equal((await call(server, 'GET', `/ehr/${PATIENT}/scans`, TARGET)).status, 403, 'suspension ends break-glass');
});

test('doctor erasure: personal data and FHIR identifiers wiped, rows anonymized with live keys, failures recorded, no double run', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { closureStatus: 'APPROVED_FOR_DELETION', email: 'doctor@example.test', licenseNumber: 'LIC-1',
    resource: { resourceType: 'Practitioner', id: DOCTOR, identifier: [{ value: 'LIC-1' }], telecom: [{ value: 'doctor@example.test' }] },
    practitionerRole: { code: 'x' },
    consent: { agreedToTerms: true, policyVersion: 'test-1', recordedAt: '2026-01-01T00:00:00.000Z', backendVerifiedIp: '192.0.2.7', sentByClient: 'synthetic' } });
  rowsOf(LIVE.TABLE_MED_RECON).push({ reconId: 'recon-by-doctor', patientId: PATIENT, performedBy: DOCTOR });
  const server = app([['delete', '/doctors/:id', doctorController.deleteDoctor]]);
  const doctorWrites = [];
  beforeUpdate = input => { if (input.TableName === LIVE.DYNAMO_TABLE_DOCTORS) doctorWrites.push(input.UpdateExpression); };
  const erased = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(erased.status, 200, JSON.stringify(erased.body));
  for (const expression of doctorWrites) assert.match(expression, /gender = :null/, 'both erasure writes clear gender');
  assert.ok(doctorWrites.length >= 2, 'first and final erasure writes');
  const row = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === DOCTOR);
  assert.equal(row.verificationStatus, 'DELETED');
  assert.equal(row.email, 'ANONYMIZED_GDPR');
  assert.equal(row.licenseNumber, null);
  assert.equal(row.practitionerRole, null);
  assert.equal(JSON.stringify(row.resource).includes('LIC-1') || JSON.stringify(row.resource).includes('example.test'), false, 'no identifier or telecom left');
  assert.deepEqual(row.consent, { agreedToTerms: true, policyVersion: 'test-1', recordedAt: '2026-01-01T00:00:00.000Z' }, 'the proof of consent stays without the address');
  assert.equal(row.erasureIncompleteSteps.includes('IN_PROGRESS'), false, 'the running marker is replaced at the end');
  assert.ok(row.erasureIncompleteSteps.some(step => step.startsWith('BigQuery')), 'the unreachable analytics step is recorded');
  assert.equal(rowsOf(LIVE.TABLE_MED_RECON).find(candidate => candidate.reconId === 'recon-by-doctor').performedBy, 'ANONYMIZED');
  assert.equal(rowsOf(LIVE.TABLE_GRAPH).some(candidate => candidate.SK === `DOCTOR#${DOCTOR}`), false, 'care links removed');
  assertNoRejected();
  const again = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(again.status, 409, 'a run started minutes ago is not restarted');
});

test('break-glass: no scans without a stored audit record (503) and none for a closed patient record', async () => {
  const server = app([['get', '/ehr/:patientId/scans', emergency.emergencyAccessMiddleware, imaging.getPatientScans],
    ['post', '/emergency-access', emergency.requestEmergencyAccess]]);
  rowsOf(LIVE.TABLE_EHR).push({ patientId: PATIENT, recordId: 'scan-3', type: 'IMAGING_STUDY' });
  const granted = await call(server, 'POST', '/emergency-access', STRANGER, { patientId: PATIENT, reasonCode: emergency.EMERGENCY_REASONS[0].code });
  assert.ok([200, 201].includes(granted.status), JSON.stringify(granted.body));
  // shared/audit.ts throws AUDIT_PERSISTENCE_REQUIRED when a requirePersistence record cannot be stored.
  services[0].audit.writeAuditLog.mock.mockImplementation(async (_actor, _patient, action, _detail, meta) => {
    if (action === 'READ_IMAGING_BREAK_GLASS' && meta?.requirePersistence) throw new Error(services[0].audit.AUDIT_PERSISTENCE_REQUIRED);
  });
  const unaudited = await call(server, 'GET', `/ehr/${PATIENT}/scans`, STRANGER);
  assert.equal(unaudited.status, 503, 'break-glass scans need a stored audit record');
  assert.equal(Array.isArray(unaudited.body), false, 'no scan data in the response');
  services[0].audit.writeAuditLog.mock.mockImplementation(async () => undefined);
  rowsOf(LIVE.TABLE_PATIENTS).find(row => row.patientId === PATIENT).isIdentityVerified = false;
  assert.equal((await call(server, 'GET', `/ehr/${PATIENT}/scans`, STRANGER)).status, 403, 'an override does not open a closed record');
});

function prepareErasure() {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { closureStatus: 'APPROVED_FOR_DELETION', email: 'doctor@example.test', phone: '+15550100', gender: 'female',
    licenseNumber: 'LIC-1', resource: { resourceType: 'Practitioner', id: DOCTOR, identifier: [{ value: 'LIC-1' }] } });
  return app([['delete', '/doctors/:id', doctorController.deleteDoctor]]);
}

// T8-69: one missing or failing file no longer stops the erasure's file sweep.
test('doctor erasure: missing files are skipped, one failing photo does not stop the rest, real failures are recorded', async () => {
  const server = prepareErasure();
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { avatar: `doctor/${DOCTOR}/uploaded-photo.webp`, identitySelfieKey: `doctor/${DOCTOR}/selfie_verified.jpg` });
  const present = new Set([`doctor/${DOCTOR}/selfie_verified.jpg`, `doctor/${DOCTOR}/uploaded-photo.webp`, `doctor/${DOCTOR}/profile_picture.png`]);
  const files = [];
  mock.method(services[0].aws, 'getRegionalS3Client', () => ({ send: async command => {
    const { Key } = command.input, kind = command.constructor.name;
    files.push([kind, Key]);
    if (kind === 'PutObjectTaggingCommand' && !present.has(Key)) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    if (kind === 'DeleteObjectCommand' && Key.endsWith('profile_picture.png')) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    return {};
  } }));
  const erased = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(erased.status, 200, JSON.stringify(erased.body));
  const deleted = files.filter(([kind]) => kind === 'DeleteObjectCommand').map(([, key]) => key);
  assert.deepEqual(deleted.sort(), [`doctor/${DOCTOR}/profile_picture.png`, `doctor/${DOCTOR}/selfie_verified.jpg`, `doctor/${DOCTOR}/uploaded-photo.webp`].sort(),
    'every existing photo is deleted, including the stored upload, after a missing id card and missing photos');
  const row = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === DOCTOR);
  assert.ok(row.erasureIncompleteSteps.includes('Biometric photo deletion failed'), 'the denied deletion is recorded for retry');
  assert.equal(row.erasureIncompleteSteps.includes('Credential retention tagging failed'), false, 'a never-uploaded ID card is not a failure');
  assert.equal(row.identitySelfieKey, null, 'T8-60: the selfie key is cleared with the other personal fields');

  // T8-47: an administrator repeats the failed steps; the photo keys the first write cleared are still known.
  const officer = app([['get', '/doctors/erasures/incomplete', erasureRetry.listIncompleteErasures], ['post', '/doctors/erasures/:id/retry', erasureRetry.retryDoctorErasure]]);
  assert.equal((await call(officer, 'POST', `/doctors/erasures/${DOCTOR}/retry`, ADMIN, {})).status, 409, 'not while the first run may still be going');
  row.erasureStartedAt -= 60 * 60_000;
  const listed = (await call(officer, 'GET', '/doctors/erasures/incomplete', ADMIN)).body.erasures.find(entry => entry.doctorId === DOCTOR);
  assert.ok(listed.steps.includes('Biometric photo deletion failed'));
  present.delete(`doctor/${DOCTOR}/profile_picture.png`); present.delete(`doctor/${DOCTOR}/selfie_verified.jpg`); files.length = 0; outbound.length = 0;
  const retried = await call(officer, 'POST', `/doctors/erasures/${DOCTOR}/retry`, ADMIN, {});
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.incompleteSteps.includes('Biometric photo deletion failed'), false);
  assert.ok(files.some(([kind, key]) => kind === 'DeleteObjectCommand' && key === `doctor/${DOCTOR}/uploaded-photo.webp`), 'the stored upload is tried again');
  assert.equal(outbound.includes('SendEmailCommand'), false, 'no second closing mail');
  assert.equal((await call(officer, 'POST', `/doctors/erasures/${TARGET}/retry`, ADMIN, {})).body.error, 'NOTHING_TO_RETRY', 'never erases a doctor who asked for nothing');
  assert.equal(rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === TARGET).verificationStatus, 'APPROVED');
});

// Phase 4 review #1: the photo sweep never deletes a legal record, even when the stored avatar names one, and a doctor
// cannot set a legal record as their photo.
test('doctor erasure keeps the ID card and diploma even when the avatar names them; such an avatar is refused', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'APPROVED', resource: { resourceType: 'Practitioner', id: DOCTOR } });
  const profile = app([['put', '/doctors/:id', doctorController.updateDoctor]]);
  for (const avatar of [`doctor/${DOCTOR}/id_card.jpg`, `doctor/${DOCTOR}/diploma.pdf`, `https://x.example/doctor/${DOCTOR}/ID_CARD.png?sig=1`]) {
    const refused = await call(profile, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { avatar });
    assert.equal(refused.status, 400, `${avatar}: ${JSON.stringify(refused.body)}`);
  }
  const server = prepareErasure();
  const row = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === DOCTOR);
  Object.assign(row, { avatar: `doctor/${DOCTOR}/id_card.jpg`, diplomaUrl: `s3://test-bucket/doctor/${DOCTOR}/diploma.pdf`,
    identitySelfieKey: `doctor/${DOCTOR}/diploma.pdf` });
  const files = [];
  mock.method(services[0].aws, 'getRegionalS3Client', () => ({ send: async command => { files.push([command.constructor.name, command.input.Key]); return {}; } }));
  const erased = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(erased.status, 200, JSON.stringify(erased.body));
  const deleted = files.filter(([kind]) => kind === 'DeleteObjectCommand').map(([, key]) => key);
  assert.equal(deleted.includes(`doctor/${DOCTOR}/id_card.jpg`), false, 'the ID card is retained');
  assert.equal(deleted.includes(`doctor/${DOCTOR}/diploma.pdf`), false, 'the diploma is retained');
  assert.ok(files.some(([kind, key]) => kind === 'PutObjectTaggingCommand' && key === `doctor/${DOCTOR}/id_card.jpg`), 'and tagged for retention');
});

// Phase 4 review #6: a suspended doctor stays suspended until an admin reactivates them.
test('a suspended doctor cannot leave suspension by an identity change or a diploma upload', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'SUSPENDED', suspendedBy: 'admin-1', specialization: 'General Practice',
    resource: { resourceType: 'Practitioner', id: DOCTOR } });
  const { TextractClient } = doctorRequire('@aws-sdk/client-textract');
  mock.method(TextractClient.prototype, 'send', async () => ({ Blocks: [{ BlockType: 'LINE', Text: 'Mehz Doctor of Medicine' }] }));
  const server = app([
    ['put', '/doctors/:id', doctorController.updateDoctor],
    ['post', '/doctors/:id/verify-diploma', doctorController.verifyDiploma],
  ]);
  const change = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { specialization: 'Cardiology' });
  assert.equal(change.status, 409, JSON.stringify(change.body));
  const diploma = await call(server, 'POST', `/doctors/${DOCTOR}/verify-diploma`, DOCTOR, { s3Key: `doctor/${DOCTOR}/diploma.pdf`, bucketName: process.env.BUCKET_NAME, expectedName: 'Mehz' });
  assert.equal(diploma.status, 409, JSON.stringify(diploma.body));
  assert.equal(TextractClient.prototype.send.mock.callCount(), 0, 'review 2 #3: no paid document analysis for a suspended doctor');
  assert.equal(doctor.verificationStatus, 'SUSPENDED');
  assert.equal(doctor.specialization, 'General Practice');
  const bio = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { bio: 'Still allowed' });
  assert.equal(bio.status, 200, 'a non-identity edit is still allowed');
  assert.equal('suspendedBy' in bio.body.profile, false, 'review #14: internal fields are not returned');
});

// Phase 4 review 2: #1 another doctor's file can never become the profile photo; #2 a closure request after the
// admin's approval changes nothing; #3 the diploma check reads only the caller's own diploma; #4 admin ids stay internal.
test('review 2: own-folder photo only, approved closure kept, own diploma only, admin ids hidden', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'APPROVED', isIdentityVerified: true, resource: { resourceType: 'Practitioner', id: DOCTOR } });
  delete doctor.avatar;
  const { TextractClient } = doctorRequire('@aws-sdk/client-textract');
  mock.method(TextractClient.prototype, 'send', async () => ({ Blocks: [{ BlockType: 'LINE', Text: 'Mehz Doctor of Medicine' }] }));
  const server = app([
    ['put', '/doctors/:id', doctorController.updateDoctor],
    ['post', '/doctors/:id/verify-diploma', doctorController.verifyDiploma],
    ['post', '/doctors/:id/request-closure', doctorController.requestDoctorClosure],
  ]);
  for (const avatar of [`doctor/${TARGET}/id_card.jpg?x=${DOCTOR}`, `doctor/${TARGET}/selfie_verified.jpg#${DOCTOR}`,
    `https://bucket.example/doctor/${TARGET}/profile_picture.jpg?sig=${DOCTOR}`, `patient/${DOCTOR}/profile_picture.jpg`,
    `doctor/${DOCTOR}/sub/profile_picture.jpg`]) {
    const refused = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { avatar });
    assert.equal(refused.status, 403, `${avatar}: ${JSON.stringify(refused.body)}`);
    assert.equal(doctor.avatar, undefined, `${avatar}: nothing stored`);
  }
  const own = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR,
    { avatar: `https://bucket.example/doctor/${DOCTOR}/profile_picture.png?X-Amz-Signature=1` });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(doctor.avatar, `doctor/${DOCTOR}/profile_picture.png`);
  const notKey = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { avatar: `initials-${DOCTOR}`, bio: 'Synthetic bio' });
  assert.equal(notKey.status, 200, JSON.stringify(notKey.body));
  assert.equal(doctor.avatar, `doctor/${DOCTOR}/profile_picture.png`, 'a value naming no stored object leaves the photo unchanged');

  for (const body of [{ s3Key: `doctor/${TARGET}/diploma.pdf`, bucketName: process.env.BUCKET_NAME },
    { s3Key: `doctor/${DOCTOR}/diploma.pdf`, bucketName: 'some-other-bucket' },
    { s3Key: `doctor/${DOCTOR}/id_card.jpg`, bucketName: process.env.BUCKET_NAME }]) {
    const refused = await call(server, 'POST', `/doctors/${DOCTOR}/verify-diploma`, DOCTOR, { expectedName: 'Mehz', ...body });
    assert.equal(refused.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal(TextractClient.prototype.send.mock.callCount(), 0, 'no document outside the caller\'s own diploma is analysed');

  Object.assign(doctor, { verificationStatus: 'SUSPENDED', closureStatus: 'APPROVED_FOR_DELETION', statusBeforeClosure: 'PENDING_OFFICER_APPROVAL',
    closureApprovedBy: 'admin-1', closureRejectedBy: 'admin-2', reactivatedBy: 'admin-3' });
  const again = await call(server, 'POST', `/doctors/${DOCTOR}/request-closure`, DOCTOR, {});
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(doctor.closureStatus, 'APPROVED_FOR_DELETION', 'the approval is not undone');
  assert.equal(doctor.statusBeforeClosure, 'PENDING_OFFICER_APPROVAL', 'the status to restore is not overwritten with SUSPENDED');
  const bio = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { bio: 'Another synthetic bio' });
  assert.equal(bio.status, 200, JSON.stringify(bio.body));
  for (const field of ['closureApprovedBy', 'closureRejectedBy', 'reactivatedBy', 'statusBeforeClosure']) {
    assert.equal(field in bio.body.profile, false, `${field} is not returned`);
  }
  for (const field of ['closureStatus', 'statusBeforeClosure', 'closureApprovedBy', 'closureRejectedBy', 'reactivatedBy']) delete doctor[field];
  Object.assign(doctor, { verificationStatus: 'APPROVED' });
});

// Phase 4 review 3: #3 a stored photo value naming another user's object is never signed on a profile read;
// #4 the closure write itself refuses an approval that landed after the handler's read, and the EU diploma bucket is
// this region's bucket; #5 the diploma check reads current state and takes the name after trimming.
test('review 3: stored photo of another user is not signed; closure write fenced; diploma bucket, name token, fresh read', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'APPROVED', isIdentityVerified: true, resource: { resourceType: 'Practitioner', id: DOCTOR } });
  const { S3Client } = doctorRequire('@aws-sdk/client-s3');
  // A real client with synthetic static keys: signing is local, so an own photo really yields a signed link.
  mock.method(services[0].aws, 'getRegionalS3Client', () => new S3Client({ region: 'us-east-1',
    credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret' } }));
  const gets = [];
  services[0].aws.getRegionalClient.mock.mockImplementation(() => ({ send: async command => {
    if (command.constructor.name === 'GetCommand') gets.push(command.input);
    return execute(command);
  } }));
  const server = app([
    ['get', '/doctors/:id', doctorController.getDoctor],
    ['post', '/doctors/:id/verify-diploma', doctorController.verifyDiploma],
    ['post', '/doctors/:id/request-closure', doctorController.requestDoctorClosure],
  ]);

  for (const avatar of [`doctor/${TARGET}/id_card.jpg`, `https://bucket.example/doctor/${TARGET}/id_card.jpg?x=${DOCTOR}`,
    `patient/${DOCTOR}/profile_picture.jpg`, `doctor/${DOCTOR}/sub/x.jpg`, 'some/other/key.jpg']) {
    doctor.avatar = avatar;
    const own = await call(server, 'GET', `/doctors/${DOCTOR}`, DOCTOR);
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.avatar, null, `${avatar}: never signed`);
  }
  doctor.avatar = `doctor/${DOCTOR}/profile_picture.png`;
  const mine = await call(server, 'GET', `/doctors/${DOCTOR}`, DOCTOR);
  assert.match(String(mine.body.avatar), new RegExp(`/doctor/${DOCTOR}/profile_picture\\.png\\?.*X-Amz-Signature=`), 'the own photo is signed');
  doctor.avatar = 'https://photos.example/a.jpg';
  assert.equal((await call(server, 'GET', `/doctors/${DOCTOR}`, DOCTOR)).body.avatar, 'https://photos.example/a.jpg',
    'an older external URL is returned as stored');
  delete doctor.avatar;

  const { TextractClient } = doctorRequire('@aws-sdk/client-textract');
  const analysed = [];
  mock.method(TextractClient.prototype, 'send', async command => {
    analysed.push(command.input.Document.S3Object);
    return { Blocks: [{ BlockType: 'LINE', Text: 'Mehz Doctor of Medicine' }] };
  });
  const diploma = (body, region) => call(server, 'POST', `/doctors/${DOCTOR}/verify-diploma`, DOCTOR,
    { s3Key: `doctor/${DOCTOR}/diploma.pdf`, bucketName: process.env.BUCKET_NAME, expectedName: 'Mehz', ...body }, region);
  gets.length = 0;
  doctor.name = 'enc: Zed Example';
  const otherName = await diploma({ expectedName: 'Mehz' });
  assert.equal(otherName.status, 200, JSON.stringify(otherName.body));
  assert.equal(otherName.body.verified, false, 'the stored profile name counts, whatever name the client sends');
  assert.equal(doctor.verificationStatus, 'REJECTED_AUTO');
  assert.equal(gets.find(input => input.TableName === LIVE.DYNAMO_TABLE_DOCTORS).ConsistentRead, true,
    'the suspension check before the paid analysis reads current state');
  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  doctor.name = 'enc:Dr. mehz Example';
  const named = await diploma({ expectedName: 'Somebody Else' });
  assert.equal(named.body.verified, true, JSON.stringify(named.body));
  assert.equal(doctor.verificationStatus, 'PENDING_OFFICER_APPROVAL');

  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  analysed.length = 0;
  const usBucketInEu = await diploma({}, 'eu-central-1');
  assert.equal(usBucketInEu.status, 400, 'the US bucket is not this region\'s bucket for an EU request');
  assert.equal(analysed.length, 0, 'nothing analysed for the wrong bucket');
  const eu = await diploma({ bucketName: `${process.env.BUCKET_NAME}-eu` }, 'eu-central-1');
  assert.equal(eu.status, 200, JSON.stringify(eu.body));
  assert.deepEqual(analysed, [{ Bucket: `${process.env.BUCKET_NAME}-eu`, Name: `doctor/${DOCTOR}/diploma.pdf` }]);

  // The admin's approval lands between this request's row read and its write: the write's own condition refuses.
  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  delete doctor.closureStatus; delete doctor.statusBeforeClosure;
  beforeUpdate = input => {
    if (input.TableName === LIVE.DYNAMO_TABLE_DOCTORS && /closureStatus = :p/.test(input.UpdateExpression)) doctor.closureStatus = 'APPROVED_FOR_DELETION';
  };
  const raced = await call(server, 'POST', `/doctors/${DOCTOR}/request-closure`, DOCTOR, {});
  beforeUpdate = undefined;
  assert.equal(raced.status, 409, JSON.stringify(raced.body));
  assert.equal(doctor.closureStatus, 'APPROVED_FOR_DELETION', 'the approval is kept');
  assert.equal(doctor.verificationStatus, 'APPROVED', 'the refused request changed nothing');
  assert.equal('statusBeforeClosure' in doctor, false, 'no status to restore was recorded');
});

test('doctor erasure: a failed first write stops before any sweep or account deletion (503, nothing changed)', async () => {
  const server = prepareErasure();
  beforeUpdate = input => {
    if (input.TableName === LIVE.DYNAMO_TABLE_DOCTORS && input.ExpressionAttributeValues?.[':running']) throw new Error('test: throttled');
  };
  const response = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(response.status, 503);
  assert.doesNotMatch(response.body.error, /Nothing was changed/, 'the outcome of a failed write is not claimed');
  assert.deepEqual(outbound, [], 'no Cognito, S3, SNS or analytics call');
  const row = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === DOCTOR);
  assert.equal(row.verificationStatus, 'APPROVED');
  assert.equal(row.email, 'doctor@example.test');
  assert.equal(rowsOf(LIVE.TABLE_GRAPH).some(candidate => candidate.SK === `DOCTOR#${DOCTOR}`), true, 'care links untouched');
});

test('doctor erasure: final write failure still answers 200; a missing Cognito user is not a failure; audit holds no contact data', async () => {
  const server = prepareErasure();
  services[0].aws.getRegionalCognitoClient.mock.mockImplementation(() => ({ send: async command => {
    outbound.push(command.constructor.name);
    throw Object.assign(new Error('User does not exist.'), { name: 'UserNotFoundException' });
  } }));
  const audits = [];
  services[0].audit.writeAuditLog.mock.mockImplementation(async (...args) => { audits.push(args); });
  beforeUpdate = input => {
    if (input.TableName === LIVE.DYNAMO_TABLE_DOCTORS && input.ExpressionAttributeValues?.[':inc']) throw new Error('test: final write failed');
  };
  const response = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const row = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === DOCTOR);
  assert.equal(row.verificationStatus, 'DELETED', 'the first write already marked the account');
  assert.equal(row.gender, null);
  assert.deepEqual(row.erasureIncompleteSteps, ['IN_PROGRESS'], 'the run stays visibly unfinished for the retry path (T8-47)');
  const incomplete = audits.find(([, , action]) => action === 'DOCTOR_ERASURE_INCOMPLETE');
  assert.ok(incomplete, 'incomplete steps are audited');
  assert.match(incomplete[3], /Final erasure record write failed/);
  assert.doesNotMatch(incomplete[3], /Cognito/, 'a user already gone from Cognito is not a failed step');
  const profile = audits.find(([, , action]) => action === 'DELETE_PROFILE');
  assert.ok(profile);
  assert.doesNotMatch(JSON.stringify(profile), /doctor@example\.test|\+15550100/, 'no erased contact data in the audit store');
  const reads = app([['get', '/doctors/:id', doctorController.getDoctor], ['get', '/doctors/:id/schedule', doctorController.getSchedule]]);
  assert.equal((await call(reads, 'GET', `/doctors/${DOCTOR}`, STRANGER)).status, 404, 'an erased doctor is not served (no rebuilt active PractitionerRole)');
  // T8-53: the owner view skips the APPROVED rule, so only the DELETED check stops a still-valid token of the erased
  // doctor from reading the anonymized row.
  assert.equal((await call(reads, 'GET', `/doctors/${DOCTOR}`, DOCTOR)).status, 404, 'nor to the erased doctor themself');
  assert.equal((await call(reads, 'GET', `/doctors/${DOCTOR}/schedule`, STRANGER)).status, 404, 'nor their working hours');
});

// T8-80 (g): the closure email greeted the doctor with the stored (encrypted) name or the account id.
test('doctor erasure: the closure email greets the doctor by the decrypted name, never ciphertext or the account id', async () => {
  for (const [label, decrypt, expected] of [
    ['decryptable name', null, /^Hello Dr\. Mehz,/],
    ['undecryptable name', async () => { throw new Error('test: data key unavailable'); }, /^Hello Doctor,/],
  ]) {
    // A fresh doctor row per case (the previous case erased it).
    const doctors = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS);
    doctors.splice(doctors.findIndex(row => row.doctorId === DOCTOR), 1, { doctorId: DOCTOR, name: 'enc:Mehz', verificationStatus: 'APPROVED' });
    const server = prepareErasure();
    if (decrypt) services[0].crypto.decryptPHI.mock.mockImplementation(decrypt);
    const emails = [];
    services[0].aws.getRegionalSESClient.mock.mockImplementation(() => ({ send: async command => { emails.push(command.input); return {}; } }));
    const response = await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR);
    assert.equal(response.status, 200, `${label}: ${JSON.stringify(response.body)}`);
    assert.equal(emails.length, 1, label);
    const text = emails[0].Message.Body.Text.Data;
    assert.match(text, expected, label);
    assert.doesNotMatch(text, /enc:|phi:|test-doctor/, `${label}: no ciphertext or account id`);
    services[0].crypto.decryptPHI.mock.mockImplementation(async fields =>
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/^enc:/, '') : v])));
  }
});

test('doctor erasure without its restart-window setting fails before any change', async () => {
  const server = prepareErasure();
  const saved = process.env.DOCTOR_ERASURE_STALE_MINUTES;
  delete process.env.DOCTOR_ERASURE_STALE_MINUTES;
  try {
    assert.equal((await call(server, 'DELETE', `/doctors/${DOCTOR}`, DOCTOR)).status, 503);
  } finally {
    if (saved === undefined) delete process.env.DOCTOR_ERASURE_STALE_MINUTES;
    else process.env.DOCTOR_ERASURE_STALE_MINUTES = saved;
  }
  assert.deepEqual(outbound, []);
  const row = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(candidate => candidate.doctorId === DOCTOR);
  assert.equal(row.verificationStatus, 'APPROVED');
  assert.equal(row.email, 'doctor@example.test');
});

test('doctor-service refuses to start without a valid erasure restart window or its crypto and signing settings (startup check, reviews 6-7)', () => {
  const { assertDoctorStartupSettings } = doctorRequire('./dist/doctor-service/src/startup-settings.js');
  const names = ['DOCTOR_ERASURE_STALE_MINUTES', 'PHI_DATA_KEY_PARAMETER', 'PRESCRIPTION_SIGNING_KEY_PARAMETER', 'PRESCRIPTION_VERIFY_KEYS_PARAMETER',
    'EHR_UPLOAD_MAX_BYTES', 'EHR_UPLOAD_CONTENT_TYPES', 'DOCTOR_REVIEW_LINK_SECONDS'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const restore = () => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
  try {
    assert.doesNotThrow(() => assertDoctorStartupSettings(), 'the documented example settings start the service');
    for (const bad of [undefined, '0', '-5', 'fifteen', '1.5']) {
      restore();
      if (bad === undefined) delete process.env.DOCTOR_ERASURE_STALE_MINUTES;
      else process.env.DOCTOR_ERASURE_STALE_MINUTES = bad;
      assert.throws(() => assertDoctorStartupSettings(), /DOCTOR_ERASURE_STALE_MINUTES/, `refused: ${bad}`);
    }
    // T8-50: a malformed upload type list is refused too.
    restore();
    process.env.EHR_UPLOAD_CONTENT_TYPES = 'application/pdf,not a type';
    assert.throws(() => assertDoctorStartupSettings(), /EHR_UPLOAD_CONTENT_TYPES/);
    // The data key, both prescription signing settings and the EHR upload limits are required too.
    for (const name of names.slice(1)) {
      restore();
      delete process.env[name];
      assert.throws(() => assertDoctorStartupSettings(), new RegExp(name), `refused without ${name}`);
      // Each must also be a Parameter Store path, not just present.
      process.env[name] = 'not-a-path';
      assert.throws(() => assertDoctorStartupSettings(), new RegExp(name), `refused with an invalid ${name}`);
    }
    // T3-11/T3-12: a missing ledger or patient table must stop the service, not break earnings or refills later.
    for (const name of ['TABLE_TRANSACTIONS', 'TABLE_PATIENTS']) {
      restore();
      const value = process.env[name];
      delete process.env[name];
      try { assert.throws(() => assertDoctorStartupSettings(), new RegExp(name), `refused without ${name}`); }
      finally { process.env[name] = value; }
    }
  } finally {
    restore();
  }
});

test('doctor profile: others see only the public card of an approved doctor; the doctor sees their own without internal fields (T8-53)', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { email: 'doctor@example.test', phone: '+15550100', address: '1 Test Street', gender: 'female',
    licenseNumber: 'LIC-1', aiExtractedText: 'diploma text', diplomaUrl: 's3://test/diploma', consentDetails: { ipAddress: '192.0.2.1' },
    googleRefreshToken: 'phi:aes1:test:TOKEN', erasureIncompleteSteps: [],
    specialization: 'Cardiology', bio: 'Bio', consultationFee: 50,
    // The hub saves "HH:MM-HH:MM" or "OFF" per day (Settings.tsx); older rows hold objects; a null day must not break reads.
    schedule: { Monday: '09:00-17:00', Tuesday: 'OFF', Wednesday: null, Thursday: { startTime: '10:00', endTime: '12:00' }, Friday: '07:00-9:30', // ordered but not HH:MM: only the time-format check drops it
      Saturday: '17:00-09:00', Sunday: '09:00-12:00-13:00', Funday: '09:00-10:00' },
    // T8-60: a row verified before T8-60 holds the ID-check selfie in avatar; it must never reach another user.
    avatar: 'doctor/test-doctor/selfie_verified.jpg',
    resource: { resourceType: 'Practitioner', id: DOCTOR, telecom: [{ value: 'doctor@example.test' }] } });
  const reads = app([['get', '/doctors/:id', doctorController.getDoctor], ['get', '/register-doctor', doctorController.getDoctor],
    ['get', '/doctors', doctorController.getDoctors]]);
  const card = ['avatar', 'bio', 'consultationFee', 'doctorId', 'name', 'practitionerRole', 'schedule', 'specialization', 'verificationStatus'];
  const audits = [];
  services[0].audit.writeAuditLog.mock.mockImplementation(async (...args) => { audits.push(args); });
  const secrets = /doctor@example\.test|\+15550100|Test Street|LIC-1|diploma|192\.0\.2\.1|TOKEN|female/;

  for (const path of [`/doctors/${DOCTOR}`, `/register-doctor?id=${DOCTOR}`]) {
    const seen = await call(reads, 'GET', path, PATIENT);
    assert.equal(seen.status, 200, path);
    assert.deepEqual(Object.keys(seen.body).filter(key => seen.body[key] !== undefined).sort(), card, `${path}: only the public card`);
    assert.equal(seen.body.avatar, null, `${path}: no doctor photo is public, clients show initials (T8-60)`);
    assert.doesNotMatch(JSON.stringify(seen.body), secrets, `${path}: no private doctor data for another user`);
    assert.equal(seen.body.name, 'Mehz');
    assert.deepEqual(seen.body.practitionerRole.specialty, [{ text: 'Cardiology' }], 'no made-up SNOMED code (T8-33)');
    assert.deepEqual(seen.body.practitionerRole.availableTime, [
      { daysOfWeek: ['mon'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
      { daysOfWeek: ['thu'], availableStartTime: '10:00:00', availableEndTime: '12:00:00' }],
      'FHIR day codes and times; OFF, null, malformed, reversed, three-part and unknown days left out');
  }
  const publicReads = audits.filter(([actor, target, action, detail]) =>
    actor === PATIENT && target === DOCTOR && action === 'READ_DOCTOR' && detail === 'Public profile viewed');
  assert.equal(publicReads.length, 2, 'each public read is audited');

  const own = await call(reads, 'GET', `/doctors/${DOCTOR}`, DOCTOR);
  assert.equal(own.status, 200);
  assert.equal(own.body.email, 'doctor@example.test', 'the doctor reads their own contact details');
  assert.equal(own.body.name, 'Mehz');
  for (const internal of ['googleRefreshToken', 'erasureStartedAt', 'erasureIncompleteSteps']) {
    assert.equal(internal in own.body, false, `internal ${internal} is never returned`);
  }
  assert.ok(doctor.googleRefreshToken, 'the stored row is not changed by a read');
  assert.ok(audits.some(([actor, target, action, detail]) =>
    actor === DOCTOR && target === DOCTOR && action === 'READ_DOCTOR' && detail === 'Own profile viewed'), 'the own read is audited');
  const ownByQuery = await call(reads, 'GET', `/register-doctor?id=${DOCTOR}`, DOCTOR);
  assert.equal(ownByQuery.status, 200);
  assert.equal(ownByQuery.body.email, 'doctor@example.test', 'the owner view through /register-doctor?id=');
  for (const internal of ['googleRefreshToken', 'erasureStartedAt', 'erasureIncompleteSteps']) {
    assert.equal(internal in ownByQuery.body, false, `/register-doctor?id=: internal ${internal} is never returned`);
  }

  // T8-62: a row carrying the erasure marker is erased whatever its status: no profile, schedule or list entry for anyone.
  doctor.erasureStartedAt = 1765000000;
  const scheduleRead = app([['get', '/doctors/:id/schedule', doctorController.getSchedule]]);
  for (const caller of [DOCTOR, PATIENT]) {
    assert.equal((await call(reads, 'GET', `/doctors/${DOCTOR}`, caller)).status, 404, `${caller}: a marked row is not served`);
    assert.equal((await call(scheduleRead, 'GET', `/doctors/${DOCTOR}/schedule`, caller)).status, 404, `${caller}: no schedule for a marked row`);
  }
  const markedList = await call(reads, 'GET', '/doctors', PATIENT);
  assert.equal(markedList.status, 200, JSON.stringify(markedList.body));
  assert.equal(JSON.stringify(markedList.body).includes(DOCTOR), false, 'a marked row is not listed');
  delete doctor.erasureStartedAt;

  doctor.verificationStatus = 'SUSPENDED';
  assert.equal((await call(reads, 'GET', `/doctors/${DOCTOR}`, PATIENT)).status, 404, 'a suspended doctor is not shown to others');
  assert.equal((await call(reads, 'GET', `/doctors/${DOCTOR}`, DOCTOR)).status, 200, 'a suspended doctor reads their own profile');
  doctor.verificationStatus = 'APPROVED';

  const saved = await call(app([['put', '/doctors/:id', doctorController.updateDoctor]]), 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { bio: 'New bio' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  for (const internal of ['googleRefreshToken', 'erasureStartedAt', 'erasureIncompleteSteps']) {
    assert.equal(internal in saved.body.profile, false, `profile save: internal ${internal} is never returned`);
  }
  assert.equal(saved.body.profile.bio, 'New bio', 'the save answers with the updated row');
  assert.equal(saved.body.profile.email, 'doctor@example.test', 'the owner keeps their own fields in the save answer');
  assert.ok(rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR).googleRefreshToken, 'the save keeps the stored token');


  const pendingByOther = await call(reads, 'GET', `/doctors/${PENDING}`, PATIENT);
  assert.equal(pendingByOther.status, 404, 'a doctor who is not approved is not shown to others');
  assert.equal((await call(reads, 'GET', `/doctors/${PENDING}`, PENDING)).status, 200, 'a pending doctor reads their own profile');

  const list = await call(reads, 'GET', '/doctors', PATIENT);
  const listed = list.body.doctors.find(entry => entry.doctorId === DOCTOR);
  assert.deepEqual(Object.keys(listed).sort(), card.filter(key => key !== 'practitionerRole'), 'list and card share one field list');
  assert.doesNotMatch(JSON.stringify(list.body), secrets);

  // Last: decryption stays broken for the rest of this test.
  services[0].crypto.decryptPHI.mock.mockImplementation(async () => { throw new Error('test: KMS unavailable'); });
  for (const caller of [PATIENT, DOCTOR]) {
    const failed = await call(reads, 'GET', `/doctors/${DOCTOR}`, caller);
    assert.equal(failed.status, 503, `${caller}: a decrypt failure is 503`);
    assert.equal(failed.body.code, 'PHI_DECRYPTION_UNAVAILABLE', `${caller}: the 503 is the decrypt failure`);
    assert.doesNotMatch(JSON.stringify(failed.body), secrets, `${caller}: no profile data with the 503`);
  }
});

test('erased doctor: no write lands on the erased row; a missing doctor gets no phantom row (T8-62)', async () => {
  const doctors = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS);
  const doctor = doctors.find(row => row.doctorId === DOCTOR);
  // What deleteDoctor leaves behind: status DELETED, contact data anonymized, identity flag still set.
  Object.assign(doctor, { verificationStatus: 'DELETED', isIdentityVerified: true, email: 'ANONYMIZED_GDPR', phone: null,
    address: null, gender: null, avatar: null, closureStatus: 'APPROVED_FOR_DELETION', resource: { resourceType: 'Practitioner', id: DOCTOR } });
  const erased = structuredClone(doctor);
  const writes = [];
  beforeUpdate = input => { if (input.TableName === LIVE.DYNAMO_TABLE_DOCTORS) writes.push(input.Key.doctorId); };
  const audits = [];
  services[0].audit.writeAuditLog.mock.mockImplementation(async (...args) => { audits.push(args); });
  const google = doctorRequire('googleapis').google;
  mock.method(google.auth.OAuth2.prototype, 'getToken', async () => ({ tokens: { refresh_token: 'test-refresh-token' } }));
  mock.method(services[0].crypto, 'encryptToken', async () => 'phi:aes1:test:NEWTOKEN');
  const jwt = doctorRequire('jsonwebtoken');
  const server = app([
    ['put', '/doctors/:id', doctorController.updateDoctor],
    ['put', '/doctors/:id/schedule', doctorController.updateSchedule],
    ['post', '/doctors/:id/verify-identity', doctorController.verifyDoctorIdentity],
    ['post', '/doctors/:id/verify-diploma', doctorController.verifyDiploma],
    ['post', '/doctors/:id/request-closure', doctorController.requestDoctorClosure],
    ['get', '/doctors/auth/google/callback', doctorController.googleCallback],
    ['delete', '/doctors/:id/calendar', doctorController.disconnectGoogleCalendar],
  ]);

  const refused = [
    ['PUT', `/doctors/${DOCTOR}`, { bio: 'back', phone: '+15550199' }, 404],
    ['PUT', `/doctors/${DOCTOR}/schedule`, { schedule: { Monday: '09:00-17:00' } }, 404],
    ['POST', `/doctors/${DOCTOR}/verify-identity`, { selfieImage: '/9j/selfie', gender: 'female' }, 401],
    ['POST', `/doctors/${DOCTOR}/verify-diploma`, { s3Key: 'doctor/x/diploma.pdf', bucketName: 'test-bucket' }, 401],
    ['POST', `/doctors/${DOCTOR}/request-closure`, {}, 404],
    ['DELETE', `/doctors/${DOCTOR}/calendar`, undefined, 404],
  ];
  const refuseAll = async label => {
    for (const [method, path, body, status] of refused) {
      const answer = await call(server, method, path, DOCTOR, body);
      assert.equal(answer.status, status, `${label} ${method} ${path}: refused for an erased doctor (${JSON.stringify(answer.body)})`);
    }
  };
  await refuseAll('DELETED:');
  // An older erasure may have left status DELETED without the marker: reads still refuse it.
  const legacyReads = app([['get', '/doctors/:id', doctorController.getDoctor], ['get', '/doctors/:id/schedule', doctorController.getSchedule]]);
  for (const path of [`/doctors/${DOCTOR}`, `/doctors/${DOCTOR}/schedule`]) {
    assert.equal((await call(legacyReads, 'GET', path, DOCTOR)).status, 404, `DELETED without the marker: GET ${path} refused`);
  }
  // Review 1 #2: the erasure marker alone means erased, even if the status was later changed (old bug, an admin action).
  Object.assign(doctor, { verificationStatus: 'SUSPENDED', erasureStartedAt: 1765000000 });
  const marked = structuredClone(doctor);
  await refuseAll('marker only:');
  assert.deepEqual(doctor, marked, 'the marked row is unchanged by every refused write');
  Object.assign(doctor, { verificationStatus: 'DELETED' });
  delete doctor.erasureStartedAt;
  const state = jwt.sign({ doctorId: DOCTOR, region: 'US' }, process.env.GOOGLE_CLIENT_SECRET);
  const listener = server.listen(0, '127.0.0.1'); await once(listener, 'listening');
  let callback;
  try {
    callback = await fetch(`http://127.0.0.1:${listener.address().port}/doctors/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`,
      { redirect: 'manual' });
  } finally { listener.close(); }
  assert.equal(callback.status, 302, 'the calendar callback redirects');
  assert.match(callback.headers.get('location') ?? '', /calendar=unavailable/, 'and says the calendar is unavailable');

  assert.deepEqual(doctor, erased, 'the erased row is unchanged by every refused write');
  assert.equal(outbound.filter(name => /PutObject|Rekognition|Textract|Analyze|Publish/.test(name)).length, 0, 'no upload, recognition or alert happened');
  for (const action of ['UPDATE_DOCTOR', 'UPDATE_SCHEDULE', 'IDENTITY_VERIFIED', 'VERIFY_DIPLOMA', 'REQUEST_CLOSURE', 'OFFICER_APPROVAL', 'GOOGLE_CALENDAR_CONNECTED', 'GOOGLE_CALENDAR_DISCONNECTED']) {
    assert.equal(audits.some(([, , audited]) => audited === action), false, `${action} is not audited as done`);
  }

  // A doctor with no row: no write creates one.
  const ghost = 'test-ghost-doctor';
  assert.equal((await call(server, 'PUT', `/doctors/${ghost}`, ghost, { bio: 'x' })).status, 404);
  assert.equal((await call(server, 'PUT', `/doctors/${ghost}/schedule`, ghost, { schedule: { Monday: '09:00-17:00' } })).status, 404);
  assert.equal(doctors.some(row => row.doctorId === ghost), false, 'no phantom doctor row');

  // A doctor who is not erased still saves (the condition is not a blanket refusal).
  Object.assign(doctor, { verificationStatus: 'APPROVED', email: 'doctor@example.test' });
  const saved = await call(server, 'PUT', `/doctors/${DOCTOR}`, DOCTOR, { bio: 'Still here' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(doctor.bio, 'Still here');
  assert.ok(writes.length > 0);
});

test('erased during identity or diploma checks: the late write is refused, nothing lands on the row (T8-62 race)', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'APPROVED', isIdentityVerified: true });
  // The doctor is erased between the handler's own row read and its write (erasure runs in another request).
  beforeUpdate = input => {
    if (input.TableName === LIVE.DYNAMO_TABLE_DOCTORS && /isIdentityVerified = :v|isDiplomaAutoVerified = :v/.test(input.UpdateExpression)) {
      Object.assign(doctor, { verificationStatus: 'DELETED', email: 'ANONYMIZED_GDPR' });
    }
  };
  let compareFaces = async () => ({ FaceMatches: [{ Similarity: 99 }] });
  mock.method(services[0].aws, 'getRegionalRekognitionClient', () => ({ send: async command => compareFaces(command) }));
  const files = [];
  mock.method(services[0].aws, 'getRegionalS3Client', () => ({ send: async command => {
    const tags = command.input.Tagging?.TagSet?.map(({ Key, Value }) => `${Key}=${Value}`).join(',');
    files.push([command.constructor.name, command.input.Key, ...(tags ? [tags] : [])]);
    return {};
  } }));
  const { TextractClient } = doctorRequire('@aws-sdk/client-textract');
  mock.method(TextractClient.prototype, 'send', async () => ({ Blocks: [{ BlockType: 'LINE', Text: 'Mehz Doctor of Medicine' }] }));
  const server = app([['post', '/doctors/:id/verify-identity', doctorController.verifyDoctorIdentity],
    ['post', '/doctors/:id/verify-diploma', doctorController.verifyDiploma]]);

  const identity = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', gender: 'female' });
  assert.equal(identity.status, 404, `identity: the late write is refused (${JSON.stringify(identity.body)})`);
  assert.equal(doctor.identitySelfieKey === 'doctor/test-doctor/selfie_verified.jpg' || doctor.gender === 'female', false, 'no selfie key or gender written');
  // Reviews 1 #4 and 2 #1: the erasure's file rules are applied to what this request uploaded. The selfie is tagged
  // biometric then deleted; an ID card it uploaded is the retained legal record: retention tags back on, never deleted.
  const selfie = `doctor/${DOCTOR}/selfie_verified.jpg`, card = `doctor/${DOCTOR}/id_card.jpg`;
  const BIOMETRIC = 'DataType=Biometric', RETAINED = 'Status=Deleted,RetentionPeriod=7Years';
  const afterUploads = () => files.filter(([name]) => name !== 'PutObjectCommand');
  assert.deepEqual(afterUploads(), [['PutObjectTaggingCommand', selfie, BIOMETRIC], ['DeleteObjectCommand', selfie]]);
  files.length = 0;
  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  const withCard = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', idImage: '/9j/card', gender: 'female' });
  assert.equal(withCard.status, 404, `identity with ID card: the late write is refused (${JSON.stringify(withCard.body)})`);
  assert.deepEqual(files.filter(([name]) => name === 'PutObjectCommand').map(([, key]) => key), [card, selfie], 'both were uploaded');
  assert.deepEqual(afterUploads(), [['PutObjectTaggingCommand', card, RETAINED], ['PutObjectTaggingCommand', selfie, BIOMETRIC],
    ['DeleteObjectCommand', selfie]], 'the ID card keeps its retention tags and is not deleted; the selfie is removed');

  // Review 2 #2: faces do not match (no write follows). Erased meanwhile -> the uploaded ID card gets its retention tags
  // back; not erased -> nothing beyond the upload.
  for (const erasedDuringCheck of [true, false]) {
    files.length = 0;
    Object.assign(doctor, { verificationStatus: 'APPROVED' });
    compareFaces = async () => {
      if (erasedDuringCheck) Object.assign(doctor, { verificationStatus: 'DELETED', erasureStartedAt: 1765000000 });
      return { FaceMatches: [] };
    };
    const mismatch = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', idImage: '/9j/card', gender: 'female' });
    assert.equal(mismatch.body.verified, false, JSON.stringify(mismatch.body));
    assert.deepEqual(afterUploads(), erasedDuringCheck ? [['PutObjectTaggingCommand', card, RETAINED]] : [],
      `face mismatch, erased during the check: ${erasedDuringCheck}`);
    delete doctor.erasureStartedAt;
  }
  // T8-69: the comparison itself fails after the ID card was replaced. Erased meanwhile -> retention tags back on the
  // card, then the error propagates; not erased -> nothing beyond the upload.
  for (const erasedDuringCheck of [true, false]) {
    files.length = 0;
    Object.assign(doctor, { verificationStatus: 'APPROVED' });
    compareFaces = async () => {
      if (erasedDuringCheck) Object.assign(doctor, { verificationStatus: 'DELETED', erasureStartedAt: 1765000000 });
      throw Object.assign(new Error('test: rekognition throttled'), { name: 'ThrottlingException' });
    };
    const failed = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', idImage: '/9j/card', gender: 'female' });
    assert.ok(failed.status >= 500, `the comparison failure is not reported as success (${failed.status})`);
    assert.deepEqual(afterUploads(), erasedDuringCheck ? [['PutObjectTaggingCommand', card, RETAINED]] : [],
      `comparison failed, erased during the check: ${erasedDuringCheck}`);
    delete doctor.erasureStartedAt;
  }
  compareFaces = async () => ({ FaceMatches: [{ Similarity: 99 }] });

  // Review 3 #1/#3: S3 tagging failures never block the selfie delete, and a failed re-read never turns a mismatch into 500.
  files.length = 0;
  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  // (the race hook set at the top of this test stays in place: identity and diploma writes see the erasure)
  mock.method(services[0].aws, 'getRegionalS3Client', () => ({ send: async command => {
    files.push([command.constructor.name, command.input.Key]);
    if (command.constructor.name === 'PutObjectTaggingCommand') throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' });
    return {};
  } }));
  const taggingFails = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', gender: 'female' });
  assert.equal(taggingFails.status, 404, JSON.stringify(taggingFails.body));
  assert.ok(files.some(([name, key]) => name === 'DeleteObjectCommand' && key === selfie), 'the selfie is deleted even though tagging failed');

  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  compareFaces = async () => ({ FaceMatches: [] });
  let reads = 0;
  mock.method(services[0].aws, 'getRegionalClient', () => ({ send: async command => {
    // The handler's own row read passes; the re-read after the mismatch is throttled.
    if (command.constructor.name === 'GetCommand' && command.input.TableName === LIVE.DYNAMO_TABLE_DOCTORS && ++reads === 2) {
      throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    }
    return execute(command);
  } }));
  const readFails = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', idImage: '/9j/card', gender: 'female' });
  assert.equal(readFails.status, 200, `a failed re-read keeps the mismatch answer (${JSON.stringify(readFails.body)})`);
  assert.equal(readFails.body.verified, false);
  // Review 2 #5: the comparison fails AND the re-read fails: the live doctor's new ID card is not given the deleted-
  // account retention tags, and the comparison error (not the read error) is what the caller gets.
  reads = 0; files.length = 0;
  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  compareFaces = async () => { throw Object.assign(new Error('test: rekognition throttled'), { name: 'ThrottlingException' }); };
  const bothFail = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', idImage: '/9j/card', gender: 'female' });
  assert.ok(bothFail.status >= 500, `the comparison failure is reported (${bothFail.status})`);
  assert.equal(files.some(([name, key]) => name === 'PutObjectTaggingCommand' && key === card), false,
    'a failed re-read never tags the live ID card as a retained legal record');
  compareFaces = async () => ({ FaceMatches: [{ Similarity: 99 }] });

  Object.assign(doctor, { verificationStatus: 'APPROVED' });
  const diploma = await call(server, 'POST', `/doctors/${DOCTOR}/verify-diploma`, DOCTOR, { s3Key: 'doctor/test-doctor/diploma.pdf', bucketName: process.env.BUCKET_NAME, expectedName: 'Mehz' });
  assert.equal(diploma.status, 404, `diploma: the late write is refused (${JSON.stringify(diploma.body)})`);
  assert.equal(doctor.verificationStatus, 'DELETED', 'the status stays DELETED');
  assert.equal(doctor.diplomaUrl === undefined && doctor.aiExtractedText === undefined, true, 'no diploma data written');
});

test('a doctor who is not erased: every guarded write still succeeds and lands (T8-62 review 2 #5)', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'APPROVED', email: 'doctor@example.test', resource: { resourceType: 'Practitioner', id: DOCTOR } });
  const audits = [];
  services[0].audit.writeAuditLog.mock.mockImplementation(async (...args) => { audits.push(args[2]); });
  mock.method(services[0].aws, 'getRegionalRekognitionClient', () => ({ send: async () => ({ FaceMatches: [{ Similarity: 99 }] }) }));
  const { TextractClient } = doctorRequire('@aws-sdk/client-textract');
  mock.method(TextractClient.prototype, 'send', async () => ({ Blocks: [{ BlockType: 'LINE', Text: 'Mehz Doctor of Medicine' }] }));
  const google = doctorRequire('googleapis').google;
  mock.method(google.auth.OAuth2.prototype, 'getToken', async () => ({ tokens: { refresh_token: 'test-refresh-token' } }));
  mock.method(services[0].crypto, 'encryptToken', async () => 'phi:aes1:test:NEWTOKEN');
  const jwt = doctorRequire('jsonwebtoken');
  const server = app([
    ['put', '/doctors/:id/schedule', doctorController.updateSchedule],
    ['post', '/doctors/:id/verify-identity', doctorController.verifyDoctorIdentity],
    ['post', '/doctors/:id/verify-diploma', doctorController.verifyDiploma],
    ['get', '/doctors/auth/google/callback', doctorController.googleCallback],
    ['delete', '/doctors/:id/calendar', doctorController.disconnectGoogleCalendar],
    ['post', '/doctors/:id/request-closure', doctorController.requestDoctorClosure],
  ]);

  const schedule = await call(server, 'PUT', `/doctors/${DOCTOR}/schedule`, DOCTOR, { schedule: { Monday: '09:00-17:00' }, timezone: 'UTC' });
  assert.equal(schedule.status, 200, JSON.stringify(schedule.body));
  assert.deepEqual(doctor.schedule, { Monday: '09:00-17:00' });

  const identity = await call(server, 'POST', `/doctors/${DOCTOR}/verify-identity`, DOCTOR, { selfieImage: '/9j/selfie', gender: 'female' });
  assert.equal(identity.status, 200, JSON.stringify(identity.body));
  assert.equal(identity.body.verified, true);
  assert.equal(doctor.identitySelfieKey, 'doctor/test-doctor/selfie_verified.jpg', 'T8-60: the selfie is identity evidence');
  assert.notEqual(doctor.avatar, 'doctor/test-doctor/selfie_verified.jpg', 'T8-60: never stored as the profile photo');
  assert.equal(doctor.isIdentityVerified, true);
  assert.equal(doctor.gender, 'female');
  assert.equal(doctor.resource.gender, 'female', 'the nested FHIR field is written too');

  const diploma = await call(server, 'POST', `/doctors/${DOCTOR}/verify-diploma`, DOCTOR, { s3Key: 'doctor/test-doctor/diploma.pdf', bucketName: process.env.BUCKET_NAME, expectedName: 'Mehz' });
  assert.equal(diploma.status, 200, JSON.stringify(diploma.body));
  assert.equal(doctor.verificationStatus, 'PENDING_OFFICER_APPROVAL');
  assert.equal(doctor.diplomaUrl, `s3://${process.env.BUCKET_NAME}/doctor/test-doctor/diploma.pdf`);

  // The approval itself (administrator, credential_review_http_test.mjs).
  Object.assign(doctor, { verificationStatus: 'APPROVED' }); doctor.resource.active = true;

  const state = jwt.sign({ doctorId: DOCTOR, region: 'US' }, process.env.GOOGLE_CLIENT_SECRET);
  const listener = server.listen(0, '127.0.0.1'); await once(listener, 'listening');
  let callback;
  try {
    callback = await fetch(`http://127.0.0.1:${listener.address().port}/doctors/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
  } finally { listener.close(); }
  assert.equal(callback.status, 302);
  assert.match(callback.headers.get('location') ?? '', /calendar=connected/);
  assert.equal(doctor.googleRefreshToken, 'phi:aes1:test:NEWTOKEN');

  const disconnect = await call(server, 'DELETE', `/doctors/${DOCTOR}/calendar`, DOCTOR);
  assert.equal(disconnect.status, 200, JSON.stringify(disconnect.body));
  assert.equal('googleRefreshToken' in doctor, false, 'the token is removed');

  const closure = await call(server, 'POST', `/doctors/${DOCTOR}/request-closure`, DOCTOR, {});
  assert.equal(closure.status, 200, JSON.stringify(closure.body));
  assert.equal(doctor.closureStatus, 'PENDING_CLOSURE');
  assert.equal(doctor.verificationStatus, 'SUSPENDED');
  assert.equal(doctor.statusBeforeClosure, 'APPROVED', 'T8-66: the status at the request is kept for a rejected closure');
  // Phase 4 review #2: a repeated request (double submit) changes nothing; the kept status is still the real one.
  const again = await call(server, 'POST', `/doctors/${DOCTOR}/request-closure`, DOCTOR, {});
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(doctor.statusBeforeClosure, 'APPROVED', 'not overwritten with SUSPENDED');
  assert.equal(audits.filter(action => action === 'REQUEST_CLOSURE').length, 1, 'one request recorded');

  for (const action of ['UPDATE_SCHEDULE', 'IDENTITY_VERIFIED', 'VERIFY_DIPLOMA', 'GOOGLE_CALENDAR_CONNECTED', 'GOOGLE_CALENDAR_DISCONNECTED', 'REQUEST_CLOSURE']) {
    assert.ok(audits.includes(action), `${action} audited`);
  }
});

test('schedule writes keep the hub shape; calendar status is the owner\'s; the Google callback takes its region from the signed state (T8-61, T8-63, T8-64)', async () => {
  const doctor = rowsOf(LIVE.DYNAMO_TABLE_DOCTORS).find(row => row.doctorId === DOCTOR);
  Object.assign(doctor, { verificationStatus: 'APPROVED', schedule: { Monday: '09:00-17:00' }, googleRefreshToken: 'phi:aes1:test:TOKEN' });
  const before = structuredClone(doctor.schedule);
  const server = app([['put', '/doctors/:id/schedule', doctorController.updateSchedule],
    ['get', '/doctors/:id/calendar/status', doctorController.getCalendarStatus],
    ['get', '/doctors/auth/google/callback', doctorController.googleCallback]]);
  for (const schedule of [['09:00-17:00'], { Funday: '09:00-10:00' }, { Monday: '17:00-09:00' }, { Monday: '9-5' },
    { Monday: { startTime: '09:00', endTime: '10:00' } }, { Monday: '09:00-10:00', monday: 'OFF' }, { Monday: '<b>x</b>' }, 'OFF']) {
    const answer = await call(server, 'PUT', `/doctors/${DOCTOR}/schedule`, DOCTOR, { schedule });
    assert.equal(answer.status, 400, `rejected: ${JSON.stringify(schedule)}`);
  }
  assert.equal((await call(server, 'PUT', `/doctors/${DOCTOR}/schedule`, DOCTOR, { schedule: { Monday: 'OFF' }, timezone: 'Not/AZone' })).status, 400);
  assert.deepEqual(doctor.schedule, before, 'nothing stored by a rejected write');
  const hubShape = { Monday: '09:00-17:00', Tuesday: 'OFF', Wednesday: '08:30-12:00', Thursday: 'OFF', Friday: '10:00-11:00', Saturday: 'OFF', Sunday: 'OFF' };
  const saved = await call(server, 'PUT', `/doctors/${DOCTOR}/schedule`, DOCTOR, { schedule: hubShape, timezone: 'Europe/Berlin' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(doctor.schedule, hubShape); assert.equal(doctor.timezone, 'Europe/Berlin');

  assert.equal((await call(server, 'GET', `/doctors/${DOCTOR}/calendar/status`, STRANGER)).status, 403, 'another doctor cannot see it');
  const own = await call(server, 'GET', `/doctors/${DOCTOR}/calendar/status`, DOCTOR);
  assert.equal(own.status, 200); assert.equal(own.body.connected, true);

  const google = doctorRequire('googleapis').google;
  mock.method(google.auth.OAuth2.prototype, 'getToken', async () => ({ tokens: { refresh_token: 'test-refresh-token' } }));
  mock.method(services[0].crypto, 'encryptToken', async () => 'phi:aes1:test:NEWTOKEN');
  const jwt = doctorRequire('jsonwebtoken');
  const listener = server.listen(0, '127.0.0.1'); await once(listener, 'listening');
  try {
    const callback = state => fetch(`http://127.0.0.1:${listener.address().port}/doctors/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
    assert.equal((await callback(jwt.sign({ doctorId: DOCTOR }, process.env.GOOGLE_CLIENT_SECRET))).status, 403, 'a state without its region is refused');
    assert.equal((await callback(jwt.sign({ doctorId: DOCTOR, region: 'MARS' }, process.env.GOOGLE_CLIENT_SECRET))).status, 403, 'an unknown region is refused');
    const regions = [];
    mock.method(services[0].aws, 'getRegionalClient', region => { regions.push(region); return { send: async command => execute(command) }; });
    const ok = await callback(jwt.sign({ doctorId: DOCTOR, region: 'EU' }, process.env.GOOGLE_CLIENT_SECRET));
    assert.equal(ok.status, 302);
    assert.deepEqual([...new Set(regions)], ['EU'], 'the write went to the region named in the signed state');
  } finally { listener.close(); }
});
