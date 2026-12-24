// Regression: every Node service image must build from the workspace lockfile on the centrally
// maintained Node version. Earlier, CI passed the version only to booking/doctor, and the patient,
// staff and communication images deleted the lockfile and ran npm install on node:20-alpine.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const workflow = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
const nodeServices = ['booking-service', 'doctor-service', 'patient-service', 'staff-service', 'communication-service'];
const nonNodeServices = ['admin-service', 'dicom-service'];

test('CI passes the central Node version to every Node service and only skips non-Node images', () => {
  const block = workflow.match(/BUILD_ARGS=\(\)([\s\S]*?)docker build/)[1];
  assert.match(block, /--build-arg "NODE_VERSION=\$\(cat backend_v2\/\.node-version\)"/);
  const excluded = [...block.matchAll(/!= "([a-z-]+)"/g)].map((match) => match[1]).sort();
  assert.deepEqual(excluded, [...nonNodeServices].sort());
  assert.doesNotMatch(block, /== "/);
});

for (const service of nodeServices) test(`${service} image builds from the lockfile on the central Node version`, () => {
  const dockerfile = readFileSync(new URL(`../${service}/Dockerfile`, import.meta.url), 'utf8');
  assert.match(dockerfile, /ARG NODE_VERSION\s+FROM node:\$\{NODE_VERSION\}/);
  assert.match(dockerfile, /COPY backend_v2\/package-lock\.json/);
  assert.match(dockerfile, /npm ci --include=dev/);
  assert.doesNotMatch(dockerfile, /npm install|rm -f [^\n]*package-lock|node:20/);
  assert.match(dockerfile, /USER node/);
  const ignore = readFileSync(new URL(`../${service}/Dockerfile.dockerignore`, import.meta.url), 'utf8');
  assert.match(ignore, /^\*\*$/m);
  assert.match(ignore, /^\*\*\/\.env\*$/m);
});
