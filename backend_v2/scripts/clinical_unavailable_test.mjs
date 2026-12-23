// Local HTTP contract tests with provider/storage boundaries stubbed; never calls a paid API.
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
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const { parseClinicalAssessment, AIUnavailableError } = require('./dist/communication-service/src/utils/clinical-assessment.js');
const { AICircuitBreaker } = require('./dist/communication-service/src/utils/ai-circuit-breaker.js');
const { AIProvider } = require('./dist/communication-service/src/utils/ai-provider.js');

test('malformed assessments fail closed rather than inventing Medium', () => {
  for (const text of ['invalid', '{}', '{"risk":"Medium"}', '{"risk":"Low","reason":""}', '{"risk":"Error","reason":"test"}']) {
    assert.throws(() => parseClinicalAssessment(text), AIUnavailableError);
  }
  assert.equal(parseClinicalAssessment('{"risk":"High","reason":"Synthetic response"}').risk, 'High');
});

for (const mode of ['generateResponse', 'generateWithConfig']) {
  test(`${mode}: all provider failures never manufacture a clinical score`, async () => {
    const calls = [];
    const failing = { async create() { calls.push('call'); throw new Error('test unavailable'); } };
    const provider = new AIProvider({
      loadKey: async () => 'test-key', createClient: () => ({ messages: failing }),
      reserveCall: async () => true, recordUsage: async () => undefined,
    });
    const service = new AICircuitBreaker(provider);
    await assert.rejects(service[mode]('Synthetic symptoms', [], 'EU', ...(mode === 'generateWithConfig' ? [{
      primaryModel: 'test-model', backupModel: 'test-backup', maxTokens: 1, effort: 'low',
    }] : [])), AIUnavailableError);
    assert.equal(calls.length, 1, 'a non-API error is not re-sent to the backup');
  });
}

// The controller has no AI-result store since T8-21 (the Cosmos/Firestore saves never worked), so a failed
// assessment cannot persist anything; this checks the 503 contract.
test('real local HTTP controller returns503 with no report or persistence on unavailable/invalid AI', async () => {
  const express = require('express');
  const { ComprehendMedicalClient } = require('@aws-sdk/client-comprehendmedical');
  const { checkSymptoms } = require('./dist/communication-service/src/controllers/symptom.controller.js');
  mock.method(ComprehendMedicalClient.prototype, 'send', async () => ({ Entities: [{ Category: 'MEDICAL_CONDITION', Text: 'Synthetic symptoms' }] }));
  let outcome = 'unavailable';
  mock.method(AICircuitBreaker.prototype, 'generateResponse', async () => {
    if (outcome === 'unavailable') throw new AIUnavailableError();
    return { text: '{"risk":"Medium"}', provider: 'test-provider', model: 'test-model' };
  });
  const app = express();
  app.use(express.json());
  app.post('/test-symptoms', (req, res) => { req.user = { sub: 'test-patient', region: 'EU' }; return checkSymptoms(req, res); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    for (outcome of ['unavailable', 'malformed']) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/test-symptoms`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-user-region': 'EU' }, body: JSON.stringify({ text: 'Synthetic symptoms' }),
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { success: false, status: 'unavailable', code: 'AI_ASSESSMENT_UNAVAILABLE',
        message: 'The symptom check is temporarily unavailable. Please try again later, or book an appointment with a doctor.\n\nIf this may be an emergency, or you are thinking about harming yourself, call 112 now.' });
    }
  } finally {
    server.closeAllConnections(); // keep-alive sockets would hold server.close() open (review 3 #7)
    await new Promise(resolve => server.close(resolve));
    mock.restoreAll();
  }
});
