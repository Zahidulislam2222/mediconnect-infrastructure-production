// Found by the local journeys of 2026-12-23: a patient who signed up without a phone could never save the profile page
// (D-24, DynamoDB refused the path), and the postal address was stored readable (D-25). Also D-28: the breach alert was
// sent to the host sns.us.amazonaws.com, which does not exist. No AWS call is made.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] && match[2] !== 'replace-me' ? match[2] : `test-${match[1].toLowerCase().replaceAll('_', '-')}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const express = require('express');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const crypto = require('./dist/shared/kms-crypto.js');
const { validate, UpdateProfileBody } = require('./dist/shared/validation.js');
const { updateProfile, getProfile } = require('./dist/patient-service/src/controllers/patient.controller.js');

const seal = value => `phi:aes1:test:${Buffer.from(value).toString('base64')}`;
const open = value => value?.startsWith?.('phi:') ? Buffer.from(value.split(':')[3], 'base64').toString() : value;
const each = (record, change) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value ? change(value) : value]));

/** Runs the real handlers over one stored row; SET paths are applied the way DynamoDB does, refusing missing parents. */
async function withProfile(row, run, { decryptFails } = {}) {
  mock.method(crypto, 'encryptPHI', async fields => each(fields, seal));
  mock.method(crypto, 'decryptPHI', async fields => { if (decryptFails?.()) throw new Error('no key'); return each(fields, open); });
  mock.method(audit, 'writeAuditLog', async () => undefined);
  mock.method(aws, 'getRegionalClient', () => ({ send: async command => {
    const { UpdateExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values } = command.input;
    if (!UpdateExpression) return { Item: row && structuredClone(row) };
    for (const part of UpdateExpression.replace(/^SET /, '').split(', ')) {
      const [path, value] = part.split(' = ');
      const steps = path.split('.').map(step => { const name = names[step]; assert.ok(name, `undefined or indexed name ${step}`); return name; });
      const parent = steps.slice(0, -1).reduce((at, step) => at?.[step], row);
      if (!parent) throw Object.assign(new Error('The document path provided in the update expression is invalid for update'), { name: 'ValidationException' });
      assert.ok(value in values, `${value} has a value`);
      parent[steps.at(-1)] = values[value];
    }
    return { Attributes: structuredClone(row) };
  } }));
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 'test-patient', region: 'US' }; next(); });
  app.put('/patients/:id', validate({ body: UpdateProfileBody }), updateProfile);
  app.get('/patients/:id', getProfile);
  app.use((_err, _req, res, _next) => res.status(500).json({ error: 'Internal Server Error' }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const call = async (method, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/patients/test-patient`, {
      method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  try { return await run(call); } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); }
}
const signedUp = () => ({ patientId: 'test-patient', name: seal('Test Person'), email: seal('person@example.com'),
  resource: { meta: {}, name: [{ use: 'official', text: seal('Test Person') }], telecom: [{ system: 'email', value: seal('person@example.com'), use: 'home' }] } });

test('a patient who signed up without a phone can save one, change it and remove it; the e-mail entry stays', async () => {
  const row = signedUp();
  await withProfile(row, async call => {
    for (const phone of ['+1 202-555-0143', '+1 202-555-0144']) {
      const saved = await call('PUT', { name: 'New Name', phone, address: '1 Example Street' });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.deepEqual(row.resource.telecom.map(entry => [entry.system, open(entry.value)]), [['email', 'person@example.com'], ['phone', phone]]);
      assert.deepEqual([saved.body.profile.name, saved.body.profile.phone, saved.body.profile.address], ['New Name', phone, '1 Example Street']);
    }
    assert.deepEqual(row.resource.name.map(name => [open(name.text), open(name.family), name.given.map(open)]), [['New Name', 'New Name', ['New Name']]]);
    assert.equal((await call('PUT', { phone: '' })).status, 200);
    assert.deepEqual(row.resource.telecom.map(entry => entry.system), ['email']);
  });
});

test('the address is stored encrypted, read back readable, and an older readable address still works', async () => {
  const row = { ...signedUp(), address: '9 Old Road' };
  await withProfile(row, async call => {
    assert.equal((await call('GET')).body.address, '9 Old Road');
    await call('PUT', { address: '1 Example Street' });
    assert.doesNotMatch(JSON.stringify(row), /Example Street|Old Road/);
    assert.equal((await call('GET')).body.address, '1 Example Street');
    assert.equal((await call('PUT', { address: { line: 'x' } })).status, 400);
  });
});

test('a missing row answers 404; a saved change is not reported as failed when it cannot be read back', async () => {
  await withProfile(undefined, async call => assert.equal((await call('PUT', { phone: '+1 202-555-0143' })).status, 404));
  await withProfile(signedUp(), async call => {
    const saved = await call('PUT', { address: '1 Example Street' });
    assert.equal(saved.status, 200); assert.equal('profile' in saved.body, false);
  }, { decryptFails: () => true });
});

test('a breach alert is published in the region of its topic, whatever the region of the event', async () => {
  const { checkForBreach } = require('./dist/shared/breach-detection.js');
  const topic = 'arn:aws:sns:us-east-1:000000000000:test-breach', before = process.env.BREACH_NOTIFICATION_SNS_ARN;
  const sent = [];
  process.env.BREACH_NOTIFICATION_SNS_ARN = topic;
  mock.method(aws, 'getRegionalClient', () => ({ send: async () => ({ Items: [] }) }));
  mock.method(aws, 'getRegionalSNSClient', region => ({ send: async command => { sent.push([region, command.input.TopicArn]); } }));
  try {
    for (const region of ['US', 'EU', undefined]) await checkForBreach('test-actor', 'FRAUD_ATTEMPT', 'test', region);
    assert.deepEqual(sent, Array(3).fill(['us-east-1', topic]));
  } finally { process.env.BREACH_NOTIFICATION_SNS_ARN = before; mock.restoreAll(); }
});
