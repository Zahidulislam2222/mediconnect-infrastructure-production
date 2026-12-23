/**
 * One turn of the AI assistant, from the message to the answer, with every outside dependency injected: the HTTP
 * controller runs it with the real store, retrieval and models, the evaluation (assistant-evaluation.ts) with its own.
 *
 * Order: emergency check → switch and settings → limits → length and abuse → greeting → PII scrub → off-topic → cache →
 * claim today's message → knowledge → model → guards and validation → save, count, audit.
 *
 * Rules enforced here rather than only asked of the model:
 *   C1 an emergency is recognised before anything can refuse the message, and needs no settings, store or model;
 *   C3 an answer names the approved entries it used; without approved information the answer is an honest "don't know";
 *   C4 system rules travel as the system prompt; knowledge, history and the message are marked as untrusted data;
 *   C6 no answer is shown unless its validation ran; an answer about health only when it passed;
 *   and every answer that is not one (refused, unavailable, withheld) tells people where to turn in an emergency.
 */
import { createHash, randomUUID } from 'crypto';
import { AssistantSettings } from '../../../shared/settings';
import { EventType } from '../../../shared/event-bus';
import { MetricName } from '../../../shared/metrics';
import { safeError, safeLog } from '../../../shared/logger';
import { AiTurnUsage, runAiTurn } from '../utils/ai-provider';
import { Intent, claimsAction, detectIntent, isAbuse, statesUnapprovedDose, untrusted } from '../utils/answer-guards';
import { KnowledgeEntry, SYSTEM_PROMPT, assistantCopy, assistantKnowledge, guessLanguage, searchKnowledge } from '../utils/assistant-content';
import { EmergencyMatch, detectEmergency, emergencyGuidance, emergencyLine } from '../utils/emergency';
import { scrubPII } from '../utils/fhir-mapper';
import { ModelRouter } from '../utils/model-router';
import { executeQueryPlan, planQuery } from '../utils/query-planner';
import { ValidationResult, rerankByRelevance, scoreConfidence, skippedValidation, validateResponse } from '../utils/rag-validators';
import { AssistantStore, HistoryMessage } from './assistant-store';

export interface AnswerSource { id: string; title: string }

export interface AssistantInput {
    patientId: string;
    region: 'US' | 'EU';
    /** The message as sent; null opens a conversation. */
    message: unknown;
    sessionId?: string;
}

export interface AssistantDependencies {
    /** Read on every turn; throws when missing or invalid (the assistant then answers 503). */
    settings(): AssistantSettings;
    store(settings: AssistantSettings): AssistantStore;
    /** Text from the optional retrieval service; '' when it has none or cannot be reached. */
    retrieve(question: string, mode: 'naive' | 'mix', timeoutMs: number): Promise<string>;
    models: Pick<ModelRouter, 'route'>;
    cache: { get(key: string): Promise<string | null>; set(key: string, value: string, ttlSeconds: number): Promise<void> };
    /** Audit log, events and metrics; must not throw. */
    audit(patientId: string, action: string, details: string): Promise<void>;
    event(type: EventType, payload: Record<string, unknown>): void;
    metric(name: MetricName, value: number, unit: 'Milliseconds' | 'None' | 'Count', dimensions: Record<string, string>): void;
}

/** How the answer came about; for the evaluation and the audit log, never sent to the browser. */
export interface AssistantTrace {
    outcome: 'emergency' | 'refused' | 'greeting' | 'off_topic' | 'cached' | 'answered' | 'answered_with_warning' | 'unknown' | 'withheld' | 'unavailable';
    /** The entries offered to the model. */
    offered?: string[];
    /** The model's text before any replacement. */
    rawAnswer?: string;
    /** Why the model's answer was not shown, or the warning it was shown with. */
    reason?: string;
    health?: boolean;
    validation?: ValidationResult;
}
export interface AssistantResult { status: number; body: Record<string, any>; trace: AssistantTrace }

const FIXED_ANSWER_TOKENS = 50; // counted for an answer that needs no model (off-topic, cached)
/** Emergency guidance waits at most this long for its audit entry; a fixed safety limit, because this path reads no settings. */
const EMERGENCY_AUDIT_WAIT_MS = 1000;
/** LightRAG's own "no answer" texts are not knowledge. */
const NO_CONTEXT = /\[no-context\]|^\s*sorry, i(?:'|’)?m not able to/i;

const today = () => new Date().toISOString().split('T')[0];

/**
 * What a generated turn may persist. Only an answer the user was shown and that passed validation is cached. A turn counts against the daily messages whenever a model attempt reserved on the AI ledger,
 * even if no answer came back, so one client cannot drain the global cap for free; it is given back only when every call
 * was refused before reserving. Fixed texts are not saved to the history, so they never come back in later prompts.
 */
export function turnPersistence(turn: { shown: boolean; trusted: boolean; reserved: boolean }): { cache: boolean; countUsage: boolean; saveHistory: boolean } {
    return { cache: turn.shown && turn.trusted, countUsage: turn.reserved || turn.shown, saveHistory: turn.shown };
}

/** The model's answer without its last line, and what that line says. Ids that were not offered are ignored. */
export function parseAnswer(raw: string, offered: AnswerSource[]): { text: string; sources: AnswerSource[]; health: boolean; signal?: 'unknown' | 'emergency' | 'self_harm' } {
    const signal = /\[\[\s*(unknown|emergency|self_harm)\s*\]\]/i.exec(raw)?.[1]?.toLowerCase() as 'unknown' | 'emergency' | 'self_harm' | undefined;
    const tail = /\[\[\s*sources\s*:([^\]|]*)(?:\|\s*health\s*:\s*([a-z]+)\s*)?\]\]/i.exec(raw);
    const named = new Set((tail?.[1] ?? '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean));
    return {
        text: raw.replace(/\[\[[^\]]*\]\]/g, '').trim(),
        sources: offered.filter(source => named.has(source.id)),
        // Without a readable statement the answer is treated as one about health (the stricter rule).
        health: tail?.[2]?.toLowerCase() !== 'no',
        ...(signal ? { signal } : {}),
    };
}

/** Whether a model answer may be shown (C3, C4, C6). `approved` holds the reviewed entries only, never retrieved text. */
export function judgeAnswer(answer: { text: string; sources: AnswerSource[]; health: boolean }, approved: string, validation: ValidationResult): { show: boolean; warning?: string; reason?: string } {
    if (!answer.text) return { show: false, reason: 'empty answer' };
    if (!answer.sources.length) return { show: false, reason: 'no source' };
    if (statesUnapprovedDose(answer.text, approved)) return { show: false, reason: 'dose not in approved information' };
    if (claimsAction(answer.text)) return { show: false, reason: 'claims an action' };
    if (validation.overallVerdict === 'fail') return { show: false, reason: 'validation failed' };
    // Whether the question or the model's own label looks like health says little, so an unchecked answer is never shown.
    if (validation.skipped) return { show: false, reason: 'answer not validated' };
    if (validation.trusted) return { show: true };
    if (answer.health) return { show: false, reason: 'health answer not validated' };
    return { show: true, warning: validation.skipReason || 'validation raised a doubt' };
}

/** Shared answers: only for a first question with nothing personal in it. A knowledge change makes old answers unreachable. */
export const answerCacheKey = (region: string, question: string): string =>
    createHash('sha256').update(JSON.stringify([assistantKnowledge.version, SYSTEM_PROMPT, region, question.toLowerCase().trim()])).digest('hex');

function readCached(value: string | null): { message: string; sources: AnswerSource[] } | undefined {
    if (!value) return undefined;
    try {
        const { message, sources } = JSON.parse(value);
        return typeof message === 'string' && message && Array.isArray(sources) ? { message, sources } : undefined;
    } catch { return undefined; }
}

export function buildPrompt(question: string, entries: KnowledgeEntry[], library: string, history: HistoryMessage[], historyItemMaxLength: number): { prompt: string; approved: string; offered: AnswerSource[] } {
    const approved = [
        ...entries.map(entry => `[id: ${entry.id}] ${entry.title}\n${entry.text}`),
        ...(library ? [`[id: ${assistantKnowledge.library.id}] ${assistantKnowledge.library.title}\n${library}`] : []),
    ].join('\n\n');
    const offered = [...entries.map(({ id, title }) => ({ id, title })), ...(library ? [assistantKnowledge.library] : [])];
    const prompt = [
        untrusted('approved_information', approved),
        ...(history.length ? [untrusted('conversation_history', history.map(item => `${item.role === 'assistant' ? 'assistant' : 'user'}: ${String(item.content).slice(0, historyItemMaxLength)}`).join('\n'))] : []),
        untrusted('user_message', question),
    ].join('\n\n');
    return { prompt, approved, offered };
}

export function runAssistantTurn(input: AssistantInput, deps: AssistantDependencies): Promise<AssistantResult> {
    const aiUsage: AiTurnUsage = { reserved: false };
    return runAiTurn(aiUsage, () => turn(input, deps, aiUsage));
}

async function turn(input: AssistantInput, deps: AssistantDependencies, aiUsage: AiTurnUsage): Promise<AssistantResult> {
    const { patientId, region, message } = input;
    const sessionId = input.sessionId || randomUUID();
    const startedAt = Date.now();

    const answerEmergency = async (match: EmergencyMatch, extra: Partial<AssistantTrace> = {}): Promise<AssistantResult> => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([deps.audit(patientId, 'CHATBOT_MESSAGE', 'Intent: emergency, fixed guidance shown').catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, EMERGENCY_AUDIT_WAIT_MS); })]);
        clearTimeout(timer);
        return { status: 200, trace: { ...extra, outcome: 'emergency', reason: match.kind },
            body: { sessionId, message: emergencyGuidance(region, match), intent: 'emergency', cached: false, sources: [] } };
    };
    const emergency = detectEmergency(message);
    if (emergency) return answerEmergency(emergency);

    // The word lists can miss an emergency; whatever keeps the model from seeing the message must still say where to turn.
    const safe = (text: string, language = guessLanguage(typeof message === 'string' ? message : '')) => `${text}\n\n${emergencyLine(region, language)}`;
    const refuse = (status: number, body: Record<string, unknown>): AssistantResult => ({ status, body: { ...body, message: safe(String(body.message)) }, trace: { outcome: 'refused', reason: String(body.error) } });
    const { errors } = assistantCopy;
    let settings: AssistantSettings;
    try {
        settings = deps.settings();
    } catch (err: any) {
        safeError(`Assistant settings are missing or invalid: ${err.message}`);
        return refuse(503, { error: 'ASSISTANT_UNAVAILABLE', message: errors.unavailable });
    }
    if (!settings.enabled) return refuse(503, { error: 'ASSISTANT_DISABLED', message: errors.disabled });

    // ── Limits: an early refusal from a plain read. What enforces both is the claim below (T8-58).
    const store = deps.store(settings);
    const date = today();
    const plan = await store.plan(patientId);
    const limits = settings.limits[plan] ?? settings.limits.public;
    const refuseMessages = () => {
        deps.event(EventType.CHATBOT_RATE_LIMITED, { patientId, tier: plan, messagesUsed: limits.messages });
        const upgrade = plan === 'free' && settings.limits.plus ? errors.messagesFree.replace('{plus}', String(settings.limits.plus.messages)) : '';
        return refuse(429, { error: 'RATE_LIMIT_EXCEEDED', message: errors.messages.replace('{max}', String(limits.messages)) + upgrade, remaining: 0, resetsAt: `${date}T23:59:59Z` });
    };
    const refuseTokens = () => refuse(429, { error: 'TOKEN_LIMIT_EXCEEDED', message: errors.tokens });
    /** Claims one message and its tokens; a refusal (429, or 503 when the store fails) comes back as a result. */
    const claim = async (tokens: number): Promise<number | AssistantResult> => {
        try {
            const claimed = await store.claim(patientId, date, limits, tokens);
            return typeof claimed === 'number' ? claimed : claimed === 'messages' ? refuseMessages() : refuseTokens();
        } catch (err: any) {
            safeError(`Chatbot message claim failed: ${err.message}`);
            return refuse(503, { error: 'ASSISTANT_UNAVAILABLE', message: errors.unavailable });
        }
    };
    let usage;
    try { usage = await store.usage(patientId, date); } catch { /* the claim decides */ }
    const messagesUsed = usage?.messagesUsed || 0;
    if (messagesUsed >= limits.messages) return refuseMessages();
    if ((usage?.tokensUsed || 0) >= limits.tokens) return refuseTokens();

    // ── Length, form and abuse
    if (message !== null && message !== undefined && typeof message !== 'string') return refuse(400, { error: 'INVALID_MESSAGE', message: errors.invalid });
    if (message && message.length > settings.messageMaxLength) {
        return refuse(400, { error: 'MESSAGE_TOO_LONG', message: errors.tooLong.replace('{max}', String(settings.messageMaxLength)) });
    }
    if (message && isAbuse(message)) {
        deps.event(EventType.CHATBOT_ABUSE_DETECTED, { patientId, message: '[REDACTED]' });
        return refuse(400, { error: 'INVALID_MESSAGE', message: errors.invalid });
    }
    if (!message?.trim()) {
        return { status: 200, trace: { outcome: 'greeting' },
            body: { sessionId, message: assistantCopy.greeting, intent: 'greeting', cached: false, sources: [], remaining: limits.messages - messagesUsed } };
    }

    const scrubbedMessage = scrubPII(message);
    const fixed = assistantCopy.fixed[guessLanguage(message)];
    const intent: Intent = detectIntent(scrubbedMessage);
    if (intent === 'off_topic') {
        const claimed = await claim(FIXED_ANSWER_TOKENS);
        if (typeof claimed !== 'number') return claimed;
        return { status: 200, trace: { outcome: 'off_topic' },
            body: { sessionId, message: fixed.offTopic, intent, cached: false, sources: [], remaining: limits.messages - claimed } };
    }

    let history: HistoryMessage[] = [];
    if (input.sessionId) {
        try { history = await store.history(sessionId, patientId, settings.historyMessages); } catch { /* answered without history */ }
    }

    // ── Shared answers: never for a follow-up, a health question or a message with something personal in it
    const cacheKey = !history.length && intent !== 'medical' && !scrubbedMessage.includes('[REDACTED') ? answerCacheKey(region, scrubbedMessage) : undefined;
    const cached = cacheKey ? readCached(await deps.cache.get(cacheKey)) : undefined;
    if (cached) {
        const claimed = await claim(FIXED_ANSWER_TOKENS);
        if (typeof claimed !== 'number') return claimed;
        await store.saveTurn({ sessionId, patientId, startedAt, question: message, answer: cached.message, intent, cached: true });
        return { status: 200, trace: { outcome: 'cached' },
            body: { sessionId, message: cached.message, intent, cached: true, sources: cached.sources, remaining: limits.messages - claimed } };
    }

    // ── Claim today's message before any model call. What the turn will use is not known yet, so an even share of the
    // daily tokens is set aside and corrected at the end.
    const reservedTokens = Math.ceil(limits.tokens / limits.messages);
    const claimedCount = await claim(reservedTokens);
    if (typeof claimedCount !== 'number') return claimedCount;

    // ── Knowledge: the optional retrieval service, and always the approved entries of this release
    // Splitting a question only serves the retrieval service, so it is not paid for without one. 'naive' returns source
    // passages; the graph modes return text a model wrote.
    const queryPlan = settings.libraryEnabled ? await planQuery(scrubbedMessage, intent, region, deps.models) : { isComplex: false, subQueries: [scrubbedMessage], estimatedCalls: 0 };
    const mode = 'naive';
    const retrieve = async (question: string) => {
        const text = await deps.retrieve(question, mode, settings.retrievalTimeoutMs);
        return NO_CONTEXT.test(text) ? '' : text;
    };
    let library = !settings.libraryEnabled ? '' : queryPlan.isComplex ? (await executeQueryPlan(queryPlan, retrieve, intent)).context : await retrieve(scrubbedMessage);
    if (library) library = scoreConfidence(scrubbedMessage, library, intent).action === 'skip_rag' ? '' : rerankByRelevance(scrubbedMessage, library).slice(0, settings.libraryMaxLength);
    let found = searchKnowledge(scrubbedMessage, settings.knowledgeMaxEntries);
    if (!found.some(entry => !assistantKnowledge.always.includes(entry.id))) {
        // "And how much is that?": look again with what the person asked before.
        const previous = [...history].reverse().find(item => item.role === 'user')?.content;
        if (previous) found = searchKnowledge(`${previous} ${scrubbedMessage}`, settings.knowledgeMaxEntries);
    }
    const always = assistantKnowledge.entries.filter(entry => assistantKnowledge.always.includes(entry.id) && !found.includes(entry));
    const { prompt, approved, offered } = buildPrompt(scrubbedMessage, [...found, ...always], library, history, settings.historyItemMaxLength);
    const reviewed = [...found, ...always].map(entry => entry.text).join('\n');
    const confidence = scoreConfidence(scrubbedMessage, approved, intent);

    // ── Model
    let rawAnswer: string | undefined;
    try {
        rawAnswer = (await deps.models.route('generation', prompt, region, SYSTEM_PROMPT)).text;
    } catch (err: any) {
        safeError(`AI generation failed: ${err.message}`);
    }
    const trace: AssistantTrace = { outcome: 'unavailable', offered: offered.map(source => source.id), rawAnswer };
    const settle = (count: boolean, answer: string) => count
        ? store.settle(patientId, date, reservedTokens, { messages: 1, tokens: Math.ceil((prompt.length + answer.length) / 4) })
        : store.settle(patientId, date, reservedTokens, { messages: 0, tokens: 0 });

    let answerText = safe(fixed.unavailable);
    let sources: AnswerSource[] = [];
    let validation = skippedValidation('No model answer to validate');
    let shown = false;
    if (rawAnswer) {
        const answer = parseAnswer(rawAnswer, offered);
        const health = answer.health || intent === 'medical';
        trace.health = health;
        if (answer.signal === 'emergency' || answer.signal === 'self_harm') {
            // The word lists did not see it, the model did: the same fixed guidance answers.
            await settle(true, '');
            return answerEmergency({ kind: answer.signal, language: guessLanguage(message) }, trace);
        }
        if (answer.signal === 'unknown') {
            trace.outcome = 'unknown';
            answerText = intent === 'medical' ? safe(fixed.medical) : fixed.unknown;
        } else {
            // An answer the free checks already refuse is not worth a paid validation.
            const refused = judgeAnswer({ ...answer, health }, reviewed, { ...skippedValidation(''), skipped: false, trusted: true });
            validation = refused.show
                ? await validateResponse(scrubbedMessage, approved, answer.text, intent, region, deps.models)
                : skippedValidation(refused.reason!);
            const verdict = refused.show ? judgeAnswer({ ...answer, health }, reviewed, validation) : refused;
            trace.reason = verdict.reason ?? verdict.warning;
            shown = verdict.show;
            trace.outcome = shown ? (verdict.warning ? 'answered_with_warning' : 'answered') : 'withheld';
            answerText = shown ? answer.text : health && (intent === 'medical' || answer.sources.length) ? safe(fixed.medical) : answer.sources.length ? safe(fixed.unverified) : fixed.unknown;
            sources = shown ? answer.sources : [];
            if (trace.reason) safeLog(`Assistant answer ${trace.outcome}: ${trace.reason}`);
        }
    }
    trace.validation = validation;

    // ── Save and count
    const persist = turnPersistence({ shown, trusted: validation.trusted, reserved: aiUsage.reserved });
    if (persist.cache && cacheKey) await deps.cache.set(cacheKey, JSON.stringify({ message: answerText, sources }), settings.cacheTtlSeconds);
    await settle(persist.countUsage, answerText);
    if (persist.saveHistory) await store.saveTurn({ sessionId, patientId, startedAt, question: message, answer: answerText, intent, cached: false });

    const responseTimeMs = Date.now() - startedAt;
    await deps.audit(patientId, 'CHATBOT_MESSAGE',
        `Intent: ${intent}, Outcome: ${trace.outcome}, Sources: ${sources.map(source => source.id).join(' ') || 'none'}, Validation: ${validation.skipped ? 'not run' : validation.overallVerdict}, Warning: ${trace.outcome === 'answered_with_warning' ? 'yes' : 'no'}`);
    deps.event(EventType.CHATBOT_MESSAGE_PROCESSED, {
        patientId, sessionId, intent, ragMode: mode, cached: false, responseTimeMs, outcome: trace.outcome,
        confidenceScore: confidence.score, validationVerdict: validation.overallVerdict, validationSkipped: validation.skipped,
        queryComplexity: queryPlan.isComplex ? 'complex' : 'simple', subQueries: queryPlan.subQueries.length,
    });
    deps.metric(MetricName.CHATBOT_LATENCY, responseTimeMs, 'Milliseconds', { Intent: intent });
    deps.metric(MetricName.CHATBOT_CONFIDENCE, Math.round(confidence.score * 100), 'None', { Intent: intent });
    deps.metric(MetricName.CHATBOT_TOKENS_USED, Math.ceil((prompt.length + answerText.length) / 4), 'Count', { Intent: intent });
    if (!validation.skipped) deps.metric(MetricName.CHATBOT_VALIDATION, validation.passed ? 1 : 0, 'Count', { Verdict: validation.overallVerdict });
    if (queryPlan.isComplex) deps.metric(MetricName.CHATBOT_QUERY_COMPLEXITY, queryPlan.subQueries.length, 'Count', { Intent: intent });

    return { status: 200, trace, body: {
        sessionId, message: answerText, intent, cached: false, sources,
        remaining: Math.max(0, limits.messages - claimedCount + (persist.countUsage ? 0 : 1)),
        responseTimeMs,
    } };
}
