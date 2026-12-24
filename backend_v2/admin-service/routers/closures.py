"""
Admin Doctor Closure Management Router
=======================================
Allows admins to review, approve, or reject doctor account closure requests.
All endpoints require admin Cognito group membership.
"""

import logging
from typing import Dict, Any
from datetime import datetime, timezone
from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from middleware.auth import admin_region, require_admin
from utils.dynamo import get_table, TABLE_DOCTORS, TABLE_APPOINTMENTS
from utils.audit import write_audit_log
from utils.phi import readable
from utils.doctor_status import (ERASED_DOCTOR_STATUS, NOT_ERASED_CONDITION, PENDING_CLOSURE_STATUS, SUSPENDED_DOCTOR_STATUS,
                                 is_condition_failure, is_erased)

# closureStatus of a doctor waiting for an admin decision (protocol constant, set by doctor-service requestDoctorClosure).
# Both decisions are conditioned on the doctor still waiting and not erased (T8-62 review 1).
CLOSURE_DECISION_CONDITION = NOT_ERASED_CONDITION + " AND closureStatus = :pending"

logger = logging.getLogger("admin-closures")
router = APIRouter()


class ClosureDecisionRequest(BaseModel):
    reason: str


@router.get("/pending")
async def list_pending_closures(
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """List all doctors with PENDING_CLOSURE status."""
    table = get_table(TABLE_DOCTORS, region)

    response = table.scan(
        FilterExpression="closureStatus = :status",
        ExpressionAttributeValues={":status": PENDING_CLOSURE_STATUS},
    )
    # Doctors erased by an older version kept their closureStatus; there is nothing left to approve.
    pending = [item for item in response.get("Items", []) if not is_erased(item)]

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_LIST_PENDING_CLOSURES",
        f"Listed {len(pending)} pending closures",
        region,
    )

    return {
        "pendingClosures": [readable(item, region) for item in pending],
        "count": len(pending),
    }


@router.get("/{doctor_id}")
async def get_closure_details(
    doctor_id: str,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Get doctor details and their pending appointments for closure review."""
    doctor_table = get_table(TABLE_DOCTORS, region)
    appt_table = get_table(TABLE_APPOINTMENTS, region)

    doctor_resp = doctor_table.get_item(Key={"doctorId": doctor_id})
    if "Item" not in doctor_resp:
        raise HTTPException(status_code=404, detail="Doctor not found")

    doctor = doctor_resp["Item"]
    if doctor.get("closureStatus") != "PENDING_CLOSURE":
        raise HTTPException(status_code=400, detail="Doctor does not have a pending closure request")

    appt_resp = appt_table.scan(
        FilterExpression="doctorId = :did AND #s <> :cancelled",
        ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues={
            ":did": doctor_id,
            ":cancelled": "CANCELLED",
        },
    )

    await write_audit_log(
        admin["id"], doctor_id, "ADMIN_VIEW_CLOSURE_DETAILS",
        "Admin reviewed doctor closure request", region,
    )

    return {
        "doctor": readable(doctor, region),
        "pendingAppointments": [readable(item, region) for item in appt_resp.get("Items", [])],
        "appointmentCount": len(appt_resp.get("Items", [])),
    }


@router.post("/{doctor_id}/approve")
async def approve_closure(
    doctor_id: str,
    body: ClosureDecisionRequest,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Approve a doctor's closure request. Doctor can then finalize deletion."""
    table = get_table(TABLE_DOCTORS, region)

    response = table.get_item(Key={"doctorId": doctor_id})
    if is_erased(response.get("Item")):
        raise HTTPException(status_code=404, detail="Doctor not found")

    if response["Item"].get("closureStatus") != PENDING_CLOSURE_STATUS:
        raise HTTPException(status_code=400, detail="Doctor does not have a pending closure request")

    try:
        table.update_item(
            Key={"doctorId": doctor_id},
            UpdateExpression="SET closureStatus = :s, closureApprovedAt = :now, closureApprovedBy = :admin, closureReason = :reason",
            ConditionExpression=CLOSURE_DECISION_CONDITION,
            ExpressionAttributeValues={
                ":s": "APPROVED_FOR_DELETION",
                ":pending": PENDING_CLOSURE_STATUS,
                ":erased": ERASED_DOCTOR_STATUS,
                ":now": datetime.now(timezone.utc).isoformat(),
                ":admin": admin["id"],
                ":reason": body.reason,
            },
        )
    except ClientError as error:
        if is_condition_failure(error):
            raise HTTPException(status_code=409, detail="Closure request is no longer pending") from error
        raise

    await write_audit_log(
        admin["id"], doctor_id, "ADMIN_APPROVE_CLOSURE",
        f"Doctor closure approved: {body.reason}", region,
    )

    return {
        "message": "Doctor closure approved. Doctor can now finalize account deletion.",
        "doctorId": doctor_id,
    }


@router.post("/{doctor_id}/reject")
async def reject_closure(
    doctor_id: str,
    body: ClosureDecisionRequest,
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Reject a doctor's closure request. Reactivates the account."""
    table = get_table(TABLE_DOCTORS, region)

    response = table.get_item(Key={"doctorId": doctor_id})
    if is_erased(response.get("Item")):
        raise HTTPException(status_code=404, detail="Doctor not found")

    item = response["Item"]
    if item.get("closureStatus") != PENDING_CLOSURE_STATUS:
        raise HTTPException(status_code=400, detail="Doctor does not have a pending closure request")
    # T8-66: restore the status held when the closure was requested (doctor-service records statusBeforeClosure);
    # a doctor who was suspended by an admin stays suspended. A request made before T8-66 has none recorded: the
    # doctor returns to APPROVED only if identity-verified, otherwise to UNVERIFIED.
    before_closure = item.get("statusBeforeClosure")
    if before_closure in (None, ERASED_DOCTOR_STATUS):
        before_closure = "APPROVED" if item.get("isIdentityVerified") is True else "UNVERIFIED"
    # Phase 4 review #3: an admin suspension (suspendedBy) made before or during the pending closure outlives the
    # rejection: the doctor stays SUSPENDED and the pre-closure status is kept for a later reactivation. The write is
    # fenced on the suspension state read here, so a suspension landing in between is answered 409, not undone.
    admin_suspended = item.get("suspendedBy") is not None
    restored = SUSPENDED_DOCTOR_STATUS if admin_suspended else before_closure
    update = ("SET closureStatus = :removed, verificationStatus = :s, closureRejectedAt = :now, closureRejectedBy = :admin, "
              "closureRejectionReason = :reason")
    values = {
        ":removed": "REJECTED",
        ":s": restored,
        ":pending": PENDING_CLOSURE_STATUS,
        ":erased": ERASED_DOCTOR_STATUS,
        ":now": datetime.now(timezone.utc).isoformat(),
        ":admin": admin["id"],
        ":reason": body.reason,
    }
    if admin_suspended and before_closure != SUSPENDED_DOCTOR_STATUS:
        update += ", statusBeforeSuspension = if_not_exists(statusBeforeSuspension, :before)"
        values[":before"] = before_closure
    update += " REMOVE closureApprovedAt, closureApprovedBy, statusBeforeClosure"
    fence = "attribute_exists(suspendedBy)" if admin_suspended else "attribute_not_exists(suspendedBy)"

    try:
        table.update_item(
            Key={"doctorId": doctor_id},
            UpdateExpression=update,
            ConditionExpression=f"{CLOSURE_DECISION_CONDITION} AND {fence}",
            ExpressionAttributeValues=values,
        )
    except ClientError as error:
        if is_condition_failure(error):
            raise HTTPException(status_code=409, detail="Closure request is no longer pending") from error
        raise

    await write_audit_log(
        admin["id"], doctor_id, "ADMIN_REJECT_CLOSURE",
        f"Doctor closure rejected: {body.reason}", region,
    )

    return {
        "message": "Closure request rejected. Doctor account status restored.",
        "doctorId": doctor_id,
        "verificationStatus": restored,
    }
