import json
import hashlib
from email import message_from_bytes
from email.header import decode_header, make_header
from email.utils import getaddresses, parseaddr

from .config import AccountConfig
from .imap_base import make_imap_uid


def _dec(v) -> str:
    if not v:
        return ""
    try:
        return str(make_header(decode_header(v)))
    except Exception:
        return str(v)


def _header_json_stringify(v) -> str:
    """把单个 header 值变成可 JSON 序列化的 str。

    `message from email.message` 某些畸形头会被解析成 `email.header.Header`
    或 bytes 对象，json.dumps 不能直接序列化（TypeError: ... not JSON
    serializable）。统一折成字符串，保留头名与原始内容，不丢头。
    """
    if v is None:
        return ""
    if isinstance(v, bytes):
        return v.decode("utf-8", errors="replace")
    if hasattr(v, "encode"):  # str / Header，均可转 str
        return str(v)
    return str(v)


def _nullable_header(msg, name: str) -> str | None:
    value = msg.get(name)
    if value is None:
        return None
    text = _dec(value).strip()
    return text or None


def _address_list(values) -> list[str]:
    """把一批 To/Cc 头值解析成小写、去重、保序的地址列表。

    getaddresses 对畸形头/显示名/编码字容错；任何异常都只丢弃该头，
    绝不让单封邮件拖垮整个 sync 批次。
    """
    out: list[str] = []
    seen: set[str] = set()
    for raw in values:
        try:
            pairs = getaddresses([_dec(raw)])
        except Exception:
            continue
        for _, addr in pairs:
            text = (addr or "").strip().lower()
            if not text or "@" not in text or text in seen:
                continue
            seen.add(text)
            out.append(text)
    return out


def _first_address(values) -> str | None:
    """取第一个合法地址（Delivered-To / X-Original-To）。"""
    for raw in values:
        try:
            pairs = getaddresses([_dec(raw)])
        except Exception:
            continue
        for _, addr in pairs:
            text = (addr or "").strip().lower()
            if text and "@" in text:
                return text
    return None


def _recipient_fields(msg, to_addr: str) -> tuple[list[str], str | None, str | None]:
    """解析真实收件人、信封投递地址与「投递进本邮箱的别名」。

    解析失败时降级为 recipient=[to_addr]、delivered_to/alias=None——与
    from_addr 兜底同等容错，畸形头不得让整批 sync 失败。

    alias 取 delivered_to（当它不等于账号地址时），否则取 To/Cc 中第一个
    不等于账号地址的地址。account_id 仍是唯一租户边界，别名不参与授权。
    """
    try:
        recipients = _address_list(
            list(msg.get_all("To", []) or []) + list(msg.get_all("Cc", []) or []))
        delivered_to = (
            _first_address(list(msg.get_all("Delivered-To", []) or []))
            or _first_address(list(msg.get_all("X-Original-To", []) or []))
        )
    except Exception:
        recipients, delivered_to = [], None
    if not recipients:
        recipients = [to_addr]
    alias_addr = None
    if delivered_to and delivered_to != to_addr:
        alias_addr = delivered_to
    else:
        alias_addr = next((addr for addr in recipients if addr != to_addr), None)
    return recipients, delivered_to, alias_addr


_COMPACT_HEADER_ALLOWLIST = frozenset({
    "from",
    "to",
    "cc",
    "reply-to",
    "date",
    "subject",
    "message-id",
    "in-reply-to",
    "references",
    "delivered-to",
    "x-original-to",
    "envelope-to",
    "x-forwarded-to",
    "return-path",
    "list-unsubscribe",
    "content-type",
    "auto-submitted",
})
_HEADER_VALUE_MAX_CHARS = 1024


def _compact_headers(msg) -> dict[str, str]:
    """Retain only essential RFC headers (skipping bulky DKIM/ARC/Received chains)."""
    out: dict[str, str] = {}
    for k, v in msg.items():
        key = str(k)
        if key.lower() not in _COMPACT_HEADER_ALLOWLIST:
            continue
        if key in out:
            continue
        out[key] = _header_json_stringify(v)[:_HEADER_VALUE_MAX_CHARS]
    return out


def _references(msg) -> list[str] | None:
    """Return RFC References tokens without inventing thread identity.

    References is useful for later fallback threading, but it is not a provider
    message/thread ID and therefore must never participate in provider-level
    uniqueness. Multiple header lines are preserved in order.
    """
    refs: list[str] = []
    for value in msg.get_all("References", []):
        text = _dec(value).replace("\r", " ").replace("\n", " ")
        refs.extend(token for token in text.split() if token)
    return refs or None


def _strip_html_to_text(html: str) -> str:
    """提取 HTML 纯文本作为无 text/plain MIME 正文时的保底，供验证码提取与搜索使用。"""
    import html as html_lib
    import re
    if not html:
        return ""
    clean = re.sub(r"(?is)<(script|style|head|svg).*?</\1>", " ", html)
    clean = re.sub(r"(?s)<!--.*?-->", " ", clean)
    clean = re.sub(r"<[^>]+>", " ", clean)
    clean = html_lib.unescape(clean)
    clean = re.sub(r"\s+", " ", clean).strip()
    return clean


def _bodies(msg) -> tuple[str, str]:
    text, html = "", ""
    parts = msg.walk() if msg.is_multipart() else [msg]
    for p in parts:
        ctype = p.get_content_type()
        disp = str(p.get("Content-Disposition", ""))
        if ("attachment" in disp or p.get_filename()
                or (not p.is_multipart() and p.get_content_maintype() != "text")):
            continue
        try:
            payload = p.get_payload(decode=True) or b""
            charset = p.get_content_charset() or "utf-8"
            s = payload.decode(charset, errors="replace")
        except Exception:
            continue
        if ctype == "text/plain" and not text:
            text = s
        elif ctype == "text/html" and not html:
            html = s
    if not (text and text.strip()) and html:
        text = _strip_html_to_text(html)
    return text, html


def _attachments(msg) -> list[dict]:
    out = []
    parts = msg.walk() if msg.is_multipart() else [msg]
    for index, p in enumerate(parts):
        disp = str(p.get("Content-Disposition", ""))
        if ("attachment" not in disp and not p.get_filename()
                and (p.is_multipart() or p.get_content_maintype() == "text")):
            continue
        # 附件 base64/quoted-printable 损坏时 get_payload(decode=True) 会抛
        # binascii.Error/ValueError；这里与 _bodies 一样容错跳过，避免单封畸形
        # 附件让整批 sync 崩溃、水印不推进导致账号永久死锁（C3，与 from_addr 兜底同类）。
        try:
            if p.get_content_type() == "message/rfc822" and isinstance(p.get_payload(), list):
                payload = b"".join(part.as_bytes() for part in p.get_payload())
            elif p.is_multipart():
                payload = p.as_bytes()
            else:
                payload = p.get_payload(decode=True) or b""
        except Exception:
            continue
        name = _dec(p.get_filename() or "")
        digest = hashlib.sha256(index.to_bytes(4, "big") + payload).hexdigest()[:32]
        out.append({"id": f"att-{digest}", "name": name, "size": len(payload),
                    "mimeType": p.get_content_type(), "_content": payload})
    return out


def _infer_provider(account: AccountConfig) -> str:
    source = str(getattr(account, "source", "") or "").lower()
    protocol = str(getattr(account, "protocol", "") or "").lower()
    if source.startswith("graph_"):
        return "graph"
    if protocol == "pop3":
        return "pop3"
    return "imap"


def normalize_message(raw_bytes: bytes, account: AccountConfig, folder: str,
                      uidvalidity: int, uid: int, internal_date_ms: int | None,
                      now_ms: int = 0, imap_uid_override: str | None = None,
                      *, provider: str | None = None,
                      provider_message_id: str | None = None,
                      provider_thread_id: str | None = None,
                      source_folder_id: str | None = None,
                      source_key_override: str | None = None) -> dict:
    import time
    msg = message_from_bytes(raw_bytes)
    text, html = _bodies(msg)
    attachments = _attachments(msg)

    # from_addr 兜底：worker ingest 契约要求 from_addr/to_addr 非空。
    # 缺 From 头 / 空 From / 解析出不含 @ 的伪地址 → 用整段头文本 / "unknown"
    # 兜底，避免整个批次因单封畸形邮件在 QQ/163 反复 500（`from_addr required`）卡死。
    from_hdr = _dec(msg.get("From", ""))
    _parsed = parseaddr(from_hdr)[1]
    from_addr = _parsed if ("@" in _parsed) else (from_hdr or "unknown")

    # account_id is the authorization/tenant boundary. to_addr remains the
    # connected mailbox address for compatibility and display, but it is never
    # used to authorize an external mailbox message.
    #
    # to_addr is stored lowercase: the mailbox address is an address semantic,
    # not an identifier, and the Worker compares it case-insensitively
    # (COLLATE NOCASE). Keeping the original case here made exact-address
    # lookups miss rows that were plainly present (mixed-case usernames such as
    # KevinWalters5892@outlook.com). account.username itself is untouched:
    # it is the IMAP/POP3/SMTP login name and must stay byte-exact.
    to_addr = account.username.strip().lower()
    legacy_uid = imap_uid_override or make_imap_uid(
        account.id, account.host, folder, uidvalidity, uid)
    if provider is not None:
        provider_name = provider
    elif legacy_uid.startswith("pop3:"):
        # auto protocol accounts can fall back to POP3 even though
        # account.protocol remains "auto". The stable key is authoritative.
        provider_name = "pop3"
    elif legacy_uid.startswith("graph:"):
        provider_name = "graph"
    else:
        provider_name = _infer_provider(account)
    source_key = source_key_override or legacy_uid
    stable_id = "mail-" + hashlib.sha256(source_key.encode("utf-8")).hexdigest()[:40]
    refs = _references(msg)
    recipients, delivered_to, alias_addr = _recipient_fields(msg, to_addr)

    return {
        "id": stable_id,
        "source": account.source,
        "account_id": account.id,
        "from_addr": from_addr,
        "to_addr": to_addr,
        # Recipient/alias exposure. to_addr stays the connected mailbox
        # address; these fields record who the message was actually sent to.
        "recipient_addrs_json": json.dumps(recipients, ensure_ascii=False),
        "delivered_to": delivered_to,
        "alias_addr": alias_addr,
        "subject": _dec(msg.get("Subject", "")),
        "text_body": text,
        "html_body": html,
        "received_at": internal_date_ms or now_ms or int(time.time() * 1000),
        "internal_date": internal_date_ms,
        "headers_json": json.dumps(_compact_headers(msg), ensure_ascii=False),
        "is_read": 0,
        "flags_json": "[]",
        "attachments_json": json.dumps(
            [{k: v for k, v in attachment.items() if k != "_content"} for attachment in attachments],
            ensure_ascii=False),
        "raw_ref": None,
        # Keep the legacy field for rolling deploys and old IMAP-proxy/API
        # consumers. It is no longer the canonical cross-provider model.
        "imap_uid": legacy_uid,
        "provider": provider_name,
        "source_folder": folder,
        "source_folder_id": source_folder_id,
        # Only callers that obtained a provider-stable ID may populate this.
        # IMAP UID is intentionally never promoted into provider_message_id.
        "provider_message_id": provider_message_id,
        "provider_thread_id": provider_thread_id,
        "message_id_header": _nullable_header(msg, "Message-ID"),
        "in_reply_to": _nullable_header(msg, "In-Reply-To"),
        "references_json": json.dumps(refs, ensure_ascii=False) if refs is not None else None,
        "has_attachments": 1 if attachments else 0,
        "source_key": source_key,
        "sync_version": 1,
        # Folder state is not an emails column; Worker consumes it while
        # upserting mail_account_folders from the same ingest batch.
        "source_uidvalidity": uidvalidity if provider_name == "imap" and uidvalidity > 0 else None,
        "_attachment_payloads": attachments,
    }
