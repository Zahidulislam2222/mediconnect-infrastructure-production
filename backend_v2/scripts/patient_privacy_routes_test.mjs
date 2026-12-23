// T8-28 / T8-29: the actual patient router lets an authenticated, not yet photo-ID-verified patient export and erase
// their own data, keeps the ID gate on clinical routes, and no longer registers the unreachable directory search.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.PRIVACY_EXPORT_LIMIT_PER_HOUR = '2';
delete process.env.REDIS_URL;
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const router = require('./dist/patient-service/src/routes/patient.routes.js').default;
const { requireIdentityVerification } = require('./dist/patient-service/src/middleware/verification.middleware.js');
const controller = require('./dist/patient-service/src/controllers/patient.controller.js');
const { requirePatientAccount, ownExportLimiter } = require('./dist/patient-service/src/middleware/self-service-privacy.js');
const express = require('express');
import { once } from 'node:events';

const routes = router.stack.filter(layer => layer.route).map(layer => ({
  paths: [].concat(layer.route.path), methods: Object.keys(layer.route.methods),
  handlers: layer.route.stack.map(entry => entry.handle),
}));
const find = (method, path) => routes.find(r => r.paths.includes(path) && r.methods.includes(method));
const authIndex = router.stack.findIndex(layer => !layer.route && layer.handle.name === 'authMiddleware');

test('own export and erasure need authentication but not photo-ID verification', () => {
  for (const [method, path, handler] of [['get', '/me/export', controller.exportPatientData], ['delete', '/me', controller.deleteProfile]]) {
    const route = find(method, path);
    assert.ok(route, `${method} ${path} registered`);
    assert.ok(route.handlers.includes(handler), `${method} ${path} reaches its handler`);
    assert.ok(!route.handlers.includes(requireIdentityVerification), `${method} ${path} has no ID gate`);
    assert.ok(route.handlers.indexOf(requirePatientAccount) >= 0 && route.handlers.indexOf(requirePatientAccount) < route.handlers.indexOf(handler), `${method} ${path} is patient-only`);
    if (method === 'get') assert.ok(route.handlers.indexOf(ownExportLimiter) > route.handlers.indexOf(requirePatientAccount), 'export limited per account');
    const index = router.stack.findIndex(layer => layer.route && [].concat(layer.route.path).includes(path) && layer.route.methods[method]);
    assert.ok(authIndex >= 0 && index > authIndex, `${method} ${path} sits behind the token check`);
  }
});

test('clinical upload and profile update keep the photo-ID gate', () => {
  assert.ok(find('post', '/upload-scan').handlers.includes(requireIdentityVerification));
  assert.ok(find('put', '/:id').handlers.includes(requireIdentityVerification));
});

test('the unreachable patient directory search is gone', () => {
  assert.equal(find('get', '/search'), undefined);
  assert.equal(controller.searchPatients, undefined);
});

test('self-service privacy guards: patient accounts only, export limited per account', async () => {
  const app = express();
  app.use((req, _res, next) => { req.user = JSON.parse(req.get('x-test-user')); next(); });
  app.get('/me/export', requirePatientAccount, ownExportLimiter, (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = user => fetch(`http://127.0.0.1:${server.address().port}/me/export`, { headers: { 'x-test-user': JSON.stringify(user) } });
  try {
    assert.equal((await call({ id: 'test-doctor', isDoctor: true })).status, 403);
    assert.equal((await call({ id: 'test-admin', isAdmin: true })).status, 403);
    assert.equal((await call({})).status, 401);
    assert.equal((await call({ id: 'test-patient-a' })).status, 200);
    assert.equal((await call({ id: 'test-patient-a' })).status, 200);
    assert.equal((await call({ id: 'test-patient-a' })).status, 429);
    assert.equal((await call({ id: 'test-patient-b' })).status, 200, 'the limit is per account, not shared');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
