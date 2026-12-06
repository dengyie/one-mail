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
    ../.d1-address-schema.json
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
python3 ../db/render_email_attachment_gc_migration.py \
    --schema-json ../.d1-email-schema.json \
    --migration ../db/2026-10-16-email-attachment-gc.sql \
    --output ../.d1-email-attachment-gc.sql
if [ -s ../.d1-email-attachment-gc.sql ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-email-attachment-gc.sql
    echo "Remote D1 email attachment deletion trigger is current"
fi

# 4. Table-guarded indexes on emails & address (safe on fresh DB)
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(address)" --json > ../.d1-address-schema.json
if [ "$(has_columns ../.d1-emails-schema.json)" = "true" ] && [ "$(has_columns ../.d1-address-schema.json)" = "true" ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-11-16-email-to-addr-nocase-index.sql
    pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-11-01-emails-source-received-index.sql
    echo "Remote D1 recipient and source indexes are current"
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

# 9. Email alias exposure & index hygiene
bash ../db/apply_email_alias_exposure_migration.sh
pnpm exec wrangler d1 execute DB --remote --yes --file ../db/2026-12-07-index-hygiene.sql
echo "All remote D1 migrations applied cleanly"
