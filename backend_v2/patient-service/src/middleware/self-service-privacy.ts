/**
 * Guards for the patient's own access/erasure routes (GET /me/export, DELETE /me), T8-28 review 2026-12-05.
 *
 * - Patient accounts only: a doctor or admin token can create a patient row, but their own-record export would
 *   include every chat and video session of their patients, and an approved erasure would delete their account.
 * - Export is expensive (many table scans plus analytics queries), so it is limited per account, after
 *   authentication, with the limit from typed configuration (PRIVACY_EXPORT_LIMIT_PER_HOUR).
 */
import { Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { createRateLimitStore } from '../../../shared/rate-limit-store';
import { getSelfServicePrivacySettings } from '../../../shared/settings';

export const requirePatientAccount = (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Unauthorized' });
    if (user.isDoctor === true || user.isAdmin === true) {
        return res.status(403).json({ error: 'Patient accounts only. Staff data requests go through the privacy team.' });
    }
    next();
};

// Built on first use: importing the routes (tests, tools) must not open a Redis connection.
let exportLimiter: ReturnType<typeof rateLimit> | undefined;
export const ownExportLimiter = (req: Request, res: Response, next: NextFunction) => {
    exportLimiter ??= rateLimit({
        windowMs: 60 * 60 * 1000,
        limit: () => getSelfServicePrivacySettings().exportLimitPerHour,
        // Runs after authMiddleware: the key is the account, never the address.
        keyGenerator: (request: Request) => String((request as any).user?.id),
        message: { error: 'Too many data exports. Please try again later.' },
        standardHeaders: true,
        legacyHeaders: false,
        store: createRateLimitStore('patient:own-export'),
        // Created once, lazily (above), not per request.
        validate: { creationStack: false },
    });
    return exportLimiter(req, res, next);
};
