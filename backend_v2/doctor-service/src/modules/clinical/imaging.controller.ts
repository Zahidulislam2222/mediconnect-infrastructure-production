// doctor-service/src/modules/clinical/imaging.controller.ts
import { Request, Response } from 'express';
import FormData from 'form-data';
import { getRegionalClient } from '../../../../shared/aws-config';
import { PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { v4 as uuidv4 } from "uuid";
import { AUDIT_PERSISTENCE_REQUIRED, writeAuditLog } from '../../../../shared/audit';
import { TABLE_NAMES, setting } from '../../../../shared/settings';
import { requirePatientClinicalAccess } from '../../../../shared/patient-access-http';
import { isApprovedDoctor } from '../../../../shared/emergency-access';
import { isPatientRecordOpen } from '../../../../shared/patient-access';
import { safeError } from '../../../../shared/logger';

// 1. UPLOAD SCAN
export const uploadDicom = async (req: Request, res: Response) => {
    const user = (req as any).user;
    const file = (req as any).file; 
    
    if (!file) return res.status(400).json({ error: "No DICOM file provided" });

    const dicomServiceUrl = setting("DICOM_SERVICE_URL");

    try {
        const formData = new FormData();
        formData.append('dicom', file.buffer, file.originalname);

        const response = await fetch(dicomServiceUrl, {
            method: 'POST',
            headers: {
                'x-user-id': user.sub,
                'x-user-region': user.region,
                'x-user-role': user.isDoctor ? 'doctor' : 'patient',
            },
            body: formData as any
        });

        if (!response.ok) throw new Error("DICOM Engine Error");
        const data = await response.json() as any;

        const db = getRegionalClient(user.region);
        await db.send(new PutCommand({
            TableName: TABLE_NAMES.ehr,
            Item: {
                patientId: user.sub,
                recordId: uuidv4(),
                type: 'IMAGING_STUDY',
                resource: data.fhirResource,
                createdAt: new Date().toISOString()
            }
        }));

        await writeAuditLog(user.sub, user.sub, "UPLOAD_DICOM", `DICOM imaging study uploaded`, {
            region: user.region,
            ipAddress: (req as any).ip
        });

        res.status(200).json({ message: "Scan processed successfully", resource: data.fhirResource });
    } catch (err: any) {
        safeError("DICOM processing failed", err);
        res.status(500).json({ error: "Failed to process DICOM" });
    }
};

// 2. VIEW SCANS
export const getPatientScans = async (req: Request, res: Response) => {
    const { patientId } = req.params;
    const user = (req as any).user;
    // The emergency middleware only tags a break-glass override for audit; without one, the shared rule applies
    // (the patient, or an approved clinician with a care link). Before, any signed-in user could read any patient's
    // imaging studies (found 2026-12-05, T8-45 follow-up).
    const override = (req as any).emergencyOverride;
    // An override is honoured only while its holder is still an approved doctor (suspension ends break-glass at once).
    const breakGlass = override && await isApprovedDoctor(user.region, user.id).catch(() => false)
        && await isPatientRecordOpen(getRegionalClient(user.region) as any, patientId).catch(() => false);
    if (!breakGlass && !await requirePatientClinicalAccess(req as any, res, patientId)) return;
    res.set('Cache-Control', 'no-store');

    const db = getRegionalClient(user.region);
    
    const cmd = new QueryCommand({
        TableName: TABLE_NAMES.ehr,
        KeyConditionExpression: "patientId = :pid",
        // Removed records stay hidden here as in list_records (T8-45 review 5).
        FilterExpression: "#type = :type AND (attribute_not_exists(isDeleted) OR isDeleted <> :true)",
        ExpressionAttributeNames: { "#type": "type" },
        ExpressionAttributeValues: { ":pid": patientId, ":type": "IMAGING_STUDY", ":true": true }
    });

    try {
        const result = await db.send(cmd);

        await writeAuditLog(user.sub, patientId, breakGlass ? "READ_IMAGING_BREAK_GLASS" : "READ_IMAGING",
            breakGlass ? `Imaging studies read under emergency override ${override.overrideId}` : `Imaging studies viewed`, {
            region: user.region,
            ipAddress: (req as any).ip,
            // A break-glass read is served only once its audit record is stored (same rule as the normal access path).
            ...(breakGlass ? { overrideId: override.overrideId, requirePersistence: true } : {})
        });

        res.status(200).json(result.Items);
    } catch (err: any) {
        // A break-glass read whose audit record could not be stored is refused as retryable, like the normal access
        // path (T8-45 review 4).
        if (err?.message === AUDIT_PERSISTENCE_REQUIRED) {
            return res.status(503).json({ error: 'Access verification is temporarily unavailable' });
        }
        res.status(500).json({ error: "Failed to fetch scans" });
    }
};
