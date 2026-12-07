"""Pure socket-keepalive and provider detection helpers for IMAP IDLE workers."""
from __future__ import annotations

import json
import logging
from typing import Any

from .config import AccountConfig
from .oauth import normalize_provider

log = logging.getLogger("one-mail-agg")


def _idle_fingerprint(acc: AccountConfig) -> tuple:
    return (
        str(acc.host or "").strip().lower(),
        int(acc.port),
        bool(acc.use_ssl),
        str(acc.username or "").strip().lower(),
    )


def _folder_key(acc: AccountConfig) -> tuple[str, ...]:
    return tuple(str(folder).strip() for folder in (acc.folders or []))


def _worker_spec(acc: AccountConfig) -> tuple:
    oauth_key = (
        json.dumps(acc.oauth, sort_keys=True, ensure_ascii=False)
        if isinstance(acc.oauth, dict)
        else acc.oauth
    )
    return (
        acc.host,
        acc.port,
        acc.use_ssl,
        acc.username,
        acc.password,
        oauth_key,
        _folder_key(acc),
        getattr(acc, "proxy_policy", "auto"),
        acc.protocol,
        acc.source,
    )


def _reconnect_backoff(consecutive_errors: int) -> int:
    return min(30, 2 ** min(max(1, consecutive_errors), 5))


def _enable_socket_keepalive(client: Any) -> None:
    """为 IMAPClient 底层 socket 开启 TCP keepalive，防云端/NAT 网关 60~120s 静默老化。"""
    import socket

    sock = getattr(getattr(client, "_imap", None), "sock", None)
    if sock is None:
        return
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        if hasattr(socket, "TCP_KEEPIDLE"):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 30)
        if hasattr(socket, "TCP_KEEPINTVL"):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 10)
        if hasattr(socket, "TCP_KEEPCNT"):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 3)
        if hasattr(socket, "TCP_KEEPALIVE"):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPALIVE, 30)
    except Exception as e:
        log.debug("Failed to set SO_KEEPALIVE on client socket: %s", e)


def _is_netease(acc: AccountConfig) -> bool:
    host = str(acc.host or "").strip().lower()
    source = str(acc.source or "").strip().lower()
    return source == "imap_163" or host in ("imap.163.com", "imap.126.com", "imap.yeah.net")


def _is_netease_rate_limit(err: Exception) -> bool:
    text = str(err).lower()
    return any(kw in text for kw in (
        "登录太频繁", "too frequent", "frequency", "rate limit",
        "quota exceeded", "流量使用已超过上限", "exceeded limit",
    ))


def _is_qq_mail(acc: AccountConfig) -> bool:
    host = str(acc.host or "").strip().lower()
    source = str(acc.source or "").strip().lower()
    return source == "imap_qq" or host in ("imap.qq.com", "imap.foxmail.com")


def _is_msa_like(acc: AccountConfig) -> bool:
    if acc.oauth is None:
        return False
    host = (acc.host or "").strip().lower()
    outlook_hosts = {
        "outlook.office365.com", "outlook.office.com", "imap-mail.outlook.com",
        "outlook.nohav.net",
    }
    if host in outlook_hosts:
        return True
    try:
        provider = normalize_provider(acc.oauth.get("provider") if isinstance(acc.oauth, dict) else None)
    except AttributeError:
        return False
    return provider == "msa"
