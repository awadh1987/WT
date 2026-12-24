"""
Phase 8: Multi-Vendor Self-Registration & Identical 5-Portal Tenant Provisioning.
- Public intake stores requests in `vendor_onboarding_requests` with status='pending_review'.
- Enforces slug regex, reserved-slug blocking (www, admin, api, vendor, wac, etc.),
  collision checks against `tenants` and pending requests, and basic rate limiting.
- Unapproved vendors ('pending_review', 'rejected', 'suspended') are blocked fail-closed.
- Platform operator approval triggers `tenant_provisioner.build_provision_config` +
  `provision_tenant_db` to provision an identical isolated `tenant_<slug>` database.
- Every lifecycle transition is logged to `onboarding_audit_logs` (and tenant `access_audit_logs`).
"""

from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from db_adapter import DBAdapter, ServiceError, validate_safe_url
from tenant_provisioner import (
    EMAIL_PATTERN,
    TENANT_SCHEMA_PATH,
    build_db_name,
    build_provision_config,
    hash_password_scrypt,
    provision_tenant_db,
    validate_hex_color,
    validate_onboarding_slug,
)

_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: dict[str, list[float]] = {}

VALID_INVITE_PREFS = {"password", "invite_link"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def check_onboarding_rate_limit(key: str, *, max_calls: int = 5, window_seconds: int = 600) -> None:
    now = time.time()
    bucket_key = (key or "anonymous").strip().lower()
    with _RATE_LOCK:
        hits = [ts for ts in _RATE_BUCKETS.get(bucket_key, []) if now - ts < window_seconds]
        if len(hits) >= max_calls:
            raise ServiceError(
                429,
                "Too many vendor registration requests. Please try again later.",
            )
        hits.append(now)
        _RATE_BUCKETS[bucket_key] = hits


def reset_rate_limits() -> None:
    with _RATE_LOCK:
        _RATE_BUCKETS.clear()


def _log_onboarding_audit(
    master_db: DBAdapter,
    *,
    action: str,
    outcome: str,
    actor_role: str,
    actor_user_id: Optional[str] = None,
    request_id: Optional[str] = None,
    tenant_slug: Optional[str] = None,
    reason: Optional[str] = None,
) -> None:
    master_db.execute(
        """
        INSERT INTO onboarding_audit_logs (
            id, request_id, tenant_slug, actor_user_id, actor_role, action, outcome, reason, created_at
        )
        VALUES (:id, :req_id, :slug, :uid, :role, :action, :outcome, :reason, :now)
        """,
        {
            "id": str(uuid.uuid4()),
            "req_id": request_id,
            "slug": tenant_slug,
            "uid": actor_user_id,
            "role": actor_role,
            "action": action,
            "outcome": outcome,
            "reason": reason,
            "now": _now_iso(),
        },
    )
    master_db.commit()


def _project_request_safe(row: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(row)
    out.pop("admin_password_hash", None)
    out.pop("email_verification_token_hash", None)
    bank = out.get("bank_details")
    if isinstance(bank, str):
        try:
            out["bank_details"] = json.loads(bank)
        except Exception:
            out["bank_details"] = {}
    return out


def _collect_existing_slugs(master_db: DBAdapter) -> set[str]:
    existing: set[str] = set()
    for row in master_db.fetch_all("SELECT slug FROM tenants"):
        if row.get("slug"):
            existing.add(str(row["slug"]).strip().lower())
    for row in master_db.fetch_all("SELECT slug FROM vendor_onboarding_requests"):
        if row.get("slug"):
            existing.add(str(row["slug"]).strip().lower())
    return existing


def submit_vendor_onboarding_request(
    master_db: DBAdapter,
    *,
    payload: Mapping[str, Any],
    rate_limit_key: str = "default",
) -> dict[str, Any]:
    check_onboarding_rate_limit(rate_limit_key)

    raw_slug = str(payload.get("slug") or "")
    existing_slugs = _collect_existing_slugs(master_db)
    try:
        slug = validate_onboarding_slug(raw_slug, existing_slugs=existing_slugs)
    except ValueError as exc:
        _log_onboarding_audit(
            master_db,
            action="onboarding.requested",
            outcome="denied",
            actor_role="public_applicant",
            tenant_slug=raw_slug.strip().lower()[:64] or None,
            reason=str(exc),
        )
        raise ServiceError(400, str(exc))

    org_name = str(payload.get("org_name") or "").strip()
    tax_id = str(payload.get("tax_id") or "").strip()
    admin_full_name = str(payload.get("admin_full_name") or "").strip()
    admin_email = str(payload.get("admin_email") or "").strip().lower()
    invite_preference = str(payload.get("invite_preference") or "password").strip().lower()

    if not org_name:
        raise ServiceError(400, "Legal company/vendor name is required.")
    if not tax_id:
        raise ServiceError(400, "Tax ID / Commercial / UNGM registration number is required.")
    if not admin_full_name:
        raise ServiceError(400, "Primary administrator full name is required.")
    if not EMAIL_PATTERN.match(admin_email):
        raise ServiceError(400, "A valid primary administrator email is required.")
    if invite_preference not in VALID_INVITE_PREFS:
        raise ServiceError(400, "invite_preference must be 'password' or 'invite_link'.")

    password_hash: Optional[str] = None
    if invite_preference == "password":
        raw_pw = str(payload.get("admin_password") or "")
        try:
            password_hash = hash_password_scrypt(raw_pw)
        except ValueError as exc:
            raise ServiceError(400, str(exc))

    try:
        brand_primary = validate_hex_color(str(payload.get("brand_primary") or "#0F766E"), "brand_primary")
        brand_secondary = validate_hex_color(str(payload.get("brand_secondary") or "#0284C7"), "brand_secondary")
        brand_accent = validate_hex_color(str(payload.get("brand_accent") or "#D97706"), "brand_accent")
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    logo_url = validate_safe_url(str(payload.get("logo_url") or "") or None, "logo_url") or ""
    plan_code = str(payload.get("plan_code") or "pro").strip().lower()
    billing_cycle = str(payload.get("billing_cycle") or "monthly").strip().lower()
    billing_cycle_other = str(payload.get("billing_cycle_other") or "").strip() or None
    bank_details = payload.get("bank_details") if isinstance(payload.get("bank_details"), Mapping) else {}

    verification_token = secrets.token_urlsafe(24)
    verification_hash = hashlib.sha256(verification_token.encode("utf-8")).hexdigest()
    request_id = str(uuid.uuid4())
    now = _now_iso()

    master_db.execute(
        """
        INSERT INTO vendor_onboarding_requests (
            id, slug, org_name, tax_id, admin_full_name, admin_email,
            admin_password_hash, invite_preference, bank_details, logo_url,
            brand_primary, brand_secondary, brand_accent,
            plan_code, billing_cycle, billing_cycle_other,
            status, email_verified, email_verification_token_hash,
            created_at, updated_at
        )
        VALUES (
            :id, :slug, :org, :tax, :name, :email,
            :pw, :pref, :bank, :logo,
            :bp, :bs, :ba,
            :plan, :cycle, :cycle_other,
            'pending_review', FALSE, :vhash,
            :now, :now
        )
        """,
        {
            "id": request_id,
            "slug": slug,
            "org": org_name,
            "tax": tax_id,
            "name": admin_full_name,
            "email": admin_email,
            "pw": password_hash,
            "pref": invite_preference,
            "bank": json.dumps(dict(bank_details)),
            "logo": logo_url,
            "bp": brand_primary,
            "bs": brand_secondary,
            "ba": brand_accent,
            "plan": plan_code,
            "cycle": billing_cycle,
            "cycle_other": billing_cycle_other,
            "vhash": verification_hash,
            "now": now,
        },
    )
    master_db.commit()

    _log_onboarding_audit(
        master_db,
        action="onboarding.requested",
        outcome="allowed",
        actor_role="public_applicant",
        request_id=request_id,
        tenant_slug=slug,
        reason=f"Submitted pending_review onboarding request for '{org_name}'.",
    )

    row = master_db.fetch_one(
        "SELECT * FROM vendor_onboarding_requests WHERE id = :id", {"id": request_id}
    ) or {}
    projected = _project_request_safe(row)
    projected["email_verification_hook"] = "queued"
    return projected


def _require_platform_operator(actor: Mapping[str, Any]) -> None:
    role = str(actor.get("canonical_role") or actor.get("role") or "").strip().lower()
    if role != "super_admin":
        raise ServiceError(
            403,
            "Only platform operators (super_admin) may review or provision vendor onboarding requests.",
        )


def list_vendor_onboarding_requests(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    status: Optional[str] = None,
) -> list[dict[str, Any]]:
    _require_platform_operator(actor)
    if status:
        rows = master_db.fetch_all(
            "SELECT * FROM vendor_onboarding_requests WHERE status = :st ORDER BY created_at DESC",
            {"st": status.strip().lower()},
        )
    else:
        rows = master_db.fetch_all(
            "SELECT * FROM vendor_onboarding_requests ORDER BY created_at DESC"
        )
    return [_project_request_safe(r) for r in rows]


def assert_vendor_can_signin(master_db: DBAdapter, slug: str) -> None:
    """Fail-closed check blocking pending_review, rejected, or suspended vendors from signing in."""
    clean_slug = (slug or "").strip().lower()
    req = master_db.fetch_one(
        "SELECT status FROM vendor_onboarding_requests WHERE slug = :slug",
        {"slug": clean_slug},
    )
    if req and str(req.get("status")) != "provisioned":
        raise ServiceError(
            403,
            f"Vendor '{clean_slug}' is '{req.get('status')}' and cannot sign in or claim a subdomain yet.",
        )
    tenant = master_db.fetch_one(
        "SELECT subscription_status, is_active FROM tenants WHERE slug = :slug",
        {"slug": clean_slug},
    )
    if tenant is not None and not bool(tenant.get("is_active", True)):
        raise ServiceError(403, f"Vendor workspace '{clean_slug}' is suspended or inactive.")


def review_vendor_onboarding_request(
    master_db: DBAdapter,
    *,
    request_id: str,
    actor: Mapping[str, Any],
    decision: str,
    reason: Optional[str] = None,
    dry_run: bool = True,
) -> dict[str, Any]:
    _require_platform_operator(actor)
    clean_decision = decision.strip().lower()
    if clean_decision not in {"approve", "reject", "suspend"}:
        raise ServiceError(400, "decision must be 'approve', 'reject', or 'suspend'.")

    row = master_db.fetch_one(
        "SELECT * FROM vendor_onboarding_requests WHERE id = :id", {"id": request_id}
    )
    if not row:
        raise ServiceError(404, "Vendor onboarding request not found.")

    slug = str(row["slug"])
    reviewer = str(actor.get("email") or actor.get("sub") or "platform_operator")
    now = _now_iso()

    if clean_decision == "reject":
        if str(row.get("status") or "").lower() != "pending_review":
            raise ServiceError(409, f"Onboarding request is already '{row.get('status')}' and cannot be rejected.")
        res_upd = master_db.execute(
            """
            UPDATE vendor_onboarding_requests
            SET status = 'rejected', rejection_reason = :reason, reviewed_by = :rev,
                reviewed_at = :now, updated_at = :now
            WHERE id = :id AND status = 'pending_review'
            """,
            {"reason": (reason or "Rejected by platform operator.").strip(), "rev": reviewer, "now": now, "id": request_id},
        )
        if getattr(res_upd, "rowcount", 1) == 0:
            master_db.rollback()
            raise ServiceError(409, "Onboarding request was already reviewed concurrently.")
        master_db.commit()
        _log_onboarding_audit(
            master_db,
            action="onboarding.rejected",
            outcome="allowed",
            actor_role="super_admin",
            actor_user_id=str(actor["sub"]) if actor.get("sub") else None,
            request_id=request_id,
            tenant_slug=slug,
            reason=reason or "Rejected by platform operator.",
        )
        updated = master_db.fetch_one(
            "SELECT * FROM vendor_onboarding_requests WHERE id = :id", {"id": request_id}
        ) or {}
        return {"request": _project_request_safe(updated)}

    if clean_decision == "suspend":
        master_db.execute(
            """
            UPDATE vendor_onboarding_requests
            SET status = 'suspended', rejection_reason = :reason, reviewed_by = :rev,
                reviewed_at = :now, updated_at = :now
            WHERE id = :id
            """,
            {"reason": (reason or "Suspended by platform operator.").strip(), "rev": reviewer, "now": now, "id": request_id},
        )
        master_db.execute(
            "UPDATE tenants SET is_active = FALSE, subscription_status = 'suspended', updated_at = :now WHERE slug = :slug",
            {"now": now, "slug": slug},
        )
        master_db.commit()
        _log_onboarding_audit(
            master_db,
            action="onboarding.suspended",
            outcome="allowed",
            actor_role="super_admin",
            actor_user_id=str(actor["sub"]) if actor.get("sub") else None,
            request_id=request_id,
            tenant_slug=slug,
            reason=reason or "Suspended by platform operator.",
        )
        updated = master_db.fetch_one(
            "SELECT * FROM vendor_onboarding_requests WHERE id = :id", {"id": request_id}
        ) or {}
        return {"request": _project_request_safe(updated)}

    # Approve -> guard against concurrent double-approval
    if str(row.get("status") or "").lower() != "pending_review":
        raise ServiceError(409, f"Onboarding request is already '{row.get('status')}' and cannot be approved again.")
    _log_onboarding_audit(
        master_db,
        action="onboarding.approved",
        outcome="allowed",
        actor_role="super_admin",
        actor_user_id=str(actor["sub"]) if actor.get("sub") else None,
        request_id=request_id,
        tenant_slug=slug,
        reason=f"Approved onboarding for '{row['org_name']}'.",
    )

    config = build_provision_config(
        slug=slug,
        org_name=str(row["org_name"]),
        plan_code=str(row.get("plan_code") or "pro"),
        billing_cycle=str(row.get("billing_cycle") or "monthly"),
        billing_cycle_other=row.get("billing_cycle_other"),
        logo_url=str(row.get("logo_url") or ""),
        favicon_url=str(row.get("logo_url") or ""),
        brand_primary=str(row.get("brand_primary") or "#0F766E"),
        brand_secondary=str(row.get("brand_secondary") or "#0284C7"),
        brand_accent=str(row.get("brand_accent") or "#D97706"),
        admin_email=str(row["admin_email"]),
        admin_full_name=str(row["admin_full_name"]),
        admin_password=None,
    )
    summary = provision_tenant_db(config, dry_run=dry_run)

    master_db.execute(
        """
        UPDATE vendor_onboarding_requests
        SET status = 'provisioned',
            provisioned_db_name = :db_name,
            provisioned_subdomain = :subdomain,
            reviewed_by = :rev,
            reviewed_at = :now,
            updated_at = :now
        WHERE id = :id
        """,
        {
            "db_name": config.db_name,
            "subdomain": config.subdomain,
            "rev": reviewer,
            "now": now,
            "id": request_id,
        },
    )
    master_db.commit()

    _log_onboarding_audit(
        master_db,
        action="onboarding.provisioned",
        outcome="allowed",
        actor_role="super_admin",
        actor_user_id=str(actor["sub"]) if actor.get("sub") else None,
        request_id=request_id,
        tenant_slug=slug,
        reason=f"Provisioned isolated database '{config.db_name}' for '{config.subdomain}'.",
    )

    updated = master_db.fetch_one(
        "SELECT * FROM vendor_onboarding_requests WHERE id = :id", {"id": request_id}
    ) or {}
    return {
        "request": _project_request_safe(updated),
        "provision": summary,
        "db_name": build_db_name(slug),
        "schema_path": str(TENANT_SCHEMA_PATH),
    }


def provision_tenant_in_sqlite_for_test(tenant_conn: Any, config_row: Mapping[str, Any], ddl: str) -> dict[str, Any]:
    """Apply tenant_schema.sql and seed neutral vendor branding + vendor_admin with zero WAC/WHO data."""
    tenant_conn.executescript(ddl)
    tenant_db = DBAdapter(tenant_conn)
    slug = str(config_row["slug"])
    org_name = str(config_row["org_name"])
    tenant_db.execute(
        """
        INSERT INTO tenant_branding (
            id, display_name, logo_url, favicon_url,
            primary_color, secondary_color, accent_color,
            support_email, tax_id, updated_at
        )
        VALUES (1, :name, :logo, :logo, :bp, :bs, :ba, :email, :tax, :now)
        """,
        {
            "name": org_name,
            "logo": str(config_row.get("logo_url") or ""),
            "bp": str(config_row.get("brand_primary") or "#0F766E"),
            "bs": str(config_row.get("brand_secondary") or "#0284C7"),
            "ba": str(config_row.get("brand_accent") or "#D97706"),
            "email": str(config_row["admin_email"]),
            "tax": str(config_row.get("tax_id") or ""),
            "now": _now_iso(),
        },
    )
    tenant_db.execute(
        """
        INSERT INTO users (email, password_hash, full_name, role, org_name, is_active)
        VALUES (:email, :pw, :name, 'vendor_admin', :org, TRUE)
        """,
        {
            "email": str(config_row["admin_email"]),
            "pw": str(config_row.get("admin_password_hash") or hash_password_scrypt("InvitePending!2026")),
            "name": str(config_row["admin_full_name"]),
            "org": org_name,
        },
    )
    tenant_db.execute(
        """
        INSERT INTO access_audit_logs (id, tenant_id, actor_role, action, resource_type, resource_id, outcome, reason, created_at)
        VALUES (:id, :tid, 'super_admin', 'onboarding.provisioned', 'tenant', :slug, 'allowed', :reason, :now)
        """,
        {
            "id": str(uuid.uuid4()),
            "tid": slug,
            "slug": slug,
            "reason": f"Provisioned isolated 5-portal workspace for {org_name}.",
            "now": _now_iso(),
        },
    )
    tenant_db.commit()
    return {"slug": slug, "db_name": build_db_name(slug), "org_name": org_name}
