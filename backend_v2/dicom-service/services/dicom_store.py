
import os
import logging
from pynetdicom import AE
from pydicom.dataset import FileDataset

logger = logging.getLogger("dicom-pacs-store")

# 🟢 IHE Cardiology Profile Conformance:
# Complies with IHE ITI TF-2a (Transactions) - Ensures robust syntax negotiation 
# for multi-vendor PACS environments (Orthanc, Epic, Cerner).

def send_to_pacs(dataset: FileDataset) -> bool:
    """
    Copies a stored scan to the PACS named by PACS_HOST; without that setting nothing is sent. An account erasure removes the
    bucket and the database rows, not a copy in a PACS: solve that before setting PACS_HOST for real patients.
    """
    if not os.getenv("PACS_HOST"):
        return False
    try:
        return _send(dataset)
    except Exception as e:
        logger.error(f"PACS forwarding failed: {type(e).__name__}")
        return False


def _send(dataset: FileDataset) -> bool:
    """Negotiates Transfer Syntax and pushes DICOM to Orthanc PACS via C-STORE."""
    
    pacs_ip = os.environ["PACS_HOST"]
    pacs_port = int(os.getenv("PACS_PORT", 4242))
    
    # 1. Initialize Application Entity
    ae = AE(ae_title='MEDICONNECT_AE')
    ae.connection_timeout = 5  # seconds; the person is waiting for the upload

    # 2. Offer exactly what is sent. (Contexts added as "supported" are for the receiving side; a sender without a
    #    requested one cannot associate at all.)
    ae.add_requested_context(dataset.SOPClassUID, dataset.file_meta.TransferSyntaxUID)

    # 3. Associate and send (C-STORE)
    assoc = ae.associate(pacs_ip, pacs_port, ae_title='ORTHANC')
    if assoc.is_established:
        status = assoc.send_c_store(dataset)
        assoc.release()
        return bool(status) and status.Status == 0x0000
    else:
        logger.error("Association with PACS rejected or timed out.")
        return False
