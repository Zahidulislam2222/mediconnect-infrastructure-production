"""The test suite must not be able to reach real AWS (conftest no_live_aws, added 2026-12-12 for T8-91)."""
import boto3
import pytest


def test_no_aws_credentials_are_reachable_during_tests():
    if boto3.Session().get_credentials() is not None:
        pytest.fail("AWS credentials are reachable from tests; an unmocked call would hit live AWS")
