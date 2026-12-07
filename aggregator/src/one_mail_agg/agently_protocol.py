"""Protocol helpers, envelope decoding, and MIME assembly for agent.qq.com."""
from __future__ import annotations

import base64
import logging
from datetime import datetime
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from typing import NamedTuple

import requests

from .config import AccountConfig
from .transport_retry import DIRECT_PROXIES

log = logging.getLogger("one-mail-agg")

AGENTLY_UID_PREFIX = "agently:"
AGENTLY_API_BASE = "https://api.agent.qq.com"
AGENTLY_TOKEN_URL = "https://auth.agent.qq.com/oauth/token"
_AGENTLY_PAGE_LIMIT = 50
_MAX_AGENTLY_MESSAGE_SCAN = 5000
_AGENTLY_DIRECT_PROXIES = DIRECT_PROXIES

_BODY_FORMAT_PLAIN = "PLAIN"
_BODY_FORMAT_HTML = "HTML"
_BODY_FORMAT_MARKDOWN = "MARKDOWN"

_DIR_FOLDER_MAP = {"inbox": "INBOX", "sent": "Sent", "trash": "Trash", "spam": "Spam"}
_FOLDER_DIR_MAP = {v.lower(): k for k, v in _DIR_FOLDER_MAP.items()}


class AgentlyError(RuntimeError):
    """Retryable transport/API failure (mapped to sync failure/backoff upstream)."""

    def __init__(self, message: str, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


class AgentlyAuthError(RuntimeError):
    """Authorization is permanently invalid (401 after refresh); needs re-auth."""


class AgentlyMessageMeta(NamedTuple):
    id: str
    received_at_ms: int | None
    subject: str | None
    rfc_message_id: str | None
    dir_name: str


def agently_uid_key(account: AccountConfig, folder: str, msg_id: str) -> str:
    return f"{AGENTLY_UID_PREFIX}{account.id}:{folder}:{msg_id}"


def agently_source_key(account: AccountConfig, msg_id: str) -> str:
    return f"{AGENTLY_UID_PREFIX}{account.id}:{msg_id}"


def _folder_to_dir(folder: str) -> str:
    return _FOLDER_DIR_MAP.get(str(folder or "").strip().lower(), "inbox")


def _dir_to_folder(dir_name: str) -> str:
    return _DIR_FOLDER_MAP.get(str(dir_name or "").strip().lower(), "INBOX")


def _parse_iso_ms(value) -> int | None:
    if not value:
        return None
    try:
        return int(datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000)
    except (TypeError, ValueError):
        return None


def _envelope(response: requests.Response) -> dict:
    """Parse the {ok,data,error} envelope; raise classified errors."""
    if response.status_code == 401:
        raise AgentlyAuthError(
            "agently API returned 401; RT 已过期或被其他客户端轮换作废——重新执行 "
            "`agently-cli auth login` 并将新 refresh_token 更新到该账号配置后即可恢复（无需其他操作）")
    if response.status_code == 429:
        retry_after = response.headers.get("Retry-After")
        raise AgentlyError(
            f"agently API rate limited (Retry-After={retry_after or '?'})",
            status_code=429,
        )
    try:
        payload = response.json()
    except ValueError as e:
        raise AgentlyError(
            f"agently API returned non-JSON HTTP {response.status_code}",
            status_code=response.status_code,
        ) from e
    if not isinstance(payload, dict):
        raise AgentlyError("agently API envelope is not an object", status_code=response.status_code)
    if response.status_code >= 400 or payload.get("ok") is False:
        err = payload.get("error") or {}
        code = err.get("code") or response.status_code
        message = err.get("message") or response.text[:200]
        raise AgentlyError(
            f"agently API error code={code}: {message}",
            status_code=response.status_code,
        )
    data = payload.get("data")
    if isinstance(data, dict):
        return data
    if isinstance(data, list):
        return {"data": data}
    if "data" not in payload and "ok" not in payload:
        return payload
    raise AgentlyError("agently API envelope has no data object")


def _build_mime_from_api(account: AccountConfig, folder: str, detail: dict, msg_id: str) -> bytes:
    """Assemble a synthetic RFC 5322 message from the structured API payload."""
    msg = EmailMessage()
    sender = detail.get("from") or {}
    msg["From"] = formataddr((str(sender.get("name") or ""), str(sender.get("email") or "")))
    to_rows = detail.get("to") or []
    if to_rows:
        msg["To"] = ", ".join(
            formataddr((str(row.get("name") or ""), str(row.get("email") or "")))
            for row in to_rows if isinstance(row, dict) and row.get("email")
        ) or account.username
    else:
        msg["To"] = account.username
    subject = detail.get("subject")
    if subject:
        msg["Subject"] = str(subject)
    rfc_id = detail.get("rfc_message_id")
    if rfc_id:
        msg["Message-ID"] = str(rfc_id)
    received_ms = _parse_iso_ms(detail.get("created_at"))
    msg["Date"] = formatdate(received_ms / 1000, localtime=False) if received_ms else formatdate(localtime=False)
    if msg.get("Message-ID") is None:
        msg["Message-ID"] = make_msgid(domain="agent.qq.com")

    body_format = str(detail.get("body_format") or "").upper()
    body = str(detail.get("body") or "")
    msg.set_content(body, subtype="html" if body_format == _BODY_FORMAT_HTML else "plain")

    attachments = detail.get("attachments")
    if isinstance(attachments, list):
        for index, row in enumerate(attachments):
            if not isinstance(row, dict):
                continue
            content = row.get("content")
            if not isinstance(content, str) or not content:
                continue
            try:
                payload = base64.b64decode(content, validate=False)
            except (ValueError, TypeError):
                log.warning("agently attachment decode failed account=%s msg=%s att=%s",
                            account.id, msg_id, row.get("attachment_id") or index)
                continue
            maintype, _, subtype = str(row.get("content_type") or "application/octet-stream").partition("/")
            try:
                msg.add_attachment(
                    payload, maintype=maintype or "application", subtype=subtype or "octet-stream",
                    filename=str(row.get("filename") or f"attachment-{index}"))
            except Exception as e:
                log.warning("agently attachment add failed account=%s msg=%s: %r",
                            account.id, msg_id, e)

    return msg.as_bytes()


def _send_headers(access_token: str) -> dict:
    return {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
    }
