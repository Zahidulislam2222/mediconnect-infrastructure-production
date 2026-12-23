"""
Admin Analytics Router
=======================
System-wide aggregate analytics for admin dashboard.
All data is anonymized — no PII is exposed.
"""

import logging
from typing import Any, Dict, List
from datetime import datetime, timezone, timedelta
from fastapi import APIRouter, Depends, Query
from boto3.dynamodb.conditions import Attr

from middleware.auth import admin_region, require_admin
from utils.dynamo import get_table, TABLE_PATIENTS, TABLE_DOCTORS, TABLE_APPOINTMENTS, TABLE_TRANSACTIONS
from utils.audit import write_audit_log
from utils.doctor_status import SUSPENDED_DOCTOR_STATUS

logger = logging.getLogger("admin-analytics")
router = APIRouter()

# The rule of shared/billing-status.ts (isCollectedFee): a fee still open or being taken, or paid without a visit, is no income.
_NOT_COLLECTED = ("PENDING", "DUE", "UNPAID", "FAILED", "PROCESSING")
_PAID_WITHOUT_VISIT = ("BOOKING_NOT_SAVED", "APPOINTMENT_NOT_PAYABLE")


def _is_collected_fee(row: Dict[str, Any]) -> bool:
    return (row.get("type") == "BOOKING_FEE" and row.get("status") not in _NOT_COLLECTED
            and row.get("reviewReason") not in _PAID_WITHOUT_VISIT)


def _refunded(rows: List[Dict[str, Any]]) -> float:
    """
    What went back to patients, counted as in the doctor's earnings (doctor-service tier.controller.ts): the bill holds what the
    payment provider confirmed, also for a refund made in its dashboard, and a cancellation has a row of its own. For one visit
    the larger of the two counts. A refund that still has to be made by hand has not gone back.
    """
    recorded: Dict[Any, float] = {}
    for row in rows:
        if row.get("type") == "REFUND" and row.get("status") != "FAILED_REQUIRES_MANUAL_REFUND":
            recorded[row.get("referenceId")] = recorded.get(row.get("referenceId"), 0) + abs(float(row.get("amount", 0)))
    total = 0.0
    for fee in filter(_is_collected_fee, rows):
        paid = float(fee.get("amount", 0))
        dispute_lost = fee.get("status") == "REFUNDED" and fee.get("disputeOutcome") is not None
        if fee.get("refundedAmountMinor") is not None and not dispute_lost:
            confirmed = float(fee["refundedAmountMinor"]) / 100
        else:
            confirmed = paid if fee.get("status") == "REFUNDED" else 0
        total += min(paid, max(confirmed, recorded.pop(fee.get("referenceId"), 0) if fee.get("referenceId") else 0))
    return total + sum(recorded.values())  # the fees of these were paid before the chosen period


def _count(table, condition=None) -> int:
    """Rows of the whole table: one scan answer covers at most 1 MB, the rest follows page by page."""
    query = {"Select": "COUNT", **({"FilterExpression": condition} if condition is not None else {})}
    total = 0
    while True:
        page = table.scan(**query)
        total += page.get("Count", 0)
        if not page.get("LastEvaluatedKey"):
            return total
        query["ExclusiveStartKey"] = page["LastEvaluatedKey"]


@router.get("/overview")
async def platform_overview(
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """
    Platform-wide statistics overview.
    Returns aggregate counts — no PII exposed.
    """
    patient_table = get_table(TABLE_PATIENTS, region)
    doctor_table = get_table(TABLE_DOCTORS, region)
    appt_table = get_table(TABLE_APPOINTMENTS, region)

    total_patients = _count(patient_table)
    verified_patients = _count(patient_table, Attr("isIdentityVerified").eq(True))
    total_doctors = _count(doctor_table)
    doctors = {
        name: _count(doctor_table, Attr("verificationStatus").eq(status))
        for name, status in (("approved", "APPROVED"), ("pending", "PENDING"), ("suspended", SUSPENDED_DOCTOR_STATUS))
    }
    total_appointments = _count(appt_table)

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_VIEW_OVERVIEW",
        "Admin viewed platform overview analytics", region
    )

    return {
        "patients": {
            "total": total_patients,
            "verified": verified_patients,
            "unverified": total_patients - verified_patients,
        },
        "doctors": {
            "total": total_doctors,
            **doctors,
            # Not reviewed yet, refused by the diploma check, closing or closed: not a suspension (D-27).
            "notApproved": max(0, total_doctors - sum(doctors.values())),
        },
        "appointments": {
            "total": total_appointments,
        },
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/revenue")
async def revenue_summary(
    region: str = Depends(admin_region),
    period: str = Query("30d", regex="^(7d|30d|90d|1y|all)$"),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """
    Aggregate revenue summary for the platform.
    No individual transaction details — just totals.
    """
    tx_table = get_table(TABLE_TRANSACTIONS, region)

    # Calculate cutoff date
    cutoff = None
    if period != "all":
        days_map = {"7d": 7, "30d": 30, "90d": 90, "1y": 365}
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days_map[period])).isoformat()

    # Paginated scan for revenue calculation
    all_txs = []
    scan_kwargs = {}
    if cutoff:
        scan_kwargs["FilterExpression"] = Attr("createdAt").gte(cutoff)

    last_key = None
    while True:
        if last_key:
            scan_kwargs["ExclusiveStartKey"] = last_key
        response = tx_table.scan(**scan_kwargs)
        all_txs.extend(response.get("Items", []))
        last_key = response.get("LastEvaluatedKey")
        if not last_key:
            break

    # Aggregate
    total_revenue = sum(float(t.get("amount", 0)) for t in all_txs if _is_collected_fee(t))
    total_refunds = _refunded(all_txs)
    net_revenue = total_revenue - total_refunds

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_VIEW_REVENUE",
        f"Admin viewed revenue summary (period={period})", region
    )

    return {
        "period": period,
        "totalRevenue": round(total_revenue, 2),
        "totalRefunds": round(total_refunds, 2),
        "netRevenue": round(net_revenue, 2),
        "transactionCount": len(all_txs),
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/appointments")
async def appointment_stats(
    region: str = Depends(admin_region),
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Appointment status breakdown."""
    appt_table = get_table(TABLE_APPOINTMENTS, region)

    all_appts = []
    last_key = None
    while True:
        scan_kwargs = {"ProjectionExpression": "#s", "ExpressionAttributeNames": {"#s": "status"}}
        if last_key:
            scan_kwargs["ExclusiveStartKey"] = last_key
        response = appt_table.scan(**scan_kwargs)
        all_appts.extend(response.get("Items", []))
        last_key = response.get("LastEvaluatedKey")
        if not last_key:
            break

    # Count by status
    status_counts: Dict[str, int] = {}
    for appt in all_appts:
        status = appt.get("status", "UNKNOWN")
        status_counts[status] = status_counts.get(status, 0) + 1

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_VIEW_APPT_STATS",
        "Admin viewed appointment statistics", region
    )

    return {
        "total": len(all_appts),
        "byStatus": status_counts,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }
