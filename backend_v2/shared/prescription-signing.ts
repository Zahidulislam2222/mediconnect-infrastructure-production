/**
 * Prescription signatures without a paid key service
 * ===================================================
 * Replaces KMS Sign/Verify (owner free-only decision D1, 2026-12-04). The algorithm is unchanged:
 * RSASSA-PKCS1-v1_5 with SHA-256, so signatures made by the retired KMS keys still verify with their exported
 * public keys.
 *
 * - The signing key is an RSA private key (PEM, at least 2048 bits) held per region in an SSM standard SecureString
 *   named by PRESCRIPTION_SIGNING_KEY_PARAMETER. Only the doctor service role may read it (IAM, 2026-12-04).
 * - Verification keys are a JSON array of PEM public keys held per region in an SSM String named by
 *   PRESCRIPTION_VERIFY_KEYS_PARAMETER: the current key first, then retired keys kept for old prescriptions.
 */

import { createPrivateKey, createPublicKey, sign, verify, constants, KeyObject } from "node:crypto";
import { getSSMParameter } from './aws-config';
import { setting } from './settings';

// The signature scheme is a stored-data protocol (signatures already issued depend on it), so it is a constant.
const SIGNATURE_HASH = 'sha256';
const SIGNATURE_PADDING = constants.RSA_PKCS1_PADDING;
const MIN_RSA_BITS = 2048;

// One shared read per parameter and region; failed reads are not kept, so the next call retries.
const cache = new Map<string, Promise<KeyObject | KeyObject[]>>();

function cached<T extends KeyObject | KeyObject[]>(cacheKey: string, load: () => Promise<T>): Promise<T> {
    let pending = cache.get(cacheKey) as Promise<T> | undefined;
    if (!pending) {
        pending = load();
        cache.set(cacheKey, pending);
        pending.catch(() => cache.delete(cacheKey));
    }
    return pending;
}

function signingKey(region: string): Promise<KeyObject> {
    const parameter = setting("PRESCRIPTION_SIGNING_KEY_PARAMETER");
    return cached(`${parameter}@${region}`, async () => {
        const pem = await getSSMParameter(parameter, region, true);
        if (!pem) {
            throw new Error(`SIGNING_CRITICAL: prescription signing key unavailable for region ${region}`);
        }
        const key = createPrivateKey(pem);
        if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
            throw new Error(`SIGNING_CRITICAL: prescription signing key must be RSA of at least ${MIN_RSA_BITS} bits`);
        }
        return key;
    });
}

function verificationKeys(region: string): Promise<KeyObject[]> {
    const parameter = setting("PRESCRIPTION_VERIFY_KEYS_PARAMETER");
    return cached(`${parameter}@${region}`, async () => {
        const stored = await getSSMParameter(parameter, region, false);
        if (!stored) {
            throw new Error(`SIGNING_CRITICAL: prescription verification keys unavailable for region ${region}`);
        }
        const pems: unknown = JSON.parse(stored);
        if (!Array.isArray(pems) || pems.length === 0 || !pems.every(item => typeof item === 'string')) {
            throw new Error('SIGNING_CRITICAL: prescription verification keys must be a non-empty JSON array of PEM strings');
        }
        // A private key pasted into this plain String parameter would verify silently while exposed: refuse it.
        if (pems.some(pem => pem.includes('PRIVATE KEY'))) {
            throw new Error('SIGNING_CRITICAL: prescription verification keys must be public keys only');
        }
        return pems.map(pem => createPublicKey(pem));
    });
}

/** Startup check for the doctor service: the signing key and verification keys of both regions load and validate. */
export async function assertSigningKeysReadable(): Promise<void> {
    await Promise.all(['US', 'EU'].flatMap(region => [signingKey(region), verificationKeys(region)]));
}

export async function signPrescription(payload: string, region: string): Promise<string> {
    const key = await signingKey(region);
    return sign(SIGNATURE_HASH, Buffer.from(payload), { key, padding: SIGNATURE_PADDING }).toString('base64');
}

export async function verifyPrescriptionSignature(payload: string, signatureBase64: string, region: string): Promise<boolean> {
    const keys = await verificationKeys(region);
    const signature = Buffer.from(signatureBase64, 'base64');
    return keys.some(key => verify(SIGNATURE_HASH, Buffer.from(payload), { key, padding: SIGNATURE_PADDING }, signature));
}
