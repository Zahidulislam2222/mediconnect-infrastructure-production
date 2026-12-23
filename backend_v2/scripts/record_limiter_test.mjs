// D-45, 2026-12-23: the limits for records said "per user" but ran before the sign-in check, so everybody at one address
// shared 20 (doctor) or 15 (patient) requests a minute, and a few page loads locked a doctor out.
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
      for (let i = 0; i < limit; i++) assert.equal(await ask('Bearer one'), 200);
      assert.equal(await ask('Bearer one'), 429); assert.equal(await ask('Bearer two'), 200, 'a colleague at the same address');
      for (let i = 0; i < limit; i++) assert.equal(await ask(), 200);
      assert.equal(await ask(), 429, 'without a token the address counts');
    } finally { server.closeAllConnections(); server.close(); }
  });
}
