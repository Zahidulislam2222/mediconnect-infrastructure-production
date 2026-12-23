import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from './aws-config';
import { writeAuditLog } from './audit';
import { safeError } from './logger';
import { TABLE_NAMES, setting } from './settings';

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
        });
        const data = await response.json().catch(() => ({})) as { detail?: unknown; fhirResource?: unknown };
        // A closed account, or somebody who is no patient; and a file that is no scan.
        if ([400, 403].includes(response.status)) return res.status(response.status).json({ error: typeof data.detail === 'string' ? data.detail : 'Not accepted' });
        if (!response.ok || !data.fhirResource) throw new Error(`The imaging service answered ${response.status}`);

        await getRegionalClient(user.region).send(new PutCommand({
            TableName: TABLE_NAMES.ehr,
            Item: { patientId: user.sub, recordId: randomUUID(), type: 'IMAGING_STUDY', resource: data.fhirResource, createdAt: new Date().toISOString() },
        }));
        await writeAuditLog(user.sub, user.sub, 'UPLOAD_DICOM', 'DICOM imaging study uploaded', { region: user.region, ipAddress: req.ip });
        res.status(200).json({ message: 'Scan processed successfully', resource: data.fhirResource });
    } catch (error) {
        safeError('DICOM processing failed', { error: (error as Error)?.message });
        res.status(500).json({ error: 'Failed to process DICOM' });
    }
};
