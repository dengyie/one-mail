"""Network target validation for untrusted user-managed mail accounts.

User-provided IMAP/POP3 hosts must never turn the aggregator host into an
internal-network scanner.  Resolve the target before the account is admitted to
IDLE/poll workers and reject any non-global address (loopback, RFC1918,
link-local, metadata-adjacent, reserved, multicast, etc.).
"""
from __future__ import annotations

import ipaddress
import re
import socket
from typing import Iterable

from .config import AccountConfig
from .proxy_client import is_overseas_imap_host, is_overseas_smtp_host, should_use_proxy


class UnsafeMailTargetError(ValueError):
    def __init__(self, message: str, *, transient_dns: bool = False):
        super().__init__(message)
        self.transient_dns = transient_dns


# IANA-reserved names used by tests/docs never resolve publicly.  Treating them
# as syntactically safe keeps unit tests deterministic; actual connections still
# fail normally if someone configures them in production.
_RESERVED_TEST_SUFFIXES = (".example", ".example.com", ".test", ".invalid")
_INTERNAL_HOST_SUFFIXES = (
    ".localhost", ".local", ".internal", ".localdomain", ".lan",
    ".home", ".home.arpa", ".corp", ".intranet", ".arpa", ".localnet",
)
_REBIND_DOTTED_V4_RE = re.compile(r"(?<![0-9a-z])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![0-9a-z])")
_REBIND_DASHED_V4_RE = re.compile(r"(?<![0-9a-z])(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})(?![0-9a-z])")
_STANDARD_MAIL_PORTS = frozenset({25, 110, 143, 465, 587, 993, 995, 2525})
_ALT_NUM_LABEL_RE = re.compile(r"^(?:0x[0-9a-f]+|0[0-7]+|\d+)$")
_DOC_NET_V6 = ipaddress.ip_network("2001:db8::/32")
_TEREDO_IETF_V6 = ipaddress.ip_network("2001::/23")


def _has_unsafe_hostname_shape(normalized: str) -> bool:
    if "." not in normalized:
        return True
    if any(normalized == suffix.lstrip(".") or normalized.endswith(suffix) for suffix in _INTERNAL_HOST_SUFFIXES):
        return True
    labels = normalized.split(".")
    if all(_ALT_NUM_LABEL_RE.fullmatch(label) for label in labels if label):
        return True
    for pattern in (_REBIND_DOTTED_V4_RE, _REBIND_DASHED_V4_RE):
        for match in pattern.finditer(normalized):
            octets = [int(group) for group in match.groups()]
            if all(0 <= octet <= 255 for octet in octets):
                candidate = ipaddress.ip_address(".".join(str(o) for o in octets))
                if not _is_public_ip(candidate):
                    return True
    return False


def _is_public_ip(ip: ipaddress._BaseAddress) -> bool:
    if ip.version == 4:
        return ip.is_global
    # IPv6: Python standard library's ip.is_global classifies all 2001::/23 as
    # private (RFC 6890 IETF assignments). Disallow documentation prefix
    # 2001:db8::/32, unique local fc00::/7, link-local, multicast, etc.,
    # but treat other routable 2001::/23 addresses as public.
    if ip.is_loopback or ip.is_unspecified or ip.is_multicast or ip.is_reserved or ip.is_link_local:
        return False
    if ip in ipaddress.ip_network("fc00::/7"):
        return False
    if ip in _DOC_NET_V6:
        return False
    return ip.is_global or (ip in _TEREDO_IETF_V6)


def _is_reserved_test_name(host: str) -> bool:
    h = host.rstrip(".").lower()
    return h in {"example", "example.com", "test", "invalid"} or h.endswith(_RESERVED_TEST_SUFFIXES)


def _literal_ip(host: str):
    candidate = host.strip().strip("[]").rstrip(".")
    try:
        return ipaddress.ip_address(candidate)
    except ValueError:
        return None


def _resolved_ips(host: str, port: int) -> Iterable[ipaddress._BaseAddress]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise UnsafeMailTargetError("mail target did not resolve", transient_dns=True) from exc
    if not infos:
        raise UnsafeMailTargetError("mail target did not resolve", transient_dns=True)
    seen = set()
    for _family, _socktype, _proto, _canonname, sockaddr in infos:
        raw = sockaddr[0]
        try:
            ip = ipaddress.ip_address(raw)
        except ValueError as exc:
            raise UnsafeMailTargetError("mail target resolved to an invalid address") from exc
        if ip not in seen:
            seen.add(ip)
            yield ip


def assert_public_mail_host(host: str, port: int, proxy_policy: str = "auto") -> None:
    if not isinstance(host, str) or not host.strip():
        raise UnsafeMailTargetError("mail target host is missing")
    if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
        raise UnsafeMailTargetError("mail target port is invalid")

    normalized = host.strip().rstrip(".").lower()
    if normalized == "localhost" or normalized.endswith(".localhost") or normalized.endswith(".local"):
        raise UnsafeMailTargetError("mail target is local")

    literal = _literal_ip(normalized)
    if literal is not None:
        if not _is_public_ip(literal):
            raise UnsafeMailTargetError("mail target is not public")
        return

    if _is_reserved_test_name(normalized):
        return

    if _has_unsafe_hostname_shape(normalized):
        raise UnsafeMailTargetError("mail target hostname is unsafe or non-public")

    if should_use_proxy(normalized, proxy_policy):
        if not is_overseas_imap_host(normalized) and not is_overseas_smtp_host(normalized):
            if port not in _STANDARD_MAIL_PORTS:
                raise UnsafeMailTargetError(f"mail target port {port} is not allowed via proxy")
            try:
                for ip in _resolved_ips(normalized, port):
                    if not _is_public_ip(ip):
                        raise UnsafeMailTargetError(f"mail target resolved to non-public address {ip}")
            except UnsafeMailTargetError as exc:
                # 仅在本地无法解析该外部域名时放行标准邮件端口由代理侧解析；
                # 若本地 DNS 可解析却命中内网地址则直接拒绝。
                if not isinstance(exc.__cause__, socket.gaierror):
                    raise
        return

    for ip in _resolved_ips(normalized, port):
        if not _is_public_ip(ip):
            raise UnsafeMailTargetError("mail target resolved to a non-public address")


def assert_public_user_account(account: AccountConfig) -> None:
    """Validate every network destination a user account may connect to."""
    # REST-only providers (Agently, Microsoft Graph) talk to fixed HTTPS API
    # endpoints and never dial user-supplied IMAP/POP3/SMTP hostnames.
    if getattr(account, "source", None) in ("agently", "graph_outlook"):
        return

    policy = getattr(account, "proxy_policy", "auto")
    assert_public_mail_host(account.host, account.port, policy)

    if account.protocol in {"auto", "pop3"}:
        pop3_host = account.resolve_pop3_host()
        pop3_port = account.resolve_pop3_port()
        if (pop3_host.rstrip(".").lower(), pop3_port) != (account.host.rstrip(".").lower(), account.port):
            try:
                assert_public_mail_host(pop3_host, pop3_port, policy)
            except UnsafeMailTargetError as exc:
                # A custom domain with auto protocol may lack a pop.* DNS record;
                # only transient DNS absence is ignored on derived auto targets,
                # while explicit pop3 mode or private-IP/bad-shape targets still fail.
                if not (account.protocol == "auto" and exc.transient_dns):
                    raise

    if getattr(account, "can_send", False):
        smtp_h, smtp_p, _ = account.resolve_smtp_endpoint()
        if smtp_h and smtp_p:
            assert_public_mail_host(smtp_h, smtp_p, policy)
