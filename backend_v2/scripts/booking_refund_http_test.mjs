import './fixtures/no-cloud.mjs';
import { controllerHttpHarness } from './helpers/controller-http.mjs';
// Drives the real booking controllers (patient cancel, doctor cancel, no-show cleanup, booking compensation) with an
// in-memory DynamoDB that evaluates conditions and a Stripe double that models idempotency keys. No provider requests.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../booking-service/package.json', import.meta.url));
const Stripe = require('stripe');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const kms = require('./dist/shared/kms-crypto.js');
const logging = require('./dist/shared/logger.js');
const notifications = require('./dist/shared/notifications.js');
const eventBus = require('./dist/shared/event-bus.js');
const billing = require('./dist/booking-service/src/controllers/billing.controller.js');
const pdf = require('./dist/booking-service/src/utils/pdf-generator.js');

process.env.DYNAMO_TABLE_DOCTORS = process.env.TABLE_DOCTORS; // one table, two setting names
const APPOINTMENTS = process.env.TABLE_APPOINTMENTS, BILLS = process.env.TABLE_TRANSACTIONS, LOCKS = process.env.TABLE_LOCKS;
const PATIENTS = process.env.TABLE_PATIENTS, DOCTORS = process.env.TABLE_DOCTORS;
const KEYS = { [APPOINTMENTS]: ['appointmentId'], [BILLS]: ['billId'], [LOCKS]: ['lockId'],
  [PATIENTS]: ['patientId'], [DOCTORS]: ['doctorId'], [process.env.TABLE_GRAPH]: ['PK', 'SK'], [process.env.TABLE_SUBSCRIPTIONS]: ['patientId'] };
const CLEANUP_SECRET = 'test-cleanup-secret';

// Evaluates only the expression forms the controller uses; anything else throws so it cannot silently pass.
const resolve = (path, names = {}) => path.startsWith('#') ? names[path] : path;
/** Reads a possibly nested document path such as `#res.#fs`; a missing step reads as undefined, like DynamoDB. */
const read = (item, path, names = {}) => path.split('.').reduce((node, step) => node?.[resolve(step, names)], item);
/** Splits on a keyword outside parentheses, so `a AND (b OR c)` keeps its group. */
function splitTop(expression, word) {
  const parts = []; let depth = 0, last = 0;
  for (let i = 0; i < expression.length; i++) {
    if (expression[i] === '(') depth++;
    else if (expression[i] === ')') depth--;
    else if (depth === 0 && expression.startsWith(` ${word} `, i)) { parts.push(expression.slice(last, i)); last = i + word.length + 2; i = last - 1; }
  }
  parts.push(expression.slice(last));
  return parts.map(part => part.trim());
}
const wrapped = e => {
  if (!e.startsWith('(') || !e.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < e.length; i++) { depth += e[i] === '(' ? 1 : e[i] === ')' ? -1 : 0; if (depth === 0 && i < e.length - 1) return false; }
  return true;
};
function holds(item, expression, names = {}, values = {}) {
  if (!expression) return true;
  const e = expression.trim();
  const ors = splitTop(e, 'OR');
  if (ors.length > 1) return ors.some(part => holds(item, part, names, values));
  const ands = splitTop(e, 'AND');
  if (ands.length > 1) return ands.every(part => holds(item, part, names, values));
  if (wrapped(e)) return holds(item, e.slice(1, -1), names, values);
  if (e.startsWith('NOT ')) return !holds(item, e.slice(4), names, values);
  return [e].every(clause => {
    let m;
    if ((m = clause.match(/^attribute_not_exists\((\S+)\)$/))) return read(item, m[1], names) === undefined;
    if ((m = clause.match(/^attribute_exists\((\S+)\)$/))) return read(item, m[1], names) !== undefined;
    if ((m = clause.match(/^(\S+)\s+IN\s+\(([^)]*)\)$/))) return m[2].split(',').map(v => values[v.trim()]).includes(read(item, m[1], names));
    if ((m = clause.match(/^(\S+)\s*(=|<>|>|<)\s*(:\w+)$/))) {
      const left = read(item, m[1], names), right = values[m[3]];
      if (m[2] === '=') return left === right;
      if (m[2] === '<>') return left !== undefined && left !== right;
      return left !== undefined && (m[2] === '>' ? left > right : left < right);
    }
    throw new Error(`Test double cannot evaluate condition: ${clause}`);
  });
}
function apply(item, expression, names = {}, values = {}) {
  const [setPart, removePart] = expression.replace(/^SET\s+/i, '').split(/\s+REMOVE\s+/i);
  if (/^REMOVE\s+/i.test(expression)) {
    for (const path of expression.replace(/^REMOVE\s+/i, '').split(',')) delete item[resolve(path.trim(), names)];
    return;
  }
  for (const assignment of setPart.split(',')) {
    const [target, source] = assignment.split('=').map(s => s.trim());
    let m;
    if ((m = source.match(/^(\S+)\s*-\s*(:\w+)$/))) item[resolve(target, names)] = item[resolve(m[1], names)] - values[m[2]];
    else if ((m = source.match(/^(\S+)\s*\+\s*(:\w+)$/))) item[resolve(target, names)] = item[resolve(m[1], names)] + values[m[2]];
    else if (/^:\w+$/.test(source)) item[resolve(target, names)] = structuredClone(values[source]);
    else throw new Error(`Test double cannot apply update: ${assignment}`);
  }
  for (const path of (removePart ?? '').split(',').filter(Boolean)) delete item[resolve(path.trim(), names)];
}
const conditional = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
const cancelled = codes => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException', CancellationReasons: codes.map(Code => ({ Code })) });

/** Assigning undefined to process.env stores the string "undefined", so an absent value is deleted instead. */
const restoreSetting = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
const HOUR = 3600_000;
/** Noon UTC in four days: inside WORKING_HOURS and on the half-hour grid. */
const bookable = (clock = '12:00', days = 4) => `${slot(days * 24 * HOUR).slice(0, 10)}T${clock}:00Z`;
const WORKING_HOURS = Object.fromEntries(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(day => [day, '09:00-17:00']));
const slot = offsetMs => new Date(Date.now() + offsetMs).toISOString().split('.')[0] + 'Z';
const appointment = (overrides = {}) => ({
  appointmentId: 'test-apt', patientId: 'test-patient', doctorId: 'test-doctor', timeSlot: slot(72 * HOUR),
  status: 'CONFIRMED', paymentStatus: 'paid', paymentId: 'pi_test', amountPaid: 50,
  patientName: 'phi:kms:patient', doctorName: 'phi:kms:doctor',
  resource: { resourceType: 'Appointment', status: 'booked', participant: [
    { actor: { reference: 'Patient/test-patient', display: 'phi:kms:patient' }, status: 'accepted' },
    { actor: { reference: 'Practitioner/test-doctor', display: 'phi:kms:doctor' }, status: 'accepted' }] },
  ...overrides,
});

function harness({ region = 'US', appointments = [appointment()], refund = 'succeeded', stripeKey = true, failFinalize = 0,
  bills = [], beforeFinalize = null, providerRefunds = [], commitThenFail = 0, afterStatusQuery = null, failDecrypt = false,
  subscription = null, doctorSpecialty = undefined, failDobDecrypt = false, failNameDecrypt = false, beforeClaim = null, visitConflicts = 0, ledgerConflicts = 0, payment = {}, failLedgerPut = false, unreadable = false } = {}) {
  const rows = new Map();
  const key = (table, item) => `${table}|${KEYS[table].map(k => item[k]).join('|')}`;
  const put = (table, item) => rows.set(key(table, item), structuredClone(item));
  const get = (table, k) => rows.get(key(table, k));
  const table = name => [...rows.entries()].filter(([k]) => k.startsWith(`${name}|`)).map(([, v]) => v);
  for (const apt of appointments) {
    put(APPOINTMENTS, apt);
    put(LOCKS, { lockId: `${apt.doctorId}#${apt.timeSlot}`, status: 'BOOKED', appointmentId: apt.appointmentId });
  }
  for (const row of bills) put(BILLS, row);
  // The patient service stores the profile email KMS-encrypted (R5).
  put(PATIENTS, { patientId: 'test-patient', name: 'Test Patient', isIdentityVerified: true, email: 'phi:kms:patient@example.test' });
  put(DOCTORS, { doctorId: 'test-doctor', name: 'Test Doctor', verificationStatus: 'APPROVED', consultationFee: 50, schedule: WORKING_HOURS, timezone: 'UTC',
    // Doctor profiles store the specialty display name as `specialization` (B4).
    ...(doctorSpecialty ? { specialization: doctorSpecialty } : {}) });
  const SUBS = process.env.TABLE_SUBSCRIPTIONS;
  if (subscription) put(SUBS, subscription);
  const sub = () => get(SUBS, { patientId: 'test-patient' });

  // refunds: idempotency-key cache (Stripe may prune it after 24h); created: every refund the provider holds.
  const stripe = { refundCalls: [], refunds: new Map(), created: structuredClone(providerRefunds), captured: [], listCalls: 0 };
  stripe.expireKeys = () => stripe.refunds.clear();
  let finalizeFailures = failFinalize, committedFailures = commitThenFail;
  mock.method(aws, 'getSSMParameter', async name => /cleanup/.test(name) ? CLEANUP_SECRET : (stripeKey === true ? 'sk_test_key' : stripeKey || undefined));
  const audits = [];
  mock.method(audit, 'writeAuditLog', async (...args) => { audits.push(args); });
  const decryptRegions = [];
  const loggedErrors = mock.method(logging.logger, 'error', () => {});
  mock.method(kms, 'decryptPHI', async (fields, keyRegion) => { decryptRegions.push(keyRegion); if (failDecrypt && 'email' in fields) throw new Error('KMS unavailable'); if (failDobDecrypt && 'dob' in fields) throw new Error('KMS unavailable'); if (failNameDecrypt && ('patientName' in fields || 'display' in fields)) throw new Error('KMS unavailable'); return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, k === 'dob' ? String(v).replace(/^phi:kms:/, '') : String(v).replace(/^phi:kms:/, 'plain-')])); }); // a date stays parseable
  mock.method(kms, 'encryptPHI', async fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, `phi:kms:${v}`])));
  const notices = [], receipts = [];
  mock.method(notifications, 'sendNotification', async notice => { notices.push(notice); });
  mock.method(eventBus, 'publishEvent', async () => {});
  const revenue = mock.method(billing, 'pushRevenueToBigQuery', async () => {});
  mock.method(billing, 'pushAppointmentToBigQuery', async () => {});
  mock.method(pdf.BookingPDFGenerator.prototype, 'generateReceipt', async data => { receipts.push(data); return 'test-receipt'; });
  mock.method(Stripe.prototype, '_prepResources', function () {
    this.refunds = { create: async (params, options = {}) => {
      stripe.refundCalls.push({ params, idempotencyKey: options.idempotencyKey });
      await new Promise(done => setImmediate(done));
      // Stripe replays the first result saved for an idempotency key.
      if (options.idempotencyKey && stripe.refunds.has(options.idempotencyKey)) return structuredClone(stripe.refunds.get(options.idempotencyKey));
      if (refund === 'throw') throw Object.assign(new Error('test provider failure'), { type: 'StripeAPIError' });
      if (refund === 'already_refunded') throw Object.assign(new Error('test charge already refunded'), { type: 'StripeInvalidRequestError', code: 'charge_already_refunded' });
      const result = { id: `re_test_${stripe.created.length + 1}`, object: 'refund', status: refund, payment_intent: params.payment_intent,
        metadata: params.metadata ?? {} };
      stripe.created.push(result);
      if (options.idempotencyKey) stripe.refunds.set(options.idempotencyKey, result);
      return structuredClone(result);
    },
    // One refund per page, newest first like Stripe, so a reader that ignores has_more misses refunds.
    list: async ({ payment_intent, starting_after } = {}) => {
      stripe.listCalls++;
      await new Promise(done => setImmediate(done));
      const all = stripe.created.filter(r => r.payment_intent === payment_intent).reverse();
      const start = starting_after ? all.findIndex(r => r.id === starting_after) + 1 : 0;
      return { object: 'list', data: all.slice(start, start + 1).map(r => structuredClone(r)), has_more: start + 1 < all.length };
    } };
    this.paymentIntents = {
      create: async () => { if (payment.create) throw payment.create; return { id: 'pi_new', status: 'requires_capture' }; },
      capture: async id => { if (!payment.captureLost) stripe.captured.push(id); if (payment.capture) throw payment.capture; return { id, status: 'succeeded' }; },
      cancel: async id => { stripe.released = [...(stripe.released ?? []), id]; if (payment.cancel) throw payment.cancel; return { id, status: 'canceled' }; },
      retrieve: async id => { if (payment.retrieve) throw payment.retrieve; return { id, status: payment.status }; },
    };
  });
  const regions = new Set();
  mock.method(aws, 'getRegionalClient', selected => { regions.add(selected); return { send: async command => {
    await new Promise(done => setImmediate(done)); // let concurrent requests interleave like a network hop
    const input = command.input, kind = command.constructor.name;
    if (kind === 'GetCommand' && unreadable && input.TableName === APPOINTMENTS && input.ConsistentRead) throw new Error('test: read failed');
    if (kind === 'GetCommand') { const item = get(input.TableName, input.Key); return { Item: item && structuredClone(item) }; }
    if (kind === 'QueryCommand') {
      if (input.IndexName === 'StatusIndex') {
        const items = table(APPOINTMENTS).filter(a => a.status === input.ExpressionAttributeValues[':confirmed']).map(a => structuredClone(a));
        // Runs once, after the (eventually consistent) index read, to model a write the index has not seen yet.
        if (afterStatusQuery) { const hook = afterStatusQuery; afterStatusQuery = null; hook({ apt: id => get(APPOINTMENTS, { appointmentId: id }) }); }
        return { Items: items };
      }
      if (input.IndexName === 'PatientIndex') {
        // One row per page, and the filter after the page is cut, as DynamoDB does with Limit: a reader of one page misses rows.
        const v = input.ExpressionAttributeValues, all = table(input.TableName).filter(row => row.patientId === v[':pid']);
        const at = input.ExclusiveStartKey?.at ?? 0;
        return { Items: all.slice(at, at + 1).filter(row => holds(row, input.FilterExpression, input.ExpressionAttributeNames, v)).map(row => structuredClone(row)),
          LastEvaluatedKey: at + 1 < all.length ? { at: at + 1 } : undefined };
      }
      if (input.IndexName === 'DoctorIndex') {
        assert.equal(input.FilterExpression, 'timeSlot > :from AND timeSlot < :to'); const v = input.ExpressionAttributeValues;
        return { Items: table(APPOINTMENTS).filter(a => a.doctorId === v[':did'] && a.timeSlot > v[':from'] && a.timeSlot < v[':to']).map(a => ({ timeSlot: a.timeSlot, status: a.status })) };
      }
      throw new Error(`Unexpected query ${input.TableName}/${input.IndexName}`);
    }
    if (kind === 'PutCommand') {
      if (failLedgerPut && input.TableName === BILLS) throw new Error('test ledger unavailable');
      if (!holds(get(input.TableName, input.Item), input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw conditional();
      put(input.TableName, input.Item); return {};
    }
    if (kind === 'DeleteCommand') {
      if (!holds(get(input.TableName, input.Key), input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw conditional();
      rows.delete(key(input.TableName, input.Key)); return {};
    }
    if (kind === 'UpdateCommand') {
      // Runs once, between the caller's read and its cancellation claim, to model a competing writer.
      if (beforeClaim && /^SET cancellationClaim/.test(input.UpdateExpression)) { const hook = beforeClaim; beforeClaim = null; hook({ apt: id => get(APPOINTMENTS, { appointmentId: id }) }); }
      const item = get(input.TableName, input.Key);
      if (!holds(item, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) throw conditional();
      const next = item ?? { ...input.Key };
      apply(next, input.UpdateExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues);
      put(input.TableName, next); return {};
    }
    if (kind === 'TransactWriteCommand') {
      const writesAppointment = input.TransactItems.some(entry => Object.values(entry)[0].TableName === APPOINTMENTS);
      if (writesAppointment && finalizeFailures > 0) { finalizeFailures--; throw new Error('test database failure'); }
      // The payment webhook touches the ledger row while the booking is saved.
      if (writesAppointment && ledgerConflicts > 0) { ledgerConflicts--; throw cancelled(input.TransactItems.map(entry => Object.values(entry)[0].TableName === BILLS ? 'TransactionConflict' : 'None')); }
      // Runs once, between the claim and the final save, to model a competing writer.
      if (writesAppointment && beforeFinalize) { const hook = beforeFinalize; beforeFinalize = null; hook({ apt: id => get(APPOINTMENTS, { appointmentId: id }), sub, bill: ({ billId }) => get(BILLS, { billId }), bills: () => table(BILLS) }); }
      // Another request writes the subscription row at the same moment: DynamoDB cancels with TransactionConflict on that item.
      if (visitConflicts > 0 && input.TransactItems.some(entry => Object.values(entry)[0].TableName === SUBS)) {
        visitConflicts--; throw cancelled(input.TransactItems.map(entry => Object.values(entry)[0].TableName === SUBS ? 'TransactionConflict' : 'None'));
      }
      const staged = input.TransactItems.map(entry => {
        const [op, spec] = Object.entries(entry)[0];
        const k = op === 'Put' ? spec.Item : spec.Key;
        const current = get(spec.TableName, k);
        // A conditioned update of a missing item fails, like DynamoDB; a Put condition sees the missing item as empty.
        const ok = holds(current, spec.ConditionExpression, spec.ExpressionAttributeNames, spec.ExpressionAttributeValues)
          && (op !== 'Update' || !spec.ConditionExpression || current !== undefined);
        return { op, spec, k, current, ok };
      });
      if (staged.some(s => !s.ok)) throw cancelled(staged.map(s => s.ok ? 'None' : 'ConditionalCheckFailed'));
      for (const s of staged) {
        if (s.op === 'Put') put(s.spec.TableName, s.spec.Item);
        else if (s.op === 'Delete') rows.delete(key(s.spec.TableName, s.k));
        else { const next = s.current ? structuredClone(s.current) : { ...s.k }; apply(next, s.spec.UpdateExpression, s.spec.ExpressionAttributeNames, s.spec.ExpressionAttributeValues); put(s.spec.TableName, next); }
      }
      // The write committed but the reply was lost, as a network timeout after commit looks to the SDK.
      if (writesAppointment && committedFailures > 0) { committedFailures--; throw Object.assign(new Error('test socket hang up'), { name: 'TimeoutError' }); }
      return {};
    }
    throw new Error(`Unexpected command ${kind}`);
  } }; });

  const controller = require('./dist/booking-service/src/controllers/booking.controller.js');
  const invoke = controllerHttpHarness();
  const user = (sub, extra = {}) => ({ sub, region, email: `${sub}@example.test`, ...extra });
  return {
    stripe, notices, receipts, regions, decryptRegions, loggedErrors, sub, revenue, audits,
    bookedAppointments: () => table(APPOINTMENTS), billRows: () => table(BILLS), graphRows: () => table(process.env.TABLE_GRAPH), lockFor: timeSlot => table(LOCKS).filter(l => l.lockId.endsWith(`#${timeSlot}`)),
    put: (tableName, item) => put(tableName, item),
    apt: (id = 'test-apt') => get(APPOINTMENTS, { appointmentId: id }),
    refundRows: () => table(BILLS).filter(b => b.type === 'REFUND'),
    // The stored appointment, not a fresh appointment(): its time slot is to the second, so a recomputed default could
    // name another second under load and miss the lock (flaky 'slot lock untouched', 2026-12-06).
    lock: (apt = get(APPOINTMENTS, { appointmentId: 'test-apt' }) ?? appointment()) => get(LOCKS, { lockId: `${apt.doctorId}#${apt.timeSlot}` }),
    patientCancel: (appointmentId = 'test-apt') => invoke(controller.cancelBookingUser, { body: { appointmentId }, user: user('test-patient') }),
    doctorCancel: (status = 'CANCELLED', appointmentId = 'test-apt') => invoke(controller.updateAppointment,
      { body: { appointmentId, status }, user: user('test-doctor', { isDoctor: true }) }),
    cleanup: () => invoke(controller.cleanupAppointments, { headers: { 'x-internal-secret': CLEANUP_SECRET }, user: user('SYSTEM') }),
    receipt: (appointmentId = 'test-apt') => invoke(controller.getReceipt, { params: { appointmentId }, user: user('test-patient') }),
    doctorUpdate: body => invoke(controller.updateAppointment, { body: { appointmentId: 'test-apt', ...body }, user: user('test-doctor', { isDoctor: true }) }),
    markNoShow: (as = user('test-doctor', { isDoctor: true }), appointmentId = 'test-apt') => invoke(controller.updateAppointment,
      { body: { appointmentId, status: 'CANCELLED_NO_SHOW' }, user: as }),
    user,
    assignCodes: (as = user('test-doctor', { id: 'test-doctor', isDoctor: true }), cptCodes = ['99213']) => invoke(
      require('./dist/booking-service/src/controllers/cpt.controller.js').assignCPTToAppointment, { body: { appointmentId: 'test-apt', cptCodes }, user: as }),
    patientCheckIn: (body = { patientArrived: true }) => invoke(controller.updateAppointment, { body: { appointmentId: 'test-apt', ...body }, user: user('test-patient') }),
    book: (extra = {}) => invoke(controller.createBooking, { body: { doctorId: 'test-doctor', timeSlot: bookable(), paymentToken: 'pm_test', ...extra }, user: user('test-patient') }),
  };
}
const claimsRefund = text => /\brefunded\b|refund has been (issued|initiated)/i.test(text ?? '');

for (const region of ['US', 'EU']) {
  test(`${region}: a patient cancellation refunds once with a deterministic key and records it truthfully`, async () => {
    try {
      const h = harness({ region });
      const result = await h.patientCancel();
      assert.equal(result.status, 200);
      assert.ok(claimsRefund(result.body.message), result.body.message);
      assert.deepEqual(h.stripe.refundCalls, [{ params: { payment_intent: 'pi_test', metadata: { appointmentRefund: 'test-apt', region } }, idempotencyKey: 'appointment-refund:test-apt' }]);
      assert.equal(result.body.refundStatus, 'ISSUED'); assert.equal(h.apt().refundStatus, 'ISSUED');
      assert.equal(h.apt().status, 'CANCELLED'); assert.equal(h.apt().cancellationClaim, undefined);
      assert.deepEqual(h.refundRows().map(r => [r.billId, r.status, r.amount]), [['refund-test-apt', 'PROCESSED', -50]]);
      assert.equal(h.lock(), undefined, 'slot released');
      assert.deepEqual([h.receipts.at(-1).type, h.receipts.at(-1).status], ['REFUND', 'REFUNDED']);
      assert.deepEqual([...h.regions], [region]);
      // R8: the stored FHIR resource keeps the encrypted names; only the receipt copy is decrypted.
      for (const participant of h.apt().resource.participant) assert.match(participant.actor.display, /^phi:/);
      assert.equal(h.apt().resource.status, 'cancelled');
    } finally { mock.restoreAll(); }
  });
}

for (const refund of ['throw', 'failed', 'canceled', 'requires_action']) {
  test(`a ${refund} refund is recorded for manual processing and never reported as refunded`, async () => {
    try {
      const h = harness({ refund });
      const result = await h.patientCancel();
      assert.equal(result.status, 200);
      assert.equal(h.apt().status, 'CANCELLED');
      assert.deepEqual(h.refundRows().map(r => r.status), ['FAILED_REQUIRES_MANUAL_REFUND']);
      assert.ok(!claimsRefund(result.body.message), result.body.message);
      assert.ok(h.notices.every(n => !claimsRefund(n.message)), h.notices.map(n => n.message).join(' | '));
      // C11: no credit note and no negative amount for money that was not returned.
      assert.deepEqual([h.receipts.at(-1).type, h.receipts.at(-1).status, h.receipts.at(-1).amount], ['CANCELLATION', 'REFUND UNDER REVIEW', 50]);
      assert.equal(result.body.refundStatus, 'REQUIRES_MANUAL_REFUND'); assert.equal(h.apt().refundStatus, 'REQUIRES_MANUAL_REFUND');
    } finally { mock.restoreAll(); }
  });
}

// R5: when someone else cancels, the patient's notice goes to the decrypted email on their profile, never to the
// stored ciphertext.
for (const region of ['US', 'EU']) {
  test(`a ${region} doctor cancellation notifies the patient at the decrypted profile email`, async () => {
    try {
      const h = harness({ refund: 'pending', region });
      assert.equal((await h.doctorCancel()).status, 200);
      for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done));
      const recipients = h.notices.filter(n => n.type === 'BOOKING_CANCELLATION').map(n => n.recipientEmail);
      assert.deepEqual(recipients, ['plain-patient@example.test']);
      assert.ok(h.decryptRegions.length > 0 && h.decryptRegions.every(r => r === region), `decrypted with the request region: ${h.decryptRegions}`);
    } finally { mock.restoreAll(); }
  });
}

test("billing codes: only the visit's approved doctor, only after the visit, and one bill however often it is sent (found 2026-12-23)", async () => {
  try {
    const h = harness({ appointments: [appointment({ status: 'COMPLETED' })] });
    h.put(DOCTORS, { doctorId: 'other-doctor', verificationStatus: 'APPROVED' });
    for (const as of [h.user('test-patient', { id: 'test-patient' }), h.user('other-doctor', { id: 'other-doctor', isDoctor: true }), h.user('test-doctor', { id: 'test-doctor' })]) {
      assert.equal((await h.assignCodes(as)).status, 404, as.sub);
    }
    assert.equal(h.apt().cptCodes, undefined); assert.equal(h.billRows().length, 0);
    const statuses = (await Promise.all([h.assignCodes(), h.assignCodes()])).map(({ status }) => status).sort();
    assert.deepEqual(statuses, [200, 409]); assert.equal((await h.assignCodes()).status, 409);
    assert.deepEqual(h.billRows().map(({ billId, status, patientId }) => [billId, status, patientId]), [['cpt-test-apt', 'PENDING', 'test-patient']]);
    assert.equal(h.apt().cptFee, h.billRows()[0].amount);
    mock.restoreAll();
    const early = harness(); assert.equal((await early.assignCodes()).status, 409, 'a visit that has not taken place'); assert.equal(early.billRows().length, 0);
    mock.restoreAll();
    const suspended = harness({ appointments: [appointment({ status: 'COMPLETED' })] }); suspended.put(DOCTORS, { doctorId: 'test-doctor', verificationStatus: 'SUSPENDED' });
    assert.equal((await suspended.assignCodes()).status, 404); assert.equal(suspended.billRows().length, 0);
  } finally { mock.restoreAll(); }
});

test('the care link survives a cancellation while another visit with the doctor exists, and ends with the last one (D-17)', async () => {
  const link = [{ PK: 'PATIENT#test-patient', SK: 'DOCTOR#test-doctor' }, { PK: 'DOCTOR#test-doctor', SK: 'PATIENT#test-patient' }];
  // Cancelled visits come first, so a reader that looks at one row finds none that counts.
  const old = ['old-1', 'old-2'].map(appointmentId => appointment({ appointmentId, status: 'CANCELLED' }));
  for (const by of ['patient', 'doctor']) for (const [label, others, kept] of [
    ['a completed visit', [...old, appointment({ appointmentId: 'z-done', status: 'COMPLETED' })], 2], ['a confirmed visit', [...old, appointment({ appointmentId: 'z-next' })], 2],
    ['only cancelled visits', old, 0], ['a visit with another doctor', [...old, appointment({ appointmentId: 'z-other', doctorId: 'other-doctor' })], 0]]) {
    const h = harness({ appointments: [...others, appointment()] });
    for (const row of link) h.put(process.env.TABLE_GRAPH, { ...row, relationship: 'isTreatedBy' });
    const result = await (by === 'patient' ? h.patientCancel() : h.doctorCancel());
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(h.graphRows().length, kept, `${by} cancels, ${label}`);
    mock.restoreAll();
  }
});

test('a cancellation notice that cannot be addressed is logged, not swallowed', async () => {
  try {
    const h = harness({ refund: 'pending', failDecrypt: true });
    assert.equal((await h.doctorCancel()).status, 200);
    for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done));
    assert.equal(h.notices.filter(n => n.type === 'BOOKING_CANCELLATION').length, 0);
    assert.ok(h.loggedErrors.mock.calls.some(call => /not notified/i.test(String(call.arguments[0]))), 'missed notice logged');
  } finally { mock.restoreAll(); }
});

// C20: Stripe accepted the refund but has not completed it, so it is requested, never "issued".
test('a pending refund is reported as requested, not issued', async () => {
  try {
    const h = harness({ refund: 'pending' });
    const result = await h.patientCancel();
    assert.equal(result.status, 200);
    assert.deepEqual(h.refundRows().map(r => r.status), ['PROCESSED']);
    assert.equal(result.body.refundStatus, 'PENDING'); assert.equal(h.apt().refundStatus, 'PENDING');
    assert.match(result.body.message, /refund has been requested/i); assert.ok(!claimsRefund(result.body.message), result.body.message);
    assert.ok(h.notices.every(n => !claimsRefund(n.message)), h.notices.map(n => n.message).join(' | '));
    assert.deepEqual([h.receipts.at(-1).type, h.receipts.at(-1).status], ['REFUND', 'REFUND PENDING']);
  } finally { mock.restoreAll(); }
});

test('a missing payment-provider key is a manual refund, not a processed one', async () => {
  try {
    const h = harness({ stripeKey: false });
    const result = await h.patientCancel();
    assert.equal(result.status, 200);
    assert.equal(h.stripe.refundCalls.length, 0);
    assert.deepEqual(h.refundRows().map(r => r.status), ['FAILED_REQUIRES_MANUAL_REFUND']);
    assert.ok(!claimsRefund(result.body.message));
  } finally { mock.restoreAll(); }
});

test('an appointment without a real payment is cancelled without a refund record', async () => {
  try {
    const h = harness({ appointments: [appointment({ paymentId: 'TEST_MODE' })] });
    const result = await h.patientCancel();
    assert.equal(result.status, 200);
    assert.equal(h.stripe.refundCalls.length, 0);
    assert.equal(h.refundRows().length, 0);
    assert.ok(!claimsRefund(result.body.message));
    assert.deepEqual([h.receipts.at(-1).type, h.receipts.at(-1).status], ['CANCELLATION', 'CANCELLED']);
    assert.equal(h.apt().refundStatus, 'NOT_APPLICABLE');
  } finally { mock.restoreAll(); }
});

test('cancelling an already-cancelled appointment is refused without touching the provider', async () => {
  try {
    const h = harness();
    assert.equal((await h.patientCancel()).status, 200);
    assert.equal((await h.patientCancel()).status, 409);
    assert.equal(h.stripe.refundCalls.length, 1);
    assert.equal(h.refundRows().length, 1);
  } finally { mock.restoreAll(); }
});

test('concurrent patient cancellations refund once', async () => {
  try {
    const h = harness();
    const results = await Promise.all([h.patientCancel(), h.patientCancel(), h.patientCancel()]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409]);
    assert.equal(h.stripe.refundCalls.length, 1);
    assert.equal(h.refundRows().length, 1);
  } finally { mock.restoreAll(); }
});

test('a patient and a doctor cancelling at once refund once', async () => {
  try {
    const h = harness();
    const results = await Promise.all([h.patientCancel(), h.doctorCancel()]);
    assert.equal(results.filter(r => r.status === 200).length, 1, results.map(r => r.status).join());
    assert.equal(h.stripe.refundCalls.length, 1);
    assert.equal(h.refundRows().length, 1);
  } finally { mock.restoreAll(); }
});

test('a doctor cannot cancel a completed appointment', async () => {
  try {
    const h = harness({ appointments: [appointment({ status: 'COMPLETED' })] });
    assert.equal((await h.doctorCancel()).status, 409);
    assert.equal(h.stripe.refundCalls.length, 0);
    assert.equal(h.apt().status, 'COMPLETED');
  } finally { mock.restoreAll(); }
});

test('a doctor cancellation that cannot be saved fails, and a retry reuses the same refund', async () => {
  try {
    const h = harness({ failFinalize: 1 });
    const first = await h.doctorCancel();
    assert.equal(first.status, 500, 'a failed save is not reported as success');
    assert.equal(h.apt().status, 'CONFIRMED'); assert.equal(h.apt().cancellationClaim, undefined, 'claim released for retry');
    const retry = await h.doctorCancel();
    assert.equal(retry.status, 200);
    assert.ok(claimsRefund(retry.body.message));
    assert.equal(new Set(h.stripe.refundCalls.map(c => c.idempotencyKey)).size, 1);
    assert.equal(h.stripe.refunds.size, 1, 'the provider saw one refund');
    assert.equal(h.stripe.created.length, 1, 'the provider holds one refund');
    assert.equal(h.refundRows().length, 1);
    assert.equal(h.apt().status, 'CANCELLED');
  } finally { mock.restoreAll(); }
});

test('a failed doctor refund is not reported as refunded', async () => {
  try {
    const h = harness({ refund: 'throw' });
    const result = await h.doctorCancel();
    assert.equal(result.status, 200);
    assert.ok(!claimsRefund(result.body.message), result.body.message);
    assert.ok(h.notices.every(n => !claimsRefund(n.message)), h.notices.map(n => n.message).join(' | '));
    assert.notEqual(h.receipts.at(-1).status, 'REFUNDED');
    assert.deepEqual(h.refundRows().map(r => r.status), ['FAILED_REQUIRES_MANUAL_REFUND']);
  } finally { mock.restoreAll(); }
});

test('cleanup refunds a doctor no-show with its key, keeps the patient no-show policy, and survives a failed item', async () => {
  try {
    const noShow = appointment({ appointmentId: 'test-no-show', timeSlot: slot(-20 * 60_000) });
    const doctorFault = appointment({ appointmentId: 'test-doctor-fault', timeSlot: slot(-40 * 60_000), patientArrived: true });
    const h = harness({ appointments: [noShow, doctorFault], failFinalize: 1 });
    const first = await h.cleanup();
    assert.equal(first.status, 200);
    assert.equal(first.body.processed, 1, 'one item failed and was skipped, the other completed');
    const second = await h.cleanup();
    assert.equal(second.status, 200);
    assert.equal(h.apt('test-no-show').status, 'CANCELLED_NO_SHOW');
    assert.equal(h.apt('test-doctor-fault').status, 'CANCELLED_DOCTOR_FAULT');
    assert.deepEqual(h.stripe.refundCalls.map(c => c.idempotencyKey).filter((k, i, all) => all.indexOf(k) === i), ['appointment-refund:test-doctor-fault']);
    const rows = Object.fromEntries(h.refundRows().map(r => [r.billId, r.status]));
    assert.deepEqual(rows, { 'refund-test-no-show': 'FAILED_REQUIRES_MANUAL_REFUND', 'refund-test-doctor-fault': 'PROCESSED' });
    const noShowReceipt = h.receipts.find(r => r.appointmentId === 'test-no-show');
    assert.deepEqual([noShowReceipt.type, noShowReceipt.status], ['CANCELLATION', 'NO-SHOW'], 'no credit note for a patient no-show');
    // C13: the no-show refund policy is an owner decision, so the notice must not promise one.
    const noShowNotice = h.notices.find(n => n.metadata?.appointmentId === 'test-no-show');
    assert.ok(noShowNotice, 'the patient is told about the no-show');
    assert.doesNotMatch(noShowNotice.message, /refund/i);
    assert.equal((await h.cleanup()).body.processed, 0, 'nothing is cancelled twice');
  } finally { mock.restoreAll(); }
});

// T3-4 review: refund revenue analytics come only from Stripe's refund webhooks; a cancellation records its refund in
// the ledger but pushes no refund analytics of its own (it would double count a refund the webhook also reports).
test('patient, doctor and no-show cancellations push no refund analytics of their own', async () => {
  const refundAnalytics = h => h.revenue.mock.calls.map(call => call.arguments[0]).filter(row => row.type === 'REFUND' || Number(row.amount) < 0);
  try {
    const h = harness({ refund: 'succeeded' });
    assert.equal((await h.patientCancel()).status, 200);
    assert.deepEqual(h.refundRows().map(r => r.status), ['PROCESSED'], 'the ledger still records the refund');
    assert.deepEqual(refundAnalytics(h), []);
  } finally { mock.restoreAll(); }
  try {
    const h = harness({ refund: 'succeeded' });
    assert.equal((await h.doctorCancel()).status, 200);
    assert.deepEqual(refundAnalytics(h), []);
  } finally { mock.restoreAll(); }
  try {
    const doctorFault = appointment({ appointmentId: 'test-doctor-fault', timeSlot: slot(-40 * 60_000), patientArrived: true });
    const h = harness({ appointments: [doctorFault] });
    assert.equal((await h.cleanup()).status, 200);
    assert.equal(h.apt('test-doctor-fault').status, 'CANCELLED_DOCTOR_FAULT');
    assert.deepEqual(refundAnalytics(h), []);
  } finally { mock.restoreAll(); }
});

test('booking compensation uses a deterministic key and reports a failed refund truthfully', async () => {
  for (const refund of ['succeeded', 'throw']) {
    try {
      const h = harness({ appointments: [], refund, failFinalize: 1 });
      const result = await h.book();
      assert.equal(result.status, 500);
      assert.deepEqual(h.stripe.refundCalls.map(c => c.idempotencyKey), ['booking-compensation-refund:pi_new']);
      assert.equal(claimsRefund(result.body.error), refund === 'succeeded', `${refund}: ${result.body.error}`);
    } finally { mock.restoreAll(); }
  }
});

// T3-3: the free GP visit is spent in the same transaction that books the appointment, never before it.
const CYCLE_START = '2026-12-01T00:00:00.000Z';
const premium = (remaining = 1, overrides = {}) => ({ patientId: 'test-patient', planId: 'premium', status: 'active', stripeSubscriptionId: 'sub_test',
  freeGpVisitsRemaining: remaining, cycleStart: CYCLE_START, ...overrides });

test('a free GP visit is spent exactly once by a successful booking, without a card charge', async () => {
  try {
    const h = harness({ appointments: [], subscription: premium(1), doctorSpecialty: 'General Practice' });
    const result = await h.book();
    assert.equal(result.status, 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0);
    assert.deepEqual(h.stripe.captured, []);
    const [booked] = h.bookedAppointments();
    assert.equal(booked.isFreeGpVisit, true); assert.equal(booked.paymentStatus, 'subscription_free');
  } finally { mock.restoreAll(); }
});

test('a booking reads the encrypted profile name and date of birth once and stores each name encrypted once (live 2026-12-11)', async () => {
  try {
    const h = harness({ appointments: [] });
    h.put(PATIENTS, { patientId: 'test-patient', name: 'phi:kms:Test Patient', dob: 'phi:kms:1990-06-15', isIdentityVerified: true, email: 'phi:kms:patient@example.test' });
    h.put(DOCTORS, { doctorId: 'test-doctor', name: 'phi:kms:Test Doctor', verificationStatus: 'APPROVED', consultationFee: 50, schedule: WORKING_HOURS, timezone: 'UTC' });
    const result = await h.book();
    assert.equal(result.status, 200);
    const [booked] = h.bookedAppointments();
    assert.equal(booked.patientName, 'phi:kms:plain-Test Patient');
    assert.equal(booked.doctorName, 'phi:kms:plain-Test Doctor');
    assert.deepEqual(booked.resource.participant.map(p => p.actor.display), ['phi:kms:plain-Test Patient', 'phi:kms:plain-Test Doctor'], 'stored display stays encrypted');
    const { ageInYears } = require('./dist/booking-service/src/patient-age.js');
    assert.equal(booked.patientAge, String(ageInYears('1990-06-15')), 'age from the plain date of birth');
    assert.ok(Number(booked.patientAge) >= 36, 'a real age');
    const graphNames = h.graphRows().flatMap(row => [row.patientName, row.doctorName]).filter(Boolean);
    assert.ok(graphNames.length >= 2, 'care relationship rows carry the names');
    for (const name of graphNames) assert.match(name, /^phi:kms:plain-/, 'graph names encrypted once');
    assert.doesNotMatch(JSON.stringify([booked, h.graphRows()]), /phi:kms:phi:kms:|"Test Patient"|"plain-Test Patient"/);
    assert.equal(h.receipts[0].patientName, 'plain-Test Patient', 'the receipt names the person, not the ciphertext');
    await new Promise(done => setTimeout(done, 25)); // the confirmation is fire-and-forget
    // By booking id: an earlier test's late fire-and-forget notice can land in this list.
    const confirmation = h.notices.find(notice => notice.type === 'BOOKING_CONFIRMATION' && notice.metadata?.appointmentId === booked.appointmentId);
    assert.equal(confirmation?.recipientEmail, 'plain-patient@example.test', 'sent to the decrypted profile email');
    assert.match(confirmation.message, /with Dr\. plain-Test Doctor on /);
    assert.doesNotMatch(JSON.stringify(confirmation), /phi:kms:/);
  } finally { mock.restoreAll(); }
});

test('a date of birth that is unreadable or not a date never blocks a booking and never stores NaN (review 2026-12-11)', async () => {
  for (const [dob, options] of [['phi:kms:not-a-date', {}], ['phi:kms:1990-06-15', { failDobDecrypt: true }], [undefined, {}]]) {
    try {
      const h = harness({ appointments: [], ...options });
      h.put(PATIENTS, { patientId: 'test-patient', name: 'phi:kms:Test Patient', ...(dob ? { dob } : {}), isIdentityVerified: true, email: 'phi:kms:patient@example.test' });
      const result = await h.book();
      assert.equal(result.status, 200, String(dob));
      assert.equal(h.bookedAppointments()[0].patientAge, 'N/A', String(dob));
    } finally { mock.restoreAll(); }
  }
});

test('the doctor calendar event carries a neutral title, never the patient name (review 2026-12-11)', async () => {
  try {
    const h = harness({ appointments: [] });
    h.put(DOCTORS, { doctorId: 'test-doctor', name: 'phi:kms:Test Doctor', verificationStatus: 'APPROVED', consultationFee: 50, schedule: WORKING_HOURS, timezone: 'UTC', googleRefreshToken: 'aes1:test' });
    mock.method(kms, 'decryptToken', async () => 'test-refresh-token');
    const events = [];
    mock.method(require('googleapis').google, 'calendar', () => ({ events: { insert: async request => { events.push(request); return { data: { id: 'test-event' } }; } } }));
    const result = await h.book({ reason: 'Synthetic reason for the visit' });
    assert.equal(result.status, 200);
    assert.equal(events.length, 1, 'calendar event created');
    assert.equal(events[0].requestBody.summary, 'MediConnect consultation');
    assert.equal(events[0].requestBody.description, 'Managed by MediConnect');
    assert.doesNotMatch(JSON.stringify(events[0]), /Test Patient|phi:kms:|Synthetic reason|Reason/);
    assert.equal(h.bookedAppointments()[0].googleEventId, 'test-event');
  } finally { mock.restoreAll(); }
});

test('the confirmation names a doctor whose stored name already carries the title only once', async () => {
  try {
    const h = harness({ appointments: [] });
    h.put(DOCTORS, { doctorId: 'test-doctor', name: 'Dr. Mehz', verificationStatus: 'APPROVED', consultationFee: 50, schedule: WORKING_HOURS, timezone: 'UTC' }); // a legacy plain name
    assert.equal((await h.book()).status, 200);
    const { appointmentId } = h.bookedAppointments()[0];
    await new Promise(done => setTimeout(done, 25));
    const confirmation = h.notices.find(notice => notice.metadata?.appointmentId === appointmentId);
    assert.match(confirmation.message, /with Dr\. Mehz on /);
    assert.doesNotMatch(confirmation.message, /Dr\. Dr\./);
  } finally { mock.restoreAll(); }
});

test('a doctor title is written once whether or not the stored name carries it', () => {
  const { doctorTitle } = require('./dist/booking-service/src/doctor-title.js');
  for (const [stored, shown] of [['Dr. Mehz', 'Dr. Mehz'], ['dr mehz', 'Dr. mehz'], ['Mehz', 'Dr. Mehz'], ['Dr.Mehz', 'Dr. Mehz'],
    ['  Dr.  Mehz ', 'Dr. Mehz'], ['Doctor Mehz', 'Dr. Mehz'], ['Drake', 'Dr. Drake'], ['', 'your doctor'], [undefined, 'your doctor']]) {
    assert.equal(doctorTitle(stored), shown, String(stored));
  }
});

test('age is whole calendar years; a missing, invalid, future or impossible date of birth gives no age', () => {
  const { ageInYears } = require('./dist/booking-service/src/patient-age.js');
  const on = day => new Date(`${day}T12:00:00Z`);
  assert.equal(ageInYears('2000-01-01', on('2025-12-31')), 25);
  assert.equal(ageInYears('2000-06-15', on('2025-06-14')), 24, 'the day before the birthday');
  assert.equal(ageInYears('2000-06-15', on('2025-06-15')), 25, 'on the birthday');
  assert.equal(ageInYears('2024-02-29', on('2025-02-28')), 0);
  assert.equal(ageInYears('2025-06-15', on('2025-06-15')), 0);
  assert.equal(ageInYears('2000-06-15T00:00:00.000Z', on('2025-06-15')), 25, 'an ISO timestamp');
  for (const bad of ['2090-01-01', 'not-a-date', '', undefined, null, 42, '1800-01-01', 'phi:aes1:abc:def', '12', '0', '1990', '6/15/1990', '2001-02-30', '2000-13-01']) {
    assert.equal(ageInYears(bad, on('2025-06-15')), undefined, String(bad));
  }
});

test('a name sent by the client is never stored or shown; a profile without a name gets the neutral label', async () => {
  try {
    const h = harness({ appointments: [] });
    h.put(PATIENTS, { patientId: 'test-patient', isIdentityVerified: true, email: 'phi:kms:patient@example.test' });
    h.put(DOCTORS, { doctorId: 'test-doctor', verificationStatus: 'APPROVED', consultationFee: 50, schedule: WORKING_HOURS, timezone: 'UTC' });
    const result = await h.book({ patientName: 'Injected Patient', doctorName: 'Injected Doctor' });
    assert.equal(result.status, 200);
    const [booked] = h.bookedAppointments();
    assert.equal(booked.patientName, 'phi:kms:Unknown Patient');
    assert.equal(booked.doctorName, 'phi:kms:Medical Provider');
    assert.doesNotMatch(JSON.stringify([booked.patientName, booked.doctorName, booked.resource, h.graphRows(), h.receipts]), /Injected/);
    // T8-81: the bill names the stored doctor, never the client-supplied name.
    const fee = h.billRows().find(bill => bill.type === 'BOOKING_FEE');
    assert.equal(fee.description, 'Consultation with Medical Provider');
  } finally { mock.restoreAll(); }
});

test('a booking for a profile without an email succeeds and logs the missed confirmation', async () => {
  try {
    const h = harness({ appointments: [] });
    h.put(PATIENTS, { patientId: 'test-patient', name: 'phi:kms:Test Patient', isIdentityVerified: true });
    const result = await h.book();
    assert.equal(result.status, 200);
    const { appointmentId } = h.bookedAppointments()[0];
    await new Promise(done => setTimeout(done, 25));
    assert.equal(h.notices.filter(notice => notice.metadata?.appointmentId === appointmentId).length, 0);
    assert.ok(h.loggedErrors.mock.calls.some(call => /Booking confirmation: patient not notified/.test(String(call.arguments[0]))), 'missed notice logged');
  } finally { mock.restoreAll(); }
});

test('a free GP visit is kept when the booking transaction fails', async () => {
  try {
    const h = harness({ appointments: [], subscription: premium(1), doctorSpecialty: 'General Practice', failFinalize: 1 });
    const result = await h.book();
    assert.equal(result.status, 500);
    assert.equal(h.sub().freeGpVisitsRemaining, 1, 'visit not lost');
    assert.equal(h.bookedAppointments().length, 0);
    assert.deepEqual(h.stripe.refundCalls, []);
  } finally { mock.restoreAll(); }
});

test('a free GP visit spent by a concurrent booking is never granted twice', async () => {
  try {
    const h = harness({ appointments: [], subscription: premium(1), doctorSpecialty: 'General Practice',
      beforeFinalize: ({ sub }) => { sub().freeGpVisitsRemaining = 0; } });
    const result = await h.book();
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'FREE_GP_VISIT_UNAVAILABLE');
    assert.equal(h.sub().freeGpVisitsRemaining, 0, 'never negative');
    assert.equal(h.bookedAppointments().length, 0, 'no unpaid appointment');
    assert.equal(h.lockFor(bookable()).length, 0, 'slot released');
  } finally { mock.restoreAll(); }
});

test('a booking that loses the slot keeps the free GP visit', async () => {
  try {
    const h = harness({ appointments: [], subscription: premium(1), doctorSpecialty: 'General Practice' });
    h.put(LOCKS, { lockId: `test-doctor#${bookable()}`, status: 'BOOKED', appointmentId: 'test-other' });
    const result = await h.book();
    assert.equal(result.status, 409);
    assert.equal(h.sub().freeGpVisitsRemaining, 1);
  } finally { mock.restoreAll(); }
});

// D-53, 2026-12-23: a reservation left behind (stopped process, unknown outcome) blocked its slot for ever.
const reservation = (seconds, extra = {}) => ({ lockId: `test-doctor#${bookable()}`, status: 'LOCKED', holder: 'test-other', reservedBy: 'test-other', expiresAt: Math.floor(Date.now() / 1000) + seconds, ...extra });
test('a slot reservation ends: only one that ran out may be taken over', async () => {
  for (const [label, lock, status] of [['ran out', reservation(-1), 200], ['written before reservations had a holder', reservation(-1, { holder: undefined }), 200],
    ['still running', reservation(60), 409], ['booked, whatever its time', reservation(-1, { status: 'BOOKED' }), 409]]) try {
    const h = harness({ appointments: [] }); h.put(LOCKS, lock);
    const result = await h.book(); assert.equal(result.status, status, label);
    const [stored] = h.lockFor(bookable());
    if (status === 200) assert.deepEqual([stored.status, stored.appointmentId, stored.holder, h.bookedAppointments().length], ['BOOKED', result.body.id, result.body.id, 1], label);
    else assert.deepEqual([stored, h.bookedAppointments().length, h.stripe.captured.length], [lock, 0, 0], label);
  } finally { mock.restoreAll(); }
});
test('after an unknown outcome without a visit the slot can be booked again once the reservation ran out', async () => {
  try {
    const options = { appointments: [], failFinalize: 1, unreadable: true }, h = harness(options);
    assert.equal((await h.book()).body.code, 'BOOKING_OUTCOME_UNKNOWN');
    assert.equal((await h.book()).status, 409, 'not while it may still be saved');
    const [lock] = h.lockFor(bookable()); h.put(LOCKS, { ...lock, expiresAt: Math.floor(Date.now() / 1000) - 1 });
    assert.equal((await h.book()).status, 200); assert.equal(h.bookedAppointments().length, 1);
  } finally { mock.restoreAll(); }
});
test('a booking that lost its slot while paying saves no visit, returns the money once and leaves the slot to the other', async () => {
  try {
    const taken = reservation(600); let h;
    h = harness({ appointments: [], beforeFinalize: () => h.put(LOCKS, taken) });
    const result = await h.book();
    assert.deepEqual([result.status, h.bookedAppointments().length, h.stripe.refundCalls.length], [500, 0, 1]); assert.match(result.body.error, /has been refunded/);
    assert.deepEqual([result.body.code, result.body.message], ['BOOKING_NOT_COMPLETED', 'Your payment has been refunded.'], 'settled: no visit and the money goes back');
    assert.deepEqual(h.lockFor(bookable()), [taken]);
  } finally { mock.restoreAll(); }
});

test('a cancellation whose claim was taken over is never finalized over the new claimant', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness({ beforeFinalize: ({ apt }) => { apt('test-apt').cancellationClaim = 'test-other-claim'; } });
      assert.equal((await h[cancel]()).status, 500, cancel);
      assert.equal(h.apt().status, 'CONFIRMED', `${cancel}: not finalized`);
      assert.equal(h.apt().cancellationClaim, 'test-other-claim', `${cancel}: the other claim is left alone`);
      assert.equal(h.refundRows().length, 0, `${cancel}: no refund row written`);
    } finally { mock.restoreAll(); }
  }
});

// C19: a refund already recorded for this appointment decides the outcome; nothing is refunded or recorded twice.
test('an existing refund record is reused, never overwritten or refunded again', async () => {
  for (const [status, refundStatus] of [['PROCESSED', 'ISSUED'], ['FAILED_REQUIRES_MANUAL_REFUND', 'REQUIRES_MANUAL_REFUND']]) {
    const existing = { billId: 'refund-test-apt', referenceId: 'test-apt', type: 'REFUND', status, amount: -50, note: 'test-operator-record' };
    for (const cancel of ['patientCancel', 'doctorCancel']) {
      try {
        const h = harness({ bills: [existing] });
        const result = await h[cancel]();
        assert.equal(result.status, 200, `${cancel}/${status}`);
        assert.equal(h.stripe.refundCalls.length, 0, `${cancel}/${status}: no provider call`);
        assert.deepEqual(h.refundRows(), [existing], `${cancel}/${status}: ledger unchanged`);
        assert.equal(h.apt().status, 'CANCELLED');
        assert.equal(result.body.refundStatus, refundStatus, `${cancel}/${status}`);
        assert.equal(claimsRefund(result.body.message), status === 'PROCESSED', result.body.message);
      } finally { mock.restoreAll(); }
    }
  }
});

// ── Independent review of 535263b (C11-C21) ──────────────────────────────────────────────────────────────────────

// C11: a stored receipt request for a cancelled appointment follows what actually happened to the money.
test('a receipt for a cancelled appointment is a credit note only when the refund was issued', async () => {
  for (const [label, overrides, expected] of [
    ['issued refund', { status: 'CANCELLED', refundStatus: 'ISSUED' }, ['REFUND', 'REFUNDED', 50]],
    ['manual refund', { status: 'CANCELLED', refundStatus: 'REQUIRES_MANUAL_REFUND' }, ['CANCELLATION', 'REFUND UNDER REVIEW', 50]],
    ['legacy cancellation', { status: 'CANCELLED' }, ['CANCELLATION', 'CANCELLED', 50]],
    // C26: charge.refunded can mark the appointment REFUNDED while the refund itself is still pending.
    ['pending refund marked refunded', { status: 'REFUNDED', refundStatus: 'PENDING' }, ['REFUND', 'REFUND PENDING', 50]],
    // S7c: refund.failed can leave a REFUNDED appointment whose money was never returned.
    ['failed refund marked refunded', { status: 'REFUNDED', refundStatus: 'REQUIRES_MANUAL_REFUND' }, ['CANCELLATION', 'REFUND UNDER REVIEW', 50]],
    ['legacy no-show without an amount', { status: 'CANCELLED_NO_SHOW', amountPaid: undefined }, ['CANCELLATION', 'CANCELLED', 0]],
    ['booking without an amount', { amountPaid: undefined }, ['BOOKING', 'PAID', 0]],
  ]) {
    try {
      const h = harness({ appointments: [appointment(overrides)] });
      const result = await h.receipt();
      assert.equal(result.status, 200, label);
      const r = h.receipts.at(-1);
      assert.deepEqual([r.type, r.status, r.amount], expected, label);
    } finally { mock.restoreAll(); }
  }
});

// C14: a no-show without a real payment leaves no refund-review row.
test('a no-show without a real payment writes no refund-review row', async () => {
  for (const overrides of [{ paymentId: 'TEST_MODE' }, { paymentId: undefined }, { amountPaid: 0 }]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * 60_000), ...overrides })] });
      assert.equal((await h.cleanup()).body.processed, 1, JSON.stringify(overrides));
      assert.equal(h.apt().status, 'CANCELLED_NO_SHOW');
      assert.equal(h.refundRows().length, 0, JSON.stringify(overrides));
    } finally { mock.restoreAll(); }
  }
});

// C15: a claim abandoned by a crashed request expires; a live one still blocks.
test('an expired cancellation claim is taken over and refunded with the same key; a live one is respected', async () => {
  const claimedAt = offset => new Date(Date.now() + offset).toISOString();
  for (const cancel of ['patientCancel', 'doctorCancel', 'cleanup']) {
    try {
      const timeSlot = cancel === 'cleanup' ? slot(-40 * 60_000) : slot(72 * HOUR);
      const h = harness({ appointments: [appointment({ timeSlot, patientArrived: cancel === 'cleanup' ? true : undefined,
        cancellationClaim: 'test-crashed-claim', cancellationClaimedAt: claimedAt(-2 * HOUR) })] });
      const result = await h[cancel]();
      assert.equal(result.status, 200, cancel);
      assert.equal(h.apt().cancellationClaim, undefined, `${cancel}: finalized`);
      assert.match(h.apt().status, /^CANCELLED/, cancel);
      assert.deepEqual(h.stripe.refundCalls.map(c => c.idempotencyKey), ['appointment-refund:test-apt'], cancel);
    } finally { mock.restoreAll(); }
    try {
      const h = harness({ appointments: [appointment({ cancellationClaim: 'test-live-claim', cancellationClaimedAt: claimedAt(-60_000) })] });
      if (cancel === 'cleanup') continue;
      assert.equal((await h[cancel]()).status, 409, `${cancel}: live claim`);
      assert.equal(h.stripe.refundCalls.length, 0);
      assert.equal(h.apt().cancellationClaim, 'test-live-claim');
    } finally { mock.restoreAll(); }
  }
});

// C16: the charge.refunded webhook marks the appointment REFUNDED; it must still be possible to finish cancelling it.
test('a refunded appointment whose cancellation was not saved can still be cancelled, without a second refund', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness({ failFinalize: 1 });
      assert.equal((await h[cancel]()).status, 500, cancel);
      h.apt().status = 'REFUNDED'; // what handleChargeRefunded writes for our own refund
      const retry = await h[cancel]();
      assert.equal(retry.status, 200, cancel);
      assert.equal(h.apt().status, 'CANCELLED');
      assert.equal(h.stripe.created.length, 1, `${cancel}: one refund at the provider`);
      assert.equal(h.refundRows().length, 1);
      assert.equal(h.lock(), undefined, `${cancel}: slot released`);
    } finally { mock.restoreAll(); }
  }
});

// C17: once Stripe forgets the key (after 24h), our own refund is still found by its metadata, across list pages.
test('a retry after the idempotency key expired reuses the refund already made', async () => {
  try {
    const other = { id: 're_test_dashboard_partial', object: 'refund', status: 'succeeded', payment_intent: 'pi_test', metadata: {} };
    const h = harness({ failFinalize: 1 });
    assert.equal((await h.doctorCancel()).status, 500);
    h.stripe.expireKeys();
    h.stripe.created.push(other); // a newer unrelated refund, so ours is on the second page
    const retry = await h.doctorCancel();
    assert.equal(retry.status, 200);
    assert.equal(h.stripe.created.length, 2, 'no second appointment refund');
    assert.equal(h.apt().refundId, 're_test_1');
    assert.equal(retry.body.refundStatus, 'ISSUED');
  } finally { mock.restoreAll(); }
});

// C17: a charge someone else already refunded in full has its money back; the outcome follows the provider's record.
test('a charge that was already refunded elsewhere is reported from the provider record', async () => {
  for (const [label, providerRefunds, expected] of [
    ['refunded elsewhere', [{ id: 're_test_erasure', object: 'refund', status: 'succeeded', payment_intent: 'pi_test', metadata: {} }], ['ISSUED', 'PROCESSED']],
    ['no refund on record', [], ['REQUIRES_MANUAL_REFUND', 'FAILED_REQUIRES_MANUAL_REFUND']],
  ]) {
    try {
      const h = harness({ refund: 'already_refunded', providerRefunds });
      const result = await h.patientCancel();
      assert.equal(result.status, 200, label);
      assert.equal(result.body.refundStatus, expected[0], label);
      assert.deepEqual(h.refundRows().map(r => r.status), [expected[1]], label);
    } finally { mock.restoreAll(); }
  }
});

// C18: an account erasure that lands during a cancellation keeps the anonymized record.
test('an erasure during a cancellation is never overwritten with the pre-erasure record', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness({ beforeFinalize: ({ apt }) => Object.assign(apt('test-apt'), {
        status: 'CANCELLED', patientName: 'ANONYMIZED_GDPR', resource: { resourceType: 'Appointment', status: 'cancelled', participant: [] } }) });
      await h[cancel]();
      assert.equal(h.apt().patientName, 'ANONYMIZED_GDPR', cancel);
      assert.deepEqual(h.apt().resource.participant, [], `${cancel}: erased participants stay erased`);
      assert.equal(h.refundRows().length, 0, cancel);
    } finally { mock.restoreAll(); }
  }
});

// C18: while a cancellation is in flight nothing else may change the appointment it is cancelling.
test('status changes and check-in wait for a live cancellation; an expired claim does not block them', async () => {
  const claimedAt = offset => new Date(Date.now() + offset).toISOString();
  for (const [label, act] of [['doctor status', h => h.doctorUpdate({ status: 'IN_PROGRESS' })], ['check-in', h => h.patientCheckIn()]]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(HOUR / 2), cancellationClaim: 'test-live-claim', cancellationClaimedAt: claimedAt(-60_000) })] });
      assert.equal((await act(h)).status, 409, label);
      assert.equal(h.apt().status, 'CONFIRMED'); assert.equal(h.apt().patientArrived, undefined);
    } finally { mock.restoreAll(); }
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(HOUR / 2), cancellationClaim: 'test-crashed-claim', cancellationClaimedAt: claimedAt(-2 * HOUR) })] });
      assert.equal((await act(h)).status, 200, `${label}: expired claim`);
    } finally { mock.restoreAll(); }
  }
});

// C18: cleanup decides no-show vs doctor fault from an index that may lag; the claim pins the fact it decided from.
test('cleanup never records a no-show for a patient who checked in after the index was read', async () => {
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * 60_000) })],
      afterStatusQuery: ({ apt }) => { apt('test-apt').patientArrived = true; } });
    assert.equal((await h.cleanup()).body.processed, 0);
    assert.equal(h.apt().status, 'CONFIRMED');
    assert.equal(h.apt().cancellationClaim, undefined);
  } finally { mock.restoreAll(); }
});

// C21: a save that committed but whose reply was lost is a completed cancellation, not a failure.
test('a cancellation whose save committed but timed out reports success', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness({ commitThenFail: 1 });
      const result = await h[cancel]();
      assert.equal(result.status, 200, cancel);
      assert.equal(h.apt().status, 'CANCELLED');
      assert.equal(h.refundRows().length, 1);
    } finally { mock.restoreAll(); }
  }
});

// C24 (review #2 B1): charge.refunded marks a FINISHED cancellation REFUNDED too; it must never be cancelled again,
// or the second finalize deletes the slot lock of a patient who has since rebooked that slot.
test('a finished cancellation later marked refunded is never cancelled again and keeps the rebooked slot lock', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness();
      assert.equal((await h[cancel]()).status, 200, cancel);
      h.apt().status = 'REFUNDED'; // what handleChargeRefunded writes when our refund lands
      assert.equal(h.lock(h.apt()), undefined, `${cancel}: first cancellation freed the slot`);
      h.put(LOCKS, { lockId: `test-doctor#${h.apt().timeSlot}`, status: 'BOOKED', appointmentId: 'test-other-apt' }); // another patient rebooks
      const [notices, receipts] = [h.notices.length, h.receipts.length];
      const again = await h[cancel]();
      assert.equal(again.status, 409, `${cancel}: second cancellation refused`);
      assert.equal(h.notices.length, notices, `${cancel}: no second notice`);
      assert.equal(h.receipts.length, receipts, `${cancel}: no second receipt`);
      assert.equal(h.lock(h.apt())?.appointmentId, 'test-other-apt', `${cancel}: rebooked lock kept`);
      assert.equal(h.stripe.created.length, 1);
    } finally { mock.restoreAll(); }
  }
});

test('an earlier cancellation of any writer, later marked refunded, is never cancelled again', async () => {
  const booked = appointment().resource;
  for (const [label, marker] of [
    ['legacy patient cancel (FHIR status only)', { resource: { ...booked, status: 'cancelled' } }],
    ['legacy doctor cancel without a resource (refundId only)', { resource: null, refundId: 'NOT_APPLICABLE' }],
    ['cancellation without a resource (cancellationId only)', { resource: null, cancellationId: 'test-claim' }],
  ]) {
    for (const cancel of ['patientCancel', 'doctorCancel']) {
      try {
        const h = harness({ appointments: [appointment({ status: 'REFUNDED', paymentStatus: 'refunded', ...marker })] });
        const again = await h[cancel]();
        assert.equal(again.status, 409, `${label}: ${cancel}`);
        assert.equal(h.notices.length, 0); assert.equal(h.stripe.refundCalls.length, 0);
        assert.ok(h.lock(), `${label}: ${cancel}: slot lock untouched`);
      } finally { mock.restoreAll(); }
    }
  }
});

// C25 (review #2 M4): the refund list is bounded by configuration; past the bound the refund goes to a person.
test('a refund list longer than the configured page bound goes to manual review instead of refunding', async () => {
  const previous = process.env.CANCELLATION_REFUND_MAX_PAGES;
  process.env.CANCELLATION_REFUND_MAX_PAGES = '2';
  try {
    const others = [1, 2, 3, 4].map(n => ({ id: `re_test_other_${n}`, object: 'refund', status: 'succeeded', payment_intent: 'pi_test', metadata: {} }));
    const h = harness({ providerRefunds: others });
    const result = await h.doctorCancel();
    assert.equal(result.status, 200);
    assert.equal(result.body.refundStatus, 'REQUIRES_MANUAL_REFUND');
    assert.equal(h.stripe.refundCalls.length, 0, 'no refund created from an incomplete list');
    assert.ok(h.stripe.listCalls <= 2, `listed ${h.stripe.listCalls} pages`);
  } finally { restoreSetting('CANCELLATION_REFUND_MAX_PAGES', previous); mock.restoreAll(); }
});

// C27 (review #3 F2): the refund page bound is only needed to refund; a missing value never breaks check-in or status.
test('a missing refund page bound breaks neither check-in nor a doctor status change, and a refund goes to review', async () => {
  const previous = process.env.CANCELLATION_REFUND_MAX_PAGES;
  delete process.env.CANCELLATION_REFUND_MAX_PAGES;
  try {
    let h = harness({ appointments: [appointment({ timeSlot: slot(HOUR / 2) })] });
    assert.equal((await h.patientCheckIn()).status, 200, 'check-in');
    assert.equal((await h.doctorUpdate({ status: 'IN_PROGRESS' })).status, 200, 'status change');
    mock.restoreAll(); h = harness();
    const cancelled = await h.doctorCancel();
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.refundStatus, 'REQUIRES_MANUAL_REFUND');
    assert.equal(h.stripe.refundCalls.length, 0);
  } finally { restoreSetting('CANCELLATION_REFUND_MAX_PAGES', previous); mock.restoreAll(); }
});

// ── B2 (O4): the doctor's "mark no-show" ────────────────────────────────────────────────────────────────────────
const MINUTE = 60_000;
test('the appointment doctor records a no-show after the grace period: no provider refund, a review row, MARK_NO_SHOW', async () => {
  for (const region of ['US', 'EU']) {
    try {
      const h = harness({ region, appointments: [appointment({ timeSlot: slot(-11 * MINUTE) })] });
      const result = await h.markNoShow();
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.refundStatus, 'REQUIRES_MANUAL_REFUND');
      assert.equal(h.apt().status, 'CANCELLED_NO_SHOW');
      assert.equal(h.apt().cancellationClaim, undefined);
      assert.deepEqual(h.stripe.refundCalls, [], 'no provider refund');
      assert.deepEqual(h.refundRows().map(r => [r.status, r.description, r.amount]), [['FAILED_REQUIRES_MANUAL_REFUND', 'No-show cancellation', -50]]);
      assert.equal(h.lock(), undefined, 'slot released');
      assert.deepEqual([h.receipts.at(-1).type, h.receipts.at(-1).status], ['CANCELLATION', 'NO-SHOW']);
      assert.ok(h.audits.some(([actor, , action]) => actor === 'test-doctor' && action === 'MARK_NO_SHOW'), 'audited');
      assert.doesNotMatch(result.body.message, /refunded/i);
    } finally { mock.restoreAll(); }
  }
});

test('a no-show is refused for another doctor, a patient, too early, after check-in, or a non-confirmed appointment', async () => {
  const { NO_SHOW_AFTER_START_MINUTES } = require('./dist/booking-service/src/cancellation-policy.js');
  assert.equal(NO_SHOW_AFTER_START_MINUTES, 10, 'O4 grace period');
  for (const [label, overrides, as, expected] of [
    ['another doctor', {}, h => h.user('test-other-doctor', { isDoctor: true }), 403],
    ['the patient', {}, h => h.user('test-patient'), 403],
    ['before start + 10 min', { timeSlot: slot(-(NO_SHOW_AFTER_START_MINUTES - 1) * MINUTE) }, null, 409],
    ['before the start', { timeSlot: slot(2 * HOUR) }, null, 409],
    ['the patient checked in', { patientArrived: true }, null, 409],
    ['in progress', { status: 'IN_PROGRESS' }, null, 409],
    ['completed', { status: 'COMPLETED' }, null, 409],
    ['already cancelled', { status: 'CANCELLED' }, null, 409],
  ]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE), ...overrides })] });
      const before = structuredClone(h.apt());
      const result = await h.markNoShow(as ? as(h) : undefined);
      assert.equal(result.status, expected, `${label}: ${JSON.stringify(result.body)}`);
      assert.deepEqual(h.apt(), before, `${label}: appointment unchanged`);
      assert.equal(h.refundRows().length, 0, label);
      assert.equal(h.stripe.refundCalls.length, 0, label);
    } finally { mock.restoreAll(); }
  }
});

test('a check-in that lands between the read and the no-show claim wins (409), and concurrent no-shows record once', async () => {
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE) })],
      beforeClaim: ({ apt }) => { apt('test-apt').patientArrived = true; } });
    assert.equal((await h.markNoShow()).status, 409);
    assert.equal(h.apt().status, 'CONFIRMED'); assert.equal(h.apt().cancellationClaim, undefined);
    assert.equal(h.refundRows().length, 0);
  } finally { mock.restoreAll(); }
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE) })] });
    const results = await Promise.all([h.markNoShow(), h.markNoShow()]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(h.refundRows().length, 1);
    assert.equal(h.audits.filter(([, , action]) => action === 'MARK_NO_SHOW').length, 1);
  } finally { mock.restoreAll(); }
});

test('a doctor cancellation (CANCELLED) still refunds; a no-show of an unpaid visit writes no review row', async () => {
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE) })] });
    const result = await h.doctorCancel('CANCELLED');
    assert.equal(result.status, 200);
    assert.equal(result.body.refundStatus, 'ISSUED');
    assert.deepEqual(h.stripe.refundCalls.map(c => c.idempotencyKey), ['appointment-refund:test-apt']);
  } finally { mock.restoreAll(); }
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE), paymentId: 'TEST_MODE' })] });
    assert.equal((await h.markNoShow()).status, 200);
    assert.equal(h.refundRows().length, 0);
  } finally { mock.restoreAll(); }
});

// ── B3 (T3-5): a free GP visit goes back when the patient (24 h rule) or the doctor cancels before the start ────────
const freeVisit = (overrides = {}) => appointment({ isFreeGpVisit: true, paymentStatus: 'subscription_free', paymentId: undefined, amountPaid: 0,
  subscriptionId: 'sub_test', subscriptionCycleStart: CYCLE_START, ...overrides });

test('a free GP visit is returned once to its cycle when the patient or the doctor cancels before the start', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness({ appointments: [freeVisit()], subscription: premium(0) });
      const result = await h[cancel]();
      assert.equal(result.status, 200, `${cancel}: ${JSON.stringify(result.body)}`);
      assert.equal(h.apt().status, 'CANCELLED');
      assert.equal(h.sub().freeGpVisitsRemaining, 1, `${cancel}: visit returned`);
      assert.ok(h.apt().freeGpVisitReturnedAt, `${cancel}: marked returned`);
      assert.equal(h.refundRows().length, 0, 'nothing was paid');
      // Replay: the cancellation is finished, so nothing is returned twice.
      assert.equal((await h[cancel]()).status, 409);
      assert.equal(h.sub().freeGpVisitsRemaining, 1, `${cancel}: returned once`);
    } finally { mock.restoreAll(); }
  }
});

test('a booked free visit cancelled by the patient is spent and given back (booking -> cancel)', async () => {
  try {
    const h = harness({ appointments: [], subscription: premium(1), doctorSpecialty: 'General Practice' });
    assert.equal((await h.book()).status, 200);
    const [booked] = h.bookedAppointments();
    assert.equal(h.sub().freeGpVisitsRemaining, 0);
    assert.equal(booked.subscriptionCycleStart, CYCLE_START, 'the cycle is recorded at booking');
    assert.equal((await h.patientCancel(booked.appointmentId)).status, 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 1);
  } finally { mock.restoreAll(); }
});

test('a free visit is not returned to a renewed cycle, another subscription, an inactive one or a full allowance; the cancellation still succeeds', async () => {
  for (const [label, sub] of [
    ['renewed cycle', premium(1, { cycleStart: '2027-01-01T00:00:00.000Z' })],
    ['another subscription', premium(0, { stripeSubscriptionId: 'sub_other' })],
    ['past due', premium(0, { status: 'past_due' })],
    ['downgraded to Plus', premium(0, { planId: 'plus' })],
    ['allowance full', premium(1)],
    ['no subscription row', null],
  ]) {
    try {
      const h = harness({ appointments: [freeVisit()], subscription: sub });
      const before = sub ? structuredClone(h.sub()) : undefined;
      assert.equal((await h.patientCancel()).status, 200, label);
      assert.equal(h.apt().status, 'CANCELLED', label);
      assert.equal(h.apt().freeGpVisitReturnedAt, undefined, label);
      assert.deepEqual(h.sub(), before, `${label}: subscription untouched`);
    } finally { mock.restoreAll(); }
  }
});

test('a subscription change during the cancellation never blocks it: saved without the returned visit', async () => {
  try {
    const h = harness({ appointments: [freeVisit()], subscription: premium(0),
      beforeFinalize: ({ sub }) => { sub().cycleStart = '2027-01-01T00:00:00.000Z'; sub().freeGpVisitsRemaining = 1; } });
    const result = await h.doctorCancel();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(h.apt().status, 'CANCELLED');
    assert.equal(h.apt().freeGpVisitReturnedAt, undefined);
    assert.equal(h.sub().freeGpVisitsRemaining, 1, 'the renewed allowance is not topped up');
    assert.equal(h.lock(), undefined, 'slot released');
  } finally { mock.restoreAll(); }
});

test('a free visit is not returned for a late patient cancellation, a doctor cancellation after the start or a no-show', async () => {
  try {
    const h = harness({ appointments: [freeVisit({ timeSlot: slot(2 * HOUR) })], subscription: premium(0) });
    assert.equal((await h.patientCancel()).status, 400, '24-hour rule unchanged');
    assert.equal(h.sub().freeGpVisitsRemaining, 0);
  } finally { mock.restoreAll(); }
  try {
    const h = harness({ appointments: [freeVisit({ timeSlot: slot(-5 * MINUTE) })], subscription: premium(0) });
    assert.equal((await h.doctorCancel()).status, 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0, 'doctor cancelled after the start');
  } finally { mock.restoreAll(); }
  try {
    const h = harness({ appointments: [freeVisit({ timeSlot: slot(-20 * MINUTE) })], subscription: premium(0) });
    assert.equal((await h.markNoShow()).status, 200);
    assert.equal(h.sub().freeGpVisitsRemaining, 0, 'patient no-show');
  } finally { mock.restoreAll(); }
});

// ── B4: the free visit reads the real doctor field `specialization` ──────────────────────────────────────────────
test('the free GP visit follows the doctor specialization display name, never a missing or other field', async () => {
  const { normalizeSpecialty, isGpSpecialty } = require('./dist/shared/subscription.js');
  assert.equal(normalizeSpecialty('General Practice'), 'general_practice');
  assert.equal(normalizeSpecialty('  Family-Medicine '), 'family_medicine');
  assert.equal(isGpSpecialty('Internal Medicine'), true);
  assert.equal(isGpSpecialty('Cardiology'), false);
  assert.equal(isGpSpecialty(undefined), false);
  for (const [label, doctor, free] of [
    ['General Practice', { specialization: 'General Practice' }, true],
    ['Cardiology', { specialization: 'Cardiology' }, false],
    ['legacy specialty field only', { specialty: 'general_practice' }, false],
  ]) {
    try {
      const h = harness({ appointments: [], subscription: premium(1) });
      h.put(DOCTORS, { doctorId: 'test-doctor', name: 'Test Doctor', verificationStatus: 'APPROVED', consultationFee: 50, schedule: WORKING_HOURS, timezone: 'UTC', ...doctor });
      assert.equal((await h.book()).status, 200, label);
      assert.equal(h.bookedAppointments()[0].isFreeGpVisit, free, label);
      assert.equal(h.sub().freeGpVisitsRemaining, free ? 0 : 1, label);
      assert.equal(h.stripe.captured.length, free ? 0 : 1, label);
    } finally { mock.restoreAll(); }
  }
});

// ── T8-80 (i): cancellation receipts name people, never ciphertext ───────────────────────────────────────────────
test('cancellation receipts carry decrypted names, or the neutral label when a name cannot be decrypted', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) {
    try {
      const h = harness();
      assert.equal((await h[cancel]()).status, 200);
      assert.deepEqual([h.receipts.at(-1).patientName, h.receipts.at(-1).doctorName], ['plain-patient', 'plain-doctor'], cancel);
      for (const participant of h.apt().resource.participant) assert.match(participant.actor.display, /^phi:/, `${cancel}: stored names stay encrypted`);
    } finally { mock.restoreAll(); }
    try {
      const h = harness({ failNameDecrypt: true });
      assert.equal((await h[cancel]()).status, 200);
      assert.deepEqual([h.receipts.at(-1).patientName, h.receipts.at(-1).doctorName], ['Patient', 'Doctor'], cancel);
      assert.doesNotMatch(JSON.stringify(h.receipts), /phi:/);
    } finally { mock.restoreAll(); }
  }
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE) })], failNameDecrypt: true });
    assert.equal((await h.markNoShow()).status, 200);
    assert.doesNotMatch(JSON.stringify(h.receipts), /phi:/);
    assert.equal((await h.receipt()).status, 200);
    assert.deepEqual([h.receipts.at(-1).patientName, h.receipts.at(-1).doctorName], ['Patient', 'Doctor'], 'stored receipt download');
  } finally { mock.restoreAll(); }
});

// ── Review 2026-12-22 #1: only the patient checks in, only to true, only from shortly before the start ──────────────
test('a doctor can neither clear nor set the arrival, so a checked-in patient is never turned into a no-show', async () => {
  for (const body of [{ patientArrived: false }, { patientArrived: true }, { patientArrived: false, status: 'CANCELLED_NO_SHOW' }, { patientArrived: false, status: 'IN_PROGRESS' }]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(-20 * MINUTE), patientArrived: true })] });
      const before = structuredClone(h.apt());
      const refused = await h.doctorUpdate(body);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.code, 'CHECK_IN_PATIENT_ONLY'); assert.match(refused.body.message, /only the patient/i);
      assert.deepEqual(h.apt(), before);
      assert.equal((await h.markNoShow()).status, 409, 'the arrival still blocks the no-show');
      assert.equal(h.refundRows().length, 0);
    } finally { mock.restoreAll(); }
  }
});
test('a patient cannot check in days ahead or after the visit window, so cleanup never grants a doctor-fault refund for it', async () => {
  const { CHECK_IN_OPENS_BEFORE_START_MINUTES: opens, DOCTOR_FAULT_AFTER_START_MINUTES: closes } = require('./dist/booking-service/src/cancellation-policy.js');
  assert.equal(opens, 60);
  for (const [label, offset, code] of [['three days ahead', 72 * HOUR, 'CHECK_IN_TOO_EARLY'], ['just before it opens', (opens + 1) * MINUTE, 'CHECK_IN_TOO_EARLY'],
    ['after the visit window', -(closes + 1) * MINUTE, 'CHECK_IN_CLOSED']]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(offset) })] });
      const refused = await h.patientCheckIn();
      assert.equal(refused.status, 409, label); assert.equal(refused.body.code, code, label);
      assert.equal(h.apt().patientArrived, undefined, label);
      if (offset < 0) { await h.cleanup(); assert.equal(h.apt().status, 'CANCELLED_NO_SHOW'); assert.equal(h.stripe.refundCalls.length, 0); }
    } finally { mock.restoreAll(); }
  }
  for (const offset of [(opens - 1) * MINUTE, 0, -(closes - 1) * MINUTE]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(offset) })] });
      assert.equal((await h.patientCheckIn()).status, 200, String(offset));
      assert.equal(h.apt().patientArrived, true);
      assert.ok(Math.abs(Date.parse(h.apt().patientArrivedAt) - Date.now()) < MINUTE, 'the arrival time is stored');
      assert.ok(h.audits.some(([, , action]) => action === 'PATIENT_CHECK_IN'));
    } finally { mock.restoreAll(); }
  }
});
test('a patient cannot undo a check-in or check in to a finished appointment; rejoining and a visit the doctor started keep working', async () => {
  try {
    const h = harness({ appointments: [appointment({ timeSlot: slot(-5 * MINUTE), patientArrived: true })] });
    assert.equal((await h.patientCheckIn({ patientArrived: false })).status, 400);
    assert.equal(h.apt().patientArrived, true);
  } finally { mock.restoreAll(); }
  for (const status of ['CANCELLED', 'CANCELLED_NO_SHOW', 'COMPLETED', 'REFUNDED']) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(-5 * MINUTE), status })] });
      const refused = await h.patientCheckIn();
      assert.equal(refused.status, 409, status); assert.equal(refused.body.code, 'CHECK_IN_NOT_ELIGIBLE');
    } finally { mock.restoreAll(); }
  }
  // The website checks in again on every join: a dropped call may be rejoined after the check-in window has closed.
  for (const overrides of [{ patientArrived: true }, { status: 'IN_PROGRESS' }, { status: 'IN_PROGRESS', patientArrived: true }]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: slot(-45 * MINUTE), ...overrides })] });
      assert.equal((await h.patientCheckIn()).status, 200, JSON.stringify(overrides));
      assert.equal(h.apt().patientArrived, true);
    } finally { mock.restoreAll(); }
  }
});

// ── Review 2026-12-22 #5: a booking charges with the discount the paid subscription row holds ──────────────────────
test('a booking uses the stored discount, capped at the plan value; a row without one gets no discount', async () => {
  for (const [label, discountPercent, charged, applied] of [['switched plan not paid yet', 20, 40, 20], ['paid premium', 30, 35, 30], ['above the plan', 90, 35, 30],
    ['negative', -50, 50, 0], ['missing', undefined, 50, 0], ['not a number', '30', 50, 0]]) {
    try {
      const h = harness({ appointments: [], subscription: premium(0, { discountPercent }) });
      assert.equal((await h.book()).status, 200, label);
      const [booked] = h.bookedAppointments();
      assert.deepEqual([booked.amountPaid, booked.discountApplied], [charged, applied], label);
    } finally { mock.restoreAll(); }
  }
});

// ── Review 2026-12-22 #8: a write conflict on the subscription row never fails a cancellation ──────────────────────
test('a transaction conflict on the returned free visit is retried once, then the cancellation is saved without it', async () => {
  for (const cancel of ['patientCancel', 'doctorCancel']) for (const [visitConflicts, returned] of [[1, 1], [5, 0]]) {
    try {
      const h = harness({ appointments: [freeVisit()], subscription: premium(0), visitConflicts });
      const result = await h[cancel]();
      assert.equal(result.status, 200, `${cancel}: ${JSON.stringify(result.body)}`);
      assert.equal(h.apt().status, 'CANCELLED'); assert.equal(h.apt().cancellationClaim, undefined);
      assert.equal(h.sub().freeGpVisitsRemaining, returned, `${cancel}: ${visitConflicts} conflict(s)`);
      assert.equal(h.apt().freeGpVisitReturnedAt !== undefined, returned === 1);
    } finally { mock.restoreAll(); }
  }
});

test('GP and General Practitioner count as general practice for the free visit', () => {
  const { isGpSpecialty } = require('./dist/shared/subscription.js');
  for (const name of ['GP', 'gp', 'G.P.', 'General Practitioner', 'general-practitioner', 'General Practice']) assert.equal(isGpSpecialty(name), true, name);
  for (const name of ['Gynecology', 'GPS', 'General Surgery', '', null]) assert.equal(isGpSpecialty(name), false, String(name));
});
// Fresh review 2026-12-22 #3: the no-show limit is 10 minutes, so arriving at +29 and leaving is not the doctor's fault.
test('a visit that did not happen is the doctor\'s fault only when the patient arrived before the no-show limit', async () => {
  for (const [label, arrivedAfter, status, refunds] of [['nine minutes late', 9, 'CANCELLED_DOCTOR_FAULT', 1], ['at the limit', 10, 'CANCELLED_NO_SHOW', 0],
    ['twenty-nine minutes late', 29, 'CANCELLED_NO_SHOW', 0], ['before arrival times were stored', undefined, 'CANCELLED_DOCTOR_FAULT', 1]]) {
    try {
      const start = Date.parse(slot(-31 * MINUTE)), timeSlot = new Date(start).toISOString();
      const patientArrivedAt = arrivedAfter === undefined ? undefined : new Date(start + arrivedAfter * MINUTE).toISOString();
      const h = harness({ appointments: [appointment({ timeSlot, patientArrived: true, patientArrivedAt })] });
      assert.equal((await h.cleanup()).body.processed, 1, label);
      assert.equal(h.apt().status, status, label); assert.equal(h.stripe.refundCalls.length, refunds, label);
    } finally { mock.restoreAll(); }
  }
  try { // still inside the visit window: a doctor who waited may see the late patient
    const start = Date.parse(slot(-20 * MINUTE));
    const h = harness({ appointments: [appointment({ timeSlot: new Date(start).toISOString(), patientArrived: true, patientArrivedAt: new Date(start + 15 * MINUTE).toISOString() })] });
    assert.equal((await h.cleanup()).body.processed, 0); assert.equal(h.apt().status, 'CONFIRMED');
  } finally { mock.restoreAll(); }
});

// ── Payment outcomes: the answer matches what happened to the money (found 2026-12-23) ───────────────────────────
const providerError = (type, code) => Object.assign(new Error('test: sk_test_secret in a provider message'), { type, code });
const lost = providerError('StripeConnectionError');
for (const [label, payment, status, code, booked, refunds] of [
  ['a declined card can be replaced at once', { create: providerError('StripeCardError', 'card_declined') }, 402, 'CARD_DECLINED', false, 0],
  ['a provider fault is not called a decline', { create: providerError('StripeAuthenticationError') }, 503, 'PAYMENT_UNAVAILABLE', false, 0],
  ['taken, answer lost: the booking is made', { capture: lost, cancel: providerError('StripeInvalidRequestError'), status: 'succeeded' }, 200, undefined, true, 0],
  ['not taken and released: not charged', { capture: lost, captureLost: true }, 402, 'PAYMENT_NOT_TAKEN', false, 0],
  ['nothing can be read: never "not charged"', { capture: lost, cancel: lost, retrieve: lost }, 502, 'PAYMENT_OUTCOME_UNKNOWN', false, 0],
  ['still open after every step: unknown too', { capture: lost, cancel: lost, status: 'requires_capture' }, 502, 'PAYMENT_OUTCOME_UNKNOWN', false, 0],
]) {
  test(`booking payment: ${label}`, async () => {
    try {
      const h = harness({ appointments: [], payment });
      const result = await h.book();
      assert.deepEqual([result.status, result.body.code], [status, code]);
      assert.equal(h.bookedAppointments().length, booked ? 1 : 0);
      assert.equal(h.stripe.refundCalls.length, refunds);
      assert.equal(JSON.stringify(result.body).includes('sk_test'), false, 'provider messages stay out of the answer');
      if (code === 'PAYMENT_OUTCOME_UNKNOWN') assert.doesNotMatch(result.body.message, /not been charged/);
      // Money that may have been taken leaves a row the patient sees in Billing; it is neither payable nor owed.
      assert.deepEqual(h.billRows().map(bill => [bill.status, bill.patientId, bill.paymentIntentId, Boolean(bill.outcomeUnknownAt)]),
        booked ? [['PAID', 'test-patient', 'pi_new', false]] : code === 'PAYMENT_OUTCOME_UNKNOWN' ? [['PROCESSING', 'test-patient', 'pi_new', true]] : []);
      if (!booked) assert.equal((await h.book()).status, status, 'the slot is free again');
    } finally { mock.restoreAll(); }
  });
}
test('booking payment: a step failing after the booking is stored neither refunds nor reports an error', async () => {
  try {
    const h = harness({ appointments: [] });
    audit.writeAuditLog.mock.mockImplementation(async () => { throw new Error('test: audit store down'); });
    assert.equal((await h.book()).status, 200);
    assert.deepEqual([h.bookedAppointments().length, h.stripe.refundCalls.length], [1, 0]);
  } finally { mock.restoreAll(); }
});
test('booking payment: nothing is captured when the payment cannot be recorded first', async () => {
  try {
    const h = harness({ appointments: [], failLedgerPut: true });
    const result = await h.book();
    assert.deepEqual([result.status, result.body.code], [503, 'PAYMENT_UNAVAILABLE']);
    assert.deepEqual([h.stripe.captured, h.stripe.released, h.bookedAppointments().length], [[], ['pi_new'], 0]);
  } finally { mock.restoreAll(); }
});
test('booking payment: money taken without a booking keeps its record, marked for review', async () => {
  try {
    const h = harness({ appointments: [], failFinalize: 1 });
    assert.equal((await h.book()).status, 500);
    assert.deepEqual(h.billRows().map(bill => [bill.status, bill.reviewReason]), [['PAID', 'BOOKING_NOT_SAVED']]);
  } finally { mock.restoreAll(); }
});
test('booking payment: a refund the provider did not answer stays open for the payment webhook', async () => {
  try {
    const h = harness({ appointments: [], failFinalize: 1, refund: 'throw' });
    const { status, body } = await h.book();
    assert.equal(status, 500); assert.match(body.error, /returned automatically/); assert.equal(body.code, 'BOOKING_NOT_COMPLETED'); assert.doesNotMatch(body.error, /has been refunded/);
    assert.deepEqual(h.billRows().map(bill => [bill.status, bill.reviewReason, Boolean(bill.outcomeUnknownAt)]), [['PROCESSING', undefined, true]]);
  } finally { mock.restoreAll(); }
});
test('booking payment: when nobody can read whether the visit was saved, nothing is refunded and the slot stays taken', async () => {
  for (const options of [{ failFinalize: 1 }, { commitThenFail: 1 }]) {
    try {
      const h = harness({ appointments: [], unreadable: true, ...options });
      const { status, body } = await h.book(), saved = Boolean(options.commitThenFail);
      assert.deepEqual([status, body.code, h.stripe.refundCalls.length], [503, 'BOOKING_OUTCOME_UNKNOWN', 0]);
      assert.equal(h.bookedAppointments().length, saved ? 1 : 0);
      assert.deepEqual(h.billRows().map(bill => [bill.status, Boolean(bill.outcomeUnknownAt)]), [saved ? ['PAID', false] : ['PROCESSING', true]]);
      assert.notEqual((await h.book()).status, 200, 'the slot is not sold twice');
    } finally { mock.restoreAll(); }
  }
});
test('booking payment: a write conflict during the save is tried again instead of giving the visit up', async () => {
  for (const [ledgerConflicts, status, bill] of [[1, 200, ['PAID', undefined]], [2, 200, ['PAID', undefined]], [3, 500, ['PAID', 'BOOKING_NOT_SAVED']]]) {
    try {
      const h = harness({ appointments: [], ledgerConflicts });
      assert.equal((await h.book()).status, status, `${ledgerConflicts} conflicts`);
      assert.deepEqual([h.bookedAppointments().length, h.stripe.refundCalls.length], status === 200 ? [1, 0] : [0, 1]);
      assert.deepEqual(h.billRows().map(row => [row.status, row.reviewReason]), [bill]);
    } finally { mock.restoreAll(); }
  }
});
test('booking payment: a payment already returned as one without a visit is not booked any more', async () => {
  try {
    const h = harness({ appointments: [], beforeFinalize: ({ bill, bills }) => { bill(bills()[0]).status = 'REFUNDED'; } });
    assert.equal((await h.book()).status, 500);
    assert.deepEqual([h.bookedAppointments().length, h.billRows().map(row => row.status)], [0, ['REFUNDED']]);
  } finally { mock.restoreAll(); }
});
test('a doctor completes a visit only once it has begun, and never one that was cancelled or missed', async () => {
  const MINUTE = 60_000;
  for (const [label, row, status, expected] of [
    ['three days ahead', {}, 'COMPLETED', 409], ['started three days ahead', {}, 'IN_PROGRESS', 409],
    ['cancelled', { status: 'CANCELLED', timeSlot: slot(-HOUR) }, 'COMPLETED', 409], ['missed', { status: 'CANCELLED_NO_SHOW', timeSlot: slot(-HOUR) }, 'COMPLETED', 409],
    ['refunded', { status: 'REFUNDED', timeSlot: slot(-HOUR) }, 'COMPLETED', 409], ['completed back to confirmed', { status: 'COMPLETED', timeSlot: slot(-HOUR) }, 'CONFIRMED', 409],
    ['completed back to running', { status: 'COMPLETED', timeSlot: slot(-HOUR) }, 'IN_PROGRESS', 409], ['no valid start', { timeSlot: 'later' }, 'COMPLETED', 409],
    ['ten minutes early, not started', { timeSlot: slot(10 * MINUTE) }, 'COMPLETED', 409],
    ['started ten minutes early', { timeSlot: slot(10 * MINUTE) }, 'IN_PROGRESS', 200], ['running, before its start time', { status: 'IN_PROGRESS', timeSlot: slot(5 * MINUTE) }, 'COMPLETED', 409], ['running, after its start time', { status: 'IN_PROGRESS', timeSlot: slot(-5 * MINUTE) }, 'COMPLETED', 200],
    ['after the start', { timeSlot: slot(-20 * MINUTE) }, 'COMPLETED', 200], ['sent twice', { status: 'COMPLETED', timeSlot: slot(-HOUR) }, 'COMPLETED', 200],
  ]) {
    try {
      const h = harness({ appointments: [appointment(row)] }), before = h.apt().status;
      assert.equal((await h.doctorUpdate({ status })).status, expected, label);
      assert.equal(h.apt().status, expected === 200 ? status : before, label);
      if (h.apt().status !== 'COMPLETED') assert.equal((await h.assignCodes()).status, 409, `${label}: nothing to bill`);
    } finally { mock.restoreAll(); }
  }
});
test('the care link written by a booking the index does not show yet is kept; both directions go or neither', async () => {
  const link = [{ PK: 'PATIENT#test-patient', SK: 'DOCTOR#test-doctor' }, { PK: 'DOCTOR#test-doctor', SK: 'PATIENT#test-patient' }];
  const own = new Date(Date.now() - 5_000).toISOString(), justNow = new Date().toISOString(), old = '2026-01-01T00:00:00.000Z';
  for (const [label, times, kept] of [['written by the cancelled booking', [own, own], 0], ['written long ago', [old, old], 0],
    ['written by a newer booking', [justNow, justNow], 2], ['one side newer', [own, justNow], 2]]) {
    try {
      const h = harness({ appointments: [appointment({ createdAt: own })] });
      link.forEach((row, i) => h.put(process.env.TABLE_GRAPH, { ...row, relationship: 'isTreatedBy', createdAt: times[i] }));
      assert.equal((await h.patientCancel()).status, 200, label);
      assert.equal(h.graphRows().length, kept, label);
    } finally { mock.restoreAll(); }
  }
});
test('booking payment: a live key is refused, nothing is requested and the slot is free again', async () => {
  try {
    const h = harness({ appointments: [], stripeKey: 'sk_live_key' });
    for (const attempt of [1, 2]) assert.deepEqual([(await h.book()).body.code, attempt], ['PAYMENT_UNAVAILABLE', attempt]);
    assert.deepEqual([h.stripe.captured.length, h.bookedAppointments().length], [0, 0]);
  } finally { mock.restoreAll(); }
});
test('a patient whose erasure is approved or done cannot book; a requested or refused one can', async () => {
  for (const [extra, status] of [[{ erasureApproval: { decision: 'APPROVED' } }, 403], [{ status: 'ERASED_WITH_RETENTION' }, 403], [{ erasureApproval: { decision: 'REFUSED' } }, 200], [{ erasure: { state: 'REVIEW_REQUIRED' } }, 200]]) {
    try {
      const h = harness({ appointments: [] });
      h.put(PATIENTS, { patientId: 'test-patient', name: 'Test Patient', isIdentityVerified: true, email: 'phi:kms:patient@example.test', ...extra });
      const result = await h.book();
      assert.equal(result.status, status, JSON.stringify(extra));
      if (status === 403) assert.deepEqual([result.body.code, h.stripe.captured.length], ['ACCOUNT_CLOSING', 0]);
    } finally { mock.restoreAll(); }
  }
});

// ── D-12, found by the local journeys of 2026-12-23: a visit at 23:30 was booked and charged for a 09:00-17:00 doctor ──
test('a visit is booked only inside the working hours, on the slot grid and on a real date; a refusal takes no money and no slot', async () => {
  for (const [label, timeSlot, status] of [['before work', bookable('08:30'), 409], ['ends after work', bookable('17:00'), 409], ['last slot', bookable('16:30'), 200], ['first slot', bookable('09:00'), 200],
    ['off the grid', bookable('12:10'), 409], ['seconds', bookable().replace(':00Z', ':30Z'), 409], ['night', bookable('23:30'), 409], ['too far ahead', bookable('12:00', 400), 409],
    ['not a date', 'next tuesday', 400], ['another offset, same instant', bookable().replace('T12:00:00Z', 'T18:00:00+06:00'), 200], ['the past', bookable('12:00', -2), 400]]) {
    try {
      const h = harness({ appointments: [] }); const result = await h.book({ timeSlot });
      assert.equal(result.status, status, `${label}: ${JSON.stringify(result.body)}`);
      if (status === 409) assert.equal(result.body.code, 'SLOT_NOT_AVAILABLE');
      if (status !== 200) assert.equal(h.bookedAppointments().length + h.billRows().length + h.lockFor(timeSlot).length, 0, label);
      else assert.match(h.bookedAppointments()[0].timeSlot, /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/, label);
    } finally { mock.restoreAll(); }
  }
});

test('working hours count in the time zone of the doctor; a day off, no schedule or an unknown time zone offers nothing', async () => {
  const at = async doctor => { try {
    const h = harness({ appointments: [] }); h.put(DOCTORS, { doctorId: 'test-doctor', name: 'Test Doctor', verificationStatus: 'APPROVED', consultationFee: 50, ...doctor });
    return (await h.book()).status; } finally { mock.restoreAll(); } };
  const off = Object.fromEntries(Object.keys(WORKING_HOURS).map(day => [day, 'OFF'])), older = Object.fromEntries(Object.keys(WORKING_HOURS).map(day => [day.toLowerCase(), { startTime: '09:00', endTime: '17:00' }]));
  for (const [doctor, status] of [[{ schedule: WORKING_HOURS, timezone: 'Asia/Tokyo' }, 409], [{ schedule: WORKING_HOURS, timezone: 'Europe/Berlin' }, 200], [{ schedule: WORKING_HOURS }, 200], [{ schedule: older }, 200],
    [{ schedule: off }, 409], [{}, 409], [{ schedule: 'always' }, 409], [{ schedule: WORKING_HOURS, timezone: 'Mars/Base' }, 409]]) assert.equal(await at(doctor), status, JSON.stringify(doctor));
});

test('a visit that would overlap another one of the doctor is refused, also when the working hours have moved since', async () => {
  for (const [status, expected] of [['CONFIRMED', 409], ['IN_PROGRESS', 409], ['CANCELLED', 200], ['REFUNDED', 200]]) {
    try {
      const h = harness({ appointments: [appointment({ timeSlot: bookable('11:45'), status })] });
      assert.equal((await h.book()).status, expected, status);
      assert.equal((await h.book({ timeSlot: bookable('12:30') })).status, 200, 'the next free slot stays bookable');
    } finally { mock.restoreAll(); }
  }
});
