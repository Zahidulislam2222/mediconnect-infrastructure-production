/**
 * How the privacy rights operations (GET /me/export, approved erasure) find and address one patient's rows in tables
 * whose primary key is not the patient ID. Protocol invariants: the live key schemas, recorded 2026-12-05 with
 * DescribeTable in us-east-1 and eu-central-1 (identical), fixture scripts/fixtures/live-dynamodb-keys.json.
 * The earlier code queried indexes these tables do not have (PatientIndex, patientId-index), so every export failed.
 *
 * Without a patient index the rows are found with a Scan filtered by patientId; the privacy client paginates it.
 * Scan cost grows with the table: adding a patientId GSI (Terraform, owner apply) and setting patientIndex here is the
 * scaling path (T8-42).
 */
import { QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { setting } from './settings';

export interface PatientRowsTable {
    /** Configuration key of the table name. */
    readonly setting: string;
    /** Live primary key attribute names (hash, then range). */
    readonly key: readonly string[];
    /** Live GSI whose hash key is patientId, if the table has one. */
    readonly patientIndex?: string;
    /** The table's own hash key is patientId: a Query on the table itself. */
    readonly patientKey?: true;
}

export const PATIENT_ROWS_TABLES = {
    carePlans: { setting: 'TABLE_CARE_PLANS', key: ['carePlanId', 'patientId'] },
    labOrders: { setting: 'TABLE_LAB_ORDERS', key: ['orderId', 'patientId'] },
    referrals: { setting: 'TABLE_REFERRALS', key: ['referralId'], patientIndex: 'patientId-index' },
    medicationReconciliations: { setting: 'TABLE_MED_RECON', key: ['reconId', 'patientId'] },
    sdohAssessments: { setting: 'TABLE_SDOH', key: ['assessmentId', 'patientId'] },
    eligibilityChecks: { setting: 'TABLE_ELIGIBILITY', key: ['checkId'] },
    priorAuthorizations: { setting: 'TABLE_PRIOR_AUTH', key: ['authId', 'patientId'] },
    blueButtonConnections: { setting: 'TABLE_BB_CONNECTIONS', key: ['connectionId', 'patientId'] },
    videoSessions: { setting: 'TABLE_SESSIONS', key: ['appointmentId'] },
    reminders: { setting: 'TABLE_REMINDERS', key: ['reminderId', 'appointmentId'] },
    mpiLinks: { setting: 'TABLE_MPI', key: ['mpiId'] },
    // patientId is part of the key: anonymizing a report means writing it under a new key (put + delete).
    ecrReports: { setting: 'TABLE_ECR', key: ['reportId', 'patientId'] },
    // T4-3: the health assistant's stored conversations (raw messages, 90-day TTL) and daily usage counters.
    chatbotSessions: { setting: 'TABLE_CHAT_SESSIONS', key: ['sessionId', 'messageIndex'], patientIndex: 'PatientIndex' },
    chatbotUsage: { setting: 'TABLE_CHATBOT_USAGE', key: ['patientId', 'date'], patientKey: true },
} as const satisfies Record<string, PatientRowsTable>;

export const patientRowsTableName = (table: PatientRowsTable): string => setting(table.setting);

export interface PatientRowsOptions {
    /** Strongly consistent Scan (default). Erasure and export need it; list views pass false to halve the read cost. */
    readonly consistent?: boolean;
    /** Page to continue from (the previous page's LastEvaluatedKey). */
    readonly startKey?: Record<string, unknown>;
}

/** One patient's rows: a Query on the patient index where the table has one, otherwise a filtered Scan. */
export function patientRowsCommand(table: PatientRowsTable, patientId: string, options: PatientRowsOptions = {}): QueryCommand | ScanCommand {
    const TableName = patientRowsTableName(table);
    const ExclusiveStartKey = options.startKey;
    if ('patientKey' in table && table.patientKey) {
        return new QueryCommand({ TableName, KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': patientId },
            ConsistentRead: options.consistent ?? true, ExclusiveStartKey });
    }
    return table.patientIndex
        ? new QueryCommand({ TableName, IndexName: table.patientIndex, KeyConditionExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': patientId }, ExclusiveStartKey })
        // Strongly consistent by default: a row written just before an erasure must not be missed (an index cannot offer this).
        : new ScanCommand({ TableName, FilterExpression: 'patientId = :pid', ExpressionAttributeValues: { ':pid': patientId }, ConsistentRead: options.consistent ?? true, ExclusiveStartKey });
}

type PageReader = { send(command: QueryCommand | ScanCommand): Promise<{ Items?: Record<string, any>[]; LastEvaluatedKey?: Record<string, unknown> }> };

/** Every item of a Scan or Query, page by page (one page stops at 1 MB). `page` builds the command for a start key. */
export async function allItems(client: PageReader, page: (startKey?: Record<string, unknown>) => QueryCommand | ScanCommand): Promise<Record<string, any>[]> {
    const items: Record<string, any>[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
        const result = await client.send(page(startKey));
        items.push(...(result.Items || []));
        startKey = result.LastEvaluatedKey;
    } while (startKey);
    return items;
}

/** The row's full live primary key. A row without one cannot be addressed, so the operation must fail, not skip it. */
export function rowPrimaryKey(table: PatientRowsTable, row: Record<string, unknown>): Record<string, unknown> {
    const key: Record<string, unknown> = {};
    for (const attribute of table.key) {
        const value = row[attribute];
        if (value === undefined || value === null || value === '') throw new Error('PRIVACY_ROW_KEY_MISSING');
        key[attribute] = value;
    }
    return key;
}
