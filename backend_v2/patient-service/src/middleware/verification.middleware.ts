import { Request, Response, NextFunction } from 'express';
import { getRegionalClient } from '../../../shared/aws-config';
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { safeError } from '../../../shared/logger';
import { setting } from '../../../shared/settings';
import { ACCOUNT_SUSPENDED, isPatientSuspended } from '../../../shared/account-status';
import { ACCOUNT_CLOSING, closedAccount, patientErasureConfirmed } from '../../../shared/erasure';

export const requireIdentityVerification = async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user || !user.id) return res.status(401).json({ error: "Unauthorized" });

    try {
        const db = getRegionalClient(user.region);
        const result = await db.send(new GetCommand({
            TableName: setting("DYNAMO_TABLE"),
            Key: { patientId: user.id },
            ProjectionExpression: "isIdentityVerified, #status, erasure, erasureApproval",
            ExpressionAttributeNames: { "#status": "status" }
        }));

        // 🟢 HIPAA BLOCK: If they do not exist or are not verified, kick them out.
        if (!result.Item || result.Item.isIdentityVerified !== true) {
            // An erased account has no verified identity either; asking it for a photo ID would be wrong.
            if (patientErasureConfirmed(result.Item)) return res.status(403).json(ACCOUNT_CLOSING);
            return res.status(403).json({ 
                error: "HIPAA Security Block: You must complete Photo ID Verification to access medical features." 
            });
        }
        if (req.method !== 'GET' && isPatientSuspended(result.Item)) return res.status(403).json(ACCOUNT_SUSPENDED);

        next();
    } catch (error) {
        safeError("Verification Middleware Error:", error);
        res.status(500).json({ error: "Security validation failed" });
    }
};

/** For a GET route that starts something new (linking an insurance account): not while suspended, being erased or erased. */
export const requireOpenAccount = async (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    try {
        const { Item } = await getRegionalClient(user.region).send(new GetCommand({
            TableName: setting("DYNAMO_TABLE"), Key: { patientId: user.id }, ConsistentRead: true,
            ProjectionExpression: "patientId, #status, erasure, erasureApproval, erasureOwner", ExpressionAttributeNames: { "#status": "status" }
        }));
        const refusal = closedAccount(Item);
        if (refusal) return res.status(403).json(refusal);
        next();
    } catch (error) {
        safeError("Account check failed:", error);
        res.status(500).json({ error: "Security validation failed" });
    }
};
