/**
 * AI provider client (Phase 6, owner decision 2026-12-05; option A approved with a cap).
 *
 * Every model call goes to Anthropic first and to OpenRouter second, through the official Anthropic SDK for both:
 * OpenRouter serves an Anthropic Messages-compatible endpoint at its configured base URL. No other provider is called.
 *
 * Cost and safety rules (memory/ai-cost-20261205/COST-ESTIMATE.md, memory/assistant-20261205/ACCEPTANCE.md):
 *   - One global daily call counter, incremented atomically under a cap condition BEFORE every billed call
 *     (primary and backup each count). At the cap no call is made and callers get AIUnavailableError.
 *   - Keys come from SSM SecureString parameters (cached by getSSMParameter); a missing key fails closed and is
 *     never replaced by another provider. Keys are never logged.
 *   - Only text blocks are returned. A refusal or a max_tokens cut-off is "unavailable", never shown as an answer.
 *   - The backup is tried only for transport, authentication, rate-limit and server errors; SDK retries are bounded
 *     by AI_MAX_RETRIES so retries do not multiply with the fallback.
 * Model IDs, effort, limits, URLs, key parameter names, timeouts and the cap are settings (.env.example).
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

/** Reads MODEL_<TASK>_PRIMARY / _BACKUP / _MAX_TOKENS / _EFFORT. Throws on a missing or invalid setting. */
export function loadModelConfig(task: ModelTask): ModelConfig {
    const effort = requiredEnv(`MODEL_${task}_EFFORT`);
    if (!(EFFORT_LEVELS as readonly string[]).includes(effort)) {
        throw new Error(`Invalid configuration: MODEL_${task}_EFFORT`);
    }
    return {
        primaryModel: requiredEnv(`MODEL_${task}_PRIMARY`),
        backupModel: requiredEnv(`MODEL_${task}_BACKUP`),
        maxTokens: requiredPositiveInteger(`MODEL_${task}_MAX_TOKENS`),
        effort: effort as Effort,
    };
}

interface ProviderSettings {
    name: string;
    baseURL: string;
    keyParameter: string;
}

export interface ProviderRuntime {
    providers: [ProviderSettings, ProviderSettings];
    timeoutMs: number;
    maxRetries: number;
    dailyCallCap: number;
    usageTable: string;
    counterId: string;
    counterRegion: string;
}

export function loadProviderRuntime(): ProviderRuntime {
    const maxRetries = Number(requiredEnv('AI_MAX_RETRIES'));
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) throw new Error('Invalid configuration: AI_MAX_RETRIES');
    return {
        providers: [
            { name: 'Anthropic', baseURL: requiredEnv('AI_ANTHROPIC_BASE_URL'), keyParameter: requiredEnv('AI_ANTHROPIC_KEY_PARAMETER') },
            { name: 'OpenRouter', baseURL: requiredEnv('AI_OPENROUTER_BASE_URL'), keyParameter: requiredEnv('AI_OPENROUTER_KEY_PARAMETER') },
        ],
        timeoutMs: requiredPositiveInteger('AI_REQUEST_TIMEOUT_MS'),
        maxRetries,
        dailyCallCap: requiredPositiveInteger('AI_DAILY_CALL_CAP'),
        usageTable: requiredEnv('TABLE_CHATBOT_USAGE'),
        counterId: requiredEnv('AI_USAGE_COUNTER_ID'),
        counterRegion: requiredEnv('AI_USAGE_COUNTER_REGION'),
    };
}

/** The part of the SDK client this module uses (lets tests pass a fake client). */
export interface MessagesClient {
    messages: { create(body: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface ProviderDependencies {
    loadKey(parameter: string, region: string): Promise<string | undefined>;
    createClient(options: { apiKey: string; baseURL: string; timeout: number; maxRetries: number }): MessagesClient;
    /** Counts one billed call against the global daily cap; false when the cap is reached. */
    reserveCall(runtime: ProviderRuntime): Promise<boolean>;
    recordTokens(runtime: ProviderRuntime, inputTokens: number, outputTokens: number): Promise<void>;
}

const utcDate = () => new Date().toISOString().slice(0, 10);
const COUNTER_TTL_SECONDS = 400 * 24 * 60 * 60;

export const defaultProviderDependencies: ProviderDependencies = {
    loadKey: (parameter, region) => getSSMParameter(parameter, region, true),
    createClient: options => new Anthropic(options),
    async reserveCall(runtime) {
        try {
            await getRegionalClient(runtime.counterRegion).send(new UpdateCommand({
                TableName: runtime.usageTable,
                Key: { patientId: runtime.counterId, date: utcDate() },
                UpdateExpression: 'SET #ttl = if_not_exists(#ttl, :ttl) ADD aiCalls :one',
                ConditionExpression: 'attribute_not_exists(aiCalls) OR aiCalls < :cap',
                ExpressionAttributeNames: { '#ttl': 'ttl' },
                ExpressionAttributeValues: { ':one': 1, ':cap': runtime.dailyCallCap, ':ttl': Math.floor(Date.now() / 1000) + COUNTER_TTL_SECONDS },
            }));
            return true;
        } catch (error: any) {
            if (error?.name === 'ConditionalCheckFailedException') return false;
            throw error;
        }
    },
    async recordTokens(runtime, inputTokens, outputTokens) {
        await getRegionalClient(runtime.counterRegion).send(new UpdateCommand({
            TableName: runtime.usageTable,
            Key: { patientId: runtime.counterId, date: utcDate() },
            UpdateExpression: 'ADD aiInputTokens :in, aiOutputTokens :out',
            ExpressionAttributeValues: { ':in': inputTokens, ':out': outputTokens },
        }));
    },
};

/** Transport, authentication, rate-limit and server errors may succeed at the other provider; request errors will not. */
function shouldTryBackup(error: unknown): boolean {
    if (!(error instanceof Anthropic.APIError)) return false;
    const status = error.status;
    return status === undefined || status >= 500 || [401, 403, 408, 429].includes(status);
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
        const attempts = [
            { provider: runtime.providers[0], model: config.primaryModel },
            { provider: runtime.providers[1], model: config.backupModel },
        ];

        for (const [index, attempt] of attempts.entries()) {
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
                safeLog('AI daily call cap reached; no model call made');
                throw new AIUnavailableError();
            }

            let message: Anthropic.Message;
            try {
                message = await this.client(attempt.provider, apiKey, runtime, region).messages.create({
                    model: attempt.model,
                    max_tokens: config.maxTokens,
                    output_config: { effort: config.effort },
                    messages: [{ role: 'user', content }],
                });
            } catch (error) {
                logs.push(`${attempt.provider.name} failed: ${describeError(error)}`);
                if (index === 0 && shouldTryBackup(error)) {
                    safeError(`AI primary provider failed (${describeError(error)}); trying the backup`);
                    continue;
                }
                safeError(`AI provider ${attempt.provider.name} failed (${describeError(error)})`);
                throw new AIUnavailableError();
            }

            this.deps.recordTokens(runtime, message.usage.input_tokens, message.usage.output_tokens)
                .catch(error => safeError('AI token usage record failed', error));
            if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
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

    private client(provider: ProviderSettings, apiKey: string, runtime: ProviderRuntime, region: string): MessagesClient {
        const cacheKey = `${provider.name}:${region}:${provider.baseURL}`;
        let client = this.clients.get(cacheKey);
        if (!client) {
            client = this.deps.createClient({ apiKey, baseURL: provider.baseURL, timeout: runtime.timeoutMs, maxRetries: runtime.maxRetries });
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
    if (imageBase64.startsWith('UklGR')) return 'image/webp';
    return undefined;
}
