// D-45, 2026-12-23: the limits for records said "per user" but ran before the sign-in check, so everybody at one address
// shared 20 (doctor) or 15 (patient) requests a minute, and a few page loads locked a doctor out.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.REDIS_URL = '';

for (const service of ['doctor', 'patient']) {
  test(`${service}-service: records are limited per sign-in, not per address`, async () => {
    const require = createRequire(new URL(`../${service}-service/package.json`, import.meta.url)), express = require('express');
    const { createRecordLimiter, RECORD_REQUESTS_PER_MINUTE: limit } = require('./dist/shared/record-limiter.js');
    assert.match(readFileSync(new URL(`../${service}-service/dist/${service}-service/src/index.js`, import.meta.url), 'utf8'), /createRecordLimiter\)?\(/);
    const app = express(); app.use(createRecordLimiter('test', 'wait')); app.get('/', (_req, res) => res.json({}));
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const ask = async authorization => (await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: authorization ? { authorization } : {} })).status;
    try {
      for (let i = 0; i < limit; i++) assert.equal(await ask('Bearer h.one.s'), 200);
      assert.equal(await ask('Bearer h.one.s'), 429); assert.equal(await ask('Bearer h.two.s'), 200, 'a colleague at the same address');
      for (const same of ['Bearer h.one.s 1', 'Bearer h.one.s 2', 'Bearer h.one.other', 'bearer h.one.s']) assert.equal(await ask(same), 429, same);
      for (let i = 0; i < limit; i++) assert.equal(await ask(), 200);
      assert.equal(await ask(), 429, 'without a token the address counts');
    } finally { server.closeAllConnections(); server.close(); }
  });
}

test('paid face and document checks: few per account and hour, after the sign-in check', async () => {
  const require = createRequire(new URL('../doctor-service/package.json', import.meta.url)), express = require('express');
  const { createPaidCheckLimiter, PAID_CHECKS_PER_HOUR: limit } = require('./dist/shared/record-limiter.js');
  const app = express(); app.use((req, _res, next) => { req.user = { sub: req.get('x-test-user') }; next(); }, createPaidCheckLimiter('test-paid')); app.post('/', (_req, res) => res.json({}));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const ask = async user => (await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers: { 'x-test-user': user } })).status;
  try {
    for (let i = 0; i < limit; i++) assert.equal(await ask('a'), 200);
    assert.deepEqual([await ask('a'), await ask('b')], [429, 200]);
  } finally { server.closeAllConnections(); server.close(); }
  for (const [file, paths] of [['doctor-service/src/routes/doctor.routes.ts', ['/doctors/:id/verify-diploma', '/doctors/:id/verify-identity']], ['patient-service/src/routes/patient.routes.ts', ['/patients/:id/verify-identity']]]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const path of paths) assert.match(source.split('\n').find(line => line.includes(`'${path}'`)), /paidCheckLimiter, validate/, path);
  }
});
