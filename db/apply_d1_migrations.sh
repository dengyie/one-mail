#!/usr/bin/env bash
# Idempotent remote D1 migration orchestrator for production deploys.
# Extracted from .github/workflows/backend_deploy.yaml so CI stays compact
# and all remote migrations share uniform credential checks, wrangler_json
# parsing, and fresh-DB table existence guards.
set -euo pipefail

if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ] || [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
    echo "::error title=Missing Cloudflare credentials::D1 migrations require CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN."
    exit 1
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR/worker"

TMP_FILES=(
    ../.d1-emails-schema.json ../.d1-provider-identity.sql
    ../.d1-mutation-schema.json ../.d1-mutation-upgrade.sql
    ../.d1-attachment-gc-schema.json ../.d1-email-schema.json ../.d1-email-attachment-gc.sql
    ../.d1-raw-mail-schema.json ../.d1-raw-mail-unified-id.sql
    ../.d1-sendbox-schema.json ../.d1-sendbox-source.sql
    ../.d1-user-mail-accounts-schema.json ../.d1-outbound-columns.sql
    ../.d1-address-schema.json ../.d1-triggers.json ../.d1-hygiene.json ../.d1-eff-indexes.json
    ../.d1-hardening.json
)
trap 'rm -f "${TMP_FILES[@]}"' EXIT

has_columns() {
    local schema_json="$1"
    python3 - "$schema_json" <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "../db")
from wrangler_json import load_first_json_document
from render_idempotent_d1_migration import parse_remote_columns
payload = load_first_json_document(Path(sys.argv[1]).read_text(encoding="utf-8"))
print("true" if parse_remote_columns(payload) else "false")
PY
}

# 1. Provider identity columns & indexes on emails (shape-aware)
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(emails)" --json > ../.d1-emails-schema.json
python3 ../db/render_idempotent_d1_migration.py \
    --schema-json ../.d1-emails-schema.json \
    --migration ../db/2026-09-12-provider-message-identity.sql \
    --output ../.d1-provider-identity.sql
if [ -s ../.d1-provider-identity.sql ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-provider-identity.sql
    echo "Remote D1 provider identity schema is current"
else
    echo "Remote D1 emails table is not initialized yet; skipping provider identity migration"
fi

# 2. Mail mutation jobs (move/delete upgrade)
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-09-12-mail-mutation-jobs.sql
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(mail_mutation_jobs)" --json > ../.d1-mutation-schema.json
python3 ../db/render_mutation_move_delete_migration.py \
    --schema-json ../.d1-mutation-schema.json \
    --migration ../db/2026-09-12-mail-mutation-move-delete.sql \
    --output ../.d1-mutation-upgrade.sql
if [ -s ../.d1-mutation-upgrade.sql ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-mutation-upgrade.sql
    echo "Remote D1 mutation job schema upgraded for move/delete"
else
    echo "Remote D1 mutation job schema is current"
fi

# 3. Attachment GC table + delete trigger
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(attachment_gc)" --json > ../.d1-attachment-gc-schema.json
legacy_gc_column=$(python3 - ../.d1-attachment-gc-schema.json <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "../db")
from wrangler_json import load_first_json_document
from render_idempotent_d1_migration import parse_remote_columns
payload = load_first_json_document(Path(sys.argv[1]).read_text(encoding="utf-8"))
print("true" if "r2_key" in parse_remote_columns(payload) else "false")
PY
)
if [ "$legacy_gc_column" = "true" ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-17-attachment-storage-key.sql
    echo "Renamed legacy attachment GC key column to storage_key"
fi
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-05-retention-attachment-gc.sql
cp ../.d1-emails-schema.json ../.d1-email-schema.json
pnpm exec wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_emails_attachment_gc_after_delete', 'trg_emails_attachment_gc_after_delete_vps')" --json > ../.d1-triggers.json
need_gc_trigger=$(python3 - ../.d1-triggers.json <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "../db")
from wrangler_json import load_first_json_document
payload = load_first_json_document(Path(sys.argv[1]).read_text(encoding="utf-8"))
rows = (payload[0].get("results") if payload and isinstance(payload, list) else []) or []
names = {r.get("name") for r in rows if isinstance(r, dict)}
print("true" if ("trg_emails_attachment_gc_after_delete" in names or "trg_emails_attachment_gc_after_delete_vps" not in names) else "false")
PY
)
if [ "$need_gc_trigger" = "true" ]; then
    python3 ../db/render_email_attachment_gc_migration.py \
        --schema-json ../.d1-email-schema.json \
        --migration ../db/2026-10-16-email-attachment-gc.sql \
        --output ../.d1-email-attachment-gc.sql
    if [ -s ../.d1-email-attachment-gc.sql ]; then
        pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-email-attachment-gc.sql
        echo "Remote D1 email attachment deletion trigger is current"
    fi
else
    echo "Remote D1 email attachment deletion trigger already current; skipping"
fi

# 4. Table-guarded indexes on emails & address (safe on fresh DB)
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(address)" --json > ../.d1-address-schema.json
if [ "$(has_columns ../.d1-emails-schema.json)" = "true" ] && [ "$(has_columns ../.d1-address-schema.json)" = "true" ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-11-16-email-to-addr-nocase-index.sql
    echo "Remote D1 recipient NOCASE index is current"
else
    echo "Remote D1 emails/address tables not initialized yet; skipping index migrations"
fi

# 5. Unified mirror jobs & raw_mails unified identity
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-16-unified-mirror-jobs.sql
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(raw_mails)" --json > ../.d1-raw-mail-schema.json
python3 ../db/render_raw_mail_unified_id_migration.py \
    --schema-json ../.d1-raw-mail-schema.json \
    --migration ../db/2026-10-16-raw-mail-unified-id.sql \
    --output ../.d1-raw-mail-unified-id.sql
if [ -s ../.d1-raw-mail-unified-id.sql ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-raw-mail-unified-id.sql
    echo "Remote D1 raw-mail unified identity schema is current"
fi

# 6. Sendbox source columns
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(sendbox)" --json > ../.d1-sendbox-schema.json
python3 ../db/render_sendbox_source_migration.py \
    --schema-json ../.d1-sendbox-schema.json \
    --migration ../db/2026-10-04-sendbox-source.sql \
    --output ../.d1-sendbox-source.sql
if [ -s ../.d1-sendbox-source.sql ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-sendbox-source.sql
    echo "Remote D1 sendbox source schema is current"
fi

# 7. Outbound mail jobs, idempotency, attachments & user_mail_accounts columns
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-05-outbound-mail-jobs.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-29-gmail-reroute-idempotency.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-12-06-outbound-attachments.sql
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(user_mail_accounts)" --json > ../.d1-user-mail-accounts-schema.json
for migration in \
    ../db/2026-10-05-user-mail-accounts-can-send.sql \
    ../db/2026-10-08-user-mail-accounts-smtp-proxy.sql; do
    python3 ../db/render_outbound_mail_migration.py \
        --schema-json ../.d1-user-mail-accounts-schema.json \
        --migration "$migration" \
        --output ../.d1-outbound-columns.sql
    if [ -s ../.d1-outbound-columns.sql ]; then
        pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-outbound-columns.sql
    fi
done

# 8. Passkey challenges, scheduled locks, audit/backup/health ledgers, account lifecycle
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-05-passkey-challenges.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-10-06-scheduled-locks.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-11-07-audit-log.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-11-07-backup-runs.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-11-24-aggregator-account-health.sql
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-12-06-mail-account-lifecycle.sql

# 9. Email alias exposure & idempotent index hygiene
bash ../db/apply_email_alias_exposure_migration.sh
pnpm exec wrangler d1 execute DB --remote --command "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_gmail_reroute_idempotency_pending', 'idx_emails_account_sortkey', 'idx_emails_source', 'idx_emails_order_received', 'idx_emails_to_order_received', 'idx_outbound_pending', 'idx_outbound_request_hash')" --json > ../.d1-hygiene.json
need_hygiene=$(python3 - ../.d1-hygiene.json <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "../db")
from wrangler_json import load_first_json_document
payload = load_first_json_document(Path(sys.argv[1]).read_text(encoding="utf-8"))
rows = (payload[0].get("results") if payload and isinstance(payload, list) else []) or []
by_name = {r.get("name"): (r.get("sql") or "") for r in rows if isinstance(r, dict)}
legacy = {
    "idx_emails_account_sortkey", "idx_emails_source", "idx_emails_order_received",
    "idx_emails_to_order_received", "idx_outbound_pending", "idx_outbound_request_hash",
}
pending_sql = by_name.get("idx_gmail_reroute_idempotency_pending", "")
needs = (
    any(name in by_name for name in legacy)
    or "idx_gmail_reroute_idempotency_pending" not in by_name
    or "IS NULL" in pending_sql.upper()
)
print("true" if needs else "false")
PY
)
if [ "$need_hygiene" = "true" ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-12-07-index-hygiene.sql
else
    echo "Remote D1 2026-12-07 index hygiene already current; skipping"
fi

# 10. Systemic D1 efficiency indexes (guarded on initialized primary tables)
if [ "$(has_columns ../.d1-emails-schema.json)" = "true" ] && [ "$(has_columns ../.d1-address-schema.json)" = "true" ]; then
    pnpm exec wrangler d1 execute DB --remote --command "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_emails_account', 'idx_emails_to_addr', 'idx_emails_to_order_cursor', 'idx_emails_to_read_received', 'idx_emails_to_star_received', 'idx_emails_star_received', 'idx_emails_account_folder_order_cursor', 'idx_emails_provider_thread', 'idx_address_name', 'idx_auto_reply_mails_address', 'idx_address_sender_address', 'idx_users_user_email', 'idx_users_address_address_id', 'idx_user_roles_user_id', 'idx_sendbox_address', 'idx_user_passkeys_user_id', 'idx_mail_account_folders_spam', 'idx_emails_unpurged_body', 'idx_emails_starred_order_cursor', 'idx_emails_attachments_order_cursor', 'idx_emails_alias_meta', 'idx_backup_runs_status_finished', 'idx_mail_mutation_jobs_terminal', 'idx_outbound_mail_jobs_terminal')" --json > ../.d1-eff-indexes.json
    need_eff=$(python3 - ../.d1-eff-indexes.json <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "../db")
from wrangler_json import load_first_json_document
payload = load_first_json_document(Path(sys.argv[1]).read_text(encoding="utf-8"))
rows = (payload[0].get("results") if payload and isinstance(payload, list) else []) or []
present = {r.get("name") for r in rows if isinstance(r, dict)}
drop_set = {
    "idx_emails_account", "idx_emails_to_addr", "idx_emails_to_order_cursor",
    "idx_emails_to_read_received", "idx_emails_to_star_received", "idx_emails_star_received",
    "idx_emails_account_folder_order_cursor", "idx_emails_provider_thread",
    "idx_emails_attachments_order_cursor",
    "idx_address_name", "idx_auto_reply_mails_address", "idx_address_sender_address",
    "idx_users_user_email", "idx_users_address_address_id", "idx_user_roles_user_id",
    "idx_sendbox_address", "idx_user_passkeys_user_id",
}
want_set = {
    "idx_mail_account_folders_spam", "idx_emails_unpurged_body",
    "idx_emails_starred_order_cursor",
    "idx_emails_alias_meta", "idx_backup_runs_status_finished",
    "idx_mail_mutation_jobs_terminal", "idx_outbound_mail_jobs_terminal",
}
print("true" if (bool(present & drop_set) or not want_set.issubset(present)) else "false")
PY
)
    if [ "$need_eff" = "true" ]; then
        pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-12-08-d1-efficiency-indexes.sql
        echo "Remote D1 efficiency indexes updated"
    else
        echo "Remote D1 efficiency indexes already current; skipping"
    fi
else
    echo "Remote D1 tables not initialized yet; skipping efficiency indexes migration"
fi

# 11. D1 hardening (drop redundant email/backup indexes & 2026-11-17 backup tables,
#     rebuild partial idx_emails_read_received, add partial idx_emails_has_attachments_cursor)
if [ "$(has_columns ../.d1-emails-schema.json)" = "true" ]; then
    pnpm exec wrangler d1 execute DB --remote --command "SELECT type, name, sql FROM sqlite_master WHERE (type = 'index' AND name IN ('idx_emails_is_starred', 'idx_emails_received', 'idx_emails_source_received', 'idx_emails_read_received', 'idx_emails_has_attachments_cursor', 'idx_backup_runs_status')) OR (type = 'table' AND name IN ('_to_addr_case_backup_20261117', '_address_case_backup_20261117', '_address_sender_case_backup_20261117'))" --json > ../.d1-hardening.json
    need_hardening=$(python3 - ../.d1-hardening.json <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, "../db")
from wrangler_json import load_first_json_document
payload = load_first_json_document(Path(sys.argv[1]).read_text(encoding="utf-8"))
rows = (payload[0].get("results") if payload and isinstance(payload, list) else []) or []
indexes = {r.get("name"): (r.get("sql") or "") for r in rows if isinstance(r, dict) and r.get("type") == "index"}
tables = {r.get("name") for r in rows if isinstance(r, dict) and r.get("type") == "table"}
drop_indexes = {"idx_emails_is_starred", "idx_emails_received", "idx_emails_source_received", "idx_backup_runs_status"}
read_sql = indexes.get("idx_emails_read_received", "").upper()
needs = (
    bool(set(indexes) & drop_indexes)
    or bool(tables)
    or "idx_emails_has_attachments_cursor" not in indexes
    or "idx_emails_read_received" not in indexes
    or "WHERE" not in read_sql
)
print("true" if needs else "false")
PY
)
    if [ "$need_hardening" = "true" ]; then
        pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-12-08-d1-hardening.sql
        echo "Remote D1 hardening migration applied"
    else
        echo "Remote D1 hardening already current; skipping"
    fi
fi
echo "All remote D1 migrations applied cleanly"
