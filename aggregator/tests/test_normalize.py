import json

from one_mail_agg.normalize import normalize_message
from one_mail_agg.config import AccountConfig
from email import message_from_bytes

RAW = (b"From: Alice <alice@ex.com>\r\nTo: me@qq.com\r\n"
       b"Subject: Code 123456\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n"
       b"Your code is 123456\r\n")


def acc():
    return AccountConfig(id="qq", source="imap_qq", host="imap.qq.com", port=993,
                         username="me@qq.com", password="p")


def test_normalize_basic_fields():
    e = normalize_message(RAW, acc(), "INBOX", uidvalidity=7, uid=123, internal_date_ms=1700000000000)
    assert e["source"] == "imap_qq"
    assert e["account_id"] == "qq"
    assert e["from_addr"] == "alice@ex.com"
    assert e["to_addr"] == "me@qq.com"
    assert e["subject"] == "Code 123456"
    assert "123456" in e["text_body"]
    assert e["imap_uid"] == "qq:imap.qq.com:INBOX:7:123"
    assert e["internal_date"] == 1700000000000
    assert e["is_read"] == 0
    assert e["provider"] == "imap"
    assert e["source_folder"] == "INBOX"
    assert e["source_folder_id"] is None
    assert e["source_uidvalidity"] == 7
    assert e["provider_message_id"] is None
    assert e["source_key"] == e["imap_uid"]
    assert e["has_attachments"] == 0
    assert e["sync_version"] == 1


def test_normalize_rfc_thread_headers_are_metadata_not_provider_identity():
    raw = (b"From: Alice <alice@ex.com>\r\nTo: me@qq.com\r\n"
           b"Message-ID: <m2@example.com>\r\n"
           b"In-Reply-To: <m1@example.com>\r\n"
           b"References: <root@example.com> <m1@example.com>\r\n"
           b"Subject: reply\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=8, uid=9, internal_date_ms=None)
    assert e["message_id_header"] == "<m2@example.com>"
    assert e["in_reply_to"] == "<m1@example.com>"
    assert json.loads(e["references_json"]) == ["<root@example.com>", "<m1@example.com>"]
    # RFC headers are not promoted to provider uniqueness.
    assert e["provider_message_id"] is None


def test_normalize_explicit_provider_identity_is_preserved():
    e = normalize_message(
        RAW, acc(), "Archive", uidvalidity=0, uid=0, internal_date_ms=None,
        imap_uid_override="graph:qq:Archive:legacy-id",
        provider="graph",
        provider_message_id="immutable-id",
        provider_thread_id="conversation-id",
        source_folder_id="folder-id",
        source_key_override="graph:qq:immutable-id",
    )
    assert e["provider"] == "graph"
    assert e["provider_message_id"] == "immutable-id"
    assert e["provider_thread_id"] == "conversation-id"
    assert e["source_folder"] == "Archive"
    assert e["source_folder_id"] == "folder-id"
    assert e["source_key"] == "graph:qq:immutable-id"
    assert e["imap_uid"] == "graph:qq:Archive:legacy-id"
    assert e["source_uidvalidity"] is None


def test_normalize_to_addr_is_lowercased_but_username_stays_exact():
    """to_addr 是「地址语义」，必须归一成小写；account.username 是 IMAP/POP3/SMTP
    登录名，必须逐字节保留（折叠大小写会让登录直接失败）。

    回归：Worker 的收件人精确匹配用 COLLATE NOCASE，但入库若保留原始大小写，
    二进制索引与全等比较在存量行上会漏掉那封「明明在库里」的验证码邮件。
    """
    mixed = AccountConfig(id="kw", source="imap_outlook", host="outlook.office365.com",
                          port=993, username="KevinWalters5892@outlook.com", password="p")
    e = normalize_message(RAW, mixed, "INBOX", uidvalidity=7, uid=4242,
                          internal_date_ms=1700000000000)
    assert e["to_addr"] == "kevinwalters5892@outlook.com"
    # 登录名本身没被动过
    assert mixed.username == "KevinWalters5892@outlook.com"
    # account_id 是租户边界，保持账号 slug 原样
    assert e["account_id"] == "kw"


def test_normalize_to_addr_strips_surrounding_whitespace():
    spaced = AccountConfig(id="kw", source="imap_outlook", host="h", port=993,
                           username="  Kevin.Walters@outlook.com  ", password="p")
    e = normalize_message(RAW, spaced, "INBOX", uidvalidity=7, uid=4243,
                          internal_date_ms=None)
    assert e["to_addr"] == "kevin.walters@outlook.com"


def test_normalize_header_not_json_serializable():
    """真实邮件里某些头（如含 WS 折行+encoded-word 的畸形头）会被解析成
    email.header.Header/bytes 值，裸 json.dumps 会 TypeError。修复后应串行化成功。
    """
    raw = (b"From: Alice <alice@ex.com>\r\n"
           b"To: me@qq.com\r\n"
           b"Subject: Header injection test\r\n"
           b"X-Junk: first\r\n"
           b" content\r\n"
           b"Content-Type: text/plain; charset=utf-8\r\n\r\n"
           b"body\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=124, internal_date_ms=1700000000000)
    assert e["subject"] == "Header injection test"
    headers = json.loads(e["headers_json"])
    assert isinstance(headers, dict)
    assert "Subject" in headers
    for v in headers.values():
        assert isinstance(v, str)


def test_normalize_pop3_uid_override():
    """POP3 路径没有 IMAP UIDVALIDITY/UID，调用方用 imap_uid_override 传稳定键，
    归一化结果的 imap_uid/source_key 必须用该值，并识别 auto fallback 的真实协议。"""
    pop = AccountConfig(id="163", source="imap_163", host="imap.163.com", port=993,
                        username="x@163.com", password="p", protocol="auto",
                        pop3_host="pop.163.com", pop3_port=995, pop3_ssl=True)
    key = "pop3:163:pop.163.com:INBOX:UIDL-ABC123"
    e = normalize_message(RAW, pop, "INBOX", uidvalidity=1, uid=42,
                          internal_date_ms=None, imap_uid_override=key)
    assert e["imap_uid"] == key
    assert e["source_key"] == key
    assert e["provider"] == "pop3"
    assert e["source_uidvalidity"] is None
    # 不传 override 时用含账号维度的 IMAP 键
    e_imap = normalize_message(RAW, acc(), "INBOX", uidvalidity=7, uid=123, internal_date_ms=None)
    assert e_imap["imap_uid"] == "qq:imap.qq.com:INBOX:7:123"


def test_normalize_header_values_coerced():
    """即使某头被解析成 Header/bytes 字节，headers_json 也必须可 JSON 序列化。"""
    from email.header import Header
    from one_mail_agg.normalize import _header_json_stringify

    cases = [
        None,
        b"bytes\xe4\xb8\xad\xe6\x96\x87",
        Header("=?utf-8?B?5wWL6K+V?=", "utf-8"),
        "plain str",
    ]
    for raw in cases:
        s = _header_json_stringify(raw)
        assert isinstance(s, str)


def test_normalize_missing_from_falls_back_to_unknown():
    """缺 From 头的邮件 from_addr 兜底为 'unknown'，保证 Worker ingest 不接受
    空字符串（HTTP 500 from_addr/to_addr required），否则整个批次卡死。

    回归：QQ 收件箱曾因单封缺 From 邮件整批反复 500，last_uid 卡住不推进。
    """
    raw = (b"To: me@qq.com\r\nSubject: no sender\r\n"
           b"Content-Type: text/plain; charset=utf-8\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=999, internal_date_ms=None)
    assert e["from_addr"] == "unknown"
    assert e["to_addr"] == "me@qq.com"


def test_normalize_from_without_address_falls_back():
    """From 头只有显示名、无地址时，也必须给出有效 from_addr（非空）。"""
    raw = (b"From: just a name\r\nTo: me@qq.com\r\n"
           b"Content-Type: text/plain; charset=utf-8\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=1000, internal_date_ms=None)
    assert e["from_addr"]
    assert e["from_addr"] == "just a name"


def _raw_with_bad_attachment(binary: bytes) -> bytes:
    return (b"From: alice@ex.com\r\nTo: me@qq.com\r\nSubject: has bad attach\r\n"
            b"Content-Type: multipart/mixed; boundary=b\r\n\r\n"
            b"--b\r\nContent-Type: application/octet-stream\r\n"
            b"Content-Disposition: attachment; filename=x.bin\r\n"
            b"Content-Transfer-Encoding: base64\r\n\r\n"
            + binary + b"\r\n--b--\r\n")


def test_normalize_corrupt_attachment_does_not_wedge_sync():
    """C3 goal: 畸形附件（base64 垃圾/二进制乱码）不能毁掉整批 sync。"""
    raw = _raw_with_bad_attachment(b"@@@@@@not-valid-base64@@@@@@")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=1001, internal_date_ms=None)
    assert e["imap_uid"] == "qq:imap.qq.com:INBOX:7:1001"
    atts = json.loads(e["attachments_json"])
    assert isinstance(atts, list)
    assert all({"name", "size", "mimeType"} <= set(a) for a in atts)
    assert e["has_attachments"] in (0, 1)


def test_normalize_attachment_has_stable_id_and_private_payload():
    raw = (b"From: alice@ex.com\r\nTo: me@qq.com\r\nSubject: attach\r\n"
           b"Content-Type: multipart/mixed; boundary=b\r\n\r\n"
           b"--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n"
           b"--b\r\nContent-Type: application/octet-stream\r\n"
           b"Content-Disposition: attachment; filename=x.bin\r\n\r\nbytes\r\n--b--\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=1004, internal_date_ms=None)
    metadata = json.loads(e["attachments_json"])
    assert metadata[0]["id"].startswith("att-")
    assert e["_attachment_payloads"][0]["_content"] == b"bytes"


def test_filename_part_without_disposition_is_attachment_not_body():
    raw = (b"From: alice@example.com\r\nTo: me@qq.com\r\nSubject: file\r\n"
           b"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n"
           b"--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n"
           b"--b\r\nContent-Type: text/plain; name=note.txt\r\n"
           b"Content-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n--b--\r\n")
    email = normalize_message(raw, acc(), "INBOX", 7, 1005, None)
    assert email["text_body"] == "body"
    payloads = email["_attachment_payloads"]
    assert len(payloads) == 1
    assert payloads[0]["name"] == "note.txt"
    assert payloads[0]["_content"] == b"hello"


def test_non_multipart_root_attachment_is_saved():
    raw = (b"From: alice@example.com\r\nTo: me@qq.com\r\nSubject: root file\r\n"
           b"Content-Type: application/octet-stream; name=root.bin\r\n"
           b"Content-Transfer-Encoding: base64\r\n\r\nYnl0ZXM=\r\n")
    email = normalize_message(raw, acc(), "INBOX", 7, 1006, None)
    assert email["text_body"] == ""
    assert email["_attachment_payloads"][0]["_content"] == b"bytes"


def test_attached_rfc822_message_keeps_its_nested_content():
    raw = (b"From: alice@example.com\r\nTo: me@qq.com\r\nSubject: forwarded\r\n"
           b"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=outer\r\n\r\n"
           b"--outer\r\nContent-Type: message/rfc822\r\n"
           b"Content-Disposition: attachment; filename=forwarded.eml\r\n\r\n"
           b"From: nested@example.com\r\nSubject: nested mail\r\n"
           b"Content-Type: text/plain; charset=utf-8\r\n\r\nnested body\r\n"
           b"--outer--\r\n")
    email = normalize_message(raw, acc(), "INBOX", 7, 1007, None)
    payload = email["_attachment_payloads"][0]["_content"]
    assert b"Subject: nested mail" in payload
    assert b"nested body" in payload


def test_attachments_guard_skips_part_whose_decode_raises():
    """C3 mechanism: _attachments 对 get_payload(decode=True) 的 except 分支。"""
    from one_mail_agg import normalize as N

    msg = message_from_bytes(_raw_with_bad_attachment(b"x"))
    part = next((p for p in msg.walk() if p.get_content_disposition() == "attachment"), None)
    assert part is not None

    def bomb(_dc=None, **kw):
        raise ValueError("simulated strict base64 decode crash")

    part.get_payload = bomb
    assert N._attachments(msg) == []


def test_normalize_html_only_extracts_text_body():
    """纯 HTML 邮件（如 Apple ID、Steam 等仅含 text/html 无 text/plain 的邮件）
    应自动提取 HTML 纯文本作为 text_body 兜底，使统一接码 API、全文检索和通知均可直接获取内容。"""
    raw = (b"From: Apple <appleid@id.apple.com>\r\nTo: me@qq.com\r\n"
           b"Subject: Your Apple ID code\r\nContent-Type: text/html; charset=utf-8\r\n\r\n"
           b"<html><head><style>p { color: #333; }</style></head><body>"
           b"<p>\xe8\xaf\xb7\xe5\x9c\xa8\xe9\xaa\x8c\xe8\xaf\x81\xe9\xa1\xb5\xe9\x9d\xa2\xe8\xbe\x93\xe5\x85\xa5\xe4\xbb\xa5\xe4\xb8\x8b\xe4\xbb\xa3\xe7\xa0\x81\xef\xbc\x9a 269204\xef\xbc\x8c\xe6\x9c\x89\xe6\x95\x88\xe6\x97\xb6\xe9\x97\xb410\xe5\x88\x86\xe9\x92\x9f</p>"
           b"</body></html>\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=1002, internal_date_ms=None)
    assert "269204" in e["text_body"]
    assert "appleid@id.apple.com" == e["from_addr"]
    assert "<html>" in e["html_body"]


def test_normalize_html_entities_and_whitespace_fallback():
    """验证包含 HTML 实体（如 &nbsp;, &#39;）及仅有空白字符的 text/plain 部分能正常解码并降级。"""
    raw = (b"From: Service <service@example.com>\r\nTo: me@qq.com\r\n"
           b"Subject: Code\r\nContent-Type: text/html; charset=utf-8\r\n\r\n"
           b"<html><body><p>\xe9\xaa\x8c\xe8\xaf\x81\xe7\xa0\x81:&nbsp;<strong>554433</strong></p></body></html>\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=1003, internal_date_ms=None)
    assert "验证码: 554433" in e["text_body"]
    assert "&nbsp;" not in e["text_body"]


def test_normalize_alias_recipient_hits_alias_addr():
    """To 是别名地址时，recipients 记录真实收件人，alias_addr 暴露别名，
    to_addr 仍是账号地址（不改变 to_addr 语义）。"""
    raw = (b"From: Sender <s@ex.com>\r\nTo: mangguoqwq@gmail.com\r\n"
           b"Subject: alias mail\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2001, internal_date_ms=None)
    assert e["to_addr"] == "me@qq.com"
    assert json.loads(e["recipient_addrs_json"]) == ["mangguoqwq@gmail.com"]
    assert e["alias_addr"] == "mangguoqwq@gmail.com"
    assert e["delivered_to"] is None


def test_normalize_delivered_to_wins_over_to():
    raw = (b"From: Sender <s@ex.com>\r\nTo: me@qq.com\r\n"
           b"Delivered-To: alias@ex.com\r\nX-Original-To: older@ex.com\r\n"
           b"Subject: d\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2002, internal_date_ms=None)
    assert e["delivered_to"] == "alias@ex.com"
    assert e["alias_addr"] == "alias@ex.com"


def test_normalize_x_original_to_when_delivered_to_absent():
    raw = (b"From: Sender <s@ex.com>\r\nTo: me@qq.com\r\n"
           b"X-Original-To: earlier@ex.com\r\n"
           b"Subject: d\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2003, internal_date_ms=None)
    assert e["delivered_to"] == "earlier@ex.com"
    assert e["alias_addr"] == "earlier@ex.com"


def test_normalize_multiple_recipients_and_cc():
    raw = (b"From: Sender <s@ex.com>\r\n"
           b"To: \"Doe, John\" <john@ex.com>, me@qq.com\r\n"
           b"Cc: cc1@ex.com, CC2@EX.COM\r\n"
           b"Subject: multi\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2004, internal_date_ms=None)
    assert json.loads(e["recipient_addrs_json"]) == [
        "john@ex.com", "me@qq.com", "cc1@ex.com", "cc2@ex.com",
    ]
    # delivered_to 缺失时，alias 取第一个不等于账号地址的收件人。
    assert e["alias_addr"] == "john@ex.com"


def test_normalize_malformed_recipient_headers_degrade_without_crash():
    raw = (b"From: Sender <s@ex.com>\r\nTo: not-an-address\r\nCc: <<<>>>\r\n"
           b"Delivered-To: ???\r\n"
           b"Subject: broken\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2005, internal_date_ms=None)
    assert json.loads(e["recipient_addrs_json"]) == ["me@qq.com"]
    assert e["delivered_to"] is None
    assert e["alias_addr"] is None
    assert e["to_addr"] == "me@qq.com"


def test_normalize_no_alias_when_only_account_address():
    raw = (b"From: Sender <s@ex.com>\r\nTo: me@qq.com\r\n"
           b"Subject: plain\r\nContent-Type: text/plain\r\n\r\nbody\r\n")
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2006, internal_date_ms=None)
    assert e["alias_addr"] is None
    assert e["delivered_to"] is None


def test_normalize_compact_headers_strips_bulky_auth_and_received_headers():
    raw = (
        b"From: Sender <s@ex.com>\r\n"
        b"To: me@qq.com\r\n"
        b"Delivered-To: alias@ex.com\r\n"
        b"Received: from mx1.example by mx2.example; Mon, 7 Dec 2026 00:00:00 +0000\r\n"
        b"DKIM-Signature: v=1; a=rsa-sha256; b=" + b"X" * 1500 + b"\r\n"
        b"ARC-Seal: i=1; a=rsa-sha256; cv=none\r\n"
        b"Subject: Compact Test\r\n"
        b"Content-Type: text/plain\r\n\r\nbody\r\n"
    )
    e = normalize_message(raw, acc(), "INBOX", uidvalidity=7, uid=2007, internal_date_ms=None)
    hdrs = json.loads(e["headers_json"])
    assert hdrs["Subject"] == "Compact Test"
    assert hdrs["Delivered-To"] == "alias@ex.com"
    assert "DKIM-Signature" not in hdrs
    assert "Received" not in hdrs
    assert "ARC-Seal" not in hdrs
