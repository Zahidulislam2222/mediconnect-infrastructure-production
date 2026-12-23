import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { getRegionalClient } from './aws-config';
import { requestJurisdiction } from './region-context';
import { setting } from './settings';
import { isPatientSuspended } from './account-status';
import { patientErasureConfirmed } from './erasure';

export type PatientAccessContext = {
  user?: { id?: string; region?: unknown; isDoctor?: boolean };
  headers: Record<string, unknown>;
  method?: string;
};

export function isPatientOwner(req: PatientAccessContext, patientId: unknown): boolean {
  const user = req.user;
  return typeof patientId === 'string' && typeof user?.id === 'string' && user.id === patientId;
}

/** The caller is this patient and an administrator suspended the account. Read fresh. */
export async function isSuspendedOwner(req: PatientAccessContext, patientId: string): Promise<boolean> {
  if (!isPatientOwner(req, patientId)) return false;
  const { Item } = await getRegionalClient(requestJurisdiction(req)).send(new GetCommand({
    TableName: setting('TABLE_PATIENTS'), Key: { patientId }, ConsistentRead: true,
    ProjectionExpression: '#status', ExpressionAttributeNames: { '#status': 'status' },
  }));
  return isPatientSuspended(Item);
}

/** A signed clinician role alone never grants access to an arbitrary patient's telemetry. */
export async function canReadPatientClinicalData(req: PatientAccessContext, patientId: string): Promise<boolean> {
  const user = req.user;
  if (!user?.id) return false;
  const db = getRegionalClient(requestJurisdiction(req));
  if (!isPatientOwner(req, patientId)) {
    if (user.isDoctor !== true) return false;
    const clinician = await db.send(new GetCommand({
      TableName: setting('DYNAMO_TABLE_DOCTORS'), Key: { doctorId: user.id },
      ProjectionExpression: 'verificationStatus', ConsistentRead: true,
    }));
    if (clinician.Item?.verificationStatus !== 'APPROVED') return false;
    const relationship = await db.send(new GetCommand({
      TableName: setting('TABLE_GRAPH'),
      Key: { PK: `PATIENT#${patientId}`, SK: `DOCTOR#${user.id}` },
      ConsistentRead: true,
    }));
    if (relationship.Item?.relationship !== 'isTreatedBy') return false;
  }
  return isPatientRecordOpen(db, patientId);
}

/**
 * The patient's records may be used: identity verified and no erasure started or done. An approval alone does not close them:
 * nothing starts an erasure by itself, and until it runs the doctors still treat this person.
 */
export async function isPatientRecordOpen(db: { send(command: GetCommand): Promise<{ Item?: Record<string, any> }> }, patientId: string): Promise<boolean> {
  const profile = await db.send(new GetCommand({
    // TABLE_PATIENTS is the patients table in every service; DYNAMO_TABLE is the doctors table in doctor-service.
    TableName: setting('TABLE_PATIENTS'), Key: { patientId },
    ProjectionExpression: 'isIdentityVerified, erasure', ConsistentRead: true,
  }));
  return profile.Item?.isIdentityVerified === true &&
    !['IN_PROGRESS', 'RETRY_REQUIRED', 'COMPLETED'].includes(profile.Item.erasure?.state);
}

/** No file may be added from the approval of an erasure on: its upload link could still work after the files were deleted. */
export async function acceptsPatientFiles(region: string, patientId: string): Promise<boolean> {
  const { Item } = await getRegionalClient(region).send(new GetCommand({
    TableName: setting('TABLE_PATIENTS'), Key: { patientId },
    ProjectionExpression: 'erasure, erasureApproval, #status', ExpressionAttributeNames: { '#status': 'status' }, ConsistentRead: true,
  }));
  return Item !== undefined && !patientErasureConfirmed(Item);
}
