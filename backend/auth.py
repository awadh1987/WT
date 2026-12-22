"""
Host-Bound JWT / Cookie Authentication & Strict RBAC Guards (Phase 2).
- Uses HMAC-SHA256 tokens signed with JWT_SECRET_KEY from environment (in-memory CSPRNG fallback).
- Binds every session token to exact `host` and `tenant_id` (HTTP 403 on mismatch).
- Enforces strict portal RBAC for `wac_admin`, `client_who`, and `subcontractor`.
- Verifies Origin / X-Requested-With on cookie-authenticated mutations.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from typing import Any, Mapping, Optional
from urllib.parse import urlparse

from db_adapter import ServiceError

COOKIE_NAME = "wac_erp_session"
DEFAULT_TOKEN_TTL_SECONDS = int(os.getenv("JWT_TTL_SECONDS", "28800"))  # 8 hours

_RUNTIME_FALLBACK_SECRET = secrets.token_hex(32)

VALID_ROLES = {"wac_admin", "client_who", "subcontractor", "super_admin"}
WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


def _get_jwt_secret() -> bytes:
    configured = os.getenv("JWT_SECRET_KEY", "").strip()
    secret = configured if configured else _RUNTIME_FALLBACK_SECRET
    return secret.encode("utf-8")


def normalize_host(raw_host: Optional[str]) -> str:
    if not raw_host:
        return ""
    first = raw_host.split(",")[0].strip().lower()
    if ":" in first:
        first = first.split(":")[0]
    return first


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode((segment + padding).encode("ascii"))


def create_host_bound_token(
    *,
    user_id: str,
    email: str,
    full_name: str,
    role: str,
    tenant_id: str,
    tenant_slug: str,
    host: str,
    ttl_seconds: int = DEFAULT_TOKEN_TTL_SECONDS,
) -> str:
    if role not in VALID_ROLES:
        raise ServiceError(400, f"Unsupported role: {role}")
    clean_host = normalize_host(host)
    if not clean_host:
        raise ServiceError(400, "Host header is required to issue a host-bound token.")

    now = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {
        "sub": str(user_id),
        "email": email.strip().lower(),
        "full_name": full_name,
        "role": role,
        "tenant_id": str(tenant_id),
        "tenant_slug": tenant_slug,
        "host": clean_host,
        "iat": now,
        "exp": now + int(ttl_seconds),
    }

    header_b64 = _b64url_encode(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    payload_b64 = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    signature = hmac.new(_get_jwt_secret(), signing_input, hashlib.sha256).digest()
    return f"{header_b64}.{payload_b64}.{_b64url_encode(signature)}"


def decode_host_bound_token(token: str) -> dict[str, Any]:
    if not token or token.count(".") != 2:
        raise ServiceError(401, "Invalid or malformed authentication token.")
    header_b64, payload_b64, sig_b64 = token.split(".")
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(_get_jwt_secret(), signing_input, hashlib.sha256).digest()
    try:
        actual_sig = _b64url_decode(sig_b64)
    except Exception:
        raise ServiceError(401, "Invalid authentication token signature encoding.")

    if not hmac.compare_digest(expected_sig, actual_sig):
        raise ServiceError(401, "Invalid authentication token signature.")

    try:
        header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
    except Exception:
        raise ServiceError(401, "Corrupted authentication token payload.")

    if header.get("alg") != "HS256":
        raise ServiceError(401, "Unsupported token algorithm.")

    exp = payload.get("exp")
    if not isinstance(exp, int) or exp < int(time.time()):
        raise ServiceError(401, "Authentication token has expired.")

    return payload


def extract_token_from_headers_and_cookies(
    headers: Mapping[str, str],
    cookies: Optional[Mapping[str, str]] = None,
) -> tuple[str, str]:
    """
    Returns (token, source) where source is 'bearer' or 'cookie'.
    Raises HTTP 401 if neither is present.
    """
    auth_header = ""
    for k, v in headers.items():
        if k.lower() == "authorization":
            auth_header = v
            break

    if auth_header.lower().startswith("bearer "):
        token = auth_header[7:].strip()
        if token:
            return token, "bearer"

    if cookies and cookies.get(COOKIE_NAME):
        return cookies[COOKIE_NAME].strip(), "cookie"

    raise ServiceError(401, "Authentication credentials are required.")


def verify_cookie_csrf(method: str, headers: Mapping[str, str], expected_host: str) -> None:
    """Protect cookie-authenticated state-changing endpoints against cross-site request forgery."""
    if method.upper() not in WRITE_METHODS:
        return
    lower_headers = {k.lower(): v for k, v in headers.items()}
    if lower_headers.get("x-requested-with"):
        return
    origin = lower_headers.get("origin", "").strip()
    if origin:
        parsed_origin = urlparse(origin)
        origin_host = normalize_host(parsed_origin.netloc)
        if origin_host == normalize_host(expected_host):
            return
    raise ServiceError(
        403,
        "CSRF verification failed for cookie-authenticated mutation. "
        "Provide a matching Origin header or X-Requested-With header.",
    )


def verify_host_and_tenant_binding(
    claims: Mapping[str, Any],
    *,
    incoming_host: str,
    tenant_id: str,
) -> None:
    """
    Enforces strict host-bound and tenant-bound session isolation.
    Returns HTTP 403 on any Host or tenant_id mismatch.
    """
    token_host = normalize_host(str(claims.get("host", "")))
    request_host = normalize_host(incoming_host)
    if not token_host or token_host != request_host:
        raise ServiceError(
            403,
            "Session host mismatch: authentication token is bound to a different subdomain.",
        )
    if str(claims.get("tenant_id", "")) != str(tenant_id):
        raise ServiceError(
            403,
            "Session tenant mismatch: cross-tenant token replay is forbidden.",
        )


def authenticate_request_context(
    *,
    method: str,
    headers: Mapping[str, str],
    cookies: Optional[Mapping[str, str]],
    incoming_host: str,
    tenant: Mapping[str, Any],
    allowed_roles: Optional[set[str]] = None,
) -> dict[str, Any]:
    token, source = extract_token_from_headers_and_cookies(headers, cookies)
    if source == "cookie":
        verify_cookie_csrf(method, headers, incoming_host)

    claims = decode_host_bound_token(token)
    verify_host_and_tenant_binding(
        claims,
        incoming_host=incoming_host,
        tenant_id=str(tenant["id"]),
    )

    role = claims.get("role")
    if allowed_roles is not None and role not in allowed_roles:
        raise ServiceError(
            403,
            f"Access denied: role '{role}' is not permitted on this endpoint.",
        )
    return claims
