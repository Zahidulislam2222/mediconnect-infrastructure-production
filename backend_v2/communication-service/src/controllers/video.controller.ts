import { requestJurisdiction } from '../../../shared/region-context';
import { Request, Response, NextFunction } from "express";
import { ChimeSDKMeetingsClient, CreateMeetingCommand, CreateAttendeeCommand, DeleteMeetingCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { ChimeSDKMediaPipelinesClient, CreateMediaCapturePipelineCommand, DeleteMediaCapturePipelineCommand } from "@aws-sdk/client-chime-sdk-media-pipelines";
import { getRegionalClient } from '../../../shared/aws-config';
import { PutCommand, GetCommand, DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { v4 as uuidv4 } from "uuid";
import { writeAuditLog } from "../../../shared/audit";
import { safeError } from "../../../shared/logger";
import { publishEvent, EventType } from '../../../shared/event-bus';
import { loadAnalyticsRow } from '../../../shared/analytics-sink';
import { createHash, randomUUID } from "crypto";
import { getCancellationSettings, requiredEnv, setting } from '../../../shared/settings';
import { checkInRefusal, completableFrom, isAppointmentPatient } from '../../../shared/check-in';

const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

const TABLE_SESSIONS = setting("TABLE_SESSIONS");
const BASE_RECORDING_BUCKET = setting("RECORDING_BUCKET");
const appointmentsTable = () => setting("TABLE_APPOINTMENTS");
// As in booking: a cancellation in progress owns the appointment, but a claim whose request died does not block it for ever.
const CLAIM_FREE = "(attribute_not_exists(cancellationClaim) OR cancellationClaimedAt < :staleClaim)";
const staleClaimCutoff = () => new Date(Date.now() - getCancellationSettings().claimTtlSeconds * 1000).toISOString();

// 🟢 GDPR FIX: Extract region
export const extractRegion = (req: Request): string => requestJurisdiction(req);

/**
 * Records the patient's arrival and its time (the refund rule depends on it; the first arrival stands), pinned to the status the check-in window was judged for and never over a cancellation in
 * progress. Returns false when the appointment changed meanwhile. Rows from before the FHIR copy have no `resource` map.
 */
async function recordArrival(db: ReturnType<typeof getRegionalClient>, apt: Record<string, any>): Promise<boolean> {
    try {
        await db.send(new UpdateCommand({
            TableName: appointmentsTable(),
            Key: { appointmentId: apt.appointmentId },
            UpdateExpression: `SET patientArrived = :arrived, patientArrivedAt = if_not_exists(patientArrivedAt, :arrivedAt)${apt.resource ? ", #res.#s = :fhirArrived" : ""}`,
            ConditionExpression: `#s = :status AND ${CLAIM_FREE}`,
            ExpressionAttributeNames: { "#s": "status", ...(apt.resource ? { "#res": "resource" } : {}) },
            ExpressionAttributeValues: { ":arrived": true, ":arrivedAt": new Date().toISOString(), ":status": apt.status, ":staleClaim": staleClaimCutoff(), ...(apt.resource ? { ":fhirArrived": "arrived" } : {}) }
        }));
        return true;
    } catch (error: any) {
        if (error?.name === "ConditionalCheckFailedException") return false;
        throw error;
    }
}

/**
 * Completes the visit the call belonged to. COMPLETED opens billing codes and the doctor's payout, so only a visit that is
 * confirmed or in progress and has started gets it. False: it was cancelled, missed, refunded, not started yet or
 * already completed, and stays as it is. Any other database error is thrown.
 */
async function completeVisit(db: ReturnType<typeof getRegionalClient>, apt: Record<string, any>): Promise<boolean> {
    const from = completableFrom(apt);
    if (!from.length) return false; // before its start no status allows it
    try {
        await db.send(new UpdateCommand({
            TableName: appointmentsTable(), Key: { appointmentId: apt.appointmentId },
            UpdateExpression: `SET #s = :completed, lastUpdated = :now${apt.resource ? ", #res.#s = :fulfilled" : ""}`,
            ConditionExpression: `(${from.map((_, i) => `#s = :from${i}`).join(" OR ")}) AND ${CLAIM_FREE}`,
            ExpressionAttributeNames: { "#s": "status", ...(apt.resource ? { "#res": "resource" } : {}) },
            ExpressionAttributeValues: { ":completed": "COMPLETED", ":now": new Date().toISOString(), ":staleClaim": staleClaimCutoff(),
                ...Object.fromEntries(from.map((status, i) => [`:from${i}`, status])), ...(apt.resource ? { ":fulfilled": "fulfilled" } : {}) }
        }));
        return true;
    } catch (error: any) {
        if (error?.name === "ConditionalCheckFailedException") return false;
        throw error;
    }
}

// POST /video/session - Create or Join a meeting
export const createOrJoinSession = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const regionalDb = getRegionalClient(region);
    
    // 🟢 GDPR/Schrems II FIX: Force Chime and Recordings into the correct legal zone
    const targetAwsRegion = region.toUpperCase() === 'EU' ? 'eu-central-1' : 'us-east-1';
    const targetBucket = region.toUpperCase() === 'EU' ? `${BASE_RECORDING_BUCKET}-eu` : BASE_RECORDING_BUCKET;

    const chimeClient = new ChimeSDKMeetingsClient({ region: targetAwsRegion });
    const pipelineClient = new ChimeSDKMediaPipelinesClient({ region: targetAwsRegion });

    const { appointmentId, consentToRecord } = req.body;
    const userId = (req as any).user?.sub; 

    if (!appointmentId || !userId) return res.status(400).json({ error: "Missing appointmentId or User ID" });

    try {
        const aptRes = await regionalDb.send(new GetCommand({
            TableName: appointmentsTable(),
            Key: { appointmentId }
        }));

        const apt = aptRes.Item;
        if (!apt || (apt.patientId !== userId && apt.doctorId !== userId)) {
            return res.status(403).json({ error: "Unauthorized: You are not a participant" });
        }

        // The patient joining is their check-in, under the booking service's rule; a doctor joining records nothing. It
        // comes before the meeting, so a patient is never in the room while the appointment still counts them as absent.
        if (isAppointmentPatient(apt, userId)) {
            const refusal = checkInRefusal(apt);
            if (refusal) return res.status(409).json({ ...refusal, error: refusal.message });
            if (apt.patientArrived !== true && !await recordArrival(regionalDb, apt)) {
                return res.status(409).json({ code: "CHECK_IN_CONFLICT", error: "This appointment has just changed. Refresh before joining." });
            }
        }

        const storedMeeting = async () => (await regionalDb.send(new GetCommand({
            TableName: TABLE_SESSIONS, Key: { appointmentId }, ConsistentRead: true
        }))).Item?.meeting;
        const addAttendee = async (meeting: any) => (await chimeClient.send(new CreateAttendeeCommand({
            MeetingId: meeting.MeetingId, ExternalUserId: userId
        }))).Attendee;

        /** Opens a meeting in place of the ended one, if any. When somebody else opened one meanwhile, theirs is used, so both people meet. */
        const openMeeting = async (ended?: string): Promise<any> => {
            const { Meeting: meeting } = await chimeClient.send(new CreateMeetingCommand({
                ClientRequestToken: uuidv4(),
                MediaRegion: targetAwsRegion, // 🟢 Forces data to stay local
                ExternalMeetingId: appointmentId,
                MeetingFeatures: { Audio: { EchoReduction: "AVAILABLE" } }
            } as any));
            const save = (expected: string | undefined, pipelineId: string | null) => regionalDb.send(new PutCommand({
                TableName: TABLE_SESSIONS,
                Item: { appointmentId, meeting, pipelineId, createdAt: new Date().toISOString(), ttl: Math.floor(Date.now() / 1000) + 86400 },
                ...(expected === undefined ? { ConditionExpression: "attribute_not_exists(meeting.MeetingId)" }
                    : { ConditionExpression: "meeting.MeetingId = :expected", ExpressionAttributeValues: { ":expected": expected } })
            }));
            try {
                await save(ended, null);
            } catch (error: any) {
                if (error?.name !== "ConditionalCheckFailedException") throw error;
                await chimeClient.send(new DeleteMeetingCommand({ MeetingId: meeting!.MeetingId })).catch((unused: any) => safeError("[VIDEO] An unused meeting was not closed", { error: unused?.message }));
                const theirs = await storedMeeting();
                if (!theirs) throw new Error("VIDEO_SESSION_CHANGED", { cause: error });
                return theirs;
            }

            if (meeting?.MeetingArn && consentToRecord === true) {
                let pipelineId: string | undefined;
                try {
                    const pipelineRes = await pipelineClient.send(new CreateMediaCapturePipelineCommand({
                        SourceType: "ChimeSdkMeeting",
                        SourceArn: meeting.MeetingArn,
                        SinkType: "S3Bucket",
                        SinkArn: `arn:aws:s3:::${targetBucket}/recordings/${appointmentId}`, // 🟢 Save to local EU/US bucket
                        ChimeSdkMeetingConfiguration: {
                            ArtifactsConfiguration: {
                                Audio: { MuxType: "AudioOnly" },
                                Video: { State: "Enabled", MuxType: "VideoOnly" },
                                Content: { State: "Enabled", MuxType: "ContentOnly" }
                            }
                        }
                    }));
                    pipelineId = pipelineRes.MediaCapturePipeline?.MediaPipelineId;
                    await writeAuditLog(userId, apt.patientId, "RECORDING_STARTED", "Patient consented to video recording", { region });
                } catch (recErr: any) {
                    safeError("[VIDEO] Failed to start recording", { error: recErr.message });
                }
                if (pipelineId) {
                    try {
                        await save(meeting.MeetingId, pipelineId);
                    } catch (error) {
                        // Without its number nobody could stop the recording.
                        await pipelineClient.send(new DeleteMediaCapturePipelineCommand({ MediaPipelineId: pipelineId }));
                        throw error;
                    }
                }
            }
            return meeting;
        };

        const existing = await storedMeeting();
        let meeting = existing ?? await openMeeting();
        let attendee;
        try {
            attendee = await addAttendee(meeting);
        } catch (error: any) {
            // The video service closes a meeting by itself once nobody has been in it for a while; the stored one is then of no use.
            if (error?.name !== "NotFoundException" || !existing) throw error;
            meeting = await openMeeting(existing.MeetingId);
            attendee = await addAttendee(meeting);
        }

        await writeAuditLog(userId, userId, "VIDEO_SESSION_JOINED", `Joined appointment ${appointmentId}`, { region, ipAddress: req.ip });

        res.json({ Meeting: meeting, Attendee: attendee });
    } catch (error: any) {
        safeError("[VIDEO] Video session error", { error: error.message });
        res.status(500).json({ error: "Video session failed" });
    }
});

// BigQuery: record appointment COMPLETED when the video session ends (free load job, owner plan M4).
async function pushAppointmentCompletedToBigQuery(aptData: { appointmentId: string; doctorId: string; patientId: string; specialization?: string }, region: string) {
    try {
        const safePatientId = createHash('sha256').update(aptData.patientId + requiredEnv('HIPAA_SALT')).digest('hex');
        await loadAnalyticsRow('appointments_stream', {
            appointment_id: aptData.appointmentId,
            doctor_id: aptData.doctorId,
            patient_id: safePatientId,
            timestamp: new Date().toISOString(),
            specialization: aptData.specialization || 'General',
            status: 'COMPLETED',
            notes: 'Video consultation completed',
            cost: 0
        }, region, { eventKey: randomUUID() });
    } catch (e: any) {
        safeError('[VIDEO] BigQuery appointment COMPLETED sync failed', { error: e.message });
    }
}

export const endSession = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const regionalDb = getRegionalClient(region);
    const targetAwsRegion = region.toUpperCase() === 'EU' ? 'eu-central-1' : 'us-east-1';

    const chimeClient = new ChimeSDKMeetingsClient({ region: targetAwsRegion });
    const pipelineClient = new ChimeSDKMediaPipelinesClient({ region: targetAwsRegion });

    const appointmentId = req.query.appointmentId as string;
    const userId = (req as any).user?.sub;
    const isDoctor = (req as any).user?.isDoctor; 

    try {

        const aptRes = await regionalDb.send(new GetCommand({
            TableName: appointmentsTable(),
            Key: { appointmentId }
        }));

        if (!aptRes.Item || (aptRes.Item.patientId !== userId && aptRes.Item.doctorId !== userId)) {
            return res.status(403).json({ error: "Unauthorized to end this session." });
        }

        if (!isDoctor || aptRes.Item.doctorId !== userId) {
            await writeAuditLog(userId, aptRes.Item.patientId, "ILLEGAL_MEETING_TERMINATION", "Patient attempted to destroy Chime meeting", { region, ipAddress: req.ip });
            return res.status(403).json({ error: "Only the presiding physician can end the consultation session." });
        }

        const dbRes = await regionalDb.send(new GetCommand({
            TableName: TABLE_SESSIONS, Key: { appointmentId }
        }));
        const session = dbRes.Item;

        if (session?.pipelineId) {
            try { await pipelineClient.send(new DeleteMediaCapturePipelineCommand({ MediaPipelineId: session.pipelineId })); } catch (error: any) { if (error.name !== 'NotFoundException') throw new Error('CONSULTATION_CLEANUP_INCOMPLETE', { cause: error }); }
        }

        if (session?.meeting?.MeetingId) {
            try { await chimeClient.send(new DeleteMeetingCommand({ MeetingId: session.meeting.MeetingId })); } catch (error: any) { if (error.name !== 'NotFoundException') throw new Error('CONSULTATION_CLEANUP_INCOMPLETE', { cause: error }); }
            // Before the session row goes: if this fails, the doctor can end the call again and nothing is lost.
            const completed = await completeVisit(regionalDb, aptRes.Item);
            if (completed) {
                // Analytics and the event, both without waiting for them.
                pushAppointmentCompletedToBigQuery({
                    appointmentId,
                    doctorId: aptRes.Item.doctorId,
                    patientId: aptRes.Item.patientId,
                    specialization: aptRes.Item.specialization
                }, region).catch(e => safeError('[VIDEO] BigQuery appointment sync failed', { error: (e as Error).message }));
                publishEvent(EventType.APPOINTMENT_COMPLETED, { appointmentId, userId, status: "COMPLETED" }, region).catch(() => {});
            }
            // The patient may have rejoined meanwhile: the row then names a newer meeting and has to stay.
            await regionalDb.send(new DeleteCommand({ TableName: TABLE_SESSIONS, Key: { appointmentId },
                ConditionExpression: "attribute_not_exists(appointmentId) OR meeting.MeetingId = :ended", ExpressionAttributeValues: { ":ended": session.meeting.MeetingId }
            })).catch((error: any) => { if (error?.name !== "ConditionalCheckFailedException") throw error; });
            await writeAuditLog(userId, userId, "VIDEO_SESSION_ENDED", `Meeting ${appointmentId} ended${completed ? "" : "; visit status left unchanged"}`, { region, ipAddress: req.ip });
        }

        res.json({ success: true, message: "Meeting ended successfully" });
    } catch (error: any) {
        safeError("[VIDEO] Failed to end session", { error: error.message });
        res.status(500).json({ error: "Failed to end session" });
    }
});
