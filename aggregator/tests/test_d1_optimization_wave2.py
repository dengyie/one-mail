"""Wave 2 D1 optimization tests: OAuth access-token caching, 401 refresh, IDLE heartbeat & poll throttle."""
from types import SimpleNamespace
from unittest.mock import patch

import pytest
import requests

import one_mail_agg.agently_source as gas
import one_mail_agg.graph_source as gs
import one_mail_agg.idle_worker as idle_mod
import one_mail_agg.main as main_mod
import one_mail_agg.oauth as oauth_mod
from one_mail_agg.config import AccountConfig, Config
from one_mail_agg.state import SyncState
from one_mail_agg.token_cache import (
    AGENTLY_AT_CACHE,
    GRAPH_AT_CACHE,
    IMAP_OAUTH_AT_CACHE,
    AccessTokenCache,
    clear_all_token_caches,
)


@pytest.fixture(autouse=True)
def _clean_caches():
    clear_all_token_caches()
    main_mod._clear_user_accounts_cache()
    yield
    clear_all_token_caches()
    main_mod._clear_user_accounts_cache()


def test_access_token_cache_ttl_and_prefix_invalidation():
    cache = AccessTokenCache()
    cache.put(("agently", "a1", "rt1"), "tok-1", 60.0, now=100.0)
    cache.put(("agently", "a1", "rt2"), "tok-2", 60.0, now=100.0)
    cache.put(("agently", "a2", "rt1"), "tok-other", 60.0, now=100.0)
    assert cache.get(("agently", "a1", "rt1"), now=159.0) == "tok-1"
    assert cache.get(("agently", "a1", "rt1"), now=160.0) is None
    cache.invalidate_prefix(("agently", "a1"))
    assert cache.get(("agently", "a1", "rt2"), now=110.0) is None
    assert cache.get(("agently", "a2", "rt1"), now=110.0) == "tok-other"


def test_agently_access_token_locked_caches_and_sync_retries_on_401(tmp_path, monkeypatch):
    acc = AccountConfig(
        id="ag-cache", source="agently", host="api.agent.qq.com", port=443,
        username="u@agent.qq.com", password="", oauth={"provider": "agently", "refresh_token": "RT1"},
    )
    cfg = Config(worker_base_url="https://w.example", admin_token="t",
                 accounts=[acc], state_path=str(tmp_path / "s.json"), config_path=None)
    state = SyncState(cfg.state_path)
    redemptions = []

    def fake_redeem(oauth, on_rotated=None):
        redemptions.append(oauth["refresh_token"])
        return f"AT-{len(redemptions)}"

    monkeypatch.setattr(gas, "agently_access_token", fake_redeem)
    assert gas.agently_access_token_locked(acc, cfg) == "AT-1"
    assert gas.agently_access_token_locked(acc, cfg) == "AT-1"
    assert len(redemptions) == 1

    calls = []

    def fake_api_get(token, path, params=None):
        calls.append((token, path))
        if token == "AT-1":
            raise gas.AgentlyError("unauthorized", status_code=401)
        if path == "/v1/me":
            return {"aliases": [{"alias_id": "al-1", "is_primary": True}]}
        return {"data": [], "pagination": {"has_more": False}}

    monkeypatch.setattr(gas, "_api_get", fake_api_get)
    result = gas.sync_agently(acc, cfg, state)
    assert result == {"synced": 0, "dropped": 0, "protocol": "agently"}
    assert calls[0] == ("AT-1", "/v1/me")
    assert calls[1] == ("AT-2", "/v1/me")
    assert len(redemptions) == 2


def test_graph_access_token_locked_caches_and_sync_retries_on_401(tmp_path, monkeypatch):
    acc = AccountConfig(
        id="gr-cache", source="graph_outlook", host="graph.microsoft.com", port=443,
        username="u@outlook.com", password="",
        oauth={"provider": "graph_outlook", "client_id": "cid", "refresh_token": "RT1"},
    )
    cfg = Config(worker_base_url="https://w.example", admin_token="t",
                 accounts=[acc], state_path=str(tmp_path / "s.json"), config_path=None)
    state = SyncState(cfg.state_path)
    redemptions = []

    def fake_redeem(oauth, on_rotated=None):
        redemptions.append(oauth["refresh_token"])
        return f"GAT-{len(redemptions)}"

    monkeypatch.setattr(gs, "graph_access_token", fake_redeem)
    monkeypatch.setattr(gs, "maybe_sync_graph_folder_catalog", lambda *a, **k: 0)
    assert gs.graph_access_token_locked(acc, cfg) == "GAT-1"
    assert gs.graph_access_token_locked(acc, cfg) == "GAT-1"
    assert len(redemptions) == 1

    attempts = []

    def fake_fetch(token, account, folder, st, folder_ref=None):
        attempts.append(token)
        if token == "GAT-1":
            resp = SimpleNamespace(status_code=401)
            raise requests.HTTPError("401", response=resp)
        return [], []

    monkeypatch.setattr(gs, "fetch_graph_messages", fake_fetch)
    result = gs.sync_graph(acc, cfg, state)
    assert result == {"synced": 0, "dropped": 0, "protocol": "graph"}
    assert attempts == ["GAT-1", "GAT-2"]
    assert len(redemptions) == 2


def test_oauth_client_factory_caches_gmail_at_and_retries_once_on_login_error(monkeypatch):
    redeemed = []

    def fake_gmail(oauth, on_rotated=None):
        redeemed.append(oauth.get("refresh_token"))
        return f"G-{len(redeemed)}"

    monkeypatch.setitem(oauth_mod._TOKEN_FN, "gmail", fake_gmail)
    logins = []

    class _FakeClient:
        def oauth2_login(self, username, token):
            logins.append(token)
            if token == "G-1" and len(logins) == 2:
                raise RuntimeError("expired cached token")

        def logout(self):
            pass

    monkeypatch.setattr(oauth_mod, "create_imap_client", lambda acc, timeout=30: _FakeClient())
    acc = AccountConfig(
        id="gm-1", source="imap_gmail", host="imap.gmail.com", port=993,
        username="u@gmail.com", password="",
        oauth={"provider": "gmail", "client_id": "cid", "client_secret": "cs", "refresh_token": "RT-G"},
    )
    factory = oauth_mod.oauth_client_factory(acc)
    factory(acc)  # populates cache with G-1
    factory(acc)  # reuses G-1, fails once, invalidates, redeems G-2 and retries
    assert redeemed == ["RT-G", "RT-G"]
    assert logins == ["G-1", "G-1", "G-2"]
    assert IMAP_OAUTH_AT_CACHE.get(("gmail", "gm-1", "RT-G")) == "G-2"


def test_oauth_at_headroom_covers_idle_recycle_and_msa_retries_on_cached_login_error(monkeypatch):
    assert oauth_mod._MSA_REFRESH_SKEW_SECONDS == 1200
    assert oauth_mod._IMAP_OAUTH_AT_TTL_SECONDS == 2400.0
    assert (3600 - oauth_mod._MSA_REFRESH_SKEW_SECONDS) <= 2400
    assert oauth_mod._IMAP_OAUTH_AT_TTL_SECONDS <= (3600 - 900)

    oauth_mod._msa_access_cache.clear()
    redeemed = []

    def fake_redeem(oauth, on_rotated=None, scope=oauth_mod._MSA_IMAP_SCOPE, token_url=oauth_mod._MSA_TOKEN_URL):
        redeemed.append(oauth.get("refresh_token"))
        new_rt = f"RT-M{len(redeemed) + 1}"
        oauth["refresh_token"] = new_rt
        if on_rotated:
            on_rotated(new_rt)
        return f"MSA-{len(redeemed)}", new_rt, 3600

    monkeypatch.setattr(oauth_mod, "_redeem_oauth_access_token", fake_redeem)
    logins = []

    class _FakeMsaClient:
        def oauth2_login(self, username, token):
            logins.append(token)
            if token == "MSA-1" and len(logins) == 2:
                raise RuntimeError("Session invalidated - AccessTokenExpired")

        def logout(self):
            pass

    monkeypatch.setattr(oauth_mod, "create_imap_client", lambda acc, timeout=30: _FakeMsaClient())
    acc = AccountConfig(
        id="msa-1", source="imap_outlook", host="outlook.office365.com", port=993,
        username="u@hotmail.com", password="",
        oauth={"provider": "msa", "client_id": "cid-m", "refresh_token": "RT-M1"},
    )
    try:
        factory = oauth_mod.oauth_client_factory(acc)
        factory(acc)  # populates MSA cache with MSA-1 (under RT-M2)
        factory(acc)  # reuses MSA-1, fails once, invalidates MSA cache, redeems MSA-2 and retries
        assert redeemed == ["RT-M1", "RT-M2"]
        assert logins == ["MSA-1", "MSA-1", "MSA-2"]
        assert oauth_mod._has_fresh_msa_cache("cid-m", "RT-M3") is True
    finally:
        oauth_mod._msa_access_cache.clear()


def test_idle_heartbeat_is_one_hour_and_idle_reconnect_skips_forced_report(tmp_path, monkeypatch):
    assert idle_mod._D1_STATUS_HEARTBEAT_SECONDS == 3600.0
    assert main_mod._D1_STATUS_HEARTBEAT_SECONDS == 3600.0

    acc = AccountConfig(
        id="qq-idle", source="imap_qq", host="imap.qq.com", port=993,
        username="u@qq.com", password="pw", user_managed=True,
    )
    cfg = Config(worker_base_url="https://w.example", admin_token="t",
                 accounts=[acc], state_path=str(tmp_path / "s.json"), config_path=None)
    state = SyncState(cfg.state_path)
    reported = []
    monkeypatch.setattr(idle_mod, "sync_imap", lambda *a, **k: {"synced": 0})
    monkeypatch.setattr(idle_mod, "report_sync_status", lambda *a, **k: reported.append((a, k)))

    worker = idle_mod.ImapIdleWorker(cfg, acc, state)
    assert worker._initial_sync_done is False
    worker.do_sync(None, initial=not worker._initial_sync_done)
    worker._initial_sync_done = True
    worker.do_sync(None, initial=not worker._initial_sync_done)
    # 1st initial sync reports once (error_changed from None or force=True); 2nd reconnect with 0 new mails skips D1 write!
    assert len(reported) == 1


def test_get_merged_accounts_honors_min_fetch_interval(tmp_path, monkeypatch):
    monkeypatch.setattr(main_mod, "assert_public_user_account", lambda _: None)
    acc = AccountConfig(
        id="u-1", source="imap_gmail", host="imap.gmail.com", port=993,
        username="u@gmail.com", password="", user_managed=True,
    )
    cfg = Config(worker_base_url="https://w.example", admin_token="t",
                 accounts=[], state_path=str(tmp_path / "s.json"), config_path=None)
    state = SyncState(cfg.state_path)
    with patch("one_mail_agg.main.fetch_user_accounts", return_value=[acc]) as mocked:
        first, _ = main_mod.get_merged_accounts(cfg, state, min_fetch_interval=180.0)
        second, _ = main_mod.get_merged_accounts(cfg, state, min_fetch_interval=180.0)
        third, _ = main_mod.get_merged_accounts(cfg, state, min_fetch_interval=0.0)
    assert len(first) == 1 and len(second) == 1 and len(third) == 1
    assert mocked.call_count == 2
