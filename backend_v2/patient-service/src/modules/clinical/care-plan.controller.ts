import { requestJurisdiction } from '../../../../shared/region-context';
import { requirePatientClinicalAccess } from '../../../../shared/patient-access-http';
// ─── FEATURE #25: CarePlan FHIR Resource ──────────────────────────────────
// Chronic care management and care coordination plans.
// FHIR CarePlan with activities, goals, conditions, and care team.
// Supports multiple plan categories: chronic-care, post-discharge,
// preventive, behavioral-health, and custom plans.
// ────────────────────────────────────────────────────────────────────────────

import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from '../../../../shared/aws-config';
import { writeAuditLog } from '../../../../shared/audit';
import { validateUSCore } from '../../../../shared/us-core-profiles';
import { setting } from '../../../../shared/settings';
import { PATIENT_ROWS_TABLES, allItems, patientRowsCommand } from '../../../../shared/patient-data-tables';

const TABLE_CAREPLANS = setting("TABLE_CAREPLANS");

const extractRegion = (req: Request): string => requestJurisdiction(req);

/**
 * One care plan by its id. The live key is carePlanId + patientId, and a caller knows only the id, so this is a Query on
 * the hash key; a GetItem with half the key is refused by DynamoDB. Ids are random UUIDs: more than one row is a fault.
 */
async function carePlanById(db: ReturnType<typeof getRegionalClient>, carePlanId: string): Promise<Record<string, any> | undefined> {
    const { Items = [] } = await db.send(new QueryCommand({
        TableName: TABLE_CAREPLANS,
        KeyConditionExpression: 'carePlanId = :id',
        ExpressionAttributeValues: { ':id': carePlanId },
        ConsistentRead: true,
    }));
    if (Items.length > 1) throw new Error('CARE_PLAN_ID_NOT_UNIQUE');
    return Items[0];
}

// ─── CarePlan Categories ────────────────────────────────────────────────────

const CAREPLAN_CATEGORIES = [
    { code: 'chronic-care', display: 'Chronic Care Management', system: 'http://hl7.org/fhir/us/core/CodeSystem/careplan-category' },
    { code: 'post-discharge', display: 'Post-Discharge Follow-up', system: 'http://hl7.org/fhir/us/core/CodeSystem/careplan-category' },
    { code: 'preventive', display: 'Preventive Care Plan', system: 'http://hl7.org/fhir/us/core/CodeSystem/careplan-category' },
    { code: 'behavioral-health', display: 'Behavioral Health Plan', system: 'http://hl7.org/fhir/us/core/CodeSystem/careplan-category' },
    { code: 'assess-plan', display: 'Assessment and Plan of Treatment', system: 'http://hl7.org/fhir/us/core/CodeSystem/careplan-category' },
];

// ─── Activity Templates ────────────────────────────────────────────────────

const ACTIVITY_TEMPLATES: Record<string, any[]> = {
    'chronic-care': [
        { code: '170258001', display: 'Chronic disease management', system: 'http://snomed.info/sct' },
        { code: '710081004', display: 'Self-monitoring of health status', system: 'http://snomed.info/sct' },
        { code: '385763009', display: 'Dietary and nutritional regime', system: 'http://snomed.info/sct' },
        { code: '229065009', display: 'Exercise therapy', system: 'http://snomed.info/sct' },
        { code: '430193006', display: 'Medication reconciliation', system: 'http://snomed.info/sct' },
    ],
    'post-discharge': [
        { code: '306206005', display: 'Referral to rehabilitation service', system: 'http://snomed.info/sct' },
        { code: '183644000', display: 'Follow-up appointment', system: 'http://snomed.info/sct' },
        { code: '410265008', display: 'Medication education', system: 'http://snomed.info/sct' },
        { code: '305396003', display: 'Wound care follow-up', system: 'http://snomed.info/sct' },
    ],
    'preventive': [
        { code: '243788004', display: 'Health screening', system: 'http://snomed.info/sct' },
        { code: '171207006', display: 'Immunization schedule', system: 'http://snomed.info/sct' },
        { code: '61310001', display: 'Nutrition counseling', system: 'http://snomed.info/sct' },
        { code: '710841007', display: 'Cancer screening', system: 'http://snomed.info/sct' },
    ],
    'behavioral-health': [
        { code: '228557008', display: 'Cognitive behavioral therapy', system: 'http://snomed.info/sct' },
        { code: '410289001', display: 'Anxiety management', system: 'http://snomed.info/sct' },
        { code: '24165007', display: 'Substance abuse treatment', system: 'http://snomed.info/sct' },
        { code: '385724002', display: 'Stress management education', system: 'http://snomed.info/sct' },
    ],
};

// ─── Helper: Build FHIR CarePlan ────────────────────────────────────────────

function toFHIRCarePlan(plan: any): any {
    return {
        resourceType: 'CarePlan',
        id: plan.carePlanId,
        meta: { profile: ['http://hl7.org/fhir/us/core/StructureDefinition/us-core-careplan'] },
        status: plan.status,
        intent: plan.intent || 'plan',
        category: [{
            coding: [plan.category || CAREPLAN_CATEGORIES[0]],
        }],
        title: plan.title,
        description: plan.description,
        subject: { reference: `Patient/${plan.patientId}` },
        period: {
            start: plan.startDate,
            end: plan.endDate || undefined,
        },
        author: plan.authorId ? { reference: `Practitioner/${plan.authorId}` } : undefined,
        careTeam: (plan.careTeam || []).map((m: any) => ({ reference: `Practitioner/${m.id}`, display: m.name })),
        addresses: (plan.conditions || []).map((c: any) => ({
            reference: `Condition/${c.code}`,
            display: c.display,
        })),
        goal: (plan.goals || []).map((g: any) => ({
            reference: `Goal/${g.id}`,
            display: g.description,
        })),
        activity: (plan.activities || []).map((a: any) => ({
            detail: {
                status: a.status || 'not-started',
                code: a.code ? { coding: [a.code] } : undefined,
                description: a.description,
                scheduledPeriod: a.scheduledDate ? { start: a.scheduledDate } : undefined,
            },
        })),
        note: plan.notes ? [{ text: plan.notes }] : undefined,
        created: plan.createdAt,
    };
}

// ─── POST /care-plans — Create a care plan ──────────────────────────────────

export const createCarePlan = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
        const user = (req as any).user;
        const region = extractRegion(req);
        const db = getRegionalClient(region);

        const {
            patientId, title, description, categoryCode,
            startDate, endDate, conditions, goals, activities,
            careTeam, notes, useTemplate
        } = req.body;

        if (!patientId || !title) {
            return res.status(400).json({ error: 'patientId and title are required' });
        }
        if (!await requirePatientClinicalAccess(req, res, patientId)) return;

        const category = CAREPLAN_CATEGORIES.find(c => c.code === categoryCode) || CAREPLAN_CATEGORIES[0];

        // Optionally populate activities from template
        let resolvedActivities = activities || [];
        if (useTemplate && ACTIVITY_TEMPLATES[categoryCode]) {
            resolvedActivities = ACTIVITY_TEMPLATES[categoryCode].map(t => ({
                code: t,
                description: t.display,
                status: 'not-started',
            }));
        }

        const carePlanId = uuidv4();
        const now = new Date().toISOString();

        const plan = {
            carePlanId,
            patientId,
            authorId: user.id,
            title,
            description: description || '',
            category,
            status: 'active',
            intent: 'plan',
            startDate: startDate || now.split('T')[0],
            endDate: endDate || null,
            conditions: conditions || [],
            goals: (goals || []).map((g: any) => ({ ...g, id: g.id || uuidv4() })),
            activities: resolvedActivities.map((a: any, i: number) => ({ ...a, id: a.id || `activity-${i}` })),
            careTeam: careTeam || [],
            notes: notes || '',
            createdAt: now,
            updatedAt: now,
        };

        // ─── Gap #4 FIX: US Core validation before write ─────────────────
        const fhirResource = toFHIRCarePlan(plan);
        const validation = validateUSCore(fhirResource);
        if (!validation.valid) {
            return res.status(422).json({
                error: 'US Core CarePlan validation failed',
                profile: validation.profile,
                issues: validation.errors,
            });
        }

        await db.send(new PutCommand({ TableName: TABLE_CAREPLANS, Item: plan,
            ConditionExpression: 'attribute_not_exists(carePlanId)' }));

        await writeAuditLog(user.id, patientId, 'CAREPLAN_CREATED', 'Care plan created', { region, carePlanId, category: category.code });

        res.status(201).json(fhirResource);

    } catch (error: any) {
        res.status(503).json({ error: 'Care-plan creation could not be confirmed' });
    }
};

// ─── GET /care-plans/:patientId — Get patient's care plans ──────────────────

export const getPatientCarePlans = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { patientId } = req.params;
        if (!await requirePatientClinicalAccess(req, res, patientId)) return;
        const { status, category } = req.query;
        const region = extractRegion(req);
        const db = getRegionalClient(region);

        // The live table has no patient index; the shared module reads one patient's rows the way its schema allows.
        let plans: any[] = await allItems(db as any, startKey =>
            patientRowsCommand(PATIENT_ROWS_TABLES.carePlans, patientId, { consistent: false, startKey }));
        if (plans.some(plan => plan.patientId !== patientId)) {
            return res.status(503).json({ error: 'Care-plan subject verification failed' });
        }

        if (status) plans = plans.filter((p: any) => p.status === status);
        if (category) plans = plans.filter((p: any) => p.category?.code === category);

        plans.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

        res.json({
            resourceType: 'Bundle',
            type: 'searchset',
            total: plans.length,
            entry: plans.map((p: any) => ({ resource: toFHIRCarePlan(p) })),
        });

    } catch (error: any) {
        res.status(503).json({ error: 'Care plans are temporarily unavailable' });
    }
};

// ─── GET /care-plans/detail/:carePlanId — Get a specific care plan ──────────

export const getCarePlan = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    if (!(req as any).user?.id) return res.status(401).json({ error: 'Authentication required' });
    try {
        const { carePlanId } = req.params;
        const region = extractRegion(req);
        const db = getRegionalClient(region);

        const Item = await carePlanById(db, carePlanId);

        if (!Item) return res.status(404).json({ error: 'Care plan not found' });
        if (!await requirePatientClinicalAccess(req, res, Item.patientId)) return;

        res.json(toFHIRCarePlan(Item));

    } catch (error: any) {
        res.status(503).json({ error: 'Care plan is temporarily unavailable' });
    }
};

// ─── PUT /care-plans/:carePlanId — Update a care plan ───────────────────────

export const updateCarePlan = async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    if (!(req as any).user?.id) return res.status(401).json({ error: 'Authentication required' });
    try {
        const { carePlanId } = req.params;
        const user = (req as any).user;
        const region = extractRegion(req);
        const db = getRegionalClient(region);

        const existing = await carePlanById(db, carePlanId);

        if (!existing) return res.status(404).json({ error: 'Care plan not found' });
        if (!await requirePatientClinicalAccess(req, res, existing.patientId)) return;

        const { status, title, description, endDate, conditions, goals, activities, careTeam, notes } = req.body;
        const now = new Date().toISOString();

        const updates: string[] = ['updatedAt = :now'];
        const values: any = { ':now': now };
        const names: any = {};

        if (status) { updates.push('#s = :s'); values[':s'] = status; names['#s'] = 'status'; }
        if (title) { updates.push('title = :t'); values[':t'] = title; }
        if (description !== undefined) { updates.push('description = :d'); values[':d'] = description; }
        if (endDate) { updates.push('endDate = :ed'); values[':ed'] = endDate; }
        if (conditions) { updates.push('conditions = :c'); values[':c'] = conditions; }
        if (goals) { updates.push('goals = :g'); values[':g'] = goals.map((g: any) => ({ ...g, id: g.id || uuidv4() })); }
        if (activities) { updates.push('activities = :a'); values[':a'] = activities; }
        if (careTeam) { updates.push('careTeam = :ct'); values[':ct'] = careTeam; }
        if (notes !== undefined) { updates.push('notes = :n'); values[':n'] = notes; }

        // US Core validation before write: merge existing record with proposed updates
        const merged = { ...existing };
        if (status) merged.status = status;
        if (title) merged.title = title;
        if (description !== undefined) merged.description = description;
        if (conditions) merged.conditions = conditions;
        if (goals) merged.goals = goals;
        if (activities) merged.activities = activities;
        const preValidation = validateUSCore(toFHIRCarePlan(merged));
        if (!preValidation.valid) {
            return res.status(422).json({
                error: 'US Core CarePlan validation failed',
                profile: preValidation.profile,
                issues: preValidation.errors,
            });
        }

        await db.send(new UpdateCommand({
            TableName: TABLE_CAREPLANS,
            Key: { carePlanId, patientId: existing.patientId },
            UpdateExpression: `SET ${updates.join(', ')}`,
            ConditionExpression: 'patientId = :authorizedPatient',
            ExpressionAttributeValues: { ...values, ':authorizedPatient': existing.patientId },
            ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
        }));

        await writeAuditLog(user.id, existing.patientId, 'CAREPLAN_UPDATED', 'Care plan updated', { region, carePlanId });

        const updated = await carePlanById(db, carePlanId);
        if (!updated || updated.patientId !== existing.patientId) {
            return res.status(503).json({ error: 'Care-plan update could not be confirmed' });
        }
        res.json(toFHIRCarePlan(updated));

    } catch (error: any) {
        res.status(503).json({ error: 'Care-plan update could not be confirmed' });
    }
};

// ─── GET /care-plans/categories — List available categories and templates ────

export const getCarePlanCategories = async (_req: Request, res: Response) => {
    res.json({
        categories: CAREPLAN_CATEGORIES,
        templates: Object.entries(ACTIVITY_TEMPLATES).map(([key, activities]) => ({
            categoryCode: key,
            activities,
        })),
    });
};
