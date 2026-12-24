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


def tagged(name):
    """Every kind of place in a scan that can hold a name."""
    from pydicom.dataset import Dataset
    from pydicom.sequence import Sequence
    inner = Dataset(); inner.PatientName = name; inner.CodeMeaning = name; inner.DerivationDescription = name
    return {"OtherPatientNames": name, "OtherPatientIDs": name, "PatientComments": name, "AdditionalPatientHistory": name, "PhysiciansOfRecord": name,
            "NameOfPhysiciansReadingStudy": name, "StudyDescription": name, "SeriesDescription": name, "ProtocolName": name, "ImageComments": name,
            "InstitutionalDepartmentName": name, "DeviceSerialNumber": name, "ReferencedImageSequence": Sequence([inner]), "SharedFunctionalGroupsSequence": Sequence([inner])}


def test_nothing_of_the_person_is_stored(client, mock_require_auth, stored, sample_dicom_dataset_with_pixels):
    ds = sample_dicom_dataset_with_pixels
    for keyword, value in tagged("MUSTERMANN").items():
        setattr(ds, keyword, value)
    ds.private_block(0x0009, "MUSTERMANN", create=True).add_new(1, "LO", "MUSTERMANN")
    ds.SliceThickness, ds.PixelSpacing, ds.WindowCenter = "2.5", ["0.5", "0.5"], "40"
    ds.preamble = b"MUSTERMANN".ljust(128, b" ")
    ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID, ds.file_meta.MediaStorageSOPClassUID, ds.file_meta.MediaStorageSOPInstanceUID = ExplicitVRLittleEndian, ds.SOPClassUID, ds.SOPInstanceUID
    ds.file_meta.SourceApplicationEntityTitle = "MUSTERMANN"
    buffer = io.BytesIO(); ds.save_as(buffer, write_like_original=False)
    original = [str(ds.StudyInstanceUID), str(ds.SeriesInstanceUID), str(ds.SOPInstanceUID)]
    for sent in (dict(url="/api/v1/upload", files={"file": ("MUSTERMANN.dcm", buffer.getvalue(), "application/dicom")}),
                 dict(url="/dicomweb/stow-rs/studies", content=buffer.getvalue(), headers={"content-type": "application/dicom"})):
        answer = client.post(**sent)
        assert answer.status_code == 200 and "MUSTERMANN" not in answer.text, answer.text
        file = stored()["dcm"]
        assert file["Bucket"] == "test-scans"
        assert not [text for text in ["MUSTERMANN", *original] if text.encode() in file["Body"]]
        scan = dcmread(io.BytesIO(file["Body"]))
        assert (scan.SliceThickness, scan.WindowCenter, list(scan.PixelSpacing), scan.pixel_array.shape) == (2.5, 40, [0.5, 0.5], (8, 8)), "the picture can still be shown"


# Review of cb82992: a field that may stay could still hold a name, and bytes could follow the picture.
def test_a_coded_field_keeps_codes_only(sample_dicom_dataset_with_pixels):
    from services.deidentify import apply_hipaa_safe_harbor
    ds = sample_dicom_dataset_with_pixels
    ds.file_meta = FileMetaDataset(); ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    coded = {"BodyPartExamined": "MUSTERMANN", "ImageType": ["ORIGINAL", "MUSTERMANN"], "ViewPosition": "MUSTERMANN", "RescaleType": "MUSTERMANN",
             "PatientOrientation": ["L", "MUSTERMANN"], "Laterality": "MUSTERMANN", "ConversionType": "MUSTERMANN", "Modality": "MUSTERMANN"}
    for keyword, value in coded.items():
        setattr(ds, keyword, value)
    ds.add_new(0x00204000, "UN", b"MUSTERMANN")  # image comments, sent with an unknown type
    ds.add_new(0x00181030, "OB", b"MUSTERMANN")  # protocol name, sent as bytes
    picture = ds.PixelData
    ds.PixelData = picture + b"MUSTERMANN"
    safe = apply_hipaa_safe_harbor(ds, "secure-user-id")
    assert "MUSTERMANN" not in str(safe) and safe.PixelData == picture
    assert not [keyword for keyword in coded if keyword in safe]


def test_a_coded_field_with_a_known_value_stays(sample_dicom_dataset_with_pixels):
    from services.deidentify import apply_hipaa_safe_harbor
    ds = sample_dicom_dataset_with_pixels
    coded = {"Modality": "CT", "BodyPartExamined": "CHEST", "ImageType": ["ORIGINAL", "PRIMARY", "AXIAL"], "PatientOrientation": ["L", "P"], "PatientPosition": "HFS",
             "RescaleType": "HU", "Laterality": "", "PhotometricInterpretation": "MONOCHROME2", "SpecificCharacterSet": "ISO_IR 100"}
    for keyword, value in coded.items():
        setattr(ds, keyword, value)
    safe = apply_hipaa_safe_harbor(ds, "secure-user-id")
    assert {keyword: (list(safe[keyword].value) if isinstance(value, list) else safe[keyword].value) for keyword, value in coded.items()} == coded


@pytest.mark.parametrize("change", [lambda ds: setattr(ds.file_meta, "TransferSyntaxUID", "1.2.840.113619.5.2"), lambda ds: delattr(ds, "SamplesPerPixel")],
                         ids=["maker's own format", "colours not stated"])
def test_a_picture_nobody_can_measure_is_refused(client, mock_require_auth, stored, sample_dicom_dataset_with_pixels, change):
    """The end of the picture is unknown, so what follows it could not be removed: a clear 400, not a server error."""
    from pydicom.uid import UID
    ds = sample_dicom_dataset_with_pixels; ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID, ds.file_meta.MediaStorageSOPClassUID, ds.file_meta.MediaStorageSOPInstanceUID = ExplicitVRLittleEndian, ds.SOPClassUID, ds.SOPInstanceUID
    change(ds)
    ds.file_meta.TransferSyntaxUID = UID(ds.file_meta.TransferSyntaxUID)
    ds.is_little_endian, ds.is_implicit_VR = True, False
    buffer = io.BytesIO(); ds.save_as(buffer, write_like_original=False)
    answer = client.post("/api/v1/upload", files={"file": ("x.dcm", buffer.getvalue(), "application/dicom")})
    assert answer.status_code == 400 and stored() == {}, answer.text


def test_an_upload_the_export_could_not_find_has_failed(client, mock_require_auth, dicom_file, stored):
    with patch("routers.imaging.store_study_metadata", new_callable=AsyncMock, side_effect=RuntimeError("table unavailable")):
        assert client.post("/api/v1/upload", files={"file": ("ct.dcm", dicom_file[0], "application/dicom")}).status_code == 500


def test_a_report_keeps_its_findings_but_not_the_people_and_dates(sample_dicom_dataset):
    from pydicom.dataset import Dataset
    from services.deidentify import apply_hipaa_safe_harbor
    from services.structured_report import extract_sr_content
    def entry(kind, **fields):
        item = Dataset(); item.ValueType = kind; concept = Dataset(); concept.CodeMeaning = "Finding"; item.ConceptNameCodeSequence = [concept]
        for keyword, value in fields.items():
            setattr(item, keyword, value)
        return item
    ds = sample_dicom_dataset; ds.SOPClassUID = "1.2.840.10008.5.1.4.1.1.88.11"; ds.OtherPatientNames = "MUSTERMANN"; ds.VerifyingObserverName = "MUSTERMANN"
    ds.ContentSequence = [entry("CONTAINER", ContentSequence=[entry("TEXT", TextValue="No fracture"), entry("PNAME", PersonName="MUSTERMANN"), entry("DATE", Date="20261223")])]
    safe = apply_hipaa_safe_harbor(ds, "secure-user-id")
    assert [one["value"] for one in extract_sr_content(safe)["findings"]] == ["No fracture"]
    assert "MUSTERMANN" not in str(safe) and "20261223" not in str(safe)


def test_a_file_without_a_picture_is_refused(client, mock_require_auth, stored, sample_dicom_dataset):
    ds = sample_dicom_dataset; ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID, ds.file_meta.MediaStorageSOPClassUID, ds.file_meta.MediaStorageSOPInstanceUID = ExplicitVRLittleEndian, ds.SOPClassUID, ds.SOPInstanceUID
    buffer = io.BytesIO(); ds.save_as(buffer, write_like_original=False)
    assert client.post("/api/v1/upload", files={"file": ("x.dcm", buffer.getvalue(), "application/dicom")}).status_code == 400
    assert client.post("/dicomweb/stow-rs/studies", content=buffer.getvalue(), headers={"content-type": "application/dicom"}).status_code != 200
    assert stored() == {}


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
