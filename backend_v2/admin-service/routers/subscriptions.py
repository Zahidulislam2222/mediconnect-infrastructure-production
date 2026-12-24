"""
Admin Subscription Dashboard
=============================
Admin subscription management and fraud monitoring (T4-5, owner decision 2026-12-06: fix and mount).
Mounted at /api/v1/admin. Every endpoint requires the admin group; every change is audited with the admin's id.

Freeze model (shared with booking-service webhook.controller, T8-36): a subscription row carries the set of reasons
that block its benefits (blockingDisputeIds) and the flag booking reads (disputeFrozen). An admin freeze adds the
reason ADMIN_FREEZE_ID; an admin unfreeze removes only that reason and clears the flag only when no Stripe dispute
still blocks the row. Rows are never created here.
"""

import logging
from typing import Dict, Any, Optional, List
from datetime import datetime, timezone
from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from middleware.auth import admin_region, require_admin
from utils.dynamo import get_table, TABLE_SUBSCRIPTIONS, TABLE_APPOINTMENTS, TABLE_DOCTORS
from utils.audit import write_audit_log
from utils.doctor_status import is_condition_failure, is_erased

logger = logging.getLogger("admin-subscriptions")
router = APIRouter()

# Protocol constant: the blocking reason an admin freeze adds (Stripe dispute ids start with "dp_" and never clash).
ADMIN_FREEZE_ID = "ADMIN_FREEZE"
# Fraud heuristics (operator-tunable thresholds kept together here).
QUICK_CANCEL_DAYS = 7
HIGH_FREQUENCY_VISITS = 8
APPOINTMENT_SAMPLE_LIMIT = 500


class FreezeRequest(BaseModel):
    reason: str = Field(..., min_length=3, max_length=500)


def _scan_all(table, **kwargs) -> List[Dict[str, Any]]:
    """Every matching row, across scan pages (a single scan stops at 1 MB)."""
    items: List[Dict[str, Any]] = []
    while True:
        page = table.scan(**kwargs)
        items.extend(page.get("Items", []))
        start = page.get("LastEvaluatedKey")
        if not start:
            return items
        kwargs["ExclusiveStartKey"] = start


# ─── LIST SUBSCRIPTIONS ──────────────────────────────────────────────────

@router.get("/subscriptions")
async def list_subscriptions(
    status: Optional[str] = Query(None, description="Filter by status: active, past_due, cancelled, incomplete"),
    plan: Optional[str] = Query(None, description="Filter by plan: plus, premium"),
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """List the region's subscriptions with optional filters (all pages)."""
    scan_kwargs: Dict[str, Any] = {}
    filter_parts = []
    names: Dict[str, str] = {}
    values: Dict[str, Any] = {}
    if status:
        filter_parts.append("#s = :status")
        names["#s"] = "status"
        values[":status"] = status
    if plan:
        filter_parts.append("planId = :plan")
        values[":plan"] = plan
    if filter_parts:
        scan_kwargs["FilterExpression"] = " AND ".join(filter_parts)
        scan_kwargs["ExpressionAttributeValues"] = values
        if names:
            scan_kwargs["ExpressionAttributeNames"] = names
    items = _scan_all(get_table(TABLE_SUBSCRIPTIONS, region), **scan_kwargs)
    await write_audit_log(admin["id"], "SYSTEM", "ADMIN_LIST_SUBSCRIPTIONS", f"Listed {len(items)} subscriptions", region)
    return {"subscriptions": items, "count": len(items)}


# ─── SUBSCRIPTION METRICS ────────────────────────────────────────────────

@router.get("/subscriptions/metrics")
async def get_subscription_metrics(region: str = Depends(admin_region), admin: Dict[str, Any] = Depends(require_admin)):
    """Plan and status counts for the region. Revenue comes from Stripe and the revenue analytics, not from here."""
    items = _scan_all(get_table(TABLE_SUBSCRIPTIONS, region))
    by_status: Dict[str, int] = {}
    active_by_plan: Dict[str, int] = {}
    for item in items:
        state = str(item.get("status", "unknown"))
        by_status[state] = by_status.get(state, 0) + 1
        if state == "active":
            plan = str(item.get("planId", "unknown"))
            active_by_plan[plan] = active_by_plan.get(plan, 0) + 1
    frozen = sum(1 for item in items if item.get("disputeFrozen") is True)
    await write_audit_log(admin["id"], "SYSTEM", "ADMIN_SUBSCRIPTION_METRICS", "Viewed subscription metrics", region)
    return {"by_status": by_status, "active_by_plan": active_by_plan, "frozen": frozen, "total_subscribers_ever": len(items)}


# ─── SINGLE SUBSCRIPTION DETAIL ─────────────────────────────────────────

@router.get("/subscriptions/{patient_id}")
async def get_subscription_detail(patient_id: str, region: str = Depends(admin_region), admin: Dict[str, Any] = Depends(require_admin)):
    """One patient's subscription."""
    item = get_table(TABLE_SUBSCRIPTIONS, region).get_item(Key={"patientId": patient_id}).get("Item")
    if not item:
        raise HTTPException(status_code=404, detail="No subscription found for this patient")
    await write_audit_log(admin["id"], patient_id, "ADMIN_READ_SUBSCRIPTION", "Viewed subscription", region)
    return item


# ─── FREEZE / UNFREEZE ──────────────────────────────────────────────────

@router.post("/subscriptions/{patient_id}/freeze")
async def freeze_subscription(patient_id: str, body: FreezeRequest, region: str = Depends(admin_region),
                              admin: Dict[str, Any] = Depends(require_admin)):
    """Freeze a subscription's benefits (fraud or dispute follow-up)."""
    now = datetime.now(timezone.utc).isoformat()
    try:
        get_table(TABLE_SUBSCRIPTIONS, region).update_item(
            Key={"patientId": patient_id},
            UpdateExpression="ADD blockingDisputeIds :ids SET disputeFrozen = :true, adminFrozenAt = :now, "
                             "adminFrozenBy = :admin, adminFreezeReason = :reason, updatedAt = :now",
            ConditionExpression="attribute_exists(patientId)",
            ExpressionAttributeValues={":ids": {ADMIN_FREEZE_ID}, ":true": True, ":now": now,
                                       ":admin": admin["id"], ":reason": body.reason},
        )
    except ClientError as error:
        if is_condition_failure(error):
            raise HTTPException(status_code=404, detail="No subscription found for this patient") from error
        raise
    await write_audit_log(admin["id"], patient_id, "SUBSCRIPTION_FROZEN", f"Reason: {body.reason}", region)
    return {"message": "Subscription frozen", "patientId": patient_id}


@router.post("/subscriptions/{patient_id}/unfreeze")
async def unfreeze_subscription(patient_id: str, region: str = Depends(admin_region), admin: Dict[str, Any] = Depends(require_admin)):
    """Remove the admin freeze; benefits return only when no Stripe dispute still blocks them.

    Phase 4 review #9: only an admin freeze can be removed here. A row without ADMIN_FREEZE in its blocking set (a
    Stripe dispute freeze, or a flag-only freeze from before T8-36) is answered 409 and left frozen.
    """
    table = get_table(TABLE_SUBSCRIPTIONS, region)
    now = datetime.now(timezone.utc).isoformat()
    try:
        table.update_item(
            Key={"patientId": patient_id},
            UpdateExpression="DELETE blockingDisputeIds :ids SET updatedAt = :now REMOVE adminFrozenAt, adminFrozenBy, adminFreezeReason",
            ConditionExpression="attribute_exists(patientId) AND contains(blockingDisputeIds, :admin)",
            ExpressionAttributeValues={":ids": {ADMIN_FREEZE_ID}, ":admin": ADMIN_FREEZE_ID, ":now": now},
        )
    except ClientError as error:
        if is_condition_failure(error):
            if not table.get_item(Key={"patientId": patient_id}, ConsistentRead=True).get("Item"):
                raise HTTPException(status_code=404, detail="No subscription found for this patient") from error
            raise HTTPException(status_code=409, detail="This subscription has no admin freeze to remove") from error
        raise
    still_frozen = False
    try:
        table.update_item(
            Key={"patientId": patient_id},
            UpdateExpression="SET disputeFrozen = :false",
            ConditionExpression="attribute_exists(patientId) AND attribute_not_exists(blockingDisputeIds)",
            ExpressionAttributeValues={":false": False},
        )
    except ClientError as error:
        if not is_condition_failure(error):
            raise
        still_frozen = True
    await write_audit_log(admin["id"], patient_id, "SUBSCRIPTION_UNFROZEN",
                          "Admin freeze removed" + ("; an open dispute keeps it frozen" if still_frozen else ""), region)
    return {"message": "Admin freeze removed", "patientId": patient_id, "stillFrozen": still_frozen}


# ─── FRAUD MONITORING ────────────────────────────────────────────────────

@router.get("/fraud/alerts")
async def get_fraud_alerts(region: str = Depends(admin_region), admin: Dict[str, Any] = Depends(require_admin)):
    """Suspicious subscription patterns: quick cancellations, frozen subscriptions, and frequent same doctor-patient
    pairs among a sample of confirmed appointments (the pair check reads at most APPOINTMENT_SAMPLE_LIMIT rows)."""
    alerts: List[Dict[str, Any]] = []
    for sub in _scan_all(get_table(TABLE_SUBSCRIPTIONS, region)):
        if sub.get("status") == "cancelled" and sub.get("createdAt") and sub.get("updatedAt"):
            try:
                created = datetime.fromisoformat(str(sub["createdAt"]).replace("Z", "+00:00"))
                updated = datetime.fromisoformat(str(sub["updatedAt"]).replace("Z", "+00:00"))
            except (ValueError, TypeError):
                created = updated = None
            if created and updated and (updated - created).days <= QUICK_CANCEL_DAYS:
                alerts.append({"type": "QUICK_CANCEL", "severity": "MEDIUM", "patientId": sub["patientId"],
                               "detail": f"Subscription cancelled {(updated - created).days} days after creation"})
        if sub.get("disputeFrozen") is True:
            alerts.append({"type": "FROZEN", "severity": "HIGH", "patientId": sub["patientId"],
                           "detail": "Subscription benefits are frozen (dispute or admin freeze)"})

    apts = get_table(TABLE_APPOINTMENTS, region).scan(
        FilterExpression="#s = :confirmed", ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues={":confirmed": "CONFIRMED"}, Limit=APPOINTMENT_SAMPLE_LIMIT,
    ).get("Items", [])
    pair_counts: Dict[tuple, int] = {}
    for apt in apts:
        pair = (apt.get("patientId"), apt.get("doctorId"))
        pair_counts[pair] = pair_counts.get(pair, 0) + 1
    for (patient_id, doctor_id), count in pair_counts.items():
        if count >= HIGH_FREQUENCY_VISITS:
            alerts.append({"type": "HIGH_FREQUENCY_PAIR", "severity": "MEDIUM", "patientId": patient_id, "doctorId": doctor_id,
                           "detail": f"{count} confirmed visits to the same doctor in the sample"})

    await write_audit_log(admin["id"], "SYSTEM", "ADMIN_FRAUD_ALERTS", f"Viewed {len(alerts)} fraud alerts", region)
    severity = {"HIGH": 0, "MEDIUM": 1, "LOW": 2}
    return {"alerts": sorted(alerts, key=lambda a: severity.get(a["severity"], 3)), "total": len(alerts)}


# ─── DOCTOR RATE CHANGE REVIEW ──────────────────────────────────────────

@router.get("/doctors/rate-changes")
async def get_rate_changes(region: str = Depends(admin_region), admin: Dict[str, Any] = Depends(require_admin)):
    """Doctors whose consultation fee changed (rateHistory, written by doctor-service tier.controller).
    Erased doctors are left out; the stored (encrypted) name is not returned."""
    changes = []
    for doc in _scan_all(get_table(TABLE_DOCTORS, region), FilterExpression="attribute_exists(rateHistory)"):
        history = doc.get("rateHistory")
        if is_erased(doc) or not isinstance(history, list) or not history:
            continue
        changes.append({"doctorId": doc.get("doctorId"), "specialization": doc.get("specialization"),
                        "currentRate": doc.get("consultationFee"), "latestChange": history[-1], "totalChanges": len(history)})
    await write_audit_log(admin["id"], "SYSTEM", "ADMIN_RATE_CHANGES", f"Viewed {len(changes)} rate changes", region)
    return {"rate_changes": changes, "count": len(changes)}
