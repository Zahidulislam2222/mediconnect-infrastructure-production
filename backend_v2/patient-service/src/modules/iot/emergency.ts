import { Request, Response } from "express";
import { getRegionalClient, getRegionalSNSClient } from '../../../../shared/aws-config';
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { PublishCommand } from "@aws-sdk/client-sns";
import { writeAuditLog } from "../../../../shared/audit";
import { safeError } from '../../../../shared/logger';
import { v4 as uuidv4 } from "uuid";
import { publishEvent, EventType } from '../../../../shared/event-bus';
import { setting } from '../../../../shared/settings';
import { requirePatientClinicalAccess } from '../../../../shared/patient-access-http';

/**
 * 🟢 SHARED LOGIC: handleEmergencyDetection
 * Used by BOTH the HTTP API and the MQTT IoT Bridge.
 */
export const handleEmergencyDetection = async (patientId: string, heartRate: number, type: string, region: string = "us-east-1") => {
    // 🚨 THRESHOLD: 150 BPM for Automated, 100 BPM for Manual/General
    const isCritical = heartRate > 150 || type === 'MANUAL_OVERRIDE';
    
    if (isCritical) {
        const appointmentId = uuidv4();
        const now = new Date().toISOString();
        const message = type === 'MANUAL_OVERRIDE'
            ? `⚠️ MANUAL PANIC: Patient ${patientId} pressed the button.`
            : `🚨 CRITICAL AUTO-ALERT: Patient ${patientId} Heart Rate at ${heartRate} BPM! (Threshold 150)`;

        const dynamicDb = getRegionalClient(region);

        // 🟢 ARCHITECTURE FIX: Read env vars inside the function so loadSecrets() has time to populate them
        const TABLE_APPOINTMENTS = setting("DYNAMO_TABLE_APPOINTMENTS");
        const targetTopic = region.toUpperCase() === 'EU' ? process.env.SNS_TOPIC_ARN_EU : process.env.SNS_TOPIC_ARN_US;

        // 1. Create Emergency Record in DynamoDB
        await dynamicDb.send(new PutCommand({
            TableName: TABLE_APPOINTMENTS,
            Item: {
                appointmentId,
                patientId,
                doctorId: "ON-CALL-ER-DOC",
                status: "URGENT",
                type: type.startsWith('EMERGENCY') ? type : `EMERGENCY_IOT`,
                startTime: now,
                notes: message,
                createdAt: now,
                // FHIR Standard Embedded
                resource: { resourceType: "Appointment", id: appointmentId, status: "proposed", description: message },
                region
            }
        }));

        // 2. Dispatch AWS SNS (SMS/Email)
        let sent = false;
        if (targetTopic) {
            try {
                await getRegionalSNSClient(region).send(new PublishCommand({
                    TopicArn: targetTopic,
                    Message: message,
                    Subject: `MEDICONNECT EMERGENCY [${region.toUpperCase()}]`
                }));
                sent = true;
            } catch (error) {
                safeError(`The alert for region ${region} was refused (${(error as Error)?.name}): the emergency is recorded, but nobody was told`);
            }
        } else {
            safeError(`No alert channel is configured for region ${region}: the emergency is recorded, but nobody was told`);
        }

        // 🟢 HIPAA FIX: Immutable Audit Log for Emergency dispatch
        await writeAuditLog("SYSTEM_IOT", patientId, sent ? "EMERGENCY_DISPATCH" : "EMERGENCY_NOT_DISPATCHED", message, { region, heartRate });

        // Event bus: vital alert (critical)
        publishEvent(EventType.VITAL_ALERT, { patientId, heartRate, type, appointmentId, severity: "CRITICAL" }, region).catch(() => {});

        // Only a sent message counts: the caller tells a person that help was informed.
        return { success: sent, appointmentId };
    }
    return { success: false, message: "Vitals within normal range." };
};

/**
 * Express Controller for manual triggers
 */
export const triggerEmergency = async (req: Request, res: Response) => {
    try {
        const { patientId, heartRate, type } = req.body;
        const user = (req as any).user;
        
        // One's own alert always goes out, also from a suspended or closed account: refusing a
        // real one is worse than the row it leaves, which an erasure that is already finished does not remove. For somebody else it takes the same as reading their record: an approved doctor who
        // treats them. The check here read a `role` the sign-in never sets, so it refused every doctor.
        if (patientId !== user.id && !await requirePatientClinicalAccess(req as any, res, patientId, false)) {
            if (typeof patientId === 'string') await writeAuditLog(user.id, patientId.slice(0, 128), "UNAUTHORIZED_EMERGENCY", "Unauthorized panic button trigger.", { region: user.region, ipAddress: req.ip });
            return;
        }

        const result = await handleEmergencyDetection(patientId, Number(heartRate), type || 'MANUAL_OVERRIDE', user.region);
        
        // Audit manual trigger
        await writeAuditLog(user.id, patientId, "MANUAL_EMERGENCY", "Panic button pressed", { region: user.region, ipAddress: req.ip });

        if (result.appointmentId && !result.success) {
            return res.status(503).json({ ...result, error: "ALERT_NOT_SENT", message: "The alert could not be sent. Call your local emergency number now." });
        }
        return res.status(result.success ? 201 : 200).json(result);

    } catch (error: any) {
        res.status(500).json({ error: "Dispatch Failed" });
    }
};