// T8-84: encrypt legacy plain-text names on appointment and care-graph rows of ONE region.
//
// Rows written before field encryption (or by older code paths) can still hold a person's name in plain text:
// appointments.patientName / appointments.doctorName, the same names inside the appointment's FHIR resource
// (resource.participant[].actor.display) and the graph rows' doctorName (PATIENT#.. -> DOCTOR#..) and
// patientName (DOCTOR#.. -> PATIENT#..). Readers pass plain values through, so nothing breaks, but the name is not
// protected at rest. This script finds those values and, only with --apply, replaces each with the same encryption the
// services write (shared/kms-crypto.ts encryptPHI, the region's data key).
//
// Safety:
//   - Dry run by default: reads and counts only. --apply is required to write.
//   - Skips values that are already encrypted ("phi:"), erasure markers ("ANONYMIZED_*") and empty values.
//   - Every write is conditional on the row still holding the exact value that was read, so a concurrent booking,
//     erasure or rename is never overwritten (counted as a conflict and left for a later run).
//   - A value is only written if encryption returned field ciphertext; plain text is never written back.
//   - --apply first reads both tables and decrypts one value the services wrote. If none exists or it cannot be read, the
//     region, key or table settings do not belong together and nothing is written.
//   - Prints counts only: never a name, id or key.
//   - Stops at the first non-conditional error (exit code 1) with the counts so far; rerunning is safe (idempotent).
// Cost: a full Scan of both tables in the chosen region (read capacity) and, with --apply, one write per changed row.
// Owner approval is required before running it against live data (global rule 5); it was not run by its author.
//
// Usage (from backend_v2, after `npm run build -w patient-service`, with the service environment loaded:
// TABLE_APPOINTMENTS, TABLE_GRAPH, PHI_DATA_KEY_PARAMETER, PRIVACY_US_REGION, PRIVACY_EU_REGION and AWS credentials):
//   node scripts/ops/encrypt_legacy_names.mjs --region US            # dry run
//   node scripts/ops/encrypt_legacy_names.mjs --region EU --apply    # write
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const serviceRequire = createRequire(new URL('../../patient-service/package.json', import.meta.url));

// Stored-data protocol: which tables and attributes hold names, and their primary keys.
export const NAME_TABLES = [
  { label: 'appointments', setting: 'TABLE_APPOINTMENTS', key: ['appointmentId'], fields: ['patientName', 'doctorName'], participants: true },
  { label: 'graph', setting: 'TABLE_GRAPH', key: ['PK', 'SK'], fields: ['patientName', 'doctorName'] },
];
const PHI_PREFIX = 'phi:';
const ERASURE_MARKER_PREFIX = 'ANONYMIZED';

/** Why a stored value is left alone, or 'encrypt' when it is a legacy plain-text name. */
export function classify(value) {
  if (value === undefined || value === null) return 'absent';
  if (typeof value !== 'string' || value.trim() === '') return 'empty';
  if (value.startsWith(PHI_PREFIX)) return 'encrypted';
  if (value.startsWith(ERASURE_MARKER_PREFIX)) return 'anonymized';
  return 'encrypt';
}

export function parseArgs(argv) {
  const options = { apply: false, region: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--region') options.region = argv[++i];
    else if (arg.startsWith('--region=')) options.region = arg.slice('--region='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.region !== 'US' && options.region !== 'EU') throw new Error('--region US or --region EU is required');
  return options;
}

const isConditionalFailure = error => error?.name === 'ConditionalCheckFailedException';

/**
 * Scans each table and counts (dry run) or encrypts (apply) legacy plain-text names.
 * @param client  a DynamoDB document client for the region ({ send })
 * @param encrypt encryptPHI(fields, region) -> fields with "phi:" ciphertext
 * @param decrypt decryptPHI(fields, region) -> plain fields; used once, before the first write, to prove the key matches
 * @param commands { ScanCommand, UpdateCommand } from @aws-sdk/lib-dynamodb
 * @param tableNames { TABLE_APPOINTMENTS, TABLE_GRAPH } resolved table names
 */
export async function encryptLegacyNames({ client, encrypt, decrypt, commands, region, apply, tableNames }) {
  if (apply) {
    const sample = {};
    await runNames({ client, encrypt, commands, region, apply: false, tableNames, sample });
    if (!sample.value) throw new Error('No encrypted value found to check the key against; nothing was written');
    const readable = await decrypt({ value: sample.value }, region).then(fields => typeof fields?.value === 'string' && !fields.value.startsWith(PHI_PREFIX), () => false);
    if (!readable) throw new Error('A stored value could not be decrypted with this region and key; nothing was written');
  }
  return runNames({ client, encrypt, commands, region, apply, tableNames });
}

async function runNames({ client, encrypt, commands, region, apply, tableNames, sample }) {
  const { ScanCommand, UpdateCommand } = commands;
  const report = { region, mode: apply ? 'apply' : 'dry-run', tables: {} };
  try {
    await scanTables({ client, encrypt, ScanCommand, UpdateCommand, region, apply, tableNames, report, sample });
  } catch (error) {
    // The counts so far go with the error, so the operator sees how far the run got.
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { partialReport: report });
  }
  return report;
}

/** Every place in a row that holds a name: { path, value }, where path is the attribute path (strings and list indexes). */
function nameTargets(table, row) {
  const targets = table.fields.map(field => ({ path: [field], value: row[field] }));
  const participants = table.participants ? row.resource?.participant : undefined;
  if (Array.isArray(participants)) {
    participants.forEach((participant, i) => {
      if (participant?.actor && 'display' in participant.actor) targets.push({ path: ['resource', 'participant', i, 'actor', 'display'], value: participant.actor.display });
    });
  }
  return targets;
}

async function scanTables({ client, encrypt, ScanCommand, UpdateCommand, region, apply, tableNames, report, sample }) {
  for (const table of NAME_TABLES) {
    const tableName = tableNames[table.setting];
    if (!tableName) throw new Error(`Missing table setting ${table.setting}`);
    const counts = { scanned: 0, rowsNeedingEncryption: 0, fieldsNeedingEncryption: 0, alreadyEncrypted: 0, anonymized: 0, empty: 0, updated: 0, conflicts: 0 };
    report.tables[table.label] = counts;
    const names = Object.fromEntries([...table.key, ...table.fields, ...(table.participants ? ['resource'] : [])].map((attribute, i) => [`#a${i}`, attribute]));
    let startKey;
    do {
      const page = await client.send(new ScanCommand({
        TableName: tableName,
        ProjectionExpression: Object.keys(names).join(', '),
        ExpressionAttributeNames: names,
        ExclusiveStartKey: startKey,
      }));
      for (const row of page.Items ?? []) {
        counts.scanned++;
        const plain = [];
        for (const target of nameTargets(table, row)) {
          const kind = classify(target.value);
          if (kind === 'encrypt') plain.push(target);
          else if (kind === 'encrypted') { counts.alreadyEncrypted++; if (sample) sample.value ??= target.value; }
          else if (kind === 'anonymized') counts.anonymized++;
          else if (kind === 'empty') counts.empty++;
        }
        if (plain.length === 0) continue;
        counts.rowsNeedingEncryption++;
        counts.fieldsNeedingEncryption += plain.length;
        if (!apply) continue;

        const encrypted = await encrypt(Object.fromEntries(plain.map((target, i) => [`f${i}`, target.value])), region);
        const attributeNames = {}, values = {}, sets = [], conditions = [];
        table.key.forEach((attribute, i) => { attributeNames[`#k${i}`] = attribute; conditions.push(`attribute_exists(#k${i})`); });
        plain.forEach((target, i) => {
          const ciphertext = encrypted?.[`f${i}`];
          if (typeof ciphertext !== 'string' || !ciphertext.startsWith(PHI_PREFIX)) {
            throw new Error('Encryption did not return field ciphertext; nothing written for this row');
          }
          const path = target.path.reduce((text, part, depth) => {
            if (typeof part === 'number') return `${text}[${part}]`;
            const token = depth === 0 ? `#f${i}` : `#p_${part}`;
            attributeNames[token] = part;
            return text ? `${text}.${token}` : token;
          }, '');
          values[`:new${i}`] = ciphertext;
          values[`:old${i}`] = target.value;
          sets.push(`${path} = :new${i}`);
          conditions.push(`${path} = :old${i}`);
        });
        try {
          await client.send(new UpdateCommand({
            TableName: tableName,
            Key: Object.fromEntries(table.key.map(attribute => [attribute, row[attribute]])),
            UpdateExpression: `SET ${sets.join(', ')}`,
            ConditionExpression: conditions.join(' AND '),
            ExpressionAttributeNames: attributeNames,
            ExpressionAttributeValues: values,
          }));
          counts.updated++;
        } catch (error) {
          if (!isConditionalFailure(error)) throw error;
          counts.conflicts++;
        }
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { getRegionalClient } = serviceRequire('./dist/shared/aws-config.js');
  const { encryptPHI, decryptPHI } = serviceRequire('./dist/shared/kms-crypto.js');
  const { setting } = serviceRequire('./dist/shared/settings.js');
  const commands = serviceRequire('@aws-sdk/lib-dynamodb');
  const tableNames = Object.fromEntries(NAME_TABLES.map(table => [table.setting, setting(table.setting)]));
  let report;
  try {
    report = await encryptLegacyNames({ client: getRegionalClient(options.region), encrypt: encryptPHI, decrypt: decryptPHI, commands, region: options.region, apply: options.apply, tableNames });
  } catch (error) {
    // Counts only: the error name, never an SDK message (those can echo key values). This script's own messages hold none.
    const own = /^(No encrypted value|A stored value|Encryption did not|Missing table setting)/.test(error?.message ?? '');
    console.error(JSON.stringify({ error: error?.name ?? 'Error', message: own ? error.message : undefined, countsSoFar: error?.partialReport }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(JSON.stringify({ error: error?.name ?? 'Error', message: error instanceof Error && /^(Unknown argument|--region|Missing required configuration)/.test(error.message) ? error.message : undefined })); process.exitCode = 1; });
}
