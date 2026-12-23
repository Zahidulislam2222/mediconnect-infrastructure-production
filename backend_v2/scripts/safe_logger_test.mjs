// The one logger of the five Node services. Found 2026-12-23: it cleaned a copy of the details and printed the originals, so
// an e-mail address, password or authorization header in an error reached the log; an error pointing to itself crashed it.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.LOG_LEVEL = 'info';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const { Writable } = require('node:stream');
const winston = require('winston');
const { logger, safeError, safeLog, createLogger } = require('./dist/shared/logger.js');

const lines = [];
logger.clear();
// The same printer the service uses, writing to memory.
logger.add(new winston.transports.Stream({ format: winston.format.simple(), stream: new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } }) }));
const written = async run => { lines.length = 0; run(); await new Promise(resolve => setImmediate(resolve)); assert.equal(lines.length, 1); return lines[0]; };
const PRIVATE = /jane@|FAKE|123-45-6789|555-123-4567/;

const providerError = () => Object.assign(new Error('lookup failed for jane@example.test, 555-123-4567'), {
  code: 'ECONNREFUSED', statusCode: 503, config: { headers: { Authorization: 'Bearer FAKE.token' }, url: 'https://x.test/?email=jane@example.test' }, response: { data: { name: 'FAKE Person' } }, token: 'FAKE',
});
for (const [label, run] of [
  ['an error', () => safeError('failed', providerError())],
  ['an error inside an object', () => safeError('failed', { error: providerError() })],
  ['an error after another detail', () => safeError('failed', { at: 1 }, providerError())],
  ['a plain object', () => safeLog('saved', { email: 'jane@example.test', password: 'FAKE', nested: [{ ssn: '123-45-6789', apiKey: 'FAKE' }] })],
  ['a header in text', () => safeError('refused: Bearer FAKE.token sk_test_FAKEFAKE')],
  ['a named logger', () => createLogger('x').warn('note', { cookie: 'FAKE', text: 'call 555-123-4567' })],
  ['the logger itself', () => logger.error('direct', providerError())],
]) test(`no private data or secret is printed: ${label}`, async () => { assert.doesNotMatch(await written(run), PRIVATE); });

test('what is needed to find a fault stays: code, status, stack, ids and counts', async () => {
  const line = await written(() => safeError('failed', providerError()));
  for (const part of ['ECONNREFUSED', '503', 'safe_logger_test.mjs', 'lookup failed for j***@example.test']) assert.ok(line.includes(part), `${part} in ${line}`);
  assert.doesNotMatch(line, /config|response/);
  const id = '0b7e6a52-1c1f-4d0a-9d5e-123412341234';
  const counts = await written(() => safeLog('answered', { appointmentId: id, inputTokens: 1200, ok: true, none: null }));
  for (const part of [id, '"inputTokens":1200', '"ok":true', '"none":null']) assert.ok(counts.includes(part), `${part} in ${counts}`);
});

test('an error that points to itself, a deep one and a very large one are cut, quickly', async () => {
  const self = new Error('cyclic'); self.self = self; self.cause = self;
  const loop = { name: 'loop' }; loop.self = loop; loop.list = [loop];
  let deep = {}; for (let n = 0; n < 50_000; n++) deep = { deep };
  const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [`k${n}`, { text: 'x'.repeat(10_000) }]));
  for (const value of [self, loop, { deep }, wide, { data: Buffer.alloc(1_000_000) }]) {
    const started = performance.now(), line = await written(() => safeError('failed', value));
    assert.ok(line.length < 300_000, `${line.length} characters`); assert.ok(performance.now() - started < 2000);
  }
});
