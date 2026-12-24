import { requestJurisdiction } from '../../../../shared/region-context';
import { canReadPatientClinicalData } from '../../../../shared/patient-access';
import { mapVitalObservations } from '../../../../shared/fhir-vitals';
import { projectVitalData, projectVitalAnalytics } from '../../../../shared/vital-data';
import { resolveAuthRegion } from '../../../../shared/region-context';
import { loadAnalyticsRowBatched, contentKey } from '../../../../shared/analytics-sink';
import { z } from 'zod';
import { Request, Response } from "express";
import { getRegionalClient } from '../../../../shared/aws-config';
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { writeAuditLog } from "../../../../shared/audit";
import { safeError } from '../../../../shared/logger';
import { createHash } from 'crypto';
import { getVitalsSettings, requiredEnv, setting } from '../../../../shared/settings';

export const getVitals = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
        // FHIR search alias: subject → patientId
        const query = z.object({
            patientId: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/),
            limit: z.coerce.number().int().positive().max(getVitalsSettings().historyLimit),
        }).safeParse({ patientId: req.query.patientId || req.query.subject || req.query.patient, limit: req.query.limit ?? 1 });
        if (!query.success) return res.status(400).json({ error: 'Invalid patient or history limit' });
        const { patientId, limit } = query.data;
        const requesterId = (req as any).user?.id;
        if (!requesterId) return res.status(401).json({ error: 'Authentication required' });
        const userRegion = requestJurisdiction(req);
        if (!await canReadPatientClinicalData(req, patientId)) {
            return res.status(403).json({ error: 'Access to this patient is not authorized' });
        }

        // 🟢 ARCHITECTURE FIX: Dynamic Table Name Evaluation
        const TABLE_VITALS = setting("DYNAMO_TABLE_VITALS");
        const dynamicDb = getRegionalClient(userRegion);

        const response = await dynamicDb.send(new QueryCommand({
            TableName: TABLE_VITALS,
            KeyConditionExpression: "patientId = :pid",
            ExpressionAttributeValues: { ":pid": patientId },
            ScanIndexForward: false,
            Limit: limit
        }));

        // 🟢 HIPAA FIX: Immutable Audit Log for viewing Protected Health Information (PHI)
        await writeAuditLog(requesterId, patientId, "READ_VITALS", `Viewed ${response.Items?.length || 0} recent vitals`, { region: userRegion, ipAddress: req.ip, requirePersistence: true });

        if (!response.Items || response.Items.length === 0) {
            return res.status(404).json({
                message: "No vitals data found for this patient.",
                history: [],
                fhirBundle: { resourceType: "Bundle", type: "searchset", total: 0, entry: [] }
            });
        }

        const history = response.Items.map(row => projectVitalData(row, patientId));

        const entries = mapVitalObservations(patientId, history);
        const fhirBundle = {
            resourceType: 'Bundle', type: 'searchset', total: entries.length,
            entry: entries,
        };

        res.json({
            vitals: history[0],
            history,
            fhirBundle: fhirBundle,
            region: userRegion
        });

    } catch (err: any) {
        safeError("Vitals Error:", err.message);
        res.status(503).json({ error: "Vitals are temporarily unavailable." });
    }
};

/** Confirm the regional load job that carries this telemetry row (free; streaming inserts are billed, owner plan M4).
 * Readings are batched per region and window (IOT_ANALYTICS_BATCH_WINDOW_MS) so the table stays inside the daily
 * load-job quota; this call resolves when the batch job is done. Salted identifiers remain pseudonymous patient data.
 * The event key includes a hash of the reading, so two devices reporting in the same second are distinct readings.
 */
export const pushVitalToBigQuery = async (patientId: string, vitalData: unknown, regionValue: string) => {
    try {
        const region = resolveAuthRegion(regionValue);
        const data = projectVitalAnalytics(vitalData, patientId);
        const pseudonym = createHash('sha256').update(patientId + requiredEnv('HIPAA_SALT')).digest('hex');
        const row = { ...data, patientId: pseudonym, region };
        await loadAnalyticsRowBatched('vitals', { data: row }, region, `${pseudonym}|${data.timestamp}|${contentKey(row)}`);
    } catch {
        // Provider response bodies, tokens and raw records must not enter operational logs.
        throw new Error('IOT_ANALYTICS_WRITE_UNCONFIRMED');
    }
};

/** The bridge awaits both delivery and its failure audit; neither means durable replay exists. */
export async function recordVitalAnalytics(patientId: string, data: unknown, regionValue: string) {
    const region = resolveAuthRegion(regionValue);
    try {
        await pushVitalToBigQuery(patientId, data, region);
    } catch {
        try {
            await writeAuditLog('SYSTEM', patientId, 'IOT_ANALYTICS_UNCONFIRMED',
                'Telemetry analytics acknowledgment failed; reconciliation required',
                { region, requirePersistence: true });
        } catch {
            throw new Error('IOT_ANALYTICS_FAILURE_AUDIT_UNAVAILABLE');
        }
        throw new Error('IOT_ANALYTICS_WRITE_UNCONFIRMED');
    }
}
