"""Pure payload, scope, threadId, and XOAUTH2 encoding helpers for OAuth outbound."""
from __future__ import annotations

import base64
import json
import re
import uuid

from .smtp_sender import build_outbound_mime

_SCOPE_SEND = "mail.send"
_SCOPE_READ = "mail.read"
_SCOPE_READWRITE = "mail.readwrite"

_GMAIL_THREAD_RE = re.compile(r"^[0-9a-f]{1,16}$")
_MESSAGE_ID_RE = re.compile(r"^<?[^<>\s\"']+@[^<>\s\"']+>?$")


def _scope_token(scope: str) -> str:
    return scope.strip().lower().rstrip("/")


def _graph_scope_allows_send(oauth: dict) -> bool:
    """Fail early only when the stored scope explicitly proves read-only access."""
    raw = str(oauth.get("scope") or "").strip()
    if not raw:
        return True
    tokens = {_scope_token(token) for token in raw.split() if token.strip()}
    if any(token == _SCOPE_READWRITE or token.endswith(f"/{_SCOPE_READWRITE}") for token in tokens):
        return True
    if any(token == _SCOPE_SEND or token.endswith(f"/{_SCOPE_SEND}") for token in tokens):
        return True
    if any(token == _SCOPE_READ or token.endswith(f"/{_SCOPE_READ}") for token in tokens):
        return False
    return True


def _decode_xoauth2_challenge(resp) -> str:
    """Decode the base64 JSON error payload some servers send with 334."""
    raw = resp if isinstance(resp, bytes) else str(resp or "").encode()
    raw = raw.strip()
    if not raw:
        return ""
    try:
        return base64.b64decode(raw, validate=True).decode("utf-8", errors="replace")
    except Exception:
        return raw.decode("utf-8", errors="replace")


def gmail_thread_id(payload: dict) -> str | None:
    """Gmail API threadId is unpadded lowercase hex, not a decimal or Message-ID."""
    raw = payload.get("provider_thread_id")
    if isinstance(raw, bool) or raw is None:
        return None
    text = str(raw).strip().lower()
    if text.isdigit() and len(text) > 16:
        return None
    if not _GMAIL_THREAD_RE.fullmatch(text):
        return None
    return text


def gmail_send_body(payload: dict, mime: bytes | None = None) -> dict:
    """JSON body for users.messages.send."""
    raw = mime if mime is not None else build_outbound_mime(payload).as_bytes()
    body: dict = {
        "raw": base64.urlsafe_b64encode(raw).decode("ascii").rstrip("="),
    }
    thread_id = gmail_thread_id(payload)
    if thread_id:
        body["threadId"] = thread_id
    return body


def build_gmail_multipart_body(thread_id: str | None, mime_bytes: bytes) -> tuple[str, bytes]:
    """Build multipart/related body and Content-Type for Gmail media upload."""
    boundary = f"onemail_{uuid.uuid4().hex}"
    meta_json = json.dumps({"threadId": thread_id} if thread_id else {}).encode("utf-8")
    multipart_body = (
        f"--{boundary}\r\n"
        "Content-Type: application/json; charset=UTF-8\r\n\r\n"
    ).encode("utf-8") + meta_json + (
        f"\r\n--{boundary}\r\n"
        "Content-Type: message/rfc822\r\n\r\n"
    ).encode("utf-8") + mime_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")
    return f"multipart/related; boundary={boundary}", multipart_body


def _rfc822msgid_query(message_id: str) -> str | None:
    """One Message-ID, double-quoted, with no characters that escape Gmail q=."""
    text = message_id.strip()
    if not text or not _MESSAGE_ID_RE.fullmatch(text):
        return None
    if not (text.startswith("<") and text.endswith(">")):
        text = f"<{text.strip('<>')}>"
    if not _MESSAGE_ID_RE.fullmatch(text):
        return None
    return f'rfc822msgid:"{text}"'
