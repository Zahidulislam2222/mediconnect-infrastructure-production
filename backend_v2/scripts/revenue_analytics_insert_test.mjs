// T3-2 (memory/phase0-20261204), updated for M4 (memory/bigquery-load-20261204): every revenue analytics event is one
// BigQuery load job whose job id is derived from the ledger event, so a repeated event is refused by BigQuery as an
// existing job instead of inflating revenue. Local doubles only; no Google or BigQuery requests.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const { GoogleAuth } = require('google-auth-library');
const billing = require('./dist/booking-service/src/controllers/billing.controller.js');

async function capture(events) {
  const jobs = [];
  mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  mock.method(globalThis, 'fetch', async (_url, options) => {
    const parts = options.body.split('--mediconnect_analytics_load');
    const job = JSON.parse(parts[1].split('\r\n\r\n')[1]);
    const row = JSON.parse(parts[2].split('\r\n\r\n')[1]);
    jobs.push({ jobId: job.jobReference.jobId, table: job.configuration.load.destinationTable, row });
    return new Response('{"status":{"state":"PENDING"}}');
  });
  try { for (const event of events) await billing.pushRevenueToBigQuery(event, 'EU'); }
  finally { mock.restoreAll(); }
  return jobs;
}

const paid = { billId: 'test-bill', patientId: 'test-patient', doctorId: 'test-doctor', amount: 50, status: 'PAID' };

test('a repeated revenue event reuses one load-job id so BigQuery refuses the duplicate', async () => {
  const jobs = await capture([paid, { ...paid }]);
  assert.equal(jobs.length, 2);
  assert.match(jobs[0].jobId, /^mc_load_analytics_revenue_[0-9a-f]{40}$/);
  assert.equal(jobs[0].jobId, jobs[1].jobId);
  assert.equal(jobs[0].table.datasetId, 'mediconnect_analytics_eu');
  assert.equal(jobs[0].row.amount, 50);
  assert.match(jobs[0].row.patient_id, /^[0-9a-f]{64}$/);
});

test('distinct ledger events on the same bill keep distinct job ids', async () => {
  const jobs = await capture([paid, { ...paid, status: 'REFUNDED', amount: 50 }, { ...paid, status: 'DISPUTED', type: 'DISPUTE' }]);
  assert.equal(new Set(jobs.map(job => job.jobId)).size, 3);
});

test('the booking push and the payment webhook push of one payment share a job id', async () => {
  // Booking sends type BOOKING_FEE and status PAID; the webhook sends neither and relies on the PAID default.
  const [booking, webhook] = await capture([{ ...paid, type: 'BOOKING_FEE' }, { billId: 'test-bill', patientId: 'test-patient', doctorId: 'test-doctor', amount: 50 }]);
  assert.equal(booking.jobId, webhook.jobId);
});

test('partial refunds with different cumulative amounts stay distinct', async () => {
  const jobs = await capture([{ ...paid, status: 'REFUNDED', amount: 20 }, { ...paid, status: 'REFUNDED', amount: 50 }]);
  assert.notEqual(jobs[0].jobId, jobs[1].jobId);
});

test('a numeric string amount is stored as a number; a non-numeric amount is left empty, not rejected', async () => {
  const jobs = await capture([{ ...paid, amount: '12.5' }, { ...paid, status: 'VOID', amount: 'n/a' }]);
  assert.equal(jobs[0].row.amount, 12.5);
  assert.equal('amount' in jobs[1].row, false);
});

test('a dispute won (status PAID again) is a new event, not the original payment', async () => {
  const jobs = await capture([paid, { ...paid, status: 'PAID', type: 'DISPUTE_RESOLVED' }]);
  assert.notEqual(jobs[0].jobId, jobs[1].jobId);
});

test('the amount in the key is the normalised one, so "25" and 25 are the same event', async () => {
  const jobs = await capture([{ ...paid, amount: '25' }, { ...paid, amount: 25 }]);
  assert.equal(jobs[0].jobId, jobs[1].jobId);
});

// T3-4 review: two equal partial refunds differ only in their event reference (the cumulative refunded amount).
test('equal refund amounts with different event references keep distinct job ids; the same reference repeats', async () => {
  const refund = { ...paid, amount: -10, status: 'PARTIALLY_REFUNDED', type: 'REFUND' };
  const jobs = await capture([{ ...refund, eventRef: 'refunded-to:1000' }, { ...refund, eventRef: 'refunded-to:2000' }, { ...refund, eventRef: 'refunded-to:2000' }]);
  assert.notEqual(jobs[0].jobId, jobs[1].jobId);
  assert.equal(jobs[1].jobId, jobs[2].jobId);
});

test('a failed load is logged and swallowed by default, rethrown when the caller requires the row', async () => {
  mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 503 }));
  try {
    await billing.pushRevenueToBigQuery(paid, 'EU');
    await assert.rejects(billing.pushRevenueToBigQuery(paid, 'EU', { required: true }), /ANALYTICS_LOAD/);
  } finally { mock.restoreAll(); }
});

// T3-4 review 2 #4: a required row waits for the load job, so a job that fails after it was accepted is not taken as
// recorded; a best-effort row returns once the job is accepted.
test('a required load waits for the job and fails on a job error; a best-effort load does not wait', async () => {
  process.env.PRIVACY_BQ_POLL_DELAY_MS = '1';
  const reads = [];
  mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  mock.method(globalThis, 'fetch', async (url, options) => {
    if ((options?.method ?? 'GET') === 'GET') { reads.push(String(url)); return new Response('{"status":{"state":"DONE","errorResult":{"reason":"invalid"}}}'); }
    return new Response('{"status":{"state":"PENDING"}}');
  });
  try {
    await billing.pushRevenueToBigQuery(paid, 'EU');
    assert.equal(reads.length, 0, 'best effort: accepted is enough');
    await assert.rejects(billing.pushRevenueToBigQuery({ ...paid, status: 'REFUNDED' }, 'EU', { required: true }), /ANALYTICS_LOAD_FAILED/);
    assert.ok(reads.length >= 1, 'required: the job status was read');
  } finally { mock.restoreAll(); }
});

// T3-4 review 3 #4: a refund row loaded late (outbox) keeps the time the refund was recorded, so it lands in the right
// revenue period; a row without a recorded time (or an unreadable one) is stamped with the load time as before.
test('a recorded event time is kept; a missing or invalid one falls back to the load time', async () => {
  const before = Date.now();
  const jobs = await capture([{ ...paid, timestamp: '2026-12-31T23:59:00.000Z' }, paid, { ...paid, status: 'X', timestamp: 'not a time' }]);
  assert.equal(jobs[0].row.timestamp, '2026-12-31T23:59:00.000Z');
  for (const job of jobs.slice(1)) assert.ok(Date.parse(job.row.timestamp) >= before, 'load time');
  assert.equal(jobs[0].jobId, jobs[1].jobId, 'the time is not part of the event key');
});
