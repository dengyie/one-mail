"""Scheduling, backoff, and rate-limit classification helpers for aggregator daemon."""
from __future__ import annotations

from dataclasses import dataclass

from .proxy_client import is_overseas_imap_host
from .state import SyncState
from .transport_retry import TRANSPORT_ERRORS

_QUEUE_IDLE_BACKOFF_SECONDS = 60
_QUEUE_IDLE_CONFIRMATIONS = 3
_QUEUE_ERROR_BACKOFF_SECONDS = 60
_QUEUE_ERROR_BACKOFF_CAP_SECONDS = 300
_QUEUE_TRANSIENT_RETRY_LIMIT = 5
_CLAIM_TRANSPORT_ERRORS = TRANSPORT_ERRORS


def is_rate_limit_error(error: Exception | str) -> bool:
    """检查异常信息是否为服务端频控或流量配额限制（如网易 163 登录太频繁、超出 POP 流量）。"""
    if isinstance(error, Exception):
        raw_parts = []
        for arg in getattr(error, "args", []):
            if isinstance(arg, bytes):
                raw_parts.append(arg.decode("gbk", errors="ignore"))
                raw_parts.append(arg.decode("utf-8", errors="ignore"))
                raw_parts.append(repr(arg))
            else:
                raw_parts.append(str(arg))
        msg = (" ".join(raw_parts) + " " + str(error)).lower()
    else:
        msg = str(error).lower()

    keywords = [
        "登录太频繁",
        "too frequent",
        "frequency",
        "rate limit",
        "quota exceeded",
        "流量使用已超过上限",
        "exceeded limit",
    ]
    return any(kw in msg for kw in keywords)


def get_account_poll_interval(account, state: SyncState, default_poll_interval: int = 60) -> int:
    """计算账号的安全轮询间隔（秒）。"""
    if getattr(account, "poll_interval", None) is not None and account.poll_interval > 0:
        return account.poll_interval
    if getattr(account, "protocol", "auto") == "pop3" or state.is_fallback_pinned(account.id):
        if (getattr(account, "source", "") in ("imap_gmail", "imap_qq", "imap_outlook")
                or is_overseas_imap_host(getattr(account, "host", ""))):
            return max(default_poll_interval, 60)
        return 600
    if (getattr(account, "source", "") in ("graph_outlook", "imap_163", "agently")
            or str(getattr(account, "host", "")).lower() in ("imap.163.com", "imap.126.com")):
        return 300
    return max(default_poll_interval, 60)


@dataclass(frozen=True, slots=True)
class QueueDrain:
    """Outcome of one queue drain: ``claimed is None`` means the batch failed."""

    claimed: int | None = 0
    transient: bool = False
    error: str | None = None
    retry_at: float | None = None


def _claim_failure_is_transient(error: BaseException) -> bool:
    failures = getattr(error, "failures", None)
    if not failures:
        return isinstance(error, _CLAIM_TRANSPORT_ERRORS)
    claim_failures = [(context, failure) for context, failure in failures
                      if str(context).endswith(" claim")]
    if not claim_failures or len(claim_failures) != len(failures):
        return False
    return all(isinstance(failure, _CLAIM_TRANSPORT_ERRORS)
               for _context, failure in claim_failures)


def _as_drain(value: "QueueDrain | int | None") -> QueueDrain:
    return value if isinstance(value, QueueDrain) else QueueDrain(claimed=value)


@dataclass(frozen=True, slots=True)
class ClaimSchedule:
    """一个队列的调度快照；时间由调用方传入，计数和退避均有界。"""

    next_at: float = 0.0
    empty_claims: int = 0
    error_delay: float = 0.0
    transient_retries: int = 0

    def after_claim(self, base_interval: float, claimed: int | None,
                    *, completed_at: float, transient: bool = False) -> "ClaimSchedule":
        if claimed is None:
            if transient and self.transient_retries < _QUEUE_TRANSIENT_RETRY_LIMIT:
                return ClaimSchedule(completed_at + base_interval,
                                     transient_retries=self.transient_retries + 1)
            delay = max(base_interval, min(_QUEUE_ERROR_BACKOFF_CAP_SECONDS,
                        max(_QUEUE_ERROR_BACKOFF_SECONDS, self.error_delay * 2)))
            return ClaimSchedule(completed_at + delay, error_delay=delay)
        if claimed:
            return ClaimSchedule(completed_at + base_interval)
        empty_claims = min(self.empty_claims + 1, _QUEUE_IDLE_CONFIRMATIONS)
        delay = base_interval
        if empty_claims >= _QUEUE_IDLE_CONFIRMATIONS:
            delay = max(base_interval, _QUEUE_IDLE_BACKOFF_SECONDS)
        return ClaimSchedule(completed_at + delay, empty_claims=empty_claims)


def _quota_pause_at(retry_at: float | None, now_monotonic: float) -> float | None:
    if retry_at is None:
        return None
    import time
    delay = max(0.0, retry_at - time.time())
    return now_monotonic + delay
