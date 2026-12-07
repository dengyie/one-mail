"""refresh_token 轮换持久化（单一事实来源）。

根因背景（2026-09-11 烧卡事故）：MSA/consumers 的 refresh_token 兑换时会轮换
（响应携带新 RT，旧 RT 随后失效）。任何通路丢弃新 RT = 下轮兑换 400、账号永久失联。

本模块是所有通路（graph / msa / gmail / outlook）轮换 RT 的唯一落点：

- 静态 config.json 账号：原子写回本地配置文件（os.replace）；
- 用户自助账号（user_mail_accounts，D1 存储）：POST 回写 Worker
  `/admin/unified/mail_accounts/:id/refresh_token`（x-admin-auth，Worker 用
  MAIL_CRED_ENCRYPTION_KEY 重加密后落 D1）。

轮换 RT 一旦出现，持久化就是 OAuth refresh 的一部分：写回失败必须抛错，避免
当前进程继续假装成功、重启后却只剩已经失效的旧 refresh_token。
"""
import contextlib
import json
import logging
import os
import threading
import time

import requests

from .config import Config
from .transport_retry import DIRECT_PROXIES, TRANSPORT_ERRORS, run_with_proxy_fallback

log = logging.getLogger("one-mail-agg")


class TokenPersistenceError(RuntimeError):
    """A rotated refresh token could not be durably persisted."""


# 多个 IDLE worker 可能同时刷新不同静态 OAuth 账号。config.json 是一个共享的
# read-modify-write 文档；若不把「读取最新文件 → 修改一个账号 → fsync/replace」
# 整段串行化，后写线程会用自己的旧快照覆盖先写线程的新 refresh_token。
_CONFIG_REWRITE_LOCK = threading.RLock()

# 进程内所有 OAuth/Graph refresh_token 兑换的排他锁（idle / poll / mutation 共用）。
# MSA/Gmail refresh_token 每次兑换都轮换：两个线程并发为同一账号兑换时，后完成的
# 响应带的是与先完成轮换结果冲突的旧 RT，两者之一即刻失效——这正是 2026-09-11
# 烧卡事故的并发版本。锁住「兑换 + 用新 RT 建连」整段（锁内完成，嵌套安全）。
_REDEMPTION_LOCK = threading.RLock()
_ACCOUNT_REDEMPTION_LOCKS: dict[str, threading.RLock] = {}
_ACCOUNT_LOCKS_GUARD = threading.Lock()
_SUPERSEDED_RT_MAP: dict[tuple[str, str], str] = {}
_ACTIVE_RT_BEFORE_REDEEM: dict[str, str] = {}
_MAX_SUPERSEDED_RT_ENTRIES = 1024
_LATEST_RT_LOCK = threading.Lock()
_WRITEBACK_OUTCOME = threading.local()


def _record_superseded_rt(aid: str, old_rt: str, new_rt: str) -> None:
    if not aid or not new_rt:
        return
    with _LATEST_RT_LOCK:
        if old_rt and old_rt != new_rt:
            _SUPERSEDED_RT_MAP[(aid, old_rt)] = new_rt
            if len(_SUPERSEDED_RT_MAP) > _MAX_SUPERSEDED_RT_ENTRIES:
                _SUPERSEDED_RT_MAP.pop(next(iter(_SUPERSEDED_RT_MAP)))
        _ACTIVE_RT_BEFORE_REDEEM[aid] = new_rt


def _resolve_superseded_rt(aid: str, current_rt: str) -> str:
    if not aid or not current_rt:
        return current_rt
    with _LATEST_RT_LOCK:
        cur = current_rt
        for _ in range(16):
            nxt = _SUPERSEDED_RT_MAP.get((aid, cur))
            if not nxt or nxt == cur:
                break
            cur = nxt
        return cur


def _lock_for_account(account_id: str | None) -> threading.RLock:
    if not account_id:
        return _REDEMPTION_LOCK
    key = str(account_id)
    with _ACCOUNT_LOCKS_GUARD:
        lock = _ACCOUNT_REDEMPTION_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _ACCOUNT_REDEMPTION_LOCKS[key] = lock
        return lock


@contextlib.contextmanager
def redemption_lock(account_id: str | None = None):
    """按账号维度的 OAuth/Graph token 兑换排他锁（嵌套安全，RLock）。

    用法：
        with redemption_lock(acc.id):
            refresh_rt_from_config(config, acc)
            access = token_fn(acc.oauth, on_rotated)
    """
    with _lock_for_account(account_id):
        yield


def acquire_redemption_lock(lock_fn, account_id: str | None = None):
    """Call `lock_fn(account_id)` when supported, else fall back to zero-arg mocks."""
    if lock_fn is redemption_lock:
        return lock_fn(account_id)
    return lock_fn()


def _wal_path(config: Config | None) -> str | None:
    base = getattr(config, "state_path", None) or getattr(config, "config_path", None)
    if not isinstance(base, str) or not base.strip():
        return None
    directory = os.path.dirname(os.path.abspath(base))
    return os.path.join(directory, "pending_rt_writebacks.json")


def _load_wal(path: str) -> dict[str, dict[str, str]]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            out: dict[str, dict[str, str]] = {}
            for k, v in data.items():
                if not k:
                    continue
                if isinstance(v, dict) and isinstance(v.get("rt"), str) and v.get("rt"):
                    out[str(k)] = {
                        "rt": v["rt"],
                        "prev_rt": str(v.get("prev_rt") or ""),
                    }
                elif isinstance(v, str) and v:
                    out[str(k)] = {"rt": v, "prev_rt": ""}
            return out
    except (OSError, ValueError):
        pass
    return {}


def _save_wal(path: str, entries: dict[str, dict[str, str]]) -> None:
    if not entries:
        try:
            if os.path.exists(path):
                os.unlink(path)
        except OSError:
            pass
        return
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(entries, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except OSError as exc:
        log.error("failed to save WAL refresh_token file %s: %s", path, exc)
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass
        raise


def _record_wal_rt(config: Config | None, account_id: str, rt: str, *, prev_rt: str = "") -> None:
    path = _wal_path(config)
    if not path or not rt:
        return
    with _CONFIG_REWRITE_LOCK:
        entries = _load_wal(path)
        existing = entries.get(str(account_id))
        effective_prev = prev_rt
        if existing and prev_rt and existing.get("rt") == prev_rt and existing.get("prev_rt"):
            effective_prev = existing["prev_rt"]
        entries[str(account_id)] = {"rt": rt, "prev_rt": effective_prev}
        _save_wal(path, entries)


def _clear_wal_rt(config: Config | None, account_id: str, *, expected_rt: str | None = None) -> None:
    path = _wal_path(config)
    if not path:
        return
    with _CONFIG_REWRITE_LOCK:
        entries = _load_wal(path)
        existing = entries.get(str(account_id))
        if existing is None:
            return
        if expected_rt is not None and existing.get("rt") != expected_rt:
            return
        entries.pop(str(account_id), None)
        _save_wal(path, entries)


def flush_pending_rt_writebacks(config: Config | None, skip_account_id: str | None = None) -> int:
    """Retry any user-account refresh_token writebacks buffered in the local WAL."""
    path = _wal_path(config)
    if not path or not getattr(config, "worker_base_url", None) or not getattr(config, "admin_token", None):
        return 0
    with _CONFIG_REWRITE_LOCK:
        entries = _load_wal(path)
    if not entries:
        return 0
    skip_aid = str(skip_account_id) if skip_account_id else None
    flushed = 0
    for aid in list(entries.keys()):
        if skip_aid and aid == skip_aid:
            continue
        with redemption_lock(aid):
            with _CONFIG_REWRITE_LOCK:
                current = _load_wal(path)
                entry = current.get(aid)
            if not entry:
                continue
            rt = entry["rt"]
            wal_prev = entry.get("prev_rt") or None
            _WRITEBACK_OUTCOME.value = None
            try:
                ok = report_refresh_token_to_worker(
                    config.worker_base_url, config.admin_token, aid, rt,
                    expected_prev_rt=wal_prev,
                )
            except TypeError:
                ok = report_refresh_token_to_worker(config.worker_base_url, config.admin_token, aid, rt)
            outcome = getattr(_WRITEBACK_OUTCOME, "value", None)
            if ok:
                _clear_wal_rt(config, aid, expected_rt=rt)
                flushed += 1
            elif outcome in ("gone", "rejected"):
                _clear_wal_rt(config, aid, expected_rt=rt)
            elif outcome == "transport":
                log.warning("aborting remaining WAL RT writebacks for this tick after Worker transport error")
                break
    return flushed


def refresh_rt_from_config(config: Config | None, account) -> None:
    """锁内把 account 的 refresh_token 刷成最新有效值，防止旧快照触发重复兑换。

    - 用户自助账号：按 `(account_id, old_rt) -> new_rt` 演进链与 pending WAL 前推，
      绝不覆盖用户 Web UI 重新授权写入的全新 refresh_token。
    - 静态账号：从 config.json 回读最新值。
    """
    if not isinstance(getattr(account, "oauth", None), dict):
        return
    aid = str(getattr(account, "id", "") or "")
    current_rt = str(account.oauth.get("refresh_token") or "").strip()
    if getattr(account, "user_managed", False):
        resolved = _resolve_superseded_rt(aid, current_rt)
        wal_file = _wal_path(config)
        if wal_file:
            wal_entry = _load_wal(wal_file).get(aid)
            if wal_entry:
                wal_rt = wal_entry["rt"]
                wal_prev = wal_entry["prev_rt"]
                if (wal_prev and wal_prev in (current_rt, resolved)) or (not wal_prev and not current_rt) or wal_rt == current_rt:
                    resolved = wal_rt
        if resolved and resolved != current_rt:
            account.oauth["refresh_token"] = resolved
            current_rt = resolved
        if aid and current_rt:
            with _LATEST_RT_LOCK:
                _ACTIVE_RT_BEFORE_REDEEM[aid] = current_rt
        return
    config_path = getattr(config, "config_path", None)
    if not config_path:
        resolved = _resolve_superseded_rt(aid, current_rt)
        if resolved and resolved != current_rt:
            account.oauth["refresh_token"] = resolved
            current_rt = resolved
        if aid and current_rt:
            with _LATEST_RT_LOCK:
                _ACTIVE_RT_BEFORE_REDEEM[aid] = current_rt
        return
    try:
        with open(config_path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return
    for acc in raw.get("accounts", []):
        if acc.get("id") == account.id and isinstance(acc.get("oauth"), dict):
            latest = acc["oauth"].get("refresh_token")
            if latest:
                account.oauth["refresh_token"] = latest
            return


def rewrite_config_refresh_token(config_path: str, account_id: str, new_refresh_token: str) -> bool:
    """把轮换后的 refresh_token 原子写回静态 config.json。返回是否写成功。

    临时文件与最终文件都强制 0600。整个 read-modify-replace 在进程级锁内完成，
    保证多个 OAuth 账号同时轮换时不会发生 lost update。
    """
    with _CONFIG_REWRITE_LOCK:
        tmp_path = f"{config_path}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            # 必须在锁内重新读取最新文件，不能使用调用方早先加载的 Config 快照。
            with open(config_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            for acc in raw.get("accounts", []):
                if acc.get("id") == account_id and isinstance(acc.get("oauth"), dict):
                    acc["oauth"]["refresh_token"] = new_refresh_token
                    break
            else:
                log.warning("persist refresh_token: account %s not found in %s", account_id, config_path)
                return False

            fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(raw, f, ensure_ascii=False, indent=2)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, config_path)
            os.chmod(config_path, 0o600)
            log.info("rotated refresh_token persisted to config for account %s", account_id)
            return True
        except Exception as e:
            log.error("persist refresh_token to config failed for account %s: %r", account_id, e)
            try:
                if os.path.exists(tmp_path):
                    os.unlink(tmp_path)
            except OSError:
                pass
            return False


def report_refresh_token_to_worker(worker_base_url: str, admin_token: str,
                                   account_id: str, new_refresh_token: str,
                                   *, expected_prev_rt: str | None = None) -> bool:
    """把轮换后的 refresh_token 回写 Worker（重加密落 D1）。返回是否成功。

    幂等回写：瞬时故障（网络异常 / HTTP 5xx，如 2026-11-12 03:10 的 Worker/D1
    500 窗口曾把 hotmail 账号误判为 connection lost）按 1s→3s 重试吸收；
    404（账号已删）与 409（Worker 已有更新的 RT）及其余非 408/429 4xx 是终态，重试无意义。
    """
    url = f"{worker_base_url}/admin/unified/mail_accounts/{account_id}/refresh_token"
    headers = {"x-admin-auth": admin_token}
    body = {"refresh_token": new_refresh_token}
    if expected_prev_rt:
        body["expected_prev_rt"] = expected_prev_rt
    delay = 1.0
    had_transport_error = False
    for attempt in range(3):
        try:
            r = run_with_proxy_fallback(
                lambda: requests.post(url, json=body, headers=headers, timeout=10),
                lambda: requests.post(url, json=body, headers=headers, timeout=10, proxies=DIRECT_PROXIES),
            )
            if r.status_code == 200:
                log.info("rotated refresh_token written back to Worker for account %s", account_id)
                _WRITEBACK_OUTCOME.value = "ok"
                return True
            if r.status_code in (404, 409):
                log.info("refresh_token write-back skipped for %s (HTTP %s)", account_id, r.status_code)
                _WRITEBACK_OUTCOME.value = "gone"
                return False
            log.warning("refresh_token write-back for %s failed (attempt %d/3): HTTP %s %s",
                        account_id, attempt + 1, r.status_code, r.text[:200])
            if r.status_code < 500:
                if r.status_code in (408, 429):
                    _WRITEBACK_OUTCOME.value = "retryable"
                else:
                    _WRITEBACK_OUTCOME.value = "rejected"
                return False
        except Exception as e:
            if isinstance(e, TRANSPORT_ERRORS):
                had_transport_error = True
            log.warning("refresh_token write-back for %s error (attempt %d/3): %s",
                        account_id, attempt + 1, e)
        if attempt < 2:
            time.sleep(delay)
            delay = 3.0
    _WRITEBACK_OUTCOME.value = "transport" if had_transport_error else "retryable"
    return False


def persist_rotated_refresh_token(
    config: Config,
    account,
    new_refresh_token: str,
    *,
    previous_refresh_token: str | None = None,
) -> None:
    """按账号归属选择持久化通道；先写本地 0600 WAL 再上报 Worker，失败时抛 TokenPersistenceError。"""
    if not new_refresh_token:
        return

    aid = str(getattr(account, "id", "") or "")
    with _LATEST_RT_LOCK:
        active_before = _ACTIVE_RT_BEFORE_REDEEM.get(aid, "")
    oauth_rt = str((getattr(account, "oauth", None) or {}).get("refresh_token") or "").strip()
    old_rt = active_before or str(previous_refresh_token or "").strip() or (
        oauth_rt if oauth_rt != new_refresh_token else ""
    )
    _record_superseded_rt(aid, old_rt, new_refresh_token)

    if getattr(account, "user_managed", False):
        _record_wal_rt(config, aid, new_refresh_token, prev_rt=old_rt)
        _WRITEBACK_OUTCOME.value = None
        ok = report_refresh_token_to_worker(
            config.worker_base_url,
            config.admin_token,
            account.id,
            new_refresh_token,
        )
        if getattr(_WRITEBACK_OUTCOME, "value", None) in ("gone", "rejected"):
            _clear_wal_rt(config, aid, expected_rt=new_refresh_token)
        if not ok:
            raise TokenPersistenceError(
                f"failed to persist rotated refresh_token for user account {account.id}")
        _clear_wal_rt(config, aid, expected_rt=new_refresh_token)
        return

    config_path = getattr(config, "config_path", None)
    if not config_path:
        raise TokenPersistenceError(
            f"rotated refresh_token for static account {account.id} has no config_path")
    if not rewrite_config_refresh_token(config_path, account.id, new_refresh_token):
        raise TokenPersistenceError(
            f"failed to persist rotated refresh_token for static account {account.id}")


def make_rotated_callback(config: Config | None, account):
    """给 token 函数用的 on_rotated 回调；config 为 None 时返回 None。"""
    if config is None:
        return None

    initial_rt = str((getattr(account, "oauth", None) or {}).get("refresh_token") or "").strip()

    def _on_rotated(new_refresh_token: str) -> None:
        persist_rotated_refresh_token(
            config,
            account,
            new_refresh_token,
            previous_refresh_token=initial_rt,
        )
    return _on_rotated
