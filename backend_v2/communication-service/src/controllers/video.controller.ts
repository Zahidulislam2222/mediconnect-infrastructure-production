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
import { checkInRefusal, isAppointmentPatient } from '../../../shared/check-in';

const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

const TABLE_SESSIONS = setting("TABLE_SESSIONS");
const BASE_RECORDING_BUCKET = setting("RECORDING_BUCKET");

// 🟢 GDPR FIX: Extract region
export const extractRegion = (req: Request): string => requestJurisdiction(req);

/**
 * Records the patient's arrival and its time (the refund rule depends on it; the first arrival stands), pinned to the status the check-in window was judged for and never over a cancellation in
 * progress. Returns false when the appointment changed meanwhile. Rows from before the FHIR copy have no `resource` map.
 */
async function recordArrival(db: ReturnType<typeof getRegionalClient>, apt: Record<string, any>): Promise<boolean> {
    try {
        await db.send(new UpdateCommand({
            TableName: "mediconnect-appointments",
            Key: { appointmentId: apt.appointmentId },
            UpdateExpression: `SET patientArrived = :arrived, patientArrivedAt = if_not_exists(patientArrivedAt, :arrivedAt)${apt.resource ? ", #res.#s = :fhirArrived" : ""}`,
            // As in booking: a claim whose request died does not block the visit for ever.
            ConditionExpression: "#s = :status AND (attribute_not_exists(cancellationClaim) OR cancellationClaimedAt < :staleClaim)",
            ExpressionAttributeNames: { "#s": "status", ...(apt.resource ? { "#res": "resource" } : {}) },
            ExpressionAttributeValues: { ":arrived": true, ":arrivedAt": new Date().toISOString(), ":status": apt.status, ":staleClaim": new Date(Date.now() - getCancellationSettings().claimTtlSeconds * 1000).toISOString(), ...(apt.resource ? { ":fhirArrived": "arrived" } : {}) }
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
            TableName: "mediconnect-appointments",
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

        const dbRes = await regionalDb.send(new GetCommand({
            TableName: TABLE_SESSIONS, Key: { appointmentId }
        }));

        let meeting = dbRes.Item?.meeting;

        if (!meeting) {
            // 1. Create Meeting in correct Region
            const chimeRes = await chimeClient.send(new CreateMeetingCommand({
                ClientRequestToken: uuidv4(),
                MediaRegion: targetAwsRegion, // 🟢 Forces data to stay local
                ExternalMeetingId: appointmentId,
                MeetingFeatures: { Audio: { EchoReduction: "AVAILABLE" } }
            } as any));
            meeting = chimeRes.Meeting;

            let pipelineId = null;

    if (meeting?.MeetingArn && consentToRecord === true) {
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
            }

            await regionalDb.send(new PutCommand({
                TableName: TABLE_SESSIONS,
                Item: {
                    appointmentId, meeting, pipelineId, 
                    createdAt: new Date().toISOString(),
                    ttl: Math.floor(Date.now() / 1000) + 86400
                }
            }));
        }

        const attendeeRes = await chimeClient.send(new CreateAttendeeCommand({
            MeetingId: meeting.MeetingId, ExternalUserId: userId
        }));

        await writeAuditLog(userId, userId, "VIDEO_SESSION_JOINED", `Joined appointment ${appointmentId}`, { region, ipAddress: req.ip });

        res.json({ Meeting: meeting, Attendee: attendeeRes.Attendee });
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
            TableName: "mediconnect-appointments",
            Key: { appointmentId }
        }));

        if (!aptRes.Item || (aptRes.Item.patientId !== userId && aptRes.Item.doctorId !== userId)) {
            return res.status(403).json({ error: "Unauthorized to end this session." });
        }

        if (!isDoctor) {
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
            await regionalDb.send(new DeleteCommand({ TableName: TABLE_SESSIONS, Key: { appointmentId } }));
            
            await regionalDb.send(new UpdateCommand({
                TableName: "mediconnect-appointments", Key: { appointmentId },
                UpdateExpression: "SET #res.#stat = :s, #s = :legacyStatus",
                ExpressionAttributeNames: { "#res": "resource", "#stat": "status", "#s": "status" },
                ExpressionAttributeValues: { ":s": "fulfilled", ":legacyStatus": "COMPLETED" }
            }));

            await writeAuditLog(userId, userId, "VIDEO_SESSION_ENDED", `Meeting ${appointmentId} ended`, { region, ipAddress: req.ip });

            // BigQuery: stream COMPLETED status for analytics (fire-and-forget)
            pushAppointmentCompletedToBigQuery({
                appointmentId,
                doctorId: aptRes.Item.doctorId,
                patientId: aptRes.Item.patientId,
                specialization: aptRes.Item.specialization
            }, region).catch(e => safeError('[VIDEO] BigQuery appointment sync failed', { error: (e as Error).message }));

            // Event bus: appointment completed via video session end
            publishEvent(EventType.APPOINTMENT_COMPLETED, { appointmentId, userId, status: "COMPLETED" }, region).catch(() => {});
        }

        res.json({ success: true, message: "Meeting ended successfully" });
    } catch (error: any) {
        safeError("[VIDEO] Failed to end session", { error: error.message });
        res.status(500).json({ error: "Failed to end session" });
    }
});
