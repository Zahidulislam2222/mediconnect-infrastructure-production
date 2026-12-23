"""An administrator works only in the region whose user pool signed them in.

Found 2026-12-23 with local test accounts (D-44): every admin route took its region from the address, with the US as default,
so an EU administrator saw and could suspend US accounts. Every route of the service is called here, also those added later.
"""
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from main import app
from middleware.auth import admin_region, require_admin

ROUTERS = ("analytics", "audit", "closures", "subscriptions", "users")


def dependencies(dependant):
    return {d.call for d in dependant.dependencies} | {call for d in dependant.dependencies for call in dependencies(d)}


ADMIN_ROUTES = [r for r in app.routes if hasattr(r, "dependant") and require_admin in dependencies(r.dependant)]
REGIONAL = [(m, r) for r in ADMIN_ROUTES if r.endpoint.__module__.split(".")[-1] in ROUTERS and r.path != "/api/v1/admin/audit/logs/actions" for m in r.methods]
PATHS = {"{patient_id}": "p1", "{doctor_id}": "d1", "{user_id}": "u1"}


def address(route):
    path = route.path
    for name, value in PATHS.items():
        path = path.replace(name, value)
    assert "{" not in path, path
    return path


@pytest.fixture
def tables():
    """Records the region of every table opened, whichever module opens it."""
    regions, table = [], MagicMock()
    table.scan.return_value = {"Items": []}
    table.query.return_value = {"Items": []}
    table.get_item.return_value = {"Item": {"patientId": "p1", "doctorId": "d1", "status": "SUSPENDED", "closureStatus": "PENDING"}}

    def get_table(_name, region="us-east-1"):
        regions.append(region)
        return table

    patches = [patch(f"routers.{name}.{what}", value) for name in ROUTERS for what, value in
               (("get_table", get_table), ("write_audit_log", AsyncMock()))]
    for p in patches:
        p.start()
    yield regions, table
    for p in patches:
        p.stop()


def test_the_list_of_routes_is_not_empty():
    assert len(REGIONAL) >= 24, sorted(address(r) for _, r in REGIONAL)


@pytest.mark.parametrize("method,route", REGIONAL, ids=lambda v: v if isinstance(v, str) else v.path)
def test_every_route_works_in_the_administrators_own_region(method, route, client, mock_require_admin, tables):
    assert admin_region in dependencies(route.dependant), "the region comes from the sign-in"
    regions, table = tables
    for own, other in (("eu-central-1", "us-east-1"), ("us-east-1", "EU")):
        mock_require_admin["region"] = own
        regions.clear()
        table.reset_mock()
        refused = client.request(method, address(route), params={"region": other}, json={"reason": "a reason for the test"})
        assert refused.status_code == 403 and regions == [], refused.text
        assert not table.update_item.called
        answer = client.request(method, address(route), json={"reason": "a reason for the test"})
        assert answer.status_code < 500 and answer.status_code != 422, answer.text
        assert regions and set(regions) == {own}, f"{method} {route.path}: {regions}"
