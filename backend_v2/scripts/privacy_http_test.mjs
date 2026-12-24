import './fixtures/no-cloud.mjs';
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
const privacySubscription = require('./dist/shared/privacy-subscription.js');
const { deleteProfile, reviewErasure, exportPatientData } = require('./dist/patient-service/src/controllers/patient.controller.js');

async function scenario(run, { approved = false, analyticsAvailable = false, identity = { id: 'test-patient', region: 'EU' }, subscription = null, subscriptionFails = false, auditFails = false, tableRows = {}, deleteFails = null, stripeKey = 'sk_test_key', completed = [], requestedAt = new Date().toISOString(), reviewedAt = new Date(Date.now() - 3600_000).toISOString() } = {}) {
  process.env.PRIVACY_EXECUTION_ENABLED = approved ? 'true' : 'false';
  const requestId = '00000000-0000-4000-8000-000000000001';
  let row = { patientId: 'test-patient', name: 'Synthetic Person', isIdentityVerified: true,
    consent: { agreedToTerms: true, policyVersion: 'test-1', recordedAt: '2026-01-01T00:00:00.000Z', backendVerifiedIp: '192.0.2.7', sentByClient: 'synthetic' },
    ...(approved ? { erasure: { requestId, requestedAt, completed: [...completed], state: 'REVIEW_REQUIRED' },
      erasureApproval: { requestId, decision: 'APPROVED', reviewedAt, policyVersion: process.env.PRIVACY_POLICY_VERSION, retainedCategories: ['medical', 'financial', 'audit', 'consent'] } } : {}) };
  const commands = [];
  const s3Commands = [];
  mock.method(aws, 'getRegionalClient', region => {
    assert.equal(region, 'EU');
    return { send: async command => {
      commands.push(command);
      if (command.constructor.name === 'GetCommand' && command.input.TableName === process.env.TABLE_SUBSCRIPTIONS) {
        if (subscriptionFails) throw new Error('test subscription store unavailable');
        return { Item: subscription ? structuredClone(subscription) : undefined };
      }
      if (command.constructor.name === 'GetCommand') return { Item: structuredClone(row) };
      if (command.constructor.name === 'DeleteCommand' && deleteFails) {
        const error = deleteFails(command);
        if (error) throw error;
      }
      if (['QueryCommand', 'ScanCommand'].includes(command.constructor.name) && tableRows[command.input.TableName]) {
        return { Items: structuredClone(tableRows[command.input.TableName]) };
      }
      if (command.input.ExpressionAttributeValues?.[':progress']) row.erasure = structuredClone(command.input.ExpressionAttributeValues[':progress']);
      if (/erasure\.#completed = :empty/.test(command.input.UpdateExpression ?? '')) { row.erasure[command.input.ExpressionAttributeNames['#completed']] = []; row.erasure.state = command.input.ExpressionAttributeValues[':waiting']; }
      if (command.input.ExpressionAttributeValues?.[':approval']) row.erasureApproval = structuredClone(command.input.ExpressionAttributeValues[':approval']);
      return { Items: [] };
    } };
  });
  mock.method(aws, 'getSSMParameter', async () => stripeKey);
  mock.method(privacySubscription, 'endErasedPatientSubscriptions', async () => 0);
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
      s3Commands.push(command);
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
  try { await run({ base: `http://127.0.0.1:${server.address().port}`, commands, s3Commands, row: () => row, cognito, ses, auditLog, auditOrder }); }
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
    assert.equal(h.row().erasure.completed.length, 39); // 2026-12-24 'consent-ledger'; T4-3 added 'chatbot'; T8-87 'connections-after-identity'; 2026-12-23 'subscription'
    const last = h.commands.find(({ input }) => input.ExpressionAttributeValues?.[':status'] === 'ERASED_WITH_RETENTION').input.UpdateExpression;
    assert.match(last, /REMOVE suspendReason$/); // free text about the person, written by an administrator
    const profile = h.commands.find(({ input }) => input.ExpressionAttributeValues?.[':status'] === 'ERASED_WITH_RETENTION').input;
    assert.match(profile.UpdateExpression, /consent = :consent/); // the proof stays; the address and anything the client added do not
    assert.deepEqual(profile.ExpressionAttributeValues[':consent'], { agreedToTerms: true, policyVersion: 'test-1', recordedAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(h.row().erasure.completed.slice(-4), ['completion-audit', 'identity', 'connections-after-identity', 'profile']);
    assert.equal(h.cognito.mock.callCount(), 1); assert.equal(h.ses.mock.callCount(), 0);
    const retry = await fetch(`${h.base}/me`, { method: 'DELETE' }); assert.equal(retry.status, 200);
    assert.equal(h.cognito.mock.callCount(), 1);
  }, { approved: true, analyticsAvailable: true });
});
test('HTTP erasure removes the address and the browser from every consent record and keeps the rest', async t => {
  withSettings(t, { TABLE_CONSENT_LEDGER: 'test-consent-list' });
  const consents = [{ patientId: 'test-patient', consentId: 'c1', ipAddress: '192.0.2.7', userAgent: 'synthetic' }, { patientId: 'test-patient', consentId: 'c2' }];
  await scenario(async h => {
    assert.equal((await fetch(`${h.base}/me`, { method: 'DELETE' })).status, 200);
    const writes = h.commands.filter(({ constructor, input }) => constructor.name !== 'QueryCommand' && input.TableName === 'test-consent-list');
    assert.deepEqual(writes.map(({ constructor, input }) => [constructor.name, input.Key, input.UpdateExpression]),
      consents.map(({ patientId, consentId }) => ['UpdateCommand', { patientId, consentId }, 'REMOVE ipAddress, userAgent']));
  }, { approved: true, analyticsAvailable: true, tableRows: { 'test-consent-list': consents } });
});
// Review of 9ec0cf7: scans were stored under patient/<id>/ in the imaging bucket, and erasure looked there for other folders only.
// The two services are in two languages, so this reads the folders and the setting out of the imaging service's source.
test('HTTP erasure clears every folder the imaging service writes to, in the bucket it writes to', async t => {
  withSettings(t, { BUCKET_NAME_DICOM: 'test-scans', BUCKET_NAME: 'test-other' });
  const read = path => readFile(new URL(`../dicom-service/${path}`, import.meta.url), 'utf8');
  const sources = (await Promise.all(['routers/imaging.py', 'routers/dicomweb.py', 'utils/s3_client.py'].map(read))).join('\n');
  const folders = new Set([...sources.matchAll(/f"([\w-]+)\/\{(?:x_)?user_id\}\//g)].map(match => match[1]));
  assert.ok(folders.has('patient'), [...folders].join()); assert.deepEqual([...sources.matchAll(/["'](BUCKET\w*)["']/g)].map(match => match[1]), ['BUCKET_NAME_DICOM']);
  await scenario(async h => {
    assert.equal((await fetch(`${h.base}/me`, { method: 'DELETE' })).status, 200);
    const cleared = h.s3Commands.filter(({ input }) => input.Bucket === 'test-scans-eu').map(({ input }) => input.Prefix);
    for (const folder of folders) assert.ok(cleared.includes(`${folder}/test-patient/`), `${folder}: ${cleared}`);
  }, { approved: true, analyticsAvailable: true });
});

test('HTTP erasure clears the place where a health document is uploaded, in both regions', async t => {
  withSettings(t, { EHR_BUCKET_US: 'test-ehr-us', EHR_BUCKET_EU: 'test-ehr-eu' });
  const from = createRequire(new URL('../doctor-service/package.json', import.meta.url));
  const { getUploadUrl } = from('./dist/doctor-service/src/modules/clinical/ehr.controller.js');
  const uploadTo = async region => {
    mock.method(from('./dist/shared/audit.js'), 'writeAuditLog', async () => {});
    mock.method(from('./dist/shared/aws-config.js'), 'getRegionalClient', () => ({ send: async () => ({ Item: { patientId: 'test-patient', isIdentityVerified: true, status: 'ACTIVE' } }) }));
    const body = await new Promise((resolve, reject) => getUploadUrl({ headers: { 'x-user-region': region }, user: { sub: 'test-patient', id: 'test-patient', region }, body: { patientId: 'test-patient', fileName: 'x.pdf', fileType: 'application/pdf', fileSize: 10 } },
      { set() { return this; }, status() { return this; }, json: resolve }).catch(reject));
    mock.restoreAll(); assert.ok(body.uploadUrl, JSON.stringify(body)); const url = new URL(body.uploadUrl);
    return { bucket: url.host.split('.')[0], key: decodeURIComponent(url.pathname).slice(1) };
  };
  const eu = await uploadTo('EU'), us = await uploadTo('US'); assert.deepEqual([eu.bucket, us.bucket], ['test-ehr-eu', 'test-ehr-us']);
  await scenario(async h => {
    assert.equal((await fetch(`${h.base}/me`, { method: 'DELETE' })).status, 200);
    const cleared = h.s3Commands.map(({ input }) => [input.Bucket, input.Prefix]);
    assert.ok(cleared.some(([bucket, prefix]) => bucket === eu.bucket && prefix.endsWith('/') && eu.key.startsWith(prefix)), `${eu.key} in ${eu.bucket}: ${JSON.stringify(cleared)}`);
  }, { approved: true, analyticsAvailable: true });
});

// Two kinds of files stayed after an erasure because they were stored where nobody looked. Whoever adds a place that stores
// files says here how an erasure reaches them.
test('every place that stores files is known, with the way an erasure reaches it', async () => {
  const KNOWN = {
    'booking-service/src/utils/pdf-generator.ts': 'receipts/<bill or payment>.pdf: transactions stage, by bill, visit and payment',
    'communication-service/src/controllers/video.controller.ts': 'recordings/<visit>/: recordings stage',
    'dicom-service/utils/s3_client.py': 'patient/<id>/ in the imaging bucket: dicom-images stage (tested above)',
    'doctor-service/src/controllers/doctor.controller.ts': 'identity photos and diplomas of doctors: not a patient record',
    'doctor-service/src/modules/clinical/ehr.controller.ts': '<id>/ in the health-records bucket: ehr-objects stage (tested above)',
    'doctor-service/src/utils/pdf-generator.ts': 'prescriptions/<prescription>.pdf: prescriptions stage, by prescription',
    'patient-service/src/controllers/patient.controller.ts': 'patient/<id>/ in the identity bucket: biometrics stage',
  };
  const { readdirSync, readFileSync } = await import('node:fs'), root = new URL('../', import.meta.url), found = [];
  const walk = folder => { for (const entry of readdirSync(new URL(folder, root), { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!/^(node_modules|dist|tests|__tests__|venv|\.venv|__pycache__)$/.test(entry.name)) walk(`${folder}${entry.name}/`); }
    else if (/\.(ts|py|mjs)$/.test(entry.name) && /new (PutObject|CopyObject|CreateMultipartUpload)Command\(|createPresignedPost\(|new Upload\(|put_object\(|upload_file(obj)?\(|copy_object\(|generate_presigned_post\(|SinkArn:/.test(readFileSync(new URL(folder + entry.name, root), 'utf8'))) found.push(folder + entry.name);
  } };
  for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory() && (entry.name.endsWith('-service') || entry.name === 'shared')) walk(`${entry.name}/`);
  assert.deepEqual(found.sort(), Object.keys(KNOWN).sort());
});

test('HTTP partial failure persists the failed stage and never claims deletion; retry skips successful stage', async () => {
  await scenario(async h => {
    const first = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(first.status, 503); assert.equal((await first.json()).status, 'RETRY_REQUIRED');
    assert.equal(h.row().erasure.failedStage, 'analytics'); assert.deepEqual(h.row().erasure.completed, ['subscription', 'appointments']);
    const previousReads = h.commands.filter(command => command.constructor.name === 'QueryCommand').length;
    const retry = await fetch(`${h.base}/me`, { method: 'DELETE' }); assert.equal(retry.status, 503);
    assert.equal(h.commands.filter(command => command.constructor.name === 'QueryCommand').length, previousReads + 1, 'only the bills are read again');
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

// T8-87: the erasure removes the subject's own WebSocket connection rows by index, one conditional delete per row, in
// the chat stage and again after the identity stage; it never Scans or BatchWrites the connections table (the patient
// role may not, and sign-in tickets are left to TTL).
const connectionRows = () => [
  { connectionId: 'test-conn-1', userId: 'test-patient', ttl: 1 },
  { connectionId: 'test-conn-2', userId: 'test-patient', ttl: 1 },
  // Real tickets carry subjectId, never userId, so the index never returns one; this checks the defensive skip.
  { connectionId: 'ticket#test-hash', userId: 'test-patient', kind: 'CONNECTION_TICKET' },
];
function withSettings(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
}
const CONNECTIONS = 'test-chat-connections';
const onConnections = h => h.commands.filter(command => command.input.TableName === CONNECTIONS || command.input.RequestItems?.[CONNECTIONS]);
const conditionFailed = () => Object.assign(new Error('test condition failed'), { name: 'ConditionalCheckFailedException' });

test('HTTP erasure deletes only the subject connection rows, by index query and conditional delete, twice', async (t) => {
  withSettings(t, { TABLE_CHAT_CONNECTIONS: CONNECTIONS });
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(h.row().erasure.completed.length, 39);
    const calls = onConnections(h);
    assert.deepEqual(calls.map(command => command.constructor.name), ['QueryCommand', 'DeleteCommand', 'DeleteCommand', 'QueryCommand', 'DeleteCommand', 'DeleteCommand'],
      'chat stage and the pass after identity: one index query, one delete per connection row; no Scan, BatchWrite or ticket delete');
    for (const query of calls.filter(command => command.constructor.name === 'QueryCommand')) {
      assert.equal(query.input.IndexName, 'UserIdIndex');
      assert.equal(query.input.KeyConditionExpression, 'userId = :uid');
      assert.equal(query.input.ExpressionAttributeValues[':uid'], 'test-patient');
    }
    const deletes = calls.filter(command => command.constructor.name === 'DeleteCommand');
    assert.deepEqual(deletes.map(command => command.input.Key.connectionId), ['test-conn-1', 'test-conn-2', 'test-conn-1', 'test-conn-2']);
    for (const command of deletes) {
      assert.equal(command.input.ConditionExpression, 'userId = :uid');
      assert.equal(command.input.ExpressionAttributeValues[':uid'], 'test-patient');
    }
    const identityAt = h.cognito.mock.calls.length;
    assert.equal(identityAt, 1);
    assert.ok(h.auditLog.mock.calls.some(call => call.arguments[2] === 'GDPR_CHAT_ERASURE'), 'the chat erasure audit is still written');
  }, { approved: true, analyticsAvailable: true, tableRows: { [CONNECTIONS]: connectionRows() } });
});

test('HTTP erasure treats a connection row deleted meanwhile as done and still deletes the next one', async (t) => {
  withSettings(t, { TABLE_CHAT_CONNECTIONS: CONNECTIONS });
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.equal(h.row().erasure.state, 'COMPLETED');
    const deleted = onConnections(h).filter(command => command.constructor.name === 'DeleteCommand').map(command => command.input.Key.connectionId);
    assert.deepEqual(deleted.slice(0, 2), ['test-conn-1', 'test-conn-2'], 'the failed condition on the first row does not stop the second');
  }, { approved: true, analyticsAvailable: true, tableRows: { [CONNECTIONS]: connectionRows() },
    deleteFails: command => command.input.Key?.connectionId === 'test-conn-1' ? conditionFailed() : null });
});

test('HTTP erasure stops at the chat stage when a connection delete is refused, and runs no later stage', async (t) => {
  withSettings(t, { TABLE_CHAT_CONNECTIONS: CONNECTIONS });
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).status, 'RETRY_REQUIRED');
    assert.equal(h.row().erasure.failedStage, 'chat');
    assert.deepEqual(h.row().erasure.completed, ['subscription', 'appointments', 'analytics']);
    assert.equal(h.cognito.mock.callCount(), 0);
  }, { approved: true, analyticsAvailable: true, tableRows: { [CONNECTIONS]: connectionRows() },
    deleteFails: command => command.input.TableName === CONNECTIONS
      ? Object.assign(new Error('test access denied'), { name: 'AccessDeniedException' }) : null });
});

// T8-87 follow-through: the analytics dead-letter store is named per region (DLQ_BUCKET, DLQ_BUCKET_EU). 'none' says
// the region has none (recorded in the audit trail); a missing setting fails the stage instead of skipping it.
const dlqListings = h => h.s3Commands.filter(command => /^failed(-inserts)?\//.test(command.input.Prefix ?? ''));

test("HTTP erasure records 'none' for a region without an analytics dead-letter store and lists nothing there", async (t) => {
  withSettings(t, { DLQ_BUCKET: 'test-dlq-us', DLQ_BUCKET_EU: 'none' });
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.ok(h.row().erasure.completed.includes('analytics-dlq'));
    assert.deepEqual(dlqListings(h), [], 'no dead-letter listing');
    assert.equal(h.s3Commands.some(command => String(command.input.Bucket).startsWith('test-dlq')), false, 'no call to any dead-letter bucket');
    assert.ok(h.s3Commands.length > 0, 'the other storage stages still ran');
    assert.ok(h.auditLog.mock.calls.some(call => call.arguments[2] === 'GDPR_DLQ_NOT_PRESENT'), 'the skip is in the audit trail');
  }, { approved: true, analyticsAvailable: true });
});

test('HTTP erasure searches the configured regional dead-letter bucket by its own name', async (t) => {
  withSettings(t, { DLQ_BUCKET: 'test-dlq-us', DLQ_BUCKET_EU: 'test-dlq-eu-store' });
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.deepEqual(dlqListings(h).map(command => [command.input.Bucket, command.input.Prefix]),
      [['test-dlq-eu-store', 'failed/'], ['test-dlq-eu-store', 'failed-inserts/']], 'EU subject: the EU setting, no derived name');
  }, { approved: true, analyticsAvailable: true });
});

test('HTTP erasure fails the dead-letter stage when the regional setting is missing', async (t) => {
  withSettings(t, { DLQ_BUCKET_EU: undefined });
  await scenario(async h => {
    const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal(response.status, 503);
    assert.equal(h.row().erasure.failedStage, 'analytics-dlq');
    assert.equal(h.cognito.mock.callCount(), 0);
  }, { approved: true, analyticsAvailable: true });
});

// Found 2026-12-23 before the subscription routes were released: erasure left the Stripe subscription charging.
const retained = { patientId: 'test-patient', status: 'active', stripeSubscriptionId: 'sub_test', stripeCustomerId: 'cus_test' };
test('HTTP erasure ends the subscription before anything is erased and records it', async () => {
  const seen = [];
  await scenario(async h => {
    mock.method(privacySubscription, 'endErasedPatientSubscriptions', async (_stripe, ...args) => { seen.push(args, structuredClone(h.row().erasure.completed)); return 1; });
    assert.equal((await fetch(`${h.base}/me`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(seen, [['test-patient', 'cus_test', Number(process.env.PRIVACY_MAX_PAGES)], []]);
    assert.ok(h.auditLog.mock.calls.some(call => call.arguments[2] === 'ERASURE_SUBSCRIPTION_ENDED'));
  }, { approved: true, analyticsAvailable: true, stripeKey: 'sk_test_key', subscription: retained });
});
// A missing key can also be a throttled or refused lookup, and a subscription can exist without a stored row.
for (const [label, stripeKey, subscription] of [['the provider fails', 'sk_test_key', retained], ['the provider key is missing', null, retained],
  ['the provider key is missing and no subscription is stored', null, null], ['the provider key is a live one', 'sk_live_key', null]]) {
  test(`HTTP erasure stops with nothing erased when ${label}`, async () => {
    await scenario(async h => {
      mock.method(privacySubscription, 'endErasedPatientSubscriptions', async () => { throw new Error('test provider down'); });
      const response = await fetch(`${h.base}/me`, { method: 'DELETE' });
      assert.equal(response.status, 503); assert.equal((await response.json()).status, 'RETRY_REQUIRED');
      assert.equal(h.row().erasure.failedStage, 'subscription'); assert.deepEqual(h.row().erasure.completed, []);
      assert.equal(h.row().name, 'Synthetic Person'); assert.equal(h.cognito.mock.callCount(), 0);
    }, { approved: true, analyticsAvailable: true, stripeKey, subscription });
  });
}
test('HTTP erasure refused after some steps and approved again repeats every step; an approval alone keeps them', async () => {
  for (const [decision, kept] of [['REFUSED', []], ['APPROVED', ['subscription', 'appointments']]]) {
    let asked = 0;
    await scenario(async h => {
      mock.method(privacySubscription, 'endErasedPatientSubscriptions', async () => { asked++; return 0; });
      const decide = body => fetch(`${h.base}/privacy/erasure/test-patient/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const body = { ...review(), requestId: h.row().erasure.requestId };
      const answer = await decide({ ...body, decision });
      assert.equal(answer.status, 200, await answer.text());
      assert.deepEqual(h.row().erasure.completed, kept, decision);
      // The doctors' access rule refuses a stopped erasure, so a refusal must give the account back.
      if (decision === 'REFUSED') assert.equal(h.row().erasure.state, 'REVIEW_REQUIRED');
      assert.equal((await decide(body)).status, 200);
    }, { approved: true, analyticsAvailable: true, identity: { id: 'test-admin', region: 'EU', isAdmin: true }, completed: ['subscription', 'appointments'] });
    await scenario(async h => {
      mock.method(privacySubscription, 'endErasedPatientSubscriptions', async () => { asked++; return 0; });
      assert.equal((await fetch(`${h.base}/me`, { method: 'DELETE' })).status, 200);
      assert.equal(asked, kept.length ? 0 : 1, decision);
    }, { approved: true, analyticsAvailable: true, completed: kept });
  }
});

// Review of cb82992: an upload that began before the approval could store its file after the erasure had passed.
test('an approved erasure starts only when every upload from before the approval must have ended', async () => {
  const settle = Number(process.env.PRIVACY_UPLOAD_SETTLE_SECONDS); assert.ok(settle >= 300, 'as long as the longest upload');
  await scenario(async h => {
    const answer = await fetch(`${h.base}/me`, { method: 'DELETE' }), body = await answer.json();
    assert.deepEqual([answer.status, body.status, body.approved, answer.headers.get('retry-after')], [202, 'REVIEW_REQUIRED', true, String(body.retryAfterSeconds)]);
    assert.ok(body.retryAfterSeconds > 5 && body.retryAfterSeconds <= 10, String(body.retryAfterSeconds));
    assert.deepEqual([h.row().erasure.state, h.row().erasureOwner, h.commands.filter(one => /Update|Delete|Put|Write/.test(one.constructor.name)).length], ['REVIEW_REQUIRED', undefined, 0], 'nothing changed yet');
  }, { approved: true, analyticsAvailable: true, reviewedAt: new Date(Date.now() - settle * 1000 + 10_000).toISOString() });
});

// Phase 3-4 re-review 2026-12-23 #1: the date of the request decided, so a visit held before the approval was refunded.
test('HTTP erasure cancels only visits still ahead at the approval; visits that took place keep their status and payment', async t => {
  withSettings(t, { TABLE_APPOINTMENTS: 'test-appointments' }); // the example settings give every table one name
  const day = offset => new Date(Date.now() + offset * 86400000).toISOString();
  const visit = (appointmentId, status, offset) => ({ appointmentId, patientId: 'test-patient', doctorId: 'test-doctor', status, timeSlot: day(offset), paymentStatus: 'unpaid', resource: {} });
  await scenario(async h => {
    const answer = await fetch(`${h.base}/me`, { method: 'DELETE' }); assert.equal(answer.status, 200, `stopped at ${h.row().erasure.failedStage}`);
    const changes = Object.fromEntries(h.commands.filter(({ input }) => input.TableName === process.env.TABLE_APPOINTMENTS && input.UpdateExpression)
      .map(({ input }) => [input.Key.appointmentId, input.ExpressionAttributeValues[':s'] ?? 'kept']));
    assert.deepEqual(changes, { held: 'kept', 'held-not-closed': 'kept', 'finished-early': 'kept', running: 'kept', refunded: 'kept', ahead: 'CANCELLED' });
  }, { approved: true, analyticsAvailable: true, requestedAt: day(-20), reviewedAt: day(-1), tableRows: { 'test-appointments': [
    visit('held', 'COMPLETED', -10), visit('held-not-closed', 'CONFIRMED', -10), visit('finished-early', 'COMPLETED', 0.01), visit('running', 'IN_PROGRESS', 0.01), visit('refunded', 'REFUNDED', 3), visit('ahead', 'CONFIRMED', 3)] } });
});

// /verify 2026-12-23: a cancelled visit returned the rest of a partly refunded payment, an account erasure kept it.
test('HTTP erasure returns what is still unreturned of a visit ahead, and nothing twice', async t => {
  withSettings(t, { TABLE_APPOINTMENTS: 'test-appointments', TABLE_TRANSACTIONS: 'test-transactions' });
  const visit = (appointmentId, paymentStatus) => ({ appointmentId, patientId: 'test-patient', doctorId: 'test-doctor', status: 'CONFIRMED', timeSlot: new Date(Date.now() + 3 * 86400000).toISOString(), paymentStatus, paymentId: `pi_${appointmentId}`, amountPaid: 50, resource: {} });
  await scenario(async h => {
    const asked = mock.method(require('./dist/shared/privacy-refund.js'), 'obtainErasureRefund', async (_stripe, paymentId) => ({ id: `re_${paymentId}`, amount: paymentId === 'pi_part' ? 3000 : 5000 }));
    assert.equal((await fetch(`${h.base}/me`, { method: 'DELETE' })).status, 200, `stopped at ${h.row().erasure.failedStage}`);
    assert.deepEqual(asked.mock.calls.map(call => call.arguments[1]).sort(), ['pi_full', 'pi_part']);
    const rows = h.commands.filter(({ input }) => input.Item?.type === 'REFUND').map(({ input }) => [input.Item.referenceId, input.Item.amount]).sort();
    assert.deepEqual(rows, [['full', -50], ['part', -30]]);
  }, { approved: true, analyticsAvailable: true, tableRows: { 'test-appointments': [visit('full', 'paid'), visit('part', 'partially_refunded'), visit('returned', 'refunded')] } });
});

// Reviews of c8a501d and 602512f: the contact data went while a failed refund was still owed; an erasure that had got further did
// not ask again, the subscription went on, and nobody could find the reason.
test('HTTP erasure stops while a failed refund is still owed, on every run, and says why', async t => {
  withSettings(t, { TABLE_TRANSACTIONS: 'test-transactions' });
  const bill = { billId: 'b1', patientId: 'test-patient', type: 'BOOKING_FEE', status: 'PAID', amount: 50, refundOwedMinor: 5000 }, tableRows = { 'test-transactions': [bill] };
  await scenario(async h => {
    const lines = []; t.mock.method(require('./dist/shared/logger.js'), 'safeError', (...parts) => { lines.push(JSON.stringify(parts)); });
    const erase = () => fetch(`${h.base}/me`, { method: 'DELETE' });
    assert.equal((await erase()).status, 503);
    assert.deepEqual([h.row().erasure.failedStage, h.row().erasure.completed, h.row().name], ['refund-owed', ['subscription'], 'Synthetic Person'], 'no more is charged, nothing else is gone');
    assert.match(lines.join(''), /Erasure stopped[^]*PRIVACY_REFUND_OWED/); assert.doesNotMatch(lines.join(''), /test-patient|Synthetic/);
    h.row().erasure.completed = ['subscription', 'appointments']; assert.equal((await erase()).status, 503, 'its own refund failed later');
    assert.deepEqual(h.row().erasure.completed, ['subscription', 'appointments']);
    delete bill.refundOwedMinor; assert.equal((await erase()).status, 200, `stopped at ${h.row().erasure.failedStage}`);
    assert.equal(h.row().erasure.completed.includes('refund-owed'), false);
  }, { approved: true, analyticsAvailable: true, tableRows });
});
