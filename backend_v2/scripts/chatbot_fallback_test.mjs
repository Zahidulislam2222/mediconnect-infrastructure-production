// Chatbot turns without a trusted model answer (assistant review 2 #7): a fallback text is never cached, never saved to
// the session history and a turn with no model answer does not use up a daily message. Local HTTP with every store,
// model and event boundary faked; DNS and outbound fetch guards fail the run if anything tries to leave the machine.
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.NODE_ENV = 'test';
// Distinct table names (.env.example has the same placeholder for both), read by the controller at import.
process.env.TABLE_CHAT_SESSIONS = 'test-chat-sessions';
process.env.TABLE_CHATBOT_USAGE = 'test-chatbot-usage';

const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const awsConfig = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const eventBus = require('./dist/shared/event-bus.js');
const metrics = require('./dist/shared/metrics.js');
const { modelRouter } = require('./dist/communication-service/src/utils/model-router.js');
const { AIUnavailableError } = require('./dist/communication-service/src/utils/clinical-assessment.js');
const { skippedValidation } = require('./dist/communication-service/src/utils/rag-validators.js');
const { markAiReservation } = require('./dist/communication-service/src/utils/ai-provider.js');
const chatbot = require('./dist/communication-service/src/controllers/chatbot.controller.js');

const realFetch = globalThis.fetch;
const realLookup = dns.lookup.bind(dns);
afterEach(() => { mock.restoreAll(); globalThis.fetch = realFetch; });

test('turnPersistence: only validated or high-confidence answers are cached; fallbacks are not saved; reserved turns count', () => {
  const { turnPersistence } = chatbot;
  const validated = { ...skippedValidation('unused'), skipped: false, overallVerdict: 'pass', trusted: true };
  assert.deepEqual(turnPersistence(true, validated, true), { cache: true, countUsage: true, saveHistory: true });
  assert.deepEqual(turnPersistence(true, skippedValidation('high confidence', true), true), { cache: true, countUsage: true, saveHistory: true });
  assert.deepEqual(turnPersistence(true, { ...validated, overallVerdict: 'warn', trusted: false }, true), { cache: false, countUsage: true, saveHistory: true },
    'validation could not run (cap reached): shown with its warning, never cached');
  assert.deepEqual(turnPersistence(true, { ...validated, overallVerdict: 'fail', passed: false, trusted: false }, true), { cache: false, countUsage: true, saveHistory: false },
    'failed validation: the fallback text is not saved to history');
  const noAnswer = skippedValidation('No model answer to validate');
  assert.deepEqual(turnPersistence(false, noAnswer, true), { cache: false, countUsage: true, saveHistory: false },
    'reserved (possibly billed) but no answer: the turn still counts');
  assert.deepEqual(turnPersistence(false, noAnswer, false), { cache: false, countUsage: false, saveHistory: false },
    'refused before any reservation: not counted');
});

for (const [label, reserveFirst] of [['refused before reserving', false], ['reserved then failed', true]]) {
test(`real local HTTP (${label}): no history, no validation call; the turn counts only if a reservation was made`, async () => {
  const blocked = [];
  mock.method(dns, 'lookup', (host, ...rest) => {
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return realLookup(host, ...rest);
    blocked.push(host);
    const callback = rest.at(-1);
    process.nextTick(() => callback(Object.assign(new Error(`test: DNS blocked for ${host}`), { code: 'ENOTFOUND' })));
  });
  const writes = [];
  mock.method(awsConfig, 'getRegionalClient', () => ({ async send(command) {
    const name = command.constructor.name;
    if (name === 'GetCommand') return {};
    if (name === 'QueryCommand') return { Items: [] };
    writes.push({ name, table: command.input.TableName });
    return {};
  } }));
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(eventBus, 'publishEvent', async () => {});
  mock.method(metrics, 'publishMetric', async () => {});
  const routed = [];
  mock.method(modelRouter, 'route', async task => {
    routed.push(task);
    if (reserveFirst) markAiReservation();
    throw new AIUnavailableError();
  });
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(process.env.LIGHTRAG_URL)) return new Response(JSON.stringify({ response: '' }), { status: 200 });
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init);
    blocked.push(String(url));
    throw new Error('test: outbound fetch blocked');
  };

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.post('/chatbot/message', (req, res, next) => { req.user = { sub: 'test-patient' }; return chatbot.sendMessage(req, res, next); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/chatbot/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-region': 'US' },
      body: JSON.stringify({ message: 'How do I book an appointment with a doctor?' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.message, /temporarily unavailable/);
    assert.equal(routed.includes('validation'), false, 'no billed validation of a fallback text');
    const tables = writes.map(write => write.table);
    assert.equal(tables.includes(process.env.TABLE_CHAT_SESSIONS), false, 'fallback text not saved to the session history');
    assert.equal(tables.includes(process.env.TABLE_CHATBOT_USAGE), reserveFirst, 'a daily message is used only after a reservation');
    assert.equal(typeof body.remaining, 'number');
  } finally {
    // Close the keep-alive connection fetch left open, so the process can exit at once (review 3 #7).
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  assert.deepEqual(blocked, [], 'no network host was contacted');
});
}
