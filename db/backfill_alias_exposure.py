#!/usr/bin/env python3
"""Quota-guarded, resumable driver for the email alias exposure backfill.

``POST /admin/unified/backfill/alias`` fills ``emails.recipient_addrs_json``,
``emails.delivered_to`` and ``emails.alias_addr`` for rows stored before the
alias exposure release. The endpoint is idempotent and cursor paginated, but a
full pass writes ~30k rows into the primary D1, which shares the free-tier
100,000 rows/day write budget with normal mail ingest. This driver therefore:

* refuses to start when ``/admin/d1_quota`` already reports the primary
  database above ``--write-pct-max`` / ``--read-pct-max`` (fail closed when the
  reading is missing, so an unreadable quota never authorises writes);
* walks pages with the resumable cursor and persists progress to a state file
  after every page, so an interrupted run resumes instead of restarting;
* re-reads the quota every ``--check-every`` pages and pauses when the ceiling
  is reached, leaving headroom for ongoing ingest;
* caps each invocation at ``--max-rows`` so a scheduled run consumes a known
  slice of the budget;
* retries a page once when a shard reports ``degraded``, then fails loudly
  rather than silently skipping that shard's rows.

Transport is ``curl`` rather than urllib because the production hostname is
reached through the operator machine's TUN proxy. The admin password is read
from ``ONE_MAIL_ADMIN_PW`` only, never from argv, so it does not leak into
shell history or process listings.

Exit codes: 0 done, 2 quota blocked before start, 3 quota paused mid-run,
4 shard still degraded, 5 row cap reached, 6 HTTP/transport failure,
64 bad invocation.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

EXIT_OK = 0
EXIT_QUOTA = 2
EXIT_PAUSED = 3
EXIT_DEGRADED = 4
EXIT_CAPPED = 5
EXIT_HTTP = 6
EXIT_USAGE = 64

DEFAULT_BASE_URL = "https://mail-api.mangoqwq.com"
DEFAULT_STATE = Path.home() / ".one-mail" / "backfill-alias-state.json"
BACKFILL_PATH = "/admin/unified/backfill/alias"
QUOTA_PATH = "/admin/d1_quota"
DEGRADED_RETRY_DELAY_SECONDS = 2


class HttpError(RuntimeError):
    def __init__(self, status: int, body: str) -> None:
        super().__init__(f"HTTP {status}: {body[:400]}")
        self.status = status
        self.body = body


def curl_json(
    method: str,
    url: str,
    headers: dict[str, str],
    payload: dict[str, Any] | None = None,
    timeout: int = 120,
) -> dict[str, Any]:
    command = ["curl", "-sS", "-m", str(timeout), "-X", method, "-w", "\n%{http_code}", url]
    body: str | None = None
    if payload is not None:
        body = json.dumps(payload)
        command += ["-H", "content-type: application/json", "--data-binary", "@-"]
    header_file: str | None = None
    try:
        if headers:
            fd, header_file = tempfile.mkstemp(prefix="backfill-hdr-", suffix=".cfg")
            try:
                os.chmod(header_file, 0o600)
            except OSError:
                pass
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                for key, value in headers.items():
                    escaped = str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\r", "").replace("\n", "")
                    handle.write(f'-H "{key}: {escaped}"\n')
            command += ["-K", header_file]
        completed = subprocess.run(command, input=body, capture_output=True, text=True)
    finally:
        if header_file:
            try:
                os.unlink(header_file)
            except OSError:
                pass
    if completed.returncode != 0:
        raise HttpError(0, completed.stderr.strip() or "curl failed")
    raw, _, status_text = completed.stdout.rpartition("\n")
    try:
        status = int(status_text)
    except ValueError as exc:
        raise HttpError(0, f"unparseable curl output: {completed.stdout[:200]}") from exc
    if not 200 <= status < 300:
        raise HttpError(status, raw)
    if not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HttpError(status, f"invalid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise HttpError(status, f"expected a JSON object, got {type(parsed).__name__}")
    return parsed


def read_primary_quota(base_url: str, headers: dict[str, str]) -> dict[str, Any]:
    """Return the primary database quota entry, or raise when it is unreadable."""
    body = curl_json("GET", f"{base_url}{QUOTA_PATH}", headers, timeout=30)
    entries = body.get("d1Quotas")
    entry: Any = None
    if isinstance(entries, list):
        entry = next(
            (item for item in entries if isinstance(item, dict) and item.get("shard_id") == "primary"),
            None,
        )
    if entry is None:
        top = body.get("d1Quota")
        if isinstance(top, dict) and top.get("shard_id") == "primary":
            entry = top
    if not isinstance(entry, dict):
        raise HttpError(0, "quota response has no primary database entry")

    def pct(key: str) -> float:
        value = entry.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise HttpError(0, f"quota entry has no numeric {key}")
        return float(value)

    return {
        "utc_date": entry.get("utc_date"),
        "rows_read": entry.get("rows_read"),
        "rows_written": entry.get("rows_written"),
        "rows_read_pct": pct("rows_read_pct"),
        "rows_written_pct": pct("rows_written_pct"),
    }


def within_budget(quota: dict[str, Any], write_pct_max: float, read_pct_max: float) -> bool:
    return quota["rows_written_pct"] < write_pct_max and quota["rows_read_pct"] < read_pct_max


def empty_state() -> dict[str, Any]:
    return {
        "local_cursor": "",
        "shards": {},
        "processed_total": 0,
        "updated_total": 0,
        "alias_hits_total": 0,
        "done": False,
    }


def load_state(path: Path) -> dict[str, Any]:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return empty_state()
    except json.JSONDecodeError:
        # A hard kill can truncate the file mid-write. Keep it for postmortem and
        # restart from scratch: the endpoint only selects rows still missing
        # recipient_addrs_json, so a restart costs reads but never double writes.
        path.replace(path.with_suffix(path.suffix + ".corrupt"))
        return empty_state()
    if not isinstance(parsed, dict):
        return empty_state()
    state = empty_state()
    state.update(parsed)
    if not isinstance(state.get("shards"), dict):
        state["shards"] = {}
    return state


def save_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(prefix=path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(state, stream, indent=2, sort_keys=True)
            stream.write("\n")
        os.replace(temp_name, path)
    except BaseException:
        try:
            os.unlink(temp_name)
        except FileNotFoundError:
            pass
        raise


def absorb(state: dict[str, Any], response: dict[str, Any]) -> int:
    """Merge one backfill page into the state and return its processed count."""
    processed = int(response.get("processed") or 0)
    state["processed_total"] += processed
    state["updated_total"] += int(response.get("updated") or 0)
    state["alias_hits_total"] += int(response.get("alias_hits") or 0)
    if response.get("next_cursor"):
        state["local_cursor"] = response["next_cursor"]
    for shard_id, batch in (response.get("shards") or {}).items():
        if not isinstance(batch, dict):
            continue
        cursor = batch.get("next_cursor")
        if cursor:
            state["shards"][shard_id] = cursor
        elif shard_id not in state["shards"]:
            state["shards"][shard_id] = ""
    return processed


def emit(status: str, **fields: Any) -> None:
    payload = {"status": status, **fields}
    print("RESULT " + json.dumps(payload, sort_keys=True))
    if status == "done":
        print(
            f"backfill complete: {payload.get('processed_total', 0)} rows processed, "
            f"{payload.get('updated_total', 0)} updated, {payload.get('alias_hits_total', 0)} alias hits"
        )
    elif status == "quota_blocked":
        print(f"quota blocked: primary at {payload.get('quota')}; no writes performed")
    elif status == "quota_paused":
        print(f"paused by quota after {payload.get('processed_run', 0)} rows; resume with the same command")
    elif status == "capped":
        print(f"row cap reached after {payload.get('processed_run', 0)} rows; resume with the same command")
    elif status == "degraded":
        print(f"shard(s) still degraded: {', '.join(payload.get('degraded', []))}; progress saved")
    elif status == "dry_run":
        print(f"dry run: quota and payload look usable, nothing written; next payload {payload.get('payload')}")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base-url", default=os.environ.get("ONE_MAIL_BASE", DEFAULT_BASE_URL))
    parser.add_argument("--state", type=Path, default=Path(os.environ.get("ONE_MAIL_BACKFILL_STATE", DEFAULT_STATE)))
    parser.add_argument("--page", type=int, default=100, help="rows per request (1-100)")
    parser.add_argument("--max-rows", type=int, default=40000, help="row cap for this invocation")
    parser.add_argument("--write-pct-max", type=float, default=60.0, help="stop when primary rows_written_pct reaches this")
    parser.add_argument("--read-pct-max", type=float, default=80.0, help="stop when primary rows_read_pct reaches this")
    parser.add_argument("--check-every", type=int, default=25, help="pages between quota re-reads")
    parser.add_argument("--sleep", type=float, default=0.2, help="seconds between pages")
    parser.add_argument("--dry-run", action="store_true", help="check quota and print the next payload only")
    parser.add_argument("--quiet", action="store_true", help="suppress per-page progress lines")
    args = parser.parse_args(argv)
    if not 1 <= args.page <= 100:
        parser.error("--page must be between 1 and 100")
    if args.max_rows < 1:
        parser.error("--max-rows must be positive")
    if args.check_every < 1:
        parser.error("--check-every must be positive")
    return args


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    password = os.environ.get("ONE_MAIL_ADMIN_PW", "")
    if not password:
        print("ONE_MAIL_ADMIN_PW is required (admin password is read from the environment, never argv)", file=sys.stderr)
        return EXIT_USAGE
    base_url = args.base_url.rstrip("/")
    headers = {"x-admin-auth": password}
    state = load_state(args.state)

    if state.get("done"):
        emit(
            "done",
            processed_total=state.get("processed_total", 0),
            updated_total=state.get("updated_total", 0),
            alias_hits_total=state.get("alias_hits_total", 0),
            note="state file already records a completed backfill",
        )
        return EXIT_OK

    try:
        quota = read_primary_quota(base_url, headers)
    except HttpError as exc:
        print(f"quota preflight failed, refusing to write: {exc}", file=sys.stderr)
        return EXIT_HTTP
    if not within_budget(quota, args.write_pct_max, args.read_pct_max):
        emit("quota_blocked", quota=quota, write_pct_max=args.write_pct_max, read_pct_max=args.read_pct_max)
        return EXIT_QUOTA

    payload = {
        "limit": args.page,
        "cursor": state.get("local_cursor") or "",
        "shards": state.get("shards") or {},
    }
    if args.dry_run:
        emit("dry_run", quota=quota, payload=payload)
        return EXIT_OK

    processed_run = 0
    pages = 0
    while True:
        if processed_run >= args.max_rows:
            save_state(args.state, state)
            emit(
                "capped",
                processed_run=processed_run,
                processed_total=state["processed_total"],
                updated_total=state["updated_total"],
                alias_hits_total=state["alias_hits_total"],
            )
            return EXIT_CAPPED

        payload = {
            "limit": args.page,
            "cursor": state.get("local_cursor") or "",
            "shards": state.get("shards") or {},
        }
        try:
            response = curl_json("POST", f"{base_url}{BACKFILL_PATH}", headers, payload)
        except HttpError as exc:
            save_state(args.state, state)
            print(f"page request failed: {exc}", file=sys.stderr)
            return EXIT_HTTP

        # Account for the page that was just written before any retry: the local
        # half has already advanced and its rows must not be lost from totals.
        processed = absorb(state, response)
        processed_run += processed

        if response.get("degraded"):
            # The local page already advanced; re-issuing the same cursor makes
            # the local half a no-op and gives the degraded shard one retry.
            save_state(args.state, state)
            time.sleep(DEGRADED_RETRY_DELAY_SECONDS)
            try:
                retry = curl_json("POST", f"{base_url}{BACKFILL_PATH}", headers, payload)
            except HttpError as exc:
                print(f"degraded retry failed: {exc}", file=sys.stderr)
                return EXIT_HTTP
            processed = absorb(state, retry)
            processed_run += processed
            if retry.get("degraded"):
                save_state(args.state, state)
                emit(
                    "degraded",
                    degraded=list(retry.get("degraded") or []),
                    processed_run=processed_run,
                    processed_total=state["processed_total"],
                )
                return EXIT_DEGRADED
            response = retry

        pages += 1

        if response.get("done") or processed == 0:
            state["done"] = True
            save_state(args.state, state)
            emit(
                "done",
                processed_total=state["processed_total"],
                updated_total=state["updated_total"],
                alias_hits_total=state["alias_hits_total"],
                pages=pages,
            )
            return EXIT_OK

        save_state(args.state, state)
        if not args.quiet:
            print(
                f"page {pages}: processed {processed} (run {processed_run}), "
                f"local cursor {state.get('local_cursor') or '-'}, shards {sorted(state['shards'])}",
                flush=True,
            )

        if pages % args.check_every == 0:
            try:
                quota = read_primary_quota(base_url, headers)
            except HttpError as exc:
                print(f"quota re-read failed, pausing to stay safe: {exc}", file=sys.stderr)
                emit("quota_paused", quota=None, processed_run=processed_run)
                return EXIT_PAUSED
            if not within_budget(quota, args.write_pct_max, args.read_pct_max):
                emit("quota_paused", quota=quota, processed_run=processed_run)
                return EXIT_PAUSED

        if args.sleep > 0:
            time.sleep(args.sleep)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
