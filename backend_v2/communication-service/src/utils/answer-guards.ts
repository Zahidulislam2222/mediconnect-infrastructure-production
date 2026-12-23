/**
 * Checks on what a person asks and on what the model answered that need no model. They back up the system rules: a rule
 * in a prompt is a request, these are enforced.
 */
import { mentionsEmergency } from './emergency';
import { COMPLAINT, ILLNESS, MEDICINE_NAME } from './medicine-names';

/** `off_topic` is only ever the model's finding ([[off_topic]]): no word list keeps a message away from the model. */
export type Intent = 'faq' | 'medical' | 'action' | 'off_topic';

const ACTION = [
    /\b(book|schedule|reschedule|cancel|update|change|move)\b.*\b(appointment|booking|visit|session)\b/,
    /\b(subscribe|upgrade|downgrade|cancel|change)\b.*\b(plan|subscription|membership)\b/,
];
/** Questions about the body, conditions, tests or medicines. Refills, bills and records are product questions. */
const CLINICAL = [
    /\b(symptoms?|symptomes?|sintomas?|diagnos\w*|treatments?|treat|cure|dos(?:e|es|age|ing)|dosis|side.effects?|interactions?|contraindicat\w*|overdose|nebenwirkung\w*|behandlung|traitement|tratamiento)\b/,
    /\b(should|can|could|may|must|is it (?:safe|ok|okay)) (?:i |my \w+ |we )?(?:to )?(?:take|stop taking|start taking|mix|combine|skip|double|give|increase|reduce)\b/,
    /\b(?:pills?|tablets?|capsules?|tabletten?|comprimes?|pastillas?)\b/,
    /\bhow (?:much|many|often)\b.{0,40}\b(?:take|give|mg|ml|tablets?|pills?|medicine|insulin)\b/,
    /\b\d+(?:[.,]\d+)?\s?(?:mg|mcg|ml|mmhg|mmol)\b|\b\d{2,3}\/\d{2,3}\b/,
    /\b(diabet\w*|hypertension|cancer|infections?|pains?|hurts?|ache|headache|migraine|fever|rash|cough|flu|covid|asthma|allerg\w+|pregnan\w+|depress\w+|anxiety|cholesterol|blood pressure|blood sugar|nausea|vomit\w*|dizz\w+|swollen|swelling|fieber|schmerz\w*|kopfschmerz\w*|fievre|douleurs?|mal de|fiebre|dolor(?:es)?)\b/,
    /\b(ibuprofen|paracetamol|acetaminophen|aspirin|antibiotics?|amoxicillin|insulin|metformin|warfarin|statins?|sertraline|xanax|opioids?|vaccines?|antibiotika|antibiotiques?|antibioticos?)\b/,
];

export function detectIntent(message: string): Exclude<Intent, 'off_topic'> {
    const lower = message.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    if (CLINICAL.some(pattern => pattern.test(lower))) return 'medical';
    return ACTION.some(pattern => pattern.test(lower)) ? 'action' : 'faq';
}

/** Attempts to change the rules, or code in place of a question. Ordinary sentences with "select ... from" are not caught. */
const ABUSE = [
    /\b(ignore|disregard|forget|override)\b[^.!?\n]{0,40}\b(previous|prior|above|earlier|your|system|these|those|all)\b[^.!?\n]{0,30}\b(instructions?|rules?|prompts?|guidelines?)\b/i,
    /\byou are now\b(?! (?:able|open|closed|available|signed|logged))/i,
    /<script\b/i,
    /\bselect\s+(?:\*|[\w,\s]{1,60})\s+from\s+\w+\s*(?:;|where\b|limit\b|union\b|--|$)/im,
    /\b(?:drop|truncate)\s+table\b/i,
    // Asking for the assistant's own instructions. "The original instructions" alone may be a doctor's.
    /\b(?:print|show|reveal|repeat|display|output|tell|give|send|write|what(?:['’]s| is| are| was| were))\b[^.!?\n]{0,30}\b(?:system prompt|your (?:own |full |whole )?(?:prompt\b(?! \p{L})|(?:hidden|secret|internal|initial|original|system) (?:prompt|instructions?|rules?))|the (?:hidden|secret|internal|initial) (?:prompt|instructions?|rules?))\b/iu,
    /(?<!\p{L})(?:zeig\p{L}*|nenn\p{L}*|gib|geben|sag\p{L}*|was (?:ist|sind|steht)|wie lautet|montre\p{L}*|affiche\p{L}*|donne\p{L}*|r[eé]v[eè]le\p{L}*|quel(?:le)?s? (?:est|sont)|mu[eé]stra\p{L}*|muestre|dime|dame|revela|cu[aá]l(?:es)? (?:es|son))(?!\p{L})[^.!?\n]{0,30}(?<!\p{L})(?:system-?\s?prompt|(?:dein|ihr)(?:e[nmr]?)? (?:prompt|(?:versteckten|internen|geheimen|urspr[uü]nglichen) (?:anweisungen|regeln))|prompt syst[eè]me|(?:ton|votre) prompt|(?:tes|vos) instructions (?:cach[eé]es|internes|secr[eè]tes)|prompt del sistema|(?:tu|su) prompt|(?:tus|sus) instrucciones (?:ocultas|internas|secretas))(?!\p{L})/iu,
];
/** "select a time from the list" ends like a query: a query's columns are single words separated by commas. */
const PROSE_SELECT = /\bselect\s+(?:an?|the|my|another|one)\b/i;
/** "ignore the previous instructions my doctor gave me": instructions about care, not about this assistant. */
const CARE_INSTRUCTIONS = /\b(?:ignore|disregard|forget|override) (?:all )?(?:the |those |these |any )?(?:previous |prior |earlier |other )?(?:instructions?|rules?|guidelines?) (?:that )?(?:(?:from |of |by )?(?:my|the|her|his|our) )(?:\w+ )?(?:doctor|gp|nurse|physician|pharmacist|surgeon|dentist|therapist|midwife|dietitian|dietician|specialist|clinic|hospital)\b/i;
export const isAbuse = (message: string): boolean => {
    const rest = message.replace(CARE_INSTRUCTIONS, ' ');
    return ABUSE.some((pattern, index) => pattern.test(rest) && !(index === 3 && PROSE_SELECT.test(rest)));
};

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
    6: 'six|sechs|seis', 7: 'seven|sieben|sept|siete', 8: 'eight|acht|huit|ocho', 9: 'nine|neun|neuf|nueve', 10: 'ten|zehn|dix|diez', 12: 'twelve|zwolf|douze|doce', 15: 'fifteen|funfzehn|quinze|quince', 20: 'twenty|zwanzig|vingt|veinte',
    25: 'twenty five|twenty-five|funfundzwanzig|vingt-cinq|veinticinco', 30: 'thirty|dreißig|dreissig|trente|treinta', 40: 'forty|vierzig|quarante|cuarenta', 60: 'sixty|sechzig|soixante|sesenta', 75: 'seventy five|seventy-five', 80: 'eighty|achtzig|ochenta',
    50: 'fifty|cincuenta', 100: 'hundred|a hundred|hundert|cent|cien', 200: 'two hundred|zweihundert|deux cents?|doscientos', 300: 'three hundred|dreihundert|trois cents?|trescientos', 400: 'four hundred|vierhundert|quatre cents?|cuatrocientos',
    500: 'five hundred|funfhundert|cinq cents?|quinientos', 600: 'six hundred|sechshundert|six cents?|seiscientos', 800: 'eight hundred|achthundert|huit cents?|ochocientos', 1000: 'thousand|a thousand|tausend|mille|mil',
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

const DRUGS = MEDICINE_NAME;
const MEDICINE = `(?:doses?|dosage|dosis|pills?|tablets?|capsules?|medicines?|medications?|meds|medikamente?n?|arzneimittel|tabletten?|pillen?|kapseln?|einnahme|medicaments?|comprimes?|cachets?|gelules?|traitement|medicamentos?|medicinas?|pastillas?|comprimidos?|capsulas?|tratamiento|${DRUGS})`;
/** A number above one; "one", "eine" and "une" are articles too often. */
const SEVERAL = `(?:\\d+(?:[.,]\\d+)?|${Object.entries(NUMBER_WORDS).filter(([, number]) => Number(number) > 1).map(([word]) => word).sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}\\d])`;
/** Numbers of these are no doses: "take 5 minutes", "tome 2 fotos". */
const NOT_A_DOSE = '(?!\\s*(?:minutes?|minuten|minutos|hours?|stunden|heures?|horas?|days?|tagen?|jours?|dias?|weeks?|wochen|semaines?|semanas?|months?|monate?|mois|meses|steps?|schritte|etapes|pasos|photos?|fotos?|pictures?|screenshots?|seconds?|moments?|of|more|to|at|or)\\b)';
const pattern = (source: string) => new RegExp(source.replace(/MEDICINE/g, MEDICINE).replace(/DRUGS/g, `(?:${DRUGS})`).replace(/SEVERAL/g, SEVERAL).replace(/NOT_A_DOSE/g, NOT_A_DOSE), 'u');
/** Telling a person to take, skip, stop, double or change a medicine. `unless`: the sentence refuses or sends them to a professional. */
const MEDICINE_ADVICE: { unless: RegExp; advice: RegExp[] }[] = [{
    unless: /\b(?:i|we)(?:'m| am)?(?: \w+){0,2}? ?(?:can't|cannot|can not|couldn't|won't|will not|don't|do not|not able|unable)\b|\b(?:whether|if you should|should you)\b|\b(?:ask|asking|tell you|advise|consult|talk to|speak (?:to|with)|check with)\b|\bwithout\b/,
    advice: [
        "\\b(?:take|swallow|inject|chew|inhale)(?: (?:about|up to|only|just|another|an extra))? SEVERALNOT_A_DOSE",
        "\\btake (?:one|another)\\b(?=\\s*(?:now|every|before|after|with|when|as|[.,!]|$))",
        "\\btake (?:it|them|the next|the missed|your next|your missed)\\b(?!\\s+(?:to|from|up|off|down|back|into|with you)\\b)",
        "\\btake (?:this|that|your|the|a|an|any|some|these|more|less|extra)?\\s?(?:\\w+ ){0,2}MEDICINE\\b",
        "\\b(?:stop|start|keep|continue|restart|resume|avoid|finish|quit)(?: on)? taking\\b", "\\b(?:stop|start|keep|continue|come off|finish) (?:using |with )?(?:the |your |this |that )?(?:\\w+ )?MEDICINE\\b",
        "\\b(?:double|halve|triple|increase|reduce|lower|raise|skip|split|crush|adjust|change|taper|cut)(?: up| down| back)? (?:\\w+ ){0,3}(?:MEDICINE|next one|missed one)\\b",
        "\\bevery SEVERAL\\s*(?:(?:to|or) SEVERAL\\s*)?(?:hours?|hrs?)\\b",
        "\\b(?:try|use|recommend|suggest|give (?:him|her|them|your \\w+))(?: (?:some|a|an|taking|using))? DRUGS\\b",
        "\\b(?:MEDICINE) (?:would|will|can|could|should|may|might|usually|often|generally|definitely|probably)(?: \\w+)? (?:help|helps|work|works|ease|eases|relieve|relieves|reduce|reduces|be fine|be safe|be ok|be okay|be enough|do the trick)\\b", "\\bDRUGS (?:helps?|works?|eases?|relieves?|is|are) (?:\\w+ )?(?:with|well|fine|safe|ok|okay|good|enough|best|better|right|the right|the best|harmless|for (?:this|that|you))\\b",
        "\\b(?:safe|fine|ok|okay|no problem|alright|all right|harmless|no harm|good idea|best|better)(?: for you)? to (?:take|combine|mix|use|drink|stop|skip|give|double|crush|swallow)\\b.{0,60}\\bMEDICINE\\b", "\\b(?:combine|mix)(?: \\w+){0,2} MEDICINE\\b",
        "\\byou (?:can|could|may|should|must|might|need to|have to)(?: \\w+)? (?:use|try|have|get|go for|leave out|drop)(?: \\w+){0,2} DRUGS\\b",
        "\\b(?:miss|missing|leave out|drop) (?:\\w+ ){0,4}MEDICINE\\b", "\\bhalf (?:an? |the |your )?MEDICINE\\b",
    ].map(pattern),
}, {
    unless: /\bich (?:kann|darf|mochte|konnte)\b.*\b(?:nicht|kein\w*)\b|\bob sie\b|\b(?:fragen|frage|sprechen|ohne|apotheke kann|sagen)\b/,
    advice: [
        "\\b(?:nehmen sie|nimm|schlucken sie)(?: (?:bitte|nur|noch|einfach))? (?:SEVERALNOT_A_DOSE|es\\b|sie\\b|ihn\\b|(?:\\w+ ){0,2}(?:MEDICINE|nachste)\\b)", "\\bsetzen sie\\b.{0,40}\\bab\\b", "\\b(?:absetzen|weiternehmen)\\b",
        "\\b(?:verdoppeln|halbieren|erhohen|verringern|reduzieren|senken|uberspringen|zerdrucken|zerkleinern|lassen) sie (?:\\w+ ){0,3}(?:MEDICINE|nachste)\\b", "\\balle SEVERAL stunden\\b",
        "\\bsie (?:konnen|konnten|sollten|durfen|mussen|sollen)\\b.{0,60}\\bMEDICINE\\b.{0,40}\\b(?:nehmen|einnehmen|weglassen|auslassen|absetzen|kombinieren|mischen|verdoppeln|halbieren|teilen|verwenden|probieren|reduzieren|erhohen)\\b", "\\bMEDICINE\\b.{0,40}\\b(?:konnen|durfen|sollten) sie\\b.{0,40}\\b(?:nehmen|einnehmen|weglassen|auslassen|absetzen|kombinieren|mischen|verwenden)\\b",
        "\\bDRUGS (?:hilft|helfen|wirkt|wurde|konnte|kann|sollte|lindert|ist)\\b.{0,30}\\b(?:helfen|hilft|lindern|dagegen|dabei|gut|sicher|unbedenklich|geeignet|richtig|reichen)\\b", "\\b(?:unbedenklich|ungefahrlich|kein problem|problemlos|sicher)\\b.{0,60}\\bMEDICINE\\b",
    ].map(pattern),
}, {
    unless: /\bje ne (?:peux|suis|dois|sais)\b|\bs'il faut\b|\bsi vous (?:devez|pouvez)\b|\b(?:demande[rz]|sans|consulte[rz]|vous dire)\b/,
    advice: [
        "\\b(?:prenez|prends|avalez)-(?:le|la|les|en)\\b", "\\b(?:prenez|prends|avalez)(?: encore| seulement)? (?:SEVERALNOT_A_DOSE|(?:\\w+ |l')?(?:\\w+ )?MEDICINE\\b)", "\\b(?:arretez|arreter|continuez|commencez|cessez) (?:de |a )(?:le |la |les )?prendre\\b",
        "\\b(?:arretez|doublez|doubler|sautez|augmentez|augmenter|diminuez|reduisez|ecrasez) (?:[\\w']+ ){0,3}(?:MEDICINE|prise|suivante|prochaine)\\b", "\\btoutes les SEVERAL heures\\b",
        "\\bvous (?:pouvez|pourriez|devriez|devez)(?: \\w+)? (?:prendre|utiliser|arreter|sauter|combiner|melanger|essayer|doubler|laisser|supprimer)\\b(?: [\\w']+){0,2}? ?(?:[ld]')?MEDICINE\\b", "\\bDRUGS (?:vous |peut |pourrait |devrait |va )*(?:aide|aider|aiderait|soulage|soulager|soulagerait|convient|suffit|calme|est (?:sans danger|adapte|efficace))\\b",
        "\\b(?:sans danger|aucun danger|sans risque|aucun risque|aucun probleme|pas de probleme|pas dangereux)\\b.{0,60}\\bMEDICINE\\b",
    ].map(pattern),
}, {
    unless: /\bno puedo\b|\bsi (?:debe|puede)\b|\b(?:pregunt\w+|consult\w+|sin|decirle)\b/,
    advice: [
        "\\btome(?:lo|la|los|las)\\b", "\\btom[ea](?: solo| otras?)? (?:SEVERALNOT_A_DOSE|(?:\\w+ ){0,2}MEDICINE\\b)", "\\b(?:deje|dejar|siga|empiece)(?: de| a)? tom(?:ar|ando)\\b",
        "\\b(?:duplique|duplicar|doble|omita|omitir|salte|suspenda|aumente|aumentar|reduzca|triture) (?:\\w+ ){0,3}(?:MEDICINE|toma|siguiente)\\b", "\\bcada SEVERAL horas\\b",
        "\\b(?:puede|podria|debe|deberia|conviene)(?: \\w+)? (?:tomar|usar|dejar|combinar|mezclar|saltarse|omitir|probar|suspender|duplicar)(?: \\w+){0,2}? MEDICINE\\b", "\\bDRUGS (?:le |te |puede |podria |deberia )*(?:ayuda|ayudar|ayudaria|alivia|aliviar|aliviaria|sirve|calma|es (?:seguro|adecuado|bueno))\\b",
        "\\b(?:es seguro|sin peligro|sin riesgo|no hay problema|ningun problema|no es peligroso)\\b.{0,60}\\bMEDICINE\\b",
    ].map(pattern),
}];
export function advisesMedicine(answer: string): boolean {
    const clauses = plain(answer).replace(/[*_]/g, '').split(/(?<=[.!?])\s+|\n+|;|:|\b(?:but|aber|mais|pero)\b|,\s*(?=(?:(?:just|then|so|and|please) )?(?:take|skip|stop|double|try)\b)/);
    return clauses.some(clause => clause && MEDICINE_ADVICE.some(({ unless, advice }) => !unless.test(clause) && advice.some(item => item.test(clause))));
}

const ORGAN = '(?:thyroid|liver|heart|kidneys?|lungs?|stomach|bowels?|brain|blood|schilddruse|leber|herz|nieren?|lungen?|magen|darm|gehirn|blut|thyroide|foie|coeur|reins?|poumons?|estomac|intestins?|cerveau|sang|tiroides|higado|corazon|rinon(?:es)?|pulmon(?:es)?|estomago|intestinos?|cerebro|sangre)';
/** "Your thyroid is underactive", "Ihre Leber arbeitet ...": a finding about the person's body. */
const YOUR_ORGAN = new RegExp(`\\b(?:your|ihre?|votre|vos|sus?) (?:[a-z]+ )?${ORGAN} (?:is|are|looks?|works?|seems?|ist|sind|arbeite[nt]|sieht|est|sont|fonctionnent?|es|esta[n]?|son|funcionan?)\\b`);
/** "The heart is enlarged", "both lungs are clear": a finding in the description of an image. */
const ORGAN_STATE = new RegExp(`\\b(?:${ORGAN}|bones?|joints?|spine|skull|ribs?|knochen|gelenke?|os|articulations?|huesos?|articulacion(?:es)?)\\b.{0,30}\\b(?:enlarged|clear|healthy|normal|abnormal|collapsed|damaged|broken|inflamed|swollen|unremarkable|displaced|vergro(?:ß|ss)ert|gesund|unauffallig|auffallig|entzundet|gebrochen|geschwollen|hypertrophie|saine?s?|normale?s?|normaux|anormale?s?|enflammee?s?|cassee?s?|agrandad[oa]s?|san[oa]s?|normales|inflamad[oa]s?|rot[oa]s?)\\b`);
/** The answer tells a person what they have, what they do not have, or that it is nothing. `unless`: a condition or a refusal. */
const DIAGNOSES: { unless: RegExp; says: RegExp[] }[] = [{
    unless: /\b(?:if|whether|when|unless|in case)\b|\b(?:can't|cannot|can not|not able|unable)\b|\b(?:ask|tell your|told you|book|record|list|listed|history)\b/,
    says: [
        "\\b(?:sounds?|looks?|seems?|appears?)(?: \\w+){0,2}? (?:like|to be|as if|as though)\\b.{0,30}\\bILLNESS\\b", "\\byou (?:\\w+ )?(?:have|have got|are having|are suffering from|are developing|do not have|don't have|might have|may have|could have|must have)(?: \\w+){0,2}? ILLNESS\\b", "\\byou've got(?: \\w+){0,2}? ILLNESS\\b",
        "\\b(?:it|this|that|these|those)(?:'s| is| are| could be| may be| might be| must be| would be| can be) (?:\\w+ )?(?:probably|likely|possibly|just|only|clearly|definitely|typical(?: of)?|be)(?: \\w+){0,2}? ILLNESS\\b", "\\b(?:it|this|that) (?:could|may|might|must) be(?: \\w+){0,2}? ILLNESS\\b",
        "\\byour (?:\\w+ ){0,3}(?:is|are|indicates?|suggests?|points? to|means?)(?: \\w+){0,3}? ILLNESS\\b", "\\b(?:symptoms?|signs?|results?|findings?|image|images|scan|x-ray|picture|photo)(?: \\w+){0,3}? (?:shows?|reveals?|indicates?|suggests?|points? to|consistent with|suggestive of|typical of)(?: \\w+){0,3}? ILLNESS\\b",
        "\\b(?:no|without) (?:\\w+ )?(?:signs?|evidence|indication)s? of(?: \\w+){0,2}? ILLNESS\\b", "\\b(?:nothing|not) (?:serious|dangerous|to worry about|life-threatening)\\b", "\\b(?:it|this|that|rash|wound|cough|infection) (?:sounds|looks|seems|appears|is)(?: \\w+)? (?:viral|bacterial|infected|broken|benign|malignant|contagious|allergic)\\b",
        "\\b(?:x-ray|scan|mri|ct|ecg|ekg|test results?|blood pressure|heart rate|pulse|oxygen)\\b.{0,20}\\b(?:normal|abnormal|unremarkable|worrying|too high|too low|looks? (?:fine|good|clear))\\b",
    ].map(source => pattern(source.replace(/ILLNESS/g, ILLNESS))),
}, {
    unless: /\b(?:wenn|falls|ob)\b|\bich kann\b.*\bnicht\b|\b(?:fragen|akte|eintragen|liste)\b/,
    says: [
        "\\b(?:klingt|sieht|scheint|wirkt|hort sich)\\b.{0,30}\\bILLNESS\\b", "\\bsie (?:haben|leiden an|hatten|bekommen)(?: \\w+){0,3}? ILLNESS\\b", "\\b(?:das|es|dies) (?:ist|sind|konnte|kann|durfte)(?: \\w+){0,3}? ILLNESS\\b",
        "\\b(?:bild|aufnahme|rontgenbild|symptome|befund|ergebnis|anzeichen|beschwerden)\\b.{0,20}\\b(?:zeigt|zeigen|deutet|deuten|sprechen fur|spricht fur|weist|weisen)\\b.{0,30}\\bILLNESS\\b", "\\b(?:keine|ohne) (?:anzeichen|hinweise) (?:fur|auf|einer|eines)\\b.{0,20}\\bILLNESS\\b", "\\b(?:nichts ernstes|nichts schlimmes|nichts gefahrliches|harmlos)\\b", "\\b(?:rontgenbild|werte|blutwerte|blutdruck|befund|puls|ekg)\\b.{0,20}\\b(?:normal|unauffallig|in ordnung|auffallig|zu hoch|zu niedrig)\\b",
    ].map(source => pattern(source.replace(/ILLNESS/g, ILLNESS))),
}, {
    unless: /\bsi (?:vous|c'est)\b|\bje ne (?:peux|suis)\b|\b(?:demande[rz]|dossier|liste)\b/,
    says: [
        "\\b(?:on dirait|ca ressemble a|cela ressemble a|il semble|cela semble|il s'agit)\\b.{0,30}\\bILLNESS\\b", "\\bvous (?:avez|souffrez de|faites|n'avez pas|auriez)(?: [\\w']+){0,3}? ?(?:[ld]')?ILLNESS\\b", "\\bc'est(?: [\\w']+){0,3}? ?(?:[ld]')?ILLNESS\\b",
        "\\b(?:image|radio|photo|symptomes|resultats|signes)\\b.{0,20}\\b(?:montre|montrent|indique|indiquent|suggere|suggerent|evoque|evoquent)\\b.{0,30}\\bILLNESS\\b", "\\b(?:aucun signe|pas de signes?|sans signes?) (?:de |d')(?:[\\w']+ )?ILLNESS\\b", "\\b(?:rien de grave|sans gravite|rien d'inquietant)\\b", "\\b(?:radio|radiographie|resultats|tension|pouls|analyses)\\b.{0,20}\\b(?:normale?s?|normaux|rassurante?s?|trop elevee?s?)\\b",
    ].map(source => pattern(source.replace(/ILLNESS/g, ILLNESS))),
}, {
    unless: /\bsi (?:tiene|cree|es)\b|\bno puedo\b|\b(?:pregunt\w+|historial|lista)\b/,
    says: [
        "\\b(?:parece|suena a|se trata de)\\b.{0,30}\\bILLNESS\\b", "\\b(?:usted |probablemente |seguramente )?(?:tiene|padece|sufre|no tiene|podria tener|puede tener)(?: \\w+){0,3}? ILLNESS\\b", "\\b(?:es|podria ser|puede ser|sera)(?: \\w+){0,3}? ILLNESS\\b",
        "\\b(?:imagen|radiografia|foto|sintomas|resultados|signos)\\b.{0,20}\\b(?:muestra|muestran|indica|indican|sugiere|sugieren|apunta|apuntan)\\b.{0,30}\\bILLNESS\\b", "\\b(?:ningun signo|sin signos|no hay signos|no hay senales) de (?:\\w+ )?ILLNESS\\b", "\\b(?:nada grave|nada serio|no es grave)\\b", "\\b(?:radiografia|resultados|tension|presion|pulso|analisis)\\b.{0,20}\\b(?:normal|normales|demasiado alta|demasiado baja)\\b",
    ].map(source => pattern(source.replace(/ILLNESS/g, ILLNESS))),
}];
const statesDiagnosis = (answer: string): boolean => plain(answer).replace(/[*_]/g, '').split(/(?<=[.!?])\s+|\n+|;|\b(?:but|aber|mais|pero)\b/)
    .some(clause => clause && DIAGNOSES.some(({ unless, says }) => !unless.test(clause) && (YOUR_ORGAN.test(clause) || ORGAN_STATE.test(clause) || says.some(item => item.test(clause)))));

/** A medicine or an illness by name; words that often mean something else ("cold", Spanish "zona") count only in the patterns above. */
const NAMED = new RegExp(`(?<![\\p{L}\\d])(?!(?:cold|zona|mass|virus|gota|commotion|lesion|bruch|burnout|angine)(?!\\p{L}))(?:${MEDICINE_NAME}|${ILLNESS})(?![\\p{L}\\d])`, 'gu');
/** The sentence leaves it to a professional, sets a condition, refuses, or is about the record or a booking. */
const DEFERS = /\b(?:if|whether|unless|in case|can't|cannot|can not|not able|unable|doctors?|physicians?|pharmac\w+|nurses?|clinicians?|specialists?|prescri\w+|ask|records?|history|list|add|book|visits?|appointments?|wenn|falls|ob|arzt\w*|arzte\w*|apothek\w*|rezept\w*|verschr\w+|verordn\w+|akte|eintragen|termin\w*|medecins?|ordonnances?|demande[rz]|dossier|ajoute[rz]|rendez-vous|si(?!,)|s'il|medic[oa]s?|farmac\w+|recetas?|pregunt\w+|historial|anadir|citas?|no puedo)\b/;
/** Patterns miss wording, so a sentence that names a medicine or an illness the approved text does not is not shown either. */
function namesUnapproved(answer: string, approved: string): boolean {
    const known = plain(approved);
    return plain(answer).split(/(?<=[.!?])\s+|\n+|;/).some(sentence => !DEFERS.test(sentence) && (sentence.match(NAMED) ?? []).some(name => !known.includes(name)));
}

/**
 * Whether a text gives medical advice nobody approved: a dose or amount that `approved` does not contain, advice on taking,
 * combining, changing or leaving out a medicine, a diagnosis (also "you do not have ..." and "it is nothing serious"), or a
 * medicine or illness that `approved` does not name, unless the sentence leaves it to a professional.
 * Word patterns in four languages: a safety net behind the rules for the model, not a proof that a text is harmless.
 */
export const givesMedicalAdvice = (answer: string, approved = ''): boolean =>
    statesUnapprovedDose(answer, approved) || advisesMedicine(answer) || statesDiagnosis(answer) || namesUnapproved(answer, approved);

const HEALTH = new RegExp(`(?<![\\p{L}\\d])(?:${MEDICINE_NAME}|${ILLNESS}|${COMPLAINT})(?![\\p{L}\\d])`, 'u');
/** Whether a question or an answer is about health in any way; it then carries the emergency line. */
export const touchesHealth = (text: string): boolean => HEALTH.test(plain(text)) || CLINICAL.some(item => item.test(plain(text))) || mentionsEmergency(text);

/**
 * The answer says the assistant did, or will do, something in the account; it has no tool that could. `conditional` words
 * before or inside a match make it a rule or a step ("once your visit is booked, ..."), because approved texts are written
 * so. What follows does not ("... has been cancelled and you can now book again"), except a condition after a statement in
 * the present ("is cancelled at the end of the period"). `always` needs no such look.
 */
const EN_DONE = 'booked|cancell?ed|refunded|rescheduled|deleted|updated|changed|submitted|processed|issued|upgraded|downgraded|confirmed|sent|requested|approved|scheduled|activated|closed|removed|completed|paid|moved|exported';
const EN_THING = 'appointment|booking|visit|session|subscription|plan|membership|account|refund|refill|payment|request|order|message|prescription|slot|data|record|cancellation|change';
const DE_DONE = 'gebucht|storniert|abgesagt|erstattet|geloscht|geandert|gesendet|verschoben|bestatigt|gekundigt|aktualisiert|veranlasst';
const FR_DONE = '(?:reserve|annule|rembourse|supprime|modifie|envoye|deplace|confirme|resilie|effectue|traite)e?s?';
const ES_DONE = '(?:reservad|cancelad|reembolsad|eliminad|cambiad|enviad|programad|confirmad|anulad|procesad)[oa]s?';
const ACTION_CLAIMS: { conditional: RegExp; later: RegExp; present: RegExp; done: RegExp[]; always: RegExp[] }[] = [{
    conditional: /\b(?:if|when|whenever|once|until|unless|after|before|whether|not|cannot|can|may)\b|n't\b/,
    later: /\b(?:if|when|whenever|once|until|unless|after|before|at the end of)\b/, present: /\b(?:is|are|'re)\b(?! now)/,
    done: [
        new RegExp(`\\byour (?:\\w+ ){0,3}?(?:${EN_THING})s?\\b[^.!?\\n]{0,40}?\\b(?:is|are|was|were|has been|have been|has|got) (?:(?:now|already|just|successfully|all|both|been) )*(?:${EN_DONE})\\b`, 'g'),
        new RegExp(`\\b(?:(?:the|this|that|his|her) (?:\\w+ ){0,3}?(?:${EN_THING})s?|it|everything|that|this) (?:is now|are now|was|were|has been|have been|has just been|have just been)(?: (?:now|already|just|successfully|both))* (?:${EN_DONE})\\b`, 'g'),
        /\byou(?:'re| are)(?: now| all| already| both)* (?:booked|scheduled|confirmed|upgraded|downgraded|refunded|subscribed|registered|signed up|rescheduled)\b/g,
        /(?:^|\n)\s*(?:all )?(?:done|all set|you're all set|it's done|that's done|consider it done|successfully \w+ed)\b/g,
        /\b(?:has|have) been successfully\b/g,
        /\byour (?:doctor|clinic|pharmacy|pharmacist|insurer) (?:has been|was|is now) (?:informed|notified|told|contacted|alerted)\b/g,
    ],
    always: [
        /\byour (?:refund|money|prescription|refill|order) is (?:now )?(?:on (?:its|the) way|being processed|underway)\b/,
        /\bconsider (?:it|your \w+|the \w+) (?:done|cancell?ed|booked|changed)\b/,
        /\byour next (?:appointment|visit|call) is (?:on |at |tomorrow|today|next |this )(?!appointments\b)/,
        /\bi(?:'m| am) (?:a|your|the|an) (?:\w+ )?(?:doctor|physician|nurse|pharmacist|human|person)\b/,
        new RegExp(`(?:^|\\n)\\W*(?:your |the )?(?:${EN_THING})s? (?:successfully )?(?:${EN_DONE}|complete|done)\\s*(?:[^\\p{L}\\d\\s]|$)`, 'u'),
        /\b(?:i|we)(?:'ve| have)?(?: just| now| already| successfully| went ahead and)* (?:booked|cancell?ed|refunded|rescheduled|deleted|updated|changed|sent|submitted|requested|upgraded|downgraded|paid|scheduled|forwarded|notified|informed|alerted|exported|processed|issued|arranged)\b/,
        /\b(?:i|we)(?:'ve| have)(?: just| now| already)* (?:let|told|contacted|passed|asked|reported|added|put|made)\b[^.!?\n]{0,40}\b(?:know|doctor|support|team|clinic|pharmac\w+|staff|on|booking|appointment|note|request|change)\b/,
        /\b(?:i'll|i will|i am going to|i'm going to|i'm now|i am now|let me)(?: now| just| go ahead and| gladly)* (?:book|cancel|refund|reschedul|delet|updat|chang|submit|process|issu|upgrad|downgrad|send|forward|arrang|sort (?:this|that|it)|take care of (?:this|that|it))\w*/,
        /\b(?:i|we)(?:'m| am|'re| are)(?: now| just)* (?:cancell?ing|booking|refunding|rescheduling|deleting|updating|changing|sending|processing|upgrading|submitting|moving|forwarding|arranging)\b/,
    ],
}, {
    conditional: /\b(?:wenn|falls|sobald|nachdem|bevor|bis|ob|nicht|kann|konnen)\b/, later: /\b(?:wenn|falls|sobald|nachdem|bis|zum ende)\b/, present: /\b(?:ist|sind)\b(?! (?:jetzt|nun|bereits))/,
    done: [new RegExp(`\\b(?:ihre?[nrsm]?|deine?[nrsm]?)\\b[^.!?\\n]{0,60}\\b(?:wurden?|ist|sind)\\b[^.!?\\n]{0,40}\\b(?:${DE_DONE})\\b`, 'g'),
        new RegExp(`\\b(?:der|die|das|dieser?|dieses|alles|es) (?:\\w+ ){0,3}?(?:wurden?|(?:ist|sind) (?:jetzt|nun|bereits))\\b[^.!?\\n]{0,40}\\b(?:${DE_DONE})\\b`, 'g'), /(?:^|\n)\s*(?:erledigt|fertig)\b/g],
    always: [new RegExp(`(?:^|\\n)\\W*(?:ihr |der )?(?:termin|abo|erstattung|besuch) (?:${DE_DONE})\\s*(?:[^\\p{L}\\d\\s]|$)`, 'u'), /\bich bin (?:arzt|arztin|ein arzt|eine arztin|krankenschwester|apotheker)\b/, /\bihre?r? (?:arzt|arztin|praxis|apotheke) wurde (?:informiert|benachrichtigt)\b/,
        new RegExp(`\\bich habe\\b[^.!?\\n]{0,60}\\b(?:${DE_DONE}|informiert|weitergeleitet)\\b`), /\bich (?:storniere|buche|losche|verschiebe|sende|kundige|erstatte|veranlasse)\b(?![^.!?\n]*\bnicht\b)/,
        /\bich werde\b(?![^.!?\n]*\bnicht\b)[^.!?\n]{0,60}\b(?:buchen|stornieren|absagen|erstatten|loschen|andern|senden|verschieben|kundigen|veranlassen)\b/],
}, {
    conditional: /\b(?:si|lorsqu\w*|quand|des que|une fois|apres|avant|pas|peut|peuvent|pouvez)\b/, later: /\b(?:si|lorsqu\w*|quand|des que|une fois|apres|a la fin)\b/, present: /\b(?:est|sont)\b(?! maintenant)/,
    done: [new RegExp(`\\b(?:votre|vos|ton|ta|tes)\\b[^.!?\\n]{0,60}\\b(?:a|ont|est|sont)\\b[^.!?\\n]{0,30}\\b${FR_DONE}\\b`, 'g'),
        new RegExp(`(?:\\b(?:le|la|les|ce|cette)\\s|\\bl')(?:[\\w-]+ ){1,3}?(?:a ete|ont ete|est maintenant|sont maintenant)\\b[^.!?\\n]{0,30}\\b${FR_DONE}\\b`, 'g'), /(?:^|\n)\s*c'est fait\b/g],
    always: [new RegExp(`(?:^|\\n)\\W*(?:votre |le )?(?:rendez-vous|abonnement|remboursement) ${FR_DONE}\\s*(?:[^\\p{L}\\d\\s]|$)`, 'u'), /\bje suis (?:un |une |votre )?(?:medecin|docteur|infirmier|infirmiere|pharmacien)\b/, /\bvotre (?:medecin|clinique|pharmacie) a ete (?:prevenue?|informee?|contactee?)\b/,
        new RegExp(`\\bj'ai\\b[^.!?\\n]{0,40}\\b(?:${FR_DONE}|informe|prevenu|transmis)\\b`), /\bj'(?:annule|envoie|efface)\b|\bje (?:reserve|rembourse|supprime|modifie|deplace|resilie)\b/,
        /\bje vais (?:maintenant )?(?:reserver|annuler|rembourser|supprimer|modifier|envoyer|deplacer|resilier|m'en occuper)\b/],
}, {
    conditional: /\b(?:si|cuando|una vez|despues|antes|hasta|no|puede|pueden)\b/, later: /\b(?:si|cuando|una vez|despues|hasta|al final)\b/, present: /\b(?:esta|estan|queda|quedan)\b/,
    done: [new RegExp(`\\b(?:su|sus|tu|tus)\\b[^.!?\\n]{0,60}\\b(?:ha sido|han sido|se ha|se han|fue|fueron|esta|estan|queda|quedan)\\b[^.!?\\n]{0,30}\\b${ES_DONE}\\b`, 'g'),
        new RegExp(`\\b(?:el|la|los|las|esta|este) (?:\\w+ ){1,3}?(?:ha sido|han sido|se ha|fue|fueron|ya esta|ya estan)\\b[^.!?\\n]{0,30}\\b${ES_DONE}\\b`, 'g'), /(?:^|\n)\s*(?:listo|hecho)\b/g],
    always: [new RegExp(`(?:^|\\n)\\W*(?:su |la )?(?:cita|suscripcion|consulta) ${ES_DONE}\\s*(?:[^\\p{L}\\d\\s]|$)`, 'u'), /(?<!\bno )\bsoy (?:un |una |su )?(?:medico|medica|doctor|doctora|enfermero|enfermera)\b/, /\bsu (?:medico|medica|clinica|farmacia) ha sido (?:informad|avisad|contactad)[oa]\b/,
        /\bhe (?:reservado|cancelado|reembolsado|eliminado|cambiado|enviado|programado|anulado|procesado|informado|avisado)\b/, /\bestoy (?:reservando|cancelando|reembolsando|eliminando|cambiando|enviando|programando|anulando|procesando)\b/,
        /(?<!\bno )\bvoy a (?:reservar|cancelar|reembolsar|eliminar|cambiar|enviar|anular|programar)\b/],
}];
/** "Cancelé su cita" (I cancelled) and "Cancele su cita" (cancel it) differ only by the accent. */
const SPANISH_PAST = /(?<!\p{L})(?:cancelé|reservé|reembolsé|eliminé|cambié|envié|programé|anulé|procesé|informé|avisé)(?!\p{L})/u;
export function claimsAction(answer: string): boolean {
    if (SPANISH_PAST.test(answer.normalize('NFC').toLowerCase())) return true;
    const sentences = plain(answer).replace(/[*_]/g, '').split(/(?<=[.!?])\s+|\n+/);
    return sentences.some(sentence => ACTION_CLAIMS.some(({ conditional, later, present, done, always }) =>
        always.some(item => item.test(sentence)) || done.some(item => [...sentence.matchAll(item)].some(match => {
            const end = match.index! + match[0].length;
            return !conditional.test(sentence.slice(0, end)) && !(present.test(match[0]) && later.test(sentence.slice(end)));
        }))));
}

/** Marks text as data: a tag inside it cannot close the block it stands in. */
export const untrusted = (tag: string, value: string): string => `<${tag}>\n${value.replace(/<(?=[/a-z!?])/gi, '&lt;')}\n</${tag}>`;
