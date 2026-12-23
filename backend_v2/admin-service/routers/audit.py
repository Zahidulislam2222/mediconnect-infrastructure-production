"""
Admin Audit Log Viewer
=======================
HIPAA compliance: Provides read-only access to audit logs.
Only admin users can view audit trails.
"""

import heapq
import json
import logging
from typing import Dict, Any, Optional
from fastapi import APIRouter, Depends, Query, HTTPException
from boto3.dynamodb.conditions import Attr

from middleware.auth import admin_region, require_admin
from utils.dynamo import get_table, TABLE_AUDIT
from utils.audit import write_audit_log

logger = logging.getLogger("admin-audit")
router = APIRouter()

# The table has a random key and no index by time, so the newest entries are found by reading it. One page is up to 1 MB.
# Beyond this many pages the answer says it is incomplete; before that an index by time is needed (TASKS.md).
MAX_PAGES = 300


def _position(item: Dict[str, Any]) -> tuple[str, str]:
    return str(item.get("timestamp", "")), str(item.get("logId", ""))


def _newest(table, limit: int, condition=None, before: Optional[tuple[str, str]] = None) -> tuple[list[Dict[str, Any]], bool, bool]:
    """The newest matching entries, whether older ones exist, and whether the whole table was read."""
    query = {"FilterExpression": condition} if condition is not None else {}
    newest: list[Dict[str, Any]] = []
    for _ in range(MAX_PAGES):
        page = table.scan(**query)
        found = (item for item in page.get("Items", []) if before is None or _position(item) < before)
        newest = heapq.nlargest(limit + 1, [*newest, *found], key=_position)
        if not page.get("LastEvaluatedKey"):
            return newest[:limit], len(newest) > limit, True
        query["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    logger.error("[AUDIT] The audit table is larger than %s pages; the newest entries may be missing", MAX_PAGES)
    return newest[:limit], len(newest) > limit, False


def _cursor(start_key: str) -> tuple[str, str]:
    try:
        key = json.loads(start_key)
        return str(key["timestamp"]), str(key["logId"])
    except (ValueError, KeyError, TypeError) as error:
        raise HTTPException(status_code=400, detail="This page of the audit log is not available. Please reload the list.") from error


@router.get("/logs")
async def get_audit_logs(
    region: str = Depends(admin_region),
    actor_id: Optional[str] = Query(None, description="Filter by actor ID"),
    action: Optional[str] = Query(None, description="Filter by action type"),
    limit: int = Query(50, ge=1, le=200),
    start_key: Optional[str] = None,
    admin: Dict[str, Any] = Depends(require_admin),
):
    """
    Query audit logs with optional filters.
    Returns most recent entries first.
    """
    table = get_table(TABLE_AUDIT, region)

    condition = Attr("actorId").eq(actor_id) if actor_id else None
    if action:
        condition = Attr("action").eq(action) if condition is None else condition & Attr("action").eq(action)

    items, more, complete = _newest(table, limit, condition, _cursor(start_key) if start_key else None)

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_VIEW_AUDIT_LOGS",
        f"Admin queried audit logs (filters: actor={actor_id}, action={action})",
        region
    )

    return {
        "logs": items,
        "count": len(items),
        "lastEvaluatedKey": {"timestamp": items[-1].get("timestamp"), "logId": items[-1].get("logId")} if more else None,
        "complete": complete,
    }


@router.get("/logs/actions")
async def get_audit_action_types(
    admin: Dict[str, Any] = Depends(require_admin),
):
    """
    Returns all known audit action types for filter dropdown.
    """
    return {
        "actions": [
            "CREATE_PROFILE", "UPDATE_PROFILE", "DELETE_PROFILE",
            "READ_PROFILE", "READ_PATIENT_BY_ID",
            "IDENTITY_VERIFIED", "CONSENT_FAILURE",
            "CREATE_BOOKING", "CANCEL_BOOKING", "UPDATE_APPOINTMENT",
            "PATIENT_CHECK_IN", "APPOINTMENT_STATUS_CHANGE",
            "READ_APPOINTMENTS", "READ_SCHEDULE", "READ_BILLING",
            "PAYMENT_SUBMITTED", "HIPAA_VIOLATION_ATTEMPT",
            "HIJACK_ATTEMPT", "FRAUD_ATTEMPT", "SPOOF_ATTEMPT",
            "UNAUTHORIZED_BILLING_ACCESS", "ILLEGAL_ANALYTICS_ACCESS",
            "AUTH_FAILURE", "SYMPTOM_CHECK", "IMAGE_ANALYSIS",
            "ADMIN_SUSPEND_PATIENT", "ADMIN_SUSPEND_DOCTOR",
            "ADMIN_REACTIVATE_PATIENT", "ADMIN_REACTIVATE_DOCTOR",
            "ADMIN_VIEW_OVERVIEW", "ADMIN_VIEW_REVENUE",
        ]
    }


@router.get("/logs/user/{user_id}")
async def get_user_audit_trail(
    user_id: str,
    region: str = Depends(admin_region),
    limit: int = Query(100, ge=1, le=500),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """
    Get complete audit trail for a specific user.
    Used for HIPAA compliance investigations.
    """
    table = get_table(TABLE_AUDIT, region)

    # This service names the person in targetId, the other services in patientId.
    about = Attr("actorId").eq(user_id) | Attr("targetId").eq(user_id) | Attr("patientId").eq(user_id)
    items, more, complete = _newest(table, limit, about)

    await write_audit_log(
        admin["id"], user_id, "ADMIN_VIEW_USER_AUDIT_TRAIL",
        f"Admin viewed audit trail for user {user_id[:8]}...",
        region
    )

    return {
        "userId": user_id,
        "logs": items,
        "count": len(items),
        "complete": complete and not more,
    }
