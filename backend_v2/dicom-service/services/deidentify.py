"""
Removes the person from a scan before it is stored.

Everything that is not on the short list below is dropped, so that an unknown, private or misused field cannot carry a name:
what stays is the picture, the numbers a viewer needs to show it, and a few coded terms. A structured report keeps its text,
because the text is the report; names, dates and identifiers around it go, but a name written inside a sentence stays.
Not covered: text burned into the picture itself.
"""
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.uid import generate_uid

from services.structured_report import is_structured_report

# Value types that hold numbers or picture data, never words.
_NUMBERS = {"US", "SS", "UL", "SL", "FL", "FD", "DS", "IS", "AT", "OB", "OW", "OF", "OD", "OL", "OB or OW", "US or SS", "US or OW", "US or SS or OW"}
# Acquisition, position, picture, nuclear medicine, frames, pixels.
_PICTURE_GROUPS = {0x0018, 0x0020, 0x0028, 0x0054, 0x5200, 0x7FE0}
# Fields with a fixed vocabulary, or replaced below.
_CODED = {
    "SpecificCharacterSet", "ImageType", "SOPClassUID", "Modality", "ConversionType", "BodyPartExamined", "PatientPosition", "ViewPosition",
    "Laterality", "ImageLaterality", "PatientOrientation", "PhotometricInterpretation", "PixelIntensityRelationship", "RescaleType",
    "BurnedInAnnotation", "LossyImageCompression", "VOILUTFunction", "PresentationLUTShape",
}
_NEW_UIDS = ("StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID")
# What a structured report says, and how its parts belong together (services/structured_report.py reads these).
_REPORT = {
    "ContentSequence", "ConceptNameCodeSequence", "ConceptCodeSequence", "MeasuredValueSequence", "MeasurementUnitsCodeSequence", "ValueType",
    "RelationshipType", "ContinuityOfContent", "CompletionFlag", "VerificationFlag", "CodeValue", "CodingSchemeDesignator", "CodeMeaning",
    "TextValue", "NumericValue",
}


def _keep(dataset: Dataset, report: bool) -> None:
    for tag in list(dataset.keys()):
        try:
            element = dataset[tag]
            if element.VR == "SQ":
                kept = not tag.is_private and (element.keyword in _REPORT if report else tag.group in _PICTURE_GROUPS)
                for item in element.value if kept else ():
                    _keep(item, report)
            else:
                kept = not tag.is_private and (element.keyword in _CODED or element.keyword in _NEW_UIDS or (report and element.keyword in _REPORT)
                                               or (tag.group in _PICTURE_GROUPS and element.VR in _NUMBERS))
        except Exception:  # a value that does not fit its type
            kept = False
        if not kept:
            del dataset[tag]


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

    dataset.PatientName = "ANONYMIZED^PATIENT"
    dataset.PatientID = secure_user_id
    for name in _NEW_UIDS:
        setattr(dataset, name, generate_uid())
    # The original description is free text. This one is made of the coded fields.
    dataset.StudyDescription = " ".join(str(dataset.get(name, "")) for name in ("Modality", "BodyPartExamined")).strip()[:64] or "Medical Imaging Scan"
    dataset.PatientIdentityRemoved = "YES"
    dataset.DeidentificationMethod = "MediConnect: picture and technical fields only"

    # The 128 bytes in front of the file and its header can hold anything, too.
    syntax = getattr(getattr(dataset, "file_meta", None), "TransferSyntaxUID", None)
    dataset.preamble = b"\0" * 128
    dataset.file_meta = FileMetaDataset()
    if syntax:
        dataset.file_meta.TransferSyntaxUID = syntax
    if "SOPClassUID" in dataset:
        dataset.file_meta.MediaStorageSOPClassUID = dataset.SOPClassUID
    dataset.file_meta.MediaStorageSOPInstanceUID = dataset.SOPInstanceUID
    return dataset
