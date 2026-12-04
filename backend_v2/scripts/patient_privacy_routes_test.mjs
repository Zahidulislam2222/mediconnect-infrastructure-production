// T8-28 / T8-29: the actual patient router lets an authenticated, not yet photo-ID-verified patient export and erase
// their own data, keeps the ID gate on clinical routes, and no longer registers the unreachable directory search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const router = require('./dist/patient-service/src/routes/patient.routes.js').default;
const { requireIdentityVerification } = require('./dist/patient-service/src/middleware/verification.middleware.js');
const controller = require('./dist/patient-service/src/controllers/patient.controller.js');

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
