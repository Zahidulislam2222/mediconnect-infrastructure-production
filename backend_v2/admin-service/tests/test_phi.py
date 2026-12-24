"""Readable names for administrators. The two values below were written by backend_v2/shared/kms-crypto.ts with a test key."""
import base64
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from utils import phi

WRITTEN_BY_NODE = {
    "us-east-1": "phi:aes1:4bb06f8e4e3a7715:DS6VSt0WvNLMme58WJ5ZMOam5bdb+25SzY/2zp29qzWmLoq89P4JpD9WZcY=",
    "eu-central-1": "phi:aes1:4bb06f8e4e3a7715:3zdiOUES8fuRxZK9XXfW1hJ0bw/Zt9UeDKNUXzgcO58IoDT/0GTLBKg+oyI=",
}
NAME = "Ren\u00e9e Synthetic"


@pytest.fixture
def data_key(monkeypatch):
    """Parameter Store answering with the test key; returns the fake client."""
    monkeypatch.setenv("PHI_DATA_KEY_PARAMETER", "/test/key")
    monkeypatch.setattr(phi, "_keys", {})
    monkeypatch.setattr(phi, "_failed_at", {})
    client = MagicMock()
    client.get_parameter.return_value = {"Parameter": {"Value": base64.b64encode(bytes([7]) * 32).decode()}}
    monkeypatch.setattr(phi.boto3, "client", lambda *_args, **_kwargs: client)
    return client


@pytest.mark.parametrize("region", list(WRITTEN_BY_NODE))
def test_reads_what_the_node_services_write(region, data_key):
    row = {"doctorId": "d1", "name": WRITTEN_BY_NODE[region], "email": "plain@example.invalid", "count": 3}
    assert phi.readable(row, region) == {"doctorId": "d1", "name": NAME, "email": "plain@example.invalid", "count": 3}
    phi.readable(row, region)
    assert data_key.get_parameter.call_count == 1, "the key is read once"


def test_names_inside_objects_and_lists_are_readable_and_secrets_inside_them_left_out(data_key):
    secret = WRITTEN_BY_NODE["us-east-1"]
    row = {"contact": {"name": secret, "fcmToken": "t", "level": 2}, "people": [{"display": secret}, secret, None], "tags": []}
    assert phi.readable(row, "us-east-1") == {"contact": {"name": NAME, "level": 2}, "people": [{"display": NAME}, NAME, None], "tags": []}


def test_never_returns_ciphertext(data_key):
    us = WRITTEN_BY_NODE["us-east-1"]
    for value in (us[:-6] + "AAAA==", "phi:kms:AAAA", "phi:aes1:broken", us.replace("aes1:", "aes1:0", 1)):
        assert phi.readable({"name": value}, "us-east-1") == {"name": None}
    assert phi.readable({"name": us}, "eu-central-1") == {"name": None}, "a value belongs to its own region"


def test_key_failure_is_asked_once_and_hides_the_value(data_key):
    data_key.get_parameter.side_effect = RuntimeError("test: access denied")
    rows = [phi.readable({"name": WRITTEN_BY_NODE["us-east-1"]}, "us-east-1") for _ in range(5)]
    assert rows == [{"name": None}] * 5
    assert data_key.get_parameter.call_count == 1


@patch("routers.users.write_audit_log", new_callable=AsyncMock)
@patch("routers.users.get_table")
def test_lists_and_details_are_readable_and_hold_no_secrets(mock_get_table, _audit, data_key, client, mock_require_admin):
    row = {"doctorId": "d1", "patientId": "p1", "name": WRITTEN_BY_NODE["us-east-1"], "googleRefreshToken": "phi:aes1:x:y",
           "fcmToken": "device", "resource": {"name": [{"text": WRITTEN_BY_NODE["us-east-1"]}]}}
    mock_get_table.return_value.scan.return_value = {"Items": [row]}
    mock_get_table.return_value.get_item.return_value = {"Item": row}
    expected = {"doctorId": "d1", "patientId": "p1", "name": NAME}
    base = "/api/v1/admin/users"
    assert client.get(f"{base}/doctors").json()["doctors"] == [expected]
    assert client.get(f"{base}/patients").json()["patients"] == [expected]
    assert client.get(f"{base}/doctors/d1").json() == expected
    assert client.get(f"{base}/patients/p1").json() == expected
