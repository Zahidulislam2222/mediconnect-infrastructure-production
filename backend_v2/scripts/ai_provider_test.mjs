// Phase 6 AI provider switch (memory/assistant-20261205/ACCEPTANCE.md): Anthropic first, OpenRouter second, a global
// daily call cap, fail closed. Every model client, key store and counter is a fake; a DNS guard fails the run if any
// code tries to reach a non-loopback host, so these tests can never call a paid API.
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const savedEnv = { ...process.env };

const commRequire = createRequire(new URL('../communication-service/package.json', import.meta.url));
const Anthropic = commRequire('@anthropic-ai/sdk').default;
const providerModule = commRequire('./dist/communication-service/src/utils/ai-provider.js');
const { AIProvider, loadModelConfig, imageMediaType } = providerModule;
const { AICircuitBreaker } = commRequire('./dist/communication-service/src/utils/ai-circuit-breaker.js');
const { modelRouter } = commRequire('./dist/communication-service/src/utils/model-router.js');
const { AIUnavailableError } = commRequire('./dist/communication-service/src/utils/clinical-assessment.js');
const awsConfig = commRequire('./dist/shared/aws-config.js');

const realLookup = dns.lookup.bind(dns);
let blockedHosts;
const textMessage = (text, extra = {}) => ({
  id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text, citations: null }],
  usage: { input_tokens: 11, output_tokens: 7 }, ...extra,
});
const apiError = status => Anthropic.APIError.generate(status, { type: 'error', error: { type: 'test', message: 'test' } }, 'test', new Headers());

/** A fake world: keys, a call counter with the live cap semantics, and one scripted client per base URL. */
function world({ keys = { anthropic: 'test-anthropic-key', openrouter: 'test-openrouter-key' }, cap = 200, used = 0, script = {} } = {}) {
  const state = { used, cap, requests: [], clients: [], tokens: [], keyReads: [] };
  const deps = {
    async loadKey(parameter, region) {
      state.keyReads.push({ parameter, region });
      return parameter === process.env.AI_ANTHROPIC_KEY_PARAMETER ? keys.anthropic : keys.openrouter;
    },
    createClient(options) {
      state.clients.push(options);
      const provider = options.baseURL === process.env.AI_ANTHROPIC_BASE_URL ? 'anthropic' : 'openrouter';
      return { messages: { async create(body) {
        state.requests.push({ provider, body });
        const next = (script[provider] ?? []).shift();
        if (next instanceof Error) throw next;
        if (!next) throw new Error(`test: no scripted answer for ${provider}`);
        return next;
      } } };
    },
    async reserveCall() {
      if (state.counterDown) throw new Error('test: counter store unavailable');
      if (state.used >= state.cap) return false;
      state.used += 1;
      return true;
    },
    async recordTokens(_runtime, input, output) { state.tokens.push([input, output]); },
  };
  return { state, provider: new AIProvider(deps) };
}
const generation = () => loadModelConfig('GENERATION');

beforeEach(() => {
  blockedHosts = [];
  mock.method(dns, 'lookup', (host, ...rest) => {
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return realLookup(host, ...rest);
    blockedHosts.push(host);
    const callback = rest.at(-1);
    process.nextTick(() => callback(Object.assign(new Error(`test: DNS blocked for ${host}`), { code: 'ENOTFOUND' })));
  });
});
afterEach(() => {
  mock.restoreAll();
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  assert.deepEqual(blockedHosts, [], 'no network host was contacted');
});

test('primary success: Anthropic is called with the configured model, effort and limit; only text is returned', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('Synthetic answer')] } });
  const result = await provider.generate('Synthetic prompt', 'US', generation());
  assert.deepEqual(result, { text: 'Synthetic answer', provider: 'Anthropic', model: process.env.MODEL_GENERATION_PRIMARY });
  assert.equal(state.requests.length, 1);
  const { body } = state.requests[0];
  assert.equal(body.model, process.env.MODEL_GENERATION_PRIMARY);
  assert.equal(body.max_tokens, Number(process.env.MODEL_GENERATION_MAX_TOKENS));
  assert.deepEqual(body.output_config, { effort: process.env.MODEL_GENERATION_EFFORT });
  assert.equal('thinking' in body, false, 'Opus 5.5 thinking is always on: no thinking parameter is sent');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Synthetic prompt' }]);
  assert.deepEqual(state.clients[0], { apiKey: 'test-anthropic-key', baseURL: process.env.AI_ANTHROPIC_BASE_URL,
    timeout: Number(process.env.AI_REQUEST_TIMEOUT_MS), maxRetries: Number(process.env.AI_MAX_RETRIES) });
  assert.equal(state.used, 1);
  assert.deepEqual(state.tokens, [[11, 7]]);
  assert.deepEqual(state.keyReads, [{ parameter: process.env.AI_ANTHROPIC_KEY_PARAMETER, region: 'US' }]);
});

for (const [label, failure] of [['connection error', () => new Anthropic.APIConnectionError({ message: 'test' })],
  ['overloaded 529', () => apiError(529)], ['server 500', () => apiError(500)], ['rate limit 429', () => apiError(429)],
  ['bad key 401', () => apiError(401)]]) {
  test(`primary ${label} -> OpenRouter backup with its own key, model and base URL; both calls count`, async () => {
    const logs = [];
    const { state, provider } = world({ script: { anthropic: [failure()], openrouter: [textMessage('Backup answer')] } });
    const result = await provider.generate('Synthetic prompt', 'EU', generation(), logs);
    assert.deepEqual(result, { text: 'Backup answer', provider: 'OpenRouter', model: process.env.MODEL_GENERATION_BACKUP });
    assert.deepEqual(state.requests.map(r => [r.provider, r.body.model]),
      [['anthropic', process.env.MODEL_GENERATION_PRIMARY], ['openrouter', process.env.MODEL_GENERATION_BACKUP]]);
    assert.equal(state.clients[1].baseURL, process.env.AI_OPENROUTER_BASE_URL);
    assert.equal(state.clients[1].apiKey, 'test-openrouter-key');
    assert.equal(state.used, 2, 'the backup call counts against the daily cap');
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0], /test-anthropic-key|test-openrouter-key/, 'no key in logs');
  });
}

test('a request error (400) is not retried at the backup: same request would fail and cost twice', async () => {
  const { state, provider } = world({ script: { anthropic: [apiError(400)] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(state.requests.map(r => r.provider), ['anthropic']);
});

test('both providers fail -> AIUnavailableError, exactly two calls', async () => {
  const { state, provider } = world({ script: { anthropic: [apiError(503)], openrouter: [apiError(503)] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(state.requests.map(r => r.provider), ['anthropic', 'openrouter']);
});

test('daily cap reached -> no model call at all', async () => {
  const { state, provider } = world({ cap: 200, used: 200, script: { anthropic: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.equal(state.requests.length, 0);
});

test('cap reached between primary failure and backup -> the backup is not called', async () => {
  const { state, provider } = world({ cap: 1, script: { anthropic: [apiError(503)], openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(state.requests.map(r => r.provider), ['anthropic']);
});

test('call counter unavailable -> fail closed, no model call', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('never')] } });
  state.counterDown = true;
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.equal(state.requests.length, 0);
});

for (const stop_reason of ['refusal', 'max_tokens']) {
  test(`stop_reason ${stop_reason} is never shown as an answer and is not re-sent to the backup`, async () => {
    const { state, provider } = world({ script: { anthropic: [textMessage('Partial or declined text', { stop_reason })], openrouter: [textMessage('never')] } });
    await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
    assert.deepEqual(state.requests.map(r => r.provider), ['anthropic']);
  });
}

test('an answer with no text block is unavailable', async () => {
  const { provider } = world({ script: { anthropic: [textMessage('ignored', { content: [{ type: 'thinking', thinking: '', signature: 's' }] })] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
});

test('missing primary key -> no call and no silent switch to the other provider', async () => {
  const { state, provider } = world({ keys: { anthropic: undefined, openrouter: 'test-openrouter-key' }, script: { openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.equal(state.requests.length, 0);
  assert.equal(state.used, 0);
});

test('missing provider or model settings -> fail closed with no call', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('never')] } });
  delete process.env.AI_DAILY_CALL_CAP;
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  Object.assign(process.env, savedEnv);
  process.env.MODEL_GENERATION_EFFORT = 'extreme';
  assert.throws(() => loadModelConfig('GENERATION'), /MODEL_GENERATION_EFFORT/);
  process.env.MODEL_GENERATION_EFFORT = savedEnv.MODEL_GENERATION_EFFORT;
  delete process.env.MODEL_GENERATION_PRIMARY;
  assert.throws(() => loadModelConfig('GENERATION'), /MODEL_GENERATION_PRIMARY/);
  await assert.rejects(new AICircuitBreaker(provider).generateResponse('Synthetic prompt', [], 'US'), AIUnavailableError);
  await assert.rejects(modelRouter.route('planning', 'Synthetic prompt', 'US'), AIUnavailableError, 'router settings fail closed before any key read');
  assert.equal(state.requests.length, 0);
});

test('circuit breaker scrubs identifiers from the prompt and the answer', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('Reach me at doctor@example.test or 555-123-4567')] } });
  const result = await new AICircuitBreaker(provider).generateResponse('I am patient@example.test, phone 555-987-6543', [], 'US');
  assert.doesNotMatch(state.requests[0].body.messages[0].content, /patient@example\.test|555-987-6543/);
  assert.doesNotMatch(result.text, /doctor@example\.test|555-123-4567/);
});

test('vision: media type from the image bytes, data URL prefix stripped, unsupported formats refused before any call', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  assert.equal(imageMediaType(png), 'image/png');
  assert.equal(imageMediaType('/9j/4AAQ'), 'image/jpeg');
  assert.equal(imageMediaType('JVBERi0x'), undefined, 'a PDF is not an image');
  const { state, provider } = world({ script: { anthropic: [textMessage('Synthetic finding')] } });
  const breaker = new AICircuitBreaker(provider);
  const result = await breaker.generateVisionResponse('Describe', `data:image/png;base64,${png}`, 'EU');
  assert.equal(result.text, 'Synthetic finding');
  const [image, text] = state.requests[0].body.messages[0].content;
  assert.deepEqual(image, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
  assert.deepEqual(text, { type: 'text', text: 'Describe' });
  assert.equal(state.requests[0].body.model, process.env.MODEL_VISION_PRIMARY);
  await assert.rejects(breaker.generateVisionResponse('Describe', 'JVBERi0x', 'EU'), AIUnavailableError);
  assert.equal(state.requests.length, 1);
});

test('the real call counter: one atomic conditional update per call on the configured counter row, cap enforced', async () => {
  const rows = new Map();
  const commands = [];
  mock.method(awsConfig, 'getRegionalClient', region => ({ async send(command) {
    commands.push({ region, name: command.constructor.name, input: command.input });
    const key = JSON.stringify(command.input.Key);
    const row = rows.get(key) ?? {};
    const values = command.input.ExpressionAttributeValues;
    if (command.input.ConditionExpression) {
      assert.equal(command.input.ConditionExpression, 'attribute_not_exists(aiCalls) OR aiCalls < :cap');
      if (row.aiCalls !== undefined && !(row.aiCalls < values[':cap'])) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      row.aiCalls = (row.aiCalls ?? 0) + values[':one'];
    } else {
      row.aiInputTokens = (row.aiInputTokens ?? 0) + values[':in'];
      row.aiOutputTokens = (row.aiOutputTokens ?? 0) + values[':out'];
    }
    rows.set(key, row);
    return {};
  } }));
  process.env.AI_DAILY_CALL_CAP = '2';
  const runtime = providerModule.loadProviderRuntime();
  const { reserveCall, recordTokens } = providerModule.defaultProviderDependencies;
  assert.equal(await reserveCall(runtime), true);
  assert.equal(await reserveCall(runtime), true);
  assert.equal(await reserveCall(runtime), false, 'third call of the day is refused at cap 2');
  await recordTokens(runtime, 10, 5);
  const [first] = commands;
  assert.equal(first.region, process.env.AI_USAGE_COUNTER_REGION);
  assert.equal(first.input.TableName, process.env.TABLE_CHATBOT_USAGE);
  assert.equal(first.input.Key.patientId, process.env.AI_USAGE_COUNTER_ID);
  assert.match(first.input.Key.date, /^\d{4}-\d{2}-\d{2}$/);
  const row = [...rows.values()][0];
  assert.deepEqual([row.aiCalls, row.aiInputTokens, row.aiOutputTokens], [2, 10, 5]);
});

test('old providers are gone from the service source and dependencies', async () => {
  const manifest = JSON.parse(await readFile(new URL('../communication-service/package.json', import.meta.url), 'utf8'));
  for (const name of ['openai', '@aws-sdk/client-bedrock-runtime']) assert.equal(manifest.dependencies[name], undefined, name);
  assert.ok(manifest.dependencies['@anthropic-ai/sdk']);
  for (const file of ['utils/ai-provider.ts', 'utils/ai-circuit-breaker.ts', 'utils/model-router.ts']) {
    const source = await readFile(new URL(`../communication-service/src/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /client-bedrock|InvokeModelCommand|aiplatform\.googleapis|google-auth-library|from ["']openai["']|openai\.azure/i, file);
  }
});
