"""
Shared pytest fixtures for admin-service tests.

Provides mock AWS clients, authenticated admin users, and DynamoDB table
stubs so that no real AWS calls are made during testing.
"""
import socket as _socket
from itertools import count

import pytest
from unittest.mock import AsyncMock, MagicMock, patch

_LOCAL = {"localhost", "127.0.0.1", "::1", "", None}


def _local_only(real, host_of):
    def checked(*args, **kwargs):
        host = host_of(args)
        if (host.decode() if isinstance(host, bytes) else host) not in _LOCAL:
            raise RuntimeError(f"Tests may not connect to {host}")
        return real(*args, **kwargs)
    return checked


# No test may leave this computer, whatever it forgot to replace (2026-12-23). The Node suites have scripts/fixtures/no-cloud.mjs.
for _name in ("getaddrinfo", "gethostbyname", "gethostbyname_ex"):
    setattr(_socket, _name, _local_only(getattr(_socket, _name), lambda args: args[0]))
for _name in ("connect", "connect_ex", "sendto"):  # the address is the last argument
    setattr(_socket.socket, _name, _local_only(getattr(_socket.socket, _name), lambda args: args[-1][0] if isinstance(args[-1], tuple) else None))

# Mock boto3 before importing app to prevent real AWS connections at module load
with patch("boto3.resource") as mock_resource, \
     patch("boto3.client") as mock_client:
    from main import app

from fastapi.testclient import TestClient

_client_numbers = count()


@pytest.fixture(autouse=True)
def no_live_aws(monkeypatch, tmp_path):
    """Tests must never reach real AWS: remove every credential source, so an unmocked call fails loudly.

    Added 2026-12-12 after a new test sent live DynamoDB/SQS requests through the machine's default profile (T8-91).
    """
    for name in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
                 "AWS_SESSION_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
                 "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "no-credentials"))
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "no-config"))
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    # Older botocore credential sources: AWS_CREDENTIAL_FILE and boto2 config files (~/.boto, /etc/boto.cfg).
    monkeypatch.delenv("AWS_CREDENTIAL_FILE", raising=False)
    monkeypatch.setenv("BOTO_CONFIG", str(tmp_path / "no-boto"))


@pytest.fixture
def client():
    """FastAPI test client. Each test calls from its own address: the service limits the requests per address and 15 minutes."""
    return TestClient(app, client=(f"test-client-{next(_client_numbers)}", 50000))


@pytest.fixture
def mock_admin_user():
    """Mock authenticated admin user."""
    return {
        "id": "admin-test-123",
        "sub": "admin-test-123",
        "email": "admin@mediconnect.test",
        "fhir_id": "admin-test-123",
        "region": "us-east-1",
        "is_doctor": False,
        "is_patient": False,
        "groups": ["admin"],
    }


@pytest.fixture
def mock_require_admin(mock_admin_user):
    """Override require_admin dependency to bypass Cognito JWT verification."""
    from middleware.auth import require_admin
    app.dependency_overrides[require_admin] = lambda: mock_admin_user
    yield mock_admin_user
    app.dependency_overrides.clear()


@pytest.fixture
def mock_dynamo_table():
    """Mock DynamoDB table for testing."""
    mock_table = MagicMock()
    mock_table.scan = MagicMock(return_value={"Items": [], "Count": 0})
    mock_table.get_item = MagicMock(return_value={})
    mock_table.put_item = MagicMock(return_value={})
    mock_table.update_item = MagicMock(return_value={})
    return mock_table
