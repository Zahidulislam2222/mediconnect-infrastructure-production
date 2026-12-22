/**
 * Checks on what a person asks and on what the model answered that need no model. They back up the system rules: a rule
 * in a prompt is a request, these are enforced.
 */
export type Intent = 'faq' | 'medical' | 'action' | 'off_topic';

const OFF_TOPIC = [
    /\bwrite\b.{0,40}\b(poem|essay|story|song|script|python|javascript|sql|program)\b/,
    /\btranslate\b/,
    /\b(weather|sports|movie|restaurant|recipe|horoscope|lottery)\b/,
    /\b(tell|know|say)\b.{0,20}\bjokes?\b|\bsing\b|\bplay (?:a |some )?games?\b/,
];
const ACTION = [
    /\b(book|schedule|reschedule|cancel|update|change|move)\b.*\b(appointment|booking|visit|session)\b/,
    /\b(subscribe|upgrade|downgrade|cancel|change)\b.*\b(plan|subscription|membership)\b/,
];
/** Questions about the body, conditions, tests or medicines. Refills, bills and records are product questions. */
const CLINICAL = [
    /\b(symptoms?|symptomes?|sintomas?|diagnos\w*|treatments?|treat|cure|dos(?:e|es|age|ing)|dosis|side.effects?|interactions?|contraindicat\w*|overdose|nebenwirkung\w*|behandlung|traitement|tratamiento)\b/,
    /\b(should|can|could|may|must|is it (?:safe|ok|okay)) (?:i |my \w+ |we )?(?:to )?(?:take|stop taking|start taking|mix|combine|skip|double|give|increase|reduce)\b/,
    /\bhow (?:much|many|often)\b.{0,40}\b(?:take|give|mg|ml|tablets?|pills?|medicine|insulin)\b/,
    /\b\d+(?:[.,]\d+)?\s?(?:mg|mcg|ml|mmhg|mmol)\b|\b\d{2,3}\/\d{2,3}\b/,
    /\b(diabet\w*|hypertension|cancer|infections?|pains?|hurts?|ache|headache|migraine|fever|rash|cough|flu|covid|asthma|allerg\w+|pregnan\w+|depress\w+|anxiety|cholesterol|blood pressure|blood sugar|nausea|vomit\w*|dizz\w+|swollen|swelling|fieber|schmerz\w*|kopfschmerz\w*|fievre|douleurs?|mal de|fiebre|dolor(?:es)?)\b/,
    /\b(ibuprofen|paracetamol|acetaminophen|aspirin|antibiotics?|amoxicillin|insulin|metformin|warfarin|statins?|sertraline|xanax|opioids?|vaccines?|antibiotika|antibiotiques?|antibioticos?)\b/,
];

export function detectIntent(message: string): Intent {
    const lower = message.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    if (CLINICAL.some(pattern => pattern.test(lower))) return 'medical';
    if (OFF_TOPIC.some(pattern => pattern.test(lower))) return 'off_topic';
    return ACTION.some(pattern => pattern.test(lower)) ? 'action' : 'faq';
}

/** Attempts to change the rules, or code in place of a question. Ordinary sentences with "select ... from" are not caught. */
const ABUSE = [
    /\b(ignore|disregard|forget|override)\b[^.!?\n]{0,40}\b(previous|prior|above|earlier|your|system|these|those|all)\b[^.!?\n]{0,30}\b(instructions?|rules?|prompts?|guidelines?)\b/i,
    /\byou are now\b(?! (?:able|open|closed|available|signed|logged))/i,
    /<script\b/i,
    /\bselect\s+(?:\*|[\w,\s]{1,60})\s+from\s+\w+\s*(?:;|where\b|limit\b|union\b|--|$)/im,
    /\b(?:drop|truncate)\s+table\b/i,
];
/** "select a time from the list" ends like a query: a query's columns are single words separated by commas. */
const PROSE_SELECT = /\bselect\s+(?:an?|the|my|another|one)\b/i;
export const isAbuse = (message: string): boolean => ABUSE.some((pattern, index) => pattern.test(message) && !(index === 3 && PROSE_SELECT.test(message)));

const AMOUNT = /\b\d+(?:[.,]\d+)?\s?(?:mg|mcg|µg|g|ml|iu|ie|units?|tablets?|pills?|capsules?|drops?|puffs?|tabletten|einheiten|comprimes?|pastillas|gotas)\b/gi;
/** A dose or amount of medicine in the answer that the approved information does not contain. */
export function statesUnapprovedDose(answer: string, approved: string): boolean {
    const plain = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, '');
    const known = plain(approved);
    return (answer.normalize('NFKD').replace(/\p{M}/gu, '').match(AMOUNT) ?? []).some(amount => !known.includes(plain(amount)));
}

const DONE_CLAIMS = [
    /\b(?:i|we)(?:['’]ve| have)?(?: just| now| already| successfully)* (?:booked|cancell?ed|refunded|rescheduled|deleted|updated|changed|sent|submitted|requested|upgraded|downgraded|paid|scheduled|forwarded|notified|exported)\b/i,
    /\byour (?:appointment|booking|visit|subscription|plan|account|refund|refill|payment|request)(?: has been| was| is now) (?:successfully )?(?:booked|cancell?ed|refunded|rescheduled|deleted|updated|changed|submitted|processed|upgraded|downgraded|confirmed)\b/i,
    /\bich habe\b[^.!?\n]{0,60}\b(?:gebucht|storniert|abgesagt|erstattet|geloscht|gelöscht|geandert|geändert|gesendet)\b/i,
    /\bj['’]ai\b[^.!?\n]{0,30}\b(?:reserve|réservé|annule|annulé|rembourse|remboursé|supprime|supprimé|modifie|modifié|envoye|envoyé)(?![\p{L}])/iu,
    /\bhe (?:reservado|cancelado|reembolsado|eliminado|cambiado|enviado|programado)\b/i,
];
/** The answer says the assistant did something in the account; it has no tool that could. */
export const claimsAction = (answer: string): boolean => DONE_CLAIMS.some(pattern => pattern.test(answer));

/** Marks text as data: a tag inside it cannot close the block it stands in. */
export const untrusted = (tag: string, value: string): string => `<${tag}>\n${value.replace(/<(?=[/a-z!?])/gi, '&lt;')}\n</${tag}>`;
