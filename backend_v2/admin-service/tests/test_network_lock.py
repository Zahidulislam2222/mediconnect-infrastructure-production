"""No test may leave this computer (conftest, 2026-12-23). The addresses are reserved for documentation."""
import socket

import pytest


@pytest.mark.parametrize("reach", [
    lambda: socket.create_connection(("203.0.113.1", 443), timeout=1),
    lambda: socket.socket().connect(("203.0.113.1", 443)),
    lambda: socket.socket().connect_ex(("203.0.113.1", 443)),
    lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"x", ("203.0.113.1", 53)),
    lambda: socket.getaddrinfo("example.com", 443),
    lambda: socket.gethostbyname("example.com"),
    lambda: socket.create_connection(("example.com", 443), timeout=1),
], ids=["create_connection", "connect", "connect_ex", "datagram", "name lookup", "old name lookup", "by name"])
def test_an_outside_address_is_refused(reach):
    with pytest.raises(RuntimeError, match="may not connect"):
        reach()


def test_this_computer_is_allowed():
    with socket.create_server(("127.0.0.1", 0)) as server, socket.create_connection(server.getsockname(), timeout=2) as client:
        assert client.getpeername() == server.getsockname()
