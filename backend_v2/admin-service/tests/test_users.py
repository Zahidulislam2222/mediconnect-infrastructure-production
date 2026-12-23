"""
User management endpoint tests for admin-service.

Validates the admin user management API: listing, suspending, and
reactivating patient and doctor accounts. All endpoints require admin
group membership (HIPAA administrative safeguard -- access control).
"""
import pytest
from unittest.mock import patch, MagicMock, AsyncMock


# ---------------------------------------------------------------------------
# AUTH GUARD TESTS
# ---------------------------------------------------------------------------

def test_list_patients_requires_admin(client):
    """GET /api/v1/admin/users/patients without auth returns 401.

    HIPAA requirement: All admin endpoints must enforce authentication.
    """
    response = client.get("/api/v1/admin/users/patients")
    assert response.status_code in (401, 403)


# ---------------------------------------------------------------------------
# PATIENT MANAGEMENT
# ---------------------------------------------------------------------------

@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_list_patients_returns_list(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/users/patients returns paginated patient list."""
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {"patientId": "p1", "email": "p1@test.com", "status": "ACTIVE"},
            {"patientId": "p2", "email": "p2@test.com", "status": "ACTIVE"},
        ],
        "Count": 2,
    }
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/users/patients")
    assert response.status_code == 200
    data = response.json()
    assert "patients" in data
    assert data["count"] == 2
    assert len(data["patients"]) == 2


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_get_patient_not_found(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/users/patients/<id> returns 404 for nonexistent patient."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {}  # No "Item" key
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/users/patients/nonexistent-id")
    assert response.status_code == 404
    assert "not found" in response.json()["detail"].lower()


def test_suspend_patient_requires_reason(client, mock_require_admin):
    """POST suspend without reason body returns 422 (Pydantic validation).

    Administrative actions must include justification for HIPAA audit trail.
    """
    response = client.post(
        "/api/v1/admin/users/patients/p1/suspend",
        json={},
    )
    assert response.status_code == 422


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_suspend_patient_success(mock_get_table, mock_audit, client, mock_require_admin):
    """POST suspend with valid reason succeeds and returns confirmation."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {
        "Item": {"patientId": "p1", "status": "ACTIVE"}
    }
    mock_table.update_item.return_value = {}
    mock_get_table.return_value = mock_table

    response = client.post(
        "/api/v1/admin/users/patients/p1/suspend",
        json={"reason": "Suspicious activity detected"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["patientId"] == "p1"
    assert "suspended" in data["message"].lower()


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivate_patient_success(mock_get_table, mock_audit, client, mock_require_admin):
    """POST reactivate a suspended patient account returns 200."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {
        "Item": {"patientId": "p1", "status": "SUSPENDED"}
    }
    mock_table.update_item.return_value = {}
    mock_get_table.return_value = mock_table

    response = client.post(
        "/api/v1/admin/users/patients/p1/reactivate",
        json={"reason": "Investigation complete, account cleared"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["patientId"] == "p1"
    assert "reactivated" in data["message"].lower()


# ---------------------------------------------------------------------------
# DOCTOR MANAGEMENT
# ---------------------------------------------------------------------------

@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_list_doctors_returns_list(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/users/doctors returns paginated doctor list."""
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {"doctorId": "d1", "verificationStatus": "APPROVED"},
        ],
        "Count": 1,
    }
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/users/doctors")
    assert response.status_code == 200
    data = response.json()
    assert "doctors" in data
    assert data["count"] == 1


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_suspend_doctor_success(mock_get_table, mock_audit, client, mock_require_admin):
    """POST suspend doctor with valid reason succeeds."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {
        "Item": {"doctorId": "d1", "verificationStatus": "APPROVED"}
    }
    mock_table.update_item.return_value = {}
    mock_get_table.return_value = mock_table

    response = client.post(
        "/api/v1/admin/users/doctors/d1/suspend",
        json={"reason": "License revoked by medical board"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["doctorId"] == "d1"
    assert "suspended" in data["message"].lower()


# ---------------------------------------------------------------------------
# T8-62: only a suspended doctor can be reactivated (never an erased one)
# ---------------------------------------------------------------------------

@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivate_suspended_doctor_conditionally(mock_get_table, mock_audit, client, mock_require_admin):
    """A suspended doctor is reactivated, and the write is conditioned on the status still being SUSPENDED."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED", "statusBeforeSuspension": "APPROVED"}}
    mock_get_table.return_value = mock_table

    response = client.post("/api/v1/admin/users/doctors/d1/reactivate", json={"reason": "Review complete"})
    assert response.status_code == 200
    kwargs = mock_table.update_item.call_args.kwargs
    assert kwargs["ConditionExpression"] == ("attribute_not_exists(erasureStartedAt) AND verificationStatus = :suspended "
                                           "AND (attribute_not_exists(closureStatus) OR closureStatus <> :pendingClosure)")
    assert kwargs["ExpressionAttributeValues"][":suspended"] == "SUSPENDED"
    assert kwargs["ExpressionAttributeValues"][":s"] == "APPROVED"


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivate_erased_doctor_refused(mock_get_table, mock_audit, client, mock_require_admin):
    """An erased (DELETED) doctor is never set back to APPROVED: 404, no write, no audit."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "DELETED"}}
    mock_get_table.return_value = mock_table

    response = client.post("/api/v1/admin/users/doctors/d1/reactivate", json={"reason": "Mistake"})
    assert response.status_code == 404
    mock_table.update_item.assert_not_called()
    mock_audit.assert_not_called()


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivate_doctor_erased_meanwhile(mock_get_table, mock_audit, client, mock_require_admin):
    """If the doctor is erased between the read and the write, the condition fails: 409 and no audit."""
    from botocore.exceptions import ClientError

    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED"}}
    mock_table.update_item.side_effect = ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException", "Message": "The conditional request failed"}}, "UpdateItem")
    mock_get_table.return_value = mock_table

    response = client.post("/api/v1/admin/users/doctors/d1/reactivate", json={"reason": "Review complete"})
    assert response.status_code == 409
    mock_audit.assert_not_called()


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_erased_doctor_with_marker_but_other_status_is_refused(mock_get_table, mock_audit, client, mock_require_admin):
    """A row with the erasure marker counts as erased whatever its status: no suspend, no reactivate (review 1 #2)."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED", "erasureStartedAt": 1}}
    mock_get_table.return_value = mock_table

    assert client.post("/api/v1/admin/users/doctors/d1/reactivate", json={"reason": "Mistake"}).status_code == 404
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Mistake"}).status_code == 404
    mock_table.update_item.assert_not_called()
    mock_audit.assert_not_called()


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_suspend_erased_doctor_refused(mock_get_table, mock_audit, client, mock_require_admin):
    """Suspend then reactivate must not undo an erasure: an erased doctor cannot be suspended (review 1 #1)."""
    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "DELETED"}}
    mock_get_table.return_value = mock_table

    response = client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Policy violation"})
    assert response.status_code == 404
    mock_table.update_item.assert_not_called()
    mock_audit.assert_not_called()


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_suspend_doctor_conditionally(mock_get_table, mock_audit, client, mock_require_admin):
    """A normal suspend is conditioned on the row existing and not being erased; erased meanwhile -> 404, no audit."""
    from botocore.exceptions import ClientError
    from utils.doctor_status import NOT_ERASED_CONDITION

    mock_table = MagicMock()
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "APPROVED"}}
    mock_get_table.return_value = mock_table
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Policy violation"}).status_code == 200
    kwargs = mock_table.update_item.call_args.kwargs
    assert kwargs["ConditionExpression"] == f"{NOT_ERASED_CONDITION} AND verificationStatus = :prior"
    # The shared rule itself: the row exists, has no erasure marker and is not DELETED.
    for clause in ("attribute_exists(doctorId)", "attribute_not_exists(erasureStartedAt)", "verificationStatus <> :erased"):
        assert clause in NOT_ERASED_CONDITION
    assert kwargs["ExpressionAttributeValues"][":erased"] == "DELETED"

    mock_audit.reset_mock()
    mock_table.update_item.side_effect = ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException", "Message": "The conditional request failed"}}, "UpdateItem")
    # Erased meanwhile: the re-read shows the erasure -> 404; any other concurrent change -> 409. Never audited.
    mock_table.get_item.side_effect = [{"Item": {"doctorId": "d1", "verificationStatus": "APPROVED"}},
                                       {"Item": {"doctorId": "d1", "verificationStatus": "DELETED"}}]
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Policy violation"}).status_code == 404
    mock_table.get_item.side_effect = None
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Policy violation"}).status_code == 409
    mock_audit.assert_not_called()


# ---------------------------------------------------------------------------
# T8-66 (owner decision 2026-12-06): reactivation restores the status held before the suspension
# ---------------------------------------------------------------------------

@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_suspend_records_prior_status_and_resuspend_keeps_it(mock_get_table, mock_audit, client, mock_require_admin):
    mock_table = MagicMock()
    mock_get_table.return_value = mock_table
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "UNVERIFIED"}}
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Investigation"}).status_code == 200
    kwargs = mock_table.update_item.call_args.kwargs
    assert "statusBeforeSuspension = :prior" in kwargs["UpdateExpression"]
    assert kwargs["ExpressionAttributeValues"][":prior"] == "UNVERIFIED"

    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED", "statusBeforeSuspension": "UNVERIFIED"}}
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "New reason"}).status_code == 200
    kwargs = mock_table.update_item.call_args.kwargs
    assert "statusBeforeSuspension" not in kwargs["UpdateExpression"], "a repeated suspend never records SUSPENDED as the prior status"


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_suspend_row_without_status_is_fenced_on_absence(mock_get_table, mock_audit, client, mock_require_admin):
    mock_table = MagicMock()
    mock_get_table.return_value = mock_table
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1"}}
    assert client.post("/api/v1/admin/users/doctors/d1/suspend", json={"reason": "Investigation"}).status_code == 200
    kwargs = mock_table.update_item.call_args.kwargs
    assert kwargs["ConditionExpression"].endswith("AND attribute_not_exists(verificationStatus)")
    assert "statusBeforeSuspension" not in kwargs["UpdateExpression"]


@pytest.mark.parametrize("item, restored", [
    ({"statusBeforeSuspension": "UNVERIFIED"}, "UNVERIFIED"),
    ({"statusBeforeSuspension": "PENDING", "isIdentityVerified": True}, "PENDING"),
    ({"isIdentityVerified": True}, "APPROVED"),
    ({}, "UNVERIFIED"),
    ({"statusBeforeSuspension": "DELETED", "isIdentityVerified": True}, "APPROVED"),
])
@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivate_restores_prior_status(mock_get_table, mock_audit, item, restored, client, mock_require_admin):
    """A recorded prior status is restored; a legacy row (none recorded) is approved only if identity-verified."""
    mock_table = MagicMock()
    mock_get_table.return_value = mock_table
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED", **item}}
    response = client.post("/api/v1/admin/users/doctors/d1/reactivate", json={"reason": "Review complete"})
    assert response.status_code == 200
    assert response.json()["verificationStatus"] == restored
    kwargs = mock_table.update_item.call_args.kwargs
    assert kwargs["ExpressionAttributeValues"][":s"] == restored
    assert "statusBeforeSuspension" in kwargs["UpdateExpression"].split("REMOVE", 1)[1]


# Phase 4 review #3: while the doctor's own closure request is pending, the closure is decided first.
@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivate_refused_while_closure_pending(mock_get_table, mock_audit, client, mock_require_admin):
    mock_table = MagicMock()
    mock_get_table.return_value = mock_table
    mock_table.get_item.return_value = {"Item": {"doctorId": "d1", "verificationStatus": "SUSPENDED",
                                                 "closureStatus": "PENDING_CLOSURE", "statusBeforeClosure": "APPROVED"}}
    response = client.post("/api/v1/admin/users/doctors/d1/reactivate", json={"reason": "Reviewed the account in full."})
    assert response.status_code == 409
    mock_table.update_item.assert_not_called()
    mock_audit.assert_not_called()


# ---------------------------------------------------------------------------
# SUSPENDED AND ERASED PATIENTS (found 2026-12-23)
# ---------------------------------------------------------------------------

def _patient_call(mock_get_table, client, item, action, error=None):
    table = MagicMock()
    table.get_item.return_value = {"Item": item}
    table.update_item.side_effect = error
    mock_get_table.return_value = table
    return client.post(f"/api/v1/admin/users/patients/p1/{action}", json={"reason": "Test reason"}), table


@pytest.mark.parametrize("action", ["suspend", "reactivate"])
@pytest.mark.parametrize("item", [
    {"status": "ERASED_WITH_RETENTION"}, {"status": "DELETED"},
    {"status": "SUSPENDED", "erasureApproval": {"decision": "APPROVED"}},
])
@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_an_erased_patient_is_never_written_back(mock_get_table, mock_audit, client, mock_require_admin, item, action):
    response, table = _patient_call(mock_get_table, client, {"patientId": "p1", **item}, action)
    assert response.status_code == 400
    table.update_item.assert_not_called()


@pytest.mark.parametrize("action,status", [("suspend", "ACTIVE"), ("reactivate", "SUSPENDED")])
@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_a_change_between_read_and_write_is_not_overwritten(mock_get_table, mock_audit, client, mock_require_admin, action, status):
    from botocore.exceptions import ClientError
    refused = ClientError({"Error": {"Code": "ConditionalCheckFailedException", "Message": "test"}}, "UpdateItem")
    response, table = _patient_call(mock_get_table, client, {"patientId": "p1", "status": status}, action, refused)
    assert response.status_code == 409
    mock_audit.assert_not_awaited()
    sent = table.update_item.call_args.kwargs
    for part in ("attribute_exists(patientId)", ":erased", ":deleted", "erasureApproval.decision <> :approved", "#s = :seen"):
        assert part in sent["ConditionExpression"]
    assert sent["ExpressionAttributeValues"][":seen"] == status


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_reactivation_restores_the_status_before_the_suspension(mock_get_table, mock_audit, client, mock_require_admin):
    _, table = _patient_call(mock_get_table, client, {"patientId": "p1", "status": "PENDING_REVIEW"}, "suspend")
    assert table.update_item.call_args.kwargs["ExpressionAttributeValues"][":before"] == "PENDING_REVIEW"
    again = {"patientId": "p1", "status": "SUSPENDED", "statusBeforeSuspension": "PENDING_REVIEW"}
    _, table = _patient_call(mock_get_table, client, again, "suspend")
    assert table.update_item.call_args.kwargs["ExpressionAttributeValues"][":before"] == "PENDING_REVIEW", "suspended twice"
    _, table = _patient_call(mock_get_table, client, again, "reactivate")
    assert table.update_item.call_args.kwargs["ExpressionAttributeValues"][":s"] == "PENDING_REVIEW"
    response, table = _patient_call(mock_get_table, client, {"patientId": "p1"}, "suspend")
    assert response.status_code == 200 and "attribute_not_exists(#s)" in table.update_item.call_args.kwargs["ConditionExpression"]
