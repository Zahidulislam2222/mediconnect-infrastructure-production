import { safeError } from '../../../shared/logger';
import { requiredPositiveInteger } from '../../../shared/settings';
import { scrubPII } from "./fhir-mapper";
import { AIUnavailableError } from './clinical-assessment';
import { AIProvider, AIResponse, ModelConfig, ModelTask, UnsupportedImageError, imageMediaType, loadModelConfig } from './ai-provider';

export type { AIResponse, ModelConfig } from './ai-provider';

/**
 * Entry points used by the controllers. Failover order and cost controls live in AIProvider: Anthropic first,
 * OpenRouter second, a global daily call cap, fail closed (Phase 6, 2026-12-05; Bedrock, Vertex and Azure removed).
 * Prompts and answers pass scrubPII on the way in and out.
 */
export class AICircuitBreaker {
    constructor(private readonly provider: AIProvider = new AIProvider()) {}

    /** Text generation with the GENERATION model settings. `system` is the service's own fixed text. */
    public async generateResponse(prompt: string, logs: string[], region: string, system?: string): Promise<AIResponse> {
        return this.generateWithConfig(prompt, logs, region, taskConfig('GENERATION'), system);
    }

    /** Image analysis with the VISION model settings. Unsupported image formats are refused before any call. */
    public async generateVisionResponse(prompt: string, imageBase64: string, region: string, system?: string): Promise<AIResponse> {
        const data = imageBase64.replace(/^data:image\/[a-z+.-]+;base64,/i, '');
        const mediaType = imageMediaType(data);
        if (!mediaType) throw new UnsupportedImageError();
        const response = await this.provider.generate([
            { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
            { type: 'text', text: scrubPII(prompt) },
        ], region, taskConfig('VISION'), [], system);
        return { ...response, text: scrubPII(response.text) };
    }

    /** Text generation with per-task model settings (used by the model router). `system` is the service's own fixed text. */
    public async generateWithConfig(prompt: string, logs: string[], region: string, config: ModelConfig, system?: string): Promise<AIResponse> {
        // Refused rather than cut: a shortened prompt would silently lose the person's question or the answer to check.
        if (prompt.length > requiredPositiveInteger('AI_PROMPT_MAX_LENGTH')) throw new AIUnavailableError();
        const response = await this.provider.generate(scrubPII(prompt, null), region, config, logs, system);
        return { ...response, text: scrubPII(response.text) };
    }
}

/** Model settings are read on use: with none configured the service still starts and AI calls fail closed. */
export function taskConfig(task: ModelTask): ModelConfig {
    try {
        return loadModelConfig(task);
    } catch (error) {
        safeError(`AI model settings for ${task} are missing or invalid`, error);
        throw new AIUnavailableError();
    }
}
