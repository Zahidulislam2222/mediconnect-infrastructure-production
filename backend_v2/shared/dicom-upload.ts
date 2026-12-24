import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from './aws-config';
import { writeAuditLog } from './audit';
import { ACCOUNT_CLOSING, PATIENT_OPEN } from './erasure';
import { safeError } from './logger';
import { TABLE_NAMES, requiredPositiveInteger, requiredResourceName, setting } from './settings';

/** POST /upload-scan: sends a scan to the imaging service and puts the study into the person's own record. */
export const uploadDicom = async (req: Request, res: Response) => {
    const user = (req as any).user, file = (req as any).file;
    if (!file) return res.status(400).json({ error: 'No DICOM file provided' });

    try {
        const form = new FormData();
        form.append('file', new Blob([file.buffer], { type: 'application/dicom' }), file.originalname);
        // The imaging service checks the sign-in itself, so the caller's own token goes with the file.
        const response = await fetch(new URL('/api/v1/upload', setting('DICOM_SERVICE_URL')), {
            method: 'POST', body: form,
            headers: { authorization: String(req.headers.authorization ?? ''), 'x-user-region': user.region },
            signal: AbortSignal.timeout(requiredPositiveInteger('DICOM_UPLOAD_TIMEOUT_MS')),
        });
        const data = await response.json().catch(() => ({})) as { detail?: unknown; error?: unknown; fhirResource?: unknown };
        // A closed account, or somebody who is no patient; a file that is no scan or too big; too many uploads.
        if ([400, 403, 413, 429].includes(response.status)) return res.status(response.status).json({ error: [data.detail, data.error].find(text => typeof text === 'string') ?? 'Not accepted' });
        if (!response.ok || !data.fhirResource) throw new Error(`The imaging service answered ${response.status}`);

        // The account may have been closed while the scan was stored. The erasure waits for
        // uploads that began before its approval (PRIVACY_UPLOAD_SETTLE_SECONDS) and removes the files; no new record may appear.
        try {
            await getRegionalClient(user.region).send(new TransactWriteCommand({ TransactItems: [
                { ConditionCheck: { TableName: requiredResourceName('TABLE_PATIENTS'), Key: { patientId: user.sub }, ConditionExpression: PATIENT_OPEN.condition,
                    ExpressionAttributeNames: PATIENT_OPEN.names, ExpressionAttributeValues: PATIENT_OPEN.values } },
                { Put: { TableName: TABLE_NAMES.ehr,
                    Item: { patientId: user.sub, recordId: randomUUID(), type: 'IMAGING_STUDY', resource: data.fhirResource, createdAt: new Date().toISOString() } } },
            ] }));
        } catch (error: any) {
            if (error?.name !== 'TransactionCanceledException' || error.CancellationReasons?.[0]?.Code !== 'ConditionalCheckFailed') throw error;
            return res.status(403).json(ACCOUNT_CLOSING);
        }
        await writeAuditLog(user.sub, user.sub, 'UPLOAD_DICOM', 'DICOM imaging study uploaded', { region: user.region, ipAddress: req.ip });
        res.status(200).json({ message: 'Scan processed successfully', resource: data.fhirResource });
    } catch (error) {
        safeError('DICOM processing failed', { error: (error as Error)?.message });
        res.status(500).json({ error: 'Failed to process DICOM' });
    }
};
