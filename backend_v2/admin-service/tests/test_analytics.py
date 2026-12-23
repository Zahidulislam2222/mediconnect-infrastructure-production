"""
Analytics endpoint tests for admin-service.

All analytics endpoints return aggregate, anonymized data -- no PII is
exposed. This is critical for HIPAA minimum necessary standard compliance.
"""
import pytest
from unittest.mock import patch, MagicMock, AsyncMock


@patch("routers.analytics.write_audit_log", new_callable=AsyncMock)
@patch("routers.analytics.get_table")
def test_overview_returns_stats(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/analytics/overview returns patient/doctor/appointment counts.

    Validates that aggregate statistics are returned without PII.
    """
    mock_table = MagicMock()
    # patient scans (total, verified)
    mock_table.scan.side_effect = [
        {"Count": 60, "LastEvaluatedKey": {"patientId": "p60"}},  # total patients, first page
        {"Count": 40},   # total patients, second page
        {"Count": 75},   # verified patients
        {"Count": 30},   # total doctors
        {"Count": 20},   # approved doctors
        {"Count": 5},    # pending doctors
        {"Count": 2},    # suspended doctors
        {"Count": 250},  # total appointments
    ]
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/analytics/overview")
    assert response.status_code == 200
    data = response.json()

    assert "patients" in data
    assert "doctors" in data
    assert "appointments" in data
    assert data["patients"]["total"] == 100
    assert data["patients"]["verified"] == 75
    assert mock_table.scan.call_args_list[1].kwargs["ExclusiveStartKey"] == {"patientId": "p60"}
    # A doctor who was refused or not reviewed is not reported as suspended (D-27).
    assert data["doctors"] == {"total": 30, "approved": 20, "pending": 5, "suspended": 2, "notApproved": 3}
    assert data["appointments"]["total"] == 250
    assert "generatedAt" in data


@patch("routers.analytics.write_audit_log", new_callable=AsyncMock)
@patch("routers.analytics.get_table")
def test_revenue_default_period(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/analytics/revenue returns revenue data for default 30d period."""
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {"amount": "150.00", "type": "BOOKING_FEE", "createdAt": "2026-03-01T00:00:00Z"},
            {"amount": "200.00", "type": "BOOKING_FEE", "createdAt": "2026-03-02T00:00:00Z"},
            {"amount": "50.00", "type": "REFUND", "createdAt": "2026-03-03T00:00:00Z"},
        ],
    }
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/analytics/revenue")
    assert response.status_code == 200
    data = response.json()

    assert data["period"] == "30d"
    assert data["totalRevenue"] == 350.00
    assert data["totalRefunds"] == 50.00
    assert data["netRevenue"] == 300.00
    assert data["transactionCount"] == 3
    assert "generatedAt" in data


@pytest.mark.parametrize("rows, refunded", [
    ([{"type": "BOOKING_FEE", "amount": 50, "status": "PARTIALLY_REFUNDED", "referenceId": "a", "refundedAmountMinor": 2000}], 20),
    ([{"type": "BOOKING_FEE", "amount": 50, "status": "REFUNDED", "referenceId": "a", "refundedAmountMinor": 5000},
      {"type": "REFUND", "amount": -50, "status": "PROCESSED", "referenceId": "a"}], 50),
    ([{"type": "BOOKING_FEE", "amount": 50, "status": "PAID", "referenceId": "a"},
      {"type": "REFUND", "amount": -50, "status": "FAILED_REQUIRES_MANUAL_REFUND", "referenceId": "a"}], 0),
    ([{"type": "BOOKING_FEE", "amount": 50, "status": "REFUNDED", "referenceId": "a", "disputeOutcome": "lost", "refundedAmountMinor": 1000}], 50),
    ([{"type": "REFUND", "amount": -30, "status": "PROCESSED", "referenceId": "older"}], 30),
], ids=["dashboard refund", "cancellation counted once", "still to be made by hand", "dispute lost", "fee before the period"])
@patch("routers.analytics.write_audit_log", new_callable=AsyncMock)
@patch("routers.analytics.get_table")
def test_refunds_are_what_went_back(mock_get_table, mock_audit, client, mock_require_admin, rows, refunded):
    """Review of cb82992: a refund made in the provider's dashboard was missing, a cancellation could count twice."""
    mock_get_table.return_value.scan.return_value = {"Items": rows}
    data = client.get("/api/v1/admin/analytics/revenue?period=all").json()
    assert data["totalRefunds"] == refunded
    assert data["netRevenue"] == data["totalRevenue"] - refunded


@patch("routers.analytics.write_audit_log", new_callable=AsyncMock)
@patch("routers.analytics.get_table")
def test_appointments_breakdown(mock_get_table, mock_audit, client, mock_require_admin):
    """GET /api/v1/admin/analytics/appointments returns status breakdown."""
    mock_table = MagicMock()
    mock_table.scan.return_value = {
        "Items": [
            {"status": "CONFIRMED"},
            {"status": "CONFIRMED"},
            {"status": "CANCELLED"},
            {"status": "COMPLETED"},
        ],
    }
    mock_get_table.return_value = mock_table

    response = client.get("/api/v1/admin/analytics/appointments")
    assert response.status_code == 200
    data = response.json()

    assert data["total"] == 4
    assert "byStatus" in data
    assert data["byStatus"]["CONFIRMED"] == 2
    assert data["byStatus"]["CANCELLED"] == 1
    assert data["byStatus"]["COMPLETED"] == 1
    assert "generatedAt" in data


@patch("routers.analytics.write_audit_log", new_callable=AsyncMock)
@patch("routers.analytics.get_table")
def test_revenue_counts_collected_fees_only(mock_get_table, mock_audit, client, mock_require_admin):
    fee = {"amount": "50.00", "type": "BOOKING_FEE", "createdAt": "2026-03-01T00:00:00Z"}
    mock_get_table.return_value.scan.return_value = {"Items": [
        {**fee, "status": "PAID"}, {**fee, "status": "PROCESSING"}, {**fee, "status": "FAILED"}, {**fee, "status": "PENDING"},
        {**fee, "status": "PAID", "reviewReason": "BOOKING_NOT_SAVED"}, {**fee, "status": "PAID", "reviewReason": "APPOINTMENT_NOT_PAYABLE"},
    ]}
    assert client.get("/api/v1/admin/analytics/revenue").json()["totalRevenue"] == 50.00
