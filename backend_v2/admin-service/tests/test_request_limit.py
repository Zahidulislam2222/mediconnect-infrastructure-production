"""The request limit counts per caller, also behind the proxy of Cloud Run (found 2026-12-23)."""
from main import RateLimitMiddleware

PATH = "/api/v1/admin/analytics/overview"


def test_one_caller_cannot_use_up_the_allowance_of_the_others(client, monkeypatch):
    monkeypatch.setattr(RateLimitMiddleware, "MAX_REQUESTS", 3)

    def status(forwarded):
        return client.get(PATH, headers={"x-forwarded-for": forwarded} if forwarded else {}).status_code

    assert [status("192.0.2.1") for _ in range(4)] == [401, 401, 401, 429]
    assert status("192.0.2.2") == 401, "another caller through the same proxy"
    assert status("198.51.100.7, 192.0.2.1") == 429, "an address the caller wrote itself does not help"
    assert status("192.0.2.1, 192.0.2.3") == 401
    assert [status(None) for _ in range(4)] == [401, 401, 401, 429], "without a proxy the connection counts"
