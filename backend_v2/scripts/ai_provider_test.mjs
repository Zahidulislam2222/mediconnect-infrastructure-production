// Phase 6 AI provider switch (memory/assistant-20261205/ACCEPTANCE.md): Anthropic first, OpenRouter second, one global
// daily counter with a call cap and a spend cap, fail closed. Every model client, key store and counter is a fake (or
// the real SDK with a fake fetch); DNS and global fetch guards fail the run if any code tries to reach the network, so
// these tests can never call a paid API.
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
const { AIProvider, loadModelConfig, imageMediaType, UnsupportedImageError } = providerModule;
const { AICircuitBreaker } = commRequire('./dist/communication-service/src/utils/ai-circuit-breaker.js');
const { modelRouter } = commRequire('./dist/communication-service/src/utils/model-router.js');
const { AIUnavailableError } = commRequire('./dist/communication-service/src/utils/clinical-assessment.js');
const awsConfig = commRequire('./dist/shared/aws-config.js');

const realLookup = dns.lookup.bind(dns);
const realFetch = globalThis.fetch;
let blockedHosts;
const textMessage = (text, extra = {}) => ({
  id: 'msg_test', type: 'message', role: 'assistant', model: 'test', stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text, citations: null }],
  usage: { input_tokens: 11, output_tokens: 7 }, ...extra,
});
const apiError = status => Anthropic.APIError.generate(status, { type: 'error', error: { type: 'test', message: 'test' } }, 'test', new Headers());

/** A fake world: keys, a counter with the live cap semantics, and one scripted client per base URL. */
function world({ keys = { anthropic: 'test-anthropic-key', openrouter: 'test-openrouter-key' }, cap = 200, used = 0, script = {}, createClient } = {}) {
  const state = { used, cap, requests: [], clients: [], usage: [], keyReads: [] };
  const deps = {
    async loadKey(parameter, region) {
      state.keyReads.push({ parameter, region });
      return parameter === process.env.AI_ANTHROPIC_KEY_PARAMETER ? keys.anthropic : keys.openrouter;
    },
    createClient: createClient ?? (options => {
      state.clients.push(options);
      const provider = options.baseURL === process.env.AI_ANTHROPIC_BASE_URL ? 'anthropic' : 'openrouter';
      return { messages: { async create(body) {
        state.requests.push({ provider, body });
        const next = (script[provider] ?? []).shift();
        if (next instanceof Error) throw next;
        if (!next) throw new Error(`test: no scripted answer for ${provider}`);
        return next;
      } } };
    }),
    async reserveCall() {
      if (state.counterDown) throw new Error('test: counter store unavailable');
      if (state.used >= state.cap) return false;
      state.used += 1;
      return true;
    },
    async recordUsage(_runtime, input, output, cost) { state.usage.push([input, output, cost]); },
  };
  return { state, provider: new AIProvider(deps) };
}
const generation = () => loadModelConfig('GENERATION');
const providersOf = state => state.requests.map(request => request.provider);

beforeEach(() => {
  blockedHosts = [];
  mock.method(dns, 'lookup', (host, ...rest) => {
    if (['localhost', '127.0.0.1', '::1'].includes(host)) return realLookup(host, ...rest);
    blockedHosts.push(host);
    const callback = rest.at(-1);
    process.nextTick(() => callback(Object.assign(new Error(`test: DNS blocked for ${host}`), { code: 'ENOTFOUND' })));
  });
  globalThis.fetch = async input => {
    blockedHosts.push(String(input));
    throw new Error('test: global fetch blocked');
  };
});
afterEach(() => {
  mock.restoreAll();
  globalThis.fetch = realFetch;
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  assert.deepEqual(blockedHosts, [], 'no network host was contacted');
});

test('primary success: Anthropic is called with the configured model, effort and limit; SDK retries off; only text returned', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('Synthetic answer')] } });
  const result = await provider.generate('Synthetic prompt', 'US', generation());
  assert.deepEqual(result, { text: 'Synthetic answer', provider: 'Anthropic', model: process.env.MODEL_GENERATION_PRIMARY });
  assert.equal(state.requests.length, 1);
  const { body } = state.requests[0];
  assert.equal(body.model, process.env.MODEL_GENERATION_PRIMARY);
  assert.equal(body.max_tokens, Number(process.env.MODEL_GENERATION_MAX_TOKENS));
  assert.deepEqual(body.output_config, { effort: process.env.MODEL_GENERATION_EFFORT });
  assert.equal('thinking' in body, false, 'Opus 5.5 thinking is always on: no thinking parameter is sent');
  assert.equal('provider' in body, false, 'OpenRouter routing is not sent to Anthropic');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Synthetic prompt' }]);
  assert.deepEqual(state.clients[0], { apiKey: 'test-anthropic-key', baseURL: process.env.AI_ANTHROPIC_BASE_URL,
    timeout: Number(process.env.AI_REQUEST_TIMEOUT_MS), maxRetries: 0 });
  assert.equal(state.used, 1);
  const expectedCost = 11 * Number(process.env.AI_PRICE_INPUT_USD_PER_MTOK) + 7 * Number(process.env.AI_PRICE_OUTPUT_USD_PER_MTOK);
  assert.deepEqual(state.usage, [[11, 7, expectedCost]], 'tokens and their micro-USD cost are recorded');
  assert.deepEqual(state.keyReads, [{ parameter: process.env.AI_ANTHROPIC_KEY_PARAMETER, region: 'US' }]);
});

for (const [label, failure] of [['connection error', () => new Anthropic.APIConnectionError({ message: 'test' })],
  ['overloaded 529', () => apiError(529)], ['server 500', () => apiError(500)], ['rate limit 429', () => apiError(429)]]) {
  test(`primary ${label}: one more primary attempt, then OpenRouter with routing, its key and model; every attempt holds a slot`, async () => {
    const logs = [];
    const { state, provider } = world({ script: { anthropic: [failure(), failure()], openrouter: [textMessage('Backup answer')] } });
    const result = await provider.generate('Synthetic prompt', 'EU', generation(), logs);
    assert.deepEqual(result, { text: 'Backup answer', provider: 'OpenRouter', model: process.env.MODEL_GENERATION_BACKUP });
    assert.deepEqual(providersOf(state), ['anthropic', 'anthropic', 'openrouter']);
    const backupBody = state.requests[2].body;
    assert.equal(backupBody.model, process.env.MODEL_GENERATION_BACKUP);
    assert.deepEqual(backupBody.provider, JSON.parse(process.env.AI_OPENROUTER_PROVIDER_JSON), 'backup carries pinned routing');
    const backupClient = state.clients.find(client => client.baseURL === process.env.AI_OPENROUTER_BASE_URL);
    assert.equal(backupClient.apiKey, 'test-openrouter-key');
    assert.equal(backupClient.maxRetries, 0);
    assert.equal(state.used, 3, 'three requests, three slots');
    assert.doesNotMatch(logs.join(' '), /test-anthropic-key|test-openrouter-key/, 'no key in logs');
  });
}

for (const status of [400, 401, 403, 404]) {
  test(`primary ${status} (credit exhausted, bad key, unknown model) skips straight to the backup`, async () => {
    const { state, provider } = world({ script: { anthropic: [apiError(status)], openrouter: [textMessage('Backup answer')] } });
    const result = await provider.generate('Synthetic prompt', 'US', generation());
    assert.equal(result.provider, 'OpenRouter');
    assert.deepEqual(providersOf(state), ['anthropic', 'openrouter']);
  });
}

test('a timed-out request is never sent again: no retry, no backup, worst-case cost charged', async () => {
  const { state, provider } = world({ script: { anthropic: [new Anthropic.APIConnectionTimeoutError()], openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(providersOf(state), ['anthropic']);
  const maxTokens = Number(process.env.MODEL_GENERATION_MAX_TOKENS);
  assert.deepEqual(state.usage, [[0, maxTokens, maxTokens * Number(process.env.AI_PRICE_OUTPUT_USD_PER_MTOK)]]);
});

test('both providers fail -> AIUnavailableError after exactly the configured attempts', async () => {
  const { state, provider } = world({ script: { anthropic: [apiError(503), apiError(503)], openrouter: [apiError(503)] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(providersOf(state), ['anthropic', 'anthropic', 'openrouter']);
});

test('daily cap reached -> no model call at all', async () => {
  const { state, provider } = world({ cap: 200, used: 200, script: { anthropic: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.equal(state.requests.length, 0);
});

test('cap reached between attempts -> no further request', async () => {
  const { state, provider } = world({ cap: 1, script: { anthropic: [apiError(503), textMessage('never')], openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(providersOf(state), ['anthropic']);
});

test('call counter unavailable -> fail closed, no model call', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('never')] } });
  state.counterDown = true;
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.equal(state.requests.length, 0);
});

for (const stop_reason of ['refusal', 'max_tokens', 'model_context_window_exceeded', 'pause_turn']) {
  test(`stop_reason ${stop_reason} is never shown as an answer and is not re-sent`, async () => {
    const { state, provider } = world({ script: { anthropic: [textMessage('Partial or declined text', { stop_reason })], openrouter: [textMessage('never')] } });
    await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
    assert.deepEqual(providersOf(state), ['anthropic']);
    assert.equal(state.usage.length, 1, 'its tokens still count against the spend cap');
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

test('missing or invalid settings -> fail closed with no call', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('never')] } });
  for (const [name, value] of [['AI_DAILY_CALL_CAP', undefined], ['AI_DAILY_COST_CAP_USD', 'lots'], ['AI_OPENROUTER_PROVIDER_JSON', '[]'], ['AI_MAX_RETRIES', '5']]) {
    Object.assign(process.env, savedEnv);
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError, name);
  }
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

test('the real SDK sends exactly one HTTP request per reserved slot (SDK retries off) and Bearer auth to OpenRouter', async () => {
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    const status = String(url).startsWith(process.env.AI_ANTHROPIC_BASE_URL) ? 529 : 200;
    const payload = status === 200 ? textMessage('Backup answer') : { type: 'error', error: { type: 'overloaded_error', message: 'test' } };
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  };
  const { state, provider } = world({ createClient: options => new Anthropic({ ...options, fetch: fakeFetch }) });
  const result = await provider.generate('Synthetic prompt', 'US', generation());
  assert.equal(result.provider, 'OpenRouter');
  assert.equal(sent.length, state.used, 'HTTP requests equal reserved slots');
  assert.equal(sent.length, 3, 'two primary attempts and one backup');
  const backup = sent[2];
  assert.ok(backup.url.startsWith(`${process.env.AI_OPENROUTER_BASE_URL}/v1/messages`), backup.url);
  assert.equal(backup.headers.get('authorization'), 'Bearer test-openrouter-key');
  assert.deepEqual(backup.body.provider, JSON.parse(process.env.AI_OPENROUTER_PROVIDER_JSON));
  assert.equal(sent[0].headers.get('authorization'), 'Bearer test-anthropic-key', 'SDK 1.x sends the API key as a Bearer token');
  assert.equal(sent[0].body.provider, undefined);
});

test('circuit breaker scrubs identifiers from the prompt and the answer', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('Reach me at doctor@example.test or 555-123-4567')] } });
  const result = await new AICircuitBreaker(provider).generateResponse('I am patient@example.test, phone 555-987-6543', [], 'US');
  assert.doesNotMatch(state.requests[0].body.messages[0].content, /patient@example\.test|555-987-6543/);
  assert.doesNotMatch(result.text, /doctor@example\.test|555-123-4567/);
});

test('vision: media type from the image bytes, data URL prefix stripped, unsupported formats refused before any call', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const webp = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1').toString('base64');
  const wav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1').toString('base64');
  assert.equal(imageMediaType(png), 'image/png');
  assert.equal(imageMediaType('/9j/4AAQ'), 'image/jpeg');
  assert.equal(imageMediaType(webp), 'image/webp');
  assert.equal(imageMediaType(wav), undefined, 'a RIFF audio file is not an image');
  assert.equal(imageMediaType('JVBERi0x'), undefined, 'a PDF is not an image');
  const { state, provider } = world({ script: { anthropic: [textMessage('Synthetic finding')] } });
  const breaker = new AICircuitBreaker(provider);
  const result = await breaker.generateVisionResponse('Describe', `data:image/png;base64,${png}`, 'EU');
  assert.equal(result.text, 'Synthetic finding');
  const [image, text] = state.requests[0].body.messages[0].content;
  assert.deepEqual(image, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
  assert.deepEqual(text, { type: 'text', text: 'Describe' });
  assert.equal(state.requests[0].body.model, process.env.MODEL_VISION_PRIMARY);
  await assert.rejects(breaker.generateVisionResponse('Describe', 'JVBERi0x', 'EU'), UnsupportedImageError);
  assert.equal(state.requests.length, 1);
});

test('the real counter: one conditional update per attempt on the configured row; call cap and spend cap both enforced', async () => {
  const rows = new Map();
  const commands = [];
  mock.method(awsConfig, 'getRegionalClient', region => ({ async send(command) {
    commands.push({ region, input: command.input });
    const key = JSON.stringify(command.input.Key);
    const row = rows.get(key) ?? {};
    const values = command.input.ExpressionAttributeValues;
    if (command.input.ConditionExpression) {
      assert.equal(command.input.ConditionExpression,
        '(attribute_not_exists(aiCalls) OR aiCalls < :cap) AND (attribute_not_exists(aiCostMicroUsd) OR aiCostMicroUsd < :costCap)');
      const callsOk = row.aiCalls === undefined || row.aiCalls < values[':cap'];
      const costOk = row.aiCostMicroUsd === undefined || row.aiCostMicroUsd < values[':costCap'];
      if (!(callsOk && costOk)) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      row.aiCalls = (row.aiCalls ?? 0) + values[':one'];
    } else {
      row.aiInputTokens = (row.aiInputTokens ?? 0) + values[':in'];
      row.aiOutputTokens = (row.aiOutputTokens ?? 0) + values[':out'];
      row.aiCostMicroUsd = (row.aiCostMicroUsd ?? 0) + values[':cost'];
    }
    rows.set(key, row);
    return {};
  } }));
  process.env.AI_DAILY_CALL_CAP = '2';
  process.env.AI_DAILY_COST_CAP_USD = '0.01';
  const runtime = providerModule.loadProviderRuntime();
  const { reserveCall, recordUsage } = providerModule.defaultProviderDependencies;
  assert.equal(await reserveCall(runtime), true);
  assert.equal(await reserveCall(runtime), true);
  assert.equal(await reserveCall(runtime), false, 'third request of the day is refused at call cap 2');
  rows.clear();
  assert.equal(await reserveCall(runtime), true);
  await recordUsage(runtime, 100, 600, 12_400);
  assert.equal(await reserveCall(runtime), false, 'refused once recorded spend reaches the 0.01 USD cap');
  const [first] = commands;
  assert.equal(first.region, process.env.AI_USAGE_COUNTER_REGION);
  assert.equal(first.input.TableName, process.env.TABLE_CHATBOT_USAGE);
  assert.equal(first.input.Key.patientId, process.env.AI_USAGE_COUNTER_ID);
  assert.match(first.input.Key.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(first.input.ExpressionAttributeValues[':costCap'], 10_000);
  const ttl = first.input.ExpressionAttributeValues[':ttl'] - Math.floor(Date.now() / 1000);
  assert.ok(Math.abs(ttl - Number(process.env.AI_USAGE_COUNTER_TTL_DAYS) * 86_400) < 5, 'TTL from the setting');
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
