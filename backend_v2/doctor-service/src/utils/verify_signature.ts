import { GetCommand } from "@aws-sdk/lib-dynamodb";
// 🟢 ARCHITECTURE FIX: Use Shared Factories to support US and EU audits
import { getRegionalClient } from '../../../shared/aws-config';
import { verifyPrescriptionSignature } from '../../../shared/prescription-signing';
import { writeAuditLog } from "../../../shared/audit";
import { safeLog, safeError } from '../../../shared/logger';
import { requiredEnv } from '../../../shared/settings';

/**
 * runPerfectAudit - Clinical Integrity Verifier
 * 🟢 GDPR FIX: Now accepts 'region' to prevent US-EU data leakage.
 */
async function runPerfectAudit(prescriptionId: string, region: string = "us-east-1") {
    
    // 1. Initialize Regional Infrastructure
    const docClient = getRegionalClient(region);

    safeLog(`🔍 [AUDIT][${region.toUpperCase()}] Fetching Prescription: ${prescriptionId}`);

    // 2. Fetch the Clinical Record
    const result = await docClient.send(new GetCommand({
        TableName: requiredEnv("TABLE_PRESCRIPTIONS"),
        Key: { prescriptionId }
    }));

    const item = result.Item;
    if (!item) {
        safeError("❌ Error: Prescription record not found in this region.");
        return;
    }

    /**
     * 🟢 FHIR INTEGRITY FIX: 
     * We verify the 'resource' object itself. This ensures that the medical data 
     * shared with hospitals is exactly what the doctor signed.
     */
    const dataToVerify = JSON.stringify(item.resource || {
        prescriptionId: item.prescriptionId,
        patientName: item.patientName,
        doctorName: item.doctorName,
        medication: item.medication,
        dosage: item.dosage,
        instructions: item.instructions,
        timestamp: item.timestamp
    });

    safeLog("🔒 Step 2: Validating digital signature against the regional verification keys...");

    // 3. Perform cryptographic verification (current key plus retired keys kept for old prescriptions)
    try {
        const valid = await verifyPrescriptionSignature(dataToVerify, item.signature, region);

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

// Example usage for an EU prescription
// runPerfectAudit("d17c2fb3-022b...", "EU");
// Default usage for US
const targetId = requiredEnv('AUDIT_TARGET_ID');
runPerfectAudit(targetId, "US");
