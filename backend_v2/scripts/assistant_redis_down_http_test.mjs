// M5: the real service app with a configured Redis that cannot be reached. Emergencies are answered at once, other requests
// soon, the limits still count (in this process), and the process survives Redis giving up. Nothing leaves this computer.
import './fixtures/no-cloud.mjs';
import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
Object.assign(process.env, { AWS_EC2_METADATA_DISABLED: 'true', NODE_ENV: 'test', REDIS_URL: 'redis://127.0.0.1:1' });
delete process.env.REDIS_TLS;
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const { CognitoJwtVerifier } = require('aws-jwt-verify');
mock.method(CognitoJwtVerifier, 'create', () => ({ verify: async token => ({ sub: token, 'cognito:groups': ['patient'] }) }));
const aws = require('./dist/shared/aws-config.js');
mock.method(require('./dist/shared/audit.js'), 'writeAuditLog', async () => {});
mock.method(aws, 'getRegionalClient', () => ({ send: async () => ({ Item: { isIdentityVerified: false } }) }));
const faults = []; process.on('unhandledRejection', error => faults.push(error.message)); process.on('uncaughtException', error => faults.push(error.message));
const { app } = require('./dist/communication-service/src/index.js');
const { getRedisClient } = require('./dist/shared/redis.js');
let server;
before(async () => { server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); });
after(async () => { getRedisClient()?.disconnect(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
const post = async (path, body, user = 'patient-1') => {
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', 'x-user-region': 'US', authorization: `Bearer ${user}` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json(), took: performance.now() - started };
};
const checkBoth = async when => {
  const chat = await post('/chatbot/message', { message: 'I cannot breathe' }), symptoms = await post('/ai/symptoms', { text: 'I cannot breathe' });
  assert.deepEqual([chat.status, chat.body.intent, symptoms.status, symptoms.body.analysis?.risk], [200, 'emergency', 200, 'Critical'], when);
  assert.ok(chat.took < 1500 && symptoms.took < 1500, `${when}: ${chat.took.toFixed(0)} and ${symptoms.took.toFixed(0)} ms`);
};

test('an emergency is answered at once and every other request soon while Redis cannot be reached', async () => {
  await checkBoth('at the start');
  const other = await post('/chatbot/message', { message: 'How do I book?' });
  assert.equal(other.status, 403); assert.ok(other.took < 1500, `${other.took} ms`); assert.match(other.body.message, /911/);
});

test('the limits still count without Redis', async () => {
  const statuses = []; for (let i = 0; i < 7; i++) statuses.push((await post('/ai/symptoms', { text: 'a mild cough' }, 'patient-2')).status);
  assert.deepEqual([statuses.slice(0, 5), statuses.slice(5)], [[403, 403, 403, 403, 403], [429, 429]]);
});

test('the process survives the moment the Redis client gives up, and still answers', { timeout: 30000 }, async () => {
  const client = getRedisClient();
  while (client.status !== 'end') await new Promise(resolve => setTimeout(resolve, 100));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(faults, []); await checkBoth('after giving up');
  assert.equal((await post('/chatbot/message', { message: 'How do I book?' })).status, 403);
});
