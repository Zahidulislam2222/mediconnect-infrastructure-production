import { Request, Response, NextFunction } from 'express';
import { getRegionalClient } from '../../../shared/aws-config';
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { logger } from "../../../shared/logger";
import { setting } from '../../../shared/settings';
import { ACCOUNT_SUSPENDED, isPatientSuspended } from '../../../shared/account-status';
import { assistantCopy } from '../utils/assistant-content';
import { languageOf, withEmergencyLine } from './emergency.middleware';

type Access = 'open' | 'unverified' | 'suspended';

/** The caller's identity check, read fresh. A patient whose record is being erased counts as not verified. */
async function accessOf(user: any): Promise<Access> {
    const db = getRegionalClient(user.region);
    if (user.isDoctor) {
        const { Item } = await db.send(new GetCommand({ TableName: setting("TABLE_DOCTORS"), Key: { doctorId: user.id }, ProjectionExpression: "isIdentityVerified, verificationStatus" }));
        return Item?.isIdentityVerified === true && Item.verificationStatus === 'APPROVED' ? 'open' : 'unverified';
    }
    const { Item } = await db.send(new GetCommand({ TableName: setting("TABLE_PATIENTS"), Key: { patientId: user.id }, ProjectionExpression: "isIdentityVerified, erasure, #status", ExpressionAttributeNames: { "#status": "status" } }));
    if (Item?.isIdentityVerified !== true || ['IN_PROGRESS', 'RETRY_REQUIRED', 'COMPLETED'].includes(Item.erasure?.state)) return 'unverified';
    return isPatientSuspended(Item) ? 'suspended' : 'open';
}

const identityCheck = ({ whileSuspended = false } = {}) => async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user || !user.id) return res.status(401).json({ error: "Unauthorized" });
    try {
        const access = await accessOf(user);
        if (access === 'open') return next();
        if (access === 'suspended') return whileSuspended ? next() : res.status(403).json(ACCOUNT_SUSPENDED);
        return res.status(403).json({ error: user.isDoctor
            ? "Compliance Block: You must verify your Medical Credentials before accessing the calendar."
            : "HIPAA Security Block: You must complete Photo ID Verification before booking appointments." });
    } catch (error) {
        logger.error("[VERIFICATION] Verification middleware error", { error: (error as any).message });
        return res.status(500).json({ error: "Security validation failed" });
    }
};

export const requireIdentityVerification = identityCheck();
/** For messages already sent and visits already booked, which a suspended patient keeps; sending a message has its own check. */
export const requireIdentityForExisting = identityCheck({ whileSuspended: true });

/** The same rule for the assistant. It runs after the emergency check, and its refusals still say where to turn. */
export const requireAssistantAccess = async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user || !user.id) return res.status(401).json({ error: "Unauthorized" });
    const errors = assistantCopy.errors[languageOf(req)];
    try {
        const access = await accessOf(user);
        if (access === 'open') return next();
        if (access === 'suspended') return res.status(403).json({ error: ACCOUNT_SUSPENDED.error, message: withEmergencyLine(req, errors.suspended) });
        return res.status(403).json({ error: 'IDENTITY_NOT_VERIFIED', message: withEmergencyLine(req, errors.identity) });
    } catch (error) {
        logger.error("[VERIFICATION] Assistant access check failed", { error: (error as any).message });
        return res.status(503).json({ error: 'ASSISTANT_UNAVAILABLE', message: withEmergencyLine(req, errors.unavailable) });
    }
};
