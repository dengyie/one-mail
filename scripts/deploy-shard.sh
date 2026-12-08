#!/usr/bin/env bash
# Guarded thin-shard Worker deployment & idempotent schema/health sync.
# Runs in its own subshell/env so Account B credentials and wrangler.shard1.toml
# never bleed into the primary account deployment.
set -euo pipefail

if [ -z "${SHARD_CLOUDFLARE_ACCOUNT_ID:-}" ] || [ -z "${SHARD_CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${SHARD_TOML:-}" ]; then
    echo "::notice::Shard deployment secrets not configured; skipping shard deploy."
    exit 0
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SHARD_TOML_REL="worker/wrangler.shard1.toml"
SHARD_TOML_PATH="${ROOT_DIR}/${SHARD_TOML_REL}"
deploy_log="$(mktemp)"

cleanup() {
    rm -f "$SHARD_TOML_PATH" "$deploy_log"
}
trap cleanup EXIT

printf '%s\n' "$SHARD_TOML" > "$SHARD_TOML_PATH"
chmod 600 "$SHARD_TOML_PATH"

cd "$ROOT_DIR"
python3 scripts/prepare-worker-toml.py --mode shard --toml "$SHARD_TOML_REL"

export CLOUDFLARE_ACCOUNT_ID="$SHARD_CLOUDFLARE_ACCOUNT_ID"
export CLOUDFLARE_API_TOKEN="$SHARD_CLOUDFLARE_API_TOKEN"
DEPLOYMENT_TARGET_MODE=warn node scripts/deployment-target.mjs --toml "$SHARD_TOML_REL"

cd "$ROOT_DIR/worker"
if [ -n "${ATTACHMENT_STORAGE_TOKEN:-}" ] && [ "${#ATTACHMENT_STORAGE_TOKEN}" -ge 32 ]; then
    printf '%s' "$ATTACHMENT_STORAGE_TOKEN" | pnpm exec wrangler secret put ATTACHMENT_STORAGE_TOKEN --config wrangler.shard1.toml >/dev/null
fi

if [ "${DEBUG_MODE:-}" = "true" ]; then
    pnpm exec wrangler deploy --config wrangler.shard1.toml --minify
else
    if pnpm exec wrangler deploy --config wrangler.shard1.toml --minify >"$deploy_log" 2>&1; then
        echo "Shard deploy succeeded for ref ${DEPLOY_REF_NAME:-unknown}"
    else
        code=$?
        echo "Shard deploy failed with exit code $code" >&2
        grep -iE 'error|fail|10074|wrangler' "$deploy_log" | head -n 30 >&2 || true
        exit "$code"
    fi
fi

if [ -z "${SHARD_BASE_URL:-}" ] || [ -z "${SHARD_TOKEN:-}" ]; then
    echo "::notice::SHARD_BASE_URL or SHARD_TOKEN not set; skipping remote shard schema initialize."
    exit 0
fi

base="${SHARD_BASE_URL%/}"
health_ok="false"
for attempt in $(seq 1 5); do
    health_payload=$(curl --max-time 15 --silent --show-error \
        -H "Authorization: Bearer ${SHARD_TOKEN}" \
        "${base}/shard/health" || true)
    if python3 - "$health_payload" <<'PY'
import json, sys
try:
    data = json.loads(sys.argv[1])
except Exception:
    sys.exit(1)
sys.exit(0 if data.get("ok") is True and data.get("shard_mode") is True else 1)
PY
    then
        health_ok="true"
        break
    fi
    echo "Waiting for /shard/health (attempt ${attempt}/5)..."
    sleep 2
done
if [ "$health_ok" != "true" ]; then
    echo "::error::Shard /shard/health did not become healthy after deployment."
    exit 1
fi

init_ok="false"
for attempt in $(seq 1 3); do
    init_payload=$(curl --max-time 60 --silent --show-error \
        -X POST \
        -H "Authorization: Bearer ${SHARD_TOKEN}" \
        -H "Content-Type: application/json" \
        -d '{}' \
        "${base}/shard/schema/initialize" || true)
    if python3 - "$init_payload" <<'PY'
import json, sys
try:
    data = json.loads(sys.argv[1])
except Exception:
    sys.exit(1)
sys.exit(0 if data.get("ok") is True else 1)
PY
    then
        init_ok="true"
        echo "Shard schema initialized via /shard/schema/initialize"
        break
    fi
    echo "Retrying /shard/schema/initialize (attempt ${attempt}/3)..."
    sleep 3
done
if [ "$init_ok" != "true" ]; then
    echo "::error::Shard /shard/schema/initialize failed after deployment."
    exit 1
fi

quota_payload=$(curl --max-time 15 --fail --silent --show-error \
    -H "Authorization: Bearer ${SHARD_TOKEN}" \
    "${base}/shard/quota")
python3 - "$quota_payload" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
if "db_size_bytes" not in data:
    raise SystemExit("Shard /shard/quota response missing db_size_bytes key")
print(
    f"Shard quota verified: shard_id={data.get('shard_id')} "
    f"rows_read={data.get('rows_read')} rows_written={data.get('rows_written')} "
    f"db_size_bytes={data.get('db_size_bytes')}"
)
PY
