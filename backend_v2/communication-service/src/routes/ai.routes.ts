import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { analyzeClinicalImage } from "../controllers/imaging.controller";
import { predictRisk, summarizeConsultation } from "../controllers/predictive.controller";
import { checkSymptoms } from "../controllers/symptom.controller";
import { requireIdentityVerification } from '../middleware/verification.middleware';
import { patientClinicalAccess } from '../../../shared/patient-access-http';

// 🟢 FIX #10: Zod schema validation
import {
    validate,
    ClinicalImageBody,
    PredictRiskBody,
    SummarizeConsultationBody,
    SymptomCheckBody,
} from '../../../shared/validation';

const router = Router();

/**
 * T8-52: the imaging, risk and scribe tools read and write a named patient's clinical data, so the caller must pass the
 * shared patient access rule first (the patient themself, or an approved doctor with a care relationship; record open)
 * - before any AI provider is called or any report is written for that id.
 */
export const requireAiPatientAccess = patientClinicalAccess(req => req.body?.patientId);

// 🟢 FIX #10: Validate request bodies before hitting expensive AI providers
router.post("/imaging", authMiddleware, requireIdentityVerification, validate({ body: ClinicalImageBody }), requireAiPatientAccess, analyzeClinicalImage);
router.post("/predict", authMiddleware, requireIdentityVerification, validate({ body: PredictRiskBody }), requireAiPatientAccess, predictRisk);
router.post("/summarize", authMiddleware, requireIdentityVerification, validate({ body: SummarizeConsultationBody }), requireAiPatientAccess, summarizeConsultation);
router.post("/symptoms", authMiddleware, requireIdentityVerification, validate({ body: SymptomCheckBody }), checkSymptoms);

export const aiRoutes = router;