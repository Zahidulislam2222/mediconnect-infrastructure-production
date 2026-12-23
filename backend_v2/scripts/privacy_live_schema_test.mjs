// Export and approved erasure against a DynamoDB fake that enforces the LIVE key schemas (T8-44, 2026-12-05).
// The other privacy tests answer every command, so code that queried indexes the tables do not have passed them while
// every live export failed with 503. Fixture: scripts/fixtures/live-dynamodb-keys.json, recorded read-only with
// DescribeTable in both regions (memory/privacy-tables-20261205/record_live_keys.py).
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
// The live table names per setting (fixture, not literals: the configuration boundary keeps resource names out of
// source) so the fake can apply each table's schema.
const LIVE_TABLES = JSON.parse(await readFile(new URL('./fixtures/live-table-settings.json', import.meta.url), 'utf8')).settings;
Object.assign(process.env, LIVE_TABLES);
const SCHEMA = JSON.parse(await readFile(new URL('./fixtures/live-dynamodb-keys.json', import.meta.url), 'utf8')).tables;

const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const express = require('express');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const { GoogleAuth } = require('google-auth-library');
const { S3Client } = require('@aws-sdk/client-s3');
const { deleteProfile, exportPatientData } = require('./dist/patient-service/src/controllers/patient.controller.js');
const { PATIENT_ROWS_TABLES } = require('./dist/shared/patient-data-tables.js');
const kms = require('./dist/shared/kms-crypto.js');

const PATIENT = 'test-patient';
const dynamoError = (name, message) => Object.assign(new Error(message), { name });

function schemaOf(table) {
  const schema = SCHEMA[table];
  if (!schema) throw dynamoError('ResourceNotFoundException', `Requested resource not found: ${table}`);
  return schema;
}
function assertKey(table, key) {
  const expected = [...schemaOf(table).key].sort();
  if (JSON.stringify(Object.keys(key ?? {}).sort()) !== JSON.stringify(expected)) {
    throw dynamoError('ValidationException', `The provided key element does not match the schema of ${table}`);
  }
}
function assertItemKey(table, item) {
  for (const attribute of schemaOf(table).key) {
    if (item?.[attribute] === undefined) throw dynamoError('ValidationException', `Missing the key ${attribute} in the item`);
  }
}
/** Validates one command the way DynamoDB would for these tables. */
function validate(command) {
  const kind = command.constructor.name;
  const input = command.input;
  if (kind === 'BatchWriteCommand') {
    for (const [table, requests] of Object.entries(input.RequestItems)) {
      for (const request of requests) {
        if (request.DeleteRequest) assertKey(table, request.DeleteRequest.Key);
        if (request.PutRequest) assertItemKey(table, request.PutRequest.Item);
      }
    }
    return;
  }
  if (kind === 'TransactWriteCommand') {
    for (const item of input.TransactItems) {
      const [operation, body] = Object.entries(item)[0];
      if (operation === 'Put') assertItemKey(body.TableName, body.Item); else assertKey(body.TableName, body.Key);
    }
    return;
  }
  const schema = schemaOf(input.TableName);
  if (kind === 'QueryCommand') {
    const token = input.KeyConditionExpression.trim().split(/[\s=]/)[0];
    const attribute = input.ExpressionAttributeNames?.[token] ?? token;
    const hash = input.IndexName ? schema.indexes[input.IndexName] : schema.key[0];
    if (!hash) throw dynamoError('ValidationException', 'The table does not have the specified index: ' + input.IndexName);
    if (attribute !== hash) throw dynamoError('ValidationException', 'Query condition missed key schema element: ' + hash);
  }
  if (['GetCommand', 'DeleteCommand', 'UpdateCommand'].includes(kind)) assertKey(input.TableName, input.Key);
  if (kind === 'UpdateCommand') {
    // DynamoDB refuses to SET or REMOVE an attribute that is part of the primary key.
    const assigned = [...input.UpdateExpression.matchAll(/(?:^|,|\bSET\b|\bREMOVE\b)\s*([#\w.]+)\s*(?==|,|$)/gi)]
      .map(match => input.ExpressionAttributeNames?.[match[1]] ?? match[1]);
    const keyAttribute = assigned.find(name => schema.key.includes(name));
    if (keyAttribute) throw dynamoError('ValidationException', `Cannot update attribute ${keyAttribute}. This attribute is part of the key`);
  }
  if (kind === 'PutCommand') assertItemKey(input.TableName, input.Item);
}

/** Evaluates the condition forms these handlers use (=, contains, begins_with, attribute_[not_]exists, AND/OR). */
function matches(expression, values = {}, names = {}, row) {
  if (!expression) return true;
  const resolve = token => names[token] ?? token;
  const trim = raw => {
    let term = raw.trim();
    const count = (text, char) => text.split(char).length - 1;
    while (term.startsWith('(') && count(term, '(') > count(term, ')')) term = term.slice(1).trim();
    while (term.endsWith(')') && count(term, ')') > count(term, '(')) term = term.slice(0, -1).trim();
    return term;
  };
  return expression.split(/\s+OR\s+/i).some(disjunct => disjunct.split(/\s+AND\s+/i).every(raw => {
    const term = trim(raw);
    let match;
    if ((match = term.match(/^([#\w.]+)\s*=\s*(:\w+)$/))) return row[resolve(match[1])] === values[match[2]];
    if ((match = term.match(/^contains\(\s*([#\w.]+)\s*,\s*(:\w+)\s*\)$/))) {
      const value = row[resolve(match[1])];
      return (Array.isArray(value) || typeof value === 'string') && value.includes(values[match[2]]);
    }
    if ((match = term.match(/^begins_with\(\s*([#\w.]+)\s*,\s*(:\w+)\s*\)$/))) return String(row[resolve(match[1])] ?? '').startsWith(values[match[2]]);
    if ((match = term.match(/^attribute_exists\(\s*([#\w.]+)\s*\)$/))) return row[resolve(match[1])] !== undefined;
    if ((match = term.match(/^attribute_not_exists\(\s*([#\w.]+)\s*\)$/))) return row[resolve(match[1])] === undefined;
    throw new Error('test fake cannot evaluate: ' + raw);
  }));
}

const OTHER = 'test-other-patient';
// Appointments drive refund flows covered by privacy_http_test; the profile row is served by GetCommand below.
const UNSEEDED = new Set([LIVE_TABLES.TABLE_APPOINTMENTS, LIVE_TABLES.DYNAMO_TABLE]);
function seedRow(table, owner) {
  const row = { patientId: owner, senderId: owner, recipientId: 'test-clinician', participantIds: [owner, 'test-clinician'],
    sourcePatientId: owner, targetPatientId: `${owner}-linked`, subject: `Patient/${owner}` };
  if (table === LIVE_TABLES.TABLE_GRAPH) Object.assign(row, { PK: `PATIENT#${owner}`, SK: 'DOCTOR#test-clinician' });
  // Review 5: a record link names the staff member who made it.
  if (table === LIVE_TABLES.TABLE_MPI) Object.assign(row, { linkedBy: 'test-admin-6', linkType: 'duplicate' });
  const schema = SCHEMA[table];
  for (const attribute of [...schema.key, ...Object.values(schema.indexes)]) {
    if (row[attribute] === undefined) row[attribute] = `test-${attribute}-${owner}`;
  }
  return row;
}
const keyOf = (table, row) => JSON.stringify(SCHEMA[table].key.map(attribute => row[attribute]));

async function scenario(run, { approved }) {
  process.env.PRIVACY_EXECUTION_ENABLED = approved ? 'true' : 'false';
  const requestId = '00000000-0000-4000-8000-000000000001';
  const row = { patientId: PATIENT, name: 'Synthetic Person', isIdentityVerified: true, suspendedBy: 'test-admin-1', reactivatedBy: 'test-admin-2',
    erasureReviews: [{ requestId: 'older-request', decision: 'REFUSED', reviewedBy: 'test-admin-3' }],
    ...(approved ? { erasure: { requestId, requestedAt: new Date(Date.now() - 3600_000).toISOString(), completed: [], state: 'REVIEW_REQUIRED' },
      erasureApproval: { requestId, decision: 'APPROVED', reviewedBy: 'test-admin-4', policyVersion: process.env.PRIVACY_POLICY_VERSION, retainedCategories: ['medical', 'financial', 'audit', 'consent'] } }
      // Review 5 nit: the export scenario (not approved) carries a refused decision with its reviewer too.
      : { erasureApproval: { requestId: 'refused-request', decision: 'REFUSED', reviewedBy: 'test-admin-4' } }) };
  const commands = [];
  const rejected = [];
  // Every table the service names (except UNSEEDED) holds one row of this patient and one of another patient.
  const store = new Map();
  for (const table of new Set(Object.values(LIVE_TABLES))) {
    if (SCHEMA[table] && !UNSEEDED.has(table)) store.set(table, [seedRow(table, PATIENT), seedRow(table, OTHER)]);
  }
  const others = [...store].map(([table, rows]) => [table, structuredClone(rows[1])]);
  const touchedKeys = new Map(); // table -> keys written (deleted, updated or replaced)
  const touch = (table, key) => { const k = keyOf(table, key); touchedKeys.set(table, new Set([...(touchedKeys.get(table) ?? []), k])); return k; };
  const remove = (table, key) => { const k = touch(table, key); store.set(table, (store.get(table) ?? []).filter(candidate => keyOf(table, candidate) !== k)); };
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    commands.push(command);
    try { validate(command); } catch (error) { rejected.push(`${command.constructor.name} ${command.input.TableName ?? ''}: ${error.message}`); throw error; }
    const kind = command.constructor.name;
    const input = command.input;
    // Review 4 F2: the patient's subscription row carries the id of the administrator who froze it.
    if (kind === 'GetCommand' && input.TableName === LIVE_TABLES.TABLE_SUBSCRIPTIONS && input.Key.patientId === PATIENT) {
      return { Item: { patientId: PATIENT, planId: 'plus', status: 'active', adminFrozenAt: '2026-12-01T00:00:00Z', adminFrozenBy: 'test-admin-5' } };
    }
    if (kind === 'GetCommand') return { Item: input.TableName === LIVE_TABLES.DYNAMO_TABLE ? structuredClone(row) : undefined };
    if (input.ExpressionAttributeValues?.[':progress']) row.erasure = structuredClone(input.ExpressionAttributeValues[':progress']);
    if (kind === 'QueryCommand' || kind === 'ScanCommand') {
      const rows = (store.get(input.TableName) ?? []).filter(candidate =>
        matches(input.KeyConditionExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, candidate) &&
        matches(input.FilterExpression, input.ExpressionAttributeValues, input.ExpressionAttributeNames, candidate));
      return { Items: structuredClone(rows) };
    }
    if (kind === 'DeleteCommand') remove(input.TableName, input.Key);
    if (kind === 'UpdateCommand' && input.TableName !== LIVE_TABLES.DYNAMO_TABLE) touch(input.TableName, input.Key);
    if (kind === 'BatchWriteCommand') {
      for (const [table, requests] of Object.entries(input.RequestItems)) {
        for (const request of requests) if (request.DeleteRequest) remove(table, request.DeleteRequest.Key);
      }
    }
    if (kind === 'TransactWriteCommand') {
      for (const item of input.TransactItems) {
        if (item.Delete) remove(item.Delete.TableName, item.Delete.Key);
        if (item.Put) store.set(item.Put.TableName, [...(store.get(item.Put.TableName) ?? []), structuredClone(item.Put.Item)]);
      }
    }
    return {};
  } }));
  mock.method(aws, 'getSSMParameter', async () => 'sk_test_key');
  mock.method(require('./dist/shared/privacy-subscription.js'), 'endErasedPatientSubscriptions', async () => 0);
  mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-key' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  const realFetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, options);
    assert.ok(String(url).startsWith(process.env.PRIVACY_BQ_ENDPOINT));
    return new Response(JSON.stringify({ status: { state: 'DONE' }, jobComplete: true, schema: { fields: [] }, rows: [] }));
  });
  // A real client (export presigns download URLs locally, no request) whose network calls are stubbed.
  mock.method(aws, 'getRegionalS3Client', () => {
    const client = new S3Client({ region: 'eu-central-1', credentials: { accessKeyId: 'test-key-id', secretAccessKey: 'test-secret' } });
    client.send = async command => command.constructor.name === 'ListObjectVersionsCommand' ? { Versions: [], DeleteMarkers: [] } : {};
    return client;
  });
  mock.method(audit, 'writeAuditLog', async () => undefined);
  mock.method(aws, 'getRegionalCognitoClient', () => ({ send: async () => ({}) }));
  mock.method(aws, 'getRegionalSESClient', () => ({ send: async () => ({}) }));
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: PATIENT, region: 'EU' }; next(); });
  app.delete('/me', deleteProfile);
  app.get('/me/export', exportPatientData);
  app.use((_error, _req, res, _next) => res.status(500).json({ error: 'test controlled error' }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try { await run({ base: `http://127.0.0.1:${server.address().port}`, commands, rejected, row: () => row, store, others, touchedKeys }); }
  finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
}

const touched = (commands, table) => commands.filter(command =>
  command.input.TableName === table || Object.keys(command.input.RequestItems ?? {}).includes(table));
// Read through their own participant filters instead of patientId.
const OWN_FILTER = new Set([PATIENT_ROWS_TABLES.videoSessions, PATIENT_ROWS_TABLES.mpiLinks]);

test('export reads every patient table the way its live schema allows and returns only this patient', async () => {
  await scenario(async h => {
    const scans = LIVE_TABLES.TABLE_DICOM_STUDIES, keys = [`patient/${PATIENT}/scans/a.dcm`, `patient/${PATIENT}/scans/b.dcm`];
    h.store.set(scans, [...(h.store.get(scans) ?? []), { patientId: PATIENT, studyInstanceUID: 'test-study-files', s3Keys: keys }]);
    const records = LIVE_TABLES.TABLE_EHR; // one with a file, one that is only an entry (a scan's record, a coded result)
    h.store.set(records, [...(h.store.get(records) ?? []), { patientId: PATIENT, recordId: 'test-with-file', s3Key: `${PATIENT}/x.pdf` }, { patientId: PATIENT, recordId: 'test-entry-only' }]);
    const response = await fetch(`${h.base}/me/export`);
    assert.deepEqual(h.rejected, []);
    assert.equal(response.status, 200);
    for (const table of Object.values(PATIENT_ROWS_TABLES)) {
      if (OWN_FILTER.has(table)) continue;
      const reads = touched(h.commands, LIVE_TABLES[table.setting]);
      assert.equal(reads.length, 1, table.setting);
      assert.equal(reads[0].input.IndexName, table.patientIndex, table.setting);
    }
    const bundle = await response.json();
    const decoded = bundle.entry.map(({ resource }) => Buffer.from(resource.data, 'base64').toString('utf8')).join('\n');
    assert.ok(decoded.includes(PATIENT), 'this patient rows exported');
    const study = JSON.parse(Buffer.from(bundle.entry.map(entry => entry.resource.data).find(data => Buffer.from(data, 'base64').toString().startsWith('{"collection":"dicomStudies"')), 'base64')).records.find(one => one.studyInstanceUID === 'test-study-files');
    assert.deepEqual(study.downloadUrls.map(url => decodeURIComponent(new URL(url).pathname).slice(-keys[0].length)), keys, 'one link for every file of the study');
    assert.ok(study.downloadUrls.every(url => new URL(url).host.startsWith(`${process.env.BUCKET_NAME_DICOM}-eu.`)), study.downloadUrls[0]);
    const exported = id => decoded.split('\n').flatMap(line => { try { return JSON.parse(line).records ?? []; } catch { return []; } }).find(one => one.recordId === id);
    assert.ok(exported('test-with-file').downloadUrl.includes('x.pdf')); assert.equal(exported('test-entry-only').downloadUrl, undefined, 'no link to a file that does not exist');
    assert.ok(!decoded.includes(OTHER), 'no other patient rows exported');
    assert.ok(decoded.includes('refused-request') && decoded.includes(`test-mpiId-${PATIENT}`),
      'the refused decision and the record link (its own key, review 6) are exported');
    assert.ok(decoded.includes('Synthetic Person') && decoded.includes('older-request') && decoded.includes('adminFrozenAt'),
      'the patient row, its review history and the subscription are exported');
    assert.doesNotMatch(decoded, /test-admin-\d/, 'no administrator id anywhere in the export (reviews 3 #1, 4 F1-F2)');
  }, { approved: false });
});

// T8-80 (h): appointment and prescription names and the stored FHIR resource are ciphertext at rest; the export used
// to hand them back encrypted. Values in the stored ciphertext format are decrypted; one that cannot be decrypted fails
// the export (503 path) instead of being exported.
test('export decrypts appointment and prescription names and the stored FHIR resource', async () => {
  const cipher = value => `phi:aes1:testkey:${Buffer.from(value).toString('base64')}`;
  const plain = value => Buffer.from(value.slice('phi:aes1:testkey:'.length), 'base64').toString('utf8');
  const planted = cipher('Victim Secret');
  for (const failing of [false, true]) {
    await scenario(async h => {
      mock.method(kms, 'decryptPHI', async fields => {
        if (failing && Object.values(fields).some(v => String(v).includes(Buffer.from('Dr Ana').toString('base64')))) throw new Error('test: undecryptable');
        return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('phi:aes1:testkey:') ? plain(v) : v]));
      });
      Object.assign(h.row(), { resource: { resourceType: 'Patient', name: [{ text: cipher('Synthetic Person'), family: cipher('Synthetic Person'), given: [cipher('Synthetic Person')] }],
        birthDate: cipher('1990-06-15'), telecom: [{ system: 'phone', value: cipher('+15550100') }] } });
      h.store.set(LIVE_TABLES.TABLE_APPOINTMENTS, [{ appointmentId: 'test-apt', patientId: PATIENT, patientName: cipher('Synthetic Person'), doctorName: cipher('Dr Ana'),
        reason: planted, resource: { participant: [{ actor: { reference: `Patient/${PATIENT}`, display: cipher('Nested Name') } }] } }]);
      h.store.get(LIVE_TABLES.TABLE_CHAT_HISTORY).push({ ...seedRow(LIVE_TABLES.TABLE_CHAT_HISTORY, PATIENT), timestamp: '2026-12-01T00:00:00Z',
        text: cipher('Chat message text'), resource: { payload: [{ contentString: cipher('Chat message text') }] } });
      h.store.get(LIVE_TABLES.TABLE_PRESCRIPTIONS).push({ ...seedRow(LIVE_TABLES.TABLE_PRESCRIPTIONS, PATIENT), prescriptionId: 'test-rx-enc',
        patientName: cipher('Synthetic Person'), doctorName: cipher('Dr Rx'), instructions: 'phi:aes1:a:b' });
      const response = await fetch(`${h.base}/me/export`);
      if (failing) {
        assert.notEqual(response.status, 200, 'an undecryptable value fails the export');
        assert.doesNotMatch(await response.text(), /phi:aes1/, 'no ciphertext in the error');
        return;
      }
      assert.equal(response.status, 200);
      const bundle = await response.json();
      const decoded = bundle.entry.map(({ resource }) => Buffer.from(resource.data, 'base64').toString('utf8')).join('\n');
      // Free text is exported exactly as typed: ciphertext pasted there is never decrypted for the person who pasted it
      // (someone else's value would be disclosed), and a lookalike cannot break the export.
      assert.ok(decoded.includes(planted) && decoded.includes('phi:aes1:a:b'), 'free text is unchanged');
      assert.ok(!decoded.includes('Victim Secret'), 'pasted ciphertext is not decrypted');
      assert.doesNotMatch(decoded.replaceAll(planted, '').replaceAll('phi:aes1:a:b', ''), /phi:aes1/, 'no other ciphertext in the export');
      for (const value of ['Dr Ana', 'Dr Rx', 'Nested Name', 'Chat message text', '1990-06-15', '+15550100']) assert.ok(decoded.includes(value), value);
      assert.ok(decoded.includes('downloadUrl'), 'prescription download links are kept');
    }, { approved: false });
  }
});

test('approved erasure writes every table with valid live keys and never touches another patient', async () => {
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.deepEqual(h.rejected, []);
    assert.equal(response.status, 200);
    assert.equal(h.row().erasure.state, 'COMPLETED');
    for (const [table, other] of h.others) {
      assert.ok(!(h.touchedKeys.get(table)?.has(keyOf(table, other))), `${table}: another patient's row was written`);
      assert.ok(h.store.get(table).some(candidate => keyOf(table, candidate) === keyOf(table, other)), `${table}: another patient's row was removed`);
    }
    for (const table of Object.values(PATIENT_ROWS_TABLES)) {
      const name = LIVE_TABLES[table.setting];
      const own = keyOf(name, seedRow(name, PATIENT));
      assert.ok(h.touchedKeys.get(name)?.has(own), `${table.setting}: this patient's row was not erased or anonymized`);
    }
  }, { approved: true });
});

test('every table the module names exists live with the key it states', () => {
  for (const table of Object.values(PATIENT_ROWS_TABLES)) {
    const schema = SCHEMA[LIVE_TABLES[table.setting]];
    assert.ok(schema, table.setting);
    assert.deepEqual(schema.key, [...table.key], table.setting);
    if (table.patientIndex) assert.equal(schema.indexes[table.patientIndex], 'patientId', table.setting);
  }
});
