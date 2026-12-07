import logging
import threading
import time
from typing import Any, Callable

from imapclient import IMAPClient

from .config import Config, AccountConfig
from .d1_quota import D1QuotaGate
from .idle_helpers import (
    _account_rt, _effective_sync_warning, _enable_socket_keepalive,
    _folder_key, _idle_fingerprint, _is_external_rt_change, _is_msa_like,
    _is_netease, _is_netease_rate_limit, _is_qq_mail, _join_stale_workers,
    _pop_worker_registries, _reconnect_backoff, _stale_worker_reason, _worker_spec,
)
from .state import SyncState
from .sync import sync_imap, sync_warning, default_client_factory
from .oauth import oauth_client_factory, normalize_provider
from .remote_accounts import report_sync_status
from .uploader import quota_retry_at
from .health_report import classify_error
from .proxy_client import (
    OVERSEAS_IMAP_HOSTS,
    get_socks5_proxy,
    is_overseas_imap_host,
    probe_http_proxy,
    probe_socks5_proxy,
)

log = logging.getLogger("one-mail-agg")

_IDLE_FAILURE_THRESHOLD = 5
_IDLE_RETRY_COOLDOWN_SECONDS = 180
_MAX_IDLE_SESSION_SECONDS = 900  # 15 分钟平滑置换连接，防上游推信静默脱钩
_MAX_IDLE_SESSION_CYCLES = 15    # 默认 15 次唤醒周期置换（随 idle_refresh_seconds 自适应）
# 网易 IMAP 在空闲约 240s 后单方面关闭 TCP。实测（2026-11-04 探针）：30s 间隔可持续保活 400s+，
# 180s 间隔首轮写入成功，而 240s/300s 间隔都会在”等待后的第一次写入”撞上已关闭的 socket —— 即真实
# cutoff 落在 (180s, 240s]，且 240s 只是贴着边界、并不安全。故压到 120s，相对实测 cutoff 留一倍余量：
# NOOP 只是控制命令，120s 频度不触网易风控（不稳定降级路径本来就按 60s 轮询）。
_NETEASE_NOOP_INTERVAL_SECONDS = 120
_SECONDARY_FOLDER_SYNC_INTERVAL_SECONDS = 15.0  # 每 15 秒检查一次次要目录（如 Junk）：QQ 5s IDLE 唤醒下，垃圾箱延迟上界 60s→15s；仅到点才切目录，负载可忽略
_D1_STATUS_HEARTBEAT_SECONDS = 3600.0  # 60 分钟状态心跳，防高频 IDLE 探测打爆 Cloudflare D1 写入配额

_active_idle_workers: dict[str, "ImapIdleWorker"] = {}
_idle_unsupported: dict[str, tuple] = {}
_idle_retry_after: dict[str, tuple[tuple, float]] = {}
# 每个账号当前 IDLE worker 正在同步的目录集。folders 变更（如新增垃圾邮件箱）后必须重建
# worker——线程在 __init__ 冻结了 account 快照，do_sync 只会同步启动时的那些目录。
_active_idle_folders: dict[str, tuple[str, ...]] = {}
_active_idle_specs: dict[str, tuple] = {}
_active_idle_rts: dict[str, str] = {}
_lock = threading.Lock()


def _stop_active_worker_locked(account_id: str) -> None:
    worker = _active_idle_workers.pop(account_id, None)
    _pop_worker_registries(account_id, _active_idle_folders, _active_idle_specs, _active_idle_rts)
    if worker is not None:
        worker.stop()


def is_idle_worker_active(account_id: str) -> bool:
    """Thread-safely check if an IDLE worker is alive and active for the account."""
    with _lock:
        worker = _active_idle_workers.get(account_id)
        return worker is not None and worker.is_alive() and not worker.is_stopped()


def _mark_idle_unsupported(acc: AccountConfig) -> None:
    with _lock:
        _idle_unsupported[acc.id] = _idle_fingerprint(acc)
        _idle_retry_after.pop(acc.id, None)


def _mark_idle_cooldown(acc: AccountConfig, seconds: int = _IDLE_RETRY_COOLDOWN_SECONDS) -> None:
    with _lock:
        _idle_retry_after[acc.id] = (
            _idle_fingerprint(acc),
            time.monotonic() + max(0, seconds),
        )


def is_idle_worker_degraded(account_id: str) -> bool:
    """IDLE worker 仍在重试冷却中（连接反复失败），不能视为实时托管。

    daemon 主循环据此在 IDLE 失联期间接管兜底轮询，让 SyncState 能收到
    真实失败与 last_sync_at——否则冷却期间 worker 线程仍存活，主循环会因
    is_idle_worker_active=True 一直跳过，静态账号在健康页永远显示正常。
    """
    with _lock:
        entry = _idle_retry_after.get(account_id)
        return bool(entry and entry[1] > time.monotonic())


class ImapIdleWorker(threading.Thread):
    """One long-lived IDLE worker per IMAP account with polling fallback."""

    def __init__(
        self,
        config: Config,
        account: AccountConfig,
        state: SyncState,
        client_factory: Callable[[AccountConfig], IMAPClient] = default_client_factory,
        idle_refresh_seconds: int = 60,  # 主动唤醒重进 IDLE 兜底周期
        enable_noop_fallback: bool = True,
        noop_poll_interval_seconds: int = 30,
        max_session_seconds: int = _MAX_IDLE_SESSION_SECONDS,
        max_session_cycles: int = _MAX_IDLE_SESSION_CYCLES,
        quota_gate: D1QuotaGate | None = None,
    ):
        super().__init__(name=f"idle-{account.id}", daemon=True)
        self.config = config
        self.account = account
        self.state = state
        self.quota_gate = quota_gate
        self.client_factory = client_factory
        self.enable_noop_fallback = enable_noop_fallback
        self.max_session_seconds = max_session_seconds

        # 智能适配 IDLE 唤醒刷新周期：
        # 1. 若配置中显式指定了 poll_interval 且在 5~60 秒之间，优先尊重指定
        # 2. 腾讯 QQ/Foxmail 邮箱在 IDLE 期间不发主动 push，采用 5s 快速唤醒核对（实测 5.1s 极速入库，且无新信时 0 压力）
        # 3. 其他支持 IDLE 的邮箱（Gmail/Dovecot 等）服务端推信正常，推信到达时立刻唤醒，默认刷新兜底设为 30s
        if getattr(account, "poll_interval", None) is not None and 5 <= account.poll_interval <= 60:
            self.idle_refresh_seconds = account.poll_interval
        elif _is_qq_mail(account):
            self.idle_refresh_seconds = 5
        else:
            self.idle_refresh_seconds = min(idle_refresh_seconds, 30)

        # 随 idle_refresh_seconds 动态适配 15 分钟平滑置换会话周期
        if max_session_cycles == _MAX_IDLE_SESSION_CYCLES:
            self.max_session_cycles = max(15, self.max_session_seconds // max(1, self.idle_refresh_seconds))
        else:
            self.max_session_cycles = max_session_cycles

        if _is_netease(account):
            # 网易 163/126 在空闲约 240s 后单方面关闭 TCP，下一次写入即 Broken pipe。探针实测
            # （2026-11-04）：30s 间隔保活 400s+ 无异常，180s 间隔首轮写入成功，而 240s/300s 间隔
            # 都在等待后的第一次写入处断连 —— cutoff 落在 (180s, 240s]，240s 贴着边界不可用。
            # 历史上 config.json 给 mail163-main 配过 poll_interval=300，等于把 NOOP 精确打在
            # 已关闭的 socket 上（累计数千次 Broken pipe、反复降级到 60s 轮询、TLS 重连风暴）。
            # 这里固定 120s（cutoff 的一半，留足抖动/服务端调度余量）；NOOP 是廉价控制命令，不会
            # 触发”登录太频繁”风控。任何更大的显式 poll_interval 一律不生效。
            self.noop_poll_interval_seconds = _NETEASE_NOOP_INTERVAL_SECONDS
        elif getattr(account, "poll_interval", None) is not None and 10 <= account.poll_interval <= 60:
            self.noop_poll_interval_seconds = account.poll_interval
        else:
            self.noop_poll_interval_seconds = noop_poll_interval_seconds

        self._last_reported_error: str | None = None
        self._last_reported_at: float = time.monotonic()
        self._initial_sync_done: bool = False
        self.last_progress_at: float = time.monotonic()
        self._stop_event = threading.Event()
        self._sync_lock = threading.Lock()

    def stop(self):
        self._stop_event.set()

    def is_stopped(self) -> bool:
        return self._stop_event.is_set()

    def _report_status(self, error: Exception | str | None, *, force: bool = False) -> None:
        """Mirror daemon polling status semantics without ever affecting mail sync.
        保护 D1 数据库免受高频写入冲击：
        仅在以下时机向 Worker 回写状态（执行 D1 写事务）：
        1. 本轮有新邮件入库（force=True）；
        2. 错误状态发生变化（成功与失败切换，或错误信息变更）；
        3. 距离上次上报已超过 15 分钟（心跳维持，刷新 last_sync_at）。
        """
        if not self.account.user_managed:
            return
        if isinstance(error, Exception) and quota_retry_at(error) is not None:
            return
        text = str(error) if error is not None else None
        now = time.monotonic()
        error_changed = (text != self._last_reported_error)
        heartbeat_due = (now - self._last_reported_at >= _D1_STATUS_HEARTBEAT_SECONDS)
        if not (force or error_changed or heartbeat_due):
            return
        try:
            report_sync_status(
                self.config.worker_base_url,
                self.config.admin_token,
                self.account.id,
                text,
                state=self.state,
            )
            self._last_reported_error = text
            self._last_reported_at = now
        except Exception as status_error:  # defensive: telemetry must never kill IDLE
            log.warning("Account %s IDLE status report failed: %s",
                        self.account.id, status_error)

    def do_sync(self, client: IMAPClient, folders: list[str] | tuple[str, ...] | None = None, *, initial: bool = False) -> dict:
        with self._sync_lock:
            if folders is not None:
                result = sync_imap(client, self.config, self.account, self.state, folders=folders)
            else:
                result = sync_imap(client, self.config, self.account, self.state)
            # Active IDLE accounts bypass the daemon polling success path. Keep
            # failure backoff and Worker last_sync_at/last_error semantics identical.
            self.state.record_success(self.account.id)
            synced = result.get("synced", 0)
            warning = _effective_sync_warning(
                sync_warning(result), folders, self.account.folders, self._last_reported_error,
            )
            self._report_status(warning, force=(initial or synced > 0))
            return result

    def run(self):
        log.info("IMAP IDLE worker started for account %s (%s:%s)",
                 self.account.id, self.account.host, self.account.port)
        consecutive_errors = 0
        client: IMAPClient | None = None

        while not self.is_stopped():
            if self.quota_gate is not None and self.quota_gate.paused_until() is not None:
                self.last_progress_at = time.monotonic()
                if self._stop_event.wait(min(30, self.idle_refresh_seconds)):
                    break
                self.last_progress_at = time.monotonic()
                continue
            if self.state.should_skip_account(self.account.id):
                _, skip_until_ts = self.state.get_fail_state(self.account.id)
                log.info("IDLE worker exit for %s: circuit-breaker open until ts=%.0f",
                         self.account.id, skip_until_ts)
                break
            client = None
            try:
                client = self.client_factory(self.account)
                _enable_socket_keepalive(client)
                self.last_progress_at = time.monotonic()
                has_idle = client.has_capability("IDLE")
                if not has_idle:
                    if not self.enable_noop_fallback:
                        _mark_idle_unsupported(self.account)
                        log.warning("Account %s does not support IDLE; falling back to daemon polling",
                                    self.account.id)
                        try:
                            client.logout()
                        except Exception:
                            pass
                        return

                mode_str = "IDLE monitoring" if has_idle else f"long-lived NOOP polling (interval={self.noop_poll_interval_seconds}s)"
                log.info("Account %s connected for %s", self.account.id, mode_str)
                try:
                    r = self.do_sync(client, initial=not self._initial_sync_done)
                    self._initial_sync_done = True
                    self.last_progress_at = time.monotonic()
                    log.info("Account %s initial %s sync complete: synced=%d dropped=%d",
                             self.account.id, "IDLE" if has_idle else "NOOP",
                             r.get("synced", 0), r.get("dropped", 0))
                except Exception as sync_err:
                    if quota_retry_at(sync_err) is not None:
                        raise
                    self.state.record_error(
                        self.account.id,
                        error=str(sync_err),
                        error_kind=classify_error(sync_err),
                    )
                    self._report_status(sync_err)
                    log.warning("Account %s initial sync warning: %s",
                                self.account.id, sync_err)

                primary_folder = self.account.folders[0] if self.account.folders else "INBOX"
                secondary_folders = self.account.folders[1:] if len(self.account.folders) > 1 else []
                connected_at = time.monotonic()
                last_secondary_sync_at = time.monotonic()
                cycles_since_connect = 0

                while not self.is_stopped():
                    if self.quota_gate is not None and self.quota_gate.paused_until() is not None:
                        log.info("IDLE worker exit for %s (inner loop): D1 quota pause active",
                                 self.account.id)
                        try:
                            client.logout()
                        except Exception:
                            pass
                        client = None
                        break
                    if self.state.should_skip_account(self.account.id):
                        _, skip_until_ts = self.state.get_fail_state(self.account.id)
                        log.info("IDLE worker exit for %s (inner loop): circuit-breaker open until ts=%.0f",
                                 self.account.id, skip_until_ts)
                        try:
                            client.logout()
                        except Exception:
                            pass
                        client = None
                        break

                    if has_idle:
                        client.select_folder(primary_folder, readonly=True)
                        client.idle()
                        responses = client.idle_check(timeout=self.idle_refresh_seconds)
                        self.last_progress_at = time.monotonic()
                        client.idle_done()

                        if self.is_stopped():
                            try:
                                client.logout()
                            except Exception:
                                pass
                            client = None
                            break

                        has_event = bool(responses)
                        if has_event:
                            log.info("Account %s received IDLE event from server: %s -> syncing immediately!",
                                     self.account.id, responses)

                        try:
                            # 如果收到真实推信事件，或者已超过 15 秒需要检查次要目录（如 Junk），则同步全部目录；
                            # 如果只是普通的快速唤醒且未到 15 秒检查周期，则仅同步主目录，
                            # 避免每个 5 秒都在 INBOX 与 Junk 间频繁切目录，同时确保垃圾箱邮件在 15 秒内准时收取绝不遗漏。
                            need_secondary = (
                                not secondary_folders
                                or has_event
                                or (time.monotonic() - last_secondary_sync_at >= _SECONDARY_FOLDER_SYNC_INTERVAL_SECONDS)
                            )
                            target_folders = self.account.folders if need_secondary else [primary_folder]
                            res = self.do_sync(client, folders=target_folders)
                            self.last_progress_at = time.monotonic()

                            if need_secondary:
                                last_secondary_sync_at = time.monotonic()

                            if has_event or res.get("synced", 0) > 0:
                                log.info("Account %s instant sync done: synced=%d dropped=%d",
                                         self.account.id, res.get("synced", 0), res.get("dropped", 0))
                        except Exception as loop_sync_err:
                            log.warning("Account %s loop sync error: %s", self.account.id, loop_sync_err)
                            raise
                    else:
                        if self._stop_event.wait(self.noop_poll_interval_seconds):
                            break

                        client.select_folder(primary_folder, readonly=True)
                        try:
                            client.noop()
                            self.last_progress_at = time.monotonic()
                        except Exception as noop_err:
                            log.warning("Account %s NOOP failed: %s", self.account.id, noop_err)
                            raise

                        try:
                            res = self.do_sync(client)
                            self.last_progress_at = time.monotonic()
                            if res.get("synced", 0) > 0:
                                log.info("Account %s NOOP poll sync done: synced=%d dropped=%d",
                                         self.account.id, res.get("synced", 0), res.get("dropped", 0))
                        except Exception as loop_sync_err:
                            log.warning("Account %s NOOP loop sync error: %s", self.account.id, loop_sync_err)
                            raise

                    consecutive_errors = 0
                    cycles_since_connect += 1
                    session_age = time.monotonic() - connected_at

                    # 主动连接周期置换（Connection Recycling）：
                    # 腾讯 QQ 邮箱及部分 IMAP 服务端在同一个 TCP 会话维持过久或经历数十次 IDLE/SELECT 后，
                    # 会在服务端静默注销推信广播监听，导致连接假死退化为 60s 轮询。
                    # 主动周期性平滑重建连接可确保上游推信管道永远保持秒级响应。
                    if session_age >= self.max_session_seconds or cycles_since_connect >= self.max_session_cycles:
                        log.info(
                            "Account %s reached IDLE session recycling threshold (age=%.0fs, cycles=%d); "
                            "smoothly reconnecting to refresh push subscription",
                            self.account.id, session_age, cycles_since_connect,
                        )
                        try:
                            client.logout()
                        except Exception:
                            pass
                        client = None
                        break  # 优雅退出内层循环，由外层无等待快速重建新连接

            except Exception as e:
                self._report_status(e)
                kind = classify_error(e)
                consecutive_errors += 1
                backoff = _reconnect_backoff(consecutive_errors)
                if client is not None:
                    try:
                        client.logout()
                    except Exception:
                        pass
                    client = None

                # 区分「本地隧道口死了」与「上游邮箱不可达」：ConnectionRefused
                # 多半是 1080 隧道未监听，一次毫秒级 probe 就能定性。
                if isinstance(e, ConnectionRefusedError) and not probe_socks5_proxy():
                    log.warning(
                        "Account %s SOCKS5 tunnel %s:%d is down (probe refused); "
                        "overseas IMAP cannot recover until the tunnel is restored",
                        self.account.id, *get_socks5_proxy(),
                    )
                elif kind == "proxy" and probe_http_proxy() is False:
                    log.warning(
                        "Account %s local HTTP(S) proxy is unreachable; check mihomo/proxy service",
                        self.account.id,
                    )

                retry_at = quota_retry_at(e)
                if retry_at is not None:
                    now = time.time()
                    if self.quota_gate is not None:
                        self.quota_gate.record(retry_at, now=now)
                    self.state.record_rate_limit_backoff(
                        self.account.id, backoff_sec=max(1, retry_at - now), now=now,
                        error=str(e), error_kind=kind)
                    log.warning("Account %s database quota exhausted; sync paused until UTC epoch %.0f",
                                self.account.id, retry_at)
                    return

                if _is_netease(self.account) and _is_netease_rate_limit(e):
                    self.state.record_rate_limit_backoff(
                        self.account.id, backoff_sec=1800, error=str(e), error_kind="ratelimit")
                    log.warning("Account %s NetEase rate-limited in IDLE (%s); backing off 1800s",
                                self.account.id, e)
                    return

                # 连接类失败只需可见性（last_error 上健康页），不套用主循环的
                # record_failure 熔断计数——worker 自有 5 次阈值轻量冷却语义，
                # 冷却期间 daemon 主循环会接管兜底轮询并施加真正的熔断。
                # 若在这里 record_failure，3 次瞬时抖动就会触发 900s 熔断。
                self.state.record_error(self.account.id, error=str(e), error_kind=kind)

                if consecutive_errors >= _IDLE_FAILURE_THRESHOLD:
                    _mark_idle_cooldown(self.account)
                    log.warning(
                        "Account %s connection repeatedly unstable (%s); falling back to daemon polling "
                        "for %ds before retrying",
                        self.account.id, e, _IDLE_RETRY_COOLDOWN_SECONDS,
                    )
                    return

                log.warning("Account %s connection lost (%s), reconnecting in %ds...",
                            self.account.id, e, backoff)
                if self._stop_event.wait(backoff):
                    break

        if client is not None:
            try:
                client.logout()
            except Exception:
                pass
        log.info("IMAP IDLE worker stopped for account %s", self.account.id)


def _resolve_client_factory(acc: AccountConfig, config: Config | None = None):
    if acc.oauth is not None:
        try:
            return oauth_client_factory(acc, config)
        except (KeyError, AttributeError, TypeError) as e:
            if _is_msa_like(acc):
                log.error(
                    "entry %s: MSA (Hotmail/Outlook) oauth factory failed (%s) — refresh_token "
                    "过期/吊销或 provider 误配，该账号已无法以基础认证登录（微软已禁用），"
                    "需要重新授权拿到新 token 才能恢复 IDLE。",
                    acc.id, e,
                )
            else:
                log.error("entry %s: unsupported oauth provider for IDLE, falling back to basic login", acc.id)
    return default_client_factory


def stop_all_idle_workers(timeout: float = 5.0) -> None:
    """Signal all IDLE workers to stop and join them outside the registry lock."""
    with _lock:
        workers = list(_active_idle_workers.values())
    for w in workers:
        w.stop()
    deadline = time.monotonic() + timeout
    for w in workers:
        remaining = max(0.0, deadline - time.monotonic())
        join_fn = getattr(w, "join", None)
        if callable(join_fn):
            join_fn(timeout=remaining)
    with _lock:
        _active_idle_workers.clear()
        _active_idle_folders.clear()
        _active_idle_specs.clear()
        _active_idle_rts.clear()


def ensure_idle_workers(config: Config, state: SyncState, accounts: list[AccountConfig],
                        quota_gate: D1QuotaGate | None = None) -> None:
    to_join: list[tuple[str, ImapIdleWorker]] = []
    now = time.monotonic()
    with _lock:
        current_ids = {a.id for a in accounts}

        for aid in list(_active_idle_specs):
            if aid not in _active_idle_workers:
                _active_idle_specs.pop(aid, None)

        for aid, worker in list(_active_idle_workers.items()):
            reason = _stale_worker_reason(aid, worker, current_ids, now)
            if reason is not None:
                log.info("stopping stale IDLE worker for account %s: %s", aid, reason)
                if worker.is_alive():
                    worker.stop()
                    to_join.append((aid, worker))
                else:
                    _stop_active_worker_locked(aid)

        for registry in (_idle_unsupported, _idle_retry_after):
            for aid in list(registry):
                if aid not in current_ids:
                    registry.pop(aid, None)

        for acc in accounts:
            folders = _folder_key(acc)
            spec = _worker_spec(acc)
            previous_folders = _active_idle_folders.get(acc.id)
            previous_spec = _active_idle_specs.get(acc.id)
            ext_rt_changed = acc.id in _active_idle_workers and _is_external_rt_change(acc, _active_idle_rts.get(acc.id))
            if (previous_folders is not None and previous_folders != folders) or (
                previous_spec is not None and previous_spec != spec
            ) or ext_rt_changed:
                stale = _active_idle_workers.get(acc.id)
                if stale is not None:
                    stale.stop()
                    to_join.append((acc.id, stale))
            elif acc.id in _active_idle_workers:
                rt = _account_rt(acc)
                if rt:
                    _active_idle_rts[acc.id] = rt

    # Perform blocking join() OUTSIDE _lock so status queries never stall.
    still_alive = _join_stale_workers(to_join)

    with _lock:
        for aid, stale in to_join:
            if aid not in still_alive and _active_idle_workers.get(aid) is stale:
                _pop_worker_registries(aid, _active_idle_workers, _active_idle_folders, _active_idle_specs, _active_idle_rts)

        for acc in accounts:
            if acc.id in still_alive:
                continue
            if state.should_skip_account(acc.id):
                active = _active_idle_workers.get(acc.id)
                if active is not None:
                    _, skip_until_ts = state.get_fail_state(acc.id)
                    log.info("pausing IDLE worker for account %s: circuit-breaker open until ts=%.0f",
                             acc.id, skip_until_ts)
                _stop_active_worker_locked(acc.id)
                continue
            if acc.source in ("graph_outlook", "agently") or acc.protocol == "pop3":
                _stop_active_worker_locked(acc.id)
                continue
            # 自愈修复：若为 Gmail / QQ / Outlook / 海外邮箱且历史曾被误 pinned 到 POP3，立即解除 pin 恢复实时推送
            if (acc.source in ("imap_gmail", "imap_qq", "imap_outlook")
                    or is_overseas_imap_host(acc.host)
                    or acc.protocol == "imap") and state.is_fallback_pinned(acc.id):
                state.set_fallback_pinned(acc.id, False)
            if state.is_fallback_pinned(acc.id):
                _stop_active_worker_locked(acc.id)
                continue

            fingerprint = _idle_fingerprint(acc)
            unsupported_fingerprint = _idle_unsupported.get(acc.id)
            if unsupported_fingerprint == fingerprint:
                continue
            if unsupported_fingerprint is not None:
                _idle_unsupported.pop(acc.id, None)

            cooldown = _idle_retry_after.get(acc.id)
            if cooldown is not None:
                cooldown_fingerprint, retry_at = cooldown
                if cooldown_fingerprint != fingerprint:
                    _idle_retry_after.pop(acc.id, None)
                elif time.monotonic() < retry_at:
                    continue
                else:
                    _idle_retry_after.pop(acc.id, None)

            folders = _folder_key(acc)
            spec = _worker_spec(acc)
            worker = _active_idle_workers.get(acc.id)
            if worker is None or not worker.is_alive():
                worker = ImapIdleWorker(config, acc, state,
                                        client_factory=_resolve_client_factory(acc, config))
                if quota_gate is not None:
                    worker.quota_gate = quota_gate
                worker.start()
                _active_idle_workers[acc.id] = worker
            _active_idle_folders[acc.id] = folders
            _active_idle_specs[acc.id] = spec
            _active_idle_rts[acc.id] = _account_rt(acc)
