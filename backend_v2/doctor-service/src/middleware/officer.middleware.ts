import { Request, Response, NextFunction } from 'express';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { COGNITO_CONFIG } from '../../../shared/aws-config';
import { writeAuditLog } from '../../../shared/audit';
import { safeError } from '../../../shared/logger';
import { resolveAuthRegion } from '../../../shared/region-context';
import { hasRole } from '../../../shared/roles';

type OfficerVerifier = { verify(token: string): Promise<Record<string, any>> };
const verifiers = new Map<string, OfficerVerifier>();

/** Tokens of the admin portal's own app client only; doctor and patient tokens never pass here. */
function officerVerifier(region: 'US' | 'EU'): OfficerVerifier {
    const known = verifiers.get(region);
    if (known) return known;
    const { USER_POOL_ID: userPoolId, CLIENT_ADMIN: clientId } = COGNITO_CONFIG[region];
    if (!userPoolId || !clientId) throw new Error('AUTH_CONFIG_MISSING');
    const cognito = CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: 'id' });
    const verifier: OfficerVerifier = { verify: async token => ({ ...await cognito.verify(token, { clientId, tokenUse: 'id' }) }) };
    verifiers.set(region, verifier);
    return verifier;
}

/** Sign-in for the credential review routes: an administrator, through the admin portal, in their own region. */
export async function requireCredentialOfficer(req: Request, res: Response, next: NextFunction) {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return res.status(401).json({ error: 'Unauthorized: Missing token' });
    let region: 'US' | 'EU';
    let verifier: OfficerVerifier;
    try {
        region = resolveAuthRegion(req.headers['x-user-region']) === 'EU' ? 'EU' : 'US';
    } catch {
        return res.status(400).json({ error: 'Unsupported region' });
    }
    try {
        verifier = officerVerifier(region);
    } catch (error) {
        safeError('Credential review sign-in is not configured', { reason: (error as Error).message });
        return res.status(503).json({ error: 'Credential review is not available' });
    }
    let payload: Record<string, any>;
    try {
        payload = await verifier.verify(token);
    } catch {
        return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
    }
    req.headers['x-user-region'] = region;
    if (!hasRole(payload['cognito:groups'], 'admin')) {
        await writeAuditLog(payload.sub, 'SYSTEM', 'UNAUTHORIZED_CREDENTIAL_REVIEW', 'Blocked a non-administrator', { region, ipAddress: req.ip, auditOutcome: '4' });
        return res.status(403).json({ error: 'Only an administrator can review credentials' });
    }
    (req as any).user = { id: payload.sub, sub: payload.sub, email: payload.email, region, isAdmin: true, isDoctor: false, isPatient: false };
    next();
}
