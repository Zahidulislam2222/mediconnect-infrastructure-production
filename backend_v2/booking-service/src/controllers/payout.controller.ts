import { getSubscriptionProviderSettings } from '../../../shared/settings';
import { createStripeClient, isIdempotencyConflict, stripeKeyAllowed } from '../providers/stripe';
import { requestJurisdiction } from '../../../shared/region-context';
/**
 * Doctor Payout Controller — Weekly Stripe Connect Transfers
 *
 * Calculates doctor earnings from completed appointments, applies the
 * doctor's tier percentage, enforces 7-day hold (loophole #8), and
 * transfers via Stripe Connect.
 *
 * Triggered by admin or scheduled job (not automatic — requires review). Not mounted on any route yet.
 */

import { Request, Response, NextFunction } from 'express';
import { QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient, getSSMParameter } from '../../../shared/aws-config';
import { writeAuditLog } from '../../../shared/audit';
import { safeLog, safeError } from '../../../shared/logger';
import { decryptPHI, isPhiCiphertext } from '../../../shared/kms-crypto';
import { createHash } from 'crypto';
import { setting } from '../../../shared/settings';
import { allItems } from '../../../shared/patient-data-tables';
import {
    DoctorTier,
    DOCTOR_TIERS,
    PAYOUT_HOLD_DAYS,
    doctorPayoutsTable,
    calculateShares,
} from '../../../shared/subscription';

const TABLE_APPOINTMENTS = setting("TABLE_APPOINTMENTS");
const TABLE_DOCTORS = setting("TABLE_DOCTORS");

const catchAsync = (fn: any) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

const extractRegion = (req: Request): string => requestJurisdiction(req);

/** Doctor names are stored encrypted (T8-80 e): the admin review shows the decrypted name, never ciphertext. */
async function payoutDoctorName(stored: unknown, region: string): Promise<string> {
    if (typeof stored !== 'string' || !stored.trim()) return 'Unknown';
    try {
        const { name } = await decryptPHI({ name: stored }, region);
        return typeof name === 'string' && name.trim() && !isPhiCiphertext(name) ? name : 'Unknown';
    } catch {
        return 'Unknown';
    }
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Visits at or before this time are past the hold. Whole seconds, like the stored timeSlot it is compared with. */
const holdCutoff = (): string => new Date(Date.now() - PAYOUT_HOLD_DAYS * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Appointments of one payout: their claims and the payout record fit one DynamoDB transaction (100 items). */
const PAYOUT_MAX_APPOINTMENTS = 99;

/** Only visits that are still paid: the refund webhook changes paymentStatus and leaves the visit COMPLETED. */
const PAID_VISIT = 'paymentStatus IN (:paid, :subscriptionFree)';
const PAID_VISIT_VALUES = { ':paid': 'paid', ':subscriptionFree': 'subscription_free' };

/** The same doctor and appointments always give the same payout id, so a repeated run reuses one Stripe idempotency key. */
const payoutIdFor = (doctorId: string, appointmentIds: string[]): string =>
    createHash('sha256').update(JSON.stringify([doctorId, [...appointmentIds].sort()])).digest('hex').slice(0, 32);

/**
 * Completed appointments whose VISIT is past the hold and that were not paid out yet, page by page. The hold protects
 * refunds after the visit, so it is measured from timeSlot; a visit booked long ahead would pass a hold on createdAt the
 * day it happens. createdAt, the sort key of the live StatusIndex, only narrows the query (a visit is never booked after
 * it happened): DynamoDB refuses a key attribute in a FilterExpression.
 */
const payoutEligibleAppointments = (db: ReturnType<typeof getRegionalClient>, cutoff: string): Promise<Record<string, any>[]> =>
    allItems(db as any, ExclusiveStartKey => new QueryCommand({
        TableName: TABLE_APPOINTMENTS,
        IndexName: 'StatusIndex',
        KeyConditionExpression: '#s = :completed AND createdAt <= :cutoff',
        FilterExpression: `timeSlot <= :cutoff AND ${PAID_VISIT} AND (attribute_not_exists(payoutProcessed) OR payoutProcessed = :false)`,
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':completed': 'COMPLETED', ':cutoff': cutoff, ':false': false, ...PAID_VISIT_VALUES },
        ExclusiveStartKey,
    }));

// ─── CALCULATE PENDING PAYOUTS ──────────────────────────────────────────

/**
 * GET /admin/payouts/pending
 * Admin reviews pending payouts before execution.
 */
export const getPendingPayouts = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const db = getRegionalClient(region);

    if (!(req as any).user?.isAdmin) {
        return res.status(403).json({ error: 'ADMIN_REQUIRED' });
    }

    // Find all completed appointments whose visit is older than PAYOUT_HOLD_DAYS (loophole #8)
    const cutoffStr = holdCutoff();

    // Get completed appointments eligible for payout
    const result = { Items: await payoutEligibleAppointments(db, cutoffStr) };

    // Group by doctor
    const doctorEarnings: Record<string, {
        doctorId: string;
        visitCount: number;
        payPerVisitTotal: number;
        subscriptionTotal: number;
        appointments: string[];
    }> = {};

    for (const apt of result.Items || []) {
        const doctorId = apt.doctorId;
        if (!doctorEarnings[doctorId]) {
            doctorEarnings[doctorId] = {
                doctorId,
                visitCount: 0,
                payPerVisitTotal: 0,
                subscriptionTotal: 0,
                appointments: [],
            };
        }

        const earning = doctorEarnings[doctorId];
        earning.visitCount++;
        earning.appointments.push(apt.appointmentId);

        const amount = apt.amountPaid || 0;
        if (apt.subscriptionId) {
            earning.subscriptionTotal += amount;
        } else {
            earning.payPerVisitTotal += amount;
        }
    }

    // Enrich with doctor tier info
    const payoutSummaries = [];
    for (const [doctorId, earning] of Object.entries(doctorEarnings)) {
        const doctorResult = await db.send(new QueryCommand({
            TableName: TABLE_DOCTORS,
            KeyConditionExpression: 'doctorId = :did',
            ExpressionAttributeValues: { ':did': doctorId },
            Limit: 1,
        }));

        const doctor = doctorResult.Items?.[0];
        const tier = (doctor?.tier as DoctorTier) || DoctorTier.NEW;
        const grossEarnings = earning.payPerVisitTotal + earning.subscriptionTotal;
        const shares = calculateShares(grossEarnings, tier);

        payoutSummaries.push({
            doctorId,
            doctorName: await payoutDoctorName(doctor?.name, region),
            tier,
            visitCount: earning.visitCount,
            payPerVisitEarnings: earning.payPerVisitTotal,
            subscriptionEarnings: earning.subscriptionTotal,
            grossEarnings,
            platformFee: shares.platformShare,
            netPayout: shares.doctorShare,
            doctorPercentage: shares.doctorPercentage,
            stripeConnectAccountId: doctor?.stripeConnectAccountId,
            appointments: earning.appointments,
        });
    }

    res.json({
        holdDays: PAYOUT_HOLD_DAYS,
        cutoffDate: cutoffStr,
        doctors: payoutSummaries,
        totalNetPayout: payoutSummaries.reduce((s, p) => s + p.netPayout, 0),
        totalPlatformFee: payoutSummaries.reduce((s, p) => s + p.platformFee, 0),
    });
});

// ─── EXECUTE PAYOUTS ────────────────────────────────────────────────────

/**
 * POST /admin/payouts/execute
 * Admin triggers payout after reviewing. Creates Stripe Connect transfers.
 *
 * The appointments are claimed, together with a pending payout record, in one conditional transaction BEFORE the
 * transfer, so an appointment belongs to at most one payout and concurrent runs cannot pay it twice. A transfer that
 * failed, or whose outcome is unknown, keeps its claim and record (failed or pending) for a person to settle at Stripe.
 */
export const executePayouts = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const db = getRegionalClient(region);
    const adminId = (req as any).user?.sub || (req as any).user?.id;

    if (!(req as any).user?.isAdmin) {
        return res.status(403).json({ error: 'ADMIN_REQUIRED' });
    }

    const { doctorIds } = req.body; // optional: specific doctors, or all pending
    const stripeKey = await getSSMParameter(getSubscriptionProviderSettings().parameterPath, region, true);
    if (!stripeKey) throw new Error('Stripe secret not found');
    if (!stripeKeyAllowed(stripeKey)) {
        safeError('[PAYOUTS] A non-test provider key is configured while live mode is not allowed');
        return res.status(503).json({ error: 'PAYOUTS_UNAVAILABLE' });
    }
    const stripe = createStripeClient(stripeKey);

    const cutoffStr = holdCutoff();
    const periodEnd = new Date().toISOString().split('T')[0];
    const periodStart = new Date(Date.now() - 7 * DAY_MS).toISOString().split('T')[0];

    // Get eligible appointments
    const result = { Items: await payoutEligibleAppointments(db, cutoffStr) };

    // Group by doctor
    const byDoctor: Record<string, any[]> = {};
    for (const apt of result.Items || []) {
        if (doctorIds && !doctorIds.includes(apt.doctorId)) continue;
        if (!byDoctor[apt.doctorId]) byDoctor[apt.doctorId] = [];
        byDoctor[apt.doctorId].push(apt);
    }

    const results = [];

    const payouts = Object.entries(byDoctor).flatMap(([doctorId, all]) =>
        Array.from({ length: Math.ceil(all.length / PAYOUT_MAX_APPOINTMENTS) }, (_, i) =>
            ({ doctorId, appointments: all.slice(i * PAYOUT_MAX_APPOINTMENTS, (i + 1) * PAYOUT_MAX_APPOINTMENTS) })));

    for (const { doctorId, appointments } of payouts) {
        const doctorResult = await db.send(new QueryCommand({
            TableName: TABLE_DOCTORS,
            KeyConditionExpression: 'doctorId = :did',
            ExpressionAttributeValues: { ':did': doctorId },
            Limit: 1,
        }));

        const doctor = doctorResult.Items?.[0];
        const tier = (doctor?.tier as DoctorTier) || DoctorTier.NEW;
        const connectAccountId = doctor?.stripeConnectAccountId;

        const grossEarnings = appointments.reduce((s: number, a: any) => s + (a.amountPaid || 0), 0);
        const payPerVisit = appointments.filter((a: any) => !a.subscriptionId).reduce((s: number, a: any) => s + (a.amountPaid || 0), 0);
        const subscriptionVisits = grossEarnings - payPerVisit;
        const shares = calculateShares(grossEarnings, tier);
        const summary = { doctorId, tier, visits: appointments.length, netPayout: shares.doctorShare };

        // Nothing to transfer, or nowhere to send it: the appointments stay eligible for a later run.
        if (!connectAccountId || !(shares.doctorShare > 0)) {
            if (!connectAccountId) safeLog(`Doctor ${doctorId} has no Stripe Connect account — payout held`);
            results.push({ ...summary, status: 'pending', transferId: null });
            continue;
        }

        const payoutId = payoutIdFor(doctorId, appointments.map((a: any) => a.appointmentId));
        const recordKey = { doctorId, periodEndPayoutId: `${periodEnd}#${payoutId}` };
        try {
            await db.send(new TransactWriteCommand({ TransactItems: [
                { Put: {
                    TableName: doctorPayoutsTable(),
                    ConditionExpression: 'attribute_not_exists(doctorId)',
                    Item: {
                        ...recordKey,
                        payoutId,
                        periodStart,
                        periodEnd,
                        totalVisits: appointments.length,
                        payPerVisitEarnings: Math.round(payPerVisit * 100) / 100,
                        subscriptionEarnings: Math.round(subscriptionVisits * 100) / 100,
                        grossEarnings: Math.round(grossEarnings * 100) / 100,
                        platformFee: Math.round(shares.platformShare * 100) / 100,
                        netPayout: Math.round(shares.doctorShare * 100) / 100,
                        stripeTransferId: '',
                        status: 'pending',
                        createdAt: new Date().toISOString(),
                    },
                } },
                ...appointments.map((apt: any) => ({ Update: {
                    TableName: TABLE_APPOINTMENTS,
                    Key: { appointmentId: apt.appointmentId },
                    UpdateExpression: 'SET payoutProcessed = :true, payoutId = :pid',
                    ConditionExpression: `#s = :completed AND ${PAID_VISIT} AND (attribute_not_exists(payoutProcessed) OR payoutProcessed = :false)`,
                    ExpressionAttributeNames: { '#s': 'status' },
                    ExpressionAttributeValues: { ':true': true, ':false': false, ':completed': 'COMPLETED', ':pid': payoutId, ...PAID_VISIT_VALUES },
                } })),
            ] }));
        } catch (err: any) {
            if (err?.name !== 'TransactionCanceledException') throw err;
            // Another run claimed one of these appointments, or one changed: this run pays none of them.
            safeLog(`Payout for doctor ${doctorId} skipped: its appointments changed or are being paid by another run`);
            results.push({ ...summary, status: 'skipped', transferId: null });
            continue;
        }

        let transferId = '';
        let payoutStatus: 'paid' | 'pending' | 'failed';
        try {
            const transfer = await stripe.transfers.create({
                amount: Math.round(shares.doctorShare * 100), // cents
                currency: 'usd',
                destination: connectAccountId,
                transfer_group: payoutId,
                metadata: { doctorId, payoutId, periodStart, periodEnd, visitCount: String(appointments.length) },
            }, { idempotencyKey: `doctor-payout:${payoutId}` });
            transferId = transfer.id;
            payoutStatus = 'paid';
        } catch (err: any) {
            // A 4xx answer means Stripe refused the transfer; anything else (timeout, 5xx, a call with this key already
            // running) may still have moved money.
            payoutStatus = !isIdempotencyConflict(err) && err?.statusCode >= 400 && err.statusCode < 500 ? 'failed' : 'pending';
            safeError(`Stripe transfer ${payoutStatus === 'failed' ? 'refused' : 'outcome unknown'} for payout ${payoutId}; settle it at Stripe`, { type: err?.type });
        }
        if (payoutStatus !== 'pending') {
            await db.send(new UpdateCommand({
                TableName: doctorPayoutsTable(),
                Key: recordKey,
                UpdateExpression: 'SET #s = :status, stripeTransferId = :transfer' + (payoutStatus === 'paid' ? ', paidAt = :now' : ''),
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: { ':status': payoutStatus, ':transfer': transferId, ...(payoutStatus === 'paid' ? { ':now': new Date().toISOString() } : {}) },
            }));
        }

        results.push({ ...summary, status: payoutStatus, transferId: transferId || null });
    }

    await writeAuditLog(
        adminId, 'SYSTEM', 'PAYOUTS_EXECUTED',
        `${results.filter((r: any) => r.status === 'paid').length} of ${results.length} payouts paid, total: ${results.filter((r: any) => r.status === 'paid').reduce((s: number, r: any) => s + r.netPayout, 0).toFixed(2)}`,
        { region }
    );

    res.json({
        message: `${results.length} payouts processed`,
        results,
    });
});

// ─── PAYOUT HISTORY ─────────────────────────────────────────────────────

/**
 * GET /admin/payouts/history
 * Admin views past payouts.
 */
const PAYOUT_HISTORY_SIZE = 100;
export const getPayoutHistory = catchAsync(async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const db = getRegionalClient(region);

    if (!(req as any).user?.isAdmin) {
        return res.status(403).json({ error: 'ADMIN_REQUIRED' });
    }

    // A scan answers in no order, so all rows are read to find the latest.
    const payouts = (await allItems(db, ExclusiveStartKey => new ScanCommand({ TableName: doctorPayoutsTable(), ExclusiveStartKey })))
        .sort((a, b) => String(b.createdAt ?? b.periodEnd ?? '').localeCompare(String(a.createdAt ?? a.periodEnd ?? ''))); // rows from before 2026-12-23 have no createdAt

    res.json({ payouts: payouts.slice(0, PAYOUT_HISTORY_SIZE) });
});
