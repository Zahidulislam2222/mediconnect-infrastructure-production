import { createStripeClient } from '../providers/stripe';
import { Request, Response } from 'express';
import Stripe from 'stripe';
import { getRegionalClient, getSSMParameter } from '../../../shared/aws-config';
import { TransactWriteCommand, DeleteCommand, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { createHash } from 'crypto';
import { pushRevenueToBigQuery, pushAppointmentToBigQuery } from './billing.controller';
import { writeAuditLog } from '../../../shared/audit';
import { safeLog, safeError } from '../../../shared/logger';
import { sendNotification } from '../../../shared/notifications';
import {
    PlanId,
    SubscriptionStatus,
    PLANS,
    subscriptionsTable,
} from '../../../shared/subscription';
import { TABLE_NAMES, requiredResourceName, setting, getWebhookSettings, STRIPE_HANDLER_API_VERSION } from '../../../shared/settings';
import { REFUND_NOTICES, REFUND_WEBHOOK_COPY, type RefundStatus } from '../content/cancellation';
import { MANUAL_REFUND_LEDGER_STATUS, refundBillId } from '../cancellation-policy';
import { notifyPatient, patientContactEmail } from '../patient-contact';
import { BOOKING_PAYMENT_PROCESSING, PAYABLE_BILL_STATUSES, isCollectedFee } from '../../../shared/billing-status';
import { returnUnbookedPayment } from '../unbooked-payment';
import { failedSince, noteNewerTotal, recordFailedRefund, refundFailureCount, sameRefundFailures } from '../refund-failure';
import { DISPENSED_STATUSES, DISPENSE_EVIDENCE, lastHandover, observedPrescriptionCondition } from '../../../shared/prescription-handover';
import { findPrescriptionBills } from '../../../shared/prescription-ledger';

import { claimEvent, completeEvent, releaseEvent, eventClaimCondition, type EventClaim } from '../webhook-event';
import { resolveAuthRegion } from '../../../shared/region-context';
import { ANALYTICS_KEY_EXHAUSTED } from '../../../shared/analytics-sink';
import { routeWebhookEvent, type WebhookRouting } from '../webhook-routing';
import { planForPrice } from '../subscription-prices';
import { subscriptionCycleLine } from '../subscription-invoice';

const TABLE_PRESCRIPTIONS = setting("TABLE_PRESCRIPTIONS");
const TABLE_APPOINTMENTS = setting("TABLE_APPOINTMENTS");
const TABLE_INVENTORY = TABLE_NAMES.inventory;

export const handleStripeWebhook = async (req: Request, res: Response) => {
    let event: Stripe.Event;

    // Each regional service has its own Stripe endpoint and signing secret (T8-35). Stripe sends every event of the
    // account to every endpoint, so verify with this service's own secret, never one chosen by unverified payload
    // data, and leave events of the other jurisdiction (or of other apps on a shared account) to their own receiver.
    const ownRegion = setting('AWS_REGION');
    let ownJurisdiction: string;
    try {
        ownJurisdiction = resolveAuthRegion(ownRegion);
    } catch {
        safeError('[WEBHOOK] Service region is not a supported jurisdiction; delivery must retry');
        return res.status(503).json({ received: false });
    }
    let stripe: Stripe;
    let webhookSecret: string;
    try {
        const config = getWebhookSettings();
        const stripeKey = await getSSMParameter(config.parameterPath, ownRegion, true);
        const secret = await getSSMParameter(config.webhookParameterPath, ownRegion, true);
        if (!stripeKey || !secret) throw new Error('Webhook provider configuration unavailable');
        stripe = createStripeClient(stripeKey);
        webhookSecret = secret;
    } catch {
        safeError('[WEBHOOK] Provider configuration unavailable; delivery must retry');
        return res.status(503).json({ received: false });
    }
    try {
        const sig = req.headers['stripe-signature'];
        if (!sig) return res.status(400).send('Missing Stripe Signature');
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch {
        return res.status(400).send('Invalid Stripe Signature');
    }
    // T8-37: an event rendered in another API version has other object shapes, which routing and the handlers would
    // misread (an invoice routed as NOT_MEDICONNECT would be acknowledged and lost). Every event delivered to this
    // endpoint carries the endpoint's version, so refuse any other or a missing one before reading the object;
    // Stripe retries and the alert says to fix the endpoint version.
    if (event.api_version !== STRIPE_HANDLER_API_VERSION) {
        safeError(`[WEBHOOK] ${event.id} uses Stripe API ${event.api_version ?? 'none'}, handlers expect ${STRIPE_HANDLER_API_VERSION}; fix the endpoint version`);
        return res.status(503).json({ received: false });
    }
    // Only after verification: decide whether this event is MediConnect's and this region's (webhook-routing.ts).
    let routing: WebhookRouting;
    try {
        routing = await routeWebhookEvent(event.type, event.data.object as any, ownRegion, {
            paymentIntent: async id => stripe.paymentIntents.retrieve(id),
            invoiceSubscriptionMetadata: async id => (await stripe.invoices.retrieve(id)).subscription_details?.metadata ?? undefined,
        });
    } catch (err: unknown) {
        const kind = (err as { type?: string; name?: string })?.type ?? (err as Error)?.name ?? 'unknown';
        safeError(`[WEBHOOK] Ownership lookup failed for ${event.id} (${kind}); delivery must retry`);
        return res.status(503).json({ received: false });
    }
    if (routing.kind === 'ignore') {
        // Acknowledged so Stripe does not retry: the other regional endpoint, or no MediConnect receiver, owns it.
        const note = `[WEBHOOK] ${event.id} (${event.type}) not processed in ${ownJurisdiction}: ${routing.reason}`;
        if (routing.reason === 'UNTAGGED_MEDICONNECT') safeError(`${note}; manual reconciliation required`);
        else safeLog(note);
        return res.json({ received: true, ignored: routing.reason });
    }
    const region = routing.region;
    const regionalDb = getRegionalClient(region);
    let claim: EventClaim;
    try {
        claim = await claimEvent(regionalDb, event.id, event.type, region);
    } catch (err: unknown) {
        safeError('[WEBHOOK] Claim store unavailable; delivery must retry', { errorName: (err as Error)?.name || 'unknown', eventType: event.type });
        return res.status(503).json({ received: false });
    }
    if (claim.state === 'completed') return res.json({ received: true, deduplicated: true });
    if (claim.state === 'busy') return res.status(503).json({ received: false });
    try {
        if (event.type === 'payment_intent.succeeded') {
            const paymentIntent = event.data.object as Stripe.PaymentIntent;
            safeLog(`Payment Captured: ${paymentIntent.id} in region ${region}`);
            await handlePaymentSuccess(paymentIntent, regionalDb, region, stripe);
        } else if (event.type === 'payment_intent.canceled') {
            await handlePaymentCanceled(event.data.object as Stripe.PaymentIntent, regionalDb);
        } else if (event.type === 'payment_intent.payment_failed') {
            await handlePaymentFailure(event.data.object as Stripe.PaymentIntent, regionalDb, region);
        } else if (event.type === 'charge.refunded') {
            const charge = event.data.object as Stripe.Charge;
            await handleChargeRefunded(charge, regionalDb, region, event.created);
        } else if (['refund.updated', 'charge.refund.updated'].includes(event.type as string)) {
            await handleRefundUpdated(event.data.object as Stripe.Refund, regionalDb, region,
                async intentId => (await stripe.paymentIntents.retrieve(intentId)).metadata ?? undefined, event.created);
        } else if ((event.type as string) === 'refund.failed') {
            // The pinned SDK types predate refund.failed (added to Event.type in API 2024-10-28.acacia).
            await handleRefundFailed((event as Stripe.Event).data.object as Stripe.Refund, regionalDb, region,
                async intentId => (await stripe.paymentIntents.retrieve(intentId)).metadata ?? undefined, event.created);
        } else if (event.type === 'charge.dispute.created') {
            const dispute = event.data.object as Stripe.Dispute;
            await handleDisputeCreated(dispute, regionalDb, region);
        } else if (event.type === 'charge.dispute.closed') {
            const dispute = event.data.object as Stripe.Dispute;
            await handleDisputeClosed(dispute, regionalDb, region);
        }
        // ─── SUBSCRIPTION WEBHOOK EVENTS ──────────────────────────────────────
        else if (event.type === 'customer.subscription.created') {
            await handleSubscriptionCreated(event.data.object as Stripe.Subscription, regionalDb, region, { eventId: event.id, token: claim.token, created: event.created });
        } else if (event.type === 'customer.subscription.updated') {
            await handleSubscriptionUpdated(event.data.object as Stripe.Subscription, regionalDb, region, { eventId: event.id, token: claim.token, created: event.created });
        } else if (event.type === 'customer.subscription.deleted') {
            await handleSubscriptionDeleted(event.data.object as Stripe.Subscription, regionalDb, region, { eventId: event.id, token: claim.token, created: event.created });
        } else if (event.type === 'invoice.paid') {
            const invoice = event.data.object as Stripe.Invoice;
            if (invoice.subscription) {
                await handleSubscriptionInvoicePaid(invoice, regionalDb, region, { eventId: event.id, token: claim.token, created: event.created });
            }
        } else if (event.type === 'invoice.payment_failed') {
            const invoice = event.data.object as Stripe.Invoice;
            if (invoice.subscription) {
                await handleSubscriptionInvoiceFailed(invoice, regionalDb, region, { eventId: event.id, token: claim.token, created: event.created });
            }
        }

        await completeEvent(regionalDb, event.id, claim.token);
        return res.json({ received: true });
    } catch (err: unknown) {
        await releaseEvent(regionalDb, event.id, claim.token)
            .catch((releaseError: unknown) => safeError('[WEBHOOK] Claim release failed; lease recovery required',
                { errorName: (releaseError as Error)?.name || 'unknown', eventType: event.type }));
        // Error name only (for example AccessDeniedException): messages can carry identifiers.
        safeError('[WEBHOOK] Durable processing failed; delivery must retry', { errorName: (err as Error)?.name || 'unknown', eventType: event.type });
        return res.status(503).json({ received: false });
    }
};

// ─── FIX #3: Payment Failure Handler ────────────────────────────────────────
async function handlePaymentFailure(paymentIntent: Stripe.PaymentIntent, regionalDb: any, region: string) {
    const { billId, referenceId, type, patientId } = paymentIntent.metadata || {};
    const failureMessage = paymentIntent.last_payment_error?.message || 'Unknown error';
    const now = new Date().toISOString();

    safeLog(`Payment Failed: ${paymentIntent.id} — ${failureMessage}`);

    // 1. Atomic update: transaction + appointment in single TransactWrite
    if (billId) {
        // Only a bill /billing/pay may still charge can fail: a late or stale event never reopens a paid, refunded,
        // disputed or under-review bill, and never creates a ledger row for an unknown billId.
        const payable = Object.fromEntries(PAYABLE_BILL_STATUSES.map((status, i) => [`:payable${i}`, status]));
        const transactItems: any[] = [
            {
                Update: {
                    TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                    Key: { billId },
                    UpdateExpression: "SET #s = :s, failureReason = :fr, failedAt = :now, paymentIntentId = :pid",
                    ConditionExpression: `#s IN (${Object.keys(payable).join(', ')}) AND attribute_not_exists(reviewReason)`,
                    ExpressionAttributeNames: { "#s": "status" },
                    ExpressionAttributeValues: {
                        ":s": "FAILED",
                        ":fr": failureMessage,
                        ":now": now,
                        ":pid": paymentIntent.id,
                        ...payable
                    }
                }
            }
        ];

        // Include appointment update in the same atomic transaction
        if (type === 'BOOKING_FEE' && referenceId) {
            transactItems.push({
                Update: {
                    TableName: TABLE_APPOINTMENTS,
                    Key: { appointmentId: referenceId },
                    UpdateExpression: "SET paymentStatus = :ps, #s = :s, lastUpdated = :now",
                    ExpressionAttributeNames: { "#s": "status" },
                    ExpressionAttributeValues: {
                        ":ps": "failed",
                        ":s": "PAYMENT_FAILED",
                        ":now": now
                    }
                }
            });
        }

        try {
            await regionalDb.send(new TransactWriteCommand({ TransactItems: transactItems }));
            safeLog(`Transaction ${billId} marked as FAILED${referenceId ? `, appointment ${referenceId} marked as PAYMENT_FAILED` : ''}`);
        } catch (err: any) {
            if (err?.name === 'TransactionCanceledException' && err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
                safeLog(`[WEBHOOK] payment_failed ${paymentIntent.id} ignored: bill ${billId} is missing or no longer payable`);
                try {
                    await writeAuditLog(patientId || "SYSTEM", patientId || "UNKNOWN", "PAYMENT_FAILED",
                        `Payment failure for ${type || 'unknown'} ignored: bill is missing or no longer payable`,
                        { region, paymentIntentId: paymentIntent.id, billId, appointmentId: referenceId || undefined, failureReason: failureMessage });
                } catch (auditErr: unknown) {
                    safeError(`Audit log failed for ignored payment failure: ${auditErr instanceof Error ? auditErr.message : String(auditErr)}`);
                }
                return;
            }
            // Not recorded (throttled, or a conflict on either item): telling the patient or recording FAILED revenue now
            // would describe a ledger change that did not happen, so the caller asks Stripe to retry.
            const reasons = err?.CancellationReasons?.map((r: { Code?: string }) => r.Code ?? 'None').join(',');
            safeError(`Atomic payment failure update failed: ${err.message}${reasons ? ` (${reasons})` : ''}`);
            throw err;
        }
    } else if (type === 'BOOKING_FEE' && referenceId) {
        // No billId but has appointment — update appointment alone
        try {
            await regionalDb.send(new UpdateCommand({
                TableName: TABLE_APPOINTMENTS,
                Key: { appointmentId: referenceId },
                UpdateExpression: "SET paymentStatus = :ps, #s = :s, lastUpdated = :now",
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: {
                    ":ps": "failed",
                    ":s": "PAYMENT_FAILED",
                    ":now": now
                }
            }));
        } catch (err: any) {
            safeError(`Failed to update appointment ${referenceId} to PAYMENT_FAILED: ${err.message}`);
        }
    }

    // 3. Audit log
    try {
        await writeAuditLog(
            patientId || "SYSTEM",
            patientId || "UNKNOWN",
            "PAYMENT_FAILED",
            `Payment failed for ${type || 'unknown'}: ${failureMessage}`,
            {
                region,
                paymentIntentId: paymentIntent.id,
                billId: billId || undefined,
                appointmentId: referenceId || undefined,
                failureReason: failureMessage
            }
        );
    } catch (err: any) {
        safeError(`Audit log failed for payment failure: ${err.message}`);
    }

    // Push payment failure to BigQuery revenue analytics
    if (billId) {
        try {
            pushRevenueToBigQuery({
                billId,
                patientId: patientId || 'UNKNOWN',
                doctorId: paymentIntent.metadata?.doctorId || "UNKNOWN",
                amount: (paymentIntent.amount || 0) / 100,
                status: "FAILED"
            }, region).catch(e => safeError("BigQuery revenue failure sync failed"));
        } catch { safeError("REVENUE_SYNC_FAILED"); }
    }

    // Push appointment status to BigQuery (tracks PAYMENT_FAILED status from webhook)
    if (referenceId) {
        pushAppointmentToBigQuery({
            appointmentId: referenceId,
            doctorId: paymentIntent.metadata?.doctorId || "UNKNOWN",
            patientId: patientId || "UNKNOWN",
            status: "PAYMENT_FAILED",
            specialization: paymentIntent.metadata?.specialization || "General"
        }, region).catch(e => safeError("BigQuery appointment sync failed on payment failure"));
    }

    // 4. Payment failure notice to the patient's profile email; never throws.
    if (patientId) {
        await notifyPatient(regionalDb, patientId, region, `Payment failure notice for bill ${billId}`, {
            subject: 'Payment Failed',
            message: `Your payment for ${type || 'a service'} could not be processed: ${failureMessage}. Please update your payment method or try again.`,
            type: 'PAYMENT_FAILED',
            metadata: { billId: billId || '', appointmentId: referenceId || '' }
        });
    }
}

/** A booking hold that ended without taking money (it expired, or its release was not recorded): the open row goes. */
async function handlePaymentCanceled(paymentIntent: Stripe.PaymentIntent, regionalDb: any) {
    const { billId } = paymentIntent.metadata || {};
    if (!billId) return;
    try {
        await regionalDb.send(new DeleteCommand({
            TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId },
            ConditionExpression: '#s = :processing AND paymentIntentId = :pid', ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':processing': BOOKING_PAYMENT_PROCESSING, ':pid': paymentIntent.id },
        }));
    } catch (error) {
        if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
    }
}

async function handlePaymentSuccess(paymentIntent: Stripe.PaymentIntent, regionalDb: any, region: string, stripe: Stripe) {
    const { billId, referenceId, type, pharmacyId } = paymentIntent.metadata || {};

    if (!billId) {
        safeLog("Skipping Webhook: Missing 'billId' in metadata.");
        return;
    }

    // The ledger row decides what this payment is for, so an unreadable row fails the delivery and Stripe retries it.
    const existingTxItem: any = (await regionalDb.send(new GetCommand({
        TableName: requiredResourceName("TABLE_TRANSACTIONS"),
        Key: { billId },
        ConsistentRead: true
    }))).Item;

    if (existingTxItem && existingTxItem.status === 'PAID') {
        if (existingTxItem.pharmacyStockStatus === 'PENDING') {
            await decrementPharmacyStock(regionalDb, billId, paymentIntent.id, existingTxItem);
        }
        safeLog(`Idempotency Check: Transaction ${billId} is already PAID. Skipping.`);
        return; // STOP EXECUTION HERE
    }

    if (existingTxItem?.status === BOOKING_PAYMENT_PROCESSING && await returnUnbookedPayment(stripe.refunds, regionalDb, existingTxItem, paymentIntent.id)) return;

    const timestamp = new Date().toISOString();
    const transactItems: any[] = [];

    // ACTION A: Update the Ledger
    transactItems.push({
        Update: {
            TableName: requiredResourceName("TABLE_TRANSACTIONS"),
            Key: { billId },
            UpdateExpression: "SET #s = :s, paymentIntentId = :pid, paidAt = :now",
            ExpressionAttributeNames: { "#s": "status" },
            ConditionExpression: `${PAYABLE_BILL_CONDITION} AND attribute_not_exists(reviewReason)`,
            ExpressionAttributeValues: { ":s": "PAID", ":pid": paymentIntent.id, ":now": timestamp, ...PAYABLE_BILL_VALUES }
        }
    });

    // ACTION B: Sync Source
    // The ledger row is authoritative: /billing/pay intents carry only billId, patientId, type and region, and
    // refill bills written before typed refills have no type (/billing/pay then reports PHARMACY).
    const paymentType = existingTxItem?.type ?? type;
    const prescriptionId = paymentType === 'PHARMACY' ? (existingTxItem?.referenceId ?? referenceId) : undefined;
    if (paymentType === 'PHARMACY' && !existingTxItem) {
        // /billing/pay only charges existing bills, so the row was removed after charging (erasure anonymises ledger rows
        // but does not delete them). Record the captured money for reconciliation rather than failing until Stripe gives
        // up; nothing is released to pickup. The payment intent identifies the payer, so no patient identifier is copied
        // from metadata onto a row that erasure may already have processed.
        try {
            await regionalDb.send(new PutCommand({
                TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                Item: {
                    billId, type: 'PHARMACY', status: 'PAID', reviewReason: 'LEDGER_ROW_MISSING', paymentIntentId: paymentIntent.id,
                    amountMinor: paymentIntent.amount, currency: paymentIntent.currency, paidAt: timestamp
                },
                ConditionExpression: "attribute_not_exists(billId)"
            }));
        } catch (recordErr) {
            if ((recordErr as { name?: string })?.name !== 'ConditionalCheckFailedException') throw recordErr;
            // Done only if the row that won records this same payment (a concurrent delivery of it); anything else
            // stays unacknowledged so Stripe retries and the mismatch is investigated.
            const recorded = await regionalDb.send(new GetCommand({ TableName: requiredResourceName("TABLE_TRANSACTIONS"), Key: { billId }, ConsistentRead: true }));
            if (recorded.Item?.paymentIntentId !== paymentIntent.id) throw recordErr;
        }
        safeError(`[WEBHOOK] Payment ${billId} has no ledger row; recorded for reconciliation`);
        return;
    }
    if (prescriptionId) {
        // Each bill is paid once, and only from a payable status: never over a PAID or REFUNDED row. CANCELLED is
        // payable because money captured during a cancellation must still be recorded. The fill must still await
        // collection: ISSUED (first fill) or PENDING (refill, which may still carry the previous fill's PAID flag).
        transactItems[0].Update.ConditionExpression = PAYABLE_BILL_CONDITION;
        Object.assign(transactItems[0].Update.ExpressionAttributeValues, PAYABLE_BILL_VALUES);
        const stockRx = (await regionalDb.send(new GetCommand({
            TableName: TABLE_PRESCRIPTIONS, Key: { prescriptionId }, ConsistentRead: true,
        }))).Item;
        const stockDrugId = typeof stockRx?.medication === 'string' ? stockRx.medication : '';
        const stockPharmacyId = stockRx?.pharmacyId || pharmacyId || setting('DEFAULT_PHARMACY_ID');
        Object.assign(transactItems[0].Update.ExpressionAttributeValues, {
            ':stockStatus': 'PENDING', ':stockDrug': stockDrugId, ':stockPharmacy': stockPharmacyId,
        });
        transactItems[0].Update.UpdateExpression += ', pharmacyStockStatus = :stockStatus, pharmacyStockDrugId = :stockDrug, pharmacyStockPharmacyId = :stockPharmacy';
        transactItems.push({
            Update: {
                TableName: TABLE_PRESCRIPTIONS,
                Key: { prescriptionId },
                UpdateExpression: "SET paymentStatus = :ps, #s = :rs, updatedAt = :now",
                ConditionExpression: "#s IN (:issued, :pending)",
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: { ":ps": "PAID", ":rs": "READY_FOR_PICKUP", ":now": timestamp, ":issued": "ISSUED", ":pending": "PENDING" }
            }
        });
    } else if (paymentType === 'BOOKING_FEE' && (existingTxItem?.referenceId ?? referenceId)) {
        transactItems.push({
            Update: {
                TableName: TABLE_APPOINTMENTS,
                Key: { appointmentId: existingTxItem?.referenceId ?? referenceId },
                UpdateExpression: "SET paymentStatus = :ps, #s = :confirmed",
                ConditionExpression: "#s IN (:pending, :failed)",
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: { ":ps": "paid", ":confirmed": "CONFIRMED", ":pending": "PENDING_PAYMENT", ":failed": "PAYMENT_FAILED" }
            }
        });
    }

    if (prescriptionId) {
        let settledDebt = false;
        try {
            await regionalDb.send(new TransactWriteCommand({ TransactItems: transactItems }));
        } catch (error) {
            const [ledger, prescription] = cancellationCodes(error);
            if (ledger === 'ConditionalCheckFailed') {
                safeLog(`Idempotency Check: Transaction ${billId} is no longer payable (paid or refunded). Skipping.`);
                return;
            }
            if (ledger !== 'None' || prescription !== 'ConditionalCheckFailed') throw error;
            settledDebt = await settleCollectedFillDebt(regionalDb, billId, existingTxItem, prescriptionId, paymentIntent.id, timestamp);
            if (!settledDebt) {
                // Money was captured for a fill that can no longer be collected: record it and flag it for refund review.
                const flagged = await regionalDb.send(new UpdateCommand({
                    TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                    Key: { billId },
                    UpdateExpression: "SET #s = :s, paymentIntentId = :pid, paidAt = :now, reviewReason = :reason",
                    ConditionExpression: PAYABLE_BILL_CONDITION,
                    ExpressionAttributeNames: { "#s": "status" },
                    ExpressionAttributeValues: { ":s": "PAID", ":pid": paymentIntent.id, ":now": timestamp, ":reason": "PRESCRIPTION_NOT_PAYABLE", ...PAYABLE_BILL_VALUES }
                })).then(() => true, (ledgerError: unknown) => {
                    if ((ledgerError as { name?: string })?.name !== 'ConditionalCheckFailedException') throw ledgerError;
                    return false;
                });
                if (flagged) safeError(`[WEBHOOK] Payment ${billId} received for a prescription that is not awaiting payment; refund review required`);
                else safeLog(`Idempotency Check: Transaction ${billId} is no longer payable (paid or refunded). Skipping.`);
                return;
            }
            // A settled debt is a real payment, recorded below like any other; nothing is dispensed for it.
            safeLog(`[WEBHOOK] Payment ${billId} settled the unpaid bill of an already-collected fill`);
        }
        if (!settledDebt) {
            const recorded = (await regionalDb.send(new GetCommand({
                TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId }, ConsistentRead: true,
            }))).Item;
            if (!recorded) throw new Error('Recorded pharmacy payment unavailable');
            await decrementPharmacyStock(regionalDb, billId, paymentIntent.id, recorded);
        }
    }

    try {
        // Record other payment types atomically; infrastructure failures request delivery retries.
        if (!prescriptionId) {
            try {
                await regionalDb.send(new TransactWriteCommand({ TransactItems: transactItems }));
            } catch (error) {
                const codes = cancellationCodes(error);
                if (codes[0] === 'None' && codes[1] === 'ConditionalCheckFailed' && paymentType === 'BOOKING_FEE') {
                    // Cancellation can win after capture. Keep the clinical lifecycle closed while recording the
                    // actual money and handing the refund decision to reconciliation. The payable condition fences
                    // a concurrent successful settlement or refund; database failures remain retryable.
                    try {
                        await regionalDb.send(new UpdateCommand({
                            TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId },
                            UpdateExpression: 'SET #s = :s, paymentIntentId = :pid, paidAt = :now, reviewReason = :reason',
                            ConditionExpression: PAYABLE_BILL_CONDITION,
                            ExpressionAttributeNames: { '#s': 'status' },
                            ExpressionAttributeValues: { ':s': 'PAID', ':pid': paymentIntent.id, ':now': timestamp,
                                ':reason': 'APPOINTMENT_NOT_PAYABLE', ...PAYABLE_BILL_VALUES },
                        }));
                        safeError(`[WEBHOOK] Payment ${billId} received for a visit that is not awaiting payment; refund review required`);
                    } catch (reviewError: unknown) {
                        if ((reviewError as { name?: string })?.name !== 'ConditionalCheckFailedException') throw reviewError;
                    }
                    return;
                }
                if (codes[0] === 'ConditionalCheckFailed' && codes.every(code => ['None', 'ConditionalCheckFailed'].includes(code))) {
                    safeLog('[WEBHOOK] Settlement refused for a terminal or changed ledger');
                    return;
                }
                throw error;
            }
        }
        safeLog(`DATABASE SYNCED: Transaction ${billId} + ${type} Record`);

        // Push revenue to BigQuery (patientId hashed internally by pushRevenueToBigQuery)
        const existingTxData = existingTxItem;
        if (existingTxData && existingTxData.patientId) {
            pushRevenueToBigQuery({
                billId,
                patientId: existingTxData.patientId,
                doctorId: existingTxData.doctorId || "UNKNOWN",
                amount: existingTxData.amount
            }, region).catch(e => safeError("BigQuery sync failed"));
        }

        // Push appointment status to BigQuery (tracks CONFIRMED status from webhook)
        if (type === 'BOOKING_FEE' && referenceId) {
            pushAppointmentToBigQuery({
                appointmentId: referenceId,
                doctorId: existingTxItem?.doctorId || "UNKNOWN",
                patientId: existingTxItem?.patientId || "UNKNOWN",
                status: "CONFIRMED",
                specialization: existingTxItem?.specialization || "General"
            }, region).catch(e => safeError("BigQuery appointment sync failed on payment success"));
        }

        // FIX #9: Audit log for successful payment
        try {
            const txPatientId = existingTxItem?.patientId || paymentIntent.metadata?.patientId || "UNKNOWN";
            await writeAuditLog(
                txPatientId,
                txPatientId,
                "PAYMENT_SUCCESS",
                `Payment succeeded for ${type || 'unknown'}: transaction ${billId}`,
                {
                    region,
                    transactionId: billId,
                    amount: existingTxItem?.amount || (paymentIntent.amount / 100),
                    appointmentId: referenceId || undefined,
                    paymentIntentId: paymentIntent.id
                }
            );
        } catch (auditErr: any) {
            safeError(`Audit log failed for payment success: ${auditErr.message}`);
        }

        // Payment success notice to the patient's profile email; the bill's own patient comes first. Never throws.
        await notifyPatient(regionalDb, existingTxItem?.patientId || paymentIntent.metadata?.patientId, region,
            `Payment success notice for bill ${billId}`, {
                subject: 'Payment Successful',
                message: `Your payment of $${existingTxItem?.amount || (paymentIntent.amount / 100)} for ${type || 'a service'} has been successfully processed. Transaction ID: ${billId}.`,
                type: 'PAYMENT_SUCCESS',
                metadata: { billId, appointmentId: referenceId || '' }
            });
    } catch (error) {
        safeError("CRITICAL DB ERROR: Webhook failed to write to Regional DynamoDB");
        throw error;
    }
}

// Ledger statuses a payment may settle: every status /billing/pay charges, CANCELLED (see above) and a booking payment
// whose own answer was lost.
const SETTLEABLE_BILL_STATUSES: readonly string[] = [...PAYABLE_BILL_STATUSES, 'CANCELLED', BOOKING_PAYMENT_PROCESSING];
const PAYABLE_BILL_VALUES = Object.fromEntries(SETTLEABLE_BILL_STATUSES.map((status, i) => [`:payable${i}`, status]));
const PAYABLE_BILL_CONDITION = `#s IN (${Object.keys(PAYABLE_BILL_VALUES).join(', ')})`;

/**
 * The retired pharmacy service issued pickup codes without checking payment, so a collected fill can still carry its
 * unpaid bill. That debt is the prescription's ONLY bill created at or before its last hand-over that is payable or
 * already under refund review; paying it marks the bill PAID and leaves the prescription alone. Two such bills cannot
 * be told apart from a double bill, so they, like any other payment or a bill or prescription that changed after it
 * was read, return false and the caller keeps flagging the payment for refund review.
 */
async function settleCollectedFillDebt(regionalDb: ReturnType<typeof getRegionalClient>, billId: string,
    bill: Record<string, unknown> | undefined, prescriptionId: string, paymentIntentId: string, timestamp: string): Promise<boolean> {
    const createdAt = bill?.createdAt;
    if (typeof createdAt !== 'string') return false;
    const rx = (await regionalDb.send(new GetCommand({ TableName: TABLE_PRESCRIPTIONS, Key: { prescriptionId }, ConsistentRead: true }))).Item;
    const handover = rx && lastHandover(rx);
    if (!rx || !DISPENSED_STATUSES.includes(rx.status) || handover === undefined || createdAt > handover) return false;
    // Both records were read consistently; the patient index is not, and may still list a bill that has since changed.
    if (typeof rx.patientId !== 'string' || bill?.patientId !== rx.patientId) return false;
    // A bill already flagged for review is PAID but still one of the bills this payment could be doubling.
    const debts = (await findPrescriptionBills(regionalDb, requiredResourceName("TABLE_TRANSACTIONS"), rx.patientId, prescriptionId))
        .filter(row => (SETTLEABLE_BILL_STATUSES.includes(row.status) || row.reviewReason !== undefined)
            && !(typeof row.createdAt === 'string' && row.createdAt > handover));
    if (debts.length !== 1 || debts[0].billId !== billId) return false;
    const pinned = observedPrescriptionCondition(rx, ['status', ...DISPENSE_EVIDENCE]);
    try {
        await regionalDb.send(new TransactWriteCommand({ TransactItems: [
            { Update: {
                TableName: requiredResourceName("TABLE_TRANSACTIONS"), Key: { billId },
                UpdateExpression: "SET #s = :s, paymentIntentId = :pid, paidAt = :now",
                // A bill already under refund review stays a refund case even if a later event made it look payable again.
                ConditionExpression: `${PAYABLE_BILL_CONDITION} AND attribute_not_exists(reviewReason)`,
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: { ":s": "PAID", ":pid": paymentIntentId, ":now": timestamp, ...PAYABLE_BILL_VALUES },
            } },
            { ConditionCheck: {
                TableName: TABLE_PRESCRIPTIONS, Key: { prescriptionId },
                ConditionExpression: pinned.expression,
                ExpressionAttributeNames: pinned.names,
                ExpressionAttributeValues: pinned.values,
            } },
        ] }));
        return true;
    } catch (error) {
        if (cancellationCodes(error).includes('ConditionalCheckFailed')) return false;
        throw error;
    }
}

/** DynamoDB lists one cancellation reason per transaction item, in request order. */
function cancellationCodes(error: unknown): string[] {
    const { name, CancellationReasons } = (error ?? {}) as { name?: string; CancellationReasons?: { Code?: string }[] };
    return name === 'TransactionCanceledException' && Array.isArray(CancellationReasons)
        ? CancellationReasons.map(reason => reason?.Code ?? 'None')
        : [];
}

/** A bill's durable stock marker makes both a lost settlement reply and a lost stock reply recoverable. */
async function decrementPharmacyStock(regionalDb: ReturnType<typeof getRegionalClient>, billId: string,
    paymentIntentId: string, bill: Record<string, unknown>) {
    if (bill.pharmacyStockStatus !== 'PENDING') return;
    const marker = (state: string) => ({
        TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId },
        UpdateExpression: 'SET pharmacyStockStatus = :stock',
        ConditionExpression: '#s = :paid AND paymentIntentId = :pid AND pharmacyStockStatus = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':paid': 'PAID', ':pid': paymentIntentId, ':pending': 'PENDING', ':stock': state },
    });
    let needsReview = !bill.pharmacyStockDrugId || !bill.pharmacyStockPharmacyId;
    if (!needsReview) {
        try {
            await regionalDb.send(new TransactWriteCommand({ TransactItems: [
                { Update: marker('APPLIED') },
                { Update: {
                    TableName: TABLE_INVENTORY,
                    Key: { pharmacyId: String(bill.pharmacyStockPharmacyId), drugId: String(bill.pharmacyStockDrugId) },
                    UpdateExpression: 'SET stock = stock - :one', ConditionExpression: 'stock > :zero',
                    ExpressionAttributeValues: { ':one': 1, ':zero': 0 },
                } },
            ] }));
            return;
        } catch (error) {
            const codes = cancellationCodes(error);
            if (codes[0] === 'ConditionalCheckFailed') return;
            if (codes[0] !== 'None' || codes[1] !== 'ConditionalCheckFailed') throw error;
            needsReview = true;
        }
    }
    if (needsReview) {
        try { await regionalDb.send(new UpdateCommand(marker('REVIEW'))); }
        catch (error) {
            if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error;
        }
        safeError('[WEBHOOK] Captured pharmacy payment requires inventory reconciliation');
    }
}

// Review 3: the pending row holds no patient identifier (the bill's own patientId is read at load time, so an erasure
// that anonymises the bill also covers a row still pending) and keeps the time the refund was recorded.
interface PendingRefundAnalytics { ref: string; amountMinor: number; status: string; doctorId: string; occurredAt: string }


/**
 * Load a refund analytics row recorded on the bill (refundAnalyticsPending) and clear it. The load is required (waits
 * for the job, throws on failure: the delivery is retried) and keyed by bill and ref, so loading it twice adds one row.
 * The clear is conditioned on the same ref, so it never removes a newer pending row. A key the sink has given up on
 * (review 3 #2) is moved to refundAnalyticsFailed and logged for reconciliation (T8-72) instead of blocking every
 * later refund of the bill.
 */
async function flushRefundAnalytics(regionalDb: any, billId: string, pending: PendingRefundAnalytics, bill: Record<string, any> | undefined, region: string) {
    let exhausted = false;
    try {
        await pushRevenueToBigQuery({
            billId, patientId: bill?.patientId || 'UNKNOWN', doctorId: pending.doctorId || bill?.doctorId || 'UNKNOWN',
            amount: -pending.amountMinor / 100, status: pending.status, type: 'REFUND', eventRef: pending.ref,
            timestamp: pending.occurredAt,
        }, region, { required: true });
    } catch (err: any) {
        if (err?.message !== ANALYTICS_KEY_EXHAUSTED) throw err;
        exhausted = true;
        safeError(`[WEBHOOK] REFUND_ANALYTICS_RECONCILIATION_REQUIRED: refund analytics for bill ${billId} (${pending.ref}) could not be loaded`);
    }
    try {
        await regionalDb.send(new UpdateCommand({
            TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId },
            UpdateExpression: exhausted
                ? 'SET refundAnalyticsFailed = list_append(if_not_exists(refundAnalyticsFailed, :empty), :failed) REMOVE refundAnalyticsPending'
                : 'REMOVE refundAnalyticsPending',
            ConditionExpression: 'refundAnalyticsPending.#ref = :ref',
            ExpressionAttributeNames: { '#ref': 'ref' },
            ExpressionAttributeValues: { ':ref': pending.ref, ...(exhausted ? { ':empty': [], ':failed': [pending] } : {}) },
        }));
    } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
    }
}

async function handleChargeRefunded(charge: Stripe.Charge, regionalDb: any, region: string, eventCreated?: number) {
    // Releasing a hold is reported as a refund of a charge that was never captured: no money moved, nothing to record.
    if (charge.captured === false) return;
    const billId = charge.metadata?.billId;
    const patientId = charge.metadata?.patientId;

    safeLog(`Charge Refunded: ${charge.id}, billId: ${billId || 'unknown'}`);

    // Atomic update: transaction + appointment refund status
    const ledger = billId ? (await regionalDb.send(new GetCommand({
        TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId }, ConsistentRead: true,
    }))).Item : undefined;
    if (billId && !ledger) throw new Error('Refund ledger row unavailable; reconciliation required');
    // A prescription reference is not an appointment. Use the authoritative bill classification when present.
    const appointmentId = ledger ? (ledger.type === 'BOOKING_FEE' ? ledger.referenceId : undefined)
        : charge.metadata?.appointmentId;
    const refundNow = new Date().toISOString();
    // What is still refunded today: this event may be older than a failure that was already recorded.
    const cameBack = failedSince(ledger, eventCreated), refundedMinor = charge.amount_refunded - cameBack;
    if (cameBack && refundedMinor <= 0) return;
    const partial = charge.refunded === false || cameBack > 0 || (typeof charge.amount === 'number' && refundedMinor < charge.amount);
    // T3-4 review 2: a refund analytics row recorded with an earlier ledger write but not yet loaded is loaded first.
    if (billId && ledger?.refundAnalyticsPending) await flushRefundAnalytics(regionalDb, billId, ledger.refundAnalyticsPending, ledger, region);
    const previousLedgerAmount = ledger?.refundedAmountMinor;
    if (typeof previousLedgerAmount === 'number' && previousLedgerAmount >= refundedMinor) return noteNewerTotal(regionalDb, ledger, refundedMinor, eventCreated);
    if (partial && ledger?.status === 'REFUNDED') return;

    const observed = appointmentId ? (await regionalDb.send(new GetCommand({
        TableName: TABLE_APPOINTMENTS, Key: { appointmentId }, ConsistentRead: true,
    }))).Item : undefined;
    const previousAmount = observed?.refundedAmountMinor;
    if (typeof previousAmount === 'number' && previousAmount >= refundedMinor) return;

    // Refund revenue analytics (T3-4): this webhook is their only source - money Stripe actually refunded, whoever
    // started it (cancellation, no-show follow-up, dashboard) - as a negative REFUND row of the newly refunded part.
    // Review 2: the part is decided by the conditional ledger write itself (transactional outbox), so two overlapping
    // events for one charge cannot both claim it; the row is recorded on the bill as refundAnalyticsPending in the same
    // write, loaded right after, and cleared. A crash or load failure leaves it pending for the next delivery.
    const newlyRefundedMinor = (refundedMinor || 0) - (typeof previousLedgerAmount === 'number' ? previousLedgerAmount : 0);
    // A booking fee that never counted as income (no visit) has nothing to take back.
    const counted = ledger?.type !== 'BOOKING_FEE' || isCollectedFee(ledger);
    const pendingAnalytics = billId && newlyRefundedMinor > 0 && counted ? {
        // After a failed refund the same total can be reached again; that is a new row.
        ref: `refunded-to:${refundedMinor}${refundFailureCount(ledger) ? `:after-failures:${refundFailureCount(ledger)}` : ''}`, amountMinor: newlyRefundedMinor,
        status: partial ? 'PARTIALLY_REFUNDED' : 'REFUNDED',
        // Review 4 nit: Stripe's event time (when the refund happened), not when a retry was first processed.
        doctorId: charge.metadata?.doctorId || ledger?.doctorId || 'UNKNOWN',
        occurredAt: typeof eventCreated === 'number' ? new Date(eventCreated * 1000).toISOString() : refundNow,
    } : undefined;
    try {
        const transactItems: any[] = [];

        if (billId) {
            transactItems.push({
                Update: {
                    TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                    Key: { billId },
                    UpdateExpression: "SET #s = :s, refundedAt = :now, refundId = :rid, refundedAmountMinor = :amount"
                        + (typeof eventCreated === 'number' ? ", refundCountedAt = :counted" : "")
                        + (pendingAnalytics ? ", refundAnalyticsPending = :pending" : "")
                        // Returned before its visit was saved: should this refund fail later, the money must not count as income.
                        + (ledger?.status === BOOKING_PAYMENT_PROCESSING ? ", reviewReason = :unsaved" : ""),
                    ExpressionAttributeNames: { "#s": "status" },
                    ConditionExpression: `billId = :billKey AND attribute_not_exists(refundAnalyticsPending) AND ${sameRefundFailures(ledger).condition} AND ` + (previousLedgerAmount === undefined
                        ? 'attribute_not_exists(refundedAmountMinor)' : 'refundedAmountMinor = :previousLedger'),
                    ExpressionAttributeValues: { ":s": partial ? "PARTIALLY_REFUNDED" : "REFUNDED", ":now": refundNow,
                        ":rid": charge.id, ":amount": refundedMinor, ':billKey': billId, ...sameRefundFailures(ledger).values,
                        ...(typeof eventCreated === 'number' ? { ':counted': Math.max(eventCreated, ledger?.refundCountedAt ?? 0) } : {}),
                        ...(pendingAnalytics ? { ':pending': pendingAnalytics } : {}),
                        ...(ledger?.status === BOOKING_PAYMENT_PROCESSING ? { ':unsaved': 'BOOKING_NOT_SAVED' } : {}),
                        ...(previousLedgerAmount === undefined ? {} : { ':previousLedger': previousLedgerAmount }) }
                }
            });
        }

        // A payment whose booking was never saved has a ledger row but no visit; an update would create an empty one.
        if (appointmentId && observed) {
            transactItems.push({
                Update: {
                    TableName: TABLE_APPOINTMENTS,
                    Key: { appointmentId },
                    UpdateExpression: 'SET paymentStatus = :ps, lastUpdated = :now, refundedAmountMinor = :amount',
                    ConditionExpression: previousAmount === undefined ? 'attribute_not_exists(refundedAmountMinor)' : 'refundedAmountMinor = :previous',
                    ExpressionAttributeValues: { ':ps': partial ? 'partially_refunded' : 'refunded', ':now': refundNow, ':amount': refundedMinor,
                        ...(previousAmount === undefined ? {} : { ':previous': previousAmount }) }
                }
            });
        }

        if (transactItems.length > 0) {
            await regionalDb.send(new TransactWriteCommand({ TransactItems: transactItems }));
        }
    } catch (err: any) {
        safeError(`Failed atomic refund update (billId: ${billId}, appointmentId: ${appointmentId})`);
        throw err;
    }
    // Review 3 #1: the audit entry, the analytics status and the patient notice run before the analytics load. A failed
    // load answers 5xx; the redelivery finds the refund recorded, loads only the pending row and must not repeat them.
    try {
        await afterRefundRecorded(charge, regionalDb, region, billId, appointmentId);
    } finally {
        if (billId && pendingAnalytics) await flushRefundAnalytics(regionalDb, billId, pendingAnalytics, ledger, region);
    }
}

async function afterRefundRecorded(charge: Stripe.Charge, regionalDb: any, region: string, billId: string | undefined, appointmentId: string | undefined) {
    const patientId = charge.metadata?.patientId;
    // Audit log
    try {
        await writeAuditLog(
            patientId || "SYSTEM",
            patientId || "UNKNOWN",
            "CHARGE_REFUNDED",
            `Stripe charge ${charge.id} refunded. Amount: ${(charge.amount_refunded || 0) / 100}`,
            { region, chargeId: charge.id, billId: billId || undefined, appointmentId: appointmentId || undefined }
        );
    } catch (err: any) {
        safeError(`Audit log failed for charge refund: ${err.message}`);
    }

    // Push appointment status to BigQuery (tracks REFUNDED status from webhook)
    const refundedAppointmentId = charge.metadata?.appointmentId || charge.metadata?.referenceId;
    if (refundedAppointmentId) {
        pushAppointmentToBigQuery({
            appointmentId: refundedAppointmentId,
            doctorId: charge.metadata?.doctorId || "UNKNOWN",
            patientId: patientId || "UNKNOWN",
            status: "REFUNDED",
            specialization: charge.metadata?.specialization || "General"
        }, region).catch(e => safeError("BigQuery appointment sync failed on charge refund"));
    }

    // Notify patient of refund
    if (patientId) {
        try {
            const recipientEmail = await patientContactEmail(regionalDb, patientId, region);
            if (!recipientEmail) {
                safeError(`Refund notice for charge ${charge.id} not sent: patient not notified (no email on profile)`);
                return;
            }
            sendNotification({
                region,
                recipientEmail,
                subject: REFUND_WEBHOOK_COPY.requestedSubject,
                message: REFUND_WEBHOOK_COPY.requested(((charge.amount_refunded || 0) / 100).toFixed(2)),
                type: 'GENERAL',
                metadata: { billId: billId || '', refundId: charge.id }
            }).catch(() => {});
        } catch (err: unknown) {
            // Non-blocking: the refund is already recorded.
            safeError(`Refund notice for charge ${charge.id} failed: patient not notified (${err instanceof Error ? err.message : String(err)})`);
        }
    }
}

/**
 * A failed refund's money goes back to the Stripe balance and must be returned another way (docs.stripe.com/refunds).
 * Only the refund our cancellation recorded is changed, on the appointment and its refund row together; anything else
 * is logged for a person. Infrastructure failures propagate so the event is retried.
 */
/** A provider reply can beat cancellation finalization. Missing local refund IDs are retryable, never receipts. */
async function requireRefundRecords(regionalDb: ReturnType<typeof getRegionalClient>, appointmentId: string): Promise<void> {
    const appointment = (await regionalDb.send(new GetCommand({
        TableName: TABLE_APPOINTMENTS, Key: { appointmentId }, ConsistentRead: true,
    }))).Item;
    const bill = (await regionalDb.send(new GetCommand({
        TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId: refundBillId(appointmentId) }, ConsistentRead: true,
    }))).Item;
    if (!appointment?.refundId || !bill?.refundId) throw new Error('Cancellation refund records not finalized');
}

/** Only a matching pending cancellation refund can advance; late pending events never regress it. */
async function handleRefundUpdated(refund: Stripe.Refund, regionalDb: ReturnType<typeof getRegionalClient>, region: string,
    metadataOf: (intentId: string) => Promise<Stripe.Metadata | undefined>, reportedAt?: number) {
    if (refund.status === 'failed' || refund.status === 'canceled') {
        return handleRefundFailed(refund, regionalDb, region, metadataOf, reportedAt);
    }
    if (refund.status !== 'succeeded' || !refund.metadata?.appointmentRefund) return;
    const appointmentId = refund.metadata.appointmentRefund;
    const now = new Date().toISOString();
    const values = { ':id': refund.id, ':pending': 'PENDING', ':issued': 'ISSUED', ':now': now };
    try {
        await regionalDb.send(new TransactWriteCommand({ TransactItems: [
            { Update: {
                TableName: TABLE_APPOINTMENTS, Key: { appointmentId },
                UpdateExpression: 'SET refundStatus = :issued, lastUpdated = :now',
                ConditionExpression: 'refundId = :id AND refundStatus = :pending', ExpressionAttributeValues: values,
            } },
            { Update: {
                TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId: refundBillId(appointmentId) },
                UpdateExpression: 'SET refundStatus = :issued, refundCompletedAt = :now',
                ConditionExpression: 'refundId = :id AND refundStatus = :pending', ExpressionAttributeValues: values,
            } },
        ] }));
        // The refund at the provider names no patient; the visit does. The money is recorded either way.
        const visit = await regionalDb.send(new GetCommand({ TableName: TABLE_APPOINTMENTS, Key: { appointmentId }, ProjectionExpression: 'patientId' })).catch(() => undefined);
        await writeAuditLog('SYSTEM', visit?.Item?.patientId ?? 'UNKNOWN', 'REFUND_COMPLETED', `Refund issued for appointment ${appointmentId}`, { region });
    } catch (error) {
        const codes = cancellationCodes(error);
        if (!codes.length || codes.some(code => !['None', 'ConditionalCheckFailed'].includes(code))) throw error;
        await requireRefundRecords(regionalDb, appointmentId);
        safeLog('[WEBHOOK] Refund completion ignored for changed or unmatched records');
    }
}

/**
 * T3-4 review: a failed refund returns the money to the merchant, so the refund that charge.refunded recorded is
 * reversed in revenue analytics (+amount, keyed by the refund id, so a redelivery adds nothing). The bill comes from
 * the refund's PaymentIntent; a lookup failure propagates so Stripe retries.
 */
async function reverseFailedRefund(refund: Stripe.Refund, regionalDb: ReturnType<typeof getRegionalClient>, region: string, metadataOf: (intentId: string) => Promise<Stripe.Metadata | undefined>, reportedAt?: number) {
    // Review 2 #6: only a failed refund is known to have been counted by charge.refunded and then returned; a canceled
    // one (requires_action methods; MediConnect takes cards only) may never have been counted, so a person checks it.
    if (refund.status !== 'failed') {
        safeError(`Refund ${refund.id} was ${refund.status}; revenue analytics not changed; reconciliation required`);
        return;
    }
    const intentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id;
    const meta = refund.metadata?.billId ? refund.metadata : (intentId ? { ...(await metadataOf(intentId)), ...refund.metadata } : refund.metadata);
    const billId = meta?.billId;
    if (!billId) {
        safeError(`Refund ${refund.id} failed; no bill found for revenue analytics; reconciliation required`);
        return;
    }
    const { Item: bill } = await regionalDb.send(new GetCommand({ TableName: requiredResourceName('TABLE_TRANSACTIONS'), Key: { billId }, ConsistentRead: true }));
    const counted = !bill || await recordFailedRefund(regionalDb, bill, refund, reportedAt);
    if (bill?.type === 'BOOKING_FEE' && !isCollectedFee(bill)) {
        // A payment without a visit was never income, so there is nothing to put back.
        safeError(`Refund ${refund.id} of a booking payment without a visit failed; a person must return the money`);
        return;
    }
    // The failure arrived first: the refund was never taken off the income, and its own event will not take it off either.
    if (!counted) return;
    // Review 2 #5: the same parties as the REFUND row it reverses.
    await pushRevenueToBigQuery({
        billId, patientId: meta?.patientId || 'UNKNOWN', doctorId: meta?.doctorId || 'UNKNOWN',
        amount: (refund.amount || 0) / 100, status: 'REFUND_FAILED', type: 'REFUND_REVERSAL', eventRef: `refund-failed:${refund.id}`,
    }, region, { required: true });
}

async function handleRefundFailed(refund: Stripe.Refund, regionalDb: ReturnType<typeof getRegionalClient>, region: string,
    metadataOf: (intentId: string) => Promise<Stripe.Metadata | undefined>, reportedAt?: number) {
    await reverseFailedRefund(refund, regionalDb, region, metadataOf, reportedAt);
    const appointmentId = refund.metadata?.appointmentRefund;
    if (!appointmentId) {
        safeError(`Refund ${refund.id} failed and is not an appointment refund; manual refund follow-up required`);
        return;
    }
    const now = new Date().toISOString();
    const manual: RefundStatus = "REQUIRES_MANUAL_REFUND";
    try {
        await regionalDb.send(new TransactWriteCommand({
            TransactItems: [{
                Update: {
                    TableName: TABLE_APPOINTMENTS, Key: { appointmentId },
                    UpdateExpression: 'SET refundStatus = :manual, lastUpdated = :now',
                    ConditionExpression: 'refundId = :rid',
                    ExpressionAttributeValues: { ':manual': manual, ':now': now, ':rid': refund.id }
                }
            }, {
                Update: {
                    TableName: requiredResourceName("TABLE_TRANSACTIONS"), Key: { billId: refundBillId(appointmentId) },
                    UpdateExpression: 'SET #s = :failed, refundStatus = :manual, refundFailedAt = :now',
                    ConditionExpression: 'refundId = :rid',
                    ExpressionAttributeNames: { '#s': 'status' },
                    ExpressionAttributeValues: { ':failed': MANUAL_REFUND_LEDGER_STATUS, ':manual': manual, ':now': now, ':rid': refund.id }
                }
            }]
        }));
    } catch (err: unknown) {
        const reasons = (err as { CancellationReasons?: { Code?: string }[] })?.CancellationReasons?.map(r => r.Code ?? 'None').join(',');
        safeError(`Refund ${refund.id} failed but was not recorded for appointment ${appointmentId} (${err instanceof Error ? err.name : 'unknown error'}${reasons ? `: ${reasons}` : ''}); manual refund follow-up required`);
        const codes = cancellationCodes(err);
        if (!codes.length || codes.some(code => !['None', 'ConditionalCheckFailed'].includes(code))) throw err;
        await requireRefundRecords(regionalDb, appointmentId);
        return;
    }
    safeError(`Refund ${refund.id} failed (${refund.failure_reason ?? 'unknown'}); appointment ${appointmentId} marked for manual refund`);
    try {
        const appointment = (await regionalDb.send(new GetCommand({ TableName: TABLE_APPOINTMENTS, Key: { appointmentId } }))).Item;
        await writeAuditLog(appointment?.patientId || "SYSTEM", appointment?.patientId || "UNKNOWN", "REFUND_FAILED",
            `Stripe refund ${refund.id} failed; manual refund required`, { region, refundId: refund.id, appointmentId });
        const recipientEmail = await patientContactEmail(regionalDb, appointment?.patientId, region);
        if (!recipientEmail) {
            safeError(`Refund ${refund.id} failure for appointment ${appointmentId}: patient not notified (no email on profile)`);
            return;
        }
        sendNotification({
            region,
            recipientEmail,
            subject: REFUND_WEBHOOK_COPY.manualSubject,
            message: REFUND_NOTICES.REQUIRES_MANUAL_REFUND,
            type: 'GENERAL',
            metadata: { appointmentId, refundId: refund.id }
        }).catch(() => {});
    } catch (err: unknown) {
        safeError(`Refund failure follow-up (audit/notice) failed for appointment ${appointmentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/**
 * T8-36: a dispute on a subscription (invoice) charge has no bill; it freezes the patient's subscription benefits
 * (booking.controller spends a free GP visit only while disputeFrozen is not true). The row keeps the set of disputes
 * that block it (blockingDisputeIds) and of disputes closed in the patient's favour (releasedDisputeIds), so that:
 * - several disputes may be open at once and the row unfreezes only when none still blocks it;
 * - a won (or warning_closed) closure that arrives before its creation event is not undone by that later event;
 * - a lost dispute keeps blocking (a person follows up from the admin notice).
 * Rows are never created. A missing row is logged for reconciliation; other failures propagate so Stripe retries.
 */
async function blockSubscriptionForDispute(regionalDb: any, patientId: string, dispute: Stripe.Dispute) {
    try {
        await regionalDb.send(new UpdateCommand({
            TableName: subscriptionsTable(), Key: { patientId },
            UpdateExpression: 'ADD blockingDisputeIds :ids SET disputeFrozen = :frozen, disputedAt = :now',
            ConditionExpression: 'attribute_exists(patientId) AND NOT contains(releasedDisputeIds, :did)',
            ExpressionAttributeValues: { ':ids': new Set([dispute.id]), ':did': dispute.id, ':frozen': true, ':now': new Date().toISOString() },
        }));
    } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
        safeError(`Dispute ${dispute.id}: no subscription to freeze, or the dispute was already closed in the patient's favour; reconciliation required if the former`);
    }
}

async function releaseSubscriptionDispute(regionalDb: any, patientId: string, dispute: Stripe.Dispute) {
    const now = new Date().toISOString();
    try {
        await regionalDb.send(new UpdateCommand({
            TableName: subscriptionsTable(), Key: { patientId },
            UpdateExpression: 'DELETE blockingDisputeIds :ids ADD releasedDisputeIds :ids SET disputeResolvedAt = :now',
            ConditionExpression: 'attribute_exists(patientId)',
            ExpressionAttributeValues: { ':ids': new Set([dispute.id]), ':now': now },
        }));
    } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
        safeError(`Dispute ${dispute.id}: no subscription to unfreeze; reconciliation required`);
        return;
    }
    // DynamoDB removes a set when its last member is deleted: unfreeze only when no dispute still blocks the row.
    // A dispute created in between re-adds itself and sets the flag, so it can never be cleared under it.
    try {
        await regionalDb.send(new UpdateCommand({
            TableName: subscriptionsTable(), Key: { patientId },
            UpdateExpression: 'SET disputeFrozen = :frozen',
            ConditionExpression: 'attribute_exists(patientId) AND attribute_not_exists(blockingDisputeIds)',
            ExpressionAttributeValues: { ':frozen': false },
        }));
    } catch (err: any) {
        if (err?.name !== 'ConditionalCheckFailedException') throw err;
        safeLog(`Dispute ${dispute.id} released; the subscription stays frozen by another dispute`);
    }
}

// Stripe closes a dispute in the merchant's favour as 'won', or an inquiry that never became a chargeback as
// 'warning_closed'; every other closed status means the funds went back to the customer.
const DISPUTE_FAVOURABLE_STATUSES: ReadonlySet<string> = new Set(['won', 'warning_closed']);

const subscriptionDisputePatient = (dispute: Stripe.Dispute) =>
    !dispute.metadata?.billId && dispute.metadata?.planId ? dispute.metadata?.patientId : undefined;

async function handleDisputeCreated(dispute: Stripe.Dispute, regionalDb: any, region: string) {
    const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
    const billId = dispute.metadata?.billId;
    const subscriptionPatient = subscriptionDisputePatient(dispute);
    if (subscriptionPatient) await blockSubscriptionForDispute(regionalDb, subscriptionPatient, dispute);

    safeLog(`Dispute Created: ${dispute.id}, charge: ${chargeId || 'unknown'}, reason: ${dispute.reason}`);

    // Update transaction status to DISPUTED
    if (billId) {
        try {
            await regionalDb.send(new UpdateCommand({
                TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                Key: { billId },
                UpdateExpression: 'SET #s = :s, disputeId = :did, disputeReason = :reason, disputedAt = :now',
                ConditionExpression: 'attribute_exists(billId)',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: {
                    ':s': 'DISPUTED',
                    ':did': dispute.id,
                    ':reason': dispute.reason,
                    ':now': new Date().toISOString()
                }
            }));
        } catch (err: any) {
            // T8-35: disputes now reach their bill. A missing bill is logged for reconciliation; any other failure
            // propagates so the delivery is retried instead of leaving the bill without its dispute state.
            if (err?.name !== 'ConditionalCheckFailedException') throw err;
            safeError(`Dispute ${dispute.id} names bill ${billId}, which does not exist; reconciliation required`);
        }
    }

    // Push disputed revenue to BigQuery
    try {
        pushRevenueToBigQuery({
            billId: billId || dispute.id,
            patientId: dispute.metadata?.patientId || 'UNKNOWN',
            doctorId: dispute.metadata?.doctorId || 'UNKNOWN',
            amount: (dispute.amount || 0) / 100,
            status: 'DISPUTED',
            type: 'DISPUTE',
        }, region).catch(() => {});
    } catch { /* Non-blocking */ }

    // Audit log with high severity
    try {
        await writeAuditLog(
            "SYSTEM",
            dispute.metadata?.patientId || "STRIPE",
            "CHARGE_DISPUTED",
            `Stripe dispute ${dispute.id} created. Reason: ${dispute.reason}. Amount: ${(dispute.amount || 0) / 100}`,
            { region, disputeId: dispute.id, chargeId: chargeId || undefined, billId: billId || undefined, reason: dispute.reason }
        );
    } catch (err: any) {
        safeError(`Audit log failed for dispute: ${err.message}`);
    }

    // Notify admin about dispute
    try {
        sendNotification({
            region,
            recipientEmail: setting("ADMIN_EMAIL"),
            subject: 'Payment Dispute Alert',
            message: `A payment dispute has been filed. Dispute ID: ${dispute.id}. Reason: ${dispute.reason}. Amount: $${((dispute.amount || 0) / 100).toFixed(2)}.`,
            type: 'GENERAL',
            metadata: { disputeId: dispute.id, billId: billId || '' }
        }).catch(() => {});
    } catch { /* Non-blocking */ }
}

async function handleDisputeClosed(dispute: Stripe.Dispute, regionalDb: any, region: string) {
    const billId = dispute.metadata?.billId;
    const disputeWon = DISPUTE_FAVOURABLE_STATUSES.has(dispute.status);
    // A lost subscription dispute keeps (or, arriving before its creation event, starts) blocking the benefits.
    const subscriptionPatient = subscriptionDisputePatient(dispute);
    if (subscriptionPatient) {
        if (disputeWon) await releaseSubscriptionDispute(regionalDb, subscriptionPatient, dispute);
        else await blockSubscriptionForDispute(regionalDb, subscriptionPatient, dispute);
    }
    const resolvedStatus = disputeWon ? 'PAID' : 'REFUNDED';

    safeLog(`Dispute Closed: ${dispute.id}, status: ${dispute.status}, resolved as: ${resolvedStatus}`);

    // Update transaction status based on dispute outcome
    if (billId) {
        try {
            await regionalDb.send(new UpdateCommand({
                TableName: requiredResourceName("TABLE_TRANSACTIONS"),
                Key: { billId },
                UpdateExpression: 'SET #s = :s, disputeResolvedAt = :now, disputeOutcome = :outcome',
                ConditionExpression: 'attribute_exists(billId)',
                ExpressionAttributeNames: { '#s': 'status' },
                ExpressionAttributeValues: {
                    ':s': resolvedStatus,
                    ':now': new Date().toISOString(),
                    ':outcome': dispute.status
                }
            }));
        } catch (err: any) {
            // T8-35: disputes now reach their bill. A missing bill is logged for reconciliation; any other failure
            // propagates so the delivery is retried instead of leaving the bill without its dispute state.
            if (err?.name !== 'ConditionalCheckFailedException') throw err;
            safeError(`Dispute ${dispute.id} names bill ${billId}, which does not exist; reconciliation required`);
        }
    }

    // Push resolved revenue to BigQuery
    try {
        pushRevenueToBigQuery({
            billId: billId || dispute.id,
            patientId: dispute.metadata?.patientId || 'UNKNOWN',
            doctorId: dispute.metadata?.doctorId || 'UNKNOWN',
            amount: (dispute.amount || 0) / 100,
            status: resolvedStatus,
            type: 'DISPUTE_RESOLVED',
        }, region).catch(() => {});
    } catch { /* Non-blocking */ }

    // Audit log
    try {
        await writeAuditLog(
            "SYSTEM",
            dispute.metadata?.patientId || "STRIPE",
            "CHARGE_DISPUTE_CLOSED",
            `Stripe dispute ${dispute.id} closed. Outcome: ${dispute.status}. Amount: ${(dispute.amount || 0) / 100}`,
            { region, disputeId: dispute.id, billId: billId || undefined, outcome: dispute.status }
        );
    } catch (err: any) {
        safeError(`Audit log failed for dispute closure: ${err.message}`);
    }

    // Notify admin about resolution
    try {
        sendNotification({
            region,
            recipientEmail: setting("ADMIN_EMAIL"),
            subject: `Payment Dispute ${disputeWon ? 'Won' : 'Lost'}`,
            message: `Dispute ${dispute.id} has been ${disputeWon ? 'won — funds retained' : 'lost — funds returned to customer'}. Amount: $${((dispute.amount || 0) / 100).toFixed(2)}.`,
            type: 'GENERAL',
            metadata: { disputeId: dispute.id, billId: billId || '', outcome: dispute.status }
        }).catch(() => {});
    } catch { /* Non-blocking */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// SUBSCRIPTION WEBHOOK HANDLERS
// Loopholes addressed: #3 (webhook-gated activation), #8 (dispute freeze),
// #9 (chargeback), #11 (idempotency via claimWebhookEvent above)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Creation can precede payment. Initialize without benefits; invoice.paid activates them.
 * Replayed creation must preserve an existing allowance and family state.
 */
type SubscriptionFence = { eventId: string; token: string; created: number };

function subscriptionSnapshot(current: any) {
    const names: Record<string, string> = {}, values: Record<string, unknown> = {}, conditions: string[] = [];
    for (const field of ['stripeSubscriptionId', 'planId', 'status', 'cycleStart', 'cycleEnd', 'benefitsPendingInvoice', 'lastRenewalInvoiceId', 'lastRenewalPeriodStart', 'lastPaidEventCreated', 'lastLifecycleEventCreated', 'lastLifecycleEventId', 'lastLifecyclePeriodStart']) {
        const name = `#snapshot${conditions.length}`, value = `:snapshot${conditions.length}`;
        names[name] = field;
        if (current[field] === undefined) conditions.push(`attribute_not_exists(${name})`);
        else { conditions.push(`${name} = ${value}`); values[value] = current[field]; }
    }
    return { names, values, conditions };
}

/** Status delivery must not overwrite a different subscription, newer payment, or newer worker. */
async function applySubscriptionLifecycle(current: any, changes: Record<string, unknown>, regionalDb: any, fence: SubscriptionFence): Promise<boolean> {
    if (!Number.isSafeInteger(fence.created) || fence.created <= 0) throw new Error('Invalid subscription event timestamp');
    if (current.lastLifecycleEventId === fence.eventId) return true;
    const terminal = changes.status === SubscriptionStatus.CANCELLED;
    if (!terminal && current.lastLifecycleEventCreated !== undefined) {
        if (!Number.isSafeInteger(current.lastLifecycleEventCreated)) throw new Error('Subscription lifecycle requires reconciliation');
        if (current.lastLifecycleEventCreated > fence.created) return false;
        // A failed renewal reaches us as invoice.payment_failed and subscription.updated in the same second; when the
        // second one changes nothing, their order does not matter.
        if (current.lastLifecycleEventCreated === fence.created && Object.entries(changes).every(([field, value]) => current[field] === value)) return true;
        // Stripe timestamps have second precision; equal-time conflicting deliveries need reconciliation.
        if (current.lastLifecycleEventCreated === fence.created) throw new Error('Ambiguous subscription lifecycle order');
    }
    const { names, values, conditions } = subscriptionSnapshot(current);
    const assignments: string[] = [];
    const update = { ...changes, lastLifecycleEventCreated: Math.max(fence.created, typeof current.lastLifecycleEventCreated === 'number' ? current.lastLifecycleEventCreated : fence.created), lastLifecycleEventId: fence.eventId, updatedAt: new Date().toISOString() };
    for (const [field, content] of Object.entries(update)) {
        const name = `#change${assignments.length}`, value = `:change${assignments.length}`;
        names[name] = field; values[value] = content; assignments.push(`${name} = ${value}`);
    }
    try {
        await regionalDb.send(new TransactWriteCommand({ TransactItems: [
            { ConditionCheck: eventClaimCondition(fence.eventId, fence.token) },
            { Update: { TableName: subscriptionsTable(), Key: { patientId: current.patientId },
                ConditionExpression: conditions.join(' AND '), UpdateExpression: 'SET ' + assignments.join(', '),
                ExpressionAttributeNames: names, ExpressionAttributeValues: values } },
        ] }));
    } catch (error) {
        const observed = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId: current.patientId }, ConsistentRead: true }))).Item;
        if (observed?.stripeSubscriptionId !== current.stripeSubscriptionId || observed?.lastLifecycleEventId !== fence.eventId) throw error;
    }
    return true;
}
/** The subscription's price: Stripe subscriptions for a plan carry one item. */
function subscriptionPrice(subscription: Stripe.Subscription): string | undefined {
    const price = subscription.items?.data?.[0]?.price?.id;
    return typeof price === 'string' && price ? price : undefined;
}

/** The plan the subscription's price buys; undefined when the event carries no price, null for a foreign price. */
async function subscriptionPlan(subscription: Stripe.Subscription, region: string): Promise<PlanId | null | undefined> {
    const price = subscriptionPrice(subscription);
    return price ? planForPrice(price, region) : undefined;
}

/**
 * A MediConnect subscription on a price no plan lists (a rotated price missing from the configuration, or a price set by
 * hand at Stripe) gets no benefits, and its events are acknowledged. One review row per subscription price, and one per
 * paid invoice, tells a person to add the price to its plan or refund the patient. The row carries Stripe ids, never the
 * patient id: erasure may already have processed this patient's ledger rows.
 */
async function recordUnknownPrice(regionalDb: any, subscriptionId: string, priceId: string, paidInvoice?: Stripe.Invoice): Promise<void> {
    safeError('[WEBHOOK] Subscription price is not a MediConnect plan; no benefits granted, recorded for review', { subscriptionId, invoiceId: paidInvoice?.id });
    try {
        await regionalDb.send(new PutCommand({
            TableName: requiredResourceName('TABLE_TRANSACTIONS'),
            Item: {
                billId: paidInvoice?.id ? `subscription-review-${paidInvoice.id}` : unknownPriceBillId(subscriptionId, priceId), type: 'SUBSCRIPTION',
                status: paidInvoice ? 'PAID' : 'REVIEW', reviewReason: 'SUBSCRIPTION_PRICE_UNKNOWN',
                stripeSubscriptionId: subscriptionId, stripePriceId: priceId, createdAt: new Date().toISOString(),
                ...(paidInvoice ? { stripeInvoiceId: paidInvoice.id, amountMinor: paidInvoice.amount_paid, currency: paidInvoice.currency } : {}),
            },
            ConditionExpression: 'attribute_not_exists(billId)',
        }));
    } catch (error) {
        if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') throw error; // already recorded
    }
}

/** An event for a subscription without a row: true when it was never recorded because of its unknown price. */
async function unrecordedForUnknownPrice(price: string | undefined, subscriptionId: string, regionalDb: any, region: string): Promise<boolean> {
    if (!price || await planForPrice(price, region) !== null) return false;
    await recordUnknownPrice(regionalDb, subscriptionId, price);
    return true;
}

const unknownPriceBillId = (subscriptionId: string, priceId: string) => `subscription-review-${subscriptionId}-${priceId}`;
/** Whether this subscription's creation was acknowledged without a row because of its price. */
async function recordedAsUnknownPrice(regionalDb: any, subscriptionId: string, priceId: string): Promise<boolean> {
    const review = await regionalDb.send(new GetCommand({ TableName: requiredResourceName('TABLE_TRANSACTIONS'),
        Key: { billId: unknownPriceBillId(subscriptionId, priceId) }, ConsistentRead: true }));
    return review.Item?.reviewReason === 'SUBSCRIPTION_PRICE_UNKNOWN';
}

/**
 * A plan change seen on customer.subscription.updated (an upgrade through POST /subscriptions/upgrade, applied by Stripe
 * only once its invoice is paid). The plan follows the price. A higher discount is
 * granted only to an active subscription whose first invoice was applied; a lower one applies at once. Free GP visits
 * are never added mid-cycle (the next paid cycle grants the new allowance), only capped to the new plan's. A price that
 * is not a MediConnect plan removes the benefits instead of guessing and is recorded for review; once the price is added
 * to its plan, the next event restores the plan. The event time is kept so that a renewal invoiced before the change and
 * paid after it does not put the old plan back.
 */
async function planChangeFromPrice(subscription: Stripe.Subscription, current: any, newStatus: SubscriptionStatus, regionalDb: any, region: string, eventCreated: number): Promise<Record<string, unknown>> {
    const price = subscriptionPrice(subscription);
    const paidAndActive = newStatus === SubscriptionStatus.ACTIVE && current.benefitsPendingInvoice !== true;
    const currentDiscount = typeof current.discountPercent === 'number' ? current.discountPercent : 0;
    if (!price) return {};
    if (price === current.stripePriceId && current.planId !== PlanId.FREE) {
        // A switch first seen while its payment was overdue kept the lower discount; the paid subscription gets the plan's.
        const granted = PLANS[current.planId as PlanId]?.discountPercent ?? 0;
        return paidAndActive && currentDiscount < granted ? { discountPercent: granted } : {};
    }
    const planId = await planForPrice(price, region);
    if (planId === null) {
        await recordUnknownPrice(regionalDb, subscription.id, price);
        return { planId: PlanId.FREE, stripePriceId: price, planChangedEventCreated: eventCreated, discountPercent: 0, freeGpVisitsRemaining: 0 };
    }
    const plan = PLANS[planId];
    const remaining = typeof current.freeGpVisitsRemaining === 'number' ? current.freeGpVisitsRemaining : 0;
    return {
        planId, stripePriceId: price, planChangedEventCreated: eventCreated,
        discountPercent: paidAndActive ? plan.discountPercent : Math.min(currentDiscount, plan.discountPercent),
        freeGpVisitsRemaining: Math.min(remaining, plan.freeGpVisitsPerMonth),
    };
}

async function handleSubscriptionCreated(subscription: Stripe.Subscription, regionalDb: any, region: string, fence: SubscriptionFence) {
    const { patientId, planId: requestedPlanId, consentTimestamp, consentTermsVersion } = subscription.metadata || {};
    if (!patientId || !requestedPlanId) {
        safeError(`Subscription created without metadata: ${subscription.id}`);
        return;
    }

    // The plan is what the subscription's price buys (T3-9); request metadata only covers a legacy event without items.
    const derived = await subscriptionPlan(subscription, region);
    if (derived === null) {
        await recordUnknownPrice(regionalDb, subscription.id, subscriptionPrice(subscription)!);
        return;
    }
    const planId = derived ?? requestedPlanId;
    const plan = PLANS[planId as PlanId];
    if (!plan) {
        safeError(`Unknown plan ID in subscription: ${planId}`);
        return;
    }

    const now = new Date().toISOString();
    const cycleStart = new Date(subscription.current_period_start * 1000).toISOString();
    const cycleEnd = new Date(subscription.current_period_end * 1000).toISOString();
    const existing = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
    if (existing?.stripeSubscriptionId === subscription.id) return;
    // Only a cancelled subscription is replaced, and only by one that started later (an old `created` event delivered late
    // must not win). Its stored cycle end does not matter: a cancelled row gives no benefits, and after a renewal that was
    // never paid that date lies a month ahead, which used to refuse a patient who had just paid for a new subscription.
    // One that was never paid gives no benefits either: creating this one cancelled it at Stripe, and that event may still
    // be on its way. It must have started strictly earlier, because two unpaid ones say nothing else about their order.
    const neverPaid = existing?.status === SubscriptionStatus.INCOMPLETE && existing.benefitsPendingInvoice === true;
    if (existing && ((existing.status !== SubscriptionStatus.CANCELLED && !neverPaid) || !Number.isFinite(Date.parse(existing.cycleStart)) ||
        Date.parse(cycleStart) < Date.parse(existing.cycleStart) + (neverPaid ? 1 : 0))) throw new Error('Subscription replacement requires reconciliation');

    try { await regionalDb.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: eventClaimCondition(fence.eventId, fence.token) },
        { Put: {
        TableName: subscriptionsTable(),
        // T8-36: a replacement keeps the patient's dispute state (an unresolved dispute still blocks the new plan's
        // benefits); the dispute timestamps fence it against a dispute event landing between the read and this write.
        ConditionExpression: existing ? 'stripeSubscriptionId = :previous AND #status = :previousStatus AND cycleEnd = :previousEnd'
            + (neverPaid ? ' AND benefitsPendingInvoice = :neverPaid' : '')
            + ` AND ${existing.disputedAt === undefined ? 'attribute_not_exists(disputedAt)' : 'disputedAt = :previousDisputedAt'}`
            + ` AND ${existing.disputeResolvedAt === undefined ? 'attribute_not_exists(disputeResolvedAt)' : 'disputeResolvedAt = :previousResolvedAt'}`
            + ` AND ${existing.disputeFrozen === undefined ? 'attribute_not_exists(disputeFrozen)' : 'disputeFrozen = :previousFrozen'}`
            // Phase 4 review #8: an admin freeze or unfreeze (adminFrozenAt set/removed) between the read and this write
            // changes the blocking set; the replacement must not overwrite it.
            + ` AND ${existing.adminFrozenAt === undefined ? 'attribute_not_exists(adminFrozenAt)' : 'adminFrozenAt = :previousAdminFrozenAt'}`
            : 'attribute_not_exists(patientId)',
        ...(existing ? { ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: {
            ':previous': existing.stripeSubscriptionId, ':previousStatus': existing.status, ':previousEnd': existing.cycleEnd,
            ...(neverPaid ? { ':neverPaid': true } : {}),
            ...(existing.disputedAt === undefined ? {} : { ':previousDisputedAt': existing.disputedAt }),
            ...(existing.disputeResolvedAt === undefined ? {} : { ':previousResolvedAt': existing.disputeResolvedAt }),
            ...(existing.disputeFrozen === undefined ? {} : { ':previousFrozen': existing.disputeFrozen }),
            ...(existing.adminFrozenAt === undefined ? {} : { ':previousAdminFrozenAt': existing.adminFrozenAt }),
        } } : {}),
        Item: {
            patientId,
            planId,
            status: SubscriptionStatus.INCOMPLETE,
            benefitsPendingInvoice: true,
            discountPercent: 0,
            stripeCustomerId: subscription.customer as string,
            stripeSubscriptionId: subscription.id,
            stripePriceId: subscription.items.data[0]?.price?.id || '',
            freeGpVisitsRemaining: 0,
            familyMembers: [],
            familyChangesThisYear: 0,
            cycleStart,
            cycleEnd,
            cancelAtPeriodEnd: false,
            disputeFrozen: existing?.disputeFrozen === true,
            ...(existing?.blockingDisputeIds ? { blockingDisputeIds: existing.blockingDisputeIds } : {}),
            ...(existing?.releasedDisputeIds ? { releasedDisputeIds: existing.releasedDisputeIds } : {}),
            ...(existing?.disputedAt === undefined ? {} : { disputedAt: existing.disputedAt }),
            ...(existing?.disputeResolvedAt === undefined ? {} : { disputeResolvedAt: existing.disputeResolvedAt }),
            // The admin freeze (Phase 4 T4-5) travels with the blocking set it belongs to.
            ...Object.fromEntries((['adminFrozenAt', 'adminFrozenBy', 'adminFreezeReason'] as const)
                .filter(field => existing?.[field] !== undefined).map(field => [field, existing![field]])),
            // Consent was given in the request that created the subscription; this event may be processed much later.
            consentTimestamp: consentTimestamp || (Number.isSafeInteger(subscription.created) ? new Date(subscription.created * 1000).toISOString() : now),
            consentTermsVersion: consentTermsVersion || '1.0',
            createdAt: now,
            updatedAt: now,
        },
    } } ] })); } catch (error) {
        // A committed response may have been lost, or another delivery initialized it first.
        const current = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
        if (current?.stripeSubscriptionId !== subscription.id) throw error;
    }

    await writeAuditLog(
        patientId, patientId, 'SUBSCRIPTION_INITIALIZED',
        `Plan: ${plan.name}, payment confirmation pending, Cycle: ${cycleStart} to ${cycleEnd}`,
        { region }
    );

    safeLog(`Subscription initialized: ${subscription.id}, payment confirmation pending`);
}

/**
 * customer.subscription.updated — Status change, plan change, or cancellation pending.
 */
async function handleSubscriptionUpdated(subscription: Stripe.Subscription, regionalDb: any, region: string, fence: SubscriptionFence) {
    const { patientId } = subscription.metadata || {};
    if (!patientId) return;

    const statusMap: Record<string, SubscriptionStatus> = {
        active: SubscriptionStatus.ACTIVE,
        past_due: SubscriptionStatus.PAST_DUE,
        canceled: SubscriptionStatus.CANCELLED,
        incomplete: SubscriptionStatus.INCOMPLETE,
        incomplete_expired: SubscriptionStatus.CANCELLED,
        unpaid: SubscriptionStatus.PAST_DUE,
    };

    const mappedStatus = statusMap[subscription.status];
    if (!mappedStatus) throw new Error('Unsupported subscription status requires reconciliation');
    const current = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
    if (!current) {
        const price = subscriptionPrice(subscription);
        if (await unrecordedForUnknownPrice(price, subscription.id, regionalDb, region)) return;
        // Its creation was acknowledged without a row because the price was unknown then, and Stripe will not send it again.
        // The price is known now: record the subscription; the next paid cycle grants the benefits, and the first payment
        // stays with the review row for a person.
        if (price && mappedStatus !== SubscriptionStatus.CANCELLED && await recordedAsUnknownPrice(regionalDb, subscription.id, price)) {
            return handleSubscriptionCreated(subscription, regionalDb, region, fence);
        }
        throw new Error('Subscription update awaits creation');
    }
    if (current.stripeSubscriptionId !== subscription.id) return;
    if (current.status === SubscriptionStatus.CANCELLED && current.lastLifecycleEventId !== fence.eventId) return;
    if (mappedStatus !== SubscriptionStatus.CANCELLED && typeof current.lastPaidEventCreated === 'number' && current.lastPaidEventCreated > fence.created) return;
    if (mappedStatus !== SubscriptionStatus.CANCELLED && typeof current.lastPaidEventCreated === 'number' && current.lastPaidEventCreated === fence.created && mappedStatus !== current.status) throw new Error('Ambiguous paid subscription status order');
    if (!Number.isSafeInteger(subscription.current_period_start) || !Number.isSafeInteger(subscription.current_period_end)) throw new Error('Invalid subscription update period');
    const cycleEnd = new Date(subscription.current_period_end * 1000).toISOString();
    if (mappedStatus !== SubscriptionStatus.CANCELLED && (subscription.current_period_start * 1000 < Date.parse(current.cycleStart) || Date.parse(cycleEnd) < Date.parse(current.cycleEnd))) return;
    // An active provider snapshot alone does not prove the first invoice has been applied.
    const newStatus = mappedStatus === SubscriptionStatus.ACTIVE && current.benefitsPendingInvoice === true ? SubscriptionStatus.INCOMPLETE : mappedStatus;
    const planChange = newStatus === SubscriptionStatus.CANCELLED ? {} : await planChangeFromPrice(subscription, current, newStatus, regionalDb, region, fence.created);
    if (!await applySubscriptionLifecycle(current, { status: newStatus, cancelAtPeriodEnd: subscription.cancel_at_period_end || false, cycleEnd, lastLifecyclePeriodStart: subscription.current_period_start,
        ...planChange,
        ...(newStatus === SubscriptionStatus.CANCELLED ? { discountPercent: 0, freeGpVisitsRemaining: 0 } : {}),
    }, regionalDb, fence)) return;

    await writeAuditLog(
        patientId, patientId, 'SUBSCRIPTION_STATUS_CHANGED',
        `Status: ${newStatus}, CancelAtPeriodEnd: ${subscription.cancel_at_period_end}`,
        { region }
    );

    safeLog(`Subscription updated: ${subscription.id}, status: ${newStatus}`);
}

/**
 * customer.subscription.deleted — Subscription fully cancelled.
 * Remove discount, zero out free visits.
 */
async function handleSubscriptionDeleted(subscription: Stripe.Subscription, regionalDb: any, region: string, fence: SubscriptionFence) {
    const { patientId } = subscription.metadata || {};
    if (!patientId) return;

    const current = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
    if (!current) {
        if (await unrecordedForUnknownPrice(subscriptionPrice(subscription), subscription.id, regionalDb, region)) return;
        throw new Error('Subscription deletion awaits creation');
    }
    if (current.stripeSubscriptionId !== subscription.id) return;
    if (current.status === SubscriptionStatus.CANCELLED && current.lastLifecycleEventId !== fence.eventId) return;
    if (!await applySubscriptionLifecycle(current, { status: SubscriptionStatus.CANCELLED, discountPercent: 0, freeGpVisitsRemaining: 0 }, regionalDb, fence)) return;

    await writeAuditLog(
        patientId, patientId, 'SUBSCRIPTION_CANCELLED',
        'Subscription fully cancelled',
        { region }
    );

    safeLog(`Subscription cancelled: ${subscription.id}, patient: ${patientId}`);
}

/**
 * invoice.paid — Monthly renewal succeeded.
 * Reset free GP visits. Update cycle dates from the subscription line's period, never the invoice's own period.
 */
async function handleSubscriptionInvoicePaid(invoice: Stripe.Invoice, regionalDb: any, region: string, fence: SubscriptionFence) {
    const subscriptionId = invoice.subscription as string;
    if (!subscriptionId) return;

    // Get patientId from subscription metadata (stored when subscription was created)
    const customerMetadata = (invoice as any).subscription_details?.metadata || {};
    const patientId = customerMetadata.patientId || invoice.metadata?.patientId;
    const planId = customerMetadata.planId || invoice.metadata?.planId;

    if (!patientId) {
        safeError(`Invoice paid but no patientId in metadata: ${invoice.id}`);
        return;
    }

    // Adjustments and prorations do not buy another monthly allowance.
    if (!['subscription_create', 'subscription_cycle'].includes(invoice.billing_reason || '')) return;
    const cycle = subscriptionCycleLine(invoice, subscriptionId);
    if (!invoice.id || !cycle) throw new Error('Subscription invoice has no usable cycle line');
    // The paid plan is what the invoice's subscription price buys (T3-9): after an upgrade the creation metadata still
    // names the old plan. A legacy invoice without a price falls back to that metadata check.
    const paidPrice = cycle.priceId;
    const pricePlanId = paidPrice ? await planForPrice(paidPrice, region) : undefined;
    if (paidPrice && pricePlanId === null) {
        await recordUnknownPrice(regionalDb, subscriptionId, paidPrice, invoice);
        return;
    }
    const current = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
    if (!current || current.stripeSubscriptionId !== subscriptionId) throw new Error('Subscription invoice awaits matching subscription');
    if (current.status === SubscriptionStatus.CANCELLED) return;
    const paidPlanId = pricePlanId ?? (current.planId as PlanId);
    const paidPlan = PLANS[paidPlanId];
    // The plan was changed after this invoice was drawn up (Stripe holds a renewal for about an hour): the row's plan is
    // the newer fact. The payment still renews the cycle, with no more free visits than either plan gives.
    const invoiced = Number.isSafeInteger(invoice.created) ? invoice.created : fence.created;
    const changedSince = !!paidPrice && paidPrice !== current.stripePriceId && typeof current.planChangedEventCreated === 'number'
        && current.planChangedEventCreated >= invoiced;
    const keptPlan = changedSince ? PLANS[current.planId as PlanId] : undefined;
    const plan = keptPlan && paidPlan ? { discountPercent: Math.min(current.discountPercent ?? 0, keptPlan.discountPercent),
        freeGpVisitsPerMonth: Math.min(paidPlan.freeGpVisitsPerMonth, keptPlan.freeGpVisitsPerMonth) } : paidPlan;
    if (!plan || (!paidPrice && planId && planId !== current.planId)) throw new Error('Subscription invoice plan requires reconciliation');
    const periodStart = new Date(cycle.start * 1000).toISOString();
    const periodEnd = new Date(cycle.end * 1000).toISOString();
    const alreadyApplied = current.lastRenewalInvoiceId === invoice.id;
    const existingCycleStart = Date.parse(current.cycleStart);
    if (!Number.isFinite(existingCycleStart)) throw new Error('Subscription cycle requires reconciliation');
    if (!alreadyApplied && (cycle.start * 1000 < existingCycleStart ||
        (cycle.start * 1000 === existingCycleStart && current.benefitsPendingInvoice !== true))) return;
    if (!alreadyApplied && typeof current.lastRenewalPeriodStart === 'number' && current.lastRenewalPeriodStart >= cycle.start) return;
    if (!alreadyApplied && typeof current.lastLifecyclePeriodStart === 'number' && current.lastLifecyclePeriodStart > cycle.start) return;
    if (!Number.isSafeInteger(fence.created) || fence.created <= 0) throw new Error('Invalid paid subscription timestamp');
    if (!alreadyApplied && typeof current.lastLifecycleEventCreated === 'number' && current.lastLifecycleEventCreated >= fence.created &&
        current.status !== SubscriptionStatus.ACTIVE && !(current.status === SubscriptionStatus.INCOMPLETE && current.benefitsPendingInvoice === true)) throw new Error('Paid invoice requires lifecycle reconciliation');
    const snapshot = subscriptionSnapshot(current);

    if (!alreadyApplied) try { await regionalDb.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: eventClaimCondition(fence.eventId, fence.token) },
        { Update: {
        TableName: subscriptionsTable(),
        Key: { patientId },
        UpdateExpression: 'SET #status = :active, discountPercent = :discount, freeGpVisitsRemaining = :freeGp, cycleStart = :start, cycleEnd = :end, updatedAt = :now, lastRenewalInvoiceId = :invoice, lastRenewalPeriodStart = :period, benefitsPendingInvoice = :notPending, lastPaidEventCreated = :paidCreated, planId = :paidPlan' + (paidPrice && !keptPlan ? ', stripePriceId = :paidPrice' : ''),
        ConditionExpression: snapshot.conditions.join(' AND ') + ' AND stripeSubscriptionId = :subscription AND planId = :plan AND #status = :observedStatus AND cycleStart = :previousStart AND (attribute_not_exists(lastRenewalPeriodStart) OR lastRenewalPeriodStart < :period) AND (attribute_not_exists(lastRenewalInvoiceId) OR lastRenewalInvoiceId <> :invoice)',
        ExpressionAttributeNames: { ...snapshot.names, '#status': 'status' },
        ExpressionAttributeValues: {
            ...snapshot.values,
            ':active': SubscriptionStatus.ACTIVE,
            ':discount': plan.discountPercent,
            ':freeGp': plan.freeGpVisitsPerMonth,
            ':start': periodStart,
            ':end': periodEnd,
            ':now': new Date().toISOString(),
            ':invoice': invoice.id, ':period': cycle.start, ':subscription': subscriptionId,
            ':plan': current.planId, ':observedStatus': current.status, ':previousStart': current.cycleStart, ':notPending': false,
            ':paidCreated': fence.created, ':paidPlan': keptPlan ? current.planId : paidPlanId,
            ...(paidPrice && !keptPlan ? { ':paidPrice': paidPrice } : {}),
        },
    } } ] })); } catch (error) {
        const observed = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
        if (observed?.stripeSubscriptionId !== subscriptionId) throw error;
        if (observed.status === SubscriptionStatus.CANCELLED) return;
        if (observed.lastRenewalInvoiceId !== invoice.id) {
            if (typeof observed.lastRenewalPeriodStart === 'number' && observed.lastRenewalPeriodStart >= cycle.start) return;
            throw error;
        }
    }

    await writeAuditLog(
        patientId, patientId, 'SUBSCRIPTION_RENEWED',
        `Invoice: ${invoice.id}, Amount: $${((invoice.amount_paid || 0) / 100).toFixed(2)}, Period: ${periodStart} to ${periodEnd}`,
        { region }
    );

    safeLog(`Subscription renewed: ${subscriptionId}, patient: ${patientId}`);
}

/**
 * invoice.payment_failed — Monthly renewal failed.
 * Mark as past_due. Patient gets grace period. A declined FIRST payment is not a lapsed subscription: it stays incomplete
 * and the checkout shows the decline. An unpaid plan change has no cycle line; its status comes from subscription.updated.
 */
async function handleSubscriptionInvoiceFailed(invoice: Stripe.Invoice, regionalDb: any, region: string, fence: SubscriptionFence) {
    const subscriptionId = invoice.subscription as string;
    const customerMetadata = (invoice as any).subscription_details?.metadata || {};
    const patientId = customerMetadata.patientId || invoice.metadata?.patientId;

    if (!patientId || invoice.billing_reason === 'subscription_create') return;
    const cycle = subscriptionCycleLine(invoice, subscriptionId);

    const current = (await regionalDb.send(new GetCommand({ TableName: subscriptionsTable(), Key: { patientId }, ConsistentRead: true }))).Item;
    if (!current) {
        if (await unrecordedForUnknownPrice(cycle?.priceId, subscriptionId, regionalDb, region)) return;
        throw new Error('Failed invoice awaits subscription creation');
    }
    if (current.stripeSubscriptionId !== subscriptionId) return;
    if (current.status === SubscriptionStatus.CANCELLED || current.benefitsPendingInvoice === true) return;
    if (!cycle) {
        if (invoice.billing_reason === 'subscription_cycle') throw new Error('Failed renewal invoice has no usable cycle line');
        return;
    }
    if (current.lastRenewalInvoiceId === invoice.id || (typeof current.lastRenewalPeriodStart === 'number' && current.lastRenewalPeriodStart >= cycle.start)) return;
    const existingCycleStart = Date.parse(current.cycleStart);
    if (!Number.isFinite(existingCycleStart)) throw new Error('Subscription cycle requires reconciliation');
    if (cycle.start * 1000 < existingCycleStart) return;
    if (!await applySubscriptionLifecycle(current, { status: SubscriptionStatus.PAST_DUE }, regionalDb, fence)) return;

    await writeAuditLog(
        patientId, patientId, 'SUBSCRIPTION_PAYMENT_FAILED',
        `Invoice: ${invoice.id}, Attempt: ${invoice.attempt_count}`,
        { region }
    );

    // Ask the patient to update their payment method; never throws.
    await notifyPatient(regionalDb, patientId, region, `Subscription payment failure notice for invoice ${invoice.id}`, {
        subject: 'Payment Failed — Update Your Card',
        message: 'Your MediConnect subscription payment failed. Please update your payment method to continue receiving discounts.',
        type: 'PAYMENT_FAILED',
        metadata: { subscriptionId: subscriptionId || '', invoiceId: invoice.id },
    });

    safeLog(`Subscription payment failed: ${subscriptionId}, patient: ${patientId}, attempt: ${invoice.attempt_count}`);
}
