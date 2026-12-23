/**
 * Subscription Routes — Discount Pass Model (T3-9).
 * All routes require authentication. index.ts runs the payment limiter (create, upgrade) and the per-account
 * transactional limiter (cancel, portal) after sign-in; status, called on every page, has only the global limiter.
 */

import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { requireIdentityVerification } from '../middleware/verification.middleware';
import { validate } from '../../../shared/validation';
import {
    CreateSubscriptionSchema,
    CancelSubscriptionSchema,
    UpgradeSubscriptionSchema,
} from '../../../shared/subscription';
import {
    createSubscription,
    cancelSubscription,
    upgradeSubscription,
    getSubscriptionStatus,
    getCustomerPortal,
    familySharingUnavailable,
    requirePatient,
} from '../controllers/subscription.controller';

const router = Router();

// All subscription routes require authentication
router.use(authMiddleware);

// Subscription lifecycle
router.post('/create', requirePatient, requireIdentityVerification, validate({ body: CreateSubscriptionSchema }), createSubscription);
router.post('/cancel', requirePatient, validate({ body: CancelSubscriptionSchema }), cancelSubscription);
router.post('/upgrade', requirePatient, requireIdentityVerification, validate({ body: UpgradeSubscriptionSchema }), upgradeSubscription);
router.get('/status', getSubscriptionStatus);
router.get('/portal', requirePatient, getCustomerPortal);

// Family sharing stays off until member consent exists (owner default, 2026-12-12).
router.all('/family/*', familySharingUnavailable);

export default router;
