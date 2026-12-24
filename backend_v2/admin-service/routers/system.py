"""
Admin System Router
====================
Platform health monitoring and system management endpoints.
"""

import asyncio
import os
import logging
from typing import Dict, Any
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, Query

from middleware.auth import require_admin
from utils.audit import write_audit_log

logger = logging.getLogger("admin-system")
router = APIRouter()

# ─── Service Registry ────────────────────
SERVICES = [
    {"name": "patient-service", "port": 8081, "type": "node"},
    {"name": "doctor-service", "port": 8082, "type": "node"},
    {"name": "booking-service", "port": 8083, "type": "node"},
    {"name": "communication-service", "port": 8084, "type": "node"},
    {"name": "admin-service", "port": 8085, "type": "python"},
    {"name": "staff-service", "port": 8086, "type": "node"},
    {"name": "dicom-service", "port": 8005, "type": "python"},
]


@router.get("/services")
async def list_services(
    admin: Dict[str, Any] = Depends(require_admin),
):
    """List all registered microservices."""
    return {
        "services": SERVICES,
        "count": len(SERVICES),
    }


def address_setting(service: str) -> str:
    """The setting that holds a service's address, e.g. PATIENT_SERVICE_URL."""
    return f"{service.upper().replace('-', '_')}_URL"


def health_check_timeout() -> float:
    """Services that start on demand can need many seconds for the first answer."""
    return float(os.getenv("HEALTH_CHECK_TIMEOUT_SECONDS", "20"))


async def _check(svc: Dict[str, Any]) -> Dict[str, Any]:
    import httpx

    address = os.getenv(address_setting(svc["name"]), "").strip().rstrip("/")
    status, latency_ms = "NOT_CONFIGURED", 0  # Nobody is asked, so nothing is said about the service.
    if address:
        try:
            async with httpx.AsyncClient(timeout=health_check_timeout()) as client:
                start = datetime.now(timezone.utc)
                resp = await client.get(f"{address}/health")
                latency_ms = int((datetime.now(timezone.utc) - start).total_seconds() * 1000)
                status = "UP" if resp.status_code == 200 else "DEGRADED"
        except Exception:
            status = "DOWN"
    return {"name": svc["name"], "port": svc["port"], "status": status, "latencyMs": latency_ms}


@router.get("/health-check")
async def check_all_services(
    admin: Dict[str, Any] = Depends(require_admin),
):
    """Check health of all services at their configured addresses, all at the same time."""
    results = await asyncio.gather(*(_check(svc) for svc in SERVICES))

    await write_audit_log(
        admin["id"], "SYSTEM", "ADMIN_HEALTH_CHECK",
        "Admin ran platform-wide health check", admin["region"]
    )

    return {
        "services": results,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/config")
async def get_platform_config(
    admin: Dict[str, Any] = Depends(require_admin),
):
    """
    Returns non-sensitive platform configuration.
    Secrets are NEVER exposed — only feature flags and metadata.
    """
    return {
        "environment": os.getenv("NODE_ENV", "development"),
        "region": os.getenv("AWS_REGION", "us-east-1"),
        "features": {
            "gdprEnabled": True,
            "hipaaCompliant": True,
            "multiRegion": bool(os.getenv("COGNITO_USER_POOL_ID_EU")),
            "redisRateLimiting": bool(os.getenv("REDIS_URL")),
            "dicomProcessing": True,
            "aiAssistant": True,
            "googleCalendar": bool(os.getenv("GOOGLE_CLIENT_ID")),
        },
        "versions": {
            "adminService": "1.0.0",
        },
    }
