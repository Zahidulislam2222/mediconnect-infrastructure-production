/**
 * Runs full assistant turns outside the service, for evaluations: the same code, prompts, guards and validation as in
 * production, with storage in memory, an injected retrieval result, no cache and no audit, event or metric writes.
 * Every model call goes through the provider that is passed in; pass createBuildEvalProvider() so that real calls spend
 * from the build ledger (AI_BUILD_EVAL_CAP_USD), or one built with in-memory ledger dependencies.
 */
import { AssistantSettings, getAssistantSettings } from '../../../shared/settings';
import { AICircuitBreaker } from '../utils/ai-circuit-breaker';
import { AIProvider } from '../utils/ai-provider';
import { ModelRouter } from '../utils/model-router';
import { AssistantStore, HistoryMessage, StoredTurn } from './assistant-store';
import { AssistantResult, runAssistantTurn } from './assistant-turn';

export interface EvaluationTurn {
    message: string;
    provider: AIProvider;
    region?: 'US' | 'EU';
    /** Earlier messages of the conversation, oldest first. */
    history?: HistoryMessage[];
    /** What the retrieval service returns; '' (the default) stands for "nothing found or unreachable". */
    retrieval?: string | ((question: string, mode: 'naive' | 'mix') => Promise<string> | string);
    /** Overrides of the configured assistant settings. */
    settings?: Partial<AssistantSettings>;
    store?: Partial<AssistantStore>;
}

export interface EvaluationResult extends AssistantResult {
    /** One entry per model call the turn made, in order. */
    modelCalls: { task: string; prompt: string; system?: string; answer?: string; provider?: string; model?: string; error?: string }[];
    saved: StoredTurn[];
}

export async function runAssistantEvaluationTurn(input: EvaluationTurn): Promise<EvaluationResult> {
    const modelCalls: EvaluationResult['modelCalls'] = [];
    const saved: StoredTurn[] = [];
    const router = new ModelRouter(new AICircuitBreaker(input.provider));
    const store: AssistantStore = {
        plan: async () => 'premium', usage: async () => undefined, claim: async () => 1, settle: async () => {},
        history: async () => input.history ?? [], saveTurn: async turn => { saved.push(turn); },
        ...input.store,
    };
    const result = await runAssistantTurn(
        { patientId: 'evaluation', region: input.region ?? 'US', message: input.message, ...(input.history?.length ? { sessionId: 'evaluation-session' } : {}) },
        {
            settings: () => ({ ...getAssistantSettings(), ...input.settings }),
            store: () => store,
            retrieve: async (question, mode) => typeof input.retrieval === 'function' ? input.retrieval(question, mode) : input.retrieval ?? '',
            models: { route: async (task, prompt, region, system) => {
                const call: EvaluationResult['modelCalls'][number] = { task, prompt, system };
                modelCalls.push(call);
                try {
                    const response = await router.route(task, prompt, region, system);
                    Object.assign(call, { answer: response.text, provider: response.provider, model: response.model });
                    return response;
                } catch (error: any) {
                    call.error = error?.name ?? 'Error';
                    throw error;
                }
            } },
            cache: { get: async () => null, set: async () => {} },
            audit: async () => {}, event: () => {}, metric: () => {},
        },
    );
    return { ...result, modelCalls, saved };
}
