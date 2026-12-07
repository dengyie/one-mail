"""Shared credential verification helpers for IMAP and SMTP proxy servers."""
import logging

import httpx

from config import settings

_logger = logging.getLogger(__name__)


def is_jwt(token: str) -> bool:
    """Return True if token looks like a JWT (eyJ... with 3 dot-separated parts)."""
    parts = token.split(".")
    return len(parts) == 3 and parts[0].startswith("eyJ")


def login_with_jwt(username: str, token: str) -> tuple[str, str]:
    """Verify JWT with Worker and derive authoritative (address, jwt)."""
    res = httpx.get(
        f"{settings.proxy_url}/api/settings",
        headers={
            "Authorization": f"Bearer {token}",
            "x-custom-auth": settings.basic_password,
        },
        timeout=settings.imap_http_timeout,
    )
    if res.status_code != 200:
        raise ValueError(f"jwt verification failed: {res.status_code}")
    data = res.json() if res.content else {}
    verified_address = str((data or {}).get("address") or "").strip()
    if not verified_address:
        raise ValueError("jwt verification returned no address")
    if username and verified_address.lower() != username.strip().lower():
        raise ValueError("jwt address does not match username")
    return verified_address, token


def login_with_password(username: str, password: str) -> tuple[str, str]:
    """Exchange address+password for a JWT via Worker."""
    res = httpx.post(
        f"{settings.proxy_url}/api/address_login",
        json={"email": username, "password": password},
        headers={
            "x-custom-auth": settings.basic_password,
            "Content-Type": "application/json",
        },
        timeout=settings.imap_http_timeout,
    )
    if res.status_code == 200:
        body = res.json()
        jwt = body.get("jwt")
        if jwt:
            resolved_addr = str(body.get("address") or username).strip()
            return resolved_addr, jwt
    raise ValueError(f"address_login failed: {res.status_code}")


def verify_credentials(username: str, password: str) -> tuple[str, str]:
    """Authenticate either a JWT or address+password against Worker."""
    if is_jwt(password):
        _logger.info("Authenticating via JWT token")
        return login_with_jwt(username, password)
    _logger.info("Authenticating via address+password")
    return login_with_password(username, password)
