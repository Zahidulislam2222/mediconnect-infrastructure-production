/**
 * Analytics writes through BigQuery load jobs
 * ===========================================
 * Owner free-only plan M4 (2026-12-04). Streaming inserts (tabledata.insertAll) are billed per byte; load jobs are free
 * within their quota (1,500 table operations per table per day). Each event becomes one load job of newline-delimited
 * JSON; high-rate telemetry (vitals) is batched per region and time window into one job, so one table stays far below
 * the quota (IOT_ANALYTICS_BATCH_WINDOW_MS = 120 s → at most 720 jobs per region per day, leaving room for erasure
 * DML). Load-job rows are immediately removable by the erasure DML, unlike rows in a streaming buffer.
 *
 * - Endpoint, location, dataset, timeouts and polling come from getAnalyticsSinkSettings (one config boundary); a service
 *   needs only the dataset of the tables it writes.
 * - Table names and columns below are the stored-data contract shared with Terraform
 *   (environments/prod/bigquery-schemas/*.json); a test keeps the two identical. Columns are only ever appended.
 * - Job ids derive from a caller event key. A repeated key is "duplicate" only when BigQuery reports the earlier job
 *   finished without error; a failed earlier job is retried under the next attempt id (at most MAX_ATTEMPTS).
 * - Results carry the job id (a hash, safe to log); row content, tokens and provider bodies never reach logs.
 *   Failed jobs that were only submitted are found by scripts/ops/bigquery_failed_loads.mjs (free jobs.list).
 */

import { createHash } from 'node:crypto';
import { GoogleAuth } from 'google-auth-library';
import { getAnalyticsSinkSettings } from './settings';
import { resolveAuthRegion } from './region-context';
import { BIGQUERY_LOAD_SCOPE } from './bigquery-protocol';

type ColumnType = 'STRING' | 'FLOAT' | 'TIMESTAMP' | 'JSON';
type DatasetKind = 'analytics' | 'ai' | 'iot';

export const ANALYTICS_TABLES = {
    analytics_revenue: {
        dataset: 'analytics' as DatasetKind,
        columns: { transaction_id: 'STRING', patient_id: 'STRING', doctor_id: 'STRING', amount: 'FLOAT',
            currency: 'STRING', status: 'STRING', timestamp: 'TIMESTAMP' } as Record<string, ColumnType>,
    },
    appointments_stream: {
        dataset: 'analytics' as DatasetKind,
        columns: { appointment_id: 'STRING', patient_id: 'STRING', doctor_id: 'STRING', timestamp: 'TIMESTAMP',
            notes: 'STRING', cost: 'FLOAT', specialization: 'STRING', status: 'STRING' } as Record<string, ColumnType>,
    },
    doctor_onboarding_logs: {
        dataset: 'analytics' as DatasetKind,
        columns: { doctor_id: 'STRING', event_type: 'STRING', status: 'STRING', timestamp: 'TIMESTAMP' } as Record<string, ColumnType>,
    },
    symptom_logs: {
        dataset: 'ai' as DatasetKind,
        columns: { user_id: 'STRING', timestamp: 'TIMESTAMP', symptoms: 'STRING', risk_level: 'STRING',
            provider: 'STRING', region: 'STRING' } as Record<string, ColumnType>,
    },
    // The vitals table name is a deployment setting (IOT_ANALYTICS_TABLE); its single JSON column is fixed.
    vitals: {
        dataset: 'iot' as DatasetKind,
        columns: { data: 'JSON' } as Record<string, ColumnType>,
    },
} as const;

export type AnalyticsTable = keyof typeof ANALYTICS_TABLES;
export type AnalyticsRow = Record<string, string | number | null | undefined | Record<string, unknown>>;
export type LoadOutcome = 'submitted' | 'loaded' | 'duplicate';
export interface LoadResult { outcome: LoadOutcome; jobId: string }

const JOB_ID_PREFIX = 'mc_load_';
const BOUNDARY = 'mediconnect_analytics_load';
const MAX_ATTEMPTS = 3;
/** Thrown when every attempt id of an event key ended in a failed job: that key can never load (callers set it aside). */
export const ANALYTICS_KEY_EXHAUSTED = 'ANALYTICS_LOAD_RETRIES_EXHAUSTED';

type JobStatus = { status?: { state?: string; errorResult?: unknown } };

/** Rejects unknown columns and values of the wrong type, so a schema mismatch fails here instead of inside a job. */
export function validateRow(table: AnalyticsTable, row: AnalyticsRow): Record<string, unknown> {
    const columns = ANALYTICS_TABLES[table].columns;
    const clean: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(row)) {
        const type = columns[name];
        if (!type) throw new Error(`ANALYTICS_UNKNOWN_COLUMN: ${table}.${name}`);
        if (value === undefined || value === null) continue;
        const ok = type === 'FLOAT' ? typeof value === 'number' && Number.isFinite(value)
            : type === 'JSON' ? typeof value === 'object' && !Array.isArray(value)
            : type === 'TIMESTAMP' ? typeof value === 'string' && !Number.isNaN(Date.parse(value))
            : typeof value === 'string';
        if (!ok) throw new Error(`ANALYTICS_BAD_VALUE: ${table}.${name} must be ${type}`);
        clean[name] = value;
    }
    return clean;
}

/** Stable job id for one event and attempt: same region, table, event key and attempt → same id. */
export function loadJobId(region: 'US' | 'EU', table: AnalyticsTable, eventKey: string, attempt = 0): string {
    if (!eventKey) throw new Error('ANALYTICS_EVENT_KEY_REQUIRED');
    const base = JOB_ID_PREFIX + table + '_' + createHash('sha256').update(JSON.stringify([region, table, eventKey])).digest('hex').slice(0, 40);
    return attempt === 0 ? base : `${base}_r${attempt}`;
}

/** Event key component for rows without a natural event id: identical content → identical key. */
export function contentKey(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

function uploadUrl(endpoint: string, projectId: string): string {
    // PRIVACY_BQ_ENDPOINT is the REST base (…/bigquery/v2); media uploads use the same path under /upload.
    const base = new URL(endpoint.replace(/\/$/, ''));
    return `${base.origin}/upload${base.pathname}/projects/${encodeURIComponent(projectId)}/jobs?uploadType=multipart`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, code: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(code)), ms); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

let auth: GoogleAuth | undefined;
function googleAuth(): GoogleAuth {
    auth ??= new GoogleAuth({ scopes: [BIGQUERY_LOAD_SCOPE] });
    return auth;
}

export interface LoadOptions {
    /** Identifies the business event; repeated calls with the same key load at most one row set. */
    eventKey: string;
    /** Wait until BigQuery reports the job done (bounded by PRIVACY_BQ_MAX_POLLS × PRIVACY_BQ_POLL_DELAY_MS). */
    waitForCompletion?: boolean;
}

/** Load one row; see loadAnalyticsRows. */
export function loadAnalyticsRow(table: AnalyticsTable, row: AnalyticsRow, regionValue: string, options: LoadOptions): Promise<LoadResult> {
    return loadAnalyticsRows(table, [row], regionValue, options);
}

/**
 * Load the rows of one business event into a regional analytics table as a single job. Resolves with the job id and
 * "submitted" (accepted), "loaded" (waited and done) or "duplicate" (an earlier job with this key finished cleanly);
 * throws ANALYTICS_* errors otherwise, without provider details. Validation happens before any network call.
 */
export async function loadAnalyticsRows(table: AnalyticsTable, rows: AnalyticsRow[], regionValue: string, options: LoadOptions): Promise<LoadResult> {
    if (rows.length === 0) throw new Error('ANALYTICS_NO_ROWS');
    const region = resolveAuthRegion(regionValue);
    const config = getAnalyticsSinkSettings(region, ANALYTICS_TABLES[table].dataset);
    const tableId = table === 'vitals' ? config.iotTable! : table;
    const lines = rows.map(row => JSON.stringify(validateRow(table, row))).join('\n');
    loadJobId(region, table, options.eventKey); // rejects an empty key before any network call

    const { token, projectId } = await withTimeout((async () => {
        const client = await googleAuth().getClient();
        return { token: (await client.getAccessToken()).token, projectId: await googleAuth().getProjectId() };
    })(), config.timeoutMs, 'ANALYTICS_LOAD_AUTH_TIMEOUT');
    if (!token || !projectId) throw new Error('ANALYTICS_LOAD_AUTH_REQUIRED');

    const jobUrl = (jobId: string) => `${config.endpoint.replace(/\/$/, '')}/projects/${encodeURIComponent(projectId)}/jobs/${jobId}?location=${encodeURIComponent(config.location)}`;
    const readJob = async (jobId: string): Promise<JobStatus> => {
        const reply = await fetch(jobUrl(jobId), { redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs),
            headers: { Authorization: `Bearer ${token}` } });
        if (!reply.ok) throw new Error(`ANALYTICS_LOAD_STATUS_${reply.status}`);
        return await reply.json() as JobStatus;
    };
    const finish = async (jobId: string, first: JobStatus): Promise<LoadResult> => {
        if (first.status?.errorResult) throw new Error('ANALYTICS_LOAD_FAILED');
        if (!options.waitForCompletion) return { outcome: 'submitted', jobId };
        let state = first.status?.state;
        for (let poll = 0; state !== 'DONE' && poll < config.maxPolls; poll++) {
            await new Promise(resolve => setTimeout(resolve, config.pollDelayMs));
            const current = await readJob(jobId);
            if (current.status?.errorResult) throw new Error('ANALYTICS_LOAD_FAILED');
            state = current.status?.state;
        }
        if (state !== 'DONE') throw new Error('ANALYTICS_LOAD_UNCONFIRMED');
        return { outcome: 'loaded', jobId };
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const jobId = loadJobId(region, table, options.eventKey, attempt);
        const job = {
            jobReference: { projectId, jobId, location: config.location },
            configuration: { load: {
                destinationTable: { projectId, datasetId: config.datasetId, tableId },
                sourceFormat: 'NEWLINE_DELIMITED_JSON', writeDisposition: 'WRITE_APPEND', createDisposition: 'CREATE_NEVER',
                ignoreUnknownValues: false, maxBadRecords: 0,
            } },
        };
        const body = [`--${BOUNDARY}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(job),
            `--${BOUNDARY}`, 'Content-Type: application/octet-stream', '', lines, `--${BOUNDARY}--`, ''].join('\r\n');
        const response = await fetch(uploadUrl(config.endpoint, projectId), {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs),
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${BOUNDARY}` },
            body,
        });
        if (response.status !== 409) {
            if (!response.ok) throw new Error(`ANALYTICS_LOAD_REJECTED_${response.status}`);
            return finish(jobId, await response.json() as JobStatus);
        }
        // A job with this id exists: it is a duplicate only if it finished cleanly; still running → treat as this job;
        // finished with an error → the rows were never loaded, so retry under the next attempt id.
        const existing = await readJob(jobId);
        if (existing.status?.errorResult) continue;
        if (existing.status?.state === 'DONE') return { outcome: 'duplicate', jobId };
        return finish(jobId, existing);
    }
    throw new Error(ANALYTICS_KEY_EXHAUSTED);
}

interface PendingBatch { rows: AnalyticsRow[]; keys: string[]; done: Promise<LoadResult> }
const batches = new Map<string, PendingBatch>();

/**
 * Queue one row of a high-rate table (vitals) into the current per-region batch, flushed as one job after
 * IOT_ANALYTICS_BATCH_WINDOW_MS. Every caller awaits the batch's job (waiting for completion), so confirmation and
 * failure semantics stay per caller. The batch job key covers its sorted event keys. A process stopped inside the
 * window loses that batch without an audit entry (documented limit; Cloud Run gives no completion guarantee).
 */
export function loadAnalyticsRowBatched(table: AnalyticsTable, row: AnalyticsRow, regionValue: string, eventKey: string): Promise<LoadResult> {
    const region = resolveAuthRegion(regionValue);
    const config = getAnalyticsSinkSettings(region, ANALYTICS_TABLES[table].dataset);
    validateRow(table, row);
    if (!eventKey) throw new Error('ANALYTICS_EVENT_KEY_REQUIRED');
    const id = `${table}@${region}`;
    let batch = batches.get(id);
    if (!batch) {
        const pending: PendingBatch = { rows: [], keys: [], done: undefined as unknown as Promise<LoadResult> };
        pending.done = new Promise<void>(resolve => setTimeout(resolve, config.batchWindowMs ?? 1000)).then(() => {
            batches.delete(id);
            return loadAnalyticsRows(table, pending.rows, region,
                { eventKey: contentKey([...pending.keys].sort()), waitForCompletion: true });
        });
        batches.set(id, pending);
        batch = pending;
    }
    batch.rows.push(row);
    batch.keys.push(eventKey);
    return batch.done;
}
