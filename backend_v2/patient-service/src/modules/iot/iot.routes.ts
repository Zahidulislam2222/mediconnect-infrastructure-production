import { Router } from "express";
import { getVitals } from "./vitals";
import { triggerEmergency } from "./emergency";
import { authMiddleware } from "../../middleware/auth.middleware";

const router = Router();

// Authentication per route, not router.use: this router is mounted before the patient router (api-routes.ts), and a
// router-wide check would also run for every request passing through it, including the public SMART on FHIR routes.
router.get('/vitals', authMiddleware, getVitals);
router.post('/emergency', authMiddleware, triggerEmergency);

export default router;