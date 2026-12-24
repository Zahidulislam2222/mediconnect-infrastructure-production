/**
 * Credential review: an administrator approves or rejects a doctor's identity and diploma before patients can see or
 * book them. The automatic diploma check only puts the doctor in the queue (PENDING_OFFICER_APPROVAL).
 */
import { createHash } from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { GetCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient, getRegionalS3Client } from '../../../shared/aws-config';
import { writeAuditLog } from '../../../shared/audit';
import { safeError } from '../../../shared/logger';
import { decryptPHI } from '../../../shared/kms-crypto';
import { allItems } from '../../../shared/patient-data-tables';
import { requestJurisdiction } from '../../../shared/region-context';
import { requiredPositiveInteger, setting } from '../../../shared/settings';
import { ERASED_STATUS, NOT_ERASED_CONDITION, REVIEW_PENDING_STATUS, doctorBucket, isErasedRow, isOwnDiplomaKey, logDoctorOnboarding } from './doctor.controller';

type DoctorRow = Record<string, any>;

const catchAsync = (handler: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => { handler(req, res).catch(next); };

/** What the officer judged. A decision counts only while all of it is unchanged. */
const REVIEWED_FIELDS = ['name', 'specialization', 'licenseNumber', 'diplomaUrl', 'diplomaUploadedAt', 'aiExtractedText'] as const;
const reviewVersion = (row: DoctorRow) =>
    createHash('sha256').update(JSON.stringify(REVIEWED_FIELDS.map(field => row[field] ?? null))).digest('hex');

const readDoctor = async (region: string, doctorId: string): Promise<DoctorRow | undefined> =>
    (await getRegionalClient(region).send(new GetCommand({ TableName: setting('DYNAMO_TABLE'), Key: { doctorId }, ConsistentRead: true }))).Item;

/** The stored name, or null when it cannot be decrypted: never ciphertext. */
const readableName = async (row: DoctorRow, region: string) =>
    decryptPHI({ name: row.name ?? '' }, region).then(({ name }) => name || null, () => null);

/** A short-lived link to the doctor's own diploma in this region's bucket; null when there is none to show. */
async function diplomaLink(row: DoctorRow, region: string): Promise<string | null> {
    const Bucket = doctorBucket(region);
    const prefix = `s3://${Bucket}/`;
    const Key = typeof row.diplomaUrl === 'string' && row.diplomaUrl.startsWith(prefix) ? row.diplomaUrl.slice(prefix.length) : '';
    if (!isOwnDiplomaKey(row.doctorId, Key)) return null;
    return getSignedUrl(getRegionalS3Client(region), new GetObjectCommand({ Bucket, Key }), { expiresIn: requiredPositiveInteger('DOCTOR_REVIEW_LINK_SECONDS') });
}

/** GET /doctors/credential-reviews: the doctors waiting for a decision. */
export const listCredentialReviews = catchAsync(async (req: Request, res: Response) => {
    const region = requestJurisdiction(req);
    const rows = await allItems(getRegionalClient(region) as any, ExclusiveStartKey => new ScanCommand({
        TableName: setting('DYNAMO_TABLE'), ExclusiveStartKey,
        FilterExpression: 'verificationStatus = :pending AND attribute_not_exists(erasureStartedAt)',
        ExpressionAttributeValues: { ':pending': REVIEW_PENDING_STATUS },
    }));
    const reviews = await Promise.all(rows.map(async row => ({
        doctorId: row.doctorId, name: await readableName(row, region), specialization: row.specialization ?? null, createdAt: row.createdAt ?? null,
    })));
    await writeAuditLog((req as any).user.id, 'SYSTEM', 'CREDENTIAL_REVIEWS_LISTED', `Waiting: ${reviews.length}`, { region, ipAddress: req.ip });
    res.json({ reviews });
});

/** GET /doctors/credential-reviews/:id: what the officer needs to decide, with the version the decision is bound to. */
export const getCredentialReview = catchAsync(async (req: Request, res: Response) => {
    const region = requestJurisdiction(req);
    const row = await readDoctor(region, req.params.id);
    if (!row || isErasedRow(row)) return res.status(404).json({ error: 'Doctor not found' });
    const diplomaViewUrl = await diplomaLink(row, region);
    await writeAuditLog((req as any).user.id, row.doctorId, 'CREDENTIAL_REVIEW_OPENED', 'Credentials and diploma link shown', { region, ipAddress: req.ip });
    res.set('Cache-Control', 'no-store').json({
        doctorId: row.doctorId, name: await readableName(row, region), email: row.email ?? null,
        specialization: row.specialization ?? null, licenseNumber: row.licenseNumber ?? null,
        verificationStatus: row.verificationStatus ?? null, isIdentityVerified: row.isIdentityVerified === true,
        isDiplomaAutoVerified: row.isDiplomaAutoVerified === true, extractedText: row.aiExtractedText ?? null,
        diplomaViewUrl, reviewVersion: reviewVersion(row),
    });
});

/** POST /doctors/credential-reviews/:id: approve or reject; refused when anything reviewed changed meanwhile. */
export const decideCredentialReview = catchAsync(async (req: Request, res: Response) => {
    const region = requestJurisdiction(req);
    const { id } = req.params;
    const officer = (req as any).user;
    const { decision, note, reviewVersion: reviewed } = req.body as { decision: 'APPROVE' | 'REJECT'; note: string; reviewVersion: string };
    if (officer.id === id) return res.status(403).json({ error: 'Nobody can review their own credentials' });

    const row = await readDoctor(region, id);
    if (!row || isErasedRow(row)) return res.status(404).json({ error: 'Doctor not found' });
    if (row.verificationStatus !== REVIEW_PENDING_STATUS) return res.status(409).json({ error: 'NOT_WAITING_FOR_REVIEW' });
    if (reviewVersion(row) !== reviewed) return res.status(409).json({ error: 'REVIEW_CHANGED' });
    const approve = decision === 'APPROVE';
    if (approve && row.isIdentityVerified !== true) return res.status(409).json({ error: 'IDENTITY_NOT_VERIFIED' });
    if (approve && !await diplomaLink(row, region)) return res.status(409).json({ error: 'DIPLOMA_MISSING' });

    // The same facts are conditions of the write, so a change between the read above and here is refused too.
    const names: Record<string, string> = { '#res': 'resource' };
    const values: Record<string, unknown> = {
        ':approved': approve, ':status': approve ? 'APPROVED' : 'REJECTED_AUTO', ':now': new Date().toISOString(), ':officer': officer.id, ':note': note,
        ':pending': REVIEW_PENDING_STATUS, ':erasedStatus': ERASED_STATUS,
    };
    const unchanged = REVIEWED_FIELDS.map((field, index) => {
        names[`#f${index}`] = field;
        if (row[field] === undefined) return `attribute_not_exists(#f${index})`;
        values[`:f${index}`] = row[field];
        return `#f${index} = :f${index}`;
    });
    if (approve) { unchanged.push('isIdentityVerified = :verified'); values[':verified'] = true; }
    // Write-ahead: who decided what is on record before it can take effect.
    await writeAuditLog(officer.id, id, 'CREDENTIAL_REVIEW_DECIDED', approve ? 'Approved' : 'Rejected', { region, ipAddress: req.ip, requirePersistence: true });
    try {
        await getRegionalClient(region).send(new UpdateCommand({
            TableName: setting('DYNAMO_TABLE'), Key: { doctorId: id },
            UpdateExpression: 'SET isOfficerApproved = :approved, verificationStatus = :status, #res.active = :approved, credentialReviewedAt = :now, credentialReviewedBy = :officer, credentialReviewNote = :note',
            ConditionExpression: [NOT_ERASED_CONDITION, 'verificationStatus = :pending', ...unchanged].join(' AND '),
            ExpressionAttributeNames: names, ExpressionAttributeValues: values,
        }));
    } catch (error: any) {
        await writeAuditLog(officer.id, id, 'CREDENTIAL_REVIEW_NOT_APPLIED', 'The decision was not stored', { region, ipAddress: req.ip, auditOutcome: '4' });
        if (error?.name === 'ConditionalCheckFailedException') return res.status(409).json({ error: 'REVIEW_CHANGED' });
        throw error;
    }
    logDoctorOnboarding(id, 'OFFICER_APPROVAL', String(values[':status']), region).catch((e: any) => safeError('Onboarding log failed', e));
    res.json({ doctorId: id, verificationStatus: values[':status'] });
});
