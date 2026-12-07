"""重试一次在后端/代理路径上被拖住的请求。

代理出口偶发几十秒级的停顿（production 日志里 ReadTimeout/ConnectionError/
SSLError 每小时数次），而这条路径上的请求都是「丢了响应也没关系」的：

- claim 只取一个短租约，响应丢失时租约自行过期，不会重复处理；
- fetch_user_accounts 是只读列表；
- report_sync_status 写的是幂等状态（同一份 error/last_sync_at 重发无副作用）。

所以一次即时重试就能吸收这种抖动，调用方不必为它再各写一套退避逻辑。
非传输层错误不重试：掩盖真实故障比抖动更糟。
"""
import logging
import time
from time import monotonic as _monotonic

import requests

log = logging.getLogger("one-mail-agg")

TRANSPORT_ERRORS = (requests.exceptions.Timeout, requests.exceptions.ConnectionError)
RETRY_ATTEMPTS = 2
RETRY_DELAY_SECONDS = 0.5
DIRECT_PROXIES = {"http": None, "https": None, "all": None}
_PROXY_BYPASS_SECONDS = 60.0
_proxy_bypass_until = 0.0


def reset_proxy_bypass_for_tests() -> None:
    """Reset the HTTP proxy bypass latch for unit tests."""
    global _proxy_bypass_until
    _proxy_bypass_until = 0.0


def is_proxy_bypass_active() -> bool:
    """Return True when HTTP(S)_PROXY was recently unreachable and direct egress is active."""
    return _proxy_bypass_until > 0.0 and _monotonic() < _proxy_bypass_until


def _invoke_with_bypass(call, direct_call):
    if direct_call is not None and is_proxy_bypass_active():
        try:
            return direct_call()
        except TypeError as exc:
            if "proxies" not in str(exc):
                raise
            return call()
    return call()


def run_with_proxy_fallback(call, direct_call=None):
    """Execute ``call()``, falling back immediately to ``direct_call()`` on ProxyError."""
    global _proxy_bypass_until
    if direct_call is None:
        return call()
    if is_proxy_bypass_active():
        return _invoke_with_bypass(call, direct_call)
    try:
        return call()
    except requests.exceptions.ProxyError as exc:
        _proxy_bypass_until = _monotonic() + _PROXY_BYPASS_SECONDS
        log.error(
            "HTTP proxy unreachable (%s); falling back to direct egress for %ds",
            exc,
            int(_PROXY_BYPASS_SECONDS),
        )
        try:
            return direct_call()
        except TypeError as type_err:
            if "proxies" not in str(type_err):
                raise
            raise exc from type_err


def request_with_proxy_fallback(request_fn, *args, **kwargs):
    """Invoke ``request_fn(*args, **kwargs)``, falling back on ProxyError with direct proxies."""
    return run_with_proxy_fallback(
        lambda: request_fn(*args, **kwargs),
        lambda: request_fn(*args, **kwargs, proxies=DIRECT_PROXIES),
    )


def call_with_transport_retry(call, *, attempts: int = RETRY_ATTEMPTS,
                              delay: float = RETRY_DELAY_SECONDS,
                              direct_call=None):
    """执行 ``call``，在传输层失败时重试；ProxyError 时立刻切换直连兜底不退避。"""
    global _proxy_bypass_until
    for attempt in range(attempts):
        was_bypassed = is_proxy_bypass_active()
        try:
            return _invoke_with_bypass(call, direct_call)
        except requests.exceptions.ProxyError as exc:
            if direct_call is not None and not was_bypassed:
                _proxy_bypass_until = _monotonic() + _PROXY_BYPASS_SECONDS
                log.error(
                    "HTTP proxy unreachable (%s); falling back to direct egress for %ds",
                    exc,
                    int(_PROXY_BYPASS_SECONDS),
                )
                if attempt + 1 < attempts:
                    continue
                try:
                    return direct_call()
                except TypeError as type_err:
                    if "proxies" not in str(type_err):
                        raise
                    raise exc from type_err
            if attempt + 1 >= attempts:
                raise
            log.debug("transport retry %d/%d after %s", attempt + 1, attempts - 1, exc)
            time.sleep(delay)
        except TRANSPORT_ERRORS as exc:
            if attempt + 1 >= attempts:
                raise
            log.debug("transport retry %d/%d after %s", attempt + 1, attempts - 1, exc)
            time.sleep(delay)
