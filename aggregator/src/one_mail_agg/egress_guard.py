"""Connect-time egress enforcement for the aggregator process.

network_guard.py validates a mail target's DNS resolution *before* the
account is admitted to the IDLE/poll workers.  Between that check and the
actual connect(2), the same hostname can resolve to a different address
(DNS rebinding / TOCTOU), and the aggregator host has no kernel-level
outbound filtering available (no CAP_NET_ADMIN / systemd / docker in the
deployment container).

This module closes that window inside the process: every outbound TCP
connect is re-validated at the moment the kernel is asked to connect,
against the exact address that would be used.  Hostname arguments are
resolved here and replaced by the validated numeric address, so no second
resolution can happen after the check.
"""
from __future__ import annotations

import errno
import ipaddress
import os
import socket
from typing import Iterable
from urllib.parse import urlparse, urlsplit

# The local SOCKS5 tunnel used for overseas IMAP hosts and the local proxy (Mihomo)
# are the only loopback destinations the aggregator may connect to.
# Precise host:port exceptions, never a whole loopback range.
# The tunnel port follows ONE_MAIL_SOCKS5_PROXY (see proxy_client.get_socks5_proxy);
# 1080 is the pxed default and stays allowed so a stale env cannot lock egress out.
_SOCKS_LOOPBACK = (ipaddress.ip_address("127.0.0.1"), 1080)
_DEFAULT_ALLOWED_LOOPBACKS: set[tuple[ipaddress._BaseAddress, int]] = {
    _SOCKS_LOOPBACK,                             # Local SOCKS5 tunnel for overseas IMAP (Google Cloud VPS)
    (ipaddress.ip_address("::1"), 1080),
    (ipaddress.ip_address("127.0.0.1"), 7897),   # Local HTTP/SOCKS proxy (Mihomo)
    (ipaddress.ip_address("::1"), 7897),
}
_EXPLICIT_ALLOWED_LOOPBACKS: set[tuple[ipaddress._BaseAddress, int]] = set()
_ALLOWED_LOOPBACKS: set[tuple[ipaddress._BaseAddress, int]] = set(_DEFAULT_ALLOWED_LOOPBACKS)


def allow_loopback_target(url: str | None) -> None:
    """Permit a configured loopback HTTP(S) target such as local attachment storage."""
    raw = str(url or "").strip()
    if not raw:
        return
    try:
        parsed = urlsplit(raw)
        host = (parsed.hostname or "").strip().lower()
        if host not in ("127.0.0.1", "::1", "localhost"):
            return
        port = parsed.port or (443 if parsed.scheme == "https" else 80 if parsed.scheme == "http" else 0)
    except ValueError:
        return
    if not port:
        return
    _EXPLICIT_ALLOWED_LOOPBACKS.add((ipaddress.ip_address("127.0.0.1"), port))
    _EXPLICIT_ALLOWED_LOOPBACKS.add((ipaddress.ip_address("::1"), port))
    _refresh_allowed_loopbacks()


def _refresh_allowed_loopbacks() -> None:
    """Populate allowed loopback destinations from environment proxy settings.

    Uses atomic reassignment to eliminate any race-window where _ALLOWED_LOOPBACKS
    could be momentarily empty during concurrent connects.
    """
    global _ALLOWED_LOOPBACKS
    new_allowed = set(_DEFAULT_ALLOWED_LOOPBACKS) | set(_EXPLICIT_ALLOWED_LOOPBACKS)
    # ONE_MAIL_SOCKS5_PROXY may relocate the overseas tunnel; allow its loopback
    # listener alongside the built-in defaults (1080/7897 are never revoked).
    socks_raw = os.environ.get("ONE_MAIL_SOCKS5_PROXY", "").strip()
    if socks_raw and socks_raw.lower() not in ("direct", "none", "off"):
        try:
            host, _, port = socks_raw.rpartition(":")
            host = host.strip().strip("[]").lower()
            if port and int(port) and host in ("127.0.0.1", "localhost", "::1", ""):
                new_allowed.add((ipaddress.ip_address("127.0.0.1"), int(port)))
                new_allowed.add((ipaddress.ip_address("::1"), int(port)))
        except (ValueError, ipaddress.AddressValueError):
            pass
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        val = os.environ.get(var, "").strip()
        if not val:
            continue
        try:
            p = urlparse(val if "://" in val else f"http://{val}")
            if p.hostname in ("127.0.0.1", "localhost", "::1") and p.port:
                new_allowed.add((ipaddress.ip_address("127.0.0.1"), p.port))
                new_allowed.add((ipaddress.ip_address("::1"), p.port))
        except Exception:
            pass
    _ALLOWED_LOOPBACKS = new_allowed


_refresh_allowed_loopbacks()

# Minimum deny set required by the ops baseline.  ``is_global`` rejects a
# superset of these; the explicit nets keep the policy auditable.
_DENY_V4 = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "224.0.0.0/4",
    "240.0.0.0/4",
]
_DENY_V6 = [
    "::/128",
    "::1/128",
    "fc00::/7",
    "fe80::/10",
    "ff00::/8",
]
_DENY_NETS = [ipaddress.ip_network(n) for n in _DENY_V4 + _DENY_V6]
_DOC_NET_V6 = ipaddress.ip_network("2001:db8::/32")
_TEREDO_IETF_V6 = ipaddress.ip_network("2001::/23")

_original_connect = socket.socket.connect
_original_connect_ex = socket.socket.connect_ex


class EgressBlockedError(OSError):
    def __init__(self, target: str):
        super().__init__(
            errno.EPERM,
            f"egress policy blocked connect to {target}",
        )


def _decode_host(host) -> str:
    if isinstance(host, bytes):
        return host.decode("idna")
    return str(host)


def _is_denied(ip: ipaddress._BaseAddress, port: int) -> bool:
    if (ip, port) in _ALLOWED_LOOPBACKS:
        return False
    for net in _DENY_NETS:
        if ip in net:
            return True
    if ip.version == 6 and ip in _TEREDO_IETF_V6 and ip not in _DOC_NET_V6:
        return False
    return not ip.is_global


def _validate_sockaddr(host: str, port: int, family: int):
    try:
        ip = ipaddress.ip_address(host.strip("[]").rstrip("."))
    except ValueError:
        return None
    if family in (socket.AF_INET, socket.AF_INET6) and _is_denied(ip, port):
        raise EgressBlockedError(f"{ip}:{port}")
    return ip


def _resolve_and_validate(host: str, port: int) -> list[tuple[int, tuple]]:
    """Resolve a hostname and return validated connect addresses.

    Raises EgressBlockedError when any resolved address is denied: a name
    that rebinding-flips between public and private answers must not get a
    successful connect for the private answer. An external hostname resolving to
    loopback is always blocked even on allowlisted local proxy ports.
    """
    normalized_host = host.strip().strip("[]").rstrip(".").lower()
    explicit_localhost = normalized_host in ("localhost", "127.0.0.1", "::1")
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not infos:
        raise EgressBlockedError(f"{host}:{port}")
    validated: list[tuple[int, tuple]] = []
    for family, _socktype, _proto, _canonname, sockaddr in infos:
        ip = _validate_sockaddr(str(sockaddr[0]), port, family)
        if ip is None:
            continue
        if ip.is_loopback and not explicit_localhost:
            raise EgressBlockedError(f"{host}:{port} -> {ip}")
        if family == socket.AF_INET6:
            validated.append((family, (str(ip), sockaddr[1], sockaddr[2], sockaddr[3])))
        else:
            validated.append((family, (str(ip), sockaddr[1])))
    if not validated:
        raise EgressBlockedError(f"{host}:{port}")
    return validated


def _prepare_connect_address(self, address):
    if (
        isinstance(address, tuple)
        and len(address) >= 2
        and getattr(self, "type", 0) & socket.SOCK_STREAM
        and getattr(self, "family", 0) in (socket.AF_INET, socket.AF_INET6)
    ):
        host = _decode_host(address[0])
        port = address[1]
        if _validate_sockaddr(host, port, self.family) is None:
            # Hostname: resolve, validate every answer, and connect to the
            # validated numeric address so no post-check re-resolution exists.
            resolved = _resolve_and_validate(host, port)
            same_family = [sa for family, sa in resolved if family == self.family]
            if not same_family:
                raise OSError(errno.EAFNOSUPPORT, f"no resolved address matches socket family {self.family}")
            return same_family[0]
    return address


def _guarded_connect(self, address):
    target = _prepare_connect_address(self, address)
    _original_connect(self, target)


def _guarded_connect_ex(self, address):
    try:
        target = _prepare_connect_address(self, address)
    except (EgressBlockedError, socket.gaierror):
        raise
    except OSError as exc:
        return exc.errno or errno.EINVAL
    return _original_connect_ex(self, target)


def install_egress_guard() -> None:
    """Patch outbound TCP connects with connect-time policy enforcement."""
    _refresh_allowed_loopbacks()
    if socket.socket.connect is _original_connect:
        socket.socket.connect = _guarded_connect
    if socket.socket.connect_ex is _original_connect_ex:
        socket.socket.connect_ex = _guarded_connect_ex


def uninstall_egress_guard() -> None:
    """Restore the stock connect.  Intended for tests only."""
    socket.socket.connect = _original_connect
    socket.socket.connect_ex = _original_connect_ex


def iter_denied_targets() -> Iterable[str]:
    """Audit helper: the documented minimum deny list."""
    for net in _DENY_NETS:
        yield str(net)
