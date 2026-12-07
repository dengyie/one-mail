"""OAuth2 / XOAUTH2 / Graph send adapters for external-account outbound mail.

Gmail and Outlook/Hotmail/Microsoft 365 use OAuth2 refresh-token exchange +
XOAUTH2 SMTP auth. Graph-based mailboxes send through
POST /me/sendMail.

Every adapter follows the same contract as smtp_sender.py: return
provider_message_id on success, raise classified exceptions for the
process-outbound layer to map to report statuses.
"""
from __future__ import annotations

import base64
import json
import logging
import re
import smtplib
import time
import uuid
from datetime import datetime

import requests

from .config import AccountConfig
from .graph_source import graph_access_token, GRAPH_IMMUTABLE_PREFER
from .oauth import (
    gmail_access_token,
    msa_smtp_access_token,
    normalize_provider,
    outlook_access_token,
    outlook_smtp_access_token,
)
from .smtp_sender import (
    OutboundIdentityError,
    OutboundOutcomeUnknown,
    OutboundSendError,
    OutboundUnsupported,
    ReconcileError,
    build_outbound_mime,
    classify_smtp_failures,
    classify_smtp_refused,
    connect_smtp,
    connect_smtp as _STOCK_CONNECT_SMTP,
    reconcile_sent_folder,
)
from .token_store import (
    acquire_redemption_lock,
    make_rotated_callback,
    redemption_lock,
    refresh_rt_from_config,
)
from .transport_retry import request_with_proxy_fallback

log = logging.getLogger("one-mail-agg")

# Gmail supports XOAUTH2 on port 587 (STARTTLS required). Port 465 is not
# supported for XOAUTH2 by Gmail.
from .oauth_send_helpers import (
    _GMAIL_THREAD_RE,
    _MESSAGE_ID_RE,
    _SCOPE_READ,
    _SCOPE_READWRITE,
    _SCOPE_SEND,
    _decode_xoauth2_challenge,
    _graph_scope_allows_send,
    _rfc822msgid_query,
    _scope_token,
    build_gmail_multipart_body,
    gmail_send_body,
    gmail_thread_id,
)

_GMAIL_SMTP = ("smtp.gmail.com", 587, False)
_OUTLOOK_SMTP = ("smtp-mail.outlook.com", 587, False)


def _xoauth2_auth(client, username: str, access_token: str) -> None:
    """Perform SMTP XOAUTH2 authentication (RFC 7628).

    Sequence: ``AUTH XOAUTH2 <base64>`` answers 334 (challenge) or 235
    (immediate success). Microsoft's SMTP endpoint answers 235 outright;
    Gmail answers 334 with an empty challenge, which the client must finish
    with an empty line before the 235 arrives. A non-empty 334 challenge is
    the provider's error payload and must be surfaced as an auth rejection.
    """
    auth_string = f"user={username}\x01auth=Bearer {access_token}\x01\x01"
    encoded = base64.b64encode(auth_string.encode()).decode()
    code, resp = client.docmd("AUTH", "XOAUTH2 " + encoded)
    if code == 235:
        return
    if code == 334:
        detail = _decode_xoauth2_challenge(resp)
        if not detail:
            code, resp = client.docmd("")
            if code == 235:
                return
            detail = _decode_xoauth2_challenge(resp) or str(resp)
        else:
            # Consume the exchange so the connection is not left mid-auth.
            try:
                client.docmd("")
            except Exception:
                pass
        raise OutboundIdentityError(f"XOAUTH2 auth rejected: {detail}")
    detail = _decode_xoauth2_challenge(resp) or repr(resp)
    raise OutboundIdentityError(f"XOAUTH2 auth rejected ({code}): {detail}")


def _send_smtp_xoauth(
    account: AccountConfig,
    payload: dict,
    config,
    token_fn,
    provider_label: str,
    access_token: str | None = None,
) -> str | None:
    """Shared XOAUTH2 SMTP send path used by both Gmail and Outlook.

    `access_token` lets a Gmail reply that already refreshed a token for the
    API lookup reuse it, instead of exchanging the refresh token a second time.
    """
    host, port, use_ssl = account.resolve_smtp_endpoint()
    if not host:
        host, port, use_ssl = _GMAIL_SMTP if provider_label == "gmail" else _OUTLOOK_SMTP
    policy = getattr(account, "proxy_policy", "auto")
    if access_token is None:
        if not account.oauth:
            raise OutboundIdentityError(f"{provider_label} account {account.id} has no OAuth config")

        on_rotated = make_rotated_callback(
            config if (config is not None and (config.config_path or account.user_managed)) else None,
            account,
        )
        with acquire_redemption_lock(redemption_lock, account.id):
            refresh_rt_from_config(config, account)
            access_token = token_fn(account.oauth or {}, on_rotated)

    msg = build_outbound_mime(payload)
    client = None
    try:
        client = (connect_smtp(host, port, use_ssl, proxy_policy=policy)
                  if connect_smtp is _STOCK_CONNECT_SMTP
                  else connect_smtp(host, port, use_ssl))
        _xoauth2_auth(client, account.username, access_token)
        failures = client.send_message(msg, account.username, payload.get("to_addr") or "")
        if failures:
            raise classify_smtp_failures(failures, f"{provider_label} SMTP")
    except (OutboundIdentityError, OutboundSendError, OutboundOutcomeUnknown):
        raise
    except (smtplib.SMTPAuthenticationError, smtplib.SMTPHeloError) as error:
        raise OutboundIdentityError(f"{provider_label} SMTP auth/HELO failed for {account.id}: {error}") from error
    except (smtplib.SMTPSenderRefused, smtplib.SMTPRecipientsRefused, smtplib.SMTPDataError) as error:
        raise classify_smtp_refused(account.id, error, f"{provider_label} SMTP") from error
    except OSError as error:
        raise OutboundOutcomeUnknown(
            f"{provider_label} SMTP transport lost for {account.id}: {error}") from error
    except Exception as error:
        raise OutboundOutcomeUnknown(
            f"{provider_label} SMTP send outcome is unknown for {account.id}: {error}") from error
    finally:
        if client is not None:
            try:
                client.quit()
            except Exception:
                pass
    return None


_GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"
_GMAIL_UPLOAD_SEND_URL = "https://www.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart"
_GMAIL_LIST_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages"
_GMAIL_MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024


def _gmail_access(account: AccountConfig, config) -> str:
    if not account.oauth:
        raise OutboundIdentityError(f"gmail account {account.id} has no OAuth config")
    on_rotated = make_rotated_callback(
        config if (config is not None and (config.config_path or account.user_managed)) else None,
        account,
    )
    with acquire_redemption_lock(redemption_lock, account.id):
        refresh_rt_from_config(config, account)
        return gmail_access_token(account.oauth or {}, on_rotated)


def lookup_gmail_thread_id(access_token: str, message_id: str) -> str | None:
    """Resolve a Gmail threadId from an RFC822 Message-ID.

    Used when the original mail was synced before X-GM-THRID was stored.
    None means Gmail returned zero or more than one match; only that miss may
    fall back to SMTP. Timeout, connection errors, 429, and 5xx raise
    OutboundOutcomeUnknown. 401/403 raise OutboundUnsupported. Neither is a miss.
    The returned threadId is the API's hex id and is not converted again.
    """
    query = _rfc822msgid_query(message_id)
    if not query:
        return None
    try:
        response = request_with_proxy_fallback(
            requests.get,
            _GMAIL_LIST_URL,
            headers={"Authorization": f"Bearer {access_token}"},
            params={"q": query, "maxResults": 2, "includeSpamTrash": "true"},
            timeout=30,
        )
        response.raise_for_status()
        messages = response.json().get("messages") or []
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else 0
        if status in (401, 403):
            raise OutboundUnsupported(
                f"Gmail thread lookup forbidden (HTTP {status}); "
                "reconnect the account if the grant lacks Gmail API access"
            ) from error
        if status in (408, 429) or status >= 500:
            raise OutboundOutcomeUnknown(
                f"Gmail thread lookup transient error HTTP {status}: {error}") from error
        raise OutboundSendError(
            f"Gmail thread lookup rejected HTTP {status}: {error}") from error
    except (requests.Timeout, requests.ConnectionError) as error:
        raise OutboundOutcomeUnknown(
            f"Gmail thread lookup did not complete: {error}") from error
    except requests.RequestException as error:
        raise OutboundOutcomeUnknown(
            f"Gmail thread lookup outcome is unknown: {error}") from error
    if len(messages) != 1 or not isinstance(messages[0], dict):
        return None
    thread_id = messages[0].get("threadId")
    if not isinstance(thread_id, str):
        return None
    text = thread_id.strip().lower()
    return text if _GMAIL_THREAD_RE.fullmatch(text) else None


def send_gmail_api(account: AccountConfig, payload: dict, config, access_token: str) -> str | None:
    """Send through Gmail API so the reply stays in the original Gmail thread.

    A 403 means the stored grant cannot call the API (scope was granted before
    send was required). That is a permanent capability gap, not a transient
    failure, so it is classified as unsupported rather than retried forever.
    """
    try:
        mime_bytes = build_outbound_mime(payload).as_bytes()
        thread_id = gmail_thread_id(payload)
        use_multipart = bool(payload.get("_attachment_blobs")) or len(mime_bytes) > _GMAIL_MULTIPART_THRESHOLD_BYTES
        if use_multipart:
            content_type, multipart_body = build_gmail_multipart_body(thread_id, mime_bytes)
            response = request_with_proxy_fallback(
                requests.post,
                _GMAIL_UPLOAD_SEND_URL,
                headers={"Authorization": f"Bearer {access_token}", "Content-Type": content_type},
                data=multipart_body,
                timeout=30,
            )
        else:
            body_json = gmail_send_body(payload, mime=mime_bytes)
            response = request_with_proxy_fallback(
                requests.post,
                _GMAIL_SEND_URL,
                headers={"Authorization": f"Bearer {access_token}", "Content-Type": "application/json"},
                json=body_json,
                timeout=30,
            )
        response.raise_for_status()
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else 0
        if status in (401, 403):
            raise OutboundUnsupported(
                f"Gmail API send forbidden for {account.id} (HTTP {status}); "
                "reconnect the account if the grant lacks Gmail API access"
            ) from error
        if status in (408, 429) or status >= 500:
            raise OutboundOutcomeUnknown(
                f"Gmail API send transient error HTTP {status}: {error}") from error
        raise OutboundSendError(
            f"Gmail API send rejected HTTP {status}: {error}") from error
    except (requests.Timeout, requests.ConnectionError) as error:
        raise OutboundOutcomeUnknown(
            f"Gmail API send request lost for {account.id}: {error}") from error
    except requests.RequestException as error:
        raise OutboundOutcomeUnknown(
            f"Gmail API send outcome is unknown for {account.id}: {error}") from error
    try:
        message_id = response.json().get("id")
    except ValueError:
        message_id = None
    return str(message_id) if message_id else None


def send_gmail(account: AccountConfig, payload: dict, config) -> str | None:
    """Send one message as a Gmail account.

    Replies that already know a Gmail threadId (or can resolve one from the
    parent RFC822 Message-ID) go through users.messages.send so Gmail keeps
    them in the original thread. Everything else stays on XOAUTH2 SMTP, which
    is the path new mail and non-thread replies already use.
    """
    thread_id = gmail_thread_id(payload)
    in_reply_to = payload.get("in_reply_to")
    needs_api = bool(thread_id) or (isinstance(in_reply_to, str) and in_reply_to.strip())
    if not needs_api:
        return _send_smtp_xoauth(account, payload, config, gmail_access_token, "gmail")
    access_token = _gmail_access(account, config)
    if not thread_id and isinstance(in_reply_to, str):
        # lookup raises on transport/auth failure. Only a genuine empty result
        # (None) may leave the Gmail thread and send through SMTP.
        resolved = lookup_gmail_thread_id(access_token, in_reply_to)
        if not resolved:
            return _send_smtp_xoauth(
                account, payload, config, gmail_access_token, "gmail", access_token,
            )
        payload = {**payload, "provider_thread_id": resolved}
    return send_gmail_api(account, payload, config, access_token)


def send_outlook_smtp(account: AccountConfig, payload: dict, config) -> str | None:
    """Send one message as an Outlook/Hotmail account via XOAUTH2 SMTP.

    Uses smtp-mail.outlook.com:587 with STARTTLS. Consumer (Hotmail/Outlook.com)
    accounts go through the /consumers tenant; organizational accounts use
    /common. The choice is made by the token_fn passed in — see oauth.py for
    the distinction.
    """
    # Route by the OAuth provider (same signal the read path uses), not just the
    # source: an organizational mailbox stored as imap_outlook carries a
    # confidential-client token from /common, while MSA consumer accounts need
    # the SMTP.Send-scoped /consumers token. The IMAP-scoped reader token is not
    # accepted by smtp-mail.outlook.com (XOAUTH2 would fail 535/401).
    source = str(account.source or "").strip().lower()
    provider = normalize_provider((account.oauth or {}).get("provider"))
    if provider == "msa" or (provider is None and source in ("msa", "imap_outlook")):
        token_fn = msa_smtp_access_token
    else:
        token_fn = outlook_smtp_access_token
    return _send_smtp_xoauth(account, payload, config, token_fn, "outlook")


def send_graph(account: AccountConfig, payload: dict, config) -> str | None:
    """Send one message through Microsoft Graph's sendMail endpoint.

    Requires the Mail.Send delegated permission on the account's OAuth scope —
    most existing IMAP-only cards will not have this and will need a re-auth
    flow to add the scope (see docs/send-mail-external-accounts.md §2.6).

    Returns the Graph ImmutableId of the sent message when saveToSentItems
    successfully creates it, or None if the provider does not expose it.
    """
    if not account.oauth:
        raise OutboundIdentityError(f"Graph account {account.id} has no OAuth config")
    # Defense-in-depth: the Worker refuses attachment jobs for Graph accounts,
    # and execute_outbound blocks before hydration. Never silently drop bytes.
    if payload.get("attachments") or payload.get("_attachment_blobs"):
        raise OutboundUnsupported(
            f"Microsoft Graph send does not support attachments for {account.id}")
    if not _graph_scope_allows_send(account.oauth):
        raise OutboundUnsupported(
            "Microsoft Graph account has a read-only scope; "
            "reconnect it with Mail.ReadWrite or Mail.Send to send mail")
    with acquire_redemption_lock(redemption_lock, account.id):
        refresh_rt_from_config(config, account)
        access_token = graph_access_token(
            account.oauth,
            make_rotated_callback(
                config if (config is not None and (config.config_path or account.user_managed)) else None,
                account,
            ),
        )
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Prefer": GRAPH_IMMUTABLE_PREFER,
    }
    is_html = bool(payload.get("is_html") or payload.get("body_html"))
    content = payload.get("body_html") if is_html else (payload.get("body_text") or "")
    message_body = {
        "subject": str(payload.get("subject") or ""),
        "body": {
            "contentType": "html" if is_html else "text",
            "content": content,
        },
        "toRecipients": [{
            "emailAddress": {
                "address": payload.get("to_addr") or "",
                "name": payload.get("to_name") or "",
            },
        }],
    }
    graph_body = {
        "message": message_body,
        "saveToSentItems": True,
    }
    try:
        response = request_with_proxy_fallback(
            requests.post,
            "https://graph.microsoft.com/v1.0/me/sendMail",
            headers=headers,
            json=graph_body,
            timeout=30,
        )
        response.raise_for_status()
    except requests.HTTPError as error:
        status = error.response.status_code if error.response is not None else 0
        if status == 403:
            raise OutboundUnsupported(f"Graph sendMail forbidden (scope or policy): {error}") from error
        if status == 408 or status == 429 or status >= 500:
            raise OutboundOutcomeUnknown(
                f"Graph sendMail transient error HTTP {status}: {error}") from error
        raise OutboundSendError(
            f"Graph sendMail rejected HTTP {status}: {error}") from error
    except (requests.Timeout, requests.ConnectionError) as error:
        raise OutboundOutcomeUnknown(
            f"Graph sendMail request lost for {account.id}: {error}") from error
    except requests.RequestException as error:
        raise OutboundOutcomeUnknown(
            f"Graph sendMail outcome is unknown for {account.id}: {error}") from error
    # sendMail returns 202 Accepted with no body on success, so no
    # provider_message_id is available synchronously. The caller can reconcile
    # the Sent Items folder if needed.
    return None


def reconcile_graph_sent(
    account: AccountConfig,
    payload: dict,
    config,
    *,
    window_seconds: int = 300,
) -> str | None:
    """Reconcile a Graph sendMail by querying the account's Sent Items folder.

    Graph sendMail returns 202 with no message id, so a timeout after the
    request leaves the outcome ambiguous. This queries the most recent Sent
    Items messages and matches on subject + sent time, mirroring the IMAP
    sent-folder reconciliation. Returns the ImmutableId when exactly one match
    is found, None when none/ambiguous, and raises ReconcileError on transient
    failures.
    """
    subject = str(payload.get("subject") or "").strip().lower()
    expected_to = str(payload.get("to_addr") or "").strip().lower()
    with acquire_redemption_lock(redemption_lock, account.id):
        refresh_rt_from_config(config, account)
        access_token = graph_access_token(
            account.oauth,
            make_rotated_callback(
                config if (config is not None and (config.config_path or account.user_managed)) else None,
                account,
            ),
        )
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Prefer": GRAPH_IMMUTABLE_PREFER,
    }
    params = {
        "$top": 10,
        "$orderby": "sentDateTime desc",
        "$select": "id,subject,sentDateTime,toRecipients",
    }
    try:
        response = request_with_proxy_fallback(
            requests.get,
            "https://graph.microsoft.com/v1.0/me/mailFolders/SentItems/messages",
            headers=headers,
            params=params,
            timeout=30,
        )
        response.raise_for_status()
        items = response.json().get("value", [])
    except (requests.Timeout, requests.ConnectionError, requests.RequestException) as error:
        raise ReconcileError(
            f"Graph Sent Items reconciliation failed for {account.id}: {error}") from error

    now = time.time()
    matches: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if subject and str(item.get("subject") or "").strip().lower() != subject:
            continue
        recipients = item.get("toRecipients")
        if expected_to and isinstance(recipients, list) and recipients:
            addrs = {
                str((r.get("emailAddress") or {}).get("address") or "").strip().lower()
                for r in recipients if isinstance(r, dict)
            }
            if expected_to not in addrs:
                continue
        sent = item.get("sentDateTime")
        if sent is not None:
            try:
                ts = datetime.fromisoformat(str(sent)).timestamp()
            except (TypeError, ValueError):
                continue
            if abs(now - ts) > window_seconds:
                continue
        immutable_id = item.get("id")
        if immutable_id:
            matches.append(str(immutable_id))
        if len(matches) >= 2:
            break  # ambiguous — stop early
    if len(matches) == 1:
        return matches[0]
    return None


def send_oauth_with_reconcile(
    account: AccountConfig,
    payload: dict,
    config,
) -> str | None:
    """Send an OAuth-backed outbound mail and reconcile an ambiguous outcome.

    Gmail/Outlook XOAUTH2 sends reconcile through the provider's IMAP Sent
    folder (they always have IMAP access); pure-Graph mailboxes reconcile
    through Graph's Sent Items. Mirrors send_with_reconcile for the OAuth path.
    """
    source = str(account.source or "").strip().lower()
    if payload.get("_is_retry"):
        try:
            if source == "graph_outlook":
                reconciled = reconcile_graph_sent(account, payload, config)
            else:
                reconciled = reconcile_sent_folder(account, payload, config)
        except ReconcileError as error:
            raise OutboundOutcomeUnknown(
                f"pre-send OAuth reconciliation failed for {account.id}: {error}") from None
        if reconciled is not None:
            log.info("OAuth pre-send reconciled: account=%s message=%s", account.id, reconciled)
            return reconciled
    try:
        return send_outbound_oauth(account, payload, config)
    except OutboundOutcomeUnknown as original:
        try:
            if source == "graph_outlook":
                reconciled = reconcile_graph_sent(account, payload, config)
            else:
                reconciled = reconcile_sent_folder(account, payload, config)
        except ReconcileError:
            raise original from None
        if reconciled is not None:
            log.info("OAuth send reconciled: account=%s message=%s", account.id, reconciled)
            return reconciled
        raise original from None


def send_outbound_oauth(
    account: AccountConfig,
    payload: dict,
    config,
) -> str | None:
    """Dispatcher for OAuth-based outbound sends: Gmail, Outlook SMTP, or Graph.

    Provider selection is based on account.source (the same taxonomy used by
    the Worker's providerForAccountSource).
    """
    source = str(account.source or "").strip().lower()
    if source == "imap_gmail":
        return send_gmail(account, payload, config)
    if source in ("imap_outlook", "msa"):
        return send_outlook_smtp(account, payload, config)
    if source == "graph_outlook":
        return send_graph(account, payload, config)
    raise OutboundUnsupported(
        f"unknown OAuth send provider for account {account.id} (source={source})")