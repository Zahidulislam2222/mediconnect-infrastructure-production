import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
// Every example table name is a shared placeholder; the export test needs to tell subscriptions apart.
process.env.TABLE_SUBSCRIPTIONS = 'test-subscriptions-table';
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const express = require('express');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const { GoogleAuth } = require('google-auth-library');
const { deleteProfile, reviewErasure, exportPatientData } = require('./dist/patient-service/src/controllers/patient.controller.js');

async function scenario(run, { approved = false, analyticsAvailable = false, identity = { id: 'test-patient', region: 'EU' }, subscription = null, subscriptionFails = false, auditFails = false, tableRows = {} } = {}) {
  process.env.PRIVACY_EXECUTION_ENABLED = approved ? 'true' : 'false';
  const requestId = '00000000-0000-4000-8000-000000000001';
  let row = { patientId: 'test-patient', name: 'Synthetic Person', isIdentityVerified: true,
    ...(approved ? { erasure: { requestId, requestedAt: new Date().toISOString(), completed: [], state: 'REVIEW_REQUIRED' },
      erasureApproval: { requestId, decision: 'APPROVED', policyVersion: process.env.PRIVACY_POLICY_VERSION, retainedCategories: ['medical', 'financial', 'audit', 'consent'] } } : {}) };
  const commands = [];
  mock.method(aws, 'getRegionalClient', region => {
    assert.equal(region, 'EU');
    return { send: async command => {
      commands.push(command);
      if (command.constructor.name === 'GetCommand' && command.input.TableName === process.env.TABLE_SUBSCRIPTIONS) {
        if (subscriptionFails) throw new Error('test subscription store unavailable');
        return { Item: subscription ? structuredClone(subscription) : undefined };
      }
      if (command.constructor.name === 'GetCommand') return { Item: structuredClone(row) };
      if (['QueryCommand', 'ScanCommand'].includes(command.constructor.name) && tableRows[command.input.TableName]) {
        return { Items: structuredClone(tableRows[command.input.TableName]) };
      }
      if (command.input.ExpressionAttributeValues?.[':progress']) row.erasure = structuredClone(command.input.ExpressionAttributeValues[':progress']);
      if (command.input.ExpressionAttributeValues?.[':approval']) row.erasureApproval = structuredClone(command.input.ExpressionAttributeValues[':approval']);
      return { Items: [] };
    } };
  });
  mock.method(aws, 'getSSMParameter', async () => undefined);
  mock.method(GoogleAuth.prototype, 'getClient', async () => {
    if (!analyticsAvailable) throw new Error('test analytics unavailable');
    return { getAccessToken: async () => ({ token: 'test-key' }) };
  });
  mock.method(GoogleAuth.prototype, 'getProjectId', async () => 'test-project');
  const realFetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, options);
    assert.equal(analyticsAvailable, true);
    assert.ok(String(url).startsWith(process.env.PRIVACY_BQ_ENDPOINT));
    // Job completion for erasure, plus an empty completed result page for export reads.
    return new Response(JSON.stringify({ status: { state: 'DONE' }, jobComplete: true, schema: { fields: [] }, rows: [] }));
  });
  mock.method(aws, 'getRegionalS3Client', region => {
    assert.equal(analyticsAvailable, true); assert.equal(region, 'EU');
    return { send: async command => {
      assert.equal(command.constructor.name, 'ListObjectVersionsCommand');
      return { Versions: [], DeleteMarkers: [] };
    } };
  });
  const auditOrder = []; // how many store commands had run when each audit call was made
  const auditLog = mock.method(audit, 'writeAuditLog', async (...args) => {
    auditOrder.push(commands.length);
    if (auditFails && args[4]?.requirePersistence) throw new Error('AUDIT_PERSISTENCE_REQUIRED');
  });
  const forbidden = () => { throw new Error('Final identity/notification provider must not be reached'); };
  const cognito = mock.method(aws, 'getRegionalCognitoClient', analyticsAvailable ? () => ({ send: async () => ({}) }) : forbidden);
  const ses = mock.method(aws, 'getRegionalSESClient', forbidden);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.user = identity; next(); });
  app.delete('/me', deleteProfile);
  app.get('/me/export', exportPatientData);
  app.post('/privacy/erasure/:patientId/review', reviewErasure);
  app.use((error, _req, res, _next) => res.status(500).json({ error: 'test controlled error' }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try { await run({ base: `http://127.0.0.1:${server.address().port}`, commands, row: () => row, cognito, ses, auditLog, auditOrder }); }
  finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
}

test('HTTP erasure records review request with no premature deletion or TTL; repeat keeps request ID', async () => {
  await scenario(async h => {
    const first = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(first.status, 202); const result = await first.json();
    assert.equal(result.status, 'REVIEW_REQUIRED');
    assert.equal(h.row().name, 'Synthetic Person');
    const second = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal((await second.json()).requestId, result.requestId);
    assert.equal(h.cognito.mock.callCount(), 0); assert.equal(h.ses.mock.callCount(), 0);
    assert.ok(h.commands.filter(command => command.constructor.name === 'UpdateCommand').every(command => !command.input.UpdateExpression.includes('SET #s')));
  });
});

test('HTTP approved erasure completes every stage before identity removal; repeat never replays deletion', async () => {
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 200); assert.equal((await response.json()).status, 'ERASED_WITH_RETENTION');
    assert.equal(h.row().erasure.state, 'COMPLETED');
    assert.equal(h.row().erasure.completed.length, 36); // T4-3 added the 'chatbot' stage
    assert.deepEqual(h.row().erasure.completed.slice(-3), ['completion-audit', 'identity', 'profile']);
    assert.equal(h.cognito.mock.callCount(), 1); assert.equal(h.ses.mock.callCount(), 0);
    const retry = await fetch(`${h.base}/me`, { method: 'DELETE' }); assert.equal(retry.status, 200);
    assert.equal(h.cognito.mock.callCount(), 1);
  }, { approved: true, analyticsAvailable: true });
});
test('HTTP partial failure persists the failed stage and never claims deletion; retry skips successful stage', async () => {
  await scenario(async h => {
    const first = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(first.status, 503); assert.equal((await first.json()).status, 'RETRY_REQUIRED');
    assert.equal(h.row().erasure.failedStage, 'analytics'); assert.deepEqual(h.row().erasure.completed, ['appointments']);
    const previousReads = h.commands.filter(command => command.constructor.name === 'QueryCommand').length;
    const retry = await fetch(`${h.base}/me`, { method: 'DELETE' }); assert.equal(retry.status, 503);
    assert.equal(h.commands.filter(command => command.constructor.name === 'QueryCommand').length, previousReads);
    assert.equal(h.row().name, 'Synthetic Person'); assert.equal(h.cognito.mock.callCount(), 0); assert.equal(h.ses.mock.callCount(), 0);
  }, { approved: true });
});
test('ordinary patient cannot approve another subject erasure', async () => {
  await scenario(async h => {
    const response = await fetch(`${h.base}/privacy/erasure/test-other/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'APPROVED', policyVersion: process.env.PRIVACY_POLICY_VERSION, reasonCode: 'TEST_REVIEW', retainedCategories: [] }) });
    assert.equal(response.status, 403); assert.equal(h.commands.length, 0);
    const denied = h.auditLog.mock.calls.map(call => call.arguments);
    assert.equal(denied.length, 1);
    assert.deepEqual(denied[0].slice(0, 3), ['test-patient', 'test-other', 'UNAUTHORIZED_ERASURE_REVIEW']);
    assert.equal(denied[0][4].auditOutcome, '4', 'a denied request is not recorded as a success');
  });
});

const admin = { id: 'test-admin', region: 'EU', isAdmin: true };
const review = () => ({ decision: 'APPROVED', policyVersion: process.env.PRIVACY_POLICY_VERSION, reasonCode: 'TEST_REVIEW',
  requestId: '00000000-0000-4000-8000-000000000001', retainedCategories: ['medical', 'financial', 'audit', 'consent'] });
const postReview = h => fetch(`${h.base}/privacy/erasure/test-patient/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(review()) });

test('administrator erasure review decision is durably audited before it is stored', async () => {
  await scenario(async h => {
    assert.equal((await postReview(h)).status, 200);
    const calls = h.auditLog.mock.calls.map(call => call.arguments);
    assert.equal(calls.length, 1);
    const [actor, target, action, , metadata] = calls[0];
    assert.deepEqual([actor, target, action], ['test-admin', 'test-patient', 'ERASURE_REVIEW_SUBMITTED']);
    const { retainedCategories, ...decision } = review();
    assert.deepEqual({ requirePersistence: metadata.requirePersistence, region: metadata.region, decision: metadata.decision,
      requestId: metadata.requestId, reasonCode: metadata.reasonCode, policyVersion: metadata.policyVersion },
      { requirePersistence: true, region: 'EU', ...decision });
    assert.equal(h.auditOrder[0], 0, 'audit written before any store write');
    assert.equal(h.row().erasureApproval.decision, 'APPROVED');
  }, { identity: admin });
});

test('an erasure review whose audit record cannot be persisted is never stored', async () => {
  await scenario(async h => {
    assert.equal((await postReview(h)).status, 500);
    assert.equal(h.commands.filter(command => command.constructor.name === 'UpdateCommand').length, 0);
    assert.equal(h.row().erasureApproval, undefined);
  }, { identity: admin, auditFails: true });
});

test('HTTP export includes the retained subscription record, read consistently by the subject only', async () => {
  // DynamoDB string sets arrive as JS Sets (T8-36 dispute sets); the export must carry their members, not {}.
  const subscription = { patientId: 'test-patient', plan: 'test-plan', status: 'active', stripeSubscriptionId: 'sub_test_synthetic',
    blockingDisputeIds: new Set(['dp_test_b', 'dp_test_a']) };
  await scenario(async h => {
    const response = await fetch(`${h.base}/me/export`);
    assert.equal(response.status, 200);
    const bundle = await response.json();
    const collections = Object.fromEntries(bundle.entry.map(({ resource }) => {
      const decoded = JSON.parse(Buffer.from(resource.data, 'base64').toString('utf8'));
      return [decoded.collection, decoded.records];
    }));
    assert.deepEqual(collections.subscriptions, [{ ...subscription, blockingDisputeIds: ['dp_test_a', 'dp_test_b'] }]);
    const reads = h.commands.filter(command => command.constructor.name === 'GetCommand' && command.input.TableName === process.env.TABLE_SUBSCRIPTIONS);
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0].input.Key, { patientId: 'test-patient' });
    assert.equal(reads[0].input.ConsistentRead, true);
  }, { analyticsAvailable: true, subscription });
});

test('HTTP export without a subscription returns an empty subscriptions collection', async () => {
  await scenario(async h => {
    const response = await fetch(`${h.base}/me/export`);
    assert.equal(response.status, 200);
    const bundle = await response.json();
    const decoded = bundle.entry.map(({ resource }) => JSON.parse(Buffer.from(resource.data, 'base64').toString('utf8')));
    assert.deepEqual(decoded.find(item => item.collection === 'subscriptions').records, []);
  }, { analyticsAvailable: true });
});

test('HTTP export fails explicitly when the subscription record cannot be read', async () => {
  await scenario(async h => {
    const response = await fetch(`${h.base}/me/export`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'DATA_EXPORT_INCOMPLETE');
  }, { analyticsAvailable: true, subscriptionFails: true });
});

test('HTTP export fails explicitly when a required source is unavailable, without a false encryption claim', async () => {
  await scenario(async h => {
    const response = await fetch(`${h.base}/me/export`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'DATA_EXPORT_INCOMPLETE');
    assert.equal(response.headers.get('X-Export-Encryption'), null);
  });
});

// T4-3 and Phase 4 review #7: the export carries the health assistant's sessions and usage and the audit history; the
// audit actor is a label (SELF / STAFF), never a staff member's id.
test('HTTP export includes assistant sessions and usage and an audit history that names no staff id', async (t) => {
  // .env.example gives every table the same placeholder; these three need their own names here.
  const saved = Object.fromEntries(['TABLE_CHAT_SESSIONS', 'TABLE_CHATBOT_USAGE', 'TABLE_AUDIT'].map(name => [name, process.env[name]]));
  Object.assign(process.env, { TABLE_CHAT_SESSIONS: 'test-chat-sessions', TABLE_CHATBOT_USAGE: 'test-chatbot-usage', TABLE_AUDIT: 'test-audit-logs' });
  t.after(() => Object.assign(process.env, saved));
  const tableRows = {
    [process.env.TABLE_CHAT_SESSIONS]: [
      { sessionId: 's1', messageIndex: 0, patientId: 'test-patient', role: 'user', text: 'test question' },
      { sessionId: 's2', messageIndex: 0, patientId: 'test-other-patient', role: 'user', text: 'someone else' },
    ],
    [process.env.TABLE_CHATBOT_USAGE]: [{ patientId: 'test-patient', date: '2026-12-06', count: 3 }],
    [process.env.TABLE_AUDIT]: [
      { logId: 'l2', timestamp: '2026-12-06T10:00:02Z', actorId: 'test-staff-member', action: 'VIEW_RECORD', region: 'EU' },
      { logId: 'l1', timestamp: '2026-12-06T10:00:01Z', actorId: 'test-patient', action: 'LOGIN', region: 'EU' },
    ],
  };
  await scenario(async h => {
    const response = await fetch(`${h.base}/me/export`);
    assert.equal(response.status, 200);
    const bundle = await response.json();
    const collections = Object.fromEntries(bundle.entry.map(({ resource }) => {
      const decoded = JSON.parse(Buffer.from(resource.data, 'base64').toString('utf8'));
      return [decoded.collection, decoded.records];
    }));
    assert.deepEqual(collections.chatbotSessions.map(row => row.sessionId), ['s1'], "only the subject's own messages");
    assert.deepEqual(collections.chatbotUsage, [{ patientId: 'test-patient', date: '2026-12-06', count: 3 }]);
    assert.deepEqual(collections.auditHistory.map(entry => [entry.logId, entry.actor, entry.action]), [['l1', 'SELF', 'LOGIN'], ['l2', 'STAFF', 'VIEW_RECORD']]);
    assert.equal(JSON.stringify(collections.auditHistory).includes('test-staff-member'), false, 'no staff id in the export');
    const auditScan = h.commands.find(command => command.input.TableName === process.env.TABLE_AUDIT);
    assert.equal(auditScan.input.ExpressionAttributeValues[':pid'], 'test-patient', 'the audit read is filtered to the subject');
  }, { analyticsAvailable: true, tableRows });
});
