"""
T8-91: real Cognito ID tokens must be accepted by the DICOM service (same check as the admin service).

python-jose 3.3.0 accepts only a single audience string, and the service passed it the list of app clients, so every
real token was refused with 401. These tests sign genuine RS256 tokens and verify them with the real library (only
the JWKS download is replaced), so a check that rejects every token, or accepts a wrong one, fails here.
"""
import asyncio
import time
from unittest.mock import AsyncMock, patch

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from fastapi.testclient import TestClient
from jose import jwk, jwt

import middleware.auth as auth

POOL = "us-east-1_TESTPOOL"
ISSUER = f"https://cognito-idp.us-east-1.amazonaws.com/{POOL}"
CLIENTS = {
    "COGNITO_CLIENT_ID_US_PATIENT": "test-client-patient",
    "COGNITO_CLIENT_ID_US_DOCTOR": "test-client-doctor",
    "COGNITO_CLIENT_ID_US_ADMIN": "test-client-admin",
    "COGNITO_CLIENT_ID_US_STAFF": "test-client-staff",
}
KEY_ID = "test-kid"
# Cognito claim naming which kind of token this is ("id" or "access").
USE_CLAIM = "token_use"
GROUPS_CLAIM = "cognito:groups"


def expect(condition, message):
    if not condition:
        pytest.fail(message)


def _key_pair():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption())
    public = key.public_key().public_bytes(serialization.Encoding.PEM,
                                           serialization.PublicFormat.SubjectPublicKeyInfo)
    return private, public


SIGNING, VERIFYING = _key_pair()
OTHER_SIGNING, _ = _key_pair()


@pytest.fixture(autouse=True)
def cognito(monkeypatch):
    monkeypatch.setenv("COGNITO_USER_POOL_ID_US", POOL)
    for name, value in CLIENTS.items():
        monkeypatch.setenv(name, value)
    public_jwk = {**jwk.construct(VERIFYING, "RS256").to_dict(), "kid": KEY_ID}

    async def fake_jwks(region_key, user_pool_id, aws_region):
        expect(user_pool_id == POOL and aws_region == "us-east-1", "JWKS asked for the wrong pool or region")
        return {KEY_ID: public_jwk}

    monkeypatch.setattr(auth, "_get_jwks", fake_jwks)


def signed(signing=SIGNING, changes=None, drop=()):
    claims = {"sub": "user-123", "aud": "test-client-patient", "iss": ISSUER,
              "exp": int(time.time()) + 600, "iat": int(time.time()), "email": "admin@example.test"}
    claims[USE_CLAIM] = "id"
    claims[GROUPS_CLAIM] = ["admin"]
    claims.update(changes or {})
    for name in drop:
        claims.pop(name, None)
    return jwt.encode(claims, signing, algorithm="RS256", headers={"kid": KEY_ID})


def verify(credential):
    return asyncio.run(auth.verify_cognito_token(credential, "us-east-1"))


def expect_refused(credential, status=401):
    with pytest.raises(HTTPException) as refused:
        verify(credential)
    expect(refused.value.status_code == status, f"expected {status}, got {refused.value.status_code}")


# The DICOM service serves the patient and doctor apps only (see middleware/auth.py allowed_clients).
@pytest.mark.parametrize("client_id", ["test-client-patient", "test-client-doctor"])
def test_k1_valid_id_token_from_each_configured_client_is_accepted(client_id):
    user = verify(signed(changes={"aud": client_id}))
    expect(user["id"] == "user-123", "wrong user id")


@pytest.mark.parametrize("client_id", ["test-client-admin", "test-client-staff"])
def test_k2_admin_and_staff_app_tokens_are_not_accepted_here(client_id):
    expect_refused(signed(changes={"aud": client_id}))


def test_k2_missing_audience_is_refused():
    expect_refused(signed(drop=("aud",)))


@pytest.mark.parametrize("aud", ["", "test-client-unknown", ["test-client-admin"], 7])
def test_k2_wrong_or_malformed_audience_is_refused(aud):
    expect_refused(signed(changes={"aud": aud}))


def test_k2_audience_refused_when_its_client_is_not_configured(monkeypatch):
    monkeypatch.delenv("COGNITO_CLIENT_ID_US_PATIENT")
    expect_refused(signed())


@pytest.mark.parametrize("make", [
    lambda: signed(signing=OTHER_SIGNING),
    lambda: signed(changes={"exp": int(time.time()) - 60}),
    lambda: signed(changes={"iss": "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_OTHER"}),
], ids=["other-signing-key", "expired", "other-issuer"])
def test_k3_signature_expiry_and_issuer_still_enforced(make):
    expect_refused(make())


def test_k4_access_token_is_refused():
    expect_refused(signed(changes={USE_CLAIM: "access"}))


@pytest.mark.parametrize("claim", ["exp", "iat", "sub", "iss"])
def test_k3_token_missing_a_core_claim_is_refused(claim):
    expect_refused(signed(drop=(claim,)))


def test_k1_id_token_carrying_at_hash_is_accepted():
    # Hosted-UI/OAuth ID tokens carry at_hash; no access token is available to compare it with.
    expect(verify(signed(changes={"at_hash": "test-hash"}))["id"] == "user-123", "at_hash token refused")


@patch("routers.dicomweb.write_audit_log", new_callable=AsyncMock)
@patch("routers.dicomweb._verify_study_ownership", new_callable=AsyncMock)
def test_k5_protected_route_passes_authentication_with_a_valid_token(mock_ownership, mock_audit, client):
    # Ownership lookup and audit write are stand-ins: a test must never reach live tables (review of T8-91).
    mock_ownership.return_value = {"modality": "CT", "s3Keys": [], "fhirResource": {}}
    client = TestClient(client.app, raise_server_exceptions=False)
    region = {"x-user-region": "us-east-1"}
    path = "/dicomweb/wado-rs/studies/1.2.3"
    valid = client.get(path, headers={"Authorization": f"Bearer {signed()}", **region})
    expect(valid.status_code == 200, f"a valid token got {valid.status_code}")
    expect(mock_ownership.await_args.args[0] == "user-123", "ownership was not checked for the token's user")
    refused = client.get(path, headers={"Authorization": f"Bearer {signed(changes={'aud': 'test-client-unknown'})}", **region})
    expect(refused.status_code == 401, f"an unknown audience got {refused.status_code}")


def test_t892_request_for_a_region_this_deployment_does_not_serve_is_refused_with_401(monkeypatch):
    monkeypatch.delenv("COGNITO_USER_POOL_ID_EU", raising=False)
    with pytest.raises(HTTPException) as refused:
        asyncio.run(auth.verify_cognito_token(signed(), "eu-central-1"))
    expect(refused.value.status_code == 401, f"expected 401, got {refused.value.status_code}")
