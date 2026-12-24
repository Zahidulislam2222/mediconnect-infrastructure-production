"""
Doctor account closure management endpoint tests for admin-service.

Validates the closure review workflow: listing pending closures,
approving and rejecting closure requests. All actions require admin
group membership and a documented reason for HIPAA audit compliance.
"""
from unittest.mock import patch, MagicMock, AsyncMock


@patch("routers.closures.write_audit_log", new_callable=AsyncMock)
@patch("routers.closures.get_table")
def test_list_pending_closures(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/closures/pending returns doctors with PENDING_CLOSURE status."""
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {"doctorId": "d1", "closureStatus": "PENDING_CLOSURE", "closureReason": "Retiring"},
        ],
    }
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/closures/pending")
    assert response.status_code == 200
    data = response.json()

    assert "pendingClosures" in data
    assert data["count"] == 1
    assert data["pendingClosures"][0]["closureStatus"] == "PENDING_CLOSURE"


def test_approve_closure_requires_reason(client, mock_require_admin):
    """POST approve without reason body returns 422 (validation error).

    Administrative closure decisions must include justification per HIPAA
    audit trail requirements.
    """
    response = client.post(
        "/api/v1/admin/closures/doc-123/approve",
        json={},
    )
    assert response.status_code == 422


@patch("routers.closures.write_audit_log", new_callable=AsyncMock)
@patch("routers.closures.get_table")
def test_approve_closure_success(mock_get_table, mock_audit, client, mock_require_admin):
    """POST approve with valid reason updates doctor status to APPROVED_FOR_DELETION."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {
        "Item": {"doctorId": "d1", "closureStatus": "PENDING_CLOSURE"}
    }
    mock_table.update_item.return_value = {}
    mock_get_table.return_value = mock_table

    response = client.post(
        "/api/v1/admin/closures/d1/approve",
        json={"reason": "No outstanding patient obligations. Closure approved."},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["doctorId"] == "d1"
    assert "approved" in data["message"].lower()


# T8-62: closure decisions must not write onto an erased doctor or decide a request twice.
import pytest
from botocore.exceptions import ClientError

_CONDITION_FAILED = ClientError(
    {"Error": {"Code": "ConditionalCheckFailedException", "Message": "The conditional request failed"}}, "UpdateItem")


@pytest.mark.parametrize("action", ["approve", "reject"])
@pytest.mark.parametrize("row", [
    {"doctorId": "d1", "closureStatus": "PENDING_CLOSURE", "verificationStatus": "DELETED"},
    {"doctorId": "d1", "closureStatus": "PENDING_CLOSURE", "verificationStatus": "APPROVED", "erasureStartedAt": 1},
])
@patch("routers.closures.write_audit_log", new_callable=AsyncMock)
@patch("routers.closures.get_table")
def test_closure_decision_on_erased_doctor_refused(mock_get_table, mock_audit, row, action, client, mock_require_admin):
    """An erased doctor (status DELETED or the erasure marker) gets 404: no write, no audit."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": row}
    mock_get_table.return_value = mock_table

    response = client.post(f"/api/v1/admin/closures/d1/{action}", json={"reason": "Reviewed the request in full."})
    assert response.status_code == 404
    mock_table.update_item.assert_not_called()
    mock_audit.assert_not_called()


@pytest.mark.parametrize("action", ["approve", "reject"])
@patch("routers.closures.write_audit_log", new_callable=AsyncMock)
@patch("routers.closures.get_table")
def test_closure_decision_is_conditioned(mock_get_table, mock_audit, action, client, mock_require_admin):
    """The write repeats the rule (not erased, still pending); a lost race answers 409 with no audit."""
    from utils.doctor_status import NOT_ERASED_CONDITION

    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "closureStatus": "PENDING_CLOSURE"}}
    mock_get_table.return_value = mock_table

    response = client.post(f"/api/v1/admin/closures/d1/{action}", json={"reason": "Reviewed the request in full."})
    assert response.status_code == 200
    kwargs = mock_table.update_item.call_args.kwargs
    expected = NOT_ERASED_CONDITION + " AND closureStatus = :pending"
    if action == "reject":  # Phase 4 review #3: also fenced on the admin suspension state that was read
        expected += " AND attribute_not_exists(suspendedBy)"
    assert kwargs["ConditionExpression"] == expected
    assert kwargs["ExpressionAttributeValues"][":erased"] == "DELETED"
    assert kwargs["ExpressionAttributeValues"][":pending"] == "PENDING_CLOSURE"

    mock_audit.reset_mock()
    mock_table.update_item.side_effect = _CONDITION_FAILED
    response = client.post(f"/api/v1/admin/closures/d1/{action}", json={"reason": "Reviewed the request in full."})
    assert response.status_code == 409
    mock_audit.assert_not_called()


# T8-66 (owner decision 2026-12-06): rejecting a closure restores the status held when the closure was requested.
@pytest.mark.parametrize("item, restored", [
    ({"statusBeforeClosure": "UNVERIFIED"}, "UNVERIFIED"),
    ({"statusBeforeClosure": "SUSPENDED", "isIdentityVerified": True}, "SUSPENDED"),
    ({"statusBeforeClosure": "APPROVED"}, "APPROVED"),
    ({"isIdentityVerified": True}, "APPROVED"),
    ({}, "UNVERIFIED"),
])
@patch("routers.closures.write_audit_log", new_callable=AsyncMock)
@patch("routers.closures.get_table")
def test_reject_closure_restores_status_at_request(mock_get_table, mock_audit, item, restored, client, mock_require_admin):
    mock_table = MagicMock()
    mock_get_table.return_value = mock_table
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED", "closureStatus": "PENDING_CLOSURE", **item}}
    response = client.post("/api/v1/admin/closures/d1/reject", json={"reason": "Pending appointments"})
    assert response.status_code == 200, response.text
    assert response.json()["verificationStatus"] == restored
    kwargs = mock_table.update_item.call_args.kwargs
    assert kwargs["ExpressionAttributeValues"][":s"] == restored
    assert "statusBeforeClosure" in kwargs["UpdateExpression"].split("REMOVE", 1)[1]


# Phase 4 review #3: an admin suspension made before or while the closure is pending outlives the rejection; the
# pre-closure status is kept for a later reactivation, and the write is fenced on the suspension that was read.
@pytest.mark.parametrize("before_closure, kept", [("APPROVED", "APPROVED"), (None, "UNVERIFIED"), ("SUSPENDED", None)])
@patch("routers.closures.write_audit_log", new_callable=AsyncMock)
@patch("routers.closures.get_table")
def test_reject_closure_keeps_an_admin_suspension(mock_get_table, mock_audit, before_closure, kept, client, mock_require_admin):
    mock_table = MagicMock()
    mock_get_table.return_value = mock_table
    item = {"doctorId": "d1", "verificationStatus": "SUSPENDED", "closureStatus": "PENDING_CLOSURE", "suspendedBy": "admin-1"}
    if before_closure is not None:
        item["statusBeforeClosure"] = before_closure
    mock_table.get_item.return_value = {"Item": item}
    response = client.post("/api/v1/admin/closures/d1/reject", json={"reason": "Misconduct review open"})
    assert response.status_code == 200, response.text
    assert response.json()["verificationStatus"] == "SUSPENDED"
    kwargs = mock_table.update_item.call_args.kwargs
    assert kwargs["ExpressionAttributeValues"][":s"] == "SUSPENDED"
    assert kwargs["ConditionExpression"].endswith(" AND attribute_exists(suspendedBy)")
    set_part = kwargs["UpdateExpression"].split("REMOVE", 1)[0]
    if kept is None:
        assert "statusBeforeSuspension" not in set_part
    else:
        assert "statusBeforeSuspension = if_not_exists(statusBeforeSuspension, :before)" in set_part
        assert kwargs["ExpressionAttributeValues"][":before"] == kept


@patch("routers.closures.write_audit_log")
@patch("routers.closures.get_table")
def test_an_erased_doctor_is_not_waiting_for_a_closure(mock_get_table, mock_audit, client, mock_require_admin):
    """Doctors erased by an older version keep closureStatus PENDING_CLOSURE; the live list still offered to approve them."""
    mock_get_table.return_value.scan.return_value = {"Items": [
        {"doctorId": "waiting", "closureStatus": "PENDING_CLOSURE", "verificationStatus": "APPROVED"},
        {"doctorId": "deleted", "closureStatus": "PENDING_CLOSURE", "verificationStatus": "DELETED"},
        {"doctorId": "started", "closureStatus": "PENDING_CLOSURE", "erasureStartedAt": "2026-12-01T00:00:00Z"},
    ]}
    data = client.get("/api/v1/admin/closures/pending").json()
    assert [d["doctorId"] for d in data["pendingClosures"]] == ["waiting"] and data["count"] == 1
