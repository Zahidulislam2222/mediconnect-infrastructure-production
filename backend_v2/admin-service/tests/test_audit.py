"""
Audit log endpoint tests for admin-service.

HIPAA compliance requirement: All access to PHI must be logged and
audit logs must be accessible to compliance officers. These tests
verify the audit log viewer and the underlying write_audit_log function.
"""
import asyncio
import json
from unittest.mock import patch, MagicMock, AsyncMock
import uuid


@patch("routers.audit.write_audit_log", new_callable=AsyncMock)
@patch("routers.audit.get_table")
def test_list_audit_logs(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/audit/logs returns audit log entries.

    HIPAA 164.312(b): Audit controls -- mechanism to examine activity.
    """
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {
                "logId": str(uuid.uuid4()),
                "actorId": "admin-1",
                "action": "ADMIN_VIEW_PATIENT",
                "timestamp": "2026-03-20T10:00:00Z",
            },
            {
                "logId": str(uuid.uuid4()),
                "actorId": "admin-1",
                "action": "ADMIN_SUSPEND_PATIENT",
                "timestamp": "2026-03-20T09:00:00Z",
            },
        ],
    }
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/audit/logs")
    assert response.status_code == 200
    data = response.json()

    assert "logs" in data
    assert data["count"] == 2
    # Verify logs are sorted by timestamp descending
    assert data["logs"][0]["timestamp"] >= data["logs"][1]["timestamp"]


def test_audit_actions_list(client, mock_require_admin):
    """GET /api/v1/admin/audit/logs/actions returns known action types.

    Used by the frontend filter dropdown for audit log queries.
    """
    response = client.get("/api/v1/admin/audit/logs/actions")
    assert response.status_code == 200
    data = response.json()

    assert "actions" in data
    actions = data["actions"]
    assert len(actions) > 0
    # Verify critical security actions are included
    assert "HIPAA_VIOLATION_ATTEMPT" in actions
    assert "ADMIN_SUSPEND_PATIENT" in actions
    assert "ADMIN_SUSPEND_DOCTOR" in actions
    assert "CREATE_PROFILE" in actions


@patch("routers.audit.write_audit_log", new_callable=AsyncMock)
@patch("routers.audit.get_table")
def test_user_audit_trail(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/audit/logs/user/{id} returns audit trail for a specific user.

    HIPAA compliance investigation support: admins must be able to pull
    complete activity history for any user during a security incident.
    """
    target_user_id = "patient-abc-123"
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {
                "logId": str(uuid.uuid4()),
                "actorId": target_user_id,
                "action": "CREATE_PROFILE",
                "timestamp": "2026-03-01T10:00:00Z",
            },
        ],
    }
    mock_get_table.return_value = mock_table

    response = client.get(f"/api/v1/admin/audit/logs/user/{target_user_id}")
    assert response.status_code == 200
    data = response.json()

    assert data["userId"] == target_user_id
    assert "logs" in data
    assert data["count"] == 1


@patch("utils.audit.publish_event", new_callable=AsyncMock)
@patch("utils.audit.check_for_breach", new_callable=AsyncMock)
@patch("boto3.resource")
def test_audit_write_function(mock_boto_resource, mock_breach, mock_event):
    """Test write_audit_log creates a DynamoDB item with required fields.

    HIPAA 164.312(b): Every audit entry must contain actor, target, action,
    timestamp, and service identity for non-repudiation.
    """
    from utils.audit import write_audit_log

    mock_table = MagicMock()
    mock_db = MagicMock()
    mock_db.Table.return_value = mock_table
    mock_boto_resource.return_value = mock_db

    asyncio.run(
        write_audit_log(
            actor_id="admin-1",
            target_id="patient-1",
            action="ADMIN_VIEW_PATIENT",
            description="Admin viewed patient record",
            region="us-east-1",
        )
    )

    mock_table.put_item.assert_called_once()
    item = mock_table.put_item.call_args[1]["Item"]
    assert item["actorId"] == "admin-1"
    assert item["targetId"] == "patient-1"
    assert item["action"] == "ADMIN_VIEW_PATIENT"
    assert item["service"] == "admin-service"
    assert "timestamp" in item
    assert "logId" in item


class _Pages:
    """A table that answers in small unsorted pages and applies the filter after the page is cut, as DynamoDB does."""

    def __init__(self, rows, size=7):
        self.rows, self.size, self.scans = rows, size, 0

    def scan(self, FilterExpression=None, ExclusiveStartKey=None, Limit=None):
        self.scans += 1
        start = (ExclusiveStartKey or {}).get("at", 0)
        end = start + min(Limit or self.size, self.size)
        found = [row for row in self.rows[start:end] if FilterExpression is None or _matches(FilterExpression, row)]
        return {"Items": found, **({"LastEvaluatedKey": {"at": end}} if end < len(self.rows) else {})}


def _matches(condition, row):
    expression = condition.get_expression()
    left, right = expression["values"]
    if expression["operator"] == "AND":
        return _matches(left, row) and _matches(right, row)
    if expression["operator"] == "OR":
        return _matches(left, row) or _matches(right, row)
    return row.get(left.name) == right


def _entries(count):
    rows = [{"logId": f"{n:04d}", "timestamp": f"2026-03-01T{n // 60:02d}:{n % 60:02d}:00Z", "actorId": "a" if n % 10 else "rare", "action": "READ"} for n in range(count)]
    return sorted(rows, key=lambda row: (int(row["logId"]) * 37) % 101)


@patch("routers.audit.write_audit_log", new_callable=AsyncMock)
@patch("routers.audit.get_table")
def test_the_newest_entries_are_listed_page_by_page(mock_get_table, mock_audit, client, mock_require_admin):
    """Found 2026-12-23: 50 arbitrary rows were sorted, so 2 of the 60 newest events were shown."""
    mock_get_table.return_value = _Pages(_entries(100))
    seen, start_key = [], None
    while True:
        params = {"limit": 40, **({"start_key": json.dumps(start_key)} if start_key else {})}
        data = client.get("/api/v1/admin/audit/logs", params=params).json()
        assert data["complete"] is True
        seen += [entry["logId"] for entry in data["logs"]]
        start_key = data["lastEvaluatedKey"]
        if not start_key:
            break
    assert seen == [f"{n:04d}" for n in reversed(range(100))]
    filtered = client.get("/api/v1/admin/audit/logs", params={"limit": 5, "actor_id": "rare", "action": "READ"}).json()
    assert [entry["logId"] for entry in filtered["logs"]] == ["0090", "0080", "0070", "0060", "0050"]
    for bad in ("[object Object]", "{}", "[]", "null"):
        assert client.get("/api/v1/admin/audit/logs", params={"start_key": bad}).status_code == 400, bad


@patch("routers.audit.write_audit_log", new_callable=AsyncMock)
@patch("routers.audit.get_table")
def test_the_trail_of_a_person_covers_every_service(mock_get_table, mock_audit, client, mock_require_admin):
    about = [{"logId": "n1", "timestamp": "2026-03-02", "actorId": "doctor", "patientId": "p1"}, {"logId": "n2", "timestamp": "2026-03-03", "actorId": "admin", "targetId": "p1"},
             {"logId": "n3", "timestamp": "2026-03-04", "actorId": "p1"}]
    mock_get_table.return_value = _Pages([*_entries(60), *about])
    data = client.get("/api/v1/admin/audit/logs/user/p1").json()
    assert [entry["logId"] for entry in data["logs"]] == ["n3", "n2", "n1"] and data["complete"] is True
    assert client.get("/api/v1/admin/audit/logs/user/p1", params={"limit": 2}).json()["complete"] is False


@patch("routers.audit.MAX_PAGES", 3)
@patch("routers.audit.write_audit_log", new_callable=AsyncMock)
@patch("routers.audit.get_table")
def test_a_table_too_large_to_read_is_said_to_be_incomplete(mock_get_table, mock_audit, client, mock_require_admin):
    mock_get_table.return_value = _Pages(_entries(100))
    assert client.get("/api/v1/admin/audit/logs").json()["complete"] is False
