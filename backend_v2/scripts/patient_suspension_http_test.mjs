// Found 2026-12-23: an administrator could suspend a patient and nothing changed for them. Real routers of four services; the
// patients table answers with a suspended, verified patient.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1]) ? `test-${match[1].toLowerCase()}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true'; process.env.DYNAMO_TABLE = process.env.TABLE_PATIENTS;
delete process.env.REDIS_URL;

const ME = 'suspended-patient', APPOINTMENT = '00000000-0000-4000-8000-000000000001', later = new Date(Date.now() + 86400000).toISOString();
// What each request then gets from its own handler with these stand-ins (no file, no provider, an empty table). A route that
// stopped earlier, for whatever reason, would answer something else.
const REACHED = {
  booking: { open: [200, 404, 404, 200, 404, 404, 200], active: [404, 400, 404] },
  patient: { open: [200, 200, 503, 202, 404], active: [503, 400, 201, 500, 200, 400] },
  doctor: { open: [200, 200, 404, 200], active: [200, 200, 403, 200] },
  communication: { open: [200, 403, 200], active: [503, 200, 503] },
};
const ROUTES = {
  booking: { routers: { '/': 'routes/booking.routes.js', '/subscriptions': 'routes/subscription.routes.js' },
    refused: [['POST', '/appointments', { patientId: ME, doctorId: 'd', timeSlot: later, paymentToken: 'pm_test' }], ['POST', '/subscriptions/create', { planId: 'plus', paymentMethodId: 'pm_test' }], ['POST', '/subscriptions/upgrade', { newPlanId: 'premium' }]],
    open: [['GET', `/appointments?patientId=${ME}`], ['PUT', '/appointments', { appointmentId: APPOINTMENT, patientArrived: true }], ['POST', '/appointments/cancel', { appointmentId: APPOINTMENT }],
      ['GET', `/billing?patientId=${ME}`], ['POST', '/billing/pay', { billId: 'b', patientId: ME, paymentMethodId: 'pm_test' }], ['POST', '/subscriptions/cancel', {}], ['GET', '/subscriptions/status']] },
  patient: { routers: { '/': 'routes/patient.routes.js' },
    refused: [['PUT', `/patients/${ME}`, { name: 'New Name' }], ['POST', '/upload-scan', {}], ['POST', `/patients/${ME}/allergies`, { substance: 'peanut', patientId: ME }],
      ['POST', `/patients/${ME}/verify-identity`, { selfieImage: 'aGVsbG8=' }], ['GET', '/bluebutton/authorize'], ['GET', '/bluebutton/callback?code=x&state=y']],
    open: [['GET', `/patients/${ME}/allergies`], ['GET', '/me'], ['GET', '/me/export'], ['DELETE', '/me'], ['DELETE', '/me/consent']] },
  doctor: { routers: { '/': 'modules/clinical/clinical.routes.js' }, // the health record page of the website
    refused: ['request_upload', 'save_record_metadata', 'add_clinical_note', 'delete_record'].map(action => ['POST', '/ehr', { action, patientId: ME, fileName: 'x.pdf', fileType: 'application/pdf', fileSize: 10,
      s3Key: `${ME}/${APPOINTMENT}`, note: 'x', recordIdToDelete: 'r', recordId: 'r', description: 'x' }]),
    open: [['POST', '/ehr', { action: 'list_records', patientId: ME }], ['POST', '/ehr', { action: 'get_view_url', patientId: ME, s3Key: `${ME}/${APPOINTMENT}` }],
      ['POST', '/pharmacy/request-refill', { prescriptionId: 'rx' }], ['GET', `/prescriptions?patientId=${ME}`]] },
  communication: { routers: { '/': 'routes/communication.routes.js', '/ai': 'routes/ai.routes.js', '/chatbot': 'routes/chatbot.routes.js' },
    refused: [['POST', '/ai/symptoms', { text: 'I have a mild headache since this morning' }], ['POST', '/chatbot/message', { message: 'How do I book a visit?' }],
      ['POST', '/chat/ws-event', { type: 'message', recipientId: 'd', text: 'hello', content: 'hello' }]],
    open: [['GET', '/chat/history?recipientId=d'], ['POST', '/video/session', { appointmentId: APPOINTMENT }], ['POST', '/chat/socket-ticket', {}]] },
};

for (const [service, { routers, refused, open }] of Object.entries(ROUTES)) {
  test(`${service}-service: a suspended patient starts nothing new and keeps what protects them`, async () => {
    const require = createRequire(new URL(`../${service}-service/package.json`, import.meta.url)), dist = `./dist/${service}-service/src/`, express = require('express');
    const aws = require('./dist/shared/aws-config.js'), auth = require(`${dist}middleware/auth.middleware.js`);
    let status = 'SUSPENDED', writes = 0;
    for (const name of ['authMiddleware', 'patientOwnedPharmacyAuthMiddleware', 'patientRecordsAuthMiddleware'].filter(name => auth[name])) mock.method(auth, name, (req, _res, next) => { req.user = { id: ME, sub: ME, region: 'US', isPatient: true, isDoctor: false }; req.headers['x-user-region'] = 'US'; next(); });
    mock.method(require('./dist/shared/audit.js'), 'writeAuditLog', async () => {});
    mock.method(aws, 'getSSMParameter', async () => 'sk_test_x');
    mock.method(aws, 'getRegionalClient', () => ({ send: async ({ input, constructor: { name } }) => {
      if (name === 'GetCommand') return { Item: input.TableName === process.env.TABLE_PATIENTS ? { patientId: ME, isIdentityVerified: true, status } : input.Key.PK ? { relationship: 'isTreatedBy' } : undefined };
      if (/Put|Update|Delete|Write/.test(name)) writes++;
      return { Items: [] };
    } }));
    const realFetch = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (url, options) => { if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, options); throw new Error('test: no network'); });
    const app = express(); app.use(express.json());
    for (const [mount, file] of Object.entries(routers)) app.use(mount, auth.authMiddleware, Object.values(require(dist + file)).find(value => typeof value?.use === 'function'));
    app.use((_error, _req, res, _next) => res.status(500).json({ error: 'test' }));
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const call = async ([method, path, body]) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return [response.status, await response.json().catch(() => ({}))];
    };
    try {
      for (const request of refused) {
        writes = 0; const [code, answer] = await call(request), about = `${request[0]} ${request[1]} ${JSON.stringify(answer)}`;
        assert.deepEqual([code, answer.error], [403, 'ACCOUNT_SUSPENDED'], about); assert.ok(answer.message, about); assert.equal(writes, 0, about);
      }
      for (const [wanted, requests, when] of [[REACHED[service].open, open, 'suspended'], [REACHED[service].active, refused, 'reactivated']]) {
        status = when === 'suspended' ? 'SUSPENDED' : 'ACTIVE';
        const got = []; for (const request of requests) { const [code, answer] = await call(request); assert.notEqual(answer.error, 'ACCOUNT_SUSPENDED', `${when}: ${request[0]} ${request[1]}`); got.push(code); }
        assert.deepEqual(got, wanted, when);
      }
    } finally { await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }); mock.restoreAll(); }
  });
}
