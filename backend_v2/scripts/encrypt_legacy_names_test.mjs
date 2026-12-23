// T8-84: scripts/ops/encrypt_legacy_names.mjs against an in-memory DynamoDB double and a fake encrypter. No AWS call:
// the client, encrypter and table names are injected. Checks the dry-run default, conditional writes, skips, counts-only
// output, paging, idempotency and that plain text is never written back.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { encryptLegacyNames, classify, parseArgs, NAME_TABLES } from './ops/encrypt_legacy_names.mjs';

const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const commands = require('@aws-sdk/lib-dynamodb');
const TABLES = { TABLE_APPOINTMENTS: 'test-appointments', TABLE_GRAPH: 'test-graph' };
const KEYS = { 'test-appointments': ['appointmentId'], 'test-graph': ['PK', 'SK'] };
const SCRIPT = fileURLToPath(new URL('./ops/encrypt_legacy_names.mjs', import.meta.url));

function fakeDb(rows, { beforeUpdate, failUpdateWith } = {}) {
  const writes = [];
  const keyOf = (table, item) => KEYS[table].map(k => item[k]).join('|');
  const send = async command => {
    const input = command.input, kind = command.constructor.name;
    if (kind === 'ScanCommand') {
      // One row per page so paging is exercised; only projected attributes are returned, as in DynamoDB.
      const all = rows[input.TableName] ?? [];
      const start = input.ExclusiveStartKey?.offset ?? 0;
      const attributes = input.ProjectionExpression.split(', ').map(token => input.ExpressionAttributeNames[token]);
      const items = all.slice(start, start + 1).map(row => Object.fromEntries(attributes.filter(a => a in row).map(a => [a, structuredClone(row[a])])));
      return { Items: items, LastEvaluatedKey: start + 1 < all.length ? { offset: start + 1 } : undefined };
    }
    if (kind === 'UpdateCommand') {
      beforeUpdate?.(rows, input);
      if (failUpdateWith) throw Object.assign(new Error('test failure with a secret-looking value'), { name: failUpdateWith });
      const row = (rows[input.TableName] ?? []).find(candidate => keyOf(input.TableName, candidate) === keyOf(input.TableName, input.Key));
      const names = input.ExpressionAttributeNames, values = input.ExpressionAttributeValues;
      // Resolves "#f0.#p_participant[1].#p_actor.#p_display" to its holder object and last key, as DynamoDB paths do.
      const locate = path => {
        const parts = path.split('.').flatMap(token => { const m = token.match(/^(#\w+)(?:\[(\d+)\])?$/); return m[2] === undefined ? [names[m[1]]] : [names[m[1]], Number(m[2])]; });
        return { holder: parts.slice(0, -1).reduce((value, part) => value?.[part], row), key: parts.at(-1) };
      };
      const ok = row && input.ConditionExpression.split(' AND ').every(clause => {
        let m;
        if ((m = clause.match(/^attribute_exists\((#\w+)\)$/))) return row[names[m[1]]] !== undefined;
        if ((m = clause.match(/^(#[\w#.[\]]+) = (:\w+)$/))) { const { holder, key } = locate(m[1]); return holder?.[key] === values[m[2]]; }
        throw new Error(`test double cannot evaluate ${clause}`);
      });
      if (!ok) throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
      for (const assignment of input.UpdateExpression.replace(/^SET /, '').split(', ')) {
        const [target, source] = assignment.split(' = ');
        const { holder, key } = locate(target); holder[key] = values[source];
      }
      writes.push(input);
      return {};
    }
    throw new Error(`Unexpected command ${kind}`);
  };
  return { client: { send }, writes };
}
const encrypt = async (fields, region) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, `phi:aes1:${region}:${Buffer.from(v).toString('base64')}`]));
const decrypt = async (fields, region) => Object.fromEntries(Object.entries(fields).map(([k, v]) => {
  if (!v.startsWith(`phi:aes1:${region}:`)) throw new Error('test: wrong key');
  return [k, 'plain'];
}));
const written = region => `phi:aes1:${region}:YWxyZWFkeQ==`; // a value a service of that region wrote
const seed = (region = 'US') => ({
  'test-appointments': [
    { appointmentId: 'a1', patientName: 'Synthetic Patient', doctorName: 'Dr Synthetic', status: 'CONFIRMED' },
    { appointmentId: 'a2', patientName: written(region), doctorName: 'Dr Plain Only',
      resource: { participant: [{ actor: { reference: 'Patient/p1', display: written(region) } }, { actor: { reference: 'Practitioner/d1', display: 'Dr Plain Nested' } }, { status: 'accepted' }] } },
    { appointmentId: 'a3', patientName: 'ANONYMIZED_GDPR', doctorName: 'ANONYMIZED_DOCTOR' },
    { appointmentId: 'a4', patientName: '', doctorName: null },
    { appointmentId: 'a5' },
  ],
  'test-graph': [
    { PK: 'PATIENT#p1', SK: 'DOCTOR#d1', relationship: 'isTreatedBy', doctorName: 'Dr Synthetic' },
    { PK: 'DOCTOR#d1', SK: 'PATIENT#p1', relationship: 'treats', patientName: 'Synthetic Patient' },
    { PK: 'PATIENT#p1', SK: 'DRUG#test-med', relationship: 'takesMedication' },
  ],
});

test('classify skips encrypted, anonymized and empty values', () => {
  assert.equal(classify('Jane'), 'encrypt');
  assert.equal(classify('phi:aes1:k:x'), 'encrypted');
  assert.equal(classify('ANONYMIZED_GDPR'), 'anonymized');
  assert.equal(classify('ANONYMIZED_DOCTOR'), 'anonymized');
  assert.equal(classify(''), 'empty'); assert.equal(classify('   '), 'empty'); assert.equal(classify(42), 'empty');
  assert.equal(classify(undefined), 'absent'); assert.equal(classify(null), 'absent');
  assert.deepEqual(NAME_TABLES.map(t => t.setting), ['TABLE_APPOINTMENTS', 'TABLE_GRAPH']);
});

test('arguments: a region is required; dry run is the default; unknown flags are refused', () => {
  assert.deepEqual(parseArgs(['--region', 'US']), { apply: false, region: 'US' });
  assert.deepEqual(parseArgs(['--region=EU', '--apply']), { apply: true, region: 'EU' });
  assert.throws(() => parseArgs([]), /--region/);
  assert.throws(() => parseArgs(['--region', 'us-east-1']), /--region/);
  assert.throws(() => parseArgs(['--region', 'US', '--force']), /Unknown argument/);
});

test('dry run counts and never writes', async () => {
  const rows = seed(), before = structuredClone(rows);
  const db = fakeDb(rows);
  const report = await encryptLegacyNames({ client: db.client, encrypt, decrypt, commands, region: 'US', apply: false, tableNames: TABLES });
  assert.equal(db.writes.length, 0);
  assert.deepEqual(rows, before);
  assert.deepEqual(report, { region: 'US', mode: 'dry-run', tables: {
    appointments: { scanned: 5, rowsNeedingEncryption: 2, fieldsNeedingEncryption: 4, alreadyEncrypted: 2, anonymized: 2, empty: 1, updated: 0, conflicts: 0 },
    graph: { scanned: 3, rowsNeedingEncryption: 2, fieldsNeedingEncryption: 2, alreadyEncrypted: 0, anonymized: 0, empty: 0, updated: 0, conflicts: 0 },
  } });
  assert.doesNotMatch(JSON.stringify(report), /Synthetic|Dr Plain|a1|PATIENT#/, 'counts only: no names, ids or keys');
});

test('apply encrypts only plain names, conditionally, with the region; a rerun changes nothing', async () => {
  const rows = seed('EU');
  const db = fakeDb(rows);
  const report = await encryptLegacyNames({ client: db.client, encrypt, decrypt, commands, region: 'EU', apply: true, tableNames: TABLES });
  assert.equal(report.tables.appointments.updated, 2); assert.equal(report.tables.graph.updated, 2);
  const apt = id => rows['test-appointments'].find(r => r.appointmentId === id);
  assert.match(apt('a1').patientName, /^phi:aes1:EU:/); assert.match(apt('a1').doctorName, /^phi:aes1:EU:/);
  assert.equal(apt('a1').status, 'CONFIRMED', 'other attributes untouched');
  assert.equal(apt('a2').patientName, written('EU'), 'already encrypted value kept');
  // The same name inside the FHIR resource is encrypted in place; its neighbours are untouched.
  assert.deepEqual(apt('a2').resource.participant.map(p => p.actor?.reference), ['Patient/p1', 'Practitioner/d1', undefined]);
  assert.equal(apt('a2').resource.participant[0].actor.display, written('EU'));
  assert.match(apt('a2').resource.participant[1].actor.display, /^phi:aes1:EU:/);
  assert.match(apt('a2').doctorName, /^phi:aes1:EU:/);
  assert.equal(apt('a3').patientName, 'ANONYMIZED_GDPR'); assert.equal(apt('a3').doctorName, 'ANONYMIZED_DOCTOR');
  assert.equal(apt('a4').patientName, ''); assert.equal(apt('a5').patientName, undefined, 'no attribute created');
  assert.match(rows['test-graph'][0].doctorName, /^phi:aes1:EU:/); assert.match(rows['test-graph'][1].patientName, /^phi:aes1:EU:/);
  assert.equal(rows['test-graph'][2].patientName, undefined);
  for (const write of db.writes) {
    assert.match(write.ConditionExpression, /attribute_exists\(#k0\)/, 'never creates a row');
    assert.match(write.ConditionExpression, /#f0 = :old0/, 'pinned to the value that was read');
    for (const [name, value] of Object.entries(write.ExpressionAttributeValues)) if (name.startsWith(':new')) assert.match(value, /^phi:/);
  }
  const again = await encryptLegacyNames({ client: db.client, encrypt, decrypt, commands, region: 'EU', apply: true, tableNames: TABLES });
  assert.equal(again.tables.appointments.rowsNeedingEncryption, 0); assert.equal(again.tables.graph.rowsNeedingEncryption, 0);
  assert.equal(db.writes.length, 4, 'idempotent');
});

test('a row changed between the scan and the write is a conflict, never overwritten', async () => {
  const rows = seed();
  const db = fakeDb(rows, { beforeUpdate: (all, input) => {
    if (input.Key.appointmentId === 'a1') all['test-appointments'][0].patientName = 'ANONYMIZED_GDPR'; // erased meanwhile
  } });
  const report = await encryptLegacyNames({ client: db.client, encrypt, decrypt, commands, region: 'US', apply: true, tableNames: TABLES });
  assert.equal(report.tables.appointments.conflicts, 1);
  assert.equal(rows['test-appointments'][0].patientName, 'ANONYMIZED_GDPR', 'the erasure wins');
  assert.equal(rows['test-appointments'][0].doctorName, 'Dr Synthetic', 'the row is left whole for a later run');
});

test('plain text is never written back, and a real failure stops with the counts so far', async () => {
  const rows = seed();
  const db = fakeDb(rows);
  const identity = async fields => fields; // an encrypter that returned plain text
  await assert.rejects(encryptLegacyNames({ client: db.client, encrypt: identity, decrypt, commands, region: 'US', apply: true, tableNames: TABLES }), /ciphertext/);
  assert.equal(db.writes.length, 0);
  const failing = fakeDb(seed(), { failUpdateWith: 'ProvisionedThroughputExceededException' });
  const error = await encryptLegacyNames({ client: failing.client, encrypt, decrypt, commands, region: 'US', apply: true, tableNames: TABLES }).catch(e => e);
  assert.equal(error.name, 'ProvisionedThroughputExceededException');
  assert.equal(error.partialReport.tables.appointments.scanned, 1, 'stops at the first failure');
  assert.equal(error.partialReport.tables.appointments.updated, 0);
});

test('apply writes nothing unless a value the services wrote can be decrypted with this region and key', async () => {
  // EU rows opened with the US label (swapped region settings).
  const swapped = fakeDb(seed('EU'));
  await assert.rejects(encryptLegacyNames({ client: swapped.client, encrypt, decrypt, commands, region: 'US', apply: true, tableNames: TABLES }), /could not be decrypted/);
  assert.equal(swapped.writes.length, 0);
  const none = fakeDb({ 'test-appointments': [{ appointmentId: 'a1', patientName: 'Synthetic Patient' }], 'test-graph': [] });
  await assert.rejects(encryptLegacyNames({ client: none.client, encrypt, decrypt, commands, region: 'US', apply: true, tableNames: TABLES }), /No encrypted value found/);
  assert.equal(none.writes.length, 0);
});

test('the command line refuses to start without a region (no AWS call is made)', async () => {
  const run = promisify(execFile);
  const result = await run(process.execPath, [SCRIPT]).catch(e => e);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--region US or --region EU is required/);
});
