import { Request, Response, NextFunction } from 'express';
import { getRegionalClient } from '../../../shared/aws-config';
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { logger } from "../../../shared/logger";
import { setting } from '../../../shared/settings';
import { assistantCopy } from '../utils/assistant-content';
import { emergencyLine } from '../utils/emergency';

/** The caller's identity check, read fresh. A patient whose record is being erased counts as not verified. */
async function isVerified(user: any): Promise<boolean> {
    const db = getRegionalClient(user.region);
    if (user.isDoctor) {
        const { Item } = await db.send(new GetCommand({ TableName: setting("TABLE_DOCTORS"), Key: { doctorId: user.id }, ProjectionExpression: "isIdentityVerified, verificationStatus" }));
        return Item?.isIdentityVerified === true && Item.verificationStatus === 'APPROVED';
    }
    const { Item } = await db.send(new GetCommand({ TableName: setting("TABLE_PATIENTS"), Key: { patientId: user.id }, ProjectionExpression: "isIdentityVerified, erasure" }));
    return Item?.isIdentityVerified === true && !['IN_PROGRESS', 'RETRY_REQUIRED', 'COMPLETED'].includes(Item.erasure?.state);
}

export const requireIdentityVerification = async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user || !user.id) return res.status(401).json({ error: "Unauthorized" });
    try {
        if (await isVerified(user)) return next();
        return res.status(403).json({ error: user.isDoctor
            ? "Compliance Block: You must verify your Medical Credentials before accessing the calendar."
            : "HIPAA Security Block: You must complete Photo ID Verification before booking appointments." });
    } catch (error) {
        logger.error("[VERIFICATION] Verification middleware error", { error: (error as any).message });
        return res.status(500).json({ error: "Security validation failed" });
    }
};

/** The same rule for the assistant. It runs after the emergency check, and its refusals still say where to turn. */
export const requireAssistantAccess = async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user || !user.id) return res.status(401).json({ error: "Unauthorized" });
    const line = emergencyLine(/^eu/i.test(String(user.region ?? '')) ? 'EU' : 'US', 'en');
    try {
        if (await isVerified(user)) return next();
        return res.status(403).json({ error: 'IDENTITY_NOT_VERIFIED', message: `${assistantCopy.errors.identity}\n\n${line}` });
    } catch (error) {
        logger.error("[VERIFICATION] Assistant access check failed", { error: (error as any).message });
        return res.status(503).json({ error: 'ASSISTANT_UNAVAILABLE', message: `${assistantCopy.errors.unavailable}\n\n${line}` });
    }
};
