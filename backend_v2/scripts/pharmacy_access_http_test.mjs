import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.COGNITO_USER_POOL_ID_US = 'us-east-1_test';
process.env.COGNITO_USER_POOL_ID_EU = 'eu-central-1_test';
const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const express = require('express');
const { CognitoJwtVerifier } = require('aws-jwt-verify');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const notifications = require('./dist/shared/notifications.js');
const eventBus = require('./dist/shared/event-bus.js');

// Minimal DynamoDB double: evaluates the condition/update forms the pharmacy controller uses and
// fails closed (throws) on anything it does not understand, so an unmodelled expression cannot pass.
const RX = process.env.TABLE_PRESCRIPTIONS, BILLS = process.env.TABLE_TRANSACTIONS, GRAPH = process.env.TABLE_GRAPH;
const keyOf = (table, key) => `${table}|${JSON.stringify(key, Object.keys(key).sort())}`;
function resolvePath(path, names) { return path.split('.').map(part => part.startsWith('#') ? names[part] : part); }
function readPath(item, path) { return path.reduce((value, part) => value?.[part], item); }
function evaluateCondition(item, expression, names = {}, values = {}) {
  if (!expression) return true;
  return expression.split(/\s+AND\s+/).every(raw => {
    const clause = raw.trim().replace(/^\((.*)\)$/, '$1');
    let m;
    if ((m = clause.match(/^attribute_not_exists\((\S+)\)$/))) return readPath(item, resolvePath(m[1], names)) === undefined;
    if ((m = clause.match(/^attribute_exists\((\S+)\)$/))) return readPath(item, resolvePath(m[1], names)) !== undefined;
    if ((m = clause.match(/^NOT\s*\(?\s*(\S+)\s+IN\s+\(([^)]*)\)\s*\)?$/))) return !m[2].split(',').map(v => values[v.trim()]).includes(readPath(item, resolvePath(m[1], names)));
    if ((m = clause.match(/^(\S+)\s+IN\s+\(([^)]*)\)$/))) return m[2].split(',').map(v => values[v.trim()]).includes(readPath(item, resolvePath(m[1], names)));
    if ((m = clause.match(/^(\S+)\s*(=|<>|>)\s*(:\w+)$/))) {
      const left = readPath(item, resolvePath(m[1], names)), right = values[m[3]];
      return m[2] === '=' ? left === right : m[2] === '<>' ? left !== right : left > right;
    }
    throw new Error(`Test double cannot evaluate condition: ${clause}`);
  });
}
function applyUpdate(item, expression, names = {}, values = {}) {
  const body = expression.replace(/^SET\s+/i, '');
  if (/\b(REMOVE|ADD|DELETE)\b/.test(body)) throw new Error(`Test double cannot apply update: ${expression}`);
  for (const assignment of body.split(',')) {
    const [target, source] = assignment.split('=').map(s => s.trim());
    const path = resolvePath(target, names);
    let value;
    let m;
    if ((m = source.match(/^(\S+)\s*-\s*(:\w+)$/))) value = readPath(item, resolvePath(m[1], names)) - values[m[2]];
    else if (/^:\w+$/.test(source)) value = values[source];
    else throw new Error(`Test double cannot apply update: ${assignment}`);
    let parent = item;
    for (const part of path.slice(0, -1)) parent = parent[part] ??= {};
    parent[path.at(-1)] = value;
  }
}
function conditionalFailure(name) { const error = new Error(`${name}: The conditional request failed`); error.name = name; return error; }

function createStore() {
  const tables = new Map();
  const put = (table, item, keyNames) => tables.set(keyOf(table, Object.fromEntries(keyNames.map(k => [k, item[k]]))), structuredClone(item));
  const get = (table, key) => tables.get(keyOf(table, key));
  const bills = () => [...tables.entries()].filter(([k]) => k.startsWith(`${BILLS}|`)).map(([, v]) => v);
  const rows = table => [...tables.entries()].filter(([k]) => k.startsWith(`${table}|`)).map(([, v]) => v);
  return { tables, put, get, bills, rows };
}

const baseRx = () => ({
  prescriptionId: 'rx-1', patientId: 'pat-1', doctorId: 'doc-1', medication: 'test-med', price: 10,
  status: 'DISPENSED', paymentStatus: 'PAID', refillsRemaining: 2, resource: { status: 'active' },
});

for (const region of ['US', 'EU']) {
  test(`${region}: pharmacy routes enforce ownership, payment and atomic state transitions`, async () => {
    const store = createStore();
    const seed = (overrides = {}) => {
      store.tables.clear();
      store.put(RX, { ...baseRx(), ...overrides }, ['prescriptionId']);
      store.put(RX, { ...baseRx(), prescriptionId: 'rx-2', patientId: 'pat-2', doctorId: 'doc-2' }, ['prescriptionId']);
      for (const doctorId of ['doc-1', 'doc-2', 'doc-3']) store.put(process.env.DYNAMO_TABLE, { doctorId, verificationStatus: 'APPROVED', isIdentityVerified: true }, ['doctorId']);
      store.put(GRAPH, { PK: 'PATIENT#pat-1', SK: 'DOCTOR#doc-3', relationship: 'isTreatedBy' }, ['PK', 'SK']);
    };
    const identities = {
      'pat-1': { sub: 'pat-1', 'cognito:groups': ['patient'] }, 'pat-2': { sub: 'pat-2', 'cognito:groups': ['patient'] },
      'doc-1': { sub: 'doc-1', 'cognito:groups': ['doctor'] }, 'doc-2': { sub: 'doc-2', 'cognito:groups': ['doctor'] },
      'doc-3': { sub: 'doc-3', 'cognito:groups': ['doctor'] },
    };
    mock.method(CognitoJwtVerifier, 'create', config => ({ verify: async token => {
      assert.equal(config.userPoolId, process.env[`COGNITO_USER_POOL_ID_${region}`]);
      const [tokenRegion, actor] = token.split(':');
      if (tokenRegion !== region || !identities[actor]) throw new Error('Test wrong regional token');
      return identities[actor];
    } }));
    const keyNamesFor = table => table === RX ? ['prescriptionId'] : table === BILLS ? ['billId'] : table === GRAPH ? ['PK', 'SK']
      : table === process.env.DYNAMO_TABLE ? ['doctorId'] : null;
    mock.method(aws, 'getRegionalClient', selected => {
      assert.equal(selected, region);
      return { send: async command => {
        await new Promise(resolve => setImmediate(resolve)); // let concurrent requests interleave like a network hop
        const input = command.input, kind = command.constructor.name;
        if (kind === 'GetCommand') {
          const item = store.get(input.TableName, input.Key);
          return { Item: item ? structuredClone(item) : undefined };
        }
        if (kind === 'DeleteCommand') { store.tables.delete(keyOf(input.TableName, input.Key)); return {}; }
        if (kind === 'QueryCommand' && input.TableName === BILLS) {
          assert.equal(input.IndexName, 'PatientIndex', 'The ledger has no reference index');
          const values = input.ExpressionAttributeValues;
          // hiddenFromIndex models GSI replication lag: the row exists but the index has not caught up. Results come one
          // row per page, and the reference filter runs after paging as in DynamoDB, so a single-page reader misses bills.
          const indexed = store.bills().filter(bill => !bill.hiddenFromIndex && bill.patientId === values[':pid'])
            .sort((a, b) => a.billId.localeCompare(b.billId));
          const start = input.ExclusiveStartKey?.offset ?? 0;
          return { Items: indexed.slice(start, start + 1).filter(bill => bill.referenceId === values[':rid']).map(bill => structuredClone(bill)),
            LastEvaluatedKey: start + 1 < indexed.length ? { offset: start + 1 } : undefined };
        }
        if (kind === 'QueryCommand') {
          assert.equal(input.TableName, RX, 'Only prescription queries are expected');
          const field = input.IndexName === 'PatientIndex' ? 'patientId' : input.IndexName === 'DoctorIndex' ? 'doctorId' : null;
          assert.ok(field, `Unexpected index ${input.IndexName}`);
          return { Items: store.rows(RX).filter(rx => rx[field] === input.ExpressionAttributeValues[':id']).map(rx => structuredClone(rx)) };
        }
        if (kind === 'UpdateCommand') {
          // beforeUpdate lets a test commit a competing write between the handler's read and its update.
          const competingUpdate = store.beforeUpdate; store.beforeUpdate = null; competingUpdate?.();
          const item = store.get(input.TableName, input.Key);
          if (!item || !evaluateCondition(item, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues))
            throw conditionalFailure('ConditionalCheckFailedException');
          applyUpdate(item, input.UpdateExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues);
          return {};
        }
        if (kind === 'TransactWriteCommand') {
          // beforeTransact lets a test commit a competing write between the handler's reads and its transaction.
          const competing = store.beforeTransact; store.beforeTransact = null; competing?.();
          if (store.transientFailures > 0) {
            store.transientFailures--;
            throw Object.assign(conditionalFailure('TransactionCanceledException'), { CancellationReasons: input.TransactItems.map(() => ({ Code: 'TransactionConflict' })) });
          }
          const staged = input.TransactItems.map(entry => {
            const [op, spec] = Object.entries(entry)[0];
            const keyNames = keyNamesFor(spec.TableName);
            assert.ok(keyNames, `Unexpected transaction table ${spec.TableName}`);
            const key = op === 'Put' ? Object.fromEntries(keyNames.map(k => [k, spec.Item[k]])) : spec.Key;
            const current = store.get(spec.TableName, key);
            const ok = op === 'Put'
              ? evaluateCondition(current ?? {}, spec.ConditionExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues)
              : !!current && evaluateCondition(current, spec.ConditionExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues);
            return { op, spec, key, keyNames, current, ok };
          });
          // DynamoDB reports one reason per item, in request order.
          if (staged.some(s => !s.ok)) throw Object.assign(conditionalFailure('TransactionCanceledException'), { CancellationReasons: staged.map(s => ({ Code: s.ok ? 'None' : 'ConditionalCheckFailed' })) });
          for (const s of staged) {
            if (s.op === 'ConditionCheck') continue;
            if (s.op === 'Put') store.put(s.spec.TableName, s.spec.Item, s.keyNames);
            else applyUpdate(s.current, s.spec.UpdateExpression, s.spec.ExpressionAttributeNames, s.spec.ExpressionAttributeValues);
          }
          return {};
        }
        throw new Error(`Unexpected command ${kind}`);
      } };
    });
    const audits = [];
    mock.method(audit, 'writeAuditLog', async (_actor, _patient, action) => { audits.push(action); });
    mock.method(aws, 'getRegionalS3Client', () => ({ send: async () => ({}) }));
    mock.method(notifications, 'sendNotification', async () => {});
    mock.method(eventBus, 'publishEvent', async () => {});
    const realFetch = globalThis.fetch;
    mock.method(globalThis, 'fetch', (url, options) => {
      assert.ok(String(url).startsWith('http://127.0.0.1:'), 'Provider fetch forbidden'); return realFetch(url, options);
    });
    const router = require('./dist/doctor-service/src/modules/clinical/clinical.routes.js').default;
    const app = express(); app.use(express.json()); app.use(router);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const call = (actor, method, path, body) => realFetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', 'x-user-region': region, Authorization: `Bearer ${region}:${actor}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const rx1 = () => store.get(RX, { prescriptionId: 'rx-1' });
    try {
      // ── Reads: a patient only sees their own prescriptions; a clinician needs ownership or a care relationship ──
      seed();
      assert.equal((await call('pat-2', 'GET', '/prescriptions?patientId=pat-1')).status, 403, 'D1: patient must not read another patient');
      assert.equal((await call('pat-1', 'GET', '/prescriptions?doctorId=doc-1')).status, 403, 'patient must not list by doctor');
      assert.equal((await call('doc-2', 'GET', '/prescriptions?patientId=pat-1')).status, 403, 'unrelated clinician denied');
      assert.equal((await call('doc-2', 'GET', '/prescriptions?doctorId=doc-1')).status, 403, 'clinician cannot list another clinician');
      const own = await call('pat-1', 'GET', '/prescriptions?patientId=pat-1');
      assert.equal(own.status, 200);
      assert.deepEqual((await own.json()).prescriptions.map(rx => rx.prescriptionId), ['rx-1']);
      assert.equal((await call('doc-3', 'GET', '/prescriptions?patientId=pat-1')).status, 200, 'treating clinician allowed');
      assert.equal((await call('doc-1', 'GET', '/prescriptions?doctorId=doc-1')).status, 200, 'prescriber lists own');
      assert.equal((await call('doc-1', 'GET', '/prescription?patientId=pat-1')).status, 403, 'prescribing alone is not a standing care relationship');

      // ── Refill: owner patient only (or prescriber); one decrement, one bill, payment reset ──
      seed();
      assert.equal((await call('pat-2', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 403);
      assert.equal((await call('doc-2', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 403);
      assert.equal(rx1().refillsRemaining, 2); assert.equal(store.bills().length, 0);
      const refill = await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' });
      assert.equal(refill.status, 200);
      assert.deepEqual(await refill.json(), { message: 'Refill authorized', status: 'PENDING' }, 'frontend contract refillAcknowledged');
      assert.equal(rx1().refillsRemaining, 1);
      assert.equal(rx1().paymentStatus, 'UNPAID', 'D3: refill must require a new payment');
      assert.equal(store.bills().length, 1);
      assert.equal(store.bills()[0].patientId, 'pat-1'); assert.equal(store.bills()[0].type, 'PHARMACY');
      const replay = await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' });
      assert.equal(replay.status, 409, 'replayed refill must not bill again');
      assert.equal(rx1().refillsRemaining, 1); assert.equal(store.bills().length, 1);

      seed();
      const racing = await Promise.all([1, 2, 3].map(() => call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })));
      assert.deepEqual(racing.map(r => r.status).sort(), [200, 409, 409], 'D3: concurrent refills are atomic');
      for (const loser of racing.filter(r => r.status === 409)) {
        assert.doesNotMatch((await loser.json()).error, /already processed/, 'A37: a refused request is never described as processed');
      }
      assert.equal(rx1().refillsRemaining, 1); assert.equal(store.bills().length, 1);

      seed({ refillsRemaining: 0 });
      assert.equal((await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 400);
      assert.equal(store.bills().length, 0);
      seed({ status: 'READY_FOR_PICKUP' });
      assert.equal((await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 409, 'no refill before current fill is dispensed');
      seed();
      assert.equal((await call('doc-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 200, 'prescriber may refill');
      assert.equal((await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'missing' })).status, 404);

      // ── Pickup code: owner only, paid only, never re-opens a dispensed fill ──
      seed({ status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' });
      assert.equal((await call('pat-2', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 403);
      assert.equal((await call('doc-2', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 403);
      const qr = await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' });
      assert.equal(qr.status, 200); assert.deepEqual(await qr.json(), { qrPayload: 'PICKUP-rx-1' });
      seed({ status: 'PENDING', paymentStatus: 'UNPAID' });
      assert.equal((await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 402);
      seed({ status: 'DISPENSED', paymentStatus: 'PAID' });
      assert.equal((await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 409, 'D2: dispensed fill cannot be reopened');
      assert.equal(rx1().status, 'DISPENSED');

      // ── Dispense: exactly once ──
      seed({ status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' });
      const dispenses = await Promise.all([1, 2].map(() => call('doc-2', 'POST', '/pharmacy/fulfill', { token: 'PICKUP-rx-1' })));
      // As with cancel vs dispense below, the loser gets 409 from the write condition or 400 if it read after the winner.
      const dispenseStatuses = dispenses.map(r => r.status);
      assert.equal(dispenseStatuses.filter(status => status === 200).length, 1, `D5: concurrent dispense is atomic: ${dispenseStatuses}`);
      assert.ok(dispenseStatuses.every(status => [200, 400, 409].includes(status)), `D5: unexpected statuses ${dispenseStatuses}`);
      assert.equal(rx1().status, 'DISPENSED');
      assert.equal((await call('pat-1', 'POST', '/pharmacy/fulfill', { token: 'PICKUP-rx-2' })).status, 403, 'patients cannot dispense');

      // ── Generic status update: prescriber only, no payment/cancellation bypass ──
      seed({ status: 'ISSUED', paymentStatus: 'UNPAID' });
      assert.equal((await call('doc-2', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 403);
      assert.equal((await call('pat-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 403);
      for (const status of ['READY_FOR_PICKUP', 'DISPENSED', 'CANCELLED', 'PAID', 'anything'])
        assert.equal((await call('doc-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status })).status, 400, `D4: ${status}`);
      assert.equal(rx1().status, 'ISSUED');
      assert.equal((await call('doc-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 200);
      assert.equal(rx1().status, 'ISSUED'); assert.equal(rx1().paymentStatus, 'UNPAID');
      seed({ status: 'PENDING', paymentStatus: 'PAID' });
      assert.equal((await call('doc-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 409,
        'a refill awaiting its own bill cannot be re-issued past payment');
      assert.equal(rx1().status, 'PENDING');
      seed({ status: 'DISPENSED' });
      assert.equal((await call('doc-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 409);
      assert.equal(rx1().status, 'DISPENSED');

      // ── A clinician whose verification lapsed loses mutation rights on their own prescriptions ──
      seed();
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'REVOKED' }, ['doctorId']);
      assert.equal((await call('doc-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 403);
      assert.equal(rx1().refillsRemaining, 2);
      assert.equal((await call('doc-1', 'GET', '/prescriptions?doctorId=doc-1')).status, 403, 'revoked clinician cannot list');
      assert.equal((await call('doc-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 403);
      seed({ status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' });
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'REVOKED' }, ['doctorId']);
      assert.equal((await call('doc-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 403);
      assert.equal((await call('doc-1', 'POST', '/pharmacy/fulfill', { token: 'PICKUP-rx-1' })).status, 403, 'unapproved clinician cannot dispense');
      assert.equal(rx1().status, 'READY_FOR_PICKUP');

      // ── Reads: ambiguous listings and incomplete verification are refused ──
      seed();
      assert.equal((await call('doc-1', 'GET', '/prescriptions?patientId=pat-1&doctorId=doc-1')).status, 400, 'both ids are ambiguous');
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'APPROVED', isIdentityVerified: false }, ['doctorId']);
      assert.equal((await call('doc-1', 'GET', '/prescriptions?doctorId=doc-1')).status, 403, 'APPROVED without identity verification');
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-3', verificationStatus: 'REVOKED', isIdentityVerified: true }, ['doctorId']);
      assert.equal((await call('doc-3', 'GET', '/prescriptions?patientId=pat-1')).status, 403, 'revoked treating clinician');

      // ── A legacy refill still carrying its previous fill's PAID flag must pay its refill bill first ──
      seed({ status: 'PENDING', paymentStatus: 'PAID' });
      assert.equal((await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 409);
      assert.equal(rx1().status, 'PENDING');

      // ── A transient transaction conflict is a retryable failure, never "already processed" ──
      seed();
      store.transientFailures = 1;
      assert.equal((await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 500);
      assert.equal(rx1().refillsRemaining, 2); assert.equal(store.bills().length, 0);
      assert.equal((await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' })).status, 200, 'retry succeeds');

      // ── Cancel: approved prescriber only; closes unpaid bills, flags paid ones, never overrides a dispense ──
      const bill = (billId, changes = {}) => store.put(BILLS, { billId, referenceId: 'rx-1', patientId: 'pat-1', status: 'PENDING', type: 'PHARMACY', ...changes }, ['billId']);
      const billRow = billId => store.get(BILLS, { billId });
      seed({ status: 'ISSUED', paymentStatus: 'UNPAID' });
      bill('bill-1'); bill('bill-other', { referenceId: 'rx-2', patientId: 'pat-2' });
      assert.equal((await call('doc-2', 'PUT', '/prescriptions/rx-1/cancel')).status, 403, 'another clinician cannot cancel');
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'REVOKED' }, ['doctorId']);
      assert.equal((await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel')).status, 403, 'revoked prescriber cannot cancel');
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'APPROVED', isIdentityVerified: true }, ['doctorId']);
      assert.equal(rx1().status, 'ISSUED');
      assert.equal((await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel')).status, 200);
      assert.equal(rx1().status, 'CANCELLED');
      assert.equal(billRow('bill-1').status, 'CANCELLED', 'an unpaid bill cannot be paid after cancellation');
      assert.equal(billRow('bill-other').status, 'PENDING', 'other prescriptions are untouched');
      assert.equal((await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel')).status, 400, 'already cancelled');
      for (const status of ['DISPENSED', 'PICKED_UP']) {
        seed({ status, paymentStatus: 'PAID' });
        const cancelDispensed = await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel');
        assert.equal(cancelDispensed.status, 400, `a ${status} fill was handed over and cannot be cancelled`);
        assert.equal(rx1().status, status); assert.equal(rx1().cancelledAt, undefined);
      }
      seed({ status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' });
      bill('bill-1', { status: 'PAID' });
      assert.equal((await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel')).status, 200);
      assert.equal(billRow('bill-1').status, 'PAID');
      assert.equal(billRow('bill-1').reviewReason, 'PRESCRIPTION_CANCELLED_AFTER_PAYMENT', 'captured money is flagged for refund review');
      seed({ status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' });
      const [cancelResult, dispenseResult] = await Promise.all([
        call('doc-1', 'PUT', '/prescriptions/rx-1/cancel'), call('doc-2', 'POST', '/pharmacy/fulfill', { token: 'PICKUP-rx-1' })]);
      // The loser is rejected by the write condition (409) or, if it read after the winner finished, by the status check (400).
      const statuses = [cancelResult.status, dispenseResult.status];
      assert.equal(statuses.filter(status => status === 200).length, 1, `cancel and dispense cannot both win: ${statuses}`);
      assert.ok(statuses.every(status => [200, 400, 409].includes(status)), `unexpected statuses ${statuses}`);
      assert.equal(rx1().status, dispenseResult.status === 200 ? 'DISPENSED' : 'CANCELLED');

      // ── Legacy refill requests: the retired Lambda (and the old unguarded PUT) set REFILL_REQUESTED with no bill, no
      // decrement and no status check. dispensedAt/fulfilledAt are never cleared, so they only prove that SOME earlier fill
      // was handed over; the ledger shows whether a later fill was billed and never collected. Anything that is not a clean
      // ledger goes to a person. ──
      const DISPENSED_AT = '2026-01-05T00:00:00Z';
      const firstFill = (changes = {}) => bill('first-fill', { status: 'PAID', createdAt: '2026-01-01T00:00:00Z', ...changes });
      const laterBill = (billId, status, changes = {}) => bill(billId, { status, createdAt: '2026-02-01T00:00:00Z', ...changes });
      const legacy = (overrides = {}) => seed({ status: 'REFILL_REQUESTED', paymentStatus: 'PAID', ...overrides });
      const refillAs = actor => call(actor, 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' });
      const bills = () => store.bills().map(b => [b.billId, b.status]).sort();
      const refusedUnchanged = async (actor, label, pattern) => {
        const before = structuredClone(rx1()), billsBefore = bills();
        const response = await refillAs(actor);
        assert.equal(response.status, 409, label);
        if (pattern) assert.match((await response.json()).error, pattern, label);
        assert.deepEqual(rx1(), before, `${label}: prescription unchanged`);
        assert.deepEqual(bills(), billsBefore, `${label}: no bill created or changed`);
      };
      // A11: a dispensed fill with no later bill is a genuine refill request: bill once, decrement once.
      for (const evidence of [{ dispensedAt: DISPENSED_AT }, { fulfilledAt: DISPENSED_AT }]) {
        legacy(evidence); firstFill();
        assert.equal((await call('doc-1', 'PUT', '/prescription', { prescriptionId: 'rx-1', status: 'ISSUED' })).status, 409,
          'a legacy refill request cannot be issued past billing');
        assert.equal(rx1().status, 'REFILL_REQUESTED');
        assert.notEqual((await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 200);
        const approved = await refillAs('doc-1');
        assert.equal(approved.status, 200, 'R4-1: the prescriber approves a dispensed legacy refill');
        assert.deepEqual(await approved.json(), { message: 'Refill authorized', status: 'PENDING' });
        assert.equal(rx1().status, 'PENDING'); assert.equal(rx1().paymentStatus, 'UNPAID'); assert.equal(rx1().refillsRemaining, 1);
        assert.deepEqual(bills(), [['first-fill', 'PAID'], ['refill-rx-1-2', 'PENDING']]);
      }
      // A23: the LATEST hand-over decides. Lambda pickup, then a paid refill, then a dispense by this service: a new refill.
      legacy({ fulfilledAt: '2026-01-05T00:00:00Z', dispensedAt: '2026-01-15T00:00:00Z' }); firstFill();
      bill('paid-refill', { status: 'PAID', createdAt: '2026-01-10T00:00:00Z' });
      assert.equal((await refillAs('doc-1')).status, 200); assert.equal(rx1().status, 'PENDING');
      // A12 (V1): an earlier fill was dispensed, then an old-style refill was billed and PAID but never collected.
      legacy({ dispensedAt: DISPENSED_AT }); firstFill(); laterBill('old-refill', 'PAID');
      audits.length = 0;
      let restored = await refillAs('doc-1');
      assert.equal(restored.status, 200, 'V1: a paid, uncollected later fill is restored, not billed again');
      assert.deepEqual(await restored.json(), { message: 'Previous fill restored', status: 'ISSUED', paymentStatus: 'PAID' });
      assert.equal(rx1().status, 'ISSUED'); assert.equal(rx1().paymentStatus, 'PAID'); assert.equal(rx1().refillsRemaining, 2);
      assert.deepEqual(bills(), [['first-fill', 'PAID'], ['old-refill', 'PAID']], 'V1: no second charge');
      assert.deepEqual(audits, ['RESTORE_UNCOLLECTED_FILL']);
      assert.equal((await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 200);
      // A12 (V3): the uncollected fill's own bill is still payable -> restore UNPAID so that bill is the one paid.
      for (const evidence of [{ dispensedAt: DISPENSED_AT }, {}]) {
        legacy({ paymentStatus: 'PAID', refillsRemaining: 0, ...evidence });
        if (evidence.dispensedAt) firstFill();
        laterBill('open-bill', 'PENDING');
        restored = await refillAs('pat-1');
        assert.equal(restored.status, 200);
        assert.deepEqual(await restored.json(), { message: 'Previous fill restored', status: 'ISSUED', paymentStatus: 'UNPAID' });
        assert.equal(rx1().status, 'ISSUED'); assert.equal(rx1().paymentStatus, 'UNPAID', 'V3: the open bill must be paid first');
        assert.equal(rx1().refillsRemaining, 0);
        assert.equal(store.bills().filter(b => b.status === 'PENDING').length, 1, 'V3: exactly one payable bill');
        assert.equal((await call('pat-1', 'POST', '/pharmacy/generate-qr', { prescriptionId: 'rx-1' })).status, 402);
      }
      // A19: no bill at all (pre-ledger era, or bills hidden by erasure): a PAID flag alone is never trusted.
      for (const paymentStatus of ['PAID', 'UNPAID', undefined]) {
        legacy({ paymentStatus, refillsRemaining: 0 });
        await refusedUnchanged('pat-1', `A19: no bill, paymentStatus ${paymentStatus}`);
        legacy({ paymentStatus, dispensedAt: DISPENSED_AT });
        await refusedUnchanged('doc-1', `A19: dispensed, no bill, paymentStatus ${paymentStatus}`);
      }
      // A18 (V6-1, V6-2): refunded, disputed, cancelled or review-flagged money is never a payment for this fill.
      for (const [label, shape] of [
        ['only bill refunded', () => { legacy(); laterBill('b0', 'REFUNDED'); }],
        ['only bill disputed', () => { legacy(); laterBill('b0', 'DISPUTED'); }],
        ['only bill cancelled', () => { legacy(); laterBill('b0', 'CANCELLED'); }],
        ['later bill disputed after a dispense', () => { legacy({ dispensedAt: DISPENSED_AT }); firstFill(); laterBill('b1', 'DISPUTED'); }],
        ['earlier bill refunded', () => { legacy({ dispensedAt: DISPENSED_AT }); firstFill({ status: 'REFUNDED' }); }],
        ['paid bill flagged for refund review', () => { legacy(); laterBill('b0', 'PAID', { reviewReason: 'PRESCRIPTION_NOT_PAYABLE' }); }],
        ['two open bills', () => { legacy({ dispensedAt: DISPENSED_AT }); firstFill(); laterBill('open-a', 'PENDING'); laterBill('open-b', 'PAID', { createdAt: '2026-02-02T00:00:00Z' }); }],
        ['undated bill', () => { legacy({ dispensedAt: DISPENSED_AT }); firstFill({ createdAt: undefined }); }],
        // A20 (V6-3): an unpaid bill from before the last hand-over is an old debt; a new bill would make two payable bills.
        ['unpaid bill before the hand-over', () => { legacy({ dispensedAt: DISPENSED_AT }); firstFill(); bill('old-debt', { status: 'PENDING', createdAt: '2026-01-03T00:00:00Z' }); }],
      ]) {
        shape();
        await refusedUnchanged('doc-1', `A18/A20: ${label}`, /review/);
      }
      // A20: a normal dispensed prescription with an outstanding bill is not billed again.
      seed(); bill('old-debt', { status: 'PENDING', createdAt: '2026-01-03T00:00:00Z' });
      await refusedUnchanged('pat-1', 'A20: outstanding bill before a new refill', /outstanding bill.*Billing/);
      // A21 (V6-4): an erased patient's prescription is never refilled and never writes their id into a new bill.
      for (const shape of [() => seed({ patientName: 'ANONYMIZED_GDPR' }), () => legacy({ patientName: 'ANONYMIZED_GDPR', dispensedAt: DISPENSED_AT })]) {
        shape();
        await refusedUnchanged('doc-1', 'A21: erased patient', /erasure/);
      }
      // A5: other patients and other clinicians.
      legacy(); laterBill('b0', 'PAID');
      assert.equal((await refillAs('pat-2')).status, 403);
      assert.equal((await refillAs('doc-2')).status, 403);
      assert.equal(rx1().status, 'REFILL_REQUESTED');
      // A3/A22: a cancelled prescription is refused with the reason, whatever its status says.
      for (const overrides of [{ status: 'REFILL_REQUESTED' }, { status: 'REFILL_REQUESTED', dispensedAt: DISPENSED_AT }, { status: 'DISPENSED' },
        { status: 'CANCELLED' }, { status: 'ISSUED' }]) {
        seed({ paymentStatus: 'PAID', cancelledAt: '2026-01-02T00:00:00Z', ...overrides });
        await refusedUnchanged('doc-1', `A22: cancelled ${overrides.status}`, /cancelled/);
      }
      // A15: every competing write between the read and the write makes it fail with no mutation.
      const competing = {
        'concurrent cancel': rx => Object.assign(rx, { cancelledAt: '2026-03-01T00:00:00Z' }),
        'concurrent status change': rx => Object.assign(rx, { status: 'READY_FOR_PICKUP' }),
        'concurrent dispense (dispensedAt)': rx => Object.assign(rx, { dispensedAt: '2026-03-01T00:00:00Z' }),
        'concurrent pickup (fulfilledAt)': rx => Object.assign(rx, { fulfilledAt: '2026-03-01T00:00:00Z' }),
        'concurrent erasure': rx => Object.assign(rx, { patientName: 'ANONYMIZED_GDPR' }),
      };
      for (const [name, change] of Object.entries(competing)) {
        for (const [shape, setup] of [
          ['restore paid', () => { legacy(); laterBill('paid-bill', 'PAID'); }],
          ['restore unpaid', () => { legacy(); laterBill('open-bill', 'PENDING'); }],
          ['billed refill', () => { legacy({ dispensedAt: DISPENSED_AT }); firstFill(); }],
        ]) {
          setup();
          const before = structuredClone(rx1());
          store.beforeUpdate = store.beforeTransact = () => change(rx1());
          const result = await refillAs('doc-1');
          store.beforeUpdate = store.beforeTransact = null;
          assert.equal(result.status, 409, `${shape}: ${name}`);
          assert.match((await result.json()).error, /changed while the refill was being requested/, `A37: ${shape}: ${name}`);
          assert.equal(rx1().status, change(structuredClone(before)).status, `${shape}: ${name} leaves the competing state`);
          assert.equal(rx1().refillsRemaining, before.refillsRemaining);
          assert.ok(!store.bills().some(b => b.billId.startsWith('refill-')), `${shape}: ${name} creates no bill`);
        }
      }
      // A12: a payment landing on the open bill between read and restore makes the restore fail (it would set UNPAID).
      legacy(); laterBill('open-bill', 'PENDING');
      store.beforeTransact = () => { billRow('open-bill').status = 'PAID'; };
      assert.equal((await refillAs('pat-1')).status, 409);
      store.beforeTransact = null;
      assert.equal(rx1().status, 'REFILL_REQUESTED');

      // ── Cancel is pinned to the state it read: a refill committed meanwhile makes it fail, not strand the new bill ──
      const refillMeanwhile = status => () => {
        Object.assign(rx1(), { status, paymentStatus: 'UNPAID', refillsRemaining: 1 });
        bill('refill-rx-1-2');
      };
      for (const status of ['PENDING', 'READY_FOR_PICKUP']) {
        seed({ status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' });
        store.beforeTransact = refillMeanwhile(status);
        assert.equal((await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel')).status, 409, `refill committed meanwhile (${status})`);
        assert.equal(rx1().status, status);
        assert.equal(billRow('refill-rx-1-2').status, 'PENDING');
      }
      // A refill bill the patient index has not replicated yet is still closed.
      seed({ status: 'PENDING', paymentStatus: 'UNPAID', refillsRemaining: 1 });
      bill('refill-rx-1-2', { hiddenFromIndex: true });
      assert.equal((await call('doc-1', 'PUT', '/prescriptions/rx-1/cancel')).status, 200);
      assert.equal(billRow('refill-rx-1-2').status, 'CANCELLED', 'deterministic refill bill found despite index lag');

      // ── Deny refill (T3-12 option A1): approved prescriber only, PENDING only, refill bill unpaid with no payment
      // started; one transaction returns the prescription to its dispensed fill and cancels the bill. The refill the
      // request used is not restored (owner default 2026-12-12), so the next refill gets a new bill id. ──
      const PATIENTS = process.env.TABLE_PATIENTS;
      const pendingRefill = (rxChanges = {}, billChanges = {}) => {
        seed({ status: 'PENDING', paymentStatus: 'UNPAID', refillsRemaining: 1, dispensedAt: '2026-01-05T00:00:00Z', ...rxChanges });
        bill('refill-rx-1-2', { amount: 10, createdAt: '2026-02-01T00:00:00Z', ...billChanges });
        store.put(PATIENTS, { patientId: 'pat-1', email: 'patient@example.test' }, ['patientId']);
      };
      const deny = (actor, body = { prescriptionId: 'rx-1' }) => call(actor, 'POST', '/pharmacy/deny-refill', body);
      const notices = () => notifications.sendNotification.mock.calls.map(c => c.arguments[0]);
      // The notice is sent after the response. With an expected total, wait for it (a slow store must not fail the test).
      const settle = async expectedNotices => {
        for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
        for (let i = 0; i < 300 && expectedNotices !== undefined && notices().length < expectedNotices; i++) await new Promise(resolve => setTimeout(resolve, 10));
      };
      const denyRefused = async (actor, expected, label, body) => {
        const before = structuredClone(rx1()), billBefore = structuredClone(billRow('refill-rx-1-2'));
        const response = await deny(actor, body);
        assert.equal(response.status, expected, label);
        assert.deepEqual(rx1(), before, `${label}: prescription unchanged`);
        assert.deepEqual(billRow('refill-rx-1-2'), billBefore, `${label}: bill unchanged`);
        return response;
      };
      // Who may decline: patients are refused by the clinical write blockade, other or lapsed clinicians by the handler.
      pendingRefill();
      await denyRefused('pat-1', 403, 'deny: the patient cannot decline');
      await denyRefused('doc-2', 403, 'deny: another clinician cannot decline');
      await denyRefused('doc-3', 403, 'deny: a treating clinician who did not prescribe cannot decline');
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'REVOKED' }, ['doctorId']);
      await denyRefused('doc-1', 403, 'deny: a revoked prescriber cannot decline');
      store.put(process.env.DYNAMO_TABLE, { doctorId: 'doc-1', verificationStatus: 'APPROVED', isIdentityVerified: true }, ['doctorId']);
      await denyRefused('doc-1', 400, 'deny: the body is validated', {});
      await denyRefused('doc-1', 400, 'deny: an empty id is refused', { prescriptionId: '  ' });
      assert.equal((await deny('doc-1', { prescriptionId: 'missing' })).status, 404);
      // Only a PENDING, uncancelled refill.
      for (const status of ['ISSUED', 'READY_FOR_PICKUP', 'DISPENSED', 'PICKED_UP', 'REFILL_REQUESTED', 'CANCELLED']) {
        pendingRefill({ status });
        await denyRefused('doc-1', 409, `deny: a ${status} prescription has no refill to decline`);
      }
      pendingRefill({ cancelledAt: '2026-02-02T00:00:00Z' });
      await denyRefused('doc-1', 409, 'deny: a cancelled prescription');
      // Only while no payment has started for the refill bill, and only for the bill this refill created.
      for (const [label, changes] of [
        ['payment attempt reserved', { paymentAttemptId: 'test-attempt' }],
        ['payment intent recorded', { paymentAttemptId: 'test-attempt', paymentIntentId: 'pi_test' }],
        ['intent without attempt (legacy)', { paymentIntentId: 'pi_test' }],
        ['bill already paid', { status: 'PAID', paymentIntentId: 'pi_test' }],
        ['bill under refund review', { reviewReason: 'PRESCRIPTION_NOT_PAYABLE' }],
        ['bill already cancelled', { status: 'CANCELLED' }],
        ['bill refunded', { status: 'REFUNDED' }],
        ['bill of another patient', { patientId: 'pat-2' }],
        ['bill of another prescription', { referenceId: 'rx-2' }],
      ]) {
        pendingRefill({}, changes);
        await denyRefused('doc-1', 409, `deny: ${label}`);
      }
      pendingRefill(); store.tables.delete(`${BILLS}|${JSON.stringify({ billId: 'refill-rx-1-2' })}`);
      assert.equal((await deny('doc-1')).status, 409, 'deny: no refill bill to cancel goes to review');
      assert.equal(rx1().status, 'PENDING');
      pendingRefill({ refillsRemaining: undefined });
      await denyRefused('doc-1', 409, 'deny: a refill without a count cannot name its bill');

      pendingRefill(); store.transientFailures = 1;
      await denyRefused('doc-1', 409, 'deny: another write in progress asks for a retry, not a server error');
      store.transientFailures = 0;

      // The prescriber declines: one transaction, the used refill is not restored, the patient is told.
      pendingRefill({}, { hiddenFromIndex: true });
      audits.length = 0;
      const callsBefore = notices().length;
      const denied = await deny('doc-1');
      assert.equal(denied.status, 200, 'deny: the prescriber declines a refill awaiting payment');
      const deniedBody = await denied.json();
      assert.equal(deniedBody.status, 'DISPENSED'); assert.equal(deniedBody.prescriptionId, 'rx-1');
      assert.equal(rx1().status, 'DISPENSED', 'back to the dispensed fill it came from');
      assert.equal(rx1().refillDeniedBy, 'doc-1'); assert.equal(typeof rx1().refillDeniedAt, 'string');
      assert.equal(rx1().refillsRemaining, 1, 'the used refill is not restored (documented decision)');
      assert.equal(rx1().dispensedAt, '2026-01-05T00:00:00Z', 'the hand-over evidence is kept');
      assert.equal(rx1().cancelledAt, undefined);
      assert.equal(billRow('refill-rx-1-2').status, 'CANCELLED', 'the unpaid refill bill can no longer be paid');
      assert.equal(billRow('refill-rx-1-2').cancelReason, 'REFILL_DENIED');
      assert.deepEqual(audits, ['DENY_REFILL']);
      await settle(callsBefore + 1);
      const notice = notices().slice(callsBefore);
      assert.equal(notice.length, 1, 'the patient is told once');
      assert.equal(notice[0].recipientEmail, 'patient@example.test');
      assert.doesNotMatch(notice[0].message, /phi:|undefined/);
      // Replay and double submit: the first decline wins, nothing changes again.
      await denyRefused('doc-1', 409, 'deny: replay');
      assert.deepEqual(audits, ['DENY_REFILL']);
      // A later refill gets a new bill id (the count moved on), so the cancelled bill is never reused.
      const nextRefill = await call('pat-1', 'POST', '/pharmacy/request-refill', { prescriptionId: 'rx-1' });
      assert.equal(nextRefill.status, 200, 'the patient may request again after a decline');
      assert.equal(billRow('refill-rx-1-1').status, 'PENDING');
      assert.equal(billRow('refill-rx-1-2').status, 'CANCELLED');
      assert.equal(rx1().refillsRemaining, 0);

      pendingRefill();
      const racingDenies = await Promise.all([1, 2].map(() => deny('doc-1')));
      assert.deepEqual(racingDenies.map(r => r.status).sort(), [200, 409], 'deny: concurrent declines are atomic');
      assert.equal(billRow('refill-rx-1-2').status, 'CANCELLED');

      // Competing writes between the read and the transaction fail the decline and leave the competing state.
      for (const [label, change, expectRx] of [
        ['payment attempt reserved meanwhile', () => { billRow('refill-rx-1-2').paymentAttemptId = 'test-attempt'; }, 'PENDING'],
        ['payment captured meanwhile', () => { Object.assign(billRow('refill-rx-1-2'), { status: 'PAID', paymentIntentId: 'pi_test' }); }, 'PENDING'],
        ['cancelled meanwhile', () => { Object.assign(rx1(), { cancelledAt: '2026-03-01T00:00:00Z' }); }, 'PENDING'],
        ['paid and made collectable meanwhile', () => { Object.assign(rx1(), { status: 'READY_FOR_PICKUP', paymentStatus: 'PAID' }); }, 'READY_FOR_PICKUP'],
        ['patient erased meanwhile', () => { Object.assign(rx1(), { patientName: 'ANONYMIZED_GDPR' }); }, 'PENDING'],
      ]) {
        pendingRefill();
        audits.length = 0;
        store.beforeTransact = change;
        const raced = await deny('doc-1');
        store.beforeTransact = null;
        assert.equal(raced.status, 409, `deny: ${label}`);
        assert.match((await raced.json()).error, /changed while the refill was being declined/, label);
        assert.equal(rx1().status, expectRx, `${label}: prescription keeps the competing state`);
        assert.equal(rx1().refillDeniedAt, undefined, `${label}: not marked declined`);
        assert.notEqual(billRow('refill-rx-1-2').status, 'CANCELLED', `${label}: bill not cancelled`);
        assert.deepEqual(audits, [], `${label}: nothing audited`);
      }

      // The decline never depends on email: an unavailable mail service or an undecryptable address still answers 200.
      pendingRefill();
      notifications.sendNotification.mock.mockImplementation(async () => { throw new Error('test: email unavailable'); });
      assert.equal((await deny('doc-1')).status, 200, 'deny: email failure does not fail the decline');
      notifications.sendNotification.mock.mockImplementation(async () => {});
      await settle();
      pendingRefill();
      store.put(PATIENTS, { patientId: 'pat-1', email: 'phi:not-decryptable' }, ['patientId']);
      const sentBefore = notices().length;
      assert.equal((await deny('doc-1')).status, 200, 'deny: an unreadable address does not fail the decline');
      await settle();
      assert.ok(notices().slice(sentBefore).every(n => !String(n.recipientEmail).startsWith('phi:')), 'never mails ciphertext');

      // ── The generic patient clinical-write blockade stays intact everywhere else ──
      seed();
      for (const [method, path, body] of [
        ['POST', '/prescription', { doctorId: 'pat-1', patientId: 'pat-1', medication: 'test-med' }],
        ['PUT', '/prescriptions/rx-1/cancel'],
        ['POST', '/pharmacy/deny-refill', { prescriptionId: 'rx-1' }],
        ['POST', '/lab/orders', { patientId: 'pat-1' }],
        ['POST', '/referrals', { patientId: 'pat-1' }],
      ]) assert.equal((await call('pat-1', method, path, body)).status, 403, `${method} ${path}`);
      assert.equal(rx1().status, 'DISPENSED'); assert.equal(store.bills().length, 0);
    } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
  });
}
