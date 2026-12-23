import { requestJurisdiction } from '../../../../shared/region-context';
import { Router, Request, Response } from "express";
import { PDFGenerator } from "../../utils/pdf-generator";
import { getRegionalClient, getRegionalS3Client } from '../../../../shared/aws-config';
import { PutCommand, QueryCommand, GetCommand, UpdateCommand, DeleteCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import type { TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { v4 as uuidv4 } from "uuid";
import { safeLog, safeError } from '../../../../shared/logger';
import { writeAuditLog } from '../../../../shared/audit';
import { validateUSCore } from '../../../../shared/us-core-profiles';
import { sendNotification } from '../../../../shared/notifications';
import { encryptPHI, decryptPHI, isPhiCiphertext } from '../../../../shared/kms-crypto';
import { publishEvent, EventType } from '../../../../shared/event-bus';
import { TABLE_NAMES, setting, requiredResourceName } from '../../../../shared/settings';
import { PAYABLE_BILL_STATUSES } from '../../../../shared/billing-status';
import { ERASED_MARKER, patientErasureConfirmed } from '../../../../shared/erasure';
import { DISPENSED_STATUSES, DISPENSE_EVIDENCE, lastHandover, observedPrescriptionCondition } from '../../../../shared/prescription-handover';
import { findPrescriptionBills, type LedgerRow as Row } from '../../../../shared/prescription-ledger';
import { canListPrescriptions, isApprovedClinician, isApprovedPrescriber, isConditionalFailure, isPrescriptionPatient, isWriteConflict } from './prescription-access';

const router = Router();
const pdfGen = new PDFGenerator();
const prescriptionsTable = () => requiredResourceName("TABLE_PRESCRIPTIONS");
const TABLE_DRUGS = TABLE_NAMES.drugInteractions;
const transactionTable = () => requiredResourceName("TABLE_TRANSACTIONS");
const graphTable = () => requiredResourceName("TABLE_GRAPH");
const TABLE_ALLERGIES = setting("TABLE_ALLERGIES");


const DEFAULT_PHARMACY = setting("DEFAULT_PHARMACY_ID");

// Prescription lifecycle states. These are protocol values: the booking-service payment webhook and the web
// client use the same literals, so a change here must be made there too.
const RX_STATUS = {
    ISSUED: "ISSUED",
    PENDING: "PENDING",
    REFILL_REQUESTED: "REFILL_REQUESTED",
    READY_FOR_PICKUP: "READY_FOR_PICKUP",
    DISPENSED: "DISPENSED",
    PICKED_UP: "PICKED_UP", // legacy synonym of DISPENSED still read by older clients
    CANCELLED: "CANCELLED",
} as const;

// 🟢 COMPILER FIX: Safely parse headers to prevent "string | string[]" build failures
const extractRegion = (req: Request): string => requestJurisdiction(req);

// --- LOGIC RESTORATION: Drug Interaction Check (Now GDPR Compliant) ---
/** Throws when the interaction table cannot be read: "no interaction found" must mean that it was looked up. */
const checkInteractionSeverity = async (medication: string, region: string): Promise<'MAJOR' | 'MODERATE' | 'NONE'> => {
    const { Item } = await getRegionalClient(region).send(new GetCommand({ TableName: TABLE_DRUGS, Key: { drugName: medication } }));
    return Item?.severity === 'MAJOR' || Item?.severity === 'MODERATE' ? Item.severity : 'NONE';
};

/**
 * Emails the patient about a new prescription. The stored email and the stored doctor name are KMS-encrypted (T8-80),
 * so both are decrypted here; the request's doctorName is never trusted for the notice. A value that cannot be
 * decrypted skips the email (or the name) instead of sending ciphertext. Never throws.
 */
export async function notifyPrescriptionIssued(docClient: ReturnType<typeof getRegionalClient>, region: string,
    rx: { patientId: string; doctorId: string; prescriptionId: string; medication: string }): Promise<void> {
    try {
        const [patientRes, doctorRes] = await Promise.all([
            docClient.send(new GetCommand({ TableName: requiredResourceName("TABLE_PATIENTS"), Key: { patientId: rx.patientId }, ProjectionExpression: "email" })),
            docClient.send(new GetCommand({ TableName: setting("DYNAMO_TABLE"), Key: { doctorId: rx.doctorId }, ProjectionExpression: "#n", ExpressionAttributeNames: { "#n": "name" } })),
        ]);
        const storedEmail = typeof patientRes.Item?.email === 'string' ? patientRes.Item.email : '';
        if (!storedEmail) return;
        const { email } = await decryptPHI({ email: storedEmail }, region);
        if (!email || isPhiCiphertext(email) || !email.includes('@')) return;
        const storedName = typeof doctorRes.Item?.name === 'string' ? doctorRes.Item.name : '';
        const doctorName = await decryptPHI({ name: storedName }, region).then(decrypted => decrypted.name, () => '');
        const prescriber = doctorName && !isPhiCiphertext(doctorName) ? `Dr. ${doctorName}` : 'your doctor';
        await sendNotification({
            type: 'PRESCRIPTION_ISSUED',
            recipientEmail: email,
            subject: 'New Prescription Issued',
            message: `A new prescription for ${rx.medication} has been issued by ${prescriber}. Prescription ID: ${rx.prescriptionId}.`,
            region,
            metadata: { prescriptionId: rx.prescriptionId, medication: rx.medication },
        });
    } catch (notifErr: any) {
        safeError("Prescription notification failed", { error: notifErr?.name ?? 'UnknownError' });
    }
}

/**
 * The patient and prescriber names that go on a signed prescription, from the stored profiles. The request's names are
 * never used: a browser sent placeholders and undecrypted values there. An unreadable name stops the prescription.
 */
export async function prescriptionParties(docClient: ReturnType<typeof getRegionalClient>, region: string,
    ids: { patientId: string; doctorId: string }): Promise<{ patientName: string; doctorName: string } | 'PATIENT_NOT_FOUND' | 'NAME_UNAVAILABLE'> {
    const [patient, doctor] = await Promise.all([
        docClient.send(new GetCommand({ TableName: requiredResourceName("TABLE_PATIENTS"), Key: { patientId: ids.patientId }, ProjectionExpression: "patientId, #n, #s, erasure, erasureApproval", ExpressionAttributeNames: { "#n": "name", "#s": "status" } })),
        docClient.send(new GetCommand({ TableName: setting("DYNAMO_TABLE"), Key: { doctorId: ids.doctorId }, ProjectionExpression: "#n", ExpressionAttributeNames: { "#n": "name" } })),
    ]);
    // An erased patient's name is a marker, and nothing new is signed while the erasure runs.
    if (!patient.Item || patientErasureConfirmed(patient.Item)) return 'PATIENT_NOT_FOUND';
    const readable = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && !isPhiCiphertext(value);
    const stored = { patientName: patient.Item.name, doctorName: doctor.Item?.name };
    if (typeof stored.patientName !== 'string' || typeof stored.doctorName !== 'string') return 'NAME_UNAVAILABLE';
    const names = await decryptPHI(stored, region);
    return readable(names.patientName) && readable(names.doctorName)
        ? { patientName: names.patientName, doctorName: names.doctorName } : 'NAME_UNAVAILABLE';
}

/** Most refills one prescription may allow (one year of monthly refills). */
const MAX_REFILLS = 12;

// --- CONTROLLER METHODS ---

// POST /clinical/prescriptions
export const createPrescription = async (req: Request, res: Response) => {
    const userRegion = extractRegion(req);
    const docClient = getRegionalClient(userRegion);
    const medicationRaw = req.body.medication || "";
    const medication = medicationRaw.trim().toLowerCase();
    const authUser = (req as any).user;
    const { doctorId, patientId, dosage, instructions } = req.body;

    if (!doctorId || !medication || !patientId) return res.status(400).json({ error: "Missing fields" });

    if (authUser.sub !== doctorId) return res.status(403).json({ error: "HIPAA Violation: Unauthorized." });
    // The doctor role is granted at sign-up, before approval: only an approved doctor who treats this patient may sign.
    let mayPrescribe: boolean;
    try {
        mayPrescribe = authUser.isDoctor === true && await canListPrescriptions(authUser, { patientId }, userRegion, graphTable());
    } catch (accessErr: any) {
        safeError("Prescriber check failed", { error: accessErr?.name ?? 'UnknownError' });
        return res.status(503).json({ error: "Your prescribing access could not be checked, so nothing was signed. Try again later." });
    }
    if (!mayPrescribe) {
        await writeAuditLog(authUser.sub, patientId, "PRESCRIPTION_DENIED", "Not an approved doctor treating this patient", { region: userRegion, ipAddress: req.ip });
        return res.status(403).json({ error: "Only an approved doctor who treats this patient can prescribe." });
    }
    // 0 is a real order; without a number no refill is allowed.
    const refills = [undefined, ''].includes(req.body.refills) ? 0 : Number(req.body.refills);
    if (!Number.isInteger(refills) || refills < 0 || refills > MAX_REFILLS) return res.status(400).json({ error: `Refills must be a whole number from 0 to ${MAX_REFILLS}.` });
    const checkUnavailable = (check: string, error: any) => {
        safeError("Prescription safety check failed", { check, error: error?.name ?? 'UnknownError' });
        return res.status(503).json({ error: "A safety check (allergies, interactions or current medicines) could not run, so nothing was signed. Try again later." });
    };

    let parties: Awaited<ReturnType<typeof prescriptionParties>>;
    try {
        parties = await prescriptionParties(docClient, userRegion, { patientId, doctorId });
    } catch (nameErr: any) {
        safeError("Prescription names could not be read", { error: nameErr?.name ?? 'UnknownError' });
        parties = 'NAME_UNAVAILABLE';
    }
    if (parties === 'PATIENT_NOT_FOUND') return res.status(404).json({ error: "Patient not found" });
    if (parties === 'NAME_UNAVAILABLE') return res.status(503).json({ error: "The patient or prescriber name could not be read, so nothing was signed. Try again later." });
    const { patientName, doctorName } = parties;

    // ─── Allergy Cross-Check ─────────────────────────────────────────────────
    try {
        const allergyResult = await docClient.send(new QueryCommand({
            TableName: TABLE_ALLERGIES,
            KeyConditionExpression: 'patientId = :pid',
            ExpressionAttributeValues: { ':pid': patientId },
        }));

        const allergies = allergyResult.Items || [];
        for (const allergy of allergies) {
            const substances: string[] = [];
            // Collect substance names from the allergy record
            if (allergy.substance) substances.push(String(allergy.substance).toLowerCase());
            if (allergy.substanceName) substances.push(String(allergy.substanceName).toLowerCase());
            if (allergy.resource?.code?.coding) {
                for (const coding of allergy.resource.code.coding) {
                    if (coding.display) substances.push(String(coding.display).toLowerCase());
                    if (coding.code) substances.push(String(coding.code).toLowerCase());
                }
            }
            if (allergy.resource?.code?.text) {
                substances.push(String(allergy.resource.code.text).toLowerCase());
            }

            const matched = substances.some(s => medication.includes(s) || s.includes(medication));
            if (matched) {
                await writeAuditLog(authUser.sub, patientId, "PRESCRIPTION_ALLERGY_BLOCK",
                    `Blocked prescription of ${medication} due to known allergy: ${allergy.substance || allergy.substanceName || 'unknown'}`,
                    { region: userRegion, ipAddress: req.ip }
                );
                return res.status(409).json({
                    error: "Patient allergy conflict detected",
                    severity: "ALLERGY",
                    medication,
                    allergen: allergy.substance || allergy.substanceName || 'unknown',
                    message: `Patient has a documented allergy to ${allergy.substance || allergy.substanceName || 'a related substance'}. Prescribing is blocked. Review allergies or choose an alternative.`,
                });
            }
        }
    } catch (allergyErr: any) {
        return checkUnavailable('allergies', allergyErr);
    }

    // 🟢 FIX #2: Check drug interaction severity BEFORE creating prescription
    const interactionWarnings: string[] = [];
    try {
        const interactionSeverity = await checkInteractionSeverity(medication, userRegion);
        if (interactionSeverity === "MAJOR") {
            publishEvent(EventType.DRUG_INTERACTION_DETECTED, { doctorId: authUser.sub, patientId, medication, severity: "MAJOR" }, userRegion).catch(() => {});
            return res.status(409).json({
                error: "Severe drug interaction detected",
                severity: "MAJOR",
                medication,
                message: "This medication has a MAJOR interaction on file. Prescribing is blocked. Review interactions or choose an alternative."
            });
        }
        if (interactionSeverity === "MODERATE") {
            interactionWarnings.push(`Moderate interaction detected for ${medication}. Proceed with caution.`);
        }
    } catch (interactionErr: any) {
        return checkUnavailable('interactions', interactionErr);
    }

    // ─── Medication Reconciliation: Drug Class Conflict Check ────────────────
    try {
        const activeRxResult = await docClient.send(new QueryCommand({
            TableName: prescriptionsTable(),
            IndexName: "PatientIndex",
            KeyConditionExpression: "patientId = :pid",
            ExpressionAttributeValues: { ":pid": patientId },
        }));

        const activeMeds = (activeRxResult.Items || []).filter((rx: any) => rx.status === 'active' || rx.status === 'ISSUED');

        // Critical class conflict pairs
        const CRITICAL_CONFLICTS: [string[], string[]][] = [
            [['oxycodone', 'hydrocodone', 'morphine', 'fentanyl', 'tramadol', 'codeine', 'methadone'], ['alprazolam', 'lorazepam', 'diazepam', 'clonazepam', 'temazepam']], // Opioid + Benzo
            [['lisinopril', 'enalapril', 'ramipril', 'captopril', 'benazepril'], ['losartan', 'valsartan', 'irbesartan', 'candesartan', 'olmesartan']], // ACE + ARB
            [['warfarin', 'apixaban', 'rivaroxaban', 'dabigatran', 'edoxaban', 'heparin', 'enoxaparin'], ['warfarin', 'apixaban', 'rivaroxaban', 'dabigatran', 'edoxaban', 'heparin', 'enoxaparin']], // Multiple anticoagulants
        ];
        const CRITICAL_LABELS = ['Opioid + Benzodiazepine', 'ACE Inhibitor + ARB', 'Multiple Anticoagulants'];

        // Moderate conflict pairs
        const MODERATE_CONFLICTS: [string[], string[]][] = [
            [['ibuprofen', 'naproxen', 'celecoxib', 'diclofenac', 'meloxicam', 'indomethacin'], ['warfarin', 'apixaban', 'rivaroxaban', 'dabigatran', 'edoxaban', 'heparin', 'enoxaparin']], // NSAID + Anticoagulant
            [['fluoxetine', 'sertraline', 'escitalopram', 'citalopram', 'paroxetine'], ['fluoxetine', 'sertraline', 'escitalopram', 'citalopram', 'paroxetine']], // Multiple SSRIs
        ];
        const MODERATE_LABELS = ['NSAID + Anticoagulant', 'Multiple SSRIs'];

        const classifyMed = (name: string, classList: string[]) => classList.some(c => name.includes(c));

        for (const existingRx of activeMeds) {
            const existingMed = (existingRx.medication || '').trim().toLowerCase();
            if (!existingMed) continue;

            // Check critical conflicts
            for (let i = 0; i < CRITICAL_CONFLICTS.length; i++) {
                const [classA, classB] = CRITICAL_CONFLICTS[i];
                const newInA = classifyMed(medication, classA);
                const existingInB = classifyMed(existingMed, classB);
                const newInB = classifyMed(medication, classB);
                const existingInA = classifyMed(existingMed, classA);

                if ((newInA && existingInB) || (newInB && existingInA)) {
                    await writeAuditLog(authUser.sub, patientId, "PRESCRIPTION_CLASS_CONFLICT_BLOCK",
                        `Blocked: ${medication} conflicts with active ${existingMed} (${CRITICAL_LABELS[i]})`,
                        { region: userRegion, ipAddress: req.ip }
                    );
                    return res.status(409).json({
                        error: "Critical medication class conflict detected",
                        severity: "CRITICAL",
                        conflictType: CRITICAL_LABELS[i],
                        newMedication: medication,
                        existingMedication: existingMed,
                        message: `${CRITICAL_LABELS[i]} conflict: prescribing ${medication} is blocked due to active prescription for ${existingMed}.`,
                    });
                }
            }

            // Check moderate conflicts
            for (let i = 0; i < MODERATE_CONFLICTS.length; i++) {
                const [classA, classB] = MODERATE_CONFLICTS[i];
                const newInA = classifyMed(medication, classA);
                const existingInB = classifyMed(existingMed, classB);
                const newInB = classifyMed(medication, classB);
                const existingInA = classifyMed(existingMed, classA);

                if ((newInA && existingInB) || (newInB && existingInA)) {
                    interactionWarnings.push(`${MODERATE_LABELS[i]} warning: ${medication} with active ${existingMed}. Proceed with caution.`);
                }
            }
        }
    } catch (reconErr: any) {
        return checkUnavailable('current medicines', reconErr);
    }

    try {
        const invData = await docClient.send(new GetCommand({
            TableName: TABLE_NAMES.inventory,
            Key: { pharmacyId: req.body.pharmacyId || DEFAULT_PHARMACY, drugId: medication }
        }));
        const realPrice = invData.Item?.price || 15.00;
        const prescriptionId = uuidv4();
        const timestamp = new Date().toISOString();
        let encryptedPatientName: string;
        let encryptedDoctorName: string;
        try {
            const encryptedNames = await encryptPHI({ patientName, doctorName }, userRegion);
            encryptedPatientName = encryptedNames.patientName;
            encryptedDoctorName = encryptedNames.doctorName;
        } catch (encErr: any) {
            throw new Error('PHI_ENCRYPTION_UNAVAILABLE', { cause: encErr });
        }
        const rxData = { prescriptionId, patientName: encryptedPatientName, doctorName: encryptedDoctorName, medication, dosage, instructions, timestamp, price: realPrice, refillsRemaining: refills, paymentStatus: "UNPAID" };
        const { pdfUrl, signature } = await pdfGen.generatePrescriptionPDF({ ...rxData, patientName, doctorName }, userRegion);
        const fhirResource = {
            resourceType: "MedicationRequest",
            id: prescriptionId,
            status: "active",
            intent: "order",
            medicationCodeableConcept: { coding: [{ system: "http://www.nlm.nih.gov/research/umls/rxnorm", code: medication, display: medicationRaw }] },
            subject: { reference: `Patient/${patientId}` },
            requester: { reference: `Practitioner/${doctorId}` },
            authoredOn: timestamp,
            dosageInstruction: [{ text: `${dosage} - ${instructions}`, timing: { code: { text: dosage } }, doseAndRate: [{ type: { text: "ordered" } }] }],
            dispenseRequest: { numberOfRepeatsAllowed: refills },
        };

        // ─── Gap #2 FIX: US Core validation before write ─────────────────
        const validation = validateUSCore(fhirResource);
        if (!validation.valid) {
            return res.status(422).json({
                error: 'US Core MedicationRequest validation failed',
                profile: validation.profile,
                issues: validation.errors,
            });
        }

        // 🟢 ATOMIC TRANSACTION: Solves Data Integrity Violation
        await docClient.send(new TransactWriteCommand({
            TransactItems: [
                { Put: { TableName: transactionTable(), Item: { billId: uuidv4(), referenceId: prescriptionId, patientId, doctorId, amount: realPrice, status: "PENDING", type: "PHARMACY", createdAt: timestamp } } },
                { Put: { TableName: prescriptionsTable(), Item: { ...rxData, doctorId, patientId, signature, status: "ISSUED", pdfUrl: pdfUrl.split("?")[0], isLocked: true, resource: fhirResource } } },
                { Put: { TableName: graphTable(), Item: { PK: `PATIENT#${patientId}`, SK: `DRUG#${medication}`, relationship: "takesMedication", lastInteraction: timestamp } } }
            ]
        }));

        await writeAuditLog(authUser.sub, patientId, "ISSUE_PRESCRIPTION", `Medication: ${medication}, ID: ${prescriptionId}`, {
            region: userRegion,
            ipAddress: req.ip
        });

        // Fire-and-forget prescription notification to patient
        notifyPrescriptionIssued(docClient, userRegion, { patientId, doctorId, prescriptionId, medication: medicationRaw }).catch(() => {});

        // Event bus: prescription issued
        publishEvent(EventType.PRESCRIPTION_ISSUED, { prescriptionId, doctorId: authUser.sub, patientId, medication }, userRegion).catch(() => {});

        const response: any = { message: "Prescription Issued", prescriptionId, downloadUrl: pdfUrl };
        if (interactionWarnings.length > 0) {
            response.warnings = interactionWarnings;
        }
        res.json(response);
    } catch (error: any) { safeError("Prescription request failed", error); res.status(500).json({ error: "The prescription request failed" }); }
};

export const getPrescriptions = async (req: Request, res: Response) => {
    const docClient = getRegionalClient(extractRegion(req));
    const patientId = (req.query.patientId || req.query.patient || req.query.subject) as string | undefined;
    const doctorId = (req.query.doctorId || req.query.requester) as string | undefined;
    if (!patientId && !doctorId) return res.status(400).json({ error: "ID required" });
    // One subject per request: the authorized subject must be exactly the one that is queried.
    if (patientId && doctorId) return res.status(400).json({ error: "Provide either a patient or a doctor identifier, not both" });

    res.set('Cache-Control', 'no-store');
    try {
        if (!await canListPrescriptions((req as any).user ?? {}, { patientId, doctorId }, extractRegion(req), graphTable())) {
            return res.status(403).json({ error: "Prescription access is not authorized" });
        }
    } catch (authErr) {
        safeError("Prescription access check failed", authErr);
        return res.status(503).json({ error: "Prescription access verification is temporarily unavailable" });
    }

    try {
        const params: any = { TableName: prescriptionsTable(), IndexName: patientId ? "PatientIndex" : "DoctorIndex", KeyConditionExpression: patientId ? "patientId = :id" : "doctorId = :id", ExpressionAttributeValues: { ":id": patientId || doctorId } };
        const data = await docClient.send(new QueryCommand(params));
        const userRegion = extractRegion(req);
        const enhancedPrescriptions = await Promise.all((data.Items || []).map(async (rx: any) => {
            try {
                // Decrypt PHI names
                if (rx.patientName || rx.doctorName) {
                    const decrypted = await decryptPHI({ patientName: rx.patientName || '', doctorName: rx.doctorName || '' }, userRegion);
                    rx.patientName = decrypted.patientName;
                    rx.doctorName = decrypted.doctorName;
                }
            } catch (decErr) { /* Migration-safe: plaintext passes through */ }
            try {
                // 🟢 SCOPE FIX: Changed 'medication' to 'rx.medication'
                const inv = await docClient.send(new GetCommand({ TableName: TABLE_NAMES.inventory, Key: { pharmacyId: DEFAULT_PHARMACY, drugId: rx.medication } }));
                return { ...rx, liveStock: inv.Item?.stock ?? 0, livePrice: inv.Item?.price ?? rx.price };
            } catch (e) { return { ...rx, liveStock: 0, livePrice: rx.price }; }
        }));
        res.json({
            resourceType: "Bundle",
            type: "searchset",
            total: enhancedPrescriptions.length,
            entry: enhancedPrescriptions.map((rx: any) => ({ resource: rx.resource || rx })),
            prescriptions: enhancedPrescriptions
        });
    } catch (err: any) { safeError("Prescription request failed", err); res.status(500).json({ error: "The prescription request failed" }); }
};

// A refill follows a hand-over, or a legacy refill request the retired pharmacy service recorded.
const REFILLABLE_FROM: readonly string[] = [...DISPENSED_STATUSES, RX_STATUS.REFILL_REQUESTED];
/** A refill bill is named after the refills remaining before it, so a replayed or concurrent request cannot bill twice. */
const refillBillId = (prescriptionId: string, remainingBeforeRefill: number) => `refill-${prescriptionId}-${remainingBeforeRefill}`;

type DocClient = ReturnType<typeof getRegionalClient>;

/**
 * Pins a refill write to what its decision read: the hand-over evidence, the cancellation state and the patient not
 * having been erased, so a concurrent dispense, cancel or erasure fails it.
 */
const observedRefillCondition = (rx: Row) => observedPrescriptionCondition(rx, [...DISPENSE_EVIDENCE, "patientName"]);

type RefillPlan =
    | { kind: "bill" }
    | { kind: "restore"; paymentStatus: "PAID" | "UNPAID"; openBill: Row }
    | { kind: "review"; error: string };

const BILLING_REVIEW = "This prescription's billing needs review before a refill can be approved.";

/**
 * Decides what a refill request means from the prescription and its ledger, and refuses anything it cannot prove.
 *
 * A dispensed prescription may be refilled only while no bill is outstanding, so it never carries two payable bills.
 *
 * REFILL_REQUESTED rows were written by the retired pharmacy Lambda and the old unguarded status update, without a
 * bill, a count or a status check, so the flag can sit on a fill that was billed but never collected. Dispense
 * timestamps are never cleared, so they date only the LAST hand-over. A single bill created after it is the
 * uncollected fill and is restored with that bill's payment state; a hand-over with no later bill is a genuine refill.
 * Refunded, disputed, cancelled, review-flagged or undated bills, several open bills, an unpaid bill from before the
 * hand-over, or no bill at all (pre-ledger rows) go to a person: none of them proves a payment for this fill.
 */
const planRefill = (rx: Row, bills: Row[]): RefillPlan => {
    const payable = bills.filter(bill => PAYABLE_BILL_STATUSES.includes(bill.status));
    if (rx.status !== RX_STATUS.REFILL_REQUESTED) {
        return payable.length > 0
            ? { kind: "review", error: "Settle the outstanding bill for this prescription in Billing before requesting a refill." }
            : { kind: "bill" };
    }
    const clean = bills.length > 0 && bills.every(bill =>
        (bill.status === "PAID" || PAYABLE_BILL_STATUSES.includes(bill.status)) &&
        bill.reviewReason === undefined && typeof bill.createdAt === "string");
    if (!clean) return { kind: "review", error: BILLING_REVIEW };
    const handover = lastHandover(rx);
    if (handover !== undefined && payable.some(bill => bill.createdAt <= handover)) return { kind: "review", error: BILLING_REVIEW };
    const open = bills.filter(bill => handover === undefined || bill.createdAt > handover);
    if (open.length === 1) return { kind: "restore", paymentStatus: open[0].status === "PAID" ? "PAID" : "UNPAID", openBill: open[0] };
    if (open.length === 0 && handover !== undefined) return { kind: "bill" };
    return { kind: "review", error: BILLING_REVIEW };
};

/** Restores the uncollected fill in one transaction; its bill must still be in the state it was classified by. */
const restoreUncollectedFill = (docClient: DocClient, rx: Row, plan: Extract<RefillPlan, { kind: "restore" }>) => {
    const pinned = observedRefillCondition(rx);
    const transactItems: NonNullable<TransactWriteCommandInput["TransactItems"]> = [{ Update: {
        TableName: prescriptionsTable(), Key: { prescriptionId: rx.prescriptionId },
        UpdateExpression: "SET #s = :issued, paymentStatus = :paymentStatus, updatedAt = :now",
        ConditionExpression: `#s = :refillRequested AND ${pinned.expression}`,
        ExpressionAttributeNames: { "#s": "status", ...pinned.names },
        ExpressionAttributeValues: {
            ":issued": RX_STATUS.ISSUED, ":paymentStatus": plan.paymentStatus, ":refillRequested": RX_STATUS.REFILL_REQUESTED,
            ":now": new Date().toISOString(), ...pinned.values,
        },
    } }];
    transactItems.push({ ConditionCheck: {
        TableName: transactionTable(), Key: { billId: plan.openBill.billId },
        ConditionExpression: "#s = :observedBill",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":observedBill": plan.openBill.status },
    } });
    return docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
};

export const requestRefill = async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);
    const { prescriptionId } = req.body;
    const authUser = (req as any).user;

    try {
        const rxRes = await docClient.send(new GetCommand({ TableName: prescriptionsTable(), Key: { prescriptionId }, ConsistentRead: true }));
        const rx = rxRes.Item;
        if (!rx) return res.status(404).json({ error: "Prescription not found" });
        if (!isPrescriptionPatient(authUser, rx) && !await isApprovedPrescriber(authUser, rx, region)) {
            return res.status(403).json({ error: "Only the patient or the prescribing clinician can request this refill." });
        }

        // A cancelled prescription is refused with that reason whatever status it carries.
        if (rx.cancelledAt !== undefined) {
            return res.status(409).json({ error: "This prescription was cancelled. Issue a new prescription instead." });
        }
        // REFILL_REQUESTED rows come from the retired pharmacy service, which neither billed nor counted the refill
        // and did not check that the previous fill had been handed over.
        if (!REFILLABLE_FROM.includes(rx.status)) {
            return res.status(409).json({ error: "A refill can be requested after the current fill has been dispensed." });
        }
        // Erasure anonymises the prescription and its bills, so the ledger can no longer be read for this patient.
        if (rx.patientName === ERASED_MARKER) {
            return res.status(409).json({ error: "This patient's records were anonymised by an erasure request. Issue a new prescription if care continues." });
        }
        const plan = planRefill(rx, await findPrescriptionBills(docClient, transactionTable(), rx.patientId, prescriptionId));
        if (plan.kind === "review") return res.status(409).json({ error: plan.error });
        if (plan.kind === "restore") {
            await restoreUncollectedFill(docClient, rx, plan);
            await writeAuditLog(authUser.sub, rx.patientId, "RESTORE_UNCOLLECTED_FILL", `Uncollected fill for ${prescriptionId} restored`, { region, ipAddress: req.ip });
            return res.json({ message: "Previous fill restored", status: RX_STATUS.ISSUED, paymentStatus: plan.paymentStatus });
        }

        const remaining = Number(rx.refillsRemaining);
        if (!Number.isInteger(remaining) || remaining <= 0) return res.status(400).json({ error: "No refills remaining" });

        // One refill per observed count: the condition rejects replays and concurrent duplicates, and the
        // bill id is derived from that count so a duplicate can never create a second charge.
        const now = new Date().toISOString();
        const pinned = observedRefillCondition(rx);
        await docClient.send(new TransactWriteCommand({
            TransactItems: [
                { Update: {
                    TableName: prescriptionsTable(), Key: { prescriptionId },
                    UpdateExpression: "SET #s = :pending, paymentStatus = :unpaid, refillsRemaining = refillsRemaining - :one, updatedAt = :now",
                    ConditionExpression: `refillsRemaining = :expected AND #s = :observed AND ${pinned.expression}`,
                    ExpressionAttributeNames: { "#s": "status", ...pinned.names },
                    ExpressionAttributeValues: {
                        ":pending": RX_STATUS.PENDING, ":unpaid": "UNPAID", ":one": 1, ":now": now, ":expected": remaining, ":observed": rx.status,
                        ...pinned.values,
                    },
                } },
                { Put: {
                    TableName: transactionTable(),
                    Item: { billId: refillBillId(prescriptionId, remaining), referenceId: prescriptionId, patientId: rx.patientId, doctorId: rx.doctorId, amount: rx.price, status: "PENDING", type: "PHARMACY", createdAt: now },
                    ConditionExpression: "attribute_not_exists(billId)",
                } },
            ]
        }));
        await writeAuditLog(authUser.sub, rx.patientId, "REQUEST_REFILL", `Refill for ${prescriptionId} processed`, { region, ipAddress: req.ip });
        return res.json({ message: "Refill authorized", status: RX_STATUS.PENDING });
    } catch (e: any) {
        if (isConditionalFailure(e)) {
            return res.status(409).json({ error: "This prescription changed while the refill was being requested. Sync to see its current state." });
        }
        safeError("Refill request failed", e);
        res.status(500).json({ error: "Refill request failed" });
    }
};

/**
 * Prescriber declines a refill the patient requested (T3-12, option A1). A refill is billed when it is requested, so it
 * can only be declined while its bill has never been sent to the payment provider: a bill with a payment attempt or
 * intent may still be charged, and money already captured goes through cancellation and refund review instead.
 * One transaction returns the prescription to the dispensed fill it came from and cancels the refill bill; each write
 * is pinned to what was read, so a payment, cancellation, dispense or erasure that lands meanwhile fails it (409).
 * Decision (owner default, 2026-12-12): the refill the request used is NOT restored. Restoring it would make the next
 * request reuse this bill's id (bill ids derive from the count). While refills remain the patient may ask again; to end
 * them the prescriber declines the new request and cancels the prescription, or issues a new one. A payment that still arrives for the cancelled bill is recorded and flagged for refund review
 * by the payment webhook (PRESCRIPTION_NOT_PAYABLE), never dispensed.
 */
export const denyRefill = async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);
    const { prescriptionId } = req.body;
    const authUser = (req as any).user;

    try {
        const rx = (await docClient.send(new GetCommand({ TableName: prescriptionsTable(), Key: { prescriptionId }, ConsistentRead: true }))).Item;
        if (!rx) return res.status(404).json({ error: "Prescription not found" });
        if (!await isApprovedPrescriber(authUser, rx, region)) {
            return res.status(403).json({ error: "Only the prescribing clinician can decline this refill." });
        }
        if (rx.cancelledAt !== undefined) {
            return res.status(409).json({ error: "This prescription was cancelled. There is no refill to decline." });
        }
        if (rx.status !== RX_STATUS.PENDING) {
            return res.status(409).json({ error: "Only a refill that is awaiting payment can be declined." });
        }
        const remaining = rx.refillsRemaining;
        if (typeof remaining !== "number" || !Number.isInteger(remaining) || remaining < 0) {
            return res.status(409).json({ error: BILLING_REVIEW });
        }
        const billId = refillBillId(prescriptionId, remaining + 1);
        const bill = (await docClient.send(new GetCommand({ TableName: transactionTable(), Key: { billId }, ConsistentRead: true }))).Item;
        if (!bill || bill.referenceId !== prescriptionId || bill.patientId !== rx.patientId) {
            return res.status(409).json({ error: BILLING_REVIEW });
        }
        if (!PAYABLE_BILL_STATUSES.includes(bill.status) || bill.reviewReason !== undefined
            || bill.paymentAttemptId !== undefined || bill.paymentIntentId !== undefined) {
            return res.status(409).json({ error: "A payment for this refill has already started. Cancel the prescription instead so the payment is reviewed for a refund." });
        }

        const now = new Date().toISOString();
        const pinned = observedRefillCondition(rx);
        await docClient.send(new TransactWriteCommand({
            TransactItems: [
                { Update: {
                    TableName: prescriptionsTable(), Key: { prescriptionId },
                    UpdateExpression: "SET #s = :dispensed, refillDeniedAt = :now, refillDeniedBy = :by, updatedAt = :now",
                    ConditionExpression: `#s = :pending AND refillsRemaining = :observedRefills AND ${pinned.expression}`,
                    ExpressionAttributeNames: { "#s": "status", ...pinned.names },
                    ExpressionAttributeValues: {
                        ":dispensed": RX_STATUS.DISPENSED, ":now": now, ":by": authUser.sub,
                        ":pending": RX_STATUS.PENDING, ":observedRefills": remaining, ...pinned.values,
                    },
                } },
                { Update: {
                    TableName: transactionTable(), Key: { billId },
                    UpdateExpression: "SET #s = :cancelled, updatedAt = :now, cancelReason = :reason",
                    // Never over a bill whose payment has started (pay reserves paymentAttemptId before charging).
                    ConditionExpression: "#s = :observedBill AND attribute_not_exists(paymentAttemptId) AND attribute_not_exists(paymentIntentId) AND attribute_not_exists(reviewReason)",
                    ExpressionAttributeNames: { "#s": "status" },
                    ExpressionAttributeValues: { ":cancelled": "CANCELLED", ":now": now, ":reason": "REFILL_DENIED", ":observedBill": bill.status },
                } },
            ],
        }));

        await writeAuditLog(authUser.sub, rx.patientId, "DENY_REFILL", `Refill for ${prescriptionId} declined; bill ${billId} cancelled`, { region, ipAddress: req.ip });
        notifyRefillDenied(docClient, region, { patientId: rx.patientId, prescriptionId, medication: rx.medication }).catch(() => {});
        return res.json({ message: "Refill declined", prescriptionId, status: RX_STATUS.DISPENSED, refillDeniedAt: now });
    } catch (e: any) {
        if (isConditionalFailure(e)) {
            return res.status(409).json({ error: "This prescription or its refill bill changed while the refill was being declined. Sync to see its current state." });
        }
        // Another write on the same prescription or bill was in progress; nothing was changed.
        if (isWriteConflict(e)) return res.status(409).json({ error: "This prescription or its refill bill is being changed right now. Sync and try again." });
        safeError("Refill denial failed", e);
        res.status(500).json({ error: "Refill denial failed" });
    }
};

/** Tells the patient their refill was declined. The stored email is KMS-encrypted; failures are logged, never thrown. */
async function notifyRefillDenied(docClient: ReturnType<typeof getRegionalClient>, region: string,
    rx: { patientId: string; prescriptionId: string; medication?: string }): Promise<void> {
    try {
        const patient = (await docClient.send(new GetCommand({
            TableName: requiredResourceName("TABLE_PATIENTS"), Key: { patientId: rx.patientId }, ProjectionExpression: "email",
        }))).Item;
        const storedEmail = typeof patient?.email === 'string' ? patient.email : '';
        if (!storedEmail) return;
        const { email } = await decryptPHI({ email: storedEmail }, region);
        if (!email || isPhiCiphertext(email) || !email.includes('@')) return;
        await sendNotification({
            type: 'GENERAL',
            recipientEmail: email,
            subject: 'Refill request declined',
            message: `Your prescriber declined the refill for ${rx.medication || 'your medication'} (prescription ${rx.prescriptionId}). You have not been charged for it. Contact your doctor before requesting it again if you still need this medication.`,
            region,
            metadata: { prescriptionId: rx.prescriptionId },
        });
    } catch (notifyErr: any) {
        safeError("Refill denial notice failed", { prescriptionId: rx.prescriptionId, error: notifyErr?.name ?? 'UnknownError' });
    }
}

export const generateQR = async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);
    const authUser = (req as any).user;
    const { prescriptionId } = req.body;
    // A refill (PENDING) becomes collectable only when the payment webhook marks it READY_FOR_PICKUP, so a legacy
    // refill that still carries its previous fill's PAID flag cannot skip the refill bill.
    const pickupEligible: string[] = [RX_STATUS.ISSUED, RX_STATUS.READY_FOR_PICKUP];

    try {
        const rx = (await docClient.send(new GetCommand({ TableName: prescriptionsTable(), Key: { prescriptionId }, ConsistentRead: true }))).Item;
        if (!rx) return res.status(404).json({ error: "Prescription not found" });
        if (!isPrescriptionPatient(authUser, rx) && !await isApprovedPrescriber(authUser, rx, region)) {
            return res.status(403).json({ error: "Only the patient or the prescribing clinician can generate this pickup code." });
        }
        if (rx.paymentStatus !== 'PAID') {
            return res.status(402).json({
                error: "Payment Required",
                message: "Please pay for this medication before generating a pickup code."
            });
        }
        if (!pickupEligible.includes(rx.status)) {
            return res.status(409).json({ error: `A pickup code cannot be generated while the prescription is ${rx.status}.` });
        }

        // The condition keeps a dispensed or cancelled fill from being reopened by a concurrent writer.
        await docClient.send(new UpdateCommand({
            TableName: prescriptionsTable(),
            Key: { prescriptionId },
            UpdateExpression: "SET #status = :ready",
            ConditionExpression: "paymentStatus = :paid AND #status IN (:issued, :ready)",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":ready": RX_STATUS.READY_FOR_PICKUP, ":paid": "PAID", ":issued": RX_STATUS.ISSUED }
        }));

        await writeAuditLog(authUser.sub, rx.patientId, "GENERATE_QR", `Pickup code generated for ${prescriptionId}`, { region, ipAddress: req.ip });
        res.json({ qrPayload: `PICKUP-${prescriptionId}` });
    } catch (e: any) {
        if (isConditionalFailure(e)) return res.status(409).json({ error: "The prescription changed. Refresh before generating a pickup code." });
        safeError("QR Generation Error:", e);
        res.status(500).json({ error: "Pickup code generation failed" });
    }
};

export const fulfillPrescription = async (req: Request, res: Response) => {
    const docClient = getRegionalClient(extractRegion(req));
    const authUser = (req as any).user;
    const { token } = req.body;

    if (!token || !token.startsWith('PICKUP-')) {
        return res.status(400).json({ error: "Invalid prescription token format" });
    }

    const prescriptionId = token.replace('PICKUP-', '');

    try {
        // There is no pharmacist role yet, so dispensing is limited to verified, approved clinicians.
        if (!await isApprovedClinician(authUser, extractRegion(req))) {
            return res.status(403).json({ error: "Only verified, approved clinicians can dispense prescriptions." });
        }
        const rxRes = await docClient.send(new GetCommand({ TableName: prescriptionsTable(), Key: { prescriptionId } }));
        const rx = rxRes.Item;

        if (!rx) return res.status(404).json({ error: "Prescription not found" });
        if (rx.status !== 'READY_FOR_PICKUP') {
            return res.status(400).json({ error: `Cannot fulfill: current status is ${rx.status}` });
        }

        const now = new Date().toISOString();
        try {
            // Dispense exactly once, even when two scanners submit the same pickup code.
            await docClient.send(new UpdateCommand({
                TableName: prescriptionsTable(),
                Key: { prescriptionId },
                UpdateExpression: "SET #s = :s, dispensedAt = :now, dispensedBy = :by",
                ConditionExpression: "#s = :ready",
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: { ":s": RX_STATUS.DISPENSED, ":now": now, ":by": authUser.sub, ":ready": RX_STATUS.READY_FOR_PICKUP }
            }));
        } catch (dispenseErr) {
            if (isConditionalFailure(dispenseErr)) return res.status(409).json({ error: "This prescription was already dispensed or changed." });
            throw dispenseErr;
        }

        await writeAuditLog(authUser.sub, rx.patientId, "DISPENSE_PRESCRIPTION", `Prescription ${prescriptionId} dispensed`, { region: extractRegion(req), ipAddress: req.ip });

        // Event bus: prescription dispensed
        publishEvent(EventType.PRESCRIPTION_DISPENSED, { prescriptionId, patientId: rx.patientId, dispensedBy: authUser.sub, medication: rx.medication }, extractRegion(req)).catch(() => {});

        // Decrypt PHI names before returning
        let decryptedPatientName = rx.patientName;
        let decryptedDoctorName = rx.doctorName;
        try {
            const decrypted = await decryptPHI({ patientName: rx.patientName || '', doctorName: rx.doctorName || '' }, extractRegion(req));
            decryptedPatientName = decrypted.patientName;
            decryptedDoctorName = decrypted.doctorName;
        } catch { /* Migration-safe */ }

        res.json({
            message: "Prescription fulfilled successfully",
            prescription: {
                prescriptionId,
                medication: rx.medication,
                patientName: decryptedPatientName,
                doctorName: decryptedDoctorName,
                dosage: rx.dosage,
                dispensedAt: now,
                status: "DISPENSED"
            }
        });
    } catch (error: any) {
        safeError("Prescription dispense failed", error);
        res.status(500).json({ error: "Prescription dispense failed" });
    }
};

// Payment, pickup, dispensing and cancellation each have their own guarded flow; this endpoint only lets the
// prescriber re-issue an ISSUED prescription. PENDING and legacy REFILL_REQUESTED refills are excluded: issuing them
// would let a refill that still carries its previous fill's PAID flag skip its own bill (they go through request-refill).
export const PRESCRIBER_UPDATABLE_STATUSES = [RX_STATUS.ISSUED] as const;
const UPDATABLE_FROM: string[] = [RX_STATUS.ISSUED];

export const updatePrescription = async (req: Request, res: Response) => {
    const region = extractRegion(req);
    const docClient = getRegionalClient(region);
    const { prescriptionId, status } = req.body;
    const authUser = (req as any).user;

    try {
        // 🟢 HIPAA FIX: Fetch the record first to get the Patient ID for the Audit Log
        const rxRes = await docClient.send(new GetCommand({ TableName: prescriptionsTable(), Key: { prescriptionId }, ConsistentRead: true }));
        if (!rxRes.Item) return res.status(404).json({ error: "Not found" });
        if (!await isApprovedPrescriber(authUser, rxRes.Item, region)) {
            return res.status(403).json({ error: "Only the prescribing clinician can update this prescription." });
        }
        if (!UPDATABLE_FROM.includes(rxRes.Item.status)) {
            return res.status(409).json({ error: `A ${rxRes.Item.status} prescription cannot be updated here.` });
        }

        const realPatientId = rxRes.Item.patientId;

        await docClient.send(new UpdateCommand({
            TableName: prescriptionsTable(), Key: { prescriptionId },
            UpdateExpression: "SET #s = :status, updatedAt = :time",
            ConditionExpression: "#s = :issued",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
                ":status": status, ":time": new Date().toISOString(),
                ":issued": RX_STATUS.ISSUED,
            }
        }));

        await writeAuditLog(authUser.sub, realPatientId, "UPDATE_STATUS", `Status set to ${status} for ${prescriptionId}`, { region, ipAddress: req.ip });
        res.json({ message: `Prescription updated to ${status}` });
    } catch (error: any) {
        if (isConditionalFailure(error)) return res.status(409).json({ error: "The prescription changed. Refresh before updating it." });
        safeError("Prescription update failed", error);
        res.status(500).json({ error: "Prescription update failed" });
    }
};

// Ledger statuses that /billing/pay still accepts; cancelling the prescription must close them.
const UNPAID_BILL_STATUSES = PAYABLE_BILL_STATUSES;

// 🟢 FIX #23: Dedicated prescription cancellation endpoint
export const cancelPrescription = async (req: Request, res: Response) => {
    const userRegion = extractRegion(req);
    const docClient = getRegionalClient(userRegion);
    const { prescriptionId } = req.params;
    const authUser = (req as any).user;

    try {
        // Fetch the prescription
        const rxRes = await docClient.send(new GetCommand({ TableName: prescriptionsTable(), Key: { prescriptionId }, ConsistentRead: true }));
        if (!rxRes.Item) return res.status(404).json({ error: "Prescription not found" });

        const rx = rxRes.Item;

        // Only the prescribing doctor, while still verified and approved, can cancel
        if (!await isApprovedPrescriber(authUser, rx, userRegion)) {
            return res.status(403).json({ error: "HIPAA Violation: Only the prescribing doctor can cancel this prescription." });
        }

        // Cannot cancel already dispensed or cancelled prescriptions
        if (DISPENSED_STATUSES.includes(rx.status)) {
            return res.status(400).json({ error: "Cannot cancel a dispensed prescription." });
        }
        if (rx.status === 'CANCELLED') {
            return res.status(400).json({ error: "Prescription is already cancelled." });
        }

        const now = new Date().toISOString();

        // Find the prescription's bills BEFORE the atomic write so they change together. A failed lookup aborts the
        // cancel: leaving a bill payable for a cancelled prescription is worse than asking the doctor to retry.
        const relatedBills = await findPrescriptionBills(docClient, transactionTable(), rx.patientId, prescriptionId);
        // The index is eventually consistent. A refill's bill id is derived from the count it consumed, so the
        // current refill bill is read directly in case the index has not caught up with it yet.
        if (rx.status === RX_STATUS.PENDING && typeof rx.refillsRemaining === 'number') {
            const currentRefillBillId = refillBillId(prescriptionId, rx.refillsRemaining + 1);
            if (!relatedBills.some(bill => bill.billId === currentRefillBillId)) {
                const refillBill = (await docClient.send(new GetCommand({ TableName: transactionTable(), Key: { billId: currentRefillBillId }, ConsistentRead: true }))).Item;
                if (refillBill) relatedBills.push(refillBill);
            }
        }

        // Build atomic transaction: prescription cancellation + billing updates
        const transactItems: any[] = [
            {
                Update: {
                    TableName: prescriptionsTable(),
                    Key: { prescriptionId },
                    UpdateExpression: "SET #s = :cancelled, updatedAt = :now, cancelledAt = :now, cancelledBy = :by, #res.#st = :fhirCancelled",
                    // Pinned to the state read above: a concurrent dispense, cancel or refill (which also creates a
                    // bill this cancel has not seen) makes this write fail instead of overwriting it.
                    ConditionExpression: typeof rx.refillsRemaining === 'number'
                        ? "#s = :observed AND refillsRemaining = :observedRefills"
                        : "#s = :observed AND attribute_not_exists(refillsRemaining)",
                    ExpressionAttributeNames: { "#s": "status", "#res": "resource", "#st": "status" },
                    ExpressionAttributeValues: {
                        ":cancelled": RX_STATUS.CANCELLED,
                        ":observed": rx.status,
                        ...(typeof rx.refillsRemaining === 'number' ? { ":observedRefills": rx.refillsRemaining } : {}),
                        ":now": now,
                        ":by": authUser.sub,
                        ":fhirCancelled": "cancelled"
                    }
                }
            },
        ];

        // Include billing changes in the same atomic transaction. Each is conditioned on the status read above,
        // so a payment that lands meanwhile fails the cancel rather than being silently overwritten.
        for (const bill of relatedBills) {
            if (UNPAID_BILL_STATUSES.includes(bill.status)) {
                transactItems.push({
                    Update: {
                        TableName: transactionTable(),
                        Key: { billId: bill.billId },
                        UpdateExpression: "SET #s = :cancelled, updatedAt = :now",
                        ConditionExpression: "#s = :observed",
                        ExpressionAttributeNames: { "#s": "status" },
                        ExpressionAttributeValues: { ":cancelled": "CANCELLED", ":now": now, ":observed": bill.status }
                    }
                });
            } else if (bill.status === 'PAID') {
                // Money already captured for this fill: keep the payment record and flag it for refund review.
                transactItems.push({
                    Update: {
                        TableName: transactionTable(),
                        Key: { billId: bill.billId },
                        UpdateExpression: "SET reviewReason = :reason, updatedAt = :now",
                        ConditionExpression: "#s = :paid",
                        ExpressionAttributeNames: { "#s": "status" },
                        ExpressionAttributeValues: { ":reason": "PRESCRIPTION_CANCELLED_AFTER_PAYMENT", ":now": now, ":paid": "PAID" }
                    }
                });
            }
        }

        await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));

        // Clean up graph-data DRUG relationship
        try {
            await docClient.send(new DeleteCommand({
                TableName: graphTable(),
                Key: { PK: `PATIENT#${rx.patientId}`, SK: `DRUG#${rx.medication}` }
            }));
        } catch (graphErr) {
            // Non-blocking
        }

        // Delete prescription PDF from S3
        try {
            const s3Bucket = userRegion.toUpperCase().includes('EU')
                ? (setting("S3_BUCKET_PRESCRIPTIONS_EU"))
                : (setting("S3_BUCKET_PRESCRIPTIONS_US"));
            const s3Client = getRegionalS3Client(userRegion);
            await s3Client.send(new DeleteObjectCommand({
                Bucket: s3Bucket,
                Key: `prescriptions/${prescriptionId}.pdf`
            }));
        } catch (s3Err) {
            // Non-blocking: PDF may not exist or S3 unavailable
        }

        // Write audit log
        await writeAuditLog(authUser.sub, rx.patientId, "CANCEL_PRESCRIPTION", `Prescription ${prescriptionId} cancelled`, {
            region: userRegion,
            ipAddress: req.ip,
            medication: rx.medication
        });

        // Fire-and-forget cancellation notification to patient
        sendNotification({
            region: userRegion,
            recipientEmail: rx.patientEmail,
            subject: 'Prescription Cancelled',
            message: `Your prescription for ${rx.medication || 'a medication'} (ID: ${prescriptionId}) has been cancelled by your doctor.`,
            type: 'PRESCRIPTION_CANCELLED',
            metadata: { prescriptionId, medication: rx.medication }
        }).catch(() => {});

        // Event bus: prescription cancelled
        publishEvent(EventType.PRESCRIPTION_CANCELLED, {
            prescriptionId, patientId: rx.patientId, doctorId: authUser.sub,
            medication: rx.medication, status: 'CANCELLED'
        }, userRegion).catch(() => {});

        res.json({
            message: "Prescription cancelled successfully",
            prescriptionId,
            status: "CANCELLED",
            cancelledAt: now
        });
    } catch (error: any) {
        if (isConditionalFailure(error)) {
            return res.status(409).json({ error: "The prescription or its bill changed. Refresh before cancelling it." });
        }
        safeError("Prescription cancellation failed", error);
        res.status(500).json({ error: "Prescription cancellation failed" });
    }
};
