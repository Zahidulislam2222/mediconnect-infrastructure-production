import { GetCommand } from "@aws-sdk/lib-dynamodb";
// 🟢 ARCHITECTURE FIX: Use Shared Factories to support US and EU audits
import { getRegionalClient } from '../../../shared/aws-config';
import { verifyPrescriptionSignature } from '../../../shared/prescription-signing';
import { writeAuditLog } from "../../../shared/audit";
import { safeLog, safeError } from '../../../shared/logger';
import { decryptPHI } from '../../../shared/kms-crypto';
import { requiredEnv, requiredResourceName } from '../../../shared/settings';
import { ERASED_NAME_MARKERS, issuedPayloadCandidates } from './prescription-payload';

/**
 * runPerfectAudit - Clinical Integrity Verifier
 * 🟢 GDPR FIX: Now accepts 'region' to prevent US-EU data leakage.
 */
async function runPerfectAudit(prescriptionId: string, region: string) {
    
    // 1. Initialize Regional Infrastructure
    const docClient = getRegionalClient(region);

    safeLog(`🔍 [AUDIT][${region.toUpperCase()}] Fetching Prescription: ${prescriptionId}`);

    // 2. Fetch the Clinical Record
    const result = await docClient.send(new GetCommand({
        TableName: requiredResourceName("TABLE_PRESCRIPTIONS"),
        Key: { prescriptionId }
    }));

    const item = result.Item;
    if (!item) {
        safeError("❌ Error: Prescription record not found in this region.");
        return;
    }

    // The signature covers the issuance record with plaintext names (utils/prescription-payload.ts, T8-10). The
    // stored row holds encrypted names and the later refill/payment state, so rebuild exactly what was signed.
    const issuedPayloads = async (): Promise<string[]> => {
        const names = await decryptPHI({ patientName: item.patientName || '', doctorName: item.doctorName || '' }, region);
        // T8-19: an erasure marker is checked against the named person's own record.
        const owner = async (table: string, key: Record<string, string>, marked: boolean) => marked && Object.values(key)[0]
            ? (await docClient.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item : undefined;
        const owners = {
            patient: await owner(requiredResourceName('TABLE_PATIENTS'), { patientId: item.patientId }, ERASED_NAME_MARKERS.includes(item.patientName)),
            doctor: await owner(requiredEnv('DYNAMO_TABLE'), { doctorId: item.doctorId }, ERASED_NAME_MARKERS.includes(item.doctorName)),
        };
        return issuedPayloadCandidates(item, { patientName: names.patientName, doctorName: names.doctorName }, owners);
    };

    safeLog("🔒 Step 2: Validating digital signature against the regional verification keys...");

    // 3. Perform cryptographic verification (current key plus retired keys kept for old prescriptions)
    try {
        let valid = false;
        for (const payload of await issuedPayloads()) {
            if (await verifyPrescriptionSignature(payload, item.signature, region)) { valid = true; break; }
        }

        if (valid) {
            safeLog("✅ [LEGAL AUDIT PASSED]: Identity and Integrity 100% Verified.");

            // 🟢 HIPAA FIX: Record the Audit Action
            await writeAuditLog(
                "SYSTEM_AUDITOR", 
                item.patientId, 
                "INTEGRITY_VERIFICATION_SUCCESS", 
                `Verified clinical signature for Rx: ${prescriptionId}`,
                { region, ipAddress: "127.0.0.1" }
            );
        } else {
            safeError("🚨 [SECURITY ALERT]: Signature is INVALID. Data may have been tampered with.");
        }
    } catch (e: any) {
        safeError("❌ [AUDIT FAILED]:", e.message);
        
        // Log the failure for HIPAA investigation
        await writeAuditLog(
            "SYSTEM_AUDITOR", 
            item.patientId || "UNKNOWN", 
            "INTEGRITY_VERIFICATION_FAILURE", 
            `Verification failed for Rx: ${prescriptionId}. Error: ${e.message}`,
            { region, ipAddress: "127.0.0.1" }
        );
    }
}

// Usage: AUDIT_TARGET_ID=<prescriptionId> AUDIT_REGION=US|EU node dist/.../verify_signature.js
const targetId = requiredEnv('AUDIT_TARGET_ID');
const auditRegion = requiredEnv('AUDIT_REGION').toUpperCase();
if (auditRegion !== 'US' && auditRegion !== 'EU') throw new Error('AUDIT_REGION must be US or EU');
runPerfectAudit(targetId, auditRegion);
