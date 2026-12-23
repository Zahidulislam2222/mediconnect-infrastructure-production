/**
 * AI provider client (Phase 6, owner decision 2026-12-05; option A approved with caps).
 *
 * Every model call goes to Anthropic first and to OpenRouter second, through the official Anthropic SDK for both:
 * OpenRouter serves an Anthropic Messages-compatible endpoint at its configured base URL. No other provider is called.
 *
 * Cost and safety rules (memory/ai-cost-20261205/COST-ESTIMATE.md, memory/assistant-20261205/ACCEPTANCE.md):
 *   - Every HTTP request to a model is one attempt, and every attempt first reserves on ONE global daily counter row,
 *     in one conditional update: one call (AI_DAILY_CALL_CAP) and its worst-case cost (AI_DAILY_COST_CAP_USD), where the
 *     worst case is the estimated input tokens plus max_tokens of output at the configured prices. A known outcome
 *     settles the difference to the actual cost; an unknown one (timeout, broken connection or body) keeps the full
 *     reservation. So concurrent calls can never push the counted spend past the cap (review 2, 2026-12-05).
 *     The SDK's own retries are switched off (maxRetries 0) so no request is sent without a reservation.
 *   - A request that ran to the client timeout is never sent again (it may still be generating and billed).
 *   - 429 and 529 go straight to the backup. The backup is pinned to the anthropic upstream with no fallbacks, so it
 *     covers Anthropic key, credit and account-limit failures, not an Anthropic-wide outage.
 *   - Keys come from SSM SecureString parameters (cached by getSSMParameter); a missing key fails closed and is never
 *     replaced by another provider. Keys are never logged.
 *   - Only end_turn / stop_sequence answers are returned (text blocks only); refusal, max_tokens or any other stop is
 *     "unavailable", never shown as an answer.
 *   - Backup calls carry the configured OpenRouter provider routing (pinned upstream, no data collection).
 * Model IDs, effort, limits, prices, caps, URLs, key parameter names, timeouts and routing are settings (.env.example).
 */
import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient, getSSMParameter } from '../../../shared/aws-config';
import { safeError, safeLog } from '../../../shared/logger';
import { requiredEnv, requiredPositiveInteger } from '../../../shared/settings';
import { AIUnavailableError } from './clinical-assessment';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof EFFORT_LEVELS[number];
export type ModelTask = 'GENERATION' | 'VALIDATION' | 'PLANNING' | 'EVALUATION' | 'VISION';

/** Setting names per task, spelled out so the configuration-boundary gate can see every one. */
const MODEL_SETTINGS: Record<ModelTask, { primary: string; backup: string; maxTokens: string; effort: string }> = {
    GENERATION: { primary: 'MODEL_GENERATION_PRIMARY', backup: 'MODEL_GENERATION_BACKUP', maxTokens: 'MODEL_GENERATION_MAX_TOKENS', effort: 'MODEL_GENERATION_EFFORT' },
    VALIDATION: { primary: 'MODEL_VALIDATION_PRIMARY', backup: 'MODEL_VALIDATION_BACKUP', maxTokens: 'MODEL_VALIDATION_MAX_TOKENS', effort: 'MODEL_VALIDATION_EFFORT' },
    PLANNING: { primary: 'MODEL_PLANNING_PRIMARY', backup: 'MODEL_PLANNING_BACKUP', maxTokens: 'MODEL_PLANNING_MAX_TOKENS', effort: 'MODEL_PLANNING_EFFORT' },
    EVALUATION: { primary: 'MODEL_EVALUATION_PRIMARY', backup: 'MODEL_EVALUATION_BACKUP', maxTokens: 'MODEL_EVALUATION_MAX_TOKENS', effort: 'MODEL_EVALUATION_EFFORT' },
    VISION: { primary: 'MODEL_VISION_PRIMARY', backup: 'MODEL_VISION_BACKUP', maxTokens: 'MODEL_VISION_MAX_TOKENS', effort: 'MODEL_VISION_EFFORT' },
};

/** Stop reasons whose text is a complete answer. */
const ANSWER_STOP_REASONS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence']);

export interface ModelConfig {
    primaryModel: string;
    backupModel: string;
    maxTokens: number;
    effort: Effort;
}

export interface AIResponse {
    text: string;
    provider: string;
    model: string;
}

export type MessageContent = Anthropic.MessageParam['content'];

/** Reads the task's primary/backup model, max tokens and effort. Throws on a missing or invalid setting. */
export function loadModelConfig(task: ModelTask): ModelConfig {
    const names = MODEL_SETTINGS[task];
    const effort = requiredEnv(names.effort);
    if (!(EFFORT_LEVELS as readonly string[]).includes(effort)) throw new Error(`Invalid configuration: ${names.effort}`);
    return {
        primaryModel: requiredEnv(names.primary),
        backupModel: requiredEnv(names.backup),
        maxTokens: requiredPositiveInteger(names.maxTokens),
        effort: effort as Effort,
    };
}

interface ProviderSettings {
    name: string;
    baseURL: string;
    keyParameter: string;
    /** Extra request fields for this provider (OpenRouter provider routing); undefined for Anthropic. */
    routing?: Record<string, unknown>;
}

export interface ProviderRuntime {
    providers: [ProviderSettings, ProviderSettings];
    timeoutMs: number;
    /** Largest estimated input (tokens) a request may carry; larger prompts are refused before any reservation. */
    maxInputTokens: number;
    /** Estimated input tokens charged per image block (upper bound used for the reservation). */
    imageInputTokens: number;
    /** Allowance for the message framing tokens the provider adds around the content. */
    inputOverheadTokens: number;
    /** Upper bound on waiting for a usage settlement before answering (the reservation stays if it does not land). */
    settleTimeoutMs: number;
    /** A client timeout within this margin of timeoutMs counts as a request that ran to the timeout (timer jitter). */
    timeoutToleranceMs: number;
    /** Price of a cache-creation input token relative to a plain input token (assumption, see .env.example). */
    cacheWritePriceMultiplier: number;
    /** Extra attempts at the primary after a transient error, each with its own slot. */
    primaryRetries: number;
    inputMicroUsdPerToken: number;
    outputMicroUsdPerToken: number;
    usageTable: string;
    counterRegion: string;
    ledger: Ledger;
}

/**
 * Which budget a provider spends from. 'service': the production daily ledger (one row per UTC day, call and spend caps
 * per day, expires after AI_USAGE_COUNTER_TTL_DAYS). 'build-eval': the owner's one-time build/eval budget (one cumulative
 * row that never expires); every eval or smoke script must use createBuildEvalProvider() (review 3 #6).
 */
export type LedgerPurpose = 'service' | 'build-eval';

export interface Ledger {
    counterId: string;
    /** The row's sort key: the UTC day for the daily ledger, a fixed key for the cumulative one. */
    period: 'daily' | 'cumulative';
    callCap: number;
    costCapMicroUsd: number;
    /** Daily rows expire; the cumulative row does not (its total must outlive any TTL). */
    ttlSeconds?: number;
}

/** Sort key of the cumulative build/eval ledger row (protocol constant of the counter table layout). */
export const CUMULATIVE_LEDGER_KEY = 'all-time';

function requiredNonNegativeNumber(name: string): number {
    const value = Number(requiredEnv(name));
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid configuration: ${name}`);
    return value;
}

function openRouterRouting(): Record<string, unknown> {
    const raw = requiredEnv('AI_OPENROUTER_PROVIDER_JSON');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('Invalid configuration: AI_OPENROUTER_PROVIDER_JSON'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid configuration: AI_OPENROUTER_PROVIDER_JSON');
    return parsed as Record<string, unknown>;
}

/**
 * Highest call cap a ledger row may have: each settled reservation adds a 36-character id to the row's settled-id set,
 * so 5000 ids (~180 KB with the other attributes) keep it well under DynamoDB's 400 KB item limit (review 4 #3).
 */
export const MAX_LEDGER_CALL_CAP = 5000;

function ledgerCallCap(name: string): number {
    const cap = requiredPositiveInteger(name);
    if (cap > MAX_LEDGER_CALL_CAP) throw new Error(`Invalid configuration: ${name}`);
    return cap;
}

export function loadProviderRuntime(purpose: LedgerPurpose = 'service'): ProviderRuntime {
    const primaryRetries = Number(requiredEnv('AI_MAX_RETRIES'));
    if (!Number.isInteger(primaryRetries) || primaryRetries < 0 || primaryRetries > 2) throw new Error('Invalid configuration: AI_MAX_RETRIES');
    const timeoutMs = requiredPositiveInteger('AI_REQUEST_TIMEOUT_MS');
    const timeoutToleranceMs = requiredNonNegativeNumber('AI_TIMEOUT_TOLERANCE_MS');
    // A tolerance as large as the timeout would treat every early connection failure as an abandoned generation.
    if (timeoutToleranceMs >= timeoutMs) throw new Error('Invalid configuration: AI_TIMEOUT_TOLERANCE_MS');
    const toMicro = (usd: number) => Math.round(usd * 1_000_000);
    return {
        providers: [
            { name: 'Anthropic', baseURL: requiredEnv('AI_ANTHROPIC_BASE_URL'), keyParameter: requiredEnv('AI_ANTHROPIC_KEY_PARAMETER') },
            { name: 'OpenRouter', baseURL: requiredEnv('AI_OPENROUTER_BASE_URL'), keyParameter: requiredEnv('AI_OPENROUTER_KEY_PARAMETER'), routing: { provider: openRouterRouting() } },
        ],
        timeoutMs,
        maxInputTokens: requiredPositiveInteger('AI_MAX_INPUT_TOKENS'),
        imageInputTokens: requiredPositiveInteger('AI_IMAGE_INPUT_TOKENS'),
        inputOverheadTokens: requiredPositiveInteger('AI_INPUT_OVERHEAD_TOKENS'),
        settleTimeoutMs: requiredPositiveInteger('AI_USAGE_SETTLE_TIMEOUT_MS'),
        timeoutToleranceMs,
        cacheWritePriceMultiplier: requiredNonNegativeNumber('AI_CACHE_WRITE_PRICE_MULTIPLIER'),
        primaryRetries,
        // USD per million tokens equals micro-USD per token.
        inputMicroUsdPerToken: requiredNonNegativeNumber('AI_PRICE_INPUT_USD_PER_MTOK'),
        outputMicroUsdPerToken: requiredNonNegativeNumber('AI_PRICE_OUTPUT_USD_PER_MTOK'),
        usageTable: requiredEnv('TABLE_CHATBOT_USAGE'),
        counterRegion: requiredEnv('AI_USAGE_COUNTER_REGION'),
        ledger: purpose === 'build-eval'
            ? {
                counterId: requiredEnv('AI_BUILD_EVAL_COUNTER_ID'), period: 'cumulative',
                callCap: ledgerCallCap('AI_BUILD_EVAL_CALL_CAP'),
                costCapMicroUsd: toMicro(requiredNonNegativeNumber('AI_BUILD_EVAL_CAP_USD')),
            }
            : {
                counterId: requiredEnv('AI_USAGE_COUNTER_ID'), period: 'daily',
                callCap: ledgerCallCap('AI_DAILY_CALL_CAP'),
                costCapMicroUsd: toMicro(requiredNonNegativeNumber('AI_DAILY_COST_CAP_USD')),
                ttlSeconds: requiredPositiveInteger('AI_USAGE_COUNTER_TTL_DAYS') * 24 * 60 * 60,
            },
    };
}

/** The part of the SDK client this module uses (lets tests pass a fake or an SDK client with a fake fetch). */
export interface MessagesClient {
    messages: { create(body: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

/** One attempt's hold on a ledger: its id, the row (sort key) it was taken on and the worst-case cost it added. */
export interface Reservation {
    id: string;
    date: string;
    reserveMicroUsd: number;
}

export interface ProviderDependencies {
    loadKey(parameter: string, region: string): Promise<string | undefined>;
    createClient(options: { apiKey: string; baseURL: string; timeout: number; maxRetries: number }): MessagesClient;
    /** Reserves one call and its worst-case cost on the ledger row; undefined when either cap would be passed. */
    reserveCall(runtime: ProviderRuntime, reserveMicroUsd: number): Promise<Reservation | undefined>;
    /**
     * Replaces a reservation by the actual cost (adds actual - reserve, which may be negative) and records the tokens.
     * Idempotent per reservation id: a retried or replayed settlement is applied once.
     */
    settleUsage(runtime: ProviderRuntime, reservation: Reservation, inputTokens: number, outputTokens: number, actualMicroUsd: number): Promise<void>;
}

const utcDate = () => new Date().toISOString().slice(0, 10);
const ledgerKey = (ledger: Ledger) => ledger.period === 'daily' ? utcDate() : CUMULATIVE_LEDGER_KEY;

export const defaultProviderDependencies: ProviderDependencies = {
    loadKey: (parameter, region) => getSSMParameter(parameter, region, true),
    createClient: options => new Anthropic(options),
    async reserveCall(runtime, reserveMicroUsd) {
        const { ledger } = runtime;
        // A single call that could cost more than the whole cap is refused without a write (cap 0 = no paid calls).
        if (reserveMicroUsd > ledger.costCapMicroUsd) return undefined;
        const date = ledgerKey(ledger);
        // A lost response retried by the SDK can apply this twice: that over-counts, the safe direction.
        try {
            await getRegionalClient(runtime.counterRegion).send(new UpdateCommand({
                TableName: runtime.usageTable,
                Key: { patientId: ledger.counterId, date },
                UpdateExpression: ledger.ttlSeconds
                    ? 'SET #ttl = if_not_exists(#ttl, :ttl) ADD aiCalls :one, aiCostMicroUsd :reserve'
                    : 'ADD aiCalls :one, aiCostMicroUsd :reserve',
                ConditionExpression: '(attribute_not_exists(aiCalls) OR aiCalls < :cap) AND (attribute_not_exists(aiCostMicroUsd) OR aiCostMicroUsd <= :costLimit)',
                ...(ledger.ttlSeconds ? { ExpressionAttributeNames: { '#ttl': 'ttl' } } : {}),
                ExpressionAttributeValues: {
                    ':one': 1, ':reserve': reserveMicroUsd, ':cap': ledger.callCap,
                    ':costLimit': ledger.costCapMicroUsd - reserveMicroUsd,
                    ...(ledger.ttlSeconds ? { ':ttl': Math.floor(Date.now() / 1000) + ledger.ttlSeconds } : {}),
                },
            }));
            return { id: randomUUID(), date, reserveMicroUsd };
        } catch (error: any) {
            if (error?.name === 'ConditionalCheckFailedException') return undefined;
            throw error;
        }
    },
    async settleUsage(runtime, reservation, inputTokens, outputTokens, actualMicroUsd) {
        try {
            await getRegionalClient(runtime.counterRegion).send(new UpdateCommand({
                TableName: runtime.usageTable,
                // The reservation's own row, so a call that ends after midnight UTC settles the day it was charged to.
                Key: { patientId: runtime.ledger.counterId, date: reservation.date },
                // The id joins the settled set in the same write, so a retry of a write that landed is refused.
                UpdateExpression: 'ADD aiInputTokens :in, aiOutputTokens :out, aiCostMicroUsd :delta, settledIds :ids',
                ConditionExpression: 'NOT contains(settledIds, :id)',
                ExpressionAttributeValues: {
                    ':in': inputTokens, ':out': outputTokens, ':delta': actualMicroUsd - reservation.reserveMicroUsd,
                    ':ids': new Set([reservation.id]), ':id': reservation.id,
                },
            }));
        } catch (error: any) {
            // Already applied (an earlier attempt of this settlement landed): nothing more to do.
            if (error?.name === 'ConditionalCheckFailedException') return;
            throw error;
        }
    },
};

/**
 * What the model calls of one request mean for the person's daily allowance. An outage costs a person nothing, or ten tries
 * during one would end their day; the service's own ledger keeps its reservations. Two things count: an answered call, and a
 * request that every provider refused as unusable. The other calls are only noted: they use up the calls everybody shares, so
 * one person may cause a share of them a day (ASSISTANT_MAX_DAILY_SHARE).
 */
export interface AiTurnUsage {
    counts: boolean;
    /** Calls taken from the shared daily number. */
    calls: number;
    /** What the answered calls cost, in input tokens: output and cache writes count at their price. */
    tokens: number;
}

export const newTurnUsage = (): AiTurnUsage => ({ counts: false, calls: 0, tokens: 0 });

const turnUsage = new AsyncLocalStorage<AiTurnUsage>();

/** Runs a request's work so that the model calls made inside it are added to `usage`. */
export function runAiTurn<T>(usage: AiTurnUsage, work: () => Promise<T>): Promise<T> {
    return turnUsage.run(usage, work);
}

/** Notes that the current request took one of the shared calls (no-op outside runAiTurn). */
export function addAiCall(): void {
    const usage = turnUsage.getStore();
    if (usage) usage.calls++;
}

/** Adds what an answered call cost to the current request (no-op outside runAiTurn). 0 for a request refused as unusable. */
export function addAiCost(tokens: number): void {
    const usage = turnUsage.getStore();
    if (!usage) return;
    usage.counts = true;
    usage.tokens += tokens;
}

/**
 * Upper bound of the input tokens of one request. Text counts its UTF-8 bytes (a byte-level tokenizer never makes more
 * tokens than bytes), each image a configured worst case, any other block its JSON size, plus a framing allowance.
 */
export function estimateInputTokens(content: MessageContent, runtime: Pick<ProviderRuntime, 'imageInputTokens' | 'inputOverheadTokens'>, system = ''): number {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    let tokens = runtime.inputOverheadTokens + Buffer.byteLength(system, 'utf8');
    for (const block of blocks as Array<{ type: string; text?: string }>) {
        if (block.type === 'text') tokens += Buffer.byteLength(block.text ?? '', 'utf8');
        else if (block.type === 'image') tokens += runtime.imageInputTokens;
        else tokens += Buffer.byteLength(JSON.stringify(block), 'utf8');
    }
    return tokens;
}

type NextStep = 'retry' | 'backup' | 'stop';

/**
 * What to do after a failed attempt. A request that ran to the client timeout stops (it may still be generating and
 * billed); an earlier "timeout" is a connection that never got through (the SDK names undici's connect timeout the same
 * way) and is a connection error. 429 and 529 go straight to the backup (an immediate retry at the primary would most
 * likely fail again). Connection errors, 408, 409 and other 5xx are tried again at the primary. Other API errors (400
 * for an exhausted credit balance, 401/403 for a bad key, 404 for an unknown model) skip to the backup. Anything that is
 * not an API error (a malformed body, a missing field) stops.
 */
function nextStepAfter(error: unknown, abandoned: boolean): NextStep {
    if (abandoned) return 'stop';
    if (!(error instanceof Anthropic.APIError)) return 'stop';
    const status = error.status;
    if (status === 429 || status === 529) return 'backup';
    if (status === undefined || status === 408 || status === 409 || status >= 500) return 'retry';
    return 'backup';
}

/**
 * True when the provider answered with an error before doing billable work (4xx, 529 overloaded): the reservation is
 * released. Any other failure (no status, a body that could not be read, other 5xx) may have been billed and keeps it.
 */
function refusedWithoutWork(error: unknown): boolean {
    if (!(error instanceof Anthropic.APIError) || error instanceof Anthropic.APIConnectionError) return false;
    const status = error.status;
    // 408/409 are transient and may follow work already done (an OpenRouter 408 can be billed): keep those.
    // Assumption (unverified, dossier section 3): other 4xx and 529 are not billed.
    return status !== undefined && ((status >= 400 && status < 500 && status !== 408 && status !== 409) || status === 529);
}

const describeError = (error: unknown) => error instanceof Anthropic.APIError
    ? `${error.constructor.name}${error.status ? ` ${error.status}` : ''}`
    : (error as any)?.name || 'Error';

export class AIProvider {
    private clients = new Map<string, MessagesClient>();

    constructor(private readonly deps: ProviderDependencies = defaultProviderDependencies, private readonly purpose: LedgerPurpose = 'service') {}

    /** `system` carries the service's own rules, apart from any user or retrieved text; it is part of the reserved cost. */
    public async generate(content: MessageContent, region: string, config: ModelConfig, logs: string[] = [], system?: string): Promise<AIResponse> {
        let runtime: ProviderRuntime;
        try {
            runtime = loadProviderRuntime(this.purpose);
        } catch (error) {
            safeError('AI provider settings are missing or invalid', error);
            throw new AIUnavailableError();
        }
        const estimatedInput = estimateInputTokens(content, runtime, system);
        if (estimatedInput > runtime.maxInputTokens) {
            safeLog(`AI request refused before any call: estimated input ${estimatedInput} tokens over AI_MAX_INPUT_TOKENS`);
            throw new AIUnavailableError();
        }
        const reserveMicroUsd = Math.ceil(estimatedInput * runtime.inputMicroUsdPerToken + config.maxTokens * runtime.outputMicroUsdPerToken);
        const [primary, backup] = runtime.providers;
        const attempts = [
            ...Array.from({ length: 1 + runtime.primaryRetries }, () => ({ provider: primary, model: config.primaryModel })),
            { provider: backup, model: config.backupModel },
        ];
        const backupIndex = attempts.length - 1;
        let unusable = true; // until one attempt fails for another reason than the request itself

        for (let index = 0; index < attempts.length; index++) {
            const attempt = attempts[index];
            const apiKey = await this.deps.loadKey(attempt.provider.keyParameter, region);
            if (!apiKey) {
                safeError(`AI key unavailable for ${attempt.provider.name}`);
                throw new AIUnavailableError();
            }
            let reservation: Reservation | undefined;
            try {
                reservation = await this.deps.reserveCall(runtime, reserveMicroUsd);
            } catch (error) {
                safeError('AI call counter unavailable', error);
                throw new AIUnavailableError();
            }
            if (!reservation) {
                safeLog(`AI ${this.purpose} call or spend cap reached; no model call made`);
                throw new AIUnavailableError();
            }
            addAiCall();

            let message: Anthropic.Message;
            const startedAt = Date.now();
            try {
                const body = {
                    model: attempt.model,
                    max_tokens: config.maxTokens,
                    output_config: { effort: config.effort },
                    ...(system ? { system } : {}),
                    messages: [{ role: 'user' as const, content }],
                    ...(attempt.provider.routing ?? {}),
                } as Anthropic.MessageCreateParamsNonStreaming;
                message = await this.client(attempt.provider, apiKey, runtime, region).messages.create(body);
            } catch (error) {
                logs.push(`${attempt.provider.name} failed: ${describeError(error)}`);
                const abandoned = error instanceof Anthropic.APIConnectionTimeoutError
                    && Date.now() - startedAt >= runtime.timeoutMs - runtime.timeoutToleranceMs;
                const step = nextStepAfter(error, abandoned);
                unusable &&= error instanceof Anthropic.APIError && [400, 413, 422].includes(error.status ?? 0);
                // Refused without work: release the reservation. Otherwise it stays in full (the request may be billed).
                if (refusedWithoutWork(error)) await this.settle(runtime, reservation, 0, 0, 0);
                const next = step === 'retry' ? index + 1 : step === 'backup' && index < backupIndex ? backupIndex : attempts.length;
                if (next < attempts.length) {
                    safeError(`AI ${attempt.provider.name} attempt failed (${describeError(error)}); trying ${attempts[next].provider.name}`);
                    index = next - 1;
                    continue;
                }
                safeError(`AI provider ${attempt.provider.name} failed (${describeError(error)})`);
                if (unusable) addAiCost(0);
                throw new AIUnavailableError();
            }

            const usage = message?.usage;
            if (usage && Number.isFinite(usage.input_tokens) && Number.isFinite(usage.output_tokens)) {
                // Cache reads/writes are billed input too (no cache_control is sent, so they are normally 0). Reads are
                // counted at the full input price (over-counts); writes at the configured multiplier.
                const cacheWrite = usage.cache_creation_input_tokens ?? 0;
                const plainInput = usage.input_tokens + (usage.cache_read_input_tokens ?? 0);
                const actual = Math.ceil((plainInput + cacheWrite * runtime.cacheWritePriceMultiplier) * runtime.inputMicroUsdPerToken
                    + usage.output_tokens * runtime.outputMicroUsdPerToken);
                addAiCost(actual / runtime.inputMicroUsdPerToken);
                await this.settle(runtime, reservation, plainInput + cacheWrite, usage.output_tokens, actual);
            } else {
                safeError(`AI ${attempt.provider.name} answer carried no token usage; full reservation kept`);
                addAiCost(reserveMicroUsd / runtime.inputMicroUsdPerToken);
            }
            if (!ANSWER_STOP_REASONS.has(message?.stop_reason ?? '') || !Array.isArray(message.content)) {
                safeLog(`AI answer withheld: stop_reason ${message?.stop_reason} (${attempt.provider.name})`);
                throw new AIUnavailableError();
            }
            const text = message.content
                .filter((block): block is Anthropic.TextBlock => block.type === 'text')
                .map(block => block.text)
                .join('')
                .trim();
            if (!text) throw new AIUnavailableError();
            return { text, provider: attempt.provider.name, model: attempt.model };
        }
        throw new AIUnavailableError();
    }

    /** Settles a reservation to the actual cost; waits at most settleTimeoutMs. On failure the reservation stays. */
    private async settle(runtime: ProviderRuntime, reservation: Reservation, inputTokens: number, outputTokens: number, actual: number) {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), runtime.settleTimeoutMs); });
        try {
            const outcome = await Promise.race([this.deps.settleUsage(runtime, reservation, inputTokens, outputTokens, actual), timeout]);
            if (outcome === 'timeout') safeError('AI usage settlement still pending; reservation kept until it lands');
        } catch (error) {
            safeError('AI usage settlement failed; full reservation kept', error);
        } finally {
            clearTimeout(timer);
        }
    }

    private client(provider: ProviderSettings, apiKey: string, runtime: ProviderRuntime, region: string): MessagesClient {
        const cacheKey = `${provider.name}:${region}:${provider.baseURL}`;
        let client = this.clients.get(cacheKey);
        if (!client) {
            // maxRetries 0: every request must hold its own slot of the daily caps (retries are attempts in generate()).
            client = this.deps.createClient({ apiKey, baseURL: provider.baseURL, timeout: runtime.timeoutMs, maxRetries: 0 });
            this.clients.set(cacheKey, client);
        }
        return client;
    }
}

/** The provider every eval or smoke script must use: it spends only from the one-time build/eval ledger. */
export function createBuildEvalProvider(deps: ProviderDependencies = defaultProviderDependencies): AIProvider {
    return new AIProvider(deps, 'build-eval');
}

/** Media type of a base64 image from its leading bytes; undefined when it is not a supported format. */
export function imageMediaType(imageBase64: string): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | undefined {
    if (imageBase64.startsWith('/9j/')) return 'image/jpeg';
    if (imageBase64.startsWith('iVBORw0KGgo')) return 'image/png';
    if (imageBase64.startsWith('R0lGOD')) return 'image/gif';
    // RIFF....WEBP: the WEBP marker sits at bytes 8-11 (base64 characters 11-16 of the header).
    if (imageBase64.startsWith('UklGR') && Buffer.from(imageBase64.slice(0, 16), 'base64').subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    return undefined;
}

/** Thrown for an image the vision model cannot take (answered as a 400 by the caller, no model call made). */
export class UnsupportedImageError extends Error {
    constructor() {
        super('UNSUPPORTED_IMAGE_FORMAT');
        this.name = 'UnsupportedImageError';
    }
}
