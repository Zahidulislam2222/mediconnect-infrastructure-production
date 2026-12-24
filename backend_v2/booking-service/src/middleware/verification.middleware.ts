import { Request, Response, NextFunction } from 'express';
import { getRegionalClient } from '../../../shared/aws-config';
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { safeError } from '../../../shared/logger';
import { requiredResourceName, setting } from '../../../shared/settings';
import { ACCOUNT_SUSPENDED, isPatientSuspended } from '../../../shared/account-status';

const identityCheck = ({ whileSuspended = false } = {}) => async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user || !user.id) return res.status(401).json({ error: "Unauthorized" });

    try {
        const db = getRegionalClient(user.region);
        
        if (user.isDoctor) {
            // Check Doctor Verification
            const result = await db.send(new GetCommand({
                TableName: setting("TABLE_DOCTORS"),
                Key: { doctorId: user.id },
                ProjectionExpression: "isIdentityVerified, verificationStatus"
            }));

            if (!result.Item || result.Item.isIdentityVerified !== true || result.Item.verificationStatus !== 'APPROVED') {
                return res.status(403).json({ error: "Compliance Block: You must verify your Medical Credentials before accessing the calendar." });
            }
        } else {
            // Check Patient Verification
            const result = await db.send(new GetCommand({
                TableName: requiredResourceName("TABLE_PATIENTS"),
                Key: { patientId: user.id },
                ProjectionExpression: "isIdentityVerified, #status",
                ExpressionAttributeNames: { "#status": "status" }
            }));

            if (!result.Item || result.Item.isIdentityVerified !== true) {
                return res.status(403).json({ error: "HIPAA Security Block: You must complete Photo ID Verification before booking appointments." });
            }
            if (!whileSuspended && req.method !== 'GET' && isPatientSuspended(result.Item)) return res.status(403).json(ACCOUNT_SUSPENDED);
        }
        
        next();
    } catch (error) {
        safeError("Verification Middleware Error:", error);
        res.status(500).json({ error: "Security validation failed" });
    }
};

export const requireIdentityVerification = identityCheck();
/** For what a suspended patient may still do with a visit or bill that already exists. */
export const requireIdentityForExisting = identityCheck({ whileSuspended: true });
