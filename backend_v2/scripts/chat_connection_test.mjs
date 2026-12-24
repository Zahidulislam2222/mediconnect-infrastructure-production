import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../failover-proxy/index.mjs';

const environment = { AWS_REGION: 'test-us', TABLE_CHAT_CONNECTIONS: 'test-table', WS_CONNECTION_ROW_SECONDS: '7500' };
function setup(overrides = {}, fail) {
  const sent = [];
  const handler = createHandler(() => ({ send: async command => { if (fail) throw Object.assign(new Error('secret provider text'), { name: fail }); sent.push(command); return {}; } }),
    { ...environment, ...overrides });
  return { sent, handler };
}
const event = (routeKey, context = {}, rest = {}) => ({ requestContext: { routeKey, connectionId: 'conn-1', authorizer: { sub: 'person-1', role: 'patient', principalId: 'person-1' }, ...context }, ...rest });

test('a connection is stored for the person of the ticket, with a clean-up time, and nothing the caller sent', async () => {
  const { sent, handler } = setup();
  const before = Math.floor(Date.now() / 1000);
  const answer = await handler(event('$connect', {}, { body: '{"userId":"other"}', queryStringParameters: { userId: 'other', ticket: 'x' } }));
  assert.equal(answer.statusCode, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].constructor.name, 'PutCommand');
  const { ticketExpiresAt, connectedAt, ...row } = sent[0].input.Item;
  assert.deepEqual(row, { connectionId: 'conn-1', userId: 'person-1', role: 'patient', kind: 'CONNECTION' });
  assert.ok(connectedAt >= before && connectedAt <= before + 10);
  assert.equal(ticketExpiresAt, connectedAt + 7500);
});
test('a connection without a checked identity is refused and not stored', async () => {
  for (const authorizer of [undefined, {}, { sub: '', role: 'patient' }, { sub: 'person-1' }, { sub: 'person-1', role: 'admin' }]) {
    const { sent, handler } = setup();
    assert.equal((await handler(event('$connect', { authorizer }))).statusCode, 500);
    assert.equal(sent.length, 0);
  }
});
test('a connection that cannot be recorded is refused, and the log holds no provider text', async t => {
  const lines = []; t.mock.method(console, 'error', line => lines.push(line));
  const { handler } = setup({}, 'ProvisionedThroughputExceededException');
  assert.equal((await handler(event('$connect'))).statusCode, 500);
  assert.match(lines[0], /ProvisionedThroughputExceededException/);
  assert.doesNotMatch(lines[0], /secret provider text|person-1/);
});
test('closing removes exactly that connection, without an identity', async () => {
  const { sent, handler } = setup();
  assert.equal((await handler(event('$disconnect', { authorizer: undefined }))).statusCode, 200);
  assert.equal(sent[0].constructor.name, 'DeleteCommand');
  assert.deepEqual(sent[0].input.Key, { connectionId: 'conn-1' });
});
test('a sign-in ticket row cannot be written or removed through this function', async () => {
  for (const route of ['$connect', '$disconnect']) {
    const { sent, handler } = setup();
    assert.equal((await handler(event(route, { connectionId: 'ticket#abc' }))).statusCode, 500);
    assert.equal(sent.length, 0);
  }
});
test('a message sent over the socket stores nothing', async () => {
  for (const route of ['sendMessage', '$default', undefined]) {
    const { sent, handler } = setup();
    assert.equal((await handler(event(route, {}, { body: '{"text":"hi","recipientId":"person-2"}' }))).statusCode, 400);
    assert.equal(sent.length, 0);
  }
});
test('missing or senseless settings refuse the connection', async () => {
  for (const overrides of [{ TABLE_CHAT_CONNECTIONS: '' }, { WS_CONNECTION_ROW_SECONDS: undefined }, { WS_CONNECTION_ROW_SECONDS: '60' }, { WS_CONNECTION_ROW_SECONDS: '999999' }]) {
    const { sent, handler } = setup(overrides);
    assert.equal((await handler(event('$connect'))).statusCode, 500);
    assert.equal(sent.length, 0);
  }
});
