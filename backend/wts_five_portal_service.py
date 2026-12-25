"""
Phase 2: 5-Portal Zero-Knowledge DTO Firewalls, Compliance Gates & Workflow Engine.
100% client-agnostic and vendor-agnostic.
All SQL queries are strictly parameterized through DBAdapter.
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Mapping, Optional

from auth import (
    CANONICAL_PORTAL_ROLES,
    can_provision_role,
    has_party_scope_access,
    normalize_role,
)
import data_control_service as dc_svc
from db_adapter import DBAdapter, ServiceError
from idempotency import get_current_request_id
from tenant_provisioner import hash_password_scrypt

# ---------------------------------------------------------------------------
# Compliance Constants (SOP-01 & Water Quality Thresholds)
# ---------------------------------------------------------------------------

PH_MIN = 6.5
PH_MAX = 8.5
TURBIDITY_MAX_NTU = 5.0  # strictly < 5.0 NTU
FRC_MIN_MG_L = 0.2
FRC_MAX_MG_L = 0.5
FECAL_COLIFORM_MAX_CFU = 0.0
MIN_CONTACT_TIME_MINUTES = 30
DEFAULT_CAPA_SLA_HOURS = 48
SHORT_VOLUME_TOLERANCE_RATIO = 0.95

VALID_SOURCE_STATUSES = {
    "pending_test",
    "pending_client_approval",
    "approved",
    "suspended",
    "rejected",
}
VALID_TEST_TYPES = {"baseline", "periodic", "incident_retest"}
VALID_CLIENT_REVIEW = {"approved", "rejected"}
VALID_F01_STATUSES = {"pass", "fail", "expired"}
VALID_PLAN_STATUSES = {"draft", "approved", "in_progress", "completed", "cancelled"}
VALID_BENEFICIARY_DECISIONS = {"confirmed", "rejected"}
VALID_CAPA_STATUSES = {"open", "in_progress", "closed"}
VALID_BANK_OWNER_TYPES = {"vendor", "subcontractor"}
VALID_SETTLEMENT_ACTIONS = {"mark_client_invoiced", "mark_client_paid", "mark_sub_paid"}

# Active chlorine concentration or grams per unit for SOP-01 dosing
CHLORINE_PRODUCTS: dict[str, dict[str, Any]] = {
    "65pct_calcium_hypochlorite": {
        "label": "65% Calcium Hypochlorite (Powder)",
        "unit": "g",
        "active_fraction": 0.65,
        "mode": "powder",
    },
    "70pct_calcium_hypochlorite": {
        "label": "70% Calcium Hypochlorite (HTH Powder)",
        "unit": "g",
        "active_fraction": 0.70,
        "mode": "powder",
    },
    "55pct_nadcc_powder": {
        "label": "55% Sodium Dichloroisocyanurate (NaDCC Powder)",
        "unit": "g",
        "active_fraction": 0.55,
        "mode": "powder",
    },
    "33g_tablet": {
        "label": "33g NaDCC Effervescent Tablet (~18.5g active Cl2)",
        "unit": "tablets",
        "active_grams_per_unit": 18.5,
        "mode": "tablet",
    },
    "1_67g_tablet": {
        "label": "1.67g Chlorine Tablet (~1.0g active Cl2)",
        "unit": "tablets",
        "active_grams_per_unit": 1.0,
        "mode": "tablet",
    },
    "1pct_owm_solution": {
        "label": "1% Chlorine Mother Solution (10g/L active Cl2)",
        "unit": "mL",
        "active_grams_per_liter": 10.0,
        "mode": "solution",
    },
}

CHLORINE_METHOD_ALIASES: dict[str, str] = {
    "65%": "65pct_calcium_hypochlorite",
    "65pct": "65pct_calcium_hypochlorite",
    "70%": "70pct_calcium_hypochlorite",
    "70pct": "70pct_calcium_hypochlorite",
    "55%": "55pct_nadcc_powder",
    "55pct": "55pct_nadcc_powder",
    "33g": "33g_tablet",
    "1.67g": "1_67g_tablet",
    "1_67g": "1_67g_tablet",
    "1%": "1pct_owm_solution",
    "1pct_owm": "1pct_owm_solution",
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _today_iso() -> str:
    return date.today().isoformat()


def _round_2(val: Any) -> float:
    return float(Decimal(str(val or 0)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _round_3(val: Any) -> float:
    return float(Decimal(str(val or 0)).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP))


def _actor_role(actor: Mapping[str, Any]) -> str:
    return normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))


def _as_bool(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    if isinstance(val, str):
        return val.strip().lower() in {"1", "true", "yes", "y", "ok"}
    return False


# ---------------------------------------------------------------------------
# 1. Access Audit Logging & Denial Helpers
# ---------------------------------------------------------------------------

def _safe_uuid_for_pg(value: Any) -> Optional[str]:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        return str(uuid.UUID(raw))
    except Exception:
        return None


def log_access_audit(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Optional[Mapping[str, Any]],
    action: str,
    resource_type: str,
    resource_id: Optional[str] = None,
    target_role: Optional[str] = None,
    outcome: str = "allowed",
    reason: Optional[str] = None,
    ip_address: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> str:
    log_id = str(uuid.uuid4())
    raw_sub = str(actor["sub"]) if actor and actor.get("sub") else None
    actor_user_id = _safe_uuid_for_pg(raw_sub) if tenant_db.is_sqlalchemy else raw_sub
    actor_role = _actor_role(actor) if actor else "anonymous"
    safe_outcome = "denied" if outcome == "denied" else "allowed"
    meta = dict(metadata or {})
    if raw_sub and actor_user_id is None:
        meta.setdefault("actor_subject", raw_sub)
    req_id = get_current_request_id()
    if req_id and "request_id" not in meta:
        meta["request_id"] = req_id
    safe_tid = _safe_uuid_for_pg(tenant_id) if tenant_db.is_sqlalchemy else str(tenant_id)
    if tenant_db.is_sqlalchemy and not safe_tid:
        safe_tid = str(uuid.uuid5(uuid.NAMESPACE_DNS, str(tenant_id or "wts")))
    tenant_db.execute(
        """
        INSERT INTO access_audit_logs (
            id, tenant_id, actor_user_id, actor_role, action, resource_type,
            resource_id, target_role, outcome, reason, ip_address, metadata_json
        )
        VALUES (
            :id, :tenant_id, :actor_user_id, :actor_role, :action, :resource_type,
            :resource_id, :target_role, :outcome, :reason, :ip_address, :metadata_json
        )
        """,
        {
            "id": log_id,
            "tenant_id": safe_tid,
            "actor_user_id": actor_user_id,
            "actor_role": actor_role or "unknown",
            "action": action[:120],
            "resource_type": resource_type[:64],
            "resource_id": str(resource_id)[:120] if resource_id is not None else None,
            "target_role": target_role[:32] if target_role else None,
            "outcome": safe_outcome,
            "reason": reason,
            "ip_address": ip_address[:64] if ip_address else None,
            "metadata_json": json.dumps(meta),
        },
    )
    tenant_db.commit()
    return log_id


def _deny(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    action: str,
    resource_type: str,
    resource_id: Optional[str] = None,
    reason: str,
    status_code: int = 403,
    public_message: Optional[str] = None,
) -> None:
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        outcome="denied",
        reason=reason,
    )
    msg = public_message or ("Resource not found." if status_code == 404 else "Access denied.")
    raise ServiceError(status_code, msg)


def list_access_audit_logs(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    outcome: Optional[str] = None,
) -> list[dict[str, Any]]:
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="audit.read",
            resource_type="access_audit_logs",
            reason="Only vendor_admin may inspect security audit logs.",
        )
    if outcome in ("allowed", "denied"):
        return tenant_db.fetch_all(
            "SELECT * FROM access_audit_logs WHERE tenant_id = :tid AND outcome = :outcome ORDER BY created_at DESC",
            {"tid": str(tenant_id), "outcome": outcome},
        )
    return tenant_db.fetch_all(
        "SELECT * FROM access_audit_logs WHERE tenant_id = :tid ORDER BY created_at DESC",
        {"tid": str(tenant_id)},
    )


# ---------------------------------------------------------------------------
# 2. Zero-Knowledge Party Projection (DTO Firewalls)
# ---------------------------------------------------------------------------

def project_trip_for_vendor(trip: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(trip)
    out["f04_ok"] = _as_bool(out.get("f04_ok"))
    if out.get("seals_intact") is not None:
        out["seals_intact"] = _as_bool(out.get("seals_intact"))
    return out


def project_trip_for_client(trip: Mapping[str, Any]) -> dict[str, Any]:
    """Strips ALL subcontractor, tanker, driver, source-owner, and cost/margin fields."""
    return {
        "id": trip.get("id"),
        "client_waybill_ref": trip.get("client_waybill_ref"),
        "plan_id": trip.get("plan_id"),
        "beneficiary_id": trip.get("beneficiary_id"),
        "beneficiary_name": trip.get("beneficiary_name"),
        "client_id": trip.get("client_id"),
        "contract_id": trip.get("contract_id"),
        "carrier_label": "Vendor Fleet",
        "volume_loaded_l": trip.get("volume_loaded_l"),
        "volume_received_l": trip.get("volume_received_l"),
        "seals_intact": _as_bool(trip.get("seals_intact")) if trip.get("seals_intact") is not None else None,
        "delivery_frc_mg_l": trip.get("delivery_frc_mg_l"),
        "delivery_turbidity_ntu": trip.get("delivery_turbidity_ntu"),
        "taste_ok": _as_bool(trip.get("taste_ok")) if trip.get("taste_ok") is not None else None,
        "visual_ok": _as_bool(trip.get("visual_ok")) if trip.get("visual_ok") is not None else None,
        "smell_ok": _as_bool(trip.get("smell_ok")) if trip.get("smell_ok") is not None else None,
        "beneficiary_status": trip.get("beneficiary_status"),
        "beneficiary_confirmed_at": trip.get("beneficiary_confirmed_at"),
        "beneficiary_notes": trip.get("beneficiary_notes"),
        "status": trip.get("status"),
        "client_invoice_green_light": trip.get("client_invoice_green_light"),
        "eta_at": trip.get("eta_at"),
        "departed_at": trip.get("departed_at"),
        "arrived_at": trip.get("arrived_at"),
        "created_at": trip.get("created_at"),
    }


def project_trip_for_subcontractor(trip: Mapping[str, Any]) -> dict[str, Any]:
    """Strips ALL client, contract, client_waybill_ref, LTA rate, invoice, and margin fields."""
    ben_id = trip.get("beneficiary_id")
    return {
        "id": trip.get("id"),
        "sub_job_ref": trip.get("sub_job_ref"),
        "source_id": trip.get("source_id"),
        "source_code": trip.get("source_code"),
        "source_name": trip.get("source_name"),
        "pickup_governorate": trip.get("source_governorate"),
        "drop_point_code": f"SITE-{ben_id}" if ben_id is not None else None,
        "drop_governorate": trip.get("beneficiary_governorate"),
        "drop_district": trip.get("beneficiary_district"),
        "subcontractor_id": trip.get("subcontractor_id"),
        "tanker_id": trip.get("tanker_id"),
        "plate_no": trip.get("plate_no"),
        "driver_name": trip.get("driver_name"),
        "driver_phone": trip.get("driver_phone"),
        "f04_ok": _as_bool(trip.get("f04_ok")),
        "f04_checked_at": trip.get("f04_checked_at"),
        "volume_loaded_l": trip.get("volume_loaded_l"),
        "chlorine_method": trip.get("chlorine_method"),
        "chlorine_dosage_g": trip.get("chlorine_dosage_g"),
        "contact_time_minutes": trip.get("contact_time_minutes"),
        "source_frc_mg_l": trip.get("source_frc_mg_l"),
        "source_turbidity_ntu": trip.get("source_turbidity_ntu"),
        "top_hatch_seal_id": trip.get("top_hatch_seal_id"),
        "discharge_valve_seal_id": trip.get("discharge_valve_seal_id"),
        "departed_at": trip.get("departed_at"),
        "arrived_at": trip.get("arrived_at"),
        "seals_intact": _as_bool(trip.get("seals_intact")) if trip.get("seals_intact") is not None else None,
        "volume_received_l": trip.get("volume_received_l"),
        "status": trip.get("status"),
        "subcontractor_payout_status": trip.get("subcontractor_payout_status"),
        "eta_at": trip.get("eta_at"),
        "created_at": trip.get("created_at"),
    }


def project_trip_for_source(trip: Mapping[str, Any]) -> dict[str, Any]:
    """Strips ALL client identities, LTA pricing, subcontractor commercial terms, and beneficiary names."""
    return {
        "id": trip.get("id"),
        "sub_job_ref": trip.get("sub_job_ref"),
        "source_id": trip.get("source_id"),
        "source_code": trip.get("source_code"),
        "volume_loaded_l": trip.get("volume_loaded_l"),
        "chlorine_method": trip.get("chlorine_method"),
        "chlorine_dosage_g": trip.get("chlorine_dosage_g"),
        "contact_time_minutes": trip.get("contact_time_minutes"),
        "source_frc_mg_l": trip.get("source_frc_mg_l"),
        "source_turbidity_ntu": trip.get("source_turbidity_ntu"),
        "top_hatch_seal_id": trip.get("top_hatch_seal_id"),
        "discharge_valve_seal_id": trip.get("discharge_valve_seal_id"),
        "departed_at": trip.get("departed_at"),
        "status": trip.get("status"),
        "created_at": trip.get("created_at"),
    }


def project_trip_for_beneficiary(trip: Mapping[str, Any]) -> dict[str, Any]:
    """Strips ALL subcontractor, source-owner, driver, and financial/rate fields."""
    return {
        "id": trip.get("id"),
        "client_waybill_ref": trip.get("client_waybill_ref"),
        "beneficiary_id": trip.get("beneficiary_id"),
        "beneficiary_name": trip.get("beneficiary_name"),
        "carrier_label": "Vendor Fleet",
        "top_hatch_seal_id": trip.get("top_hatch_seal_id"),
        "discharge_valve_seal_id": trip.get("discharge_valve_seal_id"),
        "seals_intact": _as_bool(trip.get("seals_intact")) if trip.get("seals_intact") is not None else None,
        "delivery_frc_mg_l": trip.get("delivery_frc_mg_l"),
        "delivery_turbidity_ntu": trip.get("delivery_turbidity_ntu"),
        "taste_ok": _as_bool(trip.get("taste_ok")) if trip.get("taste_ok") is not None else None,
        "visual_ok": _as_bool(trip.get("visual_ok")) if trip.get("visual_ok") is not None else None,
        "smell_ok": _as_bool(trip.get("smell_ok")) if trip.get("smell_ok") is not None else None,
        "volume_received_l": trip.get("volume_received_l"),
        "beneficiary_status": trip.get("beneficiary_status"),
        "beneficiary_confirmed_at": trip.get("beneficiary_confirmed_at"),
        "beneficiary_notes": trip.get("beneficiary_notes"),
        "status": trip.get("status"),
        "eta_at": trip.get("eta_at"),
        "arrived_at": trip.get("arrived_at"),
        "created_at": trip.get("created_at"),
    }


def project_trip_for_role(trip: Mapping[str, Any], role: str) -> dict[str, Any]:
    canonical = normalize_role(role)
    if canonical == "vendor_admin":
        return project_trip_for_vendor(trip)
    if canonical == "client_portal":
        return project_trip_for_client(trip)
    if canonical == "subcontractor_portal":
        return project_trip_for_subcontractor(trip)
    if canonical == "water_source_portal":
        return project_trip_for_source(trip)
    if canonical == "beneficiary_portal":
        return project_trip_for_beneficiary(trip)
    raise ServiceError(403, "Access denied.")


def project_water_source_for_role(source: Mapping[str, Any], role: str) -> dict[str, Any]:
    canonical = normalize_role(role)
    if canonical == "vendor_admin":
        return dict(source)
    if canonical == "water_source_portal":
        return {
            "id": source.get("id"),
            "name": source.get("name"),
            "code": source.get("code"),
            "governorate": source.get("governorate"),
            "district": source.get("district"),
            "gps_lat": source.get("gps_lat"),
            "gps_lng": source.get("gps_lng"),
            "authority_approval_no": source.get("authority_approval_no"),
            "daily_capacity_m3": source.get("daily_capacity_m3"),
            "cost_per_m3_usd": source.get("cost_per_m3_usd"),
            "approval_status": source.get("approval_status"),
            "is_backup": _as_bool(source.get("is_backup")),
            "created_at": source.get("created_at"),
        }
    if canonical == "client_portal":
        return {
            "id": source.get("id"),
            "code": source.get("code"),
            "governorate": source.get("governorate"),
            "district": source.get("district"),
            "daily_capacity_m3": source.get("daily_capacity_m3"),
            "approval_status": source.get("approval_status"),
            "is_backup": _as_bool(source.get("is_backup")),
        }
    if canonical == "subcontractor_portal":
        return {
            "id": source.get("id"),
            "code": source.get("code"),
            "name": source.get("name"),
            "governorate": source.get("governorate"),
            "district": source.get("district"),
            "gps_lat": source.get("gps_lat"),
            "gps_lng": source.get("gps_lng"),
            "approval_status": source.get("approval_status"),
        }
    raise ServiceError(403, "Access denied.")


def project_quality_test_for_role(test: Mapping[str, Any], role: str) -> dict[str, Any]:
    canonical = normalize_role(role)
    if canonical == "vendor_admin":
        return dict(test)
    if canonical == "client_portal":
        return {
            "id": test.get("id"),
            "source_id": test.get("source_id"),
            "client_id": test.get("client_id"),
            "contract_id": test.get("contract_id"),
            "test_type": test.get("test_type"),
            "ph": test.get("ph"),
            "turbidity_ntu": test.get("turbidity_ntu"),
            "frc_mg_l": test.get("frc_mg_l"),
            "tds": test.get("tds"),
            "fecal_coliform_cfu": test.get("fecal_coliform_cfu"),
            "lab_name": test.get("lab_name"),
            "certificate_ref": test.get("certificate_ref"),
            "client_approval_status": test.get("client_approval_status"),
            "client_approved_at": test.get("client_approved_at"),
            "expires_at": test.get("expires_at"),
            "created_at": test.get("created_at"),
        }
    if canonical == "water_source_portal":
        return {
            "id": test.get("id"),
            "source_id": test.get("source_id"),
            "test_type": test.get("test_type"),
            "ph": test.get("ph"),
            "turbidity_ntu": test.get("turbidity_ntu"),
            "frc_mg_l": test.get("frc_mg_l"),
            "tds": test.get("tds"),
            "fecal_coliform_cfu": test.get("fecal_coliform_cfu"),
            "lab_name": test.get("lab_name"),
            "certificate_ref": test.get("certificate_ref"),
            "client_approval_status": test.get("client_approval_status"),
            "expires_at": test.get("expires_at"),
            "created_at": test.get("created_at"),
        }
    raise ServiceError(403, "Access denied.")


def project_settlement_for_role(entry: Mapping[str, Any], role: str) -> dict[str, Any]:
    canonical = normalize_role(role)
    if canonical == "vendor_admin":
        return dict(entry)
    if canonical == "client_portal":
        return {
            "id": entry.get("id"),
            "trip_id": entry.get("trip_id"),
            "client_invoice_id": entry.get("client_invoice_id"),
            "client_id": entry.get("client_id"),
            "vendor_bank_account_id": entry.get("vendor_bank_account_id"),
            "client_amount_usd": entry.get("client_amount_usd"),
            "client_invoice_green_light": entry.get("client_invoice_green_light"),
            "reference_no": entry.get("reference_no"),
            "updated_at": entry.get("updated_at"),
        }
    if canonical == "subcontractor_portal":
        return {
            "id": entry.get("id"),
            "trip_id": entry.get("trip_id"),
            "subcontractor_invoice_id": entry.get("subcontractor_invoice_id"),
            "subcontractor_id": entry.get("subcontractor_id"),
            "subcontractor_bank_account_id": entry.get("subcontractor_bank_account_id"),
            "subcontractor_amount_usd": entry.get("subcontractor_amount_usd"),
            "subcontractor_payout_status": entry.get("subcontractor_payout_status"),
            "reference_no": entry.get("reference_no"),
            "updated_at": entry.get("updated_at"),
        }
    raise ServiceError(403, "Access denied.")


def project_user_safe(
    user: Mapping[str, Any],
    *,
    scope_label: Optional[str] = None,
) -> dict[str, Any]:
    is_active = _as_bool(user.get("is_active", True))
    raw_status = str(user.get("status") or "").strip().lower()
    status = raw_status if raw_status in ("active", "suspended", "deactivated") else ("active" if is_active else "suspended")
    return {
        "id": str(user["id"]),
        "email": user.get("email"),
        "full_name": user.get("full_name"),
        "role": user.get("role"),
        "canonical_role": normalize_role(str(user.get("role") or "")),
        "org_name": user.get("org_name"),
        "phone": str(user["phone"]) if user.get("phone") else None,
        "is_party_admin": _as_bool(user.get("is_party_admin", False)),
        "onboarding_status": str(user.get("onboarding_status") or "approved"),
        "vendor_id": str(user["vendor_id"]) if user.get("vendor_id") else None,
        "client_id": str(user["client_id"]) if user.get("client_id") else None,
        "subcontractor_id": str(user["subcontractor_id"]) if user.get("subcontractor_id") else None,
        "source_id": str(user["source_id"]) if user.get("source_id") else None,
        "beneficiary_id": int(user["beneficiary_id"]) if user.get("beneficiary_id") is not None else None,
        "created_by_user_id": str(user["created_by_user_id"]) if user.get("created_by_user_id") else None,
        "is_active": is_active,
        "status": status,
        "must_change_password": _as_bool(user.get("must_change_password", False)),
        "require_mfa": _as_bool(user.get("require_mfa", False)),
        "mfa_enabled": _as_bool(user.get("mfa_enabled", False)),
        "mfa_enrolled_at": str(user["mfa_enrolled_at"]) if user.get("mfa_enrolled_at") else None,
        "session_version": int(user.get("session_version") or 1),
        "password_set_at": str(user["password_set_at"]) if user.get("password_set_at") else None,
        "last_login_at": str(user["last_login_at"]) if user.get("last_login_at") else None,
        "invited_by_link_id": str(user["invited_by_link_id"]) if user.get("invited_by_link_id") else None,
        "scope_label": scope_label,
        "created_at": str(user["created_at"]) if user.get("created_at") else None,
    }


# ---------------------------------------------------------------------------
# 3. SOP-01 Chlorination Dosage Calculator
# ---------------------------------------------------------------------------

def calculate_chlorination_dosage(
    *,
    volume_m3: float,
    product: str = "65pct_calcium_hypochlorite",
    target_dose_mg_l: float = 1.0,
) -> dict[str, Any]:
    vol = float(volume_m3)
    dose = float(target_dose_mg_l)
    if vol <= 0:
        raise ServiceError(400, "volume_m3 must be greater than 0.")
    if dose < 0.2 or dose > 10.0:
        raise ServiceError(400, "target_dose_mg_l must be between 0.2 and 10.0 mg/L.")

    key = product.strip().lower()
    key = CHLORINE_METHOD_ALIASES.get(key, key)
    spec = CHLORINE_PRODUCTS.get(key)
    if spec is None:
        raise ServiceError(
            400,
            f"Unsupported chlorine product '{product}'. Supported: {sorted(CHLORINE_PRODUCTS.keys())}",
        )

    def _compute_for_m3(m3: float) -> dict[str, Any]:
        liters = m3 * 1000.0
        active_cl2_g = (liters * dose) / 1000.0
        if spec["mode"] == "powder":
            amount = _round_2(active_cl2_g / spec["active_fraction"])
        elif spec["mode"] == "tablet":
            amount = _round_2(active_cl2_g / spec["active_grams_per_unit"])
        else:
            amount = _round_2((active_cl2_g / spec["active_grams_per_liter"]) * 1000.0)
        return {
            "volume_m3": _round_2(m3),
            "volume_liters": int(round(liters)),
            "active_chlorine_g": _round_2(active_cl2_g),
            "required_amount": amount,
            "unit": spec["unit"],
        }

    return {
        "product": key,
        "label": spec["label"],
        "target_dose_mg_l": dose,
        "target_post_contact_frc_range_mg_l": {"min": FRC_MIN_MG_L, "max": FRC_MAX_MG_L},
        "minimum_contact_time_minutes": MIN_CONTACT_TIME_MINUTES,
        "calculation": _compute_for_m3(vol),
        "reference_table": [_compute_for_m3(ref) for ref in (10.0, 15.0, 20.0)],
    }


# ---------------------------------------------------------------------------
# 4. Hierarchical User Provisioning
# ---------------------------------------------------------------------------

def _generate_temporary_password(length: int = 16) -> str:
    import secrets as _sec
    import string as _str

    upper = _sec.choice("ABCDEFGHJKLMNPQRSTUVWXYZ")
    lower = _sec.choice("abcdefghijkmnopqrstuvwxyz")
    digit = _sec.choice("23456789")
    symbol = _sec.choice("!@#$%&*?")
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?"
    rest = [_sec.choice(alphabet) for _ in range(max(8, length - 4))]
    chars = [upper, lower, digit, symbol, *rest]
    _sec.SystemRandom().shuffle(chars)
    return "".join(chars)


def _resolve_scope_label(tenant_db: DBAdapter, row: Mapping[str, Any]) -> str:
    canonical = normalize_role(str(row.get("role") or row.get("portal_role") or ""))
    try:
        if canonical == "vendor_admin":
            return "Prime Vendor Control Plane"
        if canonical == "client_portal" and row.get("client_id"):
            c = tenant_db.fetch_one(
                "SELECT client_code, client_name FROM clients WHERE client_id = :cid",
                {"cid": str(row["client_id"])},
            )
            if c:
                return f"{c.get('client_code', '')} — {c.get('client_name', '')}".strip(" —")
        if canonical == "subcontractor_portal" and row.get("subcontractor_id"):
            s = tenant_db.fetch_one(
                "SELECT vendor_code, vendor_name FROM subcontractors WHERE subcontractor_id = :sid",
                {"sid": str(row["subcontractor_id"])},
            )
            if s:
                return f"{s.get('vendor_code', '')} — {s.get('vendor_name', '')}".strip(" —")
        if canonical == "water_source_portal" and row.get("source_id"):
            ws = tenant_db.fetch_one(
                "SELECT code, name FROM water_sources WHERE id = :id",
                {"id": str(row["source_id"])},
            )
            if ws:
                return f"{ws.get('code', '')} — {ws.get('name', '')}".strip(" —")
        if canonical == "beneficiary_portal" and row.get("beneficiary_id") is not None:
            hf = tenant_db.fetch_one(
                "SELECT facility_code, name, governorate FROM health_facilities WHERE id = :id",
                {"id": int(row["beneficiary_id"])},
            )
            if hf:
                prefix = f"{hf['facility_code']} — " if hf.get("facility_code") else ""
                gov = f" ({hf['governorate']})" if hf.get("governorate") else ""
                return f"{prefix}{hf.get('name', '')}{gov}"
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
    for key in ("client_id", "subcontractor_id", "source_id", "beneficiary_id", "vendor_id"):
        if row.get(key) not in (None, ""):
            return str(row[key])
    return "Tenant Scope"


def _sync_profile_session_version(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    user_id: str,
    session_version: int,
    password_hash: Optional[str] = None,
) -> None:
    if not _table_exists_portable(tenant_db, "user_profiles"):
        return
    try:
        prof = tenant_db.fetch_one(
            "SELECT user_id FROM user_profiles WHERE user_id = :uid AND tenant_id = :tid",
            {"uid": str(user_id), "tid": str(tenant_id)},
        )
        if prof:
            if password_hash is not None:
                tenant_db.execute(
                    "UPDATE user_profiles SET session_version = :sv, password_hash = :pw, updated_at = :now WHERE user_id = :uid AND tenant_id = :tid",
                    {"sv": int(session_version), "pw": password_hash, "now": _now_iso(), "uid": str(user_id), "tid": str(tenant_id)},
                )
            else:
                tenant_db.execute(
                    "UPDATE user_profiles SET session_version = :sv, updated_at = :now WHERE user_id = :uid AND tenant_id = :tid",
                    {"sv": int(session_version), "now": _now_iso(), "uid": str(user_id), "tid": str(tenant_id)},
                )
    except Exception:
        pass


def _assert_can_manage_target_user(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    target_user: Mapping[str, Any],
    action: str,
) -> None:
    actor_role = _actor_role(actor)
    if actor_role == "vendor_admin":
        return
    target_role = normalize_role(str(target_user.get("role") or ""))
    if actor_role == "client_portal":
        actor_client = str(actor.get("client_id") or "").strip()
        target_client = str(target_user.get("client_id") or "").strip()
        if (
            actor_client
            and target_client == actor_client
            and target_role in {"client_portal", "beneficiary_portal"}
        ):
            return
    elif _as_bool(actor.get("is_party_admin", False)):
        if actor_role == "subcontractor_portal" and target_role == "subcontractor_portal":
            actor_sub = str(actor.get("subcontractor_id") or "").strip()
            target_sub = str(target_user.get("subcontractor_id") or "").strip()
            if actor_sub and target_sub == actor_sub:
                return
        elif actor_role == "water_source_portal" and target_role == "water_source_portal":
            actor_src = str(actor.get("source_id") or "").strip()
            target_src = str(target_user.get("source_id") or "").strip()
            if actor_src and target_src == actor_src:
                return
        elif actor_role == "beneficiary_portal" and target_role == "beneficiary_portal":
            actor_ben = str(actor.get("beneficiary_id") or "").strip()
            target_ben = str(target_user.get("beneficiary_id") or "").strip()
            if actor_ben and target_ben == actor_ben:
                return
    _deny(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action=action,
        resource_type="user",
        resource_id=str(target_user.get("id") or ""),
        reason=f"Role '{actor_role}' is not permitted to perform '{action}' on target user.",
    )


def create_portal_user(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    target_role = str(payload.get("role", "")).strip()
    canonical_target = normalize_role(target_role)
    email = str(payload.get("email", "")).strip().lower()
    full_name = str(payload.get("full_name", "")).strip()
    org_name = str(payload.get("org_name", "")).strip()
    generate_temp = bool(payload.get("generate_temp_password", False))
    raw_password = str(payload.get("password") or "")
    temporary_password: Optional[str] = None
    if generate_temp or not raw_password.strip():
        temporary_password = _generate_temporary_password()
        raw_password = temporary_password
    must_change_password = bool(
        payload.get("must_change_password")
        if payload.get("must_change_password") is not None
        else bool(temporary_password)
    )
    require_mfa = bool(payload.get("require_mfa", False))
    target_client_id = str(payload.get("client_id") or "").strip() or None
    target_sub_id = str(payload.get("subcontractor_id") or "").strip() or None
    target_source_id = str(payload.get("source_id") or "").strip() or None
    target_ben_id = payload.get("beneficiary_id")
    if target_ben_id in ("", None):
        target_ben_id = None
    target_vendor_id = str(payload.get("vendor_id") or "").strip() or None

    if canonical_target not in CANONICAL_PORTAL_ROLES:
        raise ServiceError(400, f"Invalid role '{target_role}'.")

    # Resolve client_id from beneficiary facility when creating beneficiary_portal users
    if target_ben_id is not None:
        fac = tenant_db.fetch_one(
            "SELECT id, client_id FROM health_facilities WHERE id = :id",
            {"id": int(target_ben_id)},
        )
        if not fac:
            raise ServiceError(404, "Beneficiary facility not found.")
        if target_client_id and fac.get("client_id") and str(target_client_id) != str(fac["client_id"]):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="user.create",
                resource_type="user",
                resource_id=str(target_ben_id),
                reason="beneficiary_id does not belong to specified client_id.",
            )
        target_client_id = target_client_id or (str(fac["client_id"]) if fac.get("client_id") else None)

    if not can_provision_role(
        actor,
        canonical_target,
        target_client_id=str(target_client_id) if target_client_id else None,
        target_subcontractor_id=str(target_sub_id) if target_sub_id else None,
        target_source_id=str(target_source_id) if target_source_id else None,
        target_beneficiary_id=target_ben_id,
    ):
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="user.create",
            resource_type="user",
            resource_id=str(target_client_id or target_sub_id or target_source_id or target_ben_id or ""),
            reason=f"Role '{_actor_role(actor)}' is not allowed to provision '{canonical_target}' for this scope.",
        )

    phone = str(payload.get("phone") or "").strip()[:64] or None
    is_party_admin = bool(payload.get("is_party_admin", False)) if _actor_role(actor) == "vendor_admin" else False

    if not email or "@" not in email or not full_name or not org_name:
        raise ServiceError(400, "Valid email, full_name, and org_name are required.")
    try:
        pw_hash = hash_password_scrypt(raw_password)
    except ValueError as exc:
        raise ServiceError(400, str(exc))

    existing = tenant_db.fetch_one("SELECT id FROM users WHERE lower(email) = :email", {"email": email})
    if existing:
        raise ServiceError(409, "A user with this email already exists.")

    uid = str(uuid.uuid4())
    now_iso = _now_iso()
    created_by = _safe_uuid_for_pg(actor.get("sub")) if tenant_db.is_sqlalchemy else (str(actor.get("sub")) if actor.get("sub") else None)
    tenant_db.execute(
        """
        INSERT INTO users (
            id, email, password_hash, full_name, role, org_name, phone, is_party_admin,
            onboarding_status, vendor_id, client_id, subcontractor_id, source_id, beneficiary_id,
            created_by_user_id, is_active, status, must_change_password,
            require_mfa, session_version, password_set_at, updated_at
        )
        VALUES (
            :id, :email, :password_hash, :full_name, :role, :org_name, :phone, :is_party_admin,
            'approved', :vendor_id, :client_id, :subcontractor_id, :source_id, :beneficiary_id,
            :created_by_user_id, TRUE, 'active', :must_change_password,
            :require_mfa, 1, :password_set_at, :updated_at
        )
        """,
        {
            "id": uid,
            "email": email,
            "password_hash": pw_hash,
            "full_name": full_name,
            "role": canonical_target,
            "org_name": org_name,
            "phone": phone,
            "is_party_admin": bool(is_party_admin),
            "vendor_id": str(target_vendor_id) if target_vendor_id else None,
            "client_id": str(target_client_id) if target_client_id else None,
            "subcontractor_id": str(target_sub_id) if target_sub_id else None,
            "source_id": str(target_source_id) if target_source_id else None,
            "beneficiary_id": int(target_ben_id) if target_ben_id is not None else None,
            "created_by_user_id": created_by,
            "must_change_password": bool(must_change_password),
            "require_mfa": bool(require_mfa),
            "password_set_at": now_iso,
            "updated_at": now_iso,
        },
    )
    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="user.create",
        resource_type="user",
        resource_id=uid,
        target_role=canonical_target,
        outcome="allowed",
        reason=f"Created {canonical_target} user '{email}' (must_change_password={must_change_password}, require_mfa={require_mfa}).",
        metadata={
            "email": email,
            "client_id": target_client_id,
            "subcontractor_id": target_sub_id,
            "source_id": target_source_id,
            "beneficiary_id": target_ben_id,
            "must_change_password": must_change_password,
            "require_mfa": require_mfa,
        },
    )
    created = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": uid}) or {}
    projected = project_user_safe(created, scope_label=_resolve_scope_label(tenant_db, created))
    if temporary_password is not None:
        projected["temporary_password"] = temporary_password
    return projected


def list_portal_users(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    role = _actor_role(actor)
    if role == "vendor_admin":
        rows = tenant_db.fetch_all("SELECT * FROM users ORDER BY created_at DESC")
        return [project_user_safe(r, scope_label=_resolve_scope_label(tenant_db, r)) for r in rows]
    if role == "client_portal":
        client_id = str(actor.get("client_id") or "").strip()
        if not client_id:
            return []
        rows = tenant_db.fetch_all(
            """
            SELECT * FROM users
            WHERE client_id = :cid AND role IN ('client_portal', 'client', 'client_who', 'beneficiary_portal')
            ORDER BY created_at DESC
            """,
            {"cid": client_id},
        )
        return [project_user_safe(r, scope_label=_resolve_scope_label(tenant_db, r)) for r in rows]
    if _as_bool(actor.get("is_party_admin", False)):
        if role == "subcontractor_portal":
            sid = str(actor.get("subcontractor_id") or "").strip()
            if not sid:
                return []
            rows = tenant_db.fetch_all(
                "SELECT * FROM users WHERE subcontractor_id = :sid AND role IN ('subcontractor_portal', 'subcontractor') ORDER BY created_at DESC",
                {"sid": sid},
            )
            return [project_user_safe(r, scope_label=_resolve_scope_label(tenant_db, r)) for r in rows]
        if role == "water_source_portal":
            src_id = str(actor.get("source_id") or "").strip()
            if not src_id:
                return []
            rows = tenant_db.fetch_all(
                "SELECT * FROM users WHERE source_id = :src AND role = 'water_source_portal' ORDER BY created_at DESC",
                {"src": src_id},
            )
            return [project_user_safe(r, scope_label=_resolve_scope_label(tenant_db, r)) for r in rows]
        if role == "beneficiary_portal":
            ben_id = actor.get("beneficiary_id")
            if ben_id is None:
                return []
            rows = tenant_db.fetch_all(
                "SELECT * FROM users WHERE beneficiary_id = :bid AND role = 'beneficiary_portal' ORDER BY created_at DESC",
                {"bid": int(ben_id)},
            )
            return [project_user_safe(r, scope_label=_resolve_scope_label(tenant_db, r)) for r in rows]
    _deny(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="user.list",
        resource_type="user",
        reason=f"Role '{role}' cannot list tenant users.",
    )
    return []


def update_portal_user_role_scope(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    user_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    target = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not target:
        raise ServiceError(404, "User not found.")
    _assert_can_manage_target_user(
        tenant_db, tenant_id=tenant_id, actor=actor, target_user=target, action="user.role_scope_updated"
    )

    next_role = normalize_role(str(payload.get("role") or target.get("role") or ""))
    if next_role not in CANONICAL_PORTAL_ROLES:
        raise ServiceError(400, f"Invalid role '{next_role}'.")

    next_full_name = str(payload.get("full_name") or target.get("full_name") or "").strip()
    next_org_name = str(payload.get("org_name") or target.get("org_name") or "").strip()
    next_client_id = (
        str(payload["client_id"]).strip() or None
        if "client_id" in payload
        else (str(target["client_id"]) if target.get("client_id") else None)
    )
    next_sub_id = (
        str(payload["subcontractor_id"]).strip() or None
        if "subcontractor_id" in payload
        else (str(target["subcontractor_id"]) if target.get("subcontractor_id") else None)
    )
    next_source_id = (
        str(payload["source_id"]).strip() or None
        if "source_id" in payload
        else (str(target["source_id"]) if target.get("source_id") else None)
    )
    next_ben_id = (
        (int(payload["beneficiary_id"]) if payload["beneficiary_id"] not in (None, "") else None)
        if "beneficiary_id" in payload
        else (int(target["beneficiary_id"]) if target.get("beneficiary_id") is not None else None)
    )

    # Clear unrelated scopes when switching role
    if next_role == "vendor_admin":
        next_client_id = next_sub_id = next_source_id = None
        next_ben_id = None
    elif next_role == "client_portal":
        next_sub_id = next_source_id = None
        next_ben_id = None
    elif next_role == "subcontractor_portal":
        next_client_id = next_source_id = None
        next_ben_id = None
    elif next_role == "water_source_portal":
        next_client_id = next_sub_id = None
        next_ben_id = None
    elif next_role == "beneficiary_portal":
        next_sub_id = next_source_id = None
        if next_ben_id is not None:
            fac = tenant_db.fetch_one(
                "SELECT id, client_id FROM health_facilities WHERE id = :id",
                {"id": next_ben_id},
            )
            if not fac:
                raise ServiceError(404, "Beneficiary facility not found.")
            if fac.get("client_id"):
                next_client_id = str(fac["client_id"])

    if not can_provision_role(
        actor,
        next_role,
        target_client_id=next_client_id,
        target_subcontractor_id=next_sub_id,
        target_source_id=next_source_id,
        target_beneficiary_id=next_ben_id,
    ):
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="user.role_scope_updated",
            resource_type="user",
            resource_id=user_id,
            target_role=next_role,
            reason=f"Role '{_actor_role(actor)}' cannot assign role '{next_role}' with requested scope.",
        )

    old_role = normalize_role(str(target.get("role") or ""))
    scope_changed = (
        old_role != next_role
        or str(target.get("client_id") or "") != str(next_client_id or "")
        or str(target.get("subcontractor_id") or "") != str(next_sub_id or "")
        or str(target.get("source_id") or "") != str(next_source_id or "")
        or str(target.get("beneficiary_id") or "") != str(next_ben_id or "")
    )
    next_sv = int(target.get("session_version") or 1) + (1 if scope_changed else 0)
    next_require_mfa = (
        bool(payload["require_mfa"])
        if payload.get("require_mfa") is not None
        else _as_bool(target.get("require_mfa", False))
    )
    now_iso = _now_iso()

    tenant_db.execute(
        """
        UPDATE users
        SET full_name = :full_name,
            org_name = :org_name,
            role = :role,
            client_id = :client_id,
            subcontractor_id = :subcontractor_id,
            source_id = :source_id,
            beneficiary_id = :beneficiary_id,
            require_mfa = :require_mfa,
            session_version = :sv,
            updated_at = :now
        WHERE id = :id
        """,
        {
            "full_name": next_full_name or str(target.get("full_name") or ""),
            "org_name": next_org_name or str(target.get("org_name") or ""),
            "role": next_role,
            "client_id": next_client_id,
            "subcontractor_id": next_sub_id,
            "source_id": next_source_id,
            "beneficiary_id": next_ben_id,
            "require_mfa": bool(next_require_mfa),
            "sv": next_sv,
            "now": now_iso,
            "id": user_id,
        },
    )
    if scope_changed:
        _sync_profile_session_version(tenant_db, tenant_id=tenant_id, user_id=user_id, session_version=next_sv)
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="user.role_scope_updated",
        resource_type="user",
        resource_id=user_id,
        target_role=next_role,
        outcome="allowed",
        reason=f"Updated role/scope ({old_role} -> {next_role}); sessions_revoked={scope_changed}.",
        metadata={
            "previous_role": old_role,
            "new_role": next_role,
            "client_id": next_client_id,
            "subcontractor_id": next_sub_id,
            "source_id": next_source_id,
            "beneficiary_id": next_ben_id,
            "session_version": next_sv,
        },
    )
    updated = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id}) or {}
    return project_user_safe(updated, scope_label=_resolve_scope_label(tenant_db, updated))


def update_portal_user_status(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    user_id: str,
    status: str,
    reason: Optional[str] = None,
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    clean_status = str(status or "").strip().lower()
    if clean_status not in ("active", "suspended", "deactivated"):
        raise ServiceError(400, "Status must be 'active', 'suspended', or 'deactivated'.")

    target = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not target:
        raise ServiceError(404, "User not found.")
    _assert_can_manage_target_user(
        tenant_db, tenant_id=tenant_id, actor=actor, target_user=target, action="user.status_changed"
    )
    if str(actor.get("sub") or "") == str(user_id) and clean_status != "active":
        raise ServiceError(400, "You cannot suspend or deactivate your own active administrator account.")

    is_active = clean_status == "active"
    next_sv = int(target.get("session_version") or 1) + (0 if is_active else 1)
    now_iso = _now_iso()
    tenant_db.execute(
        """
        UPDATE users
        SET status = :status, is_active = :is_active, session_version = :sv, updated_at = :now
        WHERE id = :id
        """,
        {"status": clean_status, "is_active": bool(is_active), "sv": next_sv, "now": now_iso, "id": user_id},
    )
    if not is_active:
        _sync_profile_session_version(tenant_db, tenant_id=tenant_id, user_id=user_id, session_version=next_sv)
    tenant_db.commit()

    action_name = {
        "active": "user.activated",
        "suspended": "user.suspended",
        "deactivated": "user.deactivated",
    }[clean_status]
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action=action_name,
        resource_type="user",
        resource_id=user_id,
        target_role=normalize_role(str(target.get("role") or "")),
        outcome="allowed",
        reason=reason or f"User status changed to '{clean_status}'.",
        metadata={"status": clean_status, "session_version": next_sv},
    )
    updated = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id}) or {}
    return project_user_safe(updated, scope_label=_resolve_scope_label(tenant_db, updated))


def admin_reset_portal_user_password(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    user_id: str,
    new_password: Optional[str] = None,
    must_change_password: bool = True,
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    target = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not target:
        raise ServiceError(404, "User not found.")
    _assert_can_manage_target_user(
        tenant_db, tenant_id=tenant_id, actor=actor, target_user=target, action="user.password_reset"
    )

    temp_pw = str(new_password).strip() if new_password and str(new_password).strip() else _generate_temporary_password()
    _validate_strong_password(temp_pw)
    pw_hash = hash_password_scrypt(temp_pw)
    next_sv = int(target.get("session_version") or 1) + 1
    now_iso = _now_iso()

    tenant_db.execute(
        """
        UPDATE users
        SET password_hash = :pw, must_change_password = :mcp, password_set_at = :now,
            session_version = :sv, updated_at = :now
        WHERE id = :id
        """,
        {"pw": pw_hash, "mcp": bool(must_change_password), "now": now_iso, "sv": next_sv, "id": user_id},
    )
    _sync_profile_session_version(
        tenant_db, tenant_id=tenant_id, user_id=user_id, session_version=next_sv, password_hash=pw_hash
    )
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="user.password_reset",
        resource_type="user",
        resource_id=user_id,
        target_role=normalize_role(str(target.get("role") or "")),
        outcome="allowed",
        reason=f"Administrator reset password (must_change_password={must_change_password}); sessions revoked.",
        metadata={"must_change_password": must_change_password, "session_version": next_sv},
    )
    updated = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id}) or {}
    return {
        "ok": True,
        "temporary_password": temp_pw,
        "must_change_password": bool(must_change_password),
        "session_version": next_sv,
        "user": project_user_safe(updated, scope_label=_resolve_scope_label(tenant_db, updated)),
    }


def admin_update_portal_user_mfa(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    user_id: str,
    action: str,
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    clean_action = str(action or "").strip().lower()
    if clean_action not in ("require", "optional", "reset"):
        raise ServiceError(400, "MFA governance action must be 'require', 'optional', or 'reset'.")

    target = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not target:
        raise ServiceError(404, "User not found.")
    _assert_can_manage_target_user(
        tenant_db, tenant_id=tenant_id, actor=actor, target_user=target, action="user.mfa_updated"
    )

    now_iso = _now_iso()
    next_sv = int(target.get("session_version") or 1)
    if clean_action == "require":
        tenant_db.execute(
            "UPDATE users SET require_mfa = TRUE, updated_at = :now WHERE id = :id",
            {"now": now_iso, "id": user_id},
        )
        reason = "Enforced MFA policy for user account."
    elif clean_action == "optional":
        tenant_db.execute(
            "UPDATE users SET require_mfa = FALSE, updated_at = :now WHERE id = :id",
            {"now": now_iso, "id": user_id},
        )
        reason = "Set MFA policy to optional for user account."
    else:
        next_sv += 1
        tenant_db.execute(
            """
            UPDATE users
            SET mfa_enabled = FALSE, mfa_secret = NULL, mfa_enrolled_at = NULL,
                session_version = :sv, updated_at = :now
            WHERE id = :id
            """,
            {"sv": next_sv, "now": now_iso, "id": user_id},
        )
        _sync_profile_session_version(tenant_db, tenant_id=tenant_id, user_id=user_id, session_version=next_sv)
        reason = "Reset user TOTP MFA enrollment and revoked active sessions."
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="user.mfa_updated",
        resource_type="user",
        resource_id=user_id,
        target_role=normalize_role(str(target.get("role") or "")),
        outcome="allowed",
        reason=reason,
        metadata={"mfa_action": clean_action, "session_version": next_sv},
    )
    updated = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id}) or {}
    return project_user_safe(updated, scope_label=_resolve_scope_label(tenant_db, updated))


def admin_revoke_portal_user_sessions(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    user_id: str,
    reason: Optional[str] = None,
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    target = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not target:
        raise ServiceError(404, "User not found.")
    _assert_can_manage_target_user(
        tenant_db, tenant_id=tenant_id, actor=actor, target_user=target, action="user.sessions_revoked"
    )

    next_sv = int(target.get("session_version") or 1) + 1
    now_iso = _now_iso()
    tenant_db.execute(
        "UPDATE users SET session_version = :sv, updated_at = :now WHERE id = :id",
        {"sv": next_sv, "now": now_iso, "id": user_id},
    )
    _sync_profile_session_version(tenant_db, tenant_id=tenant_id, user_id=user_id, session_version=next_sv)
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="user.sessions_revoked",
        resource_type="user",
        resource_id=user_id,
        target_role=normalize_role(str(target.get("role") or "")),
        outcome="allowed",
        reason=reason or f"All active sessions revoked (session_version -> {next_sv}).",
        metadata={"session_version": next_sv},
    )
    updated = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id}) or {}
    return {
        "ok": True,
        "session_version": next_sv,
        "user": project_user_safe(updated, scope_label=_resolve_scope_label(tenant_db, updated)),
    }


def list_portal_user_audit_logs(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    user_id: str,
) -> list[dict[str, Any]]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    target = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not target:
        raise ServiceError(404, "User not found.")
    _assert_can_manage_target_user(
        tenant_db, tenant_id=tenant_id, actor=actor, target_user=target, action="user.audit_read"
    )
    safe_tid = _safe_uuid_for_pg(tenant_id) if tenant_db.is_sqlalchemy else str(tenant_id)
    uid_param = _safe_uuid_for_pg(user_id) if tenant_db.is_sqlalchemy else str(user_id)
    rows = tenant_db.fetch_all(
        """
        SELECT * FROM access_audit_logs
        WHERE tenant_id = :tid AND (resource_id = :uid_str OR actor_user_id = :uid_val)
        ORDER BY created_at DESC
        LIMIT 200
        """,
        {"tid": safe_tid, "uid_str": str(user_id), "uid_val": uid_param},
    )
    return [dict(r) for r in rows]


def setup_user_totp_mfa(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    host: str,
    actor: Mapping[str, Any],
) -> dict[str, Any]:
    from auth import build_totp_uri, generate_totp_secret

    ensure_auth_and_invite_schema_upgrades(tenant_db)
    user_id = str(actor.get("sub") or "").strip()
    user = tenant_db.fetch_one("SELECT id, email, mfa_enabled FROM users WHERE id = :id", {"id": user_id})
    if not user:
        raise ServiceError(404, "User account not found.")
    secret = generate_totp_secret()
    uri = build_totp_uri(secret=secret, email=str(user["email"]), issuer=f"WTS ERP ({host})")
    return {
        "secret": secret,
        "otpauth_uri": uri,
        "mfa_enabled": _as_bool(user.get("mfa_enabled", False)),
    }


def verify_user_totp_mfa(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    secret: str,
    code: str,
) -> dict[str, Any]:
    from auth import verify_totp_code

    ensure_auth_and_invite_schema_upgrades(tenant_db)
    user_id = str(actor.get("sub") or "").strip()
    user = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not user:
        raise ServiceError(404, "User account not found.")
    cleaned_secret = re.sub(r"[\s-]+", "", str(secret or "").strip().upper())
    if not cleaned_secret or not verify_totp_code(cleaned_secret, code):
        log_access_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="auth.mfa_enrolled",
            resource_type="user",
            resource_id=user_id,
            outcome="denied",
            reason="Invalid 6-digit TOTP code during MFA enrollment.",
        )
        raise ServiceError(400, "Invalid 6-digit MFA verification code.")

    now_iso = _now_iso()
    tenant_db.execute(
        """
        UPDATE users
        SET mfa_enabled = TRUE, mfa_secret = :secret, mfa_enrolled_at = :now, updated_at = :now
        WHERE id = :id
        """,
        {"secret": cleaned_secret, "now": now_iso, "id": user_id},
    )
    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="auth.mfa_enrolled",
        resource_type="user",
        resource_id=user_id,
        target_role=normalize_role(str(user.get("role") or "")),
        outcome="allowed",
        reason="User enrolled TOTP MFA authenticator.",
    )
    return {"ok": True, "mfa_enabled": True, "mfa_enrolled_at": now_iso}


def disable_user_totp_mfa(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    current_password: str,
) -> dict[str, Any]:
    from tenant_provisioner import verify_password_scrypt

    ensure_auth_and_invite_schema_upgrades(tenant_db)
    user_id = str(actor.get("sub") or "").strip()
    user = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": user_id})
    if not user:
        raise ServiceError(404, "User account not found.")
    if _as_bool(user.get("require_mfa", False)):
        raise ServiceError(403, "MFA is enforced by your workspace administrator and cannot be disabled.")
    stored_hash = str(user.get("password_hash") or "")
    if not verify_password_scrypt(current_password or "", stored_hash):
        raise ServiceError(403, "Current password is incorrect.")

    now_iso = _now_iso()
    tenant_db.execute(
        """
        UPDATE users
        SET mfa_enabled = FALSE, mfa_secret = NULL, mfa_enrolled_at = NULL, updated_at = :now
        WHERE id = :id
        """,
        {"now": now_iso, "id": user_id},
    )
    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="auth.mfa_disabled",
        resource_type="user",
        resource_id=user_id,
        target_role=normalize_role(str(user.get("role") or "")),
        outcome="allowed",
        reason="User disabled TOTP MFA authenticator.",
    )
    return {"ok": True, "mfa_enabled": False}


# ---------------------------------------------------------------------------
# 5. Water Sources & Water Quality Lab Tests (Client Approval Gate)
# ---------------------------------------------------------------------------

def update_water_source(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    source_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    role = _actor_role(actor)
    if role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_source.update",
            resource_type="water_source",
            resource_id=source_id,
            reason="Only vendor_admin can update water sources.",
        )
    existing = tenant_db.fetch_one(
        "SELECT * FROM water_sources WHERE id = :id AND tenant_id = :tid",
        {"id": source_id, "tid": str(tenant_id)},
    )
    if not existing:
        raise ServiceError(404, f"Water source '{source_id}' not found.")

    # Enforce Client-Approval Gate: vendor_admin CANNOT bypass client lab-test approval to set 'approved'
    req_status = str(payload.get("approval_status") or existing.get("approval_status") or "pending_test").strip().lower()
    if req_status == "approved" and str(existing.get("approval_status") or "") != "approved":
        approved_test = tenant_db.fetch_one(
            "SELECT id FROM water_quality_tests WHERE source_id = :sid AND client_approval_status = 'approved' LIMIT 1",
            {"sid": source_id},
        )
        if not approved_test:
            raise ServiceError(
                409,
                "Client-Approval Gate: water source cannot be marked 'approved' without a client-approved water quality lab certificate.",
            )
    if req_status not in ("pending_test", "pending_client_approval", "approved", "suspended", "rejected"):
        raise ServiceError(400, f"Invalid approval_status '{req_status}'.")

    name = str(payload.get("name", existing["name"])).strip()
    governorate = str(payload.get("governorate", existing["governorate"])).strip()
    if not name or not governorate:
        raise ServiceError(400, "name and governorate are required.")
    cap_d = Decimal(str(payload.get("daily_capacity_m3", existing.get("daily_capacity_m3") or 0)))
    cost_d = Decimal(str(payload.get("cost_per_m3_usd", existing.get("cost_per_m3_usd") or 0)))
    if cap_d < 0 or cost_d < 0:
        raise ServiceError(400, "daily_capacity_m3 and cost_per_m3_usd must be >= 0.")

    tenant_db.execute(
        """
        UPDATE water_sources
        SET name = :name,
            governorate = :gov,
            district = :dist,
            owner_name = :owner_name,
            owner_phone = :owner_phone,
            authority_approval_no = :permit,
            daily_capacity_m3 = :cap,
            cost_per_m3_usd = :cost,
            approval_status = :status,
            is_backup = :is_backup
        WHERE id = :id AND tenant_id = :tid
        """,
        {
            "name": name,
            "gov": governorate,
            "dist": payload.get("district", existing.get("district")),
            "owner_name": payload.get("owner_name", existing.get("owner_name")),
            "owner_phone": payload.get("owner_phone", existing.get("owner_phone")),
            "permit": payload.get("authority_approval_no", existing.get("authority_approval_no")),
            "cap": float(cap_d),
            "cost": float(cost_d),
            "status": req_status,
            "is_backup": bool(payload.get("is_backup", existing.get("is_backup"))) if tenant_db.is_sqlalchemy else (1 if payload.get("is_backup", existing.get("is_backup")) else 0),
            "id": source_id,
            "tid": str(tenant_id),
        },
    )
    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="water_source.updated",
        resource_type="water_source",
        resource_id=source_id,
        outcome="allowed",
        reason=f"Updated water source '{name}' (status={req_status})",
    )
    updated = tenant_db.fetch_one("SELECT * FROM water_sources WHERE id = :id", {"id": source_id}) or {}
    return project_water_source_for_role(updated, role)


def deactivate_water_source(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    source_id: str,
) -> dict[str, Any]:
    role = _actor_role(actor)
    if role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_source.deactivate",
            resource_type="water_source",
            resource_id=source_id,
            reason="Only vendor_admin can deactivate water sources.",
        )
    existing = tenant_db.fetch_one(
        "SELECT * FROM water_sources WHERE id = :id AND tenant_id = :tid",
        {"id": source_id, "tid": str(tenant_id)},
    )
    if not existing:
        raise ServiceError(404, f"Water source '{source_id}' not found.")
    active_trips = tenant_db.fetch_one(
        "SELECT COUNT(*) AS c FROM dispatch_trips WHERE source_id = :sid AND status IN ('loading', 'in_transit')",
        {"sid": source_id},
    )
    if int((active_trips or {}).get("c") or 0) > 0:
        raise ServiceError(409, "Cannot suspend water source while active loading/in-transit dispatch trips reference it.")
    tenant_db.execute(
        "UPDATE water_sources SET approval_status = 'suspended' WHERE id = :id AND tenant_id = :tid",
        {"id": source_id, "tid": str(tenant_id)},
    )
    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="water_source.suspended",
        resource_type="water_source",
        resource_id=source_id,
        outcome="allowed",
        reason=f"Suspended water source '{existing.get('name')}'",
    )
    updated = tenant_db.fetch_one("SELECT * FROM water_sources WHERE id = :id", {"id": source_id}) or {}
    return project_water_source_for_role(updated, role)


def create_water_source(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_source.create",
            resource_type="water_source",
            reason="Only vendor_admin can register water sources.",
        )
    name = str(payload.get("name", "")).strip()
    code = str(payload.get("code", "")).strip().upper()
    gov = str(payload.get("governorate", "")).strip()
    vendor_id = str(payload.get("vendor_id") or actor.get("vendor_id") or tenant_id)
    if not name or not code or not gov:
        raise ServiceError(400, "name, code, and governorate are required.")
    src_id = str(payload.get("id") or uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO water_sources (
            id, tenant_id, vendor_id, name, code, governorate, district,
            gps_lat, gps_lng, owner_name, owner_phone, authority_approval_no,
            daily_capacity_m3, cost_per_m3_usd, approval_status, is_backup
        )
        VALUES (
            :id, :tenant_id, :vendor_id, :name, :code, :governorate, :district,
            :gps_lat, :gps_lng, :owner_name, :owner_phone, :authority_approval_no,
            :daily_capacity_m3, :cost_per_m3_usd, 'pending_test', :is_backup
        )
        """,
        {
            "id": src_id,
            "tenant_id": str(tenant_id),
            "vendor_id": vendor_id,
            "name": name,
            "code": code,
            "governorate": gov,
            "district": payload.get("district"),
            "gps_lat": payload.get("gps_lat"),
            "gps_lng": payload.get("gps_lng"),
            "owner_name": payload.get("owner_name"),
            "owner_phone": payload.get("owner_phone"),
            "authority_approval_no": payload.get("authority_approval_no"),
            "daily_capacity_m3": float(payload.get("daily_capacity_m3") or 0),
            "cost_per_m3_usd": float(payload.get("cost_per_m3_usd") or 0),
            "is_backup": bool(payload.get("is_backup", False)),
        },
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM water_sources WHERE id = :id", {"id": src_id}) or {}
    return project_water_source_for_role(row, "vendor_admin")


def list_water_sources(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "beneficiary_portal":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_source.list",
            resource_type="water_source",
            reason="Beneficiaries cannot list water sources.",
        )
    if role == "water_source_portal":
        src_id = str(actor.get("source_id") or "").strip()
        if not src_id:
            return []
        rows = tenant_db.fetch_all("SELECT * FROM water_sources WHERE id = :id", {"id": src_id})
    elif role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        if not cid:
            return []
        rows = tenant_db.fetch_all(
            """
            SELECT DISTINCT ws.* FROM water_sources ws
            JOIN water_quality_tests wt ON wt.source_id = ws.id
            WHERE wt.client_id = :cid
            ORDER BY ws.created_at DESC
            """,
            {"cid": cid},
        )
    elif role == "subcontractor_portal":
        sub_id = str(actor.get("subcontractor_id") or "").strip()
        if not sub_id:
            return []
        rows = tenant_db.fetch_all(
            """
            SELECT DISTINCT ws.* FROM water_sources ws
            JOIN dispatch_trips dt ON dt.source_id = ws.id
            WHERE dt.subcontractor_id = :sid
            ORDER BY ws.created_at DESC
            """,
            {"sid": sub_id},
        )
    else:
        rows = tenant_db.fetch_all("SELECT * FROM water_sources ORDER BY created_at DESC")
    return [project_water_source_for_role(r, role) for r in rows]


def _check_lab_bounds(ph: Optional[float], turbidity: Optional[float], cfu: Optional[float]) -> list[str]:
    issues: list[str] = []
    if ph is None or float(ph) < PH_MIN or float(ph) > PH_MAX:
        issues.append(f"pH must be between {PH_MIN} and {PH_MAX}")
    if turbidity is None or float(turbidity) >= TURBIDITY_MAX_NTU:
        issues.append(f"turbidity_ntu must be < {TURBIDITY_MAX_NTU} NTU")
    if cfu is None or float(cfu) > FECAL_COLIFORM_MAX_CFU:
        issues.append("fecal_coliform_cfu must be 0")
    return issues


def submit_water_quality_test(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    role = _actor_role(actor)
    source_id = str(payload.get("source_id", "")).strip()
    client_id = str(payload.get("client_id", "")).strip()
    if role == "water_source_portal":
        if not has_party_scope_access(actor, resource_source_id=source_id):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="water_quality_test.submit",
                resource_type="water_quality_test",
                resource_id=source_id,
                reason="Source portal user cannot submit test for another water source.",
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_quality_test.submit",
            resource_type="water_quality_test",
            reason=f"Role '{role}' cannot submit lab quality tests.",
        )

    test_type = str(payload.get("test_type", "baseline")).strip().lower()
    if test_type not in VALID_TEST_TYPES:
        raise ServiceError(400, f"Invalid test_type '{test_type}'.")
    lab_name = str(payload.get("lab_name", "")).strip()
    cert_ref = str(payload.get("certificate_ref", "")).strip()
    if not source_id or not client_id or not lab_name or not cert_ref:
        raise ServiceError(400, "source_id, client_id, lab_name, and certificate_ref are required.")

    src = tenant_db.fetch_one("SELECT id FROM water_sources WHERE id = :id", {"id": source_id})
    if not src:
        raise ServiceError(404, "Water source not found.")

    test_id = str(uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO water_quality_tests (
            id, source_id, client_id, contract_id, test_type,
            ph, turbidity_ntu, frc_mg_l, tds, fecal_coliform_cfu,
            lab_name, certificate_ref, submitted_by_vendor_id,
            client_approval_status, expires_at
        )
        VALUES (
            :id, :source_id, :client_id, :contract_id, :test_type,
            :ph, :turbidity_ntu, :frc_mg_l, :tds, :fecal_coliform_cfu,
            :lab_name, :certificate_ref, :submitted_by_vendor_id,
            'pending', :expires_at
        )
        """,
        {
            "id": test_id,
            "source_id": source_id,
            "client_id": client_id,
            "contract_id": payload.get("contract_id"),
            "test_type": test_type,
            "ph": payload.get("ph"),
            "turbidity_ntu": payload.get("turbidity_ntu"),
            "frc_mg_l": payload.get("frc_mg_l"),
            "tds": payload.get("tds"),
            "fecal_coliform_cfu": payload.get("fecal_coliform_cfu"),
            "lab_name": lab_name,
            "certificate_ref": cert_ref,
            "submitted_by_vendor_id": str(actor.get("vendor_id") or tenant_id),
            "expires_at": payload.get("expires_at"),
        },
    )
    tenant_db.execute(
        "UPDATE water_sources SET approval_status = 'pending_client_approval' WHERE id = :id",
        {"id": source_id},
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM water_quality_tests WHERE id = :id", {"id": test_id}) or {}
    return project_quality_test_for_role(row, role)


def list_water_quality_tests(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        rows = tenant_db.fetch_all("SELECT * FROM water_quality_tests ORDER BY created_at DESC")
    elif role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        rows = tenant_db.fetch_all(
            "SELECT * FROM water_quality_tests WHERE client_id = :cid ORDER BY created_at DESC",
            {"cid": cid},
        ) if cid else []
    elif role == "water_source_portal":
        sid = str(actor.get("source_id") or "").strip()
        rows = tenant_db.fetch_all(
            "SELECT * FROM water_quality_tests WHERE source_id = :sid ORDER BY created_at DESC",
            {"sid": sid},
        ) if sid else []
    else:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_quality_test.list",
            resource_type="water_quality_test",
            reason=f"Role '{role}' cannot access lab quality tests.",
        )
        return []
    return [project_quality_test_for_role(r, role) for r in rows]


def review_water_quality_test(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    test_id: str,
    decision: str,
) -> dict[str, Any]:
    role = _actor_role(actor)
    clean_decision = decision.strip().lower()
    if clean_decision not in VALID_CLIENT_REVIEW:
        raise ServiceError(400, "decision must be 'approved' or 'rejected'.")

    test = tenant_db.fetch_one("SELECT * FROM water_quality_tests WHERE id = :id", {"id": test_id})
    if not test:
        raise ServiceError(404, "Water quality test not found.")

    if role == "client_portal":
        if not has_party_scope_access(actor, resource_client_id=str(test["client_id"])):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="water_quality_test.review",
                resource_type="water_quality_test",
                resource_id=test_id,
                reason="Client cannot review water quality tests belonging to another client.",
                status_code=404,
            )
    else:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="water_quality_test.review",
            resource_type="water_quality_test",
            resource_id=test_id,
            reason=f"Role '{role}' cannot approve/reject water quality tests (client_portal required).",
        )

    if clean_decision == "approved":
        issues = _check_lab_bounds(
            test.get("ph"),
            test.get("turbidity_ntu"),
            test.get("fecal_coliform_cfu"),
        )
        if issues:
            raise ServiceError(
                409,
                f"Cannot approve water quality test outside compliance bounds: {'; '.join(issues)}.",
            )

    tenant_db.execute(
        """
        UPDATE water_quality_tests
        SET client_approval_status = :status,
            client_approved_by = :by_user,
            client_approved_at = :approved_at
        WHERE id = :id
        """,
        {
            "status": clean_decision,
            "by_user": str(actor.get("sub")) if actor.get("sub") else None,
            "approved_at": _now_iso(),
            "id": test_id,
        },
    )
    tenant_db.execute(
        "UPDATE water_sources SET approval_status = :status WHERE id = :sid",
        {"status": clean_decision, "sid": str(test["source_id"])},
    )
    if clean_decision == "rejected":
        _create_capa_internal(
            tenant_db,
            source_id=str(test["source_id"]),
            incident_type="water_quality",
            severity="high",
            root_cause=f"Client rejected water quality test {test['certificate_ref']}.",
        )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM water_quality_tests WHERE id = :id", {"id": test_id}) or {}
    return project_quality_test_for_role(updated, role)


def assert_source_approved_for_client(tenant_db: DBAdapter, source_id: str, client_id: str) -> None:
    src = tenant_db.fetch_one("SELECT id, approval_status FROM water_sources WHERE id = :id", {"id": source_id})
    if not src or src["approval_status"] != "approved":
        raise ServiceError(
            409,
            "Source Approval Gate blocked dispatch: water source is not approved.",
        )
    today = _today_iso()
    test = tenant_db.fetch_one(
        """
        SELECT * FROM water_quality_tests
        WHERE source_id = :sid
          AND client_id = :cid
          AND client_approval_status = 'approved'
          AND (expires_at IS NULL OR expires_at >= :today)
        ORDER BY created_at DESC
        LIMIT 1
        """,
        {"sid": source_id, "cid": client_id, "today": today},
    )
    if not test:
        raise ServiceError(
            409,
            "Source Approval Gate blocked dispatch: no active client-approved water quality test found.",
        )
    issues = _check_lab_bounds(
        test.get("ph"),
        test.get("turbidity_ntu"),
        test.get("fecal_coliform_cfu"),
    )
    if issues:
        raise ServiceError(
            409,
            f"Source Approval Gate blocked dispatch: approved lab test fails bounds ({'; '.join(issues)}).",
        )


# ---------------------------------------------------------------------------
# 6. Fleet Tankers & Readiness Gate
# ---------------------------------------------------------------------------

def register_fleet_tanker(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    role = _actor_role(actor)
    sub_id = str(payload.get("subcontractor_id") or actor.get("subcontractor_id") or "").strip()
    if role == "subcontractor_portal":
        if not has_party_scope_access(actor, resource_subcontractor_id=sub_id):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="fleet_tanker.create",
                resource_type="fleet_tanker",
                resource_id=sub_id,
                reason="Subcontractor cannot register tankers under another subcontractor.",
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="fleet_tanker.create",
            resource_type="fleet_tanker",
            reason=f"Role '{role}' cannot register fleet tankers.",
        )

    plate_no = str(payload.get("plate_no", "")).strip().upper()
    cap = float(payload.get("capacity_m3") or 0)
    f01_status = str(payload.get("quarterly_f01_status", "pass")).strip().lower()
    if not sub_id or not plate_no or cap <= 0:
        raise ServiceError(400, "subcontractor_id, plate_no, and positive capacity_m3 are required.")
    if f01_status not in VALID_F01_STATUSES:
        raise ServiceError(400, f"Invalid quarterly_f01_status '{f01_status}'.")

    tk_id = str(payload.get("id") or uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO fleet_tankers (
            id, subcontractor_id, plate_no, internal_code, capacity_m3,
            tank_material, is_backup_fleet, last_sterilization_date,
            next_sterilization_due, quarterly_f01_status, quarterly_f01_due, active
        )
        VALUES (
            :id, :subcontractor_id, :plate_no, :internal_code, :capacity_m3,
            :tank_material, :is_backup_fleet, :last_sterilization_date,
            :next_sterilization_due, :quarterly_f01_status, :quarterly_f01_due, :active
        )
        """,
        {
            "id": tk_id,
            "subcontractor_id": sub_id,
            "plate_no": plate_no,
            "internal_code": payload.get("internal_code"),
            "capacity_m3": cap,
            "tank_material": payload.get("tank_material"),
            "is_backup_fleet": bool(payload.get("is_backup_fleet", False)),
            "last_sterilization_date": payload.get("last_sterilization_date"),
            "next_sterilization_due": payload.get("next_sterilization_due"),
            "quarterly_f01_status": f01_status,
            "quarterly_f01_due": payload.get("quarterly_f01_due"),
            "active": bool(payload.get("active", True)),
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM fleet_tankers WHERE id = :id", {"id": tk_id}) or {}


def list_fleet_tankers(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        return tenant_db.fetch_all("SELECT * FROM fleet_tankers ORDER BY created_at DESC")
    if role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or "").strip()
        if not sid:
            return []
        return tenant_db.fetch_all(
            "SELECT * FROM fleet_tankers WHERE subcontractor_id = :sid ORDER BY created_at DESC",
            {"sid": sid},
        )
    _deny(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="fleet_tanker.list",
        resource_type="fleet_tanker",
        reason=f"Role '{role}' cannot view subcontractor fleet tankers.",
    )
    return []


def update_fleet_tanker(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    tanker_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    tk = tenant_db.fetch_one("SELECT * FROM fleet_tankers WHERE id = :id", {"id": tanker_id})
    if not tk:
        raise ServiceError(404, "Fleet tanker not found.")
    role = _actor_role(actor)
    if role == "subcontractor_portal":
        if not has_party_scope_access(actor, resource_subcontractor_id=str(tk["subcontractor_id"])):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="fleet_tanker.update",
                resource_type="fleet_tanker",
                resource_id=tanker_id,
                reason="Subcontractor cannot modify another subcontractor's tanker.",
                status_code=404,
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="fleet_tanker.update",
            resource_type="fleet_tanker",
            resource_id=tanker_id,
            reason=f"Role '{role}' cannot update fleet tankers.",
        )

    new_f01 = str(payload.get("quarterly_f01_status", tk["quarterly_f01_status"])).strip().lower()
    if new_f01 not in VALID_F01_STATUSES:
        raise ServiceError(400, f"Invalid quarterly_f01_status '{new_f01}'.")
    tenant_db.execute(
        """
        UPDATE fleet_tankers
        SET quarterly_f01_status = :f01,
            quarterly_f01_due = :f01_due,
            last_sterilization_date = :last_ster,
            next_sterilization_due = :next_ster,
            active = :active
        WHERE id = :id
        """,
        {
            "f01": new_f01,
            "f01_due": payload.get("quarterly_f01_due", tk.get("quarterly_f01_due")),
            "last_ster": payload.get("last_sterilization_date", tk.get("last_sterilization_date")),
            "next_ster": payload.get("next_sterilization_due", tk.get("next_sterilization_due")),
            "active": bool(payload.get("active", tk.get("active", True))),
            "id": tanker_id,
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM fleet_tankers WHERE id = :id", {"id": tanker_id}) or {}


def assert_tanker_ready_for_dispatch(tenant_db: DBAdapter, tanker_id: str) -> None:
    tk = tenant_db.fetch_one("SELECT * FROM fleet_tankers WHERE id = :id", {"id": tanker_id})
    if not tk or not _as_bool(tk.get("active", True)):
        raise ServiceError(409, "Fleet Readiness Gate blocked dispatch: tanker is inactive or missing.")
    if tk.get("quarterly_f01_status") != "pass":
        raise ServiceError(
            409,
            f"Fleet Readiness Gate blocked dispatch: tanker F-01 status is '{tk.get('quarterly_f01_status')}'.",
        )
    today = _today_iso()
    f01_due = tk.get("quarterly_f01_due")
    if f01_due and str(f01_due)[:10] < today:
        raise ServiceError(409, "Fleet Readiness Gate blocked dispatch: quarterly F-01 inspection is expired.")
    ster_due = tk.get("next_sterilization_due")
    if ster_due and str(ster_due)[:10] < today:
        raise ServiceError(409, "Fleet Readiness Gate blocked dispatch: tanker sterilization is expired.")


# ---------------------------------------------------------------------------
# 7. Monthly Plans & CAPA Helper
# ---------------------------------------------------------------------------

def _create_capa_internal(
    tenant_db: DBAdapter,
    *,
    trip_id: Optional[str] = None,
    source_id: Optional[str] = None,
    tanker_id: Optional[str] = None,
    incident_type: str,
    severity: str = "high",
    sla_hours: int = DEFAULT_CAPA_SLA_HOURS,
    root_cause: Optional[str] = None,
) -> dict[str, Any]:
    capa_id = str(uuid.uuid4())
    due_at = (datetime.now(timezone.utc) + timedelta(hours=int(sla_hours))).isoformat()
    tenant_db.execute(
        """
        INSERT INTO capa_incidents (
            id, trip_id, source_id, tanker_id, incident_type,
            severity, sla_hours, root_cause, status, due_at
        )
        VALUES (
            :id, :trip_id, :source_id, :tanker_id, :incident_type,
            :severity, :sla_hours, :root_cause, 'open', :due_at
        )
        """,
        {
            "id": capa_id,
            "trip_id": trip_id,
            "source_id": source_id,
            "tanker_id": tanker_id,
            "incident_type": incident_type,
            "severity": severity,
            "sla_hours": int(sla_hours),
            "root_cause": root_cause,
            "due_at": due_at,
        },
    )
    return tenant_db.fetch_one("SELECT * FROM capa_incidents WHERE id = :id", {"id": capa_id}) or {}


def create_monthly_plan(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    role = _actor_role(actor)
    client_id = str(payload.get("client_id") or actor.get("client_id") or "").strip()
    if role == "client_portal":
        if not has_party_scope_access(actor, resource_client_id=client_id):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="monthly_plan.create",
                resource_type="monthly_plan",
                resource_id=client_id,
                reason="Client cannot create plans for another client.",
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="monthly_plan.create",
            resource_type="monthly_plan",
            reason=f"Role '{role}' cannot create monthly plans.",
        )

    plan_id = str(payload.get("id") or uuid.uuid4())
    status = str(payload.get("status", "approved")).strip().lower()
    if status not in VALID_PLAN_STATUSES:
        raise ServiceError(400, f"Invalid plan status '{status}'.")
    tenant_db.execute(
        """
        INSERT INTO monthly_plans (
            id, client_id, contract_id, beneficiary_id, month_yyyy_mm,
            target_liters, approved_source_id, assigned_subcontractor_id, status
        )
        VALUES (
            :id, :client_id, :contract_id, :beneficiary_id, :month_yyyy_mm,
            :target_liters, :approved_source_id, :assigned_subcontractor_id, :status
        )
        """,
        {
            "id": plan_id,
            "client_id": client_id,
            "contract_id": str(payload["contract_id"]),
            "beneficiary_id": int(payload["beneficiary_id"]),
            "month_yyyy_mm": str(payload["month_yyyy_mm"]),
            "target_liters": int(payload["target_liters"]),
            "approved_source_id": payload.get("approved_source_id"),
            "assigned_subcontractor_id": payload.get("assigned_subcontractor_id") if role == "vendor_admin" else None,
            "status": status,
        },
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM monthly_plans WHERE id = :id", {"id": plan_id}) or {}
    if role == "client_portal":
        row.pop("assigned_subcontractor_id", None)
    return row


def list_monthly_plans(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        return tenant_db.fetch_all("SELECT * FROM monthly_plans ORDER BY created_at DESC")
    if role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        rows = tenant_db.fetch_all(
            "SELECT * FROM monthly_plans WHERE client_id = :cid ORDER BY created_at DESC",
            {"cid": cid},
        ) if cid else []
        for r in rows:
            r.pop("assigned_subcontractor_id", None)
        return rows
    _deny(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="monthly_plan.list",
        resource_type="monthly_plan",
        reason=f"Role '{role}' cannot access monthly plans.",
    )
    return []


# ---------------------------------------------------------------------------
# 8. Dispatch Trips (F-04 -> F-05 -> F-06 -> Dual Settlement Gates)
# ---------------------------------------------------------------------------

_TRIP_SELECT_SQL = """
    SELECT
        dt.*,
        ws.name AS source_name,
        ws.code AS source_code,
        ws.governorate AS source_governorate,
        hf.name AS beneficiary_name,
        hf.governorate AS beneficiary_governorate,
        hf.district AS beneficiary_district,
        ft.plate_no AS plate_no
    FROM dispatch_trips dt
    JOIN water_sources ws ON ws.id = dt.source_id
    JOIN health_facilities hf ON hf.id = dt.beneficiary_id
    JOIN fleet_tankers ft ON ft.id = dt.tanker_id
"""


def _fetch_trip_enriched(tenant_db: DBAdapter, trip_id: str) -> Optional[dict[str, Any]]:
    return tenant_db.fetch_one(f"{_TRIP_SELECT_SQL} WHERE dt.id = :id", {"id": trip_id})


def create_dispatch_trip(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="dispatch_trip.create",
            resource_type="dispatch_trip",
            reason="Only vendor_admin can dispatch trips.",
        )

    source_id = str(payload.get("source_id", "")).strip()
    sub_id = str(payload.get("subcontractor_id", "")).strip()
    tanker_id = str(payload.get("tanker_id", "")).strip()
    client_id = str(payload.get("client_id", "")).strip()
    ben_id = int(payload.get("beneficiary_id") or 0)
    driver_name = str(payload.get("driver_name", "")).strip()
    if not all([source_id, sub_id, tanker_id, client_id, ben_id > 0, driver_name]):
        raise ServiceError(
            400,
            "source_id, subcontractor_id, tanker_id, client_id, beneficiary_id, and driver_name are required.",
        )

    # Hard Compliance Gates before dispatch creation
    assert_source_approved_for_client(tenant_db, source_id, client_id)
    assert_tanker_ready_for_dispatch(tenant_db, tanker_id)

    trip_id = str(uuid.uuid4())
    short_id = uuid.uuid4().hex[:8].upper()
    waybill_no = str(payload.get("waybill_no") or f"WB-{short_id}").strip()
    dup_wb = tenant_db.fetch_one(
        "SELECT id FROM dispatch_trips WHERE lower(waybill_no) = lower(:wb)",
        {"wb": waybill_no},
    )
    if dup_wb:
        raise ServiceError(409, f"Duplicate waybill_no '{waybill_no}' already exists.")
    client_ref = str(payload.get("client_waybill_ref") or f"CL-WB-{short_id}")
    sub_ref = str(payload.get("sub_job_ref") or f"JOB-{short_id}")

    tenant_db.execute(
        """
        INSERT INTO dispatch_trips (
            id, waybill_no, client_waybill_ref, sub_job_ref, plan_id,
            source_id, subcontractor_id, tanker_id, beneficiary_id, client_id, contract_id,
            driver_name, driver_phone, status,
            client_invoice_green_light, subcontractor_payout_status, eta_at
        )
        VALUES (
            :id, :waybill_no, :client_waybill_ref, :sub_job_ref, :plan_id,
            :source_id, :subcontractor_id, :tanker_id, :beneficiary_id, :client_id, :contract_id,
            :driver_name, :driver_phone, 'scheduled',
            'locked', 'pending_proof', :eta_at
        )
        """,
        {
            "id": trip_id,
            "waybill_no": waybill_no,
            "client_waybill_ref": client_ref,
            "sub_job_ref": sub_ref,
            "plan_id": payload.get("plan_id"),
            "source_id": source_id,
            "subcontractor_id": sub_id,
            "tanker_id": tanker_id,
            "beneficiary_id": ben_id,
            "client_id": client_id,
            "contract_id": payload.get("contract_id"),
            "driver_name": driver_name,
            "driver_phone": payload.get("driver_phone"),
            "eta_at": payload.get("eta_at"),
        },
    )
    tenant_db.commit()
    return project_trip_for_vendor(_fetch_trip_enriched(tenant_db, trip_id) or {})


def list_dispatch_trips(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        rows = tenant_db.fetch_all(f"{_TRIP_SELECT_SQL} ORDER BY dt.created_at DESC")
    elif role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        rows = tenant_db.fetch_all(
            f"{_TRIP_SELECT_SQL} WHERE dt.client_id = :cid ORDER BY dt.created_at DESC",
            {"cid": cid},
        ) if cid else []
    elif role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or "").strip()
        rows = tenant_db.fetch_all(
            f"{_TRIP_SELECT_SQL} WHERE dt.subcontractor_id = :sid ORDER BY dt.created_at DESC",
            {"sid": sid},
        ) if sid else []
    elif role == "water_source_portal":
        src_id = str(actor.get("source_id") or "").strip()
        rows = tenant_db.fetch_all(
            f"{_TRIP_SELECT_SQL} WHERE dt.source_id = :src ORDER BY dt.created_at DESC",
            {"src": src_id},
        ) if src_id else []
    elif role == "beneficiary_portal":
        ben_id = actor.get("beneficiary_id")
        cid = str(actor.get("client_id") or "").strip()
        if ben_id is None:
            rows = []
        elif cid:
            rows = tenant_db.fetch_all(
                f"{_TRIP_SELECT_SQL} WHERE dt.beneficiary_id = :bid AND dt.client_id = :cid ORDER BY dt.created_at DESC",
                {"bid": int(ben_id), "cid": cid},
            )
        else:
            rows = tenant_db.fetch_all(
                f"{_TRIP_SELECT_SQL} WHERE dt.beneficiary_id = :bid ORDER BY dt.created_at DESC",
                {"bid": int(ben_id)},
            )
    else:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="dispatch_trip.list",
            resource_type="dispatch_trip",
            reason="Unknown role.",
        )
        return []
    return [project_trip_for_role(r, role) for r in rows]


def get_dispatch_trip(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
) -> dict[str, Any]:
    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Resource not found.")
    if not has_party_scope_access(
        actor,
        resource_client_id=str(trip["client_id"]),
        resource_subcontractor_id=str(trip["subcontractor_id"]),
        resource_source_id=str(trip["source_id"]),
        resource_beneficiary_id=trip["beneficiary_id"],
    ):
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="dispatch_trip.read",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason="Cross-party read attempt blocked by zero-knowledge firewall.",
            status_code=404,
        )
    return project_trip_for_role(trip, _actor_role(actor))


def submit_trip_f04_f05(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Resource not found.")
    role = _actor_role(actor)
    if role == "subcontractor_portal":
        if not has_party_scope_access(actor, resource_subcontractor_id=str(trip["subcontractor_id"])):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="dispatch_trip.f04_f05",
                resource_type="dispatch_trip",
                resource_id=trip_id,
                reason="Subcontractor cannot update another subcontractor's trip.",
                status_code=404,
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="dispatch_trip.f04_f05",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason=f"Role '{role}' cannot submit F-04/F-05 logs.",
        )

    assert_source_approved_for_client(tenant_db, str(trip["source_id"]), str(trip["client_id"]))
    assert_tanker_ready_for_dispatch(tenant_db, str(trip["tanker_id"]))

    f04_ok = bool(payload.get("f04_ok"))
    volume_l = int(payload.get("volume_loaded_l") or 0)
    chl_method = str(payload.get("chlorine_method", "")).strip()
    chl_dosage = payload.get("chlorine_dosage_g")
    contact_min = int(payload.get("contact_time_minutes") or 0)
    src_frc = float(payload.get("source_frc_mg_l")) if payload.get("source_frc_mg_l") is not None else None
    src_turb = float(payload.get("source_turbidity_ntu")) if payload.get("source_turbidity_ntu") is not None else None
    top_seal = str(payload.get("top_hatch_seal_id", "")).strip()
    valve_seal = str(payload.get("discharge_valve_seal_id", "")).strip()

    if not f04_ok:
        raise ServiceError(409, "F-04 Readiness Gate blocked loading: f04_ok must be true.")
    if volume_l <= 0 or not chl_method or chl_dosage is None:
        raise ServiceError(400, "volume_loaded_l, chlorine_method, and chlorine_dosage_g are required.")
    if contact_min < MIN_CONTACT_TIME_MINUTES:
        raise ServiceError(
            409,
            f"SOP-01 Gate blocked departure: contact_time_minutes must be >= {MIN_CONTACT_TIME_MINUTES} minutes.",
        )
    if not top_seal or not valve_seal:
        raise ServiceError(
            409,
            "Seal Chain Gate blocked departure: top_hatch_seal_id and discharge_valve_seal_id are required.",
        )

    # Auto-CAPA & source isolation on out-of-range source FRC or turbidity
    wq_issues: list[str] = []
    if src_frc is not None and (src_frc < FRC_MIN_MG_L or src_frc > FRC_MAX_MG_L):
        wq_issues.append(f"source FRC {src_frc} mg/L outside {FRC_MIN_MG_L}-{FRC_MAX_MG_L}")
    if src_turb is not None and src_turb >= TURBIDITY_MAX_NTU:
        wq_issues.append(f"source turbidity {src_turb} NTU >= {TURBIDITY_MAX_NTU}")

    now = _now_iso()
    if wq_issues:
        tenant_db.execute(
            """
            UPDATE dispatch_trips
            SET f04_ok = TRUE, f04_checked_at = :now, volume_loaded_l = :vol,
                chlorine_method = :method, chlorine_dosage_g = :dosage,
                contact_time_minutes = :contact, source_frc_mg_l = :frc,
                source_turbidity_ntu = :turb, top_hatch_seal_id = :top,
                discharge_valve_seal_id = :valve, status = 'rejected'
            WHERE id = :id
            """,
            {
                "now": now,
                "vol": volume_l,
                "method": chl_method,
                "dosage": float(chl_dosage),
                "contact": contact_min,
                "frc": src_frc,
                "turb": src_turb,
                "top": top_seal,
                "valve": valve_seal,
                "id": trip_id,
            },
        )
        tenant_db.execute(
            "UPDATE water_sources SET approval_status = 'suspended' WHERE id = :sid",
            {"sid": str(trip["source_id"])},
        )
        _create_capa_internal(
            tenant_db,
            trip_id=trip_id,
            source_id=str(trip["source_id"]),
            tanker_id=str(trip["tanker_id"]),
            incident_type="water_quality",
            severity="high",
            root_cause=f"F-05 water quality failure: {'; '.join(wq_issues)}.",
        )
        tenant_db.commit()
        raise ServiceError(
            409,
            f"Water quality failure at F-05 ({'; '.join(wq_issues)}). Source suspended and CAPA opened.",
        )

    tenant_db.execute(
        """
        UPDATE dispatch_trips
        SET f04_ok = TRUE, f04_checked_at = :now, volume_loaded_l = :vol,
            chlorine_method = :method, chlorine_dosage_g = :dosage,
            contact_time_minutes = :contact, source_frc_mg_l = :frc,
            source_turbidity_ntu = :turb, top_hatch_seal_id = :top,
            discharge_valve_seal_id = :valve, departed_at = :now,
            status = 'in_transit'
        WHERE id = :id
        """,
        {
            "now": now,
            "vol": volume_l,
            "method": chl_method,
            "dosage": float(chl_dosage),
            "contact": contact_min,
            "frc": src_frc,
            "turb": src_turb,
            "top": top_seal,
            "valve": valve_seal,
            "id": trip_id,
        },
    )
    tenant_db.commit()
    return project_trip_for_role(_fetch_trip_enriched(tenant_db, trip_id) or {}, role)


def submit_subcontractor_delivery_proof(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Resource not found.")
    role = _actor_role(actor)
    if role == "subcontractor_portal":
        if not has_party_scope_access(actor, resource_subcontractor_id=str(trip["subcontractor_id"])):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="dispatch_trip.sub_proof",
                resource_type="dispatch_trip",
                resource_id=trip_id,
                reason="Subcontractor cannot submit proof for another subcontractor's trip.",
                status_code=404,
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="dispatch_trip.sub_proof",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason=f"Role '{role}' cannot submit subcontractor delivery proof.",
        )

    if trip["status"] not in ("in_transit", "delivered_pending_sub_proof"):
        raise ServiceError(409, f"Cannot submit delivery proof from status '{trip['status']}'.")
    if not trip.get("top_hatch_seal_id") or not trip.get("discharge_valve_seal_id"):
        raise ServiceError(409, "Delivery proof requires F-05 seal IDs recorded before arrival.")

    arrived_at = str(payload.get("arrived_at") or _now_iso())
    vol_delivered = int(payload.get("volume_received_l") or trip.get("volume_loaded_l") or 0)
    tenant_db.execute(
        """
        UPDATE dispatch_trips
        SET arrived_at = :arrived_at,
            volume_received_l = :vol,
            status = 'delivered_pending_beneficiary'
        WHERE id = :id
        """,
        {"arrived_at": arrived_at, "vol": vol_delivered, "id": trip_id},
    )
    tenant_db.commit()
    return project_trip_for_role(_fetch_trip_enriched(tenant_db, trip_id) or {}, role)


def submit_beneficiary_verification(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Resource not found.")
    role = _actor_role(actor)
    if role == "beneficiary_portal":
        if not has_party_scope_access(
            actor,
            resource_client_id=str(trip["client_id"]),
            resource_beneficiary_id=trip["beneficiary_id"],
        ):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="dispatch_trip.beneficiary_verify",
                resource_type="dispatch_trip",
                resource_id=trip_id,
                reason="Beneficiary cannot confirm deliveries for another facility.",
                status_code=404,
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="dispatch_trip.beneficiary_verify",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason=f"Role '{role}' cannot perform beneficiary receipt verification.",
        )

    decision = str(payload.get("beneficiary_status", "")).strip().lower()
    if decision not in VALID_BENEFICIARY_DECISIONS:
        raise ServiceError(400, "beneficiary_status must be 'confirmed' or 'rejected'.")
    cur_ben_status = str(trip.get("beneficiary_status") or "pending").strip().lower()
    if cur_ben_status in ("confirmed", "rejected"):
        raise ServiceError(
            409,
            f"Trip receipt was already '{cur_ben_status}' and cannot be verified again.",
        )

    seals_intact = bool(payload.get("seals_intact"))
    del_frc = float(payload["delivery_frc_mg_l"]) if payload.get("delivery_frc_mg_l") is not None else None
    del_turb = float(payload["delivery_turbidity_ntu"]) if payload.get("delivery_turbidity_ntu") is not None else None
    taste_ok = bool(payload.get("taste_ok", True))
    visual_ok = bool(payload.get("visual_ok", True))
    smell_ok = bool(payload.get("smell_ok", True))
    vol_rec = int(payload.get("volume_received_l") if payload.get("volume_received_l") is not None else (trip.get("volume_loaded_l") or 0))
    notes = payload.get("beneficiary_notes")

    failure_reasons: list[tuple[str, str]] = []
    if not seals_intact:
        failure_reasons.append(("seal_broken", "Delivery seals reported broken or tampered."))
    if del_frc is None or del_frc < FRC_MIN_MG_L or del_frc > FRC_MAX_MG_L:
        failure_reasons.append(("water_quality", f"Delivery FRC {del_frc} mg/L outside {FRC_MIN_MG_L}-{FRC_MAX_MG_L}."))
    if del_turb is None or del_turb >= TURBIDITY_MAX_NTU:
        failure_reasons.append(("water_quality", f"Delivery turbidity {del_turb} NTU >= {TURBIDITY_MAX_NTU}."))
    if not (taste_ok and visual_ok and smell_ok):
        failure_reasons.append(("water_quality", "Sensory check failed (taste/visual/smell)."))

    loaded_l = int(trip.get("volume_loaded_l") or 0)
    short_volume = loaded_l > 0 and vol_rec < int(loaded_l * SHORT_VOLUME_TOLERANCE_RATIO)
    auto_rejected = decision == "rejected" or bool(failure_reasons)
    final_status = "rejected" if auto_rejected else "confirmed"
    final_ben_status = "rejected" if auto_rejected else "confirmed"

    now = _now_iso()
    tenant_db.execute(
        """
        UPDATE dispatch_trips
        SET seals_intact = :seals,
            delivery_frc_mg_l = :frc,
            delivery_turbidity_ntu = :turb,
            taste_ok = :taste,
            visual_ok = :visual,
            smell_ok = :smell,
            volume_received_l = :vol,
            beneficiary_status = :bstatus,
            beneficiary_confirmed_at = :now,
            beneficiary_notes = :notes,
            status = :status
        WHERE id = :id
        """,
        {
            "seals": seals_intact,
            "frc": del_frc,
            "turb": del_turb,
            "taste": taste_ok,
            "visual": visual_ok,
            "smell": smell_ok,
            "vol": vol_rec,
            "bstatus": final_ben_status,
            "now": now,
            "notes": notes,
            "status": final_status,
            "id": trip_id,
        },
    )

    capas_created: list[dict[str, Any]] = []
    if auto_rejected:
        if not failure_reasons:
            failure_reasons.append(("water_quality", str(notes or "Beneficiary rejected water delivery.")))
        primary_type, primary_reason = failure_reasons[0]
        capas_created.append(
            _create_capa_internal(
                tenant_db,
                trip_id=trip_id,
                source_id=str(trip["source_id"]),
                tanker_id=str(trip["tanker_id"]),
                incident_type=primary_type,
                severity="high",
                root_cause="; ".join(r for _, r in failure_reasons),
            )
        )
        # Isolate affected tanker / source pending re-test
        if primary_type == "seal_broken":
            tenant_db.execute(
                "UPDATE fleet_tankers SET quarterly_f01_status = 'fail' WHERE id = :tid",
                {"tid": str(trip["tanker_id"])},
            )
        else:
            tenant_db.execute(
                "UPDATE water_sources SET approval_status = 'suspended' WHERE id = :sid",
                {"sid": str(trip["source_id"])},
            )
    elif short_volume:
        capas_created.append(
            _create_capa_internal(
                tenant_db,
                trip_id=trip_id,
                source_id=str(trip["source_id"]),
                tanker_id=str(trip["tanker_id"]),
                incident_type="short_volume",
                severity="medium",
                root_cause=f"Short volume delivered: {vol_rec}L received vs {loaded_l}L loaded.",
            )
        )

    tenant_db.commit()
    result = project_trip_for_role(_fetch_trip_enriched(tenant_db, trip_id) or {}, role)
    if role == "vendor_admin":
        result["capa_incidents_created"] = capas_created
    elif auto_rejected:
        result["capa_opened"] = True
    return result


# ---------------------------------------------------------------------------
# 9. Bank Accounts, Dual Settlement Gates & CAPA Management
# ---------------------------------------------------------------------------

def create_bank_account(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    role = _actor_role(actor)
    owner_type = str(payload.get("owner_type", "")).strip().lower()
    if owner_type not in VALID_BANK_OWNER_TYPES:
        raise ServiceError(400, "owner_type must be 'vendor' or 'subcontractor'.")
    owner_id = str(payload.get("owner_id") or "").strip()

    if role == "subcontractor_portal":
        if owner_type != "subcontractor" or not has_party_scope_access(actor, resource_subcontractor_id=owner_id):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="bank_account.create",
                resource_type="bank_account",
                resource_id=owner_id,
                reason="Subcontractor can only register its own bank account.",
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="bank_account.create",
            resource_type="bank_account",
            reason=f"Role '{role}' cannot register bank accounts.",
        )

    if not owner_id:
        owner_id = str(actor.get("vendor_id") or tenant_id) if owner_type == "vendor" else ""
    bank_name = str(payload.get("bank_name", "")).strip()
    account_name = str(payload.get("account_name", "")).strip()
    account_number = str(payload.get("account_number", "")).strip()
    if not all([owner_id, bank_name, account_name, account_number]):
        raise ServiceError(400, "owner_id, bank_name, account_name, and account_number are required.")

    ba_id = str(uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO bank_accounts (
            id, tenant_id, owner_type, owner_id, bank_name, account_name,
            account_number, iban_or_swift, currency, is_primary, is_active
        )
        VALUES (
            :id, :tenant_id, :owner_type, :owner_id, :bank_name, :account_name,
            :account_number, :iban_or_swift, :currency, :is_primary, TRUE
        )
        """,
        {
            "id": ba_id,
            "tenant_id": str(tenant_id),
            "owner_type": owner_type,
            "owner_id": owner_id,
            "bank_name": bank_name,
            "account_name": account_name,
            "account_number": account_number,
            "iban_or_swift": payload.get("iban_or_swift"),
            "currency": str(payload.get("currency", "USD")).upper(),
            "is_primary": bool(payload.get("is_primary", True)),
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM bank_accounts WHERE id = :id", {"id": ba_id}) or {}


def list_bank_accounts(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        return tenant_db.fetch_all(
            "SELECT * FROM bank_accounts WHERE tenant_id = :tid ORDER BY created_at DESC",
            {"tid": str(tenant_id)},
        )
    if role == "client_portal":
        return tenant_db.fetch_all(
            "SELECT * FROM bank_accounts WHERE tenant_id = :tid AND owner_type = 'vendor' AND is_active = TRUE",
            {"tid": str(tenant_id)},
        )
    if role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or "").strip()
        return tenant_db.fetch_all(
            "SELECT * FROM bank_accounts WHERE tenant_id = :tid AND owner_type = 'subcontractor' AND owner_id = :sid",
            {"tid": str(tenant_id), "sid": sid},
        ) if sid else []
    _deny(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="bank_account.list",
        resource_type="bank_account",
        reason=f"Role '{role}' cannot access bank accounts.",
    )
    return []


def _upsert_settlement_for_trip(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    trip: Mapping[str, Any],
    client_amount_usd: Optional[float] = None,
    sub_amount_usd: Optional[float] = None,
    vendor_bank_id: Optional[str] = None,
    sub_bank_id: Optional[str] = None,
    green_light: Optional[str] = None,
    sub_payout: Optional[str] = None,
    reference_no: Optional[str] = None,
    notes: Optional[str] = None,
    currency: Optional[str] = None,
    fx_regime: Optional[str] = None,
    master_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    existing = tenant_db.fetch_one(
        "SELECT * FROM settlement_ledger WHERE trip_id = :tid",
        {"tid": str(trip["id"])},
    )
    now = _now_iso()
    if existing:
        c_amt = _round_2(client_amount_usd if client_amount_usd is not None else existing["client_amount_usd"])
        s_amt = _round_2(sub_amount_usd if sub_amount_usd is not None else existing["subcontractor_amount_usd"])
        margin = _round_2(c_amt - s_amt)
        fx_cur = str(existing.get("currency") or "USD")
        fx_reg = str(existing.get("fx_regime") or "STANDARD")
        fx_rate = float(existing.get("fx_rate_to_usd") or 1.0)
        if currency and existing.get("amount_usd_equivalent") is None:
            snap = dc_svc.resolve_fx_snapshot(
                master_db, tenant_db, currency=currency, fx_regime=fx_regime, amount_usd=c_amt or s_amt
            )
            fx_cur, fx_reg, fx_rate = snap["currency"], snap["fx_regime"], snap["fx_rate_to_usd"]
        amt_eq = existing.get("amount_usd_equivalent")
        if amt_eq is None:
            amt_eq = _round_2(c_amt if c_amt > 0 else s_amt)
        tenant_db.execute(
            """
            UPDATE settlement_ledger
            SET vendor_bank_account_id = :vba,
                subcontractor_bank_account_id = :sba,
                client_amount_usd = :camt,
                subcontractor_amount_usd = :samt,
                gross_margin_usd = :margin,
                currency = :cur,
                fx_regime = :reg,
                fx_rate_to_usd = :rate,
                amount_usd_equivalent = :usd_eq,
                client_invoice_green_light = :gl,
                subcontractor_payout_status = :sp,
                reference_no = :ref,
                notes = :notes,
                updated_at = :now
            WHERE id = :id
            """,
            {
                "vba": vendor_bank_id or existing.get("vendor_bank_account_id"),
                "sba": sub_bank_id or existing.get("subcontractor_bank_account_id"),
                "camt": c_amt,
                "samt": s_amt,
                "margin": margin,
                "cur": fx_cur,
                "reg": fx_reg,
                "rate": fx_rate,
                "usd_eq": amt_eq,
                "gl": green_light or existing["client_invoice_green_light"],
                "sp": sub_payout or existing["subcontractor_payout_status"],
                "ref": reference_no or existing.get("reference_no"),
                "notes": notes if notes is not None else existing.get("notes"),
                "now": now,
                "id": str(existing["id"]),
            },
        )
        return tenant_db.fetch_one("SELECT * FROM settlement_ledger WHERE id = :id", {"id": str(existing["id"])}) or {}

    c_amt = _round_2(client_amount_usd or 0)
    s_amt = _round_2(sub_amount_usd or 0)
    margin = _round_2(c_amt - s_amt)
    snap = dc_svc.resolve_fx_snapshot(
        master_db,
        tenant_db,
        currency=currency or "USD",
        fx_regime=fx_regime,
        amount_usd=c_amt if c_amt > 0 else s_amt,
    )
    sl_id = str(uuid.uuid4())
    tenant_db.execute(
        """
        INSERT INTO settlement_ledger (
            id, tenant_id, trip_id, client_id, subcontractor_id,
            vendor_bank_account_id, subcontractor_bank_account_id,
            client_amount_usd, subcontractor_amount_usd, gross_margin_usd,
            currency, fx_regime, fx_rate_to_usd, amount_usd_equivalent,
            client_invoice_green_light, subcontractor_payout_status,
            reference_no, notes, updated_at
        )
        VALUES (
            :id, :tenant_id, :trip_id, :client_id, :subcontractor_id,
            :vba, :sba, :camt, :samt, :margin,
            :cur, :reg, :rate, :usd_eq,
            :gl, :sp, :ref, :notes, :now
        )
        """,
        {
            "id": sl_id,
            "tenant_id": str(tenant_id),
            "trip_id": str(trip["id"]),
            "client_id": str(trip["client_id"]),
            "subcontractor_id": str(trip["subcontractor_id"]),
            "vba": vendor_bank_id,
            "sba": sub_bank_id,
            "camt": c_amt,
            "samt": s_amt,
            "margin": margin,
            "cur": snap["currency"],
            "reg": snap["fx_regime"],
            "rate": snap["fx_rate_to_usd"],
            "usd_eq": snap["amount_usd_equivalent"],
            "gl": green_light or str(trip.get("client_invoice_green_light") or "locked"),
            "sp": sub_payout or str(trip.get("subcontractor_payout_status") or "pending_proof"),
            "ref": reference_no,
            "notes": notes,
            "now": now,
        },
    )
    return tenant_db.fetch_one("SELECT * FROM settlement_ledger WHERE id = :id", {"id": sl_id}) or {}


def verify_subcontractor_payout(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="settlement.verify_sub_payout",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason="Only vendor_admin can verify subcontractor payout eligibility.",
        )
    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Dispatch trip not found.")
    if trip["status"] not in ("delivered_pending_beneficiary", "confirmed") or not trip.get("top_hatch_seal_id"):
        raise ServiceError(
            409,
            "Subcontractor Payout Gate blocked: verified delivery proof (F-05/F-06) is required.",
        )
    sub_bank = tenant_db.fetch_one(
        """
        SELECT id FROM bank_accounts
        WHERE tenant_id = :tid AND owner_type = 'subcontractor' AND owner_id = :sid AND is_active = TRUE
        ORDER BY is_primary DESC, created_at DESC LIMIT 1
        """,
        {"tid": str(tenant_id), "sid": str(trip["subcontractor_id"])},
    )
    if not sub_bank:
        raise ServiceError(
            409,
            "Subcontractor Payout Gate blocked: active subcontractor bank account is required.",
        )

    tenant_db.execute(
        "UPDATE dispatch_trips SET subcontractor_payout_status = 'verified' WHERE id = :id",
        {"id": trip_id},
    )
    entry = _upsert_settlement_for_trip(
        tenant_db,
        tenant_id=tenant_id,
        trip=trip,
        sub_amount_usd=payload.get("subcontractor_amount_usd"),
        sub_bank_id=str(sub_bank["id"]),
        sub_payout="verified",
        notes=payload.get("notes"),
    )
    tenant_db.commit()
    return entry


def grant_client_invoice_green_light(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Resource not found.")
    role = _actor_role(actor)
    if role == "client_portal":
        if not has_party_scope_access(actor, resource_client_id=str(trip["client_id"])):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="settlement.green_light",
                resource_type="dispatch_trip",
                resource_id=trip_id,
                reason="Client cannot green-light another client's trip.",
                status_code=404,
            )
    elif role != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="settlement.green_light",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason=f"Role '{role}' cannot grant client invoice green light.",
        )

    waiver_reason = str(payload.get("waiver_reason") or "").strip()
    ben_confirmed = trip.get("beneficiary_status") == "confirmed"
    if not ben_confirmed and not (role == "vendor_admin" and waiver_reason):
        raise ServiceError(
            409,
            "Client Green-Light Gate blocked: beneficiary confirmation (or documented waiver) is required.",
        )

    tenant_db.execute(
        "UPDATE dispatch_trips SET client_invoice_green_light = 'green_lit' WHERE id = :id",
        {"id": trip_id},
    )
    entry = _upsert_settlement_for_trip(
        tenant_db,
        tenant_id=tenant_id,
        trip=trip,
        client_amount_usd=payload.get("client_amount_usd"),
        green_light="green_lit",
        notes=waiver_reason or payload.get("notes"),
    )
    tenant_db.commit()
    return project_settlement_for_role(entry, role)


def settle_trip_ar_ap(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trip_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="settlement.execute",
            resource_type="dispatch_trip",
            resource_id=trip_id,
            reason="Only vendor_admin can execute AR/AP settlements.",
        )
    action = str(payload.get("action", "")).strip().lower()
    if action not in VALID_SETTLEMENT_ACTIONS:
        raise ServiceError(400, f"Invalid settlement action '{action}'.")

    trip = _fetch_trip_enriched(tenant_db, trip_id)
    if not trip:
        raise ServiceError(404, "Dispatch trip not found.")

    ref = str(payload.get("reference_no") or "").strip() or None
    gl_journal: Optional[dict[str, Any]] = None
    if action == "mark_client_invoiced":
        if trip.get("client_invoice_green_light") != "green_lit":
            raise ServiceError(
                409,
                "Client Invoice Gate blocked: trip must be 'green_lit' before invoicing.",
            )
        # Enforce POD & FRC compliance + Client-Approved Water Source before invoicing
        if str(trip.get("beneficiary_status") or "").lower() != "confirmed":
            raise ServiceError(
                409,
                "POD Verification Gate blocked: Beneficiary receipt must be 'confirmed' before invoicing.",
            )
        if trip.get("source_id"):
            src_row = tenant_db.fetch_one(
                "SELECT approval_status FROM water_sources WHERE id = :sid",
                {"sid": str(trip["source_id"])},
            )
            if src_row and str(src_row.get("approval_status") or "").lower() != "approved":
                raise ServiceError(
                    409,
                    "Water Source Approval Gate blocked: water source is not client-approved.",
                )
        frc_val = trip.get("delivery_frc_mg_l")
        if frc_val is not None and (float(frc_val) < 0.2 or float(frc_val) > 0.5):
            raise ServiceError(
                409,
                f"FRC Verification Gate blocked: delivery FRC ({frc_val} mg/L) is outside 0.2–0.5 mg/L.",
            )
        tenant_db.execute(
            "UPDATE dispatch_trips SET client_invoice_green_light = 'invoiced' WHERE id = :id",
            {"id": trip_id},
        )
        entry = _upsert_settlement_for_trip(
            tenant_db,
            tenant_id=tenant_id,
            trip=trip,
            client_amount_usd=payload.get("client_amount_usd"),
            green_light="invoiced",
            reference_no=ref,
        )
        amt_d = Decimal(str(entry.get("client_amount_usd") or 0)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        if amt_d > Decimal("0.00"):
            try:
                import accounting_engine as acct_svc

                gl_journal = acct_svc.post_journal_entry(
                    tenant_db,
                    actor=actor,
                    entry_date=date.today().isoformat(),
                    description=f"Trip AR Invoice {trip.get('waybill_no') or trip_id}",
                    entry_type="ar_invoice",
                    reference_type="trip_ar_invoice",
                    reference_id=str(trip_id),
                    reference_no=str(trip.get("waybill_no") or trip_id),
                    lines=[
                        {"account_code": "1200", "description": f"AR {trip.get('waybill_no') or trip_id}", "party_type": "client", "party_id": str(trip.get("client_id") or ""), "debit_usd": amt_d, "credit_usd": Decimal("0.00"), "doc_ref_type": "F-09", "doc_ref_no": str(trip.get("waybill_no") or trip_id)},
                        {"account_code": "4100", "description": f"Water Trucking Revenue {trip.get('waybill_no') or trip_id}", "party_type": "client", "party_id": str(trip.get("client_id") or ""), "debit_usd": Decimal("0.00"), "credit_usd": amt_d},
                    ],
                )
            except Exception:
                gl_journal = None
    elif action == "mark_client_paid":
        if trip.get("client_invoice_green_light") != "invoiced":
            raise ServiceError(409, "Client payment requires trip status 'invoiced'.")
        vba = tenant_db.fetch_one(
            "SELECT id FROM bank_accounts WHERE tenant_id = :tid AND owner_type = 'vendor' AND is_active = TRUE ORDER BY is_primary DESC LIMIT 1",
            {"tid": str(tenant_id)},
        )
        if not vba:
            raise ServiceError(409, "Active vendor bank account is required to record client AR payment.")
        tenant_db.execute(
            "UPDATE dispatch_trips SET client_invoice_green_light = 'paid' WHERE id = :id",
            {"id": trip_id},
        )
        entry = _upsert_settlement_for_trip(
            tenant_db,
            tenant_id=tenant_id,
            trip=trip,
            vendor_bank_id=str(vba["id"]),
            green_light="paid",
            reference_no=ref,
        )
        amt_d = Decimal(str(entry.get("client_amount_usd") or 0)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        if amt_d > Decimal("0.00"):
            try:
                import accounting_engine as acct_svc

                gl_journal = acct_svc.post_journal_entry(
                    tenant_db,
                    actor=actor,
                    entry_date=date.today().isoformat(),
                    description=f"Trip AR Settlement Receipt {ref or trip_id}",
                    entry_type="ar_payment",
                    reference_type="trip_ar_paid",
                    reference_id=str(trip_id),
                    reference_no=str(ref or trip_id),
                    lines=[
                        {"account_code": "1100", "description": f"Bank Receipt {ref or trip_id}", "party_type": "client", "party_id": str(trip.get("client_id") or ""), "debit_usd": amt_d, "credit_usd": Decimal("0.00")},
                        {"account_code": "1200", "description": f"AR Cleared {trip.get('waybill_no') or trip_id}", "party_type": "client", "party_id": str(trip.get("client_id") or ""), "debit_usd": Decimal("0.00"), "credit_usd": amt_d, "doc_ref_type": "PAY", "doc_ref_no": str(ref or trip_id)},
                    ],
                )
            except Exception:
                gl_journal = None
    else:  # mark_sub_paid
        if trip.get("subcontractor_payout_status") != "verified":
            raise ServiceError(409, "Subcontractor payout requires 'verified' status first.")
        sba = tenant_db.fetch_one(
            "SELECT id FROM bank_accounts WHERE tenant_id = :tid AND owner_type = 'subcontractor' AND owner_id = :sid AND is_active = TRUE ORDER BY is_primary DESC LIMIT 1",
            {"tid": str(tenant_id), "sid": str(trip["subcontractor_id"])},
        )
        if not sba:
            raise ServiceError(409, "Active subcontractor bank account is required for payout.")
        tenant_db.execute(
            "UPDATE dispatch_trips SET subcontractor_payout_status = 'paid' WHERE id = :id",
            {"id": trip_id},
        )
        entry = _upsert_settlement_for_trip(
            tenant_db,
            tenant_id=tenant_id,
            trip=trip,
            sub_bank_id=str(sba["id"]),
            sub_payout="paid",
            reference_no=ref,
        )
        amt_d = Decimal(str(entry.get("subcontractor_amount_usd") or 0)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        if amt_d > Decimal("0.00"):
            try:
                import accounting_engine as acct_svc

                gl_journal = acct_svc.post_journal_entry(
                    tenant_db,
                    actor=actor,
                    entry_date=date.today().isoformat(),
                    description=f"Trip AP Subcontractor Payout {ref or trip_id}",
                    entry_type="ap_payment",
                    reference_type="trip_ap_paid",
                    reference_id=str(trip_id),
                    reference_no=str(ref or trip_id),
                    lines=[
                        {"account_code": "5100", "description": f"Haulage Cost {trip.get('sub_job_ref') or trip_id}", "party_type": "subcontractor", "party_id": str(trip.get("subcontractor_id") or ""), "debit_usd": amt_d, "credit_usd": Decimal("0.00")},
                        {"account_code": "1100", "description": f"Bank Payout {ref or trip_id}", "party_type": "subcontractor", "party_id": str(trip.get("subcontractor_id") or ""), "debit_usd": Decimal("0.00"), "credit_usd": amt_d},
                    ],
                )
            except Exception:
                gl_journal = None

    tenant_db.commit()
    if gl_journal:
        entry = dict(entry)
        entry["gl_journal_id"] = gl_journal.get("id")
        entry["gl_journal_no"] = gl_journal.get("journal_no")
    return entry


def list_settlement_ledger(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        rows = tenant_db.fetch_all(
            "SELECT * FROM settlement_ledger WHERE tenant_id = :tid ORDER BY updated_at DESC",
            {"tid": str(tenant_id)},
        )
    elif role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        rows = tenant_db.fetch_all(
            "SELECT * FROM settlement_ledger WHERE tenant_id = :tid AND client_id = :cid ORDER BY updated_at DESC",
            {"tid": str(tenant_id), "cid": cid},
        ) if cid else []
    elif role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or "").strip()
        rows = tenant_db.fetch_all(
            "SELECT * FROM settlement_ledger WHERE tenant_id = :tid AND subcontractor_id = :sid ORDER BY updated_at DESC",
            {"tid": str(tenant_id), "sid": sid},
        ) if sid else []
    else:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="settlement.list",
            resource_type="settlement_ledger",
            reason=f"Role '{role}' cannot access settlement ledgers.",
        )
        return []
    return [project_settlement_for_role(r, role) for r in rows]


def list_capa_incidents(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    role = _actor_role(actor)
    if role == "vendor_admin":
        return tenant_db.fetch_all("SELECT * FROM capa_incidents ORDER BY created_at DESC")
    if role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        if not cid:
            return []
        rows = tenant_db.fetch_all(
            """
            SELECT ci.id, ci.trip_id, ci.incident_type, ci.severity, ci.sla_hours,
                   ci.root_cause, ci.corrective_action, ci.status, ci.due_at, ci.closed_at, ci.created_at
            FROM capa_incidents ci
            JOIN dispatch_trips dt ON dt.id = ci.trip_id
            WHERE dt.client_id = :cid
            ORDER BY ci.created_at DESC
            """,
            {"cid": cid},
        )
        return rows
    if role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or "").strip()
        if not sid:
            return []
        rows = tenant_db.fetch_all(
            """
            SELECT ci.id, ci.trip_id, ci.tanker_id, ci.incident_type, ci.severity, ci.sla_hours,
                   ci.root_cause, ci.corrective_action, ci.status, ci.due_at, ci.closed_at, ci.created_at
            FROM capa_incidents ci
            JOIN dispatch_trips dt ON dt.id = ci.trip_id
            WHERE dt.subcontractor_id = :sid
            ORDER BY ci.created_at DESC
            """,
            {"sid": sid},
        )
        return rows
    _deny(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="capa.list",
        resource_type="capa_incidents",
        reason=f"Role '{role}' cannot access CAPA incidents.",
    )
    return []


def update_capa_incident(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    capa_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="capa.update",
            resource_type="capa_incidents",
            resource_id=capa_id,
            reason="Only vendor_admin can update/close CAPA incidents.",
        )
    capa = tenant_db.fetch_one("SELECT * FROM capa_incidents WHERE id = :id", {"id": capa_id})
    if not capa:
        raise ServiceError(404, "CAPA incident not found.")
    new_status = str(payload.get("status", capa["status"])).strip().lower()
    if new_status not in VALID_CAPA_STATUSES:
        raise ServiceError(400, f"Invalid CAPA status '{new_status}'.")
    cur_status = str(capa.get("status") or "open").strip().lower()
    if cur_status == "closed" and new_status != "closed":
        raise ServiceError(409, "Closed CAPA incidents are immutable and cannot be reopened.")
    closed_at = _now_iso() if new_status == "closed" else capa.get("closed_at")
    tenant_db.execute(
        """
        UPDATE capa_incidents
        SET status = :status,
            root_cause = :root_cause,
            corrective_action = :corrective_action,
            closed_at = :closed_at
        WHERE id = :id
        """,
        {
            "status": new_status,
            "root_cause": payload.get("root_cause", capa.get("root_cause")),
            "corrective_action": payload.get("corrective_action", capa.get("corrective_action")),
            "closed_at": closed_at,
            "id": capa_id,
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM capa_incidents WHERE id = :id", {"id": capa_id}) or {}


# ---------------------------------------------------------------------------
# Phase 7: Vendor-Issued Hidden / Isolated Portal Invite Links
# ---------------------------------------------------------------------------

def ensure_auth_and_invite_schema_upgrades(tenant_db: DBAdapter) -> None:
    """Idempotently add MFA, self-registration, party-admin, governance, session_version, and portal invite columns on existing live DBs."""
    if tenant_db.is_sqlalchemy:
        pg_statements = [
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(64)",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_party_admin BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret TEXT",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enrolled_at TIMESTAMPTZ",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS require_mfa BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set_at TIMESTAMPTZ",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by_link_id UUID",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'active'",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INT NOT NULL DEFAULT 1",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
            "ALTER TABLE portal_invite_links ADD COLUMN IF NOT EXISTS email_domain VARCHAR(120)",
            "ALTER TABLE portal_invite_links ADD COLUMN IF NOT EXISTS require_mfa BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE portal_invite_links ADD COLUMN IF NOT EXISTS resend_count INT NOT NULL DEFAULT 0",
            "ALTER TABLE portal_invite_links ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMPTZ",
            "ALTER TABLE portal_invite_links DROP CONSTRAINT IF EXISTS portal_invite_links_portal_role_check",
            "ALTER TABLE portal_invite_links ADD CONSTRAINT portal_invite_links_portal_role_check CHECK (portal_role IN ('vendor_admin', 'client_portal', 'subcontractor_portal', 'water_source_portal', 'beneficiary_portal'))",
            "ALTER TABLE clients ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
            "ALTER TABLE clients ADD COLUMN IF NOT EXISTS governorate VARCHAR(128)",
            "ALTER TABLE clients ADD COLUMN IF NOT EXISTS hub_fo VARCHAR(128)",
            "ALTER TABLE clients ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(64)",
            "ALTER TABLE clients ADD COLUMN IF NOT EXISTS contact_email VARCHAR(255)",
            "ALTER TABLE clients ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
            "ALTER TABLE clients DROP CONSTRAINT IF EXISTS clients_status_check",
            "ALTER TABLE clients ADD CONSTRAINT clients_status_check CHECK (status IN ('active', 'inactive', 'archived', 'suspended'))",
            "ALTER TABLE subcontractors ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
            "ALTER TABLE subcontractors ADD COLUMN IF NOT EXISTS governorate VARCHAR(128)",
            "ALTER TABLE subcontractors ADD COLUMN IF NOT EXISTS truck_count INT NOT NULL DEFAULT 0",
            "ALTER TABLE subcontractors ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
            "ALTER TABLE water_sources ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
            "ALTER TABLE water_sources ADD COLUMN IF NOT EXISTS location_notes VARCHAR(255)",
            "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
            "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS focal_point_phone VARCHAR(64)",
            "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS focal_point_email VARCHAR(255)",
            "ALTER TABLE beneficiaries_hf ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
            "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS auto_approve_self_registration BOOLEAN NOT NULL DEFAULT FALSE",
        ]
        for stmt in pg_statements:
            try:
                tenant_db.execute(stmt)
                tenant_db.commit()
            except Exception:
                try:
                    tenant_db.rollback()
                except Exception:
                    pass
        return

    sqlite_statements = [
        "ALTER TABLE users ADD COLUMN phone VARCHAR(64)",
        "ALTER TABLE users ADD COLUMN is_party_admin BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
        "ALTER TABLE users ADD COLUMN mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN mfa_secret TEXT",
        "ALTER TABLE users ADD COLUMN mfa_enrolled_at TIMESTAMPTZ",
        "ALTER TABLE users ADD COLUMN require_mfa BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE users ADD COLUMN password_set_at TIMESTAMPTZ",
        "ALTER TABLE users ADD COLUMN invited_by_link_id UUID",
        "ALTER TABLE users ADD COLUMN status VARCHAR(24) NOT NULL DEFAULT 'active'",
        "ALTER TABLE users ADD COLUMN session_version INT NOT NULL DEFAULT 1",
        "ALTER TABLE users ADD COLUMN last_login_at TIMESTAMPTZ",
        "ALTER TABLE users ADD COLUMN updated_at TIMESTAMPTZ",
        "ALTER TABLE portal_invite_links ADD COLUMN email_domain VARCHAR(120)",
        "ALTER TABLE portal_invite_links ADD COLUMN require_mfa BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE portal_invite_links ADD COLUMN resend_count INT NOT NULL DEFAULT 0",
        "ALTER TABLE portal_invite_links ADD COLUMN last_sent_at TIMESTAMPTZ",
        "ALTER TABLE clients ADD COLUMN onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
        "ALTER TABLE clients ADD COLUMN governorate VARCHAR(128)",
        "ALTER TABLE clients ADD COLUMN hub_fo VARCHAR(128)",
        "ALTER TABLE clients ADD COLUMN contact_phone VARCHAR(64)",
        "ALTER TABLE clients ADD COLUMN contact_email VARCHAR(255)",
        "ALTER TABLE clients ADD COLUMN updated_at TIMESTAMPTZ",
        "ALTER TABLE subcontractors ADD COLUMN onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
        "ALTER TABLE subcontractors ADD COLUMN governorate VARCHAR(128)",
        "ALTER TABLE subcontractors ADD COLUMN truck_count INT NOT NULL DEFAULT 0",
        "ALTER TABLE subcontractors ADD COLUMN updated_at TIMESTAMPTZ",
        "ALTER TABLE water_sources ADD COLUMN onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
        "ALTER TABLE water_sources ADD COLUMN location_notes VARCHAR(255)",
        "ALTER TABLE health_facilities ADD COLUMN onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
        "ALTER TABLE health_facilities ADD COLUMN focal_point_phone VARCHAR(64)",
        "ALTER TABLE health_facilities ADD COLUMN focal_point_email VARCHAR(255)",
        "ALTER TABLE beneficiaries_hf ADD COLUMN onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'",
        "ALTER TABLE tenant_erp_settings ADD COLUMN auto_approve_self_registration BOOLEAN NOT NULL DEFAULT FALSE",
    ]
    for stmt in sqlite_statements:
        try:
            tenant_db.execute(stmt)
            tenant_db.commit()
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass


def _ensure_invite_and_user_auth_columns(tenant_db: DBAdapter) -> None:
    """Backward-compatible wrapper for idempotent MFA/invite column upgrades."""
    ensure_auth_and_invite_schema_upgrades(tenant_db)


def _normalize_email_domain(raw: Optional[str]) -> Optional[str]:
    cleaned = str(raw or "").strip().lower().lstrip("@")
    if not cleaned:
        return None
    if not re.match(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$", cleaned):
        raise ServiceError(400, f"Invalid email domain binding '{cleaned}'.")
    return cleaned[:120]


def _validate_strong_password(password: str) -> None:
    pw = str(password or "")
    if len(pw) < 12:
        raise ServiceError(400, "Password must be at least 12 characters long.")
    if not re.search(r"[A-Z]", pw):
        raise ServiceError(400, "Password must include at least one uppercase letter.")
    if not re.search(r"[a-z]", pw):
        raise ServiceError(400, "Password must include at least one lowercase letter.")
    if not re.search(r"[0-9]", pw):
        raise ServiceError(400, "Password must include at least one digit.")
    if not re.search(r"[^A-Za-z0-9]", pw):
        raise ServiceError(400, "Password must include at least one special character.")


def _extract_party_scope(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "client_id": row.get("client_id"),
        "subcontractor_id": row.get("subcontractor_id"),
        "source_id": row.get("source_id"),
        "beneficiary_id": row.get("beneficiary_id"),
    }


def _project_invite_safe(row: Mapping[str, Any]) -> dict[str, Any]:
    """Never expose raw token hashes or internal DB credentials in invite projections."""
    out = dict(row)
    out.pop("token_hash", None)
    out["single_use"] = _as_bool(out.get("single_use"))
    out["require_mfa"] = _as_bool(out.get("require_mfa"))
    out["resend_count"] = int(out.get("resend_count") or 0)
    out["party_scope"] = _extract_party_scope(out)
    return out


def create_portal_invite_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    tenant_slug: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    from auth import (
        INVITE_PORTAL_ROLES,
        build_portal_host,
        create_portal_invite_token,
        hash_invite_token,
    )

    _ensure_invite_and_user_auth_columns(tenant_db)
    actor_role = _actor_role(actor)
    portal_role = normalize_role(str(payload.get("portal_role") or payload.get("role") or ""))
    allowed_invite_targets = set(INVITE_PORTAL_ROLES) | ({"vendor_admin"} if actor_role == "vendor_admin" else set())
    if portal_role not in allowed_invite_targets:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            reason=f"Unsupported invite portal_role '{portal_role}'.",
            status_code=400,
            public_message="Invites may only target authorized portals.",
        )

    party_scope = payload.get("party_scope") if isinstance(payload.get("party_scope"), Mapping) else {}
    client_id = str(payload.get("client_id") or party_scope.get("client_id") or "").strip() or None
    subcontractor_id = (
        str(payload.get("subcontractor_id") or party_scope.get("subcontractor_id") or "").strip() or None
    )
    source_id = str(payload.get("source_id") or party_scope.get("source_id") or "").strip() or None
    beneficiary_raw = (
        payload.get("beneficiary_id")
        if payload.get("beneficiary_id") not in (None, "")
        else party_scope.get("beneficiary_id")
    )
    beneficiary_id = int(beneficiary_raw) if beneficiary_raw not in (None, "") else None

    if actor_role == "vendor_admin":
        pass
    elif actor_role == "client_portal":
        actor_client = str(actor.get("client_id") or "").strip()
        is_pa = _as_bool(actor.get("is_party_admin", False))
        allowed_client_targets = {"beneficiary_portal", "client_portal"} if is_pa else {"beneficiary_portal"}
        if portal_role not in allowed_client_targets or not actor_client or client_id != actor_client:
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                reason="client_portal may only issue invites scoped to its own client_id.",
            )
    elif _as_bool(actor.get("is_party_admin", False)):
        if actor_role == "subcontractor_portal" and portal_role == "subcontractor_portal":
            actor_sub = str(actor.get("subcontractor_id") or "").strip()
            if not actor_sub or subcontractor_id != actor_sub:
                _deny(
                    tenant_db,
                    tenant_id=tenant_id,
                    actor=actor,
                    action="invite.rejected",
                    resource_type="portal_invite_links",
                    reason="Party admin may only invite users to their own subcontractor scope.",
                )
        elif actor_role == "water_source_portal" and portal_role == "water_source_portal":
            actor_src = str(actor.get("source_id") or "").strip()
            if not actor_src or source_id != actor_src:
                _deny(
                    tenant_db,
                    tenant_id=tenant_id,
                    actor=actor,
                    action="invite.rejected",
                    resource_type="portal_invite_links",
                    reason="Party admin may only invite users to their own water source scope.",
                )
        elif actor_role == "beneficiary_portal" and portal_role == "beneficiary_portal":
            actor_ben = actor.get("beneficiary_id")
            if actor_ben is None or beneficiary_id is None or int(beneficiary_id) != int(actor_ben):
                _deny(
                    tenant_db,
                    tenant_id=tenant_id,
                    actor=actor,
                    action="invite.rejected",
                    resource_type="portal_invite_links",
                    reason="Party admin may only invite users to their own beneficiary facility scope.",
                )
            if not client_id and actor.get("client_id"):
                client_id = str(actor.get("client_id"))
        else:
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                reason=f"Party admin for '{actor_role}' cannot issue invites for '{portal_role}'.",
            )
    else:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            reason=f"Role '{actor_role}' cannot issue portal invites.",
        )

    # Validate required scope identifiers per target portal
    if portal_role == "client_portal" and not client_id:
        raise ServiceError(400, "client_id is required for client_portal invites.")
    if portal_role == "subcontractor_portal" and not subcontractor_id:
        raise ServiceError(400, "subcontractor_id is required for subcontractor_portal invites.")
    if portal_role == "water_source_portal" and not source_id:
        raise ServiceError(400, "source_id is required for water_source_portal invites.")
    if portal_role == "beneficiary_portal" and beneficiary_id is None:
        raise ServiceError(400, "beneficiary_id is required for beneficiary_portal invites.")
    if portal_role == "beneficiary_portal" and not client_id and actor_role in ("vendor_admin", "client_portal"):
        fac = tenant_db.fetch_one("SELECT client_id FROM health_facilities WHERE id = :id", {"id": int(beneficiary_id)})
        if fac and fac.get("client_id"):
            client_id = str(fac["client_id"])
        elif actor_role == "client_portal":
            raise ServiceError(400, "client_id and beneficiary_id are required for beneficiary_portal invites.")

    invite_email = str(payload.get("invite_email") or "").strip().lower()[:255] or None
    if invite_email and "@" not in invite_email:
        raise ServiceError(400, "invite_email must be a valid email address.")
    email_domain = _normalize_email_domain(payload.get("email_domain"))
    if invite_email and email_domain and not invite_email.endswith(f"@{email_domain}"):
        raise ServiceError(400, f"invite_email '{invite_email}' does not match email_domain '{email_domain}'.")

    require_mfa = bool(payload.get("require_mfa", False))
    ttl_hours = int(payload.get("ttl_hours") or 72)
    ttl_hours = max(1, min(ttl_hours, 24 * 30))
    single_use = bool(payload.get("single_use", True))
    max_uses = 1 if single_use else max(1, min(int(payload.get("max_uses") or 5), 50))
    expires_dt = datetime.now(timezone.utc) + timedelta(hours=ttl_hours)
    expires_iso = expires_dt.isoformat()
    target_host = build_portal_host(tenant_slug, portal_role)

    invite_id = str(uuid.uuid4())
    raw_token = create_portal_invite_token(
        invite_id=invite_id,
        tenant_id=tenant_id,
        tenant_slug=tenant_slug,
        portal_role=portal_role,
        target_host=target_host,
        expires_at_epoch=int(expires_dt.timestamp()),
        client_id=client_id,
        subcontractor_id=subcontractor_id,
        source_id=source_id,
        beneficiary_id=beneficiary_id,
        invite_email=invite_email,
        email_domain=email_domain,
        require_mfa=require_mfa,
    )
    token_hash = hash_invite_token(raw_token)
    label = str(payload.get("label") or "").strip()[:200] or None
    now_iso = _now_iso()

    tenant_db.execute(
        """
        INSERT INTO portal_invite_links (
            id, tenant_id, portal_role, token_hash, label, target_host,
            invite_email, email_domain, require_mfa, resend_count, last_sent_at,
            client_id, subcontractor_id, source_id, beneficiary_id,
            single_use, max_uses, use_count, status, expires_at,
            created_by_user_id, created_by_role, created_at
        )
        VALUES (
            :id, :tenant_id, :portal_role, :token_hash, :label, :target_host,
            :invite_email, :email_domain, :require_mfa, 0, :last_sent_at,
            :client_id, :subcontractor_id, :source_id, :beneficiary_id,
            :single_use, :max_uses, 0, 'active', :expires_at,
            :created_by_user_id, :created_by_role, :created_at
        )
        """,
        {
            "id": invite_id,
            "tenant_id": str(tenant_id),
            "portal_role": portal_role,
            "token_hash": token_hash,
            "label": label,
            "target_host": target_host,
            "invite_email": invite_email,
            "email_domain": email_domain,
            "require_mfa": bool(require_mfa),
            "last_sent_at": now_iso,
            "client_id": client_id,
            "subcontractor_id": subcontractor_id,
            "source_id": source_id,
            "beneficiary_id": beneficiary_id,
            "single_use": bool(single_use),
            "max_uses": max_uses,
            "expires_at": expires_iso,
            "created_by_user_id": _safe_uuid_for_pg(actor.get("sub")) if tenant_db.is_sqlalchemy else (str(actor["sub"]) if actor.get("sub") else None),
            "created_by_role": actor_role,
            "created_at": now_iso,
        },
    )
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="invite.created",
        resource_type="portal_invite_links",
        resource_id=invite_id,
        target_role=portal_role,
        outcome="allowed",
        reason=f"Issued hidden invite link for {portal_role} on {target_host}",
        metadata={
            "target_host": target_host,
            "single_use": single_use,
            "expires_at": expires_iso,
            "email_domain": email_domain,
            "require_mfa": require_mfa,
        },
    )

    from auth import ROOT_DOMAIN

    row = tenant_db.fetch_one("SELECT * FROM portal_invite_links WHERE id = :id", {"id": invite_id}) or {}
    projected = _project_invite_safe(row)
    # Return raw token & URL ONCE at issuance time only
    projected["invite_token"] = raw_token
    projected["invite_path"] = f"/invite/{portal_role}/{raw_token}"
    projected["invite_url"] = f"https://{target_host}/invite/{portal_role}/{raw_token}"
    projected["query_invite_url"] = f"https://{tenant_slug}.{ROOT_DOMAIN}/?invite={raw_token}"
    projected["party_label"] = _resolve_scope_label(tenant_db, row)
    return projected


def list_portal_invite_links(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> list[dict[str, Any]]:
    actor_role = _actor_role(actor)
    if actor_role == "vendor_admin":
        rows = tenant_db.fetch_all(
            "SELECT * FROM portal_invite_links WHERE tenant_id = :tid ORDER BY created_at DESC",
            {"tid": str(tenant_id)},
        )
    elif actor_role == "client_portal":
        actor_client = str(actor.get("client_id") or "").strip()
        if not actor_client:
            return []
        if _as_bool(actor.get("is_party_admin", False)):
            rows = tenant_db.fetch_all(
                """
                SELECT * FROM portal_invite_links
                WHERE tenant_id = :tid
                  AND portal_role IN ('client_portal', 'beneficiary_portal')
                  AND client_id = :cid
                ORDER BY created_at DESC
                """,
                {"tid": str(tenant_id), "cid": actor_client},
            )
        else:
            rows = tenant_db.fetch_all(
                """
                SELECT * FROM portal_invite_links
                WHERE tenant_id = :tid
                  AND portal_role = 'beneficiary_portal'
                  AND client_id = :cid
                ORDER BY created_at DESC
                """,
                {"tid": str(tenant_id), "cid": actor_client},
            )
    elif _as_bool(actor.get("is_party_admin", False)):
        if actor_role == "subcontractor_portal":
            sid = str(actor.get("subcontractor_id") or "").strip()
            rows = tenant_db.fetch_all(
                "SELECT * FROM portal_invite_links WHERE tenant_id = :tid AND portal_role = 'subcontractor_portal' AND subcontractor_id = :sid ORDER BY created_at DESC",
                {"tid": str(tenant_id), "sid": sid},
            ) if sid else []
        elif actor_role == "water_source_portal":
            src = str(actor.get("source_id") or "").strip()
            rows = tenant_db.fetch_all(
                "SELECT * FROM portal_invite_links WHERE tenant_id = :tid AND portal_role = 'water_source_portal' AND source_id = :src ORDER BY created_at DESC",
                {"tid": str(tenant_id), "src": src},
            ) if src else []
        elif actor_role == "beneficiary_portal":
            bid = actor.get("beneficiary_id")
            rows = tenant_db.fetch_all(
                "SELECT * FROM portal_invite_links WHERE tenant_id = :tid AND portal_role = 'beneficiary_portal' AND beneficiary_id = :bid ORDER BY created_at DESC",
                {"tid": str(tenant_id), "bid": int(bid)},
            ) if bid is not None else []
        else:
            rows = []
    else:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="invite.list",
            resource_type="portal_invite_links",
            reason=f"Role '{actor_role}' is not permitted to view portal invite links.",
        )
    out = []
    for r in rows:
        item = _project_invite_safe(r)
        item["party_label"] = _resolve_scope_label(tenant_db, r)
        out.append(item)
    return out


def revoke_portal_invite_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    invite_id: str,
) -> dict[str, Any]:
    actor_role = _actor_role(actor)
    row = tenant_db.fetch_one(
        "SELECT * FROM portal_invite_links WHERE id = :id AND tenant_id = :tid",
        {"id": invite_id, "tid": str(tenant_id)},
    )
    if not row:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=invite_id,
            reason="Invite not found or belongs to another tenant.",
            status_code=404,
        )
    if actor_role == "client_portal":
        actor_client = str(actor.get("client_id") or "").strip()
        allowed_roles = {"client_portal", "beneficiary_portal"} if _as_bool(actor.get("is_party_admin", False)) else {"beneficiary_portal"}
        if row.get("portal_role") not in allowed_roles or str(row.get("client_id") or "") != actor_client:
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                resource_id=invite_id,
                reason="client_portal may only revoke invites scoped to its own client_id.",
            )
    elif actor_role != "vendor_admin":
        if not (
            _as_bool(actor.get("is_party_admin", False))
            and (
                (actor_role == "subcontractor_portal" and row.get("portal_role") == "subcontractor_portal" and str(row.get("subcontractor_id") or "") == str(actor.get("subcontractor_id") or ""))
                or (actor_role == "water_source_portal" and row.get("portal_role") == "water_source_portal" and str(row.get("source_id") or "") == str(actor.get("source_id") or ""))
                or (actor_role == "beneficiary_portal" and row.get("portal_role") == "beneficiary_portal" and str(row.get("beneficiary_id") or "") == str(actor.get("beneficiary_id") or ""))
            )
        ):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                resource_id=invite_id,
                reason=f"Role '{actor_role}' cannot revoke portal invites.",
            )

    tenant_db.execute(
        """
        UPDATE portal_invite_links
        SET status = 'revoked', revoked_at = :now, revoked_by_user_id = :uid
        WHERE id = :id AND tenant_id = :tid
        """,
        {
            "now": _now_iso(),
            "uid": str(actor["sub"]) if actor.get("sub") else None,
            "id": invite_id,
            "tid": str(tenant_id),
        },
    )
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="invite.revoked",
        resource_type="portal_invite_links",
        resource_id=invite_id,
        target_role=str(row.get("portal_role")),
        outcome="allowed",
        reason="Portal invite link revoked.",
    )
    updated = tenant_db.fetch_one("SELECT * FROM portal_invite_links WHERE id = :id", {"id": invite_id}) or {}
    return _project_invite_safe(updated)


def redeem_portal_invite_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    tenant_slug: str,
    incoming_host: str,
    portal_role: str,
    raw_token: str,
) -> dict[str, Any]:
    from auth import (
        classify_host,
        create_host_bound_token,
        decode_portal_invite_token,
        hash_invite_token,
        infer_portal_role_from_host,
        normalize_host,
    )

    anon_actor = {"sub": None, "role": "anonymous", "canonical_role": "anonymous"}
    requested_role = normalize_role(portal_role)
    clean_host = normalize_host(incoming_host)

    host_policy = classify_host(clean_host)
    if host_policy == "rejected":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            reason=f"Unapproved host '{clean_host}' blocked during invite redemption.",
            status_code=403,
        )

    try:
        claims = decode_portal_invite_token(raw_token)
    except ServiceError as exc:
        log_access_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            target_role=requested_role or None,
            outcome="denied",
            reason=exc.detail,
        )
        raise

    if str(claims.get("tenant_id")) != str(tenant_id):
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(claims.get("jti")),
            reason="Cross-tenant invite token replay blocked.",
            status_code=403,
        )

    claim_role = normalize_role(str(claims.get("portal_role") or ""))
    if not requested_role:
        requested_role = claim_role
    if claim_role != requested_role:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(claims.get("jti")),
            reason=f"Invite portal mismatch: expected '{claims.get('portal_role')}', got '{requested_role}'.",
            status_code=403,
        )

    host_role = infer_portal_role_from_host(clean_host)
    if host_role is not None and host_role != requested_role:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(claims.get("jti")),
            reason=f"Host '{clean_host}' is restricted to '{host_role}', rejecting '{requested_role}' invite.",
            status_code=403,
        )

    token_hash = hash_invite_token(raw_token)
    row = tenant_db.fetch_one(
        "SELECT * FROM portal_invite_links WHERE token_hash = :th AND tenant_id = :tid",
        {"th": token_hash, "tid": str(tenant_id)},
    )
    if not row:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            reason="Invite token record not found for tenant.",
            status_code=404,
        )

    if str(row.get("status")) == "revoked":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason="Portal invite link has been revoked.",
            status_code=403,
        )

    exp_str = str(row.get("expires_at") or "")
    try:
        exp_dt = datetime.fromisoformat(exp_str.replace("Z", "+00:00"))
        if exp_dt.tzinfo is None:
            exp_dt = exp_dt.replace(tzinfo=timezone.utc)
        if exp_dt < datetime.now(timezone.utc):
            tenant_db.execute(
                "UPDATE portal_invite_links SET status = 'expired' WHERE id = :id",
                {"id": str(row["id"])},
            )
            tenant_db.commit()
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=anon_actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                resource_id=str(row["id"]),
                reason="Portal invite link has expired.",
                status_code=401,
            )
    except ValueError:
        pass

    use_count = int(row.get("use_count") or 0)
    max_uses = int(row.get("max_uses") or 1)
    single_use = _as_bool(row.get("single_use"))
    if (single_use and use_count >= 1) or use_count >= max_uses or str(row.get("status")) == "redeemed":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason="Portal invite link has already been redeemed.",
            status_code=403,
        )

    new_count = use_count + 1
    new_status = "redeemed" if (single_use or new_count >= max_uses) else "active"
    now_iso = _now_iso()
    res_upd = tenant_db.execute(
        """
        UPDATE portal_invite_links
        SET use_count = :use_count, status = :status, redeemed_at = :redeemed_at
        WHERE id = :id AND tenant_id = :tid AND status = 'active' AND use_count = :prev_count
        """,
        {
            "use_count": new_count,
            "status": new_status,
            "redeemed_at": now_iso,
            "id": str(row["id"]),
            "tid": str(tenant_id),
            "prev_count": use_count,
        },
    )
    if getattr(res_upd, "rowcount", 1) == 0:
        tenant_db.rollback()
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason="Portal invite link was already redeemed concurrently.",
            status_code=409,
        )
    tenant_db.commit()

    session_email = str(row.get("invite_email") or f"invite+{str(row['id'])[:8]}@{row['target_host']}")
    access_token = create_host_bound_token(
        user_id=f"invite:{row['id']}",
        email=session_email,
        full_name=str(row.get("label") or f"Invited {requested_role}"),
        role=requested_role,
        tenant_id=str(tenant_id),
        tenant_slug=tenant_slug,
        host=clean_host,
        client_id=str(row["client_id"]) if row.get("client_id") else None,
        subcontractor_id=str(row["subcontractor_id"]) if row.get("subcontractor_id") else None,
        source_id=str(row["source_id"]) if row.get("source_id") else None,
        beneficiary_id=str(row["beneficiary_id"]) if row.get("beneficiary_id") is not None else None,
    )

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor={"sub": f"invite:{row['id']}", "role": requested_role, "canonical_role": requested_role},
        action="invite.redeemed",
        resource_type="portal_invite_links",
        resource_id=str(row["id"]),
        target_role=requested_role,
        outcome="allowed",
        reason=f"Redeemed invite on {clean_host} (use {new_count}/{max_uses}).",
        metadata={"host": clean_host, "use_count": new_count},
    )

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "portal_role": requested_role,
        "target_host": str(row["target_host"]),
        "bound_host": clean_host,
        "scope": _extract_party_scope(row),
        "invite_id": str(row["id"]),
    }


def resend_portal_invite_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    tenant_slug: str,
    actor: Mapping[str, Any],
    invite_id: str,
    ttl_hours: Optional[int] = None,
) -> dict[str, Any]:
    from auth import create_portal_invite_token, hash_invite_token

    _ensure_invite_and_user_auth_columns(tenant_db)
    actor_role = _actor_role(actor)
    row = tenant_db.fetch_one(
        "SELECT * FROM portal_invite_links WHERE id = :id AND tenant_id = :tid",
        {"id": invite_id, "tid": str(tenant_id)},
    )
    if not row:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=invite_id,
            reason="Invite not found or belongs to another tenant.",
            status_code=404,
        )
    if actor_role == "client_portal":
        actor_client = str(actor.get("client_id") or "").strip()
        allowed_roles = {"client_portal", "beneficiary_portal"} if _as_bool(actor.get("is_party_admin", False)) else {"beneficiary_portal"}
        if row.get("portal_role") not in allowed_roles or str(row.get("client_id") or "") != actor_client:
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                resource_id=invite_id,
                reason="client_portal may only resend invites scoped to its own client_id.",
            )
    elif actor_role != "vendor_admin":
        if not (
            _as_bool(actor.get("is_party_admin", False))
            and (
                (actor_role == "subcontractor_portal" and row.get("portal_role") == "subcontractor_portal" and str(row.get("subcontractor_id") or "") == str(actor.get("subcontractor_id") or ""))
                or (actor_role == "water_source_portal" and row.get("portal_role") == "water_source_portal" and str(row.get("source_id") or "") == str(actor.get("source_id") or ""))
                or (actor_role == "beneficiary_portal" and row.get("portal_role") == "beneficiary_portal" and str(row.get("beneficiary_id") or "") == str(actor.get("beneficiary_id") or ""))
            )
        ):
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                resource_id=invite_id,
                reason=f"Role '{actor_role}' cannot resend portal invites.",
            )

    current_status = str(row.get("status") or "")
    if current_status in ("revoked", "redeemed"):
        raise ServiceError(409, f"Cannot resend invite in '{current_status}' state.")

    hours = max(1, min(int(ttl_hours or 72), 24 * 30))
    expires_dt = datetime.now(timezone.utc) + timedelta(hours=hours)
    expires_iso = expires_dt.isoformat()
    portal_role = str(row["portal_role"])
    target_host = str(row["target_host"])

    raw_token = create_portal_invite_token(
        invite_id=str(row["id"]),
        tenant_id=str(tenant_id),
        tenant_slug=tenant_slug,
        portal_role=portal_role,
        target_host=target_host,
        expires_at_epoch=int(expires_dt.timestamp()),
        client_id=str(row["client_id"]) if row.get("client_id") else None,
        subcontractor_id=str(row["subcontractor_id"]) if row.get("subcontractor_id") else None,
        source_id=str(row["source_id"]) if row.get("source_id") else None,
        beneficiary_id=row.get("beneficiary_id"),
        invite_email=str(row["invite_email"]) if row.get("invite_email") else None,
        email_domain=str(row["email_domain"]) if row.get("email_domain") else None,
        require_mfa=_as_bool(row.get("require_mfa")),
    )
    new_hash = hash_invite_token(raw_token)
    now_iso = _now_iso()
    next_resend_count = int(row.get("resend_count") or 0) + 1

    tenant_db.execute(
        """
        UPDATE portal_invite_links
        SET token_hash = :th, status = 'active', expires_at = :exp,
            resend_count = :rc, last_sent_at = :now
        WHERE id = :id AND tenant_id = :tid
        """,
        {
            "th": new_hash,
            "exp": expires_iso,
            "rc": next_resend_count,
            "now": now_iso,
            "id": str(row["id"]),
            "tid": str(tenant_id),
        },
    )
    tenant_db.commit()

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="invite.resent",
        resource_type="portal_invite_links",
        resource_id=str(row["id"]),
        target_role=portal_role,
        outcome="allowed",
        reason=f"Rotated & resent portal invite link (resend #{next_resend_count}).",
        metadata={"expires_at": expires_iso, "resend_count": next_resend_count},
    )

    from auth import ROOT_DOMAIN

    updated = tenant_db.fetch_one("SELECT * FROM portal_invite_links WHERE id = :id", {"id": str(row["id"])}) or {}
    projected = _project_invite_safe(updated)
    projected["invite_token"] = raw_token
    projected["invite_path"] = f"/invite/{portal_role}/{raw_token}"
    projected["invite_url"] = f"https://{target_host}/invite/{portal_role}/{raw_token}"
    projected["query_invite_url"] = f"https://{tenant_slug}.{ROOT_DOMAIN}/?invite={raw_token}"
    projected["party_label"] = _resolve_scope_label(tenant_db, updated)
    return projected


def _validate_invite_row_for_use(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    incoming_host: str,
    portal_role: Optional[str],
    raw_token: str,
) -> tuple[dict[str, Any], str, str]:
    from auth import (
        classify_host,
        decode_portal_invite_token,
        hash_invite_token,
        infer_portal_role_from_host,
        normalize_host,
    )

    anon_actor = {"sub": None, "role": "anonymous", "canonical_role": "anonymous"}
    requested_role = normalize_role(portal_role) if portal_role and str(portal_role).strip() else ""
    clean_host = normalize_host(incoming_host)

    if classify_host(clean_host) == "rejected":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            reason=f"Unapproved host '{clean_host}' blocked during invite validation.",
            status_code=403,
        )

    try:
        claims = decode_portal_invite_token(raw_token)
    except ServiceError as exc:
        log_access_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            target_role=requested_role or None,
            outcome="denied",
            reason=exc.detail,
        )
        raise

    if str(claims.get("tenant_id")) != str(tenant_id):
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(claims.get("jti")),
            reason="Cross-tenant invite token replay blocked.",
            status_code=403,
        )

    claim_role = normalize_role(str(claims.get("portal_role") or ""))
    if not requested_role:
        requested_role = claim_role
    if claim_role != requested_role:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(claims.get("jti")),
            reason=f"Invite portal mismatch: expected '{claims.get('portal_role')}', got '{requested_role}'.",
            status_code=403,
        )

    host_role = infer_portal_role_from_host(clean_host)
    if host_role is not None and host_role != requested_role:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(claims.get("jti")),
            reason=f"Host '{clean_host}' is restricted to '{host_role}', rejecting '{requested_role}' invite.",
            status_code=403,
        )

    token_hash = hash_invite_token(raw_token)
    row = tenant_db.fetch_one(
        "SELECT * FROM portal_invite_links WHERE token_hash = :th AND tenant_id = :tid",
        {"th": token_hash, "tid": str(tenant_id)},
    )
    if not row:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            reason="Invite token is invalid, rotated, or not found for tenant.",
            status_code=403,
        )

    if str(row.get("status")) == "revoked":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason="Portal invite link has been revoked.",
            status_code=403,
        )

    exp_str = str(row.get("expires_at") or "")
    try:
        exp_dt = datetime.fromisoformat(exp_str.replace("Z", "+00:00"))
        if exp_dt.tzinfo is None:
            exp_dt = exp_dt.replace(tzinfo=timezone.utc)
        if exp_dt < datetime.now(timezone.utc):
            tenant_db.execute(
                "UPDATE portal_invite_links SET status = 'expired' WHERE id = :id",
                {"id": str(row["id"])},
            )
            tenant_db.commit()
            _deny(
                tenant_db,
                tenant_id=tenant_id,
                actor=anon_actor,
                action="invite.rejected",
                resource_type="portal_invite_links",
                resource_id=str(row["id"]),
                reason="Portal invite link has expired.",
                status_code=401,
            )
    except ValueError:
        pass

    use_count = int(row.get("use_count") or 0)
    max_uses = int(row.get("max_uses") or 1)
    single_use = _as_bool(row.get("single_use"))
    if (single_use and use_count >= 1) or use_count >= max_uses or str(row.get("status")) == "redeemed":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason="Portal invite link has already been redeemed.",
            status_code=403,
        )

    return dict(row), requested_role, clean_host


def inspect_portal_invite_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    incoming_host: str,
    portal_role: Optional[str],
    raw_token: str,
) -> dict[str, Any]:
    """Read-only invite check for rendering the first-login registration + MFA setup UI."""
    from auth import build_totp_uri, generate_totp_secret

    _ensure_invite_and_user_auth_columns(tenant_db)
    row, requested_role, clean_host = _validate_invite_row_for_use(
        tenant_db,
        tenant_id=tenant_id,
        incoming_host=incoming_host,
        portal_role=portal_role,
        raw_token=raw_token,
    )
    suggested_secret = generate_totp_secret()
    email_hint = str(row.get("invite_email") or f"user@{row.get('email_domain') or clean_host}")
    party_label = _resolve_scope_label(tenant_db, row)
    safe_invite = _project_invite_safe(row)
    safe_invite["party_label"] = party_label
    return {
        "valid": True,
        "invite": safe_invite,
        "portal_role": requested_role,
        "party_label": party_label,
        "bound_host": clean_host,
        "suggested_mfa_secret": suggested_secret,
        "suggested_otpauth_uri": build_totp_uri(
            secret=suggested_secret,
            email=email_hint,
            issuer=f"WTS ERP ({clean_host})",
        ),
    }


def accept_portal_invite_and_register(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    tenant_slug: str,
    incoming_host: str,
    portal_role: Optional[str],
    raw_token: str,
    full_name: str,
    email: str,
    password: str,
    enable_mfa: bool = False,
    mfa_secret: Optional[str] = None,
    mfa_code: Optional[str] = None,
) -> dict[str, Any]:
    """
    Accept a vendor-issued portal invite, bind email/domain, enroll strong password + optional/required MFA,
    persist a scoped tenant `users` account, consume the invite atomically, and return a host-bound session.
    """
    from auth import create_host_bound_token, verify_totp_code
    from tenant_provisioner import hash_password_scrypt

    _ensure_invite_and_user_auth_columns(tenant_db)
    row, requested_role, clean_host = _validate_invite_row_for_use(
        tenant_db,
        tenant_id=tenant_id,
        incoming_host=incoming_host,
        portal_role=portal_role,
        raw_token=raw_token,
    )
    anon_actor = {"sub": None, "role": "anonymous", "canonical_role": "anonymous"}

    clean_name = str(full_name or "").strip()[:150]
    clean_email = str(email or "").strip().lower()[:255]
    if not clean_name:
        raise ServiceError(400, "Full name is required to accept an invitation.")
    if not clean_email or "@" not in clean_email:
        raise ServiceError(400, "A valid work email address is required.")

    bound_email = str(row.get("invite_email") or "").strip().lower()
    if bound_email and clean_email != bound_email:
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason=f"Invite is strictly bound to email '{bound_email}'.",
            status_code=403,
        )

    bound_domain = str(row.get("email_domain") or "").strip().lower().lstrip("@")
    if bound_domain and not clean_email.endswith(f"@{bound_domain}"):
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason=f"Invite requires an email address under domain '@{bound_domain}'.",
            status_code=403,
        )

    _validate_strong_password(password)

    require_mfa = _as_bool(row.get("require_mfa"))
    wants_mfa = bool(enable_mfa) or require_mfa
    final_mfa_secret: Optional[str] = None
    if wants_mfa:
        if not (mfa_secret or "").strip():
            raise ServiceError(400, "MFA secret is required to complete first-login MFA enrollment.")
        if not verify_totp_code(str(mfa_secret), mfa_code):
            raise ServiceError(400, "Invalid 6-digit MFA verification code.")
        final_mfa_secret = re.sub(r"[\s-]+", "", str(mfa_secret).strip().upper())

    existing_user = tenant_db.fetch_one(
        "SELECT id, role, client_id, subcontractor_id, source_id, beneficiary_id FROM users WHERE lower(email) = :em",
        {"em": clean_email},
    )
    if existing_user:
        raise ServiceError(
            409,
            "An account with this email already exists in this workspace. Use standard Sign In instead.",
        )

    use_count = int(row.get("use_count") or 0)
    max_uses = int(row.get("max_uses") or 1)
    single_use = _as_bool(row.get("single_use"))
    new_count = use_count + 1
    new_status = "redeemed" if (single_use or new_count >= max_uses) else "active"
    now_iso = _now_iso()

    res_upd = tenant_db.execute(
        """
        UPDATE portal_invite_links
        SET use_count = :use_count, status = :status, redeemed_at = :redeemed_at
        WHERE id = :id AND tenant_id = :tid AND status = 'active' AND use_count = :prev_count
        """,
        {
            "use_count": new_count,
            "status": new_status,
            "redeemed_at": now_iso,
            "id": str(row["id"]),
            "tid": str(tenant_id),
            "prev_count": use_count,
        },
    )
    if getattr(res_upd, "rowcount", 1) == 0:
        tenant_db.rollback()
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=anon_actor,
            action="invite.rejected",
            resource_type="portal_invite_links",
            resource_id=str(row["id"]),
            reason="Portal invite link was already accepted concurrently.",
            status_code=409,
        )

    user_id = str(uuid.uuid4())
    pw_hash = hash_password_scrypt(password)
    org_name = str(row.get("label") or f"{requested_role} ({tenant_slug})")[:255]

    tenant_db.execute(
        """
        INSERT INTO users (
            id, email, password_hash, full_name, role, org_name,
            client_id, subcontractor_id, source_id, beneficiary_id,
            created_by_user_id, mfa_enabled, mfa_secret, mfa_enrolled_at,
            require_mfa, must_change_password, password_set_at,
            invited_by_link_id, status, session_version, is_active,
            updated_at, created_at
        )
        VALUES (
            :id, :email, :pw_hash, :full_name, :role, :org_name,
            :client_id, :subcontractor_id, :source_id, :beneficiary_id,
            :created_by, :mfa_enabled, :mfa_secret, :mfa_enrolled_at,
            :require_mfa, FALSE, :pw_set_at,
            :invite_id, 'active', 1, TRUE,
            :updated_at, :created_at
        )
        """,
        {
            "id": user_id,
            "email": clean_email,
            "pw_hash": pw_hash,
            "full_name": clean_name,
            "role": requested_role,
            "org_name": org_name,
            "client_id": row.get("client_id"),
            "subcontractor_id": row.get("subcontractor_id"),
            "source_id": row.get("source_id"),
            "beneficiary_id": row.get("beneficiary_id"),
            "created_by": row.get("created_by_user_id"),
            "mfa_enabled": bool(wants_mfa),
            "mfa_secret": final_mfa_secret,
            "mfa_enrolled_at": now_iso if wants_mfa else None,
            "require_mfa": bool(require_mfa),
            "pw_set_at": now_iso,
            "invite_id": str(row["id"]),
            "updated_at": now_iso,
            "created_at": now_iso,
        },
    )
    tenant_db.commit()

    access_token = create_host_bound_token(
        user_id=user_id,
        email=clean_email,
        full_name=clean_name,
        role=requested_role,
        tenant_id=str(tenant_id),
        tenant_slug=tenant_slug,
        host=clean_host,
        client_id=str(row["client_id"]) if row.get("client_id") else None,
        subcontractor_id=str(row["subcontractor_id"]) if row.get("subcontractor_id") else None,
        source_id=str(row["source_id"]) if row.get("source_id") else None,
        beneficiary_id=str(row["beneficiary_id"]) if row.get("beneficiary_id") is not None else None,
        session_version=1,
    )

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor={"sub": user_id, "role": requested_role, "canonical_role": requested_role},
        action="invite.accepted",
        resource_type="portal_invite_links",
        resource_id=str(row["id"]),
        target_role=requested_role,
        outcome="allowed",
        reason=f"Registered invited user '{clean_email}' on {clean_host} (mfa={wants_mfa}).",
        metadata={"host": clean_host, "user_id": user_id, "mfa_enabled": wants_mfa},
    )

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "portal_role": requested_role,
        "target_host": str(row["target_host"]),
        "bound_host": clean_host,
        "mfa_enabled": wants_mfa,
        "scope": _extract_party_scope(row),
        "invite_id": str(row["id"]),
        "user": {
            "id": user_id,
            "email": clean_email,
            "full_name": clean_name,
            "role": requested_role,
            "canonical_role": requested_role,
            "org_name": org_name,
            "tenant_id": str(tenant_id),
            "tenant_slug": tenant_slug,
            "host": clean_host,
            "mfa_enabled": wants_mfa,
            "client_id": str(row["client_id"]) if row.get("client_id") else None,
            "subcontractor_id": str(row["subcontractor_id"]) if row.get("subcontractor_id") else None,
            "source_id": str(row["source_id"]) if row.get("source_id") else None,
            "beneficiary_id": row.get("beneficiary_id"),
        },
    }


# ---------------------------------------------------------------------------
# Phase 14: Partner Self-Registration, Self-Service Account Control & Queue
# ---------------------------------------------------------------------------

SELF_REGISTER_PORTAL_ROLES: frozenset[str] = frozenset(
    {
        "client_portal",
        "subcontractor_portal",
        "water_source_portal",
        "beneficiary_portal",
    }
)

_REGISTER_RATE_BUCKETS: dict[str, list[float]] = {}
_REGISTER_RATE_WINDOW_SEC = 900  # 15 minutes
_REGISTER_RATE_MAX = 20


def clear_self_register_rate_limits_for_tests() -> None:
    _REGISTER_RATE_BUCKETS.clear()


def _check_self_register_rate_limit(rate_key: str) -> None:
    import time as _time

    now = _time.time()
    cutoff = now - _REGISTER_RATE_WINDOW_SEC
    bucket = [ts for ts in _REGISTER_RATE_BUCKETS.get(rate_key, []) if ts >= cutoff]
    if len(bucket) >= _REGISTER_RATE_MAX:
        raise ServiceError(429, "Too many registration attempts. Please try again later.")
    bucket.append(now)
    _REGISTER_RATE_BUCKETS[rate_key] = bucket


def _table_exists_portable(tenant_db: DBAdapter, table_name: str) -> bool:
    try:
        if tenant_db.is_sqlalchemy:
            row = tenant_db.fetch_one(
                "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = :t LIMIT 1",
                {"t": table_name},
            )
            return bool(row)
        row = tenant_db.fetch_one(
            "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = :t LIMIT 1",
            {"t": table_name},
        )
        return bool(row)
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        return False


def _get_auto_approve_setting(tenant_db: DBAdapter) -> bool:
    if not _table_exists_portable(tenant_db, "tenant_erp_settings"):
        return False
    try:
        row = tenant_db.fetch_one(
            "SELECT auto_approve_self_registration FROM tenant_erp_settings WHERE id = 1"
        )
        return _as_bool((row or {}).get("auto_approve_self_registration", False))
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        return False


def _valid_uuid_or_new(raw: Any) -> str:
    try:
        return str(uuid.UUID(str(raw)))
    except Exception:
        return str(uuid.uuid4())


def preview_registration_mfa(*, email: str, host: str) -> dict[str, Any]:
    from auth import build_totp_uri, generate_totp_secret

    clean_email = str(email or "partner@workspace").strip().lower()[:255] or "partner@workspace"
    secret = generate_totp_secret()
    uri = build_totp_uri(secret=secret, email=clean_email, issuer=f"WTS ERP ({host})")
    return {"secret": secret, "otpauth_uri": uri}


def register_partner_self_service(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    tenant_slug: str,
    incoming_host: str,
    payload: Mapping[str, Any],
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    """
    Public host-bound partner self-registration for the 4 partner portals:
    - Rejects vendor_admin / admin aliases with HTTP 403.
    - Enforces strong password (12+ chars, upper/lower/digit/symbol) & case-insensitive unique email (409).
    - Atomically creates the scoped party entity + user (`is_party_admin = TRUE`) with optional TOTP MFA.
    - Writes immutable audit log `partner_self_registered` and returns a host-bound JWT session.
    """
    from auth import (
        classify_host,
        create_host_bound_token,
        infer_portal_role_from_host,
        normalize_host,
        verify_totp_code,
    )
    from tenant_provisioner import hash_password_scrypt

    ensure_auth_and_invite_schema_upgrades(tenant_db)
    clean_host = normalize_host(incoming_host)
    if classify_host(clean_host) == "rejected":
        raise ServiceError(403, f"Unapproved host '{clean_host}' cannot register accounts.")

    raw_portal = str(payload.get("portal_role") or payload.get("selected_portal") or payload.get("role") or "").strip()
    canonical_portal = normalize_role(raw_portal)
    if canonical_portal in ("vendor_admin", "super_admin"):
        log_access_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor={"sub": None, "role": "anonymous", "canonical_role": "anonymous"},
            action="partner_self_registered",
            resource_type="user",
            target_role="vendor_admin",
            outcome="denied",
            reason="Public self-registration on Vendor Control Plane is strictly forbidden.",
            ip_address=ip_address,
        )
        raise ServiceError(
            403,
            "Vendor Control Plane is closed to public self-registration. Sign in or use an admin-issued invite.",
        )

    if canonical_portal not in SELF_REGISTER_PORTAL_ROLES:
        raise ServiceError(
            400,
            f"Unsupported portal_role '{raw_portal}'. Must be one of: client_portal, subcontractor_portal, water_source_portal, beneficiary_portal.",
        )

    host_role = infer_portal_role_from_host(clean_host)
    if host_role is not None and host_role != canonical_portal:
        raise ServiceError(
            403,
            f"Portal subdomain mismatch: host '{clean_host}' permits only '{host_role}', not '{canonical_portal}'.",
        )

    full_name = str(payload.get("full_name") or "").strip()[:150]
    email = str(payload.get("email") or "").strip().lower()[:255]
    phone = str(payload.get("phone") or "").strip()[:64]
    password = str(payload.get("password") or "")

    if not full_name or len(full_name) < 2:
        raise ServiceError(400, "Full name is required.")
    if not email or "@" not in email or "." not in email.split("@")[-1]:
        raise ServiceError(400, "A valid work email address is required.")

    _check_self_register_rate_limit(f"{tenant_id}:{ip_address or 'unknown'}:{email}")
    _validate_strong_password(password)

    existing = tenant_db.fetch_one(
        "SELECT id FROM users WHERE lower(email) = :em",
        {"em": email},
    )
    if existing:
        raise ServiceError(409, "An account with this email already exists in this workspace.")

    enable_mfa = bool(payload.get("enable_mfa", False))
    mfa_secret_raw = str(payload.get("mfa_secret") or "").strip()
    mfa_code_raw = str(payload.get("mfa_code") or "").strip()
    final_mfa_secret: Optional[str] = None
    if enable_mfa:
        if not mfa_secret_raw:
            raise ServiceError(400, "MFA secret is required when enabling authenticator MFA.")
        if not verify_totp_code(mfa_secret_raw, mfa_code_raw):
            raise ServiceError(400, "Invalid 6-digit MFA verification code.")
        final_mfa_secret = re.sub(r"[\s-]+", "", mfa_secret_raw.upper())

    auto_approve = _get_auto_approve_setting(tenant_db)
    onboarding_status = "approved" if auto_approve else "self_registered"
    now_iso = _now_iso()
    code_suffix = uuid.uuid4().hex[:6].upper()
    user_id = str(uuid.uuid4())
    pw_hash = hash_password_scrypt(password)

    client_id: Optional[str] = None
    subcontractor_id: Optional[str] = None
    source_id: Optional[str] = None
    beneficiary_id: Optional[int] = None
    party_record: dict[str, Any] = {}
    org_name = ""

    try:
        if canonical_portal == "client_portal":
            org_name = str(
                payload.get("organization_name") or payload.get("client_name") or payload.get("org_name") or ""
            ).strip()[:255]
            governorate = str(payload.get("governorate") or payload.get("hub_fo") or "").strip()[:128]
            hub_fo = str(payload.get("hub_fo") or governorate or "Central Hub").strip()[:128]
            if not org_name:
                raise ServiceError(400, "Organization name is required for Client registration.")
            if not governorate:
                raise ServiceError(400, "Governorate / Hub is required for Client registration.")

            client_id = str(uuid.uuid4())
            client_code = f"CL-{code_suffix}"
            tenant_db.execute(
                """
                INSERT INTO clients (
                    client_id, tenant_id, client_code, client_name, currency,
                    default_frc_min_ppm, default_frc_max_ppm, governorate, hub_fo,
                    contact_phone, contact_email, onboarding_status, status, created_at
                )
                VALUES (
                    :cid, :tid, :code, :name, 'USD',
                    0.20, 0.50, :gov, :hub,
                    :phone, :email, :onb, 'active', :now
                )
                """,
                {
                    "cid": client_id,
                    "tid": str(tenant_id),
                    "code": client_code,
                    "name": org_name,
                    "gov": governorate,
                    "hub": hub_fo,
                    "phone": phone or None,
                    "email": email,
                    "onb": onboarding_status,
                    "now": now_iso,
                },
            )
            party_record = {
                "party_type": "client",
                "party_id": client_id,
                "code": client_code,
                "name": org_name,
                "governorate": governorate,
                "hub_fo": hub_fo,
                "onboarding_status": onboarding_status,
            }

        elif canonical_portal == "subcontractor_portal":
            org_name = str(
                payload.get("company_name") or payload.get("vendor_name") or payload.get("org_name") or ""
            ).strip()[:255]
            governorate = str(payload.get("governorate") or "").strip()[:128]
            truck_count_raw = payload.get("truck_count")
            try:
                truck_count = int(truck_count_raw) if truck_count_raw not in (None, "") else 1
            except (TypeError, ValueError):
                raise ServiceError(400, "truck_count must be a positive integer.")
            if truck_count < 0 or truck_count > 5000:
                raise ServiceError(400, "truck_count must be between 0 and 5,000.")
            if not org_name:
                raise ServiceError(400, "Fleet / Company name is required for Subcontractor registration.")
            if not governorate:
                raise ServiceError(400, "Governorate is required for Subcontractor registration.")

            subcontractor_id = str(uuid.uuid4())
            vendor_code = f"SUB-{code_suffix}"
            tenant_db.execute(
                """
                INSERT INTO subcontractors (
                    subcontractor_id, tenant_id, vendor_code, vendor_name,
                    contact_person, phone, governorate, truck_count,
                    bank_details, onboarding_status, status, created_at
                )
                VALUES (
                    :sid, :tid, :code, :name,
                    :contact, :phone, :gov, :trucks,
                    :bank, :onb, 'active', :now
                )
                """,
                {
                    "sid": subcontractor_id,
                    "tid": str(tenant_id),
                    "code": vendor_code,
                    "name": org_name,
                    "contact": full_name,
                    "phone": phone or None,
                    "gov": governorate,
                    "trucks": truck_count,
                    "bank": json.dumps({}),
                    "onb": onboarding_status,
                    "now": now_iso,
                },
            )
            party_record = {
                "party_type": "subcontractor",
                "party_id": subcontractor_id,
                "code": vendor_code,
                "name": org_name,
                "governorate": governorate,
                "truck_count": truck_count,
                "onboarding_status": onboarding_status,
            }

        elif canonical_portal == "water_source_portal":
            org_name = str(
                payload.get("source_name") or payload.get("well_name") or payload.get("org_name") or ""
            ).strip()[:255]
            governorate = str(payload.get("governorate") or "").strip()[:128]
            location = str(payload.get("location") or payload.get("district") or "").strip()[:128]
            cap_raw = payload.get("daily_capacity_m3")
            try:
                daily_cap = float(cap_raw) if cap_raw not in (None, "") else 100.0
            except (TypeError, ValueError):
                raise ServiceError(400, "daily_capacity_m3 must be a valid number.")
            if daily_cap < 0:
                raise ServiceError(400, "daily_capacity_m3 cannot be negative.")
            if not org_name:
                raise ServiceError(400, "Well / Source name is required for Water Source registration.")
            if not governorate:
                raise ServiceError(400, "Governorate / Location is required for Water Source registration.")

            source_id = str(uuid.uuid4())
            src_code = f"WS-{code_suffix}"
            vendor_uuid = _valid_uuid_or_new(tenant_id)
            approval_status = "approved" if auto_approve else "pending_test"
            tenant_db.execute(
                """
                INSERT INTO water_sources (
                    id, tenant_id, vendor_id, name, code, governorate, district,
                    owner_name, owner_phone, daily_capacity_m3, cost_per_m3_usd,
                    approval_status, onboarding_status, location_notes, is_backup,
                    updated_at, created_at
                )
                VALUES (
                    :id, :tid, :vid, :name, :code, :gov, :dist,
                    :owner, :phone, :cap, 0,
                    :app_status, :onb, :loc, FALSE,
                    :now, :now
                )
                """,
                {
                    "id": source_id,
                    "tid": str(tenant_id),
                    "vid": vendor_uuid,
                    "name": org_name,
                    "code": src_code,
                    "gov": governorate,
                    "dist": location or governorate,
                    "owner": full_name,
                    "phone": phone or None,
                    "cap": _round_3(daily_cap),
                    "app_status": approval_status,
                    "onb": onboarding_status,
                    "loc": location or None,
                    "now": now_iso,
                },
            )
            party_record = {
                "party_type": "water_source",
                "party_id": source_id,
                "code": src_code,
                "name": org_name,
                "governorate": governorate,
                "district": location or governorate,
                "daily_capacity_m3": _round_3(daily_cap),
                "approval_status": approval_status,
                "onboarding_status": onboarding_status,
            }

        elif canonical_portal == "beneficiary_portal":
            org_name = str(
                payload.get("facility_name") or payload.get("site_name") or payload.get("org_name") or ""
            ).strip()[:255]
            governorate = str(payload.get("governorate") or "").strip()[:128]
            district = str(payload.get("district") or "").strip()[:128]
            if not org_name:
                raise ServiceError(400, "Health Facility / Site name is required for Beneficiary registration.")
            if not governorate:
                raise ServiceError(400, "Governorate / District is required for Beneficiary registration.")

            hf_code = f"HF-{code_suffix}"
            dest = district or governorate
            tenant_db.execute(
                """
                INSERT INTO health_facilities (
                    facility_code, name, hub_fo, governorate, district, destination,
                    monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy,
                    focal_point_phone, focal_point_email, onboarding_status, is_active, created_at
                )
                VALUES (
                    :code, :name, :hub, :gov, :dist, :dest,
                    100000, 12, 0, 0, 0,
                    :phone, :email, :onb, TRUE, :now
                )
                """,
                {
                    "code": hf_code,
                    "name": org_name,
                    "hub": governorate[:64],
                    "gov": governorate,
                    "dist": dest,
                    "dest": dest,
                    "phone": phone or None,
                    "email": email,
                    "onb": onboarding_status,
                    "now": now_iso,
                },
            )
            created_hf = tenant_db.fetch_one(
                "SELECT id FROM health_facilities WHERE facility_code = :code ORDER BY id DESC LIMIT 1",
                {"code": hf_code},
            )
            if not created_hf or created_hf.get("id") is None:
                raise ServiceError(500, "Failed to create beneficiary health facility record.")
            beneficiary_id = int(created_hf["id"])

            if _table_exists_portable(tenant_db, "beneficiaries_hf"):
                tenant_db.execute(
                    """
                    INSERT INTO beneficiaries_hf (
                        id, tenant_id, facility_id, hf_code, hf_name,
                        governorate, district, hub_destination,
                        focal_point_name, focal_point_phone, focal_point_email,
                        target_monthly_liters, duration_months, onboarding_status,
                        status, created_at, updated_at
                    )
                    VALUES (
                        :id, :tid, :fid, :code, :name,
                        :gov, :dist, :dest,
                        :fp_name, :fp_phone, :fp_email,
                        100000, 12, :onb,
                        'active', :now, :now
                    )
                    """,
                    {
                        "id": str(uuid.uuid4()),
                        "tid": str(tenant_id),
                        "fid": beneficiary_id,
                        "code": hf_code,
                        "name": org_name,
                        "gov": governorate,
                        "dist": dest,
                        "dest": dest,
                        "fp_name": full_name,
                        "fp_phone": phone or None,
                        "fp_email": email,
                        "onb": onboarding_status,
                        "now": now_iso,
                    },
                )
            party_record = {
                "party_type": "beneficiary",
                "party_id": str(beneficiary_id),
                "beneficiary_id": beneficiary_id,
                "code": hf_code,
                "name": org_name,
                "governorate": governorate,
                "district": dest,
                "onboarding_status": onboarding_status,
            }

        tenant_db.execute(
            """
            INSERT INTO users (
                id, email, password_hash, full_name, role, org_name,
                phone, is_party_admin, onboarding_status,
                client_id, subcontractor_id, source_id, beneficiary_id,
                mfa_enabled, mfa_secret, mfa_enrolled_at, require_mfa,
                must_change_password, password_set_at, status, session_version,
                is_active, last_login_at, updated_at, created_at
            )
            VALUES (
                :id, :email, :pw_hash, :full_name, :role, :org_name,
                :phone, TRUE, :onb,
                :client_id, :subcontractor_id, :source_id, :beneficiary_id,
                :mfa_enabled, :mfa_secret, :mfa_enrolled_at, FALSE,
                FALSE, :now, 'active', 1,
                TRUE, :now, :now, :now
            )
            """,
            {
                "id": user_id,
                "email": email,
                "pw_hash": pw_hash,
                "full_name": full_name,
                "role": canonical_portal,
                "org_name": org_name,
                "phone": phone or None,
                "onb": onboarding_status,
                "client_id": client_id,
                "subcontractor_id": subcontractor_id,
                "source_id": source_id,
                "beneficiary_id": beneficiary_id,
                "mfa_enabled": bool(enable_mfa),
                "mfa_secret": final_mfa_secret,
                "mfa_enrolled_at": now_iso if enable_mfa else None,
                "now": now_iso,
            },
        )
        if canonical_portal == "subcontractor_portal" and subcontractor_id:
            tenant_db.execute(
                "UPDATE subcontractors SET user_id = :uid WHERE subcontractor_id = :sid",
                {"uid": user_id, "sid": subcontractor_id},
            )
        tenant_db.commit()
    except ServiceError:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        raise
    except Exception as exc:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        raise ServiceError(500, f"Partner self-registration failed: {exc}")

    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor={"sub": user_id, "role": canonical_portal, "canonical_role": canonical_portal},
        action="partner_self_registered",
        resource_type="user",
        resource_id=user_id,
        target_role=canonical_portal,
        outcome="allowed",
        reason=f"Partner self-registered on {canonical_portal} ({onboarding_status}) from {clean_host}.",
        ip_address=ip_address,
        metadata={
            "email": email,
            "org_name": org_name,
            "onboarding_status": onboarding_status,
            "party_type": party_record.get("party_type"),
            "party_id": party_record.get("party_id"),
            "mfa_enabled": enable_mfa,
        },
    )

    access_token = create_host_bound_token(
        user_id=user_id,
        email=email,
        full_name=full_name,
        role=canonical_portal,
        tenant_id=str(tenant_id),
        tenant_slug=tenant_slug,
        host=clean_host,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
        source_id=source_id,
        beneficiary_id=beneficiary_id,
        session_version=1,
    )

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "portal_role": canonical_portal,
        "onboarding_status": onboarding_status,
        "party": party_record,
        "user": {
            "id": user_id,
            "email": email,
            "full_name": full_name,
            "phone": phone or None,
            "role": canonical_portal,
            "canonical_role": canonical_portal,
            "org_name": org_name,
            "is_party_admin": True,
            "onboarding_status": onboarding_status,
            "tenant_id": str(tenant_id),
            "tenant_slug": tenant_slug,
            "host": clean_host,
            "status": "active",
            "is_active": True,
            "must_change_password": False,
            "mfa_enabled": bool(enable_mfa),
            "require_mfa": False,
            "session_version": 1,
            "client_id": client_id,
            "subcontractor_id": subcontractor_id,
            "source_id": source_id,
            "beneficiary_id": beneficiary_id,
        },
    }


def get_my_portal_scope(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Returns strictly the authenticated user's OWN scoped party entity (never sibling parties
    and never vendor financials) so every portal renders cleanly on immediate login.
    """
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    role = _actor_role(actor)
    out: dict[str, Any] = {
        "role": role,
        "is_party_admin": _as_bool(actor.get("is_party_admin", False)),
        "onboarding_status": str(actor.get("onboarding_status") or "approved"),
        "client": None,
        "contracts": [],
        "subcontractor": None,
        "water_source": None,
        "facility": None,
        "beneficiary_hf": None,
    }

    if role == "client_portal" and actor.get("client_id"):
        cid = str(actor["client_id"])
        c = tenant_db.fetch_one(
            "SELECT * FROM clients WHERE client_id = :cid",
            {"cid": cid},
        )
        if c:
            out["client"] = dict(c)
        contracts = tenant_db.fetch_all(
            "SELECT * FROM contracts WHERE client_id = :cid ORDER BY created_at DESC",
            {"cid": cid},
        )
        out["contracts"] = [dict(r) for r in contracts]

    elif role == "subcontractor_portal" and actor.get("subcontractor_id"):
        sid = str(actor["subcontractor_id"])
        s = tenant_db.fetch_one(
            "SELECT * FROM subcontractors WHERE subcontractor_id = :sid",
            {"sid": sid},
        )
        if s:
            row = dict(s)
            bd = row.get("bank_details")
            if isinstance(bd, str):
                try:
                    row["bank_details"] = json.loads(bd)
                except Exception:
                    row["bank_details"] = {}
            out["subcontractor"] = row

    elif role == "water_source_portal" and actor.get("source_id"):
        src_id = str(actor["source_id"])
        ws = tenant_db.fetch_one(
            "SELECT * FROM water_sources WHERE id = :id",
            {"id": src_id},
        )
        if ws:
            out["water_source"] = project_water_source_for_role(ws, role)

    elif role == "beneficiary_portal" and actor.get("beneficiary_id") is not None:
        bid = int(actor["beneficiary_id"])
        hf = tenant_db.fetch_one(
            """
            SELECT id, client_id, contract_id, facility_code, name, hub_fo, governorate,
                   district, destination, category, monthly_liters, duration_months,
                   focal_point_phone, focal_point_email, onboarding_status, is_active, created_at
            FROM health_facilities
            WHERE id = :id
            """,
            {"id": bid},
        )
        if hf:
            out["facility"] = dict(hf)
        if _table_exists_portable(tenant_db, "beneficiaries_hf"):
            bhf = tenant_db.fetch_one(
                "SELECT * FROM beneficiaries_hf WHERE facility_id = :id",
                {"id": bid},
            )
            if bhf:
                out["beneficiary_hf"] = dict(bhf)

    return out


def get_own_auth_profile(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    uid = str(actor.get("sub") or actor.get("id") or "").strip()
    user = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": uid})
    if not user:
        raise ServiceError(404, "User account not found.")
    scope = get_my_portal_scope(tenant_db, tenant_id=tenant_id, actor=actor)
    return {
        "user": project_user_safe(user, scope_label=_resolve_scope_label(tenant_db, user)),
        "scope": scope,
    }


def update_own_auth_profile(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Self-service profile & organization update (`PATCH /api/auth/profile`) with explicit commit().
    Strictly scoped to the authenticated user's own account and own party entity.
    """
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    uid = str(actor.get("sub") or actor.get("id") or "").strip()
    user = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": uid})
    if not user:
        raise ServiceError(404, "User account not found.")

    role = _actor_role(actor)
    now_iso = _now_iso()
    next_full_name = str(payload.get("full_name") if payload.get("full_name") is not None else user.get("full_name") or "").strip()[:150]
    if not next_full_name:
        raise ServiceError(400, "full_name cannot be empty.")
    next_phone = (
        str(payload.get("phone") or "").strip()[:64] or None
        if "phone" in payload
        else (str(user["phone"]) if user.get("phone") else None)
    )
    next_org_name = str(payload.get("org_name") if payload.get("org_name") is not None else user.get("org_name") or "").strip()[:255] or str(user.get("org_name") or "")

    tenant_db.execute(
        """
        UPDATE users
        SET full_name = :fn, phone = :ph, org_name = :org, updated_at = :now
        WHERE id = :id
        """,
        {"fn": next_full_name, "ph": next_phone, "org": next_org_name, "now": now_iso, "id": uid},
    )

    # Mirror display_name into user_profiles if table exists
    if _table_exists_portable(tenant_db, "user_profiles"):
        try:
            tenant_db.execute(
                "UPDATE user_profiles SET display_name = :dn, updated_at = :now WHERE user_id = :uid AND tenant_id = :tid",
                {"dn": next_full_name, "now": now_iso, "uid": uid, "tid": str(tenant_id)},
            )
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass

    # Optional party entity update strictly for the user's OWN party
    party_patch = payload.get("party") if isinstance(payload.get("party"), Mapping) else {}
    if party_patch:
        if role == "client_portal" and user.get("client_id"):
            cid = str(user["client_id"])
            c_row = tenant_db.fetch_one("SELECT * FROM clients WHERE client_id = :cid", {"cid": cid})
            if c_row:
                tenant_db.execute(
                    """
                    UPDATE clients
                    SET client_name = :name,
                        governorate = :gov,
                        hub_fo = :hub,
                        contact_phone = :ph,
                        contact_email = :em,
                        updated_at = :now
                    WHERE client_id = :cid
                    """,
                    {
                        "name": str(party_patch.get("client_name") or party_patch.get("organization_name") or c_row.get("client_name") or "").strip()[:255],
                        "gov": str(party_patch.get("governorate") if "governorate" in party_patch else (c_row.get("governorate") or "")).strip()[:128] or None,
                        "hub": str(party_patch.get("hub_fo") if "hub_fo" in party_patch else (c_row.get("hub_fo") or "")).strip()[:128] or None,
                        "ph": str(party_patch.get("contact_phone") if "contact_phone" in party_patch else (c_row.get("contact_phone") or next_phone or "")).strip()[:64] or None,
                        "em": str(party_patch.get("contact_email") if "contact_email" in party_patch else (c_row.get("contact_email") or "")).strip()[:255] or None,
                        "now": now_iso,
                        "cid": cid,
                    },
                )
        elif role == "subcontractor_portal" and user.get("subcontractor_id"):
            sid = str(user["subcontractor_id"])
            s_row = tenant_db.fetch_one("SELECT * FROM subcontractors WHERE subcontractor_id = :sid", {"sid": sid})
            if s_row:
                cur_bank = s_row.get("bank_details")
                if isinstance(cur_bank, str):
                    try:
                        cur_bank = json.loads(cur_bank)
                    except Exception:
                        cur_bank = {}
                if not isinstance(cur_bank, dict):
                    cur_bank = {}
                if isinstance(party_patch.get("bank_details"), Mapping):
                    cur_bank = {**cur_bank, **{str(k)[:40]: str(v or "")[:160] for k, v in party_patch["bank_details"].items()}}
                trucks = int(party_patch["truck_count"]) if party_patch.get("truck_count") not in (None, "") else int(s_row.get("truck_count") or 0)
                tenant_db.execute(
                    """
                    UPDATE subcontractors
                    SET vendor_name = :name,
                        contact_person = :cp,
                        phone = :ph,
                        governorate = :gov,
                        truck_count = :tc,
                        tax_id = :tax,
                        bank_details = :bank,
                        updated_at = :now
                    WHERE subcontractor_id = :sid
                    """,
                    {
                        "name": str(party_patch.get("vendor_name") or party_patch.get("company_name") or s_row.get("vendor_name") or "").strip()[:255],
                        "cp": str(party_patch.get("contact_person") if "contact_person" in party_patch else (s_row.get("contact_person") or next_full_name)).strip()[:150],
                        "ph": str(party_patch.get("phone") if "phone" in party_patch else (s_row.get("phone") or next_phone or "")).strip()[:64] or None,
                        "gov": str(party_patch.get("governorate") if "governorate" in party_patch else (s_row.get("governorate") or "")).strip()[:128] or None,
                        "tc": max(0, trucks),
                        "tax": str(party_patch.get("tax_id") if "tax_id" in party_patch else (s_row.get("tax_id") or "")).strip()[:100] or None,
                        "bank": json.dumps(cur_bank),
                        "now": now_iso,
                        "sid": sid,
                    },
                )
        elif role == "water_source_portal" and user.get("source_id"):
            src_id = str(user["source_id"])
            ws_row = tenant_db.fetch_one("SELECT * FROM water_sources WHERE id = :id", {"id": src_id})
            if ws_row:
                cap = float(party_patch["daily_capacity_m3"]) if party_patch.get("daily_capacity_m3") not in (None, "") else float(ws_row.get("daily_capacity_m3") or 0)
                tenant_db.execute(
                    """
                    UPDATE water_sources
                    SET name = :name,
                        governorate = :gov,
                        district = :dist,
                        owner_name = :oname,
                        owner_phone = :ophone,
                        authority_approval_no = :permit,
                        daily_capacity_m3 = :cap,
                        updated_at = :now
                    WHERE id = :id
                    """,
                    {
                        "name": str(party_patch.get("name") or party_patch.get("source_name") or ws_row.get("name") or "").strip()[:255],
                        "gov": str(party_patch.get("governorate") if "governorate" in party_patch else (ws_row.get("governorate") or "")).strip()[:128],
                        "dist": str(party_patch.get("district") if "district" in party_patch else (ws_row.get("district") or "")).strip()[:128] or None,
                        "oname": str(party_patch.get("owner_name") if "owner_name" in party_patch else (ws_row.get("owner_name") or next_full_name)).strip()[:150],
                        "ophone": str(party_patch.get("owner_phone") if "owner_phone" in party_patch else (ws_row.get("owner_phone") or next_phone or "")).strip()[:64] or None,
                        "permit": str(party_patch.get("authority_approval_no") if "authority_approval_no" in party_patch else (ws_row.get("authority_approval_no") or "")).strip()[:120] or None,
                        "cap": _round_3(max(0.0, cap)),
                        "now": now_iso,
                        "id": src_id,
                    },
                )
        elif role == "beneficiary_portal" and user.get("beneficiary_id") is not None:
            bid = int(user["beneficiary_id"])
            hf_row = tenant_db.fetch_one("SELECT * FROM health_facilities WHERE id = :id", {"id": bid})
            if hf_row:
                hf_name = str(party_patch.get("name") or party_patch.get("facility_name") or hf_row.get("name") or "").strip()[:255]
                hf_gov = str(party_patch.get("governorate") if "governorate" in party_patch else (hf_row.get("governorate") or "")).strip()[:128]
                hf_dist = str(party_patch.get("district") if "district" in party_patch else (hf_row.get("district") or "")).strip()[:128]
                hf_phone = str(party_patch.get("focal_point_phone") if "focal_point_phone" in party_patch else (hf_row.get("focal_point_phone") or next_phone or "")).strip()[:64] or None
                tenant_db.execute(
                    """
                    UPDATE health_facilities
                    SET name = :name, governorate = :gov, district = :dist, focal_point_phone = :ph
                    WHERE id = :id
                    """,
                    {"name": hf_name, "gov": hf_gov, "dist": hf_dist, "ph": hf_phone, "id": bid},
                )
                if _table_exists_portable(tenant_db, "beneficiaries_hf"):
                    tenant_db.execute(
                        """
                        UPDATE beneficiaries_hf
                        SET hf_name = :name, governorate = :gov, district = :dist,
                            focal_point_name = :fpn, focal_point_phone = :ph, updated_at = :now
                        WHERE facility_id = :id
                        """,
                        {"name": hf_name, "gov": hf_gov, "dist": hf_dist, "fpn": next_full_name, "ph": hf_phone, "now": now_iso, "id": bid},
                    )

    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="auth.profile_updated",
        resource_type="user",
        resource_id=uid,
        target_role=role,
        outcome="allowed",
        reason="Updated personal profile and organization details.",
    )
    updated_user = tenant_db.fetch_one("SELECT * FROM users WHERE id = :id", {"id": uid}) or {}
    return {
        "ok": True,
        "user": project_user_safe(updated_user, scope_label=_resolve_scope_label(tenant_db, updated_user)),
        "scope": get_my_portal_scope(tenant_db, tenant_id=tenant_id, actor=actor),
    }


def revoke_own_other_sessions(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    uid = str(actor.get("sub") or actor.get("id") or "").strip()
    user = tenant_db.fetch_one("SELECT id, role, session_version FROM users WHERE id = :id", {"id": uid})
    if not user:
        raise ServiceError(404, "User account not found.")
    next_sv = int(user.get("session_version") or 1) + 1
    now_iso = _now_iso()
    tenant_db.execute(
        "UPDATE users SET session_version = :sv, updated_at = :now WHERE id = :id",
        {"sv": next_sv, "now": now_iso, "id": uid},
    )
    _sync_profile_session_version(tenant_db, tenant_id=tenant_id, user_id=uid, session_version=next_sv)
    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="auth.sessions_revoked",
        resource_type="user",
        resource_id=uid,
        target_role=normalize_role(str(user.get("role") or "")),
        outcome="allowed",
        reason=f"User revoked all other active sessions (session_version -> {next_sv}).",
        metadata={"session_version": next_sv},
    )
    return {"ok": True, "session_version": next_sv}


def list_own_audit_logs(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    limit: int = 50,
) -> list[dict[str, Any]]:
    uid = str(actor.get("sub") or actor.get("id") or "").strip()
    if not uid:
        return []
    safe_tid = _safe_uuid_for_pg(tenant_id) if tenant_db.is_sqlalchemy else str(tenant_id)
    uid_param = _safe_uuid_for_pg(uid) if tenant_db.is_sqlalchemy else str(uid)
    rows = tenant_db.fetch_all(
        """
        SELECT * FROM access_audit_logs
        WHERE tenant_id = :tid
          AND (actor_user_id = :uid_val OR (resource_type = 'user' AND resource_id = :uid_str))
        ORDER BY created_at DESC
        LIMIT :lim
        """,
        {"tid": safe_tid, "uid_val": uid_param, "uid_str": uid, "lim": max(1, min(int(limit), 200))},
    )
    return [dict(r) for r in rows]


def list_partner_registrations(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    include_all: bool = False,
) -> list[dict[str, Any]]:
    """
    Vendor Control Plane: Partner Registrations Queue listing self-registered parties across
    clients, subcontractors, water_sources, and health_facilities.
    """
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="partner_registration.list",
            resource_type="partner_registrations",
            reason="Only Vendor Admin can view the Partner Registrations Queue.",
        )

    items: list[dict[str, Any]] = []
    # Find party admin users created via self-registration (or all party admins)
    users_rows = tenant_db.fetch_all("SELECT * FROM users ORDER BY created_at DESC")
    users_by_client: dict[str, dict[str, Any]] = {}
    users_by_sub: dict[str, dict[str, Any]] = {}
    users_by_src: dict[str, dict[str, Any]] = {}
    users_by_ben: dict[int, dict[str, Any]] = {}
    for u in users_rows:
        if u.get("client_id") and str(u["client_id"]) not in users_by_client:
            users_by_client[str(u["client_id"])] = u
        if u.get("subcontractor_id") and str(u["subcontractor_id"]) not in users_by_sub:
            users_by_sub[str(u["subcontractor_id"])] = u
        if u.get("source_id") and str(u["source_id"]) not in users_by_src:
            users_by_src[str(u["source_id"])] = u
        if u.get("beneficiary_id") is not None and int(u["beneficiary_id"]) not in users_by_ben:
            users_by_ben[int(u["beneficiary_id"])] = u

    def _should_include(onb: str, user_row: Optional[dict[str, Any]]) -> bool:
        if include_all:
            return True
        if onb in ("self_registered", "suspended", "rejected"):
            return True
        if user_row and _as_bool(user_row.get("is_party_admin", False)):
            return True
        return False

    for c in tenant_db.fetch_all("SELECT * FROM clients ORDER BY created_at DESC"):
        cid = str(c["client_id"])
        onb = str(c.get("onboarding_status") or "approved")
        u = users_by_client.get(cid)
        if not _should_include(onb, u):
            continue
        items.append(
            {
                "party_type": "client",
                "portal_role": "client_portal",
                "party_id": cid,
                "code": c.get("client_code"),
                "name": c.get("client_name"),
                "governorate": c.get("governorate") or c.get("hub_fo") or "",
                "detail": c.get("hub_fo") or "",
                "onboarding_status": onb,
                "entity_status": c.get("status") or "active",
                "admin_user_id": str(u["id"]) if u else None,
                "admin_name": u.get("full_name") if u else None,
                "admin_email": u.get("email") if u else c.get("contact_email"),
                "admin_phone": (u.get("phone") if u else None) or c.get("contact_phone"),
                "created_at": str(c.get("created_at") or ""),
            }
        )

    for s in tenant_db.fetch_all("SELECT * FROM subcontractors ORDER BY created_at DESC"):
        sid = str(s["subcontractor_id"])
        onb = str(s.get("onboarding_status") or "approved")
        u = users_by_sub.get(sid)
        if not _should_include(onb, u):
            continue
        items.append(
            {
                "party_type": "subcontractor",
                "portal_role": "subcontractor_portal",
                "party_id": sid,
                "code": s.get("vendor_code"),
                "name": s.get("vendor_name"),
                "governorate": s.get("governorate") or "",
                "detail": f"{int(s.get('truck_count') or 0)} trucks",
                "truck_count": int(s.get("truck_count") or 0),
                "onboarding_status": onb,
                "entity_status": s.get("status") or "active",
                "admin_user_id": str(u["id"]) if u else None,
                "admin_name": (u.get("full_name") if u else None) or s.get("contact_person"),
                "admin_email": u.get("email") if u else None,
                "admin_phone": (u.get("phone") if u else None) or s.get("phone"),
                "created_at": str(s.get("created_at") or ""),
            }
        )

    for ws in tenant_db.fetch_all("SELECT * FROM water_sources ORDER BY created_at DESC"):
        src_id = str(ws["id"])
        onb = str(ws.get("onboarding_status") or "approved")
        u = users_by_src.get(src_id)
        if not _should_include(onb, u):
            continue
        items.append(
            {
                "party_type": "water_source",
                "portal_role": "water_source_portal",
                "party_id": src_id,
                "code": ws.get("code"),
                "name": ws.get("name"),
                "governorate": ws.get("governorate") or "",
                "detail": f"{float(ws.get('daily_capacity_m3') or 0):.1f} m³/day",
                "daily_capacity_m3": float(ws.get("daily_capacity_m3") or 0),
                "onboarding_status": onb,
                "entity_status": ws.get("approval_status") or "pending_test",
                "admin_user_id": str(u["id"]) if u else None,
                "admin_name": (u.get("full_name") if u else None) or ws.get("owner_name"),
                "admin_email": u.get("email") if u else None,
                "admin_phone": (u.get("phone") if u else None) or ws.get("owner_phone"),
                "created_at": str(ws.get("created_at") or ""),
            }
        )

    for hf in tenant_db.fetch_all("SELECT * FROM health_facilities ORDER BY created_at DESC"):
        bid = int(hf["id"])
        onb = str(hf.get("onboarding_status") or "approved")
        u = users_by_ben.get(bid)
        if not _should_include(onb, u):
            continue
        items.append(
            {
                "party_type": "beneficiary",
                "portal_role": "beneficiary_portal",
                "party_id": str(bid),
                "code": hf.get("facility_code") or f"HF-{bid}",
                "name": hf.get("name"),
                "governorate": hf.get("governorate") or hf.get("hub_fo") or "",
                "detail": hf.get("district") or hf.get("destination") or "",
                "linked_client_id": str(hf["client_id"]) if hf.get("client_id") else None,
                "linked_contract_id": str(hf["contract_id"]) if hf.get("contract_id") else None,
                "linked_lta_rate_id": int(hf["lta_rate_id"]) if hf.get("lta_rate_id") is not None else None,
                "onboarding_status": onb,
                "entity_status": "active" if _as_bool(hf.get("is_active", True)) else "inactive",
                "admin_user_id": str(u["id"]) if u else None,
                "admin_name": u.get("full_name") if u else None,
                "admin_email": (u.get("email") if u else None) or hf.get("focal_point_email"),
                "admin_phone": (u.get("phone") if u else None) or hf.get("focal_point_phone"),
                "created_at": str(hf.get("created_at") or ""),
            }
        )

    items.sort(key=lambda x: (0 if x["onboarding_status"] == "self_registered" else 1, x.get("created_at") or ""), reverse=False)
    return items


def review_partner_registration(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    party_type: str,
    party_id: str,
    action: str,
    payload: Optional[Mapping[str, Any]] = None,
) -> dict[str, Any]:
    """
    Vendor Admin governance action on a self-registered partner:
    - action: 'approve' | 'suspend' | 'reject'
    - Supports linking beneficiary facilities to existing clients/contracts/LTA rates,
      approving water sources, and activating/suspending associated partner users.
    """
    ensure_auth_and_invite_schema_upgrades(tenant_db)
    if _actor_role(actor) != "vendor_admin":
        _deny(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="partner_registration.review",
            resource_type="partner_registrations",
            resource_id=party_id,
            reason="Only Vendor Admin can review partner registrations.",
        )

    clean_type = str(party_type or "").strip().lower()
    clean_action = str(action or "").strip().lower()
    if clean_type not in ("client", "subcontractor", "water_source", "beneficiary"):
        raise ServiceError(400, f"Invalid party_type '{party_type}'.")
    if clean_action not in ("approve", "suspend", "reject"):
        raise ServiceError(400, "action must be 'approve', 'suspend', or 'reject'.")

    opts = dict(payload or {})
    now_iso = _now_iso()
    next_onb = {"approve": "approved", "suspend": "suspended", "reject": "rejected"}[clean_action]
    user_status = "active" if clean_action == "approve" else "suspended"
    user_active = clean_action == "approve"
    reason = str(opts.get("reason") or f"Vendor {clean_action}ed {clean_type} registration.").strip()[:400]

    if clean_type == "client":
        row = tenant_db.fetch_one("SELECT * FROM clients WHERE client_id = :id", {"id": party_id})
        if not row:
            raise ServiceError(404, "Client registration not found.")
        c_status = "active" if clean_action == "approve" else ("suspended" if clean_action == "suspend" else "inactive")
        tenant_db.execute(
            "UPDATE clients SET onboarding_status = :onb, status = :st, updated_at = :now WHERE client_id = :id",
            {"onb": next_onb, "st": c_status, "now": now_iso, "id": party_id},
        )
        tenant_db.execute(
            """
            UPDATE users
            SET onboarding_status = :onb, status = :ust, is_active = :uact,
                session_version = session_version + :bump, updated_at = :now
            WHERE client_id = :id AND role IN ('client_portal', 'client', 'client_who')
            """,
            {"onb": next_onb, "ust": user_status, "uact": user_active, "bump": 0 if user_active else 1, "now": now_iso, "id": party_id},
        )
        # Optional: create/link an active contract when approving
        if clean_action == "approve" and opts.get("contract_ref"):
            cref = str(opts["contract_ref"]).strip()[:64]
            cname = str(opts.get("contract_name") or f"{row.get('client_name')} LTA").strip()[:255]
            existing_c = tenant_db.fetch_one(
                "SELECT contract_id FROM contracts WHERE client_id = :cid AND contract_ref = :ref",
                {"cid": party_id, "ref": cref},
            )
            if not existing_c:
                tenant_db.execute(
                    """
                    INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name, currency, status, created_at)
                    VALUES (:id, :tid, :cid, :ref, :name, 'USD', 'active', :now)
                    """,
                    {"id": str(uuid.uuid4()), "tid": str(tenant_id), "cid": party_id, "ref": cref, "name": cname, "now": now_iso},
                )

    elif clean_type == "subcontractor":
        row = tenant_db.fetch_one("SELECT * FROM subcontractors WHERE subcontractor_id = :id", {"id": party_id})
        if not row:
            raise ServiceError(404, "Subcontractor registration not found.")
        s_status = "active" if clean_action == "approve" else ("suspended" if clean_action == "suspend" else "inactive")
        tenant_db.execute(
            "UPDATE subcontractors SET onboarding_status = :onb, status = :st, updated_at = :now WHERE subcontractor_id = :id",
            {"onb": next_onb, "st": s_status, "now": now_iso, "id": party_id},
        )
        tenant_db.execute(
            """
            UPDATE users
            SET onboarding_status = :onb, status = :ust, is_active = :uact,
                session_version = session_version + :bump, updated_at = :now
            WHERE subcontractor_id = :id AND role IN ('subcontractor_portal', 'subcontractor')
            """,
            {"onb": next_onb, "ust": user_status, "uact": user_active, "bump": 0 if user_active else 1, "now": now_iso, "id": party_id},
        )

    elif clean_type == "water_source":
        row = tenant_db.fetch_one("SELECT * FROM water_sources WHERE id = :id", {"id": party_id})
        if not row:
            raise ServiceError(404, "Water source registration not found.")
        ws_status = "approved" if clean_action == "approve" else ("suspended" if clean_action == "suspend" else "rejected")
        permit = str(opts.get("authority_approval_no") or row.get("authority_approval_no") or "").strip()[:120] or None
        tenant_db.execute(
            """
            UPDATE water_sources
            SET onboarding_status = :onb, approval_status = :st, authority_approval_no = :permit, updated_at = :now
            WHERE id = :id
            """,
            {"onb": next_onb, "st": ws_status, "permit": permit, "now": now_iso, "id": party_id},
        )
        tenant_db.execute(
            """
            UPDATE users
            SET onboarding_status = :onb, status = :ust, is_active = :uact,
                session_version = session_version + :bump, updated_at = :now
            WHERE source_id = :id AND role = 'water_source_portal'
            """,
            {"onb": next_onb, "ust": user_status, "uact": user_active, "bump": 0 if user_active else 1, "now": now_iso, "id": party_id},
        )

    elif clean_type == "beneficiary":
        bid = int(party_id)
        row = tenant_db.fetch_one("SELECT * FROM health_facilities WHERE id = :id", {"id": bid})
        if not row:
            raise ServiceError(404, "Beneficiary facility registration not found.")
        link_client_id = str(opts.get("client_id") or row.get("client_id") or "").strip() or None
        link_contract_id = str(opts.get("contract_id") or row.get("contract_id") or "").strip() or None
        link_lta_rate_id = (
            int(opts["lta_rate_id"])
            if opts.get("lta_rate_id") not in (None, "")
            else (int(row["lta_rate_id"]) if row.get("lta_rate_id") is not None else None)
        )
        hf_active = clean_action == "approve"
        tenant_db.execute(
            """
            UPDATE health_facilities
            SET onboarding_status = :onb, is_active = :act,
                client_id = :cid, contract_id = :ctid, lta_rate_id = :lid
            WHERE id = :id
            """,
            {"onb": next_onb, "act": hf_active, "cid": link_client_id, "ctid": link_contract_id, "lid": link_lta_rate_id, "id": bid},
        )
        if _table_exists_portable(tenant_db, "beneficiaries_hf"):
            bhf_status = "active" if hf_active else ("suspended" if clean_action == "suspend" else "inactive")
            tenant_db.execute(
                """
                UPDATE beneficiaries_hf
                SET onboarding_status = :onb, status = :st, client_id = :cid, updated_at = :now
                WHERE facility_id = :id
                """,
                {"onb": next_onb, "st": bhf_status, "cid": link_client_id, "now": now_iso, "id": bid},
            )
        tenant_db.execute(
            """
            UPDATE users
            SET onboarding_status = :onb, status = :ust, is_active = :uact,
                client_id = COALESCE(:cid, client_id),
                session_version = session_version + :bump, updated_at = :now
            WHERE beneficiary_id = :id AND role = 'beneficiary_portal'
            """,
            {"onb": next_onb, "ust": user_status, "uact": user_active, "cid": link_client_id, "bump": 0 if user_active else 1, "now": now_iso, "id": bid},
        )

    tenant_db.commit()
    log_access_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action=f"partner_registration.{clean_action}d",
        resource_type=clean_type,
        resource_id=str(party_id),
        outcome="allowed",
        reason=reason,
        metadata={"party_type": clean_type, "party_id": str(party_id), "onboarding_status": next_onb, "links": opts},
    )
    return {
        "ok": True,
        "party_type": clean_type,
        "party_id": str(party_id),
        "onboarding_status": next_onb,
        "action": clean_action,
    }
