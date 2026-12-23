/**
 * Retry of doctor erasure steps that failed (T8-47). The doctor's sign-in is already gone by then, so an administrator
 * runs it. Every step of the erasure can be repeated safely; the run replaces the recorded list with what still failed.
 */
import { NextFunction, Request, Response } from 'express';
import { ScanCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from '../../../shared/aws-config';
import { writeAuditLog } from '../../../shared/audit';
import { allItems } from '../../../shared/patient-data-tables';
import { requestJurisdiction } from '../../../shared/region-context';
import { setting } from '../../../shared/settings';
import { ERASED_STATUS, eraseDoctor } from './doctor.controller';

/** GET /doctors/erasures/incomplete */
export async function listIncompleteErasures(req: Request, res: Response, next: NextFunction) {
    try {
        const region = requestJurisdiction(req);
        const rows = await allItems(getRegionalClient(region) as any, ExclusiveStartKey => new ScanCommand({
            TableName: setting('DYNAMO_TABLE'), ExclusiveStartKey,
            FilterExpression: 'verificationStatus = :erased AND size(erasureIncompleteSteps) > :none',
            ExpressionAttributeValues: { ':erased': ERASED_STATUS, ':none': 0 },
        }));
        await writeAuditLog((req as any).user.id, 'SYSTEM', 'DOCTOR_ERASURES_LISTED', `Incomplete: ${rows.length}`, { region, ipAddress: req.ip });
        res.json({ erasures: rows.map(row => ({ doctorId: row.doctorId, steps: row.erasureIncompleteSteps, startedAt: row.erasureStartedAt ?? null })) });
    } catch (error) { next(error); }
}

/** POST /doctors/erasures/:id/retry */
export async function retryDoctorErasure(req: Request, res: Response, next: NextFunction) {
    try { await eraseDoctor(req, res, { retriedBy: (req as any).user.id }); } catch (error) { next(error); }
}
