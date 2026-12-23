import { requestJurisdiction } from '../../../shared/region-context';
import { NextFunction, Request, Response } from "express";
import { ComprehendMedicalClient, DetectEntitiesV2Command } from "@aws-sdk/client-comprehendmedical";
import { AICircuitBreaker } from "../utils/ai-circuit-breaker";
import { getSSMParameter } from '../../../shared/aws-config';
import { mapToFHIRDiagnosticReport, scrubPII } from "../utils/fhir-mapper";
import { writeAuditLog } from "../../../shared/audit";
import { safeLog, safeError } from "../../../shared/logger";
import { jsPDF } from "jspdf";
import { v4 as uuidv4 } from "uuid";
import { loadAnalyticsRow } from '../../../shared/analytics-sink';
import { createHash, randomUUID } from "crypto";
import { requiredEnv } from '../../../shared/settings';
import { guessLanguage } from '../utils/assistant-content';
import { AIUnavailableError, parseClinicalAssessment } from '../utils/clinical-assessment';
import { EmergencyMatch, detectEmergency, emergencyGuidance, emergencyLine } from '../utils/emergency';

const aiService = new AICircuitBreaker();

// 🟢 GDPR FIX: Extract Region Helper
const extractRegion = (req: Request): string => requestJurisdiction(req);


const jurisdiction = (region: string): 'US' | 'EU' => region.toUpperCase() === 'EU' ? 'EU' : 'US';

/**
 * C1: an emergency gets the fixed guidance at once, before any language service or model. The answer has the normal
 * shape, so every client shows it; no report is produced.
 */
function showEmergency(req: Request, res: Response, emergency: EmergencyMatch) {
    const region = extractRegion(req);
    writeAuditLog((req as any).user.sub, "AI_SYSTEM", "SYMPTOM_CHECK", "Emergency guidance shown", { region, ipAddress: req.ip })
        .catch((e: any) => safeError("[SYMPTOM] Audit write failed", { error: e?.message }));
    return res.json({ success: true, status: 'available', intent: 'emergency', analysis: { risk: 'Critical', reason: emergencyGuidance(jurisdiction(region), emergency) } });
}

/** Runs before the request limit and the identity check, which must not stand between a person and the guidance. */
export function answerSymptomEmergencyFirst(req: Request, res: Response, next: NextFunction) {
    const emergency = detectEmergency(req.body?.text);
    return emergency ? showEmergency(req, res, emergency) : next();
}

export const checkSymptoms = async (req: Request, res: Response) => {
    const user = (req as any).user;
    const { text } = req.body;
    const sessionId = uuidv4();
    const userRegion = extractRegion(req);

    try {
        const emergency = detectEmergency(text);
        if (emergency) return showEmergency(req, res, emergency);

        // 1. HIPAA: Scrub PII before any processing
        const cleanText = scrubPII(text);

        // 2. GATEKEEPER (Region-Aware AWS Comprehend)
        // 🟢 GDPR FIX: Ensure NLP processing happens in the correct jurisdiction
        // Note: Use 'eu-west-1' (Ireland) if 'eu-central-1' lacks Medical service, ensuring it stays in EU.
        const targetAwsRegion = userRegion.toUpperCase() === 'EU' ? 'eu-west-1' : 'us-east-1';
        const regionalComprehend = new ComprehendMedicalClient({ region: targetAwsRegion });

        const compRes = await regionalComprehend.send(new DetectEntitiesV2Command({ Text: cleanText }));
        const symptoms = compRes.Entities?.filter(e =>
            (e.Category as string) === "MEDICAL_CONDITION" || (e.Category as string) === "SYMPTOM"
        ).map(e => e.Text) || [];

        if (symptoms.length === 0) {
            // The word lists can miss an emergency, and no model sees this message any more.
            return res.status(400).json({ error: `No medical symptoms detected. ${emergencyLine(jurisdiction(userRegion), guessLanguage(cleanText))}` });
        }

        // 3. AI (Anthropic -> OpenRouter, daily call cap; ai-provider.ts)
        const prompt = `Analyze these symptoms: ${symptoms.join(", ")}. Determine risk: High, Medium, or Low. Return ONLY JSON: {"risk": "High|Medium|Low", "reason": "Short explanation"}`;
        const aiResponse = await aiService.generateResponse(prompt, [], userRegion);
        const analysis = parseClinicalAssessment(aiResponse.text);

        // 4. FHIR R4 MAPPING
        const fhirReport = mapToFHIRDiagnosticReport(user.sub, symptoms as string[], analysis, aiResponse.provider);


        // --- 6. PROFESSIONAL CLINICAL PDF GENERATION ---
        const doc = new jsPDF();
        
        doc.setFillColor(63, 81, 181);
        doc.rect(0, 0, 210, 25, "F");
        doc.setTextColor(255, 255, 255);
        doc.setFontSize(18);
        doc.text("MediConnect: Clinical AI Assessment", 10, 16);

        doc.setTextColor(0, 0, 0);
        doc.setFontSize(10);
        doc.setFont("helvetica", "normal");
        doc.text(`Patient ID: ${user.sub}`, 10, 35);
        doc.text(`Report ID: ${sessionId}`, 10, 40);
        doc.text(`Date Generated: ${new Date().toLocaleString()}`, 10, 45);
        doc.text(`Provider: ${aiResponse.provider}`, 10, 50);

        const riskColor = analysis.risk === "High" ? [220, 38, 38] : analysis.risk === "Medium" ? [234, 88, 12] : [22, 163, 74];
        doc.setFillColor(riskColor[0], riskColor[1], riskColor[2]);
        doc.rect(10, 58, 40, 8, "F");
        doc.setTextColor(255, 255, 255);
        doc.text(`RISK: ${analysis.risk.toUpperCase()}`, 15, 64);

        doc.setTextColor(0, 0, 0);
        doc.setFont("helvetica", "bold");
        doc.text("Reported Symptoms:", 10, 75);
        doc.setFont("helvetica", "normal");
        doc.text(symptoms.join(", "), 10, 80);

        doc.setFont("helvetica", "bold");
        doc.text("AI Analysis & Reasoning:", 10, 95);
        doc.setFont("helvetica", "normal");

        const wrappedReason = doc.splitTextToSize(analysis.reason, 185);
        doc.text(wrappedReason, 10, 101);

        doc.setFontSize(8);
        doc.setTextColor(150, 150, 150);
        const disclaimer = "DISCLAIMER: This report is generated by an Artificial Intelligence system for informational purposes only. It does not constitute a professional medical diagnosis.";
        const wrappedDisclaimer = doc.splitTextToSize(disclaimer, 185);
        doc.text(wrappedDisclaimer, 10, 275);

        const pdfBase64 = Buffer.from(doc.output('arraybuffer')).toString('base64');

        // 7. AUDIT LOG (HIPAA Compliance)
        // 🟢 HIPAA FIX: Include IP and Region
        await writeAuditLog(user.sub, "AI_SYSTEM", "SYMPTOM_CHECK", `Risk: ${analysis.risk}`, {
            region: userRegion,
            ipAddress: req.ip
        });

        // 8. BIGQUERY SYNC (Async)
        pushToBigQuery(user.sub, symptoms as string[], analysis, aiResponse.provider, userRegion).catch(e => safeError("[SYMPTOM] BigQuery sync failed", { error: e.message }));

        res.json({
            success: true,
            status: 'available',
            provider: aiResponse.provider,
            analysis,
            pdfBase64,
            fhirResourceId: sessionId
        });

    } catch (error: any) {
        if (error instanceof AIUnavailableError) {
            return res.status(503).json({ success: false, status: 'unavailable', code: 'AI_ASSESSMENT_UNAVAILABLE', message: emergencyLine(jurisdiction(userRegion), 'en') });
        }
        safeError("[SYMPTOM] Symptom check failed", { error: error.message });
        res.status(500).json({ error: "Internal Server Error" });
    }
};

async function pushToBigQuery(userId: string, symptoms: string[], analysis: any, provider: string, region: string) {
    try {
        // One free load job per assessment (owner plan M4); nothing retries this call, so each gets its own key.
        await loadAnalyticsRow('symptom_logs', {
            user_id: createHash('sha256').update(userId + requiredEnv('HIPAA_SALT')).digest('hex'),
            timestamp: new Date().toISOString(),
            symptoms: symptoms.join(", "),
            risk_level: typeof analysis?.risk === 'string' ? analysis.risk : undefined,
            provider: provider,
            region: region
        }, region, { eventKey: randomUUID() });
    } catch (err: any) {
        safeError("[SYMPTOM] BigQuery sync failed", { error: err.message });
    }
}
