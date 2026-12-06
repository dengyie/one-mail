"""Config, validation, pruning, and audit-ledger IO helpers for D1 backups."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import stat
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

log = logging.getLogger("one-mail-agg.d1_backup")

API_ORIGIN = "https://api.cloudflare.com"
POLL_FORMAT = "polling"

MAX_POLLS = 120
POLL_INTERVAL_SECONDS = 1.0
REQUEST_TIMEOUT = (10, 60)
DOWNLOAD_TIMEOUT = (10, 120)
DOWNLOAD_CHUNK_BYTES = 256 * 1024

MAX_API_RESPONSE_BYTES = 64 * 1024
MAX_DUMP_BYTES = 4 * 1024 * 1024 * 1024
MIN_DUMP_BYTES = 1024
MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024
GZIP_LEVEL = 6
RETRY_SECONDS = 30 * 60

DEFAULT_KEEP_DAILY = 7
DEFAULT_KEEP_WEEKLY = 4
DEFAULT_KEEP_MONTHLY = 6
DEFAULT_HOUR = 3
DEFAULT_MINUTE = 10

MAX_CONFIG_BYTES = 4096
MIN_TOKEN_LENGTH = 20
MAX_TOKEN_LENGTH = 4096

_ACCOUNT_ID_RE = re.compile(r"[a-fA-F0-9]{32}\Z")
_DATABASE_ID_RE = re.compile(r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}\Z")
_DAILY_RE = re.compile(r"\d{4}-\d{2}-\d{2}\.sql\.gz\Z")
_WEEKLY_RE = re.compile(r"\d{4}-W\d{2}\.sql\.gz\Z")
_MONTHLY_RE = re.compile(r"\d{4}-\d{2}\.sql\.gz\Z")
_CONFIG_KEYS = frozenset({
    "account_id", "database_id", "root", "keep_daily", "keep_weekly",
    "keep_monthly", "hour", "minute", "min_free_bytes",
})

TIERS = (
    ("daily", _DAILY_RE, "keep_daily"),
    ("weekly", _WEEKLY_RE, "keep_weekly"),
    ("monthly", _MONTHLY_RE, "keep_monthly"),
)


class BackupError(RuntimeError):
    """A safe, single-word failure code plus an optional non-secret detail."""

    def __init__(self, code: str, detail: str | None = None):
        self.code = code
        self.detail = detail
        super().__init__(code if detail is None else f"{code}: {detail}")


@dataclass(frozen=True)
class BackupSettings:
    account_id: str
    database_id: str
    root: Path
    token: str = field(repr=False)
    keep_daily: int = DEFAULT_KEEP_DAILY
    keep_weekly: int = DEFAULT_KEEP_WEEKLY
    keep_monthly: int = DEFAULT_KEEP_MONTHLY
    hour: int = DEFAULT_HOUR
    minute: int = DEFAULT_MINUTE
    min_free_bytes: int = MIN_FREE_BYTES

    def keep(self, tier: str) -> int:
        return {"daily": self.keep_daily, "weekly": self.keep_weekly,
                "monthly": self.keep_monthly}[tier]


@dataclass(frozen=True)
class BackupResult:
    ok: bool
    error: str | None = None
    files: tuple[str, ...] = ()
    removed: tuple[str, ...] = ()
    raw_bytes: int = 0
    bytes: int = 0
    sha256: str | None = None
    polls: int = 0


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Accept": "application/json"}


def _errors(body: dict) -> str:
    errors = body.get("errors")
    if isinstance(errors, list):
        messages = [str(item.get("message")) for item in errors
                    if isinstance(item, dict) and item.get("message")]
        if messages:
            return "; ".join(messages)[:200]
    return "no error detail"


def _detail(value) -> str:
    if isinstance(value, str):
        return value[:200]
    if value is None:
        return "no error detail"
    return json.dumps(value, sort_keys=True)[:200]


def _api_result(response, context: str) -> dict:
    if len(response.content) > MAX_API_RESPONSE_BYTES:
        raise BackupError("api_response_too_large", context)
    try:
        body = response.json()
    except ValueError as error:
        raise BackupError("api_non_json", f"{context}: HTTP {response.status_code}") from error
    if not isinstance(body, dict):
        raise BackupError("api_non_json", context)
    if body.get("success") is not True:
        raise BackupError("api_error", f"{context}: {_errors(body)}")
    result = body.get("result")
    if not isinstance(result, dict):
        raise BackupError("api_missing_result", context)
    return result


def _is_https(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    return (parsed.scheme == "https" and bool(parsed.hostname)
            and "." in (parsed.hostname or "")
            and parsed.username is None and parsed.password is None)


def _require_sql(head: bytes, raw_bytes: int) -> None:
    stripped = head.lstrip()
    if not stripped or stripped[:1] == b"<":
        raise BackupError("dump_not_sql")
    if raw_bytes < MIN_DUMP_BYTES:
        raise BackupError("dump_too_small", f"{raw_bytes} bytes")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _prepare_root(root: Path) -> None:
    for name, _pattern, _keep in TIERS:
        (root / name).mkdir(parents=True, exist_ok=True, mode=0o700)
        (root / name).chmod(0o700)


def _require_free_space(root: Path, min_free_bytes: int) -> None:
    free = shutil.disk_usage(root).free
    if free < min_free_bytes:
        raise BackupError("insufficient_disk_space", f"{free} < {min_free_bytes}")


def _link(source: Path, target: Path) -> str:
    """Expose one dump under a second tier name, sharing the inode when possible."""
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    part = target.with_name(target.name + ".part")
    part.unlink(missing_ok=True)
    try:
        os.link(source, part)
    except OSError:
        shutil.copyfile(source, part)
    part.chmod(0o600)
    os.replace(part, target)
    return f"{target.parent.name}/{target.name}"


def _prune_all(settings: BackupSettings) -> list[str]:
    removed = []
    for name, pattern, _keep in TIERS:
        removed.extend(_prune(settings.root / name, pattern, settings.keep(name)))
    return removed


def _prune(directory: Path, pattern: re.Pattern, keep: int) -> list[str]:
    if not directory.is_dir():
        return []
    removed = []
    for path in directory.iterdir():
        if path.name.endswith(".part"):
            path.unlink(missing_ok=True)
    names = sorted((path.name for path in directory.iterdir()
                    if path.is_file() and pattern.match(path.name)), reverse=True)
    for name in names[keep:]:
        (directory / name).unlink(missing_ok=True)
        removed.append(f"{directory.name}/{name}")
    return removed


def _record(root: Path, now: datetime, **entry) -> None:
    line = json.dumps({"at": now.isoformat(timespec="seconds"), **entry},
                      sort_keys=True, separators=(",", ":")) + "\n"
    path = root / "runs.jsonl"
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(descriptor, "a", encoding="utf-8") as handle:
            handle.write(line)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as error:
        log.warning("could not append %s: %s", path, type(error).__name__)


def _read_config(path: Path) -> dict:
    if not path.is_file():
        raise BackupError("config_missing", str(path))
    size = path.stat().st_size
    if size > MAX_CONFIG_BYTES:
        raise BackupError("config_too_large", f"{size} bytes")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, UnicodeDecodeError) as error:
        raise BackupError("config_not_json", str(path)) from error
    if not isinstance(raw, dict):
        raise BackupError("config_not_object")
    return raw


def _read_token(path: Path) -> str:
    if os.name == "posix":
        try:
            mode = stat.S_IMODE(path.stat().st_mode)
        except OSError as error:
            raise BackupError("token_file_unreadable", str(path)) from error
        if mode & 0o077:
            raise BackupError("token_file_permissions", "must not be group/world accessible")
    try:
        raw = path.read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError) as error:
        raise BackupError("token_file_unreadable", str(path)) from error
    if not MIN_TOKEN_LENGTH <= len(raw) <= MAX_TOKEN_LENGTH:
        raise BackupError("token_invalid", "unexpected length")
    if any(character.isspace() or ord(character) < 33 or ord(character) > 126
           for character in raw):
        raise BackupError("token_invalid", "contains a non-printable character")
    return raw


def _require_string(raw: dict, key: str) -> str:
    value = raw.get(key)
    if not isinstance(value, str) or not value.strip():
        raise BackupError("invalid_config_value", key)
    return value.strip()


def _bounded_int(raw: dict, key: str, default: int, low: int, high: int) -> int:
    value = raw.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise BackupError("invalid_config_value", f"{key} must be an integer in [{low}, {high}]")
    return value
