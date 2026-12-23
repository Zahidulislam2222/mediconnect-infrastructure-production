import { getAssistantSettings } from '../../../shared/settings';
import { createAssistantStore } from './assistant-store';
import { runAiTurn } from '../utils/ai-provider';
import { AIUnavailableError } from '../utils/clinical-assessment';
import { safeError } from '../../../shared/logger';

/** Today's allowance of this person is used up. */
export class DailyAllowanceUsed extends Error { override name = 'DailyAllowanceUsed'; }

export interface Person { sub: string; isDoctor?: boolean }

/**
 * Every AI tool outside the chat takes one of the person's daily assistant messages before its model call, so nobody can
 * use up the calls the whole service shares (AI_DAILY_CALL_CAP). The message comes back when no call was made. Throws
 * DailyAllowanceUsed, or AIUnavailableError when the store fails: without a claim there is no paid call.
 */
export async function withDailyAllowance<T>(person: Person, region: string, inputTokens: number, call: () => Promise<T>): Promise<T> {
    const settings = getAssistantSettings(), store = createAssistantStore(region, settings);
    const limits = (person.isDoctor ? settings.limits.clinician : settings.limits[await store.plan(person.sub)]) ?? settings.limits.free;
    const date = new Date().toISOString().split('T')[0], reserved = Math.ceil(limits.tokens / limits.messages);
    const claimed = await store.claim(person.sub, date, limits, reserved).catch((error: any) => {
        safeError('Daily AI allowance could not be claimed', { error: error?.name });
        throw new AIUnavailableError();
    });
    if (typeof claimed !== 'number') throw new DailyAllowanceUsed();
    const usage = { reserved: false };
    try {
        return await runAiTurn(usage, call);
    } finally {
        await store.settle(person.sub, date, reserved, usage.reserved ? { messages: 1, tokens: Math.ceil(inputTokens) } : { messages: 0, tokens: 0 });
    }
}

/** About four characters make a token. */
export const textTokens = (...texts: string[]): number => texts.reduce((sum, text) => sum + text.length, 0) / 4;
