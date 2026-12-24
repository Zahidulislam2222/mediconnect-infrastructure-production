// Phase 3, 2026-12-05: a doctor's settings save sends name and specialization every time, and the service treated any
// save carrying them as a credential change: the synthetic doctor was suspended (PENDING_OFFICER_APPROVAL) by a
// schedule save, the patient list still showed them, and the booking failed at payment with 404. These tests run the
// real handlers over a fake table: unchanged identity fields keep the approval, real changes still suspend, and the
// patient list holds only bookable (APPROVED) doctors, across Scan pages.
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
delete process.env.REDIS_URL;

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const express = require('express');
const aws = require('./dist/shared/aws-config.js');
const crypto = require('./dist/shared/kms-crypto.js');
const audit = require('./dist/shared/audit.js');
const { updateDoctor, getDoctors } = require('./dist/doctor-service/src/controllers/doctor.controller.js');

const DOCTOR = 'doctor-a';
const enc = value => `enc:${value}`;
const dec = value => (typeof value === 'string' && value.startsWith('enc:') ? value.slice(4) : value);

function harness(rows, { pageSize = 100, failDecrypt = false } = {}) {
  const table = new Map(rows.map(row => [row.doctorId, structuredClone(row)]));
  const published = [];
  mock.restoreAll();
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    const kind = command.constructor.name; const input = command.input;
    if (kind === 'GetCommand') return { Item: structuredClone(table.get(input.Key.doctorId)) };
    if (kind === 'ScanCommand') {
      // T8-62: an erased row keeps no APPROVED status, but the erasure marker excludes it even if the status was reset.
      assert.equal(input.FilterExpression, 'verificationStatus = :approved AND attribute_not_exists(erasureStartedAt)', 'the patient list asks only for bookable doctors');
      const all = [...table.values()];
      const start = input.ExclusiveStartKey ? all.findIndex(row => row.doctorId === input.ExclusiveStartKey.doctorId) + 1 : 0;
      const page = all.slice(start, start + pageSize);
      const next = start + pageSize < all.length ? { doctorId: page.at(-1).doctorId } : undefined;
      return { Items: page.filter(row => row.verificationStatus === input.ExpressionAttributeValues[':approved']), LastEvaluatedKey: next };
    }
    if (kind === 'UpdateCommand') {
      const row = table.get(input.Key.doctorId);
      for (const part of input.UpdateExpression.replace(/^SET /, '').split(', ')) {
        const [left, right] = part.split(' = ');
        if (left.includes('.')) continue; // nested FHIR resource fields are not asserted here
        const name = input.ExpressionAttributeNames?.[left] ?? left;
        row[name] = input.ExpressionAttributeValues[right];
      }
      return { Attributes: structuredClone(row) };
    }
    throw new Error(`unexpected ${kind}`);
  } }));
  mock.method(crypto, 'decryptPHI', async fields => {
    if (failDecrypt) throw new Error('decrypt down');
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, dec(v)]));
  });
  mock.method(crypto, 'encryptPHI', async fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, enc(v)])));
  mock.method(audit, 'writeAuditLog', async () => undefined);
  mock.method(aws, 'getRegionalSNSClient', () => ({ send: async command => { published.push(command.input); return {}; } }));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { sub: DOCTOR, id: DOCTOR, region: 'us-east-1' }; next(); });
  app.put('/doctors/:id', updateDoctor);
  app.get('/doctors', getDoctors);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  return { app, table, published };
}

async function call(app, method, path, body) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally { server.close(); }
}

const approved = { doctorId: DOCTOR, name: enc('Dr. Mehz'), specialization: 'General Practice', verificationStatus: 'APPROVED', isOfficerApproved: false };

test('a settings save with unchanged name and specialization keeps the approval', async () => {
  const h = harness([approved]);
  const res = await call(h.app, 'PUT', `/doctors/${DOCTOR}`,
    { doctorId: DOCTOR, name: 'Dr. Mehz', specialization: 'General Practice', bio: 'New bio', phone: '+1 555 0100' });
  assert.equal(res.status, 200);
  assert.equal(h.table.get(DOCTOR).verificationStatus, 'APPROVED');
  assert.equal(h.table.get(DOCTOR).bio, 'New bio');
  assert.equal(h.published.length, 0, 'no compliance alert for an unchanged identity');
});

test('a real change of name or specialization still suspends pending officer review', async () => {
  for (const change of [{ name: 'Dr. Someone Else' }, { specialization: 'Cardiology' }]) {
    const h = harness([approved]);
    const res = await call(h.app, 'PUT', `/doctors/${DOCTOR}`, { name: 'Dr. Mehz', specialization: 'General Practice', ...change });
    assert.equal(res.status, 200, JSON.stringify(change));
    assert.equal(h.table.get(DOCTOR).verificationStatus, 'PENDING_OFFICER_APPROVAL', JSON.stringify(change));
    assert.equal(h.table.get(DOCTOR).isOfficerApproved, false);
    assert.equal(h.published.length, 1);
  }
});

test('the stored name cannot be compared while decryption is down: the save is refused, not guessed', async () => {
  const h = harness([approved], { failDecrypt: true });
  const res = await call(h.app, 'PUT', `/doctors/${DOCTOR}`, { name: 'Dr. Mehz', bio: 'x' });
  assert.equal(res.status, 503);
  assert.equal(h.table.get(DOCTOR).verificationStatus, 'APPROVED');
});

test('the patient list holds only approved doctors, across scan pages, with names decrypted', async () => {
  const rows = [
    approved,
    { doctorId: 'doctor-b', name: enc('Pending'), verificationStatus: 'PENDING_OFFICER_APPROVAL' },
    { doctorId: 'doctor-c', name: enc('Unverified'), verificationStatus: 'UNVERIFIED' },
    { doctorId: 'doctor-d', name: enc('Second Approved'), verificationStatus: 'APPROVED' },
  ];
  const h = harness(rows, { pageSize: 1 });
  const res = await call(h.app, 'GET', '/doctors');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.doctors.map(d => [d.doctorId, d.name]).sort(), [[DOCTOR, 'Dr. Mehz'], ['doctor-d', 'Second Approved']]);
});

test('a decryption failure answers once with 503 (it used to answer per row, then again)', async () => {
  const h = harness([approved, { ...approved, doctorId: 'doctor-d' }], { failDecrypt: true });
  const res = await call(h.app, 'GET', '/doctors');
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'PHI_DECRYPTION_UNAVAILABLE');
});
