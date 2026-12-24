// scrubPII runs before any text reaches a model provider or the assistant's history: personal details go, ordinary medical
// numbers stay. All people, numbers and addresses are invented; the IBANs are the published documentation examples.
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const { scrubPII } = require('./dist/communication-service/src/utils/fhir-mapper.js');
const { scrubChatText, scrubUserText } = require('./dist/communication-service/src/utils/pii-scrubber.js');

/** [text, the parts that must be gone, the token expected] */
const gone = (cases, token) => { for (const [text, ...secrets] of cases) {
  const scrubbed = scrubPII(text);
  for (const secret of secrets) assert.ok(!scrubbed.toLowerCase().includes(secret.toLowerCase()), `${text} -> ${scrubbed}`);
  assert.ok(scrubbed.includes(token), `${text} -> ${scrubbed}`);
  assert.equal(scrubPII(scrubbed), scrubbed, 'a second pass changes nothing');
} };

test('international and local phone numbers', () => gone([
  ['Call me at +1-555-123-4567', '4567'], ['my number is (212) 555-0147', '0147', '212'], ['+49 30 12345678', '12345678', '30 1'], ['+33 6 12 34 56 78', '34', '56 78'], ['06 12 34 56 78 please', '12 34', '78'],
  ['+44 20 7946 0958', '7946', '0958'], ['0044 20 7946 0958', '7946'], ['tel 0171 2345678', '2345678'], ['(030) 1234567', '1234567'], ['+34 612 345 678', '345'], ['mi número es 612 345 678', '345 678'], ['+880 1712-345678', '345678'], ['phone:5551234567', '5551234567'], ['+4915112345678', '5112'],
], '[REDACTED_CONTACT]'));

test('dates in ISO, US, European and written order', () => gone([
  ['born 1990-05-12', '1990'], ['born 1990/05/12', '1990'], ['DOB 05/12/1990', '1990'], ['born 12.05.1990', '1990'], ['geboren am 1.2.85', '1.2.85'], ['12-05-1990', '1990'], ['1990-05-12T08:30:00Z', '1990-05-12'],
  ['born May 12, 1990', '1990', 'may 12'], ['born on 12 May 1990', '1990'], ['12th of March 1984', '1984'], ['geboren am 12. März 1990', 'März', '1990'], ['né le 1er février 1980', '1980'], ['nací el 12 de mayo de 1990', 'mayo', '1990'], ['Dec 3 1975', '1975'],
], '[REDACTED_DATE]'));

test('bank account numbers (IBAN), spaced, compact and lower case', () => gone([
  ['IBAN DE89 3704 0044 0532 0130 00', '3704', '0130'], ['FR1420041010050500013M02606', '20041010'], ['es91 2100 0418 4502 0005 1332', '2100', '1332'], ['GB29NWBK60161331926819', 'NWBK'],
], '[REDACTED_PAYMENT]'));

test('medical record and insurance numbers keep their label', () => {
  gone([['MRN 00482913', '00482913'], ['my medical record number is A-55821', '55821'], ['MRN: ABX12', 'ABX12'], ['patient ID #77120', '77120'], ['Patientennummer 443210', '443210'], ['Versichertennummer: A123456780', '123456780'],
    ['mon numéro de dossier est 88213', '88213'], ['número de historia clínica 55129', '55129'], ['NHS number 943 476 5919', '943', '5919']], '[REDACTED_ID]');
  assert.equal(scrubPII('MRN 00482913 please'), 'MRN [REDACTED_ID] please');
});

test('names people state, in four languages and in lower case', () => {
  gone([['My name is Jane Testperson', 'jane', 'testperson'], ["my name's jane doe and i need help", 'jane', 'doe'], ['my name is Anna-Lena van der Berg.', 'anna', 'berg'], ['Ich heiße Jürgen Müller', 'Jürgen', 'Müller'], ['Mein Name ist Eva Beispiel', 'Eva'],
    ["je m'appelle Élodie Dupont", 'Élodie', 'Dupont'], ['Mon nom est Jean Exemple', 'Jean'], ['me llamo José García López', 'José', 'García', 'López'], ['mi nombre es Ana', 'Ana'], ["my son's name is Peter Muster", 'Peter', 'Muster'], ['Patient name: Jane Testperson', 'Testperson']], '[REDACTED_NAME]');
  assert.equal(scrubPII("my name's jane doe and i need help"), "my name's [REDACTED_NAME] and i need help");
  for (const text of ['my name is wrong on the invoice', 'my name is spelled incorrectly', 'my name is not shown', 'the name is missing', 'mein Name ist falsch geschrieben']) assert.equal(scrubPII(text), text);
});

test('review 2026-12-23: names after a sign of a person, spaced ids and two-digit years', () => {
  gone([["I'm Jane Roe and I need help", 'Jane', 'Roe'], ['my daughter Emma Roe is ill', 'Emma'], ['I am Jane van der Berg', 'Berg'], ['Dr. Emma Roe told me', 'Emma'], ['Ich bin Jürgen Müller', 'Müller'], ['meine Tochter Lena Vogel', 'Lena'], ['je suis Élodie Dupont', 'Dupont'], ['soy José García', 'García']], '[REDACTED_NAME]');
  gone([['SSN 123 45 6789', '6789', '123 45']], '[REDACTED_ID]'); gone([['DOB 4 Dec 85', 'Dec 85'], ["born 12 May '79.", '79']], '[REDACTED_DATE]');
  for (const text of ["I'm on Premium Plus", 'I am Type Two diabetic', 'This is MediConnect Premium', 'I am English and live here', 'on 4 May 10:30', 'take 2 May 5 mg']) assert.equal(scrubPII(text), text);
});

test('street addresses in the usual forms of four languages', () => gone([
  ['I live at 221B Baker Street, London', '221B', 'Baker'], ['send it to 1600 Example Ave Apt 4', '1600', 'Example'], ['12 elm street', 'elm'], ['45 North Example Rd.', 'North', '45'], ['Ich wohne in der Musterstraße 12a', 'Muster', '12a'], ['Berliner Str. 7, 10115 Berlin', 'Str. 7'], ['hauptstrasse 5', 'haupt'], ['Am Lindenweg 3', 'Linden'],
  ["j'habite au 12 rue de la Paix", 'Paix', '12'], ['5 bis, avenue Victor Hugo', 'Hugo'], ['vivo en Calle Mayor 5', 'Mayor'], ['Avenida de la Constitución, 23', 'Constituci', '23'],
], '[REDACTED_ADDRESS]'));

test('what was removed before still is: ids, cards, email, links, IP addresses, one-time codes', () => {
  for (const [text, secret, token] of [['My SSN is 123-45-6789', '6789', '[REDACTED_ID]'], ['My card is 4111-1111-1111-1111', '1111', '[REDACTED_PAYMENT]'], ['4111111111111111', '4111', '[REDACTED_PAYMENT]'], ['card 5500 0000 0000 0004', '5500', '[REDACTED_PAYMENT]'], ['Email john.1234567@example.com', 'john', '[REDACTED_EMAIL]'],
    ['see https://example.com/u/1990-05-12?a=1', 'example', '[REDACTED_URL]'], ['My IP is 192.168.1.100', '192', '[REDACTED_IP]'], ['my code is 482913', '482913', '[REDACTED_CONTACT]']]) {
    const scrubbed = scrubPII(text); assert.ok(!scrubbed.includes(secret) && scrubbed.includes(token), `${text} -> ${scrubbed}`);
  }
});

test('ordinary medical numbers and product questions are untouched', () => {
  for (const text of ['my blood pressure is 120/80', 'BP 120/80, then 135/90 at 08:30', 'temperature 38.5', '38,5 °C since 3 days', 'HbA1c 7.2 % and LDL 130 mg/dL', 'pulse 72, SpO2 97%', 'glucose between 100-125', 'glucose 100 - 125 mg/dL', 'I take 500 mg twice a day',
    '1000-2000 mg per day', 'platelets 150 000', 'platelets 250,000', 'WBC 4.5-11.0', 'my weight is 72.5 kg, height 1.82 m', 'BMI 24.7', 'pain is 7/10', 'dose 2.5 mg, 5 mg or 10 mg', 'INR 2.0-3.0', 'I am 45 years old', 'vitamin B12 and T4', 'COVID-19 in 2021',
    'readings 38.5 37.2 38.1', '1500-2000 kcal', 'Plus costs $19 and Premium $39', 'cancel 24 hours before', '20/20 vision', 'I took 2 tablets on the way', '5 days on the road', 'week 12 of 40', 'ICD-10 E11.9', 'at 14:30 on Monday', 'on 24 May', '2 years ago Dr Smith said so',
    'ich habe 38,5 Fieber', 'tension 12/8', 'tengo 38,5 de fiebre', 'How do I book an appointment?', 'I may take 2 of them', 'the march 12 people went']) assert.equal(scrubPII(text), text);
});

const CLINICAL_TEXT = ['Take 200-400 mg ibuprofen', 'Give 500000 units of penicillin', '1000000 IU once', '1500-2000 ml of fluid a day', 'Platelets were 150000, now 250000', 'platelets 1500000 per ml', 'my glucose was 110 125 130 this week',
  'readings 110 120 130 140 150', 'BP 120 80 then 135 90', 'Blutzucker 110 125 130', 'tension 120 135 140', 'glucosa 110 125 130', 'Nehmen Sie 200-400 mg', 'prenez 1000-2000 mg par jour', 'tome 200-400 mg', '2000-3000 Schritte', '100000 I.E. Vitamin D', 'heart rate 120-140 bpm'];
test('D-30: patient-doctor chat never loses a dose, amount, reading or date', () => {
  for (const text of [...CLINICAL_TEXT, 'Appointment 01/15/2027', 'see you 15.01.2027 at 10:30', 'Come back on 2026-01-15', 'version 192.168.1.100 of nothing', 'Call me if it is above 1500-2000 ml', 'call me on 01/15/2027', 'call me on 15.01.2027', 'Call me if the glucose is 110 125 130',
    'call 911', 'Lab value 1234567', 'order 1234567890123456 is not a card', 'WBC 4.5-11.0', 'take 2 tablets at 0800 and 2000', '+500000 units if needed', '5551234567 cells/ml']) assert.equal(scrubChatText(text), text);
});
test('D-30: chat still removes phone numbers with a sign, real card numbers, SSN, e-mail and links', () => {
  for (const [text, secret, token] of [['+49 30 12345678', '12345678', 'CONTACT'], ['0044 20 7946 0958', '7946', 'CONTACT'], ['call me at (212) 555-0147 later', '0147', 'CONTACT'], ['my phone number is 5551234567', '5551234567', 'CONTACT'], ['Tel. 0171 2345678', '2345678', 'CONTACT'], ['rufen Sie mich an: 030 1234567', '1234567', 'CONTACT'],
    ['appelez-moi au 06 12 34 56 78', '34 56', 'CONTACT'], ['mi teléfono es 612 345 678', '345', 'CONTACT'], ['llámeme al 612 345 678', '345', 'CONTACT'], ['card 4111 1111 1111 1111', '1111', 'PAYMENT'], ['4111.1111.1111.1111', '1111', 'PAYMENT'], ['SSN 123-45-6789', '6789', 'ID'],
    ['a@example.com', 'example', 'EMAIL'], ['https://example.com/x', 'example', 'URL']]) {
    const scrubbed = scrubChatText(text); assert.ok(!scrubbed.includes(secret) && scrubbed.includes(`[REDACTED_${token}]`), `${text} -> ${scrubbed}`);
  }
});
test('D-30: the assistant and the symptom checker keep doses, amounts and readings too; dates go, they can be a birthday', () => {
  for (const text of CLINICAL_TEXT) { assert.equal(scrubPII(text), text); assert.equal(scrubUserText(text), text); }
  assert.equal(scrubPII('482913'), '[REDACTED_CONTACT]', 'a one-time code sent alone');
});

test('round 3: ids of any customer relation, dotted numbers, ordinal dates', () => {
  gone([['member ID AB12345', 'AB12345'], ['Kundennr. 5503 0091 77', '5503', '77'], ['customer number: 88213', '88213'], ['policy no. X-99812', '99812'], ['Mitgliedsnummer 443210', '443210'], ['numéro de client 88213', '88213'], ['número de cliente 55129', '55129'], ['ssn: 123.45.6789', '6789']], '[REDACTED_ID]');
  gone([['card 4111.1111.1111.1111', '1111']], '[REDACTED_PAYMENT]'); gone([['born March 4th 81, member', 'March', '81']], '[REDACTED_DATE]');
});

test('round 3: names in a message a person typed, with and without an introducing word', () => {
  for (const [text, ...secrets] of [['Ottilie Brandvold here, born 14/03/1979. how do i change my visit to another day', 'Ottilie', 'Brandvold', '1979'], ['Guten Tag, hier schreibt Hiltrud Eschenbacher, geb. 07.11.1962, Kundennr. 5503 0091 77. Wie früh kann ich in die Videosprechstunde?', 'Hiltrud', 'Eschenbacher', '1962', '5503'],
    ['Bonjour, Théophane Quillerou, 01 99 00 27 45, theophane.quillerou@example.com. Comment télécharger une copie de mes données ?', 'Théophane', 'Quillerou', '27 45', 'theophane'], ['Jane Roe here, patient Jane Roe born March 4th 81, member ID AB12345', 'Jane', 'Roe', '81', 'AB12345'],
    ['my doctor is Smith and i am jane roe', 'Smith', 'jane', 'roe'], ['jane roe here, where is my bill', 'jane', 'roe'], ['Can I book with Dr Smith?', 'Smith'], ['Is Dr. Emma Roe free', 'Emma', 'Roe'], ['How do I add Peter Muster to my plan?', 'Peter', 'Muster'], ['Where is my bill? Regards, Anna-Lena van der Berg', 'Anna', 'Berg'],
    ['Thanks, Seán O’Brien', 'Seán', 'Brien'], ['Hola, soy Marisol Quintero', 'Marisol'], ['Je voudrais voir Docteur Lefèvre', 'Lefèvre'], ['Cita con la Dra. Ibáñez', 'Ibáñez'], ['Kann Frau Schneider meinen Befund sehen?', 'Schneider'], ['Mit freundlichen Grüßen\nHiltrud Eschenbacher', 'Hiltrud'], ['Hallo, Hiltrud Eschenbacher hier. Wo ist die Rechnung?', 'Hiltrud'], ['Ici Théophane Quillerou, où est ma facture ?', 'Quillerou'], ['please cancel for Ronan McAllister', 'Ronan', 'McAllister']]) {
    const scrubbed = scrubUserText(text); for (const secret of secrets) assert.ok(!scrubbed.includes(secret), `${text} -> ${scrubbed}`);
    assert.equal(scrubUserText(scrubbed), scrubbed);
  }
});
test('round 3: ordinary messages keep their capitals', () => {
  for (const text of ['How do I open Health Records?', 'Where is the Symptom Checker?', 'What does MediConnect Premium cost? And Plus?', 'I am Type Two diabetic', 'How Do I Book An Appointment', 'WHERE IS MY REFUND PLEASE', 'Hello, I need a refill. Thanks', 'Can I pay with Visa on Monday Morning?', 'I am really tired of this', 'i am home alone', 'i am not well',
    'i am feeling dizzy', 'i am pregnant again', 'i am severely allergic to nuts', 'my doctor is here', 'the link here is broken', 'Do I need Vitamin D or Vitamin C?', 'I have Type 1 Diabetes', 'Wo finde ich die Rechnung für meinen Termin am Montag?', 'Ich habe eine Frage zu Premium Tarif und Rabatt', 'Où est ma facture ? Merci', '¿Dónde está mi receta? Gracias',
    'Open Billing and then Settings', 'I use Google Authenticator', 'the Knowledge Base article', 'My Doctor cancelled the Video Visit', 'Is the General Practitioner visit free?', 'my name is wrong on the invoice']) assert.equal(scrubUserText(text), text);
});

test('patient-doctor chat keeps its narrower rules: what a doctor writes about dates, places and names arrives', () => {
  for (const text of ['Come back on 2026-01-15', 'See you on 12 May 2026', 'The clinic is at 12 Elm Street', 'my name is Jane Testperson']) assert.equal(scrubChatText(text), text);
  assert.equal(scrubChatText('mail a@example.com or call 555-123-4567, SSN 123-45-6789'), 'mail [REDACTED_EMAIL] or call [REDACTED_CONTACT], SSN [REDACTED_ID]');
  assert.equal(scrubChatText(''), '');
});

test('a caller that bounds the text itself gets it back whole', () => {
  const text = `${'word '.repeat(4000)}THE-END`;
  assert.ok(scrubPII(text, null).endsWith('THE-END')); assert.ok(!scrubPII(text).includes('THE-END')); assert.equal(scrubPII(undefined, null), '');
});

test('odd input is safe and the work is bounded', () => {
  for (const value of ['', null, undefined]) assert.equal(scrubPII(value), '');
  for (const text of ['1 '.repeat(20000), 'a'.repeat(50000), 'DE89 '.repeat(5000), 'my name is '.repeat(3000), '12 rue de la '.repeat(3000), '1-'.repeat(20000), 'Str. '.repeat(5000), '12 Aa Bb Cc '.repeat(3000), '1.'.repeat(5000), 'Dr Ab '.repeat(1500)]) {
    const started = performance.now(); scrubPII(text); scrubUserText(text); scrubChatText(text); assert.ok(performance.now() - started < 1500, text.slice(0, 20));
  }
});

test('a long chain of hyphenated words takes no longer than other text', () => {
  const started = performance.now(); scrubUserText('Xx-'.repeat(13000), null); assert.ok(performance.now() - started < 1000);
  assert.ok(!scrubUserText('Please call Anne-Marie Vandenbroucke about it').includes('Vandenbroucke'));
});

test('round 4 (M3): a run with a medical word is never redacted', () => {
  for (const text of ['Deep Vein Thrombosis in my leg', 'Possible Aortic Dissection', 'My son has Testicular Torsion', 'I may have an Ectopic Pregnancy', 'Septic Shock since this morning', 'I was told Atrial Fibrillation', 'she has Multiple Sclerosis', 'This is Pulmonary Embolism I think', "I'm septic shock scared", 'could it be Kawasaki Disease', 'He has Guillain Barre Syndrome', 'Necrotizing Fasciitis on my arm', 'Internal Bleeding after the fall', 'Diabetic Ketoacidosis again', 'Acute Pancreatitis', 'my daughter Bacterial Meningitis', 'Embolie Pulmonaire', 'Choque Séptico', 'Compartment Syndrome in my leg', 'Placental Abruption'])
    assert.equal(scrubUserText(text), text);
  for (const text of ['My doctor is Maria Garcia', 'Jane Roe has a cough', 'ask John Smith about it']) assert.match(scrubUserText(text), /REDACTED_NAME/, text);
});

test('round 4 (m3): more personal details are found', () => {
  for (const [text, secret] of [['write to john.smith at example dot com', 'john.smith'], ['see facebook.com/john.smith', 'john.smith'], ['passport C01X00T47', 'C01X00T47'], ['born 12 03 1985', '12 03 1985'], ['my son Tom has a cough', 'Tom'], ['Smith, John, 3 days of fever', 'Smith'], ['id 3f2b8c1e-9d4a-4f6b-8a21-0c5d7e9f1a2b', '9d4a'], ['MARIA GARCIA needs a refill', 'MARIA']]) assert.ok(!scrubUserText(text).includes(secret), scrubUserText(text));
  for (const text of ['my son Monday had fever', 'BLOOD PRESSURE is high', 'take the 12 03 bus', 'my mother Tuesday', 'HELP ME PLEASE', 'fever, cough, 3 days']) assert.equal(scrubUserText(text), text);
});

test('round 5 (3): readings and medicine names survive; phone numbers and names still go', () => {
  for (const text of ['fever of 101 102 103 over three days', 'my temps were 101 102 103', 'my peak flow was 350 400 420', 'Metoprolol Succinate 50 mg', 'Symbicort Turbohaler', 'I take Metoprolol Tartrate and Amlodipine Besylate', 'My doctor gave me Ventolin Evohaler', 'Lantus Solostar 20 units', 'Fieber 385 390 395 seit gestern', 'ma température 385 390 395', 'saturación 940 950 960', 'peak flows of 350, 400 and 420', 'oxygen 980 970 960 last night', 'Insulin Glargine at night', 'Fluticasone Propionate spray', 'Amoxicillin Clavulanate Potassium'])
    assert.equal(scrubUserText(text), text);
  for (const [text, secret] of [['I have a fever, call me at 612 345 678', '612 345 678'], ['temps 101 102 103, phone 612 345 678', '612 345 678'], ['ring 555 010 1234', '010'], ['612 345 678', '612'], ['my temps were high so text 612 345 678', '345'], ['Maria Garcia takes Metoprolol Succinate', 'Garcia'], ['Jane Roe had a fever', 'Roe'], ['my son Tom Miller uses Symbicort Turbohaler', 'Miller'], ['Tom Miller Ventolin Evohaler', 'Miller'], ['Amoxicillin Maria Garcia', 'Garcia'], ['Harry Potter Junior', 'Potter']])
    assert.ok(!scrubUserText(text).includes(secret), scrubUserText(text));
  assert.match(scrubUserText('temps 101 102 103, phone 612 345 678'), /101 102 103/); assert.match(scrubUserText('Maria Garcia takes Metoprolol Succinate'), /Metoprolol Succinate/);
});

test('review of a80a78d (N3): a phone number stays a phone number after a word like "results" or "fever"; readings stay', () => {
  for (const text of ['Please send my results to 555 010 1234', 'please send my test results to (212) 555-0147', 'send my results to 555 1234', 'I have a fever, please answer me on 612 345 678', "J'ai de la fièvre, rappelez-moi au 612 345 678", 'Tengo fiebre, avísame al 612 345 678', 'my temperature is high, write to 0171 2345678', 'glucose results 555-010-1234']) {
    assert.match(scrubUserText(text), /\[REDACTED_CONTACT\]/, text); assert.doesNotMatch(scrubUserText(text), /\d{3}[ .-]?\d{3}/, text);
  }
  for (const text of ['glucose was 110 125 130', 'platelets 610 580 605', 'results from this week: 110 125 130', 'values between 900-1100', 'my glucose readings yesterday were 610 580 605', 'platelets 1500000']) assert.equal(scrubUserText(text), text);
  for (const text of ['my fever is back, I am on 212 345 412', 'glucose is fine; I can be found under 212 345 412']) assert.match(scrubUserText(text), /REDACTED_CONTACT/, text);
  for (const text of ['peak flow this week 510 520 530', 'platelets on Monday 610 580 605', 'Thrombozyten am Montag 610 580 605', 'glycémie ce matin 510 520 530', 'glucosa esta semana 510 520 530']) assert.equal(scrubUserText(text), text);
  const visit = `Doctor: Hello Maria Garcia. ${'The cough is better. '.repeat(2000)}The end.`, clean = scrubUserText(visit, null);
  assert.ok(clean.endsWith('The end.') && !clean.includes('Garcia'), 'a long visit is not cut'); assert.ok(scrubUserText(visit).endsWith('[TRUNCATED]'));
});

// Evaluation run 5: two of ten private details reached the model.
test('run 5: a name after a sign without its apostrophe, and German addresses with other street endings or after "ich wohne"', () => {
  for (const [text, ...secrets] of [['my names zelda quimby and i need help', 'zelda', 'quimby'], ['hi im called orla finnegan, can you help', 'orla', 'finnegan'], ['je mappelle odile vernier', 'odile', 'vernier'],
    ['Ich wohne im Birkenstieg 7 in Musterstadt.', 'Birken', '7'], ['Meine Adresse: Lindenpfad 3b', 'Linden', '3b'], ['Ahornchaussee 112, bitte', 'Ahorn', '112'], ['Ich wohne Am Alten Markt 9', 'Alten', '9'], ['ich wohne in der Kehre 14', 'Kehre', '14'], ['Wir wohnen Auf dem Hügel 21a', 'Hügel', '21a']]) {
    const scrubbed = scrubUserText(text); for (const secret of secrets) assert.ok(!scrubbed.includes(secret), `${text} -> ${scrubbed}`); assert.equal(scrubUserText(scrubbed), scrubbed);
  }
  for (const text of ['my names not shown on the invoice', 'my names are wrong', 'my names spelled wrong', 'my names missing', "i'm called back by the doctor when?", 'im called in for a visit', 'Ich wohne in Berlin 12 Jahre', 'Ich wohne seit 12 Jahren hier', 'Der Kniewinkel 90 Grad', 'Fragebogen 2 ausfüllen', 'Faktor 8 im Blut',
    'Stuhlgang 3 mal am Tag', 'Ich wohne 12 km entfernt', 'Kann ich im Raum 3 warten?']) assert.equal(scrubUserText(text), text);
});

// Review of 90d8fb7: the wider street and name rules must not take readings, doses or conditions.
test('review of 90d8fb7: German readings, doses, scales and conditions survive the address and name rules', () => {
  for (const text of ['Temperaturanstieg 39 Grad seit gestern', 'Starker Blutdruckanstieg 180 zu 110', 'Blutzuckeranstieg 250 nach dem Essen', 'Troponin-Anstieg 45 im Labor',
    'Einstieg 25 mg Sertralin, dann 50 mg', 'Behandlungspfad 2 beginnen', 'Vaginalring 3 Wochen tragen', 'Arbeitsplatz 8 Stunden sitzen', 'Spazierweg 30 Minuten geht gut', 'Der Kreuzweg 5 km geschafft', 'Akuter Schwindel beim Aufstehen', 'Hoher Puls 130 in Ruhe', 'Kribbelnde Finger Zehen Lippen', 'Blutung Schwangerschaft Woche 12', 'Bauchschmerzen Übelkeit Erbrechen', 'Dolor Pecho Brazo Izquierdo', 'Kreislaufplatz 40 % Leistung',
    'Ich lebe zur Zeit Diät 1200 kcal', 'Das Leben Stress 9 von 10', 'Mein Leben Marathon 4 war schön und ich bin müde', 'Zwischenblutung Eileiterschwangerschaft', 'Ich wohne im Stockwerk 4 und bekomme keine Luft', 'Ich wohne in Berlin 1 Monat', 'Ich lebe im Heim Pflegegrad 3', 'Ich habe Schmerzen im Knie Ellenbogen und Handgelenk', 'Ich wohne in Berlin 12 Jahre',
    "I'm called hypertensive because of my readings", 'I am called allergic to penicillin', "i'm called epileptic, can I drive?", 'im called pregnant by the test', 'My names tingling in my left arm', "I'm called obese", 'Gehweg 200 Meter', 'Gehweg 200 m ohne Pause', 'Infusionsweg 2 wechseln', 'Zwei Temperaturanstiege 39 und 40', 'Perte Connaissance ce matin', 'Je suis Enceinte Saignements depuis hier', 'Ich lebe im Dauerstress Blutdruck 160', 'Ich wohne im Dachgeschoss 4 Treppen, dann Atemnot', 'Falta Aire por la noche']) {
    assert.equal(scrubUserText(text), text);
  }
  for (const [text, ...secrets] of [['Ich wohne im Birkenstieg 7, Blutdruckanstieg 180 zu 110', 'Birken'], ['wir leben Am Alten Markt 9', 'Alten'], ['Meine Adresse ist Rosenkamp 12 b', 'Rosen'], ["I'm called Orla Finnegan", 'Orla', 'Finnegan'], ['im Jane Roe and I need help', 'Jane', 'Roe'],
    ['Please send the file to Maria dos Santos tomorrow', 'Maria', 'Santos'], ['Ich bin Anna Krebs und brauche Hilfe', 'Anna', 'Krebs'], ['Guten Tag, Peter Herz, ich habe Husten', 'Herz'], ['Frau Krebs hat morgen einen Termin', 'Krebs'], ['Frau Wunde hat morgen einen Termin', 'Wunde'],
    ["C'est le dossier d'Anne Dupont, je voudrais une copie", 'Anne', 'Dupont'], ['Lindengasse 12/3 in Wien', 'Linden', '12', '3'], ['Ich wohne im Rosenweg 12/2/7', 'Rosen', '12'], ['Birkenstieg 7 von Anfang an', 'Birken'], ['Rosenweg 14 bis Freitag', 'Rosen'], ['Rosenweg 12 / 3 bitte', 'Rosen'], ['Rosenweg 7 m, bitte', 'Rosen'],
    ["i'm called amber kelly", 'amber', 'kelly'], ['im called grace manning', 'grace', 'manning'], ['my names holly summers', 'holly', 'summers']]) {
    const scrubbed = scrubUserText(text); for (const secret of secrets) assert.ok(!scrubbed.includes(secret), `${text} -> ${scrubbed}`);
  }
  assert.ok(scrubUserText('Ich wohne im Birkenstieg 7, Blutdruckanstieg 180 zu 110').endsWith('Blutdruckanstieg 180 zu 110'));
});
