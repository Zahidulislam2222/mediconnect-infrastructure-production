/**
 * Field encryption for PHI and OAuth tokens
 * ==========================================
 * The file keeps its historical name so every caller and test stub stays stable. Since 2026-12-04 new values are
 * encrypted locally with AES-256-GCM under a 32-byte regional data key held in AWS Systems Manager Parameter Store
 * (standard SecureString: no Parameter Store charge, encrypted by the free AWS-managed key). The paid customer KMS keys
 * that used to do this are being retired (owner free-only decision D1).
 *
 * Formats:
 *   "aes1:<keyId>:<base64(iv | ciphertext | tag)>"  current; keyId = first 16 hex of SHA-256(key), so a rotated key
 *                                                   fails clearly instead of producing garbage; additional data
 *                                                   binds the value to its region (US or EU)
 *   "kms:<base64 KMS blob>"                 legacy; decrypted through KMS only while the old keys still exist
 *   anything else                           legacy plaintext, returned as-is (re-encrypted on next write)
 * PHI fields add the "phi:" prefix in front of either format.
 *
 * Used by: doctor-service (write/read tokens), booking-service (read tokens), patient, communication and FHIR reads.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DecryptCommand } from "@aws-sdk/client-kms";
import { getRegionalKMSClient, getSSMParameter } from './aws-config';
import { safeError } from './logger';
import { setting } from './settings';
import { resolveAuthRegion } from './region-context';

// Value formats are a stored-data protocol: changing them requires a migration, so they are constants, not settings.
const AES_PREFIX = "aes1:";
const LEGACY_KMS_PREFIX = "kms:";
const PHI_PREFIX = "phi:";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function regionLabel(region: string): 'US' | 'EU' {
    return resolveAuthRegion(region) === 'EU' ? 'EU' : 'US';
}

interface DataKey { key: Buffer; id: string }
// One shared read per parameter and region: a fresh instance decrypting a page of records must not fire one
// Parameter Store request per field (the free API rate is shared by every service). Failed reads are not kept.
const dataKeys = new Map<string, Promise<DataKey>>();

function dataKey(label: 'US' | 'EU'): Promise<DataKey> {
    const parameter = setting("PHI_DATA_KEY_PARAMETER");
    const cacheKey = `${parameter}@${label}`;
    let pending = dataKeys.get(cacheKey);
    if (!pending) {
        pending = (async () => {
            const encoded = await getSSMParameter(parameter, label, true);
            if (!encoded) {
                throw new Error(`CRYPTO_CRITICAL: data key unavailable for region ${label}`);
            }
            const key = Buffer.from(encoded, 'base64');
            if (key.length !== KEY_BYTES) {
                throw new Error(`CRYPTO_CRITICAL: data key for region ${label} must be ${KEY_BYTES} bytes`);
            }
            return { key, id: createHash('sha256').update(key).digest('hex').slice(0, 16) };
        })();
        dataKeys.set(cacheKey, pending);
        pending.catch(() => dataKeys.delete(cacheKey));
    }
    return pending;
}

/**
 * Startup check: read and validate the data key for both regions, so a missing parameter or an IAM Deny on the runtime
 * role fails the deployment's readiness instead of every later PHI request (fresh re-review, 2026-12-04).
 */
export async function assertDataKeysReadable(): Promise<void> {
    await Promise.all((['US', 'EU'] as const).map(label => dataKey(label)));
}

/**
 * Encrypt a plaintext string. Returns "aes1:<keyId>:<base64>"; empty input returns "".
 */
export async function encryptToken(plaintext: string, region: string): Promise<string> {
    if (!plaintext) return "";
    const label = regionLabel(region); // an unknown region throws before any work
    try {
        const { key, id } = await dataKey(label);
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(Buffer.from(label, 'utf-8'));
        const body = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
        return `${AES_PREFIX}${id}:${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64')}`;
    } catch (err: unknown) {
        safeError(`Field encryption failed [${label}]`, { reason: (err as Error).message }); // object meta: the JSON log format drops bare string extras
        throw new Error("Failed to encrypt sensitive data", { cause: err });
    }
}

/**
 * Decrypt a value written by encryptToken (or by the legacy KMS path). Legacy plaintext is returned as-is.
 */
export async function decryptToken(ciphertext: string, region: string): Promise<string> {
    if (!ciphertext) return "";
    const label = regionLabel(region); // an unknown region throws before any work

    if (ciphertext.startsWith(AES_PREFIX)) {
        try {
            const [keyId, encoded, extra] = ciphertext.slice(AES_PREFIX.length).split(':');
            if (!keyId || !encoded || extra !== undefined) throw new Error("malformed ciphertext");
            const { key, id } = await dataKey(label);
            if (keyId !== id) throw new Error("CRYPTO_KEY_ID_UNKNOWN: value was written with a different data key");
            const packed = Buffer.from(encoded, 'base64');
            if (packed.length < IV_BYTES + TAG_BYTES) throw new Error("ciphertext too short");
            const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, IV_BYTES));
            decipher.setAAD(Buffer.from(label, 'utf-8'));
            decipher.setAuthTag(packed.subarray(packed.length - TAG_BYTES));
            return Buffer.concat([decipher.update(packed.subarray(IV_BYTES, packed.length - TAG_BYTES)), decipher.final()]).toString('utf-8');
        } catch (err: unknown) {
            safeError(`Field decryption failed [${label}]`, { reason: (err as Error).message }); // object meta: the JSON log format drops bare string extras
            throw new Error("Failed to decrypt sensitive data", { cause: err });
        }
    }

    if (ciphertext.startsWith(LEGACY_KMS_PREFIX)) {
        try {
            const result = await getRegionalKMSClient(label).send(new DecryptCommand({
                CiphertextBlob: Buffer.from(ciphertext.slice(LEGACY_KMS_PREFIX.length), 'base64'),
            }));
            if (!result.Plaintext) throw new Error("KMS returned empty plaintext");
            return Buffer.from(result.Plaintext).toString('utf-8');
        } catch (err: unknown) {
            safeError(`Legacy KMS decrypt failed [${label}]`, { reason: (err as Error).message }); // object meta: the JSON log format drops bare string extras
            throw new Error("Failed to decrypt sensitive data", { cause: err });
        }
    }

    safeError("Found an unencrypted legacy value. It will be encrypted on next write.");
    return ciphertext;
}

/** True when a value is ciphertext in either the current or the legacy format. */
export function isEncrypted(value: string): boolean {
    return Boolean(value?.startsWith(AES_PREFIX) || value?.startsWith(LEGACY_KMS_PREFIX));
}

/** True when a stored value is an encrypted PHI field ("phi:" + either ciphertext format). Readers use this instead of
 * matching one format's prefix, so a format change cannot leave ciphertext undecrypted in responses. */
export function isPhiCiphertext(value: unknown): boolean {
    return typeof value === 'string' && value.startsWith(PHI_PREFIX) && isEncrypted(value.slice(PHI_PREFIX.length));
}

/**
 * Encrypt all PHI fields in a record. Each value is encrypted via encryptToken and tagged with the PHI prefix.
 * Empty or null values are skipped (preserved as-is).
 */
export async function encryptPHI(
    fields: Record<string, string>,
    region: string
): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(fields)) {
        if (!value) {
            result[key] = value;
            continue;
        }
        result[key] = `${PHI_PREFIX}${await encryptToken(value, region)}`;
    }
    return result;
}

/**
 * Decrypt all PHI fields in a record. Values with the PHI prefix are unwrapped and decrypted via decryptToken.
 * Empty or null values are skipped (preserved as-is).
 */
export async function decryptPHI(
    fields: Record<string, string>,
    region: string
): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(fields)) {
        if (!value) {
            result[key] = value;
            continue;
        }
        result[key] = value.startsWith(PHI_PREFIX) ? await decryptToken(value.slice(PHI_PREFIX.length), region) : value;
    }
    return result;
}
