#!/usr/bin/env bash
# Shape-aware email alias exposure migration for the production D1.
#
# db/2026-12-05-email-alias-exposure.sql adds three additive columns to emails
# and one to user_mail_accounts. ALTER TABLE ... ADD COLUMN is intentionally
# not re-runnable, so this first queries both tables remotely
# (PRAGMA table_info), renders only the ALTERs whose columns are actually
# missing (db/render_email_alias_exposure_migration.py) and re-runs the
# replay-safe partial alias index every time. Missing tables degrade to "no-op":
# fresh installs build the current schema, thin shards skip the accounts ALTER.
#
# Runs from the CI deploy job and is safe to replay (idempotent).
set -euo pipefail

if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ] || [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
    echo "::error title=Missing Cloudflare credentials::D1 migrations require CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN."
    exit 1
fi

cd "$(dirname "$0")/../worker"
trap 'rm -f ../.d1-alias-emails.json ../.d1-alias-accounts.json ../.d1-alias-exposure.sql' EXIT

pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(emails)" --json > ../.d1-alias-emails.json
pnpm exec wrangler d1 execute DB --remote --command "PRAGMA table_info(user_mail_accounts)" --json > ../.d1-alias-accounts.json
python3 ../db/render_email_alias_exposure_migration.py \
    --emails-schema-json ../.d1-alias-emails.json \
    --accounts-schema-json ../.d1-alias-accounts.json \
    --migration ../db/2026-12-05-email-alias-exposure.sql \
    --output ../.d1-alias-exposure.sql

if [ -s ../.d1-alias-exposure.sql ]; then
    pnpm exec wrangler d1 execute DB --remote --yes --file ../.d1-alias-exposure.sql
else
    echo "Remote D1 email alias exposure schema is current"
fi
