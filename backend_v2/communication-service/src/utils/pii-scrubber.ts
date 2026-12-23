/**
 * Removes personal details from free text before it reaches a model provider, a log or the assistant's history, in the
 * languages the assistant supports (English, German, French, Spanish). Pattern matching is a safety net, not a guarantee:
 * a name or place written without any of the usual signs stays. Ordinary medical numbers (120/80, 38.5, 1000-2000 mg)
 * must survive, because an answer built on "[REDACTED]" readings would mislead.
 */
const MONTHS = 'jan(?:uary|uar|vier)?|j[aä]nner|ene(?:ro)?|feb(?:ruary|ruar|rero)?|f[eé]vr(?:ier)?|mar(?:ch|s|zo)?|m[aä]rz|apr(?:il)?|avr(?:il)?|abr(?:il)?|may|mai|mayo|june?|juni|juin|junio|july?|juli|juillet|julio|aug(?:ust)?|ao[uû]t|ago(?:sto)?|sep(?:t|tember|tembre|tiembre)?|oct(?:ober|obre|ubre)?|okt(?:ober)?|nov(?:ember|embre|iembre)?|dec(?:ember)?|dez(?:ember)?|d[eé]c(?:embre)?|dic(?:iembre)?';
/** A unit after a number range: "1000-2000 mg" is a dose, not a phone number. */
const UNIT_AFTER = /^\s*(?:mg|mcg|µg|ug|g|kg|ml|l|dl|iu|i\.?u\.?|ie|units?|einheiten|k?cal|kcal|calor|steps|schritte|bpm|mmhg|mmol|cells|\/|%|°)/i;

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const URL = /\b(?:https?|ftp|file):\/\/[-A-Z0-9+&@#/%?=~_|!:,.;]*[-A-Z0-9+&@#/%=~_|]/ig;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/gi;
const LABELLED_ID = /(?<![\p{L}\d])(mrn|nhs number|(?:medical |health |patient )?record (?:number|no\.?|id)|patient (?:id|number|no\.?)|(?:kranken)?akten(?:nummer|zeichen)|patienten(?:nummer|-?id)|versicherten(?:nummer|-?nr\.?)|num[eé]ro de (?:dossier|patient|s[eé]curit[eé] sociale)|n[uú]mero de (?:historia(?: cl[ií]nica)?|paciente|expediente))((?:\s*(?::|#|=|\bis\b|\bist\b|\best\b|\bes\b))*\s*)((?=[A-Z-]{0,8}\d)[A-Z0-9][A-Z0-9-]{2,24}(?: \d{2,4}){0,3})/giu;
const SSN = /\b\d{3}[- ]\d{2}[- ]\d{4}\b/g;
const ISO_DATE = /\b(?:19|20)\d{2}([-/.])\d{1,2}\1\d{1,2}(?!\d)(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?/g;
const NUMERIC_DATE = /(?<![\d.,/-])(\d{1,2})([-/.])(\d{1,2})\2(?:\d{4}|\d{2})(?![\d/-]|\.\d)/g;
const WRITTEN_DATE = new RegExp(`(?<![\\p{L}\\d])(?:\\d{1,2}(?:st|nd|rd|th|er|\\.)? (?:of |de )?(?:${MONTHS})\\.?,? (?:de |del )?(?:(?:19|20)\\d{2}|['’]?\\d{2}(?= *(?:$|[^\\s\\p{L}\\d:%/])))|(?:${MONTHS})\\.? \\d{1,2}(?:st|nd|rd|th)?,? (?:19|20)\\d{2})(?!\\d)`, 'giu');
const IP_ADDR = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
const CREDIT_CARD = /\b(?:\d[ -]*?){13,16}\b/g;
/** +49 30 1234..., 0044 ..., and national numbers that start with 0; never a later group of a card number. */
const PHONE_PREFIXED = /(?<![\p{L}\d.,/+])(?<!\d[ -])(?:\+\d|\(?0\d)(?:[ ().-]{0,2}\d){6,14}(?![\d/])/gu;
/** Other groupings: (212) 555-0147, 612 345 678, 5551234567. Six joined digits are treated as a one-time code. */
const PHONE = /(?<![\d.,/])(?:\(?\d{2,5}\)?[ .-]{0,2})?\d{3,4}[ .-]?\d{3,4}(?![\d/]|[.,]\d)/g;

const PARTICLES = 'van|von|der|den|de|del|della|la|le|da|dos|di|bin|ibn|al|el|zu|zur';
const NAME_LABEL = /(?<![\p{L}\d])((?:my|his|her|their|(?:my )?\p{L}{2,12}['’]s) (?:full |first |last )?name(?: is|['’]s)|my name['’]s|(?:patient|full|last|first)? ?name ?:|ich hei(?:ß|ss)e|mein name ist|je m['’]appelle|mon nom est|me llamo|mi nombre es)(\s+)([\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,5})/giu;
/** "I'm Jane Roe", "this is Jane Roe", "my daughter Emma Roe", "Dr. Emma Roe": two capitalised words after a sign of a person. */
const NAME_AFTER_SIGN = /(?<![\p{L}\d])((?:[Ii]['’]?m|[Ii] am|[Tt]his is|[Ii]ch bin|[Jj]e suis|[Ss]oy|(?:[Mm]y|[Mm]ein|[Mm]eine|[Mm]on|[Mm]a|[Mm]i) (?:daughter|son|wife|husband|mother|father|mom|mum|dad|brother|sister|partner|friend|child|baby|Tochter|Sohn|Frau|Mann|Mutter|Vater|Bruder|Schwester|fille|fils|femme|mari|m[eè]re|p[eè]re|fr[eè]re|s[oœ]eur|hija|hijo|esposa|esposo|madre|padre|hermano|hermana)|(?:Mr|Mrs|Ms|Miss|Dr|Prof|Herr|Frau|Madame|Monsieur|Mme|Se[nñ]ora?)\.?),? )(\p{Lu}[\p{Ll}'’-]+(?: (?:van|von|der|den|de|del|della|la|le|di|al|el))*(?: \p{Lu}[\p{L}'’-]+){1,3})/gu;
/** Capitalised pairs after such a sign that are not a person. */
const NOT_A_PERSON = /\b(?:MediConnect|Premium|Plus|English|German|French|Spanish|American|Health|Records|Appointments|Billing|Settings|Type|Covid)\b/;
/** Words that follow "my name is" without being a name, or that end a name written in lower case. */
const NOT_A_NAME = new Set(('wrong incorrect incorrectly misspelled misspelt spelled spelt written missing not no shown showing displayed on in at the a an and i im but my please is was has have had changed different same correct also so because with from for to of or '
    + 'here there now not, falsch nicht richtig und ich aber geschrieben fehlt im auf mal pas incorrect et je mais écrit est sur y yo pero mal está no incorrecto escrito en con tengo quiero ich habe brauche').split(/\s+/));

function scrubName(whole: string, label: string, space: string, rest: string): string {
    const parts = rest.split(/(\s+)/);
    let kept = 0, names = 0;
    for (let i = 0; i < parts.length; i += 2) {
        const word = parts[i], lower = word.toLowerCase();
        const particle = names > 0 && new RegExp(`^(?:${PARTICLES})$`).test(lower);
        if (!particle && NOT_A_NAME.has(lower)) break;
        // Capitalised words belong to the name; in lower case only a first and last name are taken.
        if (!particle && !/^\p{Lu}/u.test(word) && names >= 2) break;
        if (!particle && names >= 4) break;
        if (!particle) { names++; kept = i + 1; }
    }
    return names ? `${label}${space}[REDACTED_NAME]${parts.slice(kept).join('')}` : whole;
}

// No i flag here: with it \p{Lu} would match lower case too.
const EN_CAPITALISED = /(?<![\p{L}\d.,/-])\d{1,5}[A-Za-z]?,? (?:(?:\p{Lu}[\p{L}'’.-]*|\d{1,3}(?:st|nd|rd|th)) ){1,4}(?:[Ss]treet|[Aa]venue|[Bb]oulevard|[Rr]oad|[Ll]ane|[Dd]rive|[Cc]ourt|[Pp]lace|[Ss]quare|[Tt]errace|[Cc]lose|[Cc]rescent|[Ww]ay|[Hh]ighway|St|Ave|Blvd|Rd|Ln|Ct|Pl|Dr(?!\.? \p{Lu}))\b\.?(?:,? (?:[Aa]pt|[Aa]partment|[Ff]lat|[Uu]nit|[Ss]uite|#)\.? ?\w{1,5})?/gu;
const EN_LOWER = /(?<![\p{L}\d.,/-])\d{1,5}[a-z]? (?!(?:days?|weeks?|months?|years?|hours?|minutes?|times?|mg|ml|tablets?|pills?|km|miles?|people|of|on|in|at|to|and|or|the|a)\b)[\p{L}'’-]+(?: [\p{L}'’-]+)? (?:street|avenue|boulevard|road|lane)\b/giu;
const DE_ADDRESS = /(?<![\p{L}\d])(?:(?:\p{L}[\p{L}-]{1,40} ){0,2}?(?:\p{L}[\p{L}-]{0,40})?(?:stra(?:ß|ss)e|(?<=\p{L})str\.|(?<= )str\.)) ?\d{1,4} ?(?:[a-z]\b)?/giu;
const DE_ADDRESS_OTHER = /(?<![\p{L}\d])\p{Lu}[\p{L}-]{2,40}(?:weg|platz|allee|gasse|ring|damm|ufer) \d{1,4} ?(?:[a-z]\b)?/gu;
const FR_ADDRESS = /(?<![\p{L}\d.,/-])\d{1,4}(?: ?(?:bis|ter))?,? (?:[Rr]ue|[Aa]venue|[Bb]oulevard|[Bb]d|[Pp]lace|[Cc]hemin|[Aa]ll[eé]e|[Ii]mpasse|[Qq]uai|[Rr]oute) (?:(?:de|du|des|la|le|les) |[ld]['’]){0,3}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+){0,3}/gu;
const ES_ADDRESS = /(?<![\p{L}\d])(?:calle|avenida|avda\.?|plaza|paseo|carretera|camino) (?:[\p{L}'’-]{1,30} ?){1,5}, ?(?:n[º°.]{1,2} ?)?\d{1,4}\b|(?<![\p{L}\d])(?:calle|avenida|avda\.?|plaza|paseo|carretera|camino) (?:[\p{L}'’-]{1,30} ){1,5}(?:n[º°.]{1,2} ?)?\d{1,4}\b/giu;

const MAX_LENGTH = 10000;
const shorten = (text: string, maxLength = MAX_LENGTH): string => !text ? "" : text.length > maxLength ? text.substring(0, maxLength) + "...[TRUNCATED]" : text;

const validDay = (a: string, b: string) => [a, b].every(value => Number(value) >= 1 && Number(value) <= 31) && Math.min(Number(a), Number(b)) <= 12;
/** ISO 13616 check digits, so an ordinary lower-case phrase is never taken for an account number. */
function isIban(value: string): boolean {
    const compact = value.replace(/ /g, '').toUpperCase();
    if (compact.length < 15 || compact.length > 34) return false;
    let remainder = 0;
    for (const char of compact.slice(4) + compact.slice(0, 4)) for (const digit of String(parseInt(char, 36))) remainder = (remainder * 10 + Number(digit)) % 97;
    return remainder === 1;
}
/**
 * Patient-doctor chat keeps the narrower rule set it always had. Both sides know each other, the text is stored encrypted,
 * and removing a written date ("come back on 2026-01-15") or an address from it would change what the doctor said.
 */
const CHAT_PATTERNS: [RegExp, string][] = [
    [SSN, "[REDACTED_ID]"], [CREDIT_CARD, "[REDACTED_PAYMENT]"],
    [/(?:(?:\+|00)[1-9]\d{0,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{3,4}\b/g, "[REDACTED_CONTACT]"],
    [EMAIL, "[REDACTED_EMAIL]"], [URL, "[REDACTED_URL]"], [IP_ADDR, "[REDACTED_IP]"],
    [/\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/g, "[REDACTED_DATE]"],
];
export const scrubChatText = (text: string): string => CHAT_PATTERNS.reduce((value, [pattern, token]) => value.replace(pattern, token), shorten(text));

const digitsIn = (value: string) => value.replace(/\D/g, '').length;

/** `maxLength` null: the caller bounds the text itself (a cut model prompt would lose the question or the answer at its end). */
export function scrubPII(text: string, maxLength: number | null = MAX_LENGTH): string {
    return (maxLength === null ? text ?? '' : shorten(text, maxLength))
        .replace(EMAIL, "[REDACTED_EMAIL]")
        .replace(URL, "[REDACTED_URL]")
        .replace(IBAN, match => isIban(match) || (match === match.toUpperCase() && digitsIn(match) >= 10) ? "[REDACTED_PAYMENT]" : match)
        .replace(LABELLED_ID, "$1$2[REDACTED_ID]")
        .replace(SSN, "[REDACTED_ID]")
        .replace(ISO_DATE, "[REDACTED_DATE]")
        .replace(NUMERIC_DATE, (match, first, _separator, second) => validDay(first, second) ? "[REDACTED_DATE]" : match)
        .replace(WRITTEN_DATE, "[REDACTED_DATE]")
        .replace(NAME_LABEL, scrubName)
        .replace(NAME_AFTER_SIGN, (match, sign, name) => NOT_A_PERSON.test(name) ? match : `${sign}[REDACTED_NAME]`)
        .replace(DE_ADDRESS, "[REDACTED_ADDRESS]").replace(DE_ADDRESS_OTHER, "[REDACTED_ADDRESS]")
        .replace(FR_ADDRESS, "[REDACTED_ADDRESS]").replace(ES_ADDRESS, "[REDACTED_ADDRESS]")
        .replace(EN_CAPITALISED, "[REDACTED_ADDRESS]").replace(EN_LOWER, "[REDACTED_ADDRESS]")
        .replace(IP_ADDR, "[REDACTED_IP]")
        .replace(PHONE_PREFIXED, "[REDACTED_CONTACT]")
        .replace(CREDIT_CARD, "[REDACTED_PAYMENT]")
        .replace(PHONE, (match, offset: number, whole: string) =>
            (digitsIn(match) >= 7 || /^\d{6}$/.test(match)) && !UNIT_AFTER.test(whole.slice(offset + match.length, offset + match.length + 12))
                ? "[REDACTED_CONTACT]" : match);
}
