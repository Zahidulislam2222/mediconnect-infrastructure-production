import { Router } from 'express';
import * as DoctorController from '../controllers/doctor.controller';
import * as TierController from '../controllers/tier.controller';

// 🟢 BOTH MIDDLEWARES IMPORTED HERE
import { authMiddleware } from '../middleware/auth.middleware';
import { requireDoctorRole, requireDoctorVerification } from '../middleware/verification.middleware';
import multer from 'multer';
import { uploadDicom } from '../modules/clinical/imaging.controller';

// 🟢 FIX #10: Zod schema validation
import { validate, CreateDoctorBody, UpdateDoctorBody } from '../../../shared/validation';
import { UpdateDoctorRateSchema } from '../../../shared/subscription';
import { z } from 'zod';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();

// ─── Zod schemas for verification & closure routes ──────────────────────
const DoctorIdParams = z.object({
    id: z.string().min(1, 'Doctor ID is required'),
});

const VerifyDiplomaBody = z.object({
    s3Key: z.string().min(1, 'S3 key is required'),
    bucketName: z.string().min(1, 'Bucket name is required'),
    expectedName: z.string().min(1, 'Expected name is required'),
});

const VerifyIdentityBody = z.object({
    selfieImage: z.string().min(1, 'Selfie image is required'),
    idImage: z.string().optional(),
    gender: z.string().optional(),
});

const RequestClosureBody = z.object({
    reason: z.string().optional(),
});

// =============================================================================
// 1. LOBBY ROUTES (Needs Auth, but user might not be verified yet)
// =============================================================================

// 🟢 FIX #10: Zod validation on mutation routes
router.post('/doctors', authMiddleware, validate({ body: CreateDoctorBody }), DoctorController.createDoctor);
router.post('/register-doctor', authMiddleware, validate({ body: CreateDoctorBody }), DoctorController.createDoctor);

// Profile Loading for Dashboards
router.get('/register-doctor', authMiddleware, DoctorController.getDoctor);

// T3-11: the signed-in doctor's own tier, earnings and consultation rate. Registered before /doctors/:id routes.
const ownDoctorAccount = [authMiddleware, requireDoctorRole, requireDoctorVerification];
router.get('/doctors/me/tier', ...ownDoctorAccount, TierController.getDoctorTier);
router.get('/doctors/me/earnings', ...ownDoctorAccount, TierController.getDoctorEarnings);
router.put('/doctors/me/rate', ...ownDoctorAccount, validate({ body: UpdateDoctorRateSchema }), TierController.updateDoctorRate);

// Get Specific Doctor (Patients viewing a doctor's profile)
router.get('/doctors/:id', authMiddleware, DoctorController.getDoctor);

// =============================================================================
// 2. VERIFICATION ROUTES (AI-Driven)
// Obviously, they need access to these to become verified!
// =============================================================================
router.post('/doctors/:id/verify-diploma', authMiddleware, validate({ params: DoctorIdParams, body: VerifyDiplomaBody }), DoctorController.verifyDiploma);
router.post('/doctors/:id/verify-identity', authMiddleware, validate({ params: DoctorIdParams, body: VerifyIdentityBody }), DoctorController.verifyDoctorIdentity);


// =============================================================================
// 🛡️ 3. STRICT COMPLIANCE ROUTES (Requires Auth AND Verified Credentials)
// Notice how both middlewares are placed side-by-side here!
// =============================================================================

// HIPAA PRIVACY: Sanitized Directory
router.get('/doctors', authMiddleware, DoctorController.getDoctors);

// GDPR FIX: Right to Rectification (Updating profile)
router.put('/doctors/:id', authMiddleware, requireDoctorVerification, validate({ body: UpdateDoctorBody }), DoctorController.updateDoctor);

// GDPR FIX: Right to Erasure
router.delete('/doctors/:id', authMiddleware, requireDoctorVerification, DoctorController.deleteDoctor);

router.post('/upload-scan', authMiddleware, requireDoctorVerification, upload.single('dicom'), uploadDicom);

// SCHEDULE ROUTES
router.get('/doctors/:id/schedule', authMiddleware, DoctorController.getSchedule);
router.put('/doctors/:id/schedule', authMiddleware, requireDoctorVerification, DoctorController.updateSchedule);

// GOOGLE CALENDAR ROUTES
router.get('/doctors/:id/calendar/status', authMiddleware, requireDoctorVerification, DoctorController.getCalendarStatus);
router.get('/doctors/auth/google', authMiddleware, requireDoctorVerification, DoctorController.connectGoogleCalendar);
router.delete('/doctors/:id/calendar', authMiddleware, requireDoctorVerification, DoctorController.disconnectGoogleCalendar);

// CLOSURE REQUEST
router.post('/doctors/:id/request-closure', authMiddleware, requireDoctorVerification, validate({ params: DoctorIdParams, body: RequestClosureBody }), DoctorController.requestDoctorClosure);

router.get('/doctors/auth/google/callback', DoctorController.googleCallback);

export default router;