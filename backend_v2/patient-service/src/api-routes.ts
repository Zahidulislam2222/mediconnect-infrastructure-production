import type { Express, Router } from 'express';

/**
 * Mount order matters: the patient router registers the profile alias GET /:id, which matched GET /vitals before the
 * IoT router was reached, so every own-vitals read answered 403 from getPatientById (T8-46, 2026-12-05). The IoT
 * router applies authentication per route, so mounting it first adds no check to the patient router's public routes.
 */
export function mountApiRoutes(app: Express, routers: { patientRoutes: Router; iotRoutes: Router }): void {
    app.use('/', routers.iotRoutes);
    app.use('/', routers.patientRoutes);
}
