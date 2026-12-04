// Read-only check for analytics load jobs that BigQuery accepted but later failed (writers that do not wait only see
// "submitted"). Lists this project's jobs from the last N hours in the US and EU locations and reports the ids of
// mc_load_* jobs that finished with an error. jobs.list is free. Prints job ids and error reasons only: no rows.
// Usage: GOOGLE_CLOUD_PROJECT=<project> node scripts/ops/bigquery_failed_loads.mjs [hours=24]
// Credentials: GCP_ACCESS_TOKEN (a short-lived token in the environment, never an argument) or Application Default
// Credentials (an operator login or the runtime service account).
// Exit code 1 when any failed load job is found, so a scheduler can alert on it.
import { GoogleAuth } from 'google-auth-library';

const hours = Number(process.argv[2] || 24);
if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) throw new Error('hours must be between 0 and 720');
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/bigquery.readonly'] });
const project = process.env.GOOGLE_CLOUD_PROJECT || await auth.getProjectId();
const token = process.env.GCP_ACCESS_TOKEN || (await (await auth.getClient()).getAccessToken()).token;
const since = Date.now() - hours * 3600_000;

const failed = [];
let scanned = 0;
for (const location of ['US', 'EU']) {
  let pageToken;
  do {
    const url = new URL(`https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/jobs`);
    url.searchParams.set('stateFilter', 'done');
    url.searchParams.set('minCreationTime', String(since));
    url.searchParams.set('location', location);
    url.searchParams.set('maxResults', '1000');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const reply = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!reply.ok) throw new Error(`jobs.list ${location} -> ${reply.status}`);
    const page = await reply.json();
    for (const job of page.jobs ?? []) {
      const id = job.jobReference?.jobId ?? '';
      if (!id.startsWith('mc_load_')) continue;
      scanned++;
      if (job.status?.errorResult) failed.push({ location, jobId: id, reason: job.status.errorResult.reason ?? 'unknown' });
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
}
console.log(JSON.stringify({ hours, scanned, failed }, null, 2));
process.exitCode = failed.length ? 1 : 0;
