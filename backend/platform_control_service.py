"""
Platform Control Plane Service (Super Admin — Apex-Only).
Provides RBAC-enforced, audited backend operations for:
- Platform Roles (`owner`, `billing_ops`, `support_readonly`), session_version revocation,
  password rotation, RFC 6238 TOTP 2FA, and per-IP/email login rate limiting
- Executive Overview & Live System Health (MRR/ARR, expiring subscriptions, DB latency, disk, SSL cert)
- Full Tenant Lifecycle (search/filter/paginate, detail metrics, safe provisioning,
  branding/plan/quota/feature-flag editing, subscription-status transitions, soft-archive)
- Tenant User Support Actions (allowlisted metadata, temp-password reset, lock/unlock, session revoke)
- Live Domain Verification (DNS, HTTPS, `/api/public/tenant-info`, WhatsApp OG tags)
- Billing, Payments Review (atomic period extension + unlock), Plans Catalog, & Sanitized CSV Export
- Database Status, Safe `pg_dump` Backups, Platform Announcements, and Immutable Audit Logs
"""

from __future__ import annotations

import base64
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import socket
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Optional

import data_control_service as dc_svc
from db_adapter import DBAdapter, ServiceError, validate_db_name, validate_safe_url
from idempotency import get_current_request_id
from manage_super_admin import generate_strong_password, validate_strong_password
from tenant_provisioner import (
    EMAIL_PATTERN,
    build_provision_config,
    hash_password_scrypt,
    provision_tenant_db,
    validate_hex_color,
    validate_onboarding_slug,
    verify_password_scrypt,
)

PLATFORM_ROLES: frozenset[str] = frozenset({"owner", "billing_ops", "support_readonly"})
VALID_SUBSCRIPTION_STATUSES: frozenset[str] = frozenset(
    {"trial", "active", "past_due", "suspended", "archived"}
)
VALID_FEATURE_FLAGS: tuple[str, ...] = (
    "excel_sync",
    "whatsapp_notifications",
    "partner_invites",
    "standard_forms",
    "capa_alerts",
    "custom_branding",
)
DEFAULT_FEATURE_FLAGS: dict[str, bool] = {k: True for k in VALID_FEATURE_FLAGS}
BACKUP_DIR = Path(os.getenv("WTS_BACKUP_DIR", "/var/backups/wts"))
SSL_CERT_PATH = Path(
    os.getenv("WTS_SSL_CERT_PATH", "/etc/letsencrypt/live/wts-ye.online/fullchain.pem")
)
SCHEMA_MIGRATION_VERSION = "2026.12.v3.4"

_SENSITIVE_AUDIT_KEYS = frozenset(
    {
        "password",
        "password_hash",
        "new_password",
        "current_password",
        "initial_admin_password",
        "temporary_password",
        "totp_secret",
        "access_token",
        "token",
    }
)


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso() -> str:
    return _now_utc().isoformat()


def _parse_iso_dt(value: Any) -> Optional[datetime]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    raw = str(value).strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _parse_json_field(value: Any, default: Any) -> Any:
    if value is None:
        return default
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except Exception:
            return default
    return default


def _scrub_audit_dict(data: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
    if data is None:
        return None
    out: dict[str, Any] = {}
    for k, v in data.items():
        if str(k).lower() in _SENSITIVE_AUDIT_KEYS:
            continue
        if isinstance(v, Mapping):
            out[str(k)] = _scrub_audit_dict(v)
        elif isinstance(v, datetime):
            out[str(k)] = v.isoformat()
        else:
            out[str(k)] = v
    return out


# ---------------------------------------------------------------------------
# 1. Per-IP & Per-Email Login Rate Limiting
# ---------------------------------------------------------------------------

_LOGIN_RL_LOCK = threading.Lock()
_LOGIN_RL_BUCKETS: dict[str, list[float]] = {}
LOGIN_MAX_ATTEMPTS = int(os.getenv("LOGIN_RATE_LIMIT_MAX", "10"))
LOGIN_WINDOW_SECONDS = int(os.getenv("LOGIN_RATE_LIMIT_WINDOW_SEC", "300"))


def _login_rl_keys(scope: str, client_ip: str, email: str) -> tuple[str, str]:
    clean_ip = (client_ip or "unknown").strip().lower()
    clean_email = (email or "unknown").strip().lower()
    return f"{scope}:ip:{clean_ip}", f"{scope}:email:{clean_email}"


def check_login_rate_limit(scope: str, client_ip: str, email: str) -> None:
    now = time.time()
    keys = _login_rl_keys(scope, client_ip, email)
    with _LOGIN_RL_LOCK:
        for k in keys:
            hits = [ts for ts in _LOGIN_RL_BUCKETS.get(k, []) if now - ts < LOGIN_WINDOW_SECONDS]
            _LOGIN_RL_BUCKETS[k] = hits
            if len(hits) >= LOGIN_MAX_ATTEMPTS:
                raise ServiceError(
                    429,
                    "Too many failed sign-in attempts. Please wait a few minutes and try again.",
                )


def record_login_failure(scope: str, client_ip: str, email: str) -> None:
    now = time.time()
    keys = _login_rl_keys(scope, client_ip, email)
    with _LOGIN_RL_LOCK:
        for k in keys:
            hits = [ts for ts in _LOGIN_RL_BUCKETS.get(k, []) if now - ts < LOGIN_WINDOW_SECONDS]
            hits.append(now)
            _LOGIN_RL_BUCKETS[k] = hits


def clear_login_failures(scope: str, client_ip: str, email: str) -> None:
    keys = _login_rl_keys(scope, client_ip, email)
    with _LOGIN_RL_LOCK:
        for k in keys:
            _LOGIN_RL_BUCKETS.pop(k, None)


def reset_login_rate_limits() -> None:
    with _LOGIN_RL_LOCK:
        _LOGIN_RL_BUCKETS.clear()


# ---------------------------------------------------------------------------
# 2. RFC 6238 TOTP (Stdlib-Only Helper — Zero External Dependencies)
# ---------------------------------------------------------------------------


def generate_totp_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def _totp_at(secret_b32: str, counter: int, digits: int = 6) -> str:
    padded = secret_b32.strip().upper()
    padded += "=" * (-len(padded) % 8)
    key = base64.b32decode(padded.encode("ascii"))
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return str(code_int % (10**digits)).zfill(digits)


def verify_totp_code(secret_b32: str, code: str, *, window: int = 1, now_ts: Optional[float] = None) -> bool:
    clean = re.sub(r"\s+", "", str(code or ""))
    if not re.fullmatch(r"\d{6}", clean):
        return False
    ts = int(now_ts if now_ts is not None else time.time())
    step = ts // 30
    try:
        for delta in range(-window, window + 1):
            expected = _totp_at(secret_b32, step + delta)
            if secrets.compare_digest(clean, expected):
                return True
    except Exception:
        return False
    return False


def build_totp_uri(email: str, secret_b32: str, issuer: str = "WTS ERP Platform") -> str:
    from urllib.parse import quote

    label = quote(f"{issuer}:{email}")
    return f"otpauth://totp/{label}?secret={secret_b32}&issuer={quote(issuer)}&algorithm=SHA1&digits=6&period=30"


# ---------------------------------------------------------------------------
# 3. CSV Formula Injection Sanitizer
# ---------------------------------------------------------------------------


def sanitize_csv_cell(value: Any) -> str:
    if value is None:
        return ""
    text = str(value)
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r"):
        return f"'{text}"
    return text


def render_safe_csv(headers: list[str], rows: list[list[Any]]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([sanitize_csv_cell(h) for h in headers])
    for row in rows:
        writer.writerow([sanitize_csv_cell(c) for c in row])
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 4. Idempotent PostgreSQL Control-Plane Migrations
# ---------------------------------------------------------------------------


def ensure_master_schema_upgrades(master_db: DBAdapter) -> None:
    """
    Applies idempotent DDL upgrades to live PostgreSQL `wac_platform_master` without
    altering or losing existing rows. Safe to invoke on every API boot.
    """
    if not master_db.is_sqlalchemy:
        return

    statements = [
        # super_admins role, session_version, TOTP, timestamps
        "ALTER TABLE super_admins ADD COLUMN IF NOT EXISTS platform_role VARCHAR(32) NOT NULL DEFAULT 'owner'",
        "ALTER TABLE super_admins ADD COLUMN IF NOT EXISTS session_version INT NOT NULL DEFAULT 1",
        "ALTER TABLE super_admins ADD COLUMN IF NOT EXISTS totp_secret VARCHAR(128)",
        "ALTER TABLE super_admins ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE super_admins ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ",
        "ALTER TABLE super_admins ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
        # billing_plans extended fields
        "ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS annual_price_usd NUMERIC(10,2) NOT NULL DEFAULT 0",
        "ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS max_users INT NOT NULL DEFAULT 25",
        "ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS max_storage_mb INT NOT NULL DEFAULT 2048",
        "ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
        "UPDATE billing_plans SET annual_price_usd = ROUND(monthly_price_usd * 10, 2) WHERE annual_price_usd = 0 AND monthly_price_usd > 0",
        # tenants quota overrides, feature flags, soft archive
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS max_facilities_override INT",
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS max_subcontractors_override INT",
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS max_users_override INT",
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS max_storage_mb_override INT",
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS feature_flags JSONB NOT NULL DEFAULT jsonb_build_object('excel_sync', true, 'whatsapp_notifications', true, 'partner_invites', true, 'standard_forms', true, 'capa_alerts', true, 'custom_branding', true)",
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ",
        "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS archive_reason TEXT",
        # Expand subscription_status CHECK constraint to allow 'archived'
        "ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_subscription_status_check",
        "ALTER TABLE tenants ADD CONSTRAINT tenants_subscription_status_check CHECK (subscription_status IN ('trial', 'active', 'past_due', 'suspended', 'archived'))",
        "ALTER TABLE platform_subscriptions DROP CONSTRAINT IF EXISTS platform_subscriptions_status_check",
        "ALTER TABLE platform_subscriptions ADD CONSTRAINT platform_subscriptions_status_check CHECK (status IN ('trial', 'active', 'past_due', 'suspended', 'archived'))",
        # platform_payments receipt_ref, billing_cycle, rejection_reason + Yemeni local wallets & FX snapshot
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS receipt_ref VARCHAR(120)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(24)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS rejection_reason TEXT",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'USD'",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS amount_original NUMERIC(16,2)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS amount_usd_equivalent NUMERIC(14,2)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS wallet_provider VARCHAR(80)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS sender_name VARCHAR(160)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS sender_phone_or_wallet_id VARCHAR(120)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS transfer_ref VARCHAR(150)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS exchange_office VARCHAR(150)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS receipt_attachment_ref VARCHAR(500)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS receipt_mime VARCHAR(80)",
        "ALTER TABLE platform_payments ADD COLUMN IF NOT EXISTS receipt_size_bytes BIGINT",
        "ALTER TABLE platform_payments DROP CONSTRAINT IF EXISTS platform_payments_payment_method_check",
        "ALTER TABLE platform_payments ADD CONSTRAINT platform_payments_payment_method_check CHECK (payment_method IN ('USD_BANK_WIRE', 'BANK_TRANSFER', 'AL_KURAIMI_MKURAIMI', 'JAWALI', 'FLOOSAK', 'ONECASH', 'CASH_OFFICE', 'EXCHANGE_HOUSE', 'bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other'))",
        "CREATE INDEX IF NOT EXISTS idx_platform_payments_transfer_ref ON platform_payments(transfer_ref)",
        """
        CREATE TABLE IF NOT EXISTS fx_rates (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            base_currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            quote_currency VARCHAR(8) NOT NULL
                CHECK (quote_currency IN ('USD', 'YER', 'SAR', 'EUR', 'AED', 'GBP')),
            fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'
                CHECK (fx_regime IN ('STANDARD', 'SANAA', 'ADEN')),
            rate_to_usd NUMERIC(14,4) NOT NULL CHECK (rate_to_usd > 0),
            effective_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            source VARCHAR(120) NOT NULL DEFAULT 'platform_manual',
            notes TEXT,
            created_by VARCHAR(255) NOT NULL DEFAULT 'system',
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_fx_rates_active_lookup ON fx_rates(quote_currency, fx_regime, is_active, effective_at DESC)",
        """
        INSERT INTO fx_rates (id, base_currency, quote_currency, fx_regime, rate_to_usd, source, notes, created_by, is_active) VALUES
            ('33333333-3333-4333-8333-333333333301', 'USD', 'USD', 'STANDARD', 1.0000, 'system_anchor', 'USD base reporting currency', 'system', TRUE),
            ('33333333-3333-4333-8333-333333333302', 'USD', 'YER', 'SANAA', 535.0000, 'cby_sanaa_reference', 'Yemeni Rial — Sanaa monetary regime reference', 'system', TRUE),
            ('33333333-3333-4333-8333-333333333303', 'USD', 'YER', 'ADEN', 2050.0000, 'cby_aden_reference', 'Yemeni Rial — Aden monetary regime reference', 'system', TRUE),
            ('33333333-3333-4333-8333-333333333304', 'USD', 'YER', 'STANDARD', 535.0000, 'default_yer_reference', 'Yemeni Rial — default reference', 'system', TRUE),
            ('33333333-3333-4333-8333-333333333305', 'USD', 'SAR', 'STANDARD', 3.7500, 'sama_peg', 'Saudi Riyal peg', 'system', TRUE)
        ON CONFLICT (id) DO NOTHING
        """,
        # New tables
        """
        CREATE TABLE IF NOT EXISTS platform_audit_logs (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            actor_id UUID,
            actor_email VARCHAR(255) NOT NULL,
            actor_role VARCHAR(48) NOT NULL,
            action VARCHAR(80) NOT NULL,
            target_tenant VARCHAR(64),
            before_state JSONB,
            after_state JSONB,
            reason TEXT,
            ip_address VARCHAR(64),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS platform_backups (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            tenant_slug VARCHAR(64) NOT NULL,
            db_name VARCHAR(128) NOT NULL,
            file_path VARCHAR(500) NOT NULL,
            file_size_bytes BIGINT NOT NULL DEFAULT 0,
            sha256 VARCHAR(64),
            status VARCHAR(24) NOT NULL DEFAULT 'completed'
                CHECK (status IN ('completed', 'failed')),
            created_by VARCHAR(255) NOT NULL,
            notes TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS platform_announcements (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            title VARCHAR(200) NOT NULL,
            message TEXT NOT NULL,
            severity VARCHAR(24) NOT NULL DEFAULT 'info'
                CHECK (severity IN ('info', 'warning', 'maintenance')),
            target_scope VARCHAR(24) NOT NULL DEFAULT 'global'
                CHECK (target_scope IN ('global', 'plan', 'tenant')),
            target_value VARCHAR(64),
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            dismissible BOOLEAN NOT NULL DEFAULT TRUE,
            starts_at TIMESTAMPTZ,
            ends_at TIMESTAMPTZ,
            created_by VARCHAR(255) NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_platform_audit_logs_created ON platform_audit_logs(created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_platform_audit_logs_tenant ON platform_audit_logs(target_tenant, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_platform_backups_tenant ON platform_backups(tenant_slug, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_platform_announcements_active ON platform_announcements(is_active, target_scope)",
        "ALTER TABLE platform_audit_logs ADD COLUMN IF NOT EXISTS request_id VARCHAR(64)",
        """
        CREATE TABLE IF NOT EXISTS platform_idempotency_keys (
            scope_key VARCHAR(255) PRIMARY KEY,
            idempotency_key VARCHAR(128) NOT NULL,
            endpoint VARCHAR(160) NOT NULL,
            payload_hash VARCHAR(64) NOT NULL,
            status_code INT NOT NULL,
            response_json JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_platform_idempotency_expires ON platform_idempotency_keys(expires_at)",
    ]

    for stmt in statements:
        master_db.execute(stmt)
    master_db.commit()


# ---------------------------------------------------------------------------
# 5. Immutable Platform Audit Logger
# ---------------------------------------------------------------------------


def write_platform_audit_log(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    action: str,
    target_tenant: Optional[str] = None,
    before_state: Optional[Mapping[str, Any]] = None,
    after_state: Optional[Mapping[str, Any]] = None,
    reason: Optional[str] = None,
    ip_address: Optional[str] = None,
) -> str:
    log_id = str(uuid.uuid4())
    clean_before = _scrub_audit_dict(before_state)
    clean_after = _scrub_audit_dict(after_state)
    req_id = get_current_request_id() or None
    master_db.execute(
        """
        INSERT INTO platform_audit_logs (
            id, actor_id, actor_email, actor_role, action, target_tenant,
            before_state, after_state, reason, ip_address, request_id, created_at
        )
        VALUES (
            :id, :actor_id, :actor_email, :actor_role, :action, :target_tenant,
            :before_state, :after_state, :reason, :ip_address, :request_id, :now
        )
        """,
        {
            "id": log_id,
            "actor_id": str(actor.get("sub") or actor.get("id") or "") or None,
            "actor_email": str(actor.get("email") or "unknown@platform"),
            "actor_role": str(actor.get("platform_role") or "owner"),
            "action": action,
            "target_tenant": target_tenant,
            "before_state": json.dumps(clean_before, default=str) if clean_before is not None else None,
            "after_state": json.dumps(clean_after, default=str) if clean_after is not None else None,
            "reason": (reason or "").strip() or None,
            "ip_address": (ip_address or "").strip()[:64] or None,
            "request_id": req_id[:64] if req_id else None,
            "now": _now_iso(),
        },
    )
    return log_id


# ---------------------------------------------------------------------------
# 6. Platform Auth, Password Rotation, Session Revocation, TOTP & Operators
# ---------------------------------------------------------------------------


def change_super_admin_password(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    current_password: str,
    new_password: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    uid = str(actor.get("sub") or actor.get("id") or "")
    row = master_db.fetch_one(
        "SELECT id, email, password_hash, full_name, platform_role, session_version FROM super_admins WHERE id = :uid AND is_active = TRUE",
        {"uid": uid},
    )
    if not row:
        raise ServiceError(401, "Super admin account not found or inactive.")
    if not verify_password_scrypt(current_password, str(row.get("password_hash") or "")):
        raise ServiceError(400, "Current password is incorrect.")
    try:
        validate_strong_password(new_password)
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    next_sv = int(row.get("session_version") or 1) + 1
    new_hash = hash_password_scrypt(new_password)
    now = _now_iso()
    master_db.execute(
        """
        UPDATE super_admins
        SET password_hash = :pw, session_version = :sv, updated_at = :now
        WHERE id = :uid
        """,
        {"pw": new_hash, "sv": next_sv, "now": now, "uid": uid},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_auth.password_changed",
        before_state={"session_version": int(row.get("session_version") or 1)},
        after_state={"session_version": next_sv},
        reason="Super admin password rotated",
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "id": str(row["id"]),
        "email": str(row["email"]),
        "full_name": str(row["full_name"]),
        "platform_role": str(row.get("platform_role") or "owner"),
        "session_version": next_sv,
    }


def logout_all_super_admin_sessions(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    uid = str(actor.get("sub") or actor.get("id") or "")
    row = master_db.fetch_one(
        "SELECT id, session_version FROM super_admins WHERE id = :uid",
        {"uid": uid},
    )
    if not row:
        raise ServiceError(401, "Super admin account not found.")
    old_sv = int(row.get("session_version") or 1)
    next_sv = old_sv + 1
    master_db.execute(
        "UPDATE super_admins SET session_version = :sv, updated_at = :now WHERE id = :uid",
        {"sv": next_sv, "now": _now_iso(), "uid": uid},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_auth.logout_all",
        before_state={"session_version": old_sv},
        after_state={"session_version": next_sv},
        reason="Revoked all active sessions for super admin",
        ip_address=ip_address,
    )
    master_db.commit()
    return {"revoked": True, "session_version": next_sv}


def setup_super_admin_totp(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    uid = str(actor.get("sub") or actor.get("id") or "")
    email = str(actor.get("email") or "")
    secret = generate_totp_secret()
    master_db.execute(
        "UPDATE super_admins SET totp_secret = :sec, totp_enabled = FALSE, updated_at = :now WHERE id = :uid",
        {"sec": secret, "now": _now_iso(), "uid": uid},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_auth.totp_setup_initiated",
        reason="Generated new TOTP secret awaiting verification",
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "secret": secret,
        "otpauth_uri": build_totp_uri(email, secret),
        "totp_enabled": False,
    }


def verify_super_admin_totp(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    code: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    uid = str(actor.get("sub") or actor.get("id") or "")
    row = master_db.fetch_one(
        "SELECT totp_secret, totp_enabled FROM super_admins WHERE id = :uid",
        {"uid": uid},
    )
    secret = str((row or {}).get("totp_secret") or "")
    if not secret:
        raise ServiceError(400, "TOTP setup has not been initiated yet.")
    if not verify_totp_code(secret, code):
        raise ServiceError(400, "Invalid 6-digit verification code.")
    master_db.execute(
        "UPDATE super_admins SET totp_enabled = TRUE, updated_at = :now WHERE id = :uid",
        {"now": _now_iso(), "uid": uid},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_auth.totp_enabled",
        before_state={"totp_enabled": bool(row.get("totp_enabled"))},
        after_state={"totp_enabled": True},
        reason="Verified and enabled TOTP 2FA",
        ip_address=ip_address,
    )
    master_db.commit()
    return {"totp_enabled": True}


def disable_super_admin_totp(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    current_password: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    uid = str(actor.get("sub") or actor.get("id") or "")
    row = master_db.fetch_one(
        "SELECT password_hash, totp_enabled FROM super_admins WHERE id = :uid",
        {"uid": uid},
    )
    if not row or not verify_password_scrypt(current_password, str(row.get("password_hash") or "")):
        raise ServiceError(400, "Current password is incorrect.")
    master_db.execute(
        "UPDATE super_admins SET totp_enabled = FALSE, totp_secret = NULL, updated_at = :now WHERE id = :uid",
        {"now": _now_iso(), "uid": uid},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_auth.totp_disabled",
        before_state={"totp_enabled": bool(row.get("totp_enabled"))},
        after_state={"totp_enabled": False},
        reason="Disabled TOTP 2FA",
        ip_address=ip_address,
    )
    master_db.commit()
    return {"totp_enabled": False}


def list_platform_operators(master_db: DBAdapter) -> list[dict[str, Any]]:
    rows = master_db.fetch_all(
        """
        SELECT id, email, full_name, platform_role, totp_enabled, is_active, last_login_at, created_at
        FROM super_admins
        ORDER BY created_at ASC
        """
    )
    return [
        {
            "id": str(r["id"]),
            "email": str(r["email"]),
            "full_name": str(r["full_name"]),
            "platform_role": str(r.get("platform_role") or "owner"),
            "totp_enabled": bool(r.get("totp_enabled")),
            "is_active": bool(r.get("is_active")),
            "last_login_at": str(r["last_login_at"]) if r.get("last_login_at") else None,
            "created_at": str(r["created_at"]) if r.get("created_at") else "",
        }
        for r in rows
    ]


def create_platform_operator(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    email: str,
    full_name: str,
    platform_role: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_email = email.strip().lower()
    if not EMAIL_PATTERN.match(clean_email):
        raise ServiceError(400, "Valid operator email is required.")
    clean_role = platform_role.strip().lower()
    if clean_role not in PLATFORM_ROLES:
        raise ServiceError(400, f"platform_role must be one of {sorted(PLATFORM_ROLES)}.")
    existing = master_db.fetch_one(
        "SELECT id FROM super_admins WHERE lower(email) = :email",
        {"email": clean_email},
    )
    if existing:
        raise ServiceError(409, f"Operator '{clean_email}' already exists.")
    temp_password = generate_strong_password(20)
    pw_hash = hash_password_scrypt(temp_password)
    op_id = str(uuid.uuid4())
    now = _now_iso()
    master_db.execute(
        """
        INSERT INTO super_admins (id, email, password_hash, full_name, platform_role, session_version, is_active, created_at, updated_at)
        VALUES (:id, :email, :pw, :name, :role, 1, TRUE, :now, :now)
        """,
        {
            "id": op_id,
            "email": clean_email,
            "pw": pw_hash,
            "name": full_name.strip() or clean_email,
            "role": clean_role,
            "now": now,
        },
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_operator.created",
        after_state={"id": op_id, "email": clean_email, "platform_role": clean_role},
        reason=f"Created platform operator with role '{clean_role}'",
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "operator": {
            "id": op_id,
            "email": clean_email,
            "full_name": full_name.strip() or clean_email,
            "platform_role": clean_role,
            "totp_enabled": False,
            "is_active": True,
            "last_login_at": None,
            "created_at": now,
        },
        "temporary_password": temp_password,
    }


def update_platform_operator(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    operator_id: str,
    platform_role: Optional[str] = None,
    is_active: Optional[bool] = None,
    reason: Optional[str] = None,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    target = master_db.fetch_one(
        "SELECT id, email, full_name, platform_role, totp_enabled, is_active, session_version, last_login_at, created_at FROM super_admins WHERE id = :id",
        {"id": operator_id},
    )
    if not target:
        raise ServiceError(404, "Platform operator not found.")
    if str(target["id"]) == str(actor.get("sub")) and is_active is False:
        raise ServiceError(400, "You cannot deactivate your own active owner account.")
    next_role = str(target.get("platform_role") or "owner")
    if platform_role is not None:
        clean_role = platform_role.strip().lower()
        if clean_role not in PLATFORM_ROLES:
            raise ServiceError(400, f"platform_role must be one of {sorted(PLATFORM_ROLES)}.")
        next_role = clean_role
    next_active = bool(target.get("is_active")) if is_active is None else bool(is_active)
    next_sv = int(target.get("session_version") or 1) + (1 if not next_active or next_role != target.get("platform_role") else 0)
    master_db.execute(
        """
        UPDATE super_admins
        SET platform_role = :role, is_active = :active, session_version = :sv, updated_at = :now
        WHERE id = :id
        """,
        {"role": next_role, "active": next_active, "sv": next_sv, "now": _now_iso(), "id": operator_id},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="platform_operator.updated",
        before_state={"email": target["email"], "platform_role": target.get("platform_role"), "is_active": bool(target.get("is_active"))},
        after_state={"email": target["email"], "platform_role": next_role, "is_active": next_active},
        reason=reason or "Updated platform operator permissions",
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "id": str(target["id"]),
        "email": str(target["email"]),
        "full_name": str(target["full_name"]),
        "platform_role": next_role,
        "totp_enabled": bool(target.get("totp_enabled")),
        "is_active": next_active,
        "last_login_at": str(target["last_login_at"]) if target.get("last_login_at") else None,
        "created_at": str(target["created_at"]) if target.get("created_at") else "",
    }


# ---------------------------------------------------------------------------
# 7. Helper: Safe Isolated Tenant DB Introspection
# ---------------------------------------------------------------------------


def _pg_database_sizes(master_db: DBAdapter) -> dict[str, int]:
    if not master_db.is_sqlalchemy:
        return {}
    try:
        rows = master_db.fetch_all(
            "SELECT datname, pg_database_size(datname) AS size_bytes FROM pg_database WHERE datistemplate = false"
        )
        return {str(r["datname"]): int(r["size_bytes"] or 0) for r in rows}
    except Exception:
        return {}


def _safe_tenant_metrics(tenant_manager: Any, db_name: str) -> dict[str, Any]:
    metrics: dict[str, Any] = {
        "facilities": 0,
        "subcontractors": 0,
        "clients": 0,
        "deliveries": 0,
        "dispatch_trips": 0,
        "users": 0,
        "last_activity_at": None,
        "reachable": False,
    }
    try:
        tdb = tenant_manager.get_tenant_db(db_name)
    except Exception:
        return metrics
    should_close = getattr(tenant_manager, "_custom_tenant_factory", None) is None
    try:
        for table, key in (
            ("health_facilities", "facilities"),
            ("subcontractors", "subcontractors"),
            ("clients", "clients"),
            ("daily_deliveries", "deliveries"),
            ("dispatch_trips", "dispatch_trips"),
            ("users", "users"),
        ):
            try:
                row = tdb.fetch_one(f"SELECT COUNT(*) AS cnt FROM {table}")
                metrics[key] = int((row or {}).get("cnt") or 0)
            except Exception:
                pass
        for query in (
            "SELECT MAX(created_at) AS ts FROM access_audit_logs",
            "SELECT MAX(created_at) AS ts FROM daily_deliveries",
            "SELECT MAX(created_at) AS ts FROM users",
        ):
            try:
                row = tdb.fetch_one(query)
                if row and row.get("ts"):
                    metrics["last_activity_at"] = str(row["ts"])
                    break
            except Exception:
                pass
        metrics["reachable"] = True
    finally:
        if should_close:
            try:
                tdb.close()
            except Exception:
                pass
    return metrics


def _read_ssl_cert_info() -> dict[str, Any]:
    if not SSL_CERT_PATH.is_file():
        return {"ssl_cert_expires_at": None, "ssl_days_remaining": None, "ssl_subject": None}
    try:
        proc = subprocess.run(
            ["openssl", "x509", "-enddate", "-subject", "-noout", "-in", str(SSL_CERT_PATH)],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if proc.returncode != 0:
            return {"ssl_cert_expires_at": None, "ssl_days_remaining": None, "ssl_subject": None}
        expires_at: Optional[datetime] = None
        subject: Optional[str] = None
        for line in proc.stdout.splitlines():
            if line.startswith("notAfter="):
                raw_dt = line.split("=", 1)[1].strip()
                try:
                    expires_at = datetime.strptime(raw_dt, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
                except ValueError:
                    pass
            elif line.startswith("subject="):
                subject = line.split("=", 1)[1].strip()
        days_rem = (
            max(0, int((expires_at - _now_utc()).total_seconds() // 86400))
            if expires_at
            else None
        )
        return {
            "ssl_cert_expires_at": expires_at.isoformat() if expires_at else None,
            "ssl_days_remaining": days_rem,
            "ssl_subject": subject,
        }
    except Exception:
        return {"ssl_cert_expires_at": None, "ssl_days_remaining": None, "ssl_subject": None}


# ---------------------------------------------------------------------------
# 8. Executive Overview & Live Health
# ---------------------------------------------------------------------------


def get_platform_overview(master_db: DBAdapter, tenant_manager: Any) -> dict[str, Any]:
    t0 = time.perf_counter()
    master_db.fetch_one("SELECT 1 AS ok")
    db_latency_ms = round((time.perf_counter() - t0) * 1000, 2)

    tenants = master_db.fetch_all(
        """
        SELECT t.id, t.slug, t.org_name, t.db_name, t.plan_tier, t.subscription_status, t.is_active,
               bp.monthly_price_usd, bp.annual_price_usd,
               ps.billing_cycle, ps.current_period_end
        FROM tenants t
        LEFT JOIN billing_plans bp ON bp.id = t.plan_id OR bp.code = t.plan_tier
        LEFT JOIN platform_subscriptions ps ON ps.tenant_id = t.id
        ORDER BY t.created_at DESC
        """
    )

    counts = {"total": 0, "active": 0, "trial": 0, "past_due": 0, "suspended": 0, "archived": 0}
    seen_ids: set[str] = set()
    mrr = 0.0
    expiring: list[dict[str, Any]] = []
    agg_facilities = 0
    agg_subcontractors = 0
    now = _now_utc()
    cutoff_30d = now + timedelta(days=30)

    for row in tenants:
        tid = str(row["id"])
        if tid in seen_ids:
            continue
        seen_ids.add(tid)
        status = str(row.get("subscription_status") or "active").lower()
        counts["total"] += 1
        if status in counts:
            counts[status] += 1
        if status in ("active", "past_due") and bool(row.get("is_active", True)):
            price = float(row.get("monthly_price_usd") or 0)
            cycle = str(row.get("billing_cycle") or "monthly").lower()
            if cycle == "annual" and float(row.get("annual_price_usd") or 0) > 0:
                mrr += float(row["annual_price_usd"]) / 12.0
            else:
                mrr += price
        pe = _parse_iso_dt(row.get("current_period_end"))
        if pe and status != "archived" and pe <= cutoff_30d:
            days_left = int((pe - now).total_seconds() // 86400)
            expiring.append(
                {
                    "slug": str(row["slug"]),
                    "org_name": str(row["org_name"]),
                    "plan_tier": str(row.get("plan_tier") or ""),
                    "subscription_status": status,
                    "current_period_end": pe.isoformat(),
                    "days_remaining": days_left,
                }
            )
        if status != "archived":
            metrics = _safe_tenant_metrics(tenant_manager, str(row["db_name"]))
            agg_facilities += metrics["facilities"]
            agg_subcontractors += metrics["subcontractors"]

    pending_ob = master_db.fetch_one(
        "SELECT COUNT(*) AS cnt FROM vendor_onboarding_requests WHERE status = 'pending_review'"
    )
    pending_pay = master_db.fetch_one(
        "SELECT COUNT(*) AS cnt FROM platform_payments WHERE status = 'pending'"
    )
    latest_bkp = master_db.fetch_one(
        "SELECT created_at FROM platform_backups WHERE status = 'completed' ORDER BY created_at DESC LIMIT 1"
    )
    verified_bkp = master_db.fetch_one(
        "SELECT COUNT(*) AS cnt FROM platform_backups WHERE status = 'completed' AND sha256 IS NOT NULL"
    )
    latest_bkp_iso = str(latest_bkp["created_at"]) if latest_bkp and latest_bkp.get("created_at") else None
    latest_bkp_dt = _parse_iso_dt(latest_bkp_iso)
    latest_bkp_age_hours = (
        round((now - latest_bkp_dt).total_seconds() / 3600.0, 1)
        if latest_bkp_dt
        else None
    )
    backup_stale = latest_bkp_age_hours is None or latest_bkp_age_hours > 24.0

    disk = shutil.disk_usage("/")
    ssl_info = _read_ssl_cert_info()

    return {
        "tenant_counts": counts,
        "mrr_usd": round(mrr, 2),
        "arr_usd": round(mrr * 12.0, 2),
        "pending_onboarding_count": int((pending_ob or {}).get("cnt") or 0),
        "pending_payments_count": int((pending_pay or {}).get("cnt") or 0),
        "expiring_subscriptions": sorted(expiring, key=lambda x: x["days_remaining"]),
        "aggregate_facilities": agg_facilities,
        "aggregate_subcontractors": agg_subcontractors,
        "health": {
            "api_status": "healthy",
            "db_latency_ms": db_latency_ms,
            "disk_total_gb": round(disk.total / (1024**3), 2),
            "disk_used_gb": round(disk.used / (1024**3), 2),
            "disk_free_gb": round(disk.free / (1024**3), 2),
            "disk_used_pct": round((disk.used / disk.total) * 100.0, 1) if disk.total else 0.0,
            "latest_backup_at": latest_bkp_iso,
            "latest_backup_age_hours": latest_bkp_age_hours,
            "backup_stale": backup_stale,
            "backup_verified_count": int((verified_bkp or {}).get("cnt") or 0),
            **ssl_info,
        },
    }


def get_platform_readiness(master_db: DBAdapter) -> dict[str, Any]:
    """Deep readiness probe checking master DB latency and required control-plane tables."""
    t0 = time.perf_counter()
    required_tables = (
        "tenants",
        "super_admins",
        "billing_plans",
        "platform_subscriptions",
        "platform_payments",
        "platform_audit_logs",
        "platform_backups",
        "platform_announcements",
        "platform_idempotency_keys",
        "fx_rates",
    )
    missing: list[str] = []
    try:
        master_db.fetch_one("SELECT 1 AS ok")
        if master_db.is_sqlalchemy:
            rows = master_db.fetch_all(
                "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
            )
            present = {str(r["tablename"]) for r in rows}
        else:
            rows = master_db.fetch_all(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
            present = {str(r["name"]) for r in rows}
        missing = [t for t in required_tables if t not in present]
        latency_ms = round((time.perf_counter() - t0) * 1000, 2)
        ready = len(missing) == 0
        return {
            "ready": ready,
            "db_latency_ms": latency_ms,
            "migration_version": SCHEMA_MIGRATION_VERSION,
            "missing_tables": missing,
        }
    except Exception as exc:
        return {
            "ready": False,
            "db_latency_ms": round((time.perf_counter() - t0) * 1000, 2),
            "migration_version": SCHEMA_MIGRATION_VERSION,
            "missing_tables": list(required_tables),
            "error": str(exc)[:200],
        }


# ---------------------------------------------------------------------------
# 9. Full Tenant Lifecycle & Controls
# ---------------------------------------------------------------------------


def _serialize_tenant_summary(
    row: Mapping[str, Any],
    *,
    db_sizes: Mapping[str, int],
    metrics: Mapping[str, Any],
) -> dict[str, Any]:
    flags = {**DEFAULT_FEATURE_FLAGS, **_parse_json_field(row.get("feature_flags"), {})}
    max_fac = int(row.get("max_facilities_override") or row.get("plan_max_facilities") or 500)
    max_sub = int(row.get("max_subcontractors_override") or row.get("plan_max_subcontractors") or 200)
    max_usr = int(row.get("max_users_override") or row.get("plan_max_users") or 100)
    max_sto = int(row.get("max_storage_mb_override") or row.get("plan_max_storage_mb") or 5120)
    return {
        "id": str(row["id"]),
        "slug": str(row["slug"]),
        "subdomain": str(row["subdomain"]),
        "db_name": str(row["db_name"]),
        "org_name": str(row["org_name"]),
        "logo_url": str(row.get("logo_url") or ""),
        "favicon_url": str(row.get("favicon_url") or ""),
        "brand_primary": str(row.get("brand_primary") or "#1B54B2"),
        "brand_secondary": str(row.get("brand_secondary") or "#1E8FBC"),
        "brand_accent": str(row.get("brand_accent") or "#B88B00"),
        "plan_tier": str(row.get("plan_tier") or "pro"),
        "billing_cycle": str(row.get("billing_cycle") or "monthly"),
        "subscription_status": str(row.get("subscription_status") or "active"),
        "is_active": bool(row.get("is_active")),
        "db_size_bytes": int(db_sizes.get(str(row["db_name"]), 0)),
        "facility_count": int(metrics.get("facilities") or 0),
        "subcontractor_count": int(metrics.get("subcontractors") or 0),
        "user_count": int(metrics.get("users") or 0),
        "max_facilities": max_fac,
        "max_subcontractors": max_sub,
        "max_users": max_usr,
        "max_storage_mb": max_sto,
        "max_facilities_override": row.get("max_facilities_override"),
        "max_subcontractors_override": row.get("max_subcontractors_override"),
        "max_users_override": row.get("max_users_override"),
        "max_storage_mb_override": row.get("max_storage_mb_override"),
        "current_period_end": str(row["current_period_end"]) if row.get("current_period_end") else None,
        "grace_period_ends_at": str(row["grace_period_ends_at"]) if row.get("grace_period_ends_at") else None,
        "last_activity_at": metrics.get("last_activity_at"),
        "feature_flags": flags,
        "archived_at": str(row["archived_at"]) if row.get("archived_at") else None,
        "archive_reason": str(row["archive_reason"]) if row.get("archive_reason") else None,
        "created_at": str(row["created_at"]) if row.get("created_at") else "",
        "updated_at": str(row["updated_at"]) if row.get("updated_at") else "",
    }


def list_platform_tenants(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    q: Optional[str] = None,
    status: Optional[str] = None,
    plan: Optional[str] = None,
    page: int = 1,
    page_size: int = 25,
) -> dict[str, Any]:
    rows = master_db.fetch_all(
        """
        SELECT t.*,
               bp.max_facilities AS plan_max_facilities,
               bp.max_subcontractors AS plan_max_subcontractors,
               bp.max_users AS plan_max_users,
               bp.max_storage_mb AS plan_max_storage_mb,
               ps.billing_cycle,
               ps.current_period_end,
               ps.grace_period_ends_at
        FROM tenants t
        LEFT JOIN billing_plans bp ON bp.id = t.plan_id OR bp.code = t.plan_tier
        LEFT JOIN platform_subscriptions ps ON ps.tenant_id = t.id
        ORDER BY t.created_at DESC
        """
    )
    # Deduplicate by tenant id
    dedup: list[dict[str, Any]] = []
    seen: set[str] = set()
    for r in rows:
        tid = str(r["id"])
        if tid in seen:
            continue
        seen.add(tid)
        dedup.append(r)

    clean_q = (q or "").strip().lower()
    clean_status = (status or "").strip().lower()
    clean_plan = (plan or "").strip().lower()

    filtered = []
    for r in dedup:
        if clean_status and clean_status != "all" and str(r.get("subscription_status") or "").lower() != clean_status:
            continue
        if clean_plan and clean_plan != "all" and str(r.get("plan_tier") or "").lower() != clean_plan:
            continue
        if clean_q:
            hay = f"{r.get('slug', '')} {r.get('org_name', '')} {r.get('subdomain', '')} {r.get('db_name', '')}".lower()
            if clean_q not in hay:
                continue
        filtered.append(r)

    total = len(filtered)
    safe_size = max(1, min(int(page_size), 100))
    safe_page = max(1, int(page))
    start = (safe_page - 1) * safe_size
    page_rows = filtered[start : start + safe_size]

    db_sizes = _pg_database_sizes(master_db)
    items = [
        _serialize_tenant_summary(
            r,
            db_sizes=db_sizes,
            metrics=_safe_tenant_metrics(tenant_manager, str(r["db_name"])),
        )
        for r in page_rows
    ]
    return {"tenants": items, "total": total, "page": safe_page, "page_size": safe_size}


def get_platform_tenant_detail(
    master_db: DBAdapter,
    tenant_manager: Any,
    slug: str,
) -> dict[str, Any]:
    clean_slug = slug.strip().lower()
    row = master_db.fetch_one(
        """
        SELECT t.*,
               bp.name AS plan_name,
               bp.monthly_price_usd,
               bp.max_facilities AS plan_max_facilities,
               bp.max_subcontractors AS plan_max_subcontractors,
               bp.max_users AS plan_max_users,
               bp.max_storage_mb AS plan_max_storage_mb,
               ps.id AS subscription_id,
               ps.billing_cycle,
               ps.current_period_start,
               ps.current_period_end,
               ps.grace_period_ends_at
        FROM tenants t
        LEFT JOIN billing_plans bp ON bp.id = t.plan_id OR bp.code = t.plan_tier
        LEFT JOIN platform_subscriptions ps ON ps.tenant_id = t.id
        WHERE lower(t.slug) = :slug
        ORDER BY ps.updated_at DESC
        LIMIT 1
        """,
        {"slug": clean_slug},
    )
    if not row:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")

    db_sizes = _pg_database_sizes(master_db)
    metrics = _safe_tenant_metrics(tenant_manager, str(row["db_name"]))
    summary = _serialize_tenant_summary(row, db_sizes=db_sizes, metrics=metrics)

    users = list_tenant_users(master_db, tenant_manager, clean_slug)
    payments_raw = master_db.fetch_all(
        """
        SELECT id, amount_usd, payment_method, payment_method_other, payment_ref, receipt_ref,
               status, notes, rejection_reason, verified_at, created_at
        FROM platform_payments
        WHERE tenant_id = :tid
        ORDER BY created_at DESC
        LIMIT 25
        """,
        {"tid": str(row["id"])},
    )
    payments = [
        {
            "id": str(p["id"]),
            "amount_usd": float(p["amount_usd"]),
            "payment_method": str(p["payment_method"]),
            "payment_method_other": p.get("payment_method_other"),
            "payment_ref": p.get("payment_ref"),
            "receipt_ref": p.get("receipt_ref"),
            "status": str(p["status"]),
            "notes": p.get("notes"),
            "rejection_reason": p.get("rejection_reason"),
            "verified_at": str(p["verified_at"]) if p.get("verified_at") else None,
            "created_at": str(p["created_at"]) if p.get("created_at") else "",
        }
        for p in payments_raw
    ]

    audits_raw = master_db.fetch_all(
        """
        SELECT id, actor_email, actor_role, action, target_tenant, before_state, after_state, reason, ip_address, created_at
        FROM platform_audit_logs
        WHERE lower(COALESCE(target_tenant, '')) = :slug
        ORDER BY created_at DESC
        LIMIT 25
        """,
        {"slug": clean_slug},
    )
    audits = [_serialize_audit_row(a) for a in audits_raw]

    return {
        "tenant": summary,
        "usage_metrics": {
            "facilities": metrics["facilities"],
            "subcontractors": metrics["subcontractors"],
            "clients": metrics["clients"],
            "deliveries": metrics["deliveries"],
            "dispatch_trips": metrics["dispatch_trips"],
            "users": metrics["users"],
            "db_size_bytes": int(db_sizes.get(str(row["db_name"]), 0)),
            "reachable": bool(metrics["reachable"]),
        },
        "subscription": {
            "id": str(row["subscription_id"]) if row.get("subscription_id") else None,
            "plan_tier": str(row.get("plan_tier") or "pro"),
            "plan_name": str(row.get("plan_name") or row.get("plan_tier") or "Pro"),
            "monthly_price_usd": float(row.get("monthly_price_usd") or 0),
            "billing_cycle": str(row.get("billing_cycle") or "monthly"),
            "status": str(row.get("subscription_status") or "active"),
            "current_period_start": str(row["current_period_start"]) if row.get("current_period_start") else None,
            "current_period_end": str(row["current_period_end"]) if row.get("current_period_end") else None,
            "grace_period_ends_at": str(row["grace_period_ends_at"]) if row.get("grace_period_ends_at") else None,
        },
        "users": users,
        "payments": payments,
        "recent_audit_logs": audits,
    }


def provision_platform_tenant(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    ip_address: Optional[str] = None,
    provisioner_fn: Callable[..., dict[str, Any]] = provision_tenant_db,
) -> dict[str, Any]:
    existing_rows = master_db.fetch_all("SELECT slug FROM tenants")
    existing_slugs = {str(r["slug"]).strip().lower() for r in existing_rows if r.get("slug")}

    try:
        clean_slug = validate_onboarding_slug(str(payload.get("slug") or ""), existing_slugs=existing_slugs)
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    dry_run = bool(payload.get("dry_run", False))
    trial_days = int(payload.get("trial_days") or 0)
    if trial_days < 0 or trial_days > 365:
        raise ServiceError(400, "trial_days must be between 0 and 365.")

    one_time_password = generate_strong_password(20)
    logo_url = validate_safe_url(str(payload.get("logo_url") or "") or None, "logo_url") or ""
    favicon_url = validate_safe_url(str(payload.get("favicon_url") or "") or None, "favicon_url") or logo_url

    try:
        cfg = build_provision_config(
            slug=clean_slug,
            org_name=str(payload.get("org_name") or ""),
            subdomain=payload.get("subdomain"),
            plan_code=str(payload.get("plan_code") or "pro"),
            billing_cycle=str(payload.get("billing_cycle") or "monthly"),
            billing_cycle_other=payload.get("billing_cycle_other"),
            logo_url=logo_url,
            favicon_url=favicon_url,
            brand_primary=str(payload.get("brand_primary") or "#0F766E"),
            brand_secondary=str(payload.get("brand_secondary") or "#0284C7"),
            brand_accent=str(payload.get("brand_accent") or "#D97706"),
            admin_email=payload.get("admin_email"),
            admin_full_name=str(payload.get("admin_full_name") or "Tenant Administrator"),
            admin_password=one_time_password,
        )
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    summary = provisioner_fn(cfg, dry_run=dry_run)

    # Apply trial period if requested on live provisioning
    if not dry_run and trial_days > 0:
        end_dt = _now_utc() + timedelta(days=trial_days)
        grace_dt = end_dt + timedelta(days=7)
        t_row = master_db.fetch_one("SELECT id FROM tenants WHERE slug = :slug", {"slug": clean_slug})
        if t_row:
            master_db.execute(
                "UPDATE tenants SET subscription_status = 'trial', updated_at = :now WHERE id = :tid",
                {"now": _now_iso(), "tid": str(t_row["id"])},
            )
            master_db.execute(
                """
                UPDATE platform_subscriptions
                SET status = 'trial', current_period_end = :pe, grace_period_ends_at = :ge, updated_at = :now
                WHERE tenant_id = :tid
                """,
                {"pe": end_dt.isoformat(), "ge": grace_dt.isoformat(), "now": _now_iso(), "tid": str(t_row["id"])},
            )

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant.provision_dry_run" if dry_run else "tenant.provisioned",
        target_tenant=clean_slug,
        after_state={
            "slug": cfg.slug,
            "subdomain": cfg.subdomain,
            "db_name": cfg.db_name,
            "org_name": cfg.org_name,
            "plan_code": cfg.plan_code,
            "billing_cycle": cfg.billing_cycle,
            "admin_email": cfg.admin_email,
            "trial_days": trial_days,
            "dry_run": dry_run,
        },
        reason=str(payload.get("reason") or ("Dry-run provisioning preview" if dry_run else "Provisioned isolated tenant workspace")),
        ip_address=ip_address,
    )
    master_db.commit()
    tenant_manager.invalidate_tenant({"slug": cfg.slug, "subdomain": cfg.subdomain})

    return {
        "slug": cfg.slug,
        "subdomain": cfg.subdomain,
        "db_name": cfg.db_name,
        "org_name": cfg.org_name,
        "plan_code": cfg.plan_code,
        "billing_cycle": cfg.billing_cycle,
        "admin_email": cfg.admin_email,
        "dry_run": dry_run,
        "db_created": bool(summary.get("db_created", False)),
        "lta_rates_seeded": int(summary.get("lta_rates_seeded", 0)),
        "initial_admin_password": None if dry_run else one_time_password,
    }


def update_platform_tenant(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    payload: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_slug = slug.strip().lower()
    existing = master_db.fetch_one(
        """
        SELECT t.*, ps.billing_cycle, ps.current_period_end, ps.grace_period_ends_at
        FROM tenants t
        LEFT JOIN platform_subscriptions ps ON ps.tenant_id = t.id
        WHERE lower(t.slug) = :slug
        ORDER BY ps.updated_at DESC
        LIMIT 1
        """,
        {"slug": clean_slug},
    )
    if not existing:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")

    before = {
        "org_name": existing["org_name"],
        "plan_tier": existing["plan_tier"],
        "brand_primary": existing["brand_primary"],
        "brand_secondary": existing["brand_secondary"],
        "brand_accent": existing["brand_accent"],
        "max_facilities_override": existing.get("max_facilities_override"),
        "max_subcontractors_override": existing.get("max_subcontractors_override"),
        "max_users_override": existing.get("max_users_override"),
        "max_storage_mb_override": existing.get("max_storage_mb_override"),
        "feature_flags": _parse_json_field(existing.get("feature_flags"), DEFAULT_FEATURE_FLAGS),
        "billing_cycle": existing.get("billing_cycle"),
        "current_period_end": str(existing["current_period_end"]) if existing.get("current_period_end") else None,
    }

    org_name = str(payload.get("org_name")).strip() if payload.get("org_name") is not None else str(existing["org_name"])
    if not org_name:
        raise ServiceError(400, "org_name cannot be empty.")

    try:
        bp = validate_hex_color(str(payload["brand_primary"]), "brand_primary") if payload.get("brand_primary") is not None else str(existing["brand_primary"])
        bs = validate_hex_color(str(payload["brand_secondary"]), "brand_secondary") if payload.get("brand_secondary") is not None else str(existing["brand_secondary"])
        ba = validate_hex_color(str(payload["brand_accent"]), "brand_accent") if payload.get("brand_accent") is not None else str(existing["brand_accent"])
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    logo_url = (
        validate_safe_url(str(payload["logo_url"]), "logo_url") or ""
        if payload.get("logo_url") is not None
        else str(existing.get("logo_url") or "")
    )
    favicon_url = (
        validate_safe_url(str(payload["favicon_url"]), "favicon_url") or ""
        if payload.get("favicon_url") is not None
        else str(existing.get("favicon_url") or "")
    )

    plan_tier = str(existing["plan_tier"])
    plan_id = existing.get("plan_id")
    if payload.get("plan_tier") is not None:
        clean_plan = str(payload["plan_tier"]).strip().lower()
        plan_row = master_db.fetch_one("SELECT id, code FROM billing_plans WHERE code = :code", {"code": clean_plan})
        if not plan_row:
            raise ServiceError(400, f"Unknown billing plan '{clean_plan}'.")
        plan_tier = str(plan_row["code"])
        plan_id = plan_row["id"]

    current_flags = {**DEFAULT_FEATURE_FLAGS, **_parse_json_field(existing.get("feature_flags"), {})}
    if isinstance(payload.get("feature_flags"), Mapping):
        for k, v in payload["feature_flags"].items():
            if k not in VALID_FEATURE_FLAGS:
                raise ServiceError(400, f"Unsupported feature flag '{k}'.")
            current_flags[k] = bool(v)

    def _opt_pos_int(field: str, fallback: Any) -> Optional[int]:
        if field not in payload:
            return fallback
        val = payload[field]
        if val is None or val == "":
            return None
        iv = int(val)
        if iv <= 0:
            raise ServiceError(400, f"{field} must be a positive integer.")
        return iv

    max_fac = _opt_pos_int("max_facilities_override", existing.get("max_facilities_override"))
    max_sub = _opt_pos_int("max_subcontractors_override", existing.get("max_subcontractors_override"))
    max_usr = _opt_pos_int("max_users_override", existing.get("max_users_override"))
    max_sto = _opt_pos_int("max_storage_mb_override", existing.get("max_storage_mb_override"))

    now = _now_iso()
    master_db.execute(
        """
        UPDATE tenants
        SET org_name = :org,
            logo_url = :logo,
            favicon_url = :fav,
            brand_primary = :bp,
            brand_secondary = :bs,
            brand_accent = :ba,
            plan_id = :pid,
            plan_tier = :ptier,
            max_facilities_override = :mfac,
            max_subcontractors_override = :msub,
            max_users_override = :musr,
            max_storage_mb_override = :msto,
            feature_flags = :flags,
            updated_at = :now
        WHERE id = :tid
        """,
        {
            "org": org_name,
            "logo": logo_url,
            "fav": favicon_url,
            "bp": bp,
            "bs": bs,
            "ba": ba,
            "pid": plan_id,
            "ptier": plan_tier,
            "mfac": max_fac,
            "msub": max_sub,
            "musr": max_usr,
            "msto": max_sto,
            "flags": json.dumps(current_flags),
            "now": now,
            "tid": str(existing["id"]),
        },
    )

    billing_cycle = str(existing.get("billing_cycle") or "monthly")
    if payload.get("billing_cycle") is not None:
        bc = str(payload["billing_cycle"]).strip().lower()
        if bc not in ("monthly", "quarterly", "annual", "other"):
            raise ServiceError(400, "Invalid billing_cycle.")
        billing_cycle = bc

    pe_val = existing.get("current_period_end")
    if payload.get("current_period_end") is not None:
        parsed_pe = _parse_iso_dt(payload["current_period_end"])
        if not parsed_pe:
            raise ServiceError(400, "Invalid current_period_end ISO timestamp.")
        pe_val = parsed_pe.isoformat()

    ge_val = existing.get("grace_period_ends_at")
    if payload.get("grace_period_ends_at") is not None:
        parsed_ge = _parse_iso_dt(payload["grace_period_ends_at"])
        if not parsed_ge:
            raise ServiceError(400, "Invalid grace_period_ends_at ISO timestamp.")
        ge_val = parsed_ge.isoformat()

    sub_exists = master_db.fetch_one(
        "SELECT id FROM platform_subscriptions WHERE tenant_id = :tid LIMIT 1",
        {"tid": str(existing["id"])},
    )
    if sub_exists:
        master_db.execute(
            """
            UPDATE platform_subscriptions
            SET plan_id = COALESCE(:pid, plan_id),
                billing_cycle = :bc,
                current_period_end = :pe,
                grace_period_ends_at = :ge,
                updated_at = :now
            WHERE tenant_id = :tid
            """,
            {"pid": plan_id, "bc": billing_cycle, "pe": pe_val, "ge": ge_val, "now": now, "tid": str(existing["id"])},
        )
    elif plan_id is not None:
        master_db.execute(
            """
            INSERT INTO platform_subscriptions (id, tenant_id, plan_id, status, billing_cycle, current_period_start, current_period_end, grace_period_ends_at, created_at, updated_at)
            VALUES (:id, :tid, :pid, :st, :bc, :now, :pe, :ge, :now, :now)
            """,
            {
                "id": str(uuid.uuid4()),
                "tid": str(existing["id"]),
                "pid": plan_id,
                "st": str(existing["subscription_status"]),
                "bc": billing_cycle,
                "now": now,
                "pe": pe_val,
                "ge": ge_val,
            },
        )

    after = {
        "org_name": org_name,
        "plan_tier": plan_tier,
        "brand_primary": bp,
        "brand_secondary": bs,
        "brand_accent": ba,
        "max_facilities_override": max_fac,
        "max_subcontractors_override": max_sub,
        "max_users_override": max_usr,
        "max_storage_mb_override": max_sto,
        "feature_flags": current_flags,
        "billing_cycle": billing_cycle,
        "current_period_end": str(pe_val) if pe_val else None,
    }

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant.updated",
        target_tenant=clean_slug,
        before_state=before,
        after_state=after,
        reason=str(payload.get("reason") or "Updated tenant settings"),
        ip_address=ip_address,
    )
    master_db.commit()
    tenant_manager.invalidate_tenant(dict(existing))
    return get_platform_tenant_detail(master_db, tenant_manager, clean_slug)


def update_tenant_subscription_status(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    next_status: str,
    reason: str,
    grace_until: Optional[str] = None,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_slug = slug.strip().lower()
    st = (next_status or "").strip().lower()
    if st not in ("trial", "active", "past_due", "suspended"):
        raise ServiceError(400, "status must be one of ['active', 'past_due', 'suspended', 'trial'].")
    clean_reason = (reason or "").strip()
    if not clean_reason:
        raise ServiceError(400, "A non-empty reason is required for subscription status changes.")

    tenant = master_db.fetch_one(
        "SELECT id, slug, subdomain, custom_domain, db_name, org_name, plan_tier, subscription_status, is_active FROM tenants WHERE lower(slug) = :slug",
        {"slug": clean_slug},
    )
    if not tenant:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")

    grace_iso: Optional[str] = None
    if grace_until:
        parsed_grace = _parse_iso_dt(grace_until)
        if not parsed_grace:
            raise ServiceError(400, "grace_until must be a valid ISO-8601 date/timestamp.")
        grace_iso = parsed_grace.isoformat()

    now = _now_iso()
    before_state = {
        "subscription_status": str(tenant["subscription_status"]),
        "is_active": bool(tenant["is_active"]),
    }

    master_db.execute(
        "UPDATE tenants SET subscription_status = :st, updated_at = :now WHERE id = :tid",
        {"st": st, "now": now, "tid": str(tenant["id"])},
    )
    if grace_iso:
        master_db.execute(
            "UPDATE platform_subscriptions SET status = :st, grace_period_ends_at = :grace, updated_at = :now WHERE tenant_id = :tid",
            {"st": st, "grace": grace_iso, "now": now, "tid": str(tenant["id"])},
        )
    else:
        master_db.execute(
            "UPDATE platform_subscriptions SET status = :st, updated_at = :now WHERE tenant_id = :tid",
            {"st": st, "now": now, "tid": str(tenant["id"])},
        )

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="billing_gate.status_changed",
        target_tenant=clean_slug,
        before_state=before_state,
        after_state={"subscription_status": st, "grace_until": grace_iso},
        reason=clean_reason,
        ip_address=ip_address,
    )
    master_db.commit()
    tenant_manager.invalidate_tenant(dict(tenant))

    updated = master_db.fetch_one(
        "SELECT id, slug, subdomain, db_name, org_name, plan_tier, subscription_status, is_active, updated_at FROM tenants WHERE id = :tid",
        {"tid": str(tenant["id"])},
    )
    return {
        "id": str(updated["id"]),
        "slug": str(updated["slug"]),
        "subdomain": str(updated["subdomain"]),
        "db_name": str(updated["db_name"]),
        "org_name": str(updated["org_name"]),
        "plan_tier": str(updated["plan_tier"]),
        "subscription_status": str(updated["subscription_status"]),
        "is_active": bool(updated["is_active"]),
        "updated_at": str(updated["updated_at"]) if updated.get("updated_at") else now,
    }


def archive_platform_tenant(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    confirm_slug: str,
    reason: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_slug = slug.strip().lower()
    if confirm_slug.strip().lower() != clean_slug:
        raise ServiceError(400, f"Confirmation mismatch: type '{clean_slug}' exactly to archive.")
    clean_reason = (reason or "").strip()
    if len(clean_reason) < 4:
        raise ServiceError(400, "A clear archival reason (at least 4 characters) is required.")

    tenant = master_db.fetch_one(
        "SELECT id, slug, subdomain, custom_domain, subscription_status, is_active FROM tenants WHERE lower(slug) = :slug",
        {"slug": clean_slug},
    )
    if not tenant:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")

    now = _now_iso()
    before_state = {
        "subscription_status": str(tenant["subscription_status"]),
        "is_active": bool(tenant["is_active"]),
    }
    master_db.execute(
        """
        UPDATE tenants
        SET subscription_status = 'archived', is_active = FALSE, archived_at = :now, archive_reason = :reason, updated_at = :now
        WHERE id = :tid
        """,
        {"now": now, "reason": clean_reason, "tid": str(tenant["id"])},
    )
    master_db.execute(
        "UPDATE platform_subscriptions SET status = 'archived', updated_at = :now WHERE tenant_id = :tid",
        {"now": now, "tid": str(tenant["id"])},
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant.archived",
        target_tenant=clean_slug,
        before_state=before_state,
        after_state={"subscription_status": "archived", "is_active": False, "archived_at": now},
        reason=clean_reason,
        ip_address=ip_address,
    )
    master_db.commit()
    tenant_manager.invalidate_tenant(dict(tenant))
    return {"slug": clean_slug, "subscription_status": "archived", "is_active": False, "archived_at": now}


# ---------------------------------------------------------------------------
# 10. Tenant User Support Actions (Zero Password Hash Exposure)
# ---------------------------------------------------------------------------


def _open_tenant_for_support(master_db: DBAdapter, tenant_manager: Any, slug: str) -> tuple[dict[str, Any], DBAdapter, bool]:
    clean_slug = slug.strip().lower()
    tenant = master_db.fetch_one(
        "SELECT id, slug, subdomain, db_name, org_name FROM tenants WHERE lower(slug) = :slug",
        {"slug": clean_slug},
    )
    if not tenant:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")
    tdb = tenant_manager.get_tenant_db(str(tenant["db_name"]))
    should_close = getattr(tenant_manager, "_custom_tenant_factory", None) is None
    return dict(tenant), tdb, should_close


def list_tenant_users(master_db: DBAdapter, tenant_manager: Any, slug: str) -> list[dict[str, Any]]:
    tenant, tdb, should_close = _open_tenant_for_support(master_db, tenant_manager, slug)
    try:
        rows = tdb.fetch_all(
            """
            SELECT id, email, full_name, role, org_name, is_active, created_at
            FROM users
            ORDER BY created_at DESC
            """
        )
        return [
            {
                "id": str(r["id"]),
                "email": str(r["email"]),
                "full_name": str(r.get("full_name") or ""),
                "role": str(r.get("role") or ""),
                "org_name": str(r.get("org_name") or tenant["org_name"]),
                "is_active": bool(r.get("is_active")),
                "created_at": str(r["created_at"]) if r.get("created_at") else "",
            }
            for r in rows
        ]
    except Exception:
        return []
    finally:
        if should_close:
            tdb.close()


def _bump_tenant_user_session_version(tdb: DBAdapter, tenant_id: str, user_id: str) -> int:
    try:
        prof = tdb.fetch_one(
            "SELECT session_version FROM user_profiles WHERE user_id = :uid AND tenant_id = :tid",
            {"uid": user_id, "tid": tenant_id},
        )
        if prof:
            next_sv = int(prof.get("session_version") or 1) + 1
            tdb.execute(
                "UPDATE user_profiles SET session_version = :sv, updated_at = :now WHERE user_id = :uid AND tenant_id = :tid",
                {"sv": next_sv, "now": _now_iso(), "uid": user_id, "tid": tenant_id},
            )
            return next_sv
        # Insert profile row with session_version=2 so any sv=1 token is revoked immediately
        tdb.execute(
            """
            INSERT INTO user_profiles (id, tenant_id, user_id, display_name, session_version, updated_at)
            VALUES (:id, :tid, :uid, 'Support Revoked', 2, :now)
            """,
            {"id": str(uuid.uuid4()), "tid": tenant_id, "uid": user_id, "now": _now_iso()},
        )
        return 2
    except Exception:
        return 2


def reset_tenant_user_password(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    user_id: str,
    reason: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_reason = (reason or "").strip()
    if not clean_reason:
        raise ServiceError(400, "A support reason is required to reset a tenant user password.")
    tenant, tdb, should_close = _open_tenant_for_support(master_db, tenant_manager, slug)
    try:
        user = tdb.fetch_one(
            "SELECT id, email, full_name, role, is_active FROM users WHERE id = :uid",
            {"uid": user_id},
        )
        if not user:
            raise ServiceError(404, "Tenant user not found.")
        temp_password = generate_strong_password(18)
        pw_hash = hash_password_scrypt(temp_password)
        tdb.execute(
            "UPDATE users SET password_hash = :pw WHERE id = :uid",
            {"pw": pw_hash, "uid": user_id},
        )
        next_sv = _bump_tenant_user_session_version(tdb, str(tenant["id"]), user_id)
        tdb.commit()
    finally:
        if should_close:
            tdb.close()

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant_user.password_reset",
        target_tenant=str(tenant["slug"]),
        after_state={"user_id": user_id, "email": str(user["email"]), "session_version": next_sv},
        reason=clean_reason,
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "user_id": user_id,
        "email": str(user["email"]),
        "temporary_password": temp_password,
        "session_version": next_sv,
    }


def update_tenant_user_status(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    user_id: str,
    is_active: bool,
    reason: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_reason = (reason or "").strip()
    if not clean_reason:
        raise ServiceError(400, "A reason is required to lock or unlock a tenant user.")
    tenant, tdb, should_close = _open_tenant_for_support(master_db, tenant_manager, slug)
    try:
        user = tdb.fetch_one(
            "SELECT id, email, full_name, role, org_name, is_active, created_at FROM users WHERE id = :uid",
            {"uid": user_id},
        )
        if not user:
            raise ServiceError(404, "Tenant user not found.")
        before_active = bool(user["is_active"])
        tdb.execute(
            "UPDATE users SET is_active = :active WHERE id = :uid",
            {"active": bool(is_active), "uid": user_id},
        )
        if not is_active:
            _bump_tenant_user_session_version(tdb, str(tenant["id"]), user_id)
        tdb.commit()
    finally:
        if should_close:
            tdb.close()

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant_user.status_changed",
        target_tenant=str(tenant["slug"]),
        before_state={"user_id": user_id, "email": str(user["email"]), "is_active": before_active},
        after_state={"user_id": user_id, "email": str(user["email"]), "is_active": bool(is_active)},
        reason=clean_reason,
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "id": str(user["id"]),
        "email": str(user["email"]),
        "full_name": str(user.get("full_name") or ""),
        "role": str(user.get("role") or ""),
        "org_name": str(user.get("org_name") or tenant["org_name"]),
        "is_active": bool(is_active),
        "created_at": str(user["created_at"]) if user.get("created_at") else "",
    }


def revoke_tenant_user_sessions(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    user_id: str,
    reason: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_reason = (reason or "").strip() or "Support session revocation"
    tenant, tdb, should_close = _open_tenant_for_support(master_db, tenant_manager, slug)
    try:
        user = tdb.fetch_one("SELECT id, email FROM users WHERE id = :uid", {"uid": user_id})
        if not user:
            raise ServiceError(404, "Tenant user not found.")
        next_sv = _bump_tenant_user_session_version(tdb, str(tenant["id"]), user_id)
        tdb.commit()
    finally:
        if should_close:
            tdb.close()

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant_user.sessions_revoked",
        target_tenant=str(tenant["slug"]),
        after_state={"user_id": user_id, "email": str(user["email"]), "session_version": next_sv},
        reason=clean_reason,
        ip_address=ip_address,
    )
    master_db.commit()
    return {"user_id": user_id, "revoked": True, "session_version": next_sv}


# ---------------------------------------------------------------------------
# 11. Live Server-Side Domain Verification (Registered Subdomain Only)
# ---------------------------------------------------------------------------


def verify_tenant_domain(master_db: DBAdapter, slug: str) -> dict[str, Any]:
    clean_slug = slug.strip().lower()
    tenant = master_db.fetch_one(
        "SELECT slug, subdomain FROM tenants WHERE lower(slug) = :slug",
        {"slug": clean_slug},
    )
    if not tenant:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")

    host = str(tenant["subdomain"]).strip().lower()
    dns_ok = False
    resolved_ips: list[str] = []
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
        resolved_ips = sorted({info[4][0] for info in infos})
        dns_ok = len(resolved_ips) > 0
    except Exception:
        dns_ok = False

    https_ok = False
    https_status: Optional[int] = None
    tenant_info_ok = False
    tenant_info_org: Optional[str] = None
    og_title: Optional[str] = None
    og_image: Optional[str] = None

    if dns_ok:
        try:
            req_info = urllib.request.Request(
                f"https://{host}/api/public/tenant-info",
                headers={"Accept": "application/json", "User-Agent": "WTS-DomainVerifier/1.0"},
            )
            with urllib.request.urlopen(req_info, timeout=4) as resp:
                https_status = resp.status
                https_ok = 200 <= resp.status < 400
                body = json.loads(resp.read(32768).decode("utf-8", errors="ignore"))
                tenant_info_ok = bool(body.get("org_name") or body.get("slug"))
                tenant_info_org = body.get("org_name")
        except Exception:
            pass

        try:
            req_og = urllib.request.Request(
                f"https://{host}/",
                headers={"User-Agent": "WhatsApp/2.23.20.0"},
            )
            with urllib.request.urlopen(req_og, timeout=4) as resp:
                html = resp.read(65536).decode("utf-8", errors="ignore")
                if not https_ok:
                    https_status = resp.status
                    https_ok = 200 <= resp.status < 400
                m_title = re.search(r'property=["\']og:title["\']\s+content=["\']([^"\']+)["\']', html, re.I)
                m_image = re.search(r'property=["\']og:image["\']\s+content=["\']([^"\']+)["\']', html, re.I)
                og_title = m_title.group(1) if m_title else None
                og_image = m_image.group(1) if m_image else None
        except Exception:
            pass

    return {
        "slug": clean_slug,
        "subdomain": host,
        "dns_resolved": dns_ok,
        "resolved_ips": resolved_ips,
        "https_reachable": https_ok,
        "https_status": https_status,
        "tenant_info_ok": tenant_info_ok,
        "tenant_info_org": tenant_info_org,
        "og_title": og_title,
        "og_image": og_image,
        "checked_at": _now_iso(),
    }


# ---------------------------------------------------------------------------
# 12. Billing, Payments Review, Plans Catalog & CSV Export
# ---------------------------------------------------------------------------


def list_platform_payments(
    master_db: DBAdapter,
    *,
    status: Optional[str] = None,
    payment_method: Optional[str] = None,
    tenant_slug: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    page: int = 1,
    page_size: int = 50,
) -> dict[str, Any]:
    rows = master_db.fetch_all(
        """
        SELECT p.*, t.slug AS tenant_slug, t.org_name AS tenant_org_name, t.plan_tier,
               sa.email AS verified_by_email
        FROM platform_payments p
        JOIN tenants t ON t.id = p.tenant_id
        LEFT JOIN super_admins sa ON sa.id = p.verified_by
        ORDER BY p.created_at DESC
        """
    )
    clean_status = (status or "").strip().lower()
    clean_method = (payment_method or "").strip().lower()
    clean_slug = (tenant_slug or "").strip().lower()
    dt_from = _parse_iso_dt(date_from)
    dt_to = _parse_iso_dt(date_to)

    filtered = []
    for r in rows:
        if clean_status and clean_status != "all" and str(r.get("status") or "").lower() != clean_status:
            continue
        if clean_method and clean_method != "all" and str(r.get("payment_method") or "").lower() != clean_method:
            continue
        if clean_slug and clean_slug not in str(r.get("tenant_slug") or "").lower():
            continue
        created_dt = _parse_iso_dt(r.get("created_at"))
        if dt_from and created_dt and created_dt < dt_from:
            continue
        if dt_to and created_dt and created_dt > dt_to:
            continue
        filtered.append(
            {
                "id": str(r["id"]),
                "tenant_id": str(r["tenant_id"]),
                "tenant_slug": str(r["tenant_slug"]),
                "tenant_org_name": str(r["tenant_org_name"]),
                "plan_tier": str(r.get("plan_tier") or ""),
                "amount_usd": float(r["amount_usd"]),
                "currency": str(r.get("currency") or "USD"),
                "amount_original": float(r["amount_original"]) if r.get("amount_original") is not None else float(r["amount_usd"]),
                "fx_regime": str(r.get("fx_regime") or "STANDARD"),
                "fx_rate_to_usd": float(r["fx_rate_to_usd"]) if r.get("fx_rate_to_usd") is not None else 1.0,
                "amount_usd_equivalent": float(r["amount_usd_equivalent"]) if r.get("amount_usd_equivalent") is not None else float(r["amount_usd"]),
                "payment_method": str(r["payment_method"]),
                "payment_method_other": r.get("payment_method_other"),
                "wallet_provider": r.get("wallet_provider"),
                "sender_name": r.get("sender_name"),
                "sender_phone_or_wallet_id": r.get("sender_phone_or_wallet_id"),
                "transfer_ref": r.get("transfer_ref") or r.get("payment_ref"),
                "exchange_office": r.get("exchange_office"),
                "payment_ref": r.get("payment_ref") or r.get("transfer_ref"),
                "receipt_url": r.get("receipt_url"),
                "receipt_attachment_ref": r.get("receipt_attachment_ref"),
                "receipt_ref": r.get("receipt_ref"),
                "billing_cycle": r.get("billing_cycle"),
                "status": str(r["status"]),
                "notes": r.get("notes"),
                "rejection_reason": r.get("rejection_reason"),
                "verified_by_email": r.get("verified_by_email"),
                "verified_at": str(r["verified_at"]) if r.get("verified_at") else None,
                "created_at": str(r["created_at"]) if r.get("created_at") else "",
            }
        )

    total = len(filtered)
    safe_size = max(1, min(int(page_size), 200))
    safe_page = max(1, int(page))
    start = (safe_page - 1) * safe_size
    return {
        "payments": filtered[start : start + safe_size],
        "total": total,
        "page": safe_page,
        "page_size": safe_size,
    }


def review_platform_payment(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    payment_id: str,
    decision: str,
    note: Optional[str] = None,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_dec = (decision or "").strip().lower()
    if clean_dec not in ("approve", "reject"):
        raise ServiceError(400, "decision must be 'approve' or 'reject'.")

    for_update = " FOR UPDATE OF p" if master_db.is_sqlalchemy else ""
    pay = master_db.fetch_one(
        f"""
        SELECT p.*, t.slug AS tenant_slug, t.subdomain, t.custom_domain, t.subscription_status AS tenant_status, t.plan_id
        FROM platform_payments p
        JOIN tenants t ON t.id = p.tenant_id
        WHERE p.id = :pid{for_update}
        """,
        {"pid": payment_id},
    )
    if not pay:
        raise ServiceError(404, "Platform payment record not found.")
    if str(pay["status"]).lower() != "pending":
        raise ServiceError(409, f"Payment is already '{pay['status']}' and cannot be reviewed again.")

    now_dt = _now_utc()
    now_iso = now_dt.isoformat()
    clean_note = (note or "").strip() or None
    tenant_id = str(pay["tenant_id"])
    tenant_slug = str(pay["tenant_slug"])

    sub = master_db.fetch_one(
        "SELECT id, status, billing_cycle, current_period_end, grace_period_ends_at FROM platform_subscriptions WHERE tenant_id = :tid ORDER BY updated_at DESC LIMIT 1",
        {"tid": tenant_id},
    )

    before_state = {
        "payment_status": str(pay["status"]),
        "tenant_status": str(pay["tenant_status"]),
        "current_period_end": str(sub["current_period_end"]) if sub and sub.get("current_period_end") else None,
    }

    try:
        if clean_dec == "reject":
            if not clean_note:
                raise ServiceError(400, "A rejection note is required when rejecting a payment.")
            res_upd = master_db.execute(
                """
                UPDATE platform_payments
                SET status = 'rejected', rejection_reason = :note, notes = COALESCE(:note, notes),
                    verified_by = :uid, verified_at = :now
                WHERE id = :pid AND status = 'pending'
                """,
                {"note": clean_note, "uid": str(actor.get("sub")), "now": now_iso, "pid": payment_id},
            )
            if getattr(res_upd, "rowcount", 1) == 0:
                master_db.rollback()
                raise ServiceError(409, "Payment was already reviewed by another concurrent request.")
            write_platform_audit_log(
                master_db,
                actor=actor,
                action="payment.rejected",
                target_tenant=tenant_slug,
                before_state=before_state,
                after_state={"payment_status": "rejected", "rejection_reason": clean_note},
                reason=clean_note,
                ip_address=ip_address,
            )
            master_db.commit()
            return {
                "payment_id": payment_id,
                "status": "rejected",
                "receipt_ref": None,
                "tenant_slug": tenant_slug,
                "tenant_status": str(pay["tenant_status"]),
                "current_period_end": before_state["current_period_end"],
            }

        # Atomic approval: mark verified conditionally WHERE status = 'pending', generate receipt_ref, extend period, unlock
        receipt_ref = f"RCP-{now_dt.strftime('%Y%m%d')}-{secrets.token_hex(3).upper()}"
        cycle = str(pay.get("billing_cycle") or (sub.get("billing_cycle") if sub else None) or "monthly").lower()
        extend_days = 365 if cycle == "annual" else (90 if cycle == "quarterly" else 30)
        existing_end = _parse_iso_dt(sub.get("current_period_end") if sub else None)
        base_dt = existing_end if (existing_end and existing_end > now_dt) else now_dt
        new_period_end = base_dt + timedelta(days=extend_days)
        new_grace_end = new_period_end + timedelta(days=7)

        old_tenant_status = str(pay["tenant_status"]).lower()
        new_tenant_status = "active" if old_tenant_status in ("past_due", "suspended", "trial", "active") else old_tenant_status

        res_upd = master_db.execute(
            """
            UPDATE platform_payments
            SET status = 'verified', receipt_ref = :rcp, notes = COALESCE(:note, notes),
                verified_by = :uid, verified_at = :now
            WHERE id = :pid AND status = 'pending'
            """,
            {"rcp": receipt_ref, "note": clean_note, "uid": str(actor.get("sub")), "now": now_iso, "pid": payment_id},
        )
        if getattr(res_upd, "rowcount", 1) == 0:
            master_db.rollback()
            raise ServiceError(409, "Payment was already reviewed by another concurrent request.")

        if sub:
            master_db.execute(
                """
                UPDATE platform_subscriptions
                SET status = :st, current_period_end = :pe, grace_period_ends_at = :ge, updated_at = :now
                WHERE id = :sid
                """,
                {"st": new_tenant_status, "pe": new_period_end.isoformat(), "ge": new_grace_end.isoformat(), "now": now_iso, "sid": str(sub["id"])},
            )
        else:
            plan_id = pay.get("plan_id") or 1
            master_db.execute(
                """
                INSERT INTO platform_subscriptions (id, tenant_id, plan_id, status, billing_cycle, current_period_start, current_period_end, grace_period_ends_at, created_at, updated_at)
                VALUES (:id, :tid, :pid, :st, :bc, :now, :pe, :ge, :now, :now)
                """,
                {
                    "id": str(uuid.uuid4()),
                    "tid": tenant_id,
                    "pid": plan_id,
                    "st": new_tenant_status,
                    "bc": cycle,
                    "now": now_iso,
                    "pe": new_period_end.isoformat(),
                    "ge": new_grace_end.isoformat(),
                },
            )

        master_db.execute(
            "UPDATE tenants SET subscription_status = :st, updated_at = :now WHERE id = :tid",
            {"st": new_tenant_status, "now": now_iso, "tid": tenant_id},
        )

        write_platform_audit_log(
            master_db,
            actor=actor,
            action="payment.approved",
            target_tenant=tenant_slug,
            before_state=before_state,
            after_state={
                "payment_status": "verified",
                "receipt_ref": receipt_ref,
                "tenant_status": new_tenant_status,
                "current_period_end": new_period_end.isoformat(),
                "extended_days": extend_days,
            },
            reason=clean_note or f"Approved payment {payment_id} ({receipt_ref})",
            ip_address=ip_address,
        )
        master_db.commit()
    except ServiceError:
        try:
            master_db.rollback()
        except Exception:
            pass
        raise
    except Exception:
        try:
            master_db.rollback()
        except Exception:
            pass
        raise
    tenant_manager.invalidate_tenant(
        {"slug": tenant_slug, "subdomain": pay.get("subdomain"), "custom_domain": pay.get("custom_domain")}
    )

    return {
        "payment_id": payment_id,
        "status": "verified",
        "receipt_ref": receipt_ref,
        "tenant_slug": tenant_slug,
        "tenant_status": new_tenant_status,
        "current_period_end": new_period_end.isoformat(),
    }


def export_platform_payments_csv(
    master_db: DBAdapter,
    *,
    status: Optional[str] = None,
    payment_method: Optional[str] = None,
    tenant_slug: Optional[str] = None,
) -> str:
    data = list_platform_payments(
        master_db,
        status=status,
        payment_method=payment_method,
        tenant_slug=tenant_slug,
        page=1,
        page_size=200,
    )
    headers = [
        "Payment ID",
        "Created At",
        "Tenant Slug",
        "Organization",
        "Amount USD",
        "Method",
        "Reference",
        "Receipt Ref",
        "Status",
        "Verified By",
        "Notes",
    ]
    rows = [
        [
            p["id"],
            p["created_at"],
            p["tenant_slug"],
            p["tenant_org_name"],
            f"{p['amount_usd']:.2f}",
            p["payment_method_other"] if p["payment_method"] == "other" else p["payment_method"],
            p["payment_ref"] or "",
            p["receipt_ref"] or "",
            p["status"],
            p["verified_by_email"] or "",
            p["notes"] or p["rejection_reason"] or "",
        ]
        for p in data["payments"]
    ]
    return render_safe_csv(headers, rows)


def list_billing_plans(master_db: DBAdapter) -> list[dict[str, Any]]:
    rows = master_db.fetch_all(
        """
        SELECT id, code, name, monthly_price_usd, annual_price_usd,
               max_facilities, max_subcontractors, max_users, max_storage_mb,
               features_json, is_active
        FROM billing_plans
        ORDER BY id ASC
        """
    )
    return [
        {
            "id": int(r["id"]),
            "code": str(r["code"]),
            "name": str(r["name"]),
            "monthly_price_usd": float(r["monthly_price_usd"]),
            "annual_price_usd": float(r.get("annual_price_usd") or float(r["monthly_price_usd"]) * 10),
            "max_facilities": int(r["max_facilities"]),
            "max_subcontractors": int(r["max_subcontractors"]),
            "max_users": int(r.get("max_users") or 25),
            "max_storage_mb": int(r.get("max_storage_mb") or 2048),
            "features_json": _parse_json_field(r.get("features_json"), {}),
            "is_active": bool(r.get("is_active", True)),
        }
        for r in rows
    ]


def update_billing_plan(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    plan_code: str,
    payload: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    clean_code = plan_code.strip().lower()
    existing = master_db.fetch_one(
        "SELECT * FROM billing_plans WHERE lower(code) = :code",
        {"code": clean_code},
    )
    if not existing:
        raise ServiceError(404, f"Billing plan '{clean_code}' not found.")

    before = {
        "name": existing["name"],
        "monthly_price_usd": float(existing["monthly_price_usd"]),
        "annual_price_usd": float(existing.get("annual_price_usd") or 0),
        "max_facilities": int(existing["max_facilities"]),
        "max_subcontractors": int(existing["max_subcontractors"]),
        "max_users": int(existing.get("max_users") or 25),
        "max_storage_mb": int(existing.get("max_storage_mb") or 2048),
        "features_json": _parse_json_field(existing.get("features_json"), {}),
        "is_active": bool(existing.get("is_active", True)),
    }

    name = str(payload["name"]).strip() if payload.get("name") is not None else before["name"]
    if not name:
        raise ServiceError(400, "Plan name cannot be empty.")
    monthly = float(payload["monthly_price_usd"]) if payload.get("monthly_price_usd") is not None else before["monthly_price_usd"]
    annual = float(payload["annual_price_usd"]) if payload.get("annual_price_usd") is not None else before["annual_price_usd"]
    max_fac = int(payload["max_facilities"]) if payload.get("max_facilities") is not None else before["max_facilities"]
    max_sub = int(payload["max_subcontractors"]) if payload.get("max_subcontractors") is not None else before["max_subcontractors"]
    max_usr = int(payload["max_users"]) if payload.get("max_users") is not None else before["max_users"]
    max_sto = int(payload["max_storage_mb"]) if payload.get("max_storage_mb") is not None else before["max_storage_mb"]
    features = dict(payload["features_json"]) if isinstance(payload.get("features_json"), Mapping) else before["features_json"]
    is_active = bool(payload["is_active"]) if payload.get("is_active") is not None else before["is_active"]

    if monthly < 0 or annual < 0 or max_fac <= 0 or max_sub <= 0 or max_usr <= 0 or max_sto <= 0:
        raise ServiceError(400, "Plan pricing must be >= 0 and quotas must be > 0.")

    master_db.execute(
        """
        UPDATE billing_plans
        SET name = :name,
            monthly_price_usd = :monthly,
            annual_price_usd = :annual,
            max_facilities = :mfac,
            max_subcontractors = :msub,
            max_users = :musr,
            max_storage_mb = :msto,
            features_json = :feat,
            is_active = :active,
            updated_at = :now
        WHERE id = :id
        """,
        {
            "name": name,
            "monthly": monthly,
            "annual": annual,
            "mfac": max_fac,
            "msub": max_sub,
            "musr": max_usr,
            "msto": max_sto,
            "feat": json.dumps(features),
            "active": is_active,
            "now": _now_iso(),
            "id": existing["id"],
        },
    )

    after = {
        "name": name,
        "monthly_price_usd": monthly,
        "annual_price_usd": annual,
        "max_facilities": max_fac,
        "max_subcontractors": max_sub,
        "max_users": max_usr,
        "max_storage_mb": max_sto,
        "features_json": features,
        "is_active": is_active,
    }
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="billing_plan.updated",
        before_state=before,
        after_state=after,
        reason=str(payload.get("reason") or f"Updated billing plan '{clean_code}'"),
        ip_address=ip_address,
    )
    master_db.commit()
    return {"id": int(existing["id"]), "code": clean_code, **after}


# ---------------------------------------------------------------------------
# 13. Operations: DB Status, Safe Backups, Announcements & Audit Logs
# ---------------------------------------------------------------------------


def get_platform_db_status(master_db: DBAdapter, tenant_manager: Any) -> dict[str, Any]:
    db_sizes = _pg_database_sizes(master_db)
    master_name = os.getenv("MASTER_DB", "wac_platform_master")
    active_connections = 0
    master_tables = 0

    if master_db.is_sqlalchemy:
        try:
            c_row = master_db.fetch_one("SELECT COUNT(*) AS cnt FROM pg_stat_activity")
            active_connections = int((c_row or {}).get("cnt") or 0)
        except Exception:
            pass
        try:
            t_row = master_db.fetch_one("SELECT COUNT(*) AS cnt FROM pg_tables WHERE schemaname = 'public'")
            master_tables = int((t_row or {}).get("cnt") or 0)
        except Exception:
            pass
    else:
        try:
            t_row = master_db.fetch_one("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'")
            master_tables = int((t_row or {}).get("cnt") or 0)
        except Exception:
            pass

    tenants = master_db.fetch_all("SELECT slug, db_name, subscription_status FROM tenants ORDER BY slug ASC")
    tenant_dbs = []
    for t in tenants:
        db_name = str(t["db_name"])
        table_count = 0
        migration_status = "current"
        try:
            tdb = tenant_manager.get_tenant_db(db_name)
            should_close = getattr(tenant_manager, "_custom_tenant_factory", None) is None
            try:
                if tdb.is_sqlalchemy:
                    r = tdb.fetch_one("SELECT COUNT(*) AS cnt FROM pg_tables WHERE schemaname = 'public'")
                else:
                    r = tdb.fetch_one("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'")
                table_count = int((r or {}).get("cnt") or 0)
            finally:
                if should_close:
                    tdb.close()
        except Exception:
            migration_status = "unreachable"
        tenant_dbs.append(
            {
                "slug": str(t["slug"]),
                "db_name": db_name,
                "subscription_status": str(t["subscription_status"]),
                "table_count": table_count,
                "size_bytes": int(db_sizes.get(db_name, 0)),
                "migration_version": SCHEMA_MIGRATION_VERSION,
                "migration_status": migration_status,
            }
        )

    return {
        "master_db": {
            "db_name": master_name,
            "table_count": master_tables,
            "size_bytes": int(db_sizes.get(master_name, 0)),
            "migration_version": SCHEMA_MIGRATION_VERSION,
        },
        "active_connections": active_connections,
        "tenant_databases": tenant_dbs,
    }


def create_tenant_backup(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    slug: str,
    notes: Optional[str] = None,
    ip_address: Optional[str] = None,
    backup_dir: Optional[Path] = None,
) -> dict[str, Any]:
    clean_slug = slug.strip().lower()
    tenant = master_db.fetch_one(
        "SELECT id, slug, db_name FROM tenants WHERE lower(slug) = :slug",
        {"slug": clean_slug},
    )
    if not tenant:
        raise ServiceError(404, f"Tenant '{clean_slug}' not found.")

    safe_db = validate_db_name(str(tenant["db_name"]))
    target_dir = backup_dir or BACKUP_DIR
    target_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(target_dir, 0o700)
    except OSError:
        pass

    ts = _now_utc().strftime("%Y%m%dT%H%M%SZ")
    out_file = target_dir / f"{safe_db}_{ts}.sql"
    backup_id = str(uuid.uuid4())
    now = _now_iso()

    if master_db.is_sqlalchemy:
        pg_host = os.getenv("POSTGRES_HOST", "localhost")
        pg_port = os.getenv("POSTGRES_PORT", "5432")
        pg_user = os.getenv("POSTGRES_USER", "wac_admin")
        pg_pass = os.getenv("POSTGRES_PASSWORD", "")
        if not pg_pass:
            raise ServiceError(500, "POSTGRES_PASSWORD is required to run pg_dump.")
        env = {**os.environ, "PGPASSWORD": pg_pass}
        try:
            subprocess.run(
                [
                    "pg_dump",
                    "-h",
                    pg_host,
                    "-p",
                    str(pg_port),
                    "-U",
                    pg_user,
                    "--no-owner",
                    "--no-acl",
                    "-f",
                    str(out_file),
                    safe_db,
                ],
                env=env,
                check=True,
                capture_output=True,
                text=True,
                timeout=120,
            )
        except subprocess.CalledProcessError as exc:
            err_msg = (exc.stderr or "pg_dump failed").strip()[:300]
            raise ServiceError(500, f"Database backup failed: {err_msg}")
    else:
        # In isolated SQLite unit tests, write a safe deterministic snapshot file
        out_file.write_text(f"-- Isolated test backup for {safe_db} at {now}\n", encoding="utf-8")

    try:
        os.chmod(out_file, 0o600)
    except OSError:
        pass

    raw_bytes = out_file.read_bytes()
    file_size = len(raw_bytes)
    sha256 = hashlib.sha256(raw_bytes).hexdigest()

    master_db.execute(
        """
        INSERT INTO platform_backups (
            id, tenant_slug, db_name, file_path, file_size_bytes, sha256, status, created_by, notes, created_at
        )
        VALUES (:id, :slug, :db, :path, :size, :sha, 'completed', :by, :notes, :now)
        """,
        {
            "id": backup_id,
            "slug": clean_slug,
            "db": safe_db,
            "path": str(out_file),
            "size": file_size,
            "sha": sha256,
            "by": str(actor.get("email") or "superadmin"),
            "notes": (notes or "").strip() or None,
            "now": now,
        },
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant.backup_created",
        target_tenant=clean_slug,
        after_state={"backup_id": backup_id, "db_name": safe_db, "file_size_bytes": file_size, "sha256": sha256},
        reason=(notes or "").strip() or f"Created backup for {safe_db}",
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "id": backup_id,
        "tenant_slug": clean_slug,
        "db_name": safe_db,
        "file_path": str(out_file),
        "file_size_bytes": file_size,
        "sha256": sha256,
        "status": "completed",
        "created_by": str(actor.get("email") or "superadmin"),
        "notes": (notes or "").strip() or None,
        "created_at": now,
    }


def list_platform_backups(master_db: DBAdapter, tenant_slug: Optional[str] = None) -> list[dict[str, Any]]:
    if tenant_slug:
        rows = master_db.fetch_all(
            "SELECT * FROM platform_backups WHERE lower(tenant_slug) = :slug ORDER BY created_at DESC LIMIT 100",
            {"slug": tenant_slug.strip().lower()},
        )
    else:
        rows = master_db.fetch_all("SELECT * FROM platform_backups ORDER BY created_at DESC LIMIT 100")
    return [
        {
            "id": str(r["id"]),
            "tenant_slug": str(r["tenant_slug"]),
            "db_name": str(r["db_name"]),
            "file_path": str(r["file_path"]),
            "file_size_bytes": int(r.get("file_size_bytes") or 0),
            "sha256": r.get("sha256"),
            "status": str(r.get("status") or "completed"),
            "created_by": str(r.get("created_by") or ""),
            "notes": r.get("notes"),
            "created_at": str(r["created_at"]) if r.get("created_at") else "",
        }
        for r in rows
    ]


def _serialize_announcement(r: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "title": str(r["title"]),
        "message": str(r["message"]),
        "severity": str(r["severity"]),
        "target_scope": str(r["target_scope"]),
        "target_value": r.get("target_value"),
        "is_active": bool(r.get("is_active", True)),
        "dismissible": bool(r.get("dismissible", True)),
        "starts_at": str(r["starts_at"]) if r.get("starts_at") else None,
        "ends_at": str(r["ends_at"]) if r.get("ends_at") else None,
        "created_by": str(r.get("created_by") or ""),
        "created_at": str(r["created_at"]) if r.get("created_at") else "",
        "updated_at": str(r["updated_at"]) if r.get("updated_at") else "",
    }


def list_platform_announcements(master_db: DBAdapter) -> list[dict[str, Any]]:
    rows = master_db.fetch_all("SELECT * FROM platform_announcements ORDER BY created_at DESC LIMIT 100")
    return [_serialize_announcement(r) for r in rows]


def create_platform_announcement(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    title = str(payload.get("title") or "").strip()
    message = str(payload.get("message") or "").strip()
    severity = str(payload.get("severity") or "info").strip().lower()
    target_scope = str(payload.get("target_scope") or "global").strip().lower()
    target_value = (str(payload.get("target_value") or "").strip().lower() or None)
    if not title or not message:
        raise ServiceError(400, "Announcement title and message are required.")
    if severity not in ("info", "warning", "maintenance"):
        raise ServiceError(400, "severity must be info, warning, or maintenance.")
    if target_scope not in ("global", "plan", "tenant"):
        raise ServiceError(400, "target_scope must be global, plan, or tenant.")
    if target_scope in ("plan", "tenant") and not target_value:
        raise ServiceError(400, f"target_value is required when target_scope is '{target_scope}'.")

    ann_id = str(uuid.uuid4())
    now = _now_iso()
    master_db.execute(
        """
        INSERT INTO platform_announcements (
            id, title, message, severity, target_scope, target_value,
            is_active, dismissible, starts_at, ends_at, created_by, created_at, updated_at
        )
        VALUES (:id, :title, :msg, :sev, :scope, :val, :active, :dism, :st, :en, :by, :now, :now)
        """,
        {
            "id": ann_id,
            "title": title,
            "msg": message,
            "sev": severity,
            "scope": target_scope,
            "val": target_value,
            "active": bool(payload.get("is_active", True)),
            "dism": bool(payload.get("dismissible", True)),
            "st": payload.get("starts_at"),
            "en": payload.get("ends_at"),
            "by": str(actor.get("email") or "superadmin"),
            "now": now,
        },
    )
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="announcement.created",
        target_tenant=target_value if target_scope == "tenant" else None,
        after_state={"id": ann_id, "title": title, "severity": severity, "target_scope": target_scope, "target_value": target_value},
        reason="Published platform announcement",
        ip_address=ip_address,
    )
    master_db.commit()
    row = master_db.fetch_one("SELECT * FROM platform_announcements WHERE id = :id", {"id": ann_id})
    return _serialize_announcement(row or {})


def update_platform_announcement(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    announcement_id: str,
    payload: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    existing = master_db.fetch_one("SELECT * FROM platform_announcements WHERE id = :id", {"id": announcement_id})
    if not existing:
        raise ServiceError(404, "Announcement not found.")
    before = _serialize_announcement(existing)
    title = str(payload["title"]).strip() if payload.get("title") is not None else before["title"]
    message = str(payload["message"]).strip() if payload.get("message") is not None else before["message"]
    severity = str(payload["severity"]).strip().lower() if payload.get("severity") is not None else before["severity"]
    target_scope = str(payload["target_scope"]).strip().lower() if payload.get("target_scope") is not None else before["target_scope"]
    target_value = (str(payload["target_value"]).strip().lower() or None) if "target_value" in payload else before["target_value"]
    is_active = bool(payload["is_active"]) if payload.get("is_active") is not None else before["is_active"]
    dismissible = bool(payload["dismissible"]) if payload.get("dismissible") is not None else before["dismissible"]

    if severity not in ("info", "warning", "maintenance"):
        raise ServiceError(400, "Invalid severity.")
    if target_scope not in ("global", "plan", "tenant"):
        raise ServiceError(400, "Invalid target_scope.")

    master_db.execute(
        """
        UPDATE platform_announcements
        SET title = :title, message = :msg, severity = :sev,
            target_scope = :scope, target_value = :val,
            is_active = :active, dismissible = :dism, updated_at = :now
        WHERE id = :id
        """,
        {
            "title": title,
            "msg": message,
            "sev": severity,
            "scope": target_scope,
            "val": target_value,
            "active": is_active,
            "dism": dismissible,
            "now": _now_iso(),
            "id": announcement_id,
        },
    )
    row = master_db.fetch_one("SELECT * FROM platform_announcements WHERE id = :id", {"id": announcement_id})
    after = _serialize_announcement(row or {})
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="announcement.updated",
        target_tenant=target_value if target_scope == "tenant" else None,
        before_state=before,
        after_state=after,
        reason="Updated platform announcement",
        ip_address=ip_address,
    )
    master_db.commit()
    return after


def delete_platform_announcement(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    announcement_id: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    existing = master_db.fetch_one("SELECT * FROM platform_announcements WHERE id = :id", {"id": announcement_id})
    if not existing:
        raise ServiceError(404, "Announcement not found.")
    master_db.execute("DELETE FROM platform_announcements WHERE id = :id", {"id": announcement_id})
    write_platform_audit_log(
        master_db,
        actor=actor,
        action="announcement.deleted",
        target_tenant=existing.get("target_value") if existing.get("target_scope") == "tenant" else None,
        before_state=_serialize_announcement(existing),
        reason="Deleted platform announcement",
        ip_address=ip_address,
    )
    master_db.commit()
    return {"deleted": True, "id": announcement_id}


def list_tenant_active_announcements(master_db: DBAdapter, tenant: Mapping[str, Any]) -> list[dict[str, Any]]:
    slug = str(tenant.get("slug") or "").strip().lower()
    plan_tier = str(tenant.get("plan_tier") or "").strip().lower()
    rows = master_db.fetch_all(
        "SELECT * FROM platform_announcements WHERE is_active = TRUE ORDER BY created_at DESC LIMIT 50"
    )
    now = _now_utc()
    matched = []
    for r in rows:
        scope = str(r.get("target_scope") or "global").lower()
        val = str(r.get("target_value") or "").lower()
        if scope == "plan" and val != plan_tier:
            continue
        if scope == "tenant" and val != slug:
            continue
        st = _parse_iso_dt(r.get("starts_at"))
        en = _parse_iso_dt(r.get("ends_at"))
        if st and now < st:
            continue
        if en and now > en:
            continue
        matched.append(
            {
                "id": str(r["id"]),
                "title": str(r["title"]),
                "message": str(r["message"]),
                "severity": str(r["severity"]),
                "dismissible": bool(r.get("dismissible", True)),
                "created_at": str(r["created_at"]) if r.get("created_at") else "",
            }
        )
    return matched


def _serialize_audit_row(r: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "actor_email": str(r["actor_email"]),
        "actor_role": str(r["actor_role"]),
        "action": str(r["action"]),
        "target_tenant": r.get("target_tenant"),
        "before_state": _parse_json_field(r.get("before_state"), None),
        "after_state": _parse_json_field(r.get("after_state"), None),
        "reason": r.get("reason"),
        "ip_address": r.get("ip_address"),
        "request_id": r.get("request_id"),
        "created_at": str(r["created_at"]) if r.get("created_at") else "",
    }


def list_platform_audit_logs(
    master_db: DBAdapter,
    *,
    actor_email: Optional[str] = None,
    action: Optional[str] = None,
    target_tenant: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    page: int = 1,
    page_size: int = 50,
) -> dict[str, Any]:
    rows = master_db.fetch_all("SELECT * FROM platform_audit_logs ORDER BY created_at DESC LIMIT 1000")
    clean_actor = (actor_email or "").strip().lower()
    clean_action = (action or "").strip().lower()
    clean_tenant = (target_tenant or "").strip().lower()
    dt_from = _parse_iso_dt(date_from)
    dt_to = _parse_iso_dt(date_to)

    filtered = []
    for r in rows:
        if clean_actor and clean_actor not in str(r.get("actor_email") or "").lower():
            continue
        if clean_action and clean_action not in str(r.get("action") or "").lower():
            continue
        if clean_tenant and clean_tenant not in str(r.get("target_tenant") or "").lower():
            continue
        cdt = _parse_iso_dt(r.get("created_at"))
        if dt_from and cdt and cdt < dt_from:
            continue
        if dt_to and cdt and cdt > dt_to:
            continue
        filtered.append(_serialize_audit_row(r))

    total = len(filtered)
    safe_size = max(1, min(int(page_size), 200))
    safe_page = max(1, int(page))
    start = (safe_page - 1) * safe_size
    return {
        "logs": filtered[start : start + safe_size],
        "total": total,
        "page": safe_page,
        "page_size": safe_size,
    }


def export_platform_audit_logs_csv(
    master_db: DBAdapter,
    *,
    actor_email: Optional[str] = None,
    action: Optional[str] = None,
    target_tenant: Optional[str] = None,
) -> str:
    data = list_platform_audit_logs(
        master_db,
        actor_email=actor_email,
        action=action,
        target_tenant=target_tenant,
        page=1,
        page_size=200,
    )
    headers = [
        "Audit ID",
        "Timestamp",
        "Actor Email",
        "Actor Role",
        "Action",
        "Target Tenant",
        "Reason",
        "IP Address",
        "Before State",
        "After State",
    ]
    rows = [
        [
            a["id"],
            a["created_at"],
            a["actor_email"],
            a["actor_role"],
            a["action"],
            a["target_tenant"] or "",
            a["reason"] or "",
            a["ip_address"] or "",
            json.dumps(a["before_state"], default=str) if a["before_state"] else "",
            json.dumps(a["after_state"], default=str) if a["after_state"] else "",
        ]
        for a in data["logs"]
    ]
    return render_safe_csv(headers, rows)


# ---------------------------------------------------------------------------
# 15. Cross-Tenant Catalog Inspector, Period Reopen & Branded Receipts
# ---------------------------------------------------------------------------


def inspect_tenant_catalog_readonly(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    item_type: Optional[str] = None,
    include_deleted: bool = False,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    """Audited read-only inspection of a tenant's operational items, amendments, and accounting periods."""
    tenant, tdb, should_close = _open_tenant_for_support(master_db, tenant_manager, slug)
    try:
        catalog = dc_svc.list_operational_items(
            tdb,
            item_type=item_type,
            include_deleted=include_deleted,
            page=1,
            page_size=200,
        )
        periods = dc_svc.list_accounting_periods(tdb)
        settings = dc_svc.get_tenant_erp_settings(tdb)
        recent_amendments = [
            dc_svc._serialize_amendment(a)
            for a in tdb.fetch_all("SELECT * FROM amendments ORDER BY created_at DESC LIMIT 50")
        ]
    finally:
        if should_close:
            tdb.close()

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant.catalog_inspected",
        target_tenant=slug,
        after_state={"item_count": catalog["total"], "period_count": len(periods)},
        reason="Super Admin read-only catalog inspection",
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "tenant_slug": str(tenant["slug"]),
        "org_name": str(tenant["org_name"]),
        "items": catalog["items"],
        "total": catalog["total"],
        "recent_amendments": recent_amendments,
        "accounting_periods": periods,
        "erp_settings": settings,
    }


def reopen_tenant_accounting_period(
    master_db: DBAdapter,
    tenant_manager: Any,
    *,
    actor: Mapping[str, Any],
    slug: str,
    period_yyyy_mm: str,
    reason: str,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    """Super Admin-only audited reopen of a tenant's closed accounting period."""
    tenant, tdb, should_close = _open_tenant_for_support(master_db, tenant_manager, slug)
    try:
        reopened = dc_svc.reopen_accounting_period(
            tdb,
            tenant_id=str(tenant["id"]),
            actor=actor,
            period_yyyy_mm=period_yyyy_mm,
            reason=reason,
        )
    finally:
        if should_close:
            tdb.close()

    write_platform_audit_log(
        master_db,
        actor=actor,
        action="tenant.accounting_period_reopened",
        target_tenant=slug,
        before_state={"period_yyyy_mm": period_yyyy_mm, "status": "closed"},
        after_state={"period_yyyy_mm": period_yyyy_mm, "status": "open"},
        reason=reason,
        ip_address=ip_address,
    )
    master_db.commit()
    return {
        "tenant_slug": str(tenant["slug"]),
        "period": reopened,
    }


def get_platform_payment_receipt_html(master_db: DBAdapter, payment_id: str) -> str:
    pay = master_db.fetch_one(
        """
        SELECT p.*, t.slug AS tenant_slug, t.org_name AS tenant_org_name
        FROM platform_payments p
        JOIN tenants t ON t.id = p.tenant_id
        WHERE p.id = :pid
        """,
        {"pid": payment_id},
    )
    if not pay:
        raise ServiceError(404, "Platform payment record not found.")
    receipt_ref = str(pay.get("receipt_ref") or f"RCP-PENDING-{str(pay['id'])[:8].upper()}")
    return dc_svc.render_payment_receipt_html(
        org_name="WTS ERP Platform Billing",
        brand_primary="#1B54B2",
        receipt_title="SaaS Subscription Payment Receipt",
        receipt_ref=receipt_ref,
        payment=pay,
        counterparty=f"{pay['tenant_org_name']} ({pay['tenant_slug']})",
    )
