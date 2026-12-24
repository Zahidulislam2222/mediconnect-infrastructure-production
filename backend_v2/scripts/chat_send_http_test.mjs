// T8-56 (resend safety) and T7-26 (a stored message is always answered 200), over local HTTP with the real chat schema,
// controller and field encryption. The database double enforces the live key of the chat history table
// (fixtures/live-dynamodb-keys.json). DNS and socket guards fail the run if anything tries to leave the machine.
import './fixtures/no-cloud.mjs';
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { holds } from './fixtures/dynamodb-conditions.mjs';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const express = require('express');
const { ApiGatewayManagementApi } = require('@aws-sdk/client-apigatewaymanagementapi');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const { encryptPHI } = require('./dist/shared/kms-crypto.js');
const { validate, ChatWsEventBody } = require('./dist/shared/validation.js');
const { handleWsEventHttp, getChatHistory } = require('./dist/communication-service/src/controllers/chat.controller.js');

const HISTORY = process.env.TABLE_CHAT_HISTORY, CONNECTIONS = process.env.TABLE_CHAT_CONNECTIONS, GRAPH = process.env.TABLE_GRAPH, PATIENTS = process.env.TABLE_PATIENTS;
const fixture = async name => JSON.parse(await readFile(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const liveTables = (await fixture('live-dynamodb-keys')).tables, liveNames = (await fixture('live-table-settings')).settings;
const LIVE_KEY = Object.fromEntries(['TABLE_CHAT_HISTORY', 'TABLE_CHAT_CONNECTIONS', 'TABLE_GRAPH', 'TABLE_PATIENTS']
  .map(name => [process.env[name], liveTables[liveNames[name]].key]));
const PATIENT = 'test-patient', DOCTOR = 'test-doctor', OTHER_DOCTOR = 'test-other-doctor', STRANGER = 'test-stranger';
const ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const NOW = Date.parse('2026-12-22T10:00:00.000Z');

let store, faults, pushes, blocked, server, base;
const rowKey = (table, source) => LIVE_KEY[table].map(name => { assert.equal(typeof source[name], 'string', `${table}.${name}`); return source[name]; }).join('|');
const rows = table => [...store[table].values()];
/** Message rows: what a reader of the conversation partition gets. */
const messages = () => rows(HISTORY).filter(row => row.conversationId.startsWith('CONV#'));

function database() {
  return { async send(command) {
    const kind = command.constructor.name, input = structuredClone(command.input);
    await new Promise(resolve => setImmediate(resolve)); // let concurrent requests interleave as they do on a network
    await faults[kind]?.(input);
    if (kind === 'GetCommand') return { Item: structuredClone(store[input.TableName].get(rowKey(input.TableName, input.Key))) };
    if (kind === 'DeleteCommand') {
      const key = rowKey(input.TableName, input.Key), row = store[input.TableName].get(key);
      assert.equal(input.ConditionExpression, 'attribute_not_exists(connectedAt) OR connectedAt < :settled');
      if (row?.connectedAt !== undefined && row.connectedAt >= input.ExpressionAttributeValues[':settled']) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      store[input.TableName].delete(key); return {};
    }
    if (kind === 'QueryCommand') {
      const [name, value] = input.TableName === HISTORY ? ['conversationId', ':cid'] : ['userId', ':uid'];
      const found = rows(input.TableName).filter(row => row[name] === input.ExpressionAttributeValues[value]);
      if (input.TableName === HISTORY) found.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      const since = input.ExpressionAttributeValues[':since'];
      if (since) assert.equal(input.KeyConditionExpression, 'conversationId = :cid AND #at > :since');
      const wanted = since ? found.filter(row => row.timestamp > since) : found;
      if (input.TableName === HISTORY && input.ScanIndexForward) wanted.reverse();
      const page = wanted.slice(0, input.Limit ?? wanted.length);
      return { Items: structuredClone(page), ...(page.length < wanted.length && { LastEvaluatedKey: {} }) };
    }
    assert.ok(['PutCommand', 'TransactWriteCommand'].includes(kind), kind);
    const puts = kind === 'PutCommand' ? [input] : input.TransactItems.map(entry => { assert.ok(entry.Put); return entry.Put; });
    const failed = puts.map(put => !holds(store[put.TableName].get(rowKey(put.TableName, put.Item)), put.ConditionExpression,
      put.ExpressionAttributeNames, put.ExpressionAttributeValues));
    if (failed.includes(true)) {
      if (kind === 'PutCommand') throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException',
        CancellationReasons: failed.map(f => ({ Code: f ? 'ConditionalCheckFailed' : 'None' })) });
    }
    for (const put of puts) store[put.TableName].set(rowKey(put.TableName, put.Item), put.Item);
    return {};
  } };
}

beforeEach(async () => {
  store = { [HISTORY]: new Map(), [CONNECTIONS]: new Map(), [GRAPH]: new Map(), [PATIENTS]: new Map([[PATIENT, { patientId: PATIENT, status: 'ACTIVE' }]]) };
  for (const doctor of [DOCTOR, OTHER_DOCTOR]) for (const [PK, SK] of [[`PATIENT#${PATIENT}`, `DOCTOR#${doctor}`], [`DOCTOR#${doctor}`, `PATIENT#${PATIENT}`]]) {
    store[GRAPH].set(`${PK}|${SK}`, { PK, SK, relationship: 'isTreatedBy' });
  }
  faults = {}; pushes = []; blocked = [];
  delete process.env.AWS_WS_GATEWAY_ENDPOINT_US; delete process.env.AWS_WS_GATEWAY_ENDPOINT_EU; // the live state
  const realLookup = dns.lookup.bind(dns);
  mock.method(dns, 'lookup', (host, ...rest) => {
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return realLookup(host, ...rest);
    blocked.push(host); process.nextTick(() => rest.at(-1)(Object.assign(new Error('test: DNS blocked'), { code: 'ENOTFOUND' })));
  });
  mock.method(aws, 'getRegionalClient', () => database());
  mock.method(aws, 'getSSMParameter', async () => Buffer.alloc(32, 7).toString('base64')); // test data key
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(ApiGatewayManagementApi.prototype, 'send', async command => { pushes.push(JSON.parse(command.input.Data)); });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { const id = req.get('x-test-user'); req.user = { id, sub: id, region: 'US', isDoctor: id.includes('doctor') }; next(); });
  app.post('/chat/ws-event', validate({ body: ChatWsEventBody }), handleWsEventHttp);
  app.get('/chat/history', getChatHistory);
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  mock.timers.reset(); mock.restoreAll();
  assert.deepEqual(blocked, [], 'no network host was contacted');
});
const send = async (user, recipientId, content, extra = {}) => {
  const response = await fetch(`${base}/chat/ws-event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-region': 'US', 'x-test-user': user },
    body: JSON.stringify({ type: 'message', recipientId, content, ...extra }) });
  return { status: response.status, body: await response.json() };
};

test('T8-56: a resend with the same message id is stored once and answered with the first message', async () => {
  const first = await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'Sent'); assert.equal(first.body.messageId, ID);
  assert.equal(messages().length, 1);
  assert.equal(messages()[0].timestamp, first.body.timestamp); assert.equal(messages()[0].messageId, ID);
  await new Promise(resolve => setTimeout(resolve, 5));
  const again = await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { ...first.body, status: 'Already sent', deduplicated: true });
  assert.equal(messages().length, 1, 'no duplicate');
});

test('T8-56: concurrent resends of one id store one message', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID })));
  assert.deepEqual(results.map(r => r.status), Array(8).fill(200));
  assert.equal(results.filter(r => r.body.status === 'Sent').length, 1);
  assert.equal(new Set(results.map(r => r.body.timestamp)).size, 1, 'every answer names the stored message');
  assert.equal(messages().length, 1);
});

test('T8-56: the id is bound to its sender and conversation, and never hides a different text', async () => {
  assert.equal((await send(PATIENT, DOCTOR, 'From the patient', { messageId: ID })).body.status, 'Sent');
  assert.equal((await send(DOCTOR, PATIENT, 'From the doctor', { messageId: ID })).body.status, 'Sent', 'another sender cannot block an id');
  assert.equal((await send(PATIENT, OTHER_DOCTOR, 'From the patient', { messageId: ID })).body.status, 'Sent', 'another conversation');
  const reused = await send(PATIENT, DOCTOR, 'A different text', { messageId: ID });
  assert.equal(reused.status, 409); assert.equal(reused.body.code, 'MESSAGE_ID_REUSED');
  assert.equal(messages().length, 3);
  assert.equal((await send(STRANGER, DOCTOR, 'From the patient', { messageId: ID })).status, 403, 'the care link is checked first');
});

test('T8-56: malformed ids are refused and nothing is stored', async () => {
  for (const messageId of ['', 'short', 'x'.repeat(65), 'has space in it', 'CONV#a#b-12345', 12345678, null, { a: 1 }]) {
    assert.equal((await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId })).status, 400, JSON.stringify(messageId));
  }
  assert.equal(rows(HISTORY).length, 0);
});

test('T8-56: a client without an id keeps working; two equal messages in one millisecond are both stored', async () => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  const results = await Promise.all([send(PATIENT, DOCTOR, 'ok'), send(DOCTOR, PATIENT, 'ok'), send(PATIENT, DOCTOR, 'ok')]);
  assert.deepEqual(results.map(r => [r.status, r.body.status]), Array(3).fill([200, 'Sent']));
  assert.equal(new Set(results.map(r => r.body.messageId)).size, 3);
  assert.equal(messages().length, 3, 'a shared millisecond never drops a message');
  assert.equal(rows(HISTORY).length, 3, 'no id record without a client id');
});

test('T8-56: the id record holds no participant, text or raw id, and is never part of the chat history', async () => {
  await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  const records = rows(HISTORY).filter(row => !row.conversationId.startsWith('CONV#'));
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), new RegExp(`${PATIENT}|${DOCTOR}|${ID}|hello|phi:`));
  const history = await (await fetch(`${base}/chat/history?recipientId=${DOCTOR}`, { headers: { 'x-test-user': PATIENT, 'x-user-region': 'US' } })).json();
  assert.equal(history.length, 1); assert.equal(history[0].text, 'Synthetic hello');
});

test('T8-56: a resend whose stored text can no longer be read is still answered as sent', async () => {
  await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  messages()[0].text = 'phi:aes1:0000000000000000:AAAA';
  const again = await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  assert.equal(again.status, 200); assert.equal(again.body.deduplicated, true); assert.equal(messages().length, 1);
});

test('a write that fails is an error, and the same id can be sent again', async () => {
  const down = async () => { throw Object.assign(new Error('test: throttled'), { name: 'ProvisionedThroughputExceededException' }); };
  faults = { PutCommand: down, TransactWriteCommand: down };
  assert.equal((await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID })).status, 500);
  assert.equal(rows(HISTORY).length, 0);
  faults = {};
  assert.equal((await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID })).body.status, 'Sent');
});

test('T8-56: a transaction conflict with a concurrent write is retried; it is an error only if it never clears', async () => {
  const conflict = () => { throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }] }); };
  let conflicts = 2; faults.TransactWriteCommand = async () => { if (conflicts-- > 0) conflict(); };
  assert.equal((await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID })).body.status, 'Sent');
  assert.equal(messages().length, 1);
  faults.TransactWriteCommand = async () => conflict();
  assert.equal((await send(PATIENT, DOCTOR, 'Never stored')).status, 500);
  assert.equal(messages().length, 1);
});

test('D-30: what a doctor wrote about doses, amounts and dates is stored, pushed and read back unchanged', async () => {
  process.env.AWS_WS_GATEWAY_ENDPOINT_US = 'https://gateway.example.invalid';
  store[CONNECTIONS].set('patient-connection', { connectionId: 'patient-connection', userId: PATIENT });
  const texts = ['Take 200-400 mg ibuprofen', 'Give 500000 units', 'Drink 1500-2000 ml a day', 'Appointment 01/15/2027'];
  for (const text of texts) assert.equal((await send(DOCTOR, PATIENT, text)).status, 200);
  assert.deepEqual(pushes.map(push => push.text), texts);
  assert.deepEqual((await readHistory()).map(item => item.text).sort(), [...texts].sort());
  assert.deepEqual((await readHistory()).map(item => item.resource.payload[0].contentString).sort(), [...texts].sort());
});

const readHistory = async () => (await (await fetch(`${base}/chat/history?recipientId=${DOCTOR}`,
  { headers: { 'x-test-user': PATIENT, 'x-user-region': 'US' } })).json());

test('T8-54: no ciphertext in text or any payload entry, whichever copy is encrypted, missing or unreadable', async () => {
  const conversationId = `CONV#${[PATIENT, DOCTOR].sort().join('#')}`;
  const enc = async text => (await encryptPHI({ text }, 'US')).text;
  const seed = (n, row) => { const item = { conversationId, timestamp: `2026-12-22T00:00:0${n}.000Z`, senderId: DOCTOR, recipientId: PATIENT, ...row };
    store[HISTORY].set(`${item.conversationId}|${item.timestamp}`, item); };
  const payload = (...values) => ({ resource: { resourceType: 'Communication', payload: values.map(contentString => ({ contentString })) } });
  const broken = 'phi:aes1:0000000000000000:QUFBQQ==';
  seed(1, payload(await enc('Only the FHIR copy')));
  seed(2, { text: await enc('Main'), ...payload(await enc('Main'), await enc('Second part')) });
  seed(3, { text: await enc('Readable'), ...payload(broken) });
  seed(4, { text: broken, ...payload(await enc('Copy is readable')) });
  seed(5, { text: await enc('phi: is how she wrote it') });
  seed(6, { text: await enc(await enc('Encrypted twice')) });
  seed(7, { text: 'Legacy plain text', ...payload('Legacy plain text') });
  const history = await readHistory();
  assert.doesNotMatch(JSON.stringify(history), /aes1:|kms:/);
  const parts = history.map(item => [item.text, item.resource?.payload?.map(entry => entry.contentString), item.textUnavailable]);
  assert.deepEqual(parts, [
    [undefined, ['Only the FHIR copy'], undefined],
    ['Main', ['Main', 'Second part'], undefined],
    ['Readable', [], true],
    [null, ['Copy is readable'], true],
    ['phi: is how she wrote it', undefined, undefined],
    [null, undefined, true],
    ['Legacy plain text', ['Legacy plain text'], undefined],
  ]);
});

const connect = () => store[CONNECTIONS].set('test-connection', { connectionId: 'test-connection', userId: DOCTOR });

test('T7-26: no gateway endpoint: 200, stored, no push attempted', async () => {
  connect(); let lookups = 0; faults.QueryCommand = async () => { lookups++; };
  const sent = await send(PATIENT, DOCTOR, 'Synthetic hello');
  assert.equal(sent.status, 200); assert.equal(sent.body.status, 'Sent');
  assert.equal(messages().length, 1); assert.equal(pushes.length, 0); assert.equal(lookups, 0);
});

test('T7-26: every live push failure after storage is still 200', async () => {
  const broken = message => async () => { throw Object.assign(new Error(message), { name: 'AccessDeniedException' }); };
  const cases = {
    'connection lookup denied': () => { faults.QueryCommand = broken('test: no Query on UserIdIndex'); },
    'push refused': () => { mock.method(ApiGatewayManagementApi.prototype, 'send', broken('test: refused')); },
    'stale connection that cannot be removed': () => {
      mock.method(ApiGatewayManagementApi.prototype, 'send', async () => { throw Object.assign(new Error('gone'), { name: 'GoneException' }); });
      faults.DeleteCommand = broken('test: delete denied');
    },
    'malformed endpoint': () => { process.env.AWS_WS_GATEWAY_ENDPOINT_US = 'not a url'; },
  };
  let stored = 0;
  for (const [name, arrange] of Object.entries(cases)) {
    process.env.AWS_WS_GATEWAY_ENDPOINT_US = 'https://gateway.example.invalid'; faults = {}; connect(); arrange();
    const sent = await send(PATIENT, DOCTOR, `Synthetic ${name}`);
    assert.equal(sent.status, 200, name); assert.equal(sent.body.status, 'Sent', name);
    assert.equal(messages().length, ++stored, name);
  }
});

test('a connection the gateway calls gone is forgotten, but not one that is still opening', async () => {
  process.env.AWS_WS_GATEWAY_ENDPOINT_US = 'https://gateway.example.invalid';
  mock.method(ApiGatewayManagementApi.prototype, 'send', async () => { throw Object.assign(new Error('gone'), { name: 'GoneException' }); });
  const second = Math.floor(Date.now() / 1000);
  for (const [connectionId, connectedAt] of [['test-opening', second - 1], ['test-closed', second - 3600]]) store[CONNECTIONS].set(connectionId, { connectionId, userId: DOCTOR, connectedAt });
  assert.equal((await send(PATIENT, DOCTOR, 'Synthetic hello')).status, 200);
  assert.deepEqual([...store[CONNECTIONS].keys()], ['test-opening']);
});

test('only the recipient gets the push: not a third person, and not the sender', async () => {
  process.env.AWS_WS_GATEWAY_ENDPOINT_US = 'https://gateway.example.invalid';
  const reached = []; mock.method(ApiGatewayManagementApi.prototype, 'send', async command => { reached.push(command.input.ConnectionId); return {}; });
  for (const [connectionId, userId] of [['doctor-1', DOCTOR], ['doctor-2', DOCTOR], ['sender', PATIENT], ['third', OTHER_DOCTOR], ['stranger', STRANGER]]) store[CONNECTIONS].set(connectionId, { connectionId, userId });
  assert.equal((await send(PATIENT, DOCTOR, 'Synthetic hello')).status, 200);
  assert.deepEqual(reached.sort(), ['doctor-1', 'doctor-2']);
});

test('T7-26: with an endpoint the recipient gets the stored message, and a resend is not pushed twice', async () => {
  process.env.AWS_WS_GATEWAY_ENDPOINT_US = 'https://gateway.example.invalid'; connect();
  const { body } = await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  await send(PATIENT, DOCTOR, 'Synthetic hello', { messageId: ID });
  assert.deepEqual(pushes, [{ type: 'message', senderId: PATIENT, text: 'Synthetic hello', conversationId: body.conversationId, timestamp: body.timestamp, messageId: ID }]);
});

test('a suspended patient sends nothing and still reads; the doctor can still write to them', async () => {
  await send(PATIENT, DOCTOR, 'Synthetic before'); store[PATIENTS].get(PATIENT).status = 'SUSPENDED';
  const refused = await send(PATIENT, DOCTOR, 'Synthetic after');
  assert.deepEqual([refused.status, refused.body.error, messages().length], [403, 'ACCOUNT_SUSPENDED', 1]);
  assert.equal((await send(DOCTOR, PATIENT, 'Synthetic answer')).status, 200);
  const history = await fetch(`${base}/chat/history?recipientId=${DOCTOR}`, { headers: { 'x-user-region': 'US', 'x-test-user': PATIENT } });
  assert.equal(history.status, 200);
});

// Beside a video call the page asks "anything new?" every few seconds.
const newLines = async (since, user = PATIENT, other = DOCTOR) => fetch(`${base}/chat/history?recipientId=${other}&since=${encodeURIComponent(since)}`,
  { headers: { 'x-user-region': 'US', 'x-test-user': user } });
test('"anything new?" returns only newer messages, and writes a reading to the audit log only when it shows one', async () => {
  const actions = []; mock.method(audit, 'writeAuditLog', async (_actor, _patient, action) => { actions.push(action); });
  const reads = () => actions.filter(action => action === 'READ_CHAT_HISTORY').length;
  const { body } = await send(DOCTOR, PATIENT, 'Synthetic old line', { messageId: ID });
  const stored = Date.parse(body.timestamp), after = ms => new Date(stored + ms).toISOString();
  const nothing = await (await newLines(after(60_000))).json();
  assert.deepEqual(nothing.messages, []); assert.ok(!Number.isNaN(Date.parse(nothing.checkedAt)));
  assert.equal(reads(), 0, 'nothing was shown');
  // Its time was set 20 seconds before the last answer, but it was written later: the overlap still finds it.
  const again = await (await newLines(after(20_000))).json();
  assert.deepEqual(again.messages.map(message => message.text), ['Synthetic old line']);
  assert.equal(reads(), 1);
});
test('"anything new?" sends more than fifty new messages in several answers and leaves none out', async () => {
  const at = second => new Date(NOW + second * 1000).toISOString();
  for (let i = 1; i <= 120; i++) store[HISTORY].set(`row-${i}`, { conversationId: `CONV#${[DOCTOR, PATIENT].sort().join('#')}`, timestamp: at(i), messageId: `m${i}`, senderId: DOCTOR, text: `Synthetic ${i}` });
  const seen = new Set(); let since = at(0), answers = 0;
  for (; answers < 6; answers++) {
    const { messages: lines, checkedAt, more } = await (await newLines(since)).json();
    lines.forEach(line => seen.add(line.messageId)); assert.ok(checkedAt > since); since = checkedAt;
    assert.equal(more, seen.size < 120, 'says whether more follow');
    if (!more) break;
  }
  assert.equal(seen.size, 120); assert.equal(answers, 2, 'three answers');
});
test('"anything new?" keeps the rules of the history: a care link, and a real date', async () => {
  assert.equal((await newLines(new Date(NOW).toISOString(), STRANGER)).status, 403);
  assert.equal((await newLines('yesterday')).status, 400);
});
