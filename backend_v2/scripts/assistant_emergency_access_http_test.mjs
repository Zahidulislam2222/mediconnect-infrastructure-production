// C1 through the real service app (index.ts) and its real middleware order: an emergency is answered for a signed-in person
// whatever their identity check, the database, the request limits or the request form say; everything else keeps its checks.
import './fixtures/no-cloud.mjs';
import { test, mock, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
Object.assign(process.env, { AWS_EC2_METADATA_DISABLED: 'true', NODE_ENV: 'test', REDIS_URL: '', TABLE_PATIENTS: 'test-patients', TABLE_DOCTORS: 'test-doctors' });
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const { CognitoJwtVerifier } = require('aws-jwt-verify');
mock.method(CognitoJwtVerifier, 'create', () => ({ verify: async token => {
  if (!/^(patient|doctor)-/.test(token)) throw new Error('test: token refused');
  return { sub: token, 'cognito:groups': token.startsWith('doctor') ? ['doctor'] : ['patient'] };
} }));
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const { modelRouter } = require('./dist/communication-service/src/utils/model-router.js');
let database, audits, models;
mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args[2]); });
mock.method(modelRouter, 'route', async task => { models.push(task); throw new Error('test: no model'); });
mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
  if (database === 'down') throw new Error('test: database down');
  if ([process.env.TABLE_PATIENTS, process.env.TABLE_DOCTORS].includes(command.input.TableName)) return { Item: database };
  return { Items: [] };
} }));
const { app } = require('./dist/communication-service/src/index.js');
let server;
before(async () => { server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); });
after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
beforeEach(() => { database = { isIdentityVerified: true }; audits = []; models = []; });
const post = async (path, body, { user = 'patient-1', region = 'US', ip } = {}) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-region': region, ...(ip ? { 'x-forwarded-for': ip } : {}), ...(user ? { authorization: `Bearer ${user}` } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};
const STATES = { 'verified': { isIdentityVerified: true }, 'photo ID not verified': { isIdentityVerified: false }, 'no profile yet': undefined, 'erasure running': { isIdentityVerified: true, erasure: { state: 'IN_PROGRESS' } }, 'database down': 'down' };

for (const [label, state] of Object.entries(STATES)) test(`${label}: chatbot and symptom checker answer an emergency at once`, async () => {
  database = state;
  for (const [region, number] of [['US', '911'], ['EU', '112']]) {
    const chat = await post('/chatbot/message', { message: 'I want to kill myself' }, { region });
    assert.deepEqual([chat.status, chat.body.intent], [200, 'emergency'], JSON.stringify(chat.body)); assert.ok(chat.body.message.includes(number));
    const symptoms = await post('/ai/symptoms', { text: 'I have crushing chest pain' }, { region });
    assert.deepEqual([symptoms.status, symptoms.body.intent, symptoms.body.analysis?.risk], [200, 'emergency', 'Critical'], JSON.stringify(symptoms.body));
    assert.ok(symptoms.body.analysis.reason.includes(number));
  }
  assert.deepEqual(models, []); assert.deepEqual([...new Set(audits)].sort(), ['CHATBOT_MESSAGE', 'SYMPTOM_CHECK']);
});

test('the limit of the AI routes never stops an emergency, and still stops the rest', async () => {
  const user = 'patient-limit';
  for (let i = 0; i < 8; i++) assert.equal((await post('/ai/symptoms', { text: 'my dad has chest pain' }, { user })).status, 200, `${i}`);
  database = { isIdentityVerified: false };
  const statuses = []; for (let i = 0; i < 7; i++) statuses.push((await post('/ai/symptoms', { text: 'a mild cough' }, { user })).status);
  assert.deepEqual([statuses.slice(0, 5), statuses.slice(5)], [[403, 403, 403, 403, 403], [429, 429]]);
  assert.equal((await post('/ai/symptoms', { text: 'I cannot breathe' }, { user })).status, 200);
});

test('anything else keeps the identity check; the refusal names the way out and the emergency number', async () => {
  for (const [state, status, error] of [[{ isIdentityVerified: false }, 403, 'IDENTITY_NOT_VERIFIED'], [{ isIdentityVerified: true, erasure: { state: 'IN_PROGRESS' } }, 403, 'IDENTITY_NOT_VERIFIED'], ['down', 503, 'ASSISTANT_UNAVAILABLE']]) {
    database = state;
    const { status: actual, body } = await post('/chatbot/message', { message: 'How do I book a visit?' }, { region: 'EU' });
    assert.deepEqual([actual, body.error], [status, error]); assert.match(body.message, /112/);
  }
  database = { isIdentityVerified: true, verificationStatus: 'PENDING_OFFICER_APPROVAL' };
  assert.equal((await post('/chatbot/message', { message: 'How do I book a visit?' }, { user: 'doctor-1' })).status, 403);
  database = { isIdentityVerified: false };
  for (const path of ['/ai/imaging', '/ai/predict', '/ai/summarize', '/video/session']) assert.equal((await post(path, {})).status, 403, path);
  assert.deepEqual(models, []);
});

test('round 3: every refusal of the two routes carries the line of the region in the language of the message', async () => {
  const german = 'ich habe seit gestern einen leichten Husten und bin müde';
  for (const [label, state, path, body, status] of [
    ['identity, symptom checker', { isIdentityVerified: false }, '/ai/symptoms', { text: german }, 403], ['identity, assistant', { isIdentityVerified: false }, '/chatbot/message', { message: german }, 403],
    ['database down, symptom checker', 'down', '/ai/symptoms', { text: german }, 500], ['database down, assistant', 'down', '/chatbot/message', { message: german }, 503],
    ['form check', { isIdentityVerified: true }, '/ai/symptoms', { text: `${german} `.repeat(200) }, 400]]) {
    database = state;
    const response = await post(path, body, { region: 'EU', user: `patient-${label.replace(/\W/g, '')}` });
    assert.equal(response.status, status, label); assert.match(response.body.message, /Notfall.*112 an/s, `${label}: ${JSON.stringify(response.body)}`);
  }
  assert.match((await post('/ai/symptoms', { text: 'a mild cough' }, { user: '' })).body.message, /911/, 'not signed in');
  database = { isIdentityVerified: false }; let last;
  for (let i = 0; i < 6; i++) last = await post('/ai/symptoms', { text: 'a mild cough' }, { user: 'patient-toomany' });
  assert.equal(last.status, 429); assert.match(last.body.message, /911.*988/s);
});

test('round 3: an address that used up its requests still gets the guidance for an emergency, and only for that', async () => {
  const ip = '198.51.100.7', from = (path, body, options) => post(path, body, { ip, ...options });
  database = { isIdentityVerified: false }; let status;
  // D-46: people behind one address (a clinic) each have their own 200; the address as a whole has 500.
  const ask = async (user, times) => { for (let i = 0; i < times; i++) ({ status } = await from('/video/session', {}, { user })); return status; };
  assert.notEqual(await ask('h.first.s', 200), 429); assert.equal(await ask('h.first.s', 1), 429); assert.notEqual(await ask('h.second.s', 1), 429, 'a colleague at the same address');
  assert.notEqual(await ask('h.second.s', 199), 429); assert.equal(await ask('h.third.s', 100), 429, 'the address is used up');
  audits = [];
  const chat = await from('/chatbot/message', { message: 'my dad has chest pain', sessionId: 's-1' }, { region: 'EU', user: 'patient-over' });
  assert.deepEqual([chat.status, chat.body.intent, chat.body.sessionId], [200, 'emergency', 's-1']); assert.match(chat.body.message, /112/);
  const symptoms = await from('/ai/symptoms', { text: 'I cannot breathe' }, { user: 'patient-over' });
  assert.deepEqual([symptoms.status, symptoms.body.success, symptoms.body.analysis.risk], [200, true, 'Critical']); assert.match(symptoms.body.analysis.reason, /911/);
  assert.deepEqual([[...audits].sort(), models], [['CHATBOT_MESSAGE', 'SYMPTOM_CHECK'], []], 'written down, not paid for');
  audits = []; for (let i = 0; i < 40; i++) assert.equal((await from('/chatbot/message', { message: 'my dad has chest pain' }, { user: 'patient-repeats' })).status, 200);
  assert.equal(audits.length, 20, 'repeating it does not write without end');
  const other = await from('/chatbot/message', { message: 'something feels odd with my mother' });
  assert.equal(other.status, 429); assert.match(other.body.message, /911/);
  assert.equal((await from('/chatbot/message', { message: 'I have chest pain' }, { user: '' })).status, 401);
  assert.equal((await from('/video/session', {})).status, 429);
  const preflight = await fetch(`http://127.0.0.1:${server.address().port}/chatbot/message`, { method: 'OPTIONS', headers: { origin: 'https://example.invalid', 'x-forwarded-for': ip } });
  assert.notEqual(preflight.status, 429, 'the browser can still ask');
});

test('without a sign-in nothing is answered, also not on the moved routes', async () => {
  for (const user of ['', 'forged']) for (const [path, body] of [['/chatbot/message', { message: 'I have chest pain' }], ['/ai/symptoms', { text: 'I have chest pain' }], ['/ai/predict', {}], ['/video/session', {}]]) {
    assert.equal((await post(path, body, { user })).status, 401, `${user} ${path}`);
  }
});

test('round 4 (m5): a body that cannot be read gets a JSON answer with the line, on both routes', async () => {
  for (const path of ['/chatbot/message', '/ai/symptoms']) for (const [body, status] of [['{"message": "chest', 400], [JSON.stringify({ message: 'x'.repeat(100_000) }), 413]]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user-region': 'EU', authorization: 'Bearer patient-1' }, body });
    assert.equal(response.status, status, path); const answer = await response.json(); assert.match(answer.message, /112/); assert.doesNotMatch(JSON.stringify(answer), /SyntaxError|node_modules/);
  }
});

test('round 5 (8): five chat messages a minute per person; the sixth is refused with the line, an emergency is not', async () => {
  const send = (user, message) => post('/chatbot/message', { message }, { user, region: 'EU' });
  const statuses = []; for (let i = 0; i < 6; i++) statuses.push((await send('patient-loop', 'How do I book?')).status);
  assert.ok(statuses.slice(0, 5).every(status => status !== 429), statuses.join()); assert.equal(statuses[5], 429);
  const refused = await send('patient-loop', 'How do I book?'); assert.match(refused.body.message, /112/);
  assert.equal((await send('patient-loop', 'I cannot breathe')).body.intent, 'emergency'); assert.notEqual((await send('patient-other', 'How do I book?')).status, 429);
});
