"""
Readable patient and doctor fields for administrators.

Same stored format as backend_v2/shared/kms-crypto.ts: "phi:aes1:<keyId>:<base64(iv | ciphertext | tag)>", AES-256-GCM
under the region's data key in Parameter Store, with the region label as additional data. This service only reads.
A value that cannot be read becomes None, never ciphertext; the page then shows it as protected.
"""
import base64
import hashlib
import logging
import os
import time
from typing import Any, Dict, Optional, Tuple

import boto3
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

logger = logging.getLogger("admin-phi")

_PHI = "phi:"
_AES = "phi:aes1:"
_KEY_BYTES, _IV_BYTES, _TAG_BYTES = 32, 12, 16
# After a failed key read, wait before asking again, so a page of rows is not a burst of refused calls.
_RETRY_SECONDS = 60
_keys: Dict[str, Tuple[bytes, str]] = {}
_failed_at: Dict[str, float] = {}

# Never needed by an administrator: sign-in secrets, device tokens and the FHIR copy that repeats the encrypted fields.
_WITHHELD = ("googleRefreshToken", "fcmToken", "resource", "erasureOwner", "identitySelfieKey")


def _label(region: str) -> str:
    return "EU" if region.upper() in ("EU", "EU-CENTRAL-1") else "US"


def _data_key(label: str) -> Optional[Tuple[bytes, str]]:
    if label in _keys:
        return _keys[label]
    if time.monotonic() - _failed_at.get(label, float("-inf")) < _RETRY_SECONDS:
        return None
    try:
        client = boto3.client("ssm", region_name="eu-central-1" if label == "EU" else "us-east-1")
        value = client.get_parameter(Name=os.environ["PHI_DATA_KEY_PARAMETER"], WithDecryption=True)["Parameter"]["Value"]
        key = base64.b64decode(value, validate=True)
        if len(key) != _KEY_BYTES:
            raise ValueError("unexpected key length")
    except Exception as error:  # the page still works without readable names
        _failed_at[label] = time.monotonic()
        logger.error("PHI data key unavailable for %s: %s", label, type(error).__name__)
        return None
    _keys[label] = (key, hashlib.sha256(key).hexdigest()[:16])
    return _keys[label]


def _read(value: str, region: str) -> Optional[str]:
    label = _label(region)
    found = _data_key(label) if value.startswith(_AES) else None
    if not found:
        return None
    key, expected_id = found
    try:
        key_id, encoded = value[len(_AES):].split(":")
        packed = base64.b64decode(encoded, validate=True)
        if key_id != expected_id or len(packed) < _IV_BYTES + _TAG_BYTES:
            return None
        return AESGCM(key).decrypt(packed[:_IV_BYTES], packed[_IV_BYTES:], label.encode()).decode("utf-8")
    except Exception as error:
        logger.error("PHI field unreadable for %s: %s", label, type(error).__name__)
        return None


def readable(item: Dict[str, Any], region: str) -> Dict[str, Any]:
    """The row with encrypted fields decrypted (None when unreadable) and secrets left out."""
    def clear(value: Any) -> Any:
        if isinstance(value, str):
            return _read(value, region) if value.startswith(_PHI) else value
        if isinstance(value, dict):
            return {name: clear(inner) for name, inner in value.items() if name not in _WITHHELD}
        return [clear(inner) for inner in value] if isinstance(value, list) else value

    return clear(item)
