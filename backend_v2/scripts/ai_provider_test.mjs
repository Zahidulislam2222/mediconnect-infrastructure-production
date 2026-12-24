// Phase 6 AI provider switch (memory/assistant-20261205/ACCEPTANCE.md): Anthropic first, OpenRouter second, one global
// daily counter with a call cap and a spend cap, fail closed. Every model client, key store and counter is a fake (or
// the real SDK with a fake fetch); DNS and global fetch guards fail the run if any code tries to reach the network, so
// these tests can never call a paid API.
import './fixtures/no-cloud.mjs';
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

/** A fake world: keys, a counter with the live reservation semantics, and one scripted client per base URL. */
function world({ keys = { anthropic: 'test-anthropic-key', openrouter: 'test-openrouter-key' }, cap = 200, used = 0, costCap = Infinity, script = {}, createClient, settleUsage } = {}) {
  const state = { used, cap, cost: 0, costCap, reserves: [], requests: [], clients: [], usage: [], keyReads: [] };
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
        let next = (script[provider] ?? []).shift();
        if (typeof next === 'function') next = await next();
        if (next instanceof Error) throw next;
        if (!next) throw new Error(`test: no scripted answer for ${provider}`);
        return next;
      } } };
    }),
    async reserveCall(_runtime, reserve) {
      if (state.counterDown) throw new Error('test: counter store unavailable');
      if (state.used >= state.cap || state.cost + reserve > state.costCap) return undefined;
      state.used += 1;
      state.cost += reserve;
      state.reserves.push(reserve);
      return { id: `test-reservation-${state.used}`, date: '2026-12-05', reserveMicroUsd: reserve };
    },
    settleUsage: settleUsage ?? (async (_runtime, reservation, input, output, actual) => {
      state.usage.push([input, output, actual]);
      state.cost += actual - reservation.reserveMicroUsd;
    }),
  };
  return { state, provider: new AIProvider(deps) };
}
const generation = () => loadModelConfig('GENERATION');
const price = { input: () => Number(process.env.AI_PRICE_INPUT_USD_PER_MTOK), output: () => Number(process.env.AI_PRICE_OUTPUT_USD_PER_MTOK) };
/** The reservation the provider makes for a plain text prompt with the generation settings. */
const reserveFor = text => Math.ceil((Buffer.byteLength(text, 'utf8') + Number(process.env.AI_INPUT_OVERHEAD_TOKENS)) * price.input()
  + Number(process.env.MODEL_GENERATION_MAX_TOKENS) * price.output());
const actualFor = (input, output) => Math.ceil(input * price.input() + output * price.output());
const delayed = (value, ms) => () => new Promise(resolve => setTimeout(() => resolve(value), ms));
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
  assert.deepEqual(state.reserves, [reserveFor('Synthetic prompt')], 'worst case reserved before the call');
  assert.deepEqual(state.usage, [[11, 7, actualFor(11, 7)]], 'tokens and their micro-USD cost are settled');
  assert.equal(state.cost, actualFor(11, 7), 'the reservation is replaced by the actual cost');
  assert.deepEqual(state.keyReads, [{ parameter: process.env.AI_ANTHROPIC_KEY_PARAMETER, region: 'US' }]);
});

for (const [label, failure] of [['connection error', () => new Anthropic.APIConnectionError({ message: 'test' })],
  ['server 500', () => apiError(500)], ['request timeout 408', () => apiError(408)], ['conflict 409', () => apiError(409)],
  ['early connect timeout', () => new Anthropic.APIConnectionTimeoutError()]]) {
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
    const reserve = reserveFor('Synthetic prompt');
    assert.equal(state.cost, 2 * reserve + actualFor(11, 7), 'the two failed primary attempts may be billed: their reservations stay');
  });
}

for (const status of [429, 529]) {
  test(`primary ${status}: straight to the backup, no immediate primary retry; the refused attempt is released`, async () => {
    const { state, provider } = world({ script: { anthropic: [apiError(status)], openrouter: [textMessage('Backup answer')] } });
    const result = await provider.generate('Synthetic prompt', 'US', generation());
    assert.equal(result.provider, 'OpenRouter');
    assert.deepEqual(providersOf(state), ['anthropic', 'openrouter']);
    assert.equal(state.cost, actualFor(11, 7));
  });
}

for (const status of [400, 401, 403, 404]) {
  test(`primary ${status} (credit exhausted, bad key, unknown model) skips straight to the backup`, async () => {
    const { state, provider } = world({ script: { anthropic: [apiError(status)], openrouter: [textMessage('Backup answer')] } });
    const result = await provider.generate('Synthetic prompt', 'US', generation());
    assert.equal(result.provider, 'OpenRouter');
    assert.deepEqual(providersOf(state), ['anthropic', 'openrouter']);
    assert.equal(state.cost, actualFor(11, 7), 'a refused request releases its reservation');
  });
}

test('a request that ran to the client timeout is never sent again: no retry, no backup, full reservation kept', async () => {
  process.env.AI_REQUEST_TIMEOUT_MS = '5';
  process.env.AI_TIMEOUT_TOLERANCE_MS = '0';
  const { state, provider } = world({ script: { anthropic: [delayed(new Anthropic.APIConnectionTimeoutError(), 20)], openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(providersOf(state), ['anthropic']);
  assert.deepEqual(state.usage, [], 'nothing settled');
  assert.equal(state.cost, reserveFor('Synthetic prompt'), 'input and max_tokens output stay charged');
});

test('a timeout within AI_TIMEOUT_TOLERANCE_MS of the limit counts as a request that ran to the timeout', async () => {
  process.env.AI_REQUEST_TIMEOUT_MS = '60';
  process.env.AI_TIMEOUT_TOLERANCE_MS = '50';
  const { state, provider } = world({ script: { anthropic: [delayed(new Anthropic.APIConnectionTimeoutError(), 20)], openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(providersOf(state), ['anthropic'], '20 ms >= 60 - 50 ms: abandoned, not retried');
});

test('what counts for one person: the real cost of every answered call, output at its price; an outage costs nothing', async () => {
  const { runAiTurn } = providerModule, price = Number(process.env.AI_PRICE_INPUT_USD_PER_MTOK), perOutput = Number(process.env.AI_PRICE_OUTPUT_USD_PER_MTOK) / price;
  const { state, provider } = world({ script: { anthropic: [textMessage('One'), textMessage('Two', { usage: { input_tokens: 1000, output_tokens: 200 } })] } }), usage = providerModule.newTurnUsage();
  await runAiTurn(usage, async () => { await provider.generate('Synthetic prompt', 'US', generation()); await provider.generate('Synthetic prompt', 'US', generation()); });
  assert.equal(Math.round(usage.tokens), Math.round(1011 + 207 * perOutput)); assert.equal(Math.round(state.cost), Math.round(usage.tokens * price), 'the same as on the ledger');
  const down = world({ script: { anthropic: [apiError(500), apiError(500)], openrouter: [apiError(500)] } }), failed = providerModule.newTurnUsage();
  await assert.rejects(runAiTurn(failed, () => down.provider.generate('Synthetic prompt', 'US', generation())), AIUnavailableError);
  assert.deepEqual([failed.counts, failed.tokens], [false, 0]); assert.ok(down.state.cost > 0, 'the service keeps its reservation');
  const silent = world({ script: { anthropic: [textMessage('No usage', { usage: undefined })] } }), unknown = providerModule.newTurnUsage();
  await runAiTurn(unknown, () => silent.provider.generate('Synthetic prompt', 'US', generation())); assert.equal(Math.round(unknown.tokens), Math.round(reserveFor('Synthetic prompt') / price));
});

test('cache tokens: writes priced at AI_CACHE_WRITE_PRICE_MULTIPLIER, reads at the full input price', async () => {
  const { state, provider } = world({ script: { anthropic: [textMessage('Answer', { usage: { input_tokens: 11, output_tokens: 7, cache_creation_input_tokens: 100, cache_read_input_tokens: 40 } })] } });
  await provider.generate('Synthetic prompt', 'US', generation());
  const multiplier = Number(process.env.AI_CACHE_WRITE_PRICE_MULTIPLIER);
  assert.deepEqual(state.usage, [[151, 7, Math.ceil((51 + 100 * multiplier) * price.input() + 7 * price.output())]]);
});

test('a daily message: used by an answer or by a request nobody can use, never by an outage or an empty budget', async () => {
  const { runAiTurn, newTurnUsage } = providerModule;
  for (const [label, options, counts, calls] of [
    ['empty budget', { cap: 0, script: { anthropic: [textMessage('never')] } }, false, 0],
    ['server errors', { script: { anthropic: [apiError(500), apiError(500)], openrouter: [apiError(500)] } }, false, 3],
    ['overloaded, then too many requests', { script: { anthropic: [apiError(529)], openrouter: [apiError(429)] } }, false, 2],
    ['our credit is used up (400), and the backup is down', { script: { anthropic: [apiError(400)], openrouter: [apiError(503)] } }, false, 2],
    ['our keys are refused', { script: { anthropic: [apiError(401)], openrouter: [apiError(403)] } }, false, 2],
    ['both refuse this request', { script: { anthropic: [apiError(400)], openrouter: [apiError(413)] } }, true, 2],
  ]) {
    const usage = newTurnUsage(), { provider } = world(options);
    await assert.rejects(runAiTurn(usage, () => provider.generate('Synthetic prompt', 'US', generation())), AIUnavailableError, label);
    assert.deepEqual(usage, { counts, calls, tokens: 0 }, label);
  }
});

test('a malformed answer or one without usage keeps the full reservation and is not retried', async () => {
  const { state, provider } = world({ script: { anthropic: [new SyntaxError('test: bad JSON')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.equal(state.cost, reserveFor('Synthetic prompt'));
  const second = world({ script: { anthropic: [textMessage('Answer without usage', { usage: undefined })] } });
  const result = await second.provider.generate('Synthetic prompt', 'US', generation());
  assert.equal(result.text, 'Answer without usage');
  assert.equal(second.state.cost, reserveFor('Synthetic prompt'), 'no usage: the worst case stays counted');
});

test('a prompt estimated over AI_MAX_INPUT_TOKENS is refused before any reservation or call', async () => {
  const limit = Number(process.env.AI_MAX_INPUT_TOKENS) - Number(process.env.AI_INPUT_OVERHEAD_TOKENS);
  const { state, provider } = world({ script: { anthropic: [textMessage('ok'), textMessage('never')] } });
  await provider.generate('x'.repeat(limit), 'US', generation());
  await assert.rejects(provider.generate('x'.repeat(limit + 1), 'US', generation()), AIUnavailableError);
  await assert.rejects(provider.generate('\u00e9'.repeat(Math.ceil((limit + 1) / 2)), 'US', generation()), AIUnavailableError, 'bytes, not characters');
  assert.equal(state.requests.length, 1);
  assert.equal(state.used, 1);
  const { estimateInputTokens } = providerModule;
  const runtime = { imageInputTokens: Number(process.env.AI_IMAGE_INPUT_TOKENS), inputOverheadTokens: Number(process.env.AI_INPUT_OVERHEAD_TOKENS) };
  assert.equal(estimateInputTokens([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'abc' }], runtime),
    runtime.inputOverheadTokens + runtime.imageInputTokens + 3);
});

test('settlement that fails or hangs never blocks the answer and keeps the reservation', async () => {
  process.env.AI_USAGE_SETTLE_TIMEOUT_MS = '20';
  const failing = world({ script: { anthropic: [textMessage('Answer')] }, settleUsage: async () => { throw new Error('test: throttled'); } });
  assert.equal((await failing.provider.generate('Synthetic prompt', 'US', generation())).text, 'Answer');
  assert.equal(failing.state.cost, reserveFor('Synthetic prompt'));
  const hanging = world({ script: { anthropic: [textMessage('Answer')] }, settleUsage: () => new Promise(() => {}) });
  const started = Date.now();
  assert.equal((await hanging.provider.generate('Synthetic prompt', 'US', generation())).text, 'Answer');
  assert.ok(Date.now() - started < 2000, 'bounded by AI_USAGE_SETTLE_TIMEOUT_MS');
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

test('spend cap: an attempt whose worst case would pass the cap is not made', async () => {
  const reserve = reserveFor('Synthetic prompt');
  const { state, provider } = world({ costCap: reserve + 10, script: { anthropic: [apiError(500), textMessage('never')], openrouter: [textMessage('never')] } });
  await assert.rejects(provider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError);
  assert.deepEqual(providersOf(state), ['anthropic'], 'the 500 kept its reservation, so no second reservation fits');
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
  // Bounds checked at load, asserted on the loader itself so the right setting is the reason (review 5 #2).
  for (const [name, value] of [['AI_TIMEOUT_TOLERANCE_MS', process.env.AI_REQUEST_TIMEOUT_MS], ['AI_DAILY_CALL_CAP', String(providerModule.MAX_LEDGER_CALL_CAP + 1)]]) {
    Object.assign(process.env, savedEnv);
    process.env[name] = value;
    assert.throws(() => providerModule.loadProviderRuntime(), new RegExp(`Invalid configuration: ${name}`), name);
  }
  Object.assign(process.env, savedEnv);
  process.env.AI_BUILD_EVAL_CALL_CAP = String(providerModule.MAX_LEDGER_CALL_CAP + 1);
  assert.throws(() => providerModule.loadProviderRuntime('build-eval'), /AI_BUILD_EVAL_CALL_CAP/, 'call caps are bounded so the settled-id set stays small');
  process.env.AI_BUILD_EVAL_CALL_CAP = String(providerModule.MAX_LEDGER_CALL_CAP);
  assert.equal(providerModule.loadProviderRuntime('build-eval').ledger.callCap, providerModule.MAX_LEDGER_CALL_CAP);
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
    const status = String(url).startsWith(process.env.AI_ANTHROPIC_BASE_URL) ? 503 : 200;
    const payload = status === 200 ? textMessage('Backup answer') : { type: 'error', error: { type: 'api_error', message: 'test' } };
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

test('the real SDK: a 200 whose body cannot be read is charged its full reservation (it may have been billed)', async () => {
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push(String(url));
    if (String(url).startsWith(process.env.AI_OPENROUTER_BASE_URL)) {
      return new Response(JSON.stringify(textMessage('Backup answer')), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const body = new ReadableStream({ pull(controller) { controller.error(new Error('test: connection reset mid-body')); } });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { state, provider } = world({ createClient: options => new Anthropic({ ...options, fetch: fakeFetch }) });
  // The SDK surfaces the broken body as a non-API error (stop) or a connection error (retry, then backup); either way
  // every unread answer keeps its full reservation and only the read backup answer is settled.
  const outcome = await provider.generate('Synthetic prompt', 'US', generation()).then(result => result, error => error);
  const primaryAttempts = sent.filter(url => url.startsWith(process.env.AI_ANTHROPIC_BASE_URL)).length;
  const backupUsed = outcome?.provider === 'OpenRouter';
  if (!backupUsed) assert.ok(outcome instanceof AIUnavailableError, String(outcome));
  assert.ok(primaryAttempts >= 1);
  assert.equal(sent.length, state.used, 'HTTP requests equal reserved slots');
  assert.equal(state.cost, primaryAttempts * reserveFor('Synthetic prompt') + (backupUsed ? actualFor(11, 7) : 0), 'unread bodies keep their reservations');
});

test('concurrent calls never push the counted spend past the cap (pessimistic reservation on the real counter)', async () => {
  const rows = new Map();
  let peak = 0;
  mock.method(awsConfig, 'getRegionalClient', () => ({ async send(command) { return fakeCounterSend(rows, command, cost => { peak = Math.max(peak, cost); }); } }));
  const reserve = reserveFor('Synthetic prompt');
  process.env.AI_DAILY_COST_CAP_USD = String((3 * reserve + 100) / 1_000_000);
  const requests = [];
  const deps = { ...providerModule.defaultProviderDependencies,
    loadKey: async () => 'test-key',
    createClient: () => ({ messages: { create: body => { requests.push(body); return delayed(textMessage('Answer', { usage: { input_tokens: 20, output_tokens: 4096 } }), 30)(); } } }) };
  const provider = new AIProvider(deps);
  const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => provider.generate('Synthetic prompt', 'US', generation())));
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 3);
  assert.equal(requests.length, 3, 'only the reservations that fit were sent');
  assert.ok(peak <= 3 * reserve + 100, `peak counted spend ${peak} stays within the cap`);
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

/** A DynamoDB fake for the counter row with the live expressions; onCost sees every new spend value. */
function fakeCounterSend(rows, command, onCost = () => {}) {
  const key = JSON.stringify(command.input.Key);
  const row = rows.get(key) ?? {};
  const values = command.input.ExpressionAttributeValues;
  if (command.input.ConditionExpression?.startsWith('NOT contains')) {
    assert.equal(command.input.UpdateExpression, 'ADD aiInputTokens :in, aiOutputTokens :out, aiCostMicroUsd :delta, settledIds :ids');
    assert.equal(command.input.ConditionExpression, 'NOT contains(settledIds, :id)');
    assert.ok(values[':ids'] instanceof Set && values[':ids'].has(values[':id']));
    if (row.settledIds?.has(values[':id'])) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    row.settledIds = new Set([...(row.settledIds ?? []), ...values[':ids']]);
    row.aiInputTokens = (row.aiInputTokens ?? 0) + values[':in'];
    row.aiOutputTokens = (row.aiOutputTokens ?? 0) + values[':out'];
    row.aiCostMicroUsd = (row.aiCostMicroUsd ?? 0) + values[':delta'];
  } else if (command.input.ConditionExpression) {
    assert.match(command.input.UpdateExpression, /^(SET #ttl = if_not_exists\(#ttl, :ttl\) )?ADD aiCalls :one, aiCostMicroUsd :reserve$/);
    assert.equal(command.input.ConditionExpression,
      '(attribute_not_exists(aiCalls) OR aiCalls < :cap) AND (attribute_not_exists(aiCostMicroUsd) OR aiCostMicroUsd <= :costLimit)');
    const callsOk = row.aiCalls === undefined || row.aiCalls < values[':cap'];
    const costOk = row.aiCostMicroUsd === undefined || row.aiCostMicroUsd <= values[':costLimit'];
    if (!(callsOk && costOk)) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    row.ttl ??= values[':ttl'];
    row.aiCalls = (row.aiCalls ?? 0) + values[':one'];
    row.aiCostMicroUsd = (row.aiCostMicroUsd ?? 0) + values[':reserve'];
  } else {
    assert.fail(`unexpected counter command ${command.input.UpdateExpression}`);
  }
  onCost(row.aiCostMicroUsd ?? 0);
  rows.set(key, row);
  return {};
}

test('the real counter: one conditional update per attempt reserves the call and its worst case; settlement on the same day row', async () => {
  const rows = new Map();
  const commands = [];
  mock.method(awsConfig, 'getRegionalClient', region => ({ async send(command) {
    commands.push({ region, input: command.input });
    return fakeCounterSend(rows, command);
  } }));
  process.env.AI_DAILY_CALL_CAP = '2';
  process.env.AI_DAILY_COST_CAP_USD = '0.01';
  const runtime = providerModule.loadProviderRuntime();
  const { reserveCall, settleUsage } = providerModule.defaultProviderDependencies;
  const first = await reserveCall(runtime, 4_000);
  assert.match(first.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(first.reserveMicroUsd, 4_000);
  assert.ok(await reserveCall(runtime, 4_000));
  assert.equal(await reserveCall(runtime, 1), undefined, 'third request of the day is refused at call cap 2');
  rows.clear();
  const a = await reserveCall(runtime, 6_000);
  assert.ok(a);
  assert.equal(await reserveCall(runtime, 4_001), undefined, '6000 + 4001 would pass the 10000 cap');
  assert.ok(await reserveCall(runtime, 4_000), '6000 + 4000 fits exactly');
  await settleUsage(runtime, a, 100, 200, 4_400);
  await settleUsage(runtime, a, 100, 200, 4_400);
  const row = [...rows.values()][0];
  assert.equal(row.aiCostMicroUsd, 8_400, 'settled 6000 -> 4400 once, although the settlement was applied twice (SDK retry)');
  assert.equal(row.aiInputTokens, 100);
  const settleCommand = commands.at(-1);
  assert.equal(settleCommand.input.Key.date, a.date, 'settles the reservation\'s own day');
  assert.equal(settleCommand.input.ExpressionAttributeValues[':delta'], -1_600);
  assert.equal(settleCommand.input.ExpressionAttributeValues[':id'], a.id);
  assert.equal(await reserveCall(runtime, 10_001), undefined, 'a reserve above the whole cap is refused without a write');
  const writes = commands.length;
  process.env.AI_DAILY_COST_CAP_USD = '0';
  assert.equal(await reserveCall(providerModule.loadProviderRuntime(), 1), undefined, 'cost cap 0: no paid call');
  assert.equal(commands.length, writes, 'no write for a refused oversize reserve');
  const [firstCommand] = commands;
  assert.ok(firstCommand.input.UpdateExpression.startsWith('SET #ttl'), 'daily rows expire');
  assert.equal(firstCommand.region, process.env.AI_USAGE_COUNTER_REGION);
  assert.equal(firstCommand.input.TableName, process.env.TABLE_CHATBOT_USAGE);
  assert.equal(firstCommand.input.Key.patientId, process.env.AI_USAGE_COUNTER_ID);
  assert.equal(firstCommand.input.ExpressionAttributeValues[':costLimit'], 6_000);
  const ttl = firstCommand.input.ExpressionAttributeValues[':ttl'] - Math.floor(Date.now() / 1000);
  assert.ok(Math.abs(ttl - Number(process.env.AI_USAGE_COUNTER_TTL_DAYS) * 86_400) < 5, 'TTL from the setting');
});

test('build/eval ledger: one cumulative row without TTL, its own caps; the daily ledger is untouched', async () => {
  const rows = new Map();
  const commands = [];
  mock.method(awsConfig, 'getRegionalClient', () => ({ async send(command) { commands.push(command.input); return fakeCounterSend(rows, command); } }));
  const reserve = reserveFor('Synthetic prompt');
  process.env.AI_BUILD_EVAL_CAP_USD = String((2 * reserve + 10) / 1_000_000);
  const sent = [];
  const deps = { ...providerModule.defaultProviderDependencies, loadKey: async () => 'test-key',
    createClient: () => ({ messages: { create: async body => { sent.push(body); return textMessage('Eval answer', { usage: { input_tokens: 20, output_tokens: 4096 } }); } } }) };
  const evalProvider = providerModule.createBuildEvalProvider(deps);
  await evalProvider.generate('Synthetic prompt', 'US', generation());
  await evalProvider.generate('Synthetic prompt', 'US', generation());
  await assert.rejects(evalProvider.generate('Synthetic prompt', 'US', generation()), AIUnavailableError, 'cumulative spend reaches the build/eval cap');
  assert.equal(sent.length, 2, 'two settled calls (2 x 0.082 USD) leave less than one worst case under the cap');
  const keys = new Set(commands.map(input => JSON.stringify(input.Key)));
  assert.deepEqual([...keys], [JSON.stringify({ patientId: process.env.AI_BUILD_EVAL_COUNTER_ID, date: providerModule.CUMULATIVE_LEDGER_KEY })]);
  assert.ok(commands.every(input => !String(input.UpdateExpression).includes('#ttl')), 'the cumulative row never expires');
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
