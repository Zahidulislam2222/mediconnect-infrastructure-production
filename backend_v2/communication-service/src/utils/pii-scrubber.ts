/**
 * Removes personal details from free text before it reaches a model provider, a log or the assistant's history, in the
 * languages the assistant supports (English, German, French, Spanish). Pattern matching is a safety net, not a guarantee:
 * a name or place written without any of the usual signs stays. Ordinary medical numbers (120/80, 38.5, 1000-2000 mg)
 * must survive, because an answer built on "[REDACTED]" readings would mislead.
 *
 * Three uses: scrubPII for any text (also whole prompts), scrubUserText for what a person typed to the assistant or the
 * symptom checker (it also looks for names), scrubChatText for patient-doctor chat.
 */
import { assistantKnowledge, guessLanguage } from './assistant-content';
import capitalised from '../content/capitalised-words.json';
import { isMedicineWord } from './medicine-names';

const MONTHS = 'jan(?:uary|uar|vier)?|j[aä]nner|ene(?:ro)?|feb(?:ruary|ruar|rero)?|f[eé]vr(?:ier)?|mar(?:ch|s|zo)?|m[aä]rz|apr(?:il)?|avr(?:il)?|abr(?:il)?|may|mai|mayo|june?|juni|juin|junio|july?|juli|juillet|julio|aug(?:ust)?|ao[uû]t|ago(?:sto)?|sep(?:t|tember|tembre|tiembre)?|oct(?:ober|obre|ubre)?|okt(?:ober)?|nov(?:ember|embre|iembre)?|dec(?:ember)?|dez(?:ember)?|d[eé]c(?:embre)?|dic(?:iembre)?';
/** A unit after a number range: "1000-2000 mg" is a dose, not a phone number. */
const UNIT_AFTER = /^\s*(?:(?:mg|mcg|µg|ug|g|kg|ml|cl|l|dl|iu|i\.?u\.?|i\.?e\.?|units?|einheiten|unit[eé]s?|unidades|k?cal|calor[a-z]*|steps|schritte|pas|pasos|bpm|mmhg|mmol|cells|per|pro|par|por|tablets?|pills?|drops?|puffs?|tabletten|comprim[a-z]+|times|days?|weeks?|hours?)(?![\p{L}\d])|\/|%|°)/iu;
/** Numbers after such a word are measurements ("glucose was 110 125 130"), not a phone or card number. */
const READING_BEFORE = /(?<!\p{L})(?:fevers?|temps?|temperatures?|peak flows?|flows?|oxygen|saturations?|sats|spo2|bpm|measure(?:d|ments?)|scores?|fieber|temperatur(?:en)?|sauerstoff(?:werte?)?|s[aä]ttigung|fi[eè]vre|temp[eé]ratures?|d[eé]bits?|oxyg[eè]ne|fiebre|calentura|temperaturas?|saturaci[oó]n|ox[ií]geno|flujos?|readings?|levels?|values?|counts?|glucose|sugars?|pressure|bp|pulse|heart rate|platelets?|weights?|cholesterol|results?|blutzucker|blutdruck|puls|werte?|gewicht|thrombozyten|glyc[eé]mie|tension|pouls|poids|valeurs?|plaquettes|glucosa|az[uú]car|presi[oó]n|pulso|peso|valores?|plaquetas)(?!\p{L})(?<between>[^.!?\n]{0,60})$/iu;
/** "I have a fever, call me at 612 345 678": after such a word a number is a phone number again. */
const CONTACT_WORD = /(?<!\p{L})(?:call|phone|telephone|tel|ring|text|sms|whatsapp|mobile|cell|contact|reach|number|anrufen|ruf\p{L}*|telefon\p{L}*|handy\p{L}*|mobil|erreich\p{L}*|nummer|appele[rz]|appelle|t[eé]l\p{L}*|portable|joindre|num[eé]ro|ll[aá]m\p{L}*|tel[eé]fono|m[oó]vil|celular|n[uú]mero)(?!\p{L})/iu;
/** Only such words stand between the two: "glucose was around 110 125 130", "results of today: 610 580 605". */
const LINKED = /^(?:[\s:=,;(~-]|(?<!\p{L})(?:readings?|levels?|values?|counts?|results?|werte?|valeurs?|valores?|average|was|were|is|are|of|at|about|around|between|from|and|today|yesterday|now|war|waren|ist|sind|lag|lagen|bei|von|zwischen|etwa|heute|gestern|[eé]tait|[eé]taient|est|sont|de|entre|environ|hier|era|eran|es|son|fue|unos|hoy|ayer|on|this|last|past|week|month|morning|evening|night|diese|dieser|letzte|woche|monat|morgen|abend|am|ce|cette|semaine|mois|matin|soir|cet|le|esta|semana|mes|ma[nñ]ana|noche|el|monday|tuesday|wednesday|thursday|friday|saturday|sunday|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?!\p{L}))*$/iu;
/** Grouped like a phone number: with an area code in brackets, a group that starts with 0, or 3-3-4. */
const PHONE_FORM = /\(|(?<!\d)0\d|(?<!\d)\d{3}[ .-]?\d{3}[ .-]?\d{4}(?!\d)/;
/** Numbers right after a word like "glucose", or further away in the same part of the sentence when all of them could be one. */
const isReading = (before: string, digits: string): boolean => {
    const found = READING_BEFORE.exec(before);
    if (!found || CONTACT_WORD.test(found.groups!.between) || PHONE_FORM.test(digits)) return false;
    return LINKED.test(found.groups!.between) || !/[,;]/.test(found.groups!.between) && (digits.match(/\d+/g) ?? []).every(group => Number(group) <= 500);
};
/** A six-digit number is taken for a one-time code only next to one of these words, or when it is the whole text. */
const CODE_WORD = /\b(?:code|codes|otp|pin|passcode|token|verification|sms|c[oó]digo|kode|best[aä]tigungscode)\b/iu;

const EMAIL = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const URL = /\b(?:https?|ftp|file):\/\/[-A-Z0-9+&@#/%?=~_|!:,.;]*[-A-Z0-9+&@#/%=~_|]/ig;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/gi;
const LABELLED_ID = /(?<![\p{L}\d])(mrn|(?:member(?:ship)?|customer|client|policy|insurance|account|case|subscriber) (?:id|number|no\.?|nr\.?)|(?:kunden|mitglieds|versicherungs|konto|vertrags)-?(?:nummer|nr\.?)|num[eé]ro (?:de |d['’])?(?:client|membre|adh[eé]rent|police|compte|contrat)|n[uú]mero de (?:cliente|socio|socia|miembro|p[oó]liza|cuenta)|nhs number|(?:medical |health |patient )?record (?:number|no\.?|id)|patient (?:id|number|no\.?)|(?:kranken)?akten(?:nummer|zeichen)|patienten(?:nummer|-?id)|versicherten(?:nummer|-?nr\.?)|num[eé]ro de (?:dossier|patient|s[eé]curit[eé] sociale)|n[uú]mero de (?:historia(?: cl[ií]nica)?|paciente|expediente))((?:\s*(?::|#|=|\bis\b|\bist\b|\best\b|\bes\b))*\s*)((?=[A-Z-]{0,8}\d)[A-Z0-9][A-Z0-9-]{2,24}(?: \d{2,4}){0,3})/giu;
const SSN = /\b\d{3}([-. ])\d{2}\1\d{4}\b/g;
const ISO_DATE = /\b(?:19|20)\d{2}([-/.])\d{1,2}\1\d{1,2}(?!\d)(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?/g;
const NUMERIC_DATE = /(?<![\d.,/-])(\d{1,2})([-/.])(\d{1,2})\2(?:\d{4}|\d{2})(?![\d/-]|\.\d)/g;
const WRITTEN_DATE = new RegExp(`(?<![\\p{L}\\d])(?:\\d{1,2}(?:st|nd|rd|th|er|\\.)? (?:of |de )?(?:${MONTHS})\\.?,? (?:de |del )?(?:(?:19|20)\\d{2}|['’]?\\d{2}(?= *(?:$|[^\\s\\p{L}\\d:%/])))|(?:${MONTHS})\\.? \\d{1,2}(?:(?:st|nd|rd|th)?,? (?:19|20)\\d{2}|(?:st|nd|rd|th),? ['’]?\\d{2}(?= *(?:$|[^\\s\\p{L}\\d:%/]))))(?!\\d)`, 'giu');
const IP_ADDR = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
const CREDIT_CARD = /\b(?:\d[ -]*?){13,16}\b/g;
const CARD_GROUPS = /^\d{4}([ -]?)\d{4}\1\d{4}\1\d{1,4}$/;
/** Any grouping of 13 to 19 digits; used together with the check digit. */
const CARD_CANDIDATE = /(?<![\d.])\d(?:[ .-]?\d){12,18}(?![\d]|\.\d)/g;
/** +49 30 1234..., 0044 ..., and national numbers that start with 0; never a later group of a card number. */
const PHONE_PREFIXED = /(?<![\p{L}\d.,/+])(?<!\d[ -])(?:\+\d|\(?0\d)(?:[ ().-]{0,2}\d){6,14}(?![\d/])/gu;
/** Other groupings: (212) 555-0147, 612 345 678, 5551234567. Six joined digits are treated as a one-time code. */
const PHONE = /(?<![\d.,/])(?:\(?\d{2,5}\)?[ .-]{0,2})?\d{3,4}[ .-]?\d{3,4}(?![\d/]|[.,]\d)/g;

const PARTICLES = 'van|von|der|den|de|del|della|la|le|da|dos|di|bin|ibn|al|el|zu|zur';
const NAME_LABEL = /(?<![\p{L}\d])((?:my|his|her|their|(?:my )?\p{L}{2,12}['’]s) (?:full |first |last )?name(?: is|['’]s)|my name['’]?s|i(?:['’]?m| am) called|(?:patient|full|last|first)? ?name ?:|ich hei(?:ß|ss)e|mein name ist|je m['’]?appelle|mon nom est|me llamo|mi nombre es)(\s+)([\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,5})/giu;
/** "I'm Jane Roe", "this is Jane Roe", "my daughter Emma Roe", "Dr. Emma Roe": two capitalised words after a sign of a person. */
const NAME_AFTER_SIGN = /(?<![\p{L}\d])((?:[Ii]['’]?m|[Ii] am|[Tt]his is|[Ii]ch bin|[Jj]e suis|[Ss]oy|(?:[Mm]y|[Mm]ein|[Mm]eine|[Mm]on|[Mm]a|[Mm]i) (?:daughter|son|wife|husband|mother|father|mom|mum|dad|brother|sister|partner|friend|child|baby|Tochter|Sohn|Frau|Mann|Mutter|Vater|Bruder|Schwester|fille|fils|femme|mari|m[eè]re|p[eè]re|fr[eè]re|s[oœ]eur|hija|hijo|esposa|esposo|madre|padre|hermano|hermana)|(?:Mr|Mrs|Ms|Miss|Dr|Prof|Herr|Frau|Madame|Monsieur|Mme|Se[nñ]ora?)\.?),? )(\p{Lu}[\p{Ll}'’-]+(?: (?:van|von|der|den|de|del|della|la|le|di|al|el))*(?: \p{Lu}[\p{L}'’-]+){1,3})/gu;
/** After these signs a condition is as likely as a name: "I'm called allergic", "my names tingling". */
const LOOSE_NAME_SIGN = /names$|called$/i;
/** Capitalised pairs after such a sign that are not a person. */
const NOT_A_PERSON = /\b(?:MediConnect|Premium|Plus|English|German|French|Spanish|American|Health|Records|Appointments|Billing|Settings|Type|Covid)\b/;
/** Words that follow "my name is" without being a name, or that end a name written in lower case. */
const NOT_A_NAME = new Set(('are back by up out again every wrong incorrect incorrectly misspelled misspelt spelled spelt written missing not no shown showing displayed on in at the a an and i im but my please is was has have had changed different same correct also so because with from for to of or '
    + 'here there now not, falsch nicht richtig und ich aber geschrieben fehlt im auf mal pas incorrect et je mais écrit est sur y yo pero mal está no incorrecto escrito en con tengo quiero ich habe brauche').split(/\s+/));

function scrubName(whole: string, label: string, space: string, rest: string): string {
    const parts = rest.split(/(\s+)/);
    const loose = LOOSE_NAME_SIGN.test(label);
    let kept = 0, names = 0;
    for (let i = 0; i < parts.length; i += 2) {
        const word = parts[i], lower = word.toLowerCase();
        const particle = names > 0 && new RegExp(`^(?:${PARTICLES})$`).test(lower);
        if (!particle && NOT_A_NAME.has(lower)) break;
        if (!particle && loose && (isMedical(word) || isSymptom(word) || (word === lower && (known(word) || AFTER_I_AM.has(lower) || (!names && /(?:ing|ed|ous|ful|able|less|ness|ment|tion|ic)$/.test(word)))))) break;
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
const DE_ADDRESS_OTHER = /(?<![\p{L}\d])\p{Lu}[\p{L}-]{2,40}(?:weg|platz|allee|gasse|ring|damm|ufer|stieg|stiege|steig|pfad|chaussee|promenade|twiete|graben|kamp) \d{1,4}(?:\/\d{1,4}){0,2}(?!\d) ?(?:[a-z]\b)?/gu;
/** "Ich wohne Am Alten Markt 9": after such a sign any capitalised words with a number are an address, whatever the street is called. */
const DE_ADDRESS_AFTER_SIGN = /(?<![\p{L}\d])((?:[Ww]ohn(?:e|en|t|haft)|(?:[Ii]ch|[Ww]ir|[Ee]r|[Ss]ie) leb(?:e|en|t)|[Aa]dresse(?: ist)?:?|[Aa]nschrift(?: ist)?:?) (?:(?:im|in der|in den|am|an der|auf der|auf dem|zum|zur|beim|bei) )?)(?:(?:Am|Im|An der|In der|Auf der|Auf dem|Zum|Zur|Beim) )?\p{Lu}[\p{L}-]{2,40}(?: \p{Lu}[\p{L}-]{1,40}){0,2} \d{1,4}(?:\/\d{1,4}){0,2}(?!\d)(?: ?[a-z](?!\p{L}))?/gu;
/** Words with a number that are no street: "Blutdruckanstieg 180", "Einstieg 25 mg", "Behandlungspfad 2", "Stockwerk 4". Losing a reading or a dose is worse than keeping a street. */
const NOT_A_STREET = /(?<!\p{L})(?:[\p{L}-]*(?:(?:an|ein|ab|aus|um|auf)stiege?|(?:behandlungs|therapie|versorgungs|diagnose|patienten|leit|klinik)-?pfad|(?:vaginal|verh[uü]tungs|hormon|pessar|becken|zahn)-?ring|(?:infusions|zugangs|atem|harn|luft|gallen|infektions|[uü]bertragungs)-?weg|(?:arbeits|schlaf|sitz|liege|warte|therapie|behandlungs|intensiv)-?platz)|stockwerk|stock|etage|zimmer|raum|station|zeit|stress|di[aä]t|stufe|pflegegrad|pflegestufe|typ|grad|phase|stadium) \d/iu;
/** After the number: a measure or a scale in German, besides UNIT_AFTER. */
const GERMAN_MEASURE_AFTER = /^\s*(?:(?:grad|prozent|(?:zu|von|bis) \d+|mal|meter|kilo(?:gramm|meter|kalorien)?|gramm|milligramm|liter|punkte?n?|schl[aä]ge|jahre?n?|monate?n?|wochen?|tage?n?|stunden?|minuten?|sekunden?|std|min|km|cm|mm|m|treppen?|stock)(?![\p{L}\d]))/iu;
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
/** The check digit of payment cards (Luhn), so a row of readings is not taken for a card. */
function isCardNumber(value: string): boolean {
    const digits = value.replace(/\D/g, '');
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
        let digit = Number(digits[digits.length - 1 - i]);
        if (i % 2 && (digit *= 2) > 9) digit -= 9;
        sum += digit;
    }
    return digits.length >= 13 && /[1-9]/.test(digits) && sum % 10 === 0;
}
const digitsIn = (value: string) => value.replace(/\D/g, '').length;
const unitFollows = (whole: string, end: number) => UNIT_AFTER.test(whole.slice(end, end + 16));
/** `address` ends at `end` in `whole`: a street and number, and not a reading, a dose, a duration or a place in a building. */
const isStreet = (address: string, whole: string, end: number) => {
    if (NOT_A_STREET.test(address) || isMedical(address) || isSymptom(address)) return false;
    // "200 m" is a distance, "7 m" can be a house: a single letter belongs to a small number.
    const [, number, letter] = /(\d+) ?([a-z]?) ?$/i.exec(address) ?? [];
    if (letter && Number(number) >= 50 && /^[mgl]$/.test(letter) && /\d /.test(address)) return false;
    const after = whole.slice(end, end + 20);
    return !(UNIT_AFTER.test(after) && !after.startsWith('/')) && !GERMAN_MEASURE_AFTER.test(after);
};

/**
 * Patient-doctor chat (D-30). Both sides know each other and the text is stored encrypted; what is removed here is lost for
 * both, and nobody is told. So a dose, amount, reading, date, name or place is never touched. Removed are only: e-mail
 * addresses, links, separated social security numbers, card numbers with a valid check digit, and phone numbers that start
 * with + or 00 or follow a word such as "call" or "phone", never when a unit follows. Anything uncertain stays.
 */
const PHONE_INTERNATIONAL = /(?<![\p{L}\d.,/+])(?:\+|00)[1-9](?:[ ().-]{0,2}\d){6,14}(?![\d/])/gu;
const PHONE_INTRODUCED = /(?<![\p{L}\d])((?:phone|telephone|tel|cell|mobile|call|text|ring|whatsapp|fax|telefon|handy|mobil|anrufen|ruf(?:en|t)?|t[eé]l[eé]phone|t[eé]l|appele[rz]|appelle|portable|tel[eé]fono|m[oó]vil|celular|ll[aá]m(?:e|a|ar)(?:me|nos)?)(?:[\s:.#-]|(?<!\p{L})(?:me|us|back|at|on|under|number|no|nr|is|my|sie|mich|uns|an|unter|nummer|ist|moi|nous|au|sur|num[eé]ro|est|n[uú]mero|es|al|en)(?!\p{L})){0,8})(\(?\d(?:[ ().-]{0,2}\d){6,14})(?![\d/]|[.,]\d)/giu;
/** "2026-01-15", "15.01.2027", "0800-2200" after such a word are a date or times. */
const DATE_OR_TIMES = /^(?:\d{4}[-. ]\d{1,2}[-. ]\d{1,2}|\d{1,2}[-. ]\d{1,2}[-. ]\d{4}|(?:[01]\d|2[0-3])[0-5]\d ?- ?(?:[01]\d|2[0-4])[0-5]\d)$/;
export function scrubChatText(text: string): string {
    return shorten(text)
        .replace(EMAIL, "[REDACTED_EMAIL]")
        .replace(URL, "[REDACTED_URL]")
        .replace(SSN, (match, separator) => separator === '.' ? match : "[REDACTED_ID]")
        .replace(CARD_CANDIDATE, match => isCardNumber(match) ? "[REDACTED_PAYMENT]" : match)
        .replace(PHONE_INTERNATIONAL, (match, offset: number, whole: string) => unitFollows(whole, offset + match.length) ? match : "[REDACTED_CONTACT]")
        .replace(PHONE_INTRODUCED, (match, sign, number, offset: number, whole: string) =>
            DATE_OR_TIMES.test(number) || unitFollows(whole, offset + match.length) ? match : `${sign}[REDACTED_CONTACT]`);
}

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
        .replace(NAME_AFTER_SIGN, (match, sign: string, name: string, _offset: number, whole: string) => NOT_A_PERSON.test(name)
            // "im" is "I'm" in English and "in the" in German: "Schmerzen im Knie Ellenbogen".
            || /^(?:i['’]?m|i am|je suis|ich bin|soy),? $/i.test(sign) && isSymptom(name) || /^im $/i.test(sign) && guessLanguage(whole) === 'de' || isMedical(name) || isMedicineWord(foldWord(name.split(' ')[0])) ? match : `${sign}[REDACTED_NAME]`)
        .replace(DE_ADDRESS, "[REDACTED_ADDRESS]")
        .replace(DE_ADDRESS_OTHER, (match, offset: number, whole: string) => isStreet(match, whole, offset + match.length) ? "[REDACTED_ADDRESS]" : match)
        .replace(DE_ADDRESS_AFTER_SIGN, (match, sign: string, offset: number, whole: string) =>
            isStreet(match.slice(sign.length), whole, offset + match.length) ? `${sign}[REDACTED_ADDRESS]` : match)
        .replace(FR_ADDRESS, "[REDACTED_ADDRESS]").replace(ES_ADDRESS, "[REDACTED_ADDRESS]")
        .replace(EN_CAPITALISED, "[REDACTED_ADDRESS]").replace(EN_LOWER, "[REDACTED_ADDRESS]")
        .replace(IP_ADDR, "[REDACTED_IP]")
        .replace(PHONE_PREFIXED, "[REDACTED_CONTACT]")
        .replace(CARD_CANDIDATE, match => isCardNumber(match) ? "[REDACTED_PAYMENT]" : match)
        // Without a valid check digit it still counts as a (mistyped) card when written like one.
        .replace(CREDIT_CARD, match => CARD_GROUPS.test(match) ? "[REDACTED_PAYMENT]" : match)
        .replace(PHONE, (match, offset: number, whole: string) => {
            if (unitFollows(whole, offset + match.length) || isReading(whole.slice(Math.max(0, offset - 80), offset), match)) return match;
            if (/^\d{6}$/.test(match)) return whole.trim() === match || CODE_WORD.test(whole.slice(Math.max(0, offset - 40), offset + match.length + 40)) ? "[REDACTED_CONTACT]" : match;
            return digitsIn(match) >= 7 ? "[REDACTED_CONTACT]" : match;
        });
}

// ── Names in a message a person typed ───────────────────────────────────────────────────────────────────────────────
const foldWord = (word: string) => word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/['’]s?$/, '').replace(/['’]/g, '');
const wordsOf = (text: string) => (text.match(/[\p{L}'’]+/gu) ?? []).map(foldWord);
/** Words that are no name although they start with a capital: the listed ones and every word of the approved knowledge. */
const KNOWN_WORDS = new Set([...capitalised.words.flatMap(wordsOf), ...assistantKnowledge.entries.flatMap(entry => wordsOf([entry.title, entry.text, ...entry.keywords].join(' ')))]);
const MEDICAL_WORDS = new Set(capitalised.medical.flatMap(wordsOf));
/** Conditions share endings that names do not */
const MEDICAL_ENDING = /(?:itis|osis|aemia|emia|pathy|algia|plegia|paresis|ectomy|uria|rrhag\w*|rrh(?:o)?ea|penia|trophy|cardial|itide|cardia|spasm|thorax|carcinoma|melanoma|lymphoma|glioma|sarcoma|hematoma|haematoma)$/;
/** Losing "Aortic Dissection" is worse than keeping a name: a run with a medical word stays as typed (M3). */
const isMedical = (run: string) => wordsOf(run).some(word => MEDICAL_WORDS.has(word) || (word.length >= 6 && MEDICAL_ENDING.test(word)));
/** Symptoms and German compounds ("Zwischenblutung"). They keep a run only where nothing says that a person is meant: "Frau Wunde" is a name. */
const SYMPTOM_WORDS = new Set(capitalised.symptoms.flatMap(wordsOf));
const SYMPTOM_ENDING = /(?:schmerz(?:en)?|blutung(?:en)?|schwangerschaft|entzundung(?:en)?|infarkt|anfalle?|druck|krampfe?|vergiftung|infektion(?:en)?|krankheit|erkrankung|storung(?:en)?|versagen|schwache|schwindel|fieber|lahmung|schwellung|ausschlag|allergie|tabletten?|wunde|anstiege?)$/;
const isSymptom = (run: string) => wordsOf(run).some(word => SYMPTOM_WORDS.has(word) || (word.length >= 6 && SYMPTOM_ENDING.test(word)));
const AFTER_I_AM = new Set(wordsOf(capitalised.afterIAm));
const known = (word: string) => KNOWN_WORDS.has(foldWord(word)) || KNOWN_WORDS.has(foldWord(word).replace(/s$/, ''));
/** A lower-case word that is plainly no name: listed, or with the ending of an adverb, adjective or participle. */
const ordinary = (word: string) => known(word) || AFTER_I_AM.has(foldWord(word)) || /(?:ing|ed|ly|ous|ful|able|ible|less|ness|ment|tion|ic)$/i.test(word);

const CAP = `\\p{Lu}(?:[\\p{Ll}'’-]|\\p{Lu}(?=\\p{Ll}))+`;
const FULL_NAME = `${CAP}(?: (?:(?:${PARTICLES}) ){0,2}${CAP}){1,3}`;
// Never from the middle of "Aa-Bb-Cc", but after "d'": trying every part of a long chain would take seconds.
const CAP_RUN = new RegExp(`(?<![\\p{L}\\d_[]|\\p{L}-|\\p{L}{2}['’])${CAP}(?: (?:(?:${PARTICLES}) ){0,2}${CAP})+(?![\\p{L}\\d_])`, 'gu');
/** "hier schreibt Hiltrud Eschenbacher", "Guten Tag, Eva Beispiel,", "Mit freundlichen Grüßen Eva Beispiel": also in German. */
const NAME_INTRODUCED = new RegExp(`(?<![\\p{L}\\d])((?:hier (?:schreibt|ist|spricht)|[Hh]allo|[Gg]uten (?:[Tt]ag|[Mm]orgen|[Aa]bend)|[Gg]r(?:ü|ue)(?:ß|ss)en?|[Gg]ru(?:ß|ss))[,!]?\\s+)(${FULL_NAME})(?![\\p{L}\\d])`, 'gu');
const NAME_HERE = new RegExp(`(?<![\\p{L}\\d]|\\p{L}-|\\p{L}{2}['’])(${FULL_NAME})( (?:here|hier|speaking|ici|aqu[ií])(?![\\p{L}\\d]))`, 'gu');
const LOWER_NAME_HERE = /(?<=^|[.!?,;\n]\s*)(\p{Ll}{2,} \p{Ll}{2,})( here(?=\s*(?:[,.!?;\n]|$)))/gu;
const TITLED_NAME = new RegExp(`(?<![\\p{L}\\d])((?:Mr|Mrs|Ms|Miss|Dr|Prof|Doctor|Doktor|Docteur|Doctora|Dra|Herr|Frau|Madame|Monsieur|Mme|Se[nñ]ora?|Sra?)\\.? )((?:(?:${PARTICLES}) ){0,2}${CAP}(?: ${CAP}){0,2})(?![\\p{L}\\d])`, 'gu');
const DOCTOR_IS = new RegExp(`(?<![\\p{L}\\d])((?:[Dd]octor|[Tt]herapist|[Nn]urse|[Ss]urgeon|[Dd]entist|[Aa]rzt|[ÄäAa]rztin|[Mm][eé]decin|[Mm][eé]dico)(?:['’]s name)? (?:is|named|called|ist|hei(?:ß|ss)t|est|es|se llama) )(${CAP}(?: ${CAP})?)(?![\\p{L}\\d])`, 'gu');
const I_AM_LOWER = /(?<![\p{L}\d])(i(?:['’]?m| am) )(\p{Ll}{2,}) (\p{Ll}{2,})(?=\s*(?:[,.!?;\n]|$|and\b))/giu;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const DOCUMENT_ID = /(?<![\p{L}\d])((?:passport|driving licen[cs]e|id card|reisepass|personalausweis|passeport|carte d['’]identit[eé]|pasaporte|dni|nie)(?: (?:number|no\.?|nummer|nr\.?|num[eé]ro|n[uú]mero|is|ist|est|es|:))*[ :#]+)(?=[A-Z]*\d)[A-Z0-9]{6,12}(?![\p{L}\d])/giu;
const BORN = /(?<![\p{L}\d])((?:born|dob|date of birth|geboren|geburtsdatum|n[eé]e?|date de naissance|nacid[oa]|fecha de nacimiento)(?: (?:on|am|le|el|is|:))*[ :]+)\d{1,2} \d{1,2} (?:19|20)?\d{2}(?!\d)/giu;
const SPOKEN_EMAIL = /(?<![\p{L}\d])[\w.+-]{2,64} (?:at|\(at\)|\[at\]) [\w-]{2,40} (?:dot|\(dot\)|\[dot\]) (?:com|org|net|de|fr|es|edu|io|co)(?![\p{L}\d])/giu;
const PROFILE_LINK = /(?<![\p{L}\d/])(?:www\.)?(?:facebook|instagram|linkedin|twitter|x|tiktok)\.com\/[\w./-]{2,80}/giu;
/** "my son Tom": one capitalised word after a relative. */
const RELATIVE_NAMED = /(?<![\p{L}\d])((?:[Mm]y|[Oo]ur|[Mm]on|[Mm]a|[Mm]i) (?:daughter|son|wife|husband|mother|father|mom|mum|dad|brother|sister|partner|friend|child|baby|fille|fils|femme|mari|m[eè]re|p[eè]re|fr[eè]re|s[oœ]eur|hija|hijo|esposa|esposo|madre|padre|hermano|hermana),? )(\p{Lu}\p{Ll}{2,})(?![\p{L}\d])/gu;
/** "Smith, John" at the start of a text or line. */
const LAST_FIRST = /(?<=^|\n)(\p{Lu}\p{Ll}{2,}), (\p{Lu}\p{Ll}{2,})(?=[,.;\n]|$)/gu;
/** Two or three words in capitals inside a text that is otherwise not in capitals. */
const ALL_CAPS_NAME = /(?<![\p{L}\d_[])\p{Lu}{3,}(?: \p{Lu}{3,}){1,2}(?= \p{Ll}|[,.])/gu;

/** Removes the parts of a run of capitalised words that are two or more words not known otherwise. */
function scrubRun(run: string): string {
    // The name of a medicine stays, and what stands before or after it is looked at by itself: "Tom Miller Ventolin Evohaler".
    const words = run.split(' '), medicine = words.findIndex(word => isMedicineWord(foldWord(word)));
    if (medicine >= 0) {
        return [words.slice(0, medicine), words.slice(medicine + 1)].map(rest => rest.length > 1 ? scrubRun(rest.join(' ')) : rest.join(' '))
            .reduce((before, after) => [before, words[medicine], after].filter(Boolean).join(' '));
    }
    if (isMedical(run) || isSymptom(run)) return run;
    const parts = run.split(' '), out: string[] = [];
    let name: string[] = [];
    const close = () => {
        while (name.length && !/^\p{Lu}/u.test(name[name.length - 1])) out.push(...name.splice(-1)); // a particle left at the end
        out.push(...(name.filter(word => /^\p{Lu}/u.test(word)).length >= 2 ? ['[REDACTED_NAME]'] : name)); name = [];
    };
    for (const part of parts) {
        if (/^\p{Lu}/u.test(part) ? known(part) : !name.length) { close(); out.push(part); } else name.push(part);
    }
    close();
    return out.join(' ');
}

/**
 * What a person typed to the assistant or the symptom checker, before a language service or model sees it: scrubPII, plus
 * names. A name is found after or before an introducing word or a title, and outside German (where every noun has a capital)
 * as two or more capitalised words in a row that are not known words. What stays: a single first name, a name in lower case
 * without an introducing word, a name made of ordinary words ("Will May") or next to a medical word, a German name without a sign,
 * an identity document number without its word, and an address written without a street word.
 */
export function scrubUserText(text: string, maxLength: number | null = MAX_LENGTH): string {
    const unlessKnown = (_match: string, sign: string, name: string) => name.split(' ').filter(word => /^\p{Lu}/u.test(word)).every(known) || isMedical(name) ? `${sign}${name}` : `${sign}[REDACTED_NAME]`;
    const scrubbed = scrubPII(text
        .replace(UUID, "[REDACTED_ID]").replace(DOCUMENT_ID, "$1[REDACTED_ID]").replace(BORN, "$1[REDACTED_DATE]")
        .replace(SPOKEN_EMAIL, "[REDACTED_EMAIL]").replace(PROFILE_LINK, "[REDACTED_URL]"), maxLength)
        .replace(RELATIVE_NAMED, (match, sign, name) => known(name) || isMedical(name) ? match : `${sign}[REDACTED_NAME]`)
        .replace(LAST_FIRST, (match, last, first) => known(last) || known(first) || isMedical(match) ? match : "[REDACTED_NAME]")
        .replace(ALL_CAPS_NAME, match => match.split(' ').some(word => ordinary(word) || word.length < 3) || isMedical(match) ? match : "[REDACTED_NAME]")
        .replace(TITLED_NAME, unlessKnown).replace(DOCTOR_IS, unlessKnown).replace(NAME_INTRODUCED, unlessKnown)
        .replace(NAME_HERE, (match, name, sign) => scrubRun(name) === name ? match : `${scrubRun(name)}${sign}`)
        .replace(LOWER_NAME_HERE, (match, name: string, sign) => name.split(' ').some(ordinary) || isMedical(name) ? match : `[REDACTED_NAME]${sign}`)
        .replace(I_AM_LOWER, (match, sign, first, second) => ordinary(first) || ordinary(second) || isMedical(`${first} ${second}`) ? match : `${sign}[REDACTED_NAME]`);
    const words = scrubbed.replace(/\[REDACTED_[A-Z]+\]/g, '').match(/[\p{L}'’-]+/gu)?.filter(word => !isMedicineWord(foldWord(word))) ?? [];
    const titleCase = words.length >= 5 && words.filter(word => /^\p{Lu}/u.test(word)).length > words.length * 0.6;
    return titleCase || guessLanguage(scrubbed) === 'de' ? scrubbed : scrubbed.replace(CAP_RUN, scrubRun);
}
