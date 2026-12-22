// Chatbot turns without a trusted model answer (assistant review 2 #7): a fallback text is never cached, never saved to
// the session history and a turn with no model answer does not use up a daily message. Local HTTP with every store,
// model and event boundary faked; DNS and outbound fetch guards fail the run if anything tries to leave the machine.
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import Module from 'node:module';
import { holds } from './fixtures/dynamodb-conditions.mjs';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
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
const { answerCacheKey } = require('./dist/communication-service/src/services/assistant-turn.js');
const { markAiReservation } = require('./dist/communication-service/src/utils/ai-provider.js');
// The answer cache: an in-memory stand-in for the optional Redis client.
const answerCache = new Map();
const load = Module._load;
Module._load = (name, ...rest) => name === 'redis' ? { createClient: () => ({ connect: async () => {},
  get: async key => answerCache.get(key) ?? null, setEx: async (key, _ttl, value) => { answerCache.set(key, value); } }) } : load(name, ...rest);
const chatbot = require('./dist/communication-service/src/controllers/chatbot.controller.js');

const { app: serviceApp } = require('./dist/communication-service/src/index.js'); // exported without starting it
const PATIENT = { sub: 'test-patient', id: 'test-patient', region: 'US', isPatient: true };
const tally = results => results.reduce((counts, { status, body }) => { const key = body.error ?? status; counts[key] = (counts[key] ?? 0) + 1; return counts; }, {});
const realFetch = globalThis.fetch;
const realLookup = dns.lookup.bind(dns);
afterEach(() => { answerCache.clear(); mock.restoreAll(); globalThis.fetch = realFetch; });

// turnPersistence itself is covered in assistant_turn_test.mjs.
/** A local HTTP harness around the real controller with every store, model and event boundary faked. */
async function harness({ user, route, usage }) {
  const blocked = [];
  mock.method(dns, 'lookup', (host, ...rest) => {
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return realLookup(host, ...rest);
    blocked.push(host);
    const callback = rest.at(-1);
    process.nextTick(() => callback(Object.assign(new Error(`test: DNS blocked for ${host}`), { code: 'ENOTFOUND' })));
  });
  // Stateful usage rows with the live update expressions; every other write is recorded.
  const rows = new Map();
  const writes = [], queries = [];
  const today = usage && { patientId: user.sub, date: new Date().toISOString().split('T')[0] };
  if (usage) rows.set(JSON.stringify(today), { ...today, ...usage });
  const conditionFailed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
  mock.method(awsConfig, 'getRegionalClient', () => ({ async send(command) {
    const name = command.constructor.name;
    const input = structuredClone(command.input);
    await new Promise(resolve => setImmediate(resolve)); // let concurrent requests interleave as they do on a network
    if (name === 'QueryCommand') { queries.push(input); return { Items: [] }; }
    const key = JSON.stringify(input.Key ?? {});
    const row = rows.get(key);
    if (name === 'GetCommand') return { Item: row };
    // A saved turn is one transaction of two conditional puts.
    for (const { Put } of input.TransactItems ?? []) {
      assert.ok(Put.ConditionExpression, 'a message never overwrites another'); writes.push({ name, table: Put.TableName, item: Put.Item });
    }
    if (input.TransactItems) return {};
    writes.push({ name, table: input.TableName, update: input.UpdateExpression, item: input.Item });
    if (name === 'PutCommand') rows.set(JSON.stringify({ sessionId: input.Item.sessionId, messageIndex: input.Item.messageIndex }), input.Item);
    if (name !== 'UpdateCommand' || input.TableName !== process.env.TABLE_CHATBOT_USAGE) return {};
    const values = input.ExpressionAttributeValues;
    assert.ok(input.ConditionExpression, 'T8-58: every usage write is conditional');
    const latest = rows.get(key);
    if (!holds(latest, input.ConditionExpression, input.ExpressionAttributeNames, values)) throw conditionFailed();
    const next = { ...input.Key, ...latest };
    for (const [, target, base, sign, amount] of input.UpdateExpression.matchAll(/(messagesUsed|tokensUsed) = (if_not_exists\(\1, :zero\)|\1) ([+-]) (:\w+)/g)) {
      const current = next[target] ?? (base.startsWith('if_not_exists') ? 0 : assert.fail(`${target} is missing`));
      next[target] = current + (sign === '+' ? 1 : -1) * values[amount];
    }
    if (input.UpdateExpression.includes('#ttl = if_not_exists(#ttl, :ttl)')) next.ttl ??= values[':ttl'];
    rows.set(key, next);
    if (!input.ReturnValues) return {};
    assert.equal(input.ReturnValues, 'UPDATED_NEW');
    return { Attributes: { messagesUsed: next.messagesUsed, tokensUsed: next.tokensUsed, ttl: next.ttl } };
  } }));
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(eventBus, 'publishEvent', async () => {});
  mock.method(metrics, 'publishMetric', async () => {});
  const routed = [];
  mock.method(modelRouter, 'route', async task => { routed.push(task); return route(task); });
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(process.env.LIGHTRAG_URL)) return new Response(JSON.stringify({ response: '' }), { status: 200 });
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init);
    blocked.push(String(url));
    throw new Error('test: outbound fetch blocked');
  };
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.post('/chatbot/message', (req, res, next) => { if (user) req.user = user; return chatbot.sendMessage(req, res, next); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const send = async (message, sessionId) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/chatbot/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-region': 'US' }, body: JSON.stringify({ message, sessionId }),
    });
    return { status: response.status, body: await response.json() };
  };
  const close = async () => {
    // Close the keep-alive connection fetch left open, so the process can exit at once (review 3 #7).
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(blocked, [], 'no network host was contacted');
  };
  const usageRow = patientId => [...rows.entries()].find(([key]) => JSON.parse(key).patientId === patientId)?.[1];
  return { send, close, routed, writes, queries, usageRow };
}

for (const [label, reserveFirst] of [['refused before reserving', false], ['reserved then failed', true]]) {
  test(`real local HTTP (${label}): no history, no validation call; the claimed message is kept only if a reservation was made`, async () => {
    const world = await harness({ user: { sub: 'test-patient' }, route: async () => {
      if (reserveFirst) markAiReservation();
      throw new AIUnavailableError();
    } });
    try {
      const { status, body } = await world.send('How do I book an appointment with a doctor?');
      assert.equal(status, 200);
      assert.match(body.message, /temporarily unavailable/);
      assert.equal(world.routed.includes('validation'), false, 'no billed validation of a fallback text');
      assert.equal(world.writes.some(write => write.table === process.env.TABLE_CHAT_SESSIONS), false, 'fallback text not saved to the session history');
      assert.equal(world.usageRow('test-patient').messagesUsed, reserveFirst ? 1 : 0, 'claimed before the model call; given back only if nothing reserved');
      if (!reserveFirst) assert.equal(world.usageRow('test-patient').tokensUsed, 0, 'the token reservation is given back too');
      assert.equal(body.remaining, reserveFirst ? 9 : 10);
    } finally {
      await world.close();
    }
  });
}

test('real local HTTP: 20 concurrent requests of one user (limit 10) -> at most 10 turns reach the model; the rest get 429', async () => {
  let generations = 0;
  const world = await harness({ user: PATIENT, route: async task => {
    markAiReservation();
    if (task === 'generation') generations += 1;
    // Hold the model call so every request is in flight before any turn finishes.
    await new Promise(resolve => setTimeout(resolve, 50));
    throw new AIUnavailableError();
  } });
  try {
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => world.send(`How do I book appointment number ${index}?`)));
    assert.deepEqual(tally(results), { 200: 10, RATE_LIMIT_EXCEEDED: 10 });
    assert.equal(generations, 10, 'only claimed turns call the model');
    assert.equal(world.usageRow('test-patient').messagesUsed, 10);
  } finally {
    await world.close();
  }
});

test('T8-58: concurrent off-topic and cached answers are claimed too: 20 requests, limit 10, count exactly 10', async t => {
  process.env.REDIS_URL = 'redis://cache.example.invalid'; // served by the in-memory stand-in above
  t.after(() => { process.env.REDIS_URL = ''; });
  const question = 'How do I book an appointment with a doctor?';
  for (const [label, message, intent] of [['off-topic', 'Tell me a joke', 'off_topic'], ['cached', question, 'action']]) {
    answerCache.set(`chatbot:${answerCacheKey('US', question)}`, JSON.stringify({ message: 'Cached synthetic answer', sources: [] }));
    const world = await harness({ user: PATIENT, route: async () => assert.fail('no model call') });
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () => world.send(message, 'test-session')));
      assert.deepEqual(tally(results), { 200: 10, RATE_LIMIT_EXCEEDED: 10 }, label);
      const answered = results.filter(result => result.status === 200);
      assert.ok(answered.every(({ body }) => body.intent === intent && body.cached === (label === 'cached')), label);
      assert.deepEqual(answered.map(({ body }) => body.remaining).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'each answer reports its own claimed count');
      assert.deepEqual([world.usageRow('test-patient').messagesUsed, world.usageRow('test-patient').tokensUsed], [10, 500], label);
      const saved = world.writes.filter(write => write.table === process.env.TABLE_CHAT_SESSIONS).map(write => write.item.messageIndex);
      assert.equal(new Set(saved).size, saved.length, 'concurrent turns never overwrite each other in the session');
      assert.equal(saved.length, label === 'cached' ? 20 : 0);
    } finally { await world.close(); mock.restoreAll(); globalThis.fetch = realFetch; }
  }
});

test('T8-58: the token budget is claimed before the model call, so parallel turns cannot all pass the same reading', async () => {
  const world = await harness({ user: PATIENT, usage: { messagesUsed: 2, tokensUsed: 11000 }, route: async () => {
    markAiReservation();
    await new Promise(resolve => setTimeout(resolve, 50));
    throw new AIUnavailableError();
  } });
  try {
    // Free tier: 15000 tokens, 1500 set aside per turn: 11000 -> 12500 -> 14000, and no room for a third.
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => world.send(`How do I book appointment number ${index}?`)));
    assert.deepEqual(tally(results), { 200: 2, TOKEN_LIMIT_EXCEEDED: 4 });
    const row = world.usageRow('test-patient');
    assert.equal(row.messagesUsed, 4, 'a refused turn uses no message');
    assert.ok(row.tokensUsed > 11000 && row.tokensUsed < 14000, `settled to what was used: ${row.tokensUsed}`);
  } finally { await world.close(); }
});

test('the prompt history is read only for the signed-in patient, whatever session id the request names', async () => {
  const world = await harness({ user: PATIENT, route: async () => { throw new AIUnavailableError(); } });
  try {
    await world.send('How do I book an appointment with a doctor?', 'session-of-someone-else');
    assert.equal(world.queries.length, 1);
    assert.equal(world.queries[0].FilterExpression, 'patientId = :pid');
    assert.equal(world.queries[0].ExpressionAttributeValues[':pid'], 'test-patient');
  } finally { await world.close(); }
});

test('T8-57: there is no public tier: without sign-in every assistant route answers 401 and touches nothing', async () => {
  const touched = [];
  mock.method(awsConfig, 'getRegionalClient', () => ({ send: async command => { touched.push(command.constructor.name); return {}; } }));
  mock.method(modelRouter, 'route', async () => { touched.push('model'); throw new Error('unreachable'); });
  const express = require('express');
  const routerOnly = express(); routerOnly.use(express.json());
  routerOnly.use('/chatbot', require('./dist/communication-service/src/routes/chatbot.routes.js').default);
  const controllerOnly = express(); controllerOnly.use(express.json());
  controllerOnly.post('/chatbot/message', chatbot.sendMessage);
  controllerOnly.get('/chatbot/history/:sessionId', chatbot.getHistory);
  controllerOnly.get('/chatbot/usage', chatbot.getUsage);
  // The real service app, the assistant router on its own (it must not rely on another router's sign-in check), and
  // the handlers on their own.
  for (const [name, app] of Object.entries({ service: serviceApp, routerOnly, controllerOnly })) {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      for (const [method, path] of [['POST', '/chatbot/message'], ['GET', '/chatbot/usage'], ['GET', '/chatbot/history/test-session']]) {
        for (const headers of [{}, { authorization: 'Basic dGVzdA==' }]) {
          const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method,
            headers: { 'Content-Type': 'application/json', 'x-user-region': 'US', ...headers },
            ...(method === 'POST' ? { body: JSON.stringify({ message: 'How do I book an appointment?' }) } : {}) });
          assert.equal(response.status, 401, `${name} ${method} ${path}`);
        }
      }
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
  assert.deepEqual(touched, [], 'no usage row, session or model for a visitor');
});
