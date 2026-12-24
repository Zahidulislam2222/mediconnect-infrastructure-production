"""
T4-5 (owner decision 2026-12-06: fix and mount): admin subscription router.
Mocked tables only; no AWS calls.
"""
import pytest
from unittest.mock import patch, MagicMock, AsyncMock
from botocore.exceptions import ClientError

CONDITIONAL = ClientError({"Error": {"Code": "ConditionalCheckFailedException", "Message": "conditional"}}, "UpdateItem")


def test_routes_are_mounted_and_require_admin(client):
    """Without the admin dependency override every route is refused (no 404: the router is mounted)."""
    for method, path in [("get", "/api/v1/admin/subscriptions"), ("get", "/api/v1/admin/subscriptions/metrics"),
                         ("get", "/api/v1/admin/subscriptions/p1"), ("post", "/api/v1/admin/subscriptions/p1/unfreeze"),
                         ("get", "/api/v1/admin/fraud/alerts"), ("get", "/api/v1/admin/doctors/rate-changes")]:
        response = getattr(client, method)(path)
        assert response.status_code in (401, 403), (path, response.status_code)


@patch("routers.subscriptions.write_audit_log", new_callable=AsyncMock)
@patch("routers.subscriptions.get_table")
def test_list_reads_every_scan_page_in_the_administrators_region(mock_get_table, mock_audit, client, mock_require_admin):
    table = MagicMock()
    table.scan.side_effect = [{"Items": [{"patientId": "p1"}], "LastEvaluatedKey": {"patientId": "p1"}}, {"Items": [{"patientId": "p2"}]}]
    mock_get_table.return_value = table
    mock_require_admin["region"] = "eu-central-1"
    response = client.get("/api/v1/admin/subscriptions?status=active")
    assert response.status_code == 200
    assert response.json()["count"] == 2
    assert mock_get_table.call_args.args[1] == "eu-central-1"
    second = table.scan.call_args_list[1].kwargs
    assert second["ExclusiveStartKey"] == {"patientId": "p1"}
    assert second["FilterExpression"] == "#s = :status" and second["ExpressionAttributeNames"] == {"#s": "status"}
    assert mock_audit.call_args.args[0] == "admin-test-123", "the real admin id, never a hard-coded actor"


@patch("routers.subscriptions.write_audit_log", new_callable=AsyncMock)
@patch("routers.subscriptions.get_table")
def test_metrics_count_without_hard_coded_prices(mock_get_table, mock_audit, client, mock_require_admin):
    table = MagicMock()
    table.scan.return_value = {"Items": [{"status": "active", "planId": "plus"}, {"status": "active", "planId": "premium", "disputeFrozen": True},
                                         {"status": "cancelled", "planId": "plus"}]}
    mock_get_table.return_value = table
    body = client.get("/api/v1/admin/subscriptions/metrics").json()
    assert body == {"by_status": {"active": 2, "cancelled": 1}, "active_by_plan": {"plus": 1, "premium": 1}, "frozen": 1, "total_subscribers_ever": 3}


@patch("routers.subscriptions.write_audit_log", new_callable=AsyncMock)
@patch("routers.subscriptions.get_table")
def test_freeze_adds_the_admin_reason_and_never_creates_a_row(mock_get_table, mock_audit, client, mock_require_admin):
    table = MagicMock()
    mock_get_table.return_value = table
    assert client.post("/api/v1/admin/subscriptions/p1/freeze", json={"reason": "Card testing pattern"}).status_code == 200
    kwargs = table.update_item.call_args.kwargs
    assert kwargs["ConditionExpression"] == "attribute_exists(patientId)"
    assert kwargs["UpdateExpression"].startswith("ADD blockingDisputeIds :ids SET disputeFrozen = :true")
    assert kwargs["ExpressionAttributeValues"][":ids"] == {"ADMIN_FREEZE"}
    assert kwargs["ExpressionAttributeValues"][":admin"] == "admin-test-123"
    audit = mock_audit.call_args.args
    assert audit[:3] == ("admin-test-123", "p1", "SUBSCRIPTION_FROZEN")

    table.update_item.side_effect = CONDITIONAL
    mock_audit.reset_mock()
    assert client.post("/api/v1/admin/subscriptions/p2/freeze", json={"reason": "Card testing pattern"}).status_code == 404
    mock_audit.assert_not_called()


@pytest.mark.parametrize("blocked, still_frozen", [(False, False), (True, True)])
@patch("routers.subscriptions.write_audit_log", new_callable=AsyncMock)
@patch("routers.subscriptions.get_table")
def test_unfreeze_keeps_a_dispute_freeze(mock_get_table, mock_audit, blocked, still_frozen, client, mock_require_admin):
    table = MagicMock()
    table.update_item.side_effect = [{}, CONDITIONAL if blocked else {}]
    mock_get_table.return_value = table
    response = client.post("/api/v1/admin/subscriptions/p1/unfreeze")
    assert response.status_code == 200
    assert response.json()["stillFrozen"] is still_frozen
    first, second = (call.kwargs for call in table.update_item.call_args_list)
    assert first["UpdateExpression"].startswith("DELETE blockingDisputeIds :ids")
    assert first["ExpressionAttributeValues"][":ids"] == {"ADMIN_FREEZE"}
    assert second["ConditionExpression"] == "attribute_exists(patientId) AND attribute_not_exists(blockingDisputeIds)"
    assert first["ConditionExpression"] == "attribute_exists(patientId) AND contains(blockingDisputeIds, :admin)"


# Phase 4 review #9: a row with no admin freeze (a Stripe dispute freeze, or a flag-only freeze from before T8-36) is
# never released by the admin unfreeze; a missing subscription is 404.
@pytest.mark.parametrize("row, status", [({"patientId": "p1", "disputeFrozen": True, "blockingDisputeIds": {"dp_1"}}, 409),
                                         ({"patientId": "p1", "disputeFrozen": True}, 409), (None, 404)])
@patch("routers.subscriptions.write_audit_log", new_callable=AsyncMock)
@patch("routers.subscriptions.get_table")
def test_unfreeze_without_an_admin_freeze_changes_nothing(mock_get_table, mock_audit, row, status, client, mock_require_admin):
    table = MagicMock()
    table.update_item.side_effect = CONDITIONAL
    table.get_item.return_value = {"Item": row} if row else {}
    mock_get_table.return_value = table
    assert client.post("/api/v1/admin/subscriptions/p1/unfreeze").status_code == status
    assert table.update_item.call_count == 1, "the flag-clearing write never runs"
    mock_audit.assert_not_called()


@patch("routers.subscriptions.write_audit_log", new_callable=AsyncMock)
@patch("routers.subscriptions.get_table")
def test_rate_changes_leave_out_erased_doctors_and_names(mock_get_table, mock_audit, client, mock_require_admin):
    table = MagicMock()
    table.scan.return_value = {"Items": [
        {"doctorId": "d1", "name": "phi:kms:secret", "specialization": "GP", "consultationFee": 50, "rateHistory": [{"from": 40, "to": 50}]},
        {"doctorId": "d2", "verificationStatus": "DELETED", "rateHistory": [{"from": 1, "to": 2}]},
        {"doctorId": "d3", "erasureStartedAt": 1, "rateHistory": [{"from": 1, "to": 2}]},
    ]}
    mock_get_table.return_value = table
    body = client.get("/api/v1/admin/doctors/rate-changes").json()
    assert [c["doctorId"] for c in body["rate_changes"]] == ["d1"]
    assert "phi:kms" not in str(body)
