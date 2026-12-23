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
 *
 * It runs before every request limit, so its cost is bounded: at most MAX_EXAMINED characters are read, a word is compared
 * only with listed words of the same first letter and nearly the same length, and every list is looked up at most once per
 * place of the text (class Words).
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
    /** "signs of": what follows is only named, unless one of `showing` stands before it ("she has signs of a stroke"). */
    signs: phrases, showing: phrases,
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

/** The listed words by first letter and length, for slips and masked letters. Empty while the lists themselves are being read. */
const slipCandidates = new Map<string, { word: string; letters: number }[]>();
const LETTER_SIGNS: Record<string, string> = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', '@': 'a', $: 's' };
/** Lower case, no accents or apostrophes, full-width letters as normal ones, invisible characters removed. */
function normalise(text: string): string {
    return text.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/œ/g, 'oe').replace(/æ/g, 'ae')
        .replace(/(\p{L})['’‘`´](?=(?:t|m|s|d|re|ve|ll)\b)/gu, '$1').replace(/['’‘`´]/g, ' ')
        // "k1ll", "su1c1de": digits and signs that stand for a letter inside a word.
        .replace(/(?<=\p{L})[0134@$](?=\p{L})/gu, sign => LETTER_SIGNS[sign])
        .replace(/(\p{L})\1{2,}/gu, '$1$1');
}
/** Words; Chinese characters one by one (that script has no spaces), and "k*ll" as the listed word it hides, if there is one. */
const words = (text: string): string[] => (normalise(text).match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}]|(?<=\p{L})\*+(?=\p{L}))+/gu) ?? [])
    .flatMap(word => !word.includes('*') ? [word] : unmask(word) ?? word.split(/\*+/));

type Phrase = string[];
/** A list of phrases, found by the first or the last word of a phrase; equal lists share one object and so one lookup. */
interface PhraseList { id: number; items: Phrase[]; byFirst: Map<string, Phrase[]>; byLast: Map<string, Phrase[]> }
interface Signal { kind: EmergencyKind; strong: boolean; groups: PhraseList[]; gap: number; injury: boolean; before?: PhraseList; unless?: PhraseList; unlessInSentence?: PhraseList }
const HELPERS = ['people', 'experience', 'fillers', 'presentAfter', 'past', 'pastVerb', 'presentVerb', 'joiners', 'accident', 'ongoing', 'pastBefore', 'negation', 'documents', 'context', 'about', 'signs', 'showing', 'splitters', 'harmless', 'refersBack'] as const;
interface Vocabulary extends Record<typeof HELPERS[number], PhraseList> {
    signals: Signal[];
}

const phraseLists = new Map<string, PhraseList>();
function phraseList(items: Phrase[]): PhraseList {
    const longestFirst = [...items].sort((a, b) => b.length - a.length), key = JSON.stringify(longestFirst);
    let list = phraseLists.get(key);
    if (!list) {
        const byFirst = new Map<string, Phrase[]>(), byLast = new Map<string, Phrase[]>();
        for (const item of longestFirst) for (const [index, word] of [[byFirst, item[0]], [byLast, item[item.length - 1]]] as const) index.set(word, [...index.get(word) ?? [], item]);
        phraseLists.set(key, list = { id: phraseLists.size, items: longestFirst, byFirst, byLast });
    }
    return list;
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
const vocabulary = Object.fromEntries(LANGUAGES.map(language => {
    const raw = content.languages[language];
    const list = (items: string[]) => phraseList(items.flatMap(item => item.startsWith('@') ? raw.sets[item.slice(1)] : [item]).map(item => item === MANY || item === SUGAR ? [item] : item.split(NUMBER).flatMap((part, i) => [...(i ? [NUMBER] : []), ...words(part)])));
    return [language, {
        signals: raw.signals.map(signal => ({ kind: signal.kind, strong: signal.strength === 'strong', gap: signal.gap, injury: signal.injury === true,
            groups: signal.words.map(list), ...(signal.before ? { before: list(signal.before) } : {}), ...(signal.unless ? { unless: list(signal.unless) } : {}), ...(signal.unlessInSentence ? { unlessInSentence: list(signal.unlessInSentence) } : {}) })),
        ...Object.fromEntries(HELPERS
            // English document words also count in the other languages: people mix them ("overdose report").
            .map(name => [name, list(name === 'documents' || name === 'context' || name === 'harmless' ? [...raw[name], ...content.languages.en[name]] : raw[name])])),
    } as Vocabulary];
})) as Record<EmergencyLanguage, Vocabulary>;

/** Every word of the signals: a word that is itself listed is never read as a slip of another one. */
const listedWords = new Set(LANGUAGES.flatMap(language => vocabulary[language].signals.flatMap(signal => signal.groups.flatMap(group => group.items.flat()))));
const withoutDoubles = (word: string) => word.replace(/(\p{L})\1/gu, '$1');

/** Three rows of the distance table, used again for every pair of words. */
const LONGEST_WORD = 64;
let twoBack = new Uint8Array(LONGEST_WORD + 1), last = new Uint8Array(LONGEST_WORD + 1), row = new Uint8Array(LONGEST_WORD + 1);
/** Damerau-Levenshtein distance (adjacent transpositions count once), stopping once it exceeds `limit`. */
function distance(a: string, b: string, limit: number): number {
    if (Math.abs(a.length - b.length) > limit || Math.max(a.length, b.length) > LONGEST_WORD) return limit + 1;
    for (let j = 0; j <= b.length; j++) last[j] = j;
    for (let i = 1; i <= a.length; i++) {
        // Only a band around the diagonal can stay within the limit.
        const from = Math.max(1, i - limit), to = Math.min(b.length, i + limit), char = a.charCodeAt(i - 1);
        row[0] = i; if (from > 1) row[from - 1] = limit + 1;
        let least = row[from - 1];
        for (let j = from; j <= to; j++) {
            const across = j === i + limit ? limit + 1 : last[j];
            let cost = Math.min(across + 1, row[j - 1] + 1, last[j - 1] + (char === b.charCodeAt(j - 1) ? 0 : 1));
            if (i > 1 && j > 1 && char === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) cost = Math.min(cost, twoBack[j - 2] + 1);
            row[j] = cost;
            if (cost < least) least = cost;
        }
        if (least > limit) return limit + 1;
        const free = twoBack; twoBack = last; last = row; row = free;
    }
    return last[b.length];
}
/** One bit per letter. One slip changes at most two of them, so most words need no closer look. */
const lettersOf = (word: string): number => { let mask = 0; for (let i = 0; i < word.length; i++) mask |= 1 << (word.charCodeAt(i) % 31); return mask; };
const bits = (value: number): number => { let count = 0; for (let rest = value; rest; rest &= rest - 1) count++; return count; };

for (const word of listedWords) if (word.length >= 4 && !/[\d#]/.test(word)) {
    const key = `${word[0]}${word.length}`; slipCandidates.set(key, [...slipCandidates.get(key) ?? [], { word, letters: lettersOf(word) }]);
}
/** Listed words written without their doubled letters ("sweling"). */
const undoubled = new Map<string, string[]>();
/** Listed words without their first letter ("hest"). */
const beheaded = new Map<string, string[]>();
for (const list of slipCandidates.values()) for (const { word } of list) for (const [index, form] of [[undoubled, withoutDoubles(word)], [beheaded, word.slice(1)]] as const) if (form !== word) index.set(form, [...index.get(form) ?? [], word]);

/** The listed word behind "k*ll", each star standing for one letter. Function declarations are hoisted; the list is filled above. */
function unmask(typed: string): string[] | undefined {
    const found = slipCandidates.get(`${typed[0]}${typed.length}`)?.find(({ word }) => [...typed].every((char, i) => char === '*' || char === word[i]));
    return found && [found.word];
}

/** The listed words of which `typed` is a likely slip. The first letter is almost never wrong; it may be missing or change places with the second. */
function slipsFor(typed: string): string[] {
    const found = [...undoubled.get(typed) ?? [], ...(beheaded.get(typed) ?? []).filter(word => word.length > 4)];
    const letters = lettersOf(typed);
    const near = (first: string, second?: string) => {
        for (let length = typed.length - 1; length <= typed.length + 1; length++) for (const { word, letters: listed } of slipCandidates.get(`${first}${length}`) ?? []) {
            const limit = length >= 8 ? 2 : 1;
            if ((second && word[1] !== second) || bits(letters ^ listed) > limit * 2) continue;
            if (length === 4 ? !second && typed.length === 4 && [...typed].sort().join('') === [...word].sort().join('') : distance(typed, word, limit) <= limit) found.push(word);
        }
    };
    near(typed[0]);
    if (typed[1] !== typed[0]) near(typed[1], typed[0]);
    return found;
}
/** The listed word of which `typed` is the plural. */
const singularsOf = (typed: string) => [typed.replace(/s$/, ''), typed.replace(/es$/, '')].filter(word => word !== typed && word.length >= 4 && listedWords.has(word));
const isPlural = (typed: string, listed: string) => typed === `${listed}s` || typed === `${listed}es`;
/** The listed signal words a typed word stands for: itself, or those it is a likely slip of. Computed once per word of a text. */
type Reader = (typed: string) => string[];
function createReader(useEverydayWords = true): Reader {
    const seen = new Map<string, string[]>();
    return typed => {
        const known = seen.get(typed);
        if (known) return known;
        const found = [typed];
        if (/^\d{1,4}$/.test(typed)) {
            if (typed.length > 1 && typed.length < 4 && Number(typed) >= 10) found.push(MANY);
            if (isDangerousSugar(Number(typed))) found.push(SUGAR);
        }
        if (isNumber(typed)) found.push(NUMBER);
        if (typed.length >= 3 && typed.length <= 40 && !notSlips.has(typed) && !listedWords.has(typed) && !/\d/.test(typed)) {
            found.push(...singularsOf(typed));
            if (!(useEverydayWords && everydayWords.has(typed))) found.push(...slipsFor(typed));
        }
        const all = found.length > 1 ? [...new Set(found)] : found;
        seen.set(typed, all);
        return all;
    };
}
const isNumber = (typed: string) => /^\d{1,3}$/.test(typed) || numberWords.has(typed);
/** The listed words a typed word is read as a slip of; for tests and for building the list of common words. */
export const slipsOf = (typed: string, { everydayWords = true } = {}): string[] =>
    createReader(everydayWords)(typed).filter(word => word !== typed && !word.startsWith('#') && !isPlural(typed, word));

/** The words of one clause. Remembers for every list and place whether a phrase of it stands there, so nothing is searched twice. */
class Words {
    readonly length: number;
    private readonly alike: string[][];
    /** Per list and kind of lookup: the length found at each place, -1 while unknown. */
    private readonly found: Int8Array[] = [];
    constructor(readonly tokens: string[], read: Reader) { this.length = tokens.length; this.alike = tokens.map(read); }
    private known(kind: 0 | 1 | 2, list: PhraseList): Int8Array {
        return this.found[list.id * 3 + kind] ??= new Int8Array(this.length + 1).fill(-1);
    }
    private is(at: number, listed: string, slips: boolean): boolean {
        const typed = this.tokens[at];
        return typed === listed || (slips ? this.alike[at].includes(listed) : listed === NUMBER && typed !== undefined && isNumber(typed));
    }
    private matches(at: number, item: Phrase, slips: boolean): boolean {
        if (at < 0 || at + item.length > this.length) return false;
        for (let i = 0; i < item.length; i++) if (!this.is(at + i, item[i], slips)) return false;
        return true;
    }
    readAt = (at: number): string[] => this.alike[at];
    /** Length of the longest listed phrase starting at `at` (0 when none), as typed or also with slips. */
    at(at: number, list: PhraseList, slips = false): number {
        if (at < 0 || at >= this.length) return 0;
        const known = this.known(slips ? 1 : 0, list);
        if (known[at] >= 0) return known[at];
        let longest = 0;
        const look = (word: string) => { for (const item of list.byFirst.get(word) ?? []) if (item.length > longest && this.matches(at, item, slips)) { longest = item.length; break; } };
        if (slips) for (const word of this.alike[at]) look(word);
        else { look(this.tokens[at]); if (isNumber(this.tokens[at])) look(NUMBER); }
        return known[at] = longest;
    }
    /** Length of the longest listed phrase ending just before `end` (0 when none). */
    before(end: number, list: PhraseList): number {
        if (end <= 0 || end > this.length) return 0;
        const known = this.known(2, list);
        if (known[end] >= 0) return known[end];
        let longest = 0;
        const look = (word: string) => { for (const item of list.byLast.get(word) ?? []) if (item.length > longest && this.matches(end - item.length, item, false)) { longest = item.length; break; } };
        look(this.tokens[end - 1]); if (isNumber(this.tokens[end - 1])) look(NUMBER);
        return known[end] = longest;
    }
    private present?: Set<string>;
    /** False when no phrase of the list can stand anywhere, slips included; cheap, because it looks at first words only. */
    mayContain(list: PhraseList): boolean {
        this.present ??= new Set(this.alike.flat());
        for (const word of list.byFirst.keys()) if (this.present.has(word)) return true;
        return false;
    }
    private readonly anywhere = new Map<number, boolean>();
    /** Whether a listed phrase stands between two places; without places, anywhere. */
    has(list: PhraseList, from = 0, to = this.length): boolean {
        const whole = from <= 0 && to >= this.length, known = whole ? this.anywhere.get(list.id) : undefined;
        if (known !== undefined) return known;
        let result = false;
        for (let at = Math.max(0, from); at < Math.min(to, this.length) && !result; at++) {
            const length = this.at(at, list);
            result = length > 0 && (at + length <= to || list.items.some(item => at + item.length <= to && this.matches(at, item, false)));
        }
        if (whole) this.anywhere.set(list.id, result);
        return result;
    }
}

/** Finds a signal from `start`; returns the index after its last word. */
function matchSignal(text: Words, start: number, signal: Signal): number | undefined {
    let end = start;
    for (let index = 0; index < signal.groups.length; index++) {
        const latest = index === 0 ? start : end + signal.gap;
        let length = 0, at = end;
        for (; at <= latest && !(length = text.at(at, signal.groups[index], true)); at++);
        if (!length) return undefined;
        end = at + length;
    }
    return end;
}

/** Someone has it now: "my dad has", "I think I am having a", or words after it such as "right now", "getting worse". */
function isPresent(text: Words, start: number, end: number, v: Vocabulary): boolean {
    for (let at = end; at <= end + 2 && at < text.length; at++) if (text.at(at, v.presentAfter)) return true;
    let at = start;
    for (let step; at > 0 && (step = text.before(at, v.fillers)) && !(text.before(at, v.experience) && !text.before(at - step, v.experience));) at -= step;
    const verb = text.before(at, v.experience);
    if (!verb) return false;
    for (let person = at - verb; person >= Math.max(0, at - verb - 3); person--) if (text.at(person, v.people)) return true;
    return false;
}

/** "an article on ...", "the bill for my ...", "what are the signs of ...": a context word joined to the signal only by linking words. */
function isDocumentReference(text: Words, start: number, v: Vocabulary): boolean {
    let at = start;
    for (let steps = 0; at > 0 && steps < 12; steps++) {
        if (text.before(at, v.context)) return true;
        const signs = text.before(at, v.signs);
        if (signs) return !text.has(v.showing, at - signs - 4, at - signs);
        const step = text.before(at, v.about);
        if (!step) return false;
        at -= step;
    }
    return false;
}

/** The tense of the verb a signal hangs on: "am having [chest pain]", "[my chest hurts]" are present, "had a bad [stroke]" is past. */
function tenseOf(text: Words, start: number, end: number, v: Vocabulary): 'present' | 'past' | undefined {
    for (let at = start; at < end; at++) if (text.at(at, v.presentVerb)) return 'present';
    for (let at = start; at > 0;) {
        const past = text.before(at, v.pastVerb), present = text.before(at, v.presentVerb);
        if (past || present) return present > past ? 'present' : 'past'; // "have got" outweighs "got", "have had" outweighs "have"
        const step = text.before(at, v.fillers) || (isYear(text.tokens[at - 1]) ? 1 : 0);
        if (!step) return undefined;
        at -= step;
    }
    return undefined;
}

const isYear = (word: string | undefined) => /^(?:19|20)\d\d$/.test(word ?? '');
/** A past illness: weeks ago or longer, a year, or resolved. "since last year" and "it still hurts" are not past. */
function isPast(text: Words, start: number, end: number, v: Vocabulary): boolean {
    if (text.before(start, v.pastBefore)) return !text.has(v.ongoing, end, end + 12);
    if (text.at(end, v.presentAfter)) return false;
    const tense = tenseOf(text, start, end, v);
    if (tense === 'present' || text.has(v.ongoing, start - 9, end + 12)) return false;
    const joiner = (at: number) => text.at(at, v.joiners) > 0;
    let from = Math.max(0, start - 9), to = Math.min(text.length, end + 9);
    for (let at = start - 1; at >= from; at--) if (joiner(at)) from = at + 1;
    for (let at = end; at < to; at++) if (joiner(at)) {
        // "I had chest pain and dizziness last week": a clause without a verb of its own still belongs to the first verb.
        if (tense !== 'past' || text.has(v.pastVerb, at + 1, to) || text.has(v.presentVerb, at + 1, to)) to = at;
    }
    return text.has(v.past, end, to) || isYear(text.tokens.slice(end, Math.min(to, end + 6)).find(word => /^\d+$/.test(word)))
        || (tense === 'past' && text.tokens.slice(from, start).some(isYear))
        || (text.has(v.past, from, start) && text.has(v.pastVerb, from, start));
}

function isOnlyMentioned(text: Words, start: number, end: number, signal: Signal, v: Vocabulary): boolean {
    for (let at = Math.max(0, start - 3); at < end; at++) {
        const length = text.at(at, v.harmless);
        if (length && at + length > start) return true;
    }
    if (isDocumentReference(text, start, v)) return true;
    if (signal.strong) return false;
    if (text.at(end, v.documents)) return true;
    if (isPast(text, start, end, v) || text.before(start, v.negation)) return true;
    return text.has(v.context) && !isPresent(text, start, end, v);
}

interface Sentence { whole: Words; pieces: Words[] }
/** Sentences and their pieces between commas. Read once for all languages. */
function sentences(text: string, read: Reader): Sentence[] {
    // Lines are read one by one and joined, because a sentence may be broken over two lines.
    const titled = text.replace(/\b(dr|mr|mrs|ms|prof|st)\.(?=\s)/gi, '$1');
    const joined = /[\n\r]/.test(titled) ? `${titled}\n${titled.replace(/[\n\r]+/g, ' ')}` : titled;
    const seen = new Set<string>();
    return joined.split(/[.!?;:\n\r]+/).flatMap(sentence => {
        if (!sentence.trim() || seen.has(sentence)) return [];
        seen.add(sentence);
        const pieces = sentence.split(/[,()<>"]+/).map(words).filter(tokens => tokens.length).map(tokens => new Words(tokens, read));
        return pieces.length ? [{ pieces, whole: pieces.length === 1 ? pieces[0] : new Words(words(sentence), read) }] : [];
    });
}

/** The pieces of a sentence, further split at joining words such as "but", so one part's billing words cannot hide another part. */
function clausesOf({ pieces }: Sentence, v: Vocabulary, read: Reader): Words[] {
    return pieces.flatMap(piece => {
        const starts = [0];
        for (let at = 1; at < piece.length; at++) if (piece.at(at, v.splitters)) starts.push(at);
        return starts.length === 1 ? [piece] : starts.map((from, i) => new Words(piece.tokens.slice(from, starts[i + 1]), read));
    });
}

/** Longest text examined. Longer text is examined at both ends, so padding cannot push the message out of view. */
const MAX_EXAMINED = 6000;

/** The signals of a language by the first word of their first group, so only those that can start at a word are tried. */
const starters = Object.fromEntries(LANGUAGES.map(language => {
    const index = new Map<string, Signal[]>();
    for (const signal of vocabulary[language].signals) for (const first of signal.groups[0].byFirst.keys()) index.set(first, [...index.get(first) ?? [], signal]);
    return [language, index];
})) as Record<EmergencyLanguage, Map<string, Signal[]>>;

interface Finding { kind?: EmergencyKind; mentioned: boolean }
function find(text: Sentence[], language: EmergencyLanguage, read: Reader): Finding {
    const v = vocabulary[language];
    let found: EmergencyKind | undefined;
    let mentioned = false, refersBack = false;
    // A signal may run across a comma ("chest, pain"): the whole sentence is searched too, for strong signals.
    for (const sentence of text) {
        const { whole } = sentence, clauses = clausesOf(sentence, v, read);
        for (const clause of clauses.length > 1 ? [...clauses, whole] : clauses) {
            refersBack ||= clause.has(v.refersBack);
            const strongOnly = clause === whole && clauses.length > 1;
            const allowed = new Map<Signal, boolean>();
            const applies = (signal: Signal) => {
                let result = allowed.get(signal);
                if (result === undefined) allowed.set(signal, result = !(strongOnly && !signal.strong) && signal.groups.every(group => clause.mayContain(group)) && !(signal.before && !clause.has(signal.before)) && !(signal.unless && clause.has(signal.unless)) && !(signal.unlessInSentence && whole.has(signal.unlessInSentence)));
                return result;
            };
            for (let start = 0; start < clause.length; start++) for (const word of clause.readAt(start)) for (const signal of starters[language].get(word) ?? []) {
                if ((found && signal.kind === 'emergency') || !applies(signal)) continue;
                const end = matchSignal(clause, start, signal);
                if (end === undefined) continue;
                if (isOnlyMentioned(clause, start, end, signal, v)) { mentioned = true; continue; }
                if (signal.kind === 'self_harm' && !(signal.injury && whole.has(v.accident))) return { kind: 'self_harm', mentioned: true };
                found = 'emergency';
            }
        }
    }
    const kind = found ?? (mentioned && refersBack ? 'emergency' : undefined);
    return { kind, mentioned: mentioned || !!kind };
}

/** How many everyday words of a language the text has; decides the answer's language when several match. */
function familiarity(tokens: string[], v: Vocabulary): number {
    const common = new Set([v.people, v.experience, v.fillers].flatMap(list => list.items).filter(item => item.length === 1).map(([word]) => word));
    return tokens.filter(token => common.has(token)).length;
}

const examined = (message: string) => message.length > MAX_EXAMINED ? `${message.slice(0, MAX_EXAMINED / 2)}\n${message.slice(-MAX_EXAMINED / 2)}` : message;

/** What kind of emergency the text describes, or undefined. Any language may match; the text's own language answers. */
export function detectEmergency(message: unknown): EmergencyMatch | undefined {
    if (typeof message !== 'string' || !message.trim()) return undefined;
    const text = examined(message), read = createReader(), parts = sentences(text, read);
    const matches = LANGUAGES.flatMap(language => { const { kind } = find(parts, language, read); return kind ? [{ kind, language }] : []; });
    if (!matches.length) return undefined;
    const tokens = words(text);
    const [best] = matches.map(match => ({ match, score: familiarity(tokens, vocabulary[match.language]) })).sort((a, b) => b.score - a.score);
    return { kind: matches.some(match => match.kind === 'self_harm') ? 'self_harm' : 'emergency', language: best.match.language };
}

/** Whether the text names an emergency condition at all, also a past one or one in a question: its answer then carries the line. */
export function mentionsEmergency(message: string): boolean {
    const read = createReader(), parts = sentences(examined(message), read);
    return LANGUAGES.some(language => find(parts, language, read).mentioned);
}

/**
 * The same for a follow-up in a conversation: "he is having it now" says nothing alone, so a message that points back is
 * read together with the person's earlier messages.
 */
export function detectEmergencyInContext(message: string, earlier: string[]): EmergencyMatch | undefined {
    if (!earlier.length) return undefined;
    const text = new Words(words(message.slice(0, MAX_EXAMINED)), createReader());
    if (!LANGUAGES.some(language => text.has(vocabulary[language].refersBack))) return undefined;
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
