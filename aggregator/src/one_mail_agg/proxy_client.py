import ipaddress
import logging
import math
import os
import socket
import ssl
import imaplib
from imapclient import IMAPClient

log = logging.getLogger("one-mail-agg")

# 常见国内直连受阻的海外邮箱服务商（通过 pxed 本地 SOCKS5 1080 隧道出站）
OVERSEAS_IMAP_HOSTS = {
    "imap.gmail.com",
    "outlook.office365.com",
    "outlook.office.com",
    "imap-mail.outlook.com",
    "imap.mail.yahoo.com",
    "imap.mail.me.com",
    "mail.linux.do",
    "imap.linux.do",
}

OVERSEAS_SMTP_HOSTS = {
    "smtp.gmail.com",
    "smtp-mail.outlook.com",
    "smtp.office365.com",
    "mail.linux.do",
    "smtp.linux.do",
}

DEFAULT_SOCKS5_PROXY = ("127.0.0.1", 1080)
SOCKS5_PROXY_ENV = "ONE_MAIL_SOCKS5_PROXY"
_SOCKS5_OPT_OUT_VALUES = frozenset({"direct", "none", "off"})


def is_socks5_proxy_disabled() -> bool:
    """Return True when ONE_MAIL_SOCKS5_PROXY explicitly opts out (direct/none/off/empty)."""
    if SOCKS5_PROXY_ENV not in os.environ:
        return False
    val = os.environ[SOCKS5_PROXY_ENV].strip().lower()
    return val == "" or val in _SOCKS5_OPT_OUT_VALUES


def get_socks5_proxy() -> tuple[str, int]:
    """海外出站 SOCKS5 代理的唯一配置源。

    通过 ``ONE_MAIL_SOCKS5_PROXY``（``host:port``）可整体切换出口；
    缺省保持 pxed 本地 ssh -D 隧道 ``127.0.0.1:1080``。egress_guard 的
    loopback 白名单与 IMAP/SMTP 客户端默认值都从这里取，改一处即全局生效。
    """
    raw = os.environ.get(SOCKS5_PROXY_ENV, "").strip()
    if not raw or raw.lower() in _SOCKS5_OPT_OUT_VALUES:
        return DEFAULT_SOCKS5_PROXY
    host, _, port = raw.rpartition(":")
    host = host.strip().strip("[]")
    try:
        return (host or DEFAULT_SOCKS5_PROXY[0], int(port) if port else DEFAULT_SOCKS5_PROXY[1])
    except ValueError:
        log.warning("Invalid %s=%r; falling back to %s:%d",
                    SOCKS5_PROXY_ENV, raw, *DEFAULT_SOCKS5_PROXY)
        return DEFAULT_SOCKS5_PROXY


def probe_http_proxy(timeout: float = 2.0) -> bool | None:
    """Probe the configured HTTP(S)_PROXY loopback/host listener via TCP.

    Returns None if no HTTP(S)_PROXY is configured, True if reachable, False if unreachable.
    """
    from urllib.parse import urlparse
    for var in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
        raw = os.environ.get(var, "").strip()
        if not raw:
            continue
        parsed = urlparse(raw if "://" in raw else f"http://{raw}")
        host = parsed.hostname
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if not host:
            continue
        try:
            with socket.create_connection((host, port), timeout=timeout):
                return True
        except OSError:
            return False
    return None


def probe_socks5_proxy(timeout: float = 2.0) -> bool:
    """探测 SOCKS5 代理端口是否可连（廉价 TCP probe，refused 毫秒级返回）。

    供重连路径在退避等待前区分「隧道口死了」与「上游邮箱不可达」：
    探测失败时调用方给出指向性诊断，避免误判为邮箱服务端故障。
    """
    host, port = get_socks5_proxy()
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False

# 运行时自愈代理缓存：若直连受阻/握手降级，自动记录该域名走代理隧道
_AUTO_PROXY_FALLBACK_CACHE: set[str] = set()


def record_proxy_fallback(host: str | None) -> None:
    """在运行时将连接遇阻的域名加入代理自愈缓存。"""
    if host:
        _AUTO_PROXY_FALLBACK_CACHE.add(str(host).strip().lower())


def is_static_overseas_host(host: str | None) -> bool:
    h = str(host or "").strip().lower()
    return (
        h in OVERSEAS_IMAP_HOSTS
        or h in OVERSEAS_SMTP_HOSTS
        or h.endswith(".linux.do")
        or h == "linux.do"
    )


def is_overseas_imap_host(host: str | None) -> bool:
    h = str(host or "").strip().lower()
    return h in OVERSEAS_IMAP_HOSTS or h.endswith(".linux.do") or h == "linux.do" or h in _AUTO_PROXY_FALLBACK_CACHE


def is_overseas_smtp_host(host: str | None) -> bool:
    h = str(host or "").strip().lower()
    return h in OVERSEAS_SMTP_HOSTS or h.endswith(".linux.do") or h == "linux.do" or h in _AUTO_PROXY_FALLBACK_CACHE


def is_overseas_host(host: str | None) -> bool:
    h = str(host or "").strip().lower()
    return is_overseas_imap_host(h) or is_overseas_smtp_host(h)


def should_use_proxy(host: str | None, proxy_policy: str = "auto") -> bool:
    """根据账号出站策略及目标主机综合决断是否走 SOCKS5 代理。"""
    if is_socks5_proxy_disabled():
        return False
    policy = str(proxy_policy or "auto").strip().lower()
    if policy == "always":
        return True
    if policy == "never":
        return False
    # auto
    return is_overseas_host(host)


def _maybe_send_id(client, account) -> None:
    """按 RFC 2971 发送客户端 ID。

    网易 163/126/yeah/Coremail 等国内服务商严格要求客户端在交互阶段发送 ID 命令，
    否则在 SELECT INBOX 时会报错 `SELECT Unsafe Login`。只要服务端声明了 ID
    capability，在建立连接后安全发送标准客户端标识。
    """
    if not hasattr(client, "has_capability") or not hasattr(client, "id_"):
        return
    try:
        if client.has_capability("ID"):
            client.id_({"name": "one-mail-agg", "version": "1.0.0", "vendor": "one-mail"})
    except Exception as e:
        log.warning("IMAP ID command failed for %s: %s", getattr(account, "host", ""), e)


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("SOCKS5 proxy closed connection mid-handshake")
        buf.extend(chunk)
    return bytes(buf)


_DOC_NET_V6 = ipaddress.ip_network("2001:db8::/32")
_TEREDO_IETF_V6 = ipaddress.ip_network("2001::/23")


def _is_public_socks_ip(ip: ipaddress._BaseAddress) -> bool:
    if ip.version == 4:
        return ip.is_global
    if ip.is_loopback or ip.is_unspecified or ip.is_multicast or ip.is_reserved or ip.is_link_local:
        return False
    if ip in ipaddress.ip_network("fc00::/7") or ip in _DOC_NET_V6:
        return False
    return ip.is_global or (ip in _TEREDO_IETF_V6)


def _resolve_pinned_socks_ip(target_host: str, target_port: int) -> ipaddress._BaseAddress:
    candidate = target_host.strip().strip("[]").rstrip(".")
    try:
        literal = ipaddress.ip_address(candidate)
    except ValueError:
        literal = None
    if literal is not None:
        if not _is_public_socks_ip(literal):
            raise ValueError(f"SOCKS5 target {target_host!r} is non-public")
        return literal
    infos = socket.getaddrinfo(target_host, target_port, type=socket.SOCK_STREAM)
    if not infos:
        raise OSError(f"SOCKS5 target {target_host!r} did not resolve")
    resolved: list[ipaddress._BaseAddress] = []
    for _fam, _st, _proto, _cn, sockaddr in infos:
        ip = ipaddress.ip_address(str(sockaddr[0]).split("%")[0])
        if not _is_public_socks_ip(ip):
            raise ValueError(f"SOCKS5 target {target_host!r} resolved to non-public address {ip}")
        resolved.append(ip)
    return resolved[0]


def create_socks5_socket(
    proxy_host: str,
    proxy_port: int,
    target_host: str,
    target_port: int,
    timeout: float = 30.0,
) -> socket.socket:
    """创建经由 SOCKS5 代理建立的底层 TCP socket。

    静态允许清单中的海外邮箱域名使用 ATYP=0x03（远端解析以绕过本地 DNS 污染），
    其余域名必须本地解析并校验为公网 IP 后以 ATYP=0x01/0x04 固定数值 IP 建连。
    """
    if is_static_overseas_host(target_host):
        target_bytes = target_host.encode("utf-8")
        if len(target_bytes) > 255:
            raise ValueError(f"target host too long for SOCKS5: {target_host!r}")
        addr_payload = b"\x03" + bytes([len(target_bytes)]) + target_bytes
    else:
        pinned_ip = _resolve_pinned_socks_ip(target_host, target_port)
        addr_payload = (b"\x01" if pinned_ip.version == 4 else b"\x04") + pinned_ip.packed

    connect_timeout = timeout if isinstance(timeout, (int, float)) else 30.0
    s = socket.create_connection((proxy_host, proxy_port), timeout=connect_timeout)
    try:
        # 1. 协商版本与认证方法：无密码
        s.sendall(b"\x05\x01\x00")
        resp = _recv_exact(s, 2)
        if resp[0] != 5 or resp[1] != 0:
            raise ConnectionError(f"SOCKS5 proxy {proxy_host}:{proxy_port} handshake failed: {resp!r}")

        # 2. 发起 CONNECT 请求
        req = b"\x05\x01\x00" + addr_payload + target_port.to_bytes(2, "big")
        s.sendall(req)

        # 3. 完整读取 SOCKS5 回包（兼容 IPv4 0x01 / Domain 0x03 / IPv6 0x04）
        hdr = _recv_exact(s, 4)
        if hdr[0] != 5 or hdr[1] != 0:
            raise ConnectionError(f"SOCKS5 proxy connect to {target_host}:{target_port} failed with code {hdr[1]}")
        atyp = hdr[3]
        if atyp == 1:
            _recv_exact(s, 6)
        elif atyp == 3:
            alen = _recv_exact(s, 1)[0]
            _recv_exact(s, alen + 2)
        elif atyp == 4:
            _recv_exact(s, 18)
        else:
            raise ConnectionError(f"SOCKS5 proxy returned unsupported ATYP {atyp}")
        return s
    except Exception:
        try:
            s.close()
        except OSError:
            pass
        raise


def _extract_connect_timeout(timeout, default: float = 30.0) -> float:
    """Extract a positive finite connect timeout from a number or imapclient.SocketTimeout."""
    raw = getattr(timeout, "connect", timeout)
    if raw is None:
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    return value if math.isfinite(value) and value > 0 else default


class SOCKS5IMAP4(imaplib.IMAP4):
    """支持走 SOCKS5 代理的明文 IMAP4 客户端（用于非 SSL/STARTTLS 端口）。"""

    proxy_host: str | None = None
    proxy_port: int | None = None

    def _create_socket(self, timeout=None):
        host, port = (self.proxy_host, self.proxy_port) if self.proxy_host else get_socks5_proxy()
        effective_timeout = _extract_connect_timeout(timeout)
        return create_socks5_socket(
            host,
            port,
            self.host,
            self.port,
            timeout=effective_timeout,
        )


class SOCKS5IMAP4_SSL(imaplib.IMAP4_SSL):
    """支持走 SOCKS5 代理的 IMAP4_SSL 客户端。"""

    proxy_host: str | None = None
    proxy_port: int | None = None

    def _create_socket(self, timeout=None):
        host, port = (self.proxy_host, self.proxy_port) if self.proxy_host else get_socks5_proxy()
        effective_timeout = _extract_connect_timeout(timeout)
        raw_sock = create_socks5_socket(
            host,
            port,
            self.host,
            self.port,
            timeout=effective_timeout,
        )
        try:
            return self.ssl_context.wrap_socket(raw_sock, server_hostname=self.host)
        except Exception:
            try:
                raw_sock.close()
            except OSError:
                pass
            raise


class ProxiedIMAPClient(IMAPClient):
    """在需要海外代理出站时使用的 IMAPClient。"""

    def __init__(self, *args, proxy_host: str | None = None, proxy_port: int | None = None, **kwargs):
        if proxy_host is None:
            proxy_host, proxy_port = get_socks5_proxy()
        self.proxy_host = proxy_host
        self.proxy_port = proxy_port
        super().__init__(*args, **kwargs)

    def _create_IMAP4(self):
        connect_timeout = _extract_connect_timeout(self._timeout)
        if not self.ssl:
            class _CustomPlainSOCKS5(SOCKS5IMAP4):
                proxy_host = self.proxy_host
                proxy_port = self.proxy_port

            return _CustomPlainSOCKS5(self.host, self.port, timeout=connect_timeout)

        class _CustomSOCKS5(SOCKS5IMAP4_SSL):
            proxy_host = self.proxy_host
            proxy_port = self.proxy_port

        return _CustomSOCKS5(self.host, self.port, ssl_context=self.ssl_context, timeout=connect_timeout)


def create_imap_client(
    account,
    *,
    timeout: float = 30.0,
    direct_client_cls=IMAPClient,
    proxied_client_cls=ProxiedIMAPClient,
    send_id: bool = True,
) -> IMAPClient:
    """创建统一 IMAP transport；认证方式由调用方决定。

    password、OAuth、IDLE 和 mutation 都应复用此入口，使同一邮箱 host 在
    direct / SOCKS 之间采用一致的网络策略。client class 参数主要用于测试和
    调用方保持现有注入能力。
    """
    host = str(account.host).strip()
    client_cls = proxied_client_cls if should_use_proxy(host, getattr(account, "proxy_policy", "auto")) else direct_client_cls
    client = client_cls(host, port=account.port, ssl=account.use_ssl, timeout=timeout)
    if send_id:
        _maybe_send_id(client, account)
    return client
