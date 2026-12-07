#!/bin/bash
# one-mail 聚合器常驻入口（由 supervisord 托管，command 即本脚本）。
#
# 单进程单写者：直接 exec 聚合器的 --daemon 模式，而不是外层 300s 轮询 + 每次
# 起子进程调 mutation_main 的循环。daemon 在同一进程内完成三件事：
#   1. 为支持 IMAP IDLE 的账号拉起常驻监听线程 —— 服务器推送即秒级同步；
#   2. 每 60s 兜底一轮完整增量拉取（POP3 / graph / 新用户账号 / IDLE 降级账号）；
#   3. 其余每 5s 一个 tick 排空 provider mutation 队列（已读 / 星标 / 移动回写）。
#
# 收信、回写、以及所有 refresh_token 兑换都落在同一进程，由进程级
# redemption_lock 串行化。MSA/Graph 的 refresh_token 每次兑换都轮换，并发兑换
# 会让其中一份立刻失效——这正是 2026-09-11 烧卡事故的并发版本。
set -uo pipefail
LOG=/opt/one-mail-agg/agg-loop.log
PY=/opt/one-mail-agg/aggregator/.venv/bin/python
CONFIG=/opt/one-mail-agg/config.json
TS() { date "+%Y-%m-%d %H:%M:%S"; }

# Optional outbound HTTP(S) proxy for Worker & OAuth endpoints.
# Respect an explicitly empty HTTP_PROXY= / HTTPS_PROXY= (use `${VAR-default}`,
# NOT `:-`), and derive lowercase vars rather than independently defaulting.
export HTTP_PROXY="${HTTP_PROXY-http://127.0.0.1:7897}"
export HTTPS_PROXY="${HTTPS_PROXY-http://127.0.0.1:7897}"
export http_proxy="${http_proxy-$HTTP_PROXY}"
export https_proxy="${https_proxy-$HTTPS_PROXY}"
export NO_PROXY="${NO_PROXY-127.0.0.1,localhost}"
export no_proxy="${no_proxy-$NO_PROXY}"
# Overseas IMAP/SMTP egress (Gmail/Outlook) rides the local SOCKS5 proxy.
# Respect explicit empty/direct opt-out via `${VAR-default}`.
export ONE_MAIL_SOCKS5_PROXY="${ONE_MAIL_SOCKS5_PROXY-127.0.0.1:7897}"
# Canonical readiness file path polled by deploy/verify-deploy.sh (independent of cwd/state_path).
export ONE_MAIL_RUNTIME_HEALTH_PATH="${ONE_MAIL_RUNTIME_HEALTH_PATH:-/opt/one-mail-agg/runtime-health.json}"

# Startup local proxy TCP probe: if a loopback HTTP(S)_PROXY port is configured
# but not accepting connections, clear HTTP(S)_PROXY so direct egress works.
_probe_url="${HTTPS_PROXY:-${HTTP_PROXY:-}}"
if [ -n "$_probe_url" ]; then
  if ! "$PY" - "$_probe_url" <<'PY'
import socket, sys
from urllib.parse import urlparse
p = urlparse(sys.argv[1] if "://" in sys.argv[1] else f"http://{sys.argv[1]}")
if (p.hostname or "").lower() in ("127.0.0.1", "localhost", "::1") and p.port:
    try:
        with socket.create_connection((p.hostname, p.port), timeout=2.0):
            pass
    except OSError:
        sys.exit(1)
PY
  then
    echo "[$(TS)] ERROR: local HTTP proxy $_probe_url unreachable at startup; clearing HTTP(S)_PROXY for direct egress" >> "$LOG"
    unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
  fi
fi

_socks_target="${ONE_MAIL_SOCKS5_PROXY:-}"
case "${_socks_target,,}" in
  ""|direct|none|off) ;;
  *)
    if ! "$PY" - "$_socks_target" <<'PY'
import socket, sys
host, _, port = sys.argv[1].rpartition(":")
host = host.strip().strip("[]").lower()
if host in ("127.0.0.1", "localhost", "::1") and port.isdigit():
    try:
        with socket.create_connection((host, int(port)), timeout=2.0):
            pass
    except OSError:
        sys.exit(1)
PY
    then
      echo "[$(TS)] ERROR: local SOCKS5 proxy $_socks_target unreachable at startup; switching ONE_MAIL_SOCKS5_PROXY=direct" >> "$LOG"
      export ONE_MAIL_SOCKS5_PROXY=direct
    fi
    ;;
esac

echo "[$(TS)] one-mail-agg daemon start: IMAP IDLE realtime + 60s fallback poll + 5s mutation drain" >> "$LOG"
exec "$PY" -m one_mail_agg.main "$CONFIG" --daemon >> "$LOG" 2>&1
