"""The request limit counts per caller, also behind the proxy of Cloud Run (found 2026-12-23)."""
from main import RateLimitMiddleware

PATH = "/dicomweb/qido-rs/studies"


def status(client, forwarded):
    return client.get(PATH, headers={"x-forwarded-for": forwarded}).status_code


def test_one_caller_cannot_use_up_the_allowance_of_the_others(client, monkeypatch):
    monkeypatch.setattr(RateLimitMiddleware, "MAX_REQUESTS", 3)
    assert [status(client, "192.0.2.1") for _ in range(4)] == [401, 401, 401, 429]
    assert status(client, "192.0.2.2") == 401


def test_one_ipv6_block_is_one_caller(client, monkeypatch):
    monkeypatch.setattr(RateLimitMiddleware, "MAX_REQUESTS", 3)
    answers = [client.get(PATH, headers={"x-forwarded-for": f"2001:db8:0:1::{n}"}).status_code for n in range(1, 5)]
    assert answers == [401, 401, 401, 429]
    assert client.get(PATH, headers={"x-forwarded-for": "2001:db8:1::1"}).status_code == 401, "another block"


def test_people_behind_the_patient_service_do_not_share_one_allowance(client, monkeypatch):
    monkeypatch.setattr(RateLimitMiddleware, "MAX_REQUESTS", 3)
    monkeypatch.setattr(RateLimitMiddleware, "ADDRESS_FACTOR", 2)
    ask = lambda token: client.get(PATH, headers={"x-forwarded-for": "198.51.100.40", "authorization": f"Bearer {token}"}).status_code
    assert [ask("one") for _ in range(4)][-1] == 429
    assert ask("two") != 429
    assert [ask(f"new-{n}") for n in range(3)][-1] == 429, "new sign-ins without end from one address"
