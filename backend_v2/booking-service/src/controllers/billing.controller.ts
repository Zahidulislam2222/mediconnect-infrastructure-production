import { createStripeClient } from '../providers/stripe';
import { requestJurisdiction } from '../../../shared/region-context';
import { Request, Response } from 'express';
import { getRegionalClient, getSSMParameter } from '../../../shared/aws-config';
import { QueryCommand, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import Stripe from "stripe";
import { writeAuditLog } from '../../../shared/audit';
import { logger, safeError } from '../../../shared/logger';
import { loadAnalyticsRow } from '../../../shared/analytics-sink';
import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import { requiredEnv, requiredResourceName, setting, getBillingSettings } from '../../../shared/settings';
import { isCollectedFee, PAYABLE_BILL_STATUSES } from '../../../shared/billing-status';
import { allItems } from '../../../shared/patient-data-tables';

const HIPAA_SALT = requiredEnv('HIPAA_SALT');


interface AuthRequest extends Request {
    user?: { sub?: string; id?: string; region?: string };
}

// 🟢 GDPR: Extract legal jurisdiction from headers
export const extractRegion = (req: Request): string => requestJurisdiction(req);

/** Entries in one billing answer. */
const BILLING_PAGE_SIZE = 50;
/** Clients send back the lastEvaluatedKey object they were given, as JSON, sometimes encoded twice. */
function pageCursor(startKey: unknown): string | undefined {
    try { return JSON.parse(decodeURIComponent(String(startKey))).billId; } catch { return undefined; }
}

// 1. Fetch Billing History & Balance
export const getPatientBilling = async (req: Request, res: Response) => {
    try {
        const region = extractRegion(req);
        const regionalDb = getRegionalClient(region);
        const { minorUnitScale } = getBillingSettings();

        const { patientId, startKey, referenceId } = req.query;
        const authReq = req as AuthRequest;
        const requesterId = authReq.user?.sub || authReq.user?.id;

        // 🟢 IDOR PROTECTION: Only the patient themselves can view these financial records
        if (requesterId && requesterId !== patientId) {
            await writeAuditLog(requesterId, String(patientId), "UNAUTHORIZED_BILLING_ACCESS", "Blocked access to financial records", { region, ipAddress: req.ip });
            return res.status(403).json({ message: "Unauthorized access to billing records." });
        }

        // The index has no sort key, so one page is an arbitrary part of the ledger: the balance and the order need every row.
        const ledger = (await allItems(regionalDb, ExclusiveStartKey => new QueryCommand({
            TableName: requiredResourceName("TABLE_TRANSACTIONS"),
            IndexName: "PatientIndex",
            KeyConditionExpression: "patientId = :pid",
            ExpressionAttributeValues: { ":pid": patientId },
            ExclusiveStartKey,
        }))).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(a.billId).localeCompare(String(b.billId)));

        // What /billing/pay would accept.
        const outstandingBalance = ledger
            .filter(t => PAYABLE_BILL_STATUSES.includes(t.status) && t.reviewReason === undefined && Number(t.amount) > 0)
            .reduce((sum, t) => sum + Math.round(Number(t.amount) * minorUnitScale), 0) / minorUnitScale;

        const listed = referenceId ? ledger.filter(t => t.referenceId === referenceId) : ledger;
        const from = startKey ? listed.findIndex(t => t.billId === pageCursor(startKey)) + 1 : 0;
        if (startKey && from === 0) return res.status(400).json({ code: "INVALID_CURSOR", message: "This page of the billing list is no longer available. Please reload the list." });
        // The bills of one prescription are never cut: a caller must see all of them to know which one is payable.
        const transactions = referenceId ? listed.slice(from) : listed.slice(from, from + BILLING_PAGE_SIZE);
        const more = from + transactions.length < listed.length;

        await writeAuditLog(requesterId || "SYSTEM", String(patientId), "READ_BILLING", "Viewed billing history", { region, ipAddress: req.ip });

        res.status(200).json({
            transactions,
            outstandingBalance,
            currency: "USD",
            lastEvaluatedKey: more ? { billId: transactions[transactions.length - 1].billId } : undefined,
        });

    } catch (error: any) {
        safeError('[BILLING] Request failed', error);
        res.status(500).json({ error: 'The billing request failed' });
    }
};

// A bill owns one durable intent. An ambiguous creation must be reconciled, never replaced.
const billPaymentRequest = z.object({
    billId: z.string().trim().min(1),
    patientId: z.string().trim().min(1),
    paymentMethodId: z.string().regex(/^pm_[A-Za-z0-9_]+$/),
});

export const payBill = async (req: Request, res: Response) => {
    const user = (req as AuthRequest).user;
    const requesterId = user?.sub || user?.id;
    if (!requesterId || !user?.region) return res.status(401).json({ error: "Authentication required." });
    const parsed = billPaymentRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid payment request." });
    const { billId, patientId, paymentMethodId } = parsed.data;
    if (requesterId !== patientId) return res.status(403).json({ error: "Identity mismatch. Payment blocked." });
    const region = user.region;
    try {
        const config = getBillingSettings();
        const regionalDb = getRegionalClient(region);
        const { Item: bill } = await regionalDb.send(new GetCommand({
            TableName: requiredResourceName("TABLE_TRANSACTIONS"), Key: { billId }, ConsistentRead: true,
        }));
        if (!bill || bill.patientId !== patientId) return res.status(404).json({ error: "Bill not found." });
        if (bill.status === 'PAID') return res.status(409).json({ code: "BILL_ALREADY_PAID" });
        // A bill under refund review already had money captured; a later payment_failed event can make it look payable.
        if (!PAYABLE_BILL_STATUSES.includes(bill.status) || bill.reviewReason !== undefined) {
            return res.status(409).json({ code: "BILL_NOT_PAYABLE" });
        }
        const amount = Math.round(Number(bill.amount) * config.minorUnitScale);
        const currency = String(bill.currency || config.currency).toLowerCase();
        if (!Number.isSafeInteger(amount) || amount <= 0 || currency !== config.currency) {
            return res.status(409).json({ code: "BILL_AMOUNT_REQUIRES_REVIEW" });
        }
        if (bill.paymentAttemptId && !bill.paymentIntentId) {
            return res.status(409).json({ code: "PAYMENT_RECONCILIATION_REQUIRED" });
        }
        const stripeKey = await getSSMParameter(config.parameterPath, region, true);
        if (!stripeKey) throw new Error('Stripe unavailable');
        const stripe = createStripeClient(stripeKey);
        let intent: Stripe.PaymentIntent;
        if (bill.paymentIntentId) {
            intent = await stripe.paymentIntents.retrieve(bill.paymentIntentId);
        } else {
            const attempt = randomUUID();
            // Never release this reservation automatically: Stripe keys can expire after 24h.
            await regionalDb.send(new UpdateCommand({
                TableName: requiredResourceName("TABLE_TRANSACTIONS"), Key: { billId },
                UpdateExpression: 'SET paymentAttemptId = :attempt',
                ConditionExpression: 'attribute_not_exists(paymentAttemptId) AND attribute_not_exists(paymentIntentId) AND patientId = :patient AND amount = :amount AND #status = :status',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: { ':attempt': attempt, ':patient': patientId, ':amount': bill.amount, ':status': bill.status },
            }));
            intent = await stripe.paymentIntents.create({
                amount, currency, confirm: false,
                metadata: { billId, patientId, type: bill.type || 'PHARMACY', region },
                automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
            }, { idempotencyKey: attempt });
            // Persist before charging. If this write is uncertain, fail closed for reconciliation.
            await regionalDb.send(new UpdateCommand({
                TableName: requiredResourceName("TABLE_TRANSACTIONS"), Key: { billId },
                UpdateExpression: 'SET paymentIntentId = :intent',
                ConditionExpression: 'paymentAttemptId = :attempt AND attribute_not_exists(paymentIntentId)',
                ExpressionAttributeValues: { ':attempt': attempt, ':intent': intent.id },
            }));
        }
        if (intent.amount !== amount || intent.currency !== currency || intent.metadata.billId !== billId) {
            return res.status(409).json({ code: "PAYMENT_RECONCILIATION_REQUIRED" });
        }
        if (intent.status === 'requires_payment_method' || intent.status === 'requires_confirmation') {
            intent = await stripe.paymentIntents.confirm(intent.id, { payment_method: paymentMethodId });
        }
        // Audit failure cannot turn a known successful payment into an instruction to pay again.
        if (intent.status === 'succeeded') {
            try {
                await writeAuditLog(requesterId, patientId, "PAYMENT_SUBMITTED", "Existing bill payment confirmed", { region, ipAddress: req.ip });
            } catch { safeError('[BILLING] Payment audit delivery requires reconciliation'); }
        }
        return res.status(200).json({ success: intent.status === 'succeeded', status: intent.status });
    } catch (error: unknown) {
        if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
            return res.status(409).json({ code: "PAYMENT_RECONCILIATION_REQUIRED" });
        }
        safeError('[BILLING] Payment outcome requires reconciliation');
        return res.status(503).json({ code: "OUTCOME_UNKNOWN", error: "Payment outcome is unconfirmed. Check billing status before another payment." });
    }
};

export const getDoctorAnalytics = async (req: Request, res: Response) => {
    try {
        const region = extractRegion(req);
        const regionalDb = getRegionalClient(region);

        const { doctorId, period = "6m" } = req.query; 
        const authReq = req as AuthRequest;
        const requesterId = authReq.user?.sub || authReq.user?.id;

        if (!doctorId) return res.status(400).json({ error: "Missing Doctor ID" });

        // 🟢 SECURITY FIX (IDOR): Only the doctor can view their own revenue
        if (requesterId !== doctorId) {
            await writeAuditLog(requesterId || "SYSTEM", String(doctorId), "ILLEGAL_ANALYTICS_ACCESS", "Attempted to view other doctor's financials", { region, ipAddress: req.ip });
            return res.status(403).json({ error: "Unauthorized access to financial analytics." });
        }

        // 🟢 DYNAMIC FILTER LOGIC
        let keyCondition = "doctorId = :did";
        const expressionValues: any = { ":did": doctorId };

        if (period !== "all") {
            const now = new Date();
            let monthsToSubtract = 6;
            if (period === "3m") monthsToSubtract = 3;
            if (period === "1y") monthsToSubtract = 12;

            const cutoffDate = new Date();
            cutoffDate.setMonth(now.getMonth() - monthsToSubtract);
            
            keyCondition += " AND createdAt >= :cutoff";
            expressionValues[":cutoff"] = cutoffDate.toISOString();
        }

        // 🟢 THE 1MB PAGINATION BUG FIX (PROPERLY PLACED HERE)
        let allTxs: any[] =[];
        let exclusiveStartKey: any = undefined;

        do {
            const command = new QueryCommand({
                TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                IndexName: "DoctorIndex",
                KeyConditionExpression: keyCondition, 
                ExpressionAttributeValues: expressionValues,
                ExclusiveStartKey: exclusiveStartKey
            });

            const response = await regionalDb.send(command);
            allTxs = allTxs.concat(response.Items ||[]);
            exclusiveStartKey = response.LastEvaluatedKey;
        } while (exclusiveStartKey);

        const doctorSpecificTxs = allTxs.filter(t => isCollectedFee(t) || t.type === 'REFUND');
        const netRevenue = doctorSpecificTxs.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);

        const feesCount = doctorSpecificTxs.filter(t => t.type === 'BOOKING_FEE').length;
        const refundsCount = doctorSpecificTxs.filter(t => t.type === 'REFUND').length;
        const finalConsultationCount = Math.max(0, feesCount - refundsCount);

        const monthNames =["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const monthlyData: Record<string, number> = {};

        doctorSpecificTxs.forEach(t => {
            if (!t.createdAt) return;
            const month = monthNames[new Date(t.createdAt).getMonth()];
            monthlyData[month] = (monthlyData[month] || 0) + (Number(t.amount) || 0);
        });

        const chartData = Object.entries(monthlyData)
            .map(([month, revenue]) => ({ month, revenue: Math.max(0, revenue) }))
            .sort((a, b) => monthNames.indexOf(a.month) - monthNames.indexOf(b.month));

        // 🟢 HIPAA AUDIT LOG
        await writeAuditLog(String(doctorId), String(doctorId), "READ_ANALYTICS", "Doctor viewed financial analytics", { region, ipAddress: req.ip });

        res.status(200).json({
            totalRevenue: Math.max(0, netRevenue),
            consultationCount: finalConsultationCount,
            chartData: chartData.length > 0 ? chartData : [{ month: monthNames[new Date().getMonth()], revenue: 0 }],
            patientSatisfaction: "4.9"
        });

    } catch (error: any) {
        logger.error("[BILLING] Analytics query failed", { error: error.message });
        res.status(500).json({ error: "Analytics unavailable. Please try again." });
    }
};

/** A finite number for a FLOAT column, or undefined (the column is nullable) when the source value is not numeric. */
const analyticsNumber = (value: unknown): number | undefined => {
    const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
};

const eventTimestamp = (value: unknown): string => {
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
};

// GDPR: revenue analytics go to the caller's regional dataset through a free load job (owner plan M4).
/**
 * Load one revenue event. Best-effort by default (a failure is logged); with required: true the call waits until
 * BigQuery reports the load job done (bounded polls) and rethrows any failure, so a webhook that is the only source of
 * the row (refunds, T3-4) answers 5xx and Stripe redelivers it.
 */
export const pushRevenueToBigQuery = async (txData: any, region: string, options: { required?: boolean } = {}) => {
    try {
        const status = txData.status || "PAID";
        const amount = analyticsNumber(txData.amount);
        // Bill, status, amount and ledger type identify the event. The booking capture (type BOOKING_FEE) and the
        // payment webhook (no type) report the same payment, so both count as PAYMENT; disputes, their resolution and
        // refunds keep their own type, so a dispute won (status PAID again) is not mistaken for the original payment.
        const ledgerType = !txData.type || txData.type === 'BOOKING_FEE' ? 'PAYMENT' : String(txData.type);
        // eventRef separates repeated events with the same amount (e.g. two equal partial refunds, T3-4 review).
        const eventKey = JSON.stringify(['revenue', txData.billId, status, amount ?? null, ledgerType, ...(txData.eventRef ? [String(txData.eventRef)] : [])]);
        const result = await loadAnalyticsRow('analytics_revenue', {
            transaction_id: txData.billId,
            patient_id: txData.patientId ? createHash('sha256').update(txData.patientId + HIPAA_SALT).digest('hex') : 'UNKNOWN',
            doctor_id: txData.doctorId,
            amount,
            currency: getBillingSettings().currency.toUpperCase(),
            status,
            // A row loaded late (outbox, T3-4 review 3) keeps the time the event was recorded, not the load time.
            timestamp: eventTimestamp(txData.timestamp),
        }, region, { eventKey, waitForCompletion: options.required === true });
        logger.info("[BILLING] BigQuery revenue load", result);
    } catch (e: any) {
        logger.error("[BILLING] BigQuery revenue load failed", { error: e.message });
        if (options.required) throw e;
    }
};

export const pushAppointmentToBigQuery = async (aptData: any, region: string) => {
    try {
        const safePatientId = aptData.patientId === "ANONYMIZED_GDPR"
            ? "ANONYMIZED_GDPR"
            : createHash('sha256').update(aptData.patientId + HIPAA_SALT).digest('hex');
        const status = aptData.status || "CONFIRMED";
        const result = await loadAnalyticsRow('appointments_stream', {
            appointment_id: aptData.appointmentId,
            doctor_id: aptData.doctorId,
            patient_id: safePatientId,
            timestamp: new Date().toISOString(),
            specialization: aptData.specialization || "General",
            status,
            notes: aptData.reason || "N/A",
            cost: analyticsNumber(aptData.amountPaid),
        }, region, { eventKey: randomUUID() }); // status changes may repeat; no natural event id, so no dedupe (as before)
        logger.info("[BILLING] BigQuery appointment load", result);
    } catch (e: any) { logger.error("[BILLING] BigQuery appointment load failed", { error: e.message }); }
};
