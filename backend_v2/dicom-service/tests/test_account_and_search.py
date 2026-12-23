"""Who may store and list images (review of 93afd16, 2026-12-23)."""
from unittest.mock import AsyncMock, patch

import pytest

from middleware.account import closed_reason
from middleware.auth import require_auth
from main import app

PATIENT = {"id": "p1", "sub": "p1", "region": "US", "is_doctor": False, "is_patient": True}
DOCTOR = {**PATIENT, "id": "d1", "sub": "d1", "is_doctor": True, "is_patient": False}


@pytest.fixture
def signed_in():
    def use(user):
        app.dependency_overrides[require_auth] = lambda: user
    yield use
    app.dependency_overrides.clear()


@pytest.mark.parametrize("user", [PATIENT, DOCTOR])
def test_nobody_lists_another_persons_studies(client, signed_in, user):
    signed_in(user)
    with patch("routers.dicomweb.search_studies", new_callable=AsyncMock, return_value=[]) as search, \
         patch("routers.dicomweb.write_audit_log", new_callable=AsyncMock) as audit:
        assert client.get("/dicomweb/qido-rs/studies", params={"PatientID": "victim"}).status_code == 403
        search.assert_not_called()
        assert audit.call_args.args[:3] == (user["id"], "victim", "UNAUTHORIZED_DICOM_SEARCH")
        for query in ({}, {"PatientID": user["id"]}):
            assert client.get("/dicomweb/qido-rs/studies", params=query).status_code == 200
            assert search.call_args.kwargs["patient_id"] == user["id"]


ERASURE = {"requestId": "r1", "state": "REVIEW_REQUIRED"}


@pytest.mark.parametrize("row, reason", [
    ({"status": "ACTIVE"}, None),
    ({"patientId": "p1"}, None),
    ({"erasure": ERASURE}, None),
    ({"erasure": ERASURE, "erasureApproval": {"decision": "REFUSED", "requestId": "r1"}}, None),
    ({"erasure": ERASURE, "erasureApproval": {"decision": "APPROVED", "requestId": "r0"}}, None),
    ({"erasure": ERASURE, "erasureApproval": {"decision": "APPROVED", "requestId": "r1"}}, "ACCOUNT_CLOSING"),
    ({"erasureOwner": "worker"}, "ACCOUNT_CLOSING"),
    ({"status": "ERASED_WITH_RETENTION"}, "ACCOUNT_CLOSING"),
    (None, "ACCOUNT_CLOSING"),
    ({"status": "SUSPENDED"}, "ACCOUNT_SUSPENDED"),
])
def test_only_an_open_account_stores_images(client, signed_in, row, reason):
    assert closed_reason(row) == reason
    signed_in(PATIENT)
    with patch("middleware.account.get_patient_account", new_callable=AsyncMock, return_value=row), \
         patch("routers.imaging.write_audit_log", new_callable=AsyncMock), patch("routers.dicomweb.write_audit_log", new_callable=AsyncMock):
        upload = client.post("/api/v1/upload", files={"file": ("x.dcm", b"x", "application/dicom")})
        stow = client.post("/dicomweb/stow-rs/studies", content=b"", headers={"content-type": "application/dicom"})
    if reason:
        assert (upload.status_code, upload.json()["detail"], stow.status_code) == (403, reason, 403)
    else:
        assert (upload.status_code, stow.status_code) == (500, 400), "past the account check; the file itself is no image"


def test_no_account_state_no_storage(client, signed_in):
    signed_in(PATIENT)
    with patch("middleware.account.get_patient_account", new_callable=AsyncMock, side_effect=RuntimeError("down")):
        assert client.post("/api/v1/upload", files={"file": ("x.dcm", b"x")}).status_code == 503
    signed_in(DOCTOR)
    assert client.post("/api/v1/upload", files={"file": ("x.dcm", b"x")}).status_code == 403
