import { requestJurisdiction } from '../../../shared/region-context';
/**
 * Doctor tier, consultation rate and earnings (T3-11).
 *
 * Mounted at GET /doctors/me/tier, GET /doctors/me/earnings and PUT /doctors/me/rate behind authentication, the doctor
 * role and credential verification (doctor.routes.ts). Every handler acts on the signed-in doctor only.
 *
 * Earnings: the doctor-payouts table is never written (no payout run exists), so earnings are derived from the booking
 * ledger the booking service writes (transactions table, DoctorIndex: doctorId + createdAt), the same source as the
 * booking service's revenue analytics. The doctor's share is an ESTIMATE from the current tier percentage; no payout
 * has been made, so `payouts` is always empty and `periodsCovered` is 0.
 *
 * Importing this module reads no table setting: shared/subscription.ts resolves its table names on use, and this file
 * never uses them, so the doctor service cannot fail at startup because subscription tables are not configured.
 */

import { NextFunction, Request, Response } from 'express';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from '../../../shared/aws-config';
import { writeAuditLog } from '../../../shared/audit';
import { safeError } from '../../../shared/logger';
import { publishEvent, EventType } from '../../../shared/event-bus';
import { requiredResourceName, setting } from '../../../shared/settings';
import { doctorErasureConfirmed } from '../../../shared/erasure';
import {
    DoctorTier,
    DOCTOR_TIERS,
    QUARTER_DAYS,
    isDoctorRateIncreaseAllowed,
    evaluateTierUpgrade,
    DoctorRateChange,
    MAX_RATE_INCREASE_PERCENT,
} from '../../../shared/subscription';

const doctorsTable = () => setting("DYNAMO_TABLE");
const transactionsTable = () => requiredResourceName("TABLE_TRANSACTIONS");

const extractRegion = (req: Request): string => requestJurisdiction(req);
const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};
const signedInDoctor = (req: Request): string | undefined => (req as any).user?.sub;

// Ledger protocol values written by the booking service and its payment webhook (booking.controller.ts,
// webhook.controller.ts). They are stored data, so they are constants here, not settings.
const LEDGER = {
    fee: 'BOOKING_FEE',
    refund: 'REFUND',
    paid: 'PAID',
    partiallyRefunded: 'PARTIALLY_REFUNDED',
    refunded: 'REFUNDED',
    disputed: 'DISPUTED',
    refundProcessed: 'PROCESSED',
    refundNeedsManualReview: 'FAILED_REQUIRES_MANUAL_REFUND',
} as const;
// Doctor rows whose owner may change their own price: approved, or waiting for the officer's approval.
const RATE_EDITABLE_STATUSES: readonly string[] = ['APPROVED', 'PENDING_OFFICER_APPROVAL'];
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30 * DAY_MS;

const cents = (value: number) => Math.round(value * 100) / 100;
const tierOf = (doctor: Record<string, any>): DoctorTier =>
    (Object.values(DoctorTier) as string[]).includes(doctor.tier) ? doctor.tier as DoctorTier : DoctorTier.NEW;

async function readDoctor(region: string, doctorId: string) {
    return (await getRegionalClient(region).send(new GetCommand({
        TableName: doctorsTable(), Key: { doctorId }, ConsistentRead: true,
    }))).Item;
}

// ─── GET /doctors/me/tier ───────────────────────────────────────────────

export const getDoctorTier = async (req: Request, res: Response) => {
    const doctorId = signedInDoctor(req);
    if (!doctorId) return res.status(401).json({ error: 'UNAUTHORIZED' });
    res.set('Cache-Control', 'no-store');
    try {
        const doctor = await readDoctor(extractRegion(req), doctorId);
        if (!doctor || doctorErasureConfirmed(doctor)) return res.status(404).json({ error: 'DOCTOR_NOT_FOUND' });

        const tier = tierOf(doctor);
        const tierConfig = DOCTOR_TIERS[tier];
        // Doctor rows record their registration time as createdAt; joinedDate is kept for older rows.
        const joined = Date.parse(doctor.joinedDate ?? doctor.createdAt ?? '');
        const monthsOnPlatform = Number.isFinite(joined) ? Math.max(0, Math.floor((Date.now() - joined) / MONTH_MS)) : 0;
        const rating = typeof doctor.rating === 'number' && Number.isFinite(doctor.rating) ? doctor.rating : 0;
        const fee = Number(doctor.consultationFee);

        return res.json({
            tier,
            doctorPercentage: tierConfig.doctorPercentage,
            platformPercentage: tierConfig.platformPercentage,
            consultationFee: Number.isFinite(fee) ? fee : 0,
            rateHistory: Array.isArray(doctor.rateHistory)
                ? doctor.rateHistory.map((change: DoctorRateChange) => ({ rate: change.rate, effectiveDate: change.effectiveDate }))
                : [],
            upgradeEligibleTo: evaluateTierUpgrade(tier, monthsOnPlatform, rating),
            monthsOnPlatform,
            rating,
        });
    } catch (error) {
        safeError('Doctor tier read failed', error);
        return res.status(500).json({ error: 'Tier information is unavailable. Please try again.' });
    }
};

// ─── PUT /doctors/me/rate (10% per quarter cap) ─────────────────────────

export const updateDoctorRate = async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const doctorId = signedInDoctor(req);
    if (!doctorId) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const { newRate } = req.body as { newRate: number }; // validated by UpdateDoctorRateSchema

    try {
        const doctor = await readDoctor(region, doctorId);
        if (!doctor || doctorErasureConfirmed(doctor)) return res.status(404).json({ error: 'DOCTOR_NOT_FOUND' });
        if (!RATE_EDITABLE_STATUSES.includes(doctor.verificationStatus)) {
            return res.status(403).json({ code: 'RATE_CHANGE_NOT_ALLOWED', error: 'Your account cannot change its consultation rate in its current status.' });
        }

        const storedFee = doctor.consultationFee;
        const currentRate = Number(storedFee) || 0;
        const rateHistory: DoctorRateChange[] = Array.isArray(doctor.rateHistory) ? doctor.rateHistory : [];
        // A row without a fee has nothing to compare with: the doctor sets it for the first time.
        const check = currentRate > 0 ? isDoctorRateIncreaseAllowed(currentRate, newRate, rateHistory) : { allowed: true, reason: 'First rate' };
        if (!check.allowed) {
            return res.status(403).json({
                code: 'RATE_INCREASE_BLOCKED',
                error: check.reason,
                currentRate,
                requestedRate: newRate,
                maxAllowed: cents(currentRate * (1 + MAX_RATE_INCREASE_PERCENT / 100)),
            });
        }

        const now = new Date().toISOString();
        const rateChange: DoctorRateChange = { rate: newRate, effectiveDate: now, approvedBy: doctorId };
        // Pinned to the fee, history length and status that were checked: two concurrent increases cannot both pass the
        // quarterly cap, and a suspension or erasure that lands meanwhile wins.
        await getRegionalClient(region).send(new UpdateCommand({
            TableName: doctorsTable(),
            Key: { doctorId },
            UpdateExpression: 'SET consultationFee = :rate, rateHistory = list_append(if_not_exists(rateHistory, :empty), :change), updatedAt = :now',
            ConditionExpression: `attribute_exists(doctorId) AND attribute_not_exists(erasureStartedAt) AND #v = :status AND ${storedFee === undefined ? 'attribute_not_exists(consultationFee)' : 'consultationFee = :fee'} AND ${Array.isArray(doctor.rateHistory) ? 'size(rateHistory) = :changes' : 'attribute_not_exists(rateHistory)'}`,
            ExpressionAttributeNames: { '#v': 'verificationStatus' },
            ExpressionAttributeValues: {
                ':rate': newRate, ':change': [rateChange], ':empty': [], ':now': now, ':status': doctor.verificationStatus,
                ...(storedFee === undefined ? {} : { ':fee': storedFee }),
                ...(Array.isArray(doctor.rateHistory) ? { ':changes': doctor.rateHistory.length } : {}),
            },
        }));

        await writeAuditLog(doctorId, doctorId, 'DOCTOR_RATE_UPDATED', `Rate changed: $${currentRate} -> $${newRate}`, { region, ipAddress: req.ip });
        publishEvent(EventType.DOCTOR_RATE_CHANGED, { doctorId, previousRate: currentRate, newRate }, region).catch(() => {});

        return res.json({
            message: 'Rate updated',
            previousRate: currentRate,
            newRate,
            nextChangeAllowedAfter: new Date(Date.now() + QUARTER_DAYS * DAY_MS).toISOString(),
        });
    } catch (error) {
        if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') {
            return res.status(409).json({ code: 'RATE_CHANGED_CONCURRENTLY', error: 'Your rate or account changed while this update was being saved. Refresh and try again.' });
        }
        safeError('Doctor rate update failed', error);
        return res.status(500).json({ error: 'The rate update failed. Please try again.' });
    }
};

// ─── GET /doctors/me/earnings ───────────────────────────────────────────

type LedgerRow = Record<string, any>;

export interface EarningsSummary {
    totalEarnings: number;   // estimated doctor share of netCollected at the current tier percentage
    totalVisits: number;     // paid consultations with money kept after refunds
    periodsCovered: number;  // payout periods recorded: always 0, no payout run exists
    grossCollected: number;  // consultation fees captured
    refunded: number;        // returned to patients (Stripe-confirmed or recorded refund)
    onHold: number;          // disputed, or a refund that needs manual review
    netCollected: number;    // grossCollected - refunded - onHold
    doctorPercentage: number;
    basis: 'booking-ledger-estimate';
}

const money = (value: unknown): number => {
    const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Summarises a doctor's booking ledger. Each consultation fee is matched with the refund rows for the same appointment;
 * the larger of the Stripe-confirmed refund (refundedAmountMinor on the fee) and the recorded refunds counts, so a
 * refund is never subtracted twice, and a refund still awaiting Stripe's confirmation already counts. Disputed fees and
 * refunds that need manual review are held back, not earned.
 */
export function summarizeDoctorLedger(rows: LedgerRow[], doctorPercentage: number): EarningsSummary {
    const refundsByAppointment = new Map<string, { processed: number; review: number }>();
    for (const row of rows) {
        if (row.type !== LEDGER.refund || typeof row.referenceId !== 'string') continue;
        const entry = refundsByAppointment.get(row.referenceId) ?? { processed: 0, review: 0 };
        const amount = Math.abs(money(row.amount));
        if (row.status === LEDGER.refundProcessed) entry.processed += amount;
        else if (row.status === LEDGER.refundNeedsManualReview) entry.review += amount;
        refundsByAppointment.set(row.referenceId, entry);
    }

    let grossCollected = 0, refunded = 0, onHold = 0, netCollected = 0, totalVisits = 0;
    const collectedStatuses: string[] = [LEDGER.paid, LEDGER.partiallyRefunded, LEDGER.refunded, LEDGER.disputed];
    for (const row of rows) {
        if (row.type !== LEDGER.fee || !collectedStatuses.includes(row.status)) continue;
        const gross = Math.max(0, money(row.amount));
        if (gross === 0) continue;
        const recorded = typeof row.referenceId === 'string' ? refundsByAppointment.get(row.referenceId) : undefined;
        // A dispute lost to the customer is REFUNDED without a refund amount: the whole fee went back.
        // It can follow a partial refund, so the outcome of the dispute counts before the refunded amount.
        const disputeLost = row.status === LEDGER.refunded && row.disputeOutcome !== undefined;
        const confirmed = !disputeLost && typeof row.refundedAmountMinor === 'number' ? row.refundedAmountMinor / 100
            : row.status === LEDGER.refunded ? gross : 0;
        const returned = Math.min(gross, Math.max(confirmed, recorded?.processed ?? 0));
        const held = row.status === LEDGER.disputed ? gross - returned : Math.min(gross - returned, recorded?.review ?? 0);
        const kept = gross - returned - held;
        grossCollected += gross; refunded += returned; onHold += held; netCollected += kept;
        if (kept > 0) totalVisits++;
    }
    return {
        totalEarnings: cents(netCollected * doctorPercentage / 100),
        totalVisits,
        periodsCovered: 0,
        grossCollected: cents(grossCollected),
        refunded: cents(refunded),
        onHold: cents(onHold),
        netCollected: cents(netCollected),
        doctorPercentage,
        basis: 'booking-ledger-estimate',
    };
}

export const getDoctorEarnings = async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const doctorId = signedInDoctor(req);
    if (!doctorId) return res.status(401).json({ error: 'UNAUTHORIZED' });
    res.set('Cache-Control', 'no-store');
    try {
        const doctor = await readDoctor(region, doctorId);
        if (!doctor || doctorErasureConfirmed(doctor)) return res.status(404).json({ error: 'DOCTOR_NOT_FOUND' });

        const rows: LedgerRow[] = [];
        let page: QueryCommandOutput['LastEvaluatedKey'];
        do {
            const result: QueryCommandOutput = await getRegionalClient(region).send(new QueryCommand({
                TableName: transactionsTable(),
                IndexName: 'DoctorIndex',
                KeyConditionExpression: 'doctorId = :did',
                ProjectionExpression: 'billId, referenceId, #t, amount, #s, refundedAmountMinor, disputeOutcome',
                ExpressionAttributeNames: { '#t': 'type', '#s': 'status' },
                ExpressionAttributeValues: { ':did': doctorId },
                ExclusiveStartKey: page,
            }));
            rows.push(...(result.Items ?? []));
            page = result.LastEvaluatedKey;
        } while (page);

        const summary = summarizeDoctorLedger(rows, DOCTOR_TIERS[tierOf(doctor)].doctorPercentage);
        await writeAuditLog(doctorId, doctorId, 'READ_EARNINGS', 'Doctor viewed own earnings summary', { region, ipAddress: req.ip });
        return res.json({ payouts: [], summary });
    } catch (error) {
        safeError('Doctor earnings read failed', error);
        return res.status(503).json({ code: 'EARNINGS_UNAVAILABLE', error: 'Earnings are temporarily unavailable. Please try again.' });
    }
};

// Not routed (unchanged by T3-11): admin tier assignment and Stripe Connect linking.

// ─── SET DOCTOR TIER (Admin Only) ───────────────────────────────────────

export const setDoctorTier = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const db = getRegionalClient(region);
    const adminId = (req as any).user?.sub || (req as any).user?.id;
    const { doctorId } = req.params;
    const { tier } = req.body;

    if (!(req as any).user?.isAdmin) {
        return res.status(403).json({ error: 'ADMIN_REQUIRED' });
    }

    const tierConfig = DOCTOR_TIERS[tier as DoctorTier];
    if (!tierConfig) return res.status(400).json({ error: 'INVALID_TIER' });

    await db.send(new UpdateCommand({
        TableName: doctorsTable(),
        Key: { doctorId },
        UpdateExpression: 'SET tier = :tier, doctorPercentage = :dp, platformPercentage = :pp, updatedAt = :now',
        ExpressionAttributeValues: {
            ':tier': tier,
            ':dp': tierConfig.doctorPercentage,
            ':pp': tierConfig.platformPercentage,
            ':now': new Date().toISOString(),
        },
    }));

    await writeAuditLog(
        adminId, doctorId, 'DOCTOR_TIER_SET',
        `Tier set to ${tier} (${tierConfig.doctorPercentage}/${tierConfig.platformPercentage})`,
        { region }
    );

    res.json({ message: `Doctor tier set to ${tier}`, ...tierConfig });
});

// ─── LINK STRIPE CONNECT ACCOUNT ────────────────────────────────────────

export const linkStripeConnect = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const db = getRegionalClient(region);
    const doctorId = (req as any).user?.sub || (req as any).user?.id;
    const { stripeConnectAccountId } = req.body;

    if (!stripeConnectAccountId?.startsWith('acct_')) {
        return res.status(400).json({ error: 'INVALID_ACCOUNT_ID', message: 'Must be a valid Stripe Connect account ID' });
    }

    await db.send(new UpdateCommand({
        TableName: doctorsTable(),
        Key: { doctorId },
        UpdateExpression: 'SET stripeConnectAccountId = :acid, updatedAt = :now',
        ExpressionAttributeValues: {
            ':acid': stripeConnectAccountId,
            ':now': new Date().toISOString(),
        },
    }));

    await writeAuditLog(
        doctorId, doctorId, 'STRIPE_CONNECT_LINKED',
        'Linked Stripe Connect account',
        { region }
    );

    res.json({ message: 'Stripe Connect account linked' });
});
