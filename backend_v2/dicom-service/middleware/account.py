"""
Account state for requests that store images (review of 93afd16, 2026-12-23).

A sign-in stays valid for a while after an account was suspended or erased. The Node services refuse such a person anything
new; this is the same rule (shared/erasure.ts closedAccount) for this service.
"""

import logging
from typing import Any, Dict, Optional

from fastapi import Depends, HTTPException

from middleware.auth import require_auth
from services.metadata_store import get_patient_account

logger = logging.getLogger("dicom-account")


def closed_reason(row: Optional[Dict[str, Any]]) -> Optional[str]:
    """Why this account may store nothing new, or None when it may."""
    if not row or row.get("status") in ("ERASED_WITH_RETENTION", "DELETED") or row.get("erasureOwner"):
        return "ACCOUNT_CLOSING"
    approval = row.get("erasureApproval") or {}
    requested = (row.get("erasure") or {}).get("requestId")
    if approval.get("decision") == "APPROVED" and requested in (None, approval.get("requestId")):
        return "ACCOUNT_CLOSING"
    return "ACCOUNT_SUSPENDED" if row.get("status") == "SUSPENDED" else None


async def require_open_account(user: Dict[str, Any] = Depends(require_auth)) -> Dict[str, Any]:
    """For the routes that store images: they go into the signed-in patient's own record."""
    if not user.get("is_patient"):
        raise HTTPException(status_code=403, detail="Images are stored in the record of the signed-in patient")
    try:
        row = await get_patient_account(user["id"], user["region"])
    except Exception as error:
        logger.error(f"Account state could not be read: {type(error).__name__}")
        raise HTTPException(status_code=503, detail="Please try again later")
    reason = closed_reason(row)
    if reason:
        raise HTTPException(status_code=403, detail=reason)
    return user
