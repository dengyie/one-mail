#!/usr/bin/env bash
# Post-deploy functional readiness check for one-mail-agg & attachment storage.
set -euo pipefail

BASE=/opt/one-mail-agg
BACKUP="$BASE/.aggregator-backup-current"
STORAGE_STATUS=$(systemctl is-active one-mail-attachment-storage || true)
AGG_STATUS=$(systemctl is-active one-mail-agg || true)
echo "attachment-storage=$STORAGE_STATUS aggregator=$AGG_STATUS"

if [ "$STORAGE_STATUS" != "active" ]; then
    echo "::error::Attachment storage in unexpected state after deploy: $STORAGE_STATUS" >&2
    exit 1
fi

STORAGE_TOKEN=$(cat "$BASE/attachment-storage.token" 2>/dev/null || true)
if [ -n "$STORAGE_TOKEN" ]; then
    curl -fsS -m 5 -H "Authorization: Bearer $STORAGE_TOKEN" http://127.0.0.1:39001/health >/dev/null || {
        echo "::error::Attachment storage HTTP health check failed" >&2
        exit 1
    }
fi

AGG_WAS_RUNNING=$(cat "$BACKUP/runtime/agg-was-running" 2>/dev/null || echo "yes")
if [ "$AGG_WAS_RUNNING" != "yes" ]; then
    case "$AGG_STATUS" in
        active|inactive) ;;
        *) echo "::error::Aggregator in unexpected state after deploy: $AGG_STATUS" >&2; exit 1 ;;
    esac
    tail -n 20 "$BASE/agg-loop.log" || true
    exit 0
fi

if [ "$AGG_STATUS" != "active" ]; then
    echo "::error::Aggregator failed to stay active after deploy (state=$AGG_STATUS)" >&2
    tail -n 40 "$BASE/agg-loop.log" >&2 || true
    exit 1
fi

MAIN_PID=$(systemctl show -p MainPID --value one-mail-agg 2>/dev/null || echo 0)
PY="$BASE/aggregator/.venv/bin/python"
HEALTH_FILE="$BASE/runtime-health.json"
READY=0
for _ in $(seq 1 20); do
    if "$PY" - "$HEALTH_FILE" "$MAIN_PID" <<'PY'
import json, sys
path, want_pid = sys.argv[1], int(sys.argv[2] or 0)
try:
    data = json.load(open(path, encoding="utf-8"))
except OSError:
    sys.exit(1)
if want_pid > 0 and int(data.get("pid") or 0) != want_pid:
    sys.exit(1)
sys.exit(0 if data.get("user_accounts_loaded") is True else 1)
PY
    then
        READY=1
        break
    fi
    sleep 2
done

if [ "$READY" -ne 1 ]; then
    echo "::error::Aggregator active (pid=$MAIN_PID) but user_accounts_loaded did not become true within 40s" >&2
    cat "$HEALTH_FILE" 2>/dev/null >&2 || true
    tail -n 40 "$BASE/agg-loop.log" >&2 || true
    exit 1
fi

cat "$HEALTH_FILE"
echo ""
tail -n 20 "$BASE/agg-loop.log" || true
