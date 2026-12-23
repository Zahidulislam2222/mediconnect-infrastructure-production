// Only one worker may run an approved erasure at a time, and a worker that lost its claim may write nothing more.
// The other privacy tests accept every update to the patient row, so nothing executed these conditions. Here the row is
// stored and every condition on it is evaluated; scripts/dynamodb_local_shadow_run.mjs repeats it on the real engine.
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
process.env.PRIVACY_EXECUTION_ENABLED = 'true';
Object.assign(process.env, JSON.parse(await readFile(new URL('./fixtures/live-table-settings.json', import.meta.url), 'utf8')).settings);
const PATIENTS = process.env.DYNAMO_TABLE;

const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const express = require('express');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const { GoogleAuth } = require('google-auth-library');
const { UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { deleteProfile, reviewErasure } = require('./dist/patient-service/src/controllers/patient.controller.js');

const PATIENT = 'test-patient';
const REQUEST = '00000000-0000-4000-8000-000000000001';
const HOUR = 3600_000;

/** The condition and update forms used on the patient row; anything else fails the test instead of passing silently. */
function patientRow(initial) {
  let row = initial;
  const path = (raw, names) => raw.trim().split('.').map(part => names?.[part] ?? part);
  const read = (raw, names) => path(raw, names).reduce((value, part) => value?.[part], row);
  const holds = (condition, names, values) => {
    const text = condition.trim();
    const split = word => { // top level only
      const parts = []; let depth = 0, from = 0;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '(') depth++; else if (text[i] === ')') depth--;
        else if (!depth && text.startsWith(` ${word} `, i)) { parts.push(text.slice(from, i)); from = i + word.length + 2; }
      }
      return [...parts, text.slice(from)];
    };
    for (const [word, method] of [['OR', 'some'], ['AND', 'every']]) {
      const parts = split(word); if (parts.length > 1) return parts[method](part => holds(part, names, values));
    }
    let match;
    if (text.startsWith('(') && text.endsWith(')')) return holds(text.slice(1, -1), names, values);
    if ((match = text.match(/^attribute_(not_)?exists\(([\w.#]+)\)$/))) return (read(match[2], names) === undefined) === Boolean(match[1]);
    if ((match = text.match(/^([\w.#]+) (=|<>|<) (:\w+)$/))) {
      const [left, right] = [read(match[1], names), values[match[3]]];
      return match[2] === '=' ? left === right : match[2] === '<>' ? left !== right : left !== undefined && left < right;
    }
    throw new Error(`test double cannot evaluate: ${text}`);
  };
  return {
    get value() { return row; },
    update({ UpdateExpression, ConditionExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values }) {
      if (!holds(ConditionExpression, names, values)) throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
      const next = structuredClone(row);
      const [, sets = '', removes = ''] = UpdateExpression.match(/^(?:SET (.*?))?\s*(?:REMOVE (.*))?$/);
      for (const part of sets.split(',').filter(Boolean)) {
        const match = part.match(/^\s*([\w#]+) = (:\w+)\s*$/); assert.ok(match, `test double cannot apply: ${part}`);
        next[names?.[match[1]] ?? match[1]] = structuredClone(values[match[2]]);
      }
      for (const part of removes.split(',').filter(Boolean)) delete next[names?.[part.trim()] ?? part.trim()];
      row = next;
    },
  };
}
/** A write by someone else, sent as a command so that the engine run stores it as well. */
const write = (attribute, value) => aws.getRegionalClient('EU').send(new UpdateCommand({ TableName: PATIENTS, Key: { patientId: PATIENT },
  UpdateExpression: `SET ${attribute} = :v`, ConditionExpression: 'attribute_exists(patientId)', ExpressionAttributeValues: { ':v': value } }));
const LIMIT = { timeout: 20_000 }; // a missing rule leaves a worker waiting: fail, do not hang
const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return { opened, open }; };

/** `afterClaim(n)` runs when the n-th worker holds the claim, before its first stage; `afterRead(n)` after the n-th read of the row. */
async function scenario(run, { afterClaim = async () => {}, afterRead = async () => {} } = {}) {
  const row = patientRow({ patientId: PATIENT, name: 'Synthetic Person', isIdentityVerified: true,
    erasure: { requestId: REQUEST, requestedAt: new Date(Date.now() - 3600_000).toISOString(), completed: [], state: 'REVIEW_REQUIRED' },
    erasureApproval: { requestId: REQUEST, decision: 'APPROVED', policyVersion: process.env.PRIVACY_POLICY_VERSION } });
  let claims = 0, workers = 0, reads = 0; const seen = { identityDeletes: 0 };
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    const { input } = command, kind = command.constructor.name;
    if (input.TableName === PATIENTS && kind === 'GetCommand') { const Item = structuredClone(row.value); await afterRead(++reads, row); return { Item }; }
    if (input.TableName === PATIENTS && kind === 'UpdateCommand') {
      assert.deepEqual(input.Key, { patientId: PATIENT }); 
      if (input.UpdateExpression.startsWith('REMOVE')) await new Promise(resolve => setTimeout(resolve, 50)); // a slow release
      row.update(input);
      if (input.UpdateExpression.includes('erasureOwner = :owner')) claims++;
      return {};
    }
    // Paused in the first command after the claim, not inside the claim, so the engine run has stored it too.
    if (claims > workers) await afterClaim(++workers, row);
    return kind === 'GetCommand' ? {} : { Items: [] };
  } }));
  mock.method(aws, 'getSSMParameter', async () => 'sk_test_key');
  mock.method(require('./dist/shared/privacy-subscription.js'), 'endErasedPatientSubscriptions', async () => 0);
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(aws, 'getRegionalCognitoClient', () => ({ send: async () => { seen.identityDeletes++; return {}; } }));
  mock.method(aws, 'getRegionalS3Client', () => ({ send: async () => ({ Versions: [], DeleteMarkers: [] }) }));
  mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-key' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  const realFetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url, options) => String(url).startsWith('http://127.0.0.1:') ? realFetch(url, options)
    : new Response(JSON.stringify({ status: { state: 'DONE' }, jobComplete: true, schema: { fields: [] }, rows: [] })));
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: PATIENT, region: 'EU', isAdmin: req.headers['x-test-admin'] === '1' }; next(); });
  app.delete('/me', deleteProfile); app.put('/review/:patientId', reviewErasure);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const call = async (method, route, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`,
      { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const review = decision => call('PUT', `/review/${PATIENT}`, { requestId: REQUEST, decision, policyVersion: process.env.PRIVACY_POLICY_VERSION,
    reasonCode: 'TEST', retainedCategories: ['medical', 'financial', 'audit', 'consent'] }, { 'x-test-admin': '1' });
  try { await run({ erase: () => call('DELETE', '/me'), review, row, seen }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
}

test('a second request while an erasure runs is refused and starts nothing; the claim is released at the end', LIMIT, async () => {
  const started = gate(), resume = gate(); let workers = 0;
  await scenario(async h => {
    const first = h.erase(); await started.opened;
    const owner = h.row.value.erasureOwner; assert.ok(owner);
    assert.ok(h.row.value.erasureLeaseUntil > Date.now(), 'the claim has an end');
    assert.deepEqual([await h.erase(), await h.erase()].map(r => [r.status, r.body.status]), [[409, 'IN_PROGRESS'], [409, 'IN_PROGRESS']]);
    assert.equal((await h.review('REFUSED')).status, 409, 'the decision cannot change while the erasure runs');
    assert.equal(h.row.value.erasureOwner, owner, 'the refused requests did not take the claim');
    resume.open();
    assert.deepEqual(await first, { status: 200, body: { status: 'ERASED_WITH_RETENTION', requestId: REQUEST } });
    assert.equal(workers, 1); assert.equal(h.seen.identityDeletes, 1);
    assert.equal(h.row.value.erasure.state, 'COMPLETED'); assert.equal(h.row.value.name, 'REMOVED');
    assert.equal('erasureOwner' in h.row.value || 'erasureLeaseUntil' in h.row.value, false, 'the claim is released');
  }, { afterClaim: async n => { workers = n; started.open(); await resume.opened; } });
});

test('after the claim runs out another worker takes over, and the late worker can neither write nor release the new claim', LIMIT, async () => {
  const started = [gate(), gate()], resume = [gate(), gate()];
  await scenario(async h => {
    const late = h.erase(); await started[0].opened;
    await write('erasureLeaseUntil', Date.now() - HOUR); // the first worker stopped responding
    const next = h.erase(); await started[1].opened;
    const claimed = structuredClone(h.row.value);
    resume[0].open();
    assert.deepEqual([(await late).status, (await late).body.status], [503, 'RETRY_REQUIRED'], 'the late worker reports no success');
    assert.deepEqual(h.row.value, claimed, 'the late worker changed nothing and the new claim still stands');
    assert.equal(h.seen.identityDeletes, 0, 'the late worker went no further');
    resume[1].open();
    assert.equal((await next).status, 200); assert.equal(h.row.value.erasure.state, 'COMPLETED'); assert.equal(h.seen.identityDeletes, 1);
  }, { afterClaim: async n => { started[n - 1].open(); await resume[n - 1].opened; } });
});

test('a legal hold placed between the read and the claim stops the erasure', LIMIT, async () => {
  let workers = 0;
  await scenario(async h => {
    assert.equal((await h.erase()).status, 409);
    assert.equal(workers, 0); assert.equal(h.row.value.name, 'Synthetic Person'); assert.equal('erasureOwner' in h.row.value, false);
  }, { afterClaim: async n => { workers = n; }, afterRead: async n => { if (n === 1) await write('legalHold', true); } });
});

test('a request that read the row before another worker finished does not run the erasure a second time', LIMIT, async () => {
  const read = gate(), resume = gate(); let workers = 0;
  await scenario(async h => {
    const slow = h.erase(); await read.opened;
    assert.equal((await h.erase()).status, 200);
    const finished = structuredClone(h.row.value);
    resume.open(); await slow;
    assert.equal(workers, 1, 'the erasure was not claimed again'); assert.equal(h.seen.identityDeletes, 1);
    assert.deepEqual(h.row.value, finished, 'the completed record is unchanged');
    assert.deepEqual(await h.erase(), { status: 200, body: { status: 'ERASED_WITH_RETENTION', requestId: REQUEST } });
  }, { afterClaim: async n => { workers = n; }, afterRead: async n => { if (n === 1) { read.open(); await resume.opened; } } });
});
