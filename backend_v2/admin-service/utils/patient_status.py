"""Patient account states the admin writes must respect.

An erased patient must never be written back by an admin action (found 2026-12-23: suspend then reactivate turned
ERASED_WITH_RETENTION into ACTIVE). The condition repeats the rule in the write itself, so an erasure approved between an
admin's read and write is not undone. patient-service owns the erasure states (shared/erasure.ts).
"""
from typing import Any

SUSPENDED_PATIENT_STATUS = "SUSPENDED"  # enforced by shared/account-status.ts
ACTIVE_PATIENT_STATUS = "ACTIVE"
ERASED_PATIENT_STATUSES = ("ERASED_WITH_RETENTION", "DELETED")

NOT_ERASED_PATIENT_CONDITION = (
    "attribute_exists(patientId) AND (attribute_not_exists(#s) OR NOT #s IN (:erased, :deleted)) "
    "AND (attribute_not_exists(erasureApproval) OR erasureApproval.decision <> :approved)"
)
NOT_ERASED_PATIENT_VALUES = {":erased": ERASED_PATIENT_STATUSES[0], ":deleted": ERASED_PATIENT_STATUSES[1], ":approved": "APPROVED"}


def is_erased_patient(item: dict[str, Any]) -> bool:
    """True once the erasure is approved, not only when it has finished."""
    return item.get("status") in ERASED_PATIENT_STATUSES or (item.get("erasureApproval") or {}).get("decision") == "APPROVED"
