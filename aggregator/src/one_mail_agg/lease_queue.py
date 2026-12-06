"""Shared D1 quota pause and backoff helpers for leased queue workers."""
from __future__ import annotations

import time

from .d1_quota import database_quota_error


def raise_if_quota_exhausted(response) -> None:
    """Surface a Worker-side D1 budget 503 as a pause, not a transport retry."""
    quota = database_quota_error(response, time.time())
    if quota is not None:
        raise quota from quota.__cause__


def queue_retry_backoff_ms(job: dict) -> int:
    attempts = max(1, int(job.get("attempts") or 1))
    return min(300_000, 5_000 * (2 ** max(0, attempts - 1)))
