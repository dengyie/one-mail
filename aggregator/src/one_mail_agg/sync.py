import logging
import time

from imapclient import IMAPClient
from imapclient.exceptions import IMAPClientAbortError, IMAPClientError

from .config import Config, AccountConfig
from .state import SyncState
from .imap_base import fetch_new_messages
from .normalize import normalize_message
from .uploader import upload_emails, quota_retry_at
from .pop3_source import connect_pop3, fetch_new_pop3_messages, uidl_to_key
from .proxy_client import (
    ProxiedIMAPClient,
    create_imap_client,
    _maybe_send_id,
    OVERSEAS_IMAP_HOSTS,
    is_overseas_imap_host,
)
from .folder_catalog import maybe_sync_imap_folder_catalog

log = logging.getLogger("one-mail-agg")

# 单封邮件「投递→入库」的可观测阈值。收信劣化复盘（2026-11-11/12）每次都要
# SSH + D1 手工对账 internal_date 才能算出延迟；超过该龄期的批次直接在日志里
# 留可 grep 的 INFO 轨迹（mail_age = now - min(internal_date)，整批最老的那封，
# 才能代表 worst-case 投递延迟）。≥300s 属结构性上界之外的严重劣化，升级
# WARNING 让告警/巡检按 level 起筛就能抓到，不必全文 grep。
_INGEST_LAG_LOG_THRESHOLD_SECONDS = 60.0
_INGEST_LAG_WARNING_THRESHOLD_SECONDS = 300.0


def _log_ingest_lag(account_id: str, batch: list[dict], folder_hint: str | None = None) -> None:
    """上传成功后按批次内最小 internal_date 报告最老邮件的龄期（仅超阈值时）。"""
    if not batch:
        return
    # 过滤掉缺失/为 0 的 internal_date：min 对单个脏行极其敏感（0 会吞掉整批信号）。
    timestamps = [row.get("internal_date") for row in batch
                  if isinstance(row, dict) and row.get("internal_date")]
    if not timestamps:
        return
    age_seconds = max(0.0, time.time() * 1000 - min(timestamps)) / 1000.0
    if age_seconds < _INGEST_LAG_LOG_THRESHOLD_SECONDS:
        return
    suffix = f" folder={folder_hint}" if folder_hint else ""
    message = ("ingest lag account=%s%s: oldest mail is %.0fs old (delivered -> stored)"
               % (account_id, suffix, age_seconds))
    if age_seconds >= _INGEST_LAG_WARNING_THRESHOLD_SECONDS:
        log.warning(message)
    else:
        log.info(message)


def _imap_fallback_allowed(error: Exception) -> bool:
    """Only transport aborts / known Unsafe Login policy failures may fall back."""
    return (isinstance(error, (IMAPClientAbortError, OSError)) or
            (isinstance(error, IMAPClientError) and "unsafe login" in str(error).lower()))


def _only_inbox(account: AccountConfig) -> bool:
    folders = [str(folder).strip().upper() for folder in account.folders]
    return folders == ["INBOX"]


def _safe_auto_pop3_fallback(account: AccountConfig, state: SyncState,
                             error: Exception) -> bool:
    """POP3 auto fallback is safe only before this account ever entered IMAP.

    IMAP and POP3 deliberately use different source-key namespaces. Once a SELECT
    has succeeded, UIDVALIDITY is durable evidence that this account belongs to the
    IMAP namespace. Switching later would allow the same INBOX message to be inserted
    again under a POP3 UIDL key. Multi-folder accounts are also never auto-fallen back
    because POP3 cannot preserve their folder semantics.
    """
    return (
        account.protocol == "auto"
        and account.source not in ("imap_gmail", "imap_qq", "imap_outlook")
        and not is_overseas_imap_host(account.host)
        and account.oauth is None
        and _only_inbox(account)
        and not state.has_imap_history(account.id)
        and _imap_fallback_allowed(error)
    )


def default_client_factory(account: AccountConfig) -> IMAPClient:
    c = create_imap_client(
        account,
        timeout=30,
        direct_client_cls=IMAPClient,
        proxied_client_cls=ProxiedIMAPClient,
    )
    c.login(account.username, account.password)
    _maybe_send_id(c, account)
    return c


def _account_result(synced: int, dropped: int, protocol: str,
                    *, dropped_folders: list[str] | None = None,
                    failed_folders: list[str] | None = None,
                    warning: str | None = None) -> dict:
    result = {"synced": synced, "dropped": dropped, "protocol": protocol}
    if dropped_folders:
        result["dropped_folders"] = list(dropped_folders)
    if failed_folders:
        result["failed_folders"] = list(failed_folders)
    if warning:
        result["warning"] = warning
    return result


def sync_warning(result: dict) -> str | None:
    """把一轮同步里的**非致命部分失败**渲染成状态文本，交给上层回写账号状态。

    刻意只用 `failed_folders`（本轮真的跑挂了、下一轮会重试的目录，如垃圾邮件箱），
    不用 `dropped_folders`/`warning`：后者是 POP3 账号「只能同步 INBOX」这种**结构性、
    永久**的事实，回写成 last_error 会让那些账号在 UI 上永远挂着红色错误标签。
    """
    failed = result.get("failed_folders")
    if not failed:
        return None
    return "folder sync failed this round: " + ", ".join(str(f) for f in failed)


def sync_imap(
    client,
    config: Config,
    account: AccountConfig,
    state: SyncState,
    folders: list[str] | tuple[str, ...] | None = None,
) -> dict:
    total = 0
    dropped = 0
    catalog_attempted = False
    failed_folders: list[str] = []
    target_folders = folders if folders is not None else account.folders
    primary_folder = account.folders[0] if account.folders else None
    for index, folder in enumerate(target_folders):
        try:
            sel = client.select_folder(folder, readonly=True)
            uidvalidity = int(sel[b"UIDVALIDITY"])
            oversize = []
            deferred_uids = []
            if getattr(client, "_fake_fetch_compat", False):
                msgs = fetch_new_messages(client, account, folder, state, oversize=oversize)
            else:
                try:
                    msgs = fetch_new_messages(
                        client, account, folder, state, oversize=oversize,
                        deferred_uids=deferred_uids,
                    )
                except TypeError:
                    msgs = fetch_new_messages(client, account, folder, state, oversize=oversize)
            dropped += len(oversize)
            if msgs:
                batch = []
                for m in msgs:
                    try:
                        batch.append(normalize_message(
                            m.raw_bytes, account, folder, uidvalidity,
                            m.uid, m.internal_date_ms,
                            provider_thread_id=m.gmail_thread_id))
                    except Exception as e:
                        dropped += 1
                        log.warning("skip imap message uid=%s folder=%s account=%s: %r",
                                    m.uid, folder, account.id, e)
                if batch:
                    upload_emails(config, batch)
                    total += len(batch)
                    _log_ingest_lag(account.id, batch, folder_hint=folder)
                # upload 成功后才推进；同时提交被推迟的跨超限 UID 水位。
                max_uid = max([m.uid for m in msgs] + deferred_uids)
                state.set_last_uid_max(account.id, folder, max_uid)
        except Exception as error:
            # 次要目录（如新接入的垃圾邮件箱，永远追加在 folders[0] 之后）失败只跳过该目录，
            # 已同步目录的水位不回退，失败目录下一轮重试——接入新目录不该拖垮整账号。
            # 例外一：D1 写入配额耗尽必须上抛，让上层暂停账号而非空转重试。
            # 例外二：主目录（folders[0]，聚合器对其建立 IDLE）失败语义保持不变——账号
            # 健康状态由它承载，auto 单目录账号还可能要安全降级 POP3，必须照旧上抛。
            is_primary = (folder == primary_folder) if primary_folder is not None else (index == 0)
            if quota_retry_at(error) is not None or is_primary:
                raise
            failed_folders.append(folder)
            log.warning("imap folder sync failed account=%s folder=%s: %r",
                        account.id, folder, error)
            continue
        if not catalog_attempted:
            maybe_sync_imap_folder_catalog(client, config, account)
            catalog_attempted = True
    if failed_folders:
        # 单条 log.warning 每个失败目录各一行，容易被忽略；这里给出一条账号级汇总，让
        # 「垃圾邮件箱一直同步不上」在运维日志里有稳定、可 grep 的落点。
        log.warning("imap account=%s %d secondary folder(s) failed this round: %s",
                    account.id, len(failed_folders), ", ".join(failed_folders))
    return _account_result(total, dropped, "imap", failed_folders=failed_folders or None)


def sync_pop3(account: AccountConfig, config: Config, state: SyncState) -> dict:
    non_inbox = [folder for folder in account.folders if str(folder).strip().upper() != "INBOX"]
    if non_inbox:
        log.warning("pop3 account=%s cannot sync non-INBOX folders; dropped=%d: %s",
                    account.id, len(non_inbox), ", ".join(non_inbox))
    if not any(str(folder).strip().upper() == "INBOX" for folder in account.folders):
        raise ValueError(
            f"pop3 {account.id}: folders must include INBOX; POP3 cannot sync non-INBOX folders")
    conn = connect_pop3(account)
    try:
        oversize: list[str] = []
        msgs = fetch_new_pop3_messages(conn, account, "INBOX", state, oversize=oversize)
        if not msgs:
            warning = ("POP3 only supports INBOX; non-INBOX folders were dropped: "
                       + ", ".join(non_inbox)) if non_inbox else None
            return _account_result(0, len(oversize) + len(non_inbox), "pop3",
                                   dropped_folders=non_inbox, warning=warning)
        batch, uploaded_uidls = [], []
        dropped = len(oversize) + len(non_inbox)
        for m in msgs:
            try:
                batch.append(normalize_message(
                    m.raw_bytes, account, "INBOX", uidvalidity=0, uid=0,
                    internal_date_ms=m.internal_date_ms,
                    imap_uid_override=uidl_to_key(account, "INBOX", m.uidl)))
                uploaded_uidls.append(m.uidl)
            except Exception as e:
                dropped += 1
                log.warning("skip pop3 message uidl=%s account=%s: %r",
                            m.uidl, account.id, e)
        if not batch:
            raise RuntimeError(
                f"pop3 {account.id}: all {len(msgs)} pending messages failed to normalize "
                f"(dropped={dropped}), nothing uploaded and nothing marked seen")
        result = upload_emails(config, batch)
        inserted = result.get("inserted", len(batch))
        _log_ingest_lag(account.id, batch, folder_hint="INBOX")
        state.add_pop3_seen_many(account.id, "INBOX", uploaded_uidls)
        warning = ("POP3 only supports INBOX; non-INBOX folders were dropped: "
                   + ", ".join(non_inbox)) if non_inbox else None
        return _account_result(inserted, dropped, "pop3",
                               dropped_folders=non_inbox, warning=warning)
    finally:
        try:
            conn.quit()
        except Exception:
            pass


def sync_account(client_factory, config: Config, account: AccountConfig, state: SyncState) -> dict:
    """按协议同步；auto 只允许首次、INBOX-only 账号安全降级到 POP3。"""
    if account.protocol == "pop3":
        return sync_pop3(account, config, state)

    if state.is_fallback_pinned(account.id):
        # Pin 只属于 auto + 单 INBOX 配置。用户显式切回 IMAP，或后来增加了
        # 文件夹，都必须解除旧 pin，而不是被历史状态永久劫持到 POP3。
        # 修复：Gmail / QQ / Outlook / 海外邮箱 绝不应被锁定在 POP3（若历史有被误 pin 的账号，自动解除恢复 IMAP）。
        if (account.source in ("imap_gmail", "imap_qq", "imap_outlook")
                or is_overseas_imap_host(account.host)
                or account.protocol == "imap"):
            state.set_fallback_pinned(account.id, False)
        elif account.protocol == "auto" and _only_inbox(account):
            return sync_pop3(account, config, state)
        else:
            state.set_fallback_pinned(account.id, False)

    client = None
    try:
        client = client_factory(account)
    except (IMAPClientError, OSError) as error:
        if _safe_auto_pop3_fallback(account, state, error):
            return _fallback_to_pop3(config, account, state, error=error)
        raise

    try:
        return sync_imap(client, config, account, state)
    except (IMAPClientError, OSError) as error:
        if _safe_auto_pop3_fallback(account, state, error):
            return _fallback_to_pop3(config, account, state, error=error)
        raise
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass


def _fallback_to_pop3(config: Config, account: AccountConfig, state: SyncState,
                       *, error: Exception | None = None) -> dict:
    """执行已经判定安全的首次 POP3 fallback，并永久 pin 到 POP3。"""
    if not _only_inbox(account) or state.has_imap_history(account.id):
        if error is not None:
            raise error
        raise RuntimeError(f"unsafe POP3 fallback rejected for account {account.id}")

    res = sync_pop3(account, config, state)
    state.set_fallback_pinned(account.id, True)
    log.info("account=%s pinned to POP3 after first-use IMAP failure (synced=%d, dropped=%d)",
             account.id, res["synced"], res["dropped"])
    return res
