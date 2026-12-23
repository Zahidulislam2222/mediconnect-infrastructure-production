"""
Admin User Management Router
=============================
Provides admin-level CRUD for patients and doctors.
All endpoints require admin Cognito group membership.
"""

import logging
from typing import Dict, Any, Optional
from datetime import datetime, timezone
from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from middleware.auth import admin_region, require_admin
from utils.dynamo import get_table, TABLE_PATIENTS, TABLE_DOCTORS, TABLE_APPOINTMENTS
from utils.audit import write_audit_log
from utils.phi import readable
from utils.doctor_status import (ERASED_DOCTOR_STATUS, NOT_ERASED_CONDITION, PENDING_CLOSURE_STATUS, SUSPENDED_DOCTOR_STATUS, is_condition_failure,
                                 is_erased)
from utils.patient_status import (ACTIVE_PATIENT_STATUS, NOT_ERASED_PATIENT_CONDITION, NOT_ERASED_PATIENT_VALUES,
                                  SUSPENDED_PATIENT_STATUS, is_erased_patient)

logger = logging.getLogger("admin-users")
router = APIRouter()


# ─── Request / Response Models ────────────────────────────────────────────

class SuspendRequest(BaseModel):
    reason: str

class ReactivateRequest(BaseModel):
    reason: str


def _change_patient(table, patient_id: str, item: Dict[str, Any], **change) -> None:
    """Writes only while the patient is not being erased and still has the status the administrator saw."""
    seen = {":seen": item["status"]} if "status" in item else {}
    names, values = {"#s": "status"}, {**change.pop("values"), **NOT_ERASED_PATIENT_VALUES, **seen}
    try:
        table.update_item(Key={"patientId": patient_id}, ExpressionAttributeNames=names, ExpressionAttributeValues=values,
                          ConditionExpression=f"{NOT_ERASED_PATIENT_CONDITION} AND " + ("#s = :seen" if seen else "attribute_not_exists(#s)"), **change)
    except ClientError as error:
        if is_condition_failure(error):
            raise HTTPException(status_code=409, detail="The account changed meanwhile. Reload it and try again.") from error
        raise


# ─── PATIENT MANAGEMENT ──────────────────────────────────────────────────

@router.get("/patients")
async def list_patients(
    region: str = Depends(admin_region),
    limit: int = Query(50, ge=1, le=100),
    start_key: Optional[str] = None,
    admin: Dict[str, Any] = Depends(require_admin),
):
    """List all patients with pagination."""
    table = get_table(TABLE_PATIENTS, region)

    scan_kwargs = {"Limit": limit}
    if start_key:
        import json
        try:
            scan_kwargs["ExclusiveStartKey"] = json.loads(start_key)
        except Exception:
            pass

    response = table.scan(**scan_kwargs)

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_LIST_PATIENTS",
        f"Listed {len(response.get('Items', []))} patients",
        region, {"limit": limit}
    )

    return {
        "patients": [readable(item, region) for item in response.get("Items", [])],
        "count": len(response.get("Items", [])),
        "lastEvaluatedKey": response.get("LastEvaluatedKey"),
    }


@router.get("/patients/{patient_id}")
async def get_patient(
    patient_id: str,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Get detailed patient profile."""
    table = get_table(TABLE_PATIENTS, region)
    response = table.get_item(Key={"patientId": patient_id})

    if "Item" not in response:
        raise HTTPException(status_code=404, detail="Patient not found")

    await write_audit_log(
        admin["id"], patient_id, "ADMIN_VIEW_PATIENT",
        "Admin viewed patient record", region
    )

    return readable(response["Item"], region)


@router.post("/patients/{patient_id}/suspend")
async def suspend_patient(
    patient_id: str,
    body: SuspendRequest,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Suspend a patient account: nothing new can be started (shared/account-status.ts). An erased patient stays erased."""
    table = get_table(TABLE_PATIENTS, region)

    item = table.get_item(Key={"patientId": patient_id}, ConsistentRead=True).get("Item")
    if not item:
        raise HTTPException(status_code=404, detail="Patient not found")
    if is_erased_patient(item):
        raise HTTPException(status_code=400, detail="Cannot suspend a deleted account")

    # The status before the suspension comes back at reactivation; a second suspension updates the reason only.
    before = item.get("statusBeforeSuspension") if item.get("status") == SUSPENDED_PATIENT_STATUS else item.get("status")
    _change_patient(
        table, patient_id, item,
        UpdateExpression="SET #s = :s, statusBeforeSuspension = :before, suspendedAt = :now, suspendedBy = :admin, suspendReason = :reason",
        values={":s": SUSPENDED_PATIENT_STATUS, ":before": before or ACTIVE_PATIENT_STATUS, ":now": datetime.now(timezone.utc).isoformat(),
                ":admin": admin["id"], ":reason": body.reason},
    )

    await write_audit_log(
        admin["id"], patient_id, "ADMIN_SUSPEND_PATIENT",
        f"Patient suspended: {body.reason}", region
    )

    return {"message": "Patient account suspended", "patientId": patient_id}


@router.post("/patients/{patient_id}/reactivate")
async def reactivate_patient(
    patient_id: str,
    body: ReactivateRequest,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Reactivate a suspended patient account."""
    table = get_table(TABLE_PATIENTS, region)

    item = table.get_item(Key={"patientId": patient_id}, ConsistentRead=True).get("Item")
    if not item:
        raise HTTPException(status_code=404, detail="Patient not found")
    if is_erased_patient(item) or item.get("status") != SUSPENDED_PATIENT_STATUS:
        raise HTTPException(status_code=400, detail="Patient is not suspended")

    _change_patient(
        table, patient_id, item,
        UpdateExpression="SET #s = :s, reactivatedAt = :now, reactivatedBy = :admin REMOVE statusBeforeSuspension, suspendedAt, suspendedBy, suspendReason",
        values={":s": item.get("statusBeforeSuspension") or ACTIVE_PATIENT_STATUS, ":now": datetime.now(timezone.utc).isoformat(), ":admin": admin["id"]},
    )

    await write_audit_log(
        admin["id"], patient_id, "ADMIN_REACTIVATE_PATIENT",
        f"Patient reactivated: {body.reason}", region
    )

    return {"message": "Patient account reactivated", "patientId": patient_id}


# ─── DOCTOR MANAGEMENT ───────────────────────────────────────────────────

@router.get("/doctors")
async def list_doctors(
    region: str = Depends(admin_region),
    limit: int = Query(50, ge=1, le=100),
    start_key: Optional[str] = None,
    admin: Dict[str, Any] = Depends(require_admin),
):
    """List all doctors with pagination."""
    table = get_table(TABLE_DOCTORS, region)

    scan_kwargs = {"Limit": limit}
    if start_key:
        import json
        try:
            scan_kwargs["ExclusiveStartKey"] = json.loads(start_key)
        except Exception:
            pass

    response = table.scan(**scan_kwargs)

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_LIST_DOCTORS",
        f"Listed {len(response.get('Items', []))} doctors",
        region, {"limit": limit}
    )

    return {
        "doctors": [readable(item, region) for item in response.get("Items", [])],
        "count": len(response.get("Items", [])),
        "lastEvaluatedKey": response.get("LastEvaluatedKey"),
    }


@router.get("/doctors/{doctor_id}")
async def get_doctor(
    doctor_id: str,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Get detailed doctor profile."""
    table = get_table(TABLE_DOCTORS, region)
    response = table.get_item(Key={"doctorId": doctor_id})

    if "Item" not in response:
        raise HTTPException(status_code=404, detail="Doctor not found")

    await write_audit_log(
        admin["id"], doctor_id, "ADMIN_VIEW_DOCTOR",
        "Admin viewed doctor record", region
    )

    return readable(response["Item"], region)


@router.post("/doctors/{doctor_id}/suspend")
async def suspend_doctor(
    doctor_id: str,
    body: SuspendRequest,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Suspend a doctor account. An erased doctor is never suspended (T8-62: suspend then reactivate would undo it).

    T8-66 (owner decision 2026-12-06): the status held before the suspension is kept in statusBeforeSuspension so that
    reactivation restores it (an unverified doctor is not approved by a suspend/reactivate cycle). Suspending an already
    suspended doctor updates the reason only and keeps the recorded prior status. The write is conditioned on the
    status read, so a concurrent change is answered 409 instead of recording a stale prior status.
    """
    table = get_table(TABLE_DOCTORS, region)

    response = table.get_item(Key={"doctorId": doctor_id})
    item = response.get("Item")
    if is_erased(item):
        raise HTTPException(status_code=404, detail="Doctor not found")

    prior = item.get("verificationStatus")
    already_suspended = prior == SUSPENDED_DOCTOR_STATUS
    values = {
        ":s": SUSPENDED_DOCTOR_STATUS,
        ":erased": ERASED_DOCTOR_STATUS,
        ":now": datetime.now(timezone.utc).isoformat(),
        ":admin": admin["id"],
        ":reason": body.reason,
    }
    update = "SET verificationStatus = :s, suspendedAt = :now, suspendedBy = :admin, suspendReason = :reason"
    if prior is None:
        fence = "attribute_not_exists(verificationStatus)"
    else:
        fence = "verificationStatus = :prior"
        values[":prior"] = prior
    if not already_suspended and prior is not None:
        update += ", statusBeforeSuspension = :prior"
    try:
        table.update_item(
            Key={"doctorId": doctor_id},
            UpdateExpression=update,
            ConditionExpression=f"{NOT_ERASED_CONDITION} AND {fence}",
            ExpressionAttributeValues=values,
        )
    except ClientError as error:
        if is_condition_failure(error):
            current = table.get_item(Key={"doctorId": doctor_id}).get("Item")
            if is_erased(current):
                raise HTTPException(status_code=404, detail="Doctor not found") from error
            raise HTTPException(status_code=409, detail="Doctor status changed; retry") from error
        raise

    await write_audit_log(
        admin["id"], doctor_id, "ADMIN_SUSPEND_DOCTOR",
        f"Doctor suspended: {body.reason}", region
    )

    return {"message": "Doctor account suspended", "doctorId": doctor_id}


@router.post("/doctors/{doctor_id}/reactivate")
async def reactivate_doctor(
    doctor_id: str,
    body: ReactivateRequest,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Reactivate a suspended doctor account, restoring the status recorded at suspension (T8-66).

    A row suspended before T8-66 has no recorded status: it returns to APPROVED only if the doctor's identity was
    verified, otherwise to UNVERIFIED, so reactivation never approves an unverified doctor.

    Only a SUSPENDED doctor can be reactivated (T8-62): an erased (DELETED) doctor must never be set back to APPROVED,
    which would put the anonymized row back into the patient booking list. The check is repeated as a condition on the
    write, so an erasure that lands between the read and the write is not undone.
    """
    table = get_table(TABLE_DOCTORS, region)

    response = table.get_item(Key={"doctorId": doctor_id})
    if is_erased(response.get("Item")):
        raise HTTPException(status_code=404, detail="Doctor not found")

    item = response["Item"]
    if item.get("verificationStatus") != SUSPENDED_DOCTOR_STATUS:
        raise HTTPException(status_code=400, detail="Doctor is not suspended")
    # Phase 4 review #3: while the doctor's own closure request is pending, the suspension belongs to that request;
    # the closure is decided first (reject_closure restores the right status).
    if item.get("closureStatus") == PENDING_CLOSURE_STATUS:
        raise HTTPException(status_code=409, detail="Closure request pending; approve or reject it first")
    restored = item.get("statusBeforeSuspension")
    if restored in (None, SUSPENDED_DOCTOR_STATUS, ERASED_DOCTOR_STATUS):
        restored = "APPROVED" if item.get("isIdentityVerified") is True else "UNVERIFIED"

    try:
        table.update_item(
            Key={"doctorId": doctor_id},
            UpdateExpression="SET verificationStatus = :s, reactivatedAt = :now, reactivatedBy = :admin "
                             "REMOVE suspendedAt, suspendedBy, suspendReason, statusBeforeSuspension",
            ConditionExpression="attribute_not_exists(erasureStartedAt) AND verificationStatus = :suspended "
                                "AND (attribute_not_exists(closureStatus) OR closureStatus <> :pendingClosure)",
            ExpressionAttributeValues={
                ":s": restored,
                ":suspended": SUSPENDED_DOCTOR_STATUS,
                ":pendingClosure": PENDING_CLOSURE_STATUS,
                ":now": datetime.now(timezone.utc).isoformat(),
                ":admin": admin["id"],
            },
        )
    except ClientError as error:
        if is_condition_failure(error):
            raise HTTPException(status_code=409, detail="Doctor is no longer suspended") from error
        raise

    await write_audit_log(
        admin["id"], doctor_id, "ADMIN_REACTIVATE_DOCTOR",
        f"Doctor reactivated: {body.reason}", region
    )

    return {"message": "Doctor account reactivated", "doctorId": doctor_id, "verificationStatus": restored}
