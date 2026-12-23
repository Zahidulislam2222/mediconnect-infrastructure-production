import { createStripeClient, isIdempotencyConflict, stripeKeyAllowed } from '../providers/stripe';
/**
 * Subscription Controller — Discount Pass Model (Cash-Pay Only)
 *
 * Manages patient subscriptions: create, cancel, plan change, status and the Stripe Customer Portal.
 * All discount calculations are SERVER-SIDE only (loophole #2).
 * Benefits come only from the webhook after payment (loophole #3): customer.subscription.created records the row
 * without benefits, invoice.paid grants them, and the plan always follows the subscription's Stripe price.
 * Stripe TEST mode only unless STRIPE_LIVE_MODE_ALLOWED=true (owner, 2026-12-12).
 *
 * Stripe objects used:
 *   - Customer: one per patient
 *   - Subscription: links customer to a Price (Plus/Premium)
 *   - Customer Portal: self-service card update, invoice history, with an explicit MediConnect configuration
 */

import { Request, Response, NextFunction } from 'express';
import Stripe from 'stripe';
import { createHash } from 'crypto';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient, getSSMParameter } from '../../../shared/aws-config';
import { writeAuditLog } from '../../../shared/audit';
import { safeLog, safeError } from '../../../shared/logger';
import { decryptPHI } from '../../../shared/kms-crypto';
import {
    getSubscriptionPortalSettings, getSubscriptionProviderSettings, requiredResourceName,
} from '../../../shared/settings';
import { requestJurisdiction } from '../../../shared/region-context';
import {
    PlanId,
    SubscriptionStatus,
    subscriptionsTable,
    FAMILY_MAX_MEMBERS,
    FAMILY_CHANGES_PER_YEAR,
    MIN_SUBSCRIPTION_AGE,
    SubscriptionRecord,
} from '../../../shared/subscription';
import { ageInYears } from '../patient-age';
import { priceForPlan, SubscriptionPriceMapUnavailable } from '../subscription-prices';
import { SUBSCRIPTION_COPY } from '../content/subscriptions';

// ─── HELPERS ────────────────────────────────────────────────────────────

/** The subscription provider is not usable (key, price or portal configuration missing, or a live key in test mode). */
export class SubscriptionsUnavailable extends Error {
    constructor(reason: string) { super(reason); this.name = 'SubscriptionsUnavailable'; }
}

const unavailable = (res: Response) =>
    res.status(503).json({ error: 'SUBSCRIPTIONS_UNAVAILABLE', message: SUBSCRIPTION_COPY.unavailable });

/** Maps a failure to a response: an unusable provider is 503, anything else 500 with the route's code. */
function fail(res: Response, err: unknown, code: string, context: string) {
    if (err instanceof SubscriptionsUnavailable || err instanceof SubscriptionPriceMapUnavailable) {
        safeError(`[SUBSCRIPTIONS] ${context}: provider unavailable`, { reason: (err as Error).message });
        return unavailable(res);
    }
    // Error name and Stripe type only: messages can carry identifiers.
    safeError(`[SUBSCRIPTIONS] ${context} failed`, { errorName: (err as Error)?.name, type: (err as { type?: string })?.type });
    return res.status(500).json({ error: code });
}

async function getStripe(region: string): Promise<Stripe> {
    const secretKey = await getSSMParameter(getSubscriptionProviderSettings().parameterPath, region);
    if (!secretKey) throw new SubscriptionsUnavailable('Subscription provider key unavailable');
    if (!stripeKeyAllowed(secretKey)) {
        throw new SubscriptionsUnavailable('A non-test provider key is configured while live mode is not allowed');
    }
    return createStripeClient(secretKey);
}

function getRegion(req: Request): string {
    return requestJurisdiction(req);
}

async function getSubscription(patientId: string, region: string): Promise<SubscriptionRecord | null> {
    const db = getRegionalClient(region);
    const result = await db.send(new GetCommand({
        TableName: subscriptionsTable(),
        Key: { patientId },
        ConsistentRead: true,
    }));
    return (result.Item as SubscriptionRecord) || null;
}

/** Subscriptions belong to patient accounts; a doctor token is refused before any provider call. */
export function requirePatient(req: Request, res: Response, next: NextFunction) {
    const user = (req as any).user;
    if (!user?.id) return res.status(401).json({ error: 'Unauthorized' });
    if (user.isDoctor || user.isPatient !== true) return res.status(403).json({ error: 'PATIENT_ONLY', message: SUBSCRIPTION_COPY.patientsOnly });
    next();
}

/** Stripe statuses that already give (or are about to give) the patient a plan. */
const LIVE_PROVIDER_STATUSES = new Set(['active', 'past_due', 'trialing', 'unpaid']);

const priceOf = (subscription: Stripe.Subscription) => subscription.items?.data?.[0]?.price?.id;
const clientSecretOf = (subscription: Stripe.Subscription) => {
    const invoice = subscription.latest_invoice;
    const intent = invoice && typeof invoice === 'object' ? invoice.payment_intent : undefined;
    return intent && typeof intent === 'object' ? intent.client_secret : null;
};

// ─── CREATE SUBSCRIPTION ────────────────────────────────────────────────

/**
 * POST /subscriptions/create (patient, identity verified, payment limiter)
 * Creates a Stripe Customer (if needed) + an incomplete Subscription and returns the client secret to pay it.
 * Does NOT write to DB — waits for the webhooks (loophole #3). Never creates a second subscription: an incomplete one
 * for the same plan is reused, one for another plan is cancelled first, and concurrent requests share an idempotency key.
 */
export async function createSubscription(req: Request, res: Response) {
    const { planId, consentTermsVersion } = req.body;
    const user = (req as any).user;
    const region = getRegion(req);
    try {
        // Age check (loophole #14) from the stored, encrypted date of birth; the token carries none.
        const profile = (await getRegionalClient(region).send(new GetCommand({
            TableName: requiredResourceName('TABLE_PATIENTS'), Key: { patientId: user.id }, ConsistentRead: true,
        }))).Item;
        // An approved erasure ends the patient's subscriptions; a new one would be charged to an account that is going away.
        if (!profile || profile.status === 'DELETED' || profile.status === 'ERASED_WITH_RETENTION' || profile.erasureApproval?.decision === 'APPROVED') {
            return res.status(403).json({ error: 'PATIENT_PROFILE_REQUIRED', message: SUBSCRIPTION_COPY.profileRequired });
        }
        let age: number | undefined;
        try {
            age = ageInYears((await decryptPHI({ dob: profile.dob ?? '' }, region)).dob);
        } catch {
            return res.status(503).json({ error: 'PHI_ENCRYPTION_UNAVAILABLE', message: SUBSCRIPTION_COPY.unavailable });
        }
        if (age === undefined) return res.status(403).json({ error: 'AGE_UNVERIFIED', message: SUBSCRIPTION_COPY.ageUnverified });
        if (age < MIN_SUBSCRIPTION_AGE) {
            return res.status(403).json({ error: 'MINIMUM_AGE_REQUIRED', message: SUBSCRIPTION_COPY.minimumAge(MIN_SUBSCRIPTION_AGE) });
        }

        const existing = await getSubscription(user.id, region);
        // A row whose first payment never succeeded is not a subscription yet: the unpaid one is found at Stripe and reused.
        const neverPaid = (existing as { benefitsPendingInvoice?: boolean } | null)?.benefitsPendingInvoice === true;
        if (existing && !neverPaid && (existing.status === SubscriptionStatus.ACTIVE || existing.status === SubscriptionStatus.PAST_DUE)) {
            return res.status(409).json({ error: 'SUBSCRIPTION_EXISTS', message: SUBSCRIPTION_COPY.exists, currentPlan: existing.planId });
        }

        const stripe = await getStripe(region);
        const priceId = await priceForPlan(planId as PlanId, region);

        // One customer per patient; the key makes a concurrent first request reuse it.
        const stripeCustomerId = existing?.stripeCustomerId || (await stripe.customers.create(
            { metadata: { patientId: user.id, region } },
            { idempotencyKey: `subscription-customer:${user.id}` },
        )).id;

        // The provider is the source of truth for subscriptions the webhook may not have recorded yet.
        const known = await stripe.subscriptions.list({ customer: stripeCustomerId, status: 'all', limit: 100,
            expand: ['data.latest_invoice.payment_intent'] });
        if (known.data.some(subscription => LIVE_PROVIDER_STATUSES.has(subscription.status))) {
            return res.status(409).json({ error: 'SUBSCRIPTION_EXISTS', message: SUBSCRIPTION_COPY.exists });
        }
        const incomplete = known.data.filter(subscription => subscription.status === 'incomplete');
        const reusable = incomplete.find(subscription => priceOf(subscription) === priceId);
        if (reusable) {
            safeLog(`Subscription reused: ${reusable.id}`);
            return res.status(200).json({ subscriptionId: reusable.id, clientSecret: clientSecretOf(reusable), status: reusable.status, planId, reused: true });
        }
        // An unpaid subscription for another plan would be paid later with no benefits: cancel it first.
        for (const other of incomplete) await stripe.subscriptions.cancel(other.id);

        // Requests that saw the same provider state share one key, whichever plan they ask for, so a double submit or a
        // Plus and a Premium request at the same moment create one subscription; the loser gets 409 (see the catch).
        const state = createHash('sha256').update(known.data.map(subscription => subscription.id).sort().join(',')).digest('hex');
        const subscription = await stripe.subscriptions.create({
            customer: stripeCustomerId,
            items: [{ price: priceId }],
            payment_behavior: 'default_incomplete',
            payment_settings: { save_default_payment_method: 'on_subscription' },
            expand: ['latest_invoice.payment_intent'],
            metadata: { patientId: user.id, planId, region, consentTermsVersion },
        }, { idempotencyKey: `subscription-create:${user.id}:${state}` });

        await writeAuditLog(user.id, user.id, 'SUBSCRIPTION_INITIATED', `Plan: ${planId}, Status: ${subscription.status}`, { region });
        safeLog(`Subscription created: ${subscription.id}, plan: ${planId}`);

        res.status(201).json({ subscriptionId: subscription.id, clientSecret: clientSecretOf(subscription), status: subscription.status, planId });
    } catch (err: unknown) {
        if (isIdempotencyConflict(err)) return res.status(409).json({ error: 'SUBSCRIPTION_IN_PROGRESS', message: SUBSCRIPTION_COPY.inProgress });
        fail(res, err, 'SUBSCRIPTION_CREATE_FAILED', 'Create subscription');
    }
}

// ─── CANCEL SUBSCRIPTION ────────────────────────────────────────────────

/**
 * POST /subscriptions/cancel
 * Cancels at period end — patient keeps access until cycle ends (loophole #7).
 * No mid-cycle refund. The optional free-text reason may hold health details, so it is not sent to Stripe or audited.
 */
export async function cancelSubscription(req: Request, res: Response) {
    try {
        const user = (req as any).user;
        const region = getRegion(req);

        const sub = await getSubscription(user.id, region);
        if (!sub || sub.status === SubscriptionStatus.CANCELLED) {
            return res.status(404).json({ error: 'NO_ACTIVE_SUBSCRIPTION' });
        }

        const stripe = await getStripe(region);
        await stripe.subscriptions.update(sub.stripeSubscriptionId, {
            cancel_at_period_end: true,
            metadata: { cancelReason: 'user_requested' },
        });

        const db = getRegionalClient(region);
        await db.send(new UpdateCommand({
            TableName: subscriptionsTable(),
            Key: { patientId: user.id },
            UpdateExpression: 'SET cancelAtPeriodEnd = :true, updatedAt = :now',
            ExpressionAttributeValues: {
                ':true': true,
                ':now': new Date().toISOString(),
            },
        }));

        await writeAuditLog(
            user.id, user.id, 'SUBSCRIPTION_CANCEL_REQUESTED',
            `Cancels at period end: ${sub.cycleEnd}`,
            { region }
        );

        res.json({
            message: 'Subscription will cancel at end of billing period',
            accessUntil: sub.cycleEnd,
            cancelAtPeriodEnd: true,
        });
    } catch (err: unknown) {
        fail(res, err, 'CANCEL_FAILED', 'Cancel subscription');
    }
}

// ─── UPGRADE / DOWNGRADE ────────────────────────────────────────────────

/**
 * POST /subscriptions/upgrade (patient, payment limiter)
 * Requests a plan change (Plus <-> Premium). Nothing is written here and no benefit changes: Stripe applies the new price
 * only once its prorated invoice is paid (pending_if_incomplete), and the webhook then derives the plan from that price.
 */
export async function upgradeSubscription(req: Request, res: Response) {
    try {
        const user = (req as any).user;
        const region = getRegion(req);
        const { newPlanId } = req.body;

        const sub = await getSubscription(user.id, region);
        if (!sub || sub.status === SubscriptionStatus.CANCELLED) {
            return res.status(404).json({ error: 'NO_ACTIVE_SUBSCRIPTION' });
        }
        if (sub.status !== SubscriptionStatus.ACTIVE || (sub as { benefitsPendingInvoice?: boolean }).benefitsPendingInvoice === true) {
            return res.status(409).json({ error: 'SUBSCRIPTION_NOT_ACTIVE', message: SUBSCRIPTION_COPY.notActive });
        }
        if (sub.disputeFrozen) {
            return res.status(409).json({ error: 'SUBSCRIPTION_FROZEN', message: SUBSCRIPTION_COPY.frozen });
        }
        if (sub.planId === newPlanId) {
            return res.status(400).json({ error: 'SAME_PLAN', message: SUBSCRIPTION_COPY.samePlan });
        }

        const stripe = await getStripe(region);
        const newPriceId = await priceForPlan(newPlanId as PlanId, region);

        const stripeSub = await stripe.subscriptions.retrieve(sub.stripeSubscriptionId, { expand: ['latest_invoice.payment_intent'] });
        if (stripeSub.status !== 'active') {
            return res.status(409).json({ error: 'SUBSCRIPTION_NOT_ACTIVE', message: SUBSCRIPTION_COPY.notActive });
        }
        if (stripeSub.pending_update) {
            // The same change again (the card window was closed, or the answer got lost): its open payment can go on.
            const openPayment = stripeSub.pending_update.subscription_items?.some(one => one.price?.id === newPriceId) ? clientSecretOf(stripeSub) : null;
            if (openPayment) return res.status(202).json({ message: SUBSCRIPTION_COPY.changeRequested, planId: sub.planId, requestedPlanId: newPlanId, status: 'payment_required', clientSecret: openPayment });
            return res.status(409).json({ error: 'PLAN_CHANGE_PENDING', message: SUBSCRIPTION_COPY.changePending });
        }
        const item = stripeSub.items.data[0];
        if (!item) throw new Error('Subscription has no item');

        let clientSecret: string | null = null;
        let pendingPayment = false;
        // Already on the requested price at the provider: the webhook has not caught up yet, nothing to change.
        if (item.price?.id !== newPriceId) {
            const updated = await stripe.subscriptions.update(sub.stripeSubscriptionId, {
                items: [{ id: item.id, price: newPriceId }],
                proration_behavior: 'always_invoice',
                payment_behavior: 'pending_if_incomplete',
                expand: ['latest_invoice.payment_intent'],
            });
            pendingPayment = Boolean(updated.pending_update);
            clientSecret = pendingPayment ? clientSecretOf(updated) : null;
        }

        await writeAuditLog(user.id, user.id, 'SUBSCRIPTION_CHANGE_REQUESTED', `${sub.planId} -> ${newPlanId}`, { region });

        res.status(202).json({
            message: SUBSCRIPTION_COPY.changeRequested,
            planId: sub.planId,
            requestedPlanId: newPlanId,
            status: pendingPayment ? 'payment_required' : 'processing',
            ...(clientSecret ? { clientSecret } : {}),
        });
    } catch (err: unknown) {
        fail(res, err, 'UPGRADE_FAILED', 'Change subscription plan');
    }
}

// ─── GET STATUS ─────────────────────────────────────────────────────────

/**
 * GET /subscriptions/status
 * Returns subscription from DB, not JWT (loophole #10).
 */
export async function getSubscriptionStatus(req: Request, res: Response) {
    try {
        const user = (req as any).user;
        const region = getRegion(req);

        const sub = await getSubscription(user.id, region);
        if (!sub) {
            return res.json({ planId: PlanId.FREE, status: 'none', discountPercent: 0 });
        }

        res.json({
            planId: sub.planId,
            status: sub.status,
            discountPercent: sub.discountPercent,
            freeGpVisitsRemaining: sub.freeGpVisitsRemaining,
            familyMembers: sub.familyMembers,
            cycleStart: sub.cycleStart,
            cycleEnd: sub.cycleEnd,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        });
    } catch (err: unknown) {
        fail(res, err, 'STATUS_FAILED', 'Subscription status');
    }
}

// ─── FAMILY MANAGEMENT (Premium Only) ───────────────────────────────────

/**
 * POST /subscriptions/family/* is answered with 501 (T3-9): sharing needs the member's consent and an existence check,
 * and booking never applies a family member's discount. addFamilyMember/removeFamilyMember below are not mounted.
 */
export function familySharingUnavailable(_req: Request, res: Response) {
    res.status(501).json({ error: 'FAMILY_SHARING_UNAVAILABLE', message: SUBSCRIPTION_COPY.familyUnavailable });
}

/**
 * POST /subscriptions/family/add
 * Add a family member to share discount (loophole #5, #12).
 * Only primary account holder can add. Max 4 members, 2 changes/year.
 */
export async function addFamilyMember(req: Request, res: Response) {
    try {
        const user = (req as any).user;
        const region = getRegion(req);
        const { memberId, relationship } = req.body;

        const sub = await getSubscription(user.id, region);
        if (!sub || sub.status !== SubscriptionStatus.ACTIVE) {
            return res.status(404).json({ error: 'NO_ACTIVE_SUBSCRIPTION' });
        }

        if (sub.planId !== PlanId.PREMIUM) {
            return res.status(403).json({ error: 'PREMIUM_REQUIRED', message: 'Family sharing requires Premium plan' });
        }

        if (sub.familyMembers.length >= FAMILY_MAX_MEMBERS) {
            return res.status(400).json({
                error: 'FAMILY_LIMIT_REACHED',
                message: `Maximum ${FAMILY_MAX_MEMBERS} family members allowed`,
            });
        }

        if (sub.familyChangesThisYear >= FAMILY_CHANGES_PER_YEAR) {
            return res.status(400).json({
                error: 'FAMILY_CHANGES_EXHAUSTED',
                message: `Maximum ${FAMILY_CHANGES_PER_YEAR} family changes per year`,
            });
        }

        if (sub.familyMembers.includes(memberId)) {
            return res.status(409).json({ error: 'ALREADY_MEMBER' });
        }

        // Verify member is not already on another subscription
        const memberSub = await getSubscription(memberId, region);
        if (memberSub && memberSub.status === SubscriptionStatus.ACTIVE) {
            return res.status(409).json({
                error: 'MEMBER_HAS_SUBSCRIPTION',
                message: 'This person already has their own subscription',
            });
        }

        const db = getRegionalClient(region);
        await db.send(new UpdateCommand({
            TableName: subscriptionsTable(),
            Key: { patientId: user.id },
            UpdateExpression: 'SET familyMembers = list_append(familyMembers, :member), familyChangesThisYear = familyChangesThisYear + :one, updatedAt = :now',
            ExpressionAttributeValues: {
                ':member': [memberId],
                ':one': 1,
                ':now': new Date().toISOString(),
            },
        }));

        await writeAuditLog(
            user.id, memberId, 'FAMILY_MEMBER_ADDED',
            `Relationship: ${relationship}`,
            { region }
        );

        res.json({ message: 'Family member added', memberId, familySize: sub.familyMembers.length + 1 });
    } catch (err: any) {
        safeError('Failed to add family member', err);
        res.status(500).json({ error: 'FAMILY_ADD_FAILED' });
    }
}

/**
 * POST /subscriptions/family/remove
 * Remove a family member.
 */
export async function removeFamilyMember(req: Request, res: Response) {
    try {
        const user = (req as any).user;
        const region = getRegion(req);
        const { memberId } = req.body;

        const sub = await getSubscription(user.id, region);
        if (!sub) {
            return res.status(404).json({ error: 'NO_ACTIVE_SUBSCRIPTION' });
        }

        const memberIndex = sub.familyMembers.indexOf(memberId);
        if (memberIndex === -1) {
            return res.status(404).json({ error: 'MEMBER_NOT_FOUND' });
        }

        const db = getRegionalClient(region);
        await db.send(new UpdateCommand({
            TableName: subscriptionsTable(),
            Key: { patientId: user.id },
            UpdateExpression: `REMOVE familyMembers[${memberIndex}] SET familyChangesThisYear = familyChangesThisYear + :one, updatedAt = :now`,
            ExpressionAttributeValues: {
                ':one': 1,
                ':now': new Date().toISOString(),
            },
        }));

        await writeAuditLog(
            user.id, memberId, 'FAMILY_MEMBER_REMOVED',
            'Removed from family plan',
            { region }
        );

        res.json({ message: 'Family member removed', memberId });
    } catch (err: any) {
        safeError('Failed to remove family member', err);
        res.status(500).json({ error: 'FAMILY_REMOVE_FAILED' });
    }
}

// ─── STRIPE CUSTOMER PORTAL ─────────────────────────────────────────────

/**
 * GET /subscriptions/portal
 * Returns Stripe Customer Portal URL for self-service:
 * - Update payment method
 * - View invoices
 * - Cancel subscription
 */
export async function getCustomerPortal(req: Request, res: Response) {
    try {
        const user = (req as any).user;
        const region = getRegion(req);

        // The account's default portal configuration is shared with other apps and may offer their products, so the
        // portal opens only with the explicit MediConnect configuration; never the default (lead, 2026-12-12).
        const { configurationPath, returnUrl } = getSubscriptionPortalSettings();
        if (!configurationPath) throw new SubscriptionsUnavailable('Portal configuration setting missing');
        const configuration = await getSSMParameter(configurationPath, region);
        if (!configuration || !/^bpc_[A-Za-z0-9]+$/.test(configuration)) throw new SubscriptionsUnavailable('Portal configuration unavailable');

        const sub = await getSubscription(user.id, region);
        if (!sub?.stripeCustomerId) {
            return res.status(404).json({ error: 'NO_STRIPE_CUSTOMER' });
        }

        const stripe = await getStripe(region);
        const session = await stripe.billingPortal.sessions.create({
            customer: sub.stripeCustomerId,
            configuration,
            return_url: returnUrl,
        });

        res.json({ url: session.url });
    } catch (err: unknown) {
        fail(res, err, 'PORTAL_FAILED', 'Customer portal');
    }
}
