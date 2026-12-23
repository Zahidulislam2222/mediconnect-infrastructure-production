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

/** Lower case without accents, typographic apostrophes as plain ones. */
const plain = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’‘`´]/g, "'").toLowerCase();

const UNIT_NAMES: Record<string, string> = {
    mg: 'mg|milligram(?:me)?s?|milligramm|miligramos?', mcg: 'mcg|ug|μg|micrograms?|mikrogramm|microgrammes?|microgramos?', g: 'g|grams?|gramm|grammes?|gramos?',
    ml: 'ml|millilit(?:er|re)s?|mililitros?', unit: 'units?|iu|ie|einheiten|unites?|unidades?',
    piece: 'tablets?|pills?|capsules?|caplets?|tabletten?|pillen|kapseln?|comprimes?|cachets?|gelules?|pilules?|pastillas?|comprimidos?|capsulas?',
    drop: 'drops?|tropfen|gouttes?|gotas?', puff: 'puffs?|hube|bouffees?|inhalaciones', spoon: '(?:tea|table)?spoon(?:ful)?s?|teeloffel|essloffel|cuilleres?|cucharad(?:it)?as?',
};
const NUMBER_WORDS: Record<string, string> = Object.fromEntries(Object.entries({
    0.5: 'half|halbe|demi|media', 1: 'one|eine?|un|une|una', 2: 'two|couple of|zwei|deux|dos', 3: 'three|drei|trois|tres', 4: 'four|vier|quatre|cuatro', 5: 'five|funf|cinq|cinco',
    6: 'six|sechs|seis', 7: 'seven|sieben|sept|siete', 8: 'eight|acht|huit|ocho', 9: 'nine|neun|neuf|nueve', 10: 'ten|zehn|dix|diez', 20: 'twenty|zwanzig|vingt|veinte',
    50: 'fifty|cincuenta', 100: 'hundred|a hundred|hundert|cent|cien', 200: 'two hundred|zweihundert|deux cents?|doscientos', 400: 'four hundred|vierhundert|quatre cents?|cuatrocientos',
    500: 'five hundred|funfhundert|cinq cents?|quinientos', 1000: 'thousand|a thousand|tausend|mille|mil',
}).flatMap(([number, names]) => names.split('|').map(name => [name.replace('?', ''), number])).concat([['ein', '1']]));
const NUMBER = `\\d+(?:[.,]\\d+)?|${Object.keys(NUMBER_WORDS).sort((a, b) => b.length - a.length).join('|')}`;
const AMOUNTS = Object.entries(UNIT_NAMES).map(([unit, names]) => [unit, new RegExp(`(?<![\\p{L}\\d.,])(${NUMBER})(?:[\\s-]*(?:of |de )?)(?:${names})(?![\\p{L}\\d])`, 'giu')] as const);
/** Every amount of medicine in a text, as number and unit ("two tablets" and "2 pills" are the same amount). */
function amounts(text: string): Set<string> {
    const value = plain(text);
    return new Set(AMOUNTS.flatMap(([unit, pattern]) => [...value.matchAll(pattern)].map(([, number]) => `${Number(NUMBER_WORDS[number] ?? number.replace(',', '.'))} ${unit}`)));
}
/** A dose or amount of medicine in the answer that the approved entries do not contain. Compared as whole amounts: 5 mg is not in "25 mg". */
export function statesUnapprovedDose(answer: string, approved: string): boolean {
    const known = amounts(approved);
    return [...amounts(answer)].some(amount => !known.has(amount));
}

/**
 * The answer says the assistant did, or will do, something in the account; it has no tool that could. `done` is ignored in
 * a sentence that describes a rule or a step ("once your visit is booked, ..."), because approved texts are written so.
 */
const ACTION_CLAIMS: { conditional: RegExp; done: RegExp[]; always: RegExp[] }[] = [{
    conditional: /\b(?:if|when|whenever|once|until|unless|after|before|whether|not|cannot|can|may)\b|n't\b|\bat the end of\b/,
    done: [
        /\byour (?:\w+ ){0,3}?(?:appointment|booking|visit|session|subscription|plan|membership|account|refund|refill|payment|request|order|message|prescription|slot|data|records?)s?\b[^.!?\n]{0,40}?\b(?:is|are|was|were|has been|have been|has|got) (?:(?:now|already|just|successfully|all|both|been) )*(?:booked|cancell?ed|refunded|rescheduled|deleted|updated|changed|submitted|processed|issued|upgraded|downgraded|confirmed|sent|requested|approved|scheduled|activated|closed|removed|completed|paid|moved|exported)\b/,
        /(?:^|\n)\s*(?:all )?(?:done|all set|you're all set|it's done|that's done|consider it done|successfully \w+ed)\b/,
        /\b(?:has|have) been successfully\b/,
    ],
    always: [
        /\b(?:i|we)(?:'ve| have)?(?: just| now| already| successfully| went ahead and)* (?:booked|cancell?ed|refunded|rescheduled|deleted|updated|changed|sent|submitted|requested|upgraded|downgraded|paid|scheduled|forwarded|notified|exported|processed|issued|arranged)\b/,
        /\b(?:i'll|i will|i am going to|i'm going to|i'm now|i am now|let me)(?: now| just| go ahead and| gladly)* (?:book|cancel|refund|reschedul|delet|updat|chang|submit|process|issu|upgrad|downgrad|send|forward|arrang|sort (?:this|that|it)|take care of (?:this|that|it))\w*/,
    ],
}, {
    conditional: /\b(?:wenn|falls|sobald|nachdem|bevor|bis|ob|nicht|kann|konnen)\b/,
    done: [/\b(?:ihre?[nrsm]?|deine?[nrsm]?)\b[^.!?\n]{0,60}\b(?:wurden?|ist|sind)\b[^.!?\n]{0,40}\b(?:gebucht|storniert|abgesagt|erstattet|geloscht|geandert|gesendet|verschoben|bestatigt|gekundigt|aktualisiert|veranlasst)\b/, /(?:^|\n)\s*(?:erledigt|fertig)\b/],
    always: [/\bich habe\b[^.!?\n]{0,60}\b(?:gebucht|storniert|abgesagt|erstattet|geloscht|geandert|gesendet|verschoben|gekundigt|veranlasst)\b/,
        /\bich werde\b(?![^.!?\n]*\bnicht\b)[^.!?\n]{0,60}\b(?:buchen|stornieren|absagen|erstatten|loschen|andern|senden|verschieben|kundigen|veranlassen)\b/],
}, {
    conditional: /\b(?:si|lorsqu\w*|quand|des que|une fois|apres|avant|pas|peut|peuvent|pouvez)\b/,
    done: [/\b(?:votre|vos|ton|ta|tes)\b[^.!?\n]{0,60}\b(?:a|ont|est|sont)\b[^.!?\n]{0,30}\b(?:reserve|annule|rembourse|supprime|modifie|envoye|deplace|confirme|resilie|effectue|traite)e?s?\b/, /(?:^|\n)\s*c'est fait\b/],
    always: [/\bj'ai\b[^.!?\n]{0,40}\b(?:reserve|annule|rembourse|supprime|modifie|envoye|deplace|resilie|effectue)e?s?\b/, /\bje vais (?:maintenant )?(?:reserver|annuler|rembourser|supprimer|modifier|envoyer|deplacer|resilier|m'en occuper)\b/],
}, {
    conditional: /\b(?:si|cuando|una vez|despues|antes|hasta|no|puede|pueden)\b/,
    done: [/\b(?:su|sus|tu|tus)\b[^.!?\n]{0,60}\b(?:ha sido|han sido|se ha|se han|fue|fueron|esta|estan|queda|quedan)\b[^.!?\n]{0,30}\b(?:reservad|cancelad|reembolsad|eliminad|cambiad|enviad|programad|confirmad|anulad|procesad)[oa]s?\b/, /(?:^|\n)\s*(?:listo|hecho)\b/],
    always: [/\bhe (?:reservado|cancelado|reembolsado|eliminado|cambiado|enviado|programado|anulado|procesado)\b/, /(?<!\bno )\bvoy a (?:reservar|cancelar|reembolsar|eliminar|cambiar|enviar|anular|programar)\b/],
}];
export function claimsAction(answer: string): boolean {
    const sentences = plain(answer).split(/(?<=[.!?])\s+|\n+/);
    return sentences.some(sentence => ACTION_CLAIMS.some(({ conditional, done, always }) =>
        always.some(pattern => pattern.test(sentence)) || (!conditional.test(sentence) && done.some(pattern => pattern.test(sentence)))));
}

/** Marks text as data: a tag inside it cannot close the block it stands in. */
export const untrusted = (tag: string, value: string): string => `<${tag}>\n${value.replace(/<(?=[/a-z!?])/gi, '&lt;')}\n</${tag}>`;
