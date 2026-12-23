// scrubPII runs before any text reaches a model provider or the assistant's history: personal details go, ordinary medical
// numbers stay. All people, numbers and addresses are invented; the IBANs are the published documentation examples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const { scrubPII } = require('./dist/communication-service/src/utils/fhir-mapper.js');
const { scrubChatText } = require('./dist/communication-service/src/utils/pii-scrubber.js');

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
  for (const text of ['1 '.repeat(20000), 'a'.repeat(50000), 'DE89 '.repeat(5000), 'my name is '.repeat(3000), '12 rue de la '.repeat(3000), '1-'.repeat(20000), 'Str. '.repeat(5000), '12 Aa Bb Cc '.repeat(3000)]) {
    const started = performance.now(); scrubPII(text); assert.ok(performance.now() - started < 1500, text.slice(0, 20));
  }
});
