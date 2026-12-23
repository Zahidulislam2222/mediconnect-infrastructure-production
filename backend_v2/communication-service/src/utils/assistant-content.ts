/** The assistant's fixed texts and approved knowledge: loaded from content files, validated once, searched without a model. */
import { z } from 'zod';
import copySource from '../content/assistant-copy.json';
import knowledgeSource from '../content/assistant-knowledge.json';

export type AssistantLanguage = 'en' | 'de' | 'fr' | 'es';

const text = z.string().trim().min(1);
const fixed = z.object({ unknown: text, medical: text, unverified: text, unavailable: text, offTopic: text }).strict();
const errors = z.object({ disabled: text, unavailable: text, identity: text, suspended: text, invalid: text, tooLong: text, messages: text, messagesFree: z.string(), tokens: text, unanswered: text, tooMany: text }).strict();
const symptoms = z.object({
    doctor_today: text, doctor_soon: text, self_care: text, not_enough: text, unavailable: text, limit: text,
    reportTitle: text, reportDate: text, reportNumber: text, reportNote: text,
}).strict();
const hints = z.array(text).nonempty();
const lines = z.array(text).nonempty();
const copySchema = z.object({
    system: z.array(z.string()).nonempty(), symptomSystem: z.array(z.string()).nonempty(), greeting: text,
    fixed: z.object({ en: fixed, de: fixed, fr: fixed, es: fixed }).strict(),
    errors: z.object({ en: errors, de: errors, fr: errors, es: errors }).strict(),
    /** The symptom checker: every text a person reads there. The model only chooses which one. */
    symptoms: z.object({ en: symptoms, de: symptoms, fr: symptoms, es: symptoms }).strict(),
    /** The AI tools for doctors (visit note, risk) and the picture description. */
    tools: z.object({ limit: z.object({ en: text, de: text, fr: text, es: text }).strict(), scribeSystem: lines, riskSystem: lines, imagingSystem: lines, imagingCheck: lines, imagingRequest: text, imagingNote: text }).strict(),
    languageHints: z.object({ en: hints, de: hints, fr: hints, es: hints }).strict(),
}).strict();

const id = z.string().regex(/^[a-z0-9-]{2,40}$/);
const knowledgeSchema = z.object({
    version: text, owner: text,
    /** How text from the optional retrieval service is named when an answer uses it. */
    library: z.object({ id, title: text }).strict(),
    /** Entries every prompt carries: what the assistant may do, and where a person can turn. */
    always: z.array(id).nonempty(),
    /** Entries offered when nothing else fits the question. */
    general: z.array(id).nonempty(),
    entries: z.array(z.object({
        id, title: text, text: text.max(1200), owner: text, reviewedOn: z.string().date(), keywords: z.array(text).nonempty(),
    }).strict()).nonempty(),
}).strict().superRefine((knowledge, context) => {
    const ids = knowledge.entries.map(entry => entry.id);
    const issue = (message: string) => context.addIssue({ code: 'custom', message });
    if (new Set([...ids, knowledge.library.id]).size !== ids.length + 1) issue('entry ids must be unique');
    for (const name of [...knowledge.always, ...knowledge.general]) if (!ids.includes(name)) issue(`unknown entry ${name}`);
});
export const parseAssistantKnowledge = (value: unknown) => knowledgeSchema.parse(value);

export const assistantCopy = copySchema.parse(copySource);
export const assistantKnowledge = parseAssistantKnowledge(knowledgeSource);
export type KnowledgeEntry = typeof assistantKnowledge.entries[number];
export const SYSTEM_PROMPT = assistantCopy.system.join('\n');
export const SYMPTOM_SYSTEM_PROMPT = assistantCopy.symptomSystem.join('\n');

/**
 * Word endings that do not change what a question is about, so "cancelled", "cancelling" and "cancels" find "cancel" and
 * "charged" finds "charge". Both sides of every comparison go through it, so the shortened form need not be a real word.
 */
function wordStem(word: string): string {
    let stem = word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
    if (stem.length > 5) stem = stem.replace(/(?:ing|ed)$/, '');
    if (stem.length > 4) stem = stem.replace(/e$/, '');
    return stem.length > 3 ? stem.replace(/([bdfglmnprt])\1$/, '$1') : stem;
}
/** Lower-case word stems without accents. */
const tokens = (value: string): string[] => (value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’]/g, ' ').match(/[\p{L}\p{N}]+/gu) ?? []).map(wordStem);
const COMMON = new Set(tokens(Object.values(assistantCopy.languageHints).flat().join(' ') + ' are be it in on at if me we your this that there have has had will would could should or as by from any get got need want after before about do did does make use am was were an so now just'));

const indexed = assistantKnowledge.entries.map(entry => ({
    entry, body: new Set(tokens(`${entry.title} ${entry.text}`)), title: new Set(tokens(entry.title)),
    keywords: entry.keywords.map(keyword => tokens(keyword)),
}));
const rarity = (word: string) => Math.log(1 + indexed.length / (1 + indexed.filter(item => item.body.has(word) || item.keywords.some(keyword => keyword.includes(word))).length));

/** Approved entries that fit the question, best first. An entry needs a keyword or title word, or two words of its text. */
export function searchKnowledge(question: string, limit: number): KnowledgeEntry[] {
    const all = tokens(question);
    const words = [...new Set(all)].filter(word => word.length > 1 && !COMMON.has(word));
    const phraseText = ` ${all.join(' ')} `;
    return indexed.map(({ entry, body, title, keywords }) => {
        let strong = 0, weak = 0, matches = 0;
        for (const keyword of keywords) if (phraseText.includes(` ${keyword.join(' ')} `)) strong += keyword.length > 1 ? 4 : 2 * rarity(keyword[0]);
        for (const word of words) {
            if (title.has(word)) strong += rarity(word);
            else if (body.has(word)) { weak += 0.5 * rarity(word); matches++; }
        }
        return { entry, score: strong || matches >= 2 ? strong + weak : 0 };
    }).filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map(item => item.entry);
}

/** The entries for a question in a conversation: those of the new words and of the question before it, taking turns. */
export function findEntries(question: string, previous: string | undefined, limit: number): KnowledgeEntry[] {
    const now = searchKnowledge(question, limit), before = previous ? searchKnowledge(previous, limit) : [];
    const merged = [...new Set(Array.from({ length: limit }, (_, i) => [now[i], before[i]]).flat().filter(Boolean))].slice(0, limit);
    return merged.some(entry => !assistantKnowledge.always.includes(entry.id)) ? merged
        : [...merged, ...assistantKnowledge.entries.filter(entry => assistantKnowledge.general.includes(entry.id))].slice(0, limit);
}

const OWN_LETTERS = { de: /[äöüß]/, fr: /[çœèêàùîûëï]/, es: /[¿¡ñ]/ };
/** Enough text to tell the language; longer text costs no more. */
const LANGUAGE_SAMPLE = 2000;
/** The language of the fixed answer: the one whose everyday words occur most; English when nothing decides. */
export function guessLanguage(message: string): AssistantLanguage {
    const sample = message.slice(0, LANGUAGE_SAMPLE).normalize('NFC').toLowerCase();
    const words = sample.normalize('NFKD').replace(/\p{M}/gu, '').match(/\p{L}+/gu) ?? [];
    let best: AssistantLanguage = 'en', most = words.filter(word => assistantCopy.languageHints.en.includes(word)).length;
    for (const language of ['de', 'fr', 'es'] as const) {
        // A letter or sign that only this language of the four uses counts as much as two words.
        const count = words.filter(word => assistantCopy.languageHints[language].includes(word)).length + (OWN_LETTERS[language].test(sample) ? 2 : 0);
        if (count > most) { best = language; most = count; }
    }
    return best;
}
