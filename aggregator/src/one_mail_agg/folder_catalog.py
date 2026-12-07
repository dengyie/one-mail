"""Provider folder discovery for move-target catalog population."""
from __future__ import annotations

import hashlib
import json
import logging
import time
from urllib.parse import quote

import requests

from .config import AccountConfig, Config
from .transport_retry import request_with_proxy_fallback
from .uploader import quota_retry_at, upload_folders

log = logging.getLogger("one-mail-agg")

_DISCOVERY_INTERVAL_SECONDS = 3600
_HEARTBEAT_UPLOAD_SECONDS = 21600
_MAX_GRAPH_FOLDERS = 500
_last_attempt: dict[tuple[str, str], float] = {}
_last_uploaded: dict[tuple[str, str], tuple[str, float]] = {}


def _text(value) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return str(value or "")


# 部分服务商（QQ、163/126）的垃圾邮件目录不携带 \Junk/\Spam 标志，纯标志判定会把它们
# 归为 custom，导致 worker 导出（folder_type='spam'）不把它们并入同步范围、垃圾邮件被
# 静默漏掉。按约定俗成的目录名兜底。注意「垃圾箱/回收站」是 Trash 语义，绝不能混入。
# 与 worker/src/unified/ingest.ts 的 folderType() 兜底名单保持同步。
_JUNK_FOLDER_NAMES = frozenset({
    "spam",
    "junk",
    "junk mail",
    "junk e-mail",
    "junk email",
    "垃圾邮件",
    "垃圾信件",
    "垃圾郵件",
    "垃圾電郵",
})


def _folder_basename(name: str) -> str:
    """取目录名最后一个层级。IMAP 层级分隔符因服务商而异，但本部署在用的
    Gmail/QQ/163 都返回 "/"（如 `[Gmail]/垃圾邮件`）。"""
    return name.strip().lower().rsplit("/", 1)[-1].strip()


def _is_junk_folder_name(name: str) -> bool:
    normalized = name.strip().lower()
    return (normalized in _JUNK_FOLDER_NAMES
            or _folder_basename(normalized) in _JUNK_FOLDER_NAMES)


def _imap_folder_type(flags, name: str) -> str:
    normalized = {_text(flag).strip().lower() for flag in (flags or [])}
    if "\\inbox" in normalized or name.strip().lower() == "inbox":
        return "inbox"
    if "\\sent" in normalized:
        return "sent"
    if "\\drafts" in normalized:
        return "drafts"
    if "\\trash" in normalized:
        return "trash"
    if "\\junk" in normalized or "\\spam" in normalized:
        return "spam"
    if "\\archive" in normalized or "\\all" in normalized:
        return "archive"
    if _is_junk_folder_name(name):
        return "spam"
    return "custom"


def discover_imap_folders(client, account: AccountConfig) -> list[dict]:
    rows: list[dict] = []
    seen: set[str] = set()
    for item in client.list_folders():
        if not isinstance(item, (tuple, list)) or len(item) < 3:
            continue
        flags, _delimiter, raw_name = item[0], item[1], item[2]
        flag_names = {_text(flag).strip().lower() for flag in (flags or [])}
        if "\\noselect" in flag_names or "\\nonexistent" in flag_names:
            continue
        name = _text(raw_name).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        rows.append({
            "account_id": account.id,
            "provider": "imap",
            "provider_folder_id": None,
            "canonical_name": name,
            "display_name": name,
            "folder_type": _imap_folder_type(flags, name),
            "uidvalidity": None,
        })
    return rows


def _graph_folder_url(parent_id: str | None = None) -> str:
    base = "https://graph.microsoft.com/v1.0/me/mailFolders"
    if parent_id:
        base = f"{base}/{quote(parent_id, safe='')}/childFolders"
    return f"{base}?$select=id,displayName,childFolderCount&$top=100&includeHiddenFolders=true"


def _validated_graph_next_link(value) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    if not value.startswith("https://graph.microsoft.com/"):
        raise RuntimeError("graph folder pagination returned an unexpected host")
    return value


def discover_graph_folders(access_token: str, account: AccountConfig) -> list[dict]:
    """Discover Graph folders, including nested child folders and empty folders."""
    headers = {"Authorization": f"Bearer {access_token}"}
    queue = [_graph_folder_url()]
    rows: list[dict] = []
    seen_ids: set[str] = set()

    while queue and len(rows) < _MAX_GRAPH_FOLDERS:
        url = queue.pop(0)
        while url and len(rows) < _MAX_GRAPH_FOLDERS:
            response = request_with_proxy_fallback(requests.get, url, headers=headers, timeout=30)
            response.raise_for_status()
            payload = response.json()
            values = payload.get("value", []) if isinstance(payload, dict) else []
            if not isinstance(values, list):
                raise RuntimeError("graph folder listing returned invalid value payload")

            for item in values:
                if not isinstance(item, dict):
                    continue
                folder_id = str(item.get("id") or "").strip()
                display_name = str(item.get("displayName") or "").strip()
                if not folder_id or not display_name or folder_id in seen_ids:
                    continue
                seen_ids.add(folder_id)
                rows.append({
                    "account_id": account.id,
                    "provider": "graph",
                    "provider_folder_id": folder_id,
                    "canonical_name": display_name,
                    "display_name": display_name,
                    "uidvalidity": None,
                })
                try:
                    child_count = int(item.get("childFolderCount") or 0)
                except (TypeError, ValueError):
                    child_count = 0
                if child_count > 0 and len(rows) < _MAX_GRAPH_FOLDERS:
                    queue.append(_graph_folder_url(folder_id))

            url = _validated_graph_next_link(payload.get("@odata.nextLink")) if isinstance(payload, dict) else None

    if queue or len(rows) >= _MAX_GRAPH_FOLDERS:
        log.warning("graph folder discovery account=%s reached safety cap=%d",
                    account.id, _MAX_GRAPH_FOLDERS)
    return rows


def _due(provider: str, account_id: str, now: float, force: bool) -> bool:
    if force:
        return True
    previous = _last_attempt.get((provider, account_id))
    return previous is None or now - previous >= _DISCOVERY_INTERVAL_SECONDS


def _catalog_digest(rows: list[dict]) -> str:
    canonical = [
        (
            row.get("provider"),
            row.get("provider_folder_id"),
            row.get("canonical_name"),
            row.get("display_name"),
            row.get("folder_type"),
            row.get("uidvalidity"),
        )
        for row in rows
    ]
    canonical.sort(key=lambda item: (str(item[0] or ""), str(item[1] or ""), str(item[2] or "")))
    return hashlib.sha256(json.dumps(canonical, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def _should_upload_catalog(provider: str, account_id: str, rows: list[dict], now: float, force: bool) -> str | None:
    digest = _catalog_digest(rows)
    if force:
        return digest
    previous = _last_uploaded.get((provider, account_id))
    if previous is not None and previous[0] == digest and (now - previous[1]) < _HEARTBEAT_UPLOAD_SECONDS:
        return None
    return digest


def maybe_sync_imap_folder_catalog(
    client,
    config: Config,
    account: AccountConfig,
    *,
    force: bool = False,
    now: float | None = None,
) -> int:
    current = time.monotonic() if now is None else float(now)
    if not _due("imap", account.id, current, force):
        return 0
    _last_attempt[("imap", account.id)] = current
    try:
        rows = discover_imap_folders(client, account)
        if rows:
            digest = _should_upload_catalog("imap", account.id, rows, current, force)
            if digest is not None:
                upload_folders(config, rows)
                _last_uploaded[("imap", account.id)] = (digest, current)
        return len(rows)
    except Exception as error:
        if quota_retry_at(error) is not None:
            raise
        log.warning("imap folder discovery account=%s failed: %s", account.id, error)
        return 0


def maybe_sync_graph_folder_catalog(
    access_token: str,
    config: Config,
    account: AccountConfig,
    *,
    discovered_rows: list[dict] | None = None,
    force: bool = False,
    now: float | None = None,
) -> int:
    """Best-effort Graph catalog sync.

    `discovered_rows` lets Graph message sync reuse the same recursive discovery it
    already had to perform to resolve custom display names to provider folder IDs.
    This avoids making a second Graph tree walk in the same polling iteration.
    """
    current = time.monotonic() if now is None else float(now)
    if not _due("graph", account.id, current, force):
        return 0
    _last_attempt[("graph", account.id)] = current
    try:
        rows = discovered_rows if discovered_rows is not None else discover_graph_folders(access_token, account)
        if rows:
            digest = _should_upload_catalog("graph", account.id, rows, current, force)
            if digest is not None:
                upload_folders(config, rows)
                _last_uploaded[("graph", account.id)] = (digest, current)
        return len(rows)
    except Exception as error:
        if quota_retry_at(error) is not None:
            raise
        log.warning("graph folder discovery account=%s failed: %s", account.id, error)
        return 0
