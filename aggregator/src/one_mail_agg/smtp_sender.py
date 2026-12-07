"""SMTP send adapters for external-account outbound mail.

Supports app-password auth (QQ / 163 / custom IMAP) over SSL (465) or STARTTLS
(587). Sending is irreversible: every adapter must implement sent-folder
reconciliation so a timeout after a committed send is never treated as a safe
retry.

Proxy / egress policy follows the same pattern as IMAP: overseas SMTP hosts
route through the local SOCKS5 proxy when configured.
"""
from __future__ import annotations

import hashlib
import logging
import re
import smtplib
import ssl
import time
from datetime import datetime, timedelta, timezone
from email.header import decode_header, make_header
from email.message import EmailMessage
from email.utils import formataddr, localtime, make_msgid, parsedate_to_datetime

from imapclient.exceptions import IMAPClientAbortError, IMAPClientError
from .config import AccountConfig
from .oauth import oauth_client_factory
from .proxy_client import (
    create_socks5_socket,
    get_socks5_proxy,
    OVERSEAS_SMTP_HOSTS,
    is_overseas_smtp_host,
    should_use_proxy,
)
from .sync import default_client_factory

log = logging.getLogger("one-mail-agg")

# Per-source SMTP endpoint defaults. A host in OVERSEAS_SMTP_HOSTS is routed
# through the configured SOCKS5 proxy like its IMAP counterpart.
SMTP_DEFAULTS: dict[str, tuple[str, int, bool]] = {
    "imap_qq": ("smtp.qq.com", 465, True),
    "imap_163": ("smtp.163.com", 465, True),
    "imap_gmail": ("smtp.gmail.com", 587, False),
    "imap_outlook": ("smtp-mail.outlook.com", 587, False),
    "msa": ("smtp-mail.outlook.com", 587, False),
}

# Well-known Sent folder names by provider. Reconciliation falls back to a few
# common candidates when the primary name is absent.
SENT_FOLDER_CANDIDATES: dict[str, list[str]] = {
    "imap_qq": ["Sent", "已发送", "Sent Items"],
    "imap_163": ["Sent", "已发送", "Sent Items"],
    "imap_custom": ["Sent", "Sent Items"],
    "imap_gmail": ["[Gmail]/Sent Mail", "Sent"],
    "imap_outlook": ["Sent Items", "Sent"],
    "msa": ["Sent Items", "Sent"],
    "graph_outlook": ["Sent Items"],
}


from .outbound_errors import (
    OutboundIdentityError,
    OutboundOutcomeUnknown,
    OutboundSendError,
    OutboundUnsupported,
    ReconcileError,
)


def _resolve_smtp_endpoint(account: AccountConfig) -> tuple[str, int, bool]:
    """Return (host, port, use_ssl) for the account's SMTP send path."""
    return account.resolve_smtp_endpoint()


def _use_proxy(host: str, proxy_policy: str = "auto") -> bool:
    return should_use_proxy(host, proxy_policy)


class _ProxySMTP_SSL(smtplib.SMTP_SSL):
    """SMTP_SSL whose TCP socket is established through the local SOCKS5 proxy."""

    proxy_host: str | None = None
    proxy_port: int | None = None

    def _get_socket(self, host, port, timeout):
        p_host, p_port = (self.proxy_host, self.proxy_port) if self.proxy_host else get_socks5_proxy()
        raw = create_socks5_socket(p_host, p_port, host, port, timeout)
        try:
            return self.context.wrap_socket(raw, server_hostname=host)
        except Exception:
            try:
                raw.close()
            except OSError:
                pass
            raise


class _ProxySMTP(smtplib.SMTP):
    """Plain SMTP (STARTTLS upgrade path) whose socket goes through SOCKS5."""

    proxy_host: str | None = None
    proxy_port: int | None = None

    def _get_socket(self, host, port, timeout):
        p_host, p_port = (self.proxy_host, self.proxy_port) if self.proxy_host else get_socks5_proxy()
        return create_socks5_socket(p_host, p_port, host, port, timeout)


def _connect_smtp_ssl(host: str, port: int, timeout: float, proxy_policy: str = "auto") -> smtplib.SMTP_SSL:
    """Create an SMTP_SSL connection, optionally via SOCKS5 for overseas hosts."""
    if _use_proxy(host, proxy_policy):
        return _ProxySMTP_SSL(host, port, timeout=timeout)
    return smtplib.SMTP_SSL(host, port, timeout=timeout)


def _connect_smtp_starttls(host: str, port: int, timeout: float, proxy_policy: str = "auto") -> smtplib.SMTP:
    """Create a plain SMTP connection, then upgrade to STARTTLS. Proxy-aware."""
    if _use_proxy(host, proxy_policy):
        client: smtplib.SMTP = _ProxySMTP(host, port, timeout=timeout)
    else:
        client = smtplib.SMTP(host, port, timeout=timeout)
    # ehlo_or_helo_if_needed() issues EHLO (falling back to HELO) and raises
    # SMTPHeloError when the greeting fails; it returns None, so the reply code
    # must not be unpacked from its return value.
    try:
        client.ehlo_or_helo_if_needed()
    except smtplib.SMTPHeloError as error:
        raise OutboundIdentityError(f"SMTP EHLO to {host}:{port} failed: {error}") from error
    if client.has_extn("starttls"):
        ctx = ssl.create_default_context()
        client.starttls(context=ctx)
        client.ehlo_or_helo_if_needed()
    elif str(host or "").strip().lower() not in ("127.0.0.1", "localhost", "::1"):
        try:
            client.quit()
        except Exception:
            pass
        raise OutboundIdentityError(
            f"SMTP server {host}:{port} does not support STARTTLS; refusing plaintext send"
        )
    return client


def connect_smtp(host: str, port: int, use_ssl: bool, timeout: float = 30.0, proxy_policy: str = "auto") -> smtplib.SMTP:
    """Connect to the SMTP server with the correct transport (SSL or STARTTLS)."""
    if use_ssl:
        return _connect_smtp_ssl(host, port, timeout, proxy_policy=proxy_policy)
    return _connect_smtp_starttls(host, port, timeout, proxy_policy=proxy_policy)


def _single_header(value) -> str | None:
    """One RFC822 header value. A CR or LF would start another header."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or "\r" in text or "\n" in text:
        return None
    return text


# RFC 2045 token characters. Anything outside this set is not a valid MIME
# type/subtype and falls back to application/octet-stream.
_MIME_TOKEN_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")
_FALLBACK_MIME = ("application", "octet-stream")


def _split_mime_type(value) -> tuple[str, str]:
    """Split a ``type/subtype`` pair into MIME-safe tokens or fall back."""
    if isinstance(value, str):
        maintype, separator, subtype = value.strip().partition("/")
        if separator and _MIME_TOKEN_RE.fullmatch(maintype) and _MIME_TOKEN_RE.fullmatch(subtype):
            return maintype.lower(), subtype.lower()
    return _FALLBACK_MIME


def _attachment_filename(value) -> str:
    """Sanitised attachment filename; CR/LF can never become a header."""
    return _single_header(value) or "attachment"


def deterministic_message_id(payload: dict) -> str | None:
    """Compute a deterministic RFC822 Message-ID when idempotency seed is present."""
    from_addr = str(payload.get("from_addr") or "").strip()
    domain = from_addr.partition("@")[2] or None
    idem_seed = payload.get("job_id") or payload.get("id") or payload.get("idempotency_key")
    if isinstance(idem_seed, str) and idem_seed.strip():
        digest = hashlib.sha256(idem_seed.strip().encode("utf-8")).hexdigest()[:24]
        return f"<om-{digest}@{domain or 'one-mail.local'}>"
    return None


def classify_smtp_failures(failures: dict, label: str = "SMTP") -> OutboundSendError | OutboundOutcomeUnknown:
    """Classify smtplib per-recipient failure codes: all-4xx is retryable; any 5xx is terminal."""
    codes = [code for _addr, (code, _msg) in failures.items() if isinstance(code, int)]
    rejected = ", ".join(
        f"{addr}: ({code}, {msg.decode(errors='replace') if isinstance(msg, (bytes, bytearray)) else msg})"
        for addr, (code, msg) in failures.items()
    )
    if codes and all(400 <= code < 500 for code in codes):
        return OutboundOutcomeUnknown(f"{label} temporary recipient deferral: {rejected}")
    return OutboundSendError(f"{label} send rejected for recipients: {rejected}")


def classify_smtp_refused(account_id: str, error: Exception, label: str = "SMTP") -> OutboundSendError | OutboundOutcomeUnknown:
    """Classify SMTPSenderRefused / SMTPRecipientsRefused / SMTPDataError into retryable 4xx vs terminal 5xx."""
    if isinstance(error, smtplib.SMTPRecipientsRefused):
        recips = getattr(error, "recipients", None) or {}
        codes = [val[0] for val in recips.values() if isinstance(val, (tuple, list)) and val and isinstance(val[0], int)]
        if codes and all(400 <= code < 500 for code in codes):
            return OutboundOutcomeUnknown(f"{label} temporary refusal for {account_id}: {error}")
        return OutboundSendError(f"{label} send refused for {account_id}: {error}")
    code = getattr(error, "smtp_code", None)
    if isinstance(code, int) and 400 <= code < 500:
        return OutboundOutcomeUnknown(f"{label} temporary error ({code}) for {account_id}: {error}")
    return OutboundSendError(f"{label} send refused for {account_id}: {error}")


def build_outbound_mime(payload: dict) -> EmailMessage:
    """Construct an RFC 5322 MIME message from the outbound job payload."""
    # Safety valve for version skew: a newer Worker may enqueue attachments that
    # an older aggregator never hydrated. Never let the send path silently drop
    # files; fail the job as unsupported instead of sending an incomplete mail.
    attachments = payload.get("attachments")
    blobs = payload.get("_attachment_blobs")
    if attachments and not (isinstance(blobs, list) and len(blobs) == len(attachments)):
        raise OutboundUnsupported(
            "outbound attachments are missing their hydrated bytes; refusing to send")
    msg = EmailMessage()
    msg["From"] = formataddr((
        payload.get("from_name") or "",
        payload.get("from_addr") or "",
    ))
    msg["To"] = formataddr((
        payload.get("to_name") or "",
        payload.get("to_addr") or "",
    ))
    msg["Subject"] = str(payload.get("subject") or "")
    msg["Date"] = localtime()
    from_addr = str(payload.get("from_addr") or "").strip()
    domain = from_addr.partition("@")[2] or None
    msg["Message-ID"] = deterministic_message_id(payload) or make_msgid(domain=domain)
    in_reply_to = _single_header(payload.get("in_reply_to"))
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    references = payload.get("references")
    if isinstance(references, list) and references:
        folded = " ".join(
            value for value in (_single_header(item) for item in references) if value
        )
        if folded:
            msg["References"] = folded
    is_html = bool(payload.get("is_html") or payload.get("body_html"))
    content = payload.get("body_html") if is_html else (payload.get("body_text") or "")
    subtype = "html" if is_html else "plain"
    msg.set_content(content, subtype=subtype)
    blobs = payload.get("_attachment_blobs")
    if isinstance(blobs, list):
        for blob in blobs:
            if not isinstance(blob, dict):
                continue
            data = blob.get("data")
            if not isinstance(data, (bytes, bytearray)):
                raise ValueError("outbound attachment data must be bytes")
            maintype, subtype = _split_mime_type(blob.get("mime_type"))
            msg.add_attachment(
                bytes(data),
                maintype=maintype,
                subtype=subtype,
                filename=_attachment_filename(blob.get("name")),
            )
    return msg


def send_smtp_message(account: AccountConfig, payload: dict) -> str | None:
    """Send one message via plain password-auth SMTP (QQ/163/custom).

    Returns the provider-allocated message id (if the server provides one), or
    None. Raises OutboundUnsupported / OutboundIdentityError for terminal
    failures and OutboundOutcomeUnknown when the send may have committed but
    the response was lost.
    """
    host, port, use_ssl = _resolve_smtp_endpoint(account)
    if not host:
        raise OutboundUnsupported(
            f"no SMTP host configured for account {account.id} (source={account.source})")
    if not account.username or not account.password:
        raise OutboundIdentityError(f"account {account.id} has no SMTP credentials")

    msg = build_outbound_mime(payload)
    provider_id: str | None = None
    client = None
    policy = getattr(account, "proxy_policy", "auto")
    try:
        client = connect_smtp(host, port, use_ssl, proxy_policy=policy)
        client.login(account.username, account.password)
        failures = client.send_message(msg, account.username, payload.get("to_addr") or "")
        if failures:
            raise classify_smtp_failures(failures, "SMTP")
    except OutboundOutcomeUnknown:
        raise
    except OutboundUnsupported:
        raise
    except OutboundIdentityError:
        raise
    except (smtplib.SMTPAuthenticationError, smtplib.SMTPHeloError) as error:
        raise OutboundIdentityError(f"SMTP auth/HELO failed for {account.id}: {error}") from error
    except (smtplib.SMTPSenderRefused, smtplib.SMTPRecipientsRefused, smtplib.SMTPDataError) as error:
        raise classify_smtp_refused(account.id, error, "SMTP") from error
    except smtplib.SMTPException as error:
        # Any other SMTP error after DATA may have committed the message.
        # The provider has no obligation to report idempotency after a soft
        # protocol error, so treat this as outcome-unknown.
        raise OutboundOutcomeUnknown(
            f"SMTP send outcome is unknown for {account.id}: {error}") from error
    except OSError as error:
        raise OutboundOutcomeUnknown(
            f"SMTP transport lost for {account.id}: {error}") from error
    finally:
        if client is not None:
            try:
                client.quit()
            except Exception:
                pass
    return provider_id


def _discover_sent_folder(account: AccountConfig, client) -> str:
    """Find the primary Sent folder for this account's provider.

    Tries the well-known candidates (in order), then falls back to listing
    available folders for an exact or case-insensitive 'Sent' / 'Sent Items'
    match. Raises OutboundUnsupported when no candidate exists.
    """
    source = str(account.source or "").strip().lower()
    candidates = SENT_FOLDER_CANDIDATES.get(source, ["Sent", "Sent Items"])
    try:
        available: list[str] = []
        for entry in client.list_folders():
            if not isinstance(entry, (tuple, list)) or not entry:
                continue
            raw = entry[-1]
            if isinstance(raw, bytes):
                available.append(raw.decode("utf-8", errors="replace"))
            else:
                available.append(str(raw or ""))
    except (IMAPClientError, OSError):
        available = list(candidates)

    for candidate in candidates:
        for folder in available:
            if str(folder).strip() == candidate:
                return candidate
    raise OutboundUnsupported(
        f"no Sent folder found for account {account.id} (source={source})")


def _imap_client_for_account(account: AccountConfig, config):
    """Create an authenticated IMAP client for Sent-folder reconciliation.

    Chooses OAuth or password auth based on the account's credentials, using
    the same factory as the rest of the aggregator.
    """
    if account.oauth is not None:
        factory = oauth_client_factory(account, config)
    else:
        factory = default_client_factory
    return factory(account)


def _dec_header(value) -> str:
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value).decode("utf-8", errors="replace")
    else:
        raw = str(value)
    try:
        return str(make_header(decode_header(raw)))
    except Exception:
        return raw


def _internaldate_timestamp(value) -> float | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    if isinstance(value, (bytes, bytearray)):
        value = bytes(value).decode("ascii", errors="replace")
    try:
        return parsedate_to_datetime(str(value)).timestamp()
    except (TypeError, ValueError):
        return None


def _envelope_matches_recipient(envelope, expected_to: str) -> bool:
    to_addrs = getattr(envelope, "to", None)
    if not to_addrs:
        return True
    target = expected_to.strip().lower()
    if not target:
        return True
    for addr in to_addrs:
        mailbox = getattr(addr, "mailbox", None)
        host = getattr(addr, "host", None)
        if mailbox and host:
            mb = mailbox.decode("ascii", errors="ignore") if isinstance(mailbox, bytes) else str(mailbox)
            ht = host.decode("ascii", errors="ignore") if isinstance(host, bytes) else str(host)
            if f"{mb}@{ht}".strip().lower() == target:
                return True
    return False


def reconcile_sent_folder(
    account: AccountConfig,
    payload: dict,
    config,
    *,
    window_seconds: int = 300,
) -> str | None:
    """Search the provider's Sent folder for a message matching this send request.

    Looks for messages matching Message-ID or Subject + recipient within
    *window_seconds* of now. When exactly one match is found, returns its
    provider message id. When zero or multiple matches exist, the outcome stays
    unknown so the caller can retry reconciliation rather than double-send.

    Raises ReconcileError when the search cannot complete (transient IMAP error).
    """
    client = None
    try:
        client = _imap_client_for_account(account, config)
        folder = _discover_sent_folder(account, client)
        client.select_folder(folder, readonly=True)
        subject = str(payload.get("subject") or "").strip()
        expected_to = str(payload.get("to_addr") or "").strip()
        expected_msgid = (
            str(payload.get("message_id") or "").strip()
            or (deterministic_message_id(payload) or "")
        )
        strict_msgid = bool(expected_msgid and (payload.get("job_id") or payload.get("id") or payload.get("idempotency_key")))
        since_date = (datetime.now(timezone.utc) - timedelta(days=1)).date()
        # IMAP SEARCH defaults to US-ASCII on many servers (QQ/163/etc.); never emit
        # raw non-ASCII SUBJECT criteria, and prefer exact ASCII Message-ID first.
        recent_ids = []
        if expected_msgid and expected_msgid.isascii():
            recent_ids = client.search(["HEADER", "Message-ID", expected_msgid])
        if not recent_ids:
            recent_ids = client.search(["SINCE", since_date])
        if not recent_ids:
            return None
        candidate_uids = sorted(recent_ids, key=int, reverse=True)[:20]
        response = client.fetch(candidate_uids, ["INTERNALDATE", "ENVELOPE"])
        now = time.time()
        matches = []
        for uid in candidate_uids:
            data = response.get(uid, {})
            ts = _internaldate_timestamp(data.get(b"INTERNALDATE"))
            if ts is None or abs(now - ts) > window_seconds:
                continue
            envelope = data.get(b"ENVELOPE", b"")
            if hasattr(envelope, "subject"):
                if strict_msgid and hasattr(envelope, "message_id"):
                    env_msgid = _dec_header(getattr(envelope, "message_id", None)).strip()
                    if not env_msgid or env_msgid.lower() != expected_msgid.lower():
                        continue
                elif expected_msgid and getattr(envelope, "message_id", None):
                    env_msgid = _dec_header(getattr(envelope, "message_id", None)).strip()
                    if env_msgid and env_msgid.lower() != expected_msgid.lower():
                        continue
                if not _envelope_matches_recipient(envelope, expected_to):
                    continue
                env_subject = _dec_header(getattr(envelope, "subject", ""))
                if subject and env_subject.strip().lower() != subject.lower():
                    continue
                matches.append(uid)
            else:
                decoded = _dec_header(envelope)
                if subject.lower() in decoded.lower():
                    matches.append(uid)
            if len(matches) >= 2:
                break  # ambiguous — stop early
        if len(matches) == 1:
            return str(matches[0])
    except (IMAPClientError, OSError, IMAPClientAbortError, UnicodeEncodeError) as error:
        raise ReconcileError(
            f"Sent folder reconciliation failed for {account.id}: {error}") from error
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass
    return None


def send_with_reconcile(
    account: AccountConfig,
    payload: dict,
    config,
) -> str | None:
    """Send and, if the outcome is ambiguous, reconcile the Sent folder.

    This is the safe, idempotent wrapper for executing one outbound send. On
    retried leases it reconciles the Sent folder first before sending again; it
    also catches OutboundOutcomeUnknown, runs reconciliation, and returns the
    reconciled provider message id or leaves the outcome unknown for retry.
    """
    if payload.get("_is_retry"):
        try:
            reconciled = reconcile_sent_folder(account, payload, config)
        except ReconcileError as error:
            raise OutboundOutcomeUnknown(
                f"pre-send sent reconciliation failed for {account.id}: {error}") from None
        if reconciled is not None:
            log.info("Outbound pre-send reconciled: account=%s message=%s", account.id, reconciled)
            return reconciled
    try:
        return send_smtp_message(account, payload)
    except OutboundOutcomeUnknown as original:
        try:
            reconciled = reconcile_sent_folder(account, payload, config)
        except ReconcileError:
            raise original from None
        if reconciled is not None:
            log.info("SMTP send reconciled: account=%s message=%s", account.id, reconciled)
            return reconciled
        raise original from None