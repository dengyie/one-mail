"""agent.qq.com (Agently / QQ Agent Mail) REST sync source.

agent.qq.com is an Agent-native mailbox: pure REST + OAuth device flow
refresh_token, no IMAP/POP3/SMTP endpoints. The wire contract (base URL,
endpoints, {ok,data,error} envelope) was reverse-engineered from
agently-cli v1.0.18 (2026-11-24) and mirrors graph_source.py's sync
invariants: seen-anchor pagination, commit-seen-after-upload boundary,
and redemption_lock-protected token redemption.

Wire contract summary:
- base https://api.agent.qq.com, Bearer access_token (1h TTL)
- GET  /v1/aliases/{alias_id}/messages            list (dir/cursor/limit)
- GET  /v1/aliases/{alias_id}/messages/{id}      full body (body/body_format)
- POST /v1/aliases/{alias_id}/messages/send      send (to/cc/bcc/body/body_format)
- token: POST https://auth.agent.qq.com/oauth/token  {grant_type: refresh_token, ...}
- envelope: {"ok": bool, "data": ..., "error": {type, code, message, request_id}}
"""
import base64
import logging
import time
from datetime import datetime
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from typing import NamedTuple

import requests

from .config import AccountConfig, Config
from .state import SyncState
from .token_cache import AGENTLY_AT_CACHE
from .token_store import make_rotated_callback, redemption_lock, refresh_rt_from_config
from .normalize import normalize_message
from .uploader import upload_emails
from .imap_base import BATCH_BYTES, BATCH_SIZE, MAX_SINGLE_BYTES

log = logging.getLogger("one-mail-agg")

from .agently_protocol import (
    AGENTLY_API_BASE,
    AGENTLY_TOKEN_URL,
    AGENTLY_UID_PREFIX,
    AgentlyAuthError,
    AgentlyError,
    AgentlyMessageMeta,
    _AGENTLY_DIRECT_PROXIES,
    _AGENTLY_PAGE_LIMIT,
    _BODY_FORMAT_HTML,
    _BODY_FORMAT_MARKDOWN,
    _BODY_FORMAT_PLAIN,
    _DIR_FOLDER_MAP,
    _FOLDER_DIR_MAP,
    _MAX_AGENTLY_MESSAGE_SCAN,
    _build_mime_from_api,
    _dir_to_folder,
    _envelope,
    _folder_to_dir,
    _parse_iso_ms,
    _send_headers,
    agently_source_key,
    agently_uid_key,
)
from .seen_pagination import apply_first_sync_or_batch_limit


def agently_access_token(oauth: dict, on_rotated=None) -> str:
    """Exchange the device-flow refresh_token for an access token once.

    Single-use refresh tokens must NEVER be blindly retried after an ambiguous
    network timeout on POST: if the first POST committed rotation on the server
    and only the response timed out, a second POST burns the account's RT.
    """
    payload = {
        "grant_type": "refresh_token",
        "refresh_token": oauth["refresh_token"],
    }
    if oauth.get("client_id"):
        payload["client_id"] = oauth["client_id"]

    r = requests.post(
        AGENTLY_TOKEN_URL,
        data=payload,
        timeout=30,
        proxies=_AGENTLY_DIRECT_PROXIES,
    )
    if r.status_code in (400, 401, 403):
        raise AgentlyAuthError(
            "agently refresh_token rejected (HTTP "
            f"{r.status_code}); RT 已过期或被其他客户端轮换作废——重新执行 "
            "`agently-cli auth login` 并将新 refresh_token 更新到该账号配置后即可恢复（无需其他操作）")
    r.raise_for_status()
    data = r.json()
    new_rt = data.get("refresh_token")
    if new_rt and new_rt != oauth.get("refresh_token"):
        oauth["refresh_token"] = new_rt
        if on_rotated:
            on_rotated(new_rt)
    access = data.get("access_token")
    if not access:
        raise AgentlyError("agently token response has no access_token")
    return access


_AGENTLY_AT_TTL_SECONDS = 1800.0


def agently_access_token_locked(account: AccountConfig, config: Config | None) -> str:
    """锁内兑换并短期缓存 Agently access token（redemption_lock 见 token_store 模块注释）。

    access_token 有效期 1h，进程内缓存 30 分钟；并发/多路径先查内存，过期或 401
    再持锁回读最新 RT 兑换，大幅降低向 Worker 回写轮换 RT 的 D1 rows_written。
    """
    with redemption_lock(account.id):
        refresh_rt_from_config(config, account)
        oauth = account.oauth or {}
        old_rt = str(oauth.get("refresh_token") or "")
        cache_key = ("agently", account.id, old_rt)
        cached = AGENTLY_AT_CACHE.get(cache_key)
        if cached is not None:
            return cached
        token = agently_access_token(
            oauth,
            make_rotated_callback(
                config if (config is not None and (config.config_path or account.user_managed)) else None,
                account,
            ),
        )
        new_rt = str(oauth.get("refresh_token") or old_rt)
        if new_rt != old_rt:
            AGENTLY_AT_CACHE.invalidate(cache_key)
        AGENTLY_AT_CACHE.put(("agently", account.id, new_rt), token, _AGENTLY_AT_TTL_SECONDS)
        return token


def _is_agently_unauthorized(error: Exception) -> bool:
    if isinstance(error, AgentlyAuthError):
        return True
    if isinstance(error, AgentlyError):
        return getattr(error, "status_code", None) == 401
    if isinstance(error, requests.HTTPError):
        return error.response is not None and error.response.status_code == 401
    return False


def _call_with_agently_token(account: AccountConfig, config: Config | None, fn):
    access_token = agently_access_token_locked(account, config)
    try:
        return fn(access_token)
    except Exception as error:
        if not _is_agently_unauthorized(error):
            raise
        AGENTLY_AT_CACHE.invalidate_prefix(("agently", account.id))
        refreshed = agently_access_token_locked(account, config)
        return fn(refreshed)


def _api_get(access_token: str, path: str, params: dict | None = None) -> dict:
    r = requests.get(
        f"{AGENTLY_API_BASE}{path}",
        headers={"Authorization": f"Bearer {access_token}"},
        params=params,
        timeout=30,
        proxies=_AGENTLY_DIRECT_PROXIES,
    )
    return _envelope(r)


def _resolve_alias_id(access_token: str, account: AccountConfig) -> str:
    """Resolve the primary alias once per sync.

    +me data.aliases[].alias_id; prefer the is_primary row, fall back to the
    first alias. The account username should match one of the aliases; it is
    display/authorization metadata, not the wire identifier.
    """
    data = _api_get(access_token, "/v1/me")
    aliases = data.get("aliases")
    if not isinstance(aliases, list) or not aliases:
        raise AgentlyError(f"agently account {account.id} has no aliases")
    primary = next((row for row in aliases if row.get("is_primary")), None)
    chosen = primary or aliases[0]
    alias_id = str(chosen.get("alias_id") or "").strip()
    if not alias_id:
        raise AgentlyError(f"agently account {account.id} alias has no alias_id")
    return alias_id


def _collect_pending_message_ids(
    access_token: str,
    account: AccountConfig,
    folder: str,
    state: SyncState,
    alias_id: str,
) -> list[dict]:
    """Collect the contiguous unseen prefix, newest -> oldest (graph invariant).

    Pagination stops at the first seen message_id (the historical anchor).
    first_sync trims to initial_sync_limit and pre-seeds older ids as seen.
    """
    seen = state.get_pop3_seen(account.id, folder)
    first_sync = not seen
    pending: list[dict] = []
    cursor: str | None = None
    scanned = 0
    hit_seen_anchor = False
    visited_cursors: set[str] = set()

    while True:
        if cursor is not None:
            if cursor in visited_cursors:
                raise AgentlyError("agently pagination loop detected (repeated cursor)")
            visited_cursors.add(cursor)
        params: dict = {"dir": _folder_to_dir(folder), "limit": _AGENTLY_PAGE_LIMIT}
        if cursor:
            params["cursor"] = cursor
        data = _api_get(access_token, f"/v1/aliases/{alias_id}/messages", params=params)
        rows = data.get("data")
        if not isinstance(rows, list):
            raise AgentlyError("agently message listing returned invalid data.data payload")

        for row in rows:
            if not isinstance(row, dict):
                continue
            mid = str(row.get("message_id") or "").strip()
            if not mid:
                continue
            scanned += 1
            if agently_uid_key(account, folder, mid) in seen:
                hit_seen_anchor = True
                break
            row["_mid"] = mid
            pending.append(row)

        if hit_seen_anchor or first_sync:
            break

        pagination = data.get("pagination") or {}
        next_cursor = pagination.get("next_cursor")
        if not next_cursor or not pagination.get("has_more"):
            break
        if scanned >= _MAX_AGENTLY_MESSAGE_SCAN:
            raise RuntimeError(
                f"agently backlog exceeded scan cap {_MAX_AGENTLY_MESSAGE_SCAN} before seen anchor")
        cursor = str(next_cursor)

    return apply_first_sync_or_batch_limit(
        pending,
        first_sync=first_sync,
        account=account,
        folder=folder,
        state=state,
        key_fn=lambda row: agently_uid_key(account, folder, row["_mid"]),
        provider_label="agently",
    )


def fetch_agently_messages(
    access_token: str,
    account: AccountConfig,
    folder: str,
    state: SyncState,
    alias_id: str,
) -> tuple[list[tuple[AgentlyMessageMeta, bytes]], list[str]]:
    """Fetch one safe batch: stop at the first detail-fetch hole (retryable)."""
    pending_rows = _collect_pending_message_ids(access_token, account, folder, state, alias_id)
    if not pending_rows:
        return [], []

    fetched: list[tuple[AgentlyMessageMeta, bytes]] = []
    oversize_ids: list[str] = []
    total_bytes = 0
    for row in pending_rows:
        mid = row["_mid"]
        try:
            detail = _api_get(access_token, f"/v1/aliases/{alias_id}/messages/{mid}")
        except AgentlyError as e:
            # Same retryable-hole rule as graph MIME GET: stop so seen can never
            # advance past a failed message.
            log.warning("agently fetch detail failed account=%s msg_id=%s: %s; stopping batch",
                        account.id, mid, e)
            break

        raw_bytes = _build_mime_from_api(account, folder, detail, mid)
        if len(raw_bytes) > MAX_SINGLE_BYTES:
            log.warning(
                "agently skip oversize message account=%s msg_id=%s bytes=%d > limit=%d",
                account.id, mid, len(raw_bytes), MAX_SINGLE_BYTES)
            oversize_ids.append(agently_uid_key(account, folder, mid))
            continue

        total_bytes += len(raw_bytes)
        if total_bytes > BATCH_BYTES and fetched:
            break

        dir_name = str((detail.get("dir") or {}).get("dir_name") or _folder_to_dir(folder))
        fetched.append((AgentlyMessageMeta(
            id=mid,
            received_at_ms=_parse_iso_ms(detail.get("created_at")),
            subject=detail.get("subject"),
            rfc_message_id=detail.get("rfc_message_id"),
            dir_name=dir_name,
        ), raw_bytes))

    return fetched, oversize_ids


def _sync_agently_once(
    access_token: str, account: AccountConfig, config: Config, state: SyncState,
) -> dict:
    alias_id = _resolve_alias_id(access_token, account)
    folders = account.folders or ["INBOX"]

    total_synced = 0
    total_dropped = 0
    for folder in folders:
        fetched, oversize = fetch_agently_messages(access_token, account, folder, state, alias_id)

        # fetched + oversize form one contiguous processed prefix (detail-fetch
        # stops at the first hole). Commit seen only after the upload boundary
        # succeeded, exactly like sync_graph.
        total_dropped += len(oversize)
        processed_ids = list(oversize)
        if not fetched:
            if processed_ids:
                state.add_pop3_seen_many(account.id, folder, processed_ids)
            continue

        batch = []
        for meta, raw_bytes in fetched:
            legacy_key = agently_uid_key(account, folder, meta.id)
            try:
                norm = normalize_message(
                    raw_bytes, account, folder,
                    uidvalidity=0, uid=0,
                    internal_date_ms=meta.received_at_ms,
                    imap_uid_override=legacy_key,
                    provider="agently",
                    provider_message_id=meta.id,
                    source_folder_id=meta.dir_name,
                    source_key_override=agently_source_key(account, meta.id),
                )
                batch.append(norm)
                processed_ids.append(legacy_key)
            except Exception as e:
                # Deterministic parse failure = permanent drop; keep the seen
                # boundary contiguous so nothing strands behind it.
                total_dropped += 1
                processed_ids.append(legacy_key)
                log.warning("skip agently message id=%s account=%s: %r", meta.id, account.id, e)

        if batch:
            result = upload_emails(config, batch)
            total_synced += result.get("inserted", len(batch))
        if processed_ids:
            state.add_pop3_seen_many(account.id, folder, processed_ids)

    return {"synced": total_synced, "dropped": total_dropped, "protocol": "agently"}


def sync_agently(account: AccountConfig, config: Config, state: SyncState,
                 config_path: str | None = None) -> dict:
    if not account.oauth or not account.oauth.get("refresh_token"):
        raise ValueError(f"agently account {account.id} requires oauth.refresh_token (device flow)")
    return _call_with_agently_token(
        account, config, lambda tok: _sync_agently_once(tok, account, config, state),
    )


# --- Outbound (REST send) ---------------------------------------------------


def send_agently(account: AccountConfig, payload: dict, config) -> str | None:
    """Send via POST /v1/aliases/{alias_id}/messages/send.

    Error classification mirrors send_graph: 401/403 → OutboundUnsupported,
    408/429/5xx & lost requests → OutboundOutcomeUnknown, other 4xx →
    OutboundSendError. Returns the provider message id when the API echoes one.
    """
    from .smtp_sender import (
        OutboundIdentityError,
        OutboundOutcomeUnknown,
        OutboundSendError,
        OutboundUnsupported,
    )

    # Defense-in-depth: Worker and execute_outbound reject these jobs already,
    # but this adapter sends only body text/HTML and would otherwise drop files.
    if payload.get("attachments") or payload.get("_attachment_blobs"):
        raise OutboundUnsupported(
            f"agently account {account.id} does not support outbound attachments")
    if not account.oauth or not account.oauth.get("refresh_token"):
        raise OutboundIdentityError(f"agently account {account.id} has no OAuth config")
    if not payload.get("to_addr"):
        raise OutboundIdentityError(f"agently account {account.id} send has no recipient")

    is_html = bool(payload.get("is_html") or payload.get("body_html"))
    content = payload.get("body_html") if is_html else (payload.get("body_text") or "")
    body: dict = {
        "to": [{"email": str(payload.get("to_addr") or "")}],
        "subject": str(payload.get("subject") or ""),
        "body": content or "",
        "body_format": _BODY_FORMAT_HTML if is_html else _BODY_FORMAT_PLAIN,
        "skip_confirmation": True,
    }
    cc = payload.get("cc_addr") or payload.get("cc")
    if isinstance(cc, list) and cc:
        body["cc"] = [{"email": str(addr)} for addr in cc]

    def _do_send(access_token: str) -> dict:
        alias_id = _resolve_alias_id(access_token, account)
        return _envelope(requests.post(
            f"{AGENTLY_API_BASE}/v1/aliases/{alias_id}/messages/send",
            headers=_send_headers(access_token),
            json=body,
            timeout=30,
            proxies=_AGENTLY_DIRECT_PROXIES,
        ))

    try:
        data = _call_with_agently_token(account, config, _do_send)
    except AgentlyAuthError as error:
        raise OutboundUnsupported(f"agently send unauthorized: {error}") from error
    except AgentlyError as error:
        status = getattr(error, "status_code", None)
        if status in (401, 403):
            raise OutboundUnsupported(f"agently send forbidden (HTTP {status}): {error}") from error
        if status in (408, 429) or (isinstance(status, int) and status >= 500):
            raise OutboundOutcomeUnknown(
                f"agently send transient error HTTP {status}: {error}") from error
        raise OutboundSendError(f"agently send rejected for {account.id}: {error}") from error
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else 0
        if status in (401, 403):
            raise OutboundUnsupported(f"agently send forbidden (HTTP {status})") from error
        if status == 408 or status == 429 or status >= 500:
            raise OutboundOutcomeUnknown(
                f"agently send transient error HTTP {status}") from error
        raise OutboundSendError(f"agently send rejected HTTP {status}") from error
    except (requests.Timeout, requests.ConnectionError) as error:
        raise OutboundOutcomeUnknown(
            f"agently send request lost for {account.id}: {error}") from error
    except requests.RequestException as error:
        raise OutboundOutcomeUnknown(
            f"agently send outcome is unknown for {account.id}: {error}") from error

    return str(data.get("message_id")) if data.get("message_id") else None


def reconcile_agently_sent(
    account: AccountConfig,
    payload: dict,
    config,
    window_seconds: int = 300,
) -> str | None:
    """Reconcile an ambiguous send by querying the provider Sent dir.

    Matches the most recent sent messages on subject within the window, mirroring
    reconcile_graph_sent. Returns exactly-one match id, else None.
    """
    from .smtp_sender import ReconcileError

    subject = str(payload.get("subject") or "").strip().lower()

    def _do_reconcile(access_token: str) -> list:
        alias_id = _resolve_alias_id(access_token, account)
        data = _api_get(access_token, f"/v1/aliases/{alias_id}/messages",
                        {"dir": "sent", "limit": 10})
        return data.get("data") or []

    try:
        rows = _call_with_agently_token(account, config, _do_reconcile)
    except (AgentlyError, requests.RequestException) as error:
        raise ReconcileError(
            f"agently sent reconciliation failed for {account.id}: {error}") from error

    now = time.time()
    matches: list[str] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        if subject and str(row.get("subject") or "").strip().lower() != subject:
            continue
        sent_ms = _parse_iso_ms(row.get("created_at"))
        if sent_ms is not None and abs(now - sent_ms / 1000) > window_seconds:
            continue
        mid = str(row.get("message_id") or "").strip()
        if mid:
            matches.append(mid)
        if len(matches) >= 2:
            break  # ambiguous — stop early
    if len(matches) == 1:
        return matches[0]
    return None


def send_agently_with_reconcile(account: AccountConfig, payload: dict, config) -> str | None:
    """Send an Agently outbound mail and reconcile an ambiguous outcome."""
    from .smtp_sender import OutboundOutcomeUnknown

    if payload.get("_is_retry"):
        try:
            reconciled = reconcile_agently_sent(account, payload, config)
        except Exception as error:
            raise OutboundOutcomeUnknown(
                f"agently pre-send reconciliation failed for {account.id}: {error}") from None
        if reconciled is not None:
            log.info("agently pre-send reconciled: account=%s message=%s", account.id, reconciled)
            return reconciled
    try:
        return send_agently(account, payload, config)
    except OutboundOutcomeUnknown as original:
        try:
            reconciled = reconcile_agently_sent(account, payload, config)
        except Exception:
            raise original from None
        if reconciled is not None:
            log.info("agently send reconciled: account=%s message=%s", account.id, reconciled)
            return reconciled
        raise original from None
