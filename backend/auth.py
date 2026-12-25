"""
Host-Bound JWT / Cookie Authentication & Strict 5-Portal RBAC Guards.
- Uses HMAC-SHA256 tokens signed with JWT_SECRET_KEY from environment (in-memory CSPRNG fallback).
- Binds every session token to exact `host` and `tenant_id` (HTTP 403 on mismatch).
- Enforces strict zero-knowledge portal RBAC across the 5 canonical WTS portals:
  1. `vendor_admin` (Prime Vendor Control Plane)
  2. `water_source_portal` (Multi Water Sources)
  3. `subcontractor_portal` (Multi Subcontractors)
  4. `client_portal` (Multi Clients / Donors)
  5. `beneficiary_portal` (Multi Beneficiaries / End Users)
- Retains legacy role aliases (`tenant_admin`, `wac_admin`, `client`, `client_who`,
  `subcontractor`) strictly for backward compatibility with existing suites.
- Verifies Origin / X-Requested-With on cookie-authenticated mutations.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import struct
import time
from typing import Any, Mapping, Optional
from urllib.parse import quote, urlparse

from db_adapter import ServiceError

COOKIE_NAME = "wac_erp_session"
DEFAULT_TOKEN_TTL_SECONDS = int(os.getenv("JWT_TTL_SECONDS", "28800"))  # 8 hours

_RUNTIME_FALLBACK_SECRET = secrets.token_hex(32)

CANONICAL_PORTAL_ROLES: frozenset[str] = frozenset(
    {
        "vendor_admin",
        "water_source_portal",
        "subcontractor_portal",
        "client_portal",
        "beneficiary_portal",
    }
)

LEGACY_ROLE_ALIASES: dict[str, str] = {
    "tenant_admin": "vendor_admin",
    "wac_admin": "vendor_admin",
    "client": "client_portal",
    "client_who": "client_portal",
    "subcontractor": "subcontractor_portal",
}

VALID_ROLES: set[str] = set(CANONICAL_PORTAL_ROLES) | set(LEGACY_ROLE_ALIASES.keys()) | {"super_admin"}
WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}

PORTAL_SCOPE_KEYS: tuple[str, ...] = (
    "vendor_id",
    "client_id",
    "subcontractor_id",
    "source_id",
    "beneficiary_id",
)

ROOT_DOMAIN = os.getenv("ROOT_DOMAIN", "wts-ye.online").strip().lower()
APP_ENV = os.getenv("APP_ENV", os.getenv("NODE_ENV", "development")).strip().lower()
ALLOW_PREVIEW_HOSTS = os.getenv("ALLOW_PREVIEW_HOSTS", "").strip().lower() == "true"
ALLOWED_PREVIEW_HOST_SUFFIXES = tuple(
    entry.strip().lower()
    for entry in os.getenv("ALLOWED_PREVIEW_HOST_SUFFIXES", "").split(",")
    if entry.strip()
)
# Strict pattern for Google AI Studio Cloud Run preview/dev sandbox URLs
AI_STUDIO_SANDBOX_HOST_RE = re.compile(r"^ais-(?:dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$")

INVITE_PORTAL_ROLES: frozenset[str] = frozenset(
    {
        "client_portal",
        "subcontractor_portal",
        "water_source_portal",
        "beneficiary_portal",
    }
)

# Isolated party subdomain prefixes under wts-ye.online (order matters: src- before s-)
PORTAL_SUBDOMAIN_PREFIXES: tuple[tuple[str, str], ...] = (
    ("src-", "water_source_portal"),
    ("c-", "client_portal"),
    ("s-", "subcontractor_portal"),
    ("b-", "beneficiary_portal"),
)

ROLE_TO_SUBDOMAIN_PREFIX: dict[str, str] = {
    "client_portal": "c-",
    "subcontractor_portal": "s-",
    "water_source_portal": "src-",
    "beneficiary_portal": "b-",
}


def _match_preview_entry(clean_host: str, entries: tuple[str, ...]) -> bool:
    for raw in entries:
        entry = raw.strip().lower()
        if not entry:
            continue
        if entry.startswith("*."):
            suffix = entry[1:]  # keeps leading dot
            if clean_host.endswith(suffix) and len(clean_host) > len(suffix):
                return True
        elif entry.startswith("."):
            if clean_host.endswith(entry) and len(clean_host) > len(entry):
                return True
        elif clean_host == entry:
            return True
    return False


def is_preview_mode_enabled(
    *,
    app_env: Optional[str] = None,
    allow_preview_hosts: Optional[bool] = None,
) -> bool:
    env_val = (app_env if app_env is not None else APP_ENV).strip().lower()
    explicit = allow_preview_hosts if allow_preview_hosts is not None else ALLOW_PREVIEW_HOSTS
    return explicit or env_val != "production"


def classify_host(
    raw_host: Optional[str],
    root_domain: str = ROOT_DOMAIN,
    *,
    app_env: Optional[str] = None,
    allow_preview_hosts: Optional[bool] = None,
    allowed_preview_suffixes: Optional[tuple[str, ...]] = None,
) -> str:
    """
    Classify host into: 'wts_hierarchy', 'loopback', 'preview_allowlist', or 'rejected'.
    Strict production mode (APP_ENV=production without ALLOW_PREVIEW_HOSTS=true) accepts
    ONLY the configured root_domain hierarchy (e.g. wts-ye.online).
    """
    clean_host = normalize_host(raw_host)
    clean_root = root_domain.strip().lower()
    if not clean_host:
        return "rejected"
    if clean_host in (clean_root, f"www.{clean_root}", f"vendor.{clean_root}") or clean_host.endswith(
        f".{clean_root}"
    ):
        return "wts_hierarchy"

    if not is_preview_mode_enabled(app_env=app_env, allow_preview_hosts=allow_preview_hosts):
        return "rejected"

    if clean_host in ("localhost", "127.0.0.1") or clean_host.endswith(".localhost"):
        return "loopback"

    if AI_STUDIO_SANDBOX_HOST_RE.match(clean_host):
        return "preview_allowlist"

    suffixes = (
        allowed_preview_suffixes
        if allowed_preview_suffixes is not None
        else ALLOWED_PREVIEW_HOST_SUFFIXES
    )
    if suffixes and _match_preview_entry(clean_host, suffixes):
        return "preview_allowlist"

    return "rejected"


def build_portal_host(
    tenant_slug: str,
    portal_role: str,
    root_domain: str = ROOT_DOMAIN,
) -> str:
    """Build canonical isolated host for a given tenant slug and portal role."""
    clean_slug = tenant_slug.strip().lower()
    clean_root = root_domain.strip().lower()
    canonical = normalize_role(portal_role)
    if canonical == "vendor_admin":
        return f"{clean_slug}.vendor.{clean_root}"
    prefix = ROLE_TO_SUBDOMAIN_PREFIX.get(canonical)
    if not prefix:
        raise ServiceError(400, f"Unsupported portal role for subdomain mapping: {portal_role}")
    return f"{prefix}{clean_slug}.{clean_root}"


def classify_host_surface(
    raw_host: Optional[str],
    root_domain: str = ROOT_DOMAIN,
    *,
    app_env: Optional[str] = None,
    allow_preview_hosts: Optional[bool] = None,
    allowed_preview_suffixes: Optional[tuple[str, ...]] = None,
) -> str:
    """
    Phase 9 surface classifier returning one of:
      - 'apex'           (wts-ye.online, www.wts-ye.online)
      - 'party_portal'   (c-*, s-*, src-*, b-* flat or nested partner hosts)
      - 'vendor_tenant'  (<slug>.wts-ye.online, <slug>.vendor.wts-ye.online, vendor.wts-ye.online)
      - 'preview'        (loopback / AI Studio sandbox hosts outside strict production)
      - 'rejected'       (anything else)
    """
    policy = classify_host(
        raw_host,
        root_domain,
        app_env=app_env,
        allow_preview_hosts=allow_preview_hosts,
        allowed_preview_suffixes=allowed_preview_suffixes,
    )
    if policy == "rejected":
        return "rejected"
    clean_host = normalize_host(raw_host)
    clean_root = root_domain.strip().lower()
    if clean_host in (clean_root, f"www.{clean_root}"):
        return "apex"
    if policy == "preview_allowlist" or clean_host in ("localhost", "127.0.0.1"):
        return "preview"
    if clean_host == f"vendor.{clean_root}" or clean_host.endswith(f".vendor.{clean_root}"):
        return "vendor_tenant"
    sub_label = ""
    if clean_host.endswith(f".{clean_root}"):
        sub_label = clean_host[: -(len(clean_root) + 1)].split(".")[0]
    elif clean_host.endswith(".localhost"):
        sub_label = clean_host[: -len(".localhost")].split(".")[0]
    for prefix, _role in PORTAL_SUBDOMAIN_PREFIXES:
        if sub_label.startswith(prefix) and len(sub_label) > len(prefix):
            return "party_portal"
    return "vendor_tenant"


def infer_portal_role_from_host(
    raw_host: Optional[str],
    root_domain: str = ROOT_DOMAIN,
) -> Optional[str]:
    """
    Returns the strictly required canonical portal role if the host uses an isolated
    vendor or party prefix (vendor., c-, s-, src-, b-).
    Supports both:
      - Flat:   c-<slug>.wts-ye.online
      - Nested: c-<party>.<slug>.wts-ye.online
    Returns None for generic tenant hosts (<slug>.wts-ye.online), apex, dev loopback, or preview hosts.
    """
    clean_host = normalize_host(raw_host)
    clean_root = root_domain.strip().lower()
    if not clean_host or clean_host in (clean_root, f"www.{clean_root}", "localhost", "127.0.0.1"):
        return None
    if clean_host == f"vendor.{clean_root}" or clean_host.endswith(f".vendor.{clean_root}"):
        return "vendor_admin"
    sub_label = ""
    if clean_host.endswith(f".{clean_root}"):
        sub_label = clean_host[: -(len(clean_root) + 1)].split(".")[0]
    elif clean_host.endswith(".localhost"):
        sub_label = clean_host[: -len(".localhost")].split(".")[0]
    for prefix, role in PORTAL_SUBDOMAIN_PREFIXES:
        if sub_label.startswith(prefix) and len(sub_label) > len(prefix):
            return role
    return None


def is_valid_hierarchy_host(
    raw_host: Optional[str],
    root_domain: str = ROOT_DOMAIN,
    *,
    app_env: Optional[str] = None,
    allow_preview_hosts: Optional[bool] = None,
    allowed_preview_suffixes: Optional[tuple[str, ...]] = None,
) -> bool:
    """Allow root domain hierarchy always, plus scoped loopback/preview hosts only outside strict production."""
    return (
        classify_host(
            raw_host,
            root_domain,
            app_env=app_env,
            allow_preview_hosts=allow_preview_hosts,
            allowed_preview_suffixes=allowed_preview_suffixes,
        )
        != "rejected"
    )


def hash_invite_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.strip().encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# RFC 6238 TOTP MFA Helpers (Zero External Dependencies)
# ---------------------------------------------------------------------------

def generate_totp_secret(n_bytes: int = 20) -> str:
    """Return a clean Base32-encoded TOTP secret (no padding)."""
    return base64.b32encode(secrets.token_bytes(n_bytes)).decode("ascii").rstrip("=")


def _decode_base32_secret(secret: str) -> bytes:
    cleaned = re.sub(r"[\s-]+", "", (secret or "").strip().upper())
    if not cleaned:
        raise ServiceError(400, "MFA secret is required.")
    padding = "=" * (-len(cleaned) % 8)
    try:
        return base64.b32decode((cleaned + padding).encode("ascii"), casefold=True)
    except Exception:
        raise ServiceError(400, "Invalid Base32 MFA secret.")


def compute_totp_code(
    secret: str,
    *,
    timestamp: Optional[int] = None,
    step_seconds: int = 30,
    digits: int = 6,
) -> str:
    key = _decode_base32_secret(secret)
    ts = int(time.time()) if timestamp is None else int(timestamp)
    counter = max(0, ts // step_seconds)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(code_int % (10**digits)).zfill(digits)


def verify_totp_code(
    secret: str,
    code: Optional[str],
    *,
    timestamp: Optional[int] = None,
    step_seconds: int = 30,
    window: int = 1,
) -> bool:
    cleaned = re.sub(r"\s+", "", str(code or ""))
    if not cleaned.isdigit() or len(cleaned) != 6:
        return False
    ts = int(time.time()) if timestamp is None else int(timestamp)
    for drift in range(-window, window + 1):
        expected = compute_totp_code(secret, timestamp=ts + drift * step_seconds, step_seconds=step_seconds)
        if hmac.compare_digest(expected, cleaned):
            return True
    return False


def build_totp_uri(*, secret: str, email: str, issuer: str = "WTS ERP") -> str:
    label = quote(f"{issuer}:{email}", safe="")
    issuer_q = quote(issuer, safe="")
    return f"otpauth://totp/{label}?secret={secret}&issuer={issuer_q}&algorithm=SHA1&digits=6&period=30"


def create_portal_invite_token(
    *,
    invite_id: str,
    tenant_id: str,
    tenant_slug: str,
    portal_role: str,
    target_host: str,
    expires_at_epoch: int,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    source_id: Optional[str] = None,
    beneficiary_id: Optional[str | int] = None,
    invite_email: Optional[str] = None,
    email_domain: Optional[str] = None,
    require_mfa: bool = False,
) -> str:
    canonical = normalize_role(portal_role)
    if canonical not in INVITE_PORTAL_ROLES and canonical != "vendor_admin":
        raise ServiceError(400, f"Unsupported portal role for invite: '{portal_role}'.")
    now = int(time.time())
    header = {"alg": "HS256", "typ": "WTS-INVITE"}
    payload: dict[str, Any] = {
        "jti": str(invite_id),
        "nonce": secrets.token_urlsafe(12),
        "tenant_id": str(tenant_id),
        "tenant_slug": tenant_slug.strip().lower(),
        "portal_role": canonical,
        "target_host": normalize_host(target_host),
        "require_mfa": bool(require_mfa),
        "iat": now,
        "exp": int(expires_at_epoch),
    }
    for key, val in (
        ("client_id", client_id),
        ("subcontractor_id", subcontractor_id),
        ("source_id", source_id),
        ("beneficiary_id", beneficiary_id),
        ("invite_email", invite_email.strip().lower() if invite_email else None),
        ("email_domain", email_domain.strip().lower().lstrip("@") if email_domain else None),
    ):
        if val is not None and str(val).strip() != "":
            payload[key] = str(val)
    header_b64 = _b64url_encode(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    payload_b64 = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    signature = hmac.new(_get_jwt_secret(), signing_input, hashlib.sha256).digest()
    return f"{header_b64}.{payload_b64}.{_b64url_encode(signature)}"


def decode_portal_invite_token(token: str) -> dict[str, Any]:
    if not token or token.count(".") != 2:
        raise ServiceError(401, "Invalid or malformed invite token.")
    header_b64, payload_b64, sig_b64 = token.split(".")
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(_get_jwt_secret(), signing_input, hashlib.sha256).digest()
    try:
        actual_sig = _b64url_decode(sig_b64)
    except Exception:
        raise ServiceError(401, "Invalid invite token signature encoding.")
    if not hmac.compare_digest(expected_sig, actual_sig):
        raise ServiceError(401, "Invalid invite token signature.")
    try:
        header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
    except Exception:
        raise ServiceError(401, "Corrupted invite token payload.")
    if header.get("alg") != "HS256" or header.get("typ") != "WTS-INVITE":
        raise ServiceError(401, "Unsupported invite token type.")
    exp = payload.get("exp")
    if not isinstance(exp, int) or exp < int(time.time()):
        raise ServiceError(401, "Portal invite link has expired.")
    return payload


def normalize_role(role: Optional[str]) -> str:
    """Maps legacy role aliases to canonical 5-portal roles while preserving super_admin."""
    raw = (role or "").strip()
    if raw in LEGACY_ROLE_ALIASES:
        return LEGACY_ROLE_ALIASES[raw]
    return raw


def _get_jwt_secret() -> bytes:
    configured = os.getenv("JWT_SECRET_KEY", "").strip()
    if configured:
        return configured.encode("utf-8")
    current_env = os.getenv("APP_ENV", os.getenv("NODE_ENV", "development")).strip().lower()
    if current_env == "production":
        raise ServiceError(
            500,
            "JWT_SECRET_KEY must be configured in production for consistent multi-worker session verification.",
        )
    return _RUNTIME_FALLBACK_SECRET.encode("utf-8")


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
    vendor_id: Optional[str] = None,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    source_id: Optional[str] = None,
    beneficiary_id: Optional[str | int] = None,
    session_version: Optional[int] = None,
) -> str:
    if role not in VALID_ROLES:
        raise ServiceError(400, f"Unsupported role: {role}")
    clean_host = normalize_host(host)
    if not clean_host:
        raise ServiceError(400, "Host header is required to issue a host-bound token.")

    now = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload: dict[str, Any] = {
        "sub": str(user_id),
        "email": email.strip().lower(),
        "full_name": full_name,
        "role": role,
        "canonical_role": normalize_role(role),
        "tenant_id": str(tenant_id),
        "tenant_slug": tenant_slug,
        "host": clean_host,
        "iat": now,
        "exp": now + int(ttl_seconds),
    }
    if session_version is not None:
        payload["sv"] = int(session_version)

    optional_scopes = {
        "vendor_id": vendor_id,
        "client_id": client_id,
        "subcontractor_id": subcontractor_id,
        "source_id": source_id,
        "beneficiary_id": beneficiary_id,
    }
    for key, val in optional_scopes.items():
        if val is not None and str(val).strip() != "":
            payload[key] = str(val)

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
    if not is_valid_hierarchy_host(request_host):
        raise ServiceError(
            403,
            f"Unapproved host '{request_host}'. Requests must use the '{ROOT_DOMAIN}' hierarchy.",
        )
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
    expected_host_role = infer_portal_role_from_host(request_host)
    token_role = normalize_role(str(claims.get("canonical_role") or claims.get("role") or ""))
    if expected_host_role is not None and token_role != expected_host_role:
        raise ServiceError(
            403,
            f"Portal subdomain mismatch: host '{request_host}' permits only '{expected_host_role}', not '{token_role}'.",
        )


def verify_session_against_user_store(
    claims: Mapping[str, Any],
    *,
    tenant_db: Any,
    tenant_id: str,
) -> dict[str, Any]:
    """
    Verifies decoded token claims against the live tenant user store (`users` table)
    or `portal_invite_links` (for invite-issued sessions).
    Returns HTTP 401 when the backing user/invite is missing, inactive, revoked, or expired,
    and HTTP 403 when the user's current role no longer matches the token role.
    """
    sub = str(claims.get("sub") or "").strip()
    if not sub:
        raise ServiceError(401, "Invalid authentication session subject.")

    token_canonical = normalize_role(str(claims.get("canonical_role") or claims.get("role") or ""))

    if sub.startswith("invite:"):
        invite_id = sub[len("invite:") :].strip()
        if not invite_id:
            raise ServiceError(401, "Invalid portal invite session subject.")
        row = tenant_db.fetch_one(
            "SELECT id, portal_role, status, expires_at FROM portal_invite_links WHERE id = :id AND tenant_id = :tid",
            {"id": invite_id, "tid": str(tenant_id)},
        )
        if not row:
            raise ServiceError(401, "Portal invite session not found in tenant store.")
        status = str(row.get("status") or "").strip().lower()
        if status in ("revoked", "expired"):
            raise ServiceError(401, f"Portal invite session is {status}.")
        exp_str = str(row.get("expires_at") or "").strip()
        if exp_str:
            from datetime import datetime, timezone

            try:
                exp_dt = datetime.fromisoformat(exp_str.replace("Z", "+00:00"))
                if exp_dt.tzinfo is None:
                    exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                if exp_dt < datetime.now(timezone.utc):
                    raise ServiceError(401, "Portal invite session has expired.")
            except ValueError:
                pass
        if normalize_role(str(row.get("portal_role") or "")) != token_canonical:
            raise ServiceError(403, "Portal invite role mismatch.")
        return dict(claims)

    user = tenant_db.fetch_one(
        "SELECT * FROM users WHERE id = :uid",
        {"uid": sub},
    )
    user_status = str((user or {}).get("status") or ("active" if (user or {}).get("is_active") else "suspended")).strip().lower()
    if not user or not bool(user.get("is_active")) or user_status != "active":
        raise ServiceError(401, "Invalid or inactive user session.")

    token_email = str(claims.get("email") or "").strip().lower()
    db_email = str(user.get("email") or "").strip().lower()
    if token_email and db_email and token_email != db_email:
        raise ServiceError(401, "Session identity mismatch.")

    db_canonical = normalize_role(str(user.get("role") or ""))
    if db_canonical != token_canonical:
        raise ServiceError(403, "User role has changed; please sign in again.")

    db_user_sv = int(user.get("session_version") or 1)
    token_sv = int(claims["sv"]) if claims.get("sv") is not None else 1
    if db_user_sv > token_sv:
        raise ServiceError(401, "Session has been revoked; please sign in again.")

    try:
        has_profiles = (
            bool(
                tenant_db.fetch_one(
                    "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'user_profiles' LIMIT 1"
                )
            )
            if getattr(tenant_db, "is_sqlalchemy", False)
            else bool(
                tenant_db.fetch_one(
                    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'user_profiles' LIMIT 1"
                )
            )
        )
        if has_profiles:
            prof = tenant_db.fetch_one(
                "SELECT session_version FROM user_profiles WHERE user_id = :uid AND tenant_id = :tid",
                {"uid": sub, "tid": str(tenant_id)},
            )
            if prof and int(prof.get("session_version") or 1) > token_sv:
                raise ServiceError(401, "Session has been revoked; please sign in again.")
    except ServiceError:
        raise
    except Exception:
        if getattr(tenant_db, "is_sqlalchemy", False):
            try:
                tenant_db.rollback()
            except Exception:
                pass

    enriched = dict(claims)
    enriched["id"] = str(user.get("id") or sub)
    enriched["email"] = db_email or token_email
    enriched["full_name"] = str(user.get("full_name") or claims.get("full_name") or "")
    enriched["org_name"] = str(user.get("org_name") or claims.get("org_name") or "")
    enriched["phone"] = str(user.get("phone") or "") if user.get("phone") else None
    enriched["is_party_admin"] = bool(user.get("is_party_admin", False))
    enriched["onboarding_status"] = str(user.get("onboarding_status") or "approved")
    enriched["canonical_role"] = db_canonical
    enriched["status"] = user_status
    enriched["is_active"] = bool(user.get("is_active"))
    enriched["must_change_password"] = bool(user.get("must_change_password", False))
    enriched["mfa_enabled"] = bool(user.get("mfa_enabled", False))
    enriched["require_mfa"] = bool(user.get("require_mfa", False))
    enriched["session_version"] = db_user_sv
    for scope_key in ("vendor_id", "client_id", "subcontractor_id", "source_id", "beneficiary_id"):
        if user.get(scope_key) is not None:
            enriched[scope_key] = (
                int(user[scope_key]) if scope_key == "beneficiary_id" else str(user[scope_key])
            )
    return enriched


def authenticate_request_context(
    *,
    method: str,
    headers: Mapping[str, str],
    cookies: Optional[Mapping[str, str]],
    incoming_host: str,
    tenant: Mapping[str, Any],
    allowed_roles: Optional[set[str]] = None,
    tenant_db: Optional[Any] = None,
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

    if tenant_db is not None:
        claims = verify_session_against_user_store(
            claims,
            tenant_db=tenant_db,
            tenant_id=str(tenant["id"]),
        )

    role = str(claims.get("role", ""))
    canonical_role = normalize_role(str(claims.get("canonical_role") or role))
    claims.setdefault("canonical_role", canonical_role)
    if allowed_roles is not None:
        normalized_allowed = {normalize_role(r) for r in allowed_roles}
        if role not in allowed_roles and canonical_role not in normalized_allowed:
            raise ServiceError(
                403,
                f"Access denied: role '{role}' is not permitted on this endpoint.",
            )
    return claims


def can_provision_role(
    actor_claims: Mapping[str, Any],
    target_role: str,
    *,
    target_client_id: Optional[str] = None,
    target_subcontractor_id: Optional[str] = None,
    target_source_id: Optional[str] = None,
    target_beneficiary_id: Optional[str | int] = None,
) -> bool:
    """
    Hierarchical user provisioning firewall:
    - vendor_admin can create/manage users across all 5 portals in the same tenant.
    - client_portal can create/manage client_portal and beneficiary_portal users ONLY
      when target_client_id matches the actor's own client_id.
    - Party admins (is_party_admin=True) on subcontractor_portal, water_source_portal,
      and beneficiary_portal can create/manage users strictly inside their OWN exact
      portal role and party scope (cannot escalate role or cross party boundaries).
    """
    actor_canonical = normalize_role(
        str(actor_claims.get("canonical_role") or actor_claims.get("role") or "")
    )
    target_canonical = normalize_role(target_role)
    if target_canonical not in CANONICAL_PORTAL_ROLES:
        return False

    if actor_canonical == "vendor_admin":
        return True

    if actor_canonical == "client_portal":
        actor_client = str(actor_claims.get("client_id") or "").strip()
        req_client = str(target_client_id or "").strip()
        if not actor_client or not req_client or actor_client != req_client:
            return False
        return target_canonical in {"client_portal", "beneficiary_portal"}

    is_party_admin = bool(actor_claims.get("is_party_admin", False))
    if not is_party_admin:
        return False

    if actor_canonical == "subcontractor_portal" and target_canonical == "subcontractor_portal":
        actor_sub = str(actor_claims.get("subcontractor_id") or "").strip()
        req_sub = str(target_subcontractor_id or "").strip()
        return bool(actor_sub and req_sub and actor_sub == req_sub)

    if actor_canonical == "water_source_portal" and target_canonical == "water_source_portal":
        actor_src = str(actor_claims.get("source_id") or "").strip()
        req_src = str(target_source_id or "").strip()
        return bool(actor_src and req_src and actor_src == req_src)

    if actor_canonical == "beneficiary_portal" and target_canonical == "beneficiary_portal":
        actor_ben = str(actor_claims.get("beneficiary_id") or "").strip()
        req_ben = str(target_beneficiary_id or "").strip()
        return bool(actor_ben and req_ben and actor_ben == req_ben)

    return False


def has_party_scope_access(
    actor_claims: Mapping[str, Any],
    *,
    resource_client_id: Optional[str] = None,
    resource_subcontractor_id: Optional[str] = None,
    resource_source_id: Optional[str] = None,
    resource_beneficiary_id: Optional[str | int] = None,
) -> bool:
    """
    Enforces strict per-portal zero-knowledge resource ownership checks.
    """
    canonical = normalize_role(
        str(actor_claims.get("canonical_role") or actor_claims.get("role") or "")
    )
    if canonical == "vendor_admin":
        return True

    if canonical == "client_portal":
        actor_client = str(actor_claims.get("client_id") or "").strip()
        return bool(actor_client and resource_client_id and str(resource_client_id) == actor_client)

    if canonical == "subcontractor_portal":
        actor_sub = str(actor_claims.get("subcontractor_id") or "").strip()
        return bool(
            actor_sub and resource_subcontractor_id and str(resource_subcontractor_id) == actor_sub
        )

    if canonical == "water_source_portal":
        actor_src = str(actor_claims.get("source_id") or "").strip()
        return bool(actor_src and resource_source_id and str(resource_source_id) == actor_src)

    if canonical == "beneficiary_portal":
        actor_client = str(actor_claims.get("client_id") or "").strip()
        actor_ben = str(actor_claims.get("beneficiary_id") or "").strip()
        if not actor_ben or resource_beneficiary_id is None:
            return False
        if str(resource_beneficiary_id) != actor_ben:
            return False
        if resource_client_id is not None:
            return bool(actor_client and str(resource_client_id) == actor_client)
        return True

    return False

