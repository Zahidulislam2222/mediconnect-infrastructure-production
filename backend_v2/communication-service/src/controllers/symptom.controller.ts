/**
 * The symptom checker. The model only picks one of the results in SYMPTOM_RESULTS; every word a person reads is fixed text
 * from content/assistant-copy.json, so a diagnosis, a false all-clear or advice on a medicine cannot reach them.
 */
import { requestJurisdiction } from '../../../shared/region-context';
import { Request, Response } from "express";
import { AICircuitBreaker } from "../utils/ai-circuit-breaker";
import { scrubUserText } from '../utils/pii-scrubber';
import { untrusted } from '../utils/answer-guards';
import { languageOf, symptomEmergencyBody, withEmergencyLine } from '../middleware/emergency.middleware';
import { writeAuditLog } from "../../../shared/audit";
import { safeError } from "../../../shared/logger";
import { jsPDF } from "jspdf";
import { v4 as uuidv4 } from "uuid";
import { loadAnalyticsRow } from '../../../shared/analytics-sink';
import { createHash, randomUUID } from "crypto";
import { getAssistantSettings, requiredEnv } from '../../../shared/settings';
import { createAssistantStore } from '../services/assistant-store';
import { AiTurnUsage, runAiTurn } from '../utils/ai-provider';
import { AssistantLanguage, SYMPTOM_SYSTEM_PROMPT, assistantCopy } from '../utils/assistant-content';
import { AIUnavailableError, parseSymptomResult } from '../utils/clinical-assessment';
import { EmergencyMatch, detectEmergency } from '../utils/emergency';

const aiService = new AICircuitBreaker();

const extractRegion = (req: Request): string => requestJurisdiction(req);

/** `risk` keeps the values the website and the apps know; it says how soon a doctor should look, nothing about the illness. */
const RISK = { doctor_today: 'High', doctor_soon: 'Medium', self_care: 'Low' } as const;

/**
 * C1: an emergency gets the fixed guidance at once, before any language service or model. The answer has the normal
 * shape, so every client shows it; no report is produced.
 */
function showEmergency(req: Request, res: Response, emergency: EmergencyMatch) {
    const region = extractRegion(req);
    writeAuditLog((req as any).user.sub, "AI_SYSTEM", "SYMPTOM_CHECK", "Emergency guidance shown", { region, ipAddress: req.ip })
        .catch((e: any) => safeError("[SYMPTOM] Audit write failed", { error: e?.message }));
    return res.json(symptomEmergencyBody(req, emergency));
}

/**
 * Takes one of the person's daily assistant messages (M1), so nobody can use up the model calls the whole service shares.
 * `settle` gives it back when no model call was made. Undefined: today's allowance is used up. Throws when the store fails:
 * without a claim there is no paid call.
 */
async function claimDailyCheck(patientId: string, region: string): Promise<((called: boolean, characters: number) => Promise<void>) | undefined> {
    const settings = getAssistantSettings(), store = createAssistantStore(region, settings);
    const limits = settings.limits[await store.plan(patientId)] ?? settings.limits.public;
    const date = new Date().toISOString().split('T')[0], reserved = Math.ceil(limits.tokens / limits.messages);
    if (typeof await store.claim(patientId, date, limits, reserved) !== 'number') return undefined;
    return (called, characters) => store.settle(patientId, date, reserved, called ? { messages: 1, tokens: Math.ceil(characters / 4) } : { messages: 0, tokens: 0 });
}

export const checkSymptoms = async (req: Request, res: Response) => {
    const user = (req as any).user;
    const { text } = req.body;
    const reportId = uuidv4();
    const userRegion = extractRegion(req);
    const language = languageOf(req), copy = assistantCopy.symptoms[language];
    const unavailable = () => res.status(503).json({ success: false, status: 'unavailable', code: 'AI_ASSESSMENT_UNAVAILABLE', message: withEmergencyLine(req, copy.unavailable) });

    try {
        const emergency = detectEmergency(text);
        if (emergency) return showEmergency(req, res, emergency);

        let settle;
        try {
            settle = await claimDailyCheck(user.sub, userRegion);
        } catch (e: any) {
            safeError("[SYMPTOM] Daily allowance could not be read", { error: e?.message });
            return unavailable();
        }
        if (!settle) return res.status(429).json({ error: 'RATE_LIMIT_EXCEEDED', message: withEmergencyLine(req, copy.limit) });

        const prompt = untrusted('description', scrubUserText(text));
        const usage: AiTurnUsage = { reserved: false };
        let aiResponse;
        try {
            // Anthropic -> OpenRouter, daily call cap; ai-provider.ts
            aiResponse = await runAiTurn(usage, () => aiService.generateResponse(prompt, [], userRegion, SYMPTOM_SYSTEM_PROMPT));
        } finally {
            await settle(usage.reserved, prompt.length + SYMPTOM_SYSTEM_PROMPT.length);
        }
        const result = parseSymptomResult(aiResponse.text);
        if (result === 'not_enough') {
            const message = withEmergencyLine(req, copy.not_enough);
            return res.status(400).json({ error: message, message });
        }
        // The word lists did not see it, the model did: the same fixed guidance answers.
        if (result === 'emergency' || result === 'self_harm') return showEmergency(req, res, { kind: result, language });

        const reason = withEmergencyLine(req, copy[result]);
        const pdfBase64 = symptomReport(reportId, user.sub, language, reason);
        await writeAuditLog(user.sub, "AI_SYSTEM", "SYMPTOM_CHECK", `Result: ${result}`, { region: userRegion, ipAddress: req.ip });
        pushToBigQuery(user.sub, RISK[result], aiResponse.provider, userRegion).catch(e => safeError("[SYMPTOM] BigQuery sync failed", { error: e.message }));

        res.json({
            success: true,
            status: 'available',
            provider: aiResponse.provider,
            analysis: { risk: RISK[result], reason },
            pdfBase64,
            fhirResourceId: reportId
        });

    } catch (error: any) {
        if (error instanceof AIUnavailableError) return unavailable();
        safeError("[SYMPTOM] Symptom check failed", { error: error.message });
        res.status(500).json({ error: "Internal Server Error", message: withEmergencyLine(req, copy.unavailable) });
    }
};

/** One page with the same fixed text, for the person to keep. */
function symptomReport(reportId: string, patientId: string, language: AssistantLanguage, reason: string): string {
    const copy = assistantCopy.symptoms[language], doc = new jsPDF();
    doc.setFillColor(63, 81, 181);
    doc.rect(0, 0, 210, 25, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(18);
    doc.text(copy.reportTitle, 10, 16);

    doc.setTextColor(0, 0, 0);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.text(`ID: ${patientId}`, 10, 35);
    doc.text(`${copy.reportNumber}: ${reportId}`, 10, 40);
    doc.text(`${copy.reportDate}: ${new Date().toISOString().slice(0, 10)}`, 10, 45);
    doc.setFontSize(12);
    doc.text(doc.splitTextToSize(reason, 185), 10, 60);
    doc.setFontSize(9);
    doc.setTextColor(90, 90, 90);
    doc.text(doc.splitTextToSize(copy.reportNote, 185), 10, 270);
    return Buffer.from(doc.output('arraybuffer')).toString('base64');
}

async function pushToBigQuery(userId: string, riskLevel: string, provider: string, region: string) {
    try {
        // One free load job per check (owner plan M4); nothing retries this call, so each gets its own key. What the person
        // wrote is not sent; the column `symptoms` stays empty.
        await loadAnalyticsRow('symptom_logs', {
            user_id: createHash('sha256').update(userId + requiredEnv('HIPAA_SALT')).digest('hex'),
            timestamp: new Date().toISOString(),
            symptoms: '',
            risk_level: riskLevel,
            provider: provider,
            region: region
        }, region, { eventKey: randomUUID() });
    } catch (err: any) {
        safeError("[SYMPTOM] BigQuery sync failed", { error: err.message });
    }
}
