import { requestJurisdiction } from '../../../../shared/region-context';
import { Request, Response } from "express";
import { PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

// 🟢 ARCHITECTURE FIX: Import Shared Factories (Prevents Socket Exhaustion)
import { getRegionalClient, getRegionalS3Client } from '../../../../shared/aws-config';
import { writeAuditLog } from '../../../../shared/audit';
import { safeError } from '../../../../shared/logger';
import { validateUSCore } from '../../../../shared/us-core-profiles';
import { TABLE_NAMES, setting, getEhrUploadSettings } from '../../../../shared/settings';
import { requirePatientClinicalAccess } from '../../../../shared/patient-access-http';
import { acceptsPatientFiles } from '../../../../shared/patient-access';
import { ACCOUNT_CLOSING } from '../../../../shared/erasure';

const TABLE_EHR = TABLE_NAMES.ehr;

// 🟢 COMPILER FIX: Safely extract region string
const extractRegion = (req: Request): string => requestJurisdiction(req);

// Helper: Resolve Bucket Name based on Region
const getBucketName = (region: string) => {
    return region.toUpperCase().includes('EU') 
        ? (setting("EHR_BUCKET_EU"))
        : (setting("EHR_BUCKET_US"));
};

/** The random id at the start of an object name; keys of older uploads go on with the file name, which is left out. */
const viewedObjectId = (s3Key: string) => /\/([0-9a-f-]{36})(?:-|$)/i.exec(s3Key)?.[1] ?? 'unnamed';

export const getUploadUrl = async (req: Request, res: Response) => {
    const { fileName, fileType, fileSize, patientId } = req.body;
    const authUser = (req as any).user;
    
    // 🟢 GDPR/INFRA FIX: Use Shared Cached Client
    const userRegion = extractRegion(req);
    const s3Client = getRegionalS3Client(userRegion);
    const bucketName = getBucketName(userRegion);

    if (!fileName || !patientId || typeof fileName !== 'string') return res.status(400).json({ error: "Missing fields" });

    // T8-50: only allowlisted content types; the signed URL binds the type, and the size when the client states it
    // (the hub sends fileSize from the Phase 7 release on; until then a missing size is accepted for compatibility).
    const limits = getEhrUploadSettings();
    const contentType = typeof fileType === 'string' ? fileType.trim().toLowerCase() : '';
    if (!limits.contentTypes.has(contentType)) {
        return res.status(415).json({ error: "This file type cannot be uploaded", allowed: [...limits.contentTypes] });
    }
    if (fileSize !== undefined && (!Number.isInteger(fileSize) || fileSize <= 0 || fileSize > limits.maxBytes)) {
        return res.status(413).json({ error: "The file is empty or too large", maxBytes: limits.maxBytes });
    }

    // The patient, or an approved clinician with a care link (T8-45): the group test here never matched (groups are
    // not on req.user), so clinicians were refused and nothing else was checked.
    if (!await requirePatientClinicalAccess(req as any, res, patientId)) return;

    const objectId = uuidv4();
    // T8-77: nothing from the file name: it can name a diagnosis, and keys show up in logs, links and listings.
    const s3Key = `${patientId}/${objectId}`;

    try {
        if (!await acceptsPatientFiles(userRegion, patientId)) return res.status(403).json(ACCOUNT_CLOSING);
        const command = new PutObjectCommand({
            Bucket: bucketName,
            Key: s3Key,
            ContentType: contentType,
            ...(fileSize !== undefined ? { ContentLength: fileSize } : {}),
        });
        // Signing content-type (and content-length when given) makes S3 refuse an upload that differs from them.
        const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 300,
            signableHeaders: new Set(fileSize !== undefined ? ['content-type', 'content-length'] : ['content-type']) });

        // Phase 4 review #11 and review 2 #7: a file name can carry PHI (e.g. a diagnosis), so the audit names the
        // object by its random id and the file type only.
        await writeAuditLog(authUser.sub, patientId, "REQUEST_UPLOAD_URL", `Object: ${objectId} (${contentType})`, { region: userRegion, ipAddress: req.ip });
        res.json({ uploadUrl, s3Key });
    } catch (error: any) {
        safeError("EHR signed URL failed", error);
        res.status(500).json({ error: "Could not prepare the file link" });
    }
};

export const getViewUrl = async (req: Request, res: Response) => {
    const { s3Key } = req.body;
    const authUser = (req as any).user;
    
    // 🟢 GDPR/INFRA FIX: Use Shared Cached Client
    const userRegion = extractRegion(req);
    const s3Client = getRegionalS3Client(userRegion);
    const bucketName = getBucketName(userRegion);

    if (!s3Key) return res.status(400).json({ error: "s3Key required" });

    // 🟢 HIPAA SECURITY FIX: IDOR Prevention
    const targetPatientId = s3Key.split('/')[0];
    if (!await requirePatientClinicalAccess(req as any, res, targetPatientId, true)) return;

    try {
        const command = new GetObjectCommand({
            Bucket: bucketName,
            Key: s3Key
        });
        const viewUrl = await getSignedUrl(s3Client, command, { expiresIn: 900 });

        await writeAuditLog(authUser.sub, targetPatientId, "GET_VIEW_URL", `Object: ${viewedObjectId(s3Key)}`, { region: userRegion, ipAddress: req.ip });
        res.json({ viewUrl });
    } catch (error: any) {
        safeError("EHR signed URL failed", error);
        res.status(500).json({ error: "Could not prepare the file link" });
    }
};

export const handleEhrAction = async (req: Request, res: Response) => {
    const { action, patientId } = req.body;
    const authUser = (req as any).user;
    
    // 🟢 INFRA FIX: Use Shared Cached Factories
    const userRegion = extractRegion(req);
    const regionalDb = getRegionalClient(userRegion);
    const s3Client = getRegionalS3Client(userRegion);
    const bucketName = getBucketName(userRegion);

    // The view link names its patient in the file key; getViewUrl applies the shared rule to that patient.
    if (action === "get_view_url") return getViewUrl(req, res);
    if (!patientId) return res.status(400).json({ error: "patientId is required" });
    // Patient-scoped: the patient, or an approved clinician with a care link (T8-45). Before, any account with a
    // doctors-table row (approved or not, any patient) passed.
    if (!await requirePatientClinicalAccess(req as any, res, patientId, action === "list_records")) return;

    try {
        switch (action) {
            case "list_records":{
                const listCmd = new QueryCommand({
                    TableName: TABLE_EHR,
                    KeyConditionExpression: "patientId = :pid",
                    FilterExpression: "isDeleted <> :true", // 🟢 GDPR: Hide deleted records
                    ExpressionAttributeValues: { ":pid": patientId, ":true": true }
                });
                
                const result = await regionalDb.send(listCmd);
                const items = result.Items || [];

                const processedItems = await Promise.all(items.map(async (item: any) => {
                    if (item.type === 'NOTE' || !item.s3Key) return item;
                    try {
                        const s3Url = await getSignedUrl(s3Client, new GetObjectCommand({
                            Bucket: bucketName, Key: item.s3Key
                        }), { expiresIn: 900 });
                        return { ...item, s3Url };
                    } catch (e) { return { ...item, error: "Link expired" }; }
                }));

                await writeAuditLog(authUser.sub, patientId, "ACCESS_LIST", `Viewed ${items.length} records`, { region: userRegion, ipAddress: req.ip });
                return res.json(processedItems);
}

            case "add_clinical_note":{
                // A clinical impression is a clinician's statement: patients may upload files, not author notes.
                if (authUser.isDoctor !== true) return res.status(403).json({ error: "Only clinicians can add clinical notes" });
                const { note, fileName, icd10Code, icd10Display } = req.body;
                // The hub sends the note title as fileName.
                const title = req.body.title || fileName;
                const noteId = uuidv4();

                const fhirImpression: any = {
                    resourceType: "ClinicalImpression",
                    id: noteId,
                    status: "completed",
                    code: {
                        coding: [{ system: "http://loinc.org", code: "11450-4", display: "Problem list - Reported" }],
                        text: title || "General Clinical Note"
                    },
                    subject: { reference: `Patient/${patientId}` },
                    assessor: { reference: `Practitioner/${authUser.sub}` },
                    date: new Date().toISOString(),
                    summary: note,
                    meta: {
                        versionId: "1", lastUpdated: new Date().toISOString(),
                        security: [{ system: "http://terminology.hl7.org/CodeSystem/v3-Confidentiality", code: "R", display: "restricted" }]
                    }
                };

                // ICD-10 Diagnosis Code support
                if (icd10Code) {
                    fhirImpression.finding = [{
                        itemCodeableConcept: {
                            coding: [{ system: "http://hl7.org/fhir/sid/icd-10-cm", code: icd10Code, display: icd10Display || icd10Code }],
                            text: icd10Display || icd10Code
                        }
                    }];
                }

                // ─── US Core validation before write ─────────────────────────
                const noteValidation = validateUSCore(fhirImpression);
                if (!noteValidation.valid) {
                    return res.status(422).json({
                        error: 'US Core ClinicalImpression validation failed',
                        profile: noteValidation.profile,
                        issues: noteValidation.errors,
                    });
                }

                await regionalDb.send(new PutCommand({
                    TableName: TABLE_EHR,
                    Item: {
                        patientId, recordId: noteId, type: 'NOTE', summary: note,
                        title: title || "Clinical Note", isLocked: true,
                        resource: fhirImpression, createdAt: new Date().toISOString()
                    }
                }));

                await writeAuditLog(authUser.sub, patientId, "CREATE_FHIR_RESOURCE", `Resource: ClinicalImpression/${noteId}`, { region: userRegion, ipAddress: req.ip });
                return res.json({ success: true, fhirId: noteId });
}

            case "save_record_metadata":{
                const { fileName: fName, s3Key, description } = req.body;
                // Browsers send no type for unknown extensions; US Core needs one, so the upload is recorded as binary.
                const fileType = req.body.fileType || "application/octet-stream";
                // A record may only point at this patient's own upload folder.
                if (typeof s3Key !== 'string' || !s3Key.startsWith(`${patientId}/`)) {
                    return res.status(400).json({ error: "File key does not belong to this patient" });
                }
                const recordId = uuidv4();
                
                // 🟢 FHIR R4: DocumentReference
                // US Core requires type and category: without them every upload failed validation (422), so no uploaded
                // file was ever recorded (found 2026-12-05 by the real-route test). Patient uploads are patient notes.
                const byClinician = authUser.isDoctor === true;
                const fhirDocument = {
                    resourceType: "DocumentReference",
                    id: recordId,
                    status: "current",
                    type: { coding: [byClinician
                        ? { system: "http://loinc.org", code: "34109-9", display: "Note" }
                        : { system: "http://loinc.org", code: "51855-5", display: "Patient Note" }] },
                    category: [{ coding: [{ system: "http://hl7.org/fhir/us/core/CodeSystem/us-core-documentreference-category", code: "clinical-note", display: "Clinical Note" }] }],
                    subject: { reference: `Patient/${patientId}` },
                    author: [{ reference: byClinician ? `Practitioner/${authUser.sub}` : `Patient/${patientId}` }],
                    description: description || fName,
                    content: [{
                        attachment: { contentType: fileType, url: s3Key, title: fName }
                    }],
                    date: new Date().toISOString()
                };

                // ─── US Core validation before write ─────────────────────────
                const docValidation = validateUSCore(fhirDocument);
                if (!docValidation.valid) {
                    return res.status(422).json({
                        error: 'US Core DocumentReference validation failed',
                        profile: docValidation.profile,
                        issues: docValidation.errors,
                    });
                }

                await regionalDb.send(new PutCommand({
                    TableName: TABLE_EHR,
                    Item: {
                        patientId, recordId, fileName: fName, fileType, s3Key,
                        description: description || "Medical Upload",
                        uploadedBy: authUser.sub,
                        resource: fhirDocument,
                        createdAt: new Date().toISOString()
                    }
                }));

                // Review 3 #2: like the upload-link audit above, the record is named by its id; a file name can carry PHI.
                // Review 4 F3: no type here either: this step's fileType is the client's free text, not the allowlisted one.
                await writeAuditLog(authUser.sub, patientId, "UPLOAD_FILE", `Record: ${recordId}`, { region: userRegion, ipAddress: req.ip });
                return res.json({ success: true, recordId });
}

            // 🟢 GDPR FIX: Right to Erasure (Soft Delete)
            // Allows patient to 'delete' view, but maintains HIPAA retention in backend
            case "delete_record":{
                const { recordIdToDelete } = req.body;
                if (!recordIdToDelete) return res.status(400).json({ error: "Missing recordId" });
                

                // The record must exist (no phantom rows) and not be removed already (the first remover stays recorded).
                // Locked clinical records cannot be removed by anyone: a correction is a new note, not a hidden one.
                // A patient may remove only a file they uploaded themselves (T8-45 reviews 3 and 4). Uploads saved
                // before uploadedBy existed cannot be removed by the patient (decision recorded in the T8-45 notes).
                const isClinician = authUser.isDoctor === true;
                const open = "attribute_exists(recordId) AND (attribute_not_exists(isDeleted) OR isDeleted <> :true) AND (attribute_not_exists(isLocked) OR isLocked <> :true)";
                try {
                    await regionalDb.send(new UpdateCommand({
                        TableName: TABLE_EHR,
                        Key: { patientId, recordId: recordIdToDelete },
                        UpdateExpression: "SET isDeleted = :true, deletedAt = :now, deletedBy = :who",
                        ConditionExpression: isClinician ? open : `${open} AND uploadedBy = :who`,
                        ExpressionAttributeValues: {
                            ":true": true,
                            ":now": new Date().toISOString(),
                            ":who": authUser.sub
                        }
                    }));
                } catch (error: any) {
                    if (error?.name !== "ConditionalCheckFailedException") throw error;
                    const current = (await regionalDb.send(new GetCommand({
                        TableName: TABLE_EHR, Key: { patientId, recordId: recordIdToDelete }, ConsistentRead: true,
                    }))).Item;
                    if (!current || current.isDeleted === true) return res.status(404).json({ error: "Record not found" });
                    if (current.isLocked === true) return res.status(403).json({ error: "Locked clinical records cannot be removed" });
                    return res.status(403).json({ error: "You can remove only files you uploaded" });
                }

                await writeAuditLog(authUser.sub, patientId, "DELETE_RECORD", `Soft deleted record ${recordIdToDelete}`, { region: userRegion, ipAddress: req.ip });
                return res.json({ success: true, message: "Record removed from view." });
}

            case "request_upload":
                return getUploadUrl(req, res);


            default:
                return res.status(400).json({ error: "Invalid Action" });
        }
    } catch (err: any) {
        safeError("EHR action failed", err);
        res.status(500).json({ error: "The health record action failed" });
    }
};
