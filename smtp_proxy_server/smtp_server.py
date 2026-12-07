import asyncio
import logging
import email
import ssl

import httpx

from aiosmtpd.controller import Controller
from aiosmtpd.smtp import SMTP, Session, Envelope, AuthResult, LoginPassword

from auth_helper import verify_credentials
from config import settings

_logger = logging.getLogger(__name__)
_logger.setLevel(logging.INFO)


def _decode_header_safe(raw) -> str:
    if not raw:
        return ""
    try:
        decoded = str(email.header.make_header(email.header.decode_header(str(raw))))
    except Exception:
        decoded = str(raw)
    return decoded.replace("\r", "").replace("\n", " ").strip()


def _safe_decode_payload(payload, charset):
    if payload is None:
        return ""
    try:
        return payload.decode(charset or "utf-8", errors="replace")
    except LookupError:
        return payload.decode("utf-8", errors="replace")


class CustomSMTPHandler:

    def authenticator(self, server, session, envelope, mechanism, auth_data):
        fail_nothandled = AuthResult(success=False, handled=False)
        if mechanism not in ("LOGIN", "PLAIN"):
            _logger.warning(f"Unsupported mechanism {mechanism}")
            return fail_nothandled
        if not isinstance(auth_data, LoginPassword):
            _logger.warning(f"Invalid auth data {auth_data}")
            return fail_nothandled
        try:
            username = auth_data.login.decode("utf-8") if isinstance(auth_data.login, (bytes, bytearray)) else str(auth_data.login or "")
            password = auth_data.password.decode("utf-8") if isinstance(auth_data.password, (bytes, bytearray)) else str(auth_data.password or "")
            resolved_addr, jwt = verify_credentials(username, password)
        except (UnicodeDecodeError, ValueError, httpx.HTTPError) as exc:
            _logger.warning("SMTP authentication rejected: %s", exc)
            return fail_nothandled
        return AuthResult(
            success=True,
            auth_data=LoginPassword(resolved_addr.encode("utf-8"), jwt.encode("utf-8")),
        )

    async def handle_DATA(self, server: SMTP, session: Session, envelope: Envelope) -> str:
        _logger.info(
            f"handle_DATA from {envelope.mail_from} to {envelope.rcpt_tos}"
        )
        if not isinstance(session.auth_data, LoginPassword):
            return '530 Authentication required'
        if len(envelope.rcpt_tos) != 1:
            return '500 Only one recipient allowed'
        # Only one recipient allowed
        to_mail = str(envelope.rcpt_tos[0] or "").replace("\r", "").replace("\n", "").strip()
        if not to_mail:
            return '500 Invalid recipient'
        # Parse email
        raw_bytes = (
            bytes(envelope.content)
            if isinstance(envelope.content, (bytes, bytearray))
            else str(envelope.content or "").encode("utf-8", errors="replace")
        )
        msg = email.message_from_bytes(raw_bytes)
        content_list = []
        if msg.is_multipart():
            for part in msg.walk():
                if part.is_multipart() or part.get_content_disposition() == "attachment":
                    continue
                content_type = part.get_content_type()
                charset = part.get_content_charset()
                cte = str(part.get('content-transfer-encoding', '')).lower()
                if content_type not in ["text/plain", "text/html"]:
                    _logger.warning(f"Skipping {content_type}")
                    continue
                if cte == "8bit":
                    raw_part = part.get_payload(decode=False)
                    value = _safe_decode_payload(raw_part, charset) if isinstance(raw_part, (bytes, bytearray)) else (raw_part or "")
                else:
                    payload = part.get_payload(decode=True)
                    value = _safe_decode_payload(payload, charset)
                if not value:
                    continue
                content_list.append({
                    "type": content_type,
                    "value": value
                })
        elif msg.get_content_disposition() != "attachment" and msg.get_content_type() in ["text/plain", "text/html"] and msg.get_payload(decode=True):
            cte = str(msg.get('content-transfer-encoding', '')).lower()
            charset = msg.get_content_charset()
            if cte == "8bit":
                raw_part = msg.get_payload(decode=False)
                value = _safe_decode_payload(raw_part, charset) if isinstance(raw_part, (bytes, bytearray)) else (raw_part or "")
            else:
                payload = msg.get_payload(decode=True)
                value = _safe_decode_payload(payload, charset)
            _logger.debug("Parsed content charset=%s", charset)
            content_list.append({
                "type": msg.get_content_type(),
                "value": value
            })

        if not content_list:
            return '500 Invalid content'
        body = max(
            content_list,
            key=lambda x: (x["type"] == "text/html", len(x["value"]))
        )
        from_name, _ = email.utils.parseaddr(_decode_header_safe(msg.get("From")))
        to_mail_map = {}
        for to in _decode_header_safe(msg.get("To")).split(","):
            if not to.strip():
                continue
            tmp_to_name, tmp_to_mail = email.utils.parseaddr(to)
            to_mail_map[tmp_to_mail] = tmp_to_name
        _logger.info(f"Parsed mail from {from_name} to {to_mail_map}")
        # Send mail
        try:
            token = (
                session.auth_data.password.decode("utf-8")
                if isinstance(session.auth_data.password, (bytes, bytearray))
                else str(session.auth_data.password or "")
            )
        except UnicodeDecodeError:
            return '530 Authentication credentials invalid'
        send_body = {
            "token": token,
            "from_name": from_name,
            "to_name": to_mail_map.get(to_mail) or "",
            "to_mail": to_mail,
            "subject": _decode_header_safe(msg.get("Subject")),
            "is_html": body["type"] == "text/html",
            "content": body["value"],
        }
        _logger.info("Send mail to=%s is_html=%s", to_mail, body["type"] == "text/html")
        try:
            async with httpx.AsyncClient(timeout=settings.imap_http_timeout) as client:
                res = await client.post(
                    f"{settings.proxy_url}/external/api/send_mail",
                    json=send_body,
                    headers={
                        "Content-Type": "application/json",
                        "x-one-mail-client": "smtp-proxy",
                        "x-custom-auth": settings.basic_password,
                    },
                )
            if res.status_code != 200:
                safe_text = (res.text or "").replace("\r", " ").replace("\n", " ")[:200]
                _logger.error(
                    "Failed to send mail code=[%s] text=[%s]",
                    res.status_code, safe_text,
                )
                return f'500 Internal server error code=[{res.status_code}] text=[{safe_text}]'
        except Exception as e:
            _logger.error(e)
            return '500 Internal server error'

        return '250 OK'


def start_smtp_server():
    handler = CustomSMTPHandler()

    tls_context = None
    has_cert = bool(settings.smtp_tls_cert)
    has_key = bool(settings.smtp_tls_key)
    if has_cert != has_key:
        raise ValueError(
            "Both smtp_tls_cert and smtp_tls_key must be set together"
        )
    if has_cert and has_key:
        _logger.info("TLS enabled for SMTP (STARTTLS)")
        tls_context = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        tls_context.minimum_version = ssl.TLSVersion.TLSv1_2
        tls_context.load_cert_chain(settings.smtp_tls_cert, settings.smtp_tls_key)

    server = Controller(
        handler,
        hostname="",
        port=settings.port,
        auth_require_tls=bool(tls_context),
        decode_data=False,
        data_size_limit=10 * 1024 * 1024,
        authenticator=handler.authenticator,
        auth_exclude_mechanism=["DONT"],
        tls_context=tls_context,
    )

    _logger.info(
        "Starting SMTP server on port %s tls=%s",
        settings.port, bool(tls_context),
    )
    server.start()

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    try:
        loop.run_forever()
    except KeyboardInterrupt:
        _logger.info("Got KeyboardInterrupt, stopping")
        server.stop()


if __name__ == "__main__":
    _logger.info(
        "Starting SMTP server proxy_url=%s port=%s tls=%s",
        settings.proxy_url, settings.port,
        bool(settings.smtp_tls_cert and settings.smtp_tls_key),
    )
    start_smtp_server()
