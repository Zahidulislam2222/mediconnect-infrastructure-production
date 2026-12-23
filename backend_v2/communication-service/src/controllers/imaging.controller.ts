import { requestJurisdiction } from '../../../shared/region-context';
import { Request, Response } from "express";
import { AICircuitBreaker } from "../utils/ai-circuit-breaker";
import { sendAIFailure } from "../utils/ai-failure";
import { mapToFHIRImagingReport } from "../utils/fhir-mapper";
import { writeAuditLog } from "../../../shared/audit";
import { logger } from "../../../shared/logger";
import { v4 as uuidv4 } from "uuid";
import { jsPDF } from "jspdf";
import { textTokens, withDailyAllowance } from '../services/daily-allowance';
import { givesMedicalAdvice } from '../utils/answer-guards';
import { AIUnavailableError } from '../utils/clinical-assessment';
import { assistantCopy } from '../utils/assistant-content';
import { requiredPositiveInteger } from '../../../shared/settings';
import { safeError } from '../../../shared/logger';

const aiService = new AICircuitBreaker();

// Region of the request (jurisdiction routing)
const extractRegion = (req: Request): string => requestJurisdiction(req);

export const analyzeClinicalImage = async (req: Request, res: Response) => {
    const doctor = (req as any).user;
    const { imageBase64, patientId } = req.body;
    const reportId = uuidv4();
    const userRegion = extractRegion(req);

    // Phase 4 review #5: the auth middleware sets isDoctor/isPatient (never role); requireAiPatientAccess has already
    // limited the caller to the patient or an approved doctor with a care link.
    const isAuthorized = doctor?.isDoctor === true || doctor?.isPatient === true;

    if (!isAuthorized) {
        await writeAuditLog(doctor.sub, patientId || "UNKNOWN", "UNAUTHORIZED_AI_ACCESS", "Blocked AI Vision access", { region: userRegion, ipAddress: req.ip });
        return res.status(403).json({ error: "Unauthorized: Clinical Vision tools restricted." });
    }

    if (!imageBase64 || !patientId) return res.status(400).json({ error: "Missing image or patient ID." });

    try {
        // The question is always ours: free text beside the image would be a way around the assistant's rules.
        const { imagingSystem, imagingRequest, imagingNote } = assistantCopy.tools, system = imagingSystem.join('\n');
        const inputTokens = requiredPositiveInteger('AI_IMAGE_INPUT_TOKENS') + textTokens(system, imagingRequest);
        const aiResponse = await withDailyAllowance(doctor, userRegion, inputTokens,
            () => aiService.generateVisionResponse(imagingRequest, imageBase64, userRegion, system));
        if (givesMedicalAdvice(aiResponse.text)) {
            safeError('[IMAGING] Answer withheld: it gave a diagnosis, a dose or advice on a medicine');
            throw new AIUnavailableError();
        }
        const analysisText = `${aiResponse.text}\n\n${imagingNote}`;

        // FHIR R4 MAPPING
        const fhirReport = mapToFHIRImagingReport(patientId, analysisText, aiResponse.provider);

        // MULTI-PAGE PDF GENERATION
        const doc = new jsPDF();
        let cursorY = 72;
        const pageHeight = doc.internal.pageSize.getHeight();
        const cleanText = analysisText.replace(/\*\*/g, '');

        const drawHeader = (pdfDoc: any) => {
            pdfDoc.setFillColor(30, 58, 138);
            pdfDoc.rect(0, 0, 210, 25, "F");
            pdfDoc.setTextColor(255, 255, 255);
            pdfDoc.setFontSize(18);
            pdfDoc.text("MediConnect: AI image description", 10, 16);
            pdfDoc.setTextColor(0, 0, 0);
        };

        drawHeader(doc);

        doc.setFontSize(10);
        doc.text(`Patient ID: ${patientId}`, 10, 35);
        doc.text(`Report ID: ${reportId}`, 10, 40);
        doc.text(`Date Generated: ${new Date().toLocaleString()}`, 10, 45);
        doc.text(`AI Provider: ${aiResponse.provider}`, 10, 50);

        doc.setFont("helvetica", "bold");
        doc.setFontSize(12);
        doc.text("Description (not reviewed by a doctor):", 10, 65);

        doc.setFont("helvetica", "normal");
        doc.setFontSize(10);
        const wrappedLines = doc.splitTextToSize(cleanText, 180);

        wrappedLines.forEach((line: string) => {
            if (cursorY > pageHeight - 30) {
                doc.addPage();
                drawHeader(doc);
                cursorY = 35; 
            }
            doc.text(line, 15, cursorY);
            cursorY += 6; 
        });

        const disclaimer = "CONFIDENTIAL: This AI-generated report is for clinical decision support only and must be reviewed by a certified healthcare professional.";
        const wrappedDisclaimer = doc.splitTextToSize(disclaimer, 180);
        if (cursorY > pageHeight - 20) doc.addPage();
        doc.setTextColor(150, 150, 150);
        doc.text(wrappedDisclaimer, 10, pageHeight - 15);

        const pdfBase64 = Buffer.from(doc.output('arraybuffer')).toString('base64');

        // 🟢 HIPAA AUDIT LOG FIX: Added correct Patient ID, Region, and IP
        await writeAuditLog(doctor.sub, patientId, "IMAGE_ANALYSIS", `Analyzed clinical scan`, { region: userRegion, ipAddress: req.ip });

        res.json({
            success: true, reportId, analysis: analysisText,
            pdfBase64, provider: aiResponse.provider, fhirResource: fhirReport
        });

    } catch (error: any) {
        if (sendAIFailure(res, error)) return;
        logger.error("[IMAGING] Image analysis failed", { error: error.message });
        res.status(500).json({ error: "Image analysis failed" });
    }
};