import { requestJurisdiction } from '../../../../shared/region-context';
import { Request, Response } from "express";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
// 🟢 ARCHITECTURE FIX: Use Shared Factory (Prevents Region Lock & Socket Exhaustion)
import { getRegionalClient } from '../../../../shared/aws-config';
import { writeAuditLog } from '../../../../shared/audit';
import { decryptPHI, isPhiCiphertext } from '../../../../shared/kms-crypto';
import { safeError } from '../../../../shared/logger';
import { setting } from '../../../../shared/settings';
import { requirePatientClinicalAccess } from '../../../../shared/patient-access-http';

const TABLE_GRAPH = setting("TABLE_GRAPH");

// 🟢 COMPILER FIX: Safely extract region string
const extractRegion = (req: Request): string => requestJurisdiction(req);

export const getRelationships = async (req: Request, res: Response) => {
    try {
        const authUser = (req as any).user;
        
        // 🟢 GDPR FIX: Define Regional Client based on user header
        const userRegion = extractRegion(req);
        const docClient = getRegionalClient(userRegion);

        let { entityId } = req.query as { entityId: string };

        if (!entityId) return res.status(400).json({ error: "Missing entityId" });

        // 🟢 UX FIX: Resolve "PATIENT" alias to the authenticated user's ID
        if (entityId === "PATIENT") {
            entityId = `PATIENT#${authUser.sub}`;
        }

        // A care network names the patient's doctors and medicines, so it follows the rule of the patient's other records:
        // the patient, or an approved doctor who treats them. Networks of doctors (their patients) are not served here.
        const patientId = typeof entityId === 'string' ? /^PATIENT#(.+)$/.exec(entityId)?.[1] : undefined;
        if (!patientId) return res.status(400).json({ error: "Invalid entityId" });
        if (!await requirePatientClinicalAccess(req as any, res, patientId)) {
            await writeAuditLog(authUser.sub, patientId, "UNAUTHORIZED_GRAPH_ACCESS", "Blocked attempt to view care network", { region: userRegion, ipAddress: req.ip });
            return;
        }

        const command = new QueryCommand({
            TableName: TABLE_GRAPH,
            KeyConditionExpression: "PK = :pk",
            ExpressionAttributeValues: { ":pk": entityId }
        });

        const response = await docClient.send(command);
        const rawItems = response.Items || [];

        // Decrypt encrypted PHI names from graph-data
        for (const item of rawItems) {
            try {
                if (isPhiCiphertext(item.doctorName)) {
                    const decrypted = await decryptPHI({ doctorName: item.doctorName }, userRegion);
                    item.doctorName = decrypted.doctorName || item.doctorName;
                }
                if (isPhiCiphertext(item.patientName)) {
                    const decrypted = await decryptPHI({ patientName: item.patientName }, userRegion);
                    item.patientName = decrypted.patientName || item.patientName;
                }
            } catch { /* KMS unavailable — return as-is */ }
        }

        // 🟢 FHIR R4 MAPPING: Transform DynamoDB Graph -> FHIR CareTeam Resource
        // This makes the data interoperable with hospital systems.
        const fhirCareTeam = {
            resourceType: "CareTeam",
            id: entityId.replace('PATIENT#', ''),
            status: "active",
            subject: { 
                reference: `Patient/${entityId.replace('PATIENT#', '')}`,
                display: "Current Patient"
            },
            participant: rawItems.map((item: any) => ({
                role: [{ 
                    text: item.relationship || "Care Provider" 
                }],
                member: {
                    // Extract ID from SK (e.g., "DOCTOR#123" -> "Practitioner/123")
                    reference: item.SK.includes('DOCTOR#') 
                        ? `Practitioner/${item.SK.replace('DOCTOR#', '')}` 
                        : `RelatedPerson/${item.SK}`,
                    display: item.doctorName || item.patientName || "Unknown Provider"
                },
                period: {
                    start: item.createdAt || new Date().toISOString()
                }
            })),
            meta: {
                lastUpdated: new Date().toISOString(),
                tag: [{ system: "https://mediconnect.com/region", code: userRegion }]
            }
        };

        // HIPAA Audit Log (Using Shared Service)
        const logTargetId = entityId.includes('#') ? entityId.split('#')[1] : entityId;
        await writeAuditLog(
            authUser.sub, 
            logTargetId, 
            "ACCESS_CARE_TEAM", 
            `Viewed ${rawItems.length} members in Care Team`,
            { region: userRegion, ipAddress: req.ip }
        );

        res.json({
            // Return standard FHIR resource
            resource: fhirCareTeam,
            // Keep legacy array for current frontend compatibility if needed
            connections: rawItems, 
            timestamp: new Date().toISOString()
        });

    } catch (error: any) {
        safeError("Relationship Graph Error:", error);
        res.status(500).json({ error: "Failed to load care network" });
    }
};