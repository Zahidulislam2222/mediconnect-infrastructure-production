// The request counter of every service with a scripted Redis client: working, failing at the start, slow, given up.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
Object.assign(process.env, { NODE_ENV: 'test', REDIS_URL: '' });
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const redis = require('./dist/shared/redis.js');
const faults = []; process.on('unhandledRejection', error => faults.push(error.message));
let mode = 'broken', connected = true, counts = {}, loads = 0, reconnects = 0;
const client = { status: 'ready', connect: async () => { reconnects++; }, call: async (command, ...args) => {
  if (mode === 'broken') throw new Error('Connection is closed.');
  if (mode === 'slow') return new Promise(resolve => setTimeout(() => resolve([99, 1000]), 3000).unref());
  if (command === 'SCRIPT') { loads++; return 'sha'; }
  assert.equal(command, 'EVALSHA'); const key = args[2]; counts[key] = (counts[key] ?? 0) + 1; return [counts[key], 60000];
} };
mock.method(redis, 'getRedisClient', () => client);
mock.method(redis, 'isRedisConnected', () => connected);
const { createRateLimitStore } = require('./dist/shared/rate-limit-store.js');

test('counts in Redis when it works, also after the scripts could not be loaded at the start', async () => {
  const store = createRateLimitStore('test:a'); store.init({ windowMs: 60000 });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.deepEqual(faults, []);
  mode = 'working';
  assert.deepEqual([(await store.increment('p')).totalHits, (await store.increment('p')).totalHits, counts], [1, 2, { 'mediconnect:test:a:p': 2 }]); assert.ok(loads > 0);
});

test('a slow or failing Redis is not waited for; the count goes on in this process', async () => {
  const store = createRateLimitStore('test:b'); store.init({ windowMs: 60000 });
  for (const [state, hits] of [['slow', 1], ['broken', 2]]) {
    mode = state; const started = performance.now();
    assert.equal((await store.increment('p')).totalHits, hits); assert.ok(performance.now() - started < 1000, state);
  }
  await new Promise(resolve => setTimeout(resolve, 20)); assert.deepEqual(faults, []);
});

test('a client that gave up is asked to reconnect, not on every request', async () => {
  const store = createRateLimitStore('test:c'); store.init({ windowMs: 60000 }); mode = 'working'; connected = false; client.status = 'end';
  for (let i = 1; i <= 5; i++) assert.equal((await store.increment('p')).totalHits, i);
  assert.equal(reconnects, 1);
});

test('the assistant keeps an answer in the same Redis, and does without it when Redis is away or slow', async () => {
  const kept = new Map(); Object.assign(client, { get: async key => mode === 'slow' ? new Promise(() => {}) : kept.get(key) ?? null, set: async (...args) => { kept.set(args[0], args[1]); assert.deepEqual(args.slice(2), ['EX', 60]); return 'OK'; } });
  const { cache } = require('./dist/communication-service/src/controllers/chatbot.controller.js');
  mode = 'working'; connected = true; client.status = 'ready';
  assert.equal(await cache.get('k'), null); await cache.set('k', 'answer', 60); assert.equal(await cache.get('k'), 'answer');
  mode = 'slow'; assert.equal(await cache.get('k'), null);
  connected = false; assert.equal(await cache.get('k'), null); await cache.set('k', 'other', 60); assert.equal(kept.get('chatbot:k'), 'answer');
});
