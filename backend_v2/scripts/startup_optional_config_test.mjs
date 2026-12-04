// Optional settings (release 20261204-free-01 pre-deploy finding): the MPI soundex index is optional by design (no
// index = full-scan matching), but a required read made the patient service fail at module load when it was unset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';

const require = createRequire(new URL('../patient-service/package.json', import.meta.url));
const { optionalSetting } = require('./dist/shared/settings.js');

test('optionalSetting treats unset, empty and blank values as unset', () => {
  delete process.env.MPI_SOUNDEX_GSI;
  assert.equal(optionalSetting('MPI_SOUNDEX_GSI'), undefined);
  process.env.MPI_SOUNDEX_GSI = '';
  assert.equal(optionalSetting('MPI_SOUNDEX_GSI'), undefined);
  process.env.MPI_SOUNDEX_GSI = '   ';
  assert.equal(optionalSetting('MPI_SOUNDEX_GSI'), undefined);
  process.env.MPI_SOUNDEX_GSI = ' soundexLastName-index ';
  assert.equal(optionalSetting('MPI_SOUNDEX_GSI'), 'soundexLastName-index');
});

test('the MPI controller loads when no soundex index is configured', () => {
  delete process.env.MPI_SOUNDEX_GSI;
  const controllerPath = require.resolve('./dist/patient-service/src/modules/clinical/mpi.controller.js');
  delete require.cache[controllerPath];
  assert.doesNotThrow(() => require(controllerPath));
});

test('the communication service loads with no AI model configured and AI calls fail closed', async () => {
  const names = Object.keys(process.env).filter(name => /^MODEL_[A-Z]+_(BEDROCK|VERTEX|AZURE)$/.test(name));
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  try {
    const commRequire = createRequire(new URL('../communication-service/package.json', import.meta.url));
    const routerPath = commRequire.resolve('./dist/communication-service/src/utils/model-router.js');
    delete commRequire.cache[routerPath];
    let router;
    assert.doesNotThrow(() => { router = commRequire(routerPath); });
    await assert.rejects(router.modelRouter.route('generation', 'synthetic prompt', 'US'),
      /Missing required configuration: MODEL_GENERATION_BEDROCK/);
  } finally {
    Object.assign(process.env, saved);
  }
});
