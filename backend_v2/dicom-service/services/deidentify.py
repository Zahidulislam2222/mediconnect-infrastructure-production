"""
Removes the person from a scan before it is stored.

Everything that is not on the short list below is dropped, so that an unknown, private or misused field cannot carry a name:
what stays is the picture, the numbers a viewer needs to show it, and a few coded terms, each only with a value from its
fixed vocabulary. A structured report keeps its text,
because the text is the report; names, dates and identifiers around it go, but a name written inside a sentence stays.
Not covered: text burned into the picture itself, free text of a report (its findings and the meaning of its codes), bytes hidden
inside compressed picture data, and numbers, which are not checked for a meaning.
"""
import re

from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.pixel_data_handlers.util import get_expected_length
from pydicom.uid import generate_uid

from services.structured_report import is_structured_report

# Value types that hold numbers.
_NUMBERS = {"US", "SS", "UL", "SL", "FL", "FD", "DS", "IS", "AT", "US or SS"}
# Acquisition, position, picture, nuclear medicine, frames.
_PICTURE_GROUPS = {0x0018, 0x0020, 0x0028, 0x0054, 0x5200, 0x7FE0}
# The only fields that may hold bytes: pixels and the tables that turn them into colours.
_BYTES = {
    "PixelData", "FloatPixelData", "DoubleFloatPixelData", "LUTData", "RedPaletteColorLookupTableData", "GreenPaletteColorLookupTableData",
    "BluePaletteColorLookupTableData", "SegmentedRedPaletteColorLookupTableData", "SegmentedGreenPaletteColorLookupTableData",
    "SegmentedBluePaletteColorLookupTableData",
}
# Fields with a fixed vocabulary (DICOM PS3.3 and PS3.16). Anything else in them, a name for example, is dropped with the field.
_VOCABULARY = {
    "SpecificCharacterSet": r"ISO_IR \d{1,3}|ISO 2022 IR \d{1,3}|GB18030|GBK",
    "ImageType": "ORIGINAL|DERIVED|PRIMARY|SECONDARY|AXIAL|LOCALIZER|REFORMATTED|PROJECTION|OTHER",
    "SOPClassUID": r"[\d.]{1,64}",
    "Modality": "AR|AU|BDUS|BI|BMD|CR|CT|CTPROTOCOL|DG|DOC|DX|ECG|EPS|ES|FID|GM|HC|HD|IO|IOL|IVOCT|IVUS|KER|KO|LEN|LS|MG|MR|M3D|NM|OAM|OCT|OP|OPM"
                "|OPT|OPTBSV|OPTENF|OPV|OSS|OT|PLAN|PR|PT|PX|REG|RESP|RF|RG|RTDOSE|RTIMAGE|RTINTENT|RTPLAN|RTRAD|RTRECORD|RTSEGANN|RTSTRUCT|RWV"
                "|SEG|SM|SMR|SR|SRF|STAIN|TEXTUREMAP|TG|US|VA|XA|XC",
    "ConversionType": "DV|DI|DF|WSD|SD|SI|DRW|SYN",
    "BodyPartExamined": "ABDOMEN|ABDOMENPELVIS|ADRENAL|ANKLE|AORTA|ARM|AXILLA|BACK|BLADDER|BRAIN|BREAST|BRONCHUS|BUTTOCK|CALCANEUS|CALF|CAROTID|CEREBELLUM"
                        "|CHEST|CHESTABDOMEN|CHESTABDPELVIS|CIRCLEOFWILLIS|CLAVICLE|COCCYX|COLON|CORNEA|CORONARYARTERY|CSPINE|CTSPINE|DUODENUM|EAR|ELBOW"
                        "|ESOPHAGUS|EXTREMITY|EYE|EYELID|FACE|FEMUR|FINGER|FOOT|GALLBLADDER|HAND|HEAD|HEADNECK|HEART|HIP|HUMERUS|ILEUM|ILIUM|IAC|JAW"
                        "|JEJUNUM|KIDNEY|KNEE|LARYNX|LEG|LIVER|LSPINE|LSSPINE|LUNG|MAXILLA|MEDIASTINUM|MOUTH|NECK|NECKCHEST|NECKCHESTABDOMEN"
                        "|NECKCHESTABDPELV|NOSE|ORBIT|OVARY|PANCREAS|PAROTID|PATELLA|PELVIS|PENIS|PHARYNX|PROSTATE|RECTUM|RIB|SACRUM|SCALP|SCAPULA"
                        "|SCLERA|SCROTUM|SHOULDER|SINUS|SKULL|SPINE|SPLEEN|SSPINE|STERNUM|STOMACH|TESTIS|THIGH|THUMB|THYMUS|THYROID|TLSPINE|TMJ|TOE"
                        "|TONGUE|TRACHEA|TSPINE|UTERUS|VAGINA|VULVA|WHOLEBODY|WRIST|ZYGOMA",
    "PatientPosition": "HFP|HFS|HFDR|HFDL|HFV|HFI|FFDR|FFDL|FFP|FFS|FFV|FFI|LFP|LFS|RFP|RFS|AFDR|AFDL|PFDR|PFDL|SITTING",
    "ViewPosition": "AP|PA|LL|RL|RLD|LLD|RLO|LLO|RAO|LAO|RPO|LPO|CC|MLO|ML|LM|LMO|XCCL|XCCM|AXIAL|OBLIQUE|LATERAL",
    "Laterality": "R|L|U|B",
    "ImageLaterality": "R|L|U|B",
    "PatientOrientation": "[AFHLPR]{1,3}",
    "PhotometricInterpretation": "MONOCHROME1|MONOCHROME2|PALETTE COLOR|RGB|YBR_FULL|YBR_FULL_422|YBR_PARTIAL_422|YBR_PARTIAL_420|YBR_ICT|YBR_RCT|HSV|ARGB|CMYK",
    "PixelIntensityRelationship": "LIN|LOG|DISP",
    "RescaleType": "HU|HU_MOD|OD|US|MGML|Z_EFF|ED|EDW|PCT",
    "BurnedInAnnotation": "YES|NO",
    "LossyImageCompression": "00|01",
    "VOILUTFunction": "LINEAR|LINEAR_EXACT|SIGMOID",
    "PresentationLUTShape": "IDENTITY|INVERSE",
}
_NEW_UIDS = ("StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID")
# What a structured report says, and how its parts belong together (services/structured_report.py reads these).
_REPORT = {
    "ContentSequence", "ConceptNameCodeSequence", "ConceptCodeSequence", "MeasuredValueSequence", "MeasurementUnitsCodeSequence", "ValueType",
    "RelationshipType", "ContinuityOfContent", "CompletionFlag", "VerificationFlag", "CodeValue", "CodingSchemeDesignator", "CodeMeaning",
    "TextValue", "NumericValue",
}


class UnreadableScan(ValueError):
    """The file is DICOM, but this service cannot say what of it is the picture."""


def _values(element) -> list:
    return list(element.value) if element.VM > 1 else [element.value]


def _allowed(element, report: bool) -> bool:
    """Whether one field, not a list of others, may stay: by its name and by what it says."""
    if element.keyword in _VOCABULARY:
        return all(value in (None, "") or re.fullmatch(_VOCABULARY[element.keyword], str(value)) for value in _values(element))
    if element.keyword in _NEW_UIDS or element.keyword in _BYTES or (report and element.keyword in _REPORT):
        return True
    if element.tag.group not in _PICTURE_GROUPS or element.VR not in _NUMBERS:
        return False
    return all(value is None or value == "" or float(value) is not None for value in _values(element))


def _keep(dataset: Dataset, report: bool) -> None:
    for tag in list(dataset.keys()):
        try:
            element = dataset[tag]
            if element.VR == "SQ":
                kept = not tag.is_private and (element.keyword in _REPORT if report else tag.group in _PICTURE_GROUPS)
                for item in element.value if kept else ():
                    _keep(item, report)
            else:
                kept = not tag.is_private and _allowed(element, report)
        except Exception:  # a value that does not fit its type
            kept = False
        if not kept:
            del dataset[tag]


def _cut_after_picture(dataset: Dataset, compressed: bool) -> None:
    """Bytes behind the last pixel are not part of the picture. A compressed picture does not say how long it is."""
    if "PixelData" in dataset and not compressed:
        try:
            length = get_expected_length(dataset)
        except Exception as error:
            raise UnreadableScan("The picture does not say its size or colours in a known way.") from error
        dataset.PixelData = dataset.PixelData[:length + length % 2]


def _without_names(content: Dataset) -> None:
    """A report can name people, dates and identifiers as entries of their own."""
    if "ContentSequence" in content:
        content.ContentSequence = [item for item in content.ContentSequence if item.get("ValueType") not in ("PNAME", "DATE", "TIME", "DATETIME", "UIDREF")]
        for item in content.ContentSequence:
            _without_names(item)


def apply_hipaa_safe_harbor(dataset: FileDataset, secure_user_id: str) -> FileDataset:
    """Changes the data set in place. PatientID becomes the MediConnect id, and all UIDs are new, so no other system's data points here."""
    report = is_structured_report(dataset)
    if report:
        _without_names(dataset)
    _keep(dataset, report)
    syntax = getattr(getattr(dataset, "file_meta", None), "TransferSyntaxUID", None)
    if syntax and (syntax.is_private or not syntax.is_transfer_syntax):
        raise UnreadableScan("The format of the picture is not a DICOM standard one.")
    _cut_after_picture(dataset, bool(syntax and syntax.is_compressed))

    dataset.PatientName = "ANONYMIZED^PATIENT"
    dataset.PatientID = secure_user_id
    for name in _NEW_UIDS:
        setattr(dataset, name, generate_uid())
    # The original description is free text. This one is made of the coded fields.
    dataset.StudyDescription = " ".join(str(dataset.get(name, "")) for name in ("Modality", "BodyPartExamined")).strip()[:64] or "Medical Imaging Scan"
    dataset.PatientIdentityRemoved = "YES"
    dataset.DeidentificationMethod = "MediConnect: picture and technical fields only"

    # The 128 bytes in front of the file and its header can hold anything, too.
    dataset.preamble = b"\0" * 128
    dataset.file_meta = FileMetaDataset()
    if syntax:
        dataset.file_meta.TransferSyntaxUID = syntax
    if "SOPClassUID" in dataset:
        dataset.file_meta.MediaStorageSOPClassUID = dataset.SOPClassUID
    dataset.file_meta.MediaStorageSOPInstanceUID = dataset.SOPInstanceUID
    return dataset
