import threading
import time

import requests
from imapclient import IMAPClient

from .config import AccountConfig
from .proxy_client import create_imap_client
from .token_store import make_rotated_callback, redemption_lock, refresh_rt_from_config

# MSA 个人号的 refresh_token 每次兑换都轮换。服务端按固定会话时长掐掉 IMAP
# 后，若每次重连都重新兑换，会把刷新令牌消耗得远快于访问令牌的真实寿命。
# 缓存键是 (client_id, 兑换后的 refresh_token)：同一应用下的多张卡不会串号，
# 其他路径轮换过 RT 后旧键自然失效。
_MSA_REFRESH_SKEW_SECONDS = 300
_MSA_DEFAULT_TTL_SECONDS = 3600
_MSA_MIN_TTL_SECONDS = 60
# IMAP 读信与 SMTP 发信使用不同的委托权限。MSA 的 token 端点在携带 scope 时
# 只返回该 scope 的 access_token，因此发信必须单独请求 SMTP.Send——否则
# XOAUTH2 SMTP 会拿一个没有发信权限的 token 去认证（535/401）。
# 读信缓存仍只按 IMAP scope 记录，发信兑换不写读缓存：两者访问令牌不可互换。
_MSA_IMAP_SCOPE = "https://outlook.office.com/IMAP.AccessAsUser.All offline_access"
_MSA_SMTP_SCOPE = "https://outlook.office.com/SMTP.Send offline_access"
_msa_access_cache: dict[tuple[str, str], tuple[str, float]] = {}
# 发信 token 单独缓存：权限不同不能混用，键格式与读信缓存一致
# （client_id, 兑换后的 refresh_token）。发信频率低但一封一封兑换同样会
# 无谓消耗 RT，按同一提前刷新窗口复用即可。
_msa_smtp_access_cache: dict[tuple[str, str], tuple[str, float]] = {}
_msa_cache_lock = threading.Lock()


def _handle_rotated(oauth: dict, data: dict, on_rotated) -> None:
    """接住 token 响应里轮换出的新 refresh_token。

    MSA/consumers 兑换必然轮换 RT：丢掉 = 下轮兑换 400、账号永久失联
    （2026-09-11 烧卡事故根因）。内存立即替换 + on_rotated 回调落盘。
    持久化失败由回调抛出，让当前 OAuth 建连失败而不是假装成功。
    """
    new_rt = data.get("refresh_token")
    if new_rt and new_rt != oauth.get("refresh_token"):
        oauth["refresh_token"] = new_rt
        if on_rotated:
            on_rotated(new_rt)


def gmail_access_token(oauth: dict, on_rotated=None) -> str:
    r = requests.post("https://oauth2.googleapis.com/token", data={
        "client_id": oauth["client_id"], "client_secret": oauth["client_secret"],
        "refresh_token": oauth["refresh_token"], "grant_type": "refresh_token",
    }, timeout=30)
    r.raise_for_status()
    data = r.json()
    _handle_rotated(oauth, data, on_rotated)
    return data["access_token"]


def outlook_access_token(oauth: dict, on_rotated=None) -> str:
    """Microsoft 365 / organizational accounts (work & school).

    Uses the /common tenant with a confidential client (client_secret required).
    Kept for backward compatibility with existing deployments that registered a
    Microsoft Entra app with a secret.
    """
    r = requests.post("https://login.microsoftonline.com/common/oauth2/v2.0/token", data={
        "client_id": oauth["client_id"], "client_secret": oauth["client_secret"],
        "refresh_token": oauth["refresh_token"], "grant_type": "refresh_token",
        "scope": "https://outlook.office.com/IMAP.AccessAsUser.All offline_access",
    }, timeout=30)
    r.raise_for_status()
    data = r.json()
    _handle_rotated(oauth, data, on_rotated)
    return data["access_token"]


def _msa_cache_key(client_id, refresh_token) -> tuple[str, str]:
    return (str(client_id or ""), str(refresh_token or ""))


def _cached_access_token(
    oauth: dict,
    cache: dict[tuple[str, str], tuple[str, float]],
    on_rotated=None,
    scope: str = _MSA_IMAP_SCOPE,
    now: float | None = None,
) -> str:
    """按 scope 对应的缓存复用 access_token；缓存键始终是轮换后的 RT。"""
    current_rt = oauth.get("refresh_token")
    key = _msa_cache_key(oauth.get("client_id"), current_rt)
    current = now if now is not None else time.monotonic()
    with _msa_cache_lock:
        cached = cache.get(key)
        if cached is not None and cached[1] > current:
            return cached[0]
    access, new_rt, expires_in = _redeem_msa_access_token(oauth, on_rotated, scope=scope)
    ttl = expires_in if isinstance(expires_in, (int, float)) and expires_in > 0 else _MSA_DEFAULT_TTL_SECONDS
    deadline = current + max(_MSA_MIN_TTL_SECONDS, float(ttl) - _MSA_REFRESH_SKEW_SECONDS)
    stored_rt = new_rt or current_rt
    stored_key = _msa_cache_key(oauth.get("client_id"), stored_rt)
    with _msa_cache_lock:
        if stored_key != key:
            cache.pop(key, None)
        cache[stored_key] = (access, deadline)
    return access


def cached_msa_access_token(oauth: dict, on_rotated=None, now: float | None = None) -> str:
    """复用尚未到期的 MSA access_token，避免每次 IMAP 重连都轮换 refresh_token。

    命中条件是调用方当前持有的 refresh_token 与缓存键一致且未到提前刷新窗口。
    兑换成功后改记在轮换后的 RT 上，下次重连回读到新 RT 即可命中。
    """
    return _cached_access_token(oauth, _msa_access_cache, on_rotated, _MSA_IMAP_SCOPE, now)


def _redeem_msa_access_token(
    oauth: dict,
    on_rotated=None,
    scope: str = _MSA_IMAP_SCOPE,
) -> tuple[str, str | None, int | float | None]:
    """向 /consumers 兑换一次。返回 access_token、轮换后的 RT、expires_in。

    scope 决定 access_token 的委托权限；MSA 只签发请求中列出的权限。
    """
    payload = {
        "client_id": oauth["client_id"],
        "refresh_token": oauth["refresh_token"],
        "grant_type": "refresh_token",
        "scope": scope,
    }
    if oauth.get("client_secret"):
        payload["client_secret"] = oauth["client_secret"]
    r = requests.post(
        "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
        data=payload, timeout=30,
    )
    r.raise_for_status()
    data = r.json()
    _handle_rotated(oauth, data, on_rotated)
    return data["access_token"], data.get("refresh_token"), data.get("expires_in")


def msa_access_token(oauth: dict, on_rotated=None) -> str:
    """Personal Microsoft accounts (Hotmail / Outlook.com / Live).

    Consumer MSA uses the /consumers tenant with a public client. A
    client_secret is NOT required (and usually not present). If one happens to
    be configured it is forwarded as-is — harmless and compatible.

    ⚠️ 响应必然携带轮换后的新 refresh_token：on_rotated 落盘是账号存活的前提。
    未过期的 access_token 会被复用，避免 IMAP 会话被服务端掐断后反复轮换 RT。
    """
    return cached_msa_access_token(oauth, on_rotated)


def msa_smtp_access_token(oauth: dict, on_rotated=None) -> str:
    """SMTP XOAUTH2 发信专用 access_token（仅 SMTP.Send scope）。

    读信继续走 msa_access_token 的 IMAP scope 缓存；发信刻意用独立的缓存——
    两种 access_token 的权限互不覆盖，混用会让其中一条链路认证失败。
    与读信同理，缓存避免每封邮件都兑换一次 RT（连续发信会无谓消耗刷新令牌）。
    """
    return _cached_access_token(
        oauth, _msa_smtp_access_cache, on_rotated, scope=_MSA_SMTP_SCOPE,
    )


_TOKEN_FN = {
    "gmail": gmail_access_token,
    "outlook": outlook_access_token,
    "msa": msa_access_token,
    # 注意：这里只注册 canonical provider。别名 hotmail / outlook_personal
    # 由 normalize_provider（在 oauth_client_factory 里先调用）归一化为 msa，
    # 不在此重复注册，避免两份映射漂移（单一事实来源）。
}


def normalize_provider(provider: str | None) -> str | None:
    """把 alias 归一化为 canonical provider 名；未知 provider 原样返回。

    canonical: gmail / outlook / msa
    aliases:   hotmail -> msa, outlook_personal -> msa
    """
    if provider is None:
        return None
    p = provider.strip().lower()
    if p in {"hotmail", "outlook_personal"}:
        return "msa"
    return p


def oauth_client_factory(account: AccountConfig, config=None):
    """构造 OAuth IMAP client factory。

    config 传入后，token 轮换自动持久化（静态写 config.json，用户账号回写 Worker）。
    transport 与基础认证 IMAP 共用 create_imap_client，确保 direct / SOCKS 策略一致。

    整个「回读最新 RT → 兑换 → XOAUTH2 建连」在进程级 redemption_lock 内完成：
    IDLE / 轮询 / mutation 三条路径同进程，并发兑换同一 RT 会让其中一份立刻失效。
    """
    provider = normalize_provider((account.oauth or {}).get("provider"))
    token_fn = _TOKEN_FN[provider]
    on_rotated = make_rotated_callback(config, account)

    def factory(acc: AccountConfig) -> IMAPClient:
        with redemption_lock():
            refresh_rt_from_config(config, acc)
            access = token_fn(acc.oauth or {}, on_rotated)
            c = create_imap_client(acc, timeout=30)
            c.oauth2_login(acc.username, access)
            return c
    return factory
