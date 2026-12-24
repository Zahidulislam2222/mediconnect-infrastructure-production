// Every key written out in the source must be the key of the live table. A wrong one passes a test with a stand-in database
// and fails only in production (T8-45). This reads the source, so it also covers handlers no route test can reach. Not covered:
// a key that is built elsewhere (a variable, or a helper such as rowPrimaryKey).
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const env = { ...JSON.parse(readFileSync(join(root, 'scripts/fixtures/live-table-settings.json'), 'utf8')).settings, // and those the recorded releases did not set yet
  TABLE_DOCTORS: 'mediconnect-doctors', DYNAMO_TABLE_DOCTORS: 'mediconnect-doctors', DYNAMO_TABLE_PATIENTS: 'mediconnect-patients', TABLE_PATIENTS: 'mediconnect-patients', TABLE_DOCTOR_PAYOUTS: 'mediconnect-doctor-payouts', TABLE_CLINICAL_NOTES: 'mediconnect-clinical-notes',
  TABLE_SCHEDULES: 'mediconnect-doctor-schedules', TABLE_SHIFTS: 'mediconnect-staff-shifts', TABLE_TASKS: 'mediconnect-staff-tasks', TABLE_ANNOUNCEMENTS: 'mediconnect-staff-announcements' };
const live = JSON.parse(readFileSync(join(root, 'scripts/fixtures/live-dynamodb-keys.json'), 'utf8')).tables;
const files = ['shared', ...['patient', 'doctor', 'booking', 'communication', 'staff'].map(name => `${name}-service/src`)]
  .flatMap(folder => readdirSync(join(root, folder), { recursive: true }).map(name => join(root, folder, name)))
  .filter(file => file.endsWith('.ts') && !file.includes('__tests__'));

const settings = readFileSync(join(root, 'shared/settings.ts'), 'utf8');
const sharedPlans = readFileSync(join(root, 'shared/subscription.ts'), 'utf8');
/** TABLE_NAMES.x is a getter or a value in shared/settings.ts that reads one setting. */
const shared = name => settings.match(new RegExp(`get ${name}\\(\\)[^}]*?["']([A-Z0-9_]+)["']`))?.[1];

/** The names of the tables an expression can stand for in this file; empty when the source does not say. */
function tablesOf(expression, source, service, depth = 0) {
  const named = [...expression.matchAll(/["']([A-Z][A-Z0-9_]{3,})["']/g)].map(match => match[1]);
  const listed = expression.match(/^TABLE_NAMES\.(\w+)/); if (listed) named.push(shared(listed[1]));
  // The doctor service keeps its doctors under the name the other services use for patients.
  const found = named.filter(Boolean).map(name => name === 'DYNAMO_TABLE' ? env[service === 'doctor' ? 'DYNAMO_TABLE_DOCTORS' : 'TABLE_PATIENTS'] : env[name]).filter(Boolean);
  if (found.length || depth > 3) return found;
  const last = expression.match(/([A-Za-z_]\w*)(?:\(\))?$/)?.[1]; if (!last) return [];
  const meant = new RegExp(`(?:const ${last}\\s*(?::[^=]+)?=\\s*(?:\\(\\)(?::\\s*\\w+)?\\s*=>\\s*)?|get ${last}\\(\\)[^{]*\\{\\s*return |\\b${last}:(?!\\s*string)\\s*|function ${last}\\([^)]*\\)[^{]*\\{\\s*return )([^,;\\n]+)`);
  const meaning = (source.match(meant) ?? sharedPlans.match(meant))?.[1]?.trim(); // subscriptionsTable() is imported from there
  return meaning && meaning !== expression ? tablesOf(meaning, source, service, depth + 1) : [];
}

test('keys in the source are the keys of the live tables', () => {
  const wrong = [], unknown = []; let checked = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8').replace(/\r/g, ''), service = relative(root, file).split('-')[0];
    for (const match of source.matchAll(/\bKey: \{((?:[^{}]|\$\{[^{}]*\})*)\}/g)) {
      if (/\bBucket\b/.test(source.slice(Math.max(0, match.index - 120), match.index))) continue;
      const names = match[1].replace(/`[^`]*`/g, '').replace(/\([^()]*\)/g, '').split(',').map(part => part.split(':')[0].trim()).filter(Boolean).sort();
      const before = source.slice(Math.max(0, match.index - 400), match.index), behind = source.slice(match.index, match.index + 300);
      // A batch names its table as the property: { [TABLE]: [{ DeleteRequest: { Key } }] }, before the keys or after them.
      const batch = before.endsWith('DeleteRequest: { ') ? before.match(/\[(\w+)\]: \w+\.map\([^[]*$/) ?? behind.match(/RequestItems: \{ \[([^\]]+)\]/) : undefined;
      const near = [...before.matchAll(/TableName(?::\s*([^,\n]+(?:\([^)]*\))?)|\s*,)/g)].at(-1);
      const expression = (batch?.[1] ?? (near ? near[1] ?? 'TableName' : behind.match(/TableName:\s*([^,\n]+)/)?.[1]) ?? '').trim(), where = `${relative(root, file)}:${source.slice(0, match.index).split('\n').length}`;
      // The drug cache is optional and has no live table.
      if (expression === 'TableName' && /const TableName = drugCacheTable\(\)/.test(before)) continue;
      // prescription-access.ts gets the graph table as a parameter of that name.
      const tables = (expression === 'graphTable' ? [env.TABLE_GRAPH] : tablesOf(expression, source, service)).filter(name => live[name]);
      if (!tables.length || names.some(name => !/^\w+$/.test(name))) { unknown.push(`${where} ${expression}`); continue; }
      checked++;
      for (const table of tables) if (names.join() !== [...live[table].key].sort().join()) wrong.push(`${where}: ${table} has the key ${live[table].key}, not ${names}`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(unknown, [], 'write the table so that it can be read here, or it is not checked');
  assert.ok(checked > 150, `checked ${checked}`);
});
