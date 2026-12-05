import json

import responses
import one_mail_agg.oauth as oauth_mod
from one_mail_agg.config import AccountConfig, Config
from one_mail_agg.oauth import (
    gmail_access_token,
    outlook_access_token,
    msa_access_token,
    msa_smtp_access_token,
    normalize_provider,
    _TOKEN_FN,
)


# ---------------------------------------------------------------------------
# 既有 gmail / outlook（组织）用例——不得回归
# ---------------------------------------------------------------------------

@responses.activate
def test_gmail_access_token():
    responses.add(responses.POST, "https://oauth2.googleapis.com/token",
                  json={"access_token": "g-tok", "expires_in": 3600}, status=200)
    tok = gmail_access_token({"client_id": "cid", "client_secret": "cs", "refresh_token": "rt"})
    assert tok == "g-tok"


@responses.activate
def test_outlook_access_token():
    responses.add(responses.POST,
                  "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                  json={"access_token": "o-tok"}, status=200)
    tok = outlook_access_token({"client_id": "cid", "client_secret": "cs", "refresh_token": "rt"})
    assert tok == "o-tok"


@responses.activate
def test_oauth_factory_uses_shared_transport_with_30s_timeout(monkeypatch):
    """OAuth IMAP 必须经共享 transport 工厂，并保留 30s socket timeout。"""
    calls = []

    class _FakeClient:
        def oauth2_login(self, u, token):
            calls.append(("oauth2_login", u, token))

    def _fake_transport(account, *, timeout=0, **_kwargs):
        calls.append(("transport", account.host, timeout))
        return _FakeClient()

    responses.add(responses.POST, "https://oauth2.googleapis.com/token",
                  json={"access_token": "g-tok", "expires_in": 3600}, status=200)
    monkeypatch.setattr(oauth_mod, "create_imap_client", _fake_transport)

    acc = AccountConfig(id="g", source="imap_gmail", host="imap.gmail.com", port=993,
                        username="u@gmail.com", password="rt",
                        oauth={"provider": "gmail", "client_id": "cid",
                               "client_secret": "cs", "refresh_token": "rt"})
    factory = oauth_mod.oauth_client_factory(acc)
    client = factory(acc)
    assert isinstance(client, _FakeClient)
    assert calls == [
        ("transport", "imap.gmail.com", 30),
        ("oauth2_login", "u@gmail.com", "g-tok"),
    ]


# ---------------------------------------------------------------------------
# MSA（Hotmail / Outlook.com 个人号）——新增
# ---------------------------------------------------------------------------

MSA_TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"


@responses.activate
def test_msa_access_token_public_client_no_secret():
    """MSA 个人号走 /consumers，公开客户端无需 client_secret。"""
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "msa-tok", "expires_in": 3600}, status=200)
    tok = msa_access_token({
        "client_id": "pub-cid",
        "refresh_token": "M.C...refresh",
    })
    assert tok == "msa-tok"

    # 断言请求体不含 client_secret、且 scope 正确
    req = responses.calls[-1].request
    body = req.body if isinstance(req.body, str) else req.body.decode("utf-8")
    assert "refresh_token=M.C...refresh" in body
    assert "client_id=pub-cid" in body
    assert "client_secret" not in body
    assert "IMAP.AccessAsUser.All" in body
    assert "offline_access" in body
    assert "/consumers/" in req.url


@responses.activate
def test_msa_access_token_with_optional_secret():
    """若 MSA 配置里偶然带了 client_secret，也应透传而非报错。"""
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "tok2"}, status=200)
    tok = msa_access_token({
        "client_id": "pub-cid",
        "client_secret": "secret-value",
        "refresh_token": "rt",
    })
    assert tok == "tok2"
    body = responses.calls[-1].request.body
    body = body if isinstance(body, str) else body.decode("utf-8")
    assert "client_secret=secret-value" in body


@responses.activate
def test_msa_access_token_rejects_http_error():
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"error": "invalid_grant"}, status=400)
    try:
        msa_access_token({"client_id": "c", "refresh_token": "rt"})
        assert False, "应当抛异常"
    except Exception as e:
        assert "400" in str(e)


@responses.activate
def test_msa_smtp_access_token_requests_smtp_scope_and_persists_rotation():
    """发信 token 必须请求 SMTP.Send（读信 token 不含该权限），并落盘轮换 RT。"""
    oauth_mod._msa_access_cache.clear()
    oauth_mod._msa_smtp_access_cache.clear()
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "smtp-tok", "refresh_token": "rt-new",
                        "expires_in": 3600}, status=200)
    oauth = {"client_id": "pub-cid", "refresh_token": "rt-old"}
    persisted = []
    tok = msa_smtp_access_token(oauth, persisted.append)
    assert tok == "smtp-tok"
    assert oauth["refresh_token"] == "rt-new"
    assert persisted == ["rt-new"]

    req = responses.calls[-1].request
    body = req.body if isinstance(req.body, str) else req.body.decode("utf-8")
    assert "SMTP.Send" in body
    assert "IMAP.AccessAsUser.All" not in body
    assert "offline_access" in body


@responses.activate
def test_msa_smtp_access_token_not_served_from_imap_cache():
    """两种 access_token 权限不同，发信不得复用 IMAP 缓存。"""
    oauth_mod._msa_access_cache.clear()
    oauth_mod._msa_smtp_access_cache.clear()
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "imap-tok", "expires_in": 3600}, status=200)
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "smtp-tok", "expires_in": 3600}, status=200)
    oauth = {"client_id": "pub-cid", "refresh_token": "rt"}
    assert msa_access_token(oauth) == "imap-tok"
    assert msa_smtp_access_token(oauth) == "smtp-tok"
    assert len(responses.calls) == 2


@responses.activate
def test_msa_smtp_access_token_cached_for_repeated_sends():
    """连续发信复用 SMTP token，不因每封邮件都兑换而轮换 RT。"""
    oauth_mod._msa_smtp_access_cache.clear()
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "smtp-tok", "refresh_token": "rt-new",
                        "expires_in": 3600}, status=200)
    oauth = {"client_id": "pub-cid", "refresh_token": "rt-old"}
    persisted = []
    assert msa_smtp_access_token(oauth, persisted.append) == "smtp-tok"
    assert msa_smtp_access_token(oauth, persisted.append) == "smtp-tok"
    assert len(responses.calls) == 1  # 第二次命中缓存，未再次兑换
    assert persisted == ["rt-new"]    # RT 只轮换一次


@responses.activate
def test_msa_smtp_access_token_cache_key_follows_rotated_rt():
    """其他链路轮换 RT 后旧缓存键自然失效，发信按新 RT 重新兑换。"""
    oauth_mod._msa_smtp_access_cache.clear()
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "smtp-tok-1", "refresh_token": "rt-2",
                        "expires_in": 3600}, status=200)
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "smtp-tok-2", "refresh_token": "rt-3",
                        "expires_in": 3600}, status=200)
    oauth = {"client_id": "pub-cid", "refresh_token": "rt-1"}
    assert msa_smtp_access_token(oauth) == "smtp-tok-1"
    assert oauth["refresh_token"] == "rt-2"
    # 同一进程内第二次发信：命中 rt-2 的缓存，不再兑换。
    assert msa_smtp_access_token(oauth) == "smtp-tok-1"
    # 模拟读信链路又轮换了一次 RT，旧缓存键（rt-2）不再匹配。
    oauth["refresh_token"] = "rt-other"
    assert msa_smtp_access_token(oauth) == "smtp-tok-2"
    assert oauth["refresh_token"] == "rt-3"
    assert len(responses.calls) == 2


# ---------------------------------------------------------------------------
# provider 归一化（aliases）与工厂注册
# ---------------------------------------------------------------------------

def test_normalize_provider():
    assert normalize_provider("msa") == "msa"
    assert normalize_provider("hotmail") == "msa"
    assert normalize_provider("outlook_personal") == "msa"
    assert normalize_provider("HOTMAIL") == "msa"
    assert normalize_provider(" outlook_personal ") == "msa"
    assert normalize_provider("outlook") == "outlook"
    assert normalize_provider("gmail") == "gmail"
    assert normalize_provider("totally_unknown") == "totally_unknown"
    assert normalize_provider(None) is None


def test_token_fn_registration():
    """canonical provider 都注册了 token 函数；别名经 normalize_provider 归一化到 msa。

    `_TOKEN_FN` 只存 canonical（gmail/outlook/msa），别名不重复注册
    （oauth_client_factory 先 normalize_provider 再索引，单一事实来源）。
    """
    assert _TOKEN_FN["msa"] is msa_access_token
    assert _TOKEN_FN["outlook"] is outlook_access_token
    assert _TOKEN_FN["gmail"] is gmail_access_token
    assert "hotmail" not in _TOKEN_FN
    assert "outlook_personal" not in _TOKEN_FN
    assert _TOKEN_FN[normalize_provider("hotmail")] is msa_access_token
    assert _TOKEN_FN[normalize_provider("outlook_personal")] is msa_access_token


@responses.activate
def test_msa_factory_routes_through_consumers_and_xoauth2(monkeypatch):
    """msa provider 的 factory 应走 /consumers 取 token 后做 OAuth2 login。"""
    calls = []

    class _FakeClient:
        def oauth2_login(self, u, token):
            calls.append(("oauth2_login", u, token))

    monkeypatch.setattr(
        oauth_mod,
        "create_imap_client",
        lambda account, *, timeout=0, **_kwargs: calls.append(("transport", account.host, timeout)) or _FakeClient(),
    )
    responses.add(responses.POST, MSA_TOKEN_URL,
                  json={"access_token": "msa-acc"}, status=200)

    acc = AccountConfig(id="h", source="imap_outlook", host="outlook.office365.com",
                        port=993, username="someone@hotmail.com", password="placeholder",
                        oauth={"provider": "msa", "client_id": "pub",
                               "refresh_token": "rt"})
    factory = oauth_mod.oauth_client_factory(acc)
    client = factory(acc)
    assert isinstance(client, _FakeClient)
    assert calls[0] == ("transport", "outlook.office365.com", 30)
    assert calls[1] == ("oauth2_login", "someone@hotmail.com", "msa-acc")
    assert responses.calls[0].request.url.startswith("https://login.microsoftonline.com/consumers/")


@responses.activate
def test_alias_hotmail_uses_msa(monkeypatch):
    """配置写 provider=hotmail（别名）应归一化为 msa 并正常认证。"""
    called = {}

    def _fake_msa(oauth, on_rotated=None):
        called["provider"] = oauth.get("provider")
        return "alias-tok"

    monkeypatch.setitem(oauth_mod._TOKEN_FN, "msa", _fake_msa)

    class _FakeClient:
        def oauth2_login(self, u, token):
            called["tok"] = token

    monkeypatch.setattr(
        oauth_mod,
        "create_imap_client",
        lambda account, *, timeout=0, **_kwargs: _FakeClient(),
    )

    acc = AccountConfig(id="h", source="imap_outlook", host="outlook.office365.com",
                        port=993, username="x@hotmail.com", password="p",
                        oauth={"provider": "hotmail", "client_id": "c",
                               "refresh_token": "rt"})
    client = oauth_mod.oauth_client_factory(acc)(acc)
    assert isinstance(client, _FakeClient)
    assert called.get("tok") == "alias-tok"


@responses.activate
def test_msa_rotated_refresh_token_triggers_callback():
    """MSA 兑换响应轮换出新 RT 时必须经 on_rotated 交出（丢 = 账号失联根因）。"""
    captured = []
    responses.add(
        responses.POST, "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
        json={"access_token": "acc", "refresh_token": "ROTATED-NEW"}, status=200)
    oauth = {"client_id": "c", "refresh_token": "OLD"}
    tok = oauth_mod.msa_access_token(oauth, lambda rt: captured.append(rt))
    assert tok == "acc"
    assert oauth["refresh_token"] == "ROTATED-NEW"
    assert captured == ["ROTATED-NEW"]


@responses.activate
def test_gmail_outlook_rotated_refresh_token_forwarded():
    """gmail / outlook（组织）通路的轮换 RT 同样不丢弃。"""
    responses.add(responses.POST, "https://oauth2.googleapis.com/token",
                  json={"access_token": "g", "refresh_token": "G2"}, status=200)
    g_oauth = {"client_id": "c", "client_secret": "s", "refresh_token": "G1"}
    assert oauth_mod.gmail_access_token(g_oauth, lambda rt: None) == "g"
    assert g_oauth["refresh_token"] == "G2"

    responses.add(responses.POST, "https://login.microsoftonline.com/common/oauth2/v2.0/token",
                  json={"access_token": "o", "refresh_token": "O2"}, status=200)
    o_oauth = {"client_id": "c", "client_secret": "s", "refresh_token": "O1"}
    assert oauth_mod.outlook_access_token(o_oauth, lambda rt: None) == "o"
    assert o_oauth["refresh_token"] == "O2"


@responses.activate
def test_oauth_client_factory_wires_persister(tmp_path, monkeypatch):
    """factory 收到 config 后把轮换 RT 经 token_store 写回 config.json（端到端接线）。"""
    cfg_file = tmp_path / "config.json"
    cfg_file.write_text(json.dumps({
        "worker_base_url": "https://w", "admin_token": "t",
        "accounts": [{"id": "kw", "source": "imap_outlook", "host": "outlook.office365.com",
                      "port": 993, "username": "x@hotmail.com", "password": "",
                      "folders": ["INBOX"], "use_ssl": True,
                      "oauth": {"provider": "msa", "client_id": "c", "refresh_token": "OLD"}}],
    }), encoding="utf-8")

    responses.add(responses.POST, "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
                  json={"access_token": "acc", "refresh_token": "ROTATED-NEW"}, status=200)

    class _FakeClient:
        def oauth2_login(self, u, token):
            pass

    monkeypatch.setattr(
        oauth_mod,
        "create_imap_client",
        lambda account, *, timeout=0, **_kwargs: _FakeClient(),
    )

    config = Config(worker_base_url="https://w", admin_token="t", accounts=[],
                    config_path=str(cfg_file))
    acc = AccountConfig(id="kw", source="imap_outlook", host="outlook.office365.com",
                        port=993, username="x@hotmail.com", password="",
                        oauth={"provider": "msa", "client_id": "c", "refresh_token": "OLD"})
    oauth_mod.oauth_client_factory(acc, config)(acc)

    saved = json.loads(cfg_file.read_text(encoding="utf-8"))
    assert saved["accounts"][0]["oauth"]["refresh_token"] == "ROTATED-NEW"
