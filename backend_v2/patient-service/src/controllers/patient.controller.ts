import { requestJurisdiction } from '../../../shared/region-context';
import { createPortabilityBundle } from '../../../shared/fhir-portability';
import { obtainErasureRefund } from '../../../shared/privacy-refund';
import { endErasedPatientSubscriptions } from '../../../shared/privacy-subscription';
import { assertStripeKeyAllowed } from '../../../shared/stripe-key';
import { completeErasureQuery, completeAnalyticsExport } from '../../../shared/privacy-analytics';
import { z } from 'zod';
import { completePrivacyClient, eraseS3Versions, eraseSubjectDlqVersions, ErasureWorkflow, ErasureProgress } from '../../../shared/privacy-operations';
import { Request, Response, NextFunction } from 'express';

// AWS SDK v3
import { GetCommand, PutCommand, UpdateCommand, ScanCommand, QueryCommand, DeleteCommand, BatchWriteCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectVersionsCommand, DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { CompareFacesCommand } from "@aws-sdk/client-rekognition";
import { PublishCommand } from "@aws-sdk/client-sns";
import { SendEmailCommand } from "@aws-sdk/client-ses";
import { getRegionalSESClient, getRegionalCognitoClient, getSSMParameter } from '../../../shared/aws-config';
import { AdminDeleteUserCommand } from "@aws-sdk/client-cognito-identity-provider";
import Stripe from "stripe";
import { randomUUID, createHash } from "crypto";
import { GoogleAuth } from "google-auth-library";

// Shared Utilities
import { safeLog, safeError } from '../../../shared/logger';
import { ownAvatarKey, readableAvatar } from '../../../shared/avatar-key';
import { writeAuditLog } from '../../../shared/audit';
import { encryptPHI, decryptPHI, decryptToken, isPhiCiphertext } from '../../../shared/kms-crypto';
import axios from 'axios';
import { publishEvent, EventType } from '../../../shared/event-bus';
import { TABLE_NAMES, regionalBucket, requiredEnv, requiredResourceName, setting, getPrivacySettings, getPrivacyAnalyticsSettings } from '../../../shared/settings';
import { PATIENT_ROWS_TABLES, allItems, patientRowsCommand, patientRowsTableName, rowPrimaryKey } from '../../../shared/patient-data-tables';
import { ACCOUNT_CLOSING, ERASED_MARKER, PATIENT_NOT_ERASED, PATIENT_OPEN, closedAccount, keptConsent } from '../../../shared/erasure';
import { requirePatientClinicalAccess } from '../../../shared/patient-access-http';
import { ageInYears } from '../../../shared/patient-age';

// Shared Clients
import { getRegionalClient, getRegionalS3Client, getRegionalRekognitionClient, getRegionalSNSClient } from '../../../shared/aws-config';

// =============================================================================
// ⚙️ CONFIGURATION & ENV HANDLING
// =============================================================================
const CONFIG = {
    get DYNAMO_TABLE() { return setting("DYNAMO_TABLE"); },
    get DOCTOR_TABLE() { return setting("DYNAMO_TABLE_DOCTORS"); },
    get BUCKET_NAME() { return setting("BUCKET_NAME"); },
};

// =============================================================================
// 🛠️ HELPERS
// =============================================================================

// Helper to handle async errors (Prevents Node.js crash on unhandled promises)
const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

// 🟢 COMPILER & GDPR FIX: Safely parse headers to determine Legal Jurisdiction

/**
 * A stored value in portable JSON form: DynamoDB sets (JS Set, e.g. the T8-36 dispute sets) become sorted arrays, which
 * JSON.stringify would otherwise write as {} and so drop from the export.
 */
function portableValue(value: unknown): unknown {
    if (value instanceof Set) return [...value].map(portableValue).sort();
    if (Array.isArray(value)) return value.map(portableValue);
    if (value && typeof value === 'object' && value.constructor === Object) {
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, portableValue(inner)]));
    }
    return value;
}

/**
 * The fields the services store encrypted, per exported record type (T8-80). Only these are decrypted: free text such as
 * an appointment's reason or a prescription's instructions is user-controlled, so decrypting whatever looks like
 * ciphertext there would let someone read another person's value by pasting its ciphertext (review 2026-12-22 #1).
 * A path walks into arrays.
 */
const ENCRYPTED_EXPORT_FIELDS = {
    patientResource: ['name.text', 'name.family', 'name.given', 'telecom.value', 'birthDate'],
    appointment: ['patientName', 'doctorName', 'resource.participant.actor.display'],
    prescription: ['patientName', 'doctorName'],
    chatMessage: ['text', 'resource.payload.contentString'],
} as const;

/**
 * Decrypts the named fields of an exported record, one layer each, and leaves everything else as stored. Throws when a
 * value cannot be decrypted, so the export fails instead of handing the person ciphertext.
 */
async function decryptFields<T>(record: T, paths: readonly string[], region: string): Promise<T> {
    // The operator needs the row to repair it: its own id, never the value.
    const rowId = (row: any) => row?.appointmentId ?? row?.prescriptionId ?? (row?.conversationId && `${row.conversationId}/${row.timestamp}`) ?? 'patient';
    if (Array.isArray(record)) {
        return await Promise.all(record.map(async row => {
            try { return await decryptFields(row, paths, region); }
            catch (error) { safeError('[GDPR] Export stopped at a record that cannot be decrypted', { record: rowId(row) }); throw error; }
        })) as T;
    }
    const walk = async (value: unknown, path: string[]): Promise<unknown> => {
        if (Array.isArray(value)) return Promise.all(value.map(item => walk(item, path)));
        if (path.length === 0) return isPhiCiphertext(value) ? (await decryptPHI({ value: value as string }, region)).value : value;
        if (!value || typeof value !== 'object' || value.constructor !== Object || !(path[0] in value)) return value;
        return { ...value, [path[0]]: await walk((value as Record<string, unknown>)[path[0]], path.slice(1)) };
    };
    let result: unknown = record;
    for (const path of paths) result = await walk(result, path.split('.'));
    return result as T;
}

export const extractRegion = (req: Request): string => requestJurisdiction(req);

/**
 * Generates a temporary signed URL for viewing private S3 avatars.
 * 🟢 HIPAA 2026 Standard: PHI links must expire in 15 minutes (900s).
 */
async function signAvatarUrl(avatarKey: string | null, region: string, ownerId: string): Promise<string | null> {
    // Review 3 #3: only the row owner's own single-folder object is ever signed (see readableAvatar).
    const readable = readableAvatar('patient', ownerId, avatarKey);
    if (readable.kind === 'none') return null;
    if (readable.kind === 'external') return readable.url;
    const finalKey = readable.key;

    try {
        const regionalS3 = getRegionalS3Client(region);
    const bucketName = regionalBucket(CONFIG.BUCKET_NAME, region);
        const command = new GetObjectCommand({ Bucket: bucketName, Key: finalKey });
        
        return await getSignedUrl(regionalS3, command, { expiresIn: 900 });
    } catch (e) {
        safeError(`[Avatar Sign Error]`, e);
        return null;
    }
}

/**
 * Deletes ALL versions (including delete markers) of an S3 object.
 * Handles pagination for buckets with many versions.
 * Non-blocking: logs errors but never throws.
 */
async function deleteS3ObjectVersions(s3Client: any, bucket: string, key: string): Promise<void> {
    await eraseS3Versions(s3Client, bucket, key, getPrivacySettings(), true);
}

/**
 * Deletes patient data from all BigQuery tables using DML DELETE queries.
 * Uses parameterized queries to prevent SQL injection.
 * Non-blocking: logs errors but never throws.
 */
async function deleteBigQueryPatientData(patientId: string, region: 'US' | 'EU', requestId: string): Promise<void> {
    const config = getPrivacyAnalyticsSettings(region);
    const hashedId = createHash('sha256').update(patientId + requiredEnv('HIPAA_SALT')).digest('hex');
    const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    const client = await auth.getClient();
    const token = (await client.getAccessToken()).token;
    const projectId = await auth.getProjectId();
    if (!token || !projectId) throw new Error('PRIVACY_ANALYTICS_AUTH_REQUIRED');
    const queries = [
        { label: 'appointments_stream', query: `DELETE FROM \`${config.analyticsDataset}.appointments_stream\` WHERE patient_id = @hashedId` },
        { label: 'analytics_revenue', query: `DELETE FROM \`${config.analyticsDataset}.analytics_revenue\` WHERE patient_id = @hashedId` },
        { label: 'symptom_logs', query: `DELETE FROM \`${config.aiDataset}.symptom_logs\` WHERE user_id = @hashedId` },
        { label: 'vitals_raw', query: `DELETE FROM \`${config.iotDataset}.${config.iotTable}\` WHERE JSON_EXTRACT_SCALAR(data, '$.patientId') = @hashedId` },
    ];
    for (const item of queries) {
        const jobId = `erasure_${createHash('sha256').update(requestId + item.label).digest('hex')}`;
        await completeErasureQuery({ ...config, projectId, token, hashedId, jobId, query: item.query });
    }
}

// =============================================================================
// 🎮 CONTROLLERS
// =============================================================================

/**
 * 1. CREATE PATIENT (FHIR R4 Compliant)
 */
export const createPatient = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const dynamicDb = getRegionalClient(region);
    
    const authUser = (req as any).user;
    if (!authUser || !authUser.id) {
        return res.status(401).json({ error: "Unauthorized: You must be logged in." });
    }

    const finalId = authUser.id; 
    // 🟢 ADDED: Extract consentDetails from the frontend request
    const { email, name, role = 'patient', dob, gender = 'unknown', phone, consentDetails } = req.body;

    if (!email) return res.status(400).json({ error: "Missing email" });

    // 🟢 GDPR & HIPAA STRICT CHECK: Explicit Consent Validation
    if (!consentDetails || consentDetails.agreedToTerms !== true) {
        // Block the registration completely if consent is missing
        await writeAuditLog(finalId, finalId, "CONSENT_FAILURE", "Failed registration: Missing explicit consent.", { region, ipAddress: req.ip });
        return res.status(400).json({ error: "Legal compliance failure: Explicit consent to Terms and Privacy Policy is required." });
    }

    // Lock down the consent record with server-side timestamps and IPs to prevent spoofing
    const verifiedConsent = {
        ...consentDetails,
        backendVerifiedIp: req.ip,
        recordedAt: new Date().toISOString()
    };

    const timestamp = new Date().toISOString();

    const fhirResource = {
        resourceType: "Patient",
        id: finalId,
        active: true,
        identifier: [{ use: "usual", system: "urn:mediconnect:patient-id", value: finalId }],
        name: [{ use: "official", text: name, family: name.split(' ').pop(), given: name.split(' ').slice(0, -1) }],
        telecom: [
            { system: "email", value: email, use: "home" },
            ...(phone ? [{ system: "phone", value: phone, use: "mobile" }] : []),
        ],
        gender: gender?.toLowerCase(),
        birthDate: dob,
        address: [], // sign-up asks for no address; the profile page saves it encrypted in the row's own field
        communication: [{ language: { coding: [{ system: "urn:ietf:bcp:47", code: req.body.language || "en" }] }, preferred: true }],
        meta: { lastUpdated: timestamp, versionId: "1" }
    };

    // 🟢 HIPAA: Encrypt PHI fields at rest with field encryption (shared/kms-crypto.ts, AES-256-GCM)
    let encryptedPHI: Record<string, string>;
    try {
        encryptedPHI = await encryptPHI(
            { name, ...(dob ? { dob } : {}), ...(phone ? { phone } : {}), email },
            region
        );
    } catch {
        return res.status(503).json({ code: 'PHI_ENCRYPTION_UNAVAILABLE', error: 'Protected data could not be saved. Please retry later.' });
    }

    // After encryption, update FHIR resource to use encrypted values (prevent PHI leak in stored resource)
    if (encryptedPHI.name) {
        fhirResource.name = [{ use: "official", text: encryptedPHI.name, family: encryptedPHI.name, given: [encryptedPHI.name] }];
    }
    if (encryptedPHI.phone || encryptedPHI.email) {
        fhirResource.telecom = [
            { system: "email", value: encryptedPHI.email || email, use: "home" },
            ...(encryptedPHI.phone ? [{ system: "phone", value: encryptedPHI.phone, use: "mobile" }] : (phone ? [{ system: "phone", value: phone, use: "mobile" }] : [])),
        ];
    }
    if (encryptedPHI.dob) {
        fhirResource.birthDate = encryptedPHI.dob;
    }

    const item = {
        patientId: finalId,
        email: encryptedPHI.email || email,
        name: encryptedPHI.name || name,
        role,
        isEmailVerified: true,
        isIdentityVerified: false,
        createdAt: timestamp,
        avatar: null,
        dob: encryptedPHI.dob || dob,
        phone: encryptedPHI.phone || phone,
        resource: fhirResource,
        region: region,
        consent: verifiedConsent // 🟢 SAVED TO DYNAMODB FOREVER (Required for Audits)
    };

    try {
        await dynamicDb.send(new PutCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Item: item,
            ConditionExpression: "attribute_not_exists(patientId)"
        }));
    } catch (e: any) {
        if (e.name === 'ConditionalCheckFailedException') return res.status(409).json({ error: 'Patient already registered' });
        throw e;
    }

    // 🟢 AUDIT LOG FIX: Explicitly log that consent was given
    await writeAuditLog(finalId, finalId, "CREATE_PROFILE", "Patient registration and explicit GDPR/HIPAA consent captured", {
        region,
        ipAddress: req.ip,
        policyVersion: consentDetails.policyVersion || "v1.0"
    });

    // Event bus: patient registered
    publishEvent(EventType.PATIENT_REGISTERED, { patientId: finalId, region }, region).catch(() => {});

    res.status(200).json({ message: "Patient Registration Processed", region, profile: item });
});

/**
 * 2. GET PROFILE (Strict Ownership Check)
 */
/** The patient's own fields that are stored encrypted (D-25: the address too; rows saved before that hold it readable). */
const ENCRYPTED_PROFILE_FIELDS = ['name', 'dob', 'phone', 'email', 'address'] as const;
/** Puts the readable values into the row; throws when one cannot be decrypted. */
async function decryptOwnFields(row: Record<string, any>, region: string): Promise<void> {
    const stored = Object.fromEntries(ENCRYPTED_PROFILE_FIELDS.filter(field => typeof row[field] === 'string' && row[field]).map(field => [field, row[field] as string]));
    Object.assign(row, await decryptPHI(stored, region));
}

/**
 * What the admin service records on a patient row (suspend/reactivate): the administrators' ids (Phase 4 review 2 #4) and
 * their free text about the person (T8-79). Never part of a profile answer; the person's own export keeps the text.
 */
const ADMIN_ID_FIELDS = ['suspendedBy', 'reactivatedBy'] as const;
function forReader<T extends Record<string, any>>(row: T): T {
    const copy: Record<string, any> = { ...withoutAdminIds(row) };
    delete copy.suspendReason;
    return copy as T;
}
function withoutAdminIds<T extends Record<string, any> | undefined>(row: T): T {
    if (!row) return row;
    const copy: Record<string, any> = { ...row };
    for (const field of ADMIN_ID_FIELDS) delete copy[field];
    // Review 4 F1: the erasure review records carry the reviewing administrator's id (reviewErasure).
    if (copy.erasureApproval) copy.erasureApproval = withoutReviewer(copy.erasureApproval);
    if (Array.isArray(copy.erasureReviews)) copy.erasureReviews = copy.erasureReviews.map(withoutReviewer);
    return copy as T;
}
function withoutReviewer(review: unknown): unknown {
    if (!review || typeof review !== 'object') return review;
    const copy: Record<string, unknown> = { ...(review as Record<string, unknown>) };
    delete copy.reviewedBy;
    return copy;
}
/** The patient's own subscription row without the administrator's id an admin freeze records on it (review 4 F2). */
function withoutSubscriptionAdminId(row: Record<string, any>): Record<string, any> {
    const copy = { ...row };
    delete copy.adminFrozenBy;
    return copy;
}

export const getProfile = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const dynamicDb = getRegionalClient(region);
    
    const requestedId = req.params.id;
    const requesterId = (req as any).user?.id;
    const isDoctor = (req as any).user?.isDoctor;

    const targetId = requestedId || requesterId;

    // 🟢 PRIVACY GATE: Only the owner or a verified Doctor can view a profile
    if (requestedId && requestedId !== requesterId && !isDoctor) {
        await writeAuditLog(requesterId || "UNKNOWN", targetId, "UNAUTHORIZED_READ_ATTEMPT", "Blocked attempt to read another patient.");
        return res.status(403).json({ error: "HIPAA Violation: Unauthorized access." });
    }

    const response = await dynamicDb.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { patientId: targetId }
    }));

    if (!response.Item) return res.status(404).json({ error: "Profile not found." });

    // 🟢 HIPAA: Decrypt PHI fields before returning to client
    try {
        await decryptOwnFields(response.Item, region);
    } catch { return res.status(503).json({ code: 'PHI_DECRYPTION_UNAVAILABLE', error: 'Protected data is temporarily unavailable.' }); }

    response.Item.avatar = await signAvatarUrl(response.Item.avatar, region, targetId);

    await writeAuditLog(requesterId, targetId, "READ_PROFILE", "Profile accessed", {
        role: isDoctor ? "doctor" : "patient",
        region,
        ipAddress: req.ip
    });

    res.json(forReader(response.Item));
});

/**
 * 3. UPDATE PROFILE (FHIR Sync) - SECURED
 */
export const updateProfile = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const dynamicDb = getRegionalClient(region);

    const requestedId = req.params.id;
    const requesterId = (req as any).user?.id;

    if (requestedId !== requesterId) {
        return res.status(403).json({ error: "Unauthorized to edit this profile." });
    }

    const body = req.body;

    // 🟢 SECURITY FIX: Prevent S3 Avatar Spoofing
    if (body.avatar && typeof body.avatar === 'string') {
        // Phase 4 review 2 #1: only an object directly in the caller's own folder ("contains the caller's id" let
        // another user's key through, which the profile read then signed for download).
        const decision = ownAvatarKey('patient', requesterId, body.avatar);
        if (decision.kind === 'refused') {
            await writeAuditLog(requesterId, requestedId, "SPOOF_ATTEMPT", "Attempted to link external S3 asset", { region, ipAddress: req.ip });
            return res.status(403).json({ error: "Security Violation: Cannot link to another user's avatar." });
        }
        if (decision.kind === 'not-a-key') delete body.avatar;
        else body.avatar = decision.key;
    }

    // 🟢 SECURITY FIX: Removed 'isEmailVerified' to prevent Privilege Escalation
    const allowedUpdates =['name', 'avatar', 'phone', 'address', 'preferences', 'dob', 'fcmToken']; 
    const parts: string[] =[];
    const names: any = {};
    const values: any = {};

    allowedUpdates.forEach(field => {
        if (body[field] !== undefined) {
            parts.push(`#${field} = :${field}`);
            names[`#${field}`] = field;
            values[`:${field}`] = body[field];

            // FHIR Mapping
            if (field === 'name') {
                parts.push("#res.#nm = :fhirName"); // filled with the encrypted name below
                names["#res"] = "resource";
                names["#nm"] = "name";
            }
            if (field === 'dob') {
                parts.push("#res.#bd = :dob");
                names["#res"] = "resource";
                names["#bd"] = "birthDate";
            }
            if (field === 'phone') {
                parts.push("#res.#tel = :telecom"); // filled with the encrypted phone below
                names["#res"] = "resource";
                names["#tel"] = "telecom";
            }
        }
    });

    if (parts.length === 0) return res.status(400).json({ error: "No valid fields to update" });

    // HIPAA: Encrypt PHI fields before writing to DynamoDB
    try {
        const phiFields: Record<string, string> = {};
        if (values[':name']) phiFields.name = values[':name'];
        if (values[':dob']) phiFields.dob = values[':dob'];
        if (values[':phone']) phiFields.phone = values[':phone'];
        if (values[':address']) phiFields.address = values[':address'];
        if (Object.keys(phiFields).length > 0) {
            const encrypted = await encryptPHI(phiFields, region);
            if (encrypted.name) values[':name'] = encrypted.name;
            if (encrypted.dob) values[':dob'] = encrypted.dob;
            if (encrypted.phone) values[':phone'] = encrypted.phone;
            if (encrypted.address) values[':address'] = encrypted.address;
        }
    } catch {
        return res.status(503).json({ code: 'PHI_ENCRYPTION_UNAVAILABLE', error: 'Protected data could not be saved. Please retry later.' });
    }

    // Sync the FHIR resource with the encrypted values, in the shape sign-up stores.
    if (names['#nm']) values[':fhirName'] = [{ use: 'official', text: values[':name'], family: values[':name'], given: [values[':name']] }];
    if (names['#tel']) {
        // D-24: the list is written as a whole. Sign-up without a phone stores the e-mail only, and DynamoDB refuses a
        // path to a second entry that does not exist.
        const current = await dynamicDb.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: requestedId }, ConsistentRead: true }));
        if (!current.Item) return res.status(404).json({ error: 'Profile not found.' });
        const others = (current.Item.resource?.telecom ?? []).filter((entry: any) => entry?.system !== 'phone');
        values[':telecom'] = [...others, ...(values[':phone'] ? [{ system: 'phone', value: values[':phone'], use: 'mobile' }] : [])];
    }

    const now = new Date().toISOString();
    parts.push("#updatedAt = :now", "#res.#meta.#lu = :now");
    names["#updatedAt"] = "updatedAt";
    names["#res"] = "resource"; // Always used above: a photo- or preferences-only update set no other FHIR field.
    names["#meta"] = "meta";
    names["#lu"] = "lastUpdated";
    values[":now"] = now;

    const response = await dynamicDb.send(new UpdateCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { patientId: requestedId },
        UpdateExpression: "SET " + parts.join(", "),
        ConditionExpression: PATIENT_NOT_ERASED.condition,
        ExpressionAttributeNames: { ...names, ...PATIENT_NOT_ERASED.names },
        ExpressionAttributeValues: { ...values, ...PATIENT_NOT_ERASED.values },
        ReturnValues: "ALL_NEW"
    })).catch((error: any) => {
        if (error?.name === 'ConditionalCheckFailedException') return undefined;
        throw error;
    });
    if (!response) return res.status(403).json(ACCOUNT_CLOSING);

    await writeAuditLog(requesterId, requestedId, "UPDATE_PROFILE", "Patient profile updated", {
        region, ipAddress: req.ip
    });

    // Event bus: patient updated
    publishEvent(EventType.PATIENT_UPDATED, { patientId: requestedId, updatedBy: requesterId }, region).catch(() => {});

    const profile: Record<string, any> = { ...response.Attributes };
    // The change is saved: when the values cannot be read back now, the answer leaves the profile out rather than fail.
    const readable = await decryptOwnFields(profile, region).then(() => true, () => false);
    res.json({ message: "Profile updated successfully", ...(readable ? { profile: forReader(profile) } : {}) });
});

/**
 * 4. VERIFY IDENTITY (AI Rekognition)
 */
export const verifyIdentity = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const authUser = (req as any).user;
    
    const { selfieImage, idImage, gender } = req.body;
    if (!authUser?.id || !selfieImage) return res.status(400).json({ error: "Missing identity data" });

    const userId = authUser.id;
    const dynamicDb = getRegionalClient(region); 

    // 🟢 HIPAA FIX: Hardcoded to Patient Table Only (Least Privilege)
    const targetTable = CONFIG.DYNAMO_TABLE;

    const userCheck = await dynamicDb.send(new GetCommand({
        TableName: targetTable,
        Key: { patientId: userId },
        ConsistentRead: true
    }));

    if (!userCheck.Item) {
        return res.status(401).json({ error: "Security Alert: Account no longer exists." });
    }
    // A sign-in from before an erasure stays valid until it expires; it must not put a photo and an identity back.
    const refusal = closedAccount(userCheck.Item);
    if (refusal) return res.status(403).json(refusal);

    // 🟢 HIPAA/GDPR FIX: Strict Pathing & Auto-Delete Tags
    const idCardKey = `patient/${userId}/id_card.jpg`;
    const fileTags = "auto-delete=true"; // Patients trigger the 24h deletion rule

    const regionalS3 = getRegionalS3Client(region);
    const regionalRek = getRegionalRekognitionClient(region);
    const bucketName = regionalBucket(CONFIG.BUCKET_NAME, region);

    const stored: { Key: string; VersionId?: string }[] = [];
    /**
     * The account can be closed while the photos are being checked, and an erasure may already have passed the files. Then
     * exactly the versions written here are removed again. If it is approved after this read, its own file step finds them.
     */
    const withdrawIfClosed = async () => {
        const { Item } = await dynamicDb.send(new GetCommand({ TableName: targetTable, Key: { patientId: userId }, ConsistentRead: true }));
        const closed = closedAccount(Item);
        if (closed) for (const file of stored) await regionalS3.send(new DeleteObjectCommand({ Bucket: bucketName, ...file }));
        return closed;
    };
    const withdrawAndFail = async (error: unknown) => { await withdrawIfClosed(); throw error; };
    if (idImage) {
        const { VersionId } = await regionalS3.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: idCardKey,
            Body: Buffer.from(idImage, 'base64'),
            ContentType: 'image/jpeg',
            Tagging: fileTags
        }));
        stored.push({ Key: idCardKey, VersionId });
    }

    const compareCmd = new CompareFacesCommand({
        SourceImage: { S3Object: { Bucket: bucketName, Name: idCardKey } },
        TargetImage: { Bytes: Buffer.from(selfieImage, 'base64') },
        SimilarityThreshold: 80
    });
    
    const aiResponse = await regionalRek.send(compareCmd).catch(withdrawAndFail);
    if (!aiResponse.FaceMatches || aiResponse.FaceMatches.length === 0) {
        const closed = await withdrawIfClosed();
        if (closed) return res.status(403).json(closed);
        return res.json({ verified: false, message: "Face does not match ID card." });
    }

    const selfieKey = `patient/${userId}/selfie_verified.jpg`;
    const selfie = await regionalS3.send(new PutObjectCommand({
        Bucket: bucketName, Key: selfieKey,
        Body: Buffer.from(selfieImage, 'base64'), ContentType: 'image/jpeg'
    })).catch(withdrawAndFail);
    stored.push({ Key: selfieKey, VersionId: selfie.VersionId });

    const kept = await dynamicDb.send(new UpdateCommand({
        TableName: targetTable,
        Key: { patientId: userId },
        UpdateExpression: "set avatar = :a, isIdentityVerified = :v, identityStatus = :s, #g = :g, #res.#gen = :g",
        ConditionExpression: PATIENT_OPEN.condition,
    ExpressionAttributeNames: { 
        ...PATIENT_OPEN.names,
        "#g": "gender",
        "#res": "resource",
        "#gen": "gender"
    },
    ExpressionAttributeValues: { 
        ...PATIENT_OPEN.values,
        ':a': selfieKey, ':v': true, ':s': "VERIFIED", ':g': gender }
    })).then(() => true, (error: any) => {
        if (error?.name === 'ConditionalCheckFailedException') return false;
        return withdrawAndFail(error);
    });
    if (!kept) {
        return res.status(403).json(await withdrawIfClosed() ?? ACCOUNT_CLOSING);
    }

    await writeAuditLog(userId, userId, "IDENTITY_VERIFIED", "Patient AI facial biometric match successful", {
        region, ipAddress: req.ip
    });

    return res.json({ verified: true, message: "Identity Verified" });
});

/**
 * 5. DELETE PROFILE (GDPR Right to be Forgotten)
 */
/**
 * 5. DELETE PROFILE (GDPR Right to be Forgotten)
 */
export const deleteProfile = catchAsync(async (req: Request, res: Response) => {
    const identity = (req as any).user;
    if (!identity?.id || !identity.region) return res.status(401).json({ error: 'Unauthorized' });
    const config = getPrivacySettings();
    const normalized = String(identity.region).toUpperCase();
    const region = normalized === 'EU' || identity.region === config.euRegion ? 'EU'
        : normalized === 'US' || identity.region === config.usRegion ? 'US' : null;
    if (!region) return res.status(400).json({ error: 'Unsupported authenticated region' });
    const userId = req.params.patientId || identity.id;
    if (userId !== identity.id && identity.isAdmin !== true) return res.status(403).json({ error: 'Forbidden' });
    const rawDb = getRegionalClient(region);
    const dynamicDb = completePrivacyClient(rawDb, config);
    const userCheck = await rawDb.send(new GetCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: userId }, ConsistentRead: true }));
    if (!userCheck.Item) return res.status(404).json({ error: 'Patient not found' });
    const previous = userCheck.Item.erasure;
    if (previous?.state === 'COMPLETED') return res.json({ status: 'ERASED_WITH_RETENTION', requestId: previous.requestId });
    const requestId = previous?.requestId || randomUUID();
    const approved = previous && userCheck.Item.erasureApproval?.requestId === previous.requestId
        && config.executionEnabled && userCheck.Item.erasureApproval?.decision === 'APPROVED'
        && userCheck.Item.erasureApproval?.policyVersion === config.policyVersion && !userCheck.Item.legalHold;
    const progress: ErasureProgress = previous || { requestId, requestedAt: new Date().toISOString(), completed: [], state: 'REVIEW_REQUIRED' };
    if (!approved) {
        if (previous) return res.status(previous.state === 'IN_PROGRESS' ? 409 : 202).json({ status: previous.state === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'REVIEW_REQUIRED', requestId });
        try {
        await rawDb.send(new UpdateCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: userId },
            UpdateExpression: 'SET erasure = :progress REMOVE #ttl', ExpressionAttributeNames: { '#ttl': 'ttl' },
            ConditionExpression: 'attribute_exists(patientId) AND attribute_not_exists(erasure) AND attribute_not_exists(erasureOwner)',
            ExpressionAttributeValues: { ':progress': { ...progress, state: 'REVIEW_REQUIRED' } } }));
        } catch (error: any) {
            if (error.name === 'ConditionalCheckFailedException') return res.status(409).json({ status: 'REQUEST_CHANGED' });
            throw error;
        }
        return res.status(202).json({ status: 'REVIEW_REQUIRED', requestId });
    }
    // An upload that began before the approval may still be storing its file. The status is the one the apps know for waiting.
    const settledAt = Date.parse(userCheck.Item.erasureApproval.reviewedAt ?? progress.requestedAt) + config.uploadSettleSeconds * 1000;
    const waitSeconds = Math.ceil((settledAt - Date.now()) / 1000);
    if (waitSeconds > 0) return res.status(202).set('Retry-After', String(waitSeconds)).json({ status: 'REVIEW_REQUIRED', approved: true, requestId, retryAfterSeconds: waitSeconds });
    const owner = randomUUID();
    const now = Date.now();
    try {
        await rawDb.send(new UpdateCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: userId },
            UpdateExpression: 'SET erasure = :progress, erasureOwner = :owner, erasureLeaseUntil = :lease REMOVE #ttl',
            ConditionExpression: '(attribute_not_exists(erasureLeaseUntil) OR erasureLeaseUntil < :now) AND erasure.requestId = :request AND erasureApproval.requestId = :request AND erasureApproval.decision = :approved AND erasureApproval.policyVersion = :policy AND (attribute_not_exists(legalHold) OR legalHold = :false) AND erasure.#state <> :completed',
            // :completed: another worker may have finished between the read above and this claim.
            ExpressionAttributeNames: { '#ttl': 'ttl', '#state': 'state' },
            ExpressionAttributeValues: { ':progress': { ...progress, state: 'IN_PROGRESS' }, ':owner': owner, ':lease': now + config.leaseSeconds * 1000, ':now': now, ':approved': 'APPROVED', ':policy': config.policyVersion, ':false': false, ':request': requestId, ':completed': 'COMPLETED' } }));
    } catch (error: any) {
        if (error.name === 'ConditionalCheckFailedException') return res.status(409).json({ status: 'IN_PROGRESS', requestId });
        throw error;
    }
    const persist = async (value: ErasureProgress) => {
        await rawDb.send(new UpdateCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: userId },
            UpdateExpression: 'SET erasure = :progress, erasureLeaseUntil = :lease', ConditionExpression: 'erasureOwner = :owner',
            ExpressionAttributeValues: { ':progress': JSON.parse(JSON.stringify(value)), ':owner': owner, ':lease': Date.now() + config.leaseSeconds * 1000 } }));
    };
    const workflow = new ErasureWorkflow(progress, persist);
// T8-87: the subject's own WebSocket connection rows, found by index and deleted one by one, each only if it still
// belongs to the subject. Run in the chat stage and again after the identity stage, because a sign-in ticket issued
// shortly before the erasure (or a still-valid access token) can open a connection meanwhile. Sign-in tickets
// (ticket#<hash>) are not looked up: the key is the hash of a secret the server never keeps. A ticket is valid for
// at most WS_TICKET_LIFETIME_SECONDS (<= 300 s, checked when used); its stored row (subjectId, role, jurisdiction)
// is removed by the table TTL on ticketExpiresAt, which DynamoDB applies within days of expiry, and only while TTL
// is enabled on the table (release precondition). No Scan or BatchWrite on this table.
const eraseConnectionRows = async () => {
    const connections = await dynamicDb.send(new QueryCommand({ TableName: TABLE_NAMES.chatConnections,
        IndexName: 'UserIdIndex', KeyConditionExpression: 'userId = :uid', ExpressionAttributeValues: { ':uid': userId } }));
    for (const connection of connections.Items || []) {
        if (typeof connection.connectionId !== 'string' || connection.connectionId.startsWith('ticket#')) continue;
        try {
            await dynamicDb.send(new DeleteCommand({ TableName: TABLE_NAMES.chatConnections, Key: { connectionId: connection.connectionId },
                ConditionExpression: 'userId = :uid', ExpressionAttributeValues: { ':uid': userId } }));
        } catch (error: any) {
            // Already gone, or the key now holds another user's row: nothing of the subject's is left there.
            if (error?.name !== 'ConditionalCheckFailedException') throw error;
        }
    }
};
    let completed = false;
    try {
// First, so that a provider failure stops the erasure before anything is removed. Bookings and subscriptions use one
// provider account (one webhook serves both).
const erasureStripe = async (parameterPath: string) => {
    const key = await getSSMParameter(parameterPath, region, true);
    // The lookup also answers "nothing" when the store is throttled or refuses, so a missing key proves nothing.
    if (!key) throw new Error('PRIVACY_PAYMENT_PROVIDER_REQUIRED');
    assertStripeKeyAllowed(key);
    return new Stripe(key);
};
await workflow.stage('subscription', async () => {
    const stored = (await rawDb.send(new GetCommand({ TableName: setting('TABLE_SUBSCRIPTIONS'), Key: { patientId: userId }, ConsistentRead: true }))).Item;
    // Asked even without a stored row: a subscription on an unknown price is acknowledged without one.
    const stripe = await erasureStripe(setting('SUBSCRIPTION_STRIPE_PARAMETER_PATH'));
    const ended = await endErasedPatientSubscriptions(stripe, userId, stored?.stripeCustomerId, config.maxPages);
    if (ended > 0) await writeAuditLog(userId, userId, 'ERASURE_SUBSCRIPTION_ENDED', `Subscriptions ended at the provider: ${ended}`, { region });
});
// Money that a failed refund still owes this person: without the account nobody could reach them (docs/OPERATIONS.md). After the
// subscription, so that no more is charged meanwhile, and on every run: a refund made by an earlier run can fail days later.
await workflow.check('refund-owed', async () => {
    const bills = await allItems(dynamicDb, startKey => new QueryCommand({ TableName: setting('TABLE_TRANSACTIONS'), IndexName: 'PatientIndex',
        KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId }, ExclusiveStartKey: startKey }));
    if (bills.some(bill => Number(bill.refundOwedMinor) > 0)) throw new Error('PRIVACY_REFUND_OWED');
});
await workflow.stage('appointments', async () => {

    let stripe: Stripe | undefined;
    const apptQuery = await dynamicDb.send(new QueryCommand({
        TableName: setting("TABLE_APPOINTMENTS"),
        IndexName: "PatientIndex",
        KeyConditionExpression: "patientId = :pid",
        ExpressionAttributeValues: { ":pid": userId }
    }));
    const appointments = apptQuery.Items || [];
    // Upcoming as of the approval, which every retry shares: visits held between the request and the approval stay.
    const nowMs = Date.parse(userCheck.Item!.erasureApproval.reviewedAt ?? progress.requestedAt);
    if (!Number.isFinite(nowMs)) throw new Error('PRIVACY_INVALID_REQUEST_TIME');
    for (const apt of appointments) {
        const aptTimeMs = new Date(apt.timeSlot).getTime();
        const isFuture = aptTimeMs > nowMs;
        // A visit that took place, is taking place or was already cancelled or refunded is never refunded here.
        const isOpen = !/^(?:COMPLETED|IN_PROGRESS|CANCELLED|REFUNDED)/.test(String(apt.status));
        // GDPR Anonymization for FHIR Resource
        const fhirResource = apt.resource || {};
        fhirResource.name = [{ use: "official", text: ERASED_MARKER }];
        if (Array.isArray(fhirResource.participant)) {
            (fhirResource.participant || []).forEach((p: any) => {
                if (p.actor?.reference === `Patient/${userId}`) {
                    p.actor.display = ERASED_MARKER;
                }
            });
        }
            // 4. GDPR: Delete Google Calendar event (patient name visible on doctor's calendar)
            if (apt.googleEventId && apt.doctorId) {
                try {
                    const doctorRecord = await dynamicDb.send(new GetCommand({
                        TableName: CONFIG.DOCTOR_TABLE,
                        Key: { doctorId: apt.doctorId },
                        ProjectionExpression: 'googleRefreshToken'
                    }));
                    const storedToken = doctorRecord.Item?.googleRefreshToken;
                    if (!storedToken) throw new Error('PRIVACY_CALENDAR_ACCESS_REQUIRED');
                    if (storedToken) {
                        const refreshToken = await decryptToken(storedToken, region);
                        const tokenRes = await axios.post<{
                            access_token: string;
                        }>('https://oauth2.googleapis.com/token', {
                            client_id: process.env.GOOGLE_CLIENT_ID,
                            client_secret: process.env.GOOGLE_CLIENT_SECRET,
                            refresh_token: refreshToken,
                            grant_type: 'refresh_token'
                        });
                        await axios.delete(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${apt.googleEventId}`, { headers: { Authorization: `Bearer ${tokenRes.data.access_token}` } });
                        safeLog(`[GDPR] Deleted Google Calendar event ${apt.googleEventId} for appointment ${apt.appointmentId}`);
                    }
                }
                catch (calErr: any) {
                    if (![404, 410].includes(calErr.response?.status)) throw calErr;
                }
            }
        if (isFuture && isOpen) {
            // 1. Refund the future appointment
            let refundId = "NOT_APPLICABLE";
            if (apt.paymentId && apt.paymentId !== "TEST_MODE" && ['paid', 'partially_refunded'].includes(apt.paymentStatus)) {
                // The provider returns what has not been returned yet, as for a cancelled visit.
                stripe ??= await erasureStripe(setting('BILLING_STRIPE_PARAMETER_PATH'));
                {
                    const refund = await obtainErasureRefund(stripe, apt.paymentId, apt.appointmentId, requestId, config.maxPages);
                    refundId = refund.id;
                    // Ledger Entry for Refund
                    await dynamicDb.send(new PutCommand({
                        TableName: setting("TABLE_TRANSACTIONS"),
                        Item: {
                            billId: `erasure-refund-${apt.appointmentId}`, referenceId: apt.appointmentId,
                            patientId: userId, doctorId: apt.doctorId || "UNKNOWN",
                            type: "REFUND", amount: -(refund.amount / 100),
                            currency: "USD", status: "PROCESSED",
                            createdAt: new Date().toISOString(), description: "GDPR Account Deletion Auto-Refund"
                        }
                    }));
                }
            }
            // 3. Remove Doctor Lock so another patient can book this slot
            if (apt.doctorId && apt.timeSlot) {
                {
                    const lockKey = `${apt.doctorId}#${apt.timeSlot}`;
                    await dynamicDb.send(new DeleteCommand({
                        TableName: setting("TABLE_LOCKS"),
                        Key: { lockId: lockKey }
                    }));
                }
            }
            // 2. Cancel the appointment & anonymize
            fhirResource.status = "cancelled";
            (fhirResource.participant || []).forEach((p: any) => p.status = "declined");
            await dynamicDb.send(new UpdateCommand({
                TableName: setting("TABLE_APPOINTMENTS"),
                Key: { appointmentId: apt.appointmentId },
                UpdateExpression: "SET #s = :s, refundId = :r, patientName = :anon, patientAvatar = :null, patientAge = :null, #res = :resource, lastUpdated = :now",
                ExpressionAttributeNames: { "#s": "status", "#res": "resource" },
                ExpressionAttributeValues: {
                    ":s": "CANCELLED", ":r": refundId, ":anon": ERASED_MARKER, ":null": null, ":resource": fhirResource, ":now": new Date().toISOString()
                }
            }));

        }
        else {
            // Just Anonymize past/completed appointments (Don't refund, just strip PII for GDPR)
            await dynamicDb.send(new UpdateCommand({
                TableName: setting("TABLE_APPOINTMENTS"),
                Key: { appointmentId: apt.appointmentId },
                UpdateExpression: "SET patientName = :anon, patientAvatar = :null, patientAge = :null, #res = :resource, lastUpdated = :now",
                ExpressionAttributeNames: { "#res": "resource" },
                ExpressionAttributeValues: {
                    ":anon": ERASED_MARKER, ":null": null, ":resource": fhirResource, ":now": new Date().toISOString()
                }
            }));
        }
        // 🟢 BIGQUERY PUSH (Runs for every appointment after DB is updated)

    }

});
await workflow.stage('analytics', async () => {
await deleteBigQueryPatientData(userId, region, requestId);
});
await workflow.stage('chat', async () => {

    let chatLastKey: any = undefined;
    do {
        const chatScan = await dynamicDb.send(new ScanCommand({
            TableName: TABLE_NAMES.chatHistory,
            FilterExpression: 'senderId = :uid OR recipientId = :uid',
            ExpressionAttributeValues: { ':uid': userId },
            ...(chatLastKey ? { ExclusiveStartKey: chatLastKey } : {})
        }));
        const chatItems = chatScan.Items || [];
        for (let i = 0; i < chatItems.length; i += 25) {
            const batch = chatItems.slice(i, i + 25).map((item: any) => ({
                DeleteRequest: { Key: { conversationId: item.conversationId, timestamp: item.timestamp } }
            }));
            await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [TABLE_NAMES.chatHistory]: batch } }));
        }
        chatLastKey = chatScan.LastEvaluatedKey;
    } while (chatLastKey);
    await eraseConnectionRows();
    // Granular GDPR audit for chat history erasure
    {
        await writeAuditLog(userId, userId, "GDPR_CHAT_ERASURE", "Chat history deleted under GDPR Art. 17 right to erasure", { region });
    }

});
// T4-3: the health assistant keeps raw messages (90-day TTL) and daily usage per patient: deleted on erasure.
const eraseAssistantRows = async () => {
    for (const table of [PATIENT_ROWS_TABLES.chatbotSessions, PATIENT_ROWS_TABLES.chatbotUsage]) {
        const rows = await allItems(dynamicDb, startKey => patientRowsCommand(table, userId, { startKey }));
        for (const row of rows) {
            if (row.patientId !== userId) continue;
            await dynamicDb.send(new DeleteCommand({ TableName: patientRowsTableName(table), Key: rowPrimaryKey(table, row) }));
        }
    }
};
await workflow.stage('chatbot', eraseAssistantRows);
await workflow.stage('graph', async () => {

    const graphQuery = await dynamicDb.send(new QueryCommand({
        TableName: setting("TABLE_GRAPH"),
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `PATIENT#${userId}` }
    }));
    const graphItems = graphQuery.Items || [];
    for (let i = 0; i < graphItems.length; i += 25) {
        const batch = graphItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { PK: item.PK, SK: item.SK } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [setting("TABLE_GRAPH")]: batch } }));
    }

});
await workflow.stage('reverse-graph', async () => {

    const reverseGraphScan = await dynamicDb.send(new ScanCommand({
        TableName: setting("TABLE_GRAPH"),
        FilterExpression: 'SK = :patientSk',
        ExpressionAttributeValues: { ':patientSk': `PATIENT#${userId}` }
    }));
    const reverseItems = reverseGraphScan.Items || [];
    for (let i = 0; i < reverseItems.length; i += 25) {
        const batch = reverseItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { PK: item.PK, SK: item.SK } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [setting("TABLE_GRAPH")]: batch } }));
    }

});
await workflow.stage('prescriptions', async () => {

    const rxQuery = await dynamicDb.send(new QueryCommand({
        TableName: requiredResourceName('TABLE_PRESCRIPTIONS'),
        IndexName: 'PatientIndex',
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    // Delete prescription PDFs from S3 before anonymizing
    {
        const regionalS3 = getRegionalS3Client(region);
        const isEU = region.toUpperCase() === 'EU';
        const rxBucket = isEU
            ? (setting("S3_BUCKET_PRESCRIPTIONS_EU"))
            : (setting("S3_BUCKET_PRESCRIPTIONS_US"));
        for (const rx of (rxQuery.Items || [])) {
            await deleteS3ObjectVersions(regionalS3, rxBucket, `prescriptions/${rx.prescriptionId}.pdf`);
        }
        safeLog(`[GDPR] Deleted ${(rxQuery.Items || []).length} prescription PDFs (all versions) for patient ${userId}`);
    }
    for (const rx of (rxQuery.Items || [])) {
        await dynamicDb.send(new UpdateCommand({
            TableName: requiredResourceName('TABLE_PRESCRIPTIONS'),
            Key: { prescriptionId: rx.prescriptionId },
            UpdateExpression: 'SET patientName = :anon, lastUpdated = :now',
            ExpressionAttributeValues: { ':anon': ERASED_MARKER, ':now': new Date().toISOString() }
        }));
    }

});
await workflow.stage('mpi', async () => {

    const mpiQuery = await dynamicDb.send(new ScanCommand({
        TableName: patientRowsTableName(PATIENT_ROWS_TABLES.mpiLinks),
        FilterExpression: 'sourcePatientId = :pid OR targetPatientId = :pid',
        ExpressionAttributeValues: { ':pid': userId },
        ConsistentRead: true
    }));
    const mpiItems = mpiQuery.Items || [];
    for (let i = 0; i < mpiItems.length; i += 25) {
        const batch = mpiItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: rowPrimaryKey(PATIENT_ROWS_TABLES.mpiLinks, item) }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [patientRowsTableName(PATIENT_ROWS_TABLES.mpiLinks)]: batch } }));
    }

});
await workflow.stage('allergies', async () => {

    const allergyQuery = await dynamicDb.send(new QueryCommand({
        TableName: setting("TABLE_ALLERGIES"),
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    const allergyItems = allergyQuery.Items || [];
    for (let i = 0; i < allergyItems.length; i += 25) {
        const batch = allergyItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { patientId: item.patientId, allergyId: item.allergyId } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [setting("TABLE_ALLERGIES")]: batch } }));
    }

});
await workflow.stage('immunizations', async () => {

    const immunQuery = await dynamicDb.send(new QueryCommand({
        TableName: setting("TABLE_IMMUNIZATIONS"),
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    const immunItems = immunQuery.Items || [];
    for (let i = 0; i < immunItems.length; i += 25) {
        const batch = immunItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { patientId: item.patientId, immunizationId: item.immunizationId } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [setting("TABLE_IMMUNIZATIONS")]: batch } }));
    }

});
await workflow.stage('care-plans', async () => {

    const cpQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.carePlans, userId));
    const cpItems = cpQuery.Items || [];
    for (let i = 0; i < cpItems.length; i += 25) {
        const batch = cpItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: rowPrimaryKey(PATIENT_ROWS_TABLES.carePlans, item) }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [patientRowsTableName(PATIENT_ROWS_TABLES.carePlans)]: batch } }));
    }

});
await workflow.stage('labs', async () => {

    const labQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.labOrders, userId));
    for (const lab of (labQuery.Items || [])) {
        await dynamicDb.send(new UpdateCommand({
            TableName: patientRowsTableName(PATIENT_ROWS_TABLES.labOrders),
            Key: rowPrimaryKey(PATIENT_ROWS_TABLES.labOrders, lab),
            UpdateExpression: 'SET patientName = :anon, patientDob = :null, patientGender = :null, lastUpdated = :now',
            ExpressionAttributeValues: { ':anon': ERASED_MARKER, ':null': null, ':now': new Date().toISOString() }
        }));
    }

});
await workflow.stage('referrals', async () => {

    const refQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.referrals, userId));
    for (const ref of (refQuery.Items || [])) {
        await dynamicDb.send(new UpdateCommand({
            TableName: patientRowsTableName(PATIENT_ROWS_TABLES.referrals),
            Key: rowPrimaryKey(PATIENT_ROWS_TABLES.referrals, ref),
            UpdateExpression: 'SET patientName = :anon, lastUpdated = :now',
            ExpressionAttributeValues: { ':anon': ERASED_MARKER, ':now': new Date().toISOString() }
        }));
    }

});
await workflow.stage('medications', async () => {

    const reconQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.medicationReconciliations, userId));
    for (const recon of (reconQuery.Items || [])) {
        await dynamicDb.send(new UpdateCommand({
            TableName: patientRowsTableName(PATIENT_ROWS_TABLES.medicationReconciliations),
            Key: rowPrimaryKey(PATIENT_ROWS_TABLES.medicationReconciliations, recon),
            UpdateExpression: 'SET patientName = :anon, lastUpdated = :now',
            ExpressionAttributeValues: { ':anon': ERASED_MARKER, ':now': new Date().toISOString() }
        }));
    }

});
await workflow.stage('vitals', async () => {

    const vitalsQuery = await dynamicDb.send(new QueryCommand({
        TableName: setting("DYNAMO_TABLE_VITALS"),
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    const vitalsItems = vitalsQuery.Items || [];
    for (let i = 0; i < vitalsItems.length; i += 25) {
        const batch = vitalsItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { patientId: item.patientId, timestamp: item.timestamp } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [setting("DYNAMO_TABLE_VITALS")]: batch } }));
    }
    safeLog(`[GDPR] Deleted ${vitalsItems.length} vitals records for patient ${userId}`);

});
await workflow.stage('ehr', async () => {

    const ehrQuery = await dynamicDb.send(new QueryCommand({
        TableName: TABLE_NAMES.ehr,
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    const ehrItems = ehrQuery.Items || [];
    for (let i = 0; i < ehrItems.length; i += 25) {
        const batch = ehrItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { patientId: item.patientId, recordId: item.recordId } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [TABLE_NAMES.ehr]: batch } }));
    }
    safeLog(`[GDPR] Deleted ${ehrItems.length} health records for patient ${userId}`);

});
await workflow.stage('sdoh', async () => {

    const sdohQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.sdohAssessments, userId));
    const sdohItems = sdohQuery.Items || [];
    for (let i = 0; i < sdohItems.length; i += 25) {
        const batch = sdohItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: rowPrimaryKey(PATIENT_ROWS_TABLES.sdohAssessments, item) }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [patientRowsTableName(PATIENT_ROWS_TABLES.sdohAssessments)]: batch } }));
    }
    safeLog(`[GDPR] Deleted ${sdohItems.length} SDOH assessments for patient ${userId}`);

});
await workflow.stage('eligibility', async () => {

    const eligQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.eligibilityChecks, userId));
    const eligItems = eligQuery.Items || [];
    for (let i = 0; i < eligItems.length; i += 25) {
        const batch = eligItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: rowPrimaryKey(PATIENT_ROWS_TABLES.eligibilityChecks, item) }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [patientRowsTableName(PATIENT_ROWS_TABLES.eligibilityChecks)]: batch } }));
    }
    safeLog(`[GDPR] Deleted ${eligItems.length} eligibility checks for patient ${userId}`);

});
await workflow.stage('prior-authorization', async () => {

    const priorAuthQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.priorAuthorizations, userId));
    const priorAuthItems = priorAuthQuery.Items || [];
    for (let i = 0; i < priorAuthItems.length; i += 25) {
        const batch = priorAuthItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: rowPrimaryKey(PATIENT_ROWS_TABLES.priorAuthorizations, item) }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [patientRowsTableName(PATIENT_ROWS_TABLES.priorAuthorizations)]: batch } }));
    }
    safeLog(`[GDPR] Deleted ${priorAuthItems.length} prior auth records for patient ${userId}`);

});
await workflow.stage('video-sessions', async () => {

    const videoQuery = await dynamicDb.send(new ScanCommand({
        TableName: setting("TABLE_SESSIONS"),
        FilterExpression: 'contains(participantIds, :uid) OR patientId = :uid',
        ExpressionAttributeValues: { ':uid': userId }
    }));
    for (const session of (videoQuery.Items || [])) {
        await dynamicDb.send(new DeleteCommand({
            TableName: patientRowsTableName(PATIENT_ROWS_TABLES.videoSessions),
            Key: rowPrimaryKey(PATIENT_ROWS_TABLES.videoSessions, session)
        }));
    }
    safeLog(`[GDPR] Deleted ${(videoQuery.Items || []).length} video sessions for patient ${userId}`);

});
await workflow.stage('blue-button', async () => {

    const bbQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.blueButtonConnections, userId));
    for (const conn of (bbQuery.Items || [])) {
        await dynamicDb.send(new DeleteCommand({
            TableName: patientRowsTableName(PATIENT_ROWS_TABLES.blueButtonConnections),
            Key: rowPrimaryKey(PATIENT_ROWS_TABLES.blueButtonConnections, conn)
        }));
    }
    safeLog(`[GDPR] Deleted ${(bbQuery.Items || []).length} Blue Button connections for patient ${userId}`);

});
await workflow.stage('exports', async () => {

    const exportQuery = await dynamicDb.send(new ScanCommand({
        TableName: setting("TABLE_EXPORTS"),
        FilterExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    for (const exp of (exportQuery.Items || [])) {
        await dynamicDb.send(new DeleteCommand({
            TableName: setting("TABLE_EXPORTS"),
            Key: { exportId: exp.exportId }
        }));
    }
    safeLog(`[GDPR] Deleted ${(exportQuery.Items || []).length} export jobs for patient ${userId}`);

});
await workflow.stage('reminders', async () => {

    const reminderQuery = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.reminders, userId));
    for (const rem of (reminderQuery.Items || [])) {
        await dynamicDb.send(new DeleteCommand({
            TableName: patientRowsTableName(PATIENT_ROWS_TABLES.reminders),
            Key: rowPrimaryKey(PATIENT_ROWS_TABLES.reminders, rem)
        }));
    }
    safeLog(`[GDPR] Deleted ${(reminderQuery.Items || []).length} reminders for patient ${userId}`);

});
await workflow.stage('hl7', async () => {

    const hl7Scan = await dynamicDb.send(new ScanCommand({
        TableName: TABLE_NAMES.hl7Messages,
        FilterExpression: 'contains(#raw, :uid)',
        ExpressionAttributeNames: { '#raw': 'raw' },
        ExpressionAttributeValues: { ':uid': userId }
    }));
    for (const msg of (hl7Scan.Items || [])) {
        await dynamicDb.send(new DeleteCommand({
            TableName: TABLE_NAMES.hl7Messages,
            Key: { messageId: msg.messageId }
        }));
    }
    safeLog(`[GDPR] Deleted ${(hl7Scan.Items || []).length} HL7 messages for patient ${userId}`);

});
await workflow.stage('recordings', async () => {
    const storage = getRegionalS3Client(region);
    const bucket = regionalBucket(setting('RECORDING_BUCKET'), region);
    const appointments = await dynamicDb.send(new QueryCommand({ TableName: setting('TABLE_APPOINTMENTS'), IndexName: 'PatientIndex', KeyConditionExpression: 'patientId = :id', ExpressionAttributeValues: { ':id': userId } }));
    for (const appointment of appointments.Items || []) await eraseS3Versions(storage, bucket, `recordings/${appointment.appointmentId}/`, config);
});
await workflow.stage('dicom-images', async () => {
    const storage = getRegionalS3Client(region);
    const bucket = regionalBucket(setting('BUCKET_NAME_DICOM'), region);
    // patient/: where the imaging service puts scans, previews and reports. The other two are from before it.
    for (const folder of ['patient', 'dicom', 'dicom-de-identified']) await eraseS3Versions(storage, bucket, `${folder}/${userId}/`, config);
});
await workflow.stage('dicom-metadata', async () => {

    const dicomMetaQuery = await dynamicDb.send(new QueryCommand({
        TableName: TABLE_NAMES.dicomStudies,
        KeyConditionExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    const dicomMetaItems = dicomMetaQuery.Items || [];
    for (let i = 0; i < dicomMetaItems.length; i += 25) {
        const batch = dicomMetaItems.slice(i, i + 25).map((item: any) => ({
            DeleteRequest: { Key: { patientId: item.patientId, studyInstanceUID: item.studyInstanceUID } }
        }));
        await dynamicDb.send(new BatchWriteCommand({ RequestItems: { [TABLE_NAMES.dicomStudies]: batch } }));
    }
    safeLog(`[GDPR] Deleted ${dicomMetaItems.length} DICOM metadata entries for patient ${userId}`);

});
await workflow.stage('ecr', async () => {

    const ecrScan = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.ecrReports, userId));
    const ecrTable = patientRowsTableName(PATIENT_ROWS_TABLES.ecrReports);
    for (const ecr of (ecrScan.Items || [])) {
        // patientId is part of this table's key, so the report moves to an anonymized key in one transaction.
        await dynamicDb.send(new TransactWriteCommand({ TransactItems: [
            { Put: { TableName: ecrTable, Item: { ...ecr, patientId: ERASED_MARKER, lastUpdated: new Date().toISOString() },
                ConditionExpression: 'attribute_not_exists(reportId)' } },
            { Delete: { TableName: ecrTable, Key: rowPrimaryKey(PATIENT_ROWS_TABLES.ecrReports, ecr) } },
        ] }));
    }
    safeLog(`[GDPR] Anonymized ${(ecrScan.Items || []).length} eCR reports for patient ${userId}`);

});
await workflow.stage('elr', async () => {

    const elrScan = await dynamicDb.send(new ScanCommand({
        TableName: setting("TABLE_ELR"),
        FilterExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    for (const elr of (elrScan.Items || [])) {
        await dynamicDb.send(new UpdateCommand({
            TableName: setting("TABLE_ELR"),
            Key: { reportId: elr.reportId },
            UpdateExpression: 'SET patientId = :anon, patientName = :anon, patientDob = :null, patientGender = :null, lastUpdated = :now',
            ExpressionAttributeValues: { ':anon': ERASED_MARKER, ':null': null, ':now': new Date().toISOString() }
        }));
    }
    safeLog(`[GDPR] Anonymized ${(elrScan.Items || []).length} ELR reports for patient ${userId}`);

});
await workflow.stage('transactions', async () => {

    const txScan = await dynamicDb.send(new ScanCommand({
        TableName: setting("TABLE_TRANSACTIONS"),
        FilterExpression: 'patientId = :pid',
        ExpressionAttributeValues: { ':pid': userId }
    }));
    // Delete receipt PDFs from S3 before anonymizing (keyed by billId)
    {
        const regionalS3 = getRegionalS3Client(region);
        const isEU = region.toUpperCase() === 'EU';
        const receiptBucket = isEU
            ? (setting("S3_BUCKET_UPLOADS_EU"))
            : (setting("S3_BUCKET_UPLOADS"));
        for (const tx of (txScan.Items || [])) {
            await deleteS3ObjectVersions(regionalS3, receiptBucket, `receipts/${tx.billId}.pdf`);
        }
        // Cancellation and on-demand receipts are keyed by paymentId (or appointmentId when unpaid), not by ledger billId.
        // TEST_MODE is a shared legacy key that no single subject owns, so it is never deleted on a subject's behalf.
        const appointmentReceipts = await dynamicDb.send(new QueryCommand({ TableName: setting('TABLE_APPOINTMENTS'), IndexName: 'PatientIndex', KeyConditionExpression: 'patientId = :id', ExpressionAttributeValues: { ':id': userId } }));
        const receiptIds = new Set<string>();
        let sharedTestModeReceipts = 0;
        for (const apt of appointmentReceipts.Items || []) {
            receiptIds.add(apt.appointmentId);
            if (apt.paymentId === 'TEST_MODE') sharedTestModeReceipts++;
            else if (apt.paymentId) receiptIds.add(apt.paymentId);
        }
        for (const id of receiptIds) await deleteS3ObjectVersions(regionalS3, receiptBucket, `receipts/${id}.pdf`);
        // The shared key may still hold this subject's last receipt, so a person reconciles it; the log names no subject.
        if (sharedTestModeReceipts > 0) {
            safeError(`[GDPR] Operator reconciliation required: shared receipts/TEST_MODE.pdf in the ${region} receipt bucket may hold an erased subject's receipt (${sharedTestModeReceipts} appointment(s)); it was not deleted`);
        }
        safeLog(`[GDPR] Deleted ${(txScan.Items || []).length + receiptIds.size} receipt PDFs (all versions) for patient ${userId}`);
    }
    for (const tx of (txScan.Items || [])) {
        await dynamicDb.send(new UpdateCommand({
            TableName: setting("TABLE_TRANSACTIONS"),
            Key: { billId: tx.billId },
            UpdateExpression: 'SET patientId = :anon, lastUpdated = :now',
            ExpressionAttributeValues: { ':anon': ERASED_MARKER, ':now': new Date().toISOString() }
        }));
    }
    safeLog(`[GDPR] Anonymized ${(txScan.Items || []).length} transactions for patient ${userId}`);

});
await workflow.stage('analytics-dlq', async () => {

    // The analytics dead-letter store per region: DLQ_BUCKET (US) and DLQ_BUCKET_EU, both required. The value 'none'
    // states that the region has no such store; it is recorded in the audit trail. A missing setting fails the stage.
    // The legacy stream-to-BigQuery function (deleted Feb 2026) wrote failed prescription rows to failed-inserts/ in
    // the US data-lake bucket; nothing writes an EU one (found 2026-12-12, T8-87; the former '<name>-eu' never existed).
    const isEU = region.toUpperCase() === 'EU';
    const dlqBucketName = setting(isEU ? 'DLQ_BUCKET_EU' : 'DLQ_BUCKET');
    if (dlqBucketName === 'none') {
        await writeAuditLog(userId, userId, 'GDPR_DLQ_NOT_PRESENT', 'No analytics dead-letter store configured for this region', { region });
        return;
    }
    const regionalS3 = getRegionalS3Client(region);
    const hashedPatientId = createHash('sha256')
        .update(userId + requiredEnv('HIPAA_SALT')).digest('hex');
    await eraseSubjectDlqVersions(regionalS3, dlqBucketName, 'failed/', [userId, hashedPatientId], config);
    await eraseSubjectDlqVersions(regionalS3, dlqBucketName, 'failed-inserts/', [userId, hashedPatientId], config);

});
await workflow.stage('biometrics', async () => {

    const regionalS3 = getRegionalS3Client(region);
    const bucketName = regionalBucket(CONFIG.BUCKET_NAME, region);
    await eraseS3Versions(regionalS3, bucketName, `patient/${userId}/`, config);

});
await workflow.stage('ehr-objects', async () => {
    const storage = getRegionalS3Client(region);
    // Where the doctor service signs uploads to (ehr.controller getUploadUrl). Until 2026-12-23 only the second place was
    // cleared, which nothing writes to any more, so every uploaded document stayed.
    await eraseS3Versions(storage, setting(region === 'EU' ? 'EHR_BUCKET_EU' : 'EHR_BUCKET_US'), `${userId}/`, config);
    await eraseS3Versions(storage, setting(region === 'EU' ? 'S3_BUCKET_UPLOADS_EU' : 'S3_BUCKET_UPLOADS'), `ehr/${userId}/`, config);
});
// The consent list stays as proof of what was agreed and when; the address and the browser it was given from do not.
await workflow.stage('consent-ledger', async () => {
    const consents = await allItems(dynamicDb, startKey => new QueryCommand({ TableName: TABLE_NAMES.consentLedger,
        KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId }, ExclusiveStartKey: startKey }));
    for (const consent of consents) {
        await dynamicDb.send(new UpdateCommand({ TableName: TABLE_NAMES.consentLedger, Key: { patientId: userId, consentId: consent.consentId },
            UpdateExpression: 'REMOVE ipAddress, userAgent', ConditionExpression: 'attribute_exists(consentId)' }));
    }
});
        await workflow.stage('completion-audit', async () => {
            await writeAuditLog(userId, userId, 'ERASURE_DATA_STAGES_COMPLETE', 'Approved erasure stages complete; retained records remain subject to the reviewed retention policy', { region, requirePersistence: true });
        });
        await workflow.stage('identity', async () => {
            const pool = setting(region === 'EU' ? 'COGNITO_USER_POOL_ID_EU' : 'COGNITO_USER_POOL_ID_US');
            try {
                await getRegionalCognitoClient(region).send(new AdminDeleteUserCommand({ UserPoolId: pool, Username: userId }));
            } catch (error: any) {
                if (error.name !== 'UserNotFoundException') throw error;
            }
        });
        // T8-76: an assistant answer that was being written when the erasure began can be saved after its first sweep.
        await workflow.stage('connections-after-identity', async () => { await eraseConnectionRows(); await eraseAssistantRows(); });
        await workflow.stage('profile', async () => {
            await rawDb.send(new UpdateCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: userId },
                UpdateExpression: 'SET #s = :status, #n = :name, email = :null, avatar = :null, phone = :null, address = :null, dob = :null, #resource = :empty, preferences = :empty, fcmToken = :null, isIdentityVerified = :false, consent = :consent REMOVE suspendReason',
                ConditionExpression: 'erasureOwner = :owner', ExpressionAttributeNames: { '#s': 'status', '#n': 'name', '#resource': 'resource' },
                ExpressionAttributeValues: { ':status': 'ERASED_WITH_RETENTION', ':name': 'REMOVED', ':null': null, ':empty': {}, ':false': false, ':consent': keptConsent(userCheck.Item!.consent), ':owner': owner } }));
        });
        await persist({ ...workflow.progress, state: 'COMPLETED' });
        completed = true;
    } catch (error: any) {
        // The failed stage is recorded by the workflow; the answer below asks for a retry. Only our own codes are logged as text.
        safeError('[GDPR] Erasure stopped', { requestId, stage: workflow.progress.failedStage, reason: /^PRIVACY_[A-Z_]+$/.test(error?.message) ? error.message : error?.name });
    } finally {
        // Released before the answer: an instance can be paused once it has answered, and a claim left behind would
        // refuse the retry until the lease ends.
        await rawDb.send(new UpdateCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: userId },
            UpdateExpression: 'REMOVE erasureOwner, erasureLeaseUntil', ConditionExpression: 'erasureOwner = :owner',
            ExpressionAttributeValues: { ':owner': owner } })).catch(() => {});
    }
    if (!completed) return res.status(503).json({ status: 'RETRY_REQUIRED', requestId, code: 'ERASURE_INCOMPLETE' });
    return res.json({ status: 'ERASED_WITH_RETENTION', requestId });
});

const erasureReviewSchema = z.object({
    requestId: z.string().uuid(),
    decision: z.enum(['APPROVED', 'REFUSED']), policyVersion: z.string().min(1),
    reasonCode: z.string().regex(/^[A-Z_]+$/),
    retainedCategories: z.array(z.enum(['medical', 'financial', 'audit', 'consent'])),
}).strict();

export const reviewErasure = catchAsync(async (req: Request, res: Response) => {
    const identity = (req as any).user;
    if (identity?.isAdmin !== true) {
        await writeAuditLog(identity?.id || 'UNKNOWN', req.params.patientId || 'UNKNOWN', 'UNAUTHORIZED_ERASURE_REVIEW', 'Blocked non-administrator erasure review attempt', { region: identity?.region, ipAddress: req.ip, auditOutcome: '4' });
        return res.status(403).json({ error: 'Administrative review required' });
    }
    const body = erasureReviewSchema.safeParse(req.body);
    if (!body.success || !req.params.patientId) return res.status(400).json({ error: 'Invalid erasure review' });
    const config = getPrivacySettings();
    if (body.data.policyVersion !== config.policyVersion) return res.status(409).json({ error: 'Retention policy version mismatch' });
    if (body.data.decision === 'APPROVED' && ['medical', 'financial', 'audit', 'consent'].some(category => !body.data.retainedCategories.includes(category as any))) {
        return res.status(400).json({ error: 'This workflow retains medical, financial, audit and consent records; review must account for every category' });
    }
    const refused = body.data.decision === 'REFUSED';
    const approval = { ...body.data, reviewedBy: identity.id, reviewedAt: new Date().toISOString() };
    const db = getRegionalClient(identity.region);
    const decision = { decision: body.data.decision, requestId: body.data.requestId, reasonCode: body.data.reasonCode, policyVersion: body.data.policyVersion };
    // Write-ahead audit: the decision authorises or refuses erasure, so it is durably recorded before it can take
    // effect. If this write fails nothing is stored; an audit entry without a stored decision is followed below.
    await writeAuditLog(identity.id, req.params.patientId, 'ERASURE_REVIEW_SUBMITTED', 'Administrator submitted an erasure review decision', {
        region: identity.region, ipAddress: req.ip, role: 'admin', requirePersistence: true, ...decision,
    });
    try {
    await db.send(new UpdateCommand({ TableName: CONFIG.DYNAMO_TABLE, Key: { patientId: req.params.patientId },
        // A refusal gives the account back: whatever is booked or subscribed until a later approval must be erased too, so
        // the next run repeats every step. Each step is safe to repeat, as a crash before its record was stored requires.
        UpdateExpression: `SET erasureApproval = :approval, erasureReviews = list_append(if_not_exists(erasureReviews, :empty), :review)${refused ? ', erasure.#completed = :empty, erasure.#state = :waiting' : ''}`,
        ...(refused ? { ExpressionAttributeNames: { '#completed': 'completed', '#state': 'state' } } : {}),
        ConditionExpression: 'erasure.requestId = :request AND attribute_not_exists(erasureOwner) AND (attribute_not_exists(legalHold) OR legalHold = :false)',
        ExpressionAttributeValues: { ':approval': approval, ':empty': [], ':review': [approval], ':request': body.data.requestId, ':false': false,
            // An erasure that had stopped half-way would keep the doctors out of the account that was given back.
            ...(refused ? { ':waiting': 'REVIEW_REQUIRED' } : {}) },
    }));
    } catch (error: any) {
        await writeAuditLog(identity.id, req.params.patientId, 'ERASURE_REVIEW_NOT_APPLIED', 'Erasure review decision was not stored', {
            region: identity.region, ipAddress: req.ip, role: 'admin', auditOutcome: '4', ...decision,
            reason: error.name === 'ConditionalCheckFailedException' ? 'REQUEST_CHANGED_ACTIVE_OR_HELD' : 'STORE_FAILED',
        });
        if (error.name === 'ConditionalCheckFailedException') return res.status(409).json({ error: 'Erasure request changed, is active, or is subject to a legal hold' });
        throw error;
    }
    return res.json({ status: 'REVIEW_RECORDED', decision: body.data.decision });
});

/**
 * 7. GET DEMOGRAPHICS (Analytics Dashboard)
 */
export const getDemographics = catchAsync(async (req: Request, res: Response) => {
    const user = (req as any).user;
    const region = extractRegion(req);
    const dynamicDb = getRegionalClient(region);

    // 🟢 SECURITY FIX: Strict Role & Verification Checking
    if (user?.isDoctor) {
        const docCheck = await dynamicDb.send(new GetCommand({
            TableName: setting("DYNAMO_TABLE_DOCTORS"),
            Key: { doctorId: user.id }
        }));
        if (!docCheck.Item || docCheck.Item.verificationStatus !== 'APPROVED') {
            return res.status(403).json({ error: "Access Denied: Doctor not verified." });
        }
    } else {
        const patCheck = await dynamicDb.send(new GetCommand({
            TableName: CONFIG.DYNAMO_TABLE,
            Key: { patientId: user?.id }
        }));
        if (!patCheck.Item || patCheck.Item.isIdentityVerified !== true) {
            return res.status(403).json({ error: "Access Denied: Patient identity not verified." });
        }
    }

    const items = await allItems(dynamicDb, startKey => new ScanCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        ProjectionExpression: 'dob, #r',
        ExpressionAttributeNames: { '#r': 'role' },
        ExclusiveStartKey: startKey,
    }));

    const ageGroups: Record<string, number> = { '18-30': 0, '31-50': 0, '51-70': 0, '70+': 0 };
    let patientCount = 0;
    let unreadable = 0;

    // Dates of birth are KMS-encrypted at rest (T8-80): parsing the stored value gave NaN for every encrypted row.
    // A row whose value cannot be decrypted or is not a valid date is left out of the counts and reported as unreadable.
    for (const item of items) {
        if (item.role !== 'patient' || typeof item.dob !== 'string' || !item.dob) continue;
        let age: number | undefined;
        try {
            age = ageInYears((await decryptPHI({ dob: item.dob }, region)).dob);
        } catch {
            unreadable++;
            continue;
        }
        if (age === undefined) { unreadable++; continue; }
        patientCount++;
        if (age <= 30) ageGroups['18-30']++;
        else if (age <= 50) ageGroups['31-50']++;
        else if (age <= 70) ageGroups['51-70']++;
        else ageGroups['70+']++;
    }
    // Every encrypted value failing means the data key is unavailable: an empty chart would be a false answer.
    if (unreadable > 0 && patientCount === 0) {
        return res.status(503).json({ code: 'PHI_DECRYPTION_UNAVAILABLE', error: 'Demographics are temporarily unavailable.' });
    }

    const demographicData = Object.entries(ageGroups).map(([k, v]) => ({ name: k, value: v }));
    res.json({ demographicData, totalPatients: patientCount, unreadablePatients: unreadable });
});

/**
 * 8. GET PATIENT BY ID (HIPAA Compliant Minimum Necessary Access)
 */
export const getPatientById = catchAsync(async (req: Request, res: Response) => {
    const user = (req as any).user;
    const region = extractRegion(req);
    const dynamicDb = getRegionalClient(region);
    
    const requestedId = req.params.userId || req.params.id;
    const requesterId = user?.id;
    const isDoctor = user?.isDoctor;

    // A patient reads their own record without the identity check (T8-27): a new patient has no row yet (404 lets the
    // client register them), and an unverified one needs their own profile to reach the check.
    // 🟢 HIPAA ACCESS CONTROL: Only the Owner OR a Doctor with an active relationship
    if (requestedId !== requesterId) {
        if (!isDoctor) {
             return res.status(403).json({ error: "Unauthorized access to patient record." });
        }

        // The rule of the patient's other records: an approved doctor with a care link. Looking for a visit that was not
        // cancelled let a doctor in whose only visit had been a no-show or was refunded, although the link was gone.
        if (!await requirePatientClinicalAccess(req as any, res, requestedId)) {
            await writeAuditLog(requesterId, requestedId, "ILLEGAL_ACCESS_ATTEMPT", "Doctor was refused a patient record.", { region, role: 'doctor', ipAddress: req.ip });
            return;
        }
    }

    const response = await dynamicDb.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { patientId: requestedId }
    }));

    if (!response.Item) return res.status(404).json({ error: "Patient not found." });

    // 🟢 HIPAA: Decrypt PHI fields before returning to client
    try {
        await decryptOwnFields(response.Item, region);
    } catch { return res.status(503).json({ code: 'PHI_DECRYPTION_UNAVAILABLE', error: 'Protected data is temporarily unavailable.' }); }

    response.Item.avatar = await signAvatarUrl(response.Item.avatar, region, requestedId);

    await writeAuditLog(requesterId, requestedId, "READ_PATIENT_BY_ID", "Authorized medical record accessed", { region, role: isDoctor ? 'doctor' : 'patient' });
    // Review 3 #1: the same row as getProfile, so the same admin ids stay internal.
    res.json(forReader(response.Item));
});

/**
 * 9. EXPORT PATIENT DATA (GDPR Right to Data Portability)
 */
export const exportPatientData = catchAsync(async (req: Request, res: Response) => { try {
    const identity = (req as any).user;
    if (!identity?.id || !identity.region) return res.status(401).json({ error: 'Unauthorized' });
    const config = getPrivacySettings();
    const region = identity.region === 'EU' || identity.region === config.euRegion ? 'EU' : identity.region === 'US' || identity.region === config.usRegion ? 'US' : null;
    if (!region) return res.status(400).json({ error: 'Unsupported authenticated region' });
    const dynamicDb = completePrivacyClient(getRegionalClient(region), config);
    const userId = (req as any).user?.id;
    if (!userId)
        return res.status(401).json({ error: "Unauthorized" });
    // Fetch patient's complete profile
    const patientResponse = await dynamicDb.send(new GetCommand({
        TableName: CONFIG.DYNAMO_TABLE,
        Key: { patientId: userId }
    }));
    if (!patientResponse.Item)
        return res.status(404).json({ error: "Patient not found" });
    const patientData = patientResponse.Item;
    // 🟢 HIPAA: Decrypt PHI fields before export
    try {
        await decryptOwnFields(patientData, region);
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    // Fetch patient's appointments
    const appointmentsResponse = await dynamicDb.send(new ScanCommand({
        TableName: setting("TABLE_APPOINTMENTS"),
        FilterExpression: "patientId = :pid",
        ExpressionAttributeValues: { ":pid": userId }
    }));
    const appointments = appointmentsResponse.Items || [];
    // Fetch patient's vitals
    const vitalsResponse = await dynamicDb.send(new ScanCommand({
        TableName: setting("DYNAMO_TABLE_VITALS"),
        FilterExpression: "patientId = :pid",
        ExpressionAttributeValues: { ":pid": userId }
    }));
    const vitals = vitalsResponse.Items || [];
    // GDPR Art. 20: Export ALL personal data across all tables
    let allergies: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: setting("TABLE_ALLERGIES"), KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        allergies = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let immunizations: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: setting("TABLE_IMMUNIZATIONS"), KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        immunizations = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let carePlans: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.carePlans, userId));
        carePlans = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let prescriptions: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: requiredResourceName('TABLE_PRESCRIPTIONS'), IndexName: 'PatientIndex', KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        prescriptions = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let labOrders: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.labOrders, userId));
        labOrders = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let referrals: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.referrals, userId));
        referrals = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let consentLedger: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: TABLE_NAMES.consentLedger, KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        consentLedger = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let transactions: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: setting("TABLE_TRANSACTIONS"), FilterExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        transactions = (r.Items || []).map(portableValue);
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    // Subscriptions are retained as financial records after erasure, so access/portability must include them.
    let subscriptions: Record<string, unknown>[] = [];
    try {
        const r = await dynamicDb.send(new GetCommand({ TableName: setting("TABLE_SUBSCRIPTIONS"), Key: { patientId: userId }, ConsistentRead: true }));
        subscriptions = r.Item ? [portableValue(withoutSubscriptionAdminId(r.Item)) as Record<string, unknown>] : [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    // T4-3: the health assistant's conversations and usage, and the audit history of actions on this patient's data
    // (what happened, when and by whom; the free-text details stay internal).
    let chatbotSessions: Record<string, unknown>[] = [], chatbotUsage: Record<string, unknown>[] = [], auditHistory: Record<string, unknown>[] = [];
    try {
        chatbotSessions = (await allItems(dynamicDb, startKey => patientRowsCommand(PATIENT_ROWS_TABLES.chatbotSessions, userId, { startKey })))
            .filter(row => row.patientId === userId).map(row => portableValue(row) as Record<string, unknown>);
        chatbotUsage = (await allItems(dynamicDb, startKey => patientRowsCommand(PATIENT_ROWS_TABLES.chatbotUsage, userId, { startKey })))
            .map(row => portableValue(row) as Record<string, unknown>);
        auditHistory = (await allItems(dynamicDb, startKey => new ScanCommand({ TableName: requiredResourceName('TABLE_AUDIT'),
            FilterExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId },
            ProjectionExpression: 'logId, #ts, actorId, #action, #region', ExpressionAttributeNames: { '#ts': 'timestamp', '#action': 'action', '#region': 'region' },
            ExclusiveStartKey: startKey })))
            // Phase 4 review #7: who acted is shown as a label (the patient themself, or staff), never a staff id.
            .map(({ actorId, ...entry }): Record<string, unknown> => ({ ...entry, actor: actorId === userId ? 'SELF' : 'STAFF' }))
            .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let reconciliations: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.medicationReconciliations, userId));
        reconciliations = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let chatHistory: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: TABLE_NAMES.chatHistory, FilterExpression: 'senderId = :uid OR recipientId = :uid', ExpressionAttributeValues: { ':uid': userId } }));
        chatHistory = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let sdohAssessments: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.sdohAssessments, userId));
        sdohAssessments = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let healthRecords: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: TABLE_NAMES.ehr, KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        healthRecords = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let eligibilityChecks: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.eligibilityChecks, userId));
        eligibilityChecks = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let priorAuths: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.priorAuthorizations, userId));
        priorAuths = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let emergencyAccessLogs: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: setting("TABLE_EMERGENCY_ACCESS"), FilterExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        emergencyAccessLogs = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let graphData: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: setting("TABLE_GRAPH"), KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `PATIENT#${userId}` } }));
        graphData = r.Items || [];
        // Decrypt PHI fields in graph-data (doctorName, patientName) for GDPR Art. 20 portability
        for (const g of graphData) {
            try {
                if (g.doctorName) {
                    const decrypted = await decryptPHI({ name: g.doctorName }, region);
                    if (decrypted.name)
                        g.doctorName = decrypted.name;
                }
                if (g.patientName) {
                    const decrypted = await decryptPHI({ name: g.patientName }, region);
                    if (decrypted.name)
                        g.patientName = decrypted.name;
                }
            }
            catch {
                throw new Error("PRIVACY_EXPORT_INCOMPLETE");
            }
        }
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let videoSessions: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: setting("TABLE_SESSIONS"), FilterExpression: 'contains(participantIds, :uid) OR patientId = :uid', ExpressionAttributeValues: { ':uid': userId } }));
        videoSessions = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let bluebuttonConnections: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.blueButtonConnections, userId));
        bluebuttonConnections = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let reminders: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.reminders, userId));
        reminders = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let hl7Messages: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: TABLE_NAMES.hl7Messages, FilterExpression: 'contains(#raw, :uid)', ExpressionAttributeNames: { '#raw': 'raw' }, ExpressionAttributeValues: { ':uid': userId } }));
        hl7Messages = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let mpiLinks: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: patientRowsTableName(PATIENT_ROWS_TABLES.mpiLinks), FilterExpression: 'sourcePatientId = :pid OR targetPatientId = :pid', ExpressionAttributeValues: { ':pid': userId }, ConsistentRead: true }));
        // Review 5: a link row names the staff member (doctor or administrator) who made it; not exported.
        mpiLinks = (r.Items || []).map((link: Record<string, any>) => { const copy = { ...link }; delete copy.linkedBy; return copy; });
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let ecrReports: any[] = [];
    try {
        const r = await dynamicDb.send(patientRowsCommand(PATIENT_ROWS_TABLES.ecrReports, userId));
        ecrReports = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let elrReports: any[] = [];
    try {
        const r = await dynamicDb.send(new ScanCommand({ TableName: setting("TABLE_ELR"), FilterExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        elrReports = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    let dicomStudies: any[] = [];
    try {
        const r = await dynamicDb.send(new QueryCommand({ TableName: TABLE_NAMES.dicomStudies, KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': userId } }));
        dicomStudies = r.Items || [];
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    // Generate presigned S3 URLs for downloadable files (GDPR Art. 20 — actual data, not just metadata)
    const regionalS3Export = getRegionalS3Client(region);
    const isEUExport = region.toUpperCase() === 'EU';
    // EHR document download URLs
    for (const hr of healthRecords) {
        try {
            if (hr.s3Key) {
                const ehrBucket = isEUExport
                    ? (setting("EHR_BUCKET_EU"))
                    : (setting("EHR_BUCKET_US"));
                const url = await getSignedUrl(regionalS3Export, new GetObjectCommand({ Bucket: ehrBucket, Key: hr.s3Key }), { expiresIn: 3600 });
                hr.downloadUrl = url;
            }
        }
        catch {
            throw new Error("PRIVACY_EXPORT_INCOMPLETE");
        }
    }
    // DICOM study download URLs
    for (const ds of dicomStudies) {
        try {
            // The imaging service lists the files of a study in s3Keys; older rows name one file, or none.
            const keys: string[] = ds.s3Keys?.length ? ds.s3Keys : ds.s3Key ? [ds.s3Key] : [];
            const Bucket = regionalBucket(setting('BUCKET_NAME_DICOM'), region);
            ds.downloadUrls = await Promise.all(keys.map(Key => getSignedUrl(regionalS3Export, new GetObjectCommand({ Bucket, Key }), { expiresIn: 3600 })));
        }
        catch {
            throw new Error("PRIVACY_EXPORT_INCOMPLETE");
        }
    }
    // Prescription PDF download URLs
    for (const rx of prescriptions) {
        try {
            if (rx.prescriptionId) {
                const rxBucket = isEUExport
                    ? (setting("S3_BUCKET_PRESCRIPTIONS_EU"))
                    : (setting("S3_BUCKET_PRESCRIPTIONS_US"));
                const url = await getSignedUrl(regionalS3Export, new GetObjectCommand({ Bucket: rxBucket, Key: `prescriptions/${rx.prescriptionId}.pdf` }), { expiresIn: 3600 });
                rx.downloadUrl = url;
            }
        }
        catch {
            throw new Error("PRIVACY_EXPORT_INCOMPLETE");
        }
    }
    // Query BigQuery for symptom analysis and vitals data (GDPR Art. 20 — patient-generated content)
    let symptomLogs: any[] = [];
    let bigqueryVitals: any[] = [];
    try {
        const bqAuth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
        const bqClient = await bqAuth.getClient();
        const bqToken = (await bqClient.getAccessToken()).token;
        const bqProject = await bqAuth.getProjectId();
        if (!bqToken || !bqProject) throw new Error('PRIVACY_ANALYTICS_CREDENTIALS_UNAVAILABLE');
        const config = getPrivacyAnalyticsSettings(region);
        const hashedId = createHash('sha256').update(userId + requiredEnv('HIPAA_SALT')).digest('hex');
        const base = { ...config, projectId: bqProject, token: bqToken, hashedId, maxPages: getPrivacySettings().maxPages };
        symptomLogs = await completeAnalyticsExport({ ...base, jobId: `export_symptoms_${randomUUID()}`,
            query: `SELECT * FROM \`${bqProject}.${config.aiDataset}.symptom_logs\` WHERE user_id = @hashedId` });
        bigqueryVitals = await completeAnalyticsExport({ ...base, jobId: `export_vitals_${randomUUID()}`,
            query: `SELECT * FROM \`${bqProject}.${config.iotDataset}.${config.iotTable}\` WHERE JSON_EXTRACT_SCALAR(data, '$.patientId') = @hashedId` });
    } catch {
        throw new Error('PRIVACY_EXPORT_INCOMPLETE');
    }

    // T8-80: appointment and prescription names and the stored FHIR resource are ciphertext at rest.
    let exportedAppointments: any[], exportedPrescriptions: any[];
    try {
        patientData.resource = await decryptFields(patientData.resource, ENCRYPTED_EXPORT_FIELDS.patientResource, region);
        exportedAppointments = await decryptFields(appointments, ENCRYPTED_EXPORT_FIELDS.appointment, region);
        exportedPrescriptions = await decryptFields(prescriptions, ENCRYPTED_EXPORT_FIELDS.prescription, region);
        chatHistory = await decryptFields(chatHistory, ENCRYPTED_EXPORT_FIELDS.chatMessage, region);
    }
    catch {
        throw new Error("PRIVACY_EXPORT_INCOMPLETE");
    }
    // Build FHIR Bundle for data portability
    const exportBundle = createPortabilityBundle({ patient: withoutAdminIds(patientData), appointments: exportedAppointments, vitals, allergies, immunizations, carePlans, prescriptions: exportedPrescriptions, labOrders, referrals, consentLedger, transactions, subscriptions, reconciliations, chatHistory, chatbotSessions, chatbotUsage, auditHistory, sdohAssessments, healthRecords, eligibilityChecks, priorAuths, emergencyAccessLogs, graphData, videoSessions, bluebuttonConnections, reminders, hl7Messages, mpiLinks, ecrReports, elrReports, dicomStudies, symptomLogs, bigqueryVitals });
await writeAuditLog(userId, userId, "GDPR_DATA_EXPORT", "Patient exported personal data", { region, ipAddress: req.ip, requirePersistence: true });
    // SOC 2 P1: Mark exported data with integrity hash
    const exportHash = createHash('sha256').update(JSON.stringify(exportBundle)).digest('hex');
    res.setHeader('X-Export-Integrity', exportHash);
    res.setHeader('Cache-Control', 'no-store');
res.setHeader('Content-Type', 'application/fhir+json');
    res.json(exportBundle);
} catch { return res.status(503).json({ code: 'DATA_EXPORT_INCOMPLETE', error: 'The complete data export is unavailable. Please retry later.' }); } });
