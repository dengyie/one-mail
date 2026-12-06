"""Shared seen-anchor pagination trim helpers for Graph and Agently REST sync."""
from __future__ import annotations

import logging
from typing import Callable

from .imap_base import BATCH_SIZE
from .state import SyncState

log = logging.getLogger("one-mail-agg")


def apply_first_sync_or_batch_limit(
    pending: list[dict],
    *,
    first_sync: bool,
    account,
    folder: str,
    state: SyncState,
    key_fn: Callable[[dict], str],
    provider_label: str,
) -> list[dict]:
    """Trim first-sync backlog to initial_sync_limit and reverse oldest -> newest."""
    if first_sync:
        initial_limit = getattr(account, "initial_sync_limit", 50)
        if initial_limit > 0 and len(pending) > initial_limit:
            older = pending[initial_limit:]
            state.add_pop3_seen_many(
                account.id,
                folder,
                [key_fn(row) for row in older],
            )
            pending = pending[:initial_limit]
            log.info(
                "%s account=%s initial sync limit applied: syncing latest %d msgs, marking %d older seen",
                provider_label,
                account.id,
                len(pending),
                len(older),
            )
    elif len(pending) > BATCH_SIZE:
        pending = pending[-BATCH_SIZE:]

    pending.reverse()
    return pending
