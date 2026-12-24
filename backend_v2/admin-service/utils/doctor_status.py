"""Doctor account states the admin writes must respect (T8-62).

An erased doctor must never be written back by an admin action: erasure (doctor-service deleteDoctor) sets
verificationStatus DELETED and the erasureStartedAt marker, which is never removed. Either one means "erased", so a row
whose status was changed after erasure still counts. Admin writes repeat the rule as a DynamoDB condition, so an erasure
that lands between an admin's read and write is not undone.
"""
from typing import Any

from botocore.exceptions import ClientError

# Protocol constants of the doctors table (shared with doctor-service).
ERASED_DOCTOR_STATUS = "DELETED"
SUSPENDED_DOCTOR_STATUS = "SUSPENDED"
# closureStatus while a doctor's own closure request waits for an admin (doctor-service PENDING_CLOSURE_STATUS).
PENDING_CLOSURE_STATUS = "PENDING_CLOSURE"

# Used with ExpressionAttributeValues {":erased": ERASED_DOCTOR_STATUS}.
NOT_ERASED_CONDITION = (
    "attribute_exists(doctorId) AND attribute_not_exists(erasureStartedAt) "
    "AND (attribute_not_exists(verificationStatus) OR verificationStatus <> :erased)"
)


def is_erased(item: dict[str, Any] | None) -> bool:
    """True for a missing row or an erased doctor (status DELETED or the erasure marker present)."""
    return not item or item.get("verificationStatus") == ERASED_DOCTOR_STATUS or "erasureStartedAt" in item


def is_condition_failure(error: ClientError) -> bool:
    return error.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException"
