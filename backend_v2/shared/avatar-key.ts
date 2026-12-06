/**
 * Profile-photo ownership (Phase 4 review 2 #1).
 *
 * The hub sends either the S3 key it uploaded (`<folder>/<id>/profile_picture.<ext>`) or the signed URL the profile
 * read returned for it. The photo is later signed for download by the service, so a value naming any object outside
 * the caller's own folder would let the caller read it (for example another doctor's ID card). Only a single object
 * directly inside the caller's own folder is accepted.
 */
const STORED_KEY = /(patient|doctor)\/[a-zA-Z0-9-]+\/[^?]+/;

export type AvatarDecision =
    | { kind: 'own'; key: string }
    /** Not an S3 object of this service (an older external URL echoed back): leave the stored value unchanged. */
    | { kind: 'not-a-key' }
    | { kind: 'refused' };

export function ownAvatarKey(folder: 'doctor' | 'patient', ownerId: string, value: string): AvatarDecision {
    const match = value.match(STORED_KEY);
    if (!match) return { kind: 'not-a-key' };
    const key = match[0];
    const prefix = `${folder}/${ownerId}/`;
    if (!ownerId || !key.startsWith(prefix)) return { kind: 'refused' };
    const name = key.slice(prefix.length);
    if (!name || name.includes('/') || name.includes('..')) return { kind: 'refused' };
    return { kind: 'own', key };
}
