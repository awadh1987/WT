"""
Core ERP Business Services (Client- & Vendor-Agnostic).
Implements white-label branding sync, generic clients/contracts/subcontractors registries,
facilities CRUD, locked contract rate reads, subcontractor rates (per_m3 / per_trip),
budget cap & monthly variance calculations, gross margin analytics with negative margin detection,
365-day deliveries & FRC/PoD compliance, Client & Subcontractor invoicing (duplicate-billing guard
and PoD Gate), and unified payments.
All database queries are strictly parameterized through DBAdapter.
"""

from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Callable, Mapping, Optional

from auth import create_host_bound_token, infer_portal_role_from_host, normalize_role
import data_control_service as dc_svc
from db_adapter import DBAdapter, ServiceError, validate_safe_url
from tenant_provisioner import validate_hex_color, verify_password_scrypt

PAYMENT_METHODS = dc_svc.ALL_PAYMENT_METHODS
VALID_PAYMENT_METHOD_CODES = set(dc_svc.PAYMENT_METHOD_MAP.keys()) | set(
    dc_svc.PAYMENT_METHOD_LOWER_LOOKUP.keys()
)
VALID_DELIVERY_STATUSES = {"Pending", "Verified", "Rejected"}
VALID_SUB_REVIEW_DECISIONS = {"approved", "rejected"}
VALID_RATE_TYPES = {"per_m3", "per_trip"}
ADMIN_ROLES = {"vendor_admin", "tenant_admin", "wac_admin"}
CLIENT_ROLES = {"client_portal", "client", "client_who"}
SUBCONTRACTOR_ROLES = {"subcontractor_portal", "subcontractor"}
DEFAULT_FRC_MIN_PPM = 0.20
DEFAULT_FRC_MAX_PPM = 0.50
BUDGET_WARNING_PCT = 85.0
BUDGET_HARD_CAP_PCT = 100.0


VALID_CURRENCIES = {"USD", "YER", "EUR", "SAR", "GBP", "AED"}


def validate_currency_code(code: Optional[str]) -> str:
    cleaned = str(code or "USD").strip().upper()
    if cleaned not in VALID_CURRENCIES:
        raise ServiceError(
            400,
            f"Unsupported currency code '{cleaned}'. Allowed: {sorted(VALID_CURRENCIES)}.",
        )
    return cleaned


def enforce_tenant_quota(
    master_db: Optional[DBAdapter],
    tenant: Optional[Mapping[str, Any]],
    tenant_db: DBAdapter,
    resource: str,
) -> None:
    """
    Enforces effective plan quotas (plan defaults + tenant overrides) transactionally
    before creating a new facility, subcontractor, or portal user.
    """
    if master_db is None or tenant is None:
        return
    slug = str(tenant.get("slug") or "").strip().lower()
    if not slug:
        return
    row = master_db.fetch_one(
        """
        SELECT t.max_facilities_override, t.max_subcontractors_override, t.max_users_override,
               bp.max_facilities, bp.max_subcontractors, bp.max_users
        FROM tenants t
        LEFT JOIN billing_plans bp ON bp.id = t.plan_id OR bp.code = t.plan_tier
        WHERE lower(t.slug) = :slug
        LIMIT 1
        """,
        {"slug": slug},
    )
    if not row:
        return

    mapping = {
        "facilities": (
            "health_facilities",
            int(row.get("max_facilities_override") or row.get("max_facilities") or 500),
        ),
        "subcontractors": (
            "subcontractors",
            int(row.get("max_subcontractors_override") or row.get("max_subcontractors") or 200),
        ),
        "users": (
            "users",
            int(row.get("max_users_override") or row.get("max_users") or 250),
        ),
    }
    if resource not in mapping:
        return
    table, limit_val = mapping[resource]
    cnt_row = tenant_db.fetch_one(f"SELECT COUNT(*) AS cnt FROM {table}")
    current = int((cnt_row or {}).get("cnt") or 0)
    if current >= limit_val:
        raise ServiceError(
            403,
            f"Plan quota limit reached for {resource} ({current}/{limit_val}). Upgrade your plan or contact platform support.",
        )


def _round_money(value: Decimal | float) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _round_qty(value: Decimal | float) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP))


def _round_rate(value: Decimal | float) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))


def _iso_date(value: Any) -> str:
    if isinstance(value, (date, datetime)):
        return value.isoformat()[:10]
    return str(value)[:10]


def calculate_unit_rate_m3(
    *,
    water_cost_m3: float,
    asphalt_km_rate: float,
    non_asphalt_km_rate: float,
    pumpy_km_rate: float,
    km_asphalt: float,
    km_non_asphalt: float,
    km_pumpy: float,
) -> float:
    """
    Computes composite USD/m3 delivery rate matching client contract & subcontractor rate cards:
    water_cost_m3 + (km_asphalt * asphalt_km_rate) + (km_non_asphalt * non_asphalt_km_rate)
    + (km_pumpy * pumpy_km_rate).
    """
    rate = (
        Decimal(str(water_cost_m3))
        + Decimal(str(km_asphalt)) * Decimal(str(asphalt_km_rate))
        + Decimal(str(km_non_asphalt)) * Decimal(str(non_asphalt_km_rate))
        + Decimal(str(km_pumpy)) * Decimal(str(pumpy_km_rate))
    )
    return _round_rate(rate)


def calculate_client_revenue(delivered_m3: float, client_unit_rate_usd: float) -> float:
    return _round_money(Decimal(str(max(0.0, delivered_m3))) * Decimal(str(max(0.0, client_unit_rate_usd))))


def calculate_monthly_variance(
    *,
    planned_m3: float,
    actual_m3: float,
    monthly_budget_usd: float,
    actual_billed_usd: float,
) -> dict[str, float]:
    vol_var = Decimal(str(actual_m3)) - Decimal(str(planned_m3))
    cost_var = Decimal(str(actual_billed_usd)) - Decimal(str(monthly_budget_usd))
    pct = float(cost_var / Decimal(str(monthly_budget_usd)) * 100) if monthly_budget_usd > 0 else 0.0
    return {
        "planned_m3": _round_qty(planned_m3),
        "actual_m3": _round_qty(actual_m3),
        "volume_variance_m3": _round_qty(vol_var),
        "monthly_budget_usd": _round_money(monthly_budget_usd),
        "actual_billed_usd": _round_money(actual_billed_usd),
        "cost_variance_usd": _round_money(cost_var),
        "cost_variance_pct": round(pct, 2),
    }


def evaluate_budget_cap(*, utilized_usd: float, budget_cap_usd: Optional[float]) -> dict[str, Any]:
    if budget_cap_usd is None or budget_cap_usd <= 0:
        return {
            "utilized_usd": _round_money(utilized_usd),
            "budget_cap_usd": None,
            "utilization_pct": 0.0,
            "status": "ok",
            "warning_threshold_pct": BUDGET_WARNING_PCT,
            "hard_cap_pct": BUDGET_HARD_CAP_PCT,
            "message": "No annual budget cap configured.",
        }
    pct = round(float(Decimal(str(utilized_usd)) / Decimal(str(budget_cap_usd)) * 100), 2)
    if pct >= BUDGET_HARD_CAP_PCT:
        status = "blocked"
        message = f"Budget hard cap reached ({pct}% >= 100%). Variation Order required before additional billing."
    elif pct >= BUDGET_WARNING_PCT:
        status = "warning"
        message = f"Budget utilization warning ({pct}% >= 85%)."
    else:
        status = "ok"
        message = f"Budget utilization within normal bounds ({pct}%)."
    return {
        "utilized_usd": _round_money(utilized_usd),
        "budget_cap_usd": _round_money(budget_cap_usd),
        "utilization_pct": pct,
        "status": status,
        "warning_threshold_pct": BUDGET_WARNING_PCT,
        "hard_cap_pct": BUDGET_HARD_CAP_PCT,
        "message": message,
    }


def calculate_subcontractor_gross_cost(
    *,
    rate_type: str,
    cost_rate_usd: float,
    verified_m3: float,
    trip_count: int = 1,
) -> float:
    clean_type = str(rate_type or "per_m3").strip().lower()
    if clean_type == "per_trip":
        return _round_money(Decimal(str(max(0, trip_count))) * Decimal(str(max(0.0, cost_rate_usd))))
    return _round_money(Decimal(str(max(0.0, verified_m3))) * Decimal(str(max(0.0, cost_rate_usd))))


def calculate_subcontractor_net_payable(
    *,
    gross_amount_usd: float,
    retention_usd: float = 0.0,
    penalties_usd: float = 0.0,
    advances_usd: float = 0.0,
) -> float:
    net = (
        Decimal(str(gross_amount_usd))
        - Decimal(str(max(0.0, retention_usd)))
        - Decimal(str(max(0.0, penalties_usd)))
        - Decimal(str(max(0.0, advances_usd)))
    )
    return _round_money(max(Decimal("0"), net))


def detect_negative_margin(
    *,
    client_unit_rate_usd: float,
    cost_rate_usd: float,
    rate_type: str = "per_m3",
    verified_m3: float = 0.0,
    trip_count: int = 0,
) -> dict[str, Any]:
    if str(rate_type or "per_m3").strip().lower() == "per_trip":
        if verified_m3 > 0 and trip_count > 0:
            effective_cost = float(Decimal(str(trip_count)) * Decimal(str(cost_rate_usd)) / Decimal(str(verified_m3)))
        else:
            effective_cost = float(cost_rate_usd)
    else:
        effective_cost = float(cost_rate_usd)
    effective_cost = _round_rate(effective_cost)
    is_negative = effective_cost > float(client_unit_rate_usd) and float(client_unit_rate_usd) > 0
    return {
        "negative_margin": is_negative,
        "effective_cost_per_m3": effective_cost,
        "client_unit_rate_usd": _round_rate(client_unit_rate_usd),
        "spread_per_m3": _round_rate(Decimal(str(client_unit_rate_usd)) - Decimal(str(effective_cost))),
    }


def evaluate_frc_compliance(
    frc_ppm: Optional[float],
    *,
    min_ppm: float = DEFAULT_FRC_MIN_PPM,
    max_ppm: float = DEFAULT_FRC_MAX_PPM,
) -> dict[str, Any]:
    if frc_ppm is None:
        return {"value_ppm": None, "min_ppm": min_ppm, "max_ppm": max_ppm, "compliant": False, "status": "missing"}
    val = float(frc_ppm)
    if val < min_ppm:
        return {"value_ppm": val, "min_ppm": min_ppm, "max_ppm": max_ppm, "compliant": False, "status": "low"}
    if val > max_ppm:
        return {"value_ppm": val, "min_ppm": min_ppm, "max_ppm": max_ppm, "compliant": False, "status": "high"}
    return {"value_ppm": val, "min_ppm": min_ppm, "max_ppm": max_ppm, "compliant": True, "status": "compliant"}


def is_pod_compliant(delivery: Mapping[str, Any]) -> bool:
    waybill = str(delivery.get("waybill_no") or "").strip()
    return bool(delivery.get("pod_signed")) and len(waybill) > 0


def _pod_quarantine_reason(delivery: Mapping[str, Any]) -> Optional[str]:
    reasons: list[str] = []
    if not delivery.get("pod_signed"):
        reasons.append("Unsigned PoD (pod_signed is false)")
    if not str(delivery.get("waybill_no") or "").strip():
        reasons.append("Missing waybill_no")
    return "; ".join(reasons) if reasons else None


def _get_client_frc_bounds(tenant_db: DBAdapter, client_id: Optional[str]) -> tuple[float, float]:
    if not client_id:
        return DEFAULT_FRC_MIN_PPM, DEFAULT_FRC_MAX_PPM
    row = tenant_db.fetch_one(
        "SELECT default_frc_min_ppm, default_frc_max_ppm FROM clients WHERE client_id = :client_id",
        {"client_id": client_id},
    )
    if not row:
        return DEFAULT_FRC_MIN_PPM, DEFAULT_FRC_MAX_PPM
    return float(row["default_frc_min_ppm"]), float(row["default_frc_max_ppm"])


# ---------------------------------------------------------------------------
# 1. Public Tenant Info & White-Label Branding Sync
# ---------------------------------------------------------------------------

def get_public_tenant_info(
    tenant: Optional[Mapping[str, Any]],
    tenant_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    if tenant is None:
        return {
            "is_platform_root": True,
            "brand_name": "Water Trucking Multi-Tenant SaaS ERP",
            "colors": {
                "primary": "#1B54B2",
                "secondary": "#1E8FBC",
                "accent": "#B88B00",
            },
            "portals": ["super_admin", "onboarding"],
        }

    branding: dict[str, Any] = {}
    if tenant_db is not None:
        row = tenant_db.fetch_one("SELECT * FROM tenant_branding WHERE id = 1")
        if row:
            branding = row

    logo_url = branding.get("logo_url") or tenant.get("logo_url") or "/assets/tenant_logo.png"
    favicon_url = branding.get("favicon_url") or tenant.get("favicon_url") or logo_url
    return {
        "is_platform_root": False,
        "tenant_id": str(tenant["id"]),
        "slug": tenant["slug"],
        "subdomain": tenant["subdomain"],
        "org_name": branding.get("display_name") or tenant["org_name"],
        "logo_url": logo_url,
        "favicon_url": favicon_url,
        "colors": {
            "primary": branding.get("primary_color") or tenant.get("brand_primary", "#1B54B2"),
            "secondary": branding.get("secondary_color") or tenant.get("brand_secondary", "#1E8FBC"),
            "accent": branding.get("accent_color") or tenant.get("brand_accent", "#B88B00"),
        },
        "dark_mode_default": bool(branding.get("dark_mode_default", True)),
        "invoice_prefix_client": branding.get("invoice_prefix_client", "INV-CL-"),
        "invoice_prefix_sub": branding.get("invoice_prefix_sub", "INV-SUB-"),
        "footer_text": branding.get("footer_text"),
        "support_email": branding.get("support_email"),
        "support_phone": branding.get("support_phone"),
        "subscription_status": tenant.get("subscription_status", "active"),
        "portals": [
            {"code": "admin", "label": "Admin Portal", "path": "/admin"},
            {"code": "client", "label": "Client Portal", "path": "/client"},
            {"code": "subcontractor", "label": "Subcontractor Portal", "path": "/subcontractor"},
        ],
    }


def update_tenant_branding(
    *,
    master_db: DBAdapter,
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    payload: Mapping[str, Any],
    invalidate_cache: Optional[Callable[[dict[str, Any]], None]] = None,
) -> dict[str, Any]:
    display_name = str(payload.get("display_name", "")).strip()
    if not display_name:
        raise ServiceError(400, "display_name is required.")

    logo_url = validate_safe_url(payload.get("logo_url"), "logo_url") or tenant.get(
        "logo_url", "/assets/tenant_logo.png"
    )
    favicon_url = validate_safe_url(payload.get("favicon_url"), "favicon_url") or logo_url

    try:
        primary_color = validate_hex_color(
            str(payload.get("primary_color", "#1B54B2")), "primary_color"
        )
        secondary_color = validate_hex_color(
            str(payload.get("secondary_color", "#1E8FBC")), "secondary_color"
        )
        accent_color = validate_hex_color(
            str(payload.get("accent_color", "#B88B00")), "accent_color"
        )
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    invoice_prefix_client = str(payload.get("invoice_prefix_client", "INV-CL-")).strip() or "INV-CL-"
    invoice_prefix_sub = str(payload.get("invoice_prefix_sub", "INV-SUB-")).strip() or "INV-SUB-"
    dark_mode_default = bool(payload.get("dark_mode_default", True))
    tax_id = payload.get("tax_id")
    bank_details = payload.get("bank_details_json")
    bank_details_str = (
        json.dumps(bank_details) if isinstance(bank_details, (dict, list)) else (bank_details or "{}")
    )
    footer_text = payload.get("footer_text")
    support_email = payload.get("support_email")
    support_phone = payload.get("support_phone")
    now_iso = datetime.now(timezone.utc).isoformat()

    # 1. Update tenant_branding inside isolated tenant_<slug> DB
    existing = tenant_db.fetch_one("SELECT id FROM tenant_branding WHERE id = 1")
    if existing:
        tenant_db.execute(
            """
            UPDATE tenant_branding
            SET display_name = :display_name,
                logo_url = :logo_url,
                favicon_url = :favicon_url,
                primary_color = :primary_color,
                secondary_color = :secondary_color,
                accent_color = :accent_color,
                dark_mode_default = :dark_mode_default,
                invoice_prefix_client = :invoice_prefix_client,
                invoice_prefix_sub = :invoice_prefix_sub,
                tax_id = :tax_id,
                bank_details_json = :bank_details_json,
                footer_text = :footer_text,
                support_email = :support_email,
                support_phone = :support_phone,
                updated_at = :updated_at
            WHERE id = 1
            """,
            {
                "display_name": display_name,
                "logo_url": logo_url,
                "favicon_url": favicon_url,
                "primary_color": primary_color,
                "secondary_color": secondary_color,
                "accent_color": accent_color,
                "dark_mode_default": dark_mode_default,
                "invoice_prefix_client": invoice_prefix_client,
                "invoice_prefix_sub": invoice_prefix_sub,
                "tax_id": tax_id,
                "bank_details_json": bank_details_str,
                "footer_text": footer_text,
                "support_email": support_email,
                "support_phone": support_phone,
                "updated_at": now_iso,
            },
        )
    else:
        tenant_db.execute(
            """
            INSERT INTO tenant_branding (
                id, display_name, logo_url, favicon_url,
                primary_color, secondary_color, accent_color,
                dark_mode_default, invoice_prefix_client, invoice_prefix_sub,
                tax_id, bank_details_json, footer_text, support_email, support_phone, updated_at
            ) VALUES (
                1, :display_name, :logo_url, :favicon_url,
                :primary_color, :secondary_color, :accent_color,
                :dark_mode_default, :invoice_prefix_client, :invoice_prefix_sub,
                :tax_id, :bank_details_json, :footer_text, :support_email, :support_phone, :updated_at
            )
            """,
            {
                "display_name": display_name,
                "logo_url": logo_url,
                "favicon_url": favicon_url,
                "primary_color": primary_color,
                "secondary_color": secondary_color,
                "accent_color": accent_color,
                "dark_mode_default": dark_mode_default,
                "invoice_prefix_client": invoice_prefix_client,
                "invoice_prefix_sub": invoice_prefix_sub,
                "tax_id": tax_id,
                "bank_details_json": bank_details_str,
                "footer_text": footer_text,
                "support_email": support_email,
                "support_phone": support_phone,
                "updated_at": now_iso,
            },
        )
    tenant_db.commit()

    # 2. Sync brand metadata back to wac_platform_master.tenants
    master_db.execute(
        """
        UPDATE tenants
        SET org_name = :org_name,
            logo_url = :logo_url,
            favicon_url = :favicon_url,
            brand_primary = :brand_primary,
            brand_secondary = :brand_secondary,
            brand_accent = :brand_accent,
            updated_at = :updated_at
        WHERE slug = :slug
        """,
        {
            "org_name": display_name,
            "logo_url": logo_url,
            "favicon_url": favicon_url,
            "brand_primary": primary_color,
            "brand_secondary": secondary_color,
            "brand_accent": accent_color,
            "updated_at": now_iso,
            "slug": tenant["slug"],
        },
    )
    master_db.commit()

    # 3. Invalidate Redis cache so public tenant-info immediately reflects new branding
    if invalidate_cache is not None:
        invalidate_cache(dict(tenant))

    updated_tenant = dict(tenant)
    updated_tenant.update(
        {
            "org_name": display_name,
            "logo_url": logo_url,
            "favicon_url": favicon_url,
            "brand_primary": primary_color,
            "brand_secondary": secondary_color,
            "brand_accent": accent_color,
        }
    )
    return get_public_tenant_info(updated_tenant, tenant_db)


# ---------------------------------------------------------------------------
# 2. Authentication (Tenant-Scoped & Host-Bound)
# ---------------------------------------------------------------------------

def authenticate_tenant_user(
    *,
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    incoming_host: str,
    email: str,
    password: str,
    mfa_code: Optional[str] = None,
    selected_portal: Optional[str] = None,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    from auth import verify_totp_code
    import wts_five_portal_service as wts_svc

    clean_email = (email or "").strip().lower()
    if not clean_email or not password or not str(password).strip():
        raise ServiceError(401, "Invalid email or password.")

    try:
        user = tenant_db.fetch_one(
            """
            SELECT id, email, password_hash, full_name, role, org_name, is_active, status,
                   phone, is_party_admin, onboarding_status,
                   vendor_id, client_id, subcontractor_id, source_id, beneficiary_id,
                   mfa_enabled, mfa_secret, require_mfa, must_change_password, session_version,
                   last_login_at
            FROM users
            WHERE lower(email) = :email
            """,
            {"email": clean_email},
        )
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        user = tenant_db.fetch_one(
            "SELECT * FROM users WHERE lower(email) = :email",
            {"email": clean_email},
        )

    if not user:
        raise ServiceError(401, "Invalid email or password.")

    stored_hash = str(user.get("password_hash") or "")
    if not stored_hash.startswith("scrypt$") or not verify_password_scrypt(password, stored_hash):
        raise ServiceError(401, "Invalid email or password.")

    user_status = str(user.get("status") or ("active" if user.get("is_active") else "suspended")).strip().lower()
    if not user.get("is_active") or user_status != "active":
        try:
            wts_svc.log_access_audit(
                tenant_db,
                tenant_id=str(tenant["id"]),
                actor={"sub": str(user["id"]), "role": str(user["role"])},
                action="auth.login_denied",
                resource_type="user",
                resource_id=str(user["id"]),
                outcome="denied",
                reason=f"Login blocked for {user_status} account.",
                ip_address=ip_address,
            )
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass
        raise ServiceError(403, f"Account is {user_status}. Contact your workspace administrator.")

    canonical_role = normalize_role(str(user["role"]))
    expected_host_role = infer_portal_role_from_host(incoming_host)
    if expected_host_role is not None and canonical_role != expected_host_role:
        try:
            wts_svc.log_access_audit(
                tenant_db,
                tenant_id=str(tenant["id"]),
                actor={"sub": str(user["id"]), "role": canonical_role},
                action="auth.login_denied",
                resource_type="user",
                resource_id=str(user["id"]),
                target_role=expected_host_role,
                outcome="denied",
                reason=f"Host '{incoming_host}' permits only '{expected_host_role}', not '{canonical_role}'.",
                ip_address=ip_address,
            )
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass
        raise ServiceError(
            403,
            f"Portal subdomain mismatch: host '{incoming_host}' permits only '{expected_host_role}'.",
        )

    if selected_portal:
        wanted_role = normalize_role(str(selected_portal))
        if wanted_role and canonical_role != wanted_role:
            try:
                wts_svc.log_access_audit(
                    tenant_db,
                    tenant_id=str(tenant["id"]),
                    actor={"sub": str(user["id"]), "role": canonical_role},
                    action="auth.login_denied",
                    resource_type="user",
                    resource_id=str(user["id"]),
                    target_role=wanted_role,
                    outcome="denied",
                    reason=f"Account role '{canonical_role}' attempted login to '{wanted_role}'.",
                    ip_address=ip_address,
                )
            except Exception:
                try:
                    tenant_db.rollback()
                except Exception:
                    pass
            raise ServiceError(
                403,
                f"Portal access denied: account role '{canonical_role}' cannot enter '{wanted_role}'.",
            )

    mfa_enabled = bool(user.get("mfa_enabled")) and bool(user.get("mfa_secret"))
    if mfa_enabled:
        if not (mfa_code or "").strip():
            raise ServiceError(401, "MFA verification code required.")
        if not verify_totp_code(str(user["mfa_secret"]), mfa_code):
            raise ServiceError(401, "Invalid MFA verification code.")

    user_sv = int(user.get("session_version") or 1)
    profile_sv = 1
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
                {"uid": str(user["id"]), "tid": str(tenant["id"])},
            )
            if prof and prof.get("session_version") is not None:
                profile_sv = int(prof["session_version"])
    except Exception:
        if getattr(tenant_db, "is_sqlalchemy", False):
            try:
                tenant_db.rollback()
            except Exception:
                pass
    effective_sv = max(user_sv, profile_sv)

    must_change_password = bool(user.get("must_change_password", False))
    require_mfa = bool(user.get("require_mfa", False))

    if "last_login_at" in user:
        try:
            tenant_db.execute(
                "UPDATE users SET last_login_at = :now WHERE id = :uid",
                {"now": datetime.now(timezone.utc).isoformat(), "uid": str(user["id"])},
            )
            tenant_db.commit()
        except Exception:
            if getattr(tenant_db, "is_sqlalchemy", False):
                try:
                    tenant_db.rollback()
                except Exception:
                    pass

    try:
        wts_svc.log_access_audit(
            tenant_db,
            tenant_id=str(tenant["id"]),
            actor={"sub": str(user["id"]), "role": canonical_role},
            action="auth.login",
            resource_type="user",
            resource_id=str(user["id"]),
            target_role=canonical_role,
            outcome="allowed",
            reason=f"Signed in on {incoming_host}",
            ip_address=ip_address,
            metadata={"host": incoming_host, "mfa_verified": mfa_enabled, "must_change_password": must_change_password},
        )
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    token = create_host_bound_token(
        user_id=str(user["id"]),
        email=str(user["email"]),
        full_name=str(user["full_name"]),
        role=str(user["role"]),
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        host=incoming_host,
        vendor_id=user.get("vendor_id"),
        client_id=user.get("client_id"),
        subcontractor_id=user.get("subcontractor_id"),
        source_id=user.get("source_id"),
        beneficiary_id=user.get("beneficiary_id"),
        session_version=effective_sv,
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "must_change_password": must_change_password,
        "mfa_required_setup": require_mfa and not mfa_enabled,
        "user": {
            "id": str(user["id"]),
            "email": user["email"],
            "full_name": user["full_name"],
            "role": user["role"],
            "canonical_role": canonical_role,
            "org_name": user["org_name"],
            "phone": str(user["phone"]) if user.get("phone") else None,
            "is_party_admin": bool(user.get("is_party_admin", False)),
            "onboarding_status": str(user.get("onboarding_status") or "approved"),
            "tenant_id": str(tenant["id"]),
            "tenant_slug": tenant["slug"],
            "host": incoming_host,
            "status": user_status,
            "is_active": True,
            "must_change_password": must_change_password,
            "mfa_enabled": mfa_enabled,
            "require_mfa": require_mfa,
            "session_version": effective_sv,
            "vendor_id": str(user["vendor_id"]) if user.get("vendor_id") else None,
            "client_id": str(user["client_id"]) if user.get("client_id") else None,
            "subcontractor_id": str(user["subcontractor_id"]) if user.get("subcontractor_id") else None,
            "source_id": str(user["source_id"]) if user.get("source_id") else None,
            "beneficiary_id": user.get("beneficiary_id"),
        },
    }


# ---------------------------------------------------------------------------
# 2B. Generic Clients, Contracts & Subcontractors Master Registries
# ---------------------------------------------------------------------------

def list_clients(tenant_db: DBAdapter, *, status: Optional[str] = None) -> list[dict[str, Any]]:
    if status:
        return tenant_db.fetch_all(
            "SELECT * FROM clients WHERE status = :status ORDER BY client_code ASC",
            {"status": status},
        )
    return tenant_db.fetch_all("SELECT * FROM clients ORDER BY client_code ASC")


def create_client(
    tenant_db: DBAdapter, *, tenant_id: str, payload: Mapping[str, Any]
) -> dict[str, Any]:
    client_code = str(payload.get("client_code", "")).strip().upper()
    client_name = str(payload.get("client_name", "")).strip()
    if not client_code or not client_name:
        raise ServiceError(400, "client_code and client_name are required.")
    frc_min = float(payload.get("default_frc_min_ppm", DEFAULT_FRC_MIN_PPM))
    frc_max = float(payload.get("default_frc_max_ppm", DEFAULT_FRC_MAX_PPM))
    if frc_min < 0 or frc_max > 5.0 or frc_max < frc_min:
        raise ServiceError(400, "default_frc_min_ppm / default_frc_max_ppm must satisfy 0 <= min <= max <= 5.0.")
    client_id = str(payload.get("client_id") or uuid.uuid4())
    dup = tenant_db.fetch_one(
        "SELECT client_id FROM clients WHERE tenant_id = :tid AND upper(client_code) = :code",
        {"tid": tenant_id, "code": client_code},
    )
    if dup:
        raise ServiceError(409, f"Client code '{client_code}' already exists in this tenant.")
    tenant_db.execute(
        """
        INSERT INTO clients (
            client_id, tenant_id, client_code, client_name, currency,
            default_frc_min_ppm, default_frc_max_ppm, status
        ) VALUES (
            :client_id, :tenant_id, :client_code, :client_name, :currency,
            :frc_min, :frc_max, :status
        )
        """,
        {
            "client_id": client_id,
            "tenant_id": tenant_id,
            "client_code": client_code,
            "client_name": client_name,
            "currency": str(payload.get("currency", "USD")).strip().upper() or "USD",
            "frc_min": frc_min,
            "frc_max": frc_max,
            "status": str(payload.get("status", "active")).strip().lower() or "active",
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM clients WHERE client_id = :id", {"id": client_id}) or {}


def update_client(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    client_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT * FROM clients WHERE client_id = :cid AND tenant_id = :tid",
        {"cid": client_id, "tid": tenant_id},
    )
    if not existing:
        raise ServiceError(404, f"Client '{client_id}' not found.")
    client_name = str(payload.get("client_name", existing["client_name"])).strip()
    if not client_name:
        raise ServiceError(400, "client_name cannot be empty.")
    currency = str(payload.get("currency", existing.get("currency") or "USD")).strip().upper() or "USD"
    frc_min = float(payload.get("default_frc_min_ppm", existing.get("default_frc_min_ppm") or DEFAULT_FRC_MIN_PPM))
    frc_max = float(payload.get("default_frc_max_ppm", existing.get("default_frc_max_ppm") or DEFAULT_FRC_MAX_PPM))
    if frc_min < 0 or frc_max > 5.0 or frc_max < frc_min:
        raise ServiceError(400, "default_frc_min_ppm / default_frc_max_ppm must satisfy 0 <= min <= max <= 5.0.")
    status = str(payload.get("status", existing.get("status") or "active")).strip().lower()
    if status not in ("active", "inactive", "archived"):
        raise ServiceError(400, "status must be 'active', 'inactive', or 'archived'.")
    tenant_db.execute(
        """
        UPDATE clients
        SET client_name = :name,
            currency = :currency,
            default_frc_min_ppm = :frc_min,
            default_frc_max_ppm = :frc_max,
            status = :status
        WHERE client_id = :cid AND tenant_id = :tid
        """,
        {
            "name": client_name,
            "currency": currency,
            "frc_min": frc_min,
            "frc_max": frc_max,
            "status": status,
            "cid": client_id,
            "tid": tenant_id,
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM clients WHERE client_id = :cid", {"cid": client_id}) or {}


def deactivate_client(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    client_id: str,
) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT * FROM clients WHERE client_id = :cid AND tenant_id = :tid",
        {"cid": client_id, "tid": tenant_id},
    )
    if not existing:
        raise ServiceError(404, f"Client '{client_id}' not found.")
    try:
        open_inv = tenant_db.fetch_one(
            "SELECT COUNT(*) AS c FROM client_invoices WHERE client_id = :cid AND status IN ('issued', 'partially_paid')",
            {"cid": client_id},
        )
        if int((open_inv or {}).get("c") or 0) > 0:
            raise ServiceError(
                409,
                "Cannot deactivate client while open/unpaid client invoices exist. Settle or void invoices first.",
            )
    except ServiceError:
        raise
    except Exception:
        pass
    tenant_db.execute(
        "UPDATE clients SET status = 'inactive' WHERE client_id = :cid AND tenant_id = :tid",
        {"cid": client_id, "tid": tenant_id},
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM clients WHERE client_id = :cid", {"cid": client_id}) or {}


def list_contracts(
    tenant_db: DBAdapter,
    *,
    client_id: Optional[str] = None,
    status: Optional[str] = None,
) -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if client_id:
        clauses.append("c.client_id = :client_id")
        params["client_id"] = client_id
    if status:
        clauses.append("c.status = :status")
        params["status"] = status
    where_sql = " AND ".join(clauses)
    return tenant_db.fetch_all(
        f"""
        SELECT c.*, cl.client_code, cl.client_name
        FROM contracts c
        LEFT JOIN clients cl ON cl.client_id = c.client_id
        WHERE {where_sql}
        ORDER BY c.contract_ref ASC
        """,
        params,
    )


def create_contract(
    tenant_db: DBAdapter, *, tenant_id: str, payload: Mapping[str, Any]
) -> dict[str, Any]:
    client_id = str(payload.get("client_id", "")).strip()
    contract_ref = str(payload.get("contract_ref", "")).strip()
    contract_name = str(payload.get("contract_name", "")).strip()
    if not client_id or not contract_ref or not contract_name:
        raise ServiceError(400, "client_id, contract_ref, and contract_name are required.")
    cap = payload.get("annual_budget_cap_usd")
    if cap is not None and float(cap) < 0:
        raise ServiceError(400, "annual_budget_cap_usd must be >= 0.")
    contract_id = str(payload.get("contract_id") or uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO contracts (
            contract_id, tenant_id, client_id, contract_ref, contract_name,
            currency, annual_budget_cap_usd, start_date, valid_until, is_locked, status
        ) VALUES (
            :contract_id, :tenant_id, :client_id, :contract_ref, :contract_name,
            :currency, :cap, :start_date, :valid_until, :is_locked, :status
        )
        """,
        {
            "contract_id": contract_id,
            "tenant_id": tenant_id,
            "client_id": client_id,
            "contract_ref": contract_ref,
            "contract_name": contract_name,
            "currency": str(payload.get("currency", "USD")).strip().upper() or "USD",
            "cap": float(cap) if cap is not None else None,
            "start_date": _iso_date(payload["start_date"]) if payload.get("start_date") else None,
            "valid_until": _iso_date(payload["valid_until"]) if payload.get("valid_until") else None,
            "is_locked": bool(payload.get("is_locked", True)),
            "status": str(payload.get("status", "active")).strip().lower() or "active",
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM contracts WHERE contract_id = :id", {"id": contract_id}) or {}


def list_subcontractors(tenant_db: DBAdapter, *, status: Optional[str] = None) -> list[dict[str, Any]]:
    if status:
        return tenant_db.fetch_all(
            "SELECT * FROM subcontractors WHERE status = :status ORDER BY vendor_code ASC",
            {"status": status},
        )
    return tenant_db.fetch_all("SELECT * FROM subcontractors ORDER BY vendor_code ASC")


def create_subcontractor(
    tenant_db: DBAdapter, *, tenant_id: str, payload: Mapping[str, Any]
) -> dict[str, Any]:
    vendor_code = str(payload.get("vendor_code", "")).strip().upper()
    vendor_name = str(payload.get("vendor_name", "")).strip()
    if not vendor_code or not vendor_name:
        raise ServiceError(400, "vendor_code and vendor_name are required.")
    subcontractor_id = str(payload.get("subcontractor_id") or uuid.uuid4())
    dup_sub = tenant_db.fetch_one(
        "SELECT subcontractor_id FROM subcontractors WHERE tenant_id = :tid AND upper(vendor_code) = :code",
        {"tid": tenant_id, "code": vendor_code},
    )
    if dup_sub:
        raise ServiceError(409, f"Subcontractor vendor_code '{vendor_code}' already exists in this tenant.")
    bank_raw = payload.get("bank_details", {})
    bank_str = json.dumps(bank_raw) if isinstance(bank_raw, (dict, list)) else (str(bank_raw) if bank_raw else "{}")
    tenant_db.execute(
        """
        INSERT INTO subcontractors (
            subcontractor_id, tenant_id, user_id, vendor_code, vendor_name,
            contact_person, phone, bank_details, tax_id, status
        ) VALUES (
            :subcontractor_id, :tenant_id, :user_id, :vendor_code, :vendor_name,
            :contact_person, :phone, :bank_details, :tax_id, :status
        )
        """,
        {
            "subcontractor_id": subcontractor_id,
            "tenant_id": tenant_id,
            "user_id": payload.get("user_id"),
            "vendor_code": vendor_code,
            "vendor_name": vendor_name,
            "contact_person": payload.get("contact_person"),
            "phone": payload.get("phone"),
            "bank_details": bank_str,
            "tax_id": payload.get("tax_id"),
            "status": str(payload.get("status", "active")).strip().lower() or "active",
        },
    )
    tenant_db.commit()
    return (
        tenant_db.fetch_one(
            "SELECT * FROM subcontractors WHERE subcontractor_id = :id", {"id": subcontractor_id}
        )
        or {}
    )


def update_subcontractor(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    subcontractor_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT * FROM subcontractors WHERE subcontractor_id = :sid AND tenant_id = :tid",
        {"sid": subcontractor_id, "tid": tenant_id},
    )
    if not existing:
        raise ServiceError(404, f"Subcontractor '{subcontractor_id}' not found.")
    vendor_name = str(payload.get("vendor_name", existing["vendor_name"])).strip()
    if not vendor_name:
        raise ServiceError(400, "vendor_name cannot be empty.")
    status = str(payload.get("status", existing.get("status") or "active")).strip().lower()
    if status not in ("active", "inactive", "suspended"):
        raise ServiceError(400, "status must be 'active', 'inactive', or 'suspended'.")
    bank_raw = payload.get("bank_details", existing.get("bank_details") or "{}")
    bank_str = json.dumps(bank_raw) if isinstance(bank_raw, (dict, list)) else (str(bank_raw) if bank_raw else "{}")
    tenant_db.execute(
        """
        UPDATE subcontractors
        SET vendor_name = :name,
            contact_person = :contact,
            phone = :phone,
            bank_details = :bank,
            tax_id = :tax_id,
            status = :status
        WHERE subcontractor_id = :sid AND tenant_id = :tid
        """,
        {
            "name": vendor_name,
            "contact": payload.get("contact_person", existing.get("contact_person")),
            "phone": payload.get("phone", existing.get("phone")),
            "bank": bank_str,
            "tax_id": payload.get("tax_id", existing.get("tax_id")),
            "status": status,
            "sid": subcontractor_id,
            "tid": tenant_id,
        },
    )
    tenant_db.commit()
    return (
        tenant_db.fetch_one("SELECT * FROM subcontractors WHERE subcontractor_id = :sid", {"sid": subcontractor_id})
        or {}
    )


def deactivate_subcontractor(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    subcontractor_id: str,
) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT * FROM subcontractors WHERE subcontractor_id = :sid AND tenant_id = :tid",
        {"sid": subcontractor_id, "tid": tenant_id},
    )
    if not existing:
        raise ServiceError(404, f"Subcontractor '{subcontractor_id}' not found.")
    try:
        open_sub_inv = tenant_db.fetch_one(
            "SELECT COUNT(*) AS c FROM subcontractor_invoices WHERE subcontractor_id = :sid AND status IN ('approved', 'partially_paid')",
            {"sid": subcontractor_id},
        )
        if int((open_sub_inv or {}).get("c") or 0) > 0:
            raise ServiceError(
                409,
                "Cannot deactivate subcontractor while approved/unpaid payment certificates exist.",
            )
    except ServiceError:
        raise
    except Exception:
        pass
    tenant_db.execute(
        "UPDATE subcontractors SET status = 'inactive' WHERE subcontractor_id = :sid AND tenant_id = :tid",
        {"sid": subcontractor_id, "tid": tenant_id},
    )
    tenant_db.commit()
    return (
        tenant_db.fetch_one("SELECT * FROM subcontractors WHERE subcontractor_id = :sid", {"sid": subcontractor_id})
        or {}
    )


# ---------------------------------------------------------------------------
# 3. Locked Contract/LTA Rates & Health Facilities
# ---------------------------------------------------------------------------

def list_lta_rates(
    tenant_db: DBAdapter,
    *,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    include_deleted: bool = False,
) -> list[dict[str, Any]]:
    clauses = ["1=1"] if include_deleted else ["deleted_at IS NULL"]
    params: dict[str, Any] = {}
    if client_id:
        clauses.append("client_id = :client_id")
        params["client_id"] = client_id
    if contract_id:
        clauses.append("contract_id = :contract_id")
        params["contract_id"] = contract_id
    where_sql = " AND ".join(clauses)
    rows = tenant_db.fetch_all(
        f"""
        SELECT id, client_id, contract_id, rate_code, hub_fo, governorate, district,
               destination, distance_band_km, truck_capacity_m3, lookup_key,
               client_unit_rate_usd, water_cost_m3, asphalt_km_rate,
               non_asphalt_km_rate, pumpy_km_rate, lta_ref, effective_date, valid_until, is_locked, deleted_at
        FROM lta_rates
        WHERE {where_sql}
        ORDER BY id ASC
        """,
        params,
    )
    for row in rows:
        row["is_locked"] = bool(row.get("is_locked", False))
        row["valid_until"] = _iso_date(row["valid_until"]) if row.get("valid_until") else None
        if row.get("effective_date"):
            row["effective_date"] = _iso_date(row["effective_date"])
        if row.get("deleted_at"):
            row["deleted_at"] = str(row["deleted_at"])
    return rows


def create_lta_rate(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    active_locks = wb_svc.list_workbook_locks(tenant_db)
    wb_svc.assert_workbook_target_unlocked(
        active_locks,
        sheet_key="unicef_lta_rates",
        row_ids=[],
        col_keys=list(payload.keys()),
    )
    saved = wb_svc.upsert_lta_reference_rate(tenant_db, actor, payload, autocommit=False)
    if saved.get("id") is not None:
        wb_svc.recalculate_budget_lines_for_lta(tenant_db, [int(saved["id"])])
    tenant_db.commit()
    return saved


def update_lta_rate(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    rate_id: int,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    existing = tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(rate_id)})
    if not existing:
        raise ServiceError(404, f"Contract rate row #{rate_id} not found.")
    active_locks = wb_svc.list_workbook_locks(tenant_db)
    wb_svc.assert_workbook_target_unlocked(
        active_locks,
        sheet_key="unicef_lta_rates",
        row_ids=[str(rate_id)],
        col_keys=[k for k in payload.keys() if k != "id"],
    )
    merged = {**dict(payload), "id": int(rate_id)}
    saved = wb_svc.upsert_lta_reference_rate(tenant_db, actor, merged, autocommit=False)
    wb_svc.recalculate_budget_lines_for_lta(tenant_db, [int(rate_id)])
    tenant_db.commit()
    return saved


def delete_lta_rate(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    rate_id: int,
    reason: str = "",
) -> dict[str, Any]:
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    active_locks = wb_svc.list_workbook_locks(tenant_db)
    wb_svc.assert_workbook_target_unlocked(
        active_locks,
        sheet_key="unicef_lta_rates",
        row_ids=[str(rate_id)],
        col_keys=[],
    )
    return wb_svc.soft_delete_workbook_entity(
        tenant_db,
        actor,
        entity_type="lta_rate",
        entity_id=int(rate_id),
        reason=reason or "Deleted from Client Contract Rate Card",
        autocommit=True,
        unlock_reference_rates=True,
    )


def list_facilities(
    tenant_db: DBAdapter,
    *,
    include_lta_rates: bool = True,
    subcontractor_id: Optional[str] = None,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    include_deleted: bool = False,
) -> list[dict[str, Any]]:
    active_flag = "TRUE" if tenant_db.is_sqlalchemy else "1"
    if subcontractor_id is not None:
        clauses = ["sr.subcontractor_id = :sub_id"]
        if not include_deleted:
            clauses.append(f"hf.is_active = {active_flag}")
            clauses.append("hf.deleted_at IS NULL")
            clauses.append("sr.deleted_at IS NULL")
        params: dict[str, Any] = {"sub_id": subcontractor_id}
        if client_id:
            clauses.append("hf.client_id = :client_id")
            params["client_id"] = client_id
        if contract_id:
            clauses.append("hf.contract_id = :contract_id")
            params["contract_id"] = contract_id
        where_sql = " AND ".join(clauses)
        # Subcontractor only sees assigned facilities with their own agreed rates (never client rates)
        sql_sub = f"""
            SELECT hf.id, hf.client_id, hf.contract_id, hf.facility_code,
                   hf.name, hf.hub_fo, hf.hub_fo_other, hf.governorate, hf.district,
                   hf.destination, hf.category, hf.daily_target_m3, hf.monthly_cap_m3,
                   hf.monthly_liters, hf.duration_months,
                   hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy, hf.road_type_other,
                   hf.is_active, hf.deleted_at,
                   sr.cost_rate_usd, sr.rate_type,
                   sr.water_cost_m3 AS sub_water_cost_m3,
                   sr.asphalt_km_rate AS sub_asphalt_km_rate,
                   sr.non_asphalt_km_rate AS sub_non_asphalt_km_rate,
                   sr.pumpy_km_rate AS sub_pumpy_km_rate
            FROM health_facilities hf
            JOIN subcontractor_rates sr ON sr.facility_id = hf.id
            WHERE {where_sql}
            ORDER BY hf.id ASC
        """
        try:
            return tenant_db.fetch_all(sql_sub, params)
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass
            fb_clauses = [c for c in clauses if "deleted_at" not in c]
            fb_sql = sql_sub.replace(", hf.deleted_at", "").replace(where_sql, " AND ".join(fb_clauses) or "1=1")
            return tenant_db.fetch_all(fb_sql, params)

    clauses = ["1=1"]
    if not include_deleted:
        clauses.append("hf.deleted_at IS NULL")
        clauses.append(f"hf.is_active = {active_flag}")
    params = {}
    if client_id:
        clauses.append("hf.client_id = :client_id")
        params["client_id"] = client_id
    if contract_id:
        clauses.append("hf.contract_id = :contract_id")
        params["contract_id"] = contract_id
    where_sql = " AND ".join(clauses)

    if include_lta_rates:
        sql_lta = f"""
            SELECT hf.id, hf.client_id, hf.contract_id, hf.facility_code,
                   hf.name, hf.hub_fo, hf.hub_fo_other, hf.governorate, hf.district,
                   hf.destination, hf.category, hf.assigned_rate_code,
                   hf.lta_rate_id, hf.daily_target_m3, hf.monthly_cap_m3,
                   hf.monthly_liters, hf.duration_months,
                   hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy, hf.road_type_other,
                   hf.is_active, hf.deleted_at,
                   lr.rate_code,
                   lr.lookup_key AS lta_lookup_key,
                   lr.client_unit_rate_usd,
                   lr.water_cost_m3 AS lta_water_cost_m3,
                   lr.asphalt_km_rate AS lta_asphalt_km_rate,
                   lr.non_asphalt_km_rate AS lta_non_asphalt_km_rate,
                   lr.pumpy_km_rate AS lta_pumpy_km_rate,
                   lr.lta_ref, lr.valid_until
            FROM health_facilities hf
            LEFT JOIN lta_rates lr ON lr.id = hf.lta_rate_id
            WHERE {where_sql}
            ORDER BY hf.id ASC
        """
        try:
            rows = tenant_db.fetch_all(sql_lta, params)
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass
            fb_clauses = [c for c in clauses if "deleted_at" not in c]
            fb_sql = sql_lta.replace(", hf.deleted_at", "").replace(where_sql, " AND ".join(fb_clauses) or "1=1")
            rows = tenant_db.fetch_all(fb_sql, params)
        for row in rows:
            if row.get("lta_water_cost_m3") is not None:
                row["lta_unit_rate_m3"] = calculate_unit_rate_m3(
                    water_cost_m3=row["lta_water_cost_m3"],
                    asphalt_km_rate=row["lta_asphalt_km_rate"],
                    non_asphalt_km_rate=row["lta_non_asphalt_km_rate"],
                    pumpy_km_rate=row["lta_pumpy_km_rate"],
                    km_asphalt=row["km_asphalt"],
                    km_non_asphalt=row["km_non_asphalt"],
                    km_pumpy=row["km_pumpy"],
                )
            elif row.get("client_unit_rate_usd") is not None:
                row["lta_unit_rate_m3"] = _round_rate(float(row["client_unit_rate_usd"]))
        return rows

    sql_plain = f"""
        SELECT hf.id, hf.client_id, hf.contract_id, hf.facility_code,
               hf.name, hf.hub_fo, hf.hub_fo_other, hf.governorate, hf.district,
               hf.destination, hf.category, hf.daily_target_m3, hf.monthly_cap_m3,
               hf.monthly_liters, hf.duration_months,
               hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy, hf.road_type_other, hf.is_active, hf.deleted_at
        FROM health_facilities hf
        WHERE {where_sql}
        ORDER BY hf.id ASC
    """
    try:
        return tenant_db.fetch_all(sql_plain, params)
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fb_clauses = [c for c in clauses if "deleted_at" not in c]
        fb_sql = sql_plain.replace(", hf.deleted_at", "").replace(where_sql, " AND ".join(fb_clauses) or "1=1")
        return tenant_db.fetch_all(fb_sql, params)


CLIENT_FORBIDDEN_FACILITY_FIELDS: frozenset[str] = frozenset(
    {
        "km_asphalt",
        "km_non_asphalt",
        "km_pumpy",
        "road_type_other",
        "water_cost_m3",
        "asphalt_km_rate",
        "non_asphalt_km_rate",
        "pumpy_km_rate",
        "client_unit_rate_usd",
        "lta_unit_rate_m3",
        "contract_budget_usd",
        "total_usd",
    }
)
LOCKED_LTA_OVERRIDE_FIELDS: frozenset[str] = frozenset(
    {
        "water_cost_m3",
        "asphalt_km_rate",
        "non_asphalt_km_rate",
        "pumpy_km_rate",
        "client_unit_rate_usd",
        "lta_unit_rate_m3",
        "contract_budget_usd",
        "total_usd",
    }
)


def assert_v9_facility_field_permissions(role: str, payload: Mapping[str, Any]) -> None:
    """
    Enforces the WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx party field matrix:
    - Client (WHO): may edit facility name, hub_fo/destination (locked 28), monthly_liters, duration_months;
      strictly HTTP 403 on WAC road distances (km_asphalt/km_non_asphalt/km_pumpy) and locked LTA rates/totals.
    - Vendor Admin (WAC): may edit road distances & facility assignments;
      strictly HTTP 403 on direct overrides of locked UNICEF LTA Rates (LRPS-9176019) or auto-calculated totals.
    """
    canon = normalize_role(role)
    supplied = {k for k, v in payload.items() if v is not None}
    if canon in ("client_portal", "client", "client_who"):
        blocked = sorted(supplied & CLIENT_FORBIDDEN_FACILITY_FIELDS)
        if blocked:
            raise ServiceError(
                403,
                f"Role 'client' cannot edit Vendor road distances or locked LTA/calculated fields: {', '.join(blocked)}.",
            )
    else:
        blocked = sorted(supplied & LOCKED_LTA_OVERRIDE_FIELDS)
        if blocked:
            raise ServiceError(
                403,
                f"Locked UNICEF LTA Rates (LRPS-9176019) and auto-calculated totals cannot be manually overridden ({', '.join(blocked)}). Submit a formal audited amendment instead.",
            )


def create_facility(
    tenant_db: DBAdapter,
    payload: Mapping[str, Any],
    *,
    actor_role: str = "vendor_admin",
) -> dict[str, Any]:
    assert_v9_facility_field_permissions(actor_role, payload)
    name = str(payload.get("name", "")).strip()
    hub_fo = str(payload.get("hub_fo", "")).strip()
    destination = str(payload.get("destination", "")).strip()
    hub_fo_other = payload.get("hub_fo_other")
    if not name or not hub_fo or not destination:
        raise ServiceError(400, "name, hub_fo, and destination are required.")
    if hub_fo.lower() == "other" and not (hub_fo_other and str(hub_fo_other).strip()):
        raise ServiceError(400, "hub_fo_other is required when hub_fo is 'other'.")

    monthly_liters = int(payload.get("monthly_liters", 0))
    duration_months = int(payload.get("duration_months", 0))
    if monthly_liters <= 0 or duration_months <= 0:
        raise ServiceError(400, "monthly_liters and duration_months must be > 0.")

    is_client_actor = normalize_role(actor_role) in ("client_portal", "client", "client_who")
    km_asphalt = 0.0 if is_client_actor else float(payload.get("km_asphalt", 0))
    km_non_asphalt = 0.0 if is_client_actor else float(payload.get("km_non_asphalt", 0))
    km_pumpy = 0.0 if is_client_actor else float(payload.get("km_pumpy", 0))
    if km_asphalt < 0 or km_non_asphalt < 0 or km_pumpy < 0:
        raise ServiceError(400, "Distance km values must be >= 0.")

    lta_rate_id = payload.get("lta_rate_id")
    if lta_rate_id is None:
        matched = tenant_db.fetch_one(
            "SELECT id FROM lta_rates WHERE hub_fo = :hub_fo AND destination = :destination AND deleted_at IS NULL",
            {"hub_fo": hub_fo, "destination": destination},
        )
        if matched:
            lta_rate_id = matched["id"]
    if is_client_actor and lta_rate_id is None:
        has_any_rates = tenant_db.fetch_one("SELECT id FROM lta_rates WHERE deleted_at IS NULL LIMIT 1")
        if has_any_rates:
            raise ServiceError(
                400,
                f"Destination '{hub_fo} | {destination}' is not in the configured Client Contract Rate Card.",
            )

    tenant_db.execute(
        """
        INSERT INTO health_facilities (
            client_id, contract_id, facility_code,
            name, hub_fo, hub_fo_other, governorate, district, destination,
            category, assigned_rate_code, lta_rate_id,
            daily_target_m3, monthly_cap_m3, monthly_liters, duration_months,
            km_asphalt, km_non_asphalt, km_pumpy, road_type_other, is_active
        ) VALUES (
            :client_id, :contract_id, :facility_code,
            :name, :hub_fo, :hub_fo_other, :governorate, :district, :destination,
            :category, :assigned_rate_code, :lta_rate_id,
            :daily_target_m3, :monthly_cap_m3, :monthly_liters, :duration_months,
            :km_asphalt, :km_non_asphalt, :km_pumpy, :road_type_other, TRUE
        )
        """,
        {
            "client_id": payload.get("client_id"),
            "contract_id": payload.get("contract_id"),
            "facility_code": payload.get("facility_code"),
            "name": name,
            "hub_fo": hub_fo,
            "hub_fo_other": hub_fo_other.strip() if isinstance(hub_fo_other, str) else None,
            "governorate": payload.get("governorate"),
            "district": payload.get("district"),
            "destination": destination,
            "category": payload.get("category"),
            "assigned_rate_code": payload.get("assigned_rate_code"),
            "lta_rate_id": lta_rate_id,
            "daily_target_m3": payload.get("daily_target_m3"),
            "monthly_cap_m3": payload.get("monthly_cap_m3"),
            "monthly_liters": monthly_liters,
            "duration_months": duration_months,
            "km_asphalt": km_asphalt,
            "km_non_asphalt": km_non_asphalt,
            "km_pumpy": km_pumpy,
            "road_type_other": payload.get("road_type_other"),
        },
    )
    tenant_db.commit()
    created = tenant_db.fetch_one(
        "SELECT * FROM health_facilities WHERE name = :name ORDER BY id DESC LIMIT 1",
        {"name": name},
    )
    return created or {}


def update_facility(
    tenant_db: DBAdapter,
    facility_id: int,
    payload: Mapping[str, Any],
    *,
    actor_role: str = "vendor_admin",
) -> dict[str, Any]:
    assert_v9_facility_field_permissions(actor_role, payload)
    existing = tenant_db.fetch_one(
        "SELECT * FROM health_facilities WHERE id = :id", {"id": facility_id}
    )
    if not existing:
        raise ServiceError(404, f"Facility {facility_id} not found.")

    is_client_actor = normalize_role(actor_role) in ("client_portal", "client", "client_who")
    next_hub = str(payload.get("hub_fo", existing["hub_fo"])).strip()
    next_dest = str(payload.get("destination", existing["destination"])).strip()
    next_lta_id = payload.get("lta_rate_id", existing.get("lta_rate_id"))
    if ("hub_fo" in payload or "destination" in payload) and "lta_rate_id" not in payload:
        matched = tenant_db.fetch_one(
            "SELECT id FROM lta_rates WHERE hub_fo = :hub_fo AND destination = :destination",
            {"hub_fo": next_hub, "destination": next_dest},
        )
        if matched:
            next_lta_id = matched["id"]
        elif is_client_actor:
            raise ServiceError(
                400,
                f"Destination '{next_hub} | {next_dest}' is not in the 28 locked UNICEF LTA destinations.",
            )

    merged = {
        "id": facility_id,
        "name": str(payload.get("name", existing["name"])).strip(),
        "hub_fo": next_hub,
        "hub_fo_other": payload.get("hub_fo_other", existing.get("hub_fo_other")),
        "destination": next_dest,
        "lta_rate_id": next_lta_id,
        "monthly_liters": int(payload.get("monthly_liters", existing["monthly_liters"])),
        "duration_months": int(payload.get("duration_months", existing["duration_months"])),
        "km_asphalt": float(existing["km_asphalt"]) if is_client_actor else float(payload.get("km_asphalt", existing["km_asphalt"])),
        "km_non_asphalt": float(existing["km_non_asphalt"]) if is_client_actor else float(payload.get("km_non_asphalt", existing["km_non_asphalt"])),
        "km_pumpy": float(existing["km_pumpy"]) if is_client_actor else float(payload.get("km_pumpy", existing["km_pumpy"])),
        "road_type_other": existing.get("road_type_other") if is_client_actor else payload.get("road_type_other", existing.get("road_type_other")),
        "is_active": bool(existing["is_active"]) if is_client_actor else bool(payload.get("is_active", existing["is_active"])),
    }
    tenant_db.execute(
        """
        UPDATE health_facilities
        SET name = :name, hub_fo = :hub_fo, hub_fo_other = :hub_fo_other,
            destination = :destination, lta_rate_id = :lta_rate_id,
            monthly_liters = :monthly_liters, duration_months = :duration_months,
            km_asphalt = :km_asphalt, km_non_asphalt = :km_non_asphalt,
            km_pumpy = :km_pumpy, road_type_other = :road_type_other,
            is_active = :is_active
        WHERE id = :id
        """,
        merged,
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM health_facilities WHERE id = :id", {"id": facility_id}) or {}


def delete_facility(tenant_db: DBAdapter, facility_id: int) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT id FROM health_facilities WHERE id = :id", {"id": facility_id}
    )
    if not existing:
        raise ServiceError(404, f"Health facility {facility_id} not found.")
    false_val = False if tenant_db.is_sqlalchemy else 0
    try:
        tenant_db.execute(
            "UPDATE health_facilities SET is_active = :act, deleted_at = CURRENT_TIMESTAMP WHERE id = :id",
            {"act": false_val, "id": facility_id},
        )
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        tenant_db.execute(
            "UPDATE health_facilities SET is_active = :act WHERE id = :id",
            {"act": false_val, "id": facility_id},
        )
    tenant_db.commit()
    return {"id": facility_id, "deactivated": True}


# ---------------------------------------------------------------------------
# 4. Subcontractor Rates & Gross Margin Analytics (Admin-only margins)
# ---------------------------------------------------------------------------

def upsert_subcontractor_rate(tenant_db: DBAdapter, payload: Mapping[str, Any]) -> dict[str, Any]:
    sub_id = str(payload.get("subcontractor_id", "")).strip()
    facility_id = int(payload.get("facility_id", 0))
    if not sub_id or facility_id <= 0:
        raise ServiceError(400, "subcontractor_id and facility_id are required.")

    sub_record = tenant_db.fetch_one(
        "SELECT subcontractor_id, vendor_code, vendor_name FROM subcontractors WHERE subcontractor_id = :id",
        {"id": sub_id},
    )
    sub_user = None
    if not sub_record:
        sub_user = tenant_db.fetch_one(
            "SELECT id, role, full_name FROM users WHERE id = :id", {"id": sub_id}
        )
        if not sub_user or sub_user["role"] != "subcontractor":
            raise ServiceError(404, "Subcontractor not found.")

    rate_type = str(payload.get("rate_type", "per_m3")).strip().lower() or "per_m3"
    if rate_type not in VALID_RATE_TYPES:
        raise ServiceError(400, f"Invalid rate_type '{rate_type}'. Allowed: {sorted(VALID_RATE_TYPES)}.")

    water = float(payload.get("water_cost_m3", 0))
    asphalt = float(payload.get("asphalt_km_rate", 0))
    non_asphalt = float(payload.get("non_asphalt_km_rate", 0))
    pumpy = float(payload.get("pumpy_km_rate", 0))
    cost_rate_usd = float(payload.get("cost_rate_usd", 0))
    if min(water, asphalt, non_asphalt, pumpy, cost_rate_usd) < 0:
        raise ServiceError(400, "Subcontractor rate components must be >= 0.")

    vendor_code = payload.get("vendor_code") or (sub_record["vendor_code"] if sub_record else None)
    vendor_name = payload.get("vendor_name") or (
        sub_record["vendor_name"] if sub_record else (sub_user["full_name"] if sub_user else None)
    )

    existing = tenant_db.fetch_one(
        """
        SELECT id FROM subcontractor_rates
        WHERE subcontractor_id = :sub_id AND facility_id = :facility_id
        """,
        {"sub_id": sub_id, "facility_id": facility_id},
    )
    if existing:
        tenant_db.execute(
            """
            UPDATE subcontractor_rates
            SET client_id = COALESCE(:client_id, client_id),
                contract_id = COALESCE(:contract_id, contract_id),
                vendor_code = COALESCE(:vendor_code, vendor_code),
                vendor_name = COALESCE(:vendor_name, vendor_name),
                governorate = COALESCE(:governorate, governorate),
                truck_plate = COALESCE(:truck_plate, truck_plate),
                truck_capacity_m3 = COALESCE(:truck_capacity_m3, truck_capacity_m3),
                cost_rate_usd = :cost_rate_usd,
                rate_type = :rate_type,
                water_cost_m3 = :water,
                asphalt_km_rate = :asphalt,
                non_asphalt_km_rate = :non_asphalt,
                pumpy_km_rate = :pumpy
            WHERE id = :id
            """,
            {
                "id": existing["id"],
                "client_id": payload.get("client_id"),
                "contract_id": payload.get("contract_id"),
                "vendor_code": vendor_code,
                "vendor_name": vendor_name,
                "governorate": payload.get("governorate"),
                "truck_plate": payload.get("truck_plate"),
                "truck_capacity_m3": payload.get("truck_capacity_m3"),
                "cost_rate_usd": cost_rate_usd,
                "rate_type": rate_type,
                "water": water,
                "asphalt": asphalt,
                "non_asphalt": non_asphalt,
                "pumpy": pumpy,
            },
        )
    else:
        tenant_db.execute(
            """
            INSERT INTO subcontractor_rates (
                subcontractor_id, client_id, contract_id, vendor_code, vendor_name,
                governorate, facility_id, truck_plate, truck_capacity_m3,
                cost_rate_usd, rate_type,
                water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate
            ) VALUES (
                :sub_id, :client_id, :contract_id, :vendor_code, :vendor_name,
                :governorate, :facility_id, :truck_plate, :truck_capacity_m3,
                :cost_rate_usd, :rate_type,
                :water, :asphalt, :non_asphalt, :pumpy
            )
            """,
            {
                "sub_id": sub_id,
                "client_id": payload.get("client_id"),
                "contract_id": payload.get("contract_id"),
                "vendor_code": vendor_code,
                "vendor_name": vendor_name,
                "governorate": payload.get("governorate"),
                "facility_id": facility_id,
                "truck_plate": payload.get("truck_plate"),
                "truck_capacity_m3": payload.get("truck_capacity_m3"),
                "cost_rate_usd": cost_rate_usd,
                "rate_type": rate_type,
                "water": water,
                "asphalt": asphalt,
                "non_asphalt": non_asphalt,
                "pumpy": pumpy,
            },
        )
    tenant_db.commit()
    return (
        tenant_db.fetch_one(
            """
            SELECT * FROM subcontractor_rates
            WHERE subcontractor_id = :sub_id AND facility_id = :facility_id
            """,
            {"sub_id": sub_id, "facility_id": facility_id},
        )
        or {}
    )


def list_subcontractor_rates(
    tenant_db: DBAdapter,
    *,
    subcontractor_id: Optional[str] = None,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    include_deleted: bool = False,
) -> list[dict[str, Any]]:
    active_flag = "TRUE" if tenant_db.is_sqlalchemy else "1"
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if subcontractor_id is not None:
        clauses.append("sr.subcontractor_id = :sub_id")
        params["sub_id"] = subcontractor_id
    if client_id is not None:
        clauses.append("COALESCE(sr.client_id, hf.client_id) = :client_id")
        params["client_id"] = client_id
    if contract_id is not None:
        clauses.append("COALESCE(sr.contract_id, hf.contract_id) = :contract_id")
        params["contract_id"] = contract_id
    where_sql = " AND ".join(clauses)
    sql = """
        SELECT sr.id, sr.subcontractor_id, COALESCE(sr.client_id, hf.client_id) AS client_id,
               COALESCE(sr.contract_id, hf.contract_id) AS contract_id,
               COALESCE(sr.vendor_code, sc.vendor_code) AS vendor_code,
               COALESCE(sr.vendor_name, sc.vendor_name, u.full_name) AS subcontractor_name,
               COALESCE(sr.vendor_name, sc.vendor_name, u.full_name) AS vendor_name,
               sr.governorate, sr.facility_id, hf.name AS facility_name,
               sr.truck_plate, sr.truck_capacity_m3,
               sr.cost_rate_usd, sr.rate_type,
               sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate,
               sr.deleted_at
        FROM subcontractor_rates sr
        LEFT JOIN subcontractors sc ON sc.subcontractor_id = sr.subcontractor_id
        LEFT JOIN users u ON u.id = sr.subcontractor_id
        JOIN health_facilities hf ON hf.id = sr.facility_id
        WHERE __WHERE__
        ORDER BY sr.facility_id ASC
    """
    try:
        effective_where = (
            where_sql
            if include_deleted
            else (where_sql + " AND sr.deleted_at IS NULL")
        )
        rows = list(tenant_db.fetch_all(sql.replace("__WHERE__", effective_where), params))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fallback_sql = sql.replace(",\n               sr.deleted_at", "")
        rows = list(tenant_db.fetch_all(fallback_sql.replace("__WHERE__", where_sql), params))

    # Merge any active Workbook V1 `subcontractor_rate_lines` not already present in `subcontractor_rates`
    seen_pairs = {(str(r.get("subcontractor_id") or ""), int(r.get("facility_id") or 0)) for r in rows}
    try:
        rl_clauses = ["srl.facility_id IS NOT NULL"]
        rl_params: dict[str, Any] = {}
        if not include_deleted:
            rl_clauses.append("srl.deleted_at IS NULL")
        if subcontractor_id is not None:
            rl_clauses.append("srl.subcontractor_id = :sub_id")
            rl_params["sub_id"] = subcontractor_id
        if client_id is not None:
            rl_clauses.append("hf.client_id = :client_id")
            rl_params["client_id"] = client_id
        if contract_id is not None:
            rl_clauses.append("hf.contract_id = :contract_id")
            rl_params["contract_id"] = contract_id
        rl_rows = tenant_db.fetch_all(
            f"""
            SELECT srl.id, srl.subcontractor_id, hf.client_id, hf.contract_id,
                   sc.vendor_code, COALESCE(sc.vendor_name, '') AS subcontractor_name,
                   COALESCE(sc.vendor_name, '') AS vendor_name,
                   srl.governorate_area AS governorate, srl.facility_id, hf.name AS facility_name,
                   NULL AS truck_plate, NULL AS truck_capacity_m3,
                   srl.total_rate_usd_m3 AS cost_rate_usd, 'per_m3' AS rate_type,
                   srl.water_rate_usd_m3 AS water_cost_m3,
                   srl.asphalt_rate_usd_km AS asphalt_km_rate,
                   srl.non_asphalt_rate_usd_km AS non_asphalt_km_rate,
                   srl.pumpy_rate_usd_km AS pumpy_km_rate,
                   srl.deleted_at
            FROM subcontractor_rate_lines srl
            JOIN health_facilities hf ON hf.id = srl.facility_id
            LEFT JOIN subcontractors sc ON sc.subcontractor_id = srl.subcontractor_id
            WHERE {' AND '.join(rl_clauses)}
            ORDER BY srl.facility_id ASC, srl.id ASC
            """,
            rl_params,
        )
        for rr in rl_rows:
            pair = (str(rr.get("subcontractor_id") or ""), int(rr.get("facility_id") or 0))
            if pair not in seen_pairs:
                seen_pairs.add(pair)
                rows.append(dict(rr))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
    return rows


def _d(val: Any) -> Decimal:
    if val is None or val == "":
        return Decimal("0")
    return Decimal(str(val))


def _q2(val: Decimal) -> Decimal:
    return val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def _q3(val: Decimal) -> Decimal:
    return val.quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)


def _q4(val: Decimal) -> Decimal:
    return val.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)


def get_canonical_executive_kpis(
    tenant_db: DBAdapter,
    *,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    year: Optional[int] = None,
) -> dict[str, Any]:
    """
    Single Canonical KPI & Unit Engine used by:
      - GET /api/admin/dashboard
      - GET /api/workbooks/v9/executive-dashboard
      - GET /api/admin/gross-margin (and /api/admin/margins, /api/admin/margin-reconciliation)
    Enforces unified active filtering (`hf.deleted_at IS NULL AND hf.is_active = TRUE
    AND d.deleted_at IS NULL`), exact Decimal math, explicit separation of Verified vs
    Pending volumes/revenues, real-time accrued subcontractor cost from active
    `subcontractor_rate_lines` / `subcontractor_rates`, certified payables from
    `subcontractor_invoices`, paid subcontractor amounts from `party_payments` / GL 2100,
    and configured annual budget cap with contracted-budget fallback.
    """
    active_flag = "TRUE" if tenant_db.is_sqlalchemy else "1"

    # 1. Active facilities (unified filter)
    fac_clauses = ["hf.deleted_at IS NULL", f"hf.is_active = {active_flag}"]
    fac_params: dict[str, Any] = {}
    if client_id:
        fac_clauses.append("hf.client_id = :client_id")
        fac_params["client_id"] = client_id
    if contract_id:
        fac_clauses.append("hf.contract_id = :contract_id")
        fac_params["contract_id"] = contract_id

    fac_sql = f"""
        SELECT
            hf.id AS facility_id,
            hf.client_id,
            hf.contract_id,
            hf.name AS facility_name,
            hf.hub_fo,
            hf.destination,
            hf.monthly_liters,
            hf.duration_months,
            hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
            lr.client_unit_rate_usd AS lta_direct_rate,
            lr.water_cost_m3 AS lta_water,
            lr.asphalt_km_rate AS lta_asphalt,
            lr.non_asphalt_km_rate AS lta_non_asphalt,
            lr.pumpy_km_rate AS lta_pumpy
        FROM health_facilities hf
        LEFT JOIN lta_rates lr ON lr.id = hf.lta_rate_id
        WHERE {' AND '.join(fac_clauses)}
        ORDER BY hf.id ASC
    """
    try:
        fac_rows = tenant_db.fetch_all(fac_sql, fac_params)
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fb_clauses = [c for c in fac_clauses if "deleted_at" not in c]
        fac_rows = tenant_db.fetch_all(
            fac_sql.replace(" AND ".join(fac_clauses), " AND ".join(fb_clauses) or "1=1"),
            fac_params,
        )

    # 2. Active subcontractor rates (merge subcontractor_rate_lines + subcontractor_rates)
    rate_by_fac: dict[int, dict[str, Any]] = {}
    try:
        srl_clauses = ["srl.deleted_at IS NULL", "srl.facility_id IS NOT NULL"]
        srl_params: dict[str, Any] = {}
        if subcontractor_id:
            srl_clauses.append("srl.subcontractor_id = :subcontractor_id")
            srl_params["subcontractor_id"] = subcontractor_id
        srl_rows = tenant_db.fetch_all(
            f"""
            SELECT srl.facility_id, srl.subcontractor_id,
                   sc.vendor_code, sc.vendor_name,
                   srl.total_rate_usd_m3,
                   srl.water_rate_usd_m3, srl.asphalt_rate_usd_km,
                   srl.non_asphalt_rate_usd_km, srl.pumpy_rate_usd_km,
                   srl.km_asphalt AS srl_km_a, srl.km_non_asphalt AS srl_km_na, srl.km_pumpy AS srl_km_p
            FROM subcontractor_rate_lines srl
            LEFT JOIN subcontractors sc ON sc.subcontractor_id = srl.subcontractor_id
            WHERE {' AND '.join(srl_clauses)}
            ORDER BY srl.id ASC
            """,
            srl_params,
        )
        for rr in srl_rows:
            fid = int(rr["facility_id"])
            if fid not in rate_by_fac:
                rate_by_fac[fid] = {
                    "source": "subcontractor_rate_lines",
                    "subcontractor_id": rr.get("subcontractor_id"),
                    "vendor_code": rr.get("vendor_code"),
                    "vendor_name": rr.get("vendor_name"),
                    "rate_type": "per_m3",
                    "cost_rate_usd": _d(rr.get("total_rate_usd_m3")),
                    "water": _d(rr.get("water_rate_usd_m3")),
                    "asphalt": _d(rr.get("asphalt_rate_usd_km")),
                    "non_asphalt": _d(rr.get("non_asphalt_rate_usd_km")),
                    "pumpy": _d(rr.get("pumpy_rate_usd_km")),
                    "km_a": _d(rr.get("srl_km_a")),
                    "km_na": _d(rr.get("srl_km_na")),
                    "km_p": _d(rr.get("srl_km_p")),
                }
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    sr_clauses = ["sr.deleted_at IS NULL"]
    sr_params: dict[str, Any] = {}
    if subcontractor_id:
        sr_clauses.append("sr.subcontractor_id = :subcontractor_id")
        sr_params["subcontractor_id"] = subcontractor_id
    sr_sql = f"""
        SELECT sr.facility_id, sr.subcontractor_id,
               COALESCE(sr.vendor_code, sc.vendor_code) AS vendor_code,
               COALESCE(sr.vendor_name, sc.vendor_name) AS vendor_name,
               sr.cost_rate_usd, sr.rate_type,
               sr.water_cost_m3, sr.asphalt_km_rate,
               sr.non_asphalt_km_rate, sr.pumpy_km_rate
        FROM subcontractor_rates sr
        LEFT JOIN subcontractors sc ON sc.subcontractor_id = sr.subcontractor_id
        WHERE {' AND '.join(sr_clauses)}
        ORDER BY sr.id ASC
    """
    try:
        sr_rows = tenant_db.fetch_all(sr_sql, sr_params)
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fb_sr = [c for c in sr_clauses if "deleted_at" not in c]
        sr_rows = tenant_db.fetch_all(
            sr_sql.replace(" AND ".join(sr_clauses), " AND ".join(fb_sr) or "1=1"),
            sr_params,
        )
    for rr in sr_rows:
        fid = int(rr["facility_id"])
        # Preserve per_trip / explicit cost_rate_usd from subcontractor_rates if not already in rate_lines
        if fid not in rate_by_fac:
            rate_by_fac[fid] = {
                "source": "subcontractor_rates",
                "subcontractor_id": rr.get("subcontractor_id"),
                "vendor_code": rr.get("vendor_code"),
                "vendor_name": rr.get("vendor_name"),
                "rate_type": str(rr.get("rate_type") or "per_m3").strip().lower(),
                "cost_rate_usd": _d(rr.get("cost_rate_usd")),
                "water": _d(rr.get("water_cost_m3")) if rr.get("water_cost_m3") is not None else None,
                "asphalt": _d(rr.get("asphalt_km_rate")),
                "non_asphalt": _d(rr.get("non_asphalt_km_rate")),
                "pumpy": _d(rr.get("pumpy_km_rate")),
            }

    if subcontractor_id:
        fac_rows = [f for f in fac_rows if int(f["facility_id"]) in rate_by_fac]

    active_fac_ids = {int(f["facility_id"]) for f in fac_rows}

    # 3. Active deliveries joined strictly to active facilities
    del_clauses = ["d.deleted_at IS NULL", "hf.deleted_at IS NULL", f"hf.is_active = {active_flag}"]
    del_params: dict[str, Any] = {}
    if client_id:
        del_clauses.append("COALESCE(d.client_id, hf.client_id) = :client_id")
        del_params["client_id"] = client_id
    if contract_id:
        del_clauses.append("COALESCE(d.contract_id, hf.contract_id) = :contract_id")
        del_params["contract_id"] = contract_id
    if subcontractor_id:
        del_clauses.append("(d.subcontractor_id IS NULL OR d.subcontractor_id = :subcontractor_id)")
        del_params["subcontractor_id"] = subcontractor_id
    if year is not None:
        del_clauses.append("d.delivery_date >= :yr_start AND d.delivery_date <= :yr_end")
        del_params["yr_start"] = f"{int(year)}-01-01"
        del_params["yr_end"] = f"{int(year)}-12-31"

    del_sql = f"""
        SELECT d.id, d.facility_id, d.delivery_date, d.qty_liters,
               COALESCE(d.trip_count, 1) AS trip_count,
               COALESCE(d.planned_m3, 0) AS planned_m3,
               d.status, d.pod_signed
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        WHERE {' AND '.join(del_clauses)}
        ORDER BY d.delivery_date ASC, d.id ASC
    """
    try:
        del_rows = tenant_db.fetch_all(del_sql, del_params)
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fb_del = [c for c in del_clauses if "deleted_at" not in c]
        del_rows = tenant_db.fetch_all(
            del_sql.replace(" AND ".join(del_clauses), " AND ".join(fb_del) or "1=1"),
            del_params,
        )

    per_fac_agg: dict[int, dict[str, Any]] = {}
    monthly_buckets: dict[str, dict[str, Any]] = {}
    for drow in del_rows:
        fid = int(drow["facility_id"])
        if fid not in active_fac_ids:
            continue
        qty_l = int(drow.get("qty_liters") or 0)
        trips = int(drow.get("trip_count") or 1)
        planned = _d(drow.get("planned_m3"))
        status_val = str(drow.get("status") or "Pending")
        m_key = str(drow.get("delivery_date") or "")[:7]

        agg = per_fac_agg.setdefault(
            fid,
            {
                "verified_liters": 0,
                "pending_liters": 0,
                "rejected_liters": 0,
                "verified_trips": 0,
                "planned_m3": Decimal("0"),
            },
        )
        agg["planned_m3"] += planned
        if status_val == "Verified":
            agg["verified_liters"] += qty_l
            agg["verified_trips"] += trips
        elif status_val == "Pending":
            agg["pending_liters"] += qty_l
        elif status_val == "Rejected":
            agg["rejected_liters"] += qty_l

        if len(m_key) == 7:
            mb = monthly_buckets.setdefault(
                m_key,
                {"month_key": m_key, "verified_liters": 0, "pending_liters": 0},
            )
            if status_val == "Verified":
                mb["verified_liters"] += qty_l
            elif status_val == "Pending":
                mb["pending_liters"] += qty_l

    # 4. Compute per-facility & overall Decimal totals
    facilities_summary: list[dict[str, Any]] = []
    negative_margin_alerts: list[dict[str, Any]] = []

    contracted_liters_total = 0
    contracted_budget_dec = Decimal("0")
    verified_liters_total = 0
    pending_liters_total = 0
    verified_revenue_dec = Decimal("0")
    pending_revenue_dec = Decimal("0")
    accrued_sub_cost_dec = Decimal("0")
    total_planned_m3_dec = Decimal("0")
    total_monthly_budget_dec = Decimal("0")

    for r in fac_rows:
        fid = int(r["facility_id"])
        monthly_l = int(r.get("monthly_liters") or 0)
        duration_mo = int(r.get("duration_months") or 1)
        fac_contracted_l = monthly_l * duration_mo
        fac_contracted_m3 = Decimal(fac_contracted_l) / Decimal("1000")

        if r.get("lta_water") is not None:
            lta_rate_dec = _q4(
                _d(r["lta_water"])
                + _d(r["km_asphalt"]) * _d(r["lta_asphalt"])
                + _d(r["km_non_asphalt"]) * _d(r["lta_non_asphalt"])
                + _d(r["km_pumpy"]) * _d(r["lta_pumpy"])
            )
        elif r.get("lta_direct_rate") is not None:
            lta_rate_dec = _q4(_d(r["lta_direct_rate"]))
        else:
            lta_rate_dec = Decimal("0")

        fac_contracted_budget = _q2(fac_contracted_m3 * lta_rate_dec)
        fac_monthly_budget = _q2((Decimal(monthly_l) / Decimal("1000")) * lta_rate_dec)

        agg = per_fac_agg.get(fid) or {
            "verified_liters": 0,
            "pending_liters": 0,
            "rejected_liters": 0,
            "verified_trips": 0,
            "planned_m3": Decimal("0"),
        }
        v_liters = int(agg["verified_liters"])
        p_liters = int(agg["pending_liters"])
        t_liters = v_liters + p_liters
        v_m3_dec = Decimal(v_liters) / Decimal("1000")
        p_m3_dec = Decimal(p_liters) / Decimal("1000")
        v_trips = int(agg["verified_trips"])
        planned_dec = agg["planned_m3"]

        rev_dec = _q2(v_m3_dec * lta_rate_dec)
        pend_rev_dec = _q2(p_m3_dec * lta_rate_dec)

        sr_info = rate_by_fac.get(fid)
        rate_type = sr_info["rate_type"] if sr_info else "per_m3"
        sub_rate_dec = Decimal("0")
        cost_dec = Decimal("0")
        if sr_info:
            if sr_info["cost_rate_usd"] > 0:
                sub_rate_dec = _q4(sr_info["cost_rate_usd"])
            elif sr_info.get("water") is not None:
                km_a = sr_info["km_a"] if "km_a" in sr_info else _d(r["km_asphalt"])
                km_na = sr_info["km_na"] if "km_na" in sr_info else _d(r["km_non_asphalt"])
                km_p = sr_info["km_p"] if "km_p" in sr_info else _d(r["km_pumpy"])
                sub_rate_dec = _q4(
                    sr_info["water"]
                    + km_a * sr_info["asphalt"]
                    + km_na * sr_info["non_asphalt"]
                    + km_p * sr_info["pumpy"]
                )
            if rate_type == "per_trip":
                cost_dec = _q2(Decimal(v_trips) * sub_rate_dec)
            else:
                cost_dec = _q2(v_m3_dec * sub_rate_dec)

        margin_dec = _q2(rev_dec - cost_dec)
        margin_pct = float(_q2((margin_dec / rev_dec) * Decimal("100"))) if rev_dec > 0 else 0.0
        neg_check = detect_negative_margin(
            client_unit_rate_usd=float(lta_rate_dec),
            cost_rate_usd=float(sub_rate_dec),
            rate_type=rate_type,
            verified_m3=float(v_m3_dec),
            trip_count=v_trips,
        )
        variance = calculate_monthly_variance(
            planned_m3=float(planned_dec),
            actual_m3=float(v_m3_dec),
            monthly_budget_usd=float(fac_monthly_budget),
            actual_billed_usd=float(rev_dec),
        )

        contracted_liters_total += fac_contracted_l
        contracted_budget_dec += fac_contracted_budget
        verified_liters_total += v_liters
        pending_liters_total += p_liters
        verified_revenue_dec += rev_dec
        pending_revenue_dec += pend_rev_dec
        accrued_sub_cost_dec += cost_dec
        total_planned_m3_dec += planned_dec
        total_monthly_budget_dec += fac_monthly_budget

        entry = {
            "facility_id": fid,
            "client_id": r.get("client_id"),
            "contract_id": r.get("contract_id"),
            "subcontractor_id": sr_info.get("subcontractor_id") if sr_info else None,
            "vendor_code": sr_info.get("vendor_code") if sr_info else None,
            "vendor_name": sr_info.get("vendor_name") if sr_info else None,
            "facility_name": r["facility_name"],
            "contracted_liters": fac_contracted_l,
            "contracted_m3": float(_q3(fac_contracted_m3)),
            "contracted_budget_usd": float(fac_contracted_budget),
            "verified_liters": v_liters,
            "verified_m3": float(_q3(v_m3_dec)),
            "pending_liters": p_liters,
            "pending_m3": float(_q3(p_m3_dec)),
            "total_delivered_liters": t_liters,
            "total_delivered_m3": float(_q3(Decimal(t_liters) / Decimal("1000"))),
            "verified_trips": v_trips,
            "rate_type": rate_type,
            "client_unit_rate_usd": float(lta_rate_dec),
            "lta_unit_rate_m3": float(lta_rate_dec),
            "cost_rate_usd": float(sub_rate_dec),
            "sub_unit_rate_m3": neg_check["effective_cost_per_m3"],
            "revenue_usd": float(rev_dec),
            "verified_revenue_usd": float(rev_dec),
            "pending_revenue_usd": float(pend_rev_dec),
            "subcontractor_cost_usd": float(cost_dec),
            "accrued_subcontractor_cost_usd": float(cost_dec),
            "gross_margin_usd": float(margin_dec),
            "margin_pct": margin_pct,
            "negative_margin": neg_check["negative_margin"],
            "spread_per_m3": neg_check["spread_per_m3"],
            "variance": variance,
        }
        facilities_summary.append(entry)
        if neg_check["negative_margin"]:
            negative_margin_alerts.append(
                {
                    "facility_id": fid,
                    "facility_name": r["facility_name"],
                    "client_unit_rate_usd": float(lta_rate_dec),
                    "effective_cost_per_m3": neg_check["effective_cost_per_m3"],
                    "spread_per_m3": neg_check["spread_per_m3"],
                    "vendor_code": sr_info.get("vendor_code") if sr_info else None,
                }
            )

    # 5. Client invoices, Payment Certificates (subcontractor_invoices), Party Payments & GL 2100
    client_invoiced_dec = Decimal("0")
    client_paid_dec = Decimal("0")
    try:
        ci_clauses = ["status != 'void'"]
        ci_params: dict[str, Any] = {}
        if client_id:
            ci_clauses.append("client_id = :client_id")
            ci_params["client_id"] = client_id
        if contract_id:
            ci_clauses.append("contract_id = :contract_id")
            ci_params["contract_id"] = contract_id
        ci_row = tenant_db.fetch_one(
            f"SELECT COALESCE(SUM(total_usd), 0) AS inv_tot, COALESCE(SUM(paid_usd), 0) AS paid_tot FROM client_invoices WHERE {' AND '.join(ci_clauses)}",
            ci_params,
        )
        if ci_row:
            client_invoiced_dec = _q2(_d(ci_row.get("inv_tot")))
            client_paid_dec = _q2(_d(ci_row.get("paid_tot")))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    certified_payable_dec = Decimal("0")
    cert_paid_dec = Decimal("0")
    payment_cert_count = 0
    try:
        si_clauses = ["status NOT IN ('void', 'rejected')"]
        si_params: dict[str, Any] = {}
        if client_id:
            si_clauses.append("(client_id IS NULL OR client_id = :client_id)")
            si_params["client_id"] = client_id
        if contract_id:
            si_clauses.append("(contract_id IS NULL OR contract_id = :contract_id)")
            si_params["contract_id"] = contract_id
        if subcontractor_id:
            si_clauses.append("subcontractor_id = :subcontractor_id")
            si_params["subcontractor_id"] = subcontractor_id
        si_row = tenant_db.fetch_one(
            f"""
            SELECT COUNT(*) AS cnt,
                   COALESCE(SUM(COALESCE(net_payable_usd, total_usd)), 0) AS cert_tot,
                   COALESCE(SUM(paid_usd), 0) AS paid_tot
            FROM subcontractor_invoices
            WHERE {' AND '.join(si_clauses)}
            """,
            si_params,
        )
        if si_row:
            payment_cert_count = int(si_row.get("cnt") or 0)
            certified_payable_dec = _q2(_d(si_row.get("cert_tot")))
            cert_paid_dec = _q2(_d(si_row.get("paid_tot")))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    party_sub_paid_dec = Decimal("0")
    try:
        pp_clauses = ["party_type = 'subcontractor'", "status != 'void'"]
        pp_params: dict[str, Any] = {}
        if subcontractor_id:
            pp_clauses.append("party_id = :subcontractor_id")
            pp_params["subcontractor_id"] = subcontractor_id
        pp_row = tenant_db.fetch_one(
            f"SELECT COALESCE(SUM(amount_usd), 0) AS paid_tot FROM party_payments WHERE {' AND '.join(pp_clauses)}",
            pp_params,
        )
        if pp_row:
            party_sub_paid_dec = _q2(_d(pp_row.get("paid_tot")))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    gl_2100_ap_dec = Decimal("0")
    try:
        gl_row = tenant_db.fetch_one(
            """
            SELECT COALESCE(SUM(gl.credit_usd - gl.debit_usd), 0) AS bal
            FROM gl_journal_lines gl
            JOIN gl_journal_entries je ON je.id = gl.journal_entry_id
            WHERE gl.account_code = '2100' AND je.status = 'posted'
            """
        )
        if gl_row:
            gl_2100_ap_dec = _q2(_d(gl_row.get("bal")))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    paid_sub_dec = max(cert_paid_dec, party_sub_paid_dec)

    # 6. Totals & Budget Cap resolution (contract / workspace settings / fallback to contracted budget)
    total_delivered_liters = verified_liters_total + pending_liters_total
    contracted_m3_dec = Decimal(contracted_liters_total) / Decimal("1000")
    verified_m3_dec = Decimal(verified_liters_total) / Decimal("1000")
    pending_m3_dec = Decimal(pending_liters_total) / Decimal("1000")
    total_delivered_m3_dec = Decimal(total_delivered_liters) / Decimal("1000")

    contracted_budget_dec = _q2(contracted_budget_dec)
    verified_revenue_dec = _q2(verified_revenue_dec)
    pending_revenue_dec = _q2(pending_revenue_dec)
    accrued_sub_cost_dec = _q2(accrued_sub_cost_dec)
    net_margin_dec = _q2(verified_revenue_dec - accrued_sub_cost_dec)
    net_margin_pct = (
        float(_q2((net_margin_dec / verified_revenue_dec) * Decimal("100")))
        if verified_revenue_dec > 0
        else 0.0
    )

    remaining_budget_dec = _q2(max(Decimal("0"), contracted_budget_dec - verified_revenue_dec))
    remaining_liters = max(0, contracted_liters_total - total_delivered_liters)
    remaining_verified_liters = max(0, contracted_liters_total - verified_liters_total)
    budget_util_pct = (
        float(_q2((verified_revenue_dec / contracted_budget_dec) * Decimal("100")))
        if contracted_budget_dec > 0
        else 0.0
    )
    vol_fulfill_pct = (
        float(_q2((Decimal(total_delivered_liters) / Decimal(contracted_liters_total)) * Decimal("100")))
        if contracted_liters_total > 0
        else 0.0
    )
    verified_vol_fulfill_pct = (
        float(_q2((Decimal(verified_liters_total) / Decimal(contracted_liters_total)) * Decimal("100")))
        if contracted_liters_total > 0
        else 0.0
    )

    configured_cap: Optional[float] = None
    cap_source = "none"
    if contract_id:
        c_row = tenant_db.fetch_one(
            "SELECT annual_budget_cap_usd FROM contracts WHERE contract_id = :id",
            {"id": contract_id},
        )
        if c_row and c_row.get("annual_budget_cap_usd") is not None and float(c_row["annual_budget_cap_usd"]) > 0:
            configured_cap = _round_money(float(c_row["annual_budget_cap_usd"]))
            cap_source = "contract"
    if configured_cap is None:
        try:
            settings_row = dc_svc.get_tenant_erp_settings(tenant_db)
            if settings_row.get("annual_budget_cap_usd") and float(settings_row["annual_budget_cap_usd"]) > 0:
                configured_cap = _round_money(float(settings_row["annual_budget_cap_usd"]))
                cap_source = "workspace_settings"
        except Exception:
            pass
    if configured_cap is None:
        c_clauses = ["status = 'active'"]
        c_params: dict[str, Any] = {}
        if client_id:
            c_clauses.append("client_id = :client_id")
            c_params["client_id"] = client_id
        c_rows = tenant_db.fetch_all(
            f"SELECT COALESCE(SUM(annual_budget_cap_usd), 0) AS total_cap FROM contracts WHERE {' AND '.join(c_clauses)}",
            c_params,
        )
        if c_rows and float(c_rows[0].get("total_cap") or 0) > 0:
            configured_cap = _round_money(float(c_rows[0]["total_cap"]))
            cap_source = "contracts"

    effective_cap = configured_cap
    if effective_cap is None and contracted_budget_dec > 0:
        effective_cap = float(contracted_budget_dec)
        cap_source = "contracted_budget_fallback"

    monthly_series = [
        {
            "month_key": mk,
            "verified_liters": int(v["verified_liters"]),
            "verified_m3": float(_q3(Decimal(v["verified_liters"]) / Decimal("1000"))),
            "pending_liters": int(v["pending_liters"]),
            "pending_m3": float(_q3(Decimal(v["pending_liters"]) / Decimal("1000"))),
            "total_delivered_liters": int(v["verified_liters"] + v["pending_liters"]),
            "total_delivered_m3": float(_q3(Decimal(v["verified_liters"] + v["pending_liters"]) / Decimal("1000"))),
        }
        for mk, v in sorted(monthly_buckets.items())
    ]

    return {
        "active_facility_count": len(fac_rows),
        "contracted_liters": contracted_liters_total,
        "contracted_m3": float(_q3(contracted_m3_dec)),
        "contracted_budget_usd": float(contracted_budget_dec),
        "verified_liters": verified_liters_total,
        "verified_m3": float(_q3(verified_m3_dec)),
        "total_verified_m3": float(_q3(verified_m3_dec)),
        "pending_liters": pending_liters_total,
        "pending_m3": float(_q3(pending_m3_dec)),
        "total_delivered_liters": total_delivered_liters,
        "total_delivered_m3": float(_q3(total_delivered_m3_dec)),
        "verified_revenue_usd": float(verified_revenue_dec),
        "pending_revenue_usd": float(pending_revenue_dec),
        "delivered_usd": float(verified_revenue_dec),
        "total_revenue_usd": float(verified_revenue_dec),
        "remaining_budget_usd": float(remaining_budget_dec),
        "remaining_liters": remaining_liters,
        "remaining_verified_liters": remaining_verified_liters,
        "budget_utilization_pct": budget_util_pct,
        "volume_fulfillment_pct": vol_fulfill_pct,
        "verified_volume_fulfillment_pct": verified_vol_fulfill_pct,
        "accrued_subcontractor_cost_usd": float(accrued_sub_cost_dec),
        "total_subcontractor_cost_usd": float(accrued_sub_cost_dec),
        "certified_payable_usd": float(certified_payable_dec),
        "payment_certificate_count": payment_cert_count,
        "paid_subcontractor_usd": float(paid_sub_dec),
        "gl_2100_ap_balance_usd": float(gl_2100_ap_dec),
        "client_invoiced_usd": float(client_invoiced_dec),
        "client_paid_usd": float(client_paid_dec),
        "client_outstanding_usd": float(_q2(max(Decimal("0"), client_invoiced_dec - client_paid_dec))),
        "net_gross_margin_usd": float(net_margin_dec),
        "gross_margin_usd": float(net_margin_dec),
        "net_gross_margin_pct": net_margin_pct,
        "margin_pct": net_margin_pct,
        "negative_margin_count": len(negative_margin_alerts),
        "negative_margin_alerts": negative_margin_alerts,
        "annual_budget_cap_usd": configured_cap,
        "effective_budget_cap_usd": effective_cap,
        "budget_cap_source": cap_source,
        "budget_cap_status": evaluate_budget_cap(
            utilized_usd=float(verified_revenue_dec),
            budget_cap_usd=effective_cap,
        ),
        "monthly_variance": calculate_monthly_variance(
            planned_m3=float(total_planned_m3_dec),
            actual_m3=float(verified_m3_dec),
            monthly_budget_usd=float(total_monthly_budget_dec),
            actual_billed_usd=float(verified_revenue_dec),
        ),
        "filters": {
            "client_id": client_id,
            "contract_id": contract_id,
            "subcontractor_id": subcontractor_id,
            "year": year,
        },
        "facilities": facilities_summary,
        "monthly_series": monthly_series,
    }


def get_gross_margin_analytics(
    tenant_db: DBAdapter,
    *,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
) -> dict[str, Any]:
    return get_canonical_executive_kpis(
        tenant_db,
        client_id=client_id,
        contract_id=contract_id,
        subcontractor_id=subcontractor_id,
    )


# ---------------------------------------------------------------------------
# 5. Daily Deliveries (365-Day Matrix + Waybill/FRC/PoD Compliance + Verification)
# ---------------------------------------------------------------------------

def create_delivery(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    facility_id = int(payload.get("facility_id", 0))
    delivery_date = _iso_date(payload.get("delivery_date", ""))
    qty_liters_raw = payload.get("qty_liters")
    delivered_m3_raw = payload.get("delivered_m3")
    if qty_liters_raw is None and delivered_m3_raw is not None:
        qty_liters = int(round(float(delivered_m3_raw) * 1000))
        delivered_m3 = _round_qty(float(delivered_m3_raw))
    else:
        qty_liters = int(qty_liters_raw if qty_liters_raw is not None else -1)
        delivered_m3 = _round_qty(qty_liters / 1000.0) if qty_liters >= 0 else 0.0

    if facility_id <= 0 or not delivery_date:
        raise ServiceError(400, "facility_id and delivery_date are required.")
    if qty_liters < 0:
        raise ServiceError(400, "qty_liters must be >= 0.")
    dc_svc.assert_period_open(tenant_db, delivery_date[:7])

    frc_input = payload.get("frc_chlorine_ppm")
    if frc_input is None:
        frc_input = payload.get("frc_mg_l")
    frc: Optional[float] = None
    if frc_input is not None:
        frc = float(frc_input)
        if frc < 0 or frc > 5.0:
            raise ServiceError(400, "FRC chlorine reading must be between 0.0 and 5.0 ppm.")

    trip_count = int(payload.get("trip_count", 1))
    if trip_count < 0:
        raise ServiceError(400, "trip_count must be >= 0.")

    planned_m3 = float(payload.get("planned_m3", 0))
    if planned_m3 < 0:
        raise ServiceError(400, "planned_m3 must be >= 0.")

    actor_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if actor_role == "subcontractor_portal":
        sub_id = str(actor.get("subcontractor_id") or actor["sub"])
        assigned = tenant_db.fetch_one(
            """
            SELECT 1 AS ok FROM subcontractor_rates
            WHERE subcontractor_id = :sub_id AND facility_id = :facility_id
            """,
            {"sub_id": sub_id, "facility_id": facility_id},
        )
        if not assigned:
            raise ServiceError(
                403, "Subcontractor is not assigned to this facility."
            )

    client_id = payload.get("client_id")
    contract_id = payload.get("contract_id")
    if not client_id or not contract_id:
        fac_row = tenant_db.fetch_one(
            "SELECT client_id, contract_id FROM health_facilities WHERE id = :id",
            {"id": facility_id},
        )
        if fac_row:
            client_id = client_id or fac_row.get("client_id")
            contract_id = contract_id or fac_row.get("contract_id")

    frc_min, frc_max = _get_client_frc_bounds(tenant_db, client_id)
    frc_eval = evaluate_frc_compliance(frc, min_ppm=frc_min, max_ppm=frc_max)

    tenant_db.execute(
        """
        INSERT INTO daily_deliveries (
            client_id, contract_id, facility_id,
            subcontractor_id, vendor_code, vendor_name,
            delivery_date, planned_m3, delivered_m3, qty_liters, trip_count,
            waybill_no, delivery_note_ref, truck_plate, driver_name,
            frc_chlorine_ppm, frc_mg_l, tanker_clean, pod_signed,
            status, entered_by, remarks
        ) VALUES (
            :client_id, :contract_id, :facility_id,
            :subcontractor_id, :vendor_code, :vendor_name,
            :delivery_date, :planned_m3, :delivered_m3, :qty_liters, :trip_count,
            :waybill_no, :delivery_note_ref, :truck_plate, :driver_name,
            :frc_chlorine_ppm, :frc_mg_l, :tanker_clean, :pod_signed,
            'Pending', :entered_by, :remarks
        )
        """,
        {
            "client_id": client_id,
            "contract_id": contract_id,
            "facility_id": facility_id,
            "subcontractor_id": (
                str(actor.get("subcontractor_id") or actor["sub"])
                if actor_role == "subcontractor_portal"
                else payload.get("subcontractor_id")
            ),
            "vendor_code": payload.get("vendor_code"),
            "vendor_name": payload.get("vendor_name"),
            "delivery_date": delivery_date,
            "planned_m3": planned_m3,
            "delivered_m3": delivered_m3,
            "qty_liters": qty_liters,
            "trip_count": trip_count,
            "waybill_no": payload.get("waybill_no"),
            "delivery_note_ref": payload.get("delivery_note_ref"),
            "truck_plate": payload.get("truck_plate"),
            "driver_name": payload.get("driver_name"),
            "frc_chlorine_ppm": frc,
            "frc_mg_l": frc,
            "tanker_clean": bool(payload.get("tanker_clean", True)),
            "pod_signed": bool(payload.get("pod_signed", False)),
            "entered_by": str(actor["sub"]),
            "remarks": payload.get("remarks"),
        },
    )
    tenant_db.commit()
    created = (
        tenant_db.fetch_one(
            """
            SELECT * FROM daily_deliveries
            WHERE facility_id = :facility_id AND delivery_date = :delivery_date
            ORDER BY id DESC LIMIT 1
            """,
            {"facility_id": facility_id, "delivery_date": delivery_date},
        )
        or {}
    )
    if created:
        created["frc_compliance"] = frc_eval
    return created


def list_deliveries(
    tenant_db: DBAdapter,
    *,
    facility_id: Optional[int] = None,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    status: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    vendor_code: Optional[str] = None,
    pod_signed: Optional[bool] = None,
    include_deleted: bool = False,
) -> list[dict[str, Any]]:
    active_flag = "TRUE" if tenant_db.is_sqlalchemy else "1"
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if not include_deleted:
        clauses.append("d.deleted_at IS NULL")
        clauses.append("hf.deleted_at IS NULL")
        clauses.append(f"hf.is_active = {active_flag}")
    if facility_id is not None:
        clauses.append("d.facility_id = :facility_id")
        params["facility_id"] = facility_id
    if client_id:
        clauses.append("COALESCE(d.client_id, hf.client_id) = :client_id")
        params["client_id"] = client_id
    if contract_id:
        clauses.append("COALESCE(d.contract_id, hf.contract_id) = :contract_id")
        params["contract_id"] = contract_id
    if start_date:
        clauses.append("d.delivery_date >= :start_date")
        params["start_date"] = _iso_date(start_date)
    if end_date:
        clauses.append("d.delivery_date <= :end_date")
        params["end_date"] = _iso_date(end_date)
    if status:
        clauses.append("d.status = :status")
        params["status"] = status
    if vendor_code:
        clauses.append("d.vendor_code = :vendor_code")
        params["vendor_code"] = vendor_code
    if pod_signed is not None:
        clauses.append("d.pod_signed = :pod_signed")
        params["pod_signed"] = bool(pod_signed)
    if subcontractor_id is not None:
        clauses.append(
            "(d.subcontractor_id = :sub_id OR d.facility_id IN (SELECT facility_id FROM subcontractor_rates WHERE subcontractor_id = :sub_id))"
        )
        params["sub_id"] = subcontractor_id

    where_sql = " AND ".join(clauses)
    sql = f"""
        SELECT d.*, hf.name AS facility_name
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        WHERE {where_sql}
        ORDER BY d.delivery_date ASC, d.id ASC
    """
    try:
        return tenant_db.fetch_all(sql, params)
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fb_clauses = [c for c in clauses if "deleted_at" not in c]
        return tenant_db.fetch_all(
            sql.replace(where_sql, " AND ".join(fb_clauses) or "1=1"),
            params,
        )


def verify_delivery(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    delivery_id: int,
    status: str,
    remarks: Optional[str] = None,
) -> dict[str, Any]:
    if status not in VALID_DELIVERY_STATUSES:
        raise ServiceError(400, f"Invalid status '{status}'. Must be one of {sorted(VALID_DELIVERY_STATUSES)}.")
    existing = tenant_db.fetch_one(
        "SELECT id, delivery_date FROM daily_deliveries WHERE id = :id", {"id": delivery_id}
    )
    if not existing:
        raise ServiceError(404, f"Delivery {delivery_id} not found.")
    if existing.get("delivery_date"):
        dc_svc.assert_period_open(tenant_db, _iso_date(existing["delivery_date"])[:7])

    tenant_db.execute(
        """
        UPDATE daily_deliveries
        SET status = :status,
            verified_by = :verified_by,
            remarks = COALESCE(:remarks, remarks)
        WHERE id = :id
        """,
        {
            "id": delivery_id,
            "status": status,
            "verified_by": str(actor["sub"]),
            "remarks": remarks,
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM daily_deliveries WHERE id = :id", {"id": delivery_id}) or {}


# ---------------------------------------------------------------------------
# 6. Client Invoicing (Verified Deliveries Only + Duplicate Billing Guard)
# ---------------------------------------------------------------------------

def _iter_periods(period_start: str, period_end: str) -> list[str]:
    """Enumerate every YYYY-MM month between period_start and period_end inclusive."""
    y1, m1 = int(period_start[:4]), int(period_start[5:7])
    y2, m2 = int(period_end[:4]), int(period_end[5:7])
    out: list[str] = []
    y, m = y1, m1
    while (y, m) <= (y2, m2):
        out.append(f"{y:04d}-{m:02d}")
        m += 1
        if m > 12:
            m = 1
            y += 1
    return out


def generate_client_invoice(
    tenant_db: DBAdapter,
    payload: Mapping[str, Any],
    master_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    period_start = _iso_date(payload.get("period_start", ""))
    period_end = _iso_date(payload.get("period_end", ""))
    if not period_start or not period_end or period_end < period_start:
        raise ServiceError(400, "Valid period_start and period_end (end >= start) are required.")
    for p in _iter_periods(period_start, period_end):
        dc_svc.assert_period_open(tenant_db, p)

    client_id = payload.get("client_id")
    contract_id = payload.get("contract_id")
    resolved_client_name = str(payload.get("client_name") or "").strip()
    currency = str(payload.get("currency") or "USD").strip().upper() or "USD"
    if client_id:
        client_row = tenant_db.fetch_one(
            "SELECT client_name, currency FROM clients WHERE client_id = :id",
            {"id": client_id},
        )
        if client_row:
            if not resolved_client_name:
                resolved_client_name = str(client_row["client_name"])
            if not payload.get("currency") and client_row.get("currency"):
                currency = str(client_row["currency"])
    client_name = resolved_client_name or "Client"

    tax_usd = float(payload.get("tax_usd", 0.0))
    vat_or_fee_usd = float(payload.get("vat_or_fee_usd", 0.0))
    if tax_usd < 0 or vat_or_fee_usd < 0:
        raise ServiceError(400, "tax_usd and vat_or_fee_usd must be >= 0.")

    is_credit_adjustment = bool(payload.get("is_credit_adjustment", False))
    adjustment_reason = str(payload.get("adjustment_reason", "") or "").strip()
    if is_credit_adjustment and not adjustment_reason:
        raise ServiceError(
            400,
            "adjustment_reason is required when generating an explicit credit/adjustment invoice.",
        )

    facility_ids = payload.get("facility_ids")
    params: dict[str, Any] = {"start": period_start, "end": period_end}
    extra_filters: list[str] = []
    if facility_ids:
        placeholders = []
        for idx, fid in enumerate(facility_ids):
            key = f"fid_{idx}"
            placeholders.append(f":{key}")
            params[key] = int(fid)
        extra_filters.append(f"d.facility_id IN ({', '.join(placeholders)})")
    if client_id:
        extra_filters.append("COALESCE(d.client_id, hf.client_id) = :client_id")
        params["client_id"] = client_id
    if contract_id:
        extra_filters.append("COALESCE(d.contract_id, hf.contract_id) = :contract_id")
        params["contract_id"] = contract_id
    fac_filter = f" AND {' AND '.join(extra_filters)}" if extra_filters else ""

    verified_groups = tenant_db.fetch_all(
        f"""
        SELECT
            hf.id AS facility_id,
            hf.client_id,
            hf.contract_id,
            hf.name AS facility_name,
            hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
            lr.rate_code,
            COALESCE(lr.client_unit_rate_usd, 0) AS client_unit_rate_usd,
            COALESCE(lr.water_cost_m3, 0) AS water_cost_m3,
            COALESCE(lr.asphalt_km_rate, 0) AS asphalt_km_rate,
            COALESCE(lr.non_asphalt_km_rate, 0) AS non_asphalt_km_rate,
            COALESCE(lr.pumpy_km_rate, 0) AS pumpy_km_rate,
            SUM(d.qty_liters) AS total_liters
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        LEFT JOIN lta_rates lr ON lr.id = hf.lta_rate_id
        WHERE d.status = 'Verified'
          AND d.deleted_at IS NULL
          AND d.delivery_date >= :start
          AND d.delivery_date <= :end
          {fac_filter}
        GROUP BY hf.id, hf.client_id, hf.contract_id, hf.name,
                 hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
                 lr.rate_code, lr.client_unit_rate_usd,
                 lr.water_cost_m3, lr.asphalt_km_rate, lr.non_asphalt_km_rate, lr.pumpy_km_rate
        ORDER BY hf.id ASC
        """,
        params,
    )

    if not verified_groups:
        raise ServiceError(
            400,
            "No Verified daily deliveries found for the selected date range and filters.",
        )

    # Duplicate-billing overlap guard (blocked unless explicit credit/adjustment)
    if not is_credit_adjustment:
        overlap_params: dict[str, Any] = {"start": period_start, "end": period_end}
        fid_placeholders = []
        for idx, grp in enumerate(verified_groups):
            k = f"ofid_{idx}"
            fid_placeholders.append(f":{k}")
            overlap_params[k] = grp["facility_id"]

        overlap = tenant_db.fetch_one(
            f"""
            SELECT ci.invoice_no, ci.period_start, ci.period_end, cil.facility_id
            FROM client_invoices ci
            JOIN client_invoice_lines cil ON cil.invoice_id = ci.id
            WHERE ci.status <> 'void'
              AND ci.deleted_at IS NULL
              AND ci.period_start <= :end
              AND ci.period_end >= :start
              AND cil.facility_id IN ({', '.join(fid_placeholders)})
            LIMIT 1
            """,
            overlap_params,
        )
        if overlap:
            raise ServiceError(
                409,
                f"Duplicate billing blocked: facility {overlap['facility_id']} is already billed "
                f"on invoice {overlap['invoice_no']} ({overlap['period_start']} to {overlap['period_end']}). "
                "Provide is_credit_adjustment=true with an explicit adjustment_reason to issue an adjustment.",
            )

    branding = tenant_db.fetch_one("SELECT invoice_prefix_client FROM tenant_branding WHERE id = 1")
    prefix = (branding or {}).get("invoice_prefix_client") or "INV-CL-"
    if is_credit_adjustment:
        prefix = f"{prefix}ADJ-"
    invoice_id = str(uuid.uuid4())
    invoice_no = f"{prefix}{period_start.replace('-', '')}-{invoice_id[:6].upper()}"

    total_liters = 0
    total_m3 = Decimal("0")
    subtotal = Decimal("0")
    lines = []

    for grp in verified_groups:
        liters = int(grp["total_liters"])
        qty_m3 = Decimal(str(liters)) / Decimal("1000")
        unit_rate = calculate_unit_rate_m3(
            water_cost_m3=grp["water_cost_m3"],
            asphalt_km_rate=grp["asphalt_km_rate"],
            non_asphalt_km_rate=grp["non_asphalt_km_rate"],
            pumpy_km_rate=grp["pumpy_km_rate"],
            km_asphalt=grp["km_asphalt"],
            km_non_asphalt=grp["km_non_asphalt"],
            km_pumpy=grp["km_pumpy"],
        )
        line_total = Decimal(str(calculate_client_revenue(float(qty_m3), unit_rate)))
        total_liters += liters
        total_m3 += qty_m3
        subtotal += line_total
        lines.append(
            {
                "client_id": grp.get("client_id") or client_id,
                "contract_id": grp.get("contract_id") or contract_id,
                "facility_id": grp["facility_id"],
                "rate_code": grp.get("rate_code"),
                "description": f"{grp['facility_name']} ({period_start} to {period_end})",
                "qty_m3": _round_qty(qty_m3),
                "client_unit_rate_usd": unit_rate,
                "unit_rate_m3": unit_rate,
                "line_total_usd": float(line_total),
            }
        )

    total_usd = _round_money(subtotal + Decimal(str(tax_usd)) + Decimal(str(vat_or_fee_usd)))

    # Contract budget cap evaluation (>=85% warning, >=100% hard cap)
    budget_cap_status = evaluate_budget_cap(utilized_usd=total_usd, budget_cap_usd=None)
    if contract_id:
        c_row = tenant_db.fetch_one(
            "SELECT annual_budget_cap_usd FROM contracts WHERE contract_id = :id",
            {"id": contract_id},
        )
        if c_row and c_row.get("annual_budget_cap_usd") is not None:
            prior = tenant_db.fetch_one(
                """
                SELECT COALESCE(SUM(total_usd), 0) AS billed
                FROM client_invoices
                WHERE contract_id = :id AND status <> 'void'
                """,
                {"id": contract_id},
            )
            cumulative = float((prior or {}).get("billed") or 0) + total_usd
            budget_cap_status = evaluate_budget_cap(
                utilized_usd=cumulative,
                budget_cap_usd=float(c_row["annual_budget_cap_usd"]),
            )
            if budget_cap_status["status"] == "blocked" and bool(payload.get("enforce_budget_cap", False)):
                raise ServiceError(409, budget_cap_status["message"])

    due_date = payload.get("due_date") or (
        date.fromisoformat(period_end) + timedelta(days=30)
    ).isoformat()
    notes = payload.get("notes")
    if is_credit_adjustment:
        notes = f"[CREDIT/ADJUSTMENT: {adjustment_reason}] {notes or ''}".strip()

    fx = dc_svc.resolve_fx_snapshot(
        master_db,
        tenant_db,
        currency=currency,
        fx_regime=payload.get("fx_regime"),
        amount_usd=total_usd,
    )

    tenant_db.execute(
        """
        INSERT INTO client_invoices (
            id, invoice_no, client_id, contract_id, client_name,
            currency, fx_regime, fx_rate_to_usd, amount_original, amount_usd_equivalent,
            period_start, period_end,
            total_liters, total_m3, subtotal_usd, vat_or_fee_usd, tax_usd, total_usd,
            paid_usd, due_date, status, notes
        ) VALUES (
            :id, :invoice_no, :client_id, :contract_id, :client_name,
            :currency, :fx_regime, :fx_rate_to_usd, :amount_original, :amount_usd_equivalent,
            :period_start, :period_end,
            :total_liters, :total_m3, :subtotal_usd, :vat_or_fee_usd, :tax_usd, :total_usd,
            0, :due_date, 'draft', :notes
        )
        """,
        {
            "id": invoice_id,
            "invoice_no": invoice_no,
            "client_id": client_id,
            "contract_id": contract_id,
            "client_name": client_name,
            "currency": fx["currency"],
            "fx_regime": fx["fx_regime"],
            "fx_rate_to_usd": fx["fx_rate_to_usd"],
            "amount_original": fx["amount_original"],
            "amount_usd_equivalent": fx["amount_usd_equivalent"],
            "period_start": period_start,
            "period_end": period_end,
            "total_liters": total_liters,
            "total_m3": _round_qty(total_m3),
            "subtotal_usd": _round_money(subtotal),
            "vat_or_fee_usd": _round_money(vat_or_fee_usd),
            "tax_usd": _round_money(tax_usd),
            "total_usd": total_usd,
            "due_date": _iso_date(due_date),
            "notes": notes,
        },
    )

    for line in lines:
        tenant_db.execute(
            """
            INSERT INTO client_invoice_lines (
                invoice_id, client_id, contract_id, facility_id, rate_code,
                description, qty_m3, client_unit_rate_usd, unit_rate_m3, line_total_usd
            ) VALUES (
                :invoice_id, :client_id, :contract_id, :facility_id, :rate_code,
                :description, :qty_m3, :client_unit_rate_usd, :unit_rate_m3, :line_total_usd
            )
            """,
            {"invoice_id": invoice_id, **line},
        )
    tenant_db.commit()

    invoice = tenant_db.fetch_one("SELECT * FROM client_invoices WHERE id = :id", {"id": invoice_id})
    assert invoice is not None
    invoice["lines"] = tenant_db.fetch_all(
        "SELECT * FROM client_invoice_lines WHERE invoice_id = :id ORDER BY id ASC",
        {"id": invoice_id},
    )
    invoice["budget_cap_status"] = budget_cap_status
    return invoice


def list_client_invoices(
    tenant_db: DBAdapter,
    *,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if client_id:
        clauses.append("client_id = :client_id")
        params["client_id"] = client_id
    if contract_id:
        clauses.append("contract_id = :contract_id")
        params["contract_id"] = contract_id
    where_sql = " AND ".join(clauses)
    invoices = tenant_db.fetch_all(
        f"SELECT * FROM client_invoices WHERE {where_sql} ORDER BY created_at DESC, invoice_no DESC",
        params,
    )
    for inv in invoices:
        inv["lines"] = tenant_db.fetch_all(
            "SELECT * FROM client_invoice_lines WHERE invoice_id = :id ORDER BY id ASC",
            {"id": inv["id"]},
        )
    return invoices


def update_client_invoice_status(
    tenant_db: DBAdapter, invoice_id: str, new_status: str
) -> dict[str, Any]:
    if new_status not in ("issued", "void", "overdue"):
        raise ServiceError(400, f"Invalid client invoice transition status: {new_status}")
    existing = tenant_db.fetch_one("SELECT * FROM client_invoices WHERE id = :id", {"id": invoice_id})
    if not existing:
        raise ServiceError(404, f"Client invoice {invoice_id} not found.")
    cur_status = str(existing.get("status") or "").lower()
    allowed_transitions = {
        "draft": {"issued", "void"},
        "issued": {"overdue", "void"},
        "partially_paid": {"overdue"},
        "overdue": {"void"},
        "paid": set(),
        "void": set(),
    }
    if new_status not in allowed_transitions.get(cur_status, set()):
        raise ServiceError(
            409,
            f"Illegal client invoice state transition: '{cur_status}' -> '{new_status}'.",
        )
    if new_status == "void" and _round_money(existing.get("paid_usd", 0)) > 0:
        raise ServiceError(
            409,
            "Cannot void a client invoice that already has confirmed payments; reverse payments or issue a credit note first.",
        )
    if existing.get("period_start"):
        dc_svc.assert_period_open(tenant_db, _iso_date(existing["period_start"])[:7])
    res_upd = tenant_db.execute(
        "UPDATE client_invoices SET status = :status WHERE id = :id AND status = :cur",
        {"id": invoice_id, "status": new_status, "cur": cur_status},
    )
    if getattr(res_upd, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Client invoice status was modified concurrently.")
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM client_invoices WHERE id = :id", {"id": invoice_id}) or {}
    if new_status == "issued" and updated:
        import accounting_engine as acct_svc

        acct_svc.post_client_invoice_to_gl(
            tenant_db, invoice=updated, actor={"sub": "system", "email": "auto-posting@erp"}
        )
    return updated


# ---------------------------------------------------------------------------
# 7. Subcontractor Invoicing & Payment Certificates (PoD Gate + Net Payable)
# ---------------------------------------------------------------------------

def submit_subcontractor_invoice(
    tenant_db: DBAdapter,
    *,
    subcontractor_id: str,
    payload: Mapping[str, Any],
    master_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    period_start = _iso_date(payload.get("period_start", ""))
    period_end = _iso_date(payload.get("period_end", ""))
    if not period_start or not period_end or period_end < period_start:
        raise ServiceError(400, "Valid period_start and period_end (end >= start) are required.")
    for p in _iter_periods(period_start, period_end):
        dc_svc.assert_period_open(tenant_db, p)

    waybill_bundle_url = validate_safe_url(payload.get("waybill_bundle_url"), "waybill_bundle_url")
    retention_usd = float(payload.get("retention_usd", 0.0))
    penalties_usd = float(payload.get("penalties_usd", 0.0))
    advances_usd = float(payload.get("advances_usd", 0.0))
    if min(retention_usd, penalties_usd, advances_usd) < 0:
        raise ServiceError(400, "retention_usd, penalties_usd, and advances_usd must be >= 0.")

    client_id = payload.get("client_id")
    contract_id = payload.get("contract_id")
    # Server-enforced PoD gate: caller cannot disable PoD verification
    require_pod_signed = True

    clauses = [
        "d.delivery_date >= :start",
        "d.delivery_date <= :end",
        "d.deleted_at IS NULL",
        "d.subcontractor_id = :sub_id",
        "d.status IN ('Pending', 'Verified')",
    ]
    params: dict[str, Any] = {"sub_id": subcontractor_id, "start": period_start, "end": period_end}
    if client_id:
        clauses.append("COALESCE(d.client_id, hf.client_id) = :client_id")
        params["client_id"] = client_id
    if contract_id:
        clauses.append("COALESCE(d.contract_id, hf.contract_id) = :contract_id")
        params["contract_id"] = contract_id
    where_sql = " AND ".join(clauses)

    candidate_rows = tenant_db.fetch_all(
        f"""
        SELECT
            d.id AS delivery_id,
            d.delivery_date,
            d.status AS delivery_status,
            d.qty_liters,
            COALESCE(d.trip_count, 1) AS trip_count,
            d.waybill_no,
            d.pod_signed,
            d.truck_plate,
            hf.id AS facility_id,
            hf.client_id,
            hf.contract_id,
            hf.name AS facility_name,
            hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
            sr.vendor_code, sr.vendor_name,
            sr.cost_rate_usd, sr.rate_type,
            sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        JOIN subcontractor_rates sr
          ON sr.facility_id = hf.id AND sr.subcontractor_id = :sub_id
        WHERE {where_sql}
        ORDER BY hf.id ASC, d.delivery_date ASC, d.id ASC
        """,
        params,
    )

    if not candidate_rows:
        raise ServiceError(
            400,
            "No eligible deliveries found for this subcontractor in the selected period.",
        )

    quarantined_deliveries: list[dict[str, Any]] = []
    grouped: dict[int, dict[str, Any]] = {}
    for row in candidate_rows:
        if str(row.get("delivery_status") or "") != "Verified":
            q_reason = _pod_quarantine_reason(row) or "Delivery is not yet Verified (status=Pending)."
            quarantined_deliveries.append(
                {
                    "delivery_id": row["delivery_id"],
                    "facility_id": row["facility_id"],
                    "delivery_date": _iso_date(row["delivery_date"]),
                    "waybill_no": row.get("waybill_no"),
                    "pod_signed": bool(row.get("pod_signed")),
                    "reason": q_reason,
                }
            )
            continue
        if require_pod_signed:
            q_reason = _pod_quarantine_reason(row)
            if q_reason:
                quarantined_deliveries.append(
                    {
                        "delivery_id": row["delivery_id"],
                        "facility_id": row["facility_id"],
                        "delivery_date": _iso_date(row["delivery_date"]),
                        "waybill_no": row.get("waybill_no"),
                        "pod_signed": bool(row.get("pod_signed")),
                        "reason": q_reason,
                    }
                )
                continue

        fid = int(row["facility_id"])
        if fid not in grouped:
            grouped[fid] = {
                "facility_id": fid,
                "client_id": row.get("client_id") or client_id,
                "contract_id": row.get("contract_id") or contract_id,
                "facility_name": row["facility_name"],
                "truck_plate": row.get("truck_plate"),
                "km_asphalt": row["km_asphalt"],
                "km_non_asphalt": row["km_non_asphalt"],
                "km_pumpy": row["km_pumpy"],
                "vendor_code": row.get("vendor_code"),
                "vendor_name": row.get("vendor_name"),
                "cost_rate_usd": row.get("cost_rate_usd"),
                "rate_type": str(row.get("rate_type") or "per_m3").strip().lower(),
                "water_cost_m3": row["water_cost_m3"],
                "asphalt_km_rate": row["asphalt_km_rate"],
                "non_asphalt_km_rate": row["non_asphalt_km_rate"],
                "pumpy_km_rate": row["pumpy_km_rate"],
                "total_liters": 0,
                "trip_count": 0,
            }
        grouped[fid]["total_liters"] += int(row["qty_liters"])
        grouped[fid]["trip_count"] += int(row["trip_count"] or 1)

    if not grouped:
        raise ServiceError(
            400,
            f"Verification / PoD Gate blocked all {len(quarantined_deliveries)} delivery row(s): Verified status, signed PoD, and waybill_no are required for subcontractor payment certificates.",
        )

    # Duplicate subcontractor certificate overlap guard (blocks re-billing identical periods/facilities)
    sub_overlap_params: dict[str, Any] = {
        "sub_id": subcontractor_id,
        "start": period_start,
        "end": period_end,
    }
    sub_fid_ph = []
    for idx, fid in enumerate(grouped.keys()):
        k = f"sfid_{idx}"
        sub_fid_ph.append(f":{k}")
        sub_overlap_params[k] = fid
    sub_overlap = tenant_db.fetch_one(
        f"""
        SELECT si.invoice_no, si.period_start, si.period_end, sil.facility_id
        FROM subcontractor_invoices si
        JOIN subcontractor_invoice_lines sil ON sil.invoice_id = si.id
        WHERE si.subcontractor_id = :sub_id
          AND si.status <> 'rejected'
          AND si.deleted_at IS NULL
          AND si.period_start <= :end
          AND si.period_end >= :start
          AND sil.facility_id IN ({', '.join(sub_fid_ph)})
        LIMIT 1
        """,
        sub_overlap_params,
    )
    if sub_overlap:
        raise ServiceError(
            409,
            f"Duplicate subcontractor certificate blocked: overlapping certificate "
            f"{sub_overlap['invoice_no']} already covers {sub_overlap['period_start']} to {sub_overlap['period_end']} "
            f"for facility #{sub_overlap['facility_id']}.",
        )

    branding = tenant_db.fetch_one("SELECT invoice_prefix_sub FROM tenant_branding WHERE id = 1")
    prefix = (branding or {}).get("invoice_prefix_sub") or "INV-SUB-"
    invoice_id = str(uuid.uuid4())
    invoice_no = f"{prefix}{period_start.replace('-', '')}-{invoice_id[:6].upper()}"
    cert_no = str(payload.get("cert_no") or f"CERT-{period_start[:7].replace('-', '')}-{invoice_id[:6].upper()}")
    billing_period = str(payload.get("billing_period") or period_start[:7])

    total_liters = 0
    total_m3 = Decimal("0")
    gross_usd = Decimal("0")
    lines = []
    first_grp = next(iter(grouped.values()))
    vendor_code = payload.get("vendor_code") or first_grp.get("vendor_code")
    vendor_name = payload.get("vendor_name") or first_grp.get("vendor_name")

    for grp in grouped.values():
        liters = int(grp["total_liters"])
        qty_m3 = Decimal(str(liters)) / Decimal("1000")
        trips = int(grp["trip_count"])
        rate_type = grp["rate_type"]
        direct_cost = float(grp["cost_rate_usd"]) if grp.get("cost_rate_usd") is not None else 0.0
        if direct_cost > 0:
            cost_rate = _round_rate(direct_cost)
        else:
            cost_rate = calculate_unit_rate_m3(
                water_cost_m3=grp["water_cost_m3"],
                asphalt_km_rate=grp["asphalt_km_rate"],
                non_asphalt_km_rate=grp["non_asphalt_km_rate"],
                pumpy_km_rate=grp["pumpy_km_rate"],
                km_asphalt=grp["km_asphalt"],
                km_non_asphalt=grp["km_non_asphalt"],
                km_pumpy=grp["km_pumpy"],
            )
            rate_type = "per_m3"

        line_total = Decimal(
            str(
                calculate_subcontractor_gross_cost(
                    rate_type=rate_type,
                    cost_rate_usd=cost_rate,
                    verified_m3=float(qty_m3),
                    trip_count=trips,
                )
            )
        )
        effective_unit_m3 = (
            _round_rate(line_total / qty_m3) if qty_m3 > 0 else cost_rate
        )
        total_liters += liters
        total_m3 += qty_m3
        gross_usd += line_total
        lines.append(
            {
                "subcontractor_id": subcontractor_id,
                "client_id": grp.get("client_id") or client_id,
                "contract_id": grp.get("contract_id") or contract_id,
                "facility_id": grp["facility_id"],
                "truck_plate": grp.get("truck_plate"),
                "description": f"Haulage: {grp['facility_name']} ({period_start} to {period_end})",
                "qty_m3": _round_qty(qty_m3),
                "trip_count": trips,
                "rate_type": rate_type,
                "cost_rate_usd": cost_rate,
                "unit_rate_m3": effective_unit_m3,
                "pod_signed": True,
                "line_total_usd": float(line_total),
            }
        )

    gross_rounded = _round_money(gross_usd)
    net_payable_usd = calculate_subcontractor_net_payable(
        gross_amount_usd=gross_rounded,
        retention_usd=retention_usd,
        penalties_usd=penalties_usd,
        advances_usd=advances_usd,
    )

    due_date = payload.get("due_date") or (
        date.fromisoformat(period_end) + timedelta(days=21)
    ).isoformat()

    fx = dc_svc.resolve_fx_snapshot(
        master_db,
        tenant_db,
        currency=payload.get("currency") or "USD",
        fx_regime=payload.get("fx_regime"),
        amount_usd=net_payable_usd,
    )

    tenant_db.execute(
        """
        INSERT INTO subcontractor_invoices (
            id, invoice_no, cert_no, subcontractor_id, vendor_code, vendor_name,
            client_id, contract_id, billing_period,
            currency, fx_regime, fx_rate_to_usd, amount_original, amount_usd_equivalent,
            period_start, period_end,
            total_liters, total_m3, gross_amount_usd, retention_usd, penalties_usd,
            advances_usd, net_payable_usd, total_usd, paid_usd, due_date,
            status, waybill_bundle_url, notes
        ) VALUES (
            :id, :invoice_no, :cert_no, :sub_id, :vendor_code, :vendor_name,
            :client_id, :contract_id, :billing_period,
            :currency, :fx_regime, :fx_rate_to_usd, :amount_original, :amount_usd_equivalent,
            :period_start, :period_end,
            :total_liters, :total_m3, :gross_amount_usd, :retention_usd, :penalties_usd,
            :advances_usd, :net_payable_usd, :total_usd, 0, :due_date,
            'submitted', :waybill_bundle_url, :notes
        )
        """,
        {
            "id": invoice_id,
            "invoice_no": invoice_no,
            "cert_no": cert_no,
            "sub_id": subcontractor_id,
            "vendor_code": vendor_code,
            "vendor_name": vendor_name,
            "client_id": client_id,
            "contract_id": contract_id,
            "billing_period": billing_period,
            "currency": fx["currency"],
            "fx_regime": fx["fx_regime"],
            "fx_rate_to_usd": fx["fx_rate_to_usd"],
            "amount_original": fx["amount_original"],
            "amount_usd_equivalent": fx["amount_usd_equivalent"],
            "period_start": period_start,
            "period_end": period_end,
            "total_liters": total_liters,
            "total_m3": _round_qty(total_m3),
            "gross_amount_usd": gross_rounded,
            "retention_usd": _round_money(retention_usd),
            "penalties_usd": _round_money(penalties_usd),
            "advances_usd": _round_money(advances_usd),
            "net_payable_usd": net_payable_usd,
            "total_usd": net_payable_usd,
            "due_date": _iso_date(due_date),
            "waybill_bundle_url": waybill_bundle_url,
            "notes": payload.get("notes"),
        },
    )
    for line in lines:
        tenant_db.execute(
            """
            INSERT INTO subcontractor_invoice_lines (
                invoice_id, subcontractor_id, client_id, contract_id, facility_id,
                truck_plate, description, qty_m3, trip_count, rate_type,
                cost_rate_usd, unit_rate_m3, pod_signed, line_total_usd
            ) VALUES (
                :invoice_id, :subcontractor_id, :client_id, :contract_id, :facility_id,
                :truck_plate, :description, :qty_m3, :trip_count, :rate_type,
                :cost_rate_usd, :unit_rate_m3, :pod_signed, :line_total_usd
            )
            """,
            {"invoice_id": invoice_id, **line},
        )
    tenant_db.commit()

    inv = tenant_db.fetch_one("SELECT * FROM subcontractor_invoices WHERE id = :id", {"id": invoice_id})
    assert inv is not None
    inv["lines"] = tenant_db.fetch_all(
        "SELECT * FROM subcontractor_invoice_lines WHERE invoice_id = :id ORDER BY id ASC",
        {"id": invoice_id},
    )
    inv["quarantined_deliveries"] = quarantined_deliveries
    return inv


def list_subcontractor_invoices(
    tenant_db: DBAdapter,
    *,
    subcontractor_id: Optional[str] = None,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if subcontractor_id is not None:
        clauses.append("subcontractor_id = :sub_id")
        params["sub_id"] = subcontractor_id
    if client_id is not None:
        clauses.append("client_id = :client_id")
        params["client_id"] = client_id
    if contract_id is not None:
        clauses.append("contract_id = :contract_id")
        params["contract_id"] = contract_id
    where_sql = " AND ".join(clauses)
    invoices = tenant_db.fetch_all(
        f"SELECT * FROM subcontractor_invoices WHERE {where_sql} ORDER BY created_at DESC, invoice_no DESC",
        params,
    )
    for inv in invoices:
        inv["lines"] = tenant_db.fetch_all(
            "SELECT * FROM subcontractor_invoice_lines WHERE invoice_id = :id ORDER BY id ASC",
            {"id": inv["id"]},
        )
    return invoices


def review_subcontractor_invoice(
    tenant_db: DBAdapter,
    *,
    invoice_id: str,
    decision: str,
    notes: Optional[str] = None,
) -> dict[str, Any]:
    if decision not in VALID_SUB_REVIEW_DECISIONS:
        raise ServiceError(400, "Decision must be 'approved' or 'rejected'.")
    for_update = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""
    existing = tenant_db.fetch_one(
        f"SELECT * FROM subcontractor_invoices WHERE id = :id{for_update}",
        {"id": invoice_id},
    )
    if not existing:
        raise ServiceError(404, f"Subcontractor invoice {invoice_id} not found.")
    cur_status = str(existing.get("status") or "").lower()
    if cur_status not in ("draft", "submitted"):
        raise ServiceError(
            409,
            f"Cannot review subcontractor certificate in status '{cur_status}'; only 'draft' or 'submitted' certificates can be approved or rejected.",
        )
    if existing.get("period_start"):
        dc_svc.assert_period_open(tenant_db, _iso_date(existing["period_start"])[:7])
    res = tenant_db.execute(
        """
        UPDATE subcontractor_invoices
        SET status = :status,
            notes = COALESCE(:notes, notes)
        WHERE id = :id AND status IN ('draft', 'submitted')
        """,
        {"id": invoice_id, "status": decision, "notes": notes},
    )
    if getattr(res, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Subcontractor certificate status changed concurrently.")
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM subcontractor_invoices WHERE id = :id", {"id": invoice_id}) or {}
    if decision == "approved" and updated:
        import accounting_engine as acct_svc

        acct_svc.post_subcontractor_invoice_to_gl(
            tenant_db, invoice=updated, actor={"sub": "system", "email": "auto-posting@erp"}
        )
    return updated


# ---------------------------------------------------------------------------
# 8. Unified Invoice Payments Ledger (Client Receipts & Subcontractor Payouts)
# ---------------------------------------------------------------------------

def _validate_payment_method(method: str, method_other: Optional[str]) -> tuple[str, Optional[str]]:
    meta = dc_svc.validate_payment_method_and_metadata(
        {"payment_method": method, "payment_method_other": method_other}
    )
    return str(meta["payment_method"]), meta["payment_method_other"]


def _sync_invoice_paid_totals(tenant_db: DBAdapter, invoice_type: str, invoice_id: str) -> None:
    table = "client_invoices" if invoice_type == "client" else "subcontractor_invoices"
    row = tenant_db.fetch_one(
        """
        SELECT COALESCE(SUM(amount_usd), 0) AS confirmed_paid
        FROM invoice_payments
        WHERE invoice_type = :invoice_type
          AND invoice_id = :invoice_id
          AND status = 'confirmed'
        """,
        {"invoice_type": invoice_type, "invoice_id": invoice_id},
    )
    confirmed_paid = _round_money((row or {}).get("confirmed_paid", 0))
    inv = tenant_db.fetch_one(f"SELECT total_usd, status FROM {table} WHERE id = :id", {"id": invoice_id})
    if not inv:
        return
    total_usd = float(inv["total_usd"])
    if confirmed_paid >= total_usd and total_usd > 0:
        new_status = "paid"
    elif confirmed_paid > 0:
        new_status = "partially_paid"
    else:
        new_status = inv["status"]

    tenant_db.execute(
        f"UPDATE {table} SET paid_usd = :paid_usd, status = :status WHERE id = :id",
        {"paid_usd": confirmed_paid, "status": new_status, "id": invoice_id},
    )


def record_invoice_payment(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    master_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    invoice_type = str(payload.get("invoice_type", "")).strip().lower()
    if invoice_type not in ("client", "subcontractor"):
        raise ServiceError(400, "invoice_type must be 'client' or 'subcontractor'.")

    # Strict RBAC enforcement inside payment service (supports canonical and legacy roles)
    canonical_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if canonical_role == "client_portal" and invoice_type != "client":
        raise ServiceError(403, "Client users can only submit receipts for client invoices.")
    if canonical_role == "subcontractor_portal":
        raise ServiceError(403, "Subcontractors cannot record payouts; view payouts via GET /api/subcontractor/payouts.")
    if canonical_role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{canonical_role}' is not authorized to record invoice payments.")

    invoice_id = str(payload.get("invoice_id", "")).strip()
    currency = dc_svc.normalize_currency(payload.get("currency") or "USD")
    fx_regime = dc_svc.normalize_fx_regime(payload.get("fx_regime"), currency)

    raw_orig = payload.get("amount_original")
    raw_usd = payload.get("amount_usd")
    if raw_orig is not None and float(raw_orig) > 0:
        fx = dc_svc.resolve_fx_snapshot(
            master_db,
            tenant_db,
            currency=currency,
            fx_regime=fx_regime,
            amount_original=float(raw_orig),
        )
    elif raw_usd is not None and float(raw_usd) > 0:
        fx = dc_svc.resolve_fx_snapshot(
            master_db,
            tenant_db,
            currency=currency,
            fx_regime=fx_regime,
            amount_usd=float(raw_usd),
        )
    else:
        raise ServiceError(400, "amount_usd or amount_original must be > 0.")

    amount_usd = float(fx["amount_usd_equivalent"])
    if amount_usd <= 0:
        raise ServiceError(400, "Resolved USD equivalent amount must be > 0.")

    pm = dc_svc.validate_payment_method_and_metadata(payload)
    dup_warning = dc_svc.check_duplicate_payment_reference(
        tenant_db,
        table="invoice_payments",
        transfer_ref=pm["transfer_ref"],
        confirm_duplicate_ref=bool(payload.get("confirm_duplicate_ref", False)),
    )
    receipt_url = validate_safe_url(payload.get("receipt_url"), "receipt_url")

    table = "client_invoices" if invoice_type == "client" else "subcontractor_invoices"
    for_update = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""
    invoice = tenant_db.fetch_one(
        f"SELECT id, status, total_usd, paid_usd, period_start FROM {table} WHERE id = :id{for_update}",
        {"id": invoice_id},
    )
    if not invoice:
        raise ServiceError(404, f"{invoice_type.title()} invoice {invoice_id} not found.")
    if invoice["status"] in ("void", "rejected"):
        raise ServiceError(409, f"Cannot record payment on a {invoice['status']} invoice.")

    total_usd = _round_money(invoice.get("total_usd", 0))
    paid_usd = _round_money(invoice.get("paid_usd", 0))
    pend_row = tenant_db.fetch_one(
        """
        SELECT COALESCE(SUM(amount_usd), 0) AS pend
        FROM invoice_payments
        WHERE invoice_type = :invoice_type AND invoice_id = :invoice_id AND status = 'pending'
        """,
        {"invoice_type": invoice_type, "invoice_id": invoice_id},
    )
    pending_usd = _round_money((pend_row or {}).get("pend", 0))
    open_balance = _round_money(max(0.0, total_usd - paid_usd - pending_usd))
    override_cap = bool(payload.get("override_balance_cap", False))
    override_reason = str(payload.get("override_reason") or "").strip()

    if total_usd > 0 and amount_usd > open_balance + 0.005:
        if not (override_cap and override_reason and canonical_role == "vendor_admin"):
            raise ServiceError(
                409,
                f"Payment amount (${amount_usd:.2f}) exceeds open invoice balance (${open_balance:.2f}, incl. pending ${pending_usd:.2f}). "
                "Provide override_balance_cap=true with an explicit override_reason to authorize overpayment.",
            )

    notes_final = payload.get("notes")
    if override_cap and override_reason:
        prefix = f"[OVERPAYMENT_OVERRIDE: {override_reason}]"
        notes_final = f"{prefix} {notes_final}".strip() if notes_final else prefix

    # Admin-recorded payments can be auto-confirmed when auto_confirm=True; client submissions start pending
    status = "confirmed" if (canonical_role == "vendor_admin" and bool(payload.get("auto_confirm", False))) else "pending"
    payment_id = str(uuid.uuid4())
    receipt_ref = (
        f"IRCP-{datetime.now(timezone.utc).strftime('%Y%m%d')}-{payment_id[:6].upper()}"
        if status == "confirmed"
        else None
    )
    tenant_db.execute(
        """
        INSERT INTO invoice_payments (
            id, invoice_type, invoice_id, amount_usd,
            currency, amount_original, fx_regime, fx_rate_to_usd, amount_usd_equivalent,
            payment_method, payment_method_other,
            wallet_provider, sender_name, sender_phone_or_wallet_id, transfer_ref, exchange_office,
            reference_no, receipt_url, receipt_attachment_ref, receipt_mime, receipt_size_bytes,
            receipt_ref, recorded_by, status, notes
        ) VALUES (
            :id, :invoice_type, :invoice_id, :amount_usd,
            :currency, :amount_original, :fx_regime, :fx_rate_to_usd, :amount_usd_equivalent,
            :payment_method, :payment_method_other,
            :wallet_provider, :sender_name, :sender_phone_or_wallet_id, :transfer_ref, :exchange_office,
            :reference_no, :receipt_url, :receipt_attachment_ref, :receipt_mime, :receipt_size_bytes,
            :receipt_ref, :recorded_by, :status, :notes
        )
        """,
        {
            "id": payment_id,
            "invoice_type": invoice_type,
            "invoice_id": invoice_id,
            "amount_usd": _round_money(amount_usd),
            "currency": fx["currency"],
            "amount_original": fx["amount_original"],
            "fx_regime": fx["fx_regime"],
            "fx_rate_to_usd": fx["fx_rate_to_usd"],
            "amount_usd_equivalent": fx["amount_usd_equivalent"],
            "payment_method": pm["payment_method"],
            "payment_method_other": pm["payment_method_other"],
            "wallet_provider": pm["wallet_provider"],
            "sender_name": pm["sender_name"],
            "sender_phone_or_wallet_id": pm["sender_phone_or_wallet_id"],
            "transfer_ref": pm["transfer_ref"],
            "exchange_office": pm["exchange_office"],
            "reference_no": payload.get("reference_no") or pm["transfer_ref"],
            "receipt_url": receipt_url,
            "receipt_attachment_ref": pm["receipt_attachment_ref"],
            "receipt_mime": pm["receipt_mime"],
            "receipt_size_bytes": pm["receipt_size_bytes"],
            "receipt_ref": receipt_ref,
            "recorded_by": str(actor["sub"]),
            "status": status,
            "notes": notes_final,
        },
    )
    if status == "confirmed":
        _sync_invoice_paid_totals(tenant_db, invoice_type, invoice_id)
    tenant_db.commit()
    created = tenant_db.fetch_one("SELECT * FROM invoice_payments WHERE id = :id", {"id": payment_id}) or {}
    if status == "confirmed" and created:
        import accounting_engine as acct_svc

        inv_full = tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": invoice_id}) or {}
        acct_svc.post_payment_to_gl(tenant_db, payment=created, invoice=inv_full, actor=actor)
    if dup_warning:
        created["duplicate_reference_warning"] = dup_warning
    return created


def confirm_invoice_payment(
    tenant_db: DBAdapter, *, payment_id: str, decision: str
) -> dict[str, Any]:
    if decision not in ("confirmed", "rejected"):
        raise ServiceError(400, "Payment decision must be 'confirmed' or 'rejected'.")
    for_update = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""
    payment = tenant_db.fetch_one(
        f"SELECT * FROM invoice_payments WHERE id = :id{for_update}",
        {"id": payment_id},
    )
    if not payment:
        raise ServiceError(404, f"Payment {payment_id} not found.")
    if str(payment.get("status") or "").lower() != "pending":
        raise ServiceError(
            409,
            f"Payment is already '{payment.get('status')}' and cannot be decided again.",
        )

    inv_type = str(payment["invoice_type"])
    inv_id = str(payment["invoice_id"])
    inv_table = "client_invoices" if inv_type == "client" else "subcontractor_invoices"
    inv = tenant_db.fetch_one(
        f"SELECT id, status, total_usd, paid_usd FROM {inv_table} WHERE id = :id{for_update}",
        {"id": inv_id},
    )
    if not inv:
        tenant_db.rollback()
        raise ServiceError(404, f"Linked {inv_type} invoice {inv_id} not found.")

    if decision == "confirmed":
        if inv["status"] in ("void", "rejected"):
            tenant_db.rollback()
            raise ServiceError(409, f"Cannot confirm payment on a {inv['status']} invoice.")
        total_usd = _round_money(inv.get("total_usd", 0))
        paid_usd = _round_money(inv.get("paid_usd", 0))
        pay_amt = _round_money(payment.get("amount_usd", 0))
        has_override = "[OVERPAYMENT_OVERRIDE:" in str(payment.get("notes") or "")
        if total_usd > 0 and (paid_usd + pay_amt) > total_usd + 0.005 and not has_override:
            tenant_db.rollback()
            raise ServiceError(
                409,
                f"Confirming payment (${pay_amt:.2f}) would overpay invoice (already paid ${paid_usd:.2f} of ${total_usd:.2f}).",
            )

    receipt_ref = payment.get("receipt_ref") or (
        f"IRCP-{datetime.now(timezone.utc).strftime('%Y%m%d')}-{str(payment_id)[:6].upper()}"
        if decision == "confirmed"
        else None
    )
    res_upd = tenant_db.execute(
        "UPDATE invoice_payments SET status = :status, receipt_ref = COALESCE(receipt_ref, :rcp) WHERE id = :id AND status = 'pending'",
        {"id": payment_id, "status": decision, "rcp": receipt_ref},
    )
    if getattr(res_upd, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Payment was already decided concurrently.")
    _sync_invoice_paid_totals(tenant_db, inv_type, inv_id)
    tenant_db.commit()
    confirmed = tenant_db.fetch_one("SELECT * FROM invoice_payments WHERE id = :id", {"id": payment_id}) or {}
    if decision == "confirmed" and confirmed:
        import accounting_engine as acct_svc

        inv_full = tenant_db.fetch_one(f"SELECT * FROM {inv_table} WHERE id = :id", {"id": inv_id}) or {}
        acct_svc.post_payment_to_gl(
            tenant_db, payment=confirmed, invoice=inv_full, actor={"sub": "system", "email": "auto-posting@erp"}
        )
    return confirmed


def list_invoice_payments(
    tenant_db: DBAdapter,
    *,
    invoice_type: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    client_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    if subcontractor_id is not None:
        return tenant_db.fetch_all(
            """
            SELECT ip.*
            FROM invoice_payments ip
            JOIN subcontractor_invoices si ON si.id = ip.invoice_id
            WHERE ip.invoice_type = 'subcontractor'
              AND si.subcontractor_id = :sub_id
            ORDER BY ip.paid_at DESC
            """,
            {"sub_id": subcontractor_id},
        )
    if client_id is not None:
        return tenant_db.fetch_all(
            """
            SELECT ip.*
            FROM invoice_payments ip
            JOIN client_invoices ci ON ci.id = ip.invoice_id
            WHERE ip.invoice_type = 'client'
              AND ci.client_id = :client_id
            ORDER BY ip.paid_at DESC
            """,
            {"client_id": client_id},
        )
    if invoice_type is not None:
        return tenant_db.fetch_all(
            """
            SELECT * FROM invoice_payments
            WHERE invoice_type = :invoice_type
            ORDER BY paid_at DESC
            """,
            {"invoice_type": invoice_type},
        )
    return tenant_db.fetch_all("SELECT * FROM invoice_payments ORDER BY paid_at DESC")


# ---------------------------------------------------------------------------
# 9. Platform Billing Portal (/api/billing/* — Exempt from HTTP 402 Gate)
# ---------------------------------------------------------------------------

def get_tenant_billing_status(
    master_db: DBAdapter, tenant: Mapping[str, Any]
) -> dict[str, Any]:
    plan = master_db.fetch_one(
        "SELECT id, code, name, monthly_price_usd, max_facilities, max_subcontractors FROM billing_plans WHERE id = :plan_id",
        {"plan_id": tenant.get("plan_id")},
    )
    sub = master_db.fetch_one(
        """
        SELECT id, status, billing_cycle, billing_cycle_other,
               current_period_start, current_period_end, grace_period_ends_at
        FROM platform_subscriptions
        WHERE tenant_id = :tenant_id
        ORDER BY updated_at DESC LIMIT 1
        """,
        {"tenant_id": str(tenant["id"])},
    )
    payments = master_db.fetch_all(
        """
        SELECT id, amount_usd, currency, amount_original, fx_regime, fx_rate_to_usd, amount_usd_equivalent,
               payment_method, payment_method_other, wallet_provider, sender_name,
               sender_phone_or_wallet_id, transfer_ref, exchange_office,
               payment_ref, receipt_url, receipt_attachment_ref, receipt_ref,
               status, rejection_reason, created_at, verified_at
        FROM platform_payments
        WHERE tenant_id = :tenant_id
        ORDER BY created_at DESC
        """,
        {"tenant_id": str(tenant["id"])},
    )
    return {
        "tenant_slug": tenant["slug"],
        "subscription_status": tenant.get("subscription_status", "active"),
        "plan": plan,
        "subscription": sub,
        "payments": payments,
        "payment_methods": PAYMENT_METHODS,
    }


def submit_platform_payment(
    master_db: DBAdapter,
    tenant: Mapping[str, Any],
    payload: Mapping[str, Any],
    tenant_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    currency = dc_svc.normalize_currency(payload.get("currency") or "USD")
    fx_regime = dc_svc.normalize_fx_regime(payload.get("fx_regime"), currency)
    raw_orig = payload.get("amount_original")
    raw_usd = payload.get("amount_usd")
    if raw_orig is not None and float(raw_orig) > 0:
        fx = dc_svc.resolve_fx_snapshot(
            master_db,
            tenant_db,
            currency=currency,
            fx_regime=fx_regime,
            amount_original=float(raw_orig),
        )
    elif raw_usd is not None and float(raw_usd) > 0:
        fx = dc_svc.resolve_fx_snapshot(
            master_db,
            tenant_db,
            currency=currency,
            fx_regime=fx_regime,
            amount_usd=float(raw_usd),
        )
    else:
        raise ServiceError(400, "amount_usd or amount_original must be > 0.")

    amount_usd = float(fx["amount_usd_equivalent"])
    if amount_usd <= 0:
        raise ServiceError(400, "Resolved USD equivalent amount must be > 0.")

    pm = dc_svc.validate_payment_method_and_metadata(payload)
    dup_warning = dc_svc.check_duplicate_payment_reference(
        master_db,
        table="platform_payments",
        transfer_ref=pm["transfer_ref"],
        confirm_duplicate_ref=bool(payload.get("confirm_duplicate_ref", False)),
        tenant_id=str(tenant["id"]),
    )
    receipt_url = validate_safe_url(payload.get("receipt_url"), "receipt_url")
    payment_id = str(uuid.uuid4())
    master_db.execute(
        """
        INSERT INTO platform_payments (
            id, tenant_id, amount_usd,
            currency, amount_original, fx_regime, fx_rate_to_usd, amount_usd_equivalent,
            payment_method, payment_method_other,
            wallet_provider, sender_name, sender_phone_or_wallet_id, transfer_ref, exchange_office,
            payment_ref, receipt_url, receipt_attachment_ref, receipt_mime, receipt_size_bytes,
            billing_cycle, status, notes
        ) VALUES (
            :id, :tenant_id, :amount_usd,
            :currency, :amount_original, :fx_regime, :fx_rate_to_usd, :amount_usd_equivalent,
            :payment_method, :payment_method_other,
            :wallet_provider, :sender_name, :sender_phone_or_wallet_id, :transfer_ref, :exchange_office,
            :payment_ref, :receipt_url, :receipt_attachment_ref, :receipt_mime, :receipt_size_bytes,
            :billing_cycle, 'pending', :notes
        )
        """,
        {
            "id": payment_id,
            "tenant_id": str(tenant["id"]),
            "amount_usd": _round_money(amount_usd),
            "currency": fx["currency"],
            "amount_original": fx["amount_original"],
            "fx_regime": fx["fx_regime"],
            "fx_rate_to_usd": fx["fx_rate_to_usd"],
            "amount_usd_equivalent": fx["amount_usd_equivalent"],
            "payment_method": pm["payment_method"],
            "payment_method_other": pm["payment_method_other"],
            "wallet_provider": pm["wallet_provider"],
            "sender_name": pm["sender_name"],
            "sender_phone_or_wallet_id": pm["sender_phone_or_wallet_id"],
            "transfer_ref": pm["transfer_ref"],
            "exchange_office": pm["exchange_office"],
            "payment_ref": payload.get("payment_ref") or pm["transfer_ref"],
            "receipt_url": receipt_url,
            "receipt_attachment_ref": pm["receipt_attachment_ref"],
            "receipt_mime": pm["receipt_mime"],
            "receipt_size_bytes": pm["receipt_size_bytes"],
            "billing_cycle": payload.get("billing_cycle"),
            "notes": payload.get("notes"),
        },
    )
    master_db.commit()
    created = master_db.fetch_one("SELECT * FROM platform_payments WHERE id = :id", {"id": payment_id}) or {}
    if dup_warning:
        created["duplicate_reference_warning"] = dup_warning
    return created
