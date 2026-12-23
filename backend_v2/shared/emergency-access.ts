// ─── Gap #1 FIX: Emergency Access (Break-Glass) Override ────────────────────
// HIPAA §164.312(a)(2)(ii) — Emergency access procedure.
// Allows authorized providers to access PHI when normal access controls
// are insufficient (e.g., unconscious patient, system outage, life-threatening).
//
// Requirements:
//   1. Only doctors/admins can invoke
//   2. Must provide a reason (free text + category)
//   3. Time-limited override (default 60 minutes)
//   4. Enhanced audit logging (separate action type)
//   5. Breach detection notification (SNS alert to compliance)
//   6. All access during override period logged with emergency flag
// ────────────────────────────────────────────────────────────────────────────

import { Request, Response, NextFunction } from 'express';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { GetCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from './aws-config';
import { writeAuditLog } from './audit';
import { checkForBreach } from './breach-detection';
import { safeError } from './logger';
import { requestJurisdiction } from './region-context';
import { setting } from './settings';

/** Read when used: services that import only isApprovedDoctor have no such table. */
const emergencyTable = () => setting("TABLE_EMERGENCY_ACCESS");
const DEFAULT_DURATION_MINUTES = 60;
const MAX_DURATION_MINUTES = 120;

// ─── Emergency Access Reasons (HIPAA-aligned) ────────────────────────────────

export const EMERGENCY_REASONS = [
    { code: 'life-threatening', display: 'Life-threatening emergency — patient unable to consent' },
    { code: 'unconscious', display: 'Patient unconscious or incapacitated' },
    { code: 'public-health', display: 'Public health emergency or outbreak response' },
    { code: 'system-outage', display: 'Normal access system unavailable (system outage)' },
    { code: 'treatment-continuity', display: 'Continuity of care — no other provider available' },
    { code: 'other', display: 'Other — must provide detailed justification' },
] as const;

export type EmergencyReasonCode = typeof EMERGENCY_REASONS[number]['code'];

// ─── Active overrides ───────────────────────────────────────────────────────
// Two rows in TABLE_EMERGENCY_ACCESS, written and ended together:
//   - the record of the grant (key: the override id), kept for the legal retention period;
//   - the active override (key: a digest of holder and patient), which every instance can look up without an index. It is
//     deleted on revocation; after its end time it no longer counts and the table's TTL removes it.
// Nothing is kept in memory: an override must survive a restart, and a revocation must hold on every instance (T8-48).

interface ActiveOverride {
    grantId: string;
    actorId: string;
    patientId: string;
    reasonCode: EmergencyReasonCode;
    reasonText: string;
    grantedAtMs: number;
    expiresAtMs: number;
}

const ACTIVE_PREFIX = 'ACTIVE#';
const activeKey = (actorId: string, patientId: string) =>
    ({ overrideId: ACTIVE_PREFIX + createHash('sha256').update(JSON.stringify([actorId, patientId])).digest('hex') });

/** The holder's override for this patient while it lasts. Throws when the table cannot be read. */
async function findActiveOverride(region: string, actorId: string, patientId: string): Promise<ActiveOverride | undefined> {
    const { Item } = await getRegionalClient(region).send(new GetCommand({
        TableName: emergencyTable(), Key: activeKey(actorId, patientId), ConsistentRead: true,
    }));
    const override = Item as ActiveOverride | undefined;
    return override && override.actorId === actorId && override.patientId === patientId && override.expiresAtMs > Date.now() ? override : undefined;
}

/** Every active override, or only one holder's. Overrides are rare, so the table stays small enough to scan. */
async function listActiveOverrides(region: string, actorId?: string): Promise<ActiveOverride[]> {
    const found: ActiveOverride[] = [];
    let ExclusiveStartKey: Record<string, any> | undefined;
    do {
        const page: any = await getRegionalClient(region).send(new ScanCommand({
            TableName: emergencyTable(), ConsistentRead: true, ExclusiveStartKey,
            FilterExpression: `begins_with(overrideId, :active) AND expiresAtMs > :now${actorId ? ' AND actorId = :actor' : ''}`,
            ExpressionAttributeValues: { ':active': ACTIVE_PREFIX, ':now': Date.now(), ...(actorId ? { ':actor': actorId } : {}) },
        }));
        found.push(...(page.Items ?? []));
        ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return found;
}

/** Doctor-group membership is set at sign-up, before verification: break-glass needs a currently APPROVED doctor. */
export async function isApprovedDoctor(region: string, doctorId: unknown): Promise<boolean> {
    if (typeof doctorId !== 'string' || !doctorId) return false;
    const doctor = await getRegionalClient(region).send(new GetCommand({
        TableName: setting('DYNAMO_TABLE_DOCTORS'), Key: { doctorId },
        ProjectionExpression: 'verificationStatus', ConsistentRead: true,
    }));
    return doctor.Item?.verificationStatus === 'APPROVED';
}

// ─── POST /emergency-access — Request break-glass override ──────────────────

export const requestEmergencyAccess = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const region = requestJurisdiction(req);

        // Only doctors and admins can request emergency access
        if (!user.isDoctor && !user.isAdmin) {
            await writeAuditLog(user.id, 'SYSTEM', 'EMERGENCY_ACCESS_DENIED',
                'Non-provider attempted emergency access request', { region, ipAddress: req.ip });
            return res.status(403).json({ error: 'Only authorized providers can request emergency access' });
        }
        // Group membership alone is set at sign-up, before any verification: a doctor must also be APPROVED now.
        if (!user.isAdmin) {
            if (!await isApprovedDoctor(region, user.id)) {
                await writeAuditLog(user.id, 'SYSTEM', 'EMERGENCY_ACCESS_DENIED',
                    'Unapproved provider attempted emergency access request', { region, ipAddress: req.ip });
                return res.status(403).json({ error: 'Only approved providers can request emergency access' });
            }
        }

        const { patientId, reasonCode, reasonText, durationMinutes } = req.body;

        if (!patientId) {
            return res.status(400).json({ error: 'patientId is required' });
        }
        if (!reasonCode || !EMERGENCY_REASONS.some(r => r.code === reasonCode)) {
            return res.status(400).json({
                error: 'Valid reasonCode required',
                validCodes: EMERGENCY_REASONS.map(r => r.code),
            });
        }
        if (reasonCode === 'other' && (!reasonText || reasonText.length < 10)) {
            return res.status(400).json({ error: 'Detailed reasonText required (min 10 chars) when reasonCode is "other"' });
        }

        if (durationMinutes !== undefined && !(Number.isInteger(durationMinutes) && durationMinutes > 0)) {
            return res.status(400).json({ error: 'durationMinutes must be a whole number of minutes' });
        }

        const overrideId = uuidv4();
        const now = Date.now();
        const duration = Math.min(durationMinutes || DEFAULT_DURATION_MINUTES, MAX_DURATION_MINUTES);
        const expiresAt = now + duration * 60 * 1000;

        const override: ActiveOverride = {
            grantId: overrideId,
            actorId: user.id,
            patientId,
            reasonCode,
            reasonText: reasonText || EMERGENCY_REASONS.find(r => r.code === reasonCode)!.display,
            grantedAtMs: now,
            expiresAtMs: expiresAt,
        };

        // Both rows or none: no override without its record. A new grant for the same patient replaces the running one.
        await getRegionalClient(region).send(new TransactWriteCommand({ TransactItems: [
            { Put: { TableName: emergencyTable(), Item: {
                overrideId,
                actorId: user.id,
                patientId,
                reasonCode,
                reasonText: override.reasonText,
                grantedAt: new Date(now).toISOString(),
                expiresAt: new Date(expiresAt).toISOString(),
                durationMinutes: duration,
                status: 'active',
                region,
                ipAddress: req.ip,
                ttl: Math.floor(expiresAt / 1000) + 7 * 365 * 24 * 60 * 60, // 7-year retention
            } } },
            { Put: { TableName: emergencyTable(), Item: {
                ...activeKey(user.id, patientId), ...override, ttl: Math.ceil(expiresAt / 1000),
            } } },
        ] }));

        // Enhanced audit: EMERGENCY_ACCESS_GRANTED (separate from normal access)
        await writeAuditLog(user.id, patientId, 'EMERGENCY_ACCESS_GRANTED',
            `Break-glass override granted. Reason: ${override.reasonText}. Duration: ${duration}min.`,
            { region, ipAddress: req.ip, overrideId, reasonCode, role: 'emergency-override' }
        );

        // Trigger breach detection notification (compliance team alert)
        await checkForBreach(user.id, 'EMERGENCY_ACCESS_GRANTED',
            `Emergency PHI access to Patient/${patientId}. Reason: ${reasonCode}. Provider: ${user.id}`,
            region
        );

        res.status(201).json({
            resourceType: 'AuditEvent',
            id: overrideId,
            type: { system: 'http://dicom.nema.org/resources/ontology/DCM', code: '110113', display: 'Security Alert' },
            action: 'E',
            recorded: new Date(now).toISOString(),
            outcome: '0',
            agent: [{
                requestor: true,
                who: { reference: `Practitioner/${user.id}` },
                role: [{ text: 'emergency-access-provider' }],
            }],
            entity: [{
                what: { reference: `Patient/${patientId}` },
            }],
            extension: [{
                url: 'http://mediconnect.health/fhir/emergency-access',
                valueString: JSON.stringify({
                    overrideId,
                    reasonCode,
                    durationMinutes: duration,
                    expiresAt: new Date(expiresAt).toISOString(),
                }),
            }],
            message: `Emergency access granted. Expires: ${new Date(expiresAt).toISOString()}`,
        });

    } catch (error: any) {
        safeError('Emergency access request error:', error);
        res.status(500).json({ error: 'Failed to process emergency access request' });
    }
};

// ─── Middleware: Check if request is under emergency override ────────────────

export const emergencyAccessMiddleware = async (req: Request, _res: Response, next: NextFunction) => {
    const user = (req as any).user;
    const patientId = req.params.patientId || req.body?.patientId;
    if (!user?.id || typeof patientId !== 'string' || !patientId) return next();

    try {
        const override = await findActiveOverride(requestJurisdiction(req), user.id, patientId);
        if (override) {
            // Tag the request as emergency-override for downstream audit
            (req as any).emergencyOverride = {
                overrideId: override.grantId,
                reasonCode: override.reasonCode,
                grantedAt: override.grantedAtMs,
                expiresAt: override.expiresAtMs,
            };
        }
    } catch (error) {
        // Without the table there is no proof of an override: the normal access rule decides.
        safeError('Emergency override lookup failed', error);
    }
    next();
};

// ─── GET /emergency-access/active — List active overrides (admin only) ──────

export const getActiveOverrides = async (req: Request, res: Response) => {
    const user = (req as any).user;
    if (!user.isAdmin && !user.isDoctor) {
        return res.status(403).json({ error: 'Access denied' });
    }
    // A doctor sees only their own overrides, and only while approved; the full list is for administrators.
    const region = requestJurisdiction(req);
    if (!user.isAdmin) {
        try {
            if (!await isApprovedDoctor(region, user.id)) return res.status(403).json({ error: 'Access denied' });
        } catch (error) {
            safeError('Emergency override list check failed', error);
            return res.status(503).json({ error: 'Access verification is temporarily unavailable' });
        }
    }

    try {
        const overrides = await listActiveOverrides(region, user.isAdmin ? undefined : user.id);
        const active = overrides.map(override => ({
            overrideId: override.grantId,
            actorId: override.actorId,
            patientId: override.patientId,
            reasonCode: override.reasonCode,
            reasonText: override.reasonText,
            grantedAt: new Date(override.grantedAtMs).toISOString(),
            expiresAt: new Date(override.expiresAtMs).toISOString(),
            remainingMinutes: Math.round((override.expiresAtMs - Date.now()) / 60000),
        }));
        res.json({ total: active.length, overrides: active });
    } catch (error) {
        safeError('Emergency override list failed', error);
        res.status(503).json({ error: 'Active overrides are temporarily unavailable' });
    }
};

// ─── POST /emergency-access/:overrideId/revoke — Revoke an override ─────────

export const revokeEmergencyAccess = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const { overrideId } = req.params;
        const region = requestJurisdiction(req);

        if (!user.isAdmin && !user.isDoctor) {
            return res.status(403).json({ error: 'Access denied' });
        }
        if (!user.isAdmin && !await isApprovedDoctor(region, user.id)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        // A doctor may revoke only their own override.
        const db = getRegionalClient(region);
        const { Item: grant } = await db.send(new GetCommand({ TableName: emergencyTable(), Key: { overrideId }, ConsistentRead: true }));
        const own = grant?.actorId && grant.patientId && (user.isAdmin || grant.actorId === user.id);
        const active = own ? await findActiveOverride(region, grant.actorId, grant.patientId) : undefined;
        if (!active || active.grantId !== overrideId) {
            return res.status(404).json({ error: 'Override not found or already expired' });
        }
        const revokedPatientId = active.patientId;
        try {
            // The condition keeps a newer grant for the same patient from being ended by the id of an older one.
            await db.send(new TransactWriteCommand({ TransactItems: [
                { Delete: { TableName: emergencyTable(), Key: activeKey(active.actorId, active.patientId),
                    ConditionExpression: 'grantId = :grant', ExpressionAttributeValues: { ':grant': overrideId } } },
                { Update: { TableName: emergencyTable(), Key: { overrideId },
                    UpdateExpression: 'SET #s = :s, revokedBy = :rb, revokedAt = :ra', ConditionExpression: 'attribute_exists(overrideId)',
                    ExpressionAttributeNames: { '#s': 'status' },
                    ExpressionAttributeValues: { ':s': 'revoked', ':rb': user.id, ':ra': new Date().toISOString() } } },
            ] }));
        } catch (error: any) {
            if (error?.name !== 'TransactionCanceledException') throw error;
            return res.status(409).json({ error: 'The override changed meanwhile. Reload the list and try again.' });
        }

        await writeAuditLog(user.id, revokedPatientId, 'EMERGENCY_ACCESS_REVOKED',
            `Emergency access override ${overrideId} revoked`,
            { region, ipAddress: req.ip, overrideId }
        );

        res.json({ message: 'Emergency access override revoked', overrideId });

    } catch (error: any) {
        safeError('Revoke emergency access error:', error);
        res.status(500).json({ error: 'Failed to revoke emergency access' });
    }
};

// ─── GET /emergency-access/reasons — List valid emergency reasons ────────────

export const getEmergencyReasons = (_req: Request, res: Response) => {
    res.json({ reasons: EMERGENCY_REASONS });
};
