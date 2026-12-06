"""Pure IMAP/Graph identity, COPYUID parsing, and projection helpers for mutations."""
from __future__ import annotations

import re

from .config import AccountConfig
from .graph_source import GRAPH_IMMUTABLE_PREFER, graph_source_key
from .imap_base import make_imap_uid

_COPYUID_RE = re.compile(r"(?:^|\[)COPYUID\s+(\d+)\s+([0-9:,]+)\s+([0-9:,]+)(?:\]|$)", re.IGNORECASE)
_MAX_UID_SET_EXPANSION = 1000


class MutationUnsupported(RuntimeError):
    pass


class MutationIdentityError(RuntimeError):
    pass


class MutationOutcomeUnknown(RuntimeError):
    """A location-changing provider call may have committed but cannot be proven yet."""


def _imap_identity(job: dict) -> tuple[str, int, int]:
    folder = str(job.get("source_folder") or "").strip()
    source_key = str(job.get("source_key") or "").strip()
    if not folder or not source_key:
        raise MutationIdentityError("missing IMAP folder/source_key")
    try:
        _prefix, uidvalidity_raw, uid_raw = source_key.rsplit(":", 2)
        uidvalidity = int(uidvalidity_raw)
        uid = int(uid_raw)
    except (ValueError, TypeError):
        raise MutationIdentityError("invalid IMAP source identity") from None
    if uidvalidity <= 0 or uid <= 0:
        raise MutationIdentityError("invalid IMAP UIDVALIDITY/UID")
    return folder, uidvalidity, uid


def _require_imap_capability(client, capability: str) -> None:
    if not client.has_capability(capability):
        raise MutationUnsupported(f"IMAP server does not support required {capability} capability")


def _expand_uid_set(value: str) -> list[int]:
    out: list[int] = []
    for part in value.split(","):
        if ":" in part:
            start_raw, end_raw = part.split(":", 1)
            start, end = int(start_raw), int(end_raw)
            step = 1 if end >= start else -1
            size = abs(end - start) + 1
            if size > _MAX_UID_SET_EXPANSION or len(out) + size > _MAX_UID_SET_EXPANSION:
                raise MutationIdentityError("IMAP COPYUID response is unexpectedly large")
            out.extend(range(start, end + step, step))
        else:
            out.append(int(part))
        if len(out) > _MAX_UID_SET_EXPANSION:
            raise MutationIdentityError("IMAP COPYUID response is unexpectedly large")
    if any(uid <= 0 for uid in out):
        raise MutationIdentityError("IMAP COPYUID contains invalid UID")
    return out


def _parse_copyuid(response, source_uid: int) -> tuple[int, int] | None:
    if response is None:
        return None
    text = response.decode("ascii", errors="replace") if isinstance(response, bytes) else str(response)
    match = _COPYUID_RE.search(text)
    if not match:
        return None
    uidvalidity = int(match.group(1))
    source_uids = _expand_uid_set(match.group(2))
    destination_uids = _expand_uid_set(match.group(3))
    if uidvalidity <= 0 or len(source_uids) != len(destination_uids):
        raise MutationIdentityError("invalid IMAP COPYUID mapping")
    try:
        index = source_uids.index(source_uid)
    except ValueError:
        raise MutationIdentityError("IMAP COPYUID omitted moved source UID") from None
    return uidvalidity, destination_uids[index]


def _imap_target_message_matches(client, job: dict, target_folder: str) -> tuple[int, list[int]]:
    message_id = str(job.get("message_id_header") or "").strip()
    if not message_id:
        raise MutationIdentityError("IMAP move recovery requires Message-ID")
    selected = client.select_folder(target_folder, readonly=False)
    uidvalidity = int(selected[b"UIDVALIDITY"])
    if uidvalidity <= 0:
        raise MutationIdentityError("invalid target IMAP UIDVALIDITY")
    matches = [int(uid) for uid in client.search(["HEADER", "Message-ID", message_id], charset=None)]
    if any(uid <= 0 for uid in matches):
        raise MutationIdentityError("invalid target IMAP UID")
    return uidvalidity, matches


def _imap_recover_moved_message(client, job: dict, target_folder: str) -> tuple[int, int]:
    uidvalidity, matches = _imap_target_message_matches(client, job, target_folder)
    if len(matches) != 1:
        raise MutationIdentityError(
            f"IMAP move recovery expected exactly one target Message-ID match, found {len(matches)}")
    return uidvalidity, matches[0]


def _imap_assert_move_target_absent(client, job: dict, target_folder: str) -> None:
    _uidvalidity, matches = _imap_target_message_matches(client, job, target_folder)
    if matches:
        raise MutationIdentityError(
            f"IMAP move target already contains {len(matches)} matching Message-ID message(s)")


def _imap_move_projection(
    account: AccountConfig,
    target_folder: str,
    uidvalidity: int,
    uid: int,
) -> dict:
    return {
        "source_folder": target_folder,
        "source_folder_id": None,
        "source_key": make_imap_uid(account.id, account.host, target_folder, uidvalidity, uid),
    }


def _scope_token(scope: str) -> str:
    return scope.strip().lower().rstrip("/")


def _graph_scope_allows_write(oauth: dict) -> bool:
    """Fail early only when the stored scope explicitly proves read-only Graph access."""
    raw = str(oauth.get("scope") or "").strip()
    if not raw:
        return True
    tokens = {_scope_token(token) for token in raw.split() if token.strip()}
    if any(token == "mail.readwrite" or token.endswith("/mail.readwrite") for token in tokens):
        return True
    if any(token == "mail.read" or token.endswith("/mail.read") for token in tokens):
        return False
    return True


def _graph_headers(access_token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Prefer": GRAPH_IMMUTABLE_PREFER,
    }


def _graph_move_projection(account: AccountConfig, job: dict, body: dict) -> dict:
    message_id = str(job.get("provider_message_id") or "").strip()
    returned_id = str(body.get("id") or "").strip()
    if not returned_id or returned_id != message_id:
        raise MutationIdentityError("Graph move did not preserve ImmutableId")
    target_folder = str(job.get("target_folder") or "").strip()
    target_folder_id = str(body.get("parentFolderId") or "").strip()
    if not target_folder or not target_folder_id:
        raise MutationIdentityError("Graph move result missing target folder identity")
    expected_target_id = str(job.get("target_folder_id") or "").strip()
    if not expected_target_id or target_folder_id != expected_target_id:
        raise MutationIdentityError("Graph move result does not match requested destination")
    return {
        "source_folder": target_folder,
        "source_folder_id": target_folder_id,
        "source_key": graph_source_key(account, message_id),
        "provider_message_id": returned_id,
    }
