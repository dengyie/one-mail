import threading
import time

import requests
from imapclient import IMAPClient

from .config import AccountConfig
from .proxy_client import create_imap_client
from .token_cache import IMAP_OAUTH_AT_CACHE
from .token_store import make_rotated_callback, redemption_lock, refresh_rt_from_config
from .transport_retry import DIRECT_PROXIES, run_with_proxy_fallback

# MSA 个人号的 refresh_token 每次兑换都轮换。服务端按固定会话时长掐掉 IMAP
# 后，若每次重连都重新兑换，会把刷新令牌消耗得远快于访问令牌的真实寿命。
# 缓存键是 (client_id, 兑换后的 refresh_token)：同一应用下的多张卡不会串号，
# 其他路径轮换过 RT 后旧键自然失效。
# 保持 >= 20 分钟剩余寿命，避免跨越 15 分钟 IDLE 周期尾部时出现 AccessTokenExpired。
_MSA_REFRESH_SKEW_SECONDS = 1200
_MSA_DEFAULT_TTL_SECONDS = 3600
_MSA_MIN_TTL_SECONDS = 60
_IMAP_OAUTH_AT_TTL_SECONDS = 2400.0
# IMAP 读信与 SMTP 发信使用不同的委托权限。MSA 的 token 端点在携带 scope 时
# 只返回该 scope 的 access_token，因此发信必须单独请求 SMTP.Send——否则
# XOAUTH2 SMTP 会拿一个没有发信权限的 token 去认证（535/401）。
# 读信缓存仍只按 IMAP scope 记录，发信兑换不写读缓存：两者访问令牌不可互换。
_MSA_IMAP_SCOPE = "https://outlook.office.com/IMAP.AccessAsUser.All offline_access"
_MSA_SMTP_SCOPE = "https://outlook.office.com/SMTP.Send offline_access"
_MSA_TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
_OUTLOOK_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
_msa_access_cache: dict[tuple[str, str], tuple[str, float]] = {}
_msa_smtp_access_cache: dict[tuple[str, str], tuple[str, float]] = {}
_outlook_smtp_access_cache: dict[tuple[str, str], tuple[str, float]] = {}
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
    payload = {
        "client_id": oauth["client_id"], "client_secret": oauth["client_secret"],
        "refresh_token": oauth["refresh_token"], "grant_type": "refresh_token",
    }
    r = run_with_proxy_fallback(
        lambda: requests.post("https://oauth2.googleapis.com/token", data=payload, timeout=30),
        lambda: requests.post("https://oauth2.googleapis.com/token", data=payload, timeout=30,
                              proxies=DIRECT_PROXIES),
    )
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
    payload = {
        "client_id": oauth["client_id"], "client_secret": oauth["client_secret"],
        "refresh_token": oauth["refresh_token"], "grant_type": "refresh_token",
        "scope": "https://outlook.office.com/IMAP.AccessAsUser.All offline_access",
    }
    r = run_with_proxy_fallback(
        lambda: requests.post("https://login.microsoftonline.com/common/oauth2/v2.0/token",
                              data=payload, timeout=30),
        lambda: requests.post("https://login.microsoftonline.com/common/oauth2/v2.0/token",
                              data=payload, timeout=30, proxies=DIRECT_PROXIES),
    )
    r.raise_for_status()
    data = r.json()
    _handle_rotated(oauth, data, on_rotated)
    return data["access_token"]


def _msa_cache_key(client_id, refresh_token) -> tuple[str, str]:
    return (str(client_id or ""), str(refresh_token or ""))


def _has_fresh_msa_cache(client_id, refresh_token, now: float | None = None) -> bool:
    key = _msa_cache_key(client_id, refresh_token)
    current = now if now is not None else time.monotonic()
    with _msa_cache_lock:
        cached = _msa_access_cache.get(key)
        return cached is not None and cached[1] > current


def _invalidate_msa_access_cache(client_id, refresh_token) -> None:
    key = _msa_cache_key(client_id, refresh_token)
    with _msa_cache_lock:
        _msa_access_cache.pop(key, None)


def _cached_access_token(
    oauth: dict,
    cache: dict[tuple[str, str], tuple[str, float]],
    on_rotated=None,
    scope: str = _MSA_IMAP_SCOPE,
    now: float | None = None,
    token_url: str = _MSA_TOKEN_URL,
) -> str:
    """按 scope 对应的缓存复用 access_token；缓存键始终是轮换后的 RT。"""
    current_rt = oauth.get("refresh_token")
    key = _msa_cache_key(oauth.get("client_id"), current_rt)
    current = now if now is not None else time.monotonic()
    with _msa_cache_lock:
        cached = cache.get(key)
        if cached is not None and cached[1] > current:
            return cached[0]
    access, new_rt, expires_in = _redeem_oauth_access_token(
        oauth, on_rotated, scope=scope, token_url=token_url,
    )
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
    """复用尚未到期的 MSA access_token，避免每次 IMAP 重连都轮换 refresh_token。"""
    return _cached_access_token(oauth, _msa_access_cache, on_rotated, _MSA_IMAP_SCOPE, now)


def _redeem_oauth_access_token(
    oauth: dict,
    on_rotated=None,
    scope: str = _MSA_IMAP_SCOPE,
    token_url: str = _MSA_TOKEN_URL,
) -> tuple[str, str | None, int | float | None]:
    payload = {
        "client_id": oauth["client_id"],
        "refresh_token": oauth["refresh_token"],
        "grant_type": "refresh_token",
        "scope": scope,
    }
    if oauth.get("client_secret"):
        payload["client_secret"] = oauth["client_secret"]
    r = run_with_proxy_fallback(
        lambda: requests.post(token_url, data=payload, timeout=30),
        lambda: requests.post(token_url, data=payload, timeout=30, proxies=DIRECT_PROXIES),
    )
    r.raise_for_status()
    data = r.json()
    _handle_rotated(oauth, data, on_rotated)
    return data["access_token"], data.get("refresh_token"), data.get("expires_in")


def _redeem_msa_access_token(
    oauth: dict,
    on_rotated=None,
    scope: str = _MSA_IMAP_SCOPE,
) -> tuple[str, str | None, int | float | None]:
    return _redeem_oauth_access_token(oauth, on_rotated, scope=scope, token_url=_MSA_TOKEN_URL)


def msa_access_token(oauth: dict, on_rotated=None) -> str:
    return cached_msa_access_token(oauth, on_rotated)


def msa_smtp_access_token(oauth: dict, on_rotated=None) -> str:
    """SMTP XOAUTH2 发信专用 access_token（/consumers, SMTP.Send scope）。"""
    return _cached_access_token(
        oauth, _msa_smtp_access_cache, on_rotated, scope=_MSA_SMTP_SCOPE, token_url=_MSA_TOKEN_URL,
    )


def outlook_smtp_access_token(oauth: dict, on_rotated=None) -> str:
    """组织版 Outlook/Exchange SMTP XOAUTH2 发信专用 access_token（/common, SMTP.Send scope）。"""
    return _cached_access_token(
        oauth, _outlook_smtp_access_cache, on_rotated, scope=_MSA_SMTP_SCOPE, token_url=_OUTLOOK_TOKEN_URL,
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
    cacheable = provider in ("gmail", "outlook")

    def _acquire_token(acc: AccountConfig, *, bypass_cache: bool = False) -> tuple[str, bool]:
        with redemption_lock(acc.id):
            refresh_rt_from_config(config, acc)
            oauth = acc.oauth if acc.oauth is not None else {}
            old_rt = str(oauth.get("refresh_token") or "")
            if provider == "msa":
                if bypass_cache:
                    _invalidate_msa_access_cache(oauth.get("client_id"), old_rt)
                    msa_from_cache = False
                else:
                    msa_from_cache = _has_fresh_msa_cache(oauth.get("client_id"), old_rt)
            else:
                msa_from_cache = False
            if cacheable and not bypass_cache:
                cached = IMAP_OAUTH_AT_CACHE.get((provider, acc.id, old_rt))
                if cached is not None:
                    return cached, True
            access = token_fn(oauth, on_rotated)
            if cacheable:
                new_rt = str(oauth.get("refresh_token") or old_rt)
                if new_rt != old_rt:
                    IMAP_OAUTH_AT_CACHE.invalidate((provider, acc.id, old_rt))
                IMAP_OAUTH_AT_CACHE.put((provider, acc.id, new_rt), access, _IMAP_OAUTH_AT_TTL_SECONDS)
                return access, False
            return access, msa_from_cache

    def factory(acc: AccountConfig) -> IMAPClient:
        access, from_cache = _acquire_token(acc)
        c = create_imap_client(acc, timeout=30)
        try:
            c.oauth2_login(acc.username, access)
            return c
        except Exception:
            if not from_cache:
                raise
            try:
                c.logout()
            except Exception:
                pass
            if provider == "msa":
                oauth = acc.oauth if acc.oauth is not None else {}
                _invalidate_msa_access_cache(oauth.get("client_id"), oauth.get("refresh_token"))
            else:
                IMAP_OAUTH_AT_CACHE.invalidate_prefix((provider, acc.id))
            access, _ = _acquire_token(acc, bypass_cache=True)
            c2 = create_imap_client(acc, timeout=30)
            c2.oauth2_login(acc.username, access)
            return c2
    return factory
