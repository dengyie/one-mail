#!/usr/bin/env python3
"""Render the shape-aware D1 migration for recipient / alias exposure.

The canonical migration ``2026-12-05-email-alias-exposure.sql`` adds three
additive columns to ``emails`` (``recipient_addrs_json``, ``delivered_to``,
``alias_addr``), creates the partial alias index and adds ``aliases_json`` to
``user_mail_accounts``. SQLite ``ALTER TABLE ... ADD COLUMN`` is intentionally
not re-runnable, so deployment first queries both tables remotely
(``PRAGMA table_info``) and this script emits only the ALTERs whose columns are
actually missing. Every other statement in the migration is replay-safe and is
kept: re-running ``CREATE INDEX IF NOT EXISTS`` repairs a migration that
previously stopped mid-flight without rewriting any existing column.

Missing tables are not a deployment failure:

* no ``emails`` table -> fresh, uninitialized install. Emit nothing for emails
  and never create the alias index: it references ``emails`` and would fail on
  a database where the table does not exist yet. Fresh initialization creates
  the current schema (including the index) later.
* no ``user_mail_accounts`` table -> thin shards do not carry that table at
  all, so skip its ALTER.

The alias index is only emitted while ``emails`` exists, and always after the
``alias_addr`` ALTER, so a partially applied migration can be replayed safely.
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path

# 兼容两种加载方式：直接执行（python3 db/render_x.py 时脚本目录自动进
# sys.path）与 pytest 以 importlib 按文件路径加载（不会自动加）——显式补上。
import sys as _sys

_sys.path.insert(0, str(Path(__file__).resolve().parent))
from wrangler_json import load_first_json_document  # noqa: E402
from render_idempotent_d1_migration import parse_remote_columns  # noqa: E402

ALTER_EMAILS_RE = re.compile(
    r"^\s*ALTER\s+TABLE\s+emails\s+ADD\s+COLUMN\s+"
    r"(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s+(?P<definition>[^;]+);\s*$",
    re.IGNORECASE | re.MULTILINE,
)
ALTER_ACCOUNTS_RE = re.compile(
    r"^\s*ALTER\s+TABLE\s+user_mail_accounts\s+ADD\s+COLUMN\s+"
    r"(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s+(?P<definition>[^;]+);\s*$",
    re.IGNORECASE | re.MULTILINE,
)


def _missing_alters(
    statement_re: re.Pattern[str], table: str, migration_sql: str, existing: set[str]
) -> list[str]:
    return [
        f"ALTER TABLE {table} ADD COLUMN {match.group('name')} {match.group('definition').strip()};"
        for match in statement_re.finditer(migration_sql)
        if match.group("name") not in existing
    ]


def render_migration(
    migration_sql: str,
    email_columns: set[str],
    account_columns: set[str],
) -> str:
    email_alters = list(ALTER_EMAILS_RE.finditer(migration_sql))
    account_alters = list(ALTER_ACCOUNTS_RE.finditer(migration_sql))
    if not email_alters:
        raise ValueError("canonical migration contains no emails ADD COLUMN statements")
    if not account_alters:
        raise ValueError("canonical migration contains no user_mail_accounts ADD COLUMN statements")

    # Everything except the ADD COLUMN statements (the documenting comments and
    # the partial alias index) is replay-safe. It is shared by both tables'
    # sections, so strip both ALTER groups before reusing it.
    replayable_body = ALTER_ACCOUNTS_RE.sub("", ALTER_EMAILS_RE.sub("", migration_sql)).lstrip()

    sections: list[str] = []

    if email_columns:
        # The replayable body (the partial alias index) references received_at;
        # fail closed instead of emitting an index the table cannot support.
        if "received_at" not in email_columns:
            raise ValueError("emails table is missing received_at")
        missing = _missing_alters(ALTER_EMAILS_RE, "emails", migration_sql, email_columns)
        sections.append("\n".join(missing) + ("\n\n" if missing else "") + replayable_body.rstrip())

    if account_columns:
        missing = _missing_alters(
            ALTER_ACCOUNTS_RE, "user_mail_accounts", migration_sql, account_columns
        )
        if missing:
            sections.append("\n".join(missing))

    rendered = "\n\n".join(section for section in sections if section.strip())
    if not rendered.strip():
        return ""
    return rendered.rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--emails-schema-json", required=True, type=Path)
    parser.add_argument("--accounts-schema-json", required=True, type=Path)
    parser.add_argument("--migration", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    emails_payload = load_first_json_document(args.emails_schema_json.read_text(encoding="utf-8"))
    accounts_payload = load_first_json_document(
        args.accounts_schema_json.read_text(encoding="utf-8")
    )
    canonical = args.migration.read_text(encoding="utf-8")
    rendered = render_migration(
        canonical,
        parse_remote_columns(emails_payload),
        parse_remote_columns(accounts_payload),
    )
    args.output.write_text(rendered, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
