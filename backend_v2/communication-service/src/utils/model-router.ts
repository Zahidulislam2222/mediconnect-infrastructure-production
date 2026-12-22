/**
 * Model Router — Dynamic model selection per task type
 *
 * Wraps AICircuitBreaker to route prompts to the cheapest appropriate model
 * based on task type. All model IDs and token limits come from validated configuration.
 *
 * Task types:
 *   generation  — Main chatbot response (can be slightly more expensive)
 *   validation  — Auditor + Strategist checks (cheapest possible)
 *   planning    — Query decomposition (cheap)
 *   evaluation  — Offline LLM judge (cheap, runs infrequently)
 *
 * Compliance:
 *   HIPAA: All inputs and answers scrubbed via scrubPII() in the circuit breaker
 *   Providers: Anthropic first, OpenRouter second, global daily call cap (ai-provider.ts)
 */

import { AICircuitBreaker, ModelConfig, AIResponse, taskConfig } from './ai-circuit-breaker';
import { safeLog, safeError } from '../../../shared/logger';

// ─── Types ─────────────────────────────────────────────────────────────

export type TaskType = 'generation' | 'validation' | 'planning' | 'evaluation';

export interface ModelRouterResponse extends AIResponse {
    taskType: TaskType;
    latencyMs: number;
}

interface TaskModelConfig {
    generation: ModelConfig;
    validation: ModelConfig;
    planning: ModelConfig;
    evaluation: ModelConfig;
}

// ─── Config Loader ─────────────────────────────────────────────────────

/** MODEL_<TASK>_PRIMARY / _BACKUP / _MAX_TOKENS / _EFFORT per task; a missing setting fails closed (AIUnavailableError). */
function loadTaskConfig(): TaskModelConfig {
    return {
        generation: taskConfig('GENERATION'),
        validation: taskConfig('VALIDATION'),
        planning: taskConfig('PLANNING'),
        evaluation: taskConfig('EVALUATION'),
    };
}

// ─── Model Router ──────────────────────────────────────────────────────

export class ModelRouter {
    private circuitBreaker: AICircuitBreaker;
    private config: TaskModelConfig | null = null;

    /** Evaluations pass a breaker around createBuildEvalProvider(), so their spend stays on the build ledger. */
    constructor(circuitBreaker: AICircuitBreaker = new AICircuitBreaker()) {
        this.circuitBreaker = circuitBreaker;
    }

    /** Model settings load on first use: with no model configured the service still starts and every AI call fails
     * closed (AIUnavailableError) through the callers' existing fallbacks instead of failing at startup. */
    private taskConfig(): TaskModelConfig {
        if (!this.config) this.config = loadTaskConfig();
        return this.config;
    }

    /**
     * Route a prompt to the appropriate model based on task type.
     * Uses the circuit breaker's failover chain with task-specific model config.
     */
    public async route(
        taskType: TaskType,
        prompt: string,
        region: string,
        system?: string,
    ): Promise<ModelRouterResponse> {
        const startTime = Date.now();
        const modelConfig = this.taskConfig()[taskType];

        if (!modelConfig) {
            safeError(`ModelRouter: Unknown task type "${taskType}", falling back to generation`);
            return this.route('generation', prompt, region, system);
        }

        const logs: string[] = [];
        const response = await this.circuitBreaker.generateWithConfig(prompt, logs, region, modelConfig, system);
        const latencyMs = Date.now() - startTime;

        if (logs.length > 0) {
            safeLog(`ModelRouter [${taskType}]: failover chain used — ${logs.join(', ')}`);
        }

        return {
            ...response,
            taskType,
            latencyMs,
        };
    }

    /** Get current config for debugging/metrics. */
    public getConfig(): TaskModelConfig {
        return this.taskConfig();
    }

    /** Reload config from env vars (useful if env changes at runtime). */
    public reloadConfig(): void {
        this.config = null;
        this.taskConfig();
    }
}

// ─── Singleton ─────────────────────────────────────────────────────────

export const modelRouter = new ModelRouter();
