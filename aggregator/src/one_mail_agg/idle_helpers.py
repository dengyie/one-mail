"""Pure socket-keepalive and provider detection helpers for IMAP IDLE workers."""
from __future__ import annotations

import json
import logging
from typing import Any

from .config import AccountConfig
from .oauth import normalize_provider
from .token_store import _resolve_superseded_rt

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


def _oauth_spec_key(oauth: Any):
    if not isinstance(oauth, dict):
        return oauth
    # Rotate-on-use refresh_token is tracked separately so routine rotations update
    # in place without tearing down healthy IDLE connections.
    sanitized = {k: v for k, v in oauth.items() if k != "refresh_token"}
    return json.dumps(sanitized, sort_keys=True, ensure_ascii=False)


def _account_rt(acc: AccountConfig) -> str:
    return str(acc.oauth.get("refresh_token") or "").strip() if isinstance(acc.oauth, dict) else ""


def _is_external_rt_change(acc: AccountConfig, live_rt: str | None) -> bool:
    new_rt = _account_rt(acc)
    if not new_rt or new_rt == (live_rt or ""):
        return False
    if not live_rt:
        return True
    return _resolve_superseded_rt(acc.id, live_rt) != new_rt


def _effective_sync_warning(warning: str | None, checked_folders, configured_folders, prev_error: str | None) -> str | None:
    if warning is not None:
        return warning
    if checked_folders is not None and configured_folders:
        if not (set(checked_folders) >= set(configured_folders)):
            if isinstance(prev_error, str) and prev_error.startswith("folder sync failed this round:"):
                return prev_error
    return None


def _join_stale_workers(to_join: list) -> set[str]:
    still_alive: set[str] = set()
    for aid, stale in to_join:
        join_fn = getattr(stale, "join", None)
        if callable(join_fn):
            join_fn(timeout=1.0)
        if stale.is_alive():
            still_alive.add(aid)
    return still_alive


def _stale_worker_reason(aid: str, worker: Any, current_ids: set[str], now: float) -> str | None:
    last_prog = getattr(worker, "last_progress_at", None)
    idle_sec = float(getattr(worker, "idle_refresh_seconds", 30))
    stalled = last_prog is not None and (now - last_prog) > max(600.0, 3.0 * idle_sec)
    if aid not in current_ids:
        return "removed from config"
    if stalled:
        return "stalled without progress"
    if worker.is_stopped():
        return "already stopped"
    if not worker.is_alive():
        return "thread not alive"
    return None


def _pop_worker_registries(aid: str, *maps: dict) -> None:
    for m in maps:
        m.pop(aid, None)


def _worker_spec(acc: AccountConfig) -> tuple:
    oauth_key = _oauth_spec_key(acc.oauth)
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
