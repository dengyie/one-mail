import base64
import json
import logging
import time
from email import message_from_bytes
from email.policy import default as default_email_policy

import pytest
import requests

import one_mail_agg.agently_source as agently_source
import one_mail_agg.attachment_fetch as fetch
import one_mail_agg.oauth_sender as oauth
import one_mail_agg.outbound_jobs as outbound
import one_mail_agg.smtp_sender as smtp
from one_mail_agg.config import AccountConfig, Config

KEY_A = "unified/" + "A" * 43
KEY_B = "unified/" + "B" * 43


def _config(tmp_path, *, token="t" * 32, **overrides):
    token_file = tmp_path / "attachment-storage.token"
    token_file.write_text(token, encoding="utf-8")
    kwargs = {
        "worker_base_url": "https://worker.example",
        "admin_token": "admin-token",
        "accounts": [],
        "attachment_storage_url": "http://127.0.0.1:39001",
        "attachment_storage_token_file": str(token_file),
    }
    kwargs.update(overrides)
    return Config(**kwargs)


def _account(source="imap_qq", **overrides):
    kwargs = {
        "id": "acc-1",
        "source": source,
        "host": "imap.example.com",
        "port": 993,
        "username": "user@example.com",
        "password": "app-password",
        "use_ssl": True,
        "can_send": True,
    }
    kwargs.update(overrides)
    return AccountConfig(**kwargs)


def _attachment(name="报告.pdf", mime_type="application/pdf", size=4, key=KEY_A):
    return {
        "id": "att-1",
        "name": name,
        "mime_type": mime_type,
        "size": size,
        "storage_key": key,
    }


class _FakeResponse:
    def __init__(self, status_code=200, chunks=(), stream_error=None):
        self.status_code = status_code
        self._chunks = list(chunks)
        self._stream_error = stream_error
        self.closed = False

    def iter_content(self, chunk_size=1):
        if self._stream_error is not None:
            raise self._stream_error
        yield from self._chunks

    def close(self):
        self.closed = True


def _install_get(monkeypatch, responses):
    calls = []

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        response = responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    monkeypatch.setattr(fetch.requests, "get", fake_get)
    return calls


# ---------------------------------------------------------------------- hydrate

def test_hydrate_success_returns_blobs_and_preserves_metadata(tmp_path, monkeypatch):
    config = _config(tmp_path)
    first = _attachment(size=3)
    second = _attachment(name="图.png", mime_type="image/png", size=6, key=KEY_B)
    responses = [
        _FakeResponse(chunks=[b"abc"]),
        _FakeResponse(chunks=[b"\x89PNG\r", b"\n"]),
    ]
    calls = _install_get(monkeypatch, responses)

    payload = {"subject": "hello", "attachments": [first, second]}
    hydrated = fetch.hydrate_outbound_attachments(payload, config)

    assert hydrated["subject"] == "hello"
    assert hydrated["attachments"] == [first, second]
    assert hydrated["_attachment_blobs"] == [
        {"name": "报告.pdf", "mime_type": "application/pdf", "data": b"abc"},
        {"name": "图.png", "mime_type": "image/png", "data": b"\x89PNG\r\n"},
    ]
    assert [url for url, _ in calls] == [
        f"http://127.0.0.1:39001/{KEY_A}",
        f"http://127.0.0.1:39001/{KEY_B}",
    ]
    for _, kwargs in calls:
        assert kwargs["headers"] == {"Authorization": "Bearer " + "t" * 32}
        assert kwargs["timeout"][0] <= 5
        assert kwargs["timeout"][1] <= 60
        assert kwargs["stream"] is True
        assert kwargs["allow_redirects"] is False


def test_hydrate_accepts_legacy_mime_type_spelling(tmp_path, monkeypatch):
    config = _config(tmp_path)
    meta = _attachment(size=1)
    meta.pop("mime_type")
    meta["mimeType"] = "text/plain"
    _install_get(monkeypatch, [_FakeResponse(chunks=[b"x"])])

    hydrated = fetch.hydrate_outbound_attachments({"attachments": [meta]}, config)

    assert hydrated["_attachment_blobs"][0]["mime_type"] == "text/plain"


def test_hydrate_empty_attachments_is_noop(tmp_path, monkeypatch):
    config = _config(tmp_path)
    calls = _install_get(monkeypatch, [])
    payload = {"subject": "s", "attachments": []}
    assert fetch.hydrate_outbound_attachments(payload, config) is payload
    assert calls == []


def test_hydrate_404_is_permanent_unavailable(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(status_code=404)])

    with pytest.raises(fetch.OutboundAttachmentUnavailable):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)


@pytest.mark.parametrize("status", [400, 401, 403, 410])
def test_hydrate_object_rejection_stays_permanent(tmp_path, monkeypatch, status):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(status_code=status)])

    with pytest.raises(fetch.OutboundAttachmentUnavailable):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)


def test_hydrate_500_is_retryable_fetch_error(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(status_code=503)])

    with pytest.raises(fetch.OutboundAttachmentFetchError):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)


def test_hydrate_timeout_is_retryable_fetch_error(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [requests.Timeout("read timed out")])

    with pytest.raises(fetch.OutboundAttachmentFetchError):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)


def test_hydrate_mid_stream_failure_is_retryable(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(
        monkeypatch,
        [_FakeResponse(chunks=[b"ab"], stream_error=requests.ConnectionError("reset"))],
    )

    with pytest.raises(fetch.OutboundAttachmentFetchError):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment(size=4)]}, config)


def test_hydrate_declared_per_file_limit_is_unavailable_before_fetch(tmp_path, monkeypatch):
    config = _config(tmp_path)
    calls = _install_get(monkeypatch, [])

    with pytest.raises(fetch.OutboundAttachmentUnavailable):
        fetch.hydrate_outbound_attachments(
            {"attachments": [_attachment(size=10 * 1024 * 1024 + 1)]}, config)
    assert calls == []


def test_hydrate_declared_total_limit_is_unavailable_before_fetch(tmp_path, monkeypatch):
    config = _config(tmp_path)
    calls = _install_get(monkeypatch, [])
    attachments = [
        _attachment(size=8 * 1024 * 1024, key=KEY_A),
        _attachment(size=8 * 1024 * 1024, key=KEY_B),
    ]

    with pytest.raises(fetch.OutboundAttachmentUnavailable):
        fetch.hydrate_outbound_attachments({"attachments": attachments}, config)
    assert calls == []


def test_hydrate_declared_size_mismatch_is_unavailable(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(chunks=[b"abc"])])

    with pytest.raises(fetch.OutboundAttachmentUnavailable, match="size mismatch"):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment(size=4)]}, config)


def test_hydrate_actual_overflow_is_hard_truncated_and_unavailable(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(chunks=[b"abc"])])

    with pytest.raises(fetch.OutboundAttachmentUnavailable, match="larger than its declared size"):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment(size=2)]}, config)


@pytest.mark.parametrize("bad", [
    {"size": True},
    {"size": -1},
    {"size": "4"},
    {"name": 42},
    {"mime_type": 42},
    {"storage_key": "unified/short"},
    {"storage_key": "../unified/" + "A" * 43},
])
def test_hydrate_invalid_metadata_is_unavailable(tmp_path, monkeypatch, bad):
    config = _config(tmp_path)
    calls = _install_get(monkeypatch, [])
    meta = _attachment()
    meta.update(bad)

    with pytest.raises(fetch.OutboundAttachmentUnavailable):
        fetch.hydrate_outbound_attachments({"attachments": [meta]}, config)
    assert calls == []


@pytest.mark.parametrize("token_content", [
    None,  # file missing
    "",    # file exists but empty/whitespace
])
def test_hydrate_unavailable_token_file_is_retryable(tmp_path, monkeypatch, token_content):
    config = _config(tmp_path)
    token_file = tmp_path / "attachment-storage.token"
    if token_content is None:
        token_file.unlink()
    else:
        token_file.write_text(token_content, encoding="utf-8")
    config.attachment_storage_token_file = str(token_file)
    calls = _install_get(monkeypatch, [])

    with pytest.raises(fetch.OutboundAttachmentFetchError):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)
    assert calls == []


def test_hydrate_unreadable_token_file_is_retryable(tmp_path, monkeypatch):
    config = _config(tmp_path)
    token_file = tmp_path / "attachment-storage.token"
    token_file.unlink()
    token_file.mkdir()
    config.attachment_storage_token_file = str(token_file)
    calls = _install_get(monkeypatch, [])

    with pytest.raises(fetch.OutboundAttachmentFetchError):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)
    assert calls == []


def test_hydrate_5xx_error_identifies_the_attachment(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(status_code=503)])

    with pytest.raises(fetch.OutboundAttachmentFetchError,
                       match=r"attachment #0 \(报告\.pdf\).*HTTP 503"):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)


@pytest.mark.parametrize("status", [401, 403])
def test_hydrate_auth_rejection_logs_attachment_without_token(tmp_path, monkeypatch, caplog, status):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(status_code=status)])

    with caplog.at_level(logging.ERROR, logger="one-mail-agg"):
        with pytest.raises(fetch.OutboundAttachmentUnavailable):
            fetch.hydrate_outbound_attachments({"attachments": [_attachment()]}, config)

    messages = [record.getMessage() for record in caplog.records]
    assert any("#0" in message and "报告.pdf" in message and str(status) in message
               for message in messages)
    assert "t" * 32 not in caplog.text


def test_hydrate_fetches_each_attachment_strictly_serially(tmp_path, monkeypatch):
    config = _config(tmp_path)
    events = []

    class TrackingResponse(_FakeResponse):
        def iter_content(self, chunk_size=1):
            yield from super().iter_content(chunk_size)
            events.append("body-done")

    responses = [
        TrackingResponse(chunks=[b"a"]),
        TrackingResponse(chunks=[b"b"]),
    ]
    attachments = [
        _attachment(size=1),
        _attachment(name="图.png", mime_type="image/png", size=1, key=KEY_B),
    ]

    def fake_get(url, **kwargs):
        events.append("get")
        return responses.pop(0)

    monkeypatch.setattr(fetch.requests, "get", fake_get)

    hydrated = fetch.hydrate_outbound_attachments(
        {"attachments": attachments}, config)

    assert events == ["get", "body-done", "get", "body-done"]
    assert [blob["name"] for blob in hydrated["_attachment_blobs"]] == ["报告.pdf", "图.png"]


def test_hydrate_insufficient_lease_retries_before_any_fetch_or_send(tmp_path, monkeypatch):
    config = _config(tmp_path)
    calls = _install_get(monkeypatch, [])
    sent = []
    monkeypatch.setattr(outbound, "send_with_reconcile",
                        lambda *a: sent.append(a) or "should-not-be-called")
    lease_until_ms = int(time.time() * 1000) + 5_000

    with pytest.raises(fetch.OutboundAttachmentFetchError, match="lease is too short"):
        outbound.execute_outbound(
            config, _account(), _job_with_attachments(), lease_until_ms=lease_until_ms)
    assert calls == []
    assert sent == []


def test_hydrate_slow_serial_fetch_aborts_before_send(tmp_path, monkeypatch):
    config = _config(tmp_path)
    attachments = [
        _attachment(size=2),
        _attachment(name="图.png", mime_type="image/png", size=2, key=KEY_B),
    ]
    class SlowResponse(_FakeResponse):
        def iter_content(self, chunk_size=1):
            state["slow"] = True
            yield b"cd"

    responses = [
        _FakeResponse(chunks=[b"ab"]),
        SlowResponse(),
    ]
    calls = []
    state = {"slow": False}

    def fake_get(url, **kwargs):
        calls.append(url)
        return responses.pop(0)

    monkeypatch.setattr(fetch.requests, "get", fake_get)
    monkeypatch.setattr(
        fetch.time, "monotonic", lambda: 1000.0 if state["slow"] else 0.0)
    sent = []
    monkeypatch.setattr(outbound, "send_with_reconcile",
                        lambda *a: sent.append(a) or "should-not-be-called")

    with pytest.raises(fetch.OutboundAttachmentFetchError, match="budget exhausted"):
        outbound.execute_outbound(
            config, _account(), _job_with_attachments(attachments=attachments))

    assert len(calls) == 2
    assert sent == []
    assert responses == []


def test_process_outbound_forwards_claim_lease_to_execute(monkeypatch):
    account = _account()
    config = _config_for_execute([account])
    lease_until = 1_764_000_000_000
    captured = []
    monkeypatch.setattr(
        outbound, "claim_outbound_jobs",
        lambda config, limit=20: ("lease-1", [_job(lease_until=lease_until)]))
    monkeypatch.setattr(
        outbound, "execute_outbound",
        lambda *args, **kwargs: captured.append((args, kwargs)) or None)
    monkeypatch.setattr(outbound, "report_outbound_result", lambda *a, **k: None)

    result = outbound.process_outbound_jobs(config)

    assert result["succeeded"] == 1
    assert captured[0][1]["lease_until_ms"] == lease_until


# ---------------------------------------------------------------------- MIME

def _mime_payload(**overrides):
    payload = {
        "from_addr": "user@example.com",
        "from_name": "Sender",
        "to_addr": "to@example.com",
        "to_name": "Recipient",
        "subject": "Hello",
        "body_text": "plain body",
    }
    payload.update(overrides)
    return payload


def test_build_mime_without_attachments_stays_plain_text():
    msg = smtp.build_outbound_mime(_mime_payload())
    assert msg.get_content_type() == "text/plain"
    assert msg.get_content().strip() == "plain body"


def test_build_mime_without_attachments_stays_html():
    msg = smtp.build_outbound_mime(_mime_payload(body_html="<b>html</b>"))
    assert msg.get_content_type() == "text/html"
    assert msg.get_content().strip() == "<b>html</b>"


@pytest.mark.parametrize("blobs", [None, []])
def test_build_mime_refuses_non_empty_attachments_without_hydrated_bytes(blobs):
    # Version-skew safety valve: never send a message that silently omits the
    # files a newer Worker put on the job.
    payload = _mime_payload(attachments=[_attachment()])
    if blobs is not None:
        payload["_attachment_blobs"] = blobs

    with pytest.raises(smtp.OutboundUnsupported, match="missing their hydrated bytes"):
        smtp.build_outbound_mime(payload)


def test_gmail_api_body_also_refuses_unhydrated_attachments():
    with pytest.raises(smtp.OutboundUnsupported, match="missing their hydrated bytes"):
        oauth.gmail_send_body(_mime_payload(attachments=[_attachment()]))


def test_build_mime_two_attachments_are_multipart_and_byte_exact():
    pdf = b"%PDF-1.7\npayload"
    png = b"\x89PNG\r\n\x1a\npayload"
    payload = _mime_payload(_attachment_blobs=[
        {"name": "报告.pdf", "mime_type": "application/pdf", "data": pdf},
        {"name": "图片.png", "mime_type": "image/png", "data": png},
    ])

    msg = smtp.build_outbound_mime(payload)

    assert msg.get_content_type() == "multipart/mixed"
    parts = list(msg.iter_parts())
    body, first, second = parts[0], parts[1], parts[2]
    assert body.get_content_type() == "text/plain"
    assert body.get_payload(decode=True).strip() == b"plain body"
    assert first.get_content_type() == "application/pdf"
    assert first.get_filename() == "报告.pdf"
    assert first.get_payload(decode=True) == pdf
    assert second.get_content_type() == "image/png"
    assert second.get_filename() == "图片.png"
    assert second.get_payload(decode=True) == png


def test_build_mime_invalid_mime_type_falls_back_to_octet_stream():
    msg = smtp.build_outbound_mime(_mime_payload(_attachment_blobs=[
        {"name": "x.bin", "mime_type": "not a mime type", "data": b"x"},
    ]))
    part = list(msg.iter_parts())[1]
    assert part.get_content_type() == "application/octet-stream"


def test_build_mime_filename_crlf_cannot_inject_a_header():
    msg = smtp.build_outbound_mime(_mime_payload(_attachment_blobs=[
        {"name": "ok\r\nBcc: victim@example.com", "mime_type": "text/plain", "data": b"x"},
    ]))
    part = list(msg.iter_parts())[1]
    assert part.get_filename() == "attachment"
    assert "Bcc: victim@example.com" not in msg.as_string()


def test_build_mime_rejects_non_bytes_attachment_data():
    with pytest.raises(ValueError, match="must be bytes"):
        smtp.build_outbound_mime(_mime_payload(_attachment_blobs=[
            {"name": "x.txt", "mime_type": "text/plain", "data": "not bytes"},
        ]))


def test_gmail_api_raw_body_carries_attachments():
    # The Gmail API path (users.messages.send) reuses build_outbound_mime via
    # gmail_send_body, so its base64url raw message must contain the attachments.
    pdf = b"%PDF-1.7\ngmail"
    payload = _mime_payload(_attachment_blobs=[
        {"name": "报告.pdf", "mime_type": "application/pdf", "data": pdf},
    ])

    body = oauth.gmail_send_body(payload)
    raw = body["raw"]
    padded = raw + "=" * (-len(raw) % 4)
    message = message_from_bytes(
        base64.urlsafe_b64decode(padded), policy=default_email_policy)

    assert message.get_content_type() == "multipart/mixed"
    attachment = list(message.iter_parts())[1]
    assert attachment.get_content_type() == "application/pdf"
    assert attachment.get_filename() == "报告.pdf"
    assert attachment.get_payload(decode=True) == pdf


# ---------------------------------------------------------------------- execute_outbound / classification

def _job(**overrides):
    job = {
        "id": "job-1",
        "account_id": "acc-1",
        "from_addr": "user@example.com",
        "to_addr": "to@example.com",
        "subject": "Hello",
        "body_text": "plain body",
        "attempts": 1,
    }
    job.update(overrides)
    return job


def _job_with_attachments(**overrides):
    payload = {
        "from_addr": "user@example.com",
        "to_addr": "to@example.com",
        "subject": "Hello",
        "body_text": "plain body",
        "attachments": [_attachment()],
    }
    payload.update(overrides)
    return _job(payload_json=json.dumps(payload))


def test_execute_outbound_hydrates_before_sending(monkeypatch):
    account = _account()
    events = []
    hydrated_blobs = [{"name": "报告.pdf", "mime_type": "application/pdf", "data": b"data"}]

    def fake_hydrate(payload, config, **kwargs):
        events.append("hydrate")
        return {**payload, "_attachment_blobs": hydrated_blobs}

    def fake_send(account_arg, payload, config):
        events.append("send")
        assert payload["_attachment_blobs"] == hydrated_blobs
        return "msg-42"

    monkeypatch.setattr(outbound, "hydrate_outbound_attachments", fake_hydrate)
    monkeypatch.setattr(outbound, "send_with_reconcile", fake_send)

    projection = outbound.execute_outbound(
        _config_for_execute(), account, _job_with_attachments())

    assert projection == {"provider_message_id": "msg-42"}
    assert events == ["hydrate", "send"]


def test_execute_outbound_attachment_404_never_calls_sender(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [_FakeResponse(status_code=404)])
    account = _account()
    sent = []
    monkeypatch.setattr(outbound, "send_with_reconcile",
                        lambda *a: sent.append(a) or "msg")

    with pytest.raises(outbound.OutboundAttachmentUnavailable):
        outbound.execute_outbound(config, account, _job_with_attachments())
    assert sent == []


def test_execute_outbound_fetch_error_propagates_and_is_retryable(tmp_path, monkeypatch):
    config = _config(tmp_path)
    _install_get(monkeypatch, [requests.Timeout("storage read timed out")])
    account = _account()
    sent = []
    monkeypatch.setattr(outbound, "send_with_reconcile",
                        lambda *a: sent.append(a) or "should-not-be-called")

    with pytest.raises(outbound.OutboundAttachmentFetchError):
        outbound.execute_outbound(config, account, _job_with_attachments())
    assert sent == []
    assert outbound._retryable(outbound.OutboundAttachmentFetchError("x")) is True
    assert outbound._retryable(outbound.OutboundAttachmentUnavailable("x")) is False
    assert not isinstance(outbound.OutboundAttachmentFetchError("x"), outbound.OutboundOutcomeUnknown)


def test_execute_outbound_graph_attachments_are_unsupported_before_hydrate(monkeypatch):
    account = _account(source="graph_outlook", oauth={"provider": "msa", "refresh_token": "rt"})
    hydrated = []
    sent = []
    monkeypatch.setattr(outbound, "hydrate_outbound_attachments",
                        lambda *a: hydrated.append(a) or a[0])
    monkeypatch.setattr(outbound, "send_oauth_with_reconcile", lambda *a: sent.append(a))

    with pytest.raises(outbound.OutboundUnsupported, match="does not support attachments"):
        outbound.execute_outbound(_config_for_execute(), account, _job_with_attachments())
    assert hydrated == []
    assert sent == []


def test_execute_outbound_agently_attachments_are_unsupported_before_hydrate(monkeypatch):
    account = _account(source="agently", oauth={"provider": "agently", "refresh_token": "rt"})
    hydrated = []
    sent = []
    monkeypatch.setattr(outbound, "hydrate_outbound_attachments",
                        lambda *a: hydrated.append(a) or a[0])
    monkeypatch.setattr(agently_source, "send_agently_with_reconcile",
                        lambda *a: sent.append(a))

    with pytest.raises(outbound.OutboundUnsupported, match="does not support attachments"):
        outbound.execute_outbound(_config_for_execute(), account, _job_with_attachments())
    assert hydrated == []
    assert sent == []


@pytest.mark.parametrize("payload", [
    {"attachments": [_attachment()]},
    {"_attachment_blobs": [{"name": "x.pdf", "mime_type": "application/pdf", "data": b"x"}]},
])
def test_send_agently_rejects_attachments_before_any_network_call(monkeypatch, payload):
    account = _account(source="agently", oauth={"provider": "agently", "refresh_token": "rt"})
    calls = []
    monkeypatch.setattr(agently_source, "refresh_rt_from_config",
                        lambda *a: calls.append("refresh"))
    monkeypatch.setattr(agently_source, "agently_access_token",
                        lambda *a, **k: calls.append("token") or "token")

    with pytest.raises(outbound.OutboundUnsupported, match="does not support outbound attachments"):
        agently_source.send_agently(account, {**_mime_payload(), **payload}, None)
    assert calls == []


def _config_for_execute(accounts=None):
    return Config(
        worker_base_url="https://worker.example",
        admin_token="admin-token",
        accounts=accounts or [],
        state_path="state.json",
    )


def _process_with_execute_error(monkeypatch, error):
    account = _account()
    config = _config_for_execute([account])
    monkeypatch.setattr(outbound, "claim_outbound_jobs",
                        lambda config, limit=20: ("lease-1", [_job_with_attachments()]))
    monkeypatch.setattr(outbound, "execute_outbound",
                        lambda *a, **k: (_ for _ in ()).throw(error))
    reports = []
    monkeypatch.setattr(outbound, "report_outbound_result",
                        lambda *a, **k: reports.append((a, k)))
    result = outbound.process_outbound_jobs(config)
    return result, reports


def test_process_attachment_fetch_error_reports_retry_not_unknown(monkeypatch):
    result, reports = _process_with_execute_error(
        monkeypatch, outbound.OutboundAttachmentFetchError("storage down"))
    assert result["retried"] == 1
    assert reports[0][0][3] == "retry"
    assert reports[0][1]["error"] == "storage down"


def test_process_attachment_unavailable_reports_failed(monkeypatch):
    result, reports = _process_with_execute_error(
        monkeypatch, outbound.OutboundAttachmentUnavailable("object missing"))
    assert result["failed"] == 1
    assert reports[0][0][3] == "failed"
    assert reports[0][1]["error"] == "object missing"


def test_hydrate_rejects_more_than_max_attachment_count(tmp_path, monkeypatch):
    config = _config(tmp_path)
    calls = _install_get(monkeypatch, [])
    attachments = [_attachment(name=f"f{i}.txt", size=1, key=KEY_A) for i in range(11)]
    with pytest.raises(fetch.OutboundAttachmentUnavailable, match="10-file limit"):
        fetch.hydrate_outbound_attachments({"attachments": attachments}, config)
    assert calls == []


def test_hydrate_rejects_non_loopback_http_storage_url(tmp_path, monkeypatch):
    config = _config(tmp_path, attachment_storage_url="http://storage.example.com")
    calls = _install_get(monkeypatch, [])
    with pytest.raises(fetch.OutboundAttachmentUnavailable, match="configured correctly"):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment(size=4)]}, config)
    assert calls == []


def test_hydrate_rejects_mismatched_content_length_header(tmp_path, monkeypatch):
    config = _config(tmp_path)
    resp = _FakeResponse(chunks=[b"abcd"])
    resp.headers = {"Content-Length": "999"}
    _install_get(monkeypatch, [resp])
    with pytest.raises(fetch.OutboundAttachmentUnavailable, match="Content-Length mismatch"):
        fetch.hydrate_outbound_attachments({"attachments": [_attachment(size=4)]}, config)
