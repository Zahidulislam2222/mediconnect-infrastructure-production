// T8-73: runs every test suite that replaces the DynamoDB client a second time, with each database command also sent to
// Amazon's DynamoDB Local (helpers/dynamodb-local-shadow.mjs), and reports where the real engine disagrees with the
// hand-written doubles: refused requests, different condition results, different stored rows, different query results.
//
// Needs a local engine (free, no AWS account or network):
//   docker run -d --name mc-dynamodb-local -p 127.0.0.1:8009:8000 amazon/dynamodb-local:latest -jar DynamoDBLocal.jar -inMemory -sharedDb
//   npm run build --workspaces --if-present
//   DYNAMODB_LOCAL_ENDPOINT=http://127.0.0.1:8009 node scripts/dynamodb_local_shadow_run.mjs <report folder> [suite name filter]
// Exit 0 = every difference is listed, with its reason, in fixtures/dynamodb-local-known-differences.json.
//
// Limits: DynamoDB Local is Amazon's emulator, not the service (no IAM, no throttling, indexes are read consistently,
// no item-collection or capacity limits). Only commands the suites send are checked. The Python services and the two
// suites that patch the SDK prototype instead of getRegionalClient are not covered.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { DynamoDBClient, ListTablesCommand, DeleteTableCommand } = require('@aws-sdk/client-dynamodb');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const { Agent } = require('node:http');
// One connection per request: the local engine closes idle connections, and a reused one fails with a reset.
const requestHandler = new NodeHttpHandler({ httpAgent: new Agent({ keepAlive: false }) });

const ENDPOINT = process.env.DYNAMODB_LOCAL_ENDPOINT ?? '';
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(ENDPOINT)) {
  console.error('Set DYNAMODB_LOCAL_ENDPOINT=http://127.0.0.1:<port> (DynamoDB Local on this machine).');
  process.exit(2);
}
const [reportDir, filter] = process.argv.slice(2);
if (!reportDir) { console.error('Usage: node scripts/dynamodb_local_shadow_run.mjs <report folder> [suite name filter]'); process.exit(2); }
mkdirSync(reportDir, { recursive: true });

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shadow = pathToFileURL(join(root, 'scripts', 'helpers', 'dynamodb-local-shadow.mjs')).href;
const client = new DynamoDBClient({ endpoint: ENDPOINT, region: 'us-east-1', maxAttempts: 1, requestHandler,
  credentials: { accessKeyId: 'localshadownone', secretAccessKey: 'localshadownone' } });
try { await client.send(new ListTablesCommand({ Limit: 1 })); }
catch (error) { console.error(`DynamoDB Local does not answer at ${ENDPOINT}: ${error.name}`); process.exit(2); }

/** Every `node <script>.mjs [args]` step of the repository's own test commands whose script replaces the client. */
function suites() {
  const found = new Map();
  const packages = [root, ...JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).workspaces.map(w => join(root, w))];
  for (const dir of packages) {
    const file = join(dir, 'package.json');
    if (!existsSync(file)) continue;
    const scripts = JSON.parse(readFileSync(file, 'utf8')).scripts ?? {};
    for (const step of Object.values(scripts).flatMap(s => s.split('&&')).map(s => s.trim())) {
      const match = step.match(/^node\s+(\S+\.mjs)((?:\s+\S+)*)$/);
      if (!match) continue;
      const script = resolve(dir, match[1]);
      if (!existsSync(script) || !readFileSync(script, 'utf8').includes("'getRegionalClient'")) continue;
      const args = match[2].trim().split(/\s+/).filter(Boolean);
      const name = [match[1].split('/').pop().replace(/\.mjs$/, ''), ...args].join('--');
      if (!found.has(name)) found.set(name, { name, script, args, cwd: dir });
    }
  }
  return [...found.values()].filter(s => !filter || s.name.includes(filter)).sort((a, b) => a.name.localeCompare(b.name));
}

async function dropMirrorTables() {
  let start;
  do {
    const page = await client.send(new ListTablesCommand({ ExclusiveStartTableName: start }));
    for (const TableName of page.TableNames ?? []) await client.send(new DeleteTableCommand({ TableName })).catch(() => {});
    start = page.LastEvaluatedTableName;
  } while (start);
}

function runSuite(suite, probe) {
  const report = join(reportDir, `${suite.name}.jsonl`);
  rmSync(report, { force: true });
  const result = spawnSync(process.execPath, ['--import', shadow, suite.script, ...suite.args], {
    cwd: suite.cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, DYNAMODB_LOCAL_ENDPOINT: ENDPOINT, DYNAMODB_LOCAL_SHADOW_REPORT: report,
      DYNAMODB_LOCAL_SHADOW_SUITE: suite.name, DYNAMODB_LOCAL_SHADOW_PROBE: probe ? '1' : '0' },
  });
  writeFileSync(join(reportDir, `${suite.name}.${probe ? 'probe' : 'passive'}.log`), `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  const records = existsSync(report) ? readFileSync(report, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { status: result.status, records };
}

const known = JSON.parse(readFileSync(join(root, 'scripts', 'fixtures', 'dynamodb-local-known-differences.json'), 'utf8')).differences
  .map(entry => ({ ...entry, pattern: new RegExp(entry.match), used: 0 }));
/** A stable description of one difference: class, table, the expressions involved and what differed. */
const signature = (record, finding) => [finding.class, finding.table ?? record.tables?.join('+') ?? '-', record.kind,
  finding.index ? `index ${finding.index}` : '', finding.detail ?? '', finding.engine ? `engine ${finding.engine} / double ${finding.double}` : '',
  finding.attributes ? `attributes ${finding.attributes.join(',')}` : '', finding.returnValues ? `ReturnValues ${finding.returnValues}` : '',
  ...(record.expressions ?? [])].filter(Boolean).join(' | ');

const totals = { suites: 0, commands: 0, writes: 0, writesCompared: 0, rechecked: 0, reads: 0, readsAnsweredByEngine: 0, skipped: 0, findings: 0, unexplained: 0 };
const groups = new Map();
const suiteRows = [];
const expressions = new Set();
for (const suite of suites()) {
  let mode = 'probe';
  let run = runSuite(suite, true);
  if (run.status !== 0) { mode = 'passive'; await dropMirrorTables(); run = runSuite(suite, false); }
  await dropMirrorTables();
  const findings = run.records.flatMap(record => (record.findings ?? []).map(finding => ({ record, finding })));
  totals.suites++;
  totals.commands += run.records.length;
  totals.skipped += run.records.filter(r => r.skipped).length;
  const writes = run.records.filter(r => r.preKnown !== undefined);
  totals.writes += writes.length;
  totals.writesCompared += writes.filter(r => r.preKnown && !String(r.double).startsWith('error:')).length;
  totals.reads += run.records.filter(r => r.preKnown === undefined && !r.skipped).length;
  totals.rechecked += run.records.filter(r => r.rechecked).length;
  totals.readsAnsweredByEngine += run.records.filter(r => r.answeredByEngine).length;
  for (const record of run.records) for (const e of record.expressions ?? []) expressions.add(e);
  for (const { record, finding } of findings) {
    const text = signature(record, finding);
    const group = groups.get(text) ?? { signature: text, class: finding.class, count: 0, suites: new Set(), origins: new Set(), example: finding };
    group.count++; group.suites.add(suite.name); if (record.origin) group.origins.add(record.origin);
    groups.set(text, group);
  }
  suiteRows.push({ suite: suite.name, mode, exit: run.status, commands: run.records.length, findings: findings.length,
    skippedTables: [...new Set(run.records.filter(r => r.skipped).map(r => r.skipped))] });
  console.log(`${run.status === 0 ? 'ok  ' : 'FAIL'} ${suite.name} (${mode}): ${run.records.length} commands, ${findings.length} differences`);
}

const list = [...groups.values()].map(group => {
  const reason = known.find(entry => entry.class === group.class && entry.pattern.test(group.signature)
    && [...group.suites].every(name => entry.suites.includes(name)));
  if (reason) reason.used++;
  return { ...group, suites: [...group.suites], origins: [...group.origins].slice(0, 5), known: reason?.reason ?? null };
}).sort((a, b) => Number(Boolean(a.known)) - Number(Boolean(b.known)) || a.class.localeCompare(b.class) || b.count - a.count);
totals.findings = list.reduce((sum, group) => sum + group.count, 0);
totals.unexplained = list.filter(group => !group.known).length;
const failedSuites = suiteRows.filter(row => row.exit !== 0);
const unused = known.filter(entry => entry.used === 0 && !filter).map(entry => entry.match);
writeFileSync(join(reportDir, 'summary.json'), JSON.stringify({ endpoint: ENDPOINT, totals, distinctExpressions: expressions.size,
  suites: suiteRows, differences: list, unusedKnownDifferences: unused }, null, 1));

console.log(`\n${totals.suites} suites, ${totals.commands} commands (${totals.writes} writes, ${totals.writesCompared} compared row by row, ${totals.rechecked} re-asked after a competing write inside the double; ${totals.reads} reads, ${totals.readsAnsweredByEngine} answered by the engine's projection; ${totals.skipped} on tables with no live definition), ${expressions.size} distinct expressions`);
console.log(`${list.length} distinct differences (${totals.findings} occurrences): ${list.length - totals.unexplained} known, ${totals.unexplained} unexplained`);
for (const group of list.filter(g => !g.known)) console.log(`  UNEXPLAINED x${group.count} [${group.suites.join(', ')}] ${group.signature.slice(0, 600)}`);
if (failedSuites.length) console.log(`Suites failing under the shadow: ${failedSuites.map(s => s.suite).join(', ')}`);
if (unused.length) console.log(`Known differences that no longer occur (remove them): ${unused.join(' ; ')}`);
process.exit(totals.unexplained || failedSuites.length || unused.length ? 1 : 0);
