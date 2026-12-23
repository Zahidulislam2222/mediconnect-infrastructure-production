import { requestJurisdiction } from '../../../shared/region-context';
import { Request, Response } from "express";
import { AICircuitBreaker } from "../utils/ai-circuit-breaker";
import { sendAIFailure } from "../utils/ai-failure";
import { writeAuditLog } from "../../../shared/audit";
import { logger } from "../../../shared/logger";
import { v4 as uuidv4 } from "uuid";
import axios from 'axios';
import { textTokens, withDailyAllowance } from '../services/daily-allowance';
import { scrubUserText } from '../utils/pii-scrubber';
import { untrusted } from '../utils/answer-guards';
import { assistantCopy } from '../utils/assistant-content';

const aiService = new AICircuitBreaker();

const extractRegion = (req: Request): string => requestJurisdiction(req);

export const predictRisk = async (req: Request, res: Response) => {
    const doctor = (req as any).user;
    const { patientId, vitals, modelType, history } = req.body;
    const predictionId = uuidv4();
    const userRegion = extractRegion(req);

    // Phase 4 review #5: identify doctors the way the auth middleware does (isDoctor), as T8-54 did for chat.
    const isDoctor = doctor?.isDoctor === true;
    
    if (!isDoctor) {
        await writeAuditLog(doctor.sub, patientId, "UNAUTHORIZED_AI_ACCESS", "Blocked non-doctor prediction attempt", { region: userRegion, ipAddress: req.ip });
        return res.status(403).json({ error: "Access Denied: Practitioner role required." });
    }

    try {
        const visits = history ? ` | Visits in the last 30 days: ${history.recentVisits ?? 'unknown'}, missed/cancelled: ${history.missedAppointments ?? 'unknown'}` : '';
        const clinicalContext = `Model Type: ${modelType} | Vitals: Temp: ${vitals.temp}°F, HR: ${vitals.heartRate} BPM, Systolic BP: ${vitals.bpSys}, Age: ${vitals.age}${visits}`;

        const prompt = untrusted('measurements', clinicalContext), system = assistantCopy.tools.riskSystem.join('\n');
        const aiResponse = await withDailyAllowance(doctor, userRegion, textTokens(prompt, system), () => aiService.generateResponse(prompt, [], userRegion, system));
        const cleanJson = aiResponse.text.replace(/```json/g, "").replace(/```/g, "").trim();
        const analysis = JSON.parse(cleanJson);

        const fhirRiskAssessment = {
            resourceType: "RiskAssessment",
            id: predictionId, status: "final",
            subject: { reference: `Patient/${patientId}` },
            performer: { reference: `Practitioner/${doctor.sub}` },
            occurrenceDateTime: new Date().toISOString(),
            prediction: [{
                probabilityDecimal: analysis.riskScore / 100,
                qualitativeRisk: { text: analysis.riskLevel },
                rationale: analysis.clinicalJustification
            }],
            note: [{ text: analysis.recommendedIntervention }]
        };

        await writeAuditLog(doctor.sub, patientId, "CLINICAL_AI_PREDICTION", `Model: ${modelType}`, { region: userRegion, ipAddress: req.ip });

        res.json({ success: true, predictionId, analysis, fhirResource: fhirRiskAssessment, provider: aiResponse.provider });

    } catch (error: any) {
        if (sendAIFailure(res, error)) return;
        logger.error("[PREDICTIVE] Predictive analysis failed", { error: error.message });
        res.status(500).json({ error: "Predictive analysis failed" });
    }
};

export const summarizeConsultation = async (req: Request, res: Response) => {
    const { transcript, patientId } = req.body;
    const doctor = (req as any).user;
    const userRegion = extractRegion(req);

    // The note is written into the patient's record as a clinical impression, which only a doctor can author.
    if (doctor?.isDoctor !== true) {
        await writeAuditLog(doctor.sub, patientId, "UNAUTHORIZED_AI_ACCESS", "Blocked non-doctor visit note", { region: userRegion, ipAddress: req.ip });
        return res.status(403).json({ error: "Access Denied: Practitioner role required." });
    }

    if (!transcript || transcript.length < 20) return res.status(400).json({ error: "Transcript too short to summarize." });

    try {
        const prompt = untrusted('transcript', scrubUserText(transcript, null)), system = assistantCopy.tools.scribeSystem.join('\n');
        const aiResponse = await withDailyAllowance(doctor, userRegion, textTokens(prompt, system), () => aiService.generateResponse(prompt, [], userRegion, system));
        const soapNote = aiResponse.text;
        let savedToRecord = false;

        // 🟢 SECURITY/STABILITY FIX: Fail gracefully if Doctor Service is down
        if (process.env.DOCTOR_SERVICE_URL) {
            try {
                await axios.post(`${process.env.DOCTOR_SERVICE_URL}/ehr`, {
                    action: "add_clinical_note", patientId: patientId,
                    note: soapNote, title: `AI Scribe Summary - ${new Date().toLocaleDateString()}`
                }, {
                    headers: { 
                        Authorization: req.headers.authorization,
                        'x-user-region': userRegion 
                    },
                    timeout: 5000 // 🟢 Prevent indefinite hanging
                });
                savedToRecord = true;
            } catch (axiosError) {
                logger.warn("[PREDICTIVE] EHR sync failed, but summary was generated");
            }
        }

        await writeAuditLog(doctor.sub, patientId, "AI_SCRIBE_SUMMARY", "Generated SOAP Note", { region: userRegion, ipAddress: req.ip });

        res.json({ success: true, summary: soapNote, savedToRecord });
    } catch (error: any) {
        if (sendAIFailure(res, error)) return;
        logger.error("[PREDICTIVE] Summarization failed", { error: error.message });
        res.status(500).json({ error: "Failed to generate summary" });
    }
};