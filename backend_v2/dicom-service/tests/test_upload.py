"""
DICOM upload endpoint tests for dicom-service.

Validates that the /api/v1/upload endpoint enforces authentication
and handles invalid DICOM files gracefully. The upload endpoint was
previously a CVSS 9.1 vulnerability (unauthenticated header-based
identity) and must now require Cognito JWT verification.
"""
import io
from decimal import Decimal
from unittest.mock import patch, MagicMock, AsyncMock

import pytest
from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
from pydicom import dcmread
from pydicom.dataset import FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian
from pynetdicom import AE, evt

from services.dicom_store import send_to_pacs


def test_upload_requires_auth(client):
    """POST /api/v1/upload without auth returns 401.

    Critical security test: this endpoint previously accepted
    unauthenticated requests using spoofable headers. The Cognito
    JWT requirement is the fix for that vulnerability.
    """
    fake_file = io.BytesIO(b"not-a-dicom-file")
    response = client.post(
        "/api/v1/upload",
        files={"file": ("test.dcm", fake_file, "application/dicom")},
    )
    assert response.status_code == 401


@patch("middleware.account.get_patient_account", new_callable=AsyncMock, return_value={"status": "ACTIVE"})
@patch("routers.imaging.write_audit_log", new_callable=AsyncMock)
def test_upload_invalid_dicom(mock_audit, mock_account, client, mock_require_auth):
    """POST /api/v1/upload with non-DICOM file returns 400.

    The service must reject files that cannot be parsed as valid DICOM.
    """
    fake_file = io.BytesIO(b"this is not a valid DICOM file at all")
    response = client.post(
        "/api/v1/upload",
        files={"file": ("bad_file.dcm", fake_file, "application/dicom")},
    )
    assert response.status_code == 400
    assert "dicom" in response.json()["detail"].lower() or \
           "processing" in response.json()["detail"].lower()


@pytest.fixture
def dicom_file(sample_dicom_dataset_with_pixels):
    """The bytes of a real DICOM file, with the original identifiers in its header too."""
    ds = sample_dicom_dataset_with_pixels
    ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds.file_meta.MediaStorageSOPClassUID = ds.SOPClassUID
    ds.file_meta.MediaStorageSOPInstanceUID = ds.SOPInstanceUID
    buffer = io.BytesIO()
    ds.save_as(buffer, write_like_original=False)
    return buffer.getvalue(), str(ds.SOPInstanceUID)


@pytest.fixture
def stored():
    """Everything the service puts into the bucket. The database and the audit log are stand-ins."""
    s3, names = MagicMock(), ("routers.imaging", "routers.dicomweb")
    patches = [patch("utils.s3_client.boto3.client", return_value=s3), patch("services.dicom_store._send", side_effect=RuntimeError("no PACS here")),
               patch("middleware.account.get_patient_account", new_callable=AsyncMock, return_value={"status": "ACTIVE"})]
    patches += [patch(f"{name}.{what}", new_callable=AsyncMock) for name in names for what in ("write_audit_log", "store_study_metadata")]
    for p in patches:
        p.start()
    yield lambda: {call.kwargs["Key"].rsplit(".", 1)[1]: call.kwargs for call in s3.put_object.call_args_list}
    for p in patches:
        p.stop()


def readable_without_name(files, original_uid):
    """What a viewer gets back: a DICOM file with its picture, without the person and the original number."""
    body = files["dcm"]["Body"]
    assert isinstance(body, bytes) and b"DOE" not in body and original_uid.encode() not in body
    back = dcmread(io.BytesIO(body))
    assert str(back.PatientName) == "ANONYMIZED^PATIENT" and back.pixel_array.shape == (8, 8)
    assert back.file_meta.MediaStorageSOPInstanceUID == back.SOPInstanceUID
    assert files["jpg"]["Body"][:2] == b"\xff\xd8"


# D-47, 2026-12-23: every upload failed, because the bucket was given a dictionary. No test had ever sent a real file.
def test_a_real_file_is_stored_and_can_be_read_again(client, mock_require_auth, dicom_file, stored):
    data, original_uid = dicom_file
    response = client.post("/api/v1/upload", files={"file": ("ct.dcm", data, "application/dicom")})
    assert response.status_code == 200, response.text
    assert response.json()["fhirResource"]["resourceType"] == "ImagingStudy"
    readable_without_name(stored(), original_uid)


def test_the_imaging_standard_route_stores_the_same(client, mock_require_auth, dicom_file, stored):
    data, original_uid = dicom_file
    body = b"--b\r\nContent-Type: application/dicom\r\n\r\n" + data + b"\r\n--b--\r\n"
    response = client.post("/dicomweb/stow-rs/studies", content=body, headers={"content-type": 'multipart/related; type="application/dicom"; boundary=b'})
    assert response.status_code == 200, response.text
    readable_without_name(stored(), original_uid)


class Table:
    """One table that keeps rows in the form DynamoDB does, through the real converters of its client."""

    def __init__(self):
        self.rows = {}

    def put_item(self, Item):
        self.rows[Item["studyInstanceUID"]] = TypeSerializer().serialize(Item)

    def get_item(self, Key):
        row = self.rows.get(Key["studyInstanceUID"])
        return {"Item": TypeDeserializer().deserialize(row)} if row else {}

    def query(self, **_):
        return {"Items": [TypeDeserializer().deserialize(row) for row in self.rows.values()]}


# D-49, 2026-12-23: the search answered 500 for everybody who had a study. It stayed hidden because no upload ever worked.
def test_an_uploaded_scan_is_found_and_opened_again(client, mock_require_auth, dicom_file):
    s3, files, table = MagicMock(), {}, Table()
    s3.put_object.side_effect = lambda **kwargs: files.update({kwargs["Key"]: kwargs["Body"]})
    s3.get_object.side_effect = lambda Bucket, Key: {"Body": io.BytesIO(files[Key])}
    with patch("utils.s3_client.boto3.client", return_value=s3), patch("services.dicom_store._send", side_effect=RuntimeError("no PACS here")), \
         patch("services.metadata_store._get_table", return_value=table), patch("routers.dicomweb.write_audit_log", new_callable=AsyncMock), \
         patch("routers.imaging.write_audit_log", new_callable=AsyncMock), patch("middleware.account.get_patient_account", new_callable=AsyncMock, return_value={"status": "ACTIVE"}):
        assert client.post("/api/v1/upload", files={"file": ("ct.dcm", dicom_file[0], "application/dicom")}).status_code == 200
        [(study, row)] = TypeDeserializer().deserialize({"M": table.rows}).items()
        table.put_item({**row, "score": Decimal("0.5")})
        found = client.get("/dicomweb/qido-rs/studies")
        assert found.status_code == 200 and len(found.json()) == 1, found.text
        assert client.get(f"/dicomweb/wado-rs/studies/{study}").status_code == 200
        opened = client.get(f"/dicomweb/wado-rs/studies/{study}/series/{row['seriesUIDs'][0]}/instances/{row['instanceUIDs'][0]}")
        assert opened.status_code == 200 and dcmread(io.BytesIO(opened.content)).pixel_array.shape == (8, 8)
        assert client.get(f"/dicomweb/wado-rs/studies/{study}/rendered").content[:2] == b"\xff\xd8"


def test_the_archive_receives_the_scan(dicom_file, monkeypatch):
    """A real association with a receiver on this computer."""
    received = []
    receiver = AE(ae_title="ORTHANC")
    receiver.add_supported_context("1.2.840.10008.5.1.4.1.1.2", ExplicitVRLittleEndian)
    server = receiver.start_server(("127.0.0.1", 0), block=False, evt_handlers=[(evt.EVT_C_STORE, lambda event: received.append(event.dataset.PatientID) or 0x0000)])
    try:
        monkeypatch.setenv("PACS_HOST", "127.0.0.1")
        monkeypatch.setenv("PACS_PORT", str(server.server_address[1]))
        assert send_to_pacs(dcmread(io.BytesIO(dicom_file[0]))) is True
        assert received == ["original-patient-id"]
    finally:
        server.shutdown()
    assert send_to_pacs(dcmread(io.BytesIO(dicom_file[0]))) is False, "no archive: said so, nothing raised"
    monkeypatch.delenv("PACS_HOST")
    with patch("services.dicom_store._send") as send:
        assert send_to_pacs(dcmread(io.BytesIO(dicom_file[0]))) is False
        send.assert_not_called()
