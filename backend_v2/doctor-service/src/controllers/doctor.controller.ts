import { requestJurisdiction, resolveAuthRegion } from '../../../shared/region-context';
// C:\Dev\mediconnect-project\mediconnect-infrastructure-develop\backend_v2\doctor-service\src\controllers\doctor.controller.ts

import { NextFunction, Request, Response } from 'express';
import { GetObjectCommand, PutObjectCommand, PutObjectTaggingCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { CompareFacesCommand } from "@aws-sdk/client-rekognition";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { TextractClient, AnalyzeDocumentCommand } from "@aws-sdk/client-textract";
import { PublishCommand } from "@aws-sdk/client-sns";
import { google } from 'googleapis';
import { PutCommand, GetCommand, UpdateCommand, ScanCommand, QueryCommand, DeleteCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { getRegionalClient, getRegionalS3Client, getRegionalRekognitionClient, getRegionalSNSClient, getRegionalSESClient, getRegionalCognitoClient } from '../../../shared/aws-config';
import { encryptToken, decryptToken, encryptPHI, decryptPHI, isPhiCiphertext } from '../../../shared/kms-crypto';
import { writeAuditLog } from '../../../shared/audit';
import { PATIENT_ROWS_TABLES, allItems, rowPrimaryKey } from '../../../shared/patient-data-tables';
import jwt from 'jsonwebtoken';
import { GoogleAuth } from "google-auth-library";
import { loadAnalyticsRow, loadAnalyticsRows, AnalyticsRow } from '../../../shared/analytics-sink';
import { SendEmailCommand } from "@aws-sdk/client-ses";
import { AdminDeleteUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import { createHash, randomUUID } from 'crypto';
import { safeLog, safeError } from '../../../shared/logger';
import { ownAvatarKey, readableAvatar } from '../../../shared/avatar-key';
import { publishEvent, EventType } from '../../../shared/event-bus';
import { TABLE_NAMES, requiredEnv, requiredPositiveInteger, setting } from '../../../shared/settings';

// 🟢 FIX 1: Use Getter to prevent loading race condition
const CONFIG = {
    get DYNAMO_TABLE() { return setting("DYNAMO_TABLE"); },
};

// Helper to handle async errors
const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

export const extractRegion = (req: Request): string => requestJurisdiction(req);

async function signAvatarUrl(avatarKey: string | null, region: string, ownerId: string): Promise<string | null> {
    // Review 3 #3: only the row owner's own single-folder object is ever signed (see readableAvatar).
    const readable = readableAvatar('doctor', ownerId, avatarKey);
    if (readable.kind === 'none') return null;
    if (readable.kind === 'external') return readable.url;
    const finalKey = readable.key;

    try {
        const regionalS3 = getRegionalS3Client(region);
        const baseBucket = setting("BUCKET_NAME");
const isEU = region.toUpperCase() === 'EU';
const bucketName = (isEU && !baseBucket.endsWith('-eu')) ? `${baseBucket}-eu` : baseBucket;

        const command = new GetObjectCommand({ Bucket: bucketName, Key: finalKey });
        return await getSignedUrl(regionalS3, command, { expiresIn: 900 });
    } catch (e) {
        safeError(`[Avatar Sign Error]`, e);
        return null;
    }
}

// =============================================================================
// 1. PROFILE MANAGEMENT
// =============================================================================

export const createDoctor = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req) as string;
    const docClient = getRegionalClient(region);

    const authUser = (req as any).user;
    if (!authUser || !authUser.sub) {
        return res.status(401).json({ error: "Unauthorized: You must be logged in to create a profile." });
    }

    const finalId = authUser.sub;
    const { email, name, specialization, licenseNumber, role, consentDetails, schedule } = req.body;

    if (!email) return res.status(400).json({ error: 'Missing email' });

    if (!consentDetails || consentDetails.agreedToTerms !== true) {
        return res.status(400).json({ error: "Legal compliance failure: Explicit consent to Terms and Privacy Policy is required." });
    }

    const verifiedConsent = {
        ...consentDetails,
        backendVerifiedIp: req.ip,
        recordedAt: new Date().toISOString()
    };

    const fhirResource = {
        resourceType: "Practitioner",
        id: finalId,
        active: true,
        identifier: [
            { use: "usual", system: "urn:mediconnect:practitioner-id", value: finalId },
            ...(licenseNumber ? [{ use: "official", system: "urn:mediconnect:license", value: licenseNumber }] : []),
        ],
        name: [{ use: "official", text: name, family: name.split(' ').pop(), given: name.split(' ').slice(0, -1) }],
        telecom: [{ system: "email", value: email, use: "work" }],
        qualification: [{ code: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v2-0360", code: "MD", display: specialization || 'General Practice' }], text: specialization || 'General Practice' } }],
        meta: { lastUpdated: new Date().toISOString(), versionId: "1" }
    };

    const practitionerRole = {
        resourceType: "PractitionerRole",
        id: `role-${finalId}`,
        active: true,
        practitioner: { reference: `Practitioner/${finalId}` },
        code: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/practitioner-role", code: "doctor", display: "Doctor" }] }],
        specialty: [{ coding: [{ system: "http://snomed.info/sct", code: specialization || "394814009", display: specialization || "General practice" }] }],
        availableTime: schedule ? schedule.map((s: any) => ({
            daysOfWeek: [s.day?.toLowerCase()],
            availableStartTime: s.startTime,
            availableEndTime: s.endTime
        })) : [],
    };

    // 🟢 FIX #8: Encrypt PHI (doctor name) at rest with field encryption (shared/kms-crypto.ts, AES-256-GCM)
    let encryptedName: string;
    try {
        const encryptedPHI = await encryptPHI({ name }, region);
        encryptedName = encryptedPHI.name || name;
    } catch {
        return res.status(503).json({ code: 'PHI_ENCRYPTION_UNAVAILABLE', error: 'Protected data could not be saved. Please retry later.' });
    }

    // After encryption, update FHIR resource to use encrypted values (prevent PHI leak in stored resource)
    if (encryptedName !== name) {
        fhirResource.name = [{ use: "official", text: encryptedName, family: encryptedName, given: [encryptedName] }];
    }

    const item = {
        doctorId: finalId,
        email,
        name: encryptedName,
        specialization: specialization || 'General Practice',
        licenseNumber: licenseNumber || 'PENDING_VERIFICATION',
        verificationStatus: 'UNVERIFIED',
        isEmailVerified: true,
        isIdentityVerified: false,
        identityStatus: 'IDLE',
        isDiplomaAutoVerified: false,
        isOfficerApproved: false,
        role: role === 'provider' ? 'doctor' : 'doctor',
        createdAt: new Date().toISOString(),
        consultationFee: 50,
        resource: fhirResource,
        practitionerRole,
        consent: verifiedConsent
    };

    try {
        await docClient.send(new PutCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Item: item,
            ConditionExpression: "attribute_not_exists(doctorId)"
        }));
    } catch (e: any) {
        if (e.name === 'ConditionalCheckFailedException') return res.status(409).json({ error: 'Doctor already registered' });
        throw e;
    }

    await writeAuditLog(finalId, finalId, "CREATE_DOCTOR", "Doctor profile created and explicit GDPR/HIPAA consent captured", {
        region: extractRegion(req),
        ipAddress: req.ip,
        policyVersion: consentDetails.policyVersion || "v1.0"
    });

    logDoctorOnboarding(finalId, "SIGNUP", "UNVERIFIED", extractRegion(req)).catch((e: any) => safeError("Onboarding log failed", e));

    // 🟢 ADMIN ALERT FIX: Notify Admin immediately when a doctor registers
    try {
        const regionalSns = getRegionalSNSClient(extractRegion(req));
        const topicArn = extractRegion(req).toUpperCase() === 'EU' ? process.env.SNS_TOPIC_ARN_EU : process.env.SNS_TOPIC_ARN_US;

        await regionalSns.send(new PublishCommand({
            TopicArn: topicArn,
            Subject: "🩺 NEW DOCTOR REGISTRATION",
            Message: `A new doctor (${email}) has registered on the platform.\nName: ${name}\nSpecialization: ${specialization || 'N/A'}\n\nThey have consented to terms and are currently UNVERIFIED. Awaiting credential upload.`
        }));
    } catch (snsErr) {
        safeError("Failed to alert admin of new doctor", snsErr);
    }

    // Event bus: doctor registered
    publishEvent(EventType.DOCTOR_REGISTERED, { doctorId: finalId, email, specialization: specialization || 'General Practice' }, extractRegion(req)).catch(() => {});

    res.status(201).json({ message: "Doctor profile created", profile: item });
});

export const verifyDoctorIdentity = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req) as string;
    const authUser = (req as any).user;

    const { selfieImage, idImage, gender } = req.body;
    if (!authUser?.sub || !selfieImage) return res.status(400).json({ error: "Missing identity data" });

    const userId = authUser.sub;
    const docClient = getRegionalClient(region);

    const userCheck = await docClient.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: userId }
    }));

    if (isErasedRow(userCheck.Item)) {
        return res.status(401).json({ error: "Security Alert: Doctor account no longer exists." });
    }

    const idCardKey = `doctor/${userId}/id_card.jpg`;
    const regionalS3 = getRegionalS3Client(region);
    const regionalRek = getRegionalRekognitionClient(region);

    const baseBucket = setting("BUCKET_NAME");
const isEU = region.toUpperCase() === 'EU';
const bucketName = (isEU && !baseBucket.endsWith('-eu')) ? `${baseBucket}-eu` : baseBucket;

    if (idImage) {
        await regionalS3.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: idCardKey,
            Body: Buffer.from(idImage, 'base64'),
            ContentType: 'image/jpeg'
        }));
    }

    const compareCmd = new CompareFacesCommand({
        SourceImage: { S3Object: { Bucket: bucketName, Name: idCardKey } },
        TargetImage: { Bytes: Buffer.from(selfieImage, 'base64') },
        SimilarityThreshold: 80
    });

    let aiResponse;
    try {
        aiResponse = await regionalRek.send(compareCmd);
    } catch (error) {
        // T8-69: the comparison failed after this request replaced the ID card; if erasure ran meanwhile, that card is
        // the retained legal record and must get its retention tags back before the error propagates.
        // Phase 4 review #10: strongly consistent (an erasure that just started is seen), and a failure of this clean-up
        // is logged, never thrown in place of the comparison error.
        if (idImage) {
            try {
                // Review 2 #5: a failed re-read is logged below; it never tags a live doctor's current ID card.
                const latest = await docClient.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: userId }, ConsistentRead: true }));
                if (isErasedRow(latest.Item)) await applyErasureFileRules(regionalS3, bucketName, { idCardKey });
            } catch (cleanupError: any) {
                safeError("Erasure re-check after a failed face comparison failed", cleanupError);
            }
        }
        throw error;
    }
    if (!aiResponse.FaceMatches || aiResponse.FaceMatches.length === 0) {
        if (idImage) {
            // No write follows, so nothing refuses an erased doctor here: if erasure ran meanwhile, the upload replaced
            // the retained ID card, which must keep its retention tags.
            // Strongly consistent so an erasure that just started is seen; a failed read never turns the answer into a 500.
            try {
                const latest = await docClient.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: userId }, ConsistentRead: true }));
                if (isErasedRow(latest.Item)) await applyErasureFileRules(regionalS3, bucketName, { idCardKey });
            } catch (readError: any) {
                safeError("Erasure re-check after face mismatch failed", readError);
            }
        }
        return res.json({ verified: false, message: "Face does not match Medical ID card." });
    }

    const selfieKey = `doctor/${userId}/selfie_verified.jpg`;
    await regionalS3.send(new PutObjectCommand({
        Bucket: bucketName, Key: selfieKey,
        Body: Buffer.from(selfieImage, 'base64'), ContentType: 'image/jpeg'
    }));

    try {
        await docClient.send(new UpdateCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { doctorId: userId },
            // T8-60: the ID-check selfie is identity evidence, never a profile photo: kept under identitySelfieKey.
            UpdateExpression: "set identitySelfieKey = :a, isIdentityVerified = :v, identityStatus = :s, #g = :g, #res.#gen = :g",
            ConditionExpression: NOT_ERASED_CONDITION,
            ExpressionAttributeNames: { "#g": "gender", "#res": "resource", "#gen": "gender" },
            ExpressionAttributeValues: { ':a': selfieKey, ':v': true, ':s': "VERIFIED", ':g': gender, ':erasedStatus': ERASED_STATUS }
        }));
    } catch (error: any) {
        if (!isErasedOrMissing(error)) throw error;
        // Erased while this request ran: apply the erasure's file rules to what this request uploaded.
        await applyErasureFileRules(regionalS3, bucketName, { selfieKey, idCardKey: idImage ? idCardKey : undefined });
        return res.status(404).json({ error: 'Doctor not found' });
    }

    await writeAuditLog(userId, userId, "IDENTITY_VERIFIED", "Doctor AI facial biometric match successful", {
        region, ipAddress: req.ip
    });

    return res.json({ verified: true, message: "Doctor Identity Verified" });
});

/**
 * Fields any signed-in user may see about a doctor: the booking card (T8-53). One list for getDoctors and getDoctor.
 * T8-60 (owner decision 2026-12-06): no doctor photo is public; the card carries avatar null and clients show initials.
 * Rows verified before T8-60 hold the ID-check selfie in avatar, which this also keeps private.
 */
async function publicDoctorCard(doc: any, name: string, _region: string) {
    return {
        doctorId: doc.doctorId,
        name,
        specialization: doc.specialization,
        avatar: null,
        bio: doc.bio,
        consultationFee: doc.consultationFee,
        verificationStatus: doc.verificationStatus,
        schedule: doc.schedule,
    };
}

/** verificationStatus of an erased doctor (set by deleteDoctor; protocol constant of the doctors table). */
const ERASED_STATUS = 'DELETED';
// Shared with admin-service (utils/doctor_status.py, routers/closures.py): closure requested, account paused meanwhile.
const PENDING_CLOSURE_STATUS = 'PENDING_CLOSURE';
/** closureStatus set by admin-service approve_closure (protocol constant shared with routers/closures.py). */
const CLOSURE_APPROVED_STATUS = 'APPROVED_FOR_DELETION';
const SUSPENDED_STATUS = 'SUSPENDED';
/**
 * Condition for every doctor write except the erasure itself (T8-62): the row exists (no upsert of a phantom row) and
 * is not erased, so a token issued before erasure cannot write data back. "Erased" is the DELETED status OR the
 * erasure marker (erasureStartedAt, set by the first erasure write and never removed), so a row whose status was
 * changed afterwards still counts as erased (T8-62 review 1). Rows without a status are not erased.
 */
const NOT_ERASED_CONDITION = 'attribute_exists(doctorId) AND attribute_not_exists(erasureStartedAt) AND (attribute_not_exists(verificationStatus) OR verificationStatus <> :erasedStatus)';
/** The same rule for a row already read (early checks before uploads). */
const isErasedRow = (row: Record<string, any> | undefined) => !row || row.verificationStatus === ERASED_STATUS || row.erasureStartedAt !== undefined;
const isErasedOrMissing = (error: any) => error?.name === 'ConditionalCheckFailedException';
/**
 * Phase 4 review #6: a suspended doctor stays suspended until an admin reactivates them; an identity change, a diploma
 * upload or an officer approval cannot move them to another status. Used with ":suspendedStatus": SUSPENDED_STATUS.
 */
const NOT_SUSPENDED_CONDITION = '(attribute_not_exists(verificationStatus) OR verificationStatus <> :suspendedStatus)';
/** After a refused conditional write: was the row erased (404) or is the doctor suspended (409)? */
async function refusedStatusWrite(docClient: any, id: string): Promise<'erased' | 'suspended' | 'changed'> {
    const row = (await docClient.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: id }, ConsistentRead: true }))).Item;
    if (isErasedRow(row)) return 'erased';
    return row?.verificationStatus === SUSPENDED_STATUS ? 'suspended' : 'changed';
}
/** The only diploma key the hub writes: `doctor/<id>/diploma.<extension>` (Auth.tsx). */
export function isOwnDiplomaKey(doctorId: string, key: string): boolean {
    const prefix = `doctor/${doctorId}/diploma.`;
    return !!doctorId && key.startsWith(prefix) && /^[A-Za-z0-9]{1,8}$/.test(key.slice(prefix.length));
}

const SUSPENDED_ANSWER = { error: 'Your account is suspended; an administrator must review it first.' };
/** S3's answer for an object that does not exist (tagging a key never uploaded). */
const isMissingObject = (error: any) => error?.name === 'NoSuchKey' || error?.Code === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;
/**
 * A doctor's legal records (ID card, diploma) are retained after account deletion. Any key under the doctor's folder
 * that is, or names, one of them is a legal record (Phase 4 review #1).
 */
export function isLegalRecordKey(doctorId: string, key: string, known: string[] = []): boolean {
    const prefix = `doctor/${doctorId}/`;
    if (known.includes(key)) return true;
    if (!key.startsWith(prefix)) return false;
    const name = key.slice(prefix.length).toLowerCase();
    return name.startsWith('id_card') || name.includes('diploma');
}

// S3 lifecycle tags of an erased doctor's files (bucket rules key on them): the ID card and diploma are legal records
// kept 7 years; face photos are biometric and deleted.
const LEGAL_RETENTION_TAGS = { Tagging: { TagSet: [{ Key: "Status", Value: "Deleted" }, { Key: "RetentionPeriod", Value: "7Years" }] } };
const BIOMETRIC_TAGS = { Tagging: { TagSet: [{ Key: "DataType", Value: "Biometric" }] } };

/**
 * An identity check that ran while the doctor was erased (T8-62 review 2): the erasure's file sweep may already have
 * run, so redo its file rules for what this request uploaded. The selfie is tagged biometric and deleted; an ID card
 * this request uploaded replaced the retained legal record, so it gets the retention tags back (never deleted).
 * Failures are logged, never thrown: the caller's answer does not depend on them.
 */
const applyErasureFileRules = async (s3: any, bucket: string, uploaded: { selfieKey?: string; idCardKey?: string }) => {
    if (uploaded.idCardKey) {
        await s3.send(new PutObjectTaggingCommand({ Bucket: bucket, Key: uploaded.idCardKey, ...LEGAL_RETENTION_TAGS }))
            .catch((error: any) => safeError("ID card retention tagging after erasure failed", error));
    }
    if (uploaded.selfieKey) {
        const selfieKey = uploaded.selfieKey;
        // Tag first (the 1-day biometric rule then also catches a failed delete); delete even if tagging failed.
        await s3.send(new PutObjectTaggingCommand({ Bucket: bucket, Key: selfieKey, ...BIOMETRIC_TAGS }))
            .catch((error: any) => safeError("Selfie biometric tagging after erasure failed", error));
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: selfieKey }))
            .catch((error: any) => safeError("Selfie removal after erasure failed", error));
    }
};

/** Stored for the service itself, never returned, not even to the doctor (T8-53). */
// Phase 4 review #14: suspension/closure bookkeeping, the admin's id and the ID-check selfie key stay internal too.
const INTERNAL_DOCTOR_FIELDS = ['googleRefreshToken', 'erasureStartedAt', 'erasureIncompleteSteps', 'identitySelfieKey',
    'statusBeforeSuspension', 'statusBeforeClosure', 'suspendedBy',
    // Review 2 #4: every admin id the admin service records on the row.
    'reactivatedBy', 'closureApprovedBy', 'closureRejectedBy'] as const;

function withoutInternalFields<T extends Record<string, any> | undefined>(row: T): T {
    if (!row) return row;
    const copy: Record<string, any> = { ...row };
    for (const field of INTERNAL_DOCTOR_FIELDS) delete copy[field];
    return copy as T;
}

/** FHIR PractitionerRole built only from public card fields. */
function practitionerRoleOf(doctor: { doctorId: string; specialization?: string; schedule?: Record<string, any> }) {
    return {
        resourceType: "PractitionerRole",
        id: `role-${doctor.doctorId}`,
        active: true,
        practitioner: { reference: `Practitioner/${doctor.doctorId}` },
        code: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/practitioner-role", code: "doctor", display: "Doctor" }] }],
        specialty: [{ coding: [{ system: "http://snomed.info/sct", code: doctor.specialization || "394814009", display: doctor.specialization || "General practice" }] }],
        availableTime: availableTimeOf(doctor.schedule),
    };
}

const SCHEDULE_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * T8-61: the schedule is shown to every signed-in user (publicDoctorCard), so only the shape the hub saves is stored:
 * a plain object of English day names (any case, each at most once) to "HH:MM-HH:MM" (start before end) or "OFF",
 * and an optional IANA time zone. Returns why it is invalid, or undefined.
 */
function invalidScheduleReason(schedule: unknown, timezone: unknown): string | undefined {
    if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return 'schedule must be an object of days';
    const seen = new Set<string>();
    for (const [day, value] of Object.entries(schedule as Record<string, unknown>)) {
        const key = day.toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(FHIR_DAY_CODES, key)) return `unknown day: ${day.slice(0, 20)}`;
        if (seen.has(key)) return `day given twice: ${day}`;
        seen.add(key);
        if (value === 'OFF') continue;
        const parts = typeof value === 'string' ? value.split('-') : [];
        if (parts.length !== 2 || !SCHEDULE_TIME.test(parts[0]) || !SCHEDULE_TIME.test(parts[1]) || parts[0] >= parts[1]) {
            return `${day}: use HH:MM-HH:MM with the start before the end, or OFF`;
        }
    }
    if (timezone !== undefined) {
        if (typeof timezone !== 'string' || timezone.length > 64) return 'timezone must be an IANA name';
        try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch { return 'timezone must be an IANA name'; }
    }
    return undefined;
}
/** FHIR R4 days-of-week codes (protocol constant) for the day names the hub stores as schedule keys. */
const FHIR_DAY_CODES: Record<string, string> = {
    monday: 'mon', tuesday: 'tue', wednesday: 'wed', thursday: 'thu', friday: 'fri', saturday: 'sat', sunday: 'sun',
};

/** FHIR availableTime from a stored schedule. The hub saves each day as "HH:MM-HH:MM" or "OFF" (Settings.tsx); older
 * rows may hold { startTime, endTime }. OFF days, nulls, unknown day names, reversed ranges and anything malformed are
 * left out, never thrown on, because this runs on every public profile read (T8-53 reviews: a { Monday: null } schedule
 * must not turn the read into a 500; codes are FHIR mon..sun, times FHIR "HH:MM:SS"). */
function availableTimeOf(schedule: unknown) {
    if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return [];
    const slots: Array<{ daysOfWeek: string[]; availableStartTime: string; availableEndTime: string }> = [];
    for (const [day, value] of Object.entries(schedule as Record<string, unknown>)) {
        const code = Object.prototype.hasOwnProperty.call(FHIR_DAY_CODES, day.toLowerCase()) ? FHIR_DAY_CODES[day.toLowerCase()] : undefined;
        if (!code) continue;
        let parts: unknown[] = [];
        if (typeof value === 'string') parts = value.split('-');
        else if (value && typeof value === 'object') parts = [(value as { startTime?: unknown }).startTime, (value as { endTime?: unknown }).endTime];
        if (parts.length !== 2) continue;
        const [start, end] = parts;
        if (typeof start !== 'string' || typeof end !== 'string' || !SCHEDULE_TIME.test(start) || !SCHEDULE_TIME.test(end) || start >= end) continue;
        slots.push({ daysOfWeek: [code], availableStartTime: `${start}:00`, availableEndTime: `${end}:00` });
    }
    return slots;
}

/**
 * GET /doctors/:id and GET /register-doctor?id= (T8-53). The doctor reads their own profile without internal fields;
 * anyone else gets only the public booking card of an APPROVED doctor (others 404, as in the list and booking).
 * An erased doctor is 404 for everyone (T8-45 review 4).
 */
export const getDoctor = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req) as string;
    const docClient = getRegionalClient(region);
    const id = req.params.id || req.query.id;

    if (!id || typeof id !== 'string') return res.status(400).json({ error: 'Missing Doctor ID' });

    const result = await docClient.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id }
    }));

    const caller = (req as any).user?.sub;
    const isOwner = Boolean(caller) && caller === id;
    const doctor = result.Item;
    if (!doctor || isErasedRow(doctor) || (!isOwner && doctor.verificationStatus !== 'APPROVED')) {
        return res.status(404).json({ error: 'Doctor not found' });
    }

    // 🟢 FIX #8: Decrypt PHI (doctor name) before returning to client
    let name = doctor.name;
    try {
        const decrypted = await decryptPHI({ name: doctor.name }, region);
        if (decrypted.name) name = decrypted.name;
    } catch { return res.status(503).json({ code: 'PHI_DECRYPTION_UNAVAILABLE', error: 'Protected data is temporarily unavailable.' }); }

    let body: Record<string, any>;
    if (isOwner) {
        body = withoutInternalFields({ ...doctor, name, avatar: await signAvatarUrl(doctor.avatar, region, doctor.doctorId) });
        if (!body.practitionerRole && body.resource) body.practitionerRole = practitionerRoleOf(body as any);
    } else {
        const card = await publicDoctorCard(doctor, name, region);
        body = { ...card, practitionerRole: practitionerRoleOf(card) };
    }

    await writeAuditLog(caller || "SYSTEM", id, "READ_DOCTOR", isOwner ? "Own profile viewed" : "Public profile viewed", {
        region: region,
        ipAddress: req.ip
    });

    res.status(200).json(body);
});

export const updateDoctor = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req) as string;
    const docClient = getRegionalClient(region);
    const { id } = req.params;
    const updates = req.body;
    const authUser = (req as any).user;

    if (!id) return res.status(400).json({ error: 'Missing ID' });
    if (!authUser || authUser.sub !== id) return res.status(403).json({ error: "HIPAA Violation: Unauthorized." });

    if (updates.avatar && typeof updates.avatar === 'string') {
        // Phase 4 review 2 #1: the key must lie directly in the caller's own folder; "contains the caller's id" let
        // `doctor/<other>/id_card.jpg?x=<own id>` through, and the profile read then signed the other doctor's ID card.
        const decision = ownAvatarKey('doctor', id, updates.avatar);
        if (decision.kind === 'refused') {
            await writeAuditLog(authUser.sub, id, "SPOOF_ATTEMPT", "Attempted to link external S3 asset", { region: extractRegion(req), ipAddress: req.ip });
            return res.status(403).json({ error: "Security Violation: Cannot link to another user's avatar." });
        }
        if (decision.kind === 'not-a-key') delete updates.avatar;
        else updates.avatar = decision.key;
    }
    if (typeof updates.avatar === 'string') {
        // Phase 4 review #1: a profile photo can never name a legal record (ID card, diploma), which account deletion
        // must retain; naming one is refused instead of stored.
        if (isLegalRecordKey(id, updates.avatar)) {
            await writeAuditLog(authUser.sub, id, "SPOOF_ATTEMPT", "Attempted to use a legal record as the profile photo", { region: extractRegion(req), ipAddress: req.ip });
            return res.status(400).json({ error: "A profile photo cannot be an identity or credential document." });
        }
    }

    // Only a real change of name or specialization is a credential change. The settings page sends both with every
    // save, so an unchanged value must not suspend the doctor (a schedule save did, 2026-12-05: booking then 404).
    if (updates.name !== undefined || updates.specialization !== undefined) {
        const current = (await docClient.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: id }, ConsistentRead: true }))).Item;
        if (!current) return res.status(404).json({ error: "Doctor not found" });
        if (updates.specialization !== undefined && updates.specialization === current.specialization) delete updates.specialization;
        if (updates.name !== undefined) {
            let currentName: unknown;
            try {
                currentName = (await decryptPHI({ name: current.name }, region)).name;
            } catch {
                return res.status(503).json({ code: 'PHI_DECRYPTION_UNAVAILABLE', error: 'Protected data is temporarily unavailable.' });
            }
            if (updates.name === currentName) delete updates.name;
        }
    }

    // 🟢 FIX #8: Encrypt name PHI if being updated
    if (updates.name) {
        try {
            const encryptedPHI = await encryptPHI({ name: updates.name }, region);
            updates.name = encryptedPHI.name || updates.name;
        } catch {
        return res.status(503).json({ code: 'PHI_ENCRYPTION_UNAVAILABLE', error: 'Protected data could not be saved. Please retry later.' });
    }
    }

    const parts: string[] =[];
    const names: any = {};
    const values: any = {};

    const allowed =['name', 'specialization', 'bio', 'avatar', 'phone', 'address', 'preferences'];

    let requiresReverification = false;

    Object.keys(updates).forEach(key => {
        if (allowed.includes(key)) {
            // 🟢 COMPLIANCE FIX: Detect core identity changes
            if (key === 'name' || key === 'specialization') {
                requiresReverification = true;
            }
            parts.push(`#${key} = :${key}`);
            names[`#${key}`] = key;
            values[`:${key}`] = updates[key];
        }
    });

    if (parts.length === 0) {
        // Everything sent matched the stored profile (unchanged name/specialization are dropped above).
        if (Object.keys(updates).length === 0) return res.status(200).json({ message: "No changes" });
        return res.status(400).json({ error: "No valid fields to update" });
    }

    if (requiresReverification) {
        parts.push("verificationStatus = :pending", "isOfficerApproved = :officer");
        values[":pending"] = "PENDING_OFFICER_APPROVAL";
        values[":officer"] = false;
    }

    names["#res"] = "resource";

    if (updates.name) {
        parts.push("#res.#nm = :fhirNameArr");
        names["#nm"] = "name";
        values[":fhirNameArr"] = [{ use: "official", text: updates.name }];
    }

    if (updates.specialization) {
        parts.push("#res.#qual = :fhirQualArr");
        names["#qual"] = "qualification";
        values[":fhirQualArr"] = [{ code: { text: updates.specialization } }];
    }

    parts.push("#res.#meta = :metaObj");
    names["#meta"] = "meta";
    values[":metaObj"] = { lastUpdated: new Date().toISOString() };

    parts.push("#updatedAt = :now");
    names["#updatedAt"] = "updatedAt";
    values[":now"] = new Date().toISOString();

    try {
        const response = await docClient.send(new UpdateCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { doctorId: id },
            UpdateExpression: "SET " + parts.join(", "),
            ConditionExpression: requiresReverification ? `${NOT_ERASED_CONDITION} AND ${NOT_SUSPENDED_CONDITION}` : NOT_ERASED_CONDITION,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: { ...values, ":erasedStatus": ERASED_STATUS, ...(requiresReverification ? { ":suspendedStatus": SUSPENDED_STATUS } : {}) },
            ReturnValues: "ALL_NEW"
        }));

        await writeAuditLog(authUser.sub, id, "UPDATE_DOCTOR", `Profile updated. Re-verification required: ${requiresReverification}`, {
            region: extractRegion(req),
            ipAddress: req.ip
        });

        if (requiresReverification) {
            const regionalSns = getRegionalSNSClient(extractRegion(req));
            const topicArn = extractRegion(req).toUpperCase() === 'EU' ? process.env.SNS_TOPIC_ARN_EU : process.env.SNS_TOPIC_ARN_US;
            await regionalSns.send(new PublishCommand({
                TopicArn: topicArn,
                Subject: "⚠️ COMPLIANCE ALERT: Doctor Credentials Altered",
                Message: `Doctor ${id} updated their Core Clinical Identity (Name or Specialization).\nTheir account has been automatically suspended pending administrative officer review.\nIP: ${req.ip}`
            }));
        }

        res.status(200).json({
            message: requiresReverification ? "Profile updated. Your account is suspended pending Admin review." : "Doctor profile updated",
            profile: withoutInternalFields(response.Attributes)
        });
    } catch (dbError: any) {
        if (isErasedOrMissing(dbError)) {
            const refused = requiresReverification ? await refusedStatusWrite(docClient, id) : 'erased';
            if (refused === 'suspended') return res.status(409).json(SUSPENDED_ANSWER);
            if (refused === 'changed') return res.status(409).json({ error: 'Account status changed; please retry' });
            return res.status(404).json({ error: 'Doctor not found' });
        }
        safeError("DynamoDB Update Error:", dbError.message);
        res.status(500).json({ error: "Database update failed" });
    }
});

export const getDoctors = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req) as string;
    const docClient = getRegionalClient(region);

    // Patients book from this list, and booking accepts only APPROVED doctors (booking-service createBooking), so the
    // list shows only those: a pending doctor used to be listed and every booking with them failed at payment (404).
    const items: any[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
        const page = await docClient.send(new ScanCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            FilterExpression: "verificationStatus = :approved AND attribute_not_exists(erasureStartedAt)",
            ExpressionAttributeValues: { ":approved": "APPROVED" },
            ExclusiveStartKey,
        }));
        items.push(...(page.Items || []));
        ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);

    let decryptionFailed = false;
    const listed = await Promise.all(items.map(async (doc: any) => {
        // 🟢 FIX #8: Decrypt PHI (doctor name) before returning in list
        let decryptedName = doc.name;
        try {
            const decrypted = await decryptPHI({ name: doc.name }, region);
            if (decrypted.name) decryptedName = decrypted.name;
        } catch {
            // Answering from inside the map sent a response per failed row and then a second one below.
            decryptionFailed = true;
            return null;
        }

        return publicDoctorCard(doc, decryptedName, region);
    }));

    if (decryptionFailed) {
        return res.status(503).json({ code: 'PHI_DECRYPTION_UNAVAILABLE', error: 'Protected data is temporarily unavailable.' });
    }
    res.status(200).json({ doctors: listed });
});

// =============================================================================
// 2. SCHEDULE MANAGEMENT
// =============================================================================

export const getSchedule = catchAsync(async (req: Request, res: Response) => {
    const docClient = getRegionalClient(extractRegion(req) as string);
    const { id } = req.params;

    const result = await docClient.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id },
        ProjectionExpression: "#sch, #tz, verificationStatus, erasureStartedAt",
        ExpressionAttributeNames: { "#sch": "schedule", "#tz": "timezone" }
    }));

    // An erased doctor's working hours are not served (T8-45 review 5; the erasure marker counts too, T8-62).
    if (!result.Item || isErasedRow(result.Item)) return res.status(404).json({ error: 'Doctor not found' });
    res.status(200).json({ id: id, schedule: result.Item.schedule || {}, timezone: result.Item.timezone || 'UTC' });
});

export const updateSchedule = catchAsync(async (req: Request, res: Response) => {
    const docClient = getRegionalClient(extractRegion(req) as string);
    const { id } = req.params;
    const { schedule, timezone } = req.body;
    const authUser = (req as any).user;

    if (!authUser || authUser.sub !== id) return res.status(403).json({ error: "Unauthorized" });
    const scheduleError = invalidScheduleReason(schedule, timezone);
    if (scheduleError) return res.status(400).json({ error: 'Invalid schedule format.', detail: scheduleError });

    try {
        await docClient.send(new UpdateCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { doctorId: id },
            UpdateExpression: "SET #sch = :s, #tz = :t",
            ConditionExpression: NOT_ERASED_CONDITION,
            ExpressionAttributeNames: { "#sch": "schedule", "#tz": "timezone" },
            ExpressionAttributeValues: { ":s": schedule, ":t": timezone || 'UTC', ":erasedStatus": ERASED_STATUS },
            ReturnValues: "UPDATED_NEW"
        }));

        await writeAuditLog(authUser.sub, id, "UPDATE_SCHEDULE", "Doctor schedule updated", { region: extractRegion(req), ipAddress: req.ip });

        res.status(200).json({ message: 'Schedule updated successfully', schedule });
    } catch (dbError: any) {
        if (isErasedOrMissing(dbError)) return res.status(404).json({ error: 'Doctor not found' });
        safeError("Schedule Update Error:", dbError.message);
        res.status(500).json({ error: "Schedule update failed" });
    }
});

// =============================================================================
// 3. VERIFICATION (AI TEXTRACT -> DYNAMODB)
// =============================================================================

export const verifyDiploma = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req) as string;
    const docClient = getRegionalClient(region);

    // 🟢 KEYLESS FIX: AWS WIF automatically provides credentials to this client
    const regionalTextract = new TextractClient({
        region: region.toUpperCase() === 'EU' ? 'eu-central-1' : 'us-east-1'
    });

    const { id } = req.params;
    const { s3Key, bucketName, expectedName } = req.body;
    const authUser = (req as any).user;

    if (!authUser || authUser.sub !== id) return res.status(403).json({ error: "Unauthorized" });

    const userCheck = await docClient.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id },
        // Review 3 #5: the suspension check below gates a paid document analysis, so it reads current state.
        ConsistentRead: true
    }));

    if (isErasedRow(userCheck.Item)) {
         return res.status(401).json({ error: "Security Alert: Doctor account no longer exists." });
    }
    if (!s3Key || !bucketName) return res.status(400).json({ error: "Missing file data" });
    // Review 2 #3 (and found with it): the document must be the caller's own diploma in this region's doctor bucket;
    // any other bucket or key would have the service read (and store the text of) an object the caller does not own.
    const baseBucket = setting("BUCKET_NAME");
    const ownBucket = (region.toUpperCase() === 'EU' && !baseBucket.endsWith('-eu')) ? `${baseBucket}-eu` : baseBucket;
    if (bucketName !== ownBucket || typeof s3Key !== 'string' || !isOwnDiplomaKey(id, s3Key) || typeof expectedName !== 'string' || !expectedName.trim()) {
        return res.status(400).json({ error: "Invalid diploma upload" });
    }
    // Review 3 #5: the first name is taken after trimming (" x" used to give an empty token that matches any text).
    const expectedFirstName = expectedName.trim().split(/\s+/)[0].toLowerCase();
    // A suspended doctor is refused before the paid document analysis runs (the write below stays fenced as well).
    if (userCheck.Item?.verificationStatus === SUSPENDED_STATUS) return res.status(409).json(SUSPENDED_ANSWER);

    const command = new AnalyzeDocumentCommand({
        // The bucket is the server's own value (equal to the checked body value), never the client's string.
        Document: { S3Object: { Bucket: ownBucket, Name: s3Key } },
        FeatureTypes:["QUERIES"],
        QueriesConfig: {
            Queries:[
                { Text: "What is the full name of the graduate or person on this document?", Alias: "GRADUATE_NAME" },
                { Text: "What is the name of the medical school or institution?", Alias: "INSTITUTION" },
                { Text: "What is the degree type or license number?", Alias: "DEGREE" }
            ]
        }
    });

    try {
        const response = await regionalTextract.send(command);

        const fullOcrText = response.Blocks?.filter((b: any) => b.BlockType === 'LINE').map((b: any) => b.Text).join(" ") || "";
        const nameMatched = fullOcrText.toLowerCase().includes(expectedFirstName);

        const medicalKeywords =["Doctor", "Medicine", "Surgeon", "Medical", "Physician", "MD", "License"];
        const hasMedicalContext = medicalKeywords.some(k => fullOcrText.includes(k));

        const isLegit = nameMatched && hasMedicalContext;
        const status = isLegit ? "PENDING_OFFICER_APPROVAL" : "REJECTED_AUTO";

        try {
            await docClient.send(new UpdateCommand({
                TableName: CONFIG.DYNAMO_TABLE,
                Key: { doctorId: id },
                UpdateExpression: "SET isDiplomaAutoVerified = :v, isOfficerApproved = :o, verificationStatus = :s, diplomaUrl = :u, aiExtractedText = :txt",
                ConditionExpression: `${NOT_ERASED_CONDITION} AND ${NOT_SUSPENDED_CONDITION}`,
                ExpressionAttributeValues: {
                    ":v": isLegit,
                    ":o": false,
                    ":s": status,
                    ":u": `s3://${ownBucket}/${s3Key}`,
                    ":txt": fullOcrText.substring(0, 500),
                    ":erasedStatus": ERASED_STATUS,
                    ":suspendedStatus": SUSPENDED_STATUS
                }
            }));
        } catch (error: any) {
            if (isErasedOrMissing(error)) {
                const refused = await refusedStatusWrite(docClient, id);
                if (refused === 'suspended') return res.status(409).json(SUSPENDED_ANSWER);
                if (refused === 'changed') return res.status(409).json({ error: 'Account status changed; please retry' });
                return res.status(404).json({ error: 'Doctor not found' });
            }
            throw error;
        }

        await writeAuditLog(authUser.sub, id, "VERIFY_DIPLOMA", "Doctor diploma verification submitted", { region: extractRegion(req), ipAddress: req.ip });

        if (isLegit) {
            const maskedId = `${String(id).substring(0, 4)}****`;

            // 🟢 KEYLESS FIX: Use Shared Factory for SNS
            const regionalSns = getRegionalSNSClient(region);

            logDoctorOnboarding(id, "AI_VERIFICATION", "PENDING_OFFICER_APPROVAL", region).catch((err: any) => safeError("Doctor onboarding log failed", err));

            const topicArn = region.toUpperCase() === 'EU' ? process.env.SNS_TOPIC_ARN_EU : process.env.SNS_TOPIC_ARN_US;

            await regionalSns.send(new PublishCommand({
                TopicArn: topicArn,
                Message: `STRICT VERIFICATION: A Doctor (ID: ${maskedId}) uploaded a diploma. AI Confidence: HIGH. Awaiting human officer approval.`,
                Subject: "Doctor Credential Alert"
            }));
        }

        return res.json({ verified: isLegit, status, message: isLegit ? "AI Verification Successful." : "AI could not match your name." });

    } catch (e: any) {
        safeError("Textract Error:", e);
        return res.status(500).json({ error: "AI Processing Failed" });
    }
});

// =============================================================================
// 4. GOOGLE CALENDAR
// =============================================================================

export const getCalendarStatus = catchAsync(async (req: Request, res: Response) => {
    const docClient = getRegionalClient(extractRegion(req) as string);
    const { id } = req.params;
    // T8-63: whether a doctor connected Google Calendar is their own business.
    const authUser = (req as any).user;
    if (!authUser || authUser.sub !== id) return res.status(403).json({ error: "You can only see your own calendar status." });
    const result = await docClient.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: id }, ProjectionExpression: "googleRefreshToken, verificationStatus, erasureStartedAt" }));
    if (!result.Item || isErasedRow(result.Item)) return res.status(404).json({ error: 'Doctor not found' });
    res.json({ connected: !!result.Item.googleRefreshToken });
});

export const connectGoogleCalendar = catchAsync(async (req: Request, res: Response) => {
    const { id } = req.query;
    const authUser = (req as any).user;

    // Ownership check: only the doctor themselves can initiate Google Calendar connection
    if (!authUser || (authUser.id !== id && authUser.sub !== id)) {
        return res.status(403).json({ error: "You can only connect Google Calendar for your own account." });
    }

    const doctorBase = setting("API_PUBLIC_URL");
    const redirectUri = `${doctorBase.replace(/\/$/, '')}/doctors/auth/google/callback`;

    const secret = requiredEnv('GOOGLE_CLIENT_SECRET');
    // T8-64: Google's redirect carries no sign-in, so the signed state also carries the doctor's region.
    const secureState = jwt.sign({ doctorId: id, region: extractRegion(req) }, secret, { expiresIn: '15m' });

    const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        redirectUri // ✅ Uses the dynamic URL
    );

    const url = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/calendar'],
        state: secureState
    });

    res.json({ url });
});

/** First allowed web origin (the hub), where the calendar flow returns. */
const settingsRedirectBase = () => (process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : ['http://localhost:8080'])[0].trim();

export const googleCallback = catchAsync(async (req: Request, res: Response) => {
    const { code, state } = req.query;

    if (!code || !state) return res.status(400).json({ error: "Invalid callback data" });

    // 🟢 1. Re-construct the EXACT same dynamic URI (Google requires a perfect match)
    const doctorBase = setting("API_PUBLIC_URL");
    const redirectUri = `${doctorBase.replace(/\/$/, '')}/doctors/auth/google/callback`;

    let targetDoctorId: string;
    let region: string;
    try {
        const secret = requiredEnv('GOOGLE_CLIENT_SECRET');
        const decoded = jwt.verify(state as string, secret) as any;
        targetDoctorId = decoded.doctorId;
        // T8-64: the region comes from the signed state (there is no signed-in user on Google's redirect).
        region = resolveAuthRegion(decoded.region);
    } catch (err) { return res.status(403).json({ error: "Security Violation: Invalid state." }); }
    const docClient = getRegionalClient(region);

    const oauth2Client = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        redirectUri // ✅ Uses the dynamic URL
    );

    const { tokens } = await oauth2Client.getToken(code as string);

    if (tokens.refresh_token) {
        // ─── FIELD ENCRYPTION FIX ───────────────────────────────────────────
        // ORIGINAL: Refresh token stored as plaintext in DynamoDB.
        // RISK: Anyone with DB access could hijack doctors' Google Calendars.
        // FIX: Encrypt before writing. Stored as "aes1:<keyId>:<base64>" (legacy values: "kms:<base64>").
        // ─────────────────────────────────────────────────────────────────────
        const encryptedToken = await encryptToken(tokens.refresh_token, region);
        try {
            await docClient.send(new UpdateCommand({
                TableName: CONFIG.DYNAMO_TABLE,
                Key: { doctorId: targetDoctorId },
                UpdateExpression: "SET googleRefreshToken = :token",
                ConditionExpression: NOT_ERASED_CONDITION,
                ExpressionAttributeValues: { ":token": encryptedToken, ":erasedStatus": ERASED_STATUS }
            }));
        } catch (error: any) {
            if (!isErasedOrMissing(error)) throw error;
            return res.redirect(`${settingsRedirectBase()}/settings?calendar=unavailable`);
        }

        await writeAuditLog(targetDoctorId, targetDoctorId, "GOOGLE_CALENDAR_CONNECTED", "Google Calendar OAuth2 token stored", { region, ipAddress: req.ip });
    }
    res.redirect(`${settingsRedirectBase()}/settings?calendar=connected`);
});

export const disconnectGoogleCalendar = catchAsync(async (req: Request, res: Response) => {
    const docClient = getRegionalClient(extractRegion(req) as string);
    const { id } = req.params;
    const authUser = (req as any).user;

    if (!authUser || authUser.sub !== id) return res.status(403).json({ error: "Unauthorized" });

    try {
        await docClient.send(new UpdateCommand({
            TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: id }, UpdateExpression: "REMOVE googleRefreshToken",
            ConditionExpression: NOT_ERASED_CONDITION, ExpressionAttributeValues: { ":erasedStatus": ERASED_STATUS }
        }));
    } catch (error: any) {
        if (isErasedOrMissing(error)) return res.status(404).json({ error: 'Doctor not found' });
        throw error;
    }

    await writeAuditLog(authUser.sub, authUser.sub, "GOOGLE_CALENDAR_DISCONNECTED", "Google Calendar token removed", { region: extractRegion(req), ipAddress: req.ip });

    res.json({ connected: false, message: "Calendar disconnected" });
});

// =============================================================================
// 5. GDPR RIGHT TO ERASURE & UTILS
// =============================================================================

export const requestDoctorClosure = catchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);

    const userCheck = await docClient.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id }
    }));

    if (!userCheck.Item) return res.status(404).json({ error: "Doctor not found" });

    const authUser = (req as any).user;
    if (!authUser || (authUser.id !== id && authUser.sub !== id)) {
        return res.status(403).json({ error: "You can only request closure for your own account." });
    }

    // Phase 4 review #2: a repeated request (double submit, retry) changes nothing; otherwise it would record the
    // SUSPENDED status the first request set as the status to restore.
    // An erased row keeps closureStatus APPROVED_FOR_DELETION: it is answered as missing before the no-ops below.
    if (isErasedRow(userCheck.Item)) return res.status(404).json({ error: "Doctor not found" });
    if (userCheck.Item.closureStatus === PENDING_CLOSURE_STATUS) {
        return res.status(200).json({ message: "Closure already requested", status: PENDING_CLOSURE_STATUS });
    }
    // Review 2 #2: the same after the admin approved; a new request would undo the approval and record SUSPENDED as the
    // status to restore, so a later rejection skipped officer review.
    if (userCheck.Item.closureStatus === CLOSURE_APPROVED_STATUS) {
        return res.status(200).json({ message: "Closure already approved", status: CLOSURE_APPROVED_STATUS });
    }
    // T8-66: keep the status held at the request (statusBeforeClosure) so that an admin who rejects the closure
    // restores it instead of approving the doctor. The write is fenced on the status read: a concurrent change is a 409.
    const prior = userCheck.Item.verificationStatus;
    const closureWrite = await docClient.send(new UpdateCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id },
        UpdateExpression: prior === undefined ? "SET closureStatus = :p, verificationStatus = :s"
            : "SET closureStatus = :p, verificationStatus = :s, statusBeforeClosure = :prior",
        ConditionExpression: `${NOT_ERASED_CONDITION} AND ${prior === undefined ? 'attribute_not_exists(verificationStatus)' : 'verificationStatus = :prior'}`
            + ' AND (attribute_not_exists(closureStatus) OR (closureStatus <> :p AND closureStatus <> :approved))',
        ExpressionAttributeValues: { ":p": PENDING_CLOSURE_STATUS, ":approved": CLOSURE_APPROVED_STATUS, ":s": SUSPENDED_STATUS, ":erasedStatus": ERASED_STATUS,
            ...(prior === undefined ? {} : { ":prior": prior }) }
    })).catch(async (error: any) => {
        if (!isErasedOrMissing(error)) throw error;
        const current = (await docClient.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { doctorId: id }, ConsistentRead: true }))).Item;
        return isErasedRow(current) ? 'erased' : 'changed';
    });
    if (closureWrite === 'erased') return res.status(404).json({ error: 'Doctor not found' });
    if (closureWrite === 'changed') return res.status(409).json({ error: 'Account status changed; please retry' });

    await writeAuditLog(authUser.sub, authUser.sub, "REQUEST_CLOSURE", "Doctor requested account closure", { region: extractRegion(req), ipAddress: req.ip });

    try {
        const regionalSns = getRegionalSNSClient(region);
        const topicArn = region.toUpperCase() === 'EU' ? process.env.SNS_TOPIC_ARN_EU : process.env.SNS_TOPIC_ARN_US;

        await regionalSns.send(new PublishCommand({
            TopicArn: topicArn,
            Subject: "💼 ACTION REQUIRED: Doctor Requesting Closure",
            Message: `HIGH PRIORITY: Doctor ${id} (${userCheck.Item.email}) has requested to close their account. \n\nPlease review pending clinical appointments and legal obligations before finalizing the deletion via the Admin Panel. \n\nRegion: ${region}\nIP Address: ${req.ip}`
        }));
    } catch (e) {
        safeError("SNS Admin alert failed", e);
    }

    res.json({ message: "Closure request sent to administration for review." });
});

export const deleteDoctor = catchAsync(async (req: Request, res: Response) => {
    const { id } = req.params;
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);
    const authUser = (req as any).user;

    const userCheck = await docClient.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id }
    }));

    if (!userCheck.Item) return res.status(404).json({ error: "Doctor not found" });

    // Ownership check: only the doctor themselves can delete their account
    if (!authUser || (authUser.id !== id && authUser.sub !== id)) {
        await writeAuditLog(authUser?.id || "unknown", id, "ILLEGAL_DELETE_ATTEMPT", "Unauthorized user tried to delete another doctor's account", { region, ipAddress: req.ip });
        return res.status(403).json({ error: "You can only delete your own account." });
    }

    // Authorization check: admin must have approved the closure first
    if (userCheck.Item.closureStatus !== CLOSURE_APPROVED_STATUS) {
        await writeAuditLog(authUser.id, id, "ILLEGAL_DELETE_ATTEMPT", "Doctor tried to delete without admin approval", { region, ipAddress: req.ip });
        return res.status(403).json({
            error: "Security Violation: Your closure request must be approved by an administrator before deletion can proceed."
        });
    }

    // Sweep steps that failed: recorded on the doctor row and in the audit log, not only in the service log (T8-45).
    const incompleteSweeps: string[] = [];

    // Mark the doctor DELETED and wipe personal data BEFORE any sweep, outside the sweep error handling: if this write
    // fails nothing destructive has run and the request fails (T8-45 review 3). The stored FHIR resource is replaced by a
    // minimal one (the original carried the licence identifier and the email in telecom). A run already in progress
    // (started less than DOCTOR_ERASURE_STALE_MINUTES ago; a setting kept above the request timeout) is not restarted; a stale marker from a cut-off run may be resumed.
    const erasureStartedAt = Date.now();
    const anonymizedResource = { resourceType: "Practitioner", id, active: false, name: [{ use: "official", text: "ANONYMIZED_GDPR" }] };
    try {
        await docClient.send(new UpdateCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { doctorId: id },
            UpdateExpression: "SET #v = :status, #res = :safeFhir, #n = :del, #e = :del, #a = :null, identitySelfieKey = :null, bio = :null, phone = :null, address = :null, gender = :null, aiExtractedText = :null, licenseNumber = :null, googleRefreshToken = :null, practitionerRole = :null, erasureIncompleteSteps = :running, erasureStartedAt = :started",
            ConditionExpression: "attribute_not_exists(erasureStartedAt) OR erasureStartedAt < :stale",
            ExpressionAttributeNames: { "#v": "verificationStatus", "#res": "resource", "#n": "name", "#e": "email", "#a": "avatar" },
            ExpressionAttributeValues: {
                ":status": ERASED_STATUS, ":safeFhir": anonymizedResource, ":del": "ANONYMIZED_GDPR", ":null": null,
                ":running": ["IN_PROGRESS"], ":started": erasureStartedAt, ":stale": erasureStartedAt - requiredPositiveInteger("DOCTOR_ERASURE_STALE_MINUTES") * 60_000
            }
        }));
    } catch (startErr: any) {
        if (startErr?.name === "ConditionalCheckFailedException") {
            return res.status(409).json({ error: "Account deletion is already in progress." });
        }
        safeError("Doctor erasure could not start", startErr);
        // The write may or may not have been applied (a timeout can follow a committed write), so the answer does not
        // claim that nothing changed (T8-45 review 4).
        return res.status(503).json({ error: "Account deletion could not be confirmed. Please try again in a few minutes." });
    }

    try {
        const apptQuery = { Items: await allItems(docClient as any, ExclusiveStartKey => new QueryCommand({ ExclusiveStartKey,
            TableName: setting("TABLE_APPOINTMENTS"),
            IndexName: "DoctorIndex",
            KeyConditionExpression: "doctorId = :did",
            ExpressionAttributeValues: { ":did": id }
        })) };

        const doctorAppointments = apptQuery.Items || [];

        // Anonymization events, loaded to BigQuery as one free load job after the sweep (owner plan M4).
        const anonymizationRows: AnalyticsRow[] = [];

        for (const apt of doctorAppointments) {
            // Anonymize the FHIR resource participant name
            const fhirResource = apt.resource || {};
            if (Array.isArray(fhirResource.participant)) {
                fhirResource.participant.forEach((p: any) => {
                    if (p.actor?.reference === `Practitioner/${id}`) {
                        p.actor.display = "ANONYMIZED_PRACTITIONER";
                    }
                });
            }

            await docClient.send(new UpdateCommand({
                TableName: setting("TABLE_APPOINTMENTS"),
                Key: { appointmentId: apt.appointmentId },
                UpdateExpression: "SET doctorName = :anon, doctorAvatar = :null, #res = :resource, lastUpdated = :now",
                ExpressionAttributeNames: { "#res": "resource" },
                ExpressionAttributeValues: {
                    ":anon": "ANONYMIZED_PRACTITIONER",
                    ":null": null,
                    ":resource": fhirResource,
                    ":now": new Date().toISOString()
                }
            }));

            anonymizationRows.push({
                appointment_id: apt.appointmentId,
                doctor_id: "ANONYMIZED_PRACTITIONER",
                patient_id: apt.patientId === "ANONYMIZED_GDPR"
                    ? "ANONYMIZED_GDPR"
                    : createHash('sha256').update(apt.patientId + requiredEnv('HIPAA_SALT')).digest('hex'),
                status: "DOCTOR_DELETED",
                timestamp: new Date().toISOString()
            });
        }
        safeLog(`[GDPR] Scrubbed Doctor Identity from ${doctorAppointments.length} appointment records.`);
        if (anonymizationRows.length > 0) {
            try {
                await loadAnalyticsRows('appointments_stream', anonymizationRows, region,
                    { eventKey: JSON.stringify(['doctor-deleted', id]) });
            } catch (bqErr: any) { safeError("BQ appointment anonymization failed", { error: bqErr.message }); incompleteSweeps.push("BQ appointment anonymization failed"); }
        }
    } catch (sweepErr) {
        safeError("Doctor Appointment Sweep Failed", sweepErr);
        incompleteSweeps.push("Doctor Appointment Sweep Failed");
    }

    try {
        const txQuery = { Items: await allItems(docClient as any, ExclusiveStartKey => new QueryCommand({ ExclusiveStartKey,
            TableName: setting("TABLE_TRANSACTIONS"),
            IndexName: "DoctorIndex",
            KeyConditionExpression: "doctorId = :did",
            ExpressionAttributeValues: { ":did": id }
        })) };

        const transactions = txQuery.Items || [];
        for (const tx of transactions) {
            let newDesc = tx.description || "";
            // Replace the doctor's name if it exists in the description
            if (newDesc.includes("Consultation with")) {
                newDesc = "Consultation (Provider Anonymized)";
            }

            await docClient.send(new UpdateCommand({
                TableName: setting("TABLE_TRANSACTIONS"),
                Key: { billId: tx.billId },
                UpdateExpression: "SET description = :desc, lastUpdated = :now",
                ExpressionAttributeValues: {
                    ":desc": newDesc,
                    ":now": new Date().toISOString()
                }
            }));
        }
        safeLog(`[GDPR] Anonymized ${transactions.length} financial transaction records.`);
    } catch (txErr) {
        safeError("Transaction Anonymization Failed", txErr);
        incompleteSweeps.push("Transaction Anonymization Failed");
    }

    // ─── Graph-data cleanup: remove all DOCTOR# relationships ─────────────
    try {
        const graphTable = setting("TABLE_GRAPH");
        const graphResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new QueryCommand({ ExclusiveStartKey,
            TableName: graphTable,
            KeyConditionExpression: 'PK = :pk',
            ExpressionAttributeValues: { ':pk': `DOCTOR#${id}` }
        })) };
        const graphItems = graphResult.Items || [];
        // BatchWrite in chunks of 25 (DynamoDB limit)
        for (let i = 0; i < graphItems.length; i += 25) {
            const batch = graphItems.slice(i, i + 25);
            const written = await docClient.send(new BatchWriteCommand({
                RequestItems: {
                    [graphTable]: batch.map((item: any) => ({
                        DeleteRequest: { Key: { PK: item.PK, SK: item.SK } }
                    }))
                }
            }));
            if (Object.keys(written.UnprocessedItems || {}).length > 0) incompleteSweeps.push("Graph-data delete left unprocessed items");
        }
        safeLog(`[GDPR] Deleted ${graphItems.length} graph-data relationships for doctor ${id}.`);

        // Delete reverse graph-data entries (PATIENT#x → DOCTOR#id)
        const reverseGraphScan = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: graphTable,
            FilterExpression: 'SK = :doctorSk',
            ExpressionAttributeValues: { ':doctorSk': `DOCTOR#${id}` }
        })) };
        if (reverseGraphScan.Items?.length) {
            const batches = [];
            for (let i = 0; i < reverseGraphScan.Items.length; i += 25) {
                const batch = reverseGraphScan.Items.slice(i, i + 25);
                batches.push(docClient.send(new BatchWriteCommand({
                    RequestItems: {
                        [graphTable]: batch.map(item => ({
                            DeleteRequest: { Key: { PK: item.PK, SK: item.SK } }
                        }))
                    }
                })).then(written => {
                    if (Object.keys(written.UnprocessedItems || {}).length > 0) incompleteSweeps.push("Reverse graph-data delete left unprocessed items");
                }));
            }
            await Promise.all(batches);
            safeLog(`[GDPR] Deleted ${reverseGraphScan.Items.length} reverse graph-data entries for doctor ${id}.`);
        }
    } catch (graphErr) {
        safeError("Graph-data cleanup failed", graphErr);
        incompleteSweeps.push("Graph-data cleanup failed");
    }

    // ─── Prescriptions anonymization ──────────────────────────────────────
    try {
        const rxTable = setting("TABLE_PRESCRIPTIONS");
        const rxResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new QueryCommand({ ExclusiveStartKey,
            TableName: rxTable,
            IndexName: 'DoctorIndex',
            KeyConditionExpression: 'doctorId = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        const prescriptions = rxResult.Items || [];
        for (const rx of prescriptions) {
            await docClient.send(new UpdateCommand({
                TableName: rxTable,
                Key: { prescriptionId: (rx as any).prescriptionId },
                UpdateExpression: 'SET doctorName = :anon, doctorId = :anonId, lastUpdated = :now',
                ExpressionAttributeValues: {
                    ':anon': 'ANONYMIZED_DOCTOR',
                    ':anonId': 'ANONYMIZED',
                    ':now': new Date().toISOString()
                }
            }));
        }
        safeLog(`[GDPR] Anonymized ${prescriptions.length} prescription records.`);
    } catch (rxErr) {
        safeError("Prescription Anonymization Failed", rxErr);
        incompleteSweeps.push("Prescription Anonymization Failed");
    }

    // ─── Lab orders anonymization ─────────────────────────────────────────
    try {
        const labTable = setting("TABLE_LAB_ORDERS");
        const labResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: labTable,
            FilterExpression: 'orderingProviderId = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        const labOrders = labResult.Items || [];
        for (const lab of labOrders) {
            await docClient.send(new UpdateCommand({
                TableName: labTable,
                Key: { orderId: (lab as any).orderId, patientId: (lab as any).patientId },
                UpdateExpression: 'SET orderingProviderId = :anonId, orderingProviderName = :anon, lastUpdated = :now',
                ExpressionAttributeValues: {
                    ':anonId': 'ANONYMIZED',
                    ':anon': 'ANONYMIZED_DOCTOR',
                    ':now': new Date().toISOString()
                }
            }));
        }
        safeLog(`[GDPR] Anonymized ${labOrders.length} lab order records.`);
    } catch (labErr) {
        safeError("Lab Order Anonymization Failed", labErr);
        incompleteSweeps.push("Lab Order Anonymization Failed");
    }

    // ─── Referrals anonymization ──────────────────────────────────────────
    try {
        const referralTable = setting("TABLE_REFERRALS");
        const referralResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: referralTable,
            FilterExpression: 'requestingDoctorId = :did OR targetDoctorId = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        const referrals = referralResult.Items || [];
        for (const ref of referrals) {
            const updates: string[] = ['lastUpdated = :now'];
            const values: any = { ':now': new Date().toISOString() };

            if ((ref as any).requestingDoctorId === id) {
                updates.push('requestingDoctorId = :anonId', 'requestingDoctorName = :anon');
                values[':anonId'] = 'ANONYMIZED';
                values[':anon'] = 'ANONYMIZED_DOCTOR';
            }
            if ((ref as any).targetDoctorId === id) {
                updates.push('targetDoctorId = :anonTargetId', 'targetDoctorName = :anonTarget');
                values[':anonTargetId'] = 'ANONYMIZED';
                values[':anonTarget'] = 'ANONYMIZED_DOCTOR';
            }

            await docClient.send(new UpdateCommand({
                TableName: referralTable,
                Key: { referralId: (ref as any).referralId },
                UpdateExpression: `SET ${updates.join(', ')}`,
                ExpressionAttributeValues: values
            }));
        }
        safeLog(`[GDPR] Anonymized ${referrals.length} referral records.`);
    } catch (refErr) {
        safeError("Referral Anonymization Failed", refErr);
        incompleteSweeps.push("Referral Anonymization Failed");
    }

    // ─── Med-reconciliation anonymization ─────────────────────────────────
    try {
        const reconTable = setting("TABLE_MED_RECON");
        const reconResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: reconTable,
            FilterExpression: 'performedBy = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        const reconciliations = reconResult.Items || [];
        for (const recon of reconciliations) {
            await docClient.send(new UpdateCommand({
                TableName: reconTable,
                // Full live key (reconId + patientId): the key without patientId was rejected and swallowed (T8-45).
                Key: rowPrimaryKey(PATIENT_ROWS_TABLES.medicationReconciliations, recon as Record<string, unknown>),
                UpdateExpression: 'SET performedBy = :anonId, lastUpdated = :now',
                ExpressionAttributeValues: {
                    ':anonId': 'ANONYMIZED',
                    ':now': new Date().toISOString()
                }
            }));
        }
        safeLog(`[GDPR] Anonymized ${reconciliations.length} med-reconciliation records.`);
    } catch (reconErr) {
        safeError("Med-reconciliation Anonymization Failed", reconErr);
        incompleteSweeps.push("Med-reconciliation Anonymization Failed");
    }

    // ─── Chat-history anonymization ───────────────────────────────────────
    try {
        const chatScan = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: TABLE_NAMES.chatHistory,
            FilterExpression: 'senderId = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        if (chatScan.Items?.length) {
            for (const msg of chatScan.Items) {
                await docClient.send(new UpdateCommand({
                    TableName: TABLE_NAMES.chatHistory,
                    Key: { conversationId: msg.conversationId, timestamp: msg.timestamp },
                    UpdateExpression: 'SET senderId = :anon',
                    ExpressionAttributeValues: { ':anon': 'ANONYMIZED_DOCTOR' }
                }));
            }
            safeLog(`[GDPR] Anonymized ${chatScan.Items.length} chat-history messages for doctor ${id}.`);
        }
    } catch (chatErr) {
        safeError("Failed to anonymize doctor chat history", chatErr);
        incompleteSweeps.push("Failed to anonymize doctor chat history");
    }

    // ─── eCR reports anonymization ────────────────────────────────────────
    try {
        const ecrTable = setting("TABLE_ECR");
        const ecrResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: ecrTable,
            FilterExpression: 'submittingDoctorId = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        const ecrReports = ecrResult.Items || [];
        for (const ecr of ecrReports) {
            await docClient.send(new UpdateCommand({
                TableName: ecrTable,
                // Full live key (reportId + patientId), as above (T8-45).
                Key: rowPrimaryKey(PATIENT_ROWS_TABLES.ecrReports, ecr as Record<string, unknown>),
                UpdateExpression: 'SET submittingDoctorId = :anonId, submittingDoctorName = :anon, lastUpdated = :now',
                ExpressionAttributeValues: {
                    ':anonId': 'ANONYMIZED',
                    ':anon': 'ANONYMIZED_DOCTOR',
                    ':now': new Date().toISOString()
                }
            }));
        }
        safeLog(`[GDPR] Anonymized ${ecrReports.length} eCR report records.`);
    } catch (ecrErr) {
        safeError("eCR Report Anonymization Failed", ecrErr);
        incompleteSweeps.push("eCR Report Anonymization Failed");
    }

    // ─── ELR reports anonymization ────────────────────────────────────────
    try {
        const elrTable = setting("TABLE_ELR");
        const elrResult = { Items: await allItems(docClient as any, ExclusiveStartKey => new ScanCommand({ ExclusiveStartKey,
            TableName: elrTable,
            FilterExpression: 'orderingProviderId = :did',
            ExpressionAttributeValues: { ':did': id }
        })) };
        const elrReports = elrResult.Items || [];
        for (const elr of elrReports) {
            await docClient.send(new UpdateCommand({
                TableName: elrTable,
                Key: { reportId: (elr as any).reportId },
                UpdateExpression: 'SET orderingProviderId = :anonId, orderingProviderName = :anon, lastUpdated = :now',
                ExpressionAttributeValues: {
                    ':anonId': 'ANONYMIZED',
                    ':anon': 'ANONYMIZED_DOCTOR',
                    ':now': new Date().toISOString()
                }
            }));
        }
        safeLog(`[GDPR] Anonymized ${elrReports.length} ELR report records.`);
    } catch (elrErr) {
        safeError("ELR Report Anonymization Failed", elrErr);
        incompleteSweeps.push("ELR Report Anonymization Failed");
    }

    // ─── BigQuery analytics_revenue + doctor_onboarding_logs cleanup ─────
    try {
        const bqAuth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
        const bqClient = await bqAuth.getClient();
        const bqToken = (await bqClient.getAccessToken()).token;
        const bqProject = await bqAuth.getProjectId();

        if (bqToken && bqProject) {
            const bqDataset = region.toUpperCase() === 'EU' ? 'mediconnect_analytics_eu' : 'mediconnect_analytics';
            const bqHeaders = { "Authorization": `Bearer ${bqToken}`, "Content-Type": "application/json" };

            // Delete doctor revenue records from analytics_revenue
            const revenueResponse = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${bqProject}/queries`, {
                method: "POST",
                headers: bqHeaders,
                body: JSON.stringify({
                    query: `DELETE FROM \`${bqProject}.${bqDataset}.analytics_revenue\` WHERE doctor_id = @doctorId`,
                    useLegacySql: false,
                    parameterMode: "NAMED",
                    queryParameters: [{
                        name: "doctorId",
                        parameterType: { type: "STRING" },
                        parameterValue: { value: id }
                    }]
                })
            });
            if (revenueResponse.ok) {
                safeLog(`[GDPR] Deleted doctor ${id} revenue records from BigQuery analytics_revenue.`);
            } else {
                safeError("BigQuery analytics_revenue DML DELETE failed", await revenueResponse.text());
                incompleteSweeps.push("BigQuery analytics_revenue delete failed");
            }

            // Delete doctor onboarding logs
            const onboardingResponse = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${bqProject}/queries`, {
                method: "POST",
                headers: bqHeaders,
                body: JSON.stringify({
                    query: `DELETE FROM \`${bqProject}.${bqDataset}.doctor_onboarding_logs\` WHERE doctor_id = @doctorId`,
                    useLegacySql: false,
                    parameterMode: "NAMED",
                    queryParameters: [{
                        name: "doctorId",
                        parameterType: { type: "STRING" },
                        parameterValue: { value: id }
                    }]
                })
            });
            if (onboardingResponse.ok) {
                safeLog(`[GDPR] Deleted doctor ${id} onboarding logs from BigQuery.`);
            } else {
                safeError("BigQuery doctor_onboarding_logs DML DELETE failed", await onboardingResponse.text());
                incompleteSweeps.push("BigQuery doctor_onboarding_logs delete failed");
            }
        }
    } catch (bqErr) {
        safeError("BigQuery doctor data cleanup failed", bqErr);
        incompleteSweeps.push("BigQuery doctor data cleanup failed");
    }

    const regionalS3 = getRegionalS3Client(region);
    const baseBucket = setting("BUCKET_NAME");
    const isEU = region.toUpperCase() === 'EU';
    const bucketName = (isEU && !baseBucket.endsWith('-eu')) ? `${baseBucket}-eu` : baseBucket;


    // 3. TAG S3 FILES FOR 7-YEAR PURGE (Law 2026)
    const retentionTags = LEGAL_RETENTION_TAGS;

    // Phase 4 review #1: the legal records are computed once; the photo sweep below must never delete one of them.
    const legalRecords = [`doctor/${id}/id_card.jpg`];
    if (typeof userCheck.Item.diplomaUrl === 'string') {
        const exactDiplomaKey = userCheck.Item.diplomaUrl.split('/').slice(3).join('/');
        if (exactDiplomaKey) legalRecords.push(exactDiplomaKey);
    }

    try {

        // T8-69: one try per file, so a file that was never uploaded (NoSuchKey: nothing to retain) or one failure
        // does not stop the others; a real failure is recorded as incomplete for the retry.
        let taggingFailed = false;
        for (const key of legalRecords) {
            try {
                await regionalS3.send(new PutObjectTaggingCommand({ Bucket: bucketName, Key: key, ...retentionTags }));
            } catch (error: any) {
                if (isMissingObject(error)) continue;
                taggingFailed = true;
                safeError("Credential retention tagging failed", error);
            }
        }
        if (taggingFailed) incompleteSweeps.push("Credential retention tagging failed");
    } catch (e) { safeLog("Credential tagging failed"); incompleteSweeps.push("Credential retention tagging failed"); }

    // 4. DELETE BIOMETRIC DATA (Face Photos) IMMEDIATELY
    try {
        // 🟢 PROFESSIONAL FIX: Tag as Biometric so your 1-day rule also catches them
        const biometricTags = BIOMETRIC_TAGS;

        const photos = [`doctor/${id}/profile_picture.jpg`, `doctor/${id}/profile_picture.png`, `doctor/${id}/selfie_verified.jpg`, `doctor/${id}/selfie_verified.png` ];
        // T8-69: an uploaded profile photo can live under another name; include the row's own photo keys.
        for (const stored of [userCheck.Item.avatar, userCheck.Item.identitySelfieKey]) {
            if (typeof stored === 'string' && stored.startsWith(`doctor/${id}/`) && !photos.includes(stored)
                && !isLegalRecordKey(id, stored, legalRecords)) photos.push(stored);
        }
        // T8-69: one try per photo. Tag first (the bucket's biometric rule also catches it), then delete; a photo that
        // does not exist needs no deletion, and one failure does not leave the remaining photos in place.
        let deletionFailed = false;
        for (const key of photos) {
            try {
                await regionalS3.send(new PutObjectTaggingCommand({ Bucket: bucketName, Key: key, ...biometricTags }));
            } catch (error: any) {
                if (isMissingObject(error)) continue;
                safeError("Biometric tagging failed; deleting anyway", error);
            }
            try {
                await regionalS3.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
            } catch (error) {
                deletionFailed = true;
                safeError("Biometric deletion failed", error);
            }
        }
        if (deletionFailed) incompleteSweeps.push("Biometric photo deletion failed");
    } catch (e) { safeLog("Biometric deletion failed"); incompleteSweeps.push("Biometric photo deletion failed"); }

    try {
        const regionalSns = getRegionalSNSClient(region);
        const regionalSes = getRegionalSESClient(region);
        const topicArn = region.toUpperCase() === 'EU' ? process.env.SNS_TOPIC_ARN_EU : process.env.SNS_TOPIC_ARN_US;

        // 1. Alert Admin via SNS
        await regionalSns.send(new PublishCommand({
            TopicArn: topicArn,
            Subject: "⚠️ SECURITY ALERT: Doctor Account Closure Finalized",
            Message: `CRITICAL: Doctor account ${id} has been fully anonymized. Biometric photos purged. Credentials (ID/Diploma) tagged for 7-year legal retention. \nRegion: ${region}\nRequest IP: ${req.ip}`
        }));

        // 2. Alert Doctor via SES
        if (userCheck.Item?.email) {
            // The stored name is KMS-encrypted (T8-80): decrypt it for the greeting; if that fails, greet without a name
            // rather than mailing ciphertext or the account id.
            const storedName = typeof userCheck.Item.name === 'string' ? userCheck.Item.name : '';
            const greetingName = await decryptPHI({ name: storedName }, region)
                .then(decrypted => decrypted.name, () => '')
                .then(name => (name && !isPhiCiphertext(name) ? name : ''));
            await regionalSes.send(new SendEmailCommand({
                Source: setting("SYSTEM_EMAIL"), // 🟢 Must be verified in AWS SES
                Destination: { ToAddresses: [userCheck.Item.email] },
                Message: {
                    Subject: { Data: "MediConnect - Account Closed Successfully" },
                    Body: {
                        Text: {
                            Data: `Hello ${greetingName ? `Dr. ${greetingName}` : 'Doctor'}, \n\nYour professional account with MediConnect has been closed. Your medical identity has been anonymized and biometric data has been destroyed. \n\nIn accordance with medical record laws, your board credentials will be retained for the legal 7-year period to satisfy audit requirements. \n\nThank you for your service.`
                        }
                    }
                }
            }));
        }
    } catch (err) {
        safeError("Failed to send deletion alerts/emails", err);
    }

     try {
        const cognitoClient = getRegionalCognitoClient(region);
        const userPoolId = region.toUpperCase() === 'EU' ? process.env.COGNITO_USER_POOL_ID_EU : process.env.COGNITO_USER_POOL_ID_US;

        if (userPoolId) {
            await cognitoClient.send(new AdminDeleteUserCommand({
                UserPoolId: userPoolId,
                Username: id
            }));
            safeLog(`[COMPLIANCE] Doctor Identity ${id} permanently erased from Cognito.`);
        }
    } catch (cognitoErr) {
        // Already gone (an earlier run deleted it) is the goal state, not a failure.
        if ((cognitoErr as any)?.name !== "UserNotFoundException") {
            safeError("Failed to remove doctor from Cognito Pool", cognitoErr);
            incompleteSweeps.push("Cognito account deletion failed");
        }
    }

    // Final state: status, resource and personal fields written again (idempotent) and the steps to retry replace the
    // IN_PROGRESS marker, after every step including S3 and Cognito. A failure here is logged with the full list and
    // audited, never lost (the account may already be gone from Cognito, so the doctor cannot retry).
    try {
        await docClient.send(new UpdateCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { doctorId: id },
            UpdateExpression: "SET #v = :status, #res = :safeFhir, #n = :del, #e = :del, #a = :null, identitySelfieKey = :null, bio = :null, phone = :null, address = :null, gender = :null, aiExtractedText = :null, licenseNumber = :null, googleRefreshToken = :null, practitionerRole = :null, erasureIncompleteSteps = :inc",
            ExpressionAttributeNames: { "#v": "verificationStatus", "#res": "resource", "#n": "name", "#e": "email", "#a": "avatar" },
            ExpressionAttributeValues: { ":status": ERASED_STATUS, ":safeFhir": anonymizedResource, ":del": "ANONYMIZED_GDPR", ":null": null, ":inc": incompleteSweeps }
        }));
    } catch (finalErr) {
        safeError("Doctor erasure final record failed", finalErr);
        incompleteSweeps.push("Final erasure record write failed");
    }
    if (incompleteSweeps.length > 0) {
        safeError(`[GDPR] Doctor ${id} erasure incomplete`, { steps: incompleteSweeps });
        await writeAuditLog(authUser.id, id, "DOCTOR_ERASURE_INCOMPLETE",
            `Erasure steps to retry: ${incompleteSweeps.join('; ')}`, { region }).catch(auditErr => safeError("Erasure incomplete audit failed", auditErr));
    }
    // The erased contact details are not copied into the audit store (T8-45 review 3, finding 13); the doctor id is enough
    // to link the record. The account is already gone, so a failed audit write is logged rather than failing the request.
    await writeAuditLog(id, id, "DELETE_PROFILE", "User invoked GDPR Right to be Forgotten", {
        region,
        ipAddress: req.ip,
        incompleteSteps: incompleteSweeps.length
    }).catch(auditErr => safeError("Erasure audit failed", auditErr));
    logDoctorOnboarding(id, "ACCOUNT_DELETION", "DELETED", region).catch((e: any) => safeError("Failed to log doctor onboarding", e));

    // Event bus: doctor account deleted
    publishEvent(EventType.DOCTOR_DELETED, { doctorId: id, region }, region).catch(() => {});

    res.status(200).json({ message: "Identity erased. Credentials tagged for legal audit." });
});

const logDoctorOnboarding = async (doctorId: string, eventType: string, status: string, region: string) => {
    try {
        // Free load job (owner plan M4). Steps can legitimately repeat (re-verification), so each call is its own event.
        await loadAnalyticsRow('doctor_onboarding_logs', {
            doctor_id: doctorId,
            event_type: eventType,
            status: status,
            timestamp: new Date().toISOString()
        }, region, { eventKey: randomUUID() });
    } catch (e: any) {
        safeError("BigQuery Onboarding Log Failed", { error: e.message });
    }
};

export const approveDoctorByOfficer = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);
    const { id } = req.params;
    const authUser = (req as any).user;

    // Review 2 #6: not mounted today; only an administrator may ever approve, so mounting it later cannot let any
    // signed-in user approve doctors.
    if (!authUser?.isAdmin) return res.status(403).json({ error: "Only an administrator can approve credentials." });
    if (authUser.sub === id) {
        return res.status(403).json({ error: "Conflict of Interest: Doctors cannot approve their own credentials." });
    }

    const approvalWrite = await docClient.send(new UpdateCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { doctorId: id },
        UpdateExpression: "SET isOfficerApproved = :t, verificationStatus = :s, #res.active = :t",
        ConditionExpression: `${NOT_ERASED_CONDITION} AND ${NOT_SUSPENDED_CONDITION}`,
        ExpressionAttributeNames: { "#res": "resource" },
        ExpressionAttributeValues: {
            ":t": true,
            ":s": "APPROVED",
            ":erasedStatus": ERASED_STATUS,
            ":suspendedStatus": SUSPENDED_STATUS
        }
    })).catch(async (error: any) => { if (isErasedOrMissing(error)) return refusedStatusWrite(docClient, id); throw error; });
    if (approvalWrite === 'erased') return res.status(404).json({ error: 'Doctor not found' });
    if (approvalWrite === 'suspended') return res.status(409).json({ error: 'The doctor is suspended; an administrator must reactivate them first.' });
    if (approvalWrite === 'changed') return res.status(409).json({ error: 'Account status changed; please retry' });

    await writeAuditLog(authUser.sub, id, "OFFICER_APPROVAL", "Human Medical Officer manually verified AI data and diploma", {
        region,
        ipAddress: req.ip
    });
    logDoctorOnboarding(id, "OFFICER_APPROVAL", "APPROVED", region).catch((e: any) => safeError("Onboarding log failed", e));

    res.json({ message: "Doctor officially board-certified and approved for practice." });
});

export async function syncToGoogleCalendar(doctorId: string, timeSlot: string, patientName: string, reason: string, region: string) {
    try {
        const docClient = getRegionalClient(region);

        const res = await docClient.send(new GetCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { doctorId },
            ProjectionExpression: "googleRefreshToken"
        }));

        const storedToken = res.Item?.googleRefreshToken;

        if (!storedToken) {
            safeLog(`[Calendar] No Google Token found for doctor ${doctorId}`);
            return;
        }

        // ─── KMS DECRYPTION FIX: Decrypt token before use ───
        const refreshToken = await decryptToken(storedToken, region);

        const oauth2Client = new google.auth.OAuth2(
            process.env.GOOGLE_CLIENT_ID,
            process.env.GOOGLE_CLIENT_SECRET,
            `${process.env.API_PUBLIC_URL}/doctors/auth/google/callback`
        );
        oauth2Client.setCredentials({ refresh_token: refreshToken });
        const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

        const startTime = new Date(timeSlot);
        const endTime = new Date(startTime.getTime() + 30 * 60000);

        await calendar.events.insert({
            calendarId: 'primary',
            requestBody: {
                summary: `Consultation: ${patientName}`,
                description: `Reason: ${reason}\n\nManaged by MediConnect`,
                start: { dateTime: startTime.toISOString() },
                end: { dateTime: endTime.toISOString() },
                reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] }
            }
        });

        safeLog(`[Calendar] Event created for ${doctorId}`);

    } catch (error: any) {
        safeError("[Calendar Sync Failed]:", error.message);
    }
}
