"""Thread-safe in-memory OAuth access-token cache with TTL and prefix invalidation."""
import threading
import time


class AccessTokenCache:
    """Bounded TTL cache for OAuth access tokens keyed by (provider, account_id, refresh_token)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[tuple, tuple[str, float]] = {}

    def get(self, key: tuple, *, now: float | None = None) -> str | None:
        current = time.monotonic() if now is None else now
        with self._lock:
            hit = self._entries.get(key)
            if hit is None:
                return None
            token, expires_at = hit
            if expires_at <= current:
                self._entries.pop(key, None)
                return None
            return token

    def put(self, key: tuple, token: str, ttl_seconds: float, *, now: float | None = None) -> None:
        if ttl_seconds <= 0 or not token:
            return
        current = time.monotonic() if now is None else now
        with self._lock:
            self._entries[key] = (token, current + ttl_seconds)

    def invalidate(self, key: tuple) -> None:
        with self._lock:
            self._entries.pop(key, None)

    def invalidate_prefix(self, prefix: tuple) -> None:
        n = len(prefix)
        with self._lock:
            for existing in [k for k in self._entries if k[:n] == prefix]:
                self._entries.pop(existing, None)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


AGENTLY_AT_CACHE = AccessTokenCache()
GRAPH_AT_CACHE = AccessTokenCache()
IMAP_OAUTH_AT_CACHE = AccessTokenCache()


def clear_all_token_caches() -> None:
    AGENTLY_AT_CACHE.clear()
    GRAPH_AT_CACHE.clear()
    IMAP_OAUTH_AT_CACHE.clear()
