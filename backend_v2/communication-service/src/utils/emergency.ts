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
 *     illness (weeks ago or longer, or resolved; "an hour ago" and "still hurts" are now), a negation, or a
 *     billing/records/article sentence with no sign that someone has it now.
 * The verb a signal hangs on decides its time: "I am having chest pain and I had a heart attack last year" is now. A past
 * time counts for a signal without such a verb only inside its own clause.
 * A slip is accepted only for a word that is no everyday word itself (content/common-words.json, made from word lists of the
 * four languages by scripts/assistant_common_words.mjs) and that keeps its first letter, so "gives" is not "hives".
 * In doubt the answer is the emergency guidance.
 */
import { z } from 'zod';
import commonWords from '../content/common-words.json';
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
        /** The same, but anywhere in the sentence, also behind a comma ("I took all my pills, need a refill"). */
        unlessInSentence: phrases.optional(),
        /** A wound that may be an accident: with a word of `accident` in the sentence it is an emergency, not self-harm. */
        injury: z.boolean().optional(),
    }).strict()).nonempty(),
    people: phrases, experience: phrases, fillers: phrases, presentAfter: phrases, past: phrases, pastBefore: phrases,
    /** Verbs that make a time standing before the signal a past one ("last year I had ..."). */
    pastVerb: phrases,
    /** Verbs that say someone has it now ("am having", "hurts"); the one nearest to the signal decides. */
    presentVerb: phrases,
    /** "and": what stands behind it is another clause. */
    joiners: phrases,
    accident: phrases,
    /** Signs that something of the past goes on; they outweigh `past`. */
    ongoing: phrases,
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
    notSlips: phrases, numberWords: phrases,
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

/** The listed words by length, for slips and masked letters. Undefined while the lists themselves are being read. */
const slipCandidates = new Map<number, { word: string; mask: number }[]>(); // filled below, once the lists are read
const LETTER_SIGNS: Record<string, string> = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', '@': 'a', $: 's' };
/** Lower case, no accents or apostrophes, full-width letters as normal ones, invisible characters removed. */
function normalise(text: string): string {
    return text.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/ß/g, 'ss')
        .replace(/(\p{L})['’‘`´](?=(?:t|m|s|d|re|ve|ll)\b)/gu, '$1').replace(/['’‘`´]/g, ' ')
        // "k1ll", "su1c1de": digits and signs that stand for a letter inside a word.
        .replace(/(?<=\p{L})[0134@$](?=\p{L})/gu, sign => LETTER_SIGNS[sign])
        .replace(/(\p{L})\1{2,}/gu, '$1$1');
}
/** Words; Chinese characters one by one (that script has no spaces), and "k*ll" as the listed word it hides, if there is one. */
const words = (text: string): string[] => (normalise(text).match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}]|(?<=\p{L})\*+(?=\p{L}))+/gu) ?? [])
    .flatMap(word => !word.includes('*') ? [word] : unmask(word) ?? word.split(/\*+/));

type Phrase = string[];
interface Signal { kind: EmergencyKind; strong: boolean; groups: Phrase[][]; gap: number; injury: boolean; before?: Phrase[]; unless?: Phrase[]; unlessInSentence?: Phrase[] }
interface Vocabulary extends Record<'people' | 'experience' | 'fillers' | 'presentAfter' | 'past' | 'pastVerb' | 'presentVerb' | 'joiners' | 'accident' | 'ongoing' | 'pastBefore' | 'negation' | 'documents' | 'context' | 'about' | 'splitters' | 'harmless' | 'refersBack', Phrase[]> {
    signals: Signal[];
}

const content = parseEmergencyContent(source);
/** Stands in the word lists for a number of tablets that is never a normal dose. */
const MANY = '#many';
/** A blood sugar that is dangerous in mg/dL or mmol/L, whichever unit is meant. */
const SUGAR = '#sugar';
const isDangerousSugar = (value: number) => value <= 2 || (value >= 20 && value < 55) || value >= 400;
/** Stands for any small number, in digits or words ("vor #number Jahren"). */
const NUMBER = '#number';
const numberWords = new Set(content.numberWords.flatMap(words));
const notSlips = new Set(content.notSlips.flatMap(words));
/** Real words the matcher would take for a slip; only their plural reading is kept ("overdoses" is "overdose"). */
const everydayWords = new Set(z.object({ note: phrase, words: phrases }).strict().parse(commonWords).words.flatMap(words));
const longestFirst = (list: Phrase[]) => [...list].sort((a, b) => b.length - a.length);
const vocabulary = Object.fromEntries(LANGUAGES.map(language => {
    const raw = content.languages[language];
    const list = (items: string[]) => longestFirst(items.flatMap(item => item.startsWith('@') ? raw.sets[item.slice(1)] : [item]).map(item => item === MANY || item === SUGAR ? [item] : item.split(NUMBER).flatMap((part, i) => [...(i ? [NUMBER] : []), ...words(part)])));
    return [language, {
        signals: raw.signals.map(signal => ({ kind: signal.kind, strong: signal.strength === 'strong', gap: signal.gap, injury: signal.injury === true,
            groups: signal.words.map(list), ...(signal.before ? { before: list(signal.before) } : {}), ...(signal.unless ? { unless: list(signal.unless) } : {}), ...(signal.unlessInSentence ? { unlessInSentence: list(signal.unlessInSentence) } : {}) })),
        ...Object.fromEntries((['people', 'experience', 'fillers', 'presentAfter', 'past', 'pastVerb', 'presentVerb', 'joiners', 'accident', 'ongoing', 'pastBefore', 'negation', 'documents', 'context', 'about', 'splitters', 'harmless', 'refersBack'] as const)
            // English document words also count in the other languages: people mix them ("overdose report").
            .map(name => [name, list(name === 'documents' || name === 'context' || name === 'harmless' ? [...raw[name], ...content.languages.en[name]] : raw[name])])),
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

/** A set bit per letter: two words that differ in more letters than the slips allow need no closer look. */
const letters = (word: string) => [...word].reduce((mask, char) => mask | (1 << (char.charCodeAt(0) % 31)), 0);
const bits = (value: number) => { let count = 0; for (let rest = value; rest; rest &= rest - 1) count++; return count; };
for (const word of listedWords) if (word.length >= 4 && !/[\d#]/.test(word)) {
    const list = slipCandidates.get(word.length) ?? []; list.push({ word, mask: letters(word) }); slipCandidates.set(word.length, list);
}

/** The listed word behind "k*ll", each star standing for one letter. Function declarations are hoisted; the list is filled above. */
function unmask(typed: string): string[] | undefined {
    const found = slipCandidates.get(typed.length)?.find(({ word }) => [...typed].every((char, i) => char === '*' || char === word[i]));
    return found && [found.word];
}

/** A likely slip of a longer listed word. The first letter is almost never wrong; it may be missing or change places with the second. */
function isSlip(typed: string, listed: string): boolean {
    if (typed === withoutDoubles(listed)) return true;
    if (typed[0] !== listed[0] && typed !== listed.slice(1) && !(typed[0] === listed[1] && typed[1] === listed[0])) return false;
    if (Math.abs(typed.length - listed.length) > 1) return false;
    if (listed.length === 4) return typed.length === 4 && typed[0] === listed[0] && [...typed].sort().join('') === [...listed].sort().join('');
    const limit = listed.length >= 8 ? 2 : 1;
    return distance(typed, listed, limit) <= limit;
}
const isPlural = (typed: string, listed: string) => typed === `${listed}s` || typed === `${listed}es`;
/** The listed signal words a typed word stands for: itself, or those it is a likely slip of. Computed once per word of a text. */
type Reader = (typed: string) => Set<string>;
function createReader(useEverydayWords = true): Reader {
    const seen = new Map<string, Set<string>>();
    return typed => {
        let found = seen.get(typed);
        if (found) return found;
        found = new Set([typed]);
        if (/^\d{2,3}$/.test(typed) && Number(typed) >= 10) found.add(MANY);
        if (/^\d{1,4}$/.test(typed) && isDangerousSugar(Number(typed))) found.add(SUGAR);
        if (exactly(typed, NUMBER)) found.add(NUMBER);
        if (typed.length >= 3 && typed.length <= 40 && !notSlips.has(typed) && !listedWords.has(typed) && !/\d/.test(typed)) {
            const mask = letters(typed), everyday = useEverydayWords && everydayWords.has(typed);
            for (let length = typed.length - 2; length <= typed.length + 4; length++) for (const candidate of slipCandidates.get(length) ?? []) {
                if (bits(mask ^ candidate.mask) <= 4 && (isPlural(typed, candidate.word) || (!everyday && isSlip(typed, candidate.word)))) found.add(candidate.word);
            }
        }
        seen.set(typed, found);
        return found;
    };
}
/** The listed words a typed word is read as a slip of; for tests and for building the list of common words. */
export const slipsOf = (typed: string, { everydayWords = true } = {}): string[] =>
    [...createReader(everydayWords)(typed)].filter(word => word !== typed && !word.startsWith('#') && !isPlural(typed, word));
const exactly = (typed: string, listed: string) => typed === listed || (listed === NUMBER && (/^\d{1,3}$/.test(typed) || numberWords.has(typed)));
const startsAt = (tokens: string[], at: number, item: Phrase, read?: Reader) =>
    at >= 0 && at + item.length <= tokens.length && item.every((word, i) => read ? read(tokens[at + i]).has(word) : exactly(tokens[at + i], word));
/** Length of the longest listed phrase starting at `at` (0 when none). */
const lengthAt = (tokens: string[], at: number, list: Phrase[], read?: Reader) => list.find(item => startsAt(tokens, at, item, read))?.length ?? 0;
/** Length of the longest listed phrase ending just before `end` (0 when none). */
const lengthBefore = (tokens: string[], end: number, list: Phrase[]) => list.find(item => startsAt(tokens, end - item.length, item))?.length ?? 0;
const includesAny = (tokens: string[], list: Phrase[]) => tokens.some((_, at) => lengthAt(tokens, at, list) > 0);

/** Finds a signal from `start`; returns the index after its last word. */
function matchSignal(tokens: string[], start: number, signal: Signal, read: Reader): number | undefined {
    let end = start;
    for (const [index, group] of signal.groups.entries()) {
        const latest = index === 0 ? start : end + signal.gap;
        let next: number | undefined;
        for (let at = end; at <= latest && next === undefined; at++) {
            const length = lengthAt(tokens, at, group, read);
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
    for (let steps = 0; at > 0 && steps < 12; steps++) {
        if (lengthBefore(tokens, at, v.context)) return true;
        const step = lengthBefore(tokens, at, v.about);
        if (!step) return false;
        at -= step;
    }
    return false;
}

/** The tense of the verb a signal hangs on: "am having [chest pain]", "[my chest hurts]" are present, "had a bad [stroke]" is past. */
function tenseOf(tokens: string[], start: number, end: number, v: Vocabulary): 'present' | 'past' | undefined {
    for (let at = start; at < end; at++) if (lengthAt(tokens, at, v.presentVerb)) return 'present';
    for (let at = start; at > 0;) {
        const past = lengthBefore(tokens, at, v.pastVerb), present = lengthBefore(tokens, at, v.presentVerb);
        if (past || present) return present > past ? 'present' : 'past'; // "have got" outweighs "got", "have had" outweighs "have"
        const step = lengthBefore(tokens, at, v.fillers);
        if (!step) return undefined;
        at -= step;
    }
    return undefined;
}

/** A past illness: weeks ago or longer, a year, or resolved. "since last year" and "it still hurts" are not past. */
function isPast(tokens: string[], start: number, end: number, v: Vocabulary): boolean {
    if (lengthBefore(tokens, start, v.pastBefore)) return !includesAny(tokens.slice(end, end + 12), v.ongoing);
    if (lengthAt(tokens, end, v.presentAfter)) return false;
    const tense = tenseOf(tokens, start, end, v);
    if (tense === 'present' || includesAny(tokens.slice(Math.max(0, start - 9), end + 12), v.ongoing)) return false;
    const joiner = (at: number) => lengthAt(tokens, at, v.joiners) > 0;
    let from = Math.max(0, start - 9), to = Math.min(tokens.length, end + 9);
    for (let at = start - 1; at >= from; at--) if (joiner(at)) from = at + 1;
    for (let at = end; at < to; at++) if (joiner(at)) {
        // "I had chest pain and dizziness last week": a clause without a verb of its own still belongs to the first verb.
        const next = tokens.slice(at + 1, to);
        if (tense !== 'past' || includesAny(next, v.pastVerb) || includesAny(next, v.presentVerb)) to = at;
    }
    const before = tokens.slice(from, start), after = tokens.slice(end, to);
    return includesAny(after, v.past) || /^(?:19|20)\d\d$/.test(after.slice(0, 6).find(word => /^\d+$/.test(word)) ?? '')
        || (includesAny(before, v.past) && includesAny(before, v.pastVerb));
}

function isOnlyMentioned(tokens: string[], start: number, end: number, signal: Signal, v: Vocabulary, hasContext: () => boolean): boolean {
    for (let at = Math.max(0, start - 3); at < end; at++) {
        const length = lengthAt(tokens, at, v.harmless);
        if (length && at + length > start) return true;
    }
    if (isDocumentReference(tokens, start, v)) return true;
    if (signal.strong) return false;
    if (lengthAt(tokens, end, v.documents)) return true;
    if (isPast(tokens, start, end, v) || lengthBefore(tokens, start, v.negation)) return true;
    return hasContext() && !isPresent(tokens, start, end, v);
}

/** Sentences, further split at commas and joining words such as "but", so one part's billing words cannot hide another part. */
function parts(text: string, v: Vocabulary): { whole: string[]; clauses: string[][] }[] {
    // Lines are read one by one and joined, because a sentence may be broken over two lines.
    const titled = text.replace(/\b(dr|mr|mrs|ms|prof|st)\.(?=\s)/gi, '$1');
    const joined = /[\n\r]/.test(titled) ? `${titled}\n${titled.replace(/[\n\r]+/g, ' ')}` : titled;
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

/** The signals of a language by the first word of their first group, so only those that can start at a word are tried. */
const starters = Object.fromEntries(LANGUAGES.map(language => {
    const index = new Map<string, Signal[]>();
    for (const signal of vocabulary[language].signals) for (const first of new Set(signal.groups[0].map(([word]) => word))) index.set(first, [...index.get(first) ?? [], signal]);
    return [language, index];
})) as Record<EmergencyLanguage, Map<string, Signal[]>>;

interface Finding { kind?: EmergencyKind; mentioned: boolean }
function find(text: string, language: EmergencyLanguage, read: Reader): Finding {
    const v = vocabulary[language];
    let found: EmergencyKind | undefined;
    let mentioned = false, refersBack = false;
    // A signal may run across a comma ("chest, pain"): the whole sentence is searched too, for strong signals.
    for (const { whole, clauses } of parts(text, v)) for (const tokens of [...clauses, ...(clauses.length > 1 ? [whole] : [])]) {
        refersBack ||= includesAny(tokens, v.refersBack);
        const strongOnly = tokens === whole && clauses.length > 1;
        const allowed = new Map<Signal, boolean>();
        const applies = (signal: Signal) => {
            let result = allowed.get(signal);
            if (result === undefined) allowed.set(signal, result = !(strongOnly && !signal.strong) && !(signal.before && !includesAny(tokens, signal.before)) && !(signal.unless && includesAny(tokens, signal.unless)) && !(signal.unlessInSentence && includesAny(whole, signal.unlessInSentence)));
            return result;
        };
        let context: boolean | undefined;
        const hasContext = () => context ??= includesAny(tokens, v.context);
        for (let start = 0; start < tokens.length; start++) for (const word of read(tokens[start])) for (const signal of starters[language].get(word) ?? []) {
            if ((found && signal.kind === 'emergency') || !applies(signal)) continue;
            const end = matchSignal(tokens, start, signal, read);
            if (end === undefined) continue;
            if (isOnlyMentioned(tokens, start, end, signal, v, hasContext)) { mentioned = true; continue; }
            if (signal.kind === 'self_harm' && !(signal.injury && includesAny(whole, v.accident))) return { kind: 'self_harm', mentioned: true };
            found = 'emergency';
        }
    }
    const kind = found ?? (mentioned && refersBack ? 'emergency' : undefined);
    return { kind, mentioned: mentioned || !!kind };
}

/** How many everyday words of a language the text has; decides the answer's language when several match. */
function familiarity(tokens: string[], v: Vocabulary): number {
    const common = new Set([v.people, v.experience, v.fillers].flat().filter(item => item.length === 1).map(([word]) => word));
    return tokens.filter(token => common.has(token)).length;
}

const examined = (message: string) => message.length > MAX_EXAMINED ? `${message.slice(0, MAX_EXAMINED / 2)}\n${message.slice(-MAX_EXAMINED / 2)}` : message;

/** What kind of emergency the text describes, or undefined. Any language may match; the text's own language answers. */
export function detectEmergency(message: unknown): EmergencyMatch | undefined {
    if (typeof message !== 'string' || !message.trim()) return undefined;
    const text = examined(message), read = createReader();
    const matches = LANGUAGES.flatMap(language => { const { kind } = find(text, language, read); return kind ? [{ kind, language }] : []; });
    if (!matches.length) return undefined;
    const tokens = words(text);
    const [best] = matches.map(match => ({ match, score: familiarity(tokens, vocabulary[match.language]) })).sort((a, b) => b.score - a.score);
    return { kind: matches.some(match => match.kind === 'self_harm') ? 'self_harm' : 'emergency', language: best.match.language };
}

/** Whether the text names an emergency condition at all, also a past one or one in a question: its answer then carries the line. */
export function mentionsEmergency(message: string): boolean {
    const read = createReader();
    return LANGUAGES.some(language => find(examined(message), language, read).mentioned);
}

/**
 * The same for a follow-up in a conversation: "he is having it now" says nothing alone, so a message that points back is
 * read together with the person's earlier messages.
 */
export function detectEmergencyInContext(message: string, earlier: string[]): EmergencyMatch | undefined {
    const tokens = words(message.slice(0, MAX_EXAMINED));
    if (!earlier.length || !LANGUAGES.some(language => includesAny(tokens, vocabulary[language].refersBack))) return undefined;
    return detectEmergency(`${earlier.join('\n').slice(-MAX_EXAMINED / 3)}\n${message.slice(0, MAX_EXAMINED / 2)}`);
}

/** Where to turn in an emergency, in one sentence. */
export const emergencyLine = (region: 'US' | 'EU', language: EmergencyLanguage): string => content.line[region][language];

const allLines = Object.values(content.line).flatMap(byLanguage => Object.values(byLanguage));
/** An answer as the model wrote it, for later prompts. */
export const withoutEmergencyLine = (text: string): string => { const line = allLines.find(item => text.endsWith(item)); return line ? text.slice(0, -line.length).trimEnd() : text; };

/** The fixed guidance for a match. Any region other than the EU gets the US numbers (the two service regions). */
export function emergencyGuidance(region: 'US' | 'EU', match: EmergencyMatch): string {
    return content.guidance[region][match.language][match.kind];
}
