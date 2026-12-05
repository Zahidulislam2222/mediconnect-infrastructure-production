/**
 * AI provider client (Phase 6, owner decision 2026-12-05; option A approved with caps).
 *
 * Every model call goes to Anthropic first and to OpenRouter second, through the official Anthropic SDK for both:
 * OpenRouter serves an Anthropic Messages-compatible endpoint at its configured base URL. No other provider is called.
 *
 * Cost and safety rules (memory/ai-cost-20261205/COST-ESTIMATE.md, memory/assistant-20261205/ACCEPTANCE.md):
 *   - Every HTTP request to a model is one attempt, and every attempt first takes a slot from ONE global daily counter
 *     under two cap conditions: billed calls (AI_DAILY_CALL_CAP) and recorded spend (AI_DAILY_COST_CAP_USD, from the
 *     token usage of finished calls at the configured prices). The SDK's own retries are switched off (maxRetries 0)
 *     so no request is sent without a slot; retries are attempts made here.
 *   - A timed-out request is never sent again (the abandoned request may still be billed); its worst case is charged
 *     to the spend counter.
 *   - Keys come from SSM SecureString parameters (cached by getSSMParameter); a missing key fails closed and is never
 *     replaced by another provider. Keys are never logged.
 *   - Only end_turn / stop_sequence answers are returned (text blocks only); refusal, max_tokens or any other stop is
 *     "unavailable", never shown as an answer.
 *   - Backup calls carry the configured OpenRouter provider routing (pinned upstream, no data collection).
 * Model IDs, effort, limits, prices, caps, URLs, key parameter names, timeouts and routing are settings (.env.example).
 */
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
    /** Extra attempts at the primary after a transient error, each with its own slot. */
    primaryRetries: number;
    dailyCallCap: number;
    dailyCostCapMicroUsd: number;
    inputMicroUsdPerToken: number;
    outputMicroUsdPerToken: number;
    usageTable: string;
    counterId: string;
    counterRegion: string;
    counterTtlSeconds: number;
}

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

export function loadProviderRuntime(): ProviderRuntime {
    const primaryRetries = Number(requiredEnv('AI_MAX_RETRIES'));
    if (!Number.isInteger(primaryRetries) || primaryRetries < 0 || primaryRetries > 2) throw new Error('Invalid configuration: AI_MAX_RETRIES');
    const toMicro = (usd: number) => Math.round(usd * 1_000_000);
    return {
        providers: [
            { name: 'Anthropic', baseURL: requiredEnv('AI_ANTHROPIC_BASE_URL'), keyParameter: requiredEnv('AI_ANTHROPIC_KEY_PARAMETER') },
            { name: 'OpenRouter', baseURL: requiredEnv('AI_OPENROUTER_BASE_URL'), keyParameter: requiredEnv('AI_OPENROUTER_KEY_PARAMETER'), routing: { provider: openRouterRouting() } },
        ],
        timeoutMs: requiredPositiveInteger('AI_REQUEST_TIMEOUT_MS'),
        primaryRetries,
        dailyCallCap: requiredPositiveInteger('AI_DAILY_CALL_CAP'),
        dailyCostCapMicroUsd: toMicro(requiredNonNegativeNumber('AI_DAILY_COST_CAP_USD')),
        // USD per million tokens equals micro-USD per token.
        inputMicroUsdPerToken: requiredNonNegativeNumber('AI_PRICE_INPUT_USD_PER_MTOK'),
        outputMicroUsdPerToken: requiredNonNegativeNumber('AI_PRICE_OUTPUT_USD_PER_MTOK'),
        usageTable: requiredEnv('TABLE_CHATBOT_USAGE'),
        counterId: requiredEnv('AI_USAGE_COUNTER_ID'),
        counterRegion: requiredEnv('AI_USAGE_COUNTER_REGION'),
        counterTtlSeconds: requiredPositiveInteger('AI_USAGE_COUNTER_TTL_DAYS') * 24 * 60 * 60,
    };
}

/** The part of the SDK client this module uses (lets tests pass a fake or an SDK client with a fake fetch). */
export interface MessagesClient {
    messages: { create(body: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface ProviderDependencies {
    loadKey(parameter: string, region: string): Promise<string | undefined>;
    createClient(options: { apiKey: string; baseURL: string; timeout: number; maxRetries: number }): MessagesClient;
    /** Takes one slot of the global daily caps; false when a cap is reached. */
    reserveCall(runtime: ProviderRuntime): Promise<boolean>;
    /** Adds tokens and their cost (micro-USD) to today's counter. */
    recordUsage(runtime: ProviderRuntime, inputTokens: number, outputTokens: number, costMicroUsd: number): Promise<void>;
}

const utcDate = () => new Date().toISOString().slice(0, 10);

export const defaultProviderDependencies: ProviderDependencies = {
    loadKey: (parameter, region) => getSSMParameter(parameter, region, true),
    createClient: options => new Anthropic(options),
    async reserveCall(runtime) {
        try {
            await getRegionalClient(runtime.counterRegion).send(new UpdateCommand({
                TableName: runtime.usageTable,
                Key: { patientId: runtime.counterId, date: utcDate() },
                UpdateExpression: 'SET #ttl = if_not_exists(#ttl, :ttl) ADD aiCalls :one',
                ConditionExpression: '(attribute_not_exists(aiCalls) OR aiCalls < :cap) AND (attribute_not_exists(aiCostMicroUsd) OR aiCostMicroUsd < :costCap)',
                ExpressionAttributeNames: { '#ttl': 'ttl' },
                ExpressionAttributeValues: {
                    ':one': 1, ':cap': runtime.dailyCallCap, ':costCap': runtime.dailyCostCapMicroUsd,
                    ':ttl': Math.floor(Date.now() / 1000) + runtime.counterTtlSeconds,
                },
            }));
            return true;
        } catch (error: any) {
            if (error?.name === 'ConditionalCheckFailedException') return false;
            throw error;
        }
    },
    async recordUsage(runtime, inputTokens, outputTokens, costMicroUsd) {
        await getRegionalClient(runtime.counterRegion).send(new UpdateCommand({
            TableName: runtime.usageTable,
            Key: { patientId: runtime.counterId, date: utcDate() },
            UpdateExpression: 'ADD aiInputTokens :in, aiOutputTokens :out, aiCostMicroUsd :cost',
            ExpressionAttributeValues: { ':in': inputTokens, ':out': outputTokens, ':cost': costMicroUsd },
        }));
    },
};

type NextStep = 'retry' | 'backup' | 'stop';

/**
 * What to do after a failed attempt. A timeout stops (the request may still be generating and billed). Transient
 * errors may be tried again; other API errors (for example 400 for an exhausted credit balance, 401/403 for a bad key,
 * 404 for an unknown model) skip to the other provider, where an invalid request is refused without charge.
 */
function nextStepAfter(error: unknown): NextStep {
    if (error instanceof Anthropic.APIConnectionTimeoutError) return 'stop';
    if (!(error instanceof Anthropic.APIError)) return 'stop';
    const status = error.status;
    if (status === undefined || status === 408 || status === 409 || status === 429 || status >= 500) return 'retry';
    return 'backup';
}

const describeError = (error: unknown) => error instanceof Anthropic.APIError
    ? `${error.constructor.name}${error.status ? ` ${error.status}` : ''}`
    : (error as any)?.name || 'Error';

export class AIProvider {
    private clients = new Map<string, MessagesClient>();

    constructor(private readonly deps: ProviderDependencies = defaultProviderDependencies) {}

    public async generate(content: MessageContent, region: string, config: ModelConfig, logs: string[] = []): Promise<AIResponse> {
        let runtime: ProviderRuntime;
        try {
            runtime = loadProviderRuntime();
        } catch (error) {
            safeError('AI provider settings are missing or invalid', error);
            throw new AIUnavailableError();
        }
        const [primary, backup] = runtime.providers;
        const attempts = [
            ...Array.from({ length: 1 + runtime.primaryRetries }, () => ({ provider: primary, model: config.primaryModel })),
            { provider: backup, model: config.backupModel },
        ];
        const backupIndex = attempts.length - 1;

        for (let index = 0; index < attempts.length; index++) {
            const attempt = attempts[index];
            const apiKey = await this.deps.loadKey(attempt.provider.keyParameter, region);
            if (!apiKey) {
                safeError(`AI key unavailable for ${attempt.provider.name}`);
                throw new AIUnavailableError();
            }
            let allowed: boolean;
            try {
                allowed = await this.deps.reserveCall(runtime);
            } catch (error) {
                safeError('AI call counter unavailable', error);
                throw new AIUnavailableError();
            }
            if (!allowed) {
                safeLog('AI daily call or spend cap reached; no model call made');
                throw new AIUnavailableError();
            }

            let message: Anthropic.Message;
            try {
                const body = {
                    model: attempt.model,
                    max_tokens: config.maxTokens,
                    output_config: { effort: config.effort },
                    messages: [{ role: 'user' as const, content }],
                    ...(attempt.provider.routing ?? {}),
                } as Anthropic.MessageCreateParamsNonStreaming;
                message = await this.client(attempt.provider, apiKey, runtime, region).messages.create(body);
            } catch (error) {
                logs.push(`${attempt.provider.name} failed: ${describeError(error)}`);
                const step = nextStepAfter(error);
                if (error instanceof Anthropic.APIConnectionTimeoutError) {
                    // Charge the worst case: the request may have run to max_tokens before the client gave up.
                    this.record(runtime, 0, config.maxTokens);
                }
                const next = step === 'retry' ? index + 1 : step === 'backup' && index < backupIndex ? backupIndex : attempts.length;
                if (next < attempts.length) {
                    safeError(`AI ${attempt.provider.name} attempt failed (${describeError(error)}); trying ${attempts[next].provider.name}`);
                    index = next - 1;
                    continue;
                }
                safeError(`AI provider ${attempt.provider.name} failed (${describeError(error)})`);
                throw new AIUnavailableError();
            }

            this.record(runtime, message.usage.input_tokens, message.usage.output_tokens);
            if (!ANSWER_STOP_REASONS.has(message.stop_reason ?? '')) {
                safeLog(`AI answer withheld: stop_reason ${message.stop_reason} (${attempt.provider.name})`);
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

    private record(runtime: ProviderRuntime, inputTokens: number, outputTokens: number) {
        const cost = Math.ceil(inputTokens * runtime.inputMicroUsdPerToken + outputTokens * runtime.outputMicroUsdPerToken);
        this.deps.recordUsage(runtime, inputTokens, outputTokens, cost)
            .catch(error => safeError('AI usage record failed', error));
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
