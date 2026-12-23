// Analytics through free BigQuery load jobs (memory/bigquery-load-20261204/ACCEPTANCE.md B1–B5 and the fresh-review
// findings D1–D7). Runs against the built services, which compile the shared modules. Local doubles only.
import './fixtures/no-cloud.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.PRIVACY_BQ_ENDPOINT = 'https://analytics.example.test/bigquery/v2';
process.env.PRIVACY_BQ_MAX_POLLS = '3';
process.env.PRIVACY_BQ_POLL_DELAY_MS = '0';
process.env.PRIVACY_BQ_TIMEOUT_MS = '200';
process.env.IOT_ANALYTICS_BATCH_WINDOW_MS = '1000';

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const { GoogleAuth } = require('google-auth-library');
const sink = require('./dist/shared/analytics-sink.js');
const settings = require('./dist/shared/settings.js');

const UPLOAD = 'https://analytics.example.test/upload/bigquery/v2/projects/test-project/jobs?uploadType=multipart';
const revenue = { transaction_id: 'bill-1', patient_id: 'a'.repeat(64), doctor_id: 'doc-1', amount: 25, currency: 'USD',
  status: 'PAID', timestamp: '2026-12-04T00:00:00.000Z' };

function parseUpload(options) {
  const parts = options.body.split('--mediconnect_analytics_load');
  const job = JSON.parse(parts[1].split('\r\n\r\n')[1]);
  const rows = parts[2].split('\r\n\r\n')[1].replace(/\r\n$/, '').split('\n').map(line => JSON.parse(line));
  return { job, rows };
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

let auth;
test.beforeEach(() => {
  mock.restoreAll();
  auth = mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
});

test('B3: every table contract in code equals its Terraform schema file', async () => {
  for (const [table, contract] of Object.entries(sink.ANALYTICS_TABLES)) {
    const file = table === 'vitals' ? 'vitals_raw' : table;
    const schema = JSON.parse(await readFile(new URL(`../../environments/prod/bigquery-schemas/${file}.json`, import.meta.url), 'utf8'));
    assert.deepEqual(Object.fromEntries(schema.map(f => [f.name, f.type])), contract.columns, table);
    assert.ok(schema.every(f => f.mode === 'NULLABLE'), `${table} columns stay NULLABLE`);
  }
});

for (const [region, dataset, location] of [['US', 'mediconnect_analytics', 'US'], ['EU', 'mediconnect_analytics_eu', 'EU']]) {
  test(`B1 ${region}: one multipart load job of NDJSON into the regional dataset; result carries the job id`, async () => {
    const calls = [];
    mock.method(globalThis, 'fetch', async (url, options) => {
      calls.push(String(url));
      assert.equal(options.method, 'POST'); assert.equal(options.redirect, 'error'); assert.ok(options.signal instanceof AbortSignal);
      assert.match(options.headers['Content-Type'], /^multipart\/related; boundary=/);
      const { job, rows } = parseUpload(options);
      assert.equal(job.jobReference.location, location);
      assert.match(job.jobReference.jobId, /^mc_load_analytics_revenue_[0-9a-f]{40}$/);
      assert.deepEqual(job.configuration.load.destinationTable, { projectId: 'test-project', datasetId: dataset, tableId: 'analytics_revenue' });
      assert.equal(job.configuration.load.sourceFormat, 'NEWLINE_DELIMITED_JSON');
      assert.equal(job.configuration.load.createDisposition, 'CREATE_NEVER');
      assert.equal(job.configuration.load.writeDisposition, 'WRITE_APPEND');
      assert.deepEqual(rows, [revenue]);
      return json({ status: { state: 'RUNNING' } });
    });
    const result = await sink.loadAnalyticsRow('analytics_revenue', revenue, region, { eventKey: 'bill-1|PAID' });
    assert.equal(result.outcome, 'submitted');
    assert.equal(result.jobId, sink.loadJobId(region, 'analytics_revenue', 'bill-1|PAID'));
    assert.deepEqual(calls, [UPLOAD]);
  });
}

test('B1: the job id is stable per event and attempt and differs by region, table, event and attempt', () => {
  const id = sink.loadJobId('US', 'analytics_revenue', 'bill-1|PAID');
  assert.equal(id, sink.loadJobId('US', 'analytics_revenue', 'bill-1|PAID'));
  assert.notEqual(id, sink.loadJobId('EU', 'analytics_revenue', 'bill-1|PAID'));
  assert.notEqual(id, sink.loadJobId('US', 'appointments_stream', 'bill-1|PAID'));
  assert.notEqual(id, sink.loadJobId('US', 'analytics_revenue', 'bill-1|REFUNDED'));
  assert.equal(sink.loadJobId('US', 'analytics_revenue', 'bill-1|PAID', 1), `${id}_r1`);
  assert.ok(/^[A-Za-z0-9_]+$/.test(id));
  assert.throws(() => sink.loadJobId('US', 'analytics_revenue', ''), /EVENT_KEY_REQUIRED/);
});

test('D1: a 409 is "duplicate" only when the earlier job finished cleanly', async () => {
  const gets = [];
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') return new Response('{"error":{"message":"Already Exists"}}', { status: 409 });
    gets.push(String(url));
    return json({ status: { state: 'DONE' } });
  });
  const result = await sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'bill-1|PAID' });
  assert.deepEqual(result, { outcome: 'duplicate', jobId: sink.loadJobId('US', 'analytics_revenue', 'bill-1|PAID') });
  assert.match(gets[0], /\/jobs\/mc_load_analytics_revenue_[0-9a-f]{40}\?location=US$/);
});

test('D1: an earlier FAILED job with the same id is retried under the next attempt id, not reported as success', async () => {
  const posted = [];
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      const { job } = parseUpload(options);
      posted.push(job.jobReference.jobId);
      return posted.length === 1 ? new Response('{}', { status: 409 }) : json({ status: { state: 'PENDING' } });
    }
    return json({ status: { state: 'DONE', errorResult: { reason: 'invalid' } } });
  });
  const result = await sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k-retry' });
  const base = sink.loadJobId('US', 'analytics_revenue', 'k-retry');
  assert.deepEqual(posted, [base, `${base}_r1`]);
  assert.deepEqual(result, { outcome: 'submitted', jobId: `${base}_r1` });
});

test('D1: an earlier job still running is followed, and retries are bounded', async () => {
  mock.method(globalThis, 'fetch', async (url, options) => options.method === 'POST'
    ? new Response('{}', { status: 409 }) : json({ status: { state: 'RUNNING' } }));
  assert.equal((await sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k-running' })).outcome, 'submitted');
  mock.method(globalThis, 'fetch', async (url, options) => options.method === 'POST'
    ? new Response('{}', { status: 409 }) : json({ status: { state: 'DONE', errorResult: {} } }));
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k-exhausted' }), error => error.message === sink.ANALYTICS_KEY_EXHAUSTED && error.message === 'ANALYTICS_LOAD_RETRIES_EXHAUSTED');
});

test('B1: provider rejections throw a fixed code without the provider body or token', async () => {
  mock.method(globalThis, 'fetch', async () => new Response('synthetic private provider detail', { status: 503 }));
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k' }), error =>
    error.message === 'ANALYTICS_LOAD_REJECTED_503' && !/private|test-token/.test(error.message));
  mock.method(globalThis, 'fetch', async () => json({ status: { state: 'DONE', errorResult: { message: 'private' } } }));
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k' }), /^Error: ANALYTICS_LOAD_FAILED$/);
});

test('D6: a stalled token exchange and a stalled upload both end within the configured timeout', async () => {
  auth.mock.mockImplementation(async () => ({ getAccessToken: () => new Promise(() => {}) }));
  const started = Date.now();
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k' }), /AUTH_TIMEOUT/);
  assert.ok(Date.now() - started < 2000);
  auth.mock.mockImplementation(async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }));
  mock.method(globalThis, 'fetch', (url, options) => new Promise((resolve, reject) =>
    options.signal.addEventListener('abort', () => reject(options.signal.reason))));
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: 'k' }), error => error.name === 'TimeoutError');
});

test('B3: unknown columns, wrong types, bad regions and empty batches fail before any network or auth call', async () => {
  const fetched = mock.method(globalThis, 'fetch', async () => assert.fail('no network expected'));
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', { ...revenue, specialization: 'x' }, 'US', { eventKey: 'k' }), /UNKNOWN_COLUMN/);
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', { ...revenue, amount: '25' }, 'US', { eventKey: 'k' }), /BAD_VALUE/);
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', { ...revenue, timestamp: 'yesterday' }, 'US', { eventKey: 'k' }), /BAD_VALUE/);
  await assert.rejects(sink.loadAnalyticsRow('vitals', { data: '{"a":1}' }, 'US', { eventKey: 'k' }), /BAD_VALUE/);
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'ap-south-1', { eventKey: 'k' }));
  await assert.rejects(sink.loadAnalyticsRows('analytics_revenue', [], 'US', { eventKey: 'k' }), /NO_ROWS/);
  await assert.rejects(sink.loadAnalyticsRow('analytics_revenue', revenue, 'US', { eventKey: '' }), /EVENT_KEY_REQUIRED/);
  assert.equal(fetched.mock.callCount(), 0); assert.equal(auth.mock.callCount(), 0);
});

test('D3: a service writing only analytics tables needs no IoT settings', () => {
  const saved = { ...process.env };
  try {
    for (const name of ['PRIVACY_BQ_IOT_US', 'PRIVACY_BQ_IOT_EU', 'IOT_ANALYTICS_TABLE', 'IOT_ANALYTICS_BATCH_WINDOW_MS', 'PRIVACY_BQ_AI_US']) delete process.env[name];
    assert.equal(settings.getAnalyticsSinkSettings('US', 'analytics').datasetId, 'mediconnect_analytics');
    assert.throws(() => settings.getAnalyticsSinkSettings('US', 'iot'));
  } finally { Object.assign(process.env, saved); }
});

test('B1: null and undefined values are omitted; several rows of one event go in one job', async () => {
  let rows;
  mock.method(globalThis, 'fetch', async (url, options) => { rows = parseUpload(options).rows; return json({ status: { state: 'PENDING' } }); });
  const sweep = [{ appointment_id: 'a1', doctor_id: 'ANONYMIZED_PRACTITIONER', status: 'DOCTOR_DELETED', notes: undefined, cost: null },
    { appointment_id: 'a2', doctor_id: 'ANONYMIZED_PRACTITIONER', status: 'DOCTOR_DELETED' }];
  await sink.loadAnalyticsRows('appointments_stream', sweep, 'EU', { eventKey: 'doctor-deleted|d1' });
  assert.deepEqual(rows, [{ appointment_id: 'a1', doctor_id: 'ANONYMIZED_PRACTITIONER', status: 'DOCTOR_DELETED' },
    { appointment_id: 'a2', doctor_id: 'ANONYMIZED_PRACTITIONER', status: 'DOCTOR_DELETED' }]);
});

test('B4: waiting polls the regional job until DONE; job errors and timeouts are distinct failures', async () => {
  const polls = [];
  let states = ['RUNNING', 'DONE'];
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') return json({ status: { state: 'PENDING' } });
    polls.push(String(url));
    const state = states.shift() ?? 'RUNNING';
    return json({ status: state === 'ERROR' ? { state: 'DONE', errorResult: {} } : { state } });
  });
  assert.equal((await sink.loadAnalyticsRow('vitals', { data: { heartRate: 70 } }, 'EU', { eventKey: 'p|t', waitForCompletion: true })).outcome, 'loaded');
  assert.equal(polls.length, 2);
  assert.match(polls[0], /^https:\/\/analytics\.example\.test\/bigquery\/v2\/projects\/test-project\/jobs\/mc_load_vitals_[0-9a-f]{40}\?location=EU$/);
  states = ['ERROR'];
  await assert.rejects(sink.loadAnalyticsRow('vitals', { data: { heartRate: 70 } }, 'EU', { eventKey: 'p|t2', waitForCompletion: true }), /LOAD_FAILED/);
  states = [];
  await assert.rejects(sink.loadAnalyticsRow('vitals', { data: { heartRate: 70 } }, 'EU', { eventKey: 'p|t3', waitForCompletion: true }), /LOAD_UNCONFIRMED/);
});

test('D2: rows queued in one window and region go out as one waited job; every caller gets its result', async () => {
  const uploads = [];
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') { uploads.push(parseUpload(options)); return json({ status: { state: 'DONE' } }); }
    return json({ status: { state: 'DONE' } });
  });
  const results = await Promise.all([
    sink.loadAnalyticsRowBatched('vitals', { data: { heartRate: 70 } }, 'US', 'p1|t1|a'),
    sink.loadAnalyticsRowBatched('vitals', { data: { heartRate: 71 } }, 'US', 'p1|t1|b'),
    sink.loadAnalyticsRowBatched('vitals', { data: { heartRate: 72 } }, 'EU', 'p2|t1|c'),
  ]);
  assert.equal(uploads.length, 2, 'one job per region');
  assert.deepEqual(uploads.map(u => u.rows.length).sort(), [1, 2]);
  assert.equal(results[0].jobId, results[1].jobId);
  assert.ok(results.every(r => r.outcome === 'loaded'));
  mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 503 }));
  await assert.rejects(sink.loadAnalyticsRowBatched('vitals', { data: { heartRate: 70 } }, 'US', 'p1|t2|a'), /REJECTED_503/);
});

test('D7: the symptom, video and doctor writers produce rows their tables accept', async () => {
  const commRequire = createRequire(new URL('../communication-service/package.json', import.meta.url));
  const uploads = [];
  mock.method(globalThis, 'fetch', async (url, options) => { uploads.push(parseUpload(options)); return json({ status: { state: 'PENDING' } }); });
  const commSink = commRequire('./dist/shared/analytics-sink.js');
  mock.method(commRequire('google-auth-library').GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 't' }) }));
  mock.method(commRequire('google-auth-library').GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  // The writers' exact row shapes, as built in symptom.controller.ts, video.controller.ts and doctor.controller.ts.
  await commSink.loadAnalyticsRow('symptom_logs', { user_id: 'a'.repeat(64), timestamp: new Date().toISOString(), symptoms: 'cough, fever',
    risk_level: 'LOW', provider: 'test-provider', region: 'US' }, 'US', { eventKey: 'x1' });
  await commSink.loadAnalyticsRow('appointments_stream', { appointment_id: 'apt', doctor_id: 'doc', patient_id: 'a'.repeat(64),
    timestamp: new Date().toISOString(), specialization: 'General', status: 'COMPLETED', notes: 'Video consultation completed', cost: 0 }, 'EU', { eventKey: 'x2' });
  await sink.loadAnalyticsRow('doctor_onboarding_logs', { doctor_id: 'doc', event_type: 'SIGNUP', status: 'UNVERIFIED',
    timestamp: new Date().toISOString() }, 'US', { eventKey: 'x3' });
  assert.deepEqual(uploads.map(u => u.job.configuration.load.destinationTable.tableId), ['symptom_logs', 'appointments_stream', 'doctor_onboarding_logs']);
  assert.deepEqual(uploads.map(u => u.job.configuration.load.destinationTable.datasetId), ['mediconnect_ai', 'mediconnect_analytics_eu', 'mediconnect_analytics']);
});
