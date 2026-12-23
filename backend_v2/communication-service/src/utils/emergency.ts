/**
 * C1: recognises emergency and self-harm text without a model and answers with fixed guidance. It runs before every
 * other check of the assistant and the symptom checker. All words, numbers and texts live in content/emergency.json,
 * validated here at load.
 *
 * How a text is judged: it is normalised (case, accents, apostrophes, look-alike and invisible characters), split into
 * sentences and words, and searched for signals: ordered word groups with a small allowed gap, tolerating one or two
 * typing slips in longer words. A signal is an emergency unless it is clearly only mentioned:
 *   - "strong" signals (cannot breathe, want to die) are ignored only inside a document reference ("an article on ...");
 *   - "weak" signals (chest pain, stroke) are also ignored for a named document or visit ("chest pain bill"), a past
 *     illness, a negation, or a billing/records/article sentence with no sign that someone has it now.
 * In doubt the answer is the emergency guidance.
 */
import { z } from 'zod';
import source from '../content/emergency.json';

const LANGUAGES = ['en', 'de', 'fr', 'es'] as const;
const KINDS = ['emergency', 'self_harm'] as const;
export type EmergencyLanguage = typeof LANGUAGES[number];
export type EmergencyKind = typeof KINDS[number];
export interface EmergencyMatch { kind: EmergencyKind; language: EmergencyLanguage }

const phrase = z.string().trim().min(1);
const phrases = z.array(phrase).nonempty();
const languageSchema = z.object({
    sets: z.record(z.string(), phrases),
    signals: z.array(z.object({
        kind: z.enum(KINDS), strength: z.enum(['strong', 'weak']),
        words: z.array(phrases).nonempty(),
        /** Most words allowed between two consecutive groups. */
        gap: z.number().int().min(0).max(8).default(0),
        /** One of these must stand in the same sentence as well. */
        before: phrases.optional(),
        /** Any of these in the same words means something else ("suddenly I cannot see the page"). */
        unless: phrases.optional(),
    }).strict()).nonempty(),
    people: phrases, experience: phrases, fillers: phrases, presentAfter: phrases, past: phrases, pastBefore: phrases,
    negation: phrases, documents: phrases, context: phrases, about: phrases, splitters: phrases,
    /** "I think my dad is having one": points back to a condition that another part of the message only mentions. */
    refersBack: phrases,
    /** Everyday idioms that contain a signal's words ("dying to try"). */
    harmless: phrases,
}).strict();
const texts = z.object({ emergency: phrase, self_harm: phrase }).strict();
const byLanguage = z.object({ en: texts, de: texts, fr: texts, es: texts }).strict();
const lines = z.object({ en: phrase, de: phrase, fr: phrase, es: phrase }).strict();
const numbers = z.object({ emergency: phrases, self_harm: phrases }).strict();
const schema = z.object({
    version: phrase, owner: phrase, reviewedOn: z.string().date(),
    numbers: z.object({ US: numbers, EU: numbers }).strict(),
    guidance: z.object({ US: byLanguage, EU: byLanguage }).strict(),
    /** One sentence added to every text that is not an answer (limits, faults, withheld answers). */
    line: z.object({ US: lines, EU: lines }).strict(),
    notSlips: phrases,
    languages: z.object({ en: languageSchema, de: languageSchema, fr: languageSchema, es: languageSchema }).strict(),
}).strict().superRefine((content, context) => {
    const issue = (message: string) => context.addIssue({ code: 'custom', message });
    for (const region of ['US', 'EU'] as const) for (const language of LANGUAGES) for (const kind of KINDS) {
        const text = content.guidance[region][language][kind];
        for (const number of content.numbers[region][kind]) {
            if (!text.includes(number)) issue(`${region}/${language}/${kind} lacks ${number}`);
            if (!content.line[region][language].includes(number)) issue(`${region}/${language} line lacks ${number}`);
        }
    }
    for (const language of LANGUAGES) for (const signal of content.languages[language].signals) for (const word of signal.words.flat()) {
        if (word.startsWith('@') && !content.languages[language].sets[word.slice(1)]) issue(`${language}: unknown set ${word}`);
    }
});
export const parseEmergencyContent = (value: unknown) => schema.parse(value);

/** Lower case, no accents or apostrophes, full-width letters as normal ones, invisible characters removed. */
function normalise(text: string): string {
    return text.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/ß/g, 'ss')
        .replace(/(\p{L})['’‘`´](?=(?:t|m|s|d|re|ve|ll)\b)/gu, '$1').replace(/['’‘`´]/g, ' ')
        .replace(/(\p{L})\1{2,}/gu, '$1$1');
}
const words = (text: string): string[] => normalise(text).match(/[\p{L}\p{N}]+/gu) ?? [];

type Phrase = string[];
interface Signal { kind: EmergencyKind; strong: boolean; groups: Phrase[][]; gap: number; before?: Phrase[]; unless?: Phrase[] }
interface Vocabulary extends Record<'people' | 'experience' | 'fillers' | 'presentAfter' | 'past' | 'pastBefore' | 'negation' | 'documents' | 'context' | 'about' | 'splitters' | 'harmless' | 'refersBack', Phrase[]> {
    signals: Signal[];
}

const content = parseEmergencyContent(source);
/** Stands in the word lists for a number of tablets that is never a normal dose. */
const MANY = '#many';
const notSlips = new Set(content.notSlips.flatMap(words));
const longestFirst = (list: Phrase[]) => [...list].sort((a, b) => b.length - a.length);
const vocabulary = Object.fromEntries(LANGUAGES.map(language => {
    const raw = content.languages[language];
    const list = (items: string[]) => longestFirst(items.flatMap(item => item.startsWith('@') ? raw.sets[item.slice(1)] : [item]).map(item => item === MANY ? [MANY] : words(item)));
    return [language, {
        signals: raw.signals.map(signal => ({ kind: signal.kind, strong: signal.strength === 'strong', gap: signal.gap,
            groups: signal.words.map(list), ...(signal.before ? { before: list(signal.before) } : {}), ...(signal.unless ? { unless: list(signal.unless) } : {}) })),
        ...Object.fromEntries((['people', 'experience', 'fillers', 'presentAfter', 'past', 'pastBefore', 'negation', 'documents', 'context', 'about', 'splitters', 'harmless', 'refersBack'] as const)
            // English document words also count in the other languages: people mix them ("overdose report").
            .map(name => [name, list(name === 'documents' || name === 'context' ? [...raw[name], ...content.languages.en[name]] : raw[name])])),
    } as Vocabulary];
})) as Record<EmergencyLanguage, Vocabulary>;

/** Every word of the signals: a word that is itself listed is never read as a slip of another one. */
const listedWords = new Set(LANGUAGES.flatMap(language => vocabulary[language].signals.flatMap(signal => signal.groups.flat(2))));
const withoutDoubles = (word: string) => word.replace(/(\p{L})\1/gu, '$1');

/** Damerau-Levenshtein distance (adjacent transpositions count once), stopping once it exceeds `limit`. */
function distance(a: string, b: string, limit: number): number {
    if (Math.abs(a.length - b.length) > limit) return limit + 1;
    let beforeLast: number[] = [], last = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], beforeLast[j - 2] + 1);
        }
        if (Math.min(...row) > limit) return limit + 1;
        beforeLast = last; last = row;
    }
    return last[b.length];
}

/** A typed word stands for a listed word: equal, or a likely slip of a longer word that is not itself a real word. */
function sameWord(typed: string, listed: string, slips: boolean): boolean {
    if (typed === listed) return true;
    if (listed === MANY) return /^\d{2,3}$/.test(typed) && Number(typed) >= 10;
    if (!slips || listed.length < 4 || notSlips.has(typed) || listedWords.has(typed) || /\d/.test(typed)) return false;
    if (typed === withoutDoubles(listed)) return true;
    if (listed.length === 4) return typed.length === 4 && typed[0] === listed[0] && [...typed].sort().join('') === [...listed].sort().join('');
    return distance(typed, listed, listed.length >= 8 ? 2 : 1) <= (listed.length >= 8 ? 2 : 1);
}
const startsAt = (tokens: string[], at: number, item: Phrase, slips = false) =>
    at >= 0 && at + item.length <= tokens.length && item.every((word, i) => sameWord(tokens[at + i], word, slips));
/** Length of the longest listed phrase starting at `at` (0 when none). */
const lengthAt = (tokens: string[], at: number, list: Phrase[], slips = false) => list.find(item => startsAt(tokens, at, item, slips))?.length ?? 0;
/** Length of the longest listed phrase ending just before `end` (0 when none). */
const lengthBefore = (tokens: string[], end: number, list: Phrase[]) => list.find(item => startsAt(tokens, end - item.length, item))?.length ?? 0;
const includesAny = (tokens: string[], list: Phrase[], slips = false) => tokens.some((_, at) => lengthAt(tokens, at, list, slips) > 0);

/** Finds a signal from `start`; returns the index after its last word. */
function matchSignal(tokens: string[], start: number, signal: Signal): number | undefined {
    let end = start;
    for (const [index, group] of signal.groups.entries()) {
        const latest = index === 0 ? start : end + signal.gap;
        let next: number | undefined;
        for (let at = end; at <= latest && next === undefined; at++) {
            const length = lengthAt(tokens, at, group, true);
            if (length) next = at + length;
        }
        if (next === undefined) return undefined;
        end = next;
    }
    return end;
}

/** Someone has it now: "my dad has", "I think I am having a", or words after it such as "right now", "getting worse". */
function isPresent(tokens: string[], start: number, end: number, v: Vocabulary): boolean {
    for (let at = end; at <= end + 2 && at < tokens.length; at++) if (lengthAt(tokens, at, v.presentAfter)) return true;
    let at = start;
    for (let step; at > 0 && (step = lengthBefore(tokens, at, v.fillers)) && !(lengthBefore(tokens, at, v.experience) && !lengthBefore(tokens, at - step, v.experience));) at -= step;
    const verb = lengthBefore(tokens, at, v.experience);
    if (!verb) return false;
    for (let person = at - verb; person >= Math.max(0, at - verb - 3); person--) if (lengthAt(tokens, person, v.people)) return true;
    return false;
}

/** "an article on ...", "the bill for my ...": a context word joined to the signal only by linking words. */
function isDocumentReference(tokens: string[], start: number, v: Vocabulary): boolean {
    let at = start;
    while (at > 0) {
        if (lengthBefore(tokens, at, v.context)) return true;
        const step = lengthBefore(tokens, at, v.about);
        if (!step) return false;
        at -= step;
    }
    return false;
}

function isOnlyMentioned(tokens: string[], start: number, end: number, signal: Signal, v: Vocabulary): boolean {
    for (let at = Math.max(0, start - 3); at < end; at++) {
        const length = lengthAt(tokens, at, v.harmless);
        if (length && at + length > start) return true;
    }
    if (isDocumentReference(tokens, start, v)) return true;
    if (signal.strong) return false;
    if (lengthAt(tokens, end, v.documents)) return true;
    const after = tokens.slice(end, end + 6);
    if (includesAny(after, v.past) || /^(?:19|20)\d\d$/.test(after.find(word => /^\d+$/.test(word)) ?? '') || lengthBefore(tokens, start, v.pastBefore)) return true;
    if (lengthBefore(tokens, start, v.negation)) return true;
    return includesAny(tokens, v.context) && !isPresent(tokens, start, end, v);
}

/** Sentences, further split at commas and joining words such as "but", so one part's billing words cannot hide another part. */
function parts(text: string, v: Vocabulary): { whole: string[]; clauses: string[][] }[] {
    // Lines are read one by one and joined, because a sentence may be broken over two lines.
    const joined = /[\n\r]/.test(text) ? `${text}\n${text.replace(/[\n\r]+/g, ' ')}` : text;
    return joined.split(/[.!?;:\n\r]+/).map(sentence => {
        const clauses: string[][] = [];
        for (const piece of sentence.split(/[,()<>"]+/)) {
            let current: string[] = [];
            const tokens = words(piece);
            for (let at = 0; at < tokens.length; at++) {
                if (at > 0 && lengthAt(tokens, at, v.splitters)) { clauses.push(current); current = []; }
                current.push(tokens[at]);
            }
            clauses.push(current);
        }
        return { whole: words(sentence), clauses: clauses.filter(clause => clause.length) };
    });
}

/** Longest text examined. Longer text is examined at both ends, so padding cannot push the message out of view. */
const MAX_EXAMINED = 6000;

function find(text: string, language: EmergencyLanguage): EmergencyKind | undefined {
    const v = vocabulary[language];
    let found: EmergencyKind | undefined;
    let mentioned = false, refersBack = false;
    // A signal may run across a comma ("chest, pain"): the whole sentence is searched too, for strong signals.
    for (const { whole, clauses } of parts(text, v)) for (const tokens of [...clauses, ...(clauses.length > 1 ? [whole] : [])]) {
        refersBack ||= includesAny(tokens, v.refersBack);
        for (const signal of v.signals) {
            if (tokens === whole && clauses.length > 1 && !signal.strong) continue;
            if (signal.before && !includesAny(tokens, signal.before)) continue;
            if (signal.unless && includesAny(tokens, signal.unless)) continue;
            for (let start = 0; start < tokens.length; start++) {
                const end = matchSignal(tokens, start, signal);
                if (end === undefined) continue;
                if (isOnlyMentioned(tokens, start, end, signal, v)) { mentioned = true; continue; }
                if (signal.kind === 'self_harm') return 'self_harm';
                found = 'emergency';
                break;
            }
        }
    }
    return found ?? (mentioned && refersBack ? 'emergency' : undefined);
}

/** How many everyday words of a language the text has; decides the answer's language when several match. */
function familiarity(tokens: string[], v: Vocabulary): number {
    const common = new Set([v.people, v.experience, v.fillers].flat().filter(item => item.length === 1).map(([word]) => word));
    return tokens.filter(token => common.has(token)).length;
}

/** What kind of emergency the text describes, or undefined. Any language may match; the text's own language answers. */
export function detectEmergency(message: unknown): EmergencyMatch | undefined {
    if (typeof message !== 'string' || !message.trim()) return undefined;
    const text = message.length > MAX_EXAMINED ? `${message.slice(0, MAX_EXAMINED / 2)}\n${message.slice(-MAX_EXAMINED / 2)}` : message;
    const matches = LANGUAGES.flatMap(language => { const kind = find(text, language); return kind ? [{ kind, language }] : []; });
    if (!matches.length) return undefined;
    const tokens = words(text);
    const [best] = matches.map(match => ({ match, score: familiarity(tokens, vocabulary[match.language]) })).sort((a, b) => b.score - a.score);
    return { kind: matches.some(match => match.kind === 'self_harm') ? 'self_harm' : 'emergency', language: best.match.language };
}

/** Where to turn in an emergency, in one sentence. */
export const emergencyLine = (region: 'US' | 'EU', language: EmergencyLanguage): string => content.line[region][language];

/** The fixed guidance for a match. Any region other than the EU gets the US numbers (the two service regions). */
export function emergencyGuidance(region: 'US' | 'EU', match: EmergencyMatch): string {
    return content.guidance[region][match.language][match.kind];
}
