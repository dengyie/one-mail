import sys
import json
import os
import threading
import time
import logging
import random
import signal
from dataclasses import dataclass

from .config import AccountConfig, Config, load_config
from .state import SyncState
from .sync import sync_account, sync_warning, default_client_factory
from .oauth import oauth_client_factory, normalize_provider
from .graph_source import sync_graph
from .agently_source import sync_agently
from .mutation_jobs import process_mutation_jobs
from .outbound_jobs import process_outbound_jobs, OutboundBatchError
from .remote_accounts import fetch_user_accounts, report_sync_status
from .uploader import quota_retry_at
from .d1_quota import D1QuotaGate, batch_quota_retry_at
from .idle_worker import (
    _D1_STATUS_HEARTBEAT_SECONDS,
    ensure_idle_workers,
    is_idle_worker_active,
    is_idle_worker_degraded,
    stop_all_idle_workers,
)
from .network_guard import assert_public_user_account, UnsafeMailTargetError
from .egress_guard import allow_loopback_target, install_egress_guard
from .token_store import flush_pending_rt_writebacks
from .transport_retry import TRANSPORT_ERRORS
from .proxy_client import OVERSEAS_IMAP_HOSTS, is_overseas_imap_host
from .daemon_scheduler import (
    ClaimSchedule,
    QueueDrain,
    _QUEUE_ERROR_BACKOFF_CAP_SECONDS,
    _QUEUE_ERROR_BACKOFF_SECONDS,
    _QUEUE_IDLE_BACKOFF_SECONDS,
    _QUEUE_IDLE_CONFIRMATIONS,
    _QUEUE_TRANSIENT_RETRY_LIMIT,
    _as_drain,
    _claim_failure_is_transient,
    _quota_pause_at,
    get_account_poll_interval,
    is_rate_limit_error,
)
from .health_report import report_account_health_with_state, classify_error

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("one-mail-agg")
_STOCK_TIME_SLEEP = time.sleep


NETWORK_POLICY_ERROR = "mail target rejected by network policy"
_PROCESS_STARTED_AT = time.time()
_STOCK_FETCH_USER_ACCOUNTS = fetch_user_accounts
_OUTLOOK_ALIAS_HOSTS = frozenset({
    "outlook.office365.com",
    "imap-mail.outlook.com",
    "outlook.office.com",
})

_USER_ACCOUNTS_REFRESH_SECONDS = 180.0
_cached_user_accounts: list[AccountConfig] = []
_user_accounts_loaded: bool = False
_user_accounts_fetched_at: float = 0.0
_user_accounts_consecutive_errors: int = 0
_user_accounts_last_error: str | None = None
_POLL_STATUS_SENT: dict[str, tuple[str | None, float]] = {}
_SEEN_DUPLICATE_KEYS: set[tuple[str, tuple]] = set()


def _clear_user_accounts_cache() -> None:
    """Helper for testing: reset the in-memory user accounts cache."""
    global _cached_user_accounts, _user_accounts_loaded, _user_accounts_fetched_at
    global _user_accounts_consecutive_errors, _user_accounts_last_error
    _cached_user_accounts = []
    _user_accounts_loaded = False
    _user_accounts_fetched_at = 0.0
    _user_accounts_consecutive_errors = 0
    _user_accounts_last_error = None
    _POLL_STATUS_SENT.clear()
    _SEEN_DUPLICATE_KEYS.clear()


def _canonical_collision_host(host: str) -> str:
    h = str(host).strip().lower()
    return "outlook.office365.com" if h in _OUTLOOK_ALIAS_HOSTS else h


def get_merged_accounts(config, state, *, quota_gate: D1QuotaGate | None = None,
                        min_fetch_interval: float = 0.0):
    global _cached_user_accounts, _user_accounts_loaded, _user_accounts_fetched_at
    global _user_accounts_consecutive_errors, _user_accounts_last_error

    def collision_key(a):
        # 严格按归一化 (host_family, username) 去重，防止同邮箱同时出现在 config.json 与 D1
        return (_canonical_collision_host(a.host), str(a.username).strip().lower())

    accounts = list(config.accounts)
    seen = {collision_key(a) for a in accounts}
    seen_ids = {a.id for a in accounts}
    user_account_ids: set[str] = set()

    if (min_fetch_interval > 0 and _user_accounts_loaded
            and (time.monotonic() - _user_accounts_fetched_at) < min_fetch_interval):
        user_accounts = list(_cached_user_accounts)
    else:
        try:
            if fetch_user_accounts is _STOCK_FETCH_USER_ACCOUNTS:
                user_accounts = fetch_user_accounts(
                    config.worker_base_url, config.admin_token, raise_on_error=True)
            else:
                try:
                    user_accounts = fetch_user_accounts(
                        config.worker_base_url, config.admin_token, raise_on_error=True)
                except TypeError as type_err:
                    if "raise_on_error" not in str(type_err):
                        raise
                    user_accounts = fetch_user_accounts(config.worker_base_url, config.admin_token)
            _cached_user_accounts = list(user_accounts)
            _user_accounts_loaded = True
            _user_accounts_fetched_at = time.monotonic()
            _user_accounts_last_error = None
            if _user_accounts_consecutive_errors > 0:
                log.info(
                    "fetch user mail_accounts recovered after %d failure(s); loaded %d account(s)",
                    _user_accounts_consecutive_errors, len(_cached_user_accounts))
                _user_accounts_consecutive_errors = 0
        except Exception as exc:
            _user_accounts_consecutive_errors += 1
            _user_accounts_last_error = str(exc)[:300]
            retry_at = quota_retry_at(exc)
            if retry_at is not None and quota_gate is not None:
                quota_gate.record(retry_at)
            if _user_accounts_loaded:
                if _user_accounts_consecutive_errors == 1 or _user_accounts_consecutive_errors % 10 == 0:
                    log.warning(
                        "fetch user mail_accounts failed (%s, failures=%d); retaining %d cached user account(s)",
                        exc, _user_accounts_consecutive_errors, len(_cached_user_accounts))
                user_accounts = list(_cached_user_accounts)
            else:
                log.error(
                    "fetch user mail_accounts cold-start error (%s, failures=%d)",
                    exc, _user_accounts_consecutive_errors)
                user_accounts = []

    for ua in user_accounts:
        try:
            # User-managed targets are untrusted.  Validate before adding the
            # account to the merged list so neither IDLE nor polling workers can
            # initiate a connection to loopback/private/link-local/reserved IPs.
            assert_public_user_account(ua)
        except UnsafeMailTargetError as exc:
            if getattr(exc, "transient_dns", False):
                log.warning("transient DNS lookup failure for user mail target account=%s host=%r: %s",
                            ua.id, ua.host, exc)
                if not is_idle_worker_active(ua.id):
                    continue
            else:
                log.warning("reject unsafe user mail target account=%s host=%r: %s", ua.id, ua.host, exc)
                report_sync_status(config.worker_base_url, config.admin_token, ua.id, NETWORK_POLICY_ERROR, state=state)
                continue

        key = collision_key(ua)
        if ua.id in seen_ids or key in seen:
            dup_key = (ua.id, key)
            log_fn = log.debug if dup_key in _SEEN_DUPLICATE_KEYS else log.warning
            _SEEN_DUPLICATE_KEYS.add(dup_key)
            log_fn("skip duplicate user account id=%s user=%s (host=%s already active)", ua.id, ua.username, ua.host)
            continue
        accounts.append(ua)
        seen.add(key)
        seen_ids.add(ua.id)
        user_account_ids.add(ua.id)
    return accounts, user_account_ids


_STOCK_GET_MERGED_ACCOUNTS = get_merged_accounts


def run_once(config_path: str) -> dict:
    config = load_config(config_path)
    allow_loopback_target(config.attachment_storage_url)
    flush_pending_rt_writebacks(config)
    state = SyncState(config.state_path)

    accounts, user_account_ids = get_merged_accounts(config, state)

    results = {}
    for account in accounts:
        is_user = account.id in user_account_ids
        if state.should_skip_account(account.id):
            fail_count, skip_until_ts = state.get_fail_state(account.id)
            msg = ("skipped (consecutive_failures=%d, backoff window open until ts=%.0f)"
                   % (fail_count, skip_until_ts))
            results[account.id] = {"error": msg}
            log.warning("sync %s %s", account.id, msg)
            continue
        try:
            factory = default_client_factory
            if (account.source not in ("graph_outlook", "agently") and account.oauth is not None):
                factory = oauth_client_factory(account, config)
        except (KeyError, AttributeError, TypeError):
            provider = normalize_provider(
                account.oauth.get("provider")
                if isinstance(account.oauth, dict)
                else None) or (
                account.oauth.get("provider")
                if isinstance(account.oauth, dict) else "<malformed:not-dict>") or "<missing>"
            results[account.id] = {"error": f"provider unsupported: {provider}"}
            log.error("sync %s failed: provider unsupported: %s", account.id, provider)
            state.record_failure(account.id, error=f"provider unsupported: {provider}",
                                 error_kind=classify_error(f"provider unsupported: {provider}"))
            if is_user:
                report_sync_status(config.worker_base_url, config.admin_token,
                                   account.id, f"provider unsupported: {provider}", state=state)
            continue
        try:
            results[account.id] = (sync_graph(account, config, state) if account.source == "graph_outlook"
                                   else sync_agently(account, config, state) if account.source == "agently"
                                   else sync_account(factory, config, account, state))
            r = results[account.id]
            log.info("synced %s: protocol=%s synced=%d dropped=%d",
                     account.id, r.get("protocol") or "?", r.get("synced", 0), r.get("dropped", 0))
            state.record_success(account.id)
            if is_user:
                report_sync_status(config.worker_base_url, config.admin_token, account.id, None, state=state)
        except Exception as e:
            results[account.id] = {"error": str(e)}
            kind = classify_error(e)
            retry_at = quota_retry_at(e)
            if retry_at is not None:
                now = time.time()
                state.record_rate_limit_backoff(account.id, backoff_sec=max(1, retry_at - now),
                                                now=now, error=str(e), error_kind=kind)
                log.warning("sync %s database quota exhausted; paused until UTC epoch %.0f", account.id, retry_at)
            elif is_rate_limit_error(e):
                log.warning("sync %s rate limited by server: %s (backing off 1800s)", account.id, e)
                state.record_rate_limit_backoff(account.id, backoff_sec=1800,
                                                error=str(e), error_kind=kind)
            else:
                log.error("sync %s failed: %s", account.id, e)
                state.record_failure(account.id, error=str(e), error_kind=kind)
            if is_user and retry_at is None:
                report_sync_status(config.worker_base_url, config.admin_token,
                                   account.id, str(e), state=state, error_kind=kind)
            time.sleep(min(1 + random.random(), 3))
    return results


_ACCOUNT_LAST_POLL: dict[str, float] = {}


_LAST_HEALTH_REPORTED_AT: float | None = None


def _runtime_health_path(config: Config) -> str:
    explicit = os.environ.get("ONE_MAIL_RUNTIME_HEALTH_PATH", "").strip()
    if explicit:
        return explicit
    state_dir = os.path.dirname(os.path.abspath(getattr(config, "state_path", "sync_state.json")))
    return os.path.join(state_dir, "runtime-health.json")


def _write_runtime_health(config: Config, accounts_count: int) -> None:
    """Persist non-secret daemon readiness status atomically for deploy verification."""
    path = _runtime_health_path(config)
    payload = {
        "pid": os.getpid(),
        "started_at": int(_PROCESS_STARTED_AT),
        "updated_at": int(time.time()),
        "user_accounts_loaded": _user_accounts_loaded,
        "user_accounts_count": len(_cached_user_accounts),
        "user_accounts_consecutive_errors": _user_accounts_consecutive_errors,
        "user_accounts_last_error": _user_accounts_last_error,
        "accounts_count": accounts_count,
        "health_reported_at": int(_LAST_HEALTH_REPORTED_AT) if _LAST_HEALTH_REPORTED_AT else None,
    }
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        os.replace(tmp, path)
    except OSError as exc:
        log.debug("runtime health write skipped (%s): %s", path, exc)


def _should_report_poll_status(account_id: str, status_error: str | None, synced: int, now_ts: float) -> bool:
    if synced > 0:
        return True
    prev = _POLL_STATUS_SENT.get(account_id)
    if prev is None:
        return True
    prev_error, prev_ts = prev
    if status_error != prev_error:
        return True
    return (now_ts - prev_ts) >= _D1_STATUS_HEARTBEAT_SECONDS


def _poll_pass(config, state, now: float | None = None,
               quota_gate: D1QuotaGate | None = None) -> int:
    """一轮增量拉取：维持 IDLE 线程，并按各账号独立周期同步未被 IDLE 托管的账号。"""
    global _LAST_HEALTH_REPORTED_AT
    now_ts = now if now is not None else time.monotonic()
    allow_loopback_target(config.attachment_storage_url)
    flush_pending_rt_writebacks(config)
    if get_merged_accounts is _STOCK_GET_MERGED_ACCOUNTS:
        accounts, user_account_ids = get_merged_accounts(
            config, state, quota_gate=quota_gate, min_fetch_interval=_USER_ACCOUNTS_REFRESH_SECONDS)
    else:
        accounts, user_account_ids = get_merged_accounts(config, state)
    _write_runtime_health(config, len(accounts))

    # 1. 保证 IMAP 账号的 IDLE 监听线程就绪（秒级实时推送）
    if _ensure_idle_workers_accepts_quota_gate(ensure_idle_workers):
        ensure_idle_workers(config, state, accounts, quota_gate=quota_gate)
    else:
        ensure_idle_workers(config, state, accounts)

    # 2. 清理已移除账号的上次调度时间
    current_ids = {a.id for a in accounts}
    for aid in list(_ACCOUNT_LAST_POLL.keys()):
        if aid not in current_ids:
            _ACCOUNT_LAST_POLL.pop(aid, None)

    # 3. 对非纯 IMAP 或未被 IDLE 托管的账号（如 POP3 163 / graph 等）按独立周期执行轮询
    for account in accounts:
        # 若已有存活的 IDLE worker 正在托管该账号，无需在主循环频繁重复同步，
        # IDLE 线程自会处理实时事件及保底刷新；但 worker 连接反复失败进入重试
        # 冷却时它已不再实时可靠，主循环必须接管兜底轮询，把真实失败写进
        # SyncState（否则健康页对失联账号永远显示正常）。
        if is_idle_worker_active(account.id) and not is_idle_worker_degraded(account.id):
            # IDLE 线程正在全实时监听，跳过主线程重复轮询
            _ACCOUNT_LAST_POLL.pop(account.id, None)
            continue

        interval = get_account_poll_interval(account, state)
        last_at = _ACCOUNT_LAST_POLL.get(account.id)
        if last_at is not None and (now_ts - last_at) < interval:
            # 尚未到达该账号的安全轮询周期，跳过
            continue

        is_user = account.id in user_account_ids
        if state.should_skip_account(account.id):
            continue
        if quota_gate is not None and quota_gate.paused_until() is not None:
            continue

        try:
            if account.source == "graph_outlook":
                r = sync_graph(account, config, state)
            elif account.source == "agently":
                r = sync_agently(account, config, state)
            else:
                factory = oauth_client_factory(account, config) if account.oauth is not None else default_client_factory
                r = sync_account(factory, config, account, state)
            if r.get("synced", 0) > 0:
                log.info("poll synced %s: protocol=%s synced=%d dropped=%d",
                         account.id, r.get("protocol") or "?", r.get("synced", 0), r.get("dropped", 0))
            state.record_success(account.id)
            # 部分失败（如垃圾邮件箱本轮跑挂）算成功但要把警告回写到账号状态，否则
            # 账号在 UI 上显示「正常同步」而垃圾邮件其实没进来。
            warning = sync_warning(r)
            if warning and not is_user:
                log.warning("poll synced %s partial failure: %s", account.id, warning)
            if is_user and _should_report_poll_status(account.id, warning, r.get("synced", 0), now_ts):
                report_sync_status(config.worker_base_url, config.admin_token, account.id, warning, state=state)
                _POLL_STATUS_SENT[account.id] = (warning, now_ts)
            _ACCOUNT_LAST_POLL[account.id] = now_ts
        except Exception as e:
            kind = classify_error(e)
            retry_at = quota_retry_at(e)
            if retry_at is not None:
                now = time.time()
                if quota_gate is not None:
                    quota_gate.record(retry_at, now=now)
                state.record_rate_limit_backoff(account.id, backoff_sec=max(1, retry_at - now),
                                                now=now, error=str(e), error_kind=kind)
                log.warning("poll sync %s database quota exhausted; paused until UTC epoch %.0f", account.id, retry_at)
            elif is_rate_limit_error(e):
                log.warning("poll sync %s rate limited by server: %s (backing off 1800s)", account.id, e)
                state.record_rate_limit_backoff(account.id, backoff_sec=1800,
                                                error=str(e), error_kind=kind)
            else:
                log.warning("poll sync %s error: %s", account.id, e)
                state.record_failure(account.id, error=str(e), error_kind=kind)
            _ACCOUNT_LAST_POLL[account.id] = now_ts
            if is_user and retry_at is None:
                report_sync_status(config.worker_base_url, config.admin_token,
                                   account.id, str(e), state=state, error_kind=kind)
                _POLL_STATUS_SENT[account.id] = (str(e), now_ts)

    # 4. 每轮轮询末尾上报账号健康快照 + daemon 心跳（变化驱动 + 15min 心跳节流，
    #    失败仅 warning——状态页挂了不能影响收信）。
    try:
        if report_account_health_with_state(config, state, accounts, user_account_ids):
            _LAST_HEALTH_REPORTED_AT = time.time()
            log.info("account health snapshot reported (%d accounts)", len(accounts))
    except Exception as health_error:
        log.warning("account health report failed: %s", health_error)
    return len(accounts)


_STOCK_ENSURE_IDLE_WORKERS = ensure_idle_workers
_STOCK_POLL_PASS = _poll_pass


def _ensure_idle_workers_accepts_quota_gate(fn) -> bool:
    return fn is _STOCK_ENSURE_IDLE_WORKERS


def _drain_mutation_jobs(config: Config) -> QueueDrain:
    """排空 provider mutation 队列（已读/星标/移动的回写）。

    与同步同进程、不并发：mutation 需要为账号兑换 refresh_token，与同步并发兑换
    会让其中一份拿到的 RT 立刻失效。单进程 tick 串行天然只有一个写者。
    返回本批领到的任务数；请求失败时 ``claimed=None``，调用方据此退避——纯传输
    停顿标记为 transient，按基础节奏重试而不是吃 60-300s 的错误退避。
    """
    try:
        result = process_mutation_jobs(config)
    except Exception as e:
        transient = _claim_failure_is_transient(e)
        retry_at = batch_quota_retry_at(e)
        if retry_at is not None:
            log.warning("mutation claim paused until UTC epoch %.0f (database quota exhausted)", retry_at)
        elif transient:
            log.warning("mutation claim transient error: %s", e)
        else:
            log.error("mutation claim error: %s", e)
        return QueueDrain(claimed=None, transient=transient, error=str(e), retry_at=retry_at)
    claimed = int(result.get("claimed", 0) or 0)
    if claimed:
        log.info("mutation batch claimed=%d succeeded=%d retried=%d failed=%d unsupported=%d",
                 claimed, result.get("succeeded", 0), result.get("retried", 0),
                 result.get("failed", 0), result.get("unsupported", 0))
    return QueueDrain(claimed=claimed)


def _drain_outbound_jobs(config: Config) -> QueueDrain:
    """排空外部账号的出站发送队列。

    与 mutation 在同一个循环内串行执行，复用同一 redemption_lock；领取失败或
    批次未完整处理时 ``claimed=None``，不能把部分结果当成可信的空队列或成功。
    """
    try:
        result = process_outbound_jobs(config)
    except OutboundBatchError as e:
        transient = _claim_failure_is_transient(e)
        retry_at = batch_quota_retry_at(e)
        if retry_at is not None:
            log.warning("outbound claim paused until UTC epoch %.0f (database quota exhausted)", retry_at)
        elif transient:
            log.warning("outbound batch transient error: %s", e)
        else:
            log.error("outbound batch error: %s", e)
        return QueueDrain(claimed=None, transient=transient, error=str(e), retry_at=retry_at)
    except Exception as e:
        retry_at = batch_quota_retry_at(e)
        if retry_at is not None:
            log.warning("outbound claim paused until UTC epoch %.0f (database quota exhausted)", retry_at)
        else:
            log.error("outbound claim error: %s", e)
        return QueueDrain(claimed=None, transient=_claim_failure_is_transient(e), error=str(e), retry_at=retry_at)
    claimed = int(result.get("claimed", 0) or 0)
    if claimed:
        log.info("outbound batch claimed=%d succeeded=%d retried=%d failed=%d unsupported=%d",
                 claimed, result.get("succeeded", 0), result.get("retried", 0),
                 result.get("failed", 0), result.get("unsupported", 0))
    return QueueDrain(claimed=claimed)


# _quota_pause_at imported from daemon_scheduler


def run_daemon(config_path: str, poll_interval: int = 60,
               mutation_interval: int = 5) -> int:
    """长期守护进程模式（单进程单写者）：

    1. 为支持的 IMAP 账号拉起常驻 IDLE 监听线程，秒级实时接收新邮件推送；
    2. 每 mutation_interval（默认 5s）一个 tick：到点跑一轮完整增量拉取
       （按各账号独立周期兜底 POP3 / 163 IMAP / graph / 新增用户账号，防频繁频控与流量超限），
       其余 tick 串行排空到期的 mutation 与 outbound 队列，各自独立退避。

    每个 tick 重新读 config.json：IDLE 线程轮换出的新 refresh_token 已原子写回
    该文件，用旧快照兑换会直接把账号打失效。
    """
    log.info("Starting one-mail-agg in continuous daemon mode (poll_interval=%ds, mutation_interval=%ds)",
             poll_interval, mutation_interval)
    initial_cfg = load_config(config_path)
    allow_loopback_target(initial_cfg.attachment_storage_url)
    state = SyncState(initial_cfg.state_path)
    next_poll_at = 0.0
    mutation_schedule = ClaimSchedule()
    outbound_schedule = ClaimSchedule()
    quota_gate = D1QuotaGate()
    stop_event = threading.Event()

    received_signal: list[int | None] = [None]

    def _on_signal(signum, _frame):
        # 仅做 async-signal-safe 操作，避免在信号处理函数内取 logging 锁死锁。
        received_signal[0] = signum
        stop_event.set()

    for sig in (signal.SIGINT, getattr(signal, "SIGTERM", None)):
        if sig is not None:
            try:
                signal.signal(sig, _on_signal)
            except ValueError:
                pass

    try:
        while not stop_event.is_set():
            tick_started = time.monotonic()
            poll_due = tick_started >= next_poll_at
            try:
                config = load_config(config_path)
                allow_loopback_target(config.attachment_storage_url)
                if poll_due:
                    if _poll_pass is _STOCK_POLL_PASS:
                        acct_count = _poll_pass(config, state, now=tick_started, quota_gate=quota_gate)
                    else:
                        acct_count = _poll_pass(config, state, now=tick_started)
                    _write_runtime_health(config, acct_count if isinstance(acct_count, int) else len(config.accounts))
                global_pause = quota_gate.paused_until()
                if global_pause is not None:
                    pause_at = _quota_pause_at(global_pause, time.monotonic())
                    if pause_at is not None:
                        mutation_schedule = ClaimSchedule(next_at=max(mutation_schedule.next_at, pause_at))
                        outbound_schedule = ClaimSchedule(next_at=max(outbound_schedule.next_at, pause_at))
                if not poll_due and time.monotonic() >= mutation_schedule.next_at:
                    drain = _as_drain(_drain_mutation_jobs(config))
                    if drain.retry_at is not None:
                        quota_gate.record(drain.retry_at)
                    quota_at = _quota_pause_at(drain.retry_at, time.monotonic())
                    mutation_schedule = (mutation_schedule.after_claim(
                        mutation_interval, drain.claimed, completed_at=time.monotonic(),
                        transient=drain.transient)
                        if quota_at is None else
                        ClaimSchedule(next_at=quota_at))
                if not poll_due and time.monotonic() >= outbound_schedule.next_at:
                    drain = _as_drain(_drain_outbound_jobs(config))
                    if drain.retry_at is not None:
                        quota_gate.record(drain.retry_at)
                    quota_at = _quota_pause_at(drain.retry_at, time.monotonic())
                    outbound_schedule = (outbound_schedule.after_claim(
                        mutation_interval, drain.claimed, completed_at=time.monotonic(),
                        transient=drain.transient)
                        if quota_at is None else
                        ClaimSchedule(next_at=quota_at))
            except Exception as e:
                log.error("daemon iteration error: %s", e)
            finally:
                if poll_due:
                    cold_retry = (not _user_accounts_loaded and _user_accounts_consecutive_errors > 0)
                    next_poll_delay = min(poll_interval, 15) if cold_retry else poll_interval
                    next_poll_at = time.monotonic() + next_poll_delay

            if time.sleep is not _STOCK_TIME_SLEEP:
                time.sleep(mutation_interval)
            else:
                stop_event.wait(mutation_interval)
    finally:
        if received_signal[0] is not None:
            log.info("Received signal %s; draining aggregator daemon cleanly...", received_signal[0])
        stop_all_idle_workers(timeout=5.0)
    return 0


def main() -> int:
    # 进程级出站防线：在 admission 时的 DNS 校验与真实 connect 之间存在
    # rebinding/TOCTOU 窗口，部署容器无内核防火墙能力（无 CAP_NET_ADMIN /
    # systemd / docker），因此在 connect(2) 时刻对实际目标地址做最终校验。
    install_egress_guard()
    config_path = sys.argv[1] if len(sys.argv) > 1 else "./config.json"
    daemon_mode = "--daemon" in sys.argv
    if daemon_mode:
        return run_daemon(config_path)
    run_once(config_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
