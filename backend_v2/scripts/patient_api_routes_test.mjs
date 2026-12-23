// T8-46: with the real patient and IoT routers mounted the way the service mounts them, GET /vitals and
// POST /emergency reach their own handlers (the patient router's GET /:id alias used to answer GET /vitals with 403),
// profile reads still reach getPatientById, and the public SMART routes pass no authentication layer.
// Dispatch is simulated over Express 4's layer stack, which is how Express itself picks the handler.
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
delete process.env.REDIS_URL;
const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const express = require('express');
const patientRoutes = require('./dist/patient-service/src/routes/patient.routes.js').default;
const iotRoutes = require('./dist/patient-service/src/modules/iot/iot.routes.js').default;
const { mountApiRoutes } = require('./dist/patient-service/src/api-routes.js');
const { getVitals } = require('./dist/patient-service/src/modules/iot/vitals.js');
const { triggerEmergency } = require('./dist/patient-service/src/modules/iot/emergency.js');
const { getPatientById } = require('./dist/patient-service/src/controllers/patient.controller.js');
const { smartAuthorize } = require('./dist/shared/smart-auth.js');

/** The route handlers Express would run for this request, and the names of the middleware passed before them. */
function dispatch(app, method, path) {
  const passed = [];
  for (const mounted of app._router.stack) {
    if (mounted.name !== 'router' || !mounted.match(path)) continue;
    for (const layer of mounted.handle.stack) {
      if (!layer.match(path)) continue;
      if (!layer.route) { passed.push(layer.handle.name); continue; }
      if (layer.route.methods[method]) return { handlers: layer.route.stack.map(entry => entry.handle), passed };
    }
  }
  return { handlers: [], passed };
}

const app = express();
mountApiRoutes(app, { patientRoutes, iotRoutes });

test('own vitals and emergency requests reach the IoT handlers behind authentication', () => {
  for (const [method, path, handler] of [['get', '/vitals', getVitals], ['post', '/emergency', triggerEmergency]]) {
    const { handlers } = dispatch(app, method, path);
    assert.equal(handlers.at(-1), handler, `${method} ${path}`);
    assert.equal(handlers[0].name, 'authMiddleware', `${method} ${path} authenticates first`);
  }
});

test('profile reads still reach getPatientById', () => {
  assert.equal(dispatch(app, 'get', '/patients/test-patient').handlers.at(-1), getPatientById);
  assert.equal(dispatch(app, 'get', '/test-patient').handlers.at(-1), getPatientById);
});

test('public SMART authorization passes no authentication layer', () => {
  const { handlers, passed } = dispatch(app, 'get', '/fhir/authorize');
  assert.equal(handlers.at(-1), smartAuthorize);
  assert.ok(!passed.includes('authMiddleware'));
});

test('the previous mount order sends GET /vitals to the profile alias (the defect this guards)', () => {
  const old = express();
  old.use('/', patientRoutes); old.use('/', iotRoutes);
  assert.equal(dispatch(old, 'get', '/vitals').handlers.at(-1), getPatientById);
});
