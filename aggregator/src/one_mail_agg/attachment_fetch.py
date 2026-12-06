"""Hydrate outbound attachment metadata into bytes from the local object store.

The Worker validates attachment metadata when it enqueues an outbound job; the
aggregator re-checks the same invariants and fetches the bytes from the
authenticated attachment storage service before any SMTP/Graph call. Fetching
before the send keeps attachment failures out of the irreversible send path:
a missing object is a permanent failure, while a storage transport error is
retryable.

Storage layout (matches ``storage_server.py`` and the uploader):

* key: ``unified/<43 base64url chars>``
* GET ``<attachment_storage_url>/<storage_key>`` with ``Authorization: Bearer``
* per-file limit 10 MiB, aggregate limit 15 MiB
"""
from __future__ import annotations

import logging
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

import requests

from .config import Config
from .smtp_sender import OutboundSendError

log = logging.getLogger("one-mail-agg")

MAX_ATTACHMENT_COUNT = 10
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_TOTAL_ATTACHMENT_BYTES = 15 * 1024 * 1024
_STOCK_REQUESTS_GET = requests.get
# (connect, read) seconds. The read timeout bounds a stalled stream; the hard
# byte cap below bounds how much a slow-but-steady stream can consume.
FETCH_TIMEOUT = (5, 60)
# A claim lease is 60s (worker/src/unified/outbound_jobs.ts: LEASE_MS). Report
# the result with at least this much lease left, and never let attachment I/O
# consume more than the remaining lease minus that reserve.
REPORT_RESERVE_SECONDS = 15.0
# Storage is a loopback service, so a 15 MiB fetch normally takes well under a
# second. Cap the whole fetch phase at 30s anyway: that leaves 30s of the lease
# for the SMTP/Graph call itself, which is where a large message actually spends
# time. An expired lease is reclaimed and re-sent by another worker, so being
# generous with fetch time at the cost of send time trades a cheap retry for a
# duplicate delivery.
MAX_FETCH_BUDGET_SECONDS = 30.0
_READ_CHUNK = 64 * 1024

# Same shape as the uploader/storage server. Exported so tests and callers do
# not re-derive the contract.
STORAGE_KEY_RE = re.compile(r"^unified/[A-Za-z0-9_-]{43}$")


class OutboundAttachmentUnavailable(OutboundSendError):
    """Attachment metadata or bytes are definitively unusable.

    Subclasses ``OutboundSendError`` so the outbound process layer reports it
    as a permanent ``failed`` outcome (never retried, never ``outcome_unknown``).
    """


class OutboundAttachmentFetchError(RuntimeError):
    """Attachment storage was temporarily unreachable or unhealthy (retryable)."""


def _clean_name(value) -> str:
    """A single safe attachment filename (never CR/LF, never empty)."""
    if not isinstance(value, str):
        raise OutboundAttachmentUnavailable("attachment name is not a string")
    text = "".join(
        char for char in value
        if char not in "\r\n" and ord(char) >= 0x20
    ).strip()
    return text or "attachment"


def _clean_mime_type(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise OutboundAttachmentUnavailable("attachment mime type is invalid")
    return value.strip()


def _validate_attachment(raw, index: int) -> dict:
    if not isinstance(raw, dict):
        raise OutboundAttachmentUnavailable(f"attachment #{index} is not an object")
    storage_key = raw.get("storage_key")
    if not isinstance(storage_key, str) or not STORAGE_KEY_RE.fullmatch(storage_key):
        raise OutboundAttachmentUnavailable(f"attachment #{index} has an invalid storage key")
    size = raw.get("size")
    if isinstance(size, bool) or not isinstance(size, int) or size < 0:
        raise OutboundAttachmentUnavailable(f"attachment #{index} has an invalid size")
    if size > MAX_ATTACHMENT_BYTES:
        raise OutboundAttachmentUnavailable(f"attachment #{index} exceeds the 10 MiB limit")
    name = _clean_name(raw.get("name"))
    # The documented contract uses mime_type; mimeType is accepted so the
    # aggregator stays compatible with the ingest-side metadata spelling.
    mime_type = _clean_mime_type(raw.get("mime_type", raw.get("mimeType")))
    return {
        "index": index,
        "name": name,
        "mime_type": mime_type,
        "size": size,
        "storage_key": storage_key,
    }


def _storage_base_url(config: Config) -> str:
    url = str(getattr(config, "attachment_storage_url", "") or "").strip().rstrip("/")
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").strip().lower()
        is_loopback = host in ("127.0.0.1", "localhost", "::1")
        allowed_scheme = parsed.scheme == "https" or (is_loopback and parsed.scheme == "http")
        valid = (allowed_scheme and host
                 and parsed.username is None and parsed.password is None
                 and not parsed.query and not parsed.fragment
                 and parsed.path in ("", "/"))
    except ValueError:
        valid = False
    if not valid:
        raise OutboundAttachmentUnavailable("attachment storage URL is not configured correctly")
    return url


def _storage_token(config: Config) -> str:
    path = str(getattr(config, "attachment_storage_token_file", "") or "").strip()
    try:
        token = Path(path).read_bytes().strip().decode("utf-8")
    except (OSError, UnicodeDecodeError) as error:
        # An operator may create/fix the token file between attempts, and the
        # Worker deletes attachment bytes on a terminal failure. Retrying only
        # costs a local read, so keep the job alive within the bounded budget
        # instead of burning the send and its files.
        raise OutboundAttachmentFetchError(
            "attachment storage token is not available yet") from error
    if not token:
        raise OutboundAttachmentFetchError("attachment storage token is empty")
    return token


def _fetch_deadline(lease_until_ms) -> float:
    """Absolute monotonic deadline for the whole attachment fetch phase.

    A claim lease is 60s and the result report needs the lease to still be
    active. Reserve ``REPORT_RESERVE_SECONDS`` and cap the fetch at
    ``MAX_FETCH_BUDGET_SECONDS`` so a slow object store can never delay the
    report past the lease. Nothing has been sent when this raises, so the job is
    safe to retry.
    """
    budget = MAX_FETCH_BUDGET_SECONDS
    if lease_until_ms is not None and not isinstance(lease_until_ms, bool):
        try:
            lease_until = float(lease_until_ms) / 1000.0
        except (TypeError, ValueError):
            lease_until = None
        if lease_until is not None:
            remaining = lease_until - time.time()
            budget = min(budget, remaining - REPORT_RESERVE_SECONDS)
    if budget < 1.0:
        raise OutboundAttachmentFetchError(
            "outbound job lease is too short to fetch attachments and still report")
    return time.monotonic() + budget


def _request_timeout(deadline: float) -> tuple[float, float]:
    """Bound a single GET by the remaining overall fetch budget."""
    remaining = max(0.001, deadline - time.monotonic())
    read = min(float(FETCH_TIMEOUT[1]), remaining)
    connect = min(float(FETCH_TIMEOUT[0]), read)
    return connect, read


def _check_deadline(deadline: float, index: int, name: str) -> None:
    if time.monotonic() >= deadline:
        raise OutboundAttachmentFetchError(
            f"attachment fetch budget exhausted for attachment #{index} ({name})")


def _fetch_bytes(base_url: str, token: str, attachment: dict, *, deadline: float) -> bytes:
    index = attachment["index"]
    name = attachment["name"]
    expected = attachment["size"]
    _check_deadline(deadline, index, name)
    req_headers = {"Authorization": f"Bearer {token}"}
    session = None
    try:
        if requests.get is not _STOCK_REQUESTS_GET:
            response = requests.get(
                f"{base_url}/{attachment['storage_key']}",
                headers=req_headers,
                timeout=_request_timeout(deadline),
                stream=True,
                allow_redirects=False,
            )
        else:
            session = requests.Session()
            session.trust_env = False
            session.headers["Accept-Encoding"] = "identity"
            response = session.get(
                f"{base_url}/{attachment['storage_key']}",
                headers=req_headers,
                timeout=_request_timeout(deadline),
                stream=True,
                allow_redirects=False,
            )
    except (requests.Timeout, requests.ConnectionError) as error:
        if session is not None:
            session.close()
        raise OutboundAttachmentFetchError(
            f"attachment storage unreachable for attachment #{index} ({name})") from error
    except requests.RequestException as error:
        if session is not None:
            session.close()
        raise OutboundAttachmentFetchError(
            f"attachment storage request failed for attachment #{index} ({name})") from error

    try:
        _check_deadline(deadline, index, name)
        status = response.status_code
        if status in (408, 429) or status >= 500:
            raise OutboundAttachmentFetchError(
                f"attachment storage is temporarily unavailable for attachment "
                f"#{index} ({name}) (HTTP {status})")
        if 400 <= status < 500:
            if status in (401, 403):
                # Credential rejection is permanent for this attempt but almost
                # always an operator configuration problem, so surface it in
                # logs without ever logging the bearer token.
                log.error("attachment storage rejected credentials for attachment "
                          "#%s (%s) (HTTP %s)", index, name, status)
            raise OutboundAttachmentUnavailable(
                f"attachment #{index} ({name}) is unavailable (HTTP {status})")
        if status != 200:
            raise OutboundAttachmentUnavailable(
                f"attachment #{index} ({name}) fetch returned HTTP {status}")

        resp_headers = getattr(response, "headers", None)
        if isinstance(resp_headers, dict) or (resp_headers is not None and hasattr(resp_headers, "get")):
            raw_cl = resp_headers.get("Content-Length")
            if raw_cl is not None:
                cl_str = str(raw_cl).strip()
                if not cl_str.isdigit():
                    raise OutboundAttachmentUnavailable(
                        f"attachment #{index} ({name}) returned invalid Content-Length")
                cl_val = int(cl_str)
                if cl_val > MAX_ATTACHMENT_BYTES or cl_val != expected:
                    raise OutboundAttachmentUnavailable(
                        f"attachment #{index} ({name}) Content-Length mismatch: got {cl_val}, expected {expected}")

        data = bytearray()
        try:
            for chunk in response.iter_content(chunk_size=_READ_CHUNK):
                _check_deadline(deadline, index, name)
                if not chunk:
                    continue
                data.extend(chunk)
                # Hard truncation: stop reading as soon as the declared size or
                # the per-file cap is exceeded, whatever the server claims.
                if len(data) > expected or len(data) > MAX_ATTACHMENT_BYTES:
                    raise OutboundAttachmentUnavailable(
                        f"attachment #{index} ({name}) is larger than its declared size")
                _check_deadline(deadline, index, name)
        except OutboundAttachmentUnavailable:
            raise
        except (requests.Timeout, requests.ConnectionError, requests.RequestException, OSError) as error:
            raise OutboundAttachmentFetchError(
                f"attachment storage stream failed for attachment #{index} ({name})") from error
    finally:
        response.close()
        if session is not None:
            session.close()

    if len(data) != expected:
        raise OutboundAttachmentUnavailable(
            f"attachment #{index} ({name}) size mismatch: got {len(data)} bytes, expected {expected}")
    return bytes(data)


def hydrate_outbound_attachments(
    payload: dict,
    config: Config,
    *,
    lease_until_ms: int | None = None,
) -> dict:
    """Return a copy of *payload* with fetched ``_attachment_blobs``.

    Metadata is validated before any network call. Empty/absent attachments
    leave the payload untouched so existing send paths are unaffected.
    Fetches stay strictly serial and share one overall deadline derived from
    the job lease, so the result can still be reported before the lease ends.
    """
    attachments = payload.get("attachments")
    if not attachments:
        return payload
    if not isinstance(attachments, list):
        raise OutboundAttachmentUnavailable("outbound attachments must be a list")
    if len(attachments) > MAX_ATTACHMENT_COUNT:
        raise OutboundAttachmentUnavailable(
            f"outbound attachments exceed the {MAX_ATTACHMENT_COUNT}-file limit")

    validated: list[dict] = []
    declared_total = 0
    for index, raw in enumerate(attachments):
        item = _validate_attachment(raw, index)
        declared_total += item["size"]
        if declared_total > MAX_TOTAL_ATTACHMENT_BYTES:
            raise OutboundAttachmentUnavailable("outbound attachments exceed the 15 MiB total limit")
        validated.append(item)
    if not validated:
        return payload

    deadline = _fetch_deadline(lease_until_ms)
    base_url = _storage_base_url(config)
    token = _storage_token(config)
    blobs: list[dict] = []
    fetched_total = 0
    for item in validated:
        data = _fetch_bytes(base_url, token, item, deadline=deadline)
        fetched_total += len(data)
        if fetched_total > MAX_TOTAL_ATTACHMENT_BYTES:
            raise OutboundAttachmentUnavailable("outbound attachments exceed the 15 MiB total limit")
        blobs.append({"name": item["name"], "mime_type": item["mime_type"], "data": data})

    return {**payload, "_attachment_blobs": blobs}
