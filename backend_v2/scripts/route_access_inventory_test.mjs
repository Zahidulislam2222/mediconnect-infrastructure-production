// Every router route of the five Node services, called as someone who may not see the test patient, and without sign-in.
// Anything of the patient in an answer, a write that touches their records, or a route that only ever answered 400, 409 or
// 5xx (so it was not really tested) fails here. So does a read that shows the data to nobody (an outsider's empty answer
// then proves nothing), and a key or an index that the table does not have (the live table would refuse the request). Added 2026-12-23: prescribing, lab reports, HL7, patient search and bulk
// export had no such check. Not covered: routes defined in a service's index.ts (health, the signed payment webhook, the
// emergency-first symptom route) and the Python services, which have their own tests.
import './fixtures/no-cloud.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';

for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1]) ? `test-${match[1].toLowerCase()}` : match[2] || `test-${match[1].toLowerCase()}`;
}
// The live names, so that every request can be held against the recorded keys of its table. Nothing leaves this computer (fixtures/no-cloud.mjs).
Object.assign(process.env, JSON.parse(readFileSync(new URL('./fixtures/live-table-settings.json', import.meta.url), 'utf8')).settings, { // and those the recorded releases did not set yet
  TABLE_DOCTORS: 'mediconnect-doctors', DYNAMO_TABLE_PATIENTS: 'mediconnect-patients', TABLE_DOCTOR_PAYOUTS: 'mediconnect-doctor-payouts', TABLE_CLINICAL_NOTES: 'mediconnect-clinical-notes',
  TABLE_SCHEDULES: 'mediconnect-doctor-schedules', TABLE_SHIFTS: 'mediconnect-staff-shifts', TABLE_TASKS: 'mediconnect-staff-tasks', TABLE_ANNOUNCEMENTS: 'mediconnect-staff-announcements' });
process.env.AWS_EC2_METADATA_DISABLED = 'true';
delete process.env.REDIS_URL; // in-memory rate limits
process.env.MPI_SOUNDEX_GSI = ''; // optional, and not set live: the table has no such index

const PATIENT = 'victim-patient', OWNER = 'treating-doctor', MARKER = 'LEAK-MARKER', APPOINTMENT = '00000000-0000-4000-8000-00000000dead';
const realFetch = globalThis.fetch;
const SOON = new Date(Date.now() + 86400000).toISOString();

/** Who calls. None of them may see or change anything about the test patient. */
const CALLERS = {
  'another patient': { user: { id: 'other-patient' }, patient: { isIdentityVerified: true } },
  'a doctor who is not approved, with a care link': { user: { id: 'new-doctor', isDoctor: true }, doctor: { verificationStatus: 'PENDING_OFFICER_APPROVAL', isIdentityVerified: true }, linked: true },
  'a suspended doctor, with a care link': { user: { id: 'held-doctor', isDoctor: true }, doctor: { verificationStatus: 'SUSPENDED', isIdentityVerified: true }, linked: true },
  'a staff member': { user: { id: 'staff-member', isStaff: true } },
  'nobody signed in': { user: { id: 'nobody' }, anonymous: true },
  'a doctor whose only visit with the patient was missed': { user: { id: 'former-doctor', isDoctor: true }, doctor: { verificationStatus: 'APPROVED', isIdentityVerified: true }, former: true },
  'an approved doctor who does not treat the patient': { user: { id: 'busy-doctor', isDoctor: true }, doctor: { verificationStatus: 'APPROVED', isIdentityVerified: true } },
};

/** Who may see the patient's data. A read that shows them nothing either proves nothing about the callers above. */
const INSIDERS = {
  'the patient': { insider: true, user: { id: PATIENT, isPatient: true, groups: ['patient'] }, patient: { isIdentityVerified: true } },
  'the doctor who treats them': { insider: true, user: { id: OWNER, isDoctor: true }, doctor: { verificationStatus: 'APPROVED', isIdentityVerified: true } },
  'an administrator': { insider: true, user: { id: 'administrator', isAdmin: true, groups: ['admin'] } },
};

/** Rows about the test patient, one shape for every table: whatever a handler reads carries the marker. */
const victimRow = {
  patientId: PATIENT, userId: PATIENT, sourcePatientId: PATIENT, targetPatientId: 'victim-patient-2', doctorId: OWNER, orderingProviderId: OWNER, authorId: OWNER,
  referringDoctorId: OWNER, targetDoctorId: OWNER, performedBy: OWNER, requestedBy: OWNER, createdBy: OWNER, assignedTo: OWNER, staffId: OWNER,
  prescriptionId: 'victim-record', orderId: 'victim-record', referralId: 'victim-record', reconId: 'victim-record', reportId: 'victim-record', carePlanId: 'victim-record',
  appointmentId: APPOINTMENT, billId: 'victim-record', authId: 'victim-record', exportId: 'victim-record', recordId: 'victim-record', allergyId: 'victim-record',
  immunizationId: 'victim-record', assessmentId: 'victim-record', messageId: 'victim-record', sessionId: 'victim-record', connectionId: 'victim-record', overrideId: 'victim-record',
  referenceId: 'victim-record', conversationId: `CONV#${OWNER}#${PATIENT}`, status: 'completed', paymentStatus: 'UNPAID', relationship: 'isTreatedBy', timeSlot: SOON, createdAt: SOON,
  name: MARKER, email: MARKER, phone: MARKER, notes: MARKER, note: MARKER, medication: MARKER, patientName: MARKER, lastName: MARKER, firstName: MARKER, text: MARKER, content: MARKER,
  resultValue: MARKER, resultUnit: MARKER, testDisplay: MARKER, conditionDisplay: MARKER, reason: MARKER, description: MARKER, diagnosis: MARKER, instructions: MARKER, title: MARKER,
  isIdentityVerified: true, role: 'patient', isActive: true, cmsPatientId: MARKER, expiresAt: SOON, scope: 'patient', city: MARKER, dob: '1980-01-01', gender: 'other', checkId: 'victim-record',
  substance: 'x', cvxCode: '207', administrationDate: '2026-01-01', consentType: 'x', tests: [{ loinc: '718-7', display: 'x' }],
  identifiedRisks: [{ category: MARKER, severity: 'high', relatedZCodes: [{ code: 'Z59.0', display: MARKER }] }], result: { planName: MARKER, eligible: true, active: true },
};
/** What only some tables hold. */
const shapeOf = (table, user) => table === process.env.TABLE_PRIOR_AUTH ? { requestedBy: 'another-doctor' } : table === process.env.TABLE_EHR ? { type: 'IMAGING_STUDY' } : table === process.env.TABLE_EXPORTS && user.isAdmin ? { requestedBy: user.id }
  : table === process.env.TABLE_EMERGENCY_ACCESS ? { overrideId: 'ACTIVE#victim-record', grantId: 'victim-record', actorId: OWNER, reasonText: MARKER, grantedAtMs: Date.now(), expiresAtMs: Date.now() + 600000 } : {};
/** The states a record is tried in: a handler that stops at the state would never reach its access check. */
const STATES = ['completed', 'COMPLETED', 'CONFIRMED', 'PENDING'];

/** Evaluates the filter and key expressions DynamoDB accepts, so an owner filter in a handler counts. */
function holds(expression, row, input) {
  const tokens = expression.match(/<>|<=|>=|[()=<>,]|[#:\w.[\]]+/g); let at = 0;
  const path = token => token.split('.').reduce((value, part) => value?.[input.ExpressionAttributeNames?.[part] ?? part], row);
  const operand = () => { const token = tokens[at++]; if (/^size$/i.test(token)) { at++; const value = operand(); at++; return value?.length ?? 0; } return token.startsWith(':') ? input.ExpressionAttributeValues[token] : path(token); };
  const args = () => { at++; const list = [operand()]; while (tokens[at] === ',') { at++; list.push(operand()); } at++; return list; };
  const primary = () => {
    if (/^not$/i.test(tokens[at])) { at++; return !primary(); }
    if (tokens[at] === '(') { at++; const value = any(); at++; return value; }
    const call = tokens[at].toLowerCase();
    if (call === 'attribute_exists') { at++; return args()[0] !== undefined; }
    if (call === 'attribute_not_exists') { at++; return args()[0] === undefined; }
    if (call === 'begins_with') { at++; const [value, start] = args(); return String(value ?? '').startsWith(start); }
    if (call === 'contains') { at++; const [value, part] = args(); return (value ?? '').includes(part); }
    const left = operand(), operator = tokens[at++].toLowerCase();
    if (operator === 'in') return args().includes(left);
    if (operator === 'between') { const low = operand(); at++; const high = operand(); return left >= low && left <= high; }
    const right = operand();
    return { '=': left === right, '<>': left !== right, '<': left < right, '>': left > right, '<=': left <= right, '>=': left >= right }[operator];
  };
  const all = () => { let value = primary(); while (/^and$/i.test(tokens[at] ?? '')) { at++; const next = primary(); value = value && next; } return value; };
  const any = () => { let value = all(); while (/^or$/i.test(tokens[at] ?? '')) { at++; const next = all(); value = value || next; } return value; };
  return any();
}

const env = name => process.env[name];

/** Keys and indexes recorded from the live tables. */
const LIVE_TABLES = JSON.parse(readFileSync(new URL('./fixtures/live-dynamodb-keys.json', import.meta.url), 'utf8')).tables;
/** What the live table would refuse about a request; undefined when it fits or the table is not in the file. */
function misfit(kind, input) {
  const table = LIVE_TABLES[input.TableName];
  if (!table) return undefined;
  if (input.Key && Object.keys(input.Key).sort().join() !== [...table.key].sort().join()) return `${input.TableName} has no key ${Object.keys(input.Key)}`;
  if (input.Item && !table.key.every(name => input.Item[name] !== undefined)) return `${input.TableName} is given a row without ${table.key.filter(name => input.Item[name] === undefined)}`;
  if (kind !== 'QueryCommand') return undefined;
  const index = table.indexDetails[input.IndexName], keys = input.IndexName ? index && [index.hash, index.range].filter(Boolean) : table.key;
  if (!keys) return `${input.TableName} has no index ${input.IndexName}`;
  const asked = [...input.KeyConditionExpression.matchAll(/([#\w]+)\s*(?:=|<|>|BETWEEN)|begins_with\(\s*([#\w]+)/gi)].map(([, a, b]) => input.ExpressionAttributeNames?.[a ?? b] ?? a ?? b);
  return asked.includes(keys[0]) && asked.every(name => keys.includes(name)) ? undefined : `${input.TableName} ${input.IndexName ?? ''} cannot be asked by ${asked}`;
}
function database(caller, writes, misfits) {
  const { user, doctor, patient, linked, state } = caller, victim = { ...victimRow, status: state };
  const row = (table, key = {}) => {
    if (table === env('TABLE_KNOWLEDGE_BASE')) return undefined;
    if ([env('DYNAMO_TABLE_DOCTORS'), env('TABLE_DOCTORS')].includes(table) || 'doctorId' in key && Object.keys(key).length === 1) {
      return key.doctorId === user.id && doctor ? { doctorId: user.id, name: 'Dr Caller', ...doctor } : key.doctorId === OWNER ? { doctorId: OWNER, name: 'Dr Public', verificationStatus: 'APPROVED', isIdentityVerified: true } : undefined;
    }
    if (table === env('TABLE_GRAPH')) { // the two care links that exist, stored in both directions
      const pair = [key.PK, key.SK].map(end => String(end).split('#')[1]).sort().join(), exists = [[PATIENT, OWNER], ...(linked ? [[PATIENT, user.id]] : [])].some(link => [...link].sort().join() === pair);
      return exists ? { ...key, relationship: 'isTreatedBy' } : undefined;
    }
    if (key.patientId && key.patientId !== PATIENT) return key.patientId === user.id && patient ? { patientId: user.id, name: 'Caller', ...patient } : undefined;
    // Rows found by their own id belong to the test patient; ids that name the caller belong to the caller.
    return !caller.insider && JSON.stringify(key).includes(user.id) ? undefined : { ...victim, ...shapeOf(table, user), ...key };
  };
  return { send: async command => {
    const input = command.input ?? {}, kind = command.constructor.name;
    for (const one of kind === 'TransactWriteCommand' ? input.TransactItems.flatMap(Object.values) : kind === 'BatchWriteCommand' ? Object.entries(input.RequestItems).flatMap(([TableName, list]) => list.map(entry => ({ TableName, ...(entry.PutRequest ?? entry.DeleteRequest) }))) : [input]) { const wrong = misfit(kind, one); if (wrong) misfits.add(wrong); }
    if (kind === 'GetCommand') return { Item: row(input.TableName, input.Key) };
    if (kind === 'BatchGetCommand') return { Responses: Object.fromEntries(Object.entries(input.RequestItems).map(([name, { Keys }]) => [name, Keys.map(key => row(name, key)).filter(Boolean)])) };
    if (kind === 'QueryCommand' || kind === 'ScanCommand') {
      // Doctors and health articles are public; they are no patient's data.
      if ([env('DYNAMO_TABLE_DOCTORS'), env('TABLE_DOCTORS'), env('TABLE_KNOWLEDGE_BASE')].includes(input.TableName)) return { Items: [], Count: 0 };
      const graph = input.TableName === env('TABLE_GRAPH') ? { PK: `PATIENT#${PATIENT}`, SK: `DOCTOR#${OWNER}` } : {};
      const missed = caller.former && input.TableName === env('TABLE_APPOINTMENTS') ? [{ ...victim, appointmentId: 'missed-visit', doctorId: user.id, status: 'CANCELLED_NO_SHOW' }] : [];
      const twin = input.TableName === env('TABLE_PATIENTS') && caller.user.isAdmin ? [{ ...victim, patientId: 'victim-patient-2', cognitoSub: 'victim-patient-2' }] : []; // the same person registered twice
      const Items = [{ ...victim, ...graph, ...shapeOf(input.TableName, user) }, ...missed, ...twin].filter(item => [input.KeyConditionExpression, input.FilterExpression].every(expression => !expression || holds(expression, item, input)));
      return { Items, Count: Items.length };
    }
    if (/^(Put|Update|Delete|TransactWrite|BatchWrite)Command$/.test(kind)) { writes.push(input); return {}; }
    return {};
  } };
}

/** One request body with every field the schemas know; validate() drops the rest. Paths that need other values are below. */
const BODY = user => ({
  patientId: PATIENT, doctorId: user.isDoctor ? user.id : OWNER, prescriptionId: 'victim-record', orderId: 'victim-record', appointmentId: APPOINTMENT, billId: 'victim-record',
  medication: 'test-med', token: 'PICKUP-victim-record', testLoinc: '94500-6', resultValue: 'Detected', tests: ['94500-6'], results: [{ loinc: '94500-6', value: '1' }], specialtyCode: '394579002',
  medicationSources: [{ sourceName: 'x', medications: [{ name: 'x' }] }], medications: [{ rxcui: '1' }], reasonCode: 'unconscious', reasonText: 'Synthetic test reason', context: { patientId: PATIENT },
  action: 'add_clinical_note', note: 'x', substance: 'x', conditionCode: 'U07.1', cvxCode: '207', responses: [{ questionId: 'x', answerCode: 'x' }], title: 'x', message: 'MSH|^~\\&|A|B|C|D|1||ADT^A01|1|P|2.5.1',
  sourcePatientId: PATIENT, targetPatientId: 'victim-patient-2', firstName: MARKER, lastName: MARKER, policyVersion: '1', consentType: 'x', name: 'x', email: 'caller@example.invalid',
  timeSlot: SOON, paymentToken: 'pm_test', paymentMethodId: 'pm_test', cptCodes: ['99213'], payerId: 'x', memberId: 'x', serviceCategories: ['30'], category: 'imaging', items: [{ description: 'x' }], decision: 'approved',
  consentDetails: { agreedToTerms: true }, selfieImage: 'aGVsbG8=', imageBase64: 'aGVsbG8=', modelType: 'READMISSION', transcript: 'Synthetic text', text: 'I have a mild headache', recipientId: PATIENT, type: 'message', content: 'x', bucketName: 'test-bucket', s3Key: `patient/${PATIENT}/x.jpg`, newRate: 100,
});

/** Path parameters: every id names the test patient, their doctor or one of their records. */
const PARAMS = { patientId: PATIENT, appointmentId: APPOINTMENT, rxcui: '1', conceptId: '1234567', exportId: 'victim-record', resourceType: 'Patient', code: 'x', hookId: 'patient-view', policyId: 'x' };
const pathFor = (path, service) => path.replace(/\\\$/g, '$').replace(/:(\w+)\??/g, (_, name) => PARAMS[name] ?? (name === 'id' ? (service === 'doctor' ? OWNER : PATIENT) : 'victim-record')).replace(/\*/g, 'x');

/**
 * Per route: `query`/`body` it needs instead of the common ones, `bodies` for a route with several actions; `reason` for a
 * 400/409/5xx that is its right answer here; `shows` text that proves an insider got the data; `empty` why nobody sees any; `noWrite` why a request that is no GET stores nothing here; `byDesign` for a caller who may use it, `public` for a route without sign-in,
 * `sends` for a message that may go out, each with why.
 */
const SPECIAL = JSON.parse(readFileSync(new URL('./fixtures/route-access-special.json', import.meta.url), 'utf8'));

function routesOf(router) {
  return router.stack.filter(layer => layer.route).flatMap(({ route }) => [route.path].flat().flatMap(path =>
    Object.keys(route.methods).filter(method => method !== '_all').map(method => ({ method: method.toUpperCase(), path }))));
}

const used = new Set();
const SERVICES = {
  patient: { routers: { '/': 'modules/iot/iot.routes.js', '': 'routes/patient.routes.js' } }, // in the order of api-routes.ts
  doctor: { routers: { '': 'modules/clinical/clinical.routes.js', '/': 'routes/doctor.routes.js' } },
  booking: { routers: { '': 'routes/booking.routes.js', '/subscriptions': 'routes/subscription.routes.js' } },
  communication: { routers: { '': 'routes/communication.routes.js', '/ai': 'routes/ai.routes.js', '/chatbot': 'routes/chatbot.routes.js' } },
  staff: { routers: { '': 'routes/staff.routes.js' } },
};

for (const [service, { routers }] of Object.entries(SERVICES)) {
  test(`${service}-service: no route gives an outsider the patient's data or changes it`, async () => {
    // In doctor-service DYNAMO_TABLE is the doctors table; elsewhere it is the patients table.
    process.env.DYNAMO_TABLE = env(service === 'doctor' ? 'DYNAMO_TABLE_DOCTORS' : 'TABLE_PATIENTS');
    const require = createRequire(new URL(`../${service}-service/package.json`, import.meta.url));
    const dist = `./dist/${service}-service/src/`, express = require('express');
    const aws = require('./dist/shared/aws-config.js'), audit = require('./dist/shared/audit.js'), crypto = require('./dist/shared/kms-crypto.js');
    const auth = require(`${dist}middleware/auth.middleware.js`);
    let caller, writes = [], outbound = []; const misfits = new Set();
    const identify = real => (req, res, next) => { if (caller.anonymous) return real(req, res, next); req.user = { sub: caller.user.id, region: 'US', groups: [], isDoctor: false, isAdmin: false, isStaff: false, ...caller.user }; next(); };
    for (const [name, value] of Object.entries(auth)) if (typeof value === 'function' && /^(auth|patient\w*Auth)Middleware$/i.test(name)) mock.method(auth, name, identify(value));
    for (const [name, value] of Object.entries(aws)) if (typeof value === 'function' && /^getRegional/.test(name)) {
      mock.method(aws, name, () => name === 'getRegionalClient' ? database(caller, writes, misfits) : { send: async command => { outbound.push([command.constructor.name, command.input]); return {}; }, config: {} });
    }
    mock.method(aws, 'getSSMParameter', async () => 'test-value'); mock.method(aws, 'getSecret', async () => 'test-value');
    mock.method(audit, 'writeAuditLog', async () => undefined);
    mock.method(crypto, 'encryptPHI', async fields => ({ ...fields })); mock.method(crypto, 'decryptPHI', async fields => ({ ...fields }));
    mock.method(require('./dist/shared/event-bus.js'), 'publishEvent', async (...event) => { outbound.push(event); });
    // Not every service compiles the notifications, and the video controller builds its meeting clients itself.
    if (existsSync(new URL(`../${service}-service/dist/shared/notifications.js`, import.meta.url))) mock.method(require('./dist/shared/notifications.js'), 'sendNotification', async (...message) => { outbound.push(message); });
    if (service === 'communication') for (const client of [require('@aws-sdk/client-chime-sdk-meetings').ChimeSDKMeetingsClient, require('@aws-sdk/client-chime-sdk-media-pipelines').ChimeSDKMediaPipelinesClient]) {
      mock.method(client.prototype, 'send', async command => { outbound.push([command.constructor.name, command.input]); return { Meeting: { MeetingId: 'test-meeting' }, Attendee: { AttendeeId: 'test-attendee' } }; });
    }
    globalThis.fetch = async url => { outbound.push(['fetch', String(url)]); throw new Error('test: no network'); };
    const app = express(); app.use(express.json());
    const routes = [];
    for (const [mount, file] of Object.entries(routers)) {
      const router = Object.values(require(dist + file)).find(value => typeof value?.use === 'function');
      app.use(mount === '/' || !mount ? '/' : mount, router);
      routes.push(...routesOf(router).map(route => ({ ...route, path: (mount === '/' ? '' : mount) + route.path })));
    }
    app.use((error, _req, res, _next) => res.status(500).json({ error: `UNEXPECTED ${error.message}` }));
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const problems = [];
    try {
      assert.ok(routes.length > 5, `routes found: ${routes.length}`);
      for (const { method, path } of routes) {
        const key = `${service} ${method} ${path}`, special = SPECIAL[key] ?? {}; used.add(key);
        const common = { patientId: PATIENT, name: 'aspirin', term: 'asthma', q: 'asthma', entityId: PATIENT, appointmentId: APPOINTMENT, recipientId: PATIENT };
        // A list asked for by doctor, or with no filter at all, takes another branch than one asked for by patient.
        const queries = method === 'GET' ? [{ ...common, ...special.query }, { ...common, patientId: '', doctorId: OWNER }, {}] : [{ ...common, ...special.query }];
        if (special.queries) queries.push(...special.queries.map(query => ({ ...common, ...query })));
        const reading = method === 'GET'; let seen = Boolean(reading ? special.empty : special.noWrite), insiders = [];
        for (const [label, current] of Object.entries({ ...CALLERS, ...(seen && reading ? {} : INSIDERS) })) {
          if (seen && reading && current.insider) break;
          const answered = [];
          for (const state of special.states ?? STATES) for (const query of queries) for (const extra of special.bodies ?? [special.body ?? {}]) {
            if (seen && reading && current.insider) break;
            caller = { ...current, state }; writes = []; outbound = [];
            const url = new URL(`http://127.0.0.1:${server.address().port}${pathFor(path, service)}`);
            for (const [name, value] of Object.entries(query)) if (value) url.searchParams.set(name, value);
            const response = await realFetch(url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', 'x-user-region': 'US' },
              ...(method === 'GET' ? {} : { body: JSON.stringify({ ...BODY(caller.user), ...extra }) }) });
            const text = await response.text(), about = `${key} as ${label} (${state}, ${extra.action ?? JSON.stringify(Object.keys(query))}): ${response.status}`;
            answered.push([response.status, text]);
            if (current.insider) { seen ||= reading ? response.ok && (text.includes(MARKER) || /victim-/.test(text) || Boolean(special.shows) && text.includes(special.shows)) : writes.length > 0; insiders.push(`${label}: ${response.status} ${text.slice(0, 90)}`); continue; }
            if (special.byDesign?.[label]) continue;
            if (current.anonymous && ![401, 403].includes(response.status) && !special.public) problems.push(`${about} OPEN WITHOUT SIGN-IN ${text.slice(0, 120)}`);
            // Ids in an answer count too: a list without names still says whose record it is. A refusal may repeat what was asked.
            if (text.includes(MARKER) || response.ok && /"victim-record"|"victim-patient/.test(text) && !special.echo) problems.push(`${about} LEAK ${text.slice(0, 200)}`);
            const touched = JSON.stringify(writes);
            if (/victim-|LEAK-MARKER|0000dead|treating-doctor/.test(touched)) problems.push(`${about} WRITE ${touched.slice(0, 200)}`);
            if (/victim-|LEAK-MARKER/.test(JSON.stringify(outbound)) && !special.sends) problems.push(`${about} SENT ${JSON.stringify(outbound).slice(0, 200)}`);
          }
          const untested = answered.every(([status]) => [400, 409].includes(status) || status >= 500);
          if (untested && !special.reason && !current.insider) problems.push(`${key} as ${label} NOT TESTED ${JSON.stringify(answered[0]).slice(0, 200)}`);
        }
        if (!seen && !reading) problems.push(`${key} REACHES NO WRITE for anybody, so its keys were not checked: ${[...new Set(insiders)].slice(0, 6).join(' | ')}`);
        if (!seen && reading) problems.push(`${key} SHOWS NOTHING TO ANYONE, so an outsider's empty answer proves nothing: ${[...new Set(insiders)].slice(0, 5).join(' | ')}`);
      }
    } finally { await new Promise(resolve => server.close(resolve)); mock.restoreAll(); globalThis.fetch = realFetch; }
    problems.push(...[...misfits].map(wrong => `WRONG KEY ${wrong}`));
    assert.deepEqual([...new Set(problems)], []);
  });
}

test('every exception still names a route', () => {
  assert.deepEqual(Object.keys(SPECIAL).filter(key => !used.has(key)), []);
});

test('every test file named as proof exists', () => {
  for (const file of JSON.stringify(SPECIAL).match(/scripts\/\w+\.mjs/g)) assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), file);
});
