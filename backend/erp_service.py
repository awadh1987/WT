"""
Core ERP Business Services (Phase 2).
Implements white-label branding sync, facilities CRUD, locked LTA rate reads,
subcontractor rates, gross margin analytics, 365-day deliveries & WHO verification,
Client & Subcontractor invoicing (with duplicate-billing guard), and unified payments.
All database queries are strictly parameterized through DBAdapter.
"""

from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Callable, Mapping, Optional

from auth import create_host_bound_token
from db_adapter import DBAdapter, ServiceError, validate_safe_url
from tenant_provisioner import validate_hex_color, verify_password_scrypt

PAYMENT_METHODS = [
    {"code": "bank_transfer", "label": "Bank Transfer"},
    {"code": "kuraimi", "label": "Al-Kuraimi Islamic Microfinance Bank"},
    {"code": "wire_usd", "label": "International Wire (USD)"},
    {"code": "cheque", "label": "Cheque"},
    {"code": "cash", "label": "Cash"},
    {"code": "other", "label": "Other (Specify)"},
]
VALID_PAYMENT_METHOD_CODES = {m["code"] for m in PAYMENT_METHODS}
VALID_DELIVERY_STATUSES = {"Pending", "Verified", "Rejected"}
VALID_SUB_REVIEW_DECISIONS = {"approved", "rejected"}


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
    Computes composite USD/m3 delivery rate matching the WHO Yemen LTA & Subcontractor workbooks:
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

    logo_url = branding.get("logo_url") or tenant.get("logo_url") or "/assets/wac_logo.png"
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
        "logo_url", "/assets/wac_logo.png"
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
) -> dict[str, Any]:
    clean_email = email.strip().lower()
    user = tenant_db.fetch_one(
        """
        SELECT id, email, password_hash, full_name, role, org_name, is_active
        FROM users
        WHERE lower(email) = :email
        """,
        {"email": clean_email},
    )
    if not user or not user.get("is_active"):
        raise ServiceError(401, "Invalid email or password.")
    if not verify_password_scrypt(password, str(user["password_hash"])):
        raise ServiceError(401, "Invalid email or password.")

    token = create_host_bound_token(
        user_id=str(user["id"]),
        email=str(user["email"]),
        full_name=str(user["full_name"]),
        role=str(user["role"]),
        tenant_id=str(tenant["id"]),
        tenant_slug=str(tenant["slug"]),
        host=incoming_host,
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": str(user["id"]),
            "email": user["email"],
            "full_name": user["full_name"],
            "role": user["role"],
            "org_name": user["org_name"],
            "tenant_slug": tenant["slug"],
        },
    }


# ---------------------------------------------------------------------------
# 3. Locked LTA Rates & Health Facilities
# ---------------------------------------------------------------------------

def list_lta_rates(tenant_db: DBAdapter) -> list[dict[str, Any]]:
    rows = tenant_db.fetch_all(
        """
        SELECT id, hub_fo, destination, lookup_key,
               water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate,
               lta_ref, valid_until, is_locked
        FROM lta_rates
        ORDER BY id ASC
        """
    )
    for row in rows:
        row["is_locked"] = bool(row["is_locked"])
        row["valid_until"] = _iso_date(row["valid_until"])
    return rows


def list_facilities(
    tenant_db: DBAdapter,
    *,
    include_lta_rates: bool = True,
    subcontractor_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    if subcontractor_id is not None:
        # Subcontractor only sees assigned facilities with their own agreed rates (never LTA rates)
        return tenant_db.fetch_all(
            """
            SELECT hf.id, hf.name, hf.hub_fo, hf.hub_fo_other, hf.destination,
                   hf.monthly_liters, hf.duration_months,
                   hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy, hf.road_type_other,
                   hf.is_active,
                   sr.water_cost_m3 AS sub_water_cost_m3,
                   sr.asphalt_km_rate AS sub_asphalt_km_rate,
                   sr.non_asphalt_km_rate AS sub_non_asphalt_km_rate,
                   sr.pumpy_km_rate AS sub_pumpy_km_rate
            FROM health_facilities hf
            JOIN subcontractor_rates sr ON sr.facility_id = hf.id
            WHERE sr.subcontractor_id = :sub_id AND hf.is_active = TRUE
            ORDER BY hf.id ASC
            """,
            {"sub_id": subcontractor_id},
        )

    if include_lta_rates:
        rows = tenant_db.fetch_all(
            """
            SELECT hf.id, hf.name, hf.hub_fo, hf.hub_fo_other, hf.destination,
                   hf.lta_rate_id, hf.monthly_liters, hf.duration_months,
                   hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy, hf.road_type_other,
                   hf.is_active,
                   lr.lookup_key AS lta_lookup_key,
                   lr.water_cost_m3 AS lta_water_cost_m3,
                   lr.asphalt_km_rate AS lta_asphalt_km_rate,
                   lr.non_asphalt_km_rate AS lta_non_asphalt_km_rate,
                   lr.pumpy_km_rate AS lta_pumpy_km_rate,
                   lr.lta_ref, lr.valid_until
            FROM health_facilities hf
            LEFT JOIN lta_rates lr ON lr.id = hf.lta_rate_id
            ORDER BY hf.id ASC
            """
        )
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
        return rows

    return tenant_db.fetch_all(
        """
        SELECT id, name, hub_fo, hub_fo_other, destination,
               monthly_liters, duration_months,
               km_asphalt, km_non_asphalt, km_pumpy, road_type_other, is_active
        FROM health_facilities
        ORDER BY id ASC
        """
    )


def create_facility(tenant_db: DBAdapter, payload: Mapping[str, Any]) -> dict[str, Any]:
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

    km_asphalt = float(payload.get("km_asphalt", 0))
    km_non_asphalt = float(payload.get("km_non_asphalt", 0))
    km_pumpy = float(payload.get("km_pumpy", 0))
    if km_asphalt < 0 or km_non_asphalt < 0 or km_pumpy < 0:
        raise ServiceError(400, "Distance km values must be >= 0.")

    lta_rate_id = payload.get("lta_rate_id")
    if lta_rate_id is None:
        matched = tenant_db.fetch_one(
            "SELECT id FROM lta_rates WHERE hub_fo = :hub_fo AND destination = :destination",
            {"hub_fo": hub_fo, "destination": destination},
        )
        if matched:
            lta_rate_id = matched["id"]

    tenant_db.execute(
        """
        INSERT INTO health_facilities (
            name, hub_fo, hub_fo_other, destination, lta_rate_id,
            monthly_liters, duration_months,
            km_asphalt, km_non_asphalt, km_pumpy, road_type_other, is_active
        ) VALUES (
            :name, :hub_fo, :hub_fo_other, :destination, :lta_rate_id,
            :monthly_liters, :duration_months,
            :km_asphalt, :km_non_asphalt, :km_pumpy, :road_type_other, TRUE
        )
        """,
        {
            "name": name,
            "hub_fo": hub_fo,
            "hub_fo_other": hub_fo_other.strip() if isinstance(hub_fo_other, str) else None,
            "destination": destination,
            "lta_rate_id": lta_rate_id,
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
    tenant_db: DBAdapter, facility_id: int, payload: Mapping[str, Any]
) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT * FROM health_facilities WHERE id = :id", {"id": facility_id}
    )
    if not existing:
        raise ServiceError(404, f"Health facility {facility_id} not found.")

    merged = {
        "id": facility_id,
        "name": str(payload.get("name", existing["name"])).strip(),
        "hub_fo": str(payload.get("hub_fo", existing["hub_fo"])).strip(),
        "hub_fo_other": payload.get("hub_fo_other", existing.get("hub_fo_other")),
        "destination": str(payload.get("destination", existing["destination"])).strip(),
        "lta_rate_id": payload.get("lta_rate_id", existing.get("lta_rate_id")),
        "monthly_liters": int(payload.get("monthly_liters", existing["monthly_liters"])),
        "duration_months": int(payload.get("duration_months", existing["duration_months"])),
        "km_asphalt": float(payload.get("km_asphalt", existing["km_asphalt"])),
        "km_non_asphalt": float(payload.get("km_non_asphalt", existing["km_non_asphalt"])),
        "km_pumpy": float(payload.get("km_pumpy", existing["km_pumpy"])),
        "road_type_other": payload.get("road_type_other", existing.get("road_type_other")),
        "is_active": bool(payload.get("is_active", existing["is_active"])),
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
    tenant_db.execute(
        "UPDATE health_facilities SET is_active = FALSE WHERE id = :id",
        {"id": facility_id},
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

    sub_user = tenant_db.fetch_one(
        "SELECT id, role FROM users WHERE id = :id", {"id": sub_id}
    )
    if not sub_user or sub_user["role"] != "subcontractor":
        raise ServiceError(404, "Subcontractor user not found.")

    water = float(payload.get("water_cost_m3", 0))
    asphalt = float(payload.get("asphalt_km_rate", 0))
    non_asphalt = float(payload.get("non_asphalt_km_rate", 0))
    pumpy = float(payload.get("pumpy_km_rate", 0))
    if min(water, asphalt, non_asphalt, pumpy) < 0:
        raise ServiceError(400, "Subcontractor rate components must be >= 0.")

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
            SET water_cost_m3 = :water,
                asphalt_km_rate = :asphalt,
                non_asphalt_km_rate = :non_asphalt,
                pumpy_km_rate = :pumpy
            WHERE id = :id
            """,
            {
                "id": existing["id"],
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
                subcontractor_id, facility_id,
                water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate
            ) VALUES (
                :sub_id, :facility_id, :water, :asphalt, :non_asphalt, :pumpy
            )
            """,
            {
                "sub_id": sub_id,
                "facility_id": facility_id,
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
    tenant_db: DBAdapter, *, subcontractor_id: Optional[str] = None
) -> list[dict[str, Any]]:
    if subcontractor_id is not None:
        return tenant_db.fetch_all(
            """
            SELECT sr.id, sr.subcontractor_id, sr.facility_id, hf.name AS facility_name,
                   sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate
            FROM subcontractor_rates sr
            JOIN health_facilities hf ON hf.id = sr.facility_id
            WHERE sr.subcontractor_id = :sub_id
            ORDER BY sr.facility_id ASC
            """,
            {"sub_id": subcontractor_id},
        )
    return tenant_db.fetch_all(
        """
        SELECT sr.id, sr.subcontractor_id, u.full_name AS subcontractor_name,
               sr.facility_id, hf.name AS facility_name,
               sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate
        FROM subcontractor_rates sr
        JOIN users u ON u.id = sr.subcontractor_id
        JOIN health_facilities hf ON hf.id = sr.facility_id
        ORDER BY sr.facility_id ASC
        """
    )


def get_gross_margin_analytics(tenant_db: DBAdapter) -> dict[str, Any]:
    rows = tenant_db.fetch_all(
        """
        SELECT
            hf.id AS facility_id,
            hf.name AS facility_name,
            hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
            lr.water_cost_m3 AS lta_water,
            lr.asphalt_km_rate AS lta_asphalt,
            lr.non_asphalt_km_rate AS lta_non_asphalt,
            lr.pumpy_km_rate AS lta_pumpy,
            sr.water_cost_m3 AS sub_water,
            sr.asphalt_km_rate AS sub_asphalt,
            sr.non_asphalt_km_rate AS sub_non_asphalt,
            sr.pumpy_km_rate AS sub_pumpy,
            COALESCE(SUM(CASE WHEN d.status = 'Verified' THEN d.qty_liters ELSE 0 END), 0) AS verified_liters
        FROM health_facilities hf
        LEFT JOIN lta_rates lr ON lr.id = hf.lta_rate_id
        LEFT JOIN subcontractor_rates sr ON sr.facility_id = hf.id
        LEFT JOIN daily_deliveries d ON d.facility_id = hf.id
        GROUP BY hf.id, hf.name, hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
                 lr.water_cost_m3, lr.asphalt_km_rate, lr.non_asphalt_km_rate, lr.pumpy_km_rate,
                 sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate
        ORDER BY hf.id ASC
        """
    )

    facilities_summary = []
    total_revenue = Decimal("0")
    total_cost = Decimal("0")
    total_m3 = Decimal("0")

    for r in rows:
        qty_m3 = Decimal(str(r["verified_liters"])) / Decimal("1000")
        lta_rate = (
            calculate_unit_rate_m3(
                water_cost_m3=r["lta_water"],
                asphalt_km_rate=r["lta_asphalt"],
                non_asphalt_km_rate=r["lta_non_asphalt"],
                pumpy_km_rate=r["lta_pumpy"],
                km_asphalt=r["km_asphalt"],
                km_non_asphalt=r["km_non_asphalt"],
                km_pumpy=r["km_pumpy"],
            )
            if r["lta_water"] is not None
            else 0.0
        )
        sub_rate = (
            calculate_unit_rate_m3(
                water_cost_m3=r["sub_water"],
                asphalt_km_rate=r["sub_asphalt"],
                non_asphalt_km_rate=r["sub_non_asphalt"],
                pumpy_km_rate=r["sub_pumpy"],
                km_asphalt=r["km_asphalt"],
                km_non_asphalt=r["km_non_asphalt"],
                km_pumpy=r["km_pumpy"],
            )
            if r["sub_water"] is not None
            else 0.0
        )
        rev = qty_m3 * Decimal(str(lta_rate))
        cost = qty_m3 * Decimal(str(sub_rate))
        margin = rev - cost
        total_revenue += rev
        total_cost += cost
        total_m3 += qty_m3

        facilities_summary.append(
            {
                "facility_id": r["facility_id"],
                "facility_name": r["facility_name"],
                "verified_m3": _round_qty(qty_m3),
                "lta_unit_rate_m3": lta_rate,
                "sub_unit_rate_m3": sub_rate,
                "revenue_usd": _round_money(rev),
                "subcontractor_cost_usd": _round_money(cost),
                "gross_margin_usd": _round_money(margin),
                "margin_pct": round(float(margin / rev * 100), 2) if rev > 0 else 0.0,
            }
        )

    gross_margin = total_revenue - total_cost
    return {
        "total_verified_m3": _round_qty(total_m3),
        "total_revenue_usd": _round_money(total_revenue),
        "total_subcontractor_cost_usd": _round_money(total_cost),
        "gross_margin_usd": _round_money(gross_margin),
        "margin_pct": round(float(gross_margin / total_revenue * 100), 2)
        if total_revenue > 0
        else 0.0,
        "facilities": facilities_summary,
    }


# ---------------------------------------------------------------------------
# 5. Daily Deliveries (365-Day Matrix + Waybill/FRC Compliance + Verification)
# ---------------------------------------------------------------------------

def create_delivery(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    facility_id = int(payload.get("facility_id", 0))
    delivery_date = _iso_date(payload.get("delivery_date", ""))
    qty_liters = int(payload.get("qty_liters", -1))
    if facility_id <= 0 or not delivery_date:
        raise ServiceError(400, "facility_id and delivery_date are required.")
    if qty_liters < 0:
        raise ServiceError(400, "qty_liters must be >= 0.")

    frc = payload.get("frc_mg_l")
    if frc is not None:
        frc = float(frc)
        if frc < 0 or frc > 5.0:
            raise ServiceError(400, "frc_mg_l chlorine reading must be between 0.0 and 5.0 mg/L.")

    if actor["role"] == "subcontractor":
        assigned = tenant_db.fetch_one(
            """
            SELECT 1 AS ok FROM subcontractor_rates
            WHERE subcontractor_id = :sub_id AND facility_id = :facility_id
            """,
            {"sub_id": actor["sub"], "facility_id": facility_id},
        )
        if not assigned:
            raise ServiceError(
                403, "Subcontractor is not assigned to this health facility."
            )

    tenant_db.execute(
        """
        INSERT INTO daily_deliveries (
            facility_id, delivery_date, qty_liters,
            waybill_no, truck_plate, driver_name,
            frc_mg_l, tanker_clean, status, entered_by, remarks
        ) VALUES (
            :facility_id, :delivery_date, :qty_liters,
            :waybill_no, :truck_plate, :driver_name,
            :frc_mg_l, :tanker_clean, 'Pending', :entered_by, :remarks
        )
        """,
        {
            "facility_id": facility_id,
            "delivery_date": delivery_date,
            "qty_liters": qty_liters,
            "waybill_no": payload.get("waybill_no"),
            "truck_plate": payload.get("truck_plate"),
            "driver_name": payload.get("driver_name"),
            "frc_mg_l": frc,
            "tanker_clean": bool(payload.get("tanker_clean", True)),
            "entered_by": str(actor["sub"]),
            "remarks": payload.get("remarks"),
        },
    )
    tenant_db.commit()
    return (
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


def list_deliveries(
    tenant_db: DBAdapter,
    *,
    facility_id: Optional[int] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    status: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if facility_id is not None:
        clauses.append("d.facility_id = :facility_id")
        params["facility_id"] = facility_id
    if start_date:
        clauses.append("d.delivery_date >= :start_date")
        params["start_date"] = _iso_date(start_date)
    if end_date:
        clauses.append("d.delivery_date <= :end_date")
        params["end_date"] = _iso_date(end_date)
    if status:
        clauses.append("d.status = :status")
        params["status"] = status
    if subcontractor_id is not None:
        clauses.append(
            "d.facility_id IN (SELECT facility_id FROM subcontractor_rates WHERE subcontractor_id = :sub_id)"
        )
        params["sub_id"] = subcontractor_id

    where_sql = " AND ".join(clauses)
    return tenant_db.fetch_all(
        f"""
        SELECT d.*, hf.name AS facility_name
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        WHERE {where_sql}
        ORDER BY d.delivery_date ASC, d.id ASC
        """,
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
        "SELECT id FROM daily_deliveries WHERE id = :id", {"id": delivery_id}
    )
    if not existing:
        raise ServiceError(404, f"Delivery {delivery_id} not found.")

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

def generate_client_invoice(
    tenant_db: DBAdapter,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    period_start = _iso_date(payload.get("period_start", ""))
    period_end = _iso_date(payload.get("period_end", ""))
    if not period_start or not period_end or period_end < period_start:
        raise ServiceError(400, "Valid period_start and period_end (end >= start) are required.")

    client_name = str(payload.get("client_name", "WHO Yemen")).strip() or "WHO Yemen"
    tax_usd = float(payload.get("tax_usd", 0.0))
    if tax_usd < 0:
        raise ServiceError(400, "tax_usd must be >= 0.")

    is_credit_adjustment = bool(payload.get("is_credit_adjustment", False))
    adjustment_reason = str(payload.get("adjustment_reason", "") or "").strip()
    if is_credit_adjustment and not adjustment_reason:
        raise ServiceError(
            400,
            "adjustment_reason is required when generating an explicit credit/adjustment invoice.",
        )

    facility_ids = payload.get("facility_ids")
    params: dict[str, Any] = {"start": period_start, "end": period_end}
    fac_filter = ""
    if facility_ids:
        placeholders = []
        for idx, fid in enumerate(facility_ids):
            key = f"fid_{idx}"
            placeholders.append(f":{key}")
            params[key] = int(fid)
        fac_filter = f" AND d.facility_id IN ({', '.join(placeholders)})"

    verified_groups = tenant_db.fetch_all(
        f"""
        SELECT
            hf.id AS facility_id,
            hf.name AS facility_name,
            hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
            lr.water_cost_m3, lr.asphalt_km_rate, lr.non_asphalt_km_rate, lr.pumpy_km_rate,
            SUM(d.qty_liters) AS total_liters
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        JOIN lta_rates lr ON lr.id = hf.lta_rate_id
        WHERE d.status = 'Verified'
          AND d.delivery_date >= :start
          AND d.delivery_date <= :end
          {fac_filter}
        GROUP BY hf.id, hf.name, hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
                 lr.water_cost_m3, lr.asphalt_km_rate, lr.non_asphalt_km_rate, lr.pumpy_km_rate
        ORDER BY hf.id ASC
        """,
        params,
    )

    if not verified_groups:
        raise ServiceError(
            400,
            "No Verified daily deliveries found for the selected date range and facilities.",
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
        line_total = Decimal(str(_round_money(qty_m3 * Decimal(str(unit_rate)))))
        total_liters += liters
        total_m3 += qty_m3
        subtotal += line_total
        lines.append(
            {
                "facility_id": grp["facility_id"],
                "description": f"{grp['facility_name']} ({period_start} to {period_end})",
                "qty_m3": _round_qty(qty_m3),
                "unit_rate_m3": unit_rate,
                "line_total_usd": float(line_total),
            }
        )

    total_usd = _round_money(subtotal + Decimal(str(tax_usd)))
    due_date = payload.get("due_date") or (
        date.fromisoformat(period_end) + timedelta(days=30)
    ).isoformat()
    notes = payload.get("notes")
    if is_credit_adjustment:
        notes = f"[CREDIT/ADJUSTMENT: {adjustment_reason}] {notes or ''}".strip()

    tenant_db.execute(
        """
        INSERT INTO client_invoices (
            id, invoice_no, client_name, period_start, period_end,
            total_liters, total_m3, subtotal_usd, tax_usd, total_usd,
            paid_usd, due_date, status, notes
        ) VALUES (
            :id, :invoice_no, :client_name, :period_start, :period_end,
            :total_liters, :total_m3, :subtotal_usd, :tax_usd, :total_usd,
            0, :due_date, 'draft', :notes
        )
        """,
        {
            "id": invoice_id,
            "invoice_no": invoice_no,
            "client_name": client_name,
            "period_start": period_start,
            "period_end": period_end,
            "total_liters": total_liters,
            "total_m3": _round_qty(total_m3),
            "subtotal_usd": _round_money(subtotal),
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
                invoice_id, facility_id, description, qty_m3, unit_rate_m3, line_total_usd
            ) VALUES (
                :invoice_id, :facility_id, :description, :qty_m3, :unit_rate_m3, :line_total_usd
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
    return invoice


def list_client_invoices(tenant_db: DBAdapter) -> list[dict[str, Any]]:
    invoices = tenant_db.fetch_all(
        "SELECT * FROM client_invoices ORDER BY created_at DESC, invoice_no DESC"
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
    tenant_db.execute(
        "UPDATE client_invoices SET status = :status WHERE id = :id",
        {"id": invoice_id, "status": new_status},
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM client_invoices WHERE id = :id", {"id": invoice_id}) or {}


# ---------------------------------------------------------------------------
# 7. Subcontractor Invoicing (Submission, Approval/Rejection, Payouts)
# ---------------------------------------------------------------------------

def submit_subcontractor_invoice(
    tenant_db: DBAdapter,
    *,
    subcontractor_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    period_start = _iso_date(payload.get("period_start", ""))
    period_end = _iso_date(payload.get("period_end", ""))
    if not period_start or not period_end or period_end < period_start:
        raise ServiceError(400, "Valid period_start and period_end (end >= start) are required.")

    waybill_bundle_url = validate_safe_url(payload.get("waybill_bundle_url"), "waybill_bundle_url")

    delivered_groups = tenant_db.fetch_all(
        """
        SELECT
            hf.id AS facility_id,
            hf.name AS facility_name,
            hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
            sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate,
            SUM(d.qty_liters) AS total_liters
        FROM daily_deliveries d
        JOIN health_facilities hf ON hf.id = d.facility_id
        JOIN subcontractor_rates sr
          ON sr.facility_id = hf.id AND sr.subcontractor_id = :sub_id
        WHERE d.delivery_date >= :start
          AND d.delivery_date <= :end
          AND d.status IN ('Pending', 'Verified')
        GROUP BY hf.id, hf.name, hf.km_asphalt, hf.km_non_asphalt, hf.km_pumpy,
                 sr.water_cost_m3, sr.asphalt_km_rate, sr.non_asphalt_km_rate, sr.pumpy_km_rate
        ORDER BY hf.id ASC
        """,
        {"sub_id": subcontractor_id, "start": period_start, "end": period_end},
    )
    if not delivered_groups:
        raise ServiceError(
            400,
            "No eligible deliveries found for this subcontractor in the selected period.",
        )

    branding = tenant_db.fetch_one("SELECT invoice_prefix_sub FROM tenant_branding WHERE id = 1")
    prefix = (branding or {}).get("invoice_prefix_sub") or "INV-SUB-"
    invoice_id = str(uuid.uuid4())
    invoice_no = f"{prefix}{period_start.replace('-', '')}-{invoice_id[:6].upper()}"

    total_liters = 0
    total_m3 = Decimal("0")
    total_usd = Decimal("0")
    lines = []

    for grp in delivered_groups:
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
        line_total = Decimal(str(_round_money(qty_m3 * Decimal(str(unit_rate)))))
        total_liters += liters
        total_m3 += qty_m3
        total_usd += line_total
        lines.append(
            {
                "facility_id": grp["facility_id"],
                "description": f"Haulage: {grp['facility_name']} ({period_start} to {period_end})",
                "qty_m3": _round_qty(qty_m3),
                "unit_rate_m3": unit_rate,
                "line_total_usd": float(line_total),
            }
        )

    due_date = payload.get("due_date") or (
        date.fromisoformat(period_end) + timedelta(days=21)
    ).isoformat()

    tenant_db.execute(
        """
        INSERT INTO subcontractor_invoices (
            id, invoice_no, subcontractor_id, period_start, period_end,
            total_liters, total_m3, total_usd, paid_usd, due_date,
            status, waybill_bundle_url, notes
        ) VALUES (
            :id, :invoice_no, :sub_id, :period_start, :period_end,
            :total_liters, :total_m3, :total_usd, 0, :due_date,
            'submitted', :waybill_bundle_url, :notes
        )
        """,
        {
            "id": invoice_id,
            "invoice_no": invoice_no,
            "sub_id": subcontractor_id,
            "period_start": period_start,
            "period_end": period_end,
            "total_liters": total_liters,
            "total_m3": _round_qty(total_m3),
            "total_usd": _round_money(total_usd),
            "due_date": _iso_date(due_date),
            "waybill_bundle_url": waybill_bundle_url,
            "notes": payload.get("notes"),
        },
    )
    for line in lines:
        tenant_db.execute(
            """
            INSERT INTO subcontractor_invoice_lines (
                invoice_id, facility_id, description, qty_m3, unit_rate_m3, line_total_usd
            ) VALUES (
                :invoice_id, :facility_id, :description, :qty_m3, :unit_rate_m3, :line_total_usd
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
    return inv


def list_subcontractor_invoices(
    tenant_db: DBAdapter, *, subcontractor_id: Optional[str] = None
) -> list[dict[str, Any]]:
    if subcontractor_id is not None:
        invoices = tenant_db.fetch_all(
            """
            SELECT * FROM subcontractor_invoices
            WHERE subcontractor_id = :sub_id
            ORDER BY created_at DESC, invoice_no DESC
            """,
            {"sub_id": subcontractor_id},
        )
    else:
        invoices = tenant_db.fetch_all(
            "SELECT * FROM subcontractor_invoices ORDER BY created_at DESC, invoice_no DESC"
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
    existing = tenant_db.fetch_one(
        "SELECT * FROM subcontractor_invoices WHERE id = :id", {"id": invoice_id}
    )
    if not existing:
        raise ServiceError(404, f"Subcontractor invoice {invoice_id} not found.")
    tenant_db.execute(
        """
        UPDATE subcontractor_invoices
        SET status = :status,
            notes = COALESCE(:notes, notes)
        WHERE id = :id
        """,
        {"id": invoice_id, "status": decision, "notes": notes},
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM subcontractor_invoices WHERE id = :id", {"id": invoice_id}) or {}


# ---------------------------------------------------------------------------
# 8. Unified Invoice Payments Ledger (Client Receipts & Subcontractor Payouts)
# ---------------------------------------------------------------------------

def _validate_payment_method(method: str, method_other: Optional[str]) -> tuple[str, Optional[str]]:
    cleaned = str(method or "").strip().lower()
    if cleaned not in VALID_PAYMENT_METHOD_CODES:
        raise ServiceError(
            400,
            f"Unsupported payment_method '{method}'. Allowed: {sorted(VALID_PAYMENT_METHOD_CODES)}.",
        )
    other_clean = str(method_other).strip() if method_other else None
    if cleaned == "other" and not other_clean:
        raise ServiceError(400, "payment_method_other is required when payment_method is 'other'.")
    return cleaned, other_clean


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
) -> dict[str, Any]:
    invoice_type = str(payload.get("invoice_type", "")).strip().lower()
    if invoice_type not in ("client", "subcontractor"):
        raise ServiceError(400, "invoice_type must be 'client' or 'subcontractor'.")

    # Strict RBAC enforcement inside payment service
    role = actor["role"]
    if role == "client_who" and invoice_type != "client":
        raise ServiceError(403, "Client users can only submit receipts for client invoices.")
    if role == "subcontractor":
        raise ServiceError(403, "Subcontractors cannot record payouts; view payouts via GET /api/subcontractor/payouts.")

    invoice_id = str(payload.get("invoice_id", "")).strip()
    amount_usd = float(payload.get("amount_usd", 0))
    if amount_usd <= 0:
        raise ServiceError(400, "amount_usd must be > 0.")

    method, method_other = _validate_payment_method(
        str(payload.get("payment_method", "")),
        payload.get("payment_method_other"),
    )
    receipt_url = validate_safe_url(payload.get("receipt_url"), "receipt_url")

    table = "client_invoices" if invoice_type == "client" else "subcontractor_invoices"
    invoice = tenant_db.fetch_one(f"SELECT id, status FROM {table} WHERE id = :id", {"id": invoice_id})
    if not invoice:
        raise ServiceError(404, f"{invoice_type.title()} invoice {invoice_id} not found.")
    if invoice["status"] in ("void", "rejected"):
        raise ServiceError(400, f"Cannot record payment on a {invoice['status']} invoice.")

    # Admin-recorded payments can be auto-confirmed when auto_confirm=True; client submissions start pending
    status = "confirmed" if (role == "wac_admin" and bool(payload.get("auto_confirm", False))) else "pending"
    payment_id = str(uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO invoice_payments (
            id, invoice_type, invoice_id, amount_usd,
            payment_method, payment_method_other,
            reference_no, receipt_url, recorded_by, status, notes
        ) VALUES (
            :id, :invoice_type, :invoice_id, :amount_usd,
            :payment_method, :payment_method_other,
            :reference_no, :receipt_url, :recorded_by, :status, :notes
        )
        """,
        {
            "id": payment_id,
            "invoice_type": invoice_type,
            "invoice_id": invoice_id,
            "amount_usd": _round_money(amount_usd),
            "payment_method": method,
            "payment_method_other": method_other,
            "reference_no": payload.get("reference_no"),
            "receipt_url": receipt_url,
            "recorded_by": str(actor["sub"]),
            "status": status,
            "notes": payload.get("notes"),
        },
    )
    if status == "confirmed":
        _sync_invoice_paid_totals(tenant_db, invoice_type, invoice_id)
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM invoice_payments WHERE id = :id", {"id": payment_id}) or {}


def confirm_invoice_payment(
    tenant_db: DBAdapter, *, payment_id: str, decision: str
) -> dict[str, Any]:
    if decision not in ("confirmed", "rejected"):
        raise ServiceError(400, "Payment decision must be 'confirmed' or 'rejected'.")
    payment = tenant_db.fetch_one("SELECT * FROM invoice_payments WHERE id = :id", {"id": payment_id})
    if not payment:
        raise ServiceError(404, f"Payment {payment_id} not found.")
    tenant_db.execute(
        "UPDATE invoice_payments SET status = :status WHERE id = :id",
        {"id": payment_id, "status": decision},
    )
    _sync_invoice_paid_totals(tenant_db, payment["invoice_type"], str(payment["invoice_id"]))
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM invoice_payments WHERE id = :id", {"id": payment_id}) or {}


def list_invoice_payments(
    tenant_db: DBAdapter,
    *,
    invoice_type: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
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
        SELECT id, amount_usd, payment_method, payment_method_other,
               payment_ref, receipt_url, status, created_at, verified_at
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
    master_db: DBAdapter, tenant: Mapping[str, Any], payload: Mapping[str, Any]
) -> dict[str, Any]:
    amount_usd = float(payload.get("amount_usd", 0))
    if amount_usd <= 0:
        raise ServiceError(400, "amount_usd must be > 0.")
    method, method_other = _validate_payment_method(
        str(payload.get("payment_method", "")),
        payload.get("payment_method_other"),
    )
    receipt_url = validate_safe_url(payload.get("receipt_url"), "receipt_url")
    payment_id = str(uuid.uuid4())
    master_db.execute(
        """
        INSERT INTO platform_payments (
            id, tenant_id, amount_usd, payment_method, payment_method_other,
            payment_ref, receipt_url, status, notes
        ) VALUES (
            :id, :tenant_id, :amount_usd, :payment_method, :payment_method_other,
            :payment_ref, :receipt_url, 'pending', :notes
        )
        """,
        {
            "id": payment_id,
            "tenant_id": str(tenant["id"]),
            "amount_usd": _round_money(amount_usd),
            "payment_method": method,
            "payment_method_other": method_other,
            "payment_ref": payload.get("payment_ref"),
            "receipt_url": receipt_url,
            "notes": payload.get("notes"),
        },
    )
    master_db.commit()
    return master_db.fetch_one("SELECT * FROM platform_payments WHERE id = :id", {"id": payment_id}) or {}
