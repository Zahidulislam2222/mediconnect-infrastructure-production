// T3-2 (memory/phase0-20261204): every revenue analytics row carries a deterministic insertId so a repeated insert
// of the same ledger event is dropped by BigQuery's best-effort deduplication instead of inflating revenue.
// Local doubles only; no Google or BigQuery requests.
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
  const bodies = [];
  mock.method(GoogleAuth.prototype, 'getClient', async () => ({ getAccessToken: async () => ({ token: 'test-token' }) }));
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  mock.method(globalThis, 'fetch', async (_url, options) => { bodies.push(JSON.parse(options.body)); return new Response('{}'); });
  try { for (const event of events) await billing.pushRevenueToBigQuery(event, 'EU'); }
  finally { mock.restoreAll(); }
  return bodies.map(body => body.rows[0]);
}

const paid = { billId: 'test-bill', patientId: 'test-patient', doctorId: 'test-doctor', amount: 50, status: 'PAID' };

test('a repeated revenue event reuses one insertId so BigQuery can drop the duplicate', async () => {
  const rows = await capture([paid, { ...paid }]);
  assert.equal(rows.length, 2);
  assert.match(rows[0].insertId, /^[0-9a-f]{64}$/);
  assert.equal(rows[0].insertId, rows[1].insertId);
});

test('distinct ledger events on the same bill keep distinct insertIds', async () => {
  const rows = await capture([paid, { ...paid, status: 'REFUNDED', amount: 50 }, { ...paid, status: 'DISPUTED', type: 'DISPUTE' }]);
  assert.equal(new Set(rows.map(row => row.insertId)).size, 3);
});

test('the booking push and the payment webhook push of one payment share an insertId', async () => {
  // Booking sends type BOOKING_FEE and status PAID; the webhook sends neither and relies on the PAID default.
  const [booking, webhook] = await capture([{ ...paid, type: 'BOOKING_FEE' }, { billId: 'test-bill', patientId: 'test-patient', doctorId: 'test-doctor', amount: 50 }]);
  assert.equal(booking.insertId, webhook.insertId);
});

test('partial refunds with different cumulative amounts stay distinct', async () => {
  const rows = await capture([{ ...paid, status: 'REFUNDED', amount: 20 }, { ...paid, status: 'REFUNDED', amount: 50 }]);
  assert.notEqual(rows[0].insertId, rows[1].insertId);
});
