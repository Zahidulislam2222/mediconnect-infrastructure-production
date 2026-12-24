// Joining the video visit and the patient's check-in: refunds and no-shows depend on patientArrived, so only the
// appointment's patient records it, only as true and only inside the booking service's check-in window
// (shared/check-in.ts). Real schema and handler over local HTTP; database and Chime are in-memory doubles.
import './fixtures/no-cloud.mjs';
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { holds } from './fixtures/dynamodb-conditions.mjs';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = /^(TABLE_|DYNAMO_TABLE)/.test(match[1])
    ? `test-${match[1].toLowerCase().replaceAll('_', '-')}` : match[2] || `test-${match[1].toLowerCase()}`;
}
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
const express = require('express');
const { ChimeSDKMeetingsClient } = require('@aws-sdk/client-chime-sdk-meetings');
const aws = require('./dist/shared/aws-config.js');
const audit = require('./dist/shared/audit.js');
const bus = require('./dist/shared/event-bus.js');
const sink = require('./dist/shared/analytics-sink.js');
const { validate, VideoSessionBody } = require('./dist/shared/validation.js');
const { createOrJoinSession, endSession } = require('./dist/communication-service/src/controllers/video.controller.js');

const PATIENT = 'test-patient', DOCTOR = 'test-doctor', STRANGER = 'test-stranger', MINUTE = 60_000;
let apt, sessions, updates, chime, reported, beforeUpdate, server;
const fromNow = minutes => new Date(Date.now() + minutes * MINUTE).toISOString();
const visit = (minutes, extra = {}) => ({ appointmentId: 'apt-1', patientId: PATIENT, doctorId: DOCTOR, status: 'CONFIRMED',
  timeSlot: fromNow(minutes), resource: { status: 'booked' }, ...extra });

let opened, closed, onOpen, beforeDelete;
beforeEach(async () => {
  opened = 0; closed = new Set(); onOpen = undefined; beforeDelete = undefined; sessions = new Map(); updates = []; chime = []; reported = []; beforeUpdate = undefined;
  mock.method(bus, 'publishEvent', async (type, detail) => { reported.push([type, detail.status]); });
  mock.method(sink, 'loadAnalyticsRow', async (table, row) => { reported.push([table, row.status]); });
  mock.method(audit, 'writeAuditLog', async () => {});
  mock.method(ChimeSDKMeetingsClient.prototype, 'send', async command => {
    chime.push(command.constructor.name);
    if (command.constructor.name === 'CreateMeetingCommand') { const MeetingId = `meeting-${++opened}`; onOpen?.(MeetingId); return { Meeting: { MeetingId, MeetingArn: `arn:${MeetingId}` } }; }
    if (command.constructor.name === 'DeleteMeetingCommand') closed.add(command.input.MeetingId);
    if (command.constructor.name === 'CreateAttendeeCommand' && closed.has(command.input.MeetingId)) throw Object.assign(new Error('Resource not found'), { name: 'NotFoundException' });
    return { Attendee: { AttendeeId: 'attendee-1' } };
  });
  mock.method(aws, 'getRegionalClient', () => ({ send: async ({ constructor: { name }, input }) => {
    if (input.TableName === process.env.TABLE_SESSIONS) {
      if (name === 'GetCommand') return { Item: sessions.get(input.Key.appointmentId) };
      if (name === 'DeleteCommand') {
        beforeDelete?.();
        if (!holds(sessions.get(input.Key.appointmentId) ?? {}, input.ConditionExpression, {}, input.ExpressionAttributeValues)) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
        sessions.delete(input.Key.appointmentId); return {};
      }
      const row = sessions.get(input.Item.appointmentId), expected = input.ExpressionAttributeValues?.[':expected'];
      assert.equal(input.ConditionExpression, expected ? 'meeting.MeetingId = :expected' : 'attribute_not_exists(meeting.MeetingId)', 'a meeting is never replaced blindly');
      if (expected ? row?.meeting?.MeetingId !== expected : row) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      sessions.set(input.Item.appointmentId, input.Item); return {};
    }
    assert.equal(input.TableName, process.env.TABLE_APPOINTMENTS);
    if (name === 'GetCommand') return { Item: structuredClone(apt) };
    assert.equal(name, 'UpdateCommand');
    beforeUpdate?.();
    if (!holds(apt, input.ConditionExpression, input.ExpressionAttributeNames, input.ExpressionAttributeValues)) {
      throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
    }
    if (input.UpdateExpression.includes('#res.') && !apt.resource) throw Object.assign(new Error('invalid document path'), { name: 'ValidationException' });
    updates.push(input);
    if (/patientArrived = :arrived/.test(input.UpdateExpression)) apt.patientArrived = input.ExpressionAttributeValues[':arrived'];
    if (/patientArrivedAt = if_not_exists\(patientArrivedAt, :arrivedAt\)/.test(input.UpdateExpression)) apt.patientArrivedAt ??= input.ExpressionAttributeValues[':arrivedAt'];
    else if (/patientArrivedAt = /.test(input.UpdateExpression)) apt.patientArrivedAt = input.ExpressionAttributeValues[':arrivedAt'];
    if (input.ExpressionAttributeValues[':completed']) { apt.status = 'COMPLETED'; if (apt.resource) apt.resource.status = 'fulfilled'; }
    else if (input.UpdateExpression.includes('#res.')) apt.resource.status = 'arrived';
    return {};
  } }));
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { const id = req.get('x-test-user'); req.user = { id, sub: id, region: 'US', isDoctor: id === DOCTOR || id === req.get('x-test-doctor') }; next(); });
  app.post('/video/session', validate({ body: VideoSessionBody }), createOrJoinSession);
  app.delete('/video/session', endSession);
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
});
afterEach(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); mock.restoreAll(); });
const join = async (user, extra = {}) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/video/session`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user-region': 'US', 'x-test-user': user }, body: JSON.stringify({ appointmentId: 'apt-1', ...extra }) });
  return { status: response.status, body: await response.json() };
};

test('the patient joining inside the window is checked in: 59 minutes before until 29 minutes after the start', async () => {
  for (const minutes of [59, 5, 0, -9, -29]) {
    apt = visit(minutes); updates = [];
    const { status, body } = await join(PATIENT);
    assert.equal(status, 200, `${minutes}: ${JSON.stringify(body)}`); assert.equal(body.Attendee.AttendeeId, 'attendee-1');
    assert.equal(apt.patientArrived, true, `${minutes}`); assert.equal(apt.resource.status, 'arrived');
  }
});

test('the doctor joining never records an arrival, whenever it happens and whatever the body says', async () => {
  for (const [minutes, extra] of [[30, {}], [-5, {}], [-25, { status: 'IN_PROGRESS' }], [3 * 24 * 60, {}]]) {
    apt = visit(minutes, extra);
    assert.equal((await join(DOCTOR, { patientArrived: true })).status, 200);
    assert.equal(apt.patientArrived, undefined); assert.equal(apt.resource.status, 'booked'); assert.equal(updates.length, 0);
  }
});

test('the patient outside the window gets the booking answer: no arrival, no meeting', async () => {
  for (const [minutes, code] of [[61, 'CHECK_IN_TOO_EARLY'], [3 * 24 * 60, 'CHECK_IN_TOO_EARLY'], [-31, 'CHECK_IN_CLOSED'], [NaN, 'CHECK_IN_TOO_EARLY']]) {
    apt = visit(0, { timeSlot: Number.isNaN(minutes) ? 'not a date' : fromNow(minutes) });
    const { status, body } = await join(PATIENT);
    assert.equal(status, 409, code); assert.equal(body.code, code); assert.ok(body.message);
    assert.equal(apt.patientArrived, undefined);
  }
  for (const status of ['CANCELLED', 'CANCELLED_NO_SHOW', 'REFUNDED', 'COMPLETED']) {
    apt = visit(0, { status });
    assert.deepEqual([(await join(PATIENT)).body.code, apt.patientArrived], ['CHECK_IN_NOT_ELIGIBLE', undefined], status);
  }
  assert.deepEqual(chime, []); assert.equal(updates.length, 0);
});

test('a patient already checked in, or whose visit is in progress, can always rejoin', async () => {
  apt = visit(-90, { patientArrived: true });
  assert.equal((await join(PATIENT)).status, 200); assert.equal(updates.length, 0, 'nothing to record again');
  apt = visit(-90, { status: 'IN_PROGRESS', patientArrived: true });
  assert.equal((await join(PATIENT)).status, 200);
  apt = visit(-90, { status: 'IN_PROGRESS' });
  assert.equal((await join(PATIENT)).status, 200); assert.equal(apt.patientArrived, true, 'in progress has no time window');
});

test('the arrival is pinned to what was read: a cancellation landing meanwhile wins and nothing is joined', async () => {
  apt = visit(0); beforeUpdate = () => { apt.status = 'CANCELLED'; };
  assert.deepEqual([(await join(PATIENT)).status, apt.patientArrived], [409, undefined]);
  apt = visit(0); beforeUpdate = () => { apt.cancellationClaim = 'claim-1'; };
  assert.deepEqual([(await join(PATIENT)).status, apt.patientArrived], [409, undefined]);
  assert.deepEqual(chime, []);
});

test('the time of the first arrival is stored with it, and a rejoin or a parallel join never moves it', async () => {
  apt = visit(-15);
  const before = new Date().toISOString();
  assert.equal((await join(PATIENT)).status, 200);
  const first = apt.patientArrivedAt;
  assert.equal(new Date(first).toISOString(), first, 'an ISO time'); assert.ok(first >= before && first <= new Date().toISOString());
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await join(PATIENT)).status, 200); assert.equal(apt.patientArrivedAt, first, 'rejoin');
  // Another join recorded the arrival after this one had read the appointment.
  const earlier = fromNow(-12);
  apt = visit(-15); beforeUpdate = () => { apt.patientArrived = true; apt.patientArrivedAt = earlier; };
  assert.equal((await join(PATIENT)).status, 200); assert.equal(apt.patientArrivedAt, earlier, 'parallel join');
  beforeUpdate = undefined; apt = visit(-15);
  assert.equal((await join(DOCTOR)).status, 200); assert.equal(apt.patientArrivedAt, undefined, 'a doctor joining stores no time');
});

test('a legacy appointment without a FHIR copy is still checked in; a stranger is refused', async () => {
  apt = visit(0, { resource: undefined });
  assert.equal((await join(PATIENT)).status, 200); assert.equal(apt.patientArrived, true);
  apt = visit(0); assert.equal((await join(STRANGER)).status, 403); assert.equal(apt.patientArrived, undefined);
});

test('an abandoned cancellation claim stops blocking the visit once it has expired, as in booking', async () => {
  const claimed = seconds => visit(0, { cancellationClaim: 'claim-1', cancellationClaimedAt: new Date(Date.now() - seconds * 1000).toISOString() });
  const ttl = Number(process.env.CANCELLATION_CLAIM_TTL_SECONDS);
  apt = claimed(ttl - 60); assert.equal((await join(PATIENT)).status, 409, 'still running');
  apt = claimed(ttl + 60); assert.equal((await join(PATIENT)).status, 200, 'its request died'); assert.equal(apt.patientArrived, true);
});

test('both people join one meeting, and a meeting the video service has closed is replaced for both', async () => {
  apt = visit(-5);
  const meetingOf = async user => { const { status, body } = await join(user); assert.equal(status, 200, JSON.stringify(body)); return body.Meeting.MeetingId; };
  assert.deepEqual([await meetingOf(PATIENT), await meetingOf(DOCTOR)], ['meeting-1', 'meeting-1']);
  closed.add('meeting-1');
  assert.deepEqual([await meetingOf(DOCTOR), await meetingOf(PATIENT)], ['meeting-2', 'meeting-2']);
  assert.equal(sessions.get('apt-1').meeting.MeetingId, 'meeting-2');
});

test('when the other person opened a meeting at the same moment, that one is used and the spare one is closed', async () => {
  for (const before of [undefined, 'meeting-0']) {
    apt = visit(-5); opened = 0; closed = new Set(before ? [before] : []);
    sessions = new Map(before ? [['apt-1', { appointmentId: 'apt-1', meeting: { MeetingId: before } }]] : []);
    onOpen = () => { sessions.set('apt-1', { appointmentId: 'apt-1', meeting: { MeetingId: 'theirs' } }); };
    const { status, body } = await join(PATIENT);
    assert.deepEqual([status, body.Meeting?.MeetingId, sessions.get('apt-1').meeting.MeetingId], [200, 'theirs', 'theirs']);
    assert.ok(closed.has('meeting-1'), 'nobody is left in a room of their own');
  }
});

test('another failure of the video service opens no second meeting', async () => {
  apt = visit(-5); assert.equal((await join(DOCTOR)).status, 200); chime = [];
  mock.method(ChimeSDKMeetingsClient.prototype, 'send', async command => { chime.push(command.constructor.name); throw Object.assign(new Error('down'), { name: 'ServiceUnavailableException' }); });
  assert.equal((await join(PATIENT)).status, 500); assert.deepEqual(chime, ['CreateAttendeeCommand']);
});

const end = async (user = DOCTOR, headers = {}) => {
  sessions.set('apt-1', { appointmentId: 'apt-1', meeting: { MeetingId: 'meeting-1' } }); chime = []; updates = []; reported = [];
  return endAgain(user, headers);
};
const endAgain = async (user = DOCTOR, headers = {}) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/video/session?appointmentId=apt-1`, { method: 'DELETE', headers: { 'x-user-region': 'US', 'x-test-user': user, ...headers } });
  await new Promise(resolve => setTimeout(resolve, 10)); // the reports are sent without waiting for them
  return response.status;
};
const REPORTED = [['appointments_stream', 'COMPLETED'], [bus.EventType.APPOINTMENT_COMPLETED, 'COMPLETED']];

test('the doctor ending the call completes a confirmed visit or one in progress after its start', async () => {
  for (const [minutes, extra] of [[-20, {}], [-20, { status: 'IN_PROGRESS' }], [-20, { resource: undefined }]]) {
    apt = visit(minutes, extra);
    assert.equal(await end(), 200); assert.equal(apt.status, 'COMPLETED');
    if (apt.resource) assert.equal(apt.resource.status, 'fulfilled');
    assert.deepEqual([chime, sessions.size, reported.sort()], [['DeleteMeetingCommand'], 0, [...REPORTED].sort()]);
  }
});

test('hanging up keeps the meeting the patient has opened meanwhile, and a second hang-up is harmless', async () => {
  apt = visit(10);
  beforeDelete = () => { sessions.set('apt-1', { appointmentId: 'apt-1', meeting: { MeetingId: 'newer' } }); };
  assert.equal(await end(), 200); assert.equal(sessions.get('apt-1')?.meeting.MeetingId, 'newer');
  beforeDelete = () => { sessions.clear(); };
  assert.equal(await end(), 200); assert.equal(sessions.size, 0);
});

test('ending the call of a cancelled, missed, refunded or completed visit changes and reports nothing', async () => {
  for (const status of ['CANCELLED', 'CANCELLED_NO_SHOW', 'REFUNDED', 'COMPLETED']) {
    apt = visit(-20, { status });
    assert.equal(await end(), 200, status);
    assert.deepEqual([apt.status, apt.resource.status, chime, sessions.size, reported], [status, 'booked', ['DeleteMeetingCommand'], 0, []], status);
  }
  // Cancelled between the read and the write, or being cancelled right now.
  apt = visit(-20); beforeUpdate = () => { apt.status = 'CANCELLED'; };
  assert.deepEqual([await end(), apt.status, sessions.size, reported], [200, 'CANCELLED', 0, []]);
  apt = visit(-20); beforeUpdate = () => { apt.cancellationClaim = 'claim-1'; apt.cancellationClaimedAt = new Date().toISOString(); };
  assert.deepEqual([await end(), apt.status, sessions.size, reported], [200, 'CONFIRMED', 0, []]);
});

test('a visit whose call ends before its start stays as it is, as in booking', async () => {
  for (const timeSlot of [fromNow(10), 'not a date', undefined]) {
    apt = visit(0, { timeSlot });
    assert.deepEqual([await end(), apt.status, sessions.size, reported], [200, 'CONFIRMED', 0, []], timeSlot);
  }
  apt = { ...visit(0, { timeSlot: fromNow(10) }), status: 'IN_PROGRESS' };
  assert.deepEqual([await end(), apt.status, reported], [200, 'IN_PROGRESS', []]);
  // The doctor started a visit that is due elsewhere after this request had read it.
  apt = visit(-10); beforeUpdate = () => { apt.status = 'IN_PROGRESS'; };
  assert.deepEqual([await end(), apt.status], [200, 'COMPLETED']);
});

test('a database error is not a completed visit, and ending again finishes it', async () => {
  apt = visit(-20); beforeUpdate = () => { throw Object.assign(new Error('test: throttled'), { name: 'ProvisionedThroughputExceededException' }); };
  assert.deepEqual([await end(), apt.status, sessions.size, reported], [500, 'CONFIRMED', 1, []]);
  beforeUpdate = undefined;
  assert.deepEqual([await endAgain(), apt.status, sessions.size, reported.length], [200, 'COMPLETED', 0, 2]);
});

test('only the doctor of the visit ends it, not a patient who is a doctor elsewhere', async () => {
  for (const [user, headers] of [[PATIENT, {}], [PATIENT, { 'x-test-doctor': PATIENT }], [STRANGER, { 'x-test-doctor': STRANGER }]]) {
    apt = visit(-20);
    assert.deepEqual([await end(user, headers), apt.status, chime, sessions.size, reported], [403, 'CONFIRMED', [], 1, []]);
  }
});
