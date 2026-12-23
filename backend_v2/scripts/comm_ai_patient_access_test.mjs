// T8-52: the communication AI tools (imaging, risk prediction, scribe) check the shared patient access rule before any
// AI provider call or report write. Route wiring is read from the real router; the rule runs against an in-memory
// DynamoDB double. No network, no AI provider.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const express = require('express');
const DIST = '../communication-service/dist';
const aws = require(`${DIST}/shared/aws-config.js`);
const audit = require(`${DIST}/shared/audit.js`);
const { requireAiPatientAccess, aiRoutes } = require(`${DIST}/communication-service/src/routes/ai.routes.js`);
const PATIENT = 'test-patient', OTHER = 'test-other-patient', DOCTOR = 'test-doctor', STRANGER_DOCTOR = 'test-stranger-doctor';

test('imaging, predict and summarize run the patient access rule after validation and before the handler; symptoms does not need a patient', () => {
  const routes = Object.fromEntries(aiRoutes.stack.filter(layer => layer.route).map(layer => [layer.route.path, layer.route.stack.map(s => s.handle)]));
  for (const path of ['/imaging', '/predict', '/summarize']) {
    const chain = routes[path];
    const at = chain.indexOf(requireAiPatientAccess);
    assert.ok(at > 0, `${path}: access rule present`);
    assert.equal(at, chain.length - 2, `${path}: access rule directly before the handler`);
  }
  assert.equal(routes['/symptoms'].includes(requireAiPatientAccess), false);
});

function rows() {
  const items = new Map([
    [`${process.env.TABLE_PATIENTS}|${PATIENT}`, { patientId: PATIENT, isIdentityVerified: true }],
    [`${process.env.TABLE_PATIENTS}|${OTHER}`, { patientId: OTHER, isIdentityVerified: true }],
    [`${process.env.DYNAMO_TABLE_DOCTORS}|${DOCTOR}`, { doctorId: DOCTOR, verificationStatus: 'APPROVED' }],
    [`${process.env.DYNAMO_TABLE_DOCTORS}|${STRANGER_DOCTOR}`, { doctorId: STRANGER_DOCTOR, verificationStatus: 'APPROVED' }],
    [`${process.env.TABLE_GRAPH}|PATIENT#${PATIENT}|DOCTOR#${DOCTOR}`, { relationship: 'isTreatedBy' }],
  ]);
  return { send: async command => {
    assert.equal(command.constructor.name, 'GetCommand');
    const k = command.input.Key;
    const key = [command.input.TableName, ...(k.PK ? [k.PK, k.SK] : [k.patientId ?? k.doctorId])].join('|');
    return { Item: structuredClone(items.get(key)) };
  } };
}

test('only the patient themself or an approved treating doctor reaches the AI handler', async () => {
  mock.method(aws, 'getRegionalClient', () => rows());
  mock.method(audit, 'writeAuditLog', async () => {});
  try {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { const id = req.get('x-test-user'); req.user = { id, sub: id, region: 'us-east-1', isDoctor: id.includes('doctor') }; next(); });
    let reached = 0;
    app.post('/ai', requireAiPatientAccess, (_req, res) => { reached++; res.json({ ok: true }); });
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const call = async (user, patientId) => (await fetch(`http://127.0.0.1:${server.address().port}/ai`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': user }, body: JSON.stringify({ patientId }) })).status;
    try {
      assert.equal(await call(PATIENT, PATIENT), 200, 'own record');
      assert.equal(await call(PATIENT, OTHER), 403, 'another patient is refused');
      assert.equal(await call(DOCTOR, PATIENT), 200, 'treating doctor');
      assert.equal(await call(STRANGER_DOCTOR, PATIENT), 403, 'a doctor with no care relationship is refused');
      assert.equal(await call(DOCTOR, '../x'), 400, 'malformed id');
      assert.equal(reached, 2, 'the handler ran only for the two allowed calls');
    } finally { server.close(); }
  } finally { mock.restoreAll(); }
});

// Phase 4 review #5: the real /imaging and /predict chains (validation, access rule, handler) answer the patient and the
// treating doctor; the handlers identify doctors by isDoctor and /predict keeps the hub's modelType and vitals.
const { AICircuitBreaker } = require(`${DIST}/communication-service/src/utils/ai-circuit-breaker.js`);
test('the real imaging and prediction handlers answer the patient and the treating doctor, never a stranger', async () => {
  const clinical = rows(); // the daily allowance has its own test (ai_tools_http_test)
  mock.method(aws, 'getRegionalClient', () => ({ send: command => [process.env.TABLE_CHATBOT_USAGE, process.env.TABLE_SUBSCRIPTIONS].includes(command.input.TableName) ? Promise.resolve({ Attributes: { messagesUsed: 1 } }) : clinical.send(command) }));
  const audits = [];
  mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args[2]); });
  const prompts = [];
  mock.method(AICircuitBreaker.prototype, 'generateResponse', async prompt => { prompts.push(prompt);
    return { text: '{"riskScore": 40, "riskLevel": "Medium", "clinicalJustification": "test", "recommendedIntervention": "test"}', provider: 'test' }; });
  mock.method(AICircuitBreaker.prototype, 'generateWithConfig', async () => ({ text: 'OK', provider: 'test' })); // the second reading of a description
  mock.method(AICircuitBreaker.prototype, 'generateVisionResponse', async () => ({ text: 'No anomaly in this test image.', provider: 'test' }));
  try {
    const chains = Object.fromEntries(aiRoutes.stack.filter(layer => layer.route).map(layer => [layer.route.path, layer.route.stack.map(s => s.handle)]));
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((req, _res, next) => { const id = req.get('x-test-user'); const isDoctor = id.includes('doctor');
      req.user = { id, sub: id, region: 'us-east-1', isDoctor, isPatient: !isDoctor }; next(); });
    // The real chain after sign-in and identity verification: validation, access rule, handler.
    for (const path of ['/imaging', '/predict']) app.post(path, ...chains[path].slice(2));
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const post = async (user, path, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': user }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() }; };
    const predict = { patientId: PATIENT, modelType: 'SEPSIS', vitals: { temp: 101.2, heartRate: 118, bpSys: 92, age: 67 },
      history: { recentVisits: 2, missedAppointments: 1 } };
    const image = { patientId: PATIENT, imageBase64: 'aGVsbG8=' };
    try {
      const doctorPredict = await post(DOCTOR, '/predict', predict);
      assert.equal(doctorPredict.status, 200, JSON.stringify(doctorPredict.body));
      assert.equal(doctorPredict.body.analysis.riskLevel, 'Medium');
      assert.match(prompts.at(-1), /SEPSIS .*Temp: 101\.2°F, HR: 118 BPM, Systolic BP: 92, Age: 67 .*missed\/cancelled: 1/,
        'the hub vitals reach the model, not undefined');
      assert.equal((await post(PATIENT, '/predict', predict)).status, 403, 'risk prediction is for practitioners');
      assert.equal((await post(STRANGER_DOCTOR, '/predict', predict)).status, 403, 'no care relationship');
      assert.equal((await post(DOCTOR, '/predict', { ...predict, vitals: { temp: 101 } })).status, 400, 'incomplete vitals');
      assert.equal((await post(DOCTOR, '/predict', { ...predict, modelType: 'OTHER' })).status, 400, 'unknown model');
      assert.equal((await post(PATIENT, '/imaging', image)).status, 200, 'the patient on their own record');
      assert.equal((await post(DOCTOR, '/imaging', image)).status, 200, 'the treating doctor');
      assert.equal((await post(STRANGER_DOCTOR, '/imaging', image)).status, 403);
      assert.equal(audits.includes('UNAUTHORIZED_AI_ACCESS'), true, 'the patient prediction attempt is audited as blocked');
    } finally { server.close(); }
  } finally { mock.restoreAll(); }
});

// T8-54: chat history answers both copies of a message decrypted (never "phi:" ciphertext), and a doctor reads the
// conversation through their own care edge (the auth middleware sets isDoctor; there is no role field).
const kms = require(`${DIST}/shared/kms-crypto.js`);
const logger = require(`${DIST}/shared/logger.js`);
const { getChatHistory } = require(`${DIST}/communication-service/src/controllers/chat.controller.js`);
test('chat history: decrypted text and FHIR copy; undecryptable messages withheld; doctors use their care edge', async () => {
  const conversation = `CONV#${[DOCTOR, PATIENT].sort().join('#')}`;
  const message = (id, text) => ({ conversationId: conversation, timestamp: id, text,
    resource: { resourceType: 'Communication', payload: [{ contentString: text }] } });
  const history = [message('3', 'phi:aes1:test:BROKEN'), message('2', 'legacy plain text'), message('1', 'phi:aes1:test:SGVsbG8=')];
  const edges = new Set([`PATIENT#${PATIENT}|DOCTOR#${DOCTOR}`, `DOCTOR#${DOCTOR}|PATIENT#${PATIENT}`]);
  const reads = [];
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    if (command.constructor.name === 'GetCommand') {
      assert.equal(command.input.TableName, process.env.TABLE_GRAPH, 'graph table from settings');
      reads.push(`${command.input.Key.PK}|${command.input.Key.SK}`);
      return { Item: edges.has(`${command.input.Key.PK}|${command.input.Key.SK}`) ? { relationship: 'x' } : undefined };
    }
    assert.equal(command.constructor.name, 'QueryCommand');
    return { Items: structuredClone(history) };
  } }));
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(logger, 'safeError', () => {});
  mock.method(kms, 'decryptPHI', async ({ text }) => {
    if (text === 'phi:aes1:test:BROKEN') throw new Error('key unavailable');
    return { text: text.startsWith('phi:') ? 'Hello' : text };
  });
  try {
    const app = express();
    app.use((req, _res, next) => { const id = req.get('x-test-user'); req.user = { id, sub: id, region: 'us-east-1', isDoctor: id === DOCTOR }; next(); });
    app.get('/chat/history', getChatHistory);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const get = async (user, recipientId) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/chat/history?recipientId=${recipientId}`, { headers: { 'x-test-user': user } });
        return { status: response.status, body: await response.json() };
      };
      const asDoctor = await get(DOCTOR, PATIENT);
      assert.equal(asDoctor.status, 200, JSON.stringify(asDoctor.body));
      assert.ok(reads.includes(`DOCTOR#${DOCTOR}|PATIENT#${PATIENT}`), 'the doctor edge was checked');
      assert.doesNotMatch(JSON.stringify(asDoctor.body), /phi:/, 'no ciphertext in the answer');
      const [hello, legacy, broken] = asDoctor.body;
      assert.equal(hello.text, 'Hello'); assert.equal(hello.resource.payload[0].contentString, 'Hello');
      assert.equal(legacy.text, 'legacy plain text'); assert.equal(legacy.resource.payload[0].contentString, 'legacy plain text');
      assert.equal(broken.text, null); assert.equal(broken.textUnavailable, true); assert.deepEqual(broken.resource.payload, []);
      assert.equal((await get(PATIENT, DOCTOR)).status, 200, 'the patient reads through the patient edge');
      assert.equal((await get(STRANGER_DOCTOR, PATIENT)).status, 403, 'no care edge, no history');
    } finally { server.close(); }
  } finally { mock.restoreAll(); }
});
