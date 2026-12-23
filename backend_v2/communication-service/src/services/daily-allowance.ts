import { AssistantSettings, getAssistantSettings } from '../../../shared/settings';
import { AssistantStore, createAssistantStore } from './assistant-store';
import { newTurnUsage, runAiTurn } from '../utils/ai-provider';
import { AIUnavailableError } from '../utils/clinical-assessment';
import { safeError } from '../../../shared/logger';

/** Today's allowance of this person is used up. */
export class DailyAllowanceUsed extends Error { override name = 'DailyAllowanceUsed'; }

export interface Person { sub: string; isDoctor?: boolean }

/** Whose limits count: a doctor has no membership, and the chat and the tools use up one allowance. */
export const planOf = async (store: Pick<AssistantStore, 'plan'>, settings: AssistantSettings, person: Person): Promise<string> =>
    person.isDoctor && settings.limits.clinician ? 'clinician' : store.plan(person.sub);

/**
 * Every AI tool outside the chat takes one of the person's daily assistant messages before its model call, so nobody can
 * use up the calls the whole service shares (AI_DAILY_CALL_CAP). The message comes back when no model answered (AiTurnUsage). Throws
 * DailyAllowanceUsed, or AIUnavailableError when the store fails or the assistant is switched off: without a claim there is
 * no paid call. `inputTokens` is what the call will at least use; what it really cost is counted at the end, nothing when the provider failed.
 */
export async function withDailyAllowance<T>(person: Person, region: string, inputTokens: number, call: () => Promise<T>): Promise<T> {
    const settings = getAssistantSettings(), store = createAssistantStore(region, settings);
    if (!settings.enabled) throw new AIUnavailableError();
    const limits = settings.limits[await planOf(store, settings, person)] ?? settings.limits.free;
    const date = new Date().toISOString().split('T')[0], reserved = Math.ceil(Math.max(limits.tokens / limits.messages, inputTokens));
    const claimed = await store.claim(person.sub, date, limits, reserved).catch((error: any) => {
        safeError('Daily AI allowance could not be claimed', { error: error?.name });
        throw new AIUnavailableError();
    });
    if (claimed === 'unanswered') throw new AIUnavailableError();
    if (typeof claimed !== 'number') throw new DailyAllowanceUsed();
    const usage = newTurnUsage();
    try {
        return await runAiTurn(usage, call);
    } finally {
        await store.settle(person.sub, date, reserved, { messages: usage.counts ? 1 : 0, tokens: Math.ceil(usage.tokens), unanswered: usage.counts ? 0 : usage.calls });
    }
}

/** About four characters make a token. */
export const textTokens = (...texts: string[]): number => texts.reduce((sum, text) => sum + text.length, 0) / 4;
