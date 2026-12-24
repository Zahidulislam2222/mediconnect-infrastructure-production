"""
System management endpoint tests for admin-service.

Validates the service registry and platform configuration endpoints.
The config endpoint must never expose secrets (HIPAA technical safeguard).
"""
from unittest.mock import patch


def test_services_list(client, mock_require_admin):
    """GET /api/v1/admin/system/services returns all 7 registered microservices."""
    response = client.get("/api/v1/admin/system/services")
    assert response.status_code == 200
    data = response.json()

    assert data["count"] == 7
    service_names = [s["name"] for s in data["services"]]
    assert "patient-service" in service_names
    assert "doctor-service" in service_names
    assert "booking-service" in service_names
    assert "communication-service" in service_names
    assert "admin-service" in service_names
    assert "staff-service" in service_names
    assert "dicom-service" in service_names


def test_config_no_secrets(client, mock_require_admin):
    """GET /api/v1/admin/system/config returns config without secret values.

    HIPAA 164.312(a)(1): Access control -- secrets must never be exposed,
    even to admin users. Only feature flags and non-sensitive metadata.
    """
    response = client.get("/api/v1/admin/system/config")
    assert response.status_code == 200
    data = response.json()

    # Verify expected structure
    assert "environment" in data
    assert "features" in data
    assert "versions" in data

    # Verify boolean feature flags
    features = data["features"]
    assert features["gdprEnabled"] is True
    assert features["hipaaCompliant"] is True

    # Verify no secrets are leaked in the response
    response_str = str(data).lower()
    forbidden_keys = ["password", "secret", "token", "private_key", "api_key"]
    for key in forbidden_keys:
        assert key not in response_str, f"Config response may contain secret: {key}"


def test_health_check_is_audited_in_the_administrators_region(client):
    """The entry used to go to the default region whoever asked (review of 93afd16)."""
    from unittest.mock import AsyncMock
    from main import app
    from middleware.auth import require_admin
    app.dependency_overrides[require_admin] = lambda: {"id": "eu-admin", "region": "EU"}
    try:
        with patch("routers.system.write_audit_log", new_callable=AsyncMock) as audit, patch("httpx.AsyncClient", side_effect=RuntimeError("no network")):
            assert client.get("/api/v1/admin/system/health-check").status_code == 200
        assert audit.call_args.args[0] == "eu-admin" and audit.call_args.args[-1] == "EU"
    finally:
        app.dependency_overrides.clear()


def _answers(monkeypatch, addresses, answer):
    """Runs the check with only these addresses set and answer(url) as the network; returns (services by name, clients)."""
    import httpx
    from routers import system
    for service in system.SERVICES:
        monkeypatch.delenv(system.address_setting(service["name"]), raising=False)
    for name, address in addresses.items():
        monkeypatch.setenv(name, address)
    limits = []

    class Client:
        def __init__(self, timeout):
            limits.append(timeout)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            return False

        async def get(self, url):
            return httpx.Response(await answer(url))
    monkeypatch.setattr("httpx.AsyncClient", Client)
    return limits


def test_health_check_asks_the_configured_addresses(client, mock_require_admin, monkeypatch):
    """The live page showed running services as DOWN: it asked for cluster names that exist nowhere (2026-12-24)."""
    from unittest.mock import AsyncMock
    asked = []

    async def answer(url):
        asked.append(url)
        return 503 if "booking" in url else 200
    _answers(monkeypatch, {"PATIENT_SERVICE_URL": "https://patient.example.test/", "BOOKING_SERVICE_URL": "https://booking.example.test"}, answer)
    with patch("routers.system.write_audit_log", new_callable=AsyncMock):
        services = {s["name"]: s for s in client.get("/api/v1/admin/system/health-check").json()["services"]}
    assert sorted(asked) == ["https://booking.example.test/health", "https://patient.example.test/health"]
    assert services["patient-service"]["status"] == "UP" and services["booking-service"]["status"] == "DEGRADED"
    # Nobody asked it, so nothing may be said about it.
    assert services["staff-service"]["status"] == "NOT_CONFIGURED" and len(services) == 7


def test_health_check_waits_for_sleeping_services_together(client, mock_require_admin, monkeypatch):
    """Services that start on demand need longer than five seconds, and one after another would add up."""
    import asyncio
    from unittest.mock import AsyncMock
    running = {"now": 0, "most": 0}

    async def answer(url):
        running["now"] += 1
        running["most"] = max(running["most"], running["now"])
        await asyncio.sleep(0.05)
        running["now"] -= 1
        if "staff" in url:
            raise RuntimeError("refused")
        return 200
    monkeypatch.setenv("HEALTH_CHECK_TIMEOUT_SECONDS", "25")
    limits = _answers(monkeypatch, {"PATIENT_SERVICE_URL": "https://patient.example.test", "STAFF_SERVICE_URL": "https://staff.example.test"}, answer)
    with patch("routers.system.write_audit_log", new_callable=AsyncMock):
        services = {s["name"]: s["status"] for s in client.get("/api/v1/admin/system/health-check").json()["services"]}
    assert running["most"] == 2 and limits == [25.0, 25.0]
    assert services["patient-service"] == "UP" and services["staff-service"] == "DOWN"
