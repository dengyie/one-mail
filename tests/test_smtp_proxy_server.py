import asyncio
import importlib
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

_ROOT = Path(__file__).resolve().parents[1] / "smtp_proxy_server"
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))


def _load(name: str):
    return importlib.import_module(name)


def _unwrap(val):
    from twisted.internet import defer
    if isinstance(val, defer.Deferred):
        assert val.called, "Deferred was not resolved synchronously"
        return val.result
    return val


def test_clean_raw_headers_only_touches_header_section():
    parse_email = _load("parse_email")
    raw = (
        "Content-Type: \r\n"
        "Subject: Hello\r\n"
        "\r\n"
        "Body Header-Like:\r\n"
        "Second Line\r\n"
    )
    cleaned = parse_email.clean_raw_headers(raw)
    assert cleaned.startswith("Subject: Hello\r\n\r\n")
    assert "Body Header-Like:\r\n" in cleaned


def test_generate_email_model_encodes_utf8_names_and_strips_crlf():
    parse_email = _load("parse_email")
    item = {
        "address": "sender@example.com",
        "created_at": "2026-12-07 10:00:00",
        "raw": (
            '{"version":"v2","from_name":"张三\\r\\nBcc: evil@x.com",'
            '"to_name":"李四","to_mail":"to@example.com",'
            '"subject":"测试\\r\\nSubject: Injected","is_html":false,"content":"hi"}'
        ),
    }
    model, raw_mime = parse_email.generate_email_model(item)
    assert "\nBcc:" not in raw_mime
    assert "\nSubject: Injected" not in raw_mime
    assert "张三" not in model.headers.get("From", "") or "=?" in raw_mime


def test_get_internal_date_always_returns_valid_rfc3501_format():
    imap_message = _load("imap_message")
    models = _load("models")
    m = models.EmailModel(headers={"Date": "Thu, 13 Mar 2026 11:15:57 +0200"}, body="x", content_type="text/plain", size=1, subparts=[])
    msg = imap_message.SimpleMessage(1, m, created_at=None)
    internal = msg.getInternalDate()
    assert internal == "13-Mar-2026 09:15:57 +0000"

    m2 = models.EmailModel(headers={"Date": "not-a-date"}, body="x", content_type="text/plain", size=1, subparts=[])
    msg2 = imap_message.SimpleMessage(2, m2, created_at=None)
    assert msg2.getInternalDate() == "01-Jan-1970 00:00:00 +0000"


def test_mailbox_resolve_get_uid_search_and_single_fetch(tmp_path, monkeypatch):
    imap_mailbox = _load("imap_mailbox")
    flag_store = _load("flag_store")
    from twisted.internet import defer
    from twisted.mail import imap4

    monkeypatch.setattr(imap_mailbox.threads, "deferToThread", lambda fn, *a, **kw: defer.succeed(fn(*a, **kw)))

    class _FakeClient:
        def __init__(self):
            self.list_calls = 0
            self.item_calls = []

        def get_message_count(self, name):
            return 3

        def get_messages(self, name, limit, offset):
            self.list_calls += 1
            rows = [
                {"id": 10, "raw": "From: a@b\r\nSubject: s1\r\n\r\nb1", "created_at": "2026-12-07 01:00:00"},
                {"id": 20, "raw": "From: a@b\r\nSubject: s2\r\n\r\nb2", "created_at": "2026-12-07 02:00:00"},
                {"id": 30, "raw": "From: a@b\r\nSubject: s3\r\n\r\nb3", "created_at": "2026-12-07 03:00:00"},
            ]
            return rows[offset:offset + limit], len(rows)

        def get_message(self, name, uid_val):
            self.item_calls.append(uid_val)
            return {"id": uid_val, "raw": f"From: a@b\r\nSubject: s-{uid_val}\r\n\r\nb", "created_at": "2026-12-07 03:00:00"}

    fs = flag_store.FlagStore(str(tmp_path / "flags.db"))
    client = _FakeClient()
    mbox = imap_mailbox.SimpleMailbox("INBOX", client, "u@example.com", flag_store=fs)
    _unwrap(mbox._build_uid_index())

    # getUID converts 1-based seq to UID
    assert mbox.getUID(1) == 10
    assert mbox.getUID(3) == 30
    assert mbox.getUID(99) == 0

    # MessageSet supports *, reversed ranges, and deduplication
    mset = imap4.parseIdList(b"3:1,1:*")
    assert mbox._resolve_message_set(mset, uid=False) == [10, 20, 30]

    # Single-message cache miss fetches directly via get_message instead of list pagination
    mbox._cache = imap_mailbox.MessageCache(max_size=500)
    _unwrap(mbox._fetch_and_cache_messages([20]))
    assert client.item_calls == [20]

    # SEARCH NOT SEEN & OR SEEN FLAGGED
    mbox._flags = {10: {r"\Seen"}, 20: set(), 30: {r"\Flagged"}}
    assert _unwrap(mbox.search(["NOT", "SEEN"], uid=True)) == [20, 30]
    assert _unwrap(mbox.search(["OR", "SEEN", "FLAGGED"], uid=True)) == [10, 30]
    assert _unwrap(mbox.search(["NOT", "SEEN"], uid=False)) == [2, 3]


def test_imap_server_cleartext_auth_disabled_with_tls_and_readwrite_select(tmp_path, monkeypatch):
    try:
        imap_server = _load("imap_server")
    except (ImportError, AttributeError) as exc:
        pytest.skip(f"imap_server requires working pyOpenSSL/Twisted reactor: {exc}")
    imap_mailbox = _load("imap_mailbox")
    flag_store = _load("flag_store")
    from twisted.internet import defer

    monkeypatch.setattr(imap_mailbox.threads, "deferToThread", lambda fn, *a, **kw: defer.succeed(fn(*a, **kw)))

    srv_tls = imap_server.SimpleIMAPServer(context_factory=object())
    assert srv_tls.challengers == {}

    srv_plain = imap_server.SimpleIMAPServer(context_factory=None)
    assert b"LOGIN" in srv_plain.challengers and b"PLAIN" in srv_plain.challengers

    class _FakeClient:
        def get_message_count(self, name):
            return 0

    fs = flag_store.FlagStore(str(tmp_path / "flags2.db"))
    inbox = imap_mailbox.SimpleMailbox("INBOX", _FakeClient(), "u@example.com", flag_store=fs)
    sent = imap_mailbox.SimpleMailbox("SENT", _FakeClient(), "u@example.com", flag_store=fs)
    acct = imap_server.Account("u@example.com")
    acct.mailboxes = {"INBOX": inbox, "SENT": sent}

    assert [name for name, _m in acct.listMailboxes("", "IN*")] == ["INBOX"]
    _unwrap(acct.select("INBOX", readwrite=0))
    assert inbox.isWriteable() == 0
    _unwrap(acct.select("INBOX", readwrite=1))
    assert inbox.isWriteable() == 1


def test_smtp_authenticator_and_handle_data_skips_attachments_and_adds_basic_auth(monkeypatch):
    pytest.importorskip("aiosmtpd")
    smtp_server = _load("smtp_server")
    from aiosmtpd.smtp import Envelope, LoginPassword, Session

    monkeypatch.setattr(
        smtp_server, "verify_credentials",
        lambda u, p: ("u@example.com", "eyJ.valid.jwt") if p == "secret" else (_ for _ in ()).throw(ValueError("bad creds")),
    )
    handler = smtp_server.CustomSMTPHandler()
    bad = handler.authenticator(None, None, None, "LOGIN", LoginPassword(b"u@example.com", b"wrong"))
    assert bad.success is False
    good = handler.authenticator(None, None, None, "LOGIN", LoginPassword(b"u@example.com", b"secret"))
    assert good.success is True
    assert good.auth_data.password == b"eyJ.valid.jwt"

    captured = {}

    class _FakeResp:
        status_code = 200
        text = "ok"

    class _FakeAsyncClient:
        def __init__(self, *a, **kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            pass

        async def post(self, url, json=None, headers=None):
            captured["url"] = url
            captured["json"] = json
            captured["headers"] = headers
            return _FakeResp()

    monkeypatch.setattr(smtp_server.httpx, "AsyncClient", _FakeAsyncClient)
    monkeypatch.setattr(smtp_server.settings, "basic_password", "basic-secret")

    raw_mime = (
        b"From: Sender <u@example.com>\r\n"
        b"To: rcpt@example.com\r\n"
        b"Subject: Hi\r\n"
        b"MIME-Version: 1.0\r\n"
        b"Content-Type: multipart/mixed; boundary=BOUND\r\n\r\n"
        b"--BOUND\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nReal body\r\n"
        b"--BOUND\r\nContent-Type: text/html\r\nContent-Disposition: attachment; filename=doc.html\r\n\r\n<b>Attachment body</b>\r\n"
        b"--BOUND--\r\n"
    )
    env = Envelope()
    env.mail_from = "u@example.com"
    env.rcpt_tos = ["rcpt@example.com"]
    env.content = raw_mime
    sess = Session(None)
    sess.auth_data = good.auth_data

    res = asyncio.run(handler.handle_DATA(None, sess, env))
    assert res == "250 OK"
    assert captured["json"]["content"] == "Real body"
    assert captured["json"]["is_html"] is False
    assert captured["headers"]["x-custom-auth"] == "basic-secret"


def test_terminate_children_ignores_unstarted_and_child_pid():
    pytest.importorskip("aiosmtpd")
    pytest.importorskip("twisted.mail.imap4")
    proxy_main = _load("main")

    class _FakeProc:
        def __init__(self, alive: bool, has_popen: bool):
            self._popen = object() if has_popen else None
            self._alive = alive
            self.terminated = False

        def is_alive(self):
            return self._alive

        def terminate(self):
            self.terminated = True

    unstarted = _FakeProc(alive=True, has_popen=False)
    live = _FakeProc(alive=True, has_popen=True)
    dead = _FakeProc(alive=False, has_popen=True)
    # Wrong parent PID -> forked child must never terminate siblings
    assert proxy_main._terminate_children([unstarted, live, dead], -1) is False
    assert not unstarted.terminated and not live.terminated and not dead.terminated

    import os
    assert proxy_main._terminate_children([unstarted, live, dead], os.getpid()) is True
    assert not unstarted.terminated
    assert live.terminated is True
    assert not dead.terminated
