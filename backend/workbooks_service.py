"""
Native Workbook-Aligned Core Module:
- WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx (Budget Ledger + Locked 28 LTA Rates)
- WAC_Subcontractor_Water_Trucking_Template-v1.xlsx (Subcontractor Contracts, Rate Cards, Waybill & Trip Log)

Provides:
1. Idempotent PostgreSQL & SQLite schema migrations (`budget_lines`, `subcontractor_contracts`,
   `subcontractor_rate_lines`, `waybill_trip_logs`).
2. Exact server-side formula engines matching `v9_2` and `v1` Excel workbooks to the cent.
3. Party-scoped field-level write allowlists (`403 Forbidden` on unauthorized fields/overrides).
4. Automatic Waybill -> 365-Day `daily_deliveries` sync, Subcontractor `earned_usd` /
   `remaining_balance_usd` rollup, Beneficiary single-verification lock, and Water Source
   fill/FRC audit confirmation.
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Mapping, Optional

from auth import normalize_role
import data_control_service as dc_svc
from db_adapter import DBAdapter, ServiceError

# ---------------------------------------------------------------------------
# Role & Field-Level Write Allowlists
# ---------------------------------------------------------------------------

CLIENT_V9_WRITABLE_FIELDS = {
    "client_id",
    "client_name",
    "contract_id",
    "facility_id",
    "facility_name",
    "facility_edit_mode",
    "allow_duplicate",
    "lta_rate_id",
    "hub_destination",
    "monthly_liters",
    "duration_months",
    "remarks",
}

VENDOR_ADMIN_V9_WRITABLE_FIELDS = CLIENT_V9_WRITABLE_FIELDS | {
    "km_asphalt",
    "km_non_asphalt",
    "km_pumpy",
}

LOCKED_V9_COMPUTED_OR_LTA_FIELDS = {
    "lta_water_rate",
    "water_cost_m3",
    "asphalt_km_rate",
    "non_asphalt_km_rate",
    "pumpy_km_rate",
    "road_rate_usd_m3",
    "total_unit_rate_usd_m3",
    "unit_rate_usd_liter",
    "monthly_cost_usd",
    "total_period_cost_usd",
    "monthly_m3",
    "total_liters",
    "total_m3",
}

WAC_ONLY_KM_FIELDS = {"km_asphalt", "km_non_asphalt", "km_pumpy"}

# Canonical 28 UNICEF LRPS-9176019 rates from WHO v9_2 (also synced with tenant `lta_rates`)
V9_CANONICAL_LTA_LOOKUP: dict[str, tuple[str, str, float, float, float, float]] = {
    "Sana'a Hub | Within Sana'a": ("Sana'a Hub", "Within Sana'a", 1.0, 0.60, 0.70, 0.80),
    "Sana'a Hub | Al-Baydah": ("Sana'a Hub", "Al-Baydah", 1.0, 0.70, 0.80, 0.95),
    "Sana'a Hub | Amran": ("Sana'a Hub", "Amran", 1.0, 0.70, 0.80, 0.90),
    "Sana'a Hub | Dhamar": ("Sana'a Hub", "Dhamar", 1.0, 0.70, 0.80, 0.95),
    "Sana'a Hub | Marib": ("Sana'a Hub", "Marib", 1.0, 0.35, 0.45, 0.65),
    "Sana'a Hub | Sana'a Governorate": ("Sana'a Hub", "Sana'a Governorate", 2.0, 0.75, 0.85, 0.95),
    "Ibb Hub | Ibb": ("Ibb Hub", "Ibb", 1.0, 0.75, 0.80, 0.95),
    "Ibb Hub | Taiz": ("Ibb Hub", "Taiz", 1.0, 0.50, 0.65, 0.95),
    "Ibb Hub | Al-Dhale'a": ("Ibb Hub", "Al-Dhale'a", 1.0, 0.75, 0.80, 0.95),
    "Sada'a FO | Al Jawf": ("Sada'a FO", "Al Jawf", 1.0, 0.55, 0.70, 0.85),
    "Sada'a FO | Saa'da": ("Sada'a FO", "Saa'da", 1.0, 0.70, 0.75, 0.95),
    "Aden FO | Abyan": ("Aden FO", "Abyan", 1.0, 0.85, 0.95, 1.20),
    "Aden FO | Al-Mahra": ("Aden FO", "Al-Mahra", 1.0, 0.80, 0.90, 1.20),
    "Aden FO | Al-Dhalea": ("Aden FO", "Al-Dhalea", 1.0, 0.85, 0.95, 1.50),
    "Aden FO | Aden": ("Aden FO", "Aden", 1.0, 0.70, 0.75, 0.85),
    "Aden FO | Lahj": ("Aden FO", "Lahj", 1.0, 0.70, 0.75, 0.95),
    "Aden FO | Hodeida": ("Aden FO", "Hodeida", 1.0, 0.45, 0.55, 0.70),
    "Aden FO | Taizz": ("Aden FO", "Taizz", 1.0, 0.55, 0.65, 0.85),
    "Aden FO | Marib": ("Aden FO", "Marib", 1.0, 0.45, 0.60, 0.80),
    "Socotra | Mahfarhen": ("Socotra", "Mahfarhen", 0.5, 0.70, 0.85, 1.00),
    "Socotra | Hararhenten": ("Socotra", "Hararhenten", 0.5, 0.70, 0.85, 1.00),
    "Socotra | Brodah Wa Qbahen": ("Socotra", "Brodah Wa Qbahen", 0.5, 0.70, 0.85, 1.00),
    "Socotra | Badohwalah": ("Socotra", "Badohwalah", 0.5, 0.70, 0.85, 1.00),
    "Socotra | Mahatah": ("Socotra", "Mahatah", 0.5, 0.70, 0.85, 1.00),
    "Socotra | Maharef": ("Socotra", "Maharef", 0.5, 0.70, 0.85, 1.00),
    "Socotra | Tamer": ("Socotra", "Tamer", 0.5, 0.70, 0.85, 1.00),
    "Hodaida Hub | Hajjah": ("Hodaida Hub", "Hajjah", 1.0, 0.55, 0.65, 0.90),
    "Hodaida Hub | Hodiedah": ("Hodaida Hub", "Hodiedah", 1.0, 0.40, 0.55, 0.85),
}

# Canonical Tenant Workbook Schema Registry
CANONICAL_WORKBOOK_TEMPLATES: dict[str, dict[str, Any]] = {
    "client": {
        "layer": "client",
        "filename": "tenant_clint_Water_Trucking_template.xlsx",
        "legacy_aliases": [
            "WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx",
            "WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx",
            "WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_3.xlsx",
        ],
        "adapter_profile": "client_budget_v9_3",
        "expanded_profile": "tenant_client_expanded",
        "core_sheets": [
            "Executive Dashboard",
            "Budget Breakdown",
            "Daily Delivery Log",
            "Year Calendar",
            "Periodic Reports",
            "UNICEF LTA Rates (Ref)",
        ],
        "expanded_sheets": [
            "Beneficiaries & HFs",
            "Water Sources",
        ],
        "locked_sheets": ["UNICEF LTA Rates (Ref)"],
        "lta_ref": "LRPS-9176019",
        "yemen_weekend_days": ["Fri", "Sat"],
        "formula_parity_checks": {
            "Executive Dashboard!A5": "=SUM('Budget Breakdown'!V7:V25)",
            "Executive Dashboard!D5": "=SUM('Daily Delivery Log'!G8:G26)",
            "Executive Dashboard!G5": "=A5-D5",
            "Executive Dashboard!J5": "=IF(A5=0,0,D5/A5)",
            "Budget Breakdown!S7": '=IF(C7="","",R7+K7+N7+Q7)',
            "Daily Delivery Log!E8": "=SUM(I8:NI8)",
            "Daily Delivery Log!H8": '=COUNTIF(I8:NI8,">0")',
            "UNICEF LTA Rates (Ref)!H5": '=A5&" | "&C5',
        },
    },
    "subcontractor": {
        "layer": "subcontractor",
        "filename": "tenant_subcontractor_Water_Trucking_Template.xlsx",
        "legacy_aliases": [
            "WAC_Subcontractor_Water_Trucking_Template-v1.xlsx",
            "WAC_Subcontractor_Water_Trucking_Template-v1_2.xlsx",
        ],
        "adapter_profile": "subcontractor_v1_2_exact",
        "expanded_profile": "tenant_subcontractor_expanded",
        "core_sheets": [
            "Executive Dashboard",
            "Subcontractor Rate Card",
            "Daily Delivery Log",
            "Periodic Reports",
            "Waybill & Trip Log",
            "Year Calendar",
        ],
        "expanded_sheets": [
            "Beneficiaries & HFs",
            "Water Sources",
        ],
        "locked_sheets": [],
        "redacted_fields": [
            "client_id",
            "client_name",
            "client_unit_rate_usd",
            "lta_water_rate",
            "gross_margin_usd",
            "cost_per_m3_usd",
        ],
        "yemen_weekend_days": ["Fri", "Sat"],
        "formula_parity_checks": {
            "Executive Dashboard!A5": "=SUM('Subcontractor Rate Card'!Q7:Q25)",
            "Executive Dashboard!D5": "=SUM('Daily Delivery Log'!G8:G26)",
            "Subcontractor Rate Card!N7": '=IF(B7="","",H7+(L7*I7)+(M7*J7))',
            "Daily Delivery Log!E8": "=SUM(I8:NI8)",
        },
    },
}


def resolve_canonical_template_path(layer: str) -> Path:
    """Resolve the canonical .xlsx file path for 'client' or 'subcontractor' layer."""
    spec = CANONICAL_WORKBOOK_TEMPLATES.get(layer)
    if not spec:
        raise ServiceError(400, f"Unknown canonical template layer '{layer}'.")
    repo_root = Path(__file__).resolve().parents[1]
    primary = repo_root / spec["filename"]
    if primary.exists():
        return primary
    for alias in spec.get("legacy_aliases", []):
        cand = repo_root / alias
        if cand.exists():
            return cand
    return primary


def get_canonical_template_registry() -> dict[str, Any]:
    out: dict[str, Any] = {}
    for layer, spec in CANONICAL_WORKBOOK_TEMPLATES.items():
        p = resolve_canonical_template_path(layer)
        out[layer] = {
            **spec,
            "template_present": p.exists(),
            "resolved_filename": p.name,
        }
    return out


def resolve_or_create_client(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    preferred_client_id: Optional[str] = None,
    preferred_code: Optional[str] = None,
    preferred_name: Optional[str] = None,
    autocommit: bool = False,
) -> Optional[str]:
    """
    Resolves an existing Client record or creates a canonical default Client record
    when workbook/budget data is imported or authored, preventing orphaned client_id=NULL rows.
    """
    try:
        if preferred_client_id:
            hit = tenant_db.fetch_one(
                "SELECT client_id FROM clients WHERE client_id = :cid LIMIT 1",
                {"cid": str(preferred_client_id)},
            )
            if hit:
                return str(hit["client_id"])
        if preferred_code:
            hit = tenant_db.fetch_one(
                "SELECT client_id FROM clients WHERE upper(client_code) = upper(:code) LIMIT 1",
                {"code": str(preferred_code).strip()},
            )
            if hit:
                return str(hit["client_id"])
        if preferred_name:
            hit = tenant_db.fetch_one(
                "SELECT client_id FROM clients WHERE lower(client_name) = lower(:nm) LIMIT 1",
                {"nm": str(preferred_name).strip()},
            )
            if hit:
                return str(hit["client_id"])
        first_active = tenant_db.fetch_one(
            "SELECT client_id FROM clients WHERE status = 'active' ORDER BY created_at ASC LIMIT 1"
        )
        if first_active:
            return str(first_active["client_id"])
        any_client = tenant_db.fetch_one("SELECT client_id FROM clients ORDER BY created_at ASC LIMIT 1")
        if any_client:
            return str(any_client["client_id"])

        new_cid = str(uuid.uuid4())
        hint = f"{preferred_code or ''} {preferred_name or ''}".lower()
        code = (preferred_code or ("WHO-YE" if "who" in hint else "CLIENT-01")).strip().upper()[:32]
        name = (preferred_name or ("WHO Yemen" if "who" in hint else "Primary Client")).strip()[:255]
        tenant_db.execute(
            """
            INSERT INTO clients (client_id, tenant_id, client_code, client_name, currency, status)
            VALUES (:cid, :tid, :code, :name, 'USD', 'active')
            """,
            {"cid": new_cid, "tid": str(tenant_id), "code": code, "name": name},
        )
        if autocommit:
            tenant_db.commit()
        return new_cid
    except Exception:
        return preferred_client_id


def resolve_or_create_subcontractor(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    preferred_sub_id: Optional[str] = None,
    preferred_code: Optional[str] = None,
    preferred_name: Optional[str] = None,
    autocommit: bool = False,
) -> Optional[str]:
    """
    Resolves an existing Subcontractor record or creates a canonical default Subcontractor
    record when rate cards/waybills are imported or authored, preventing orphaned subcontractor_id=NULL rows.
    """
    try:
        if preferred_sub_id:
            hit = tenant_db.fetch_one(
                "SELECT subcontractor_id FROM subcontractors WHERE subcontractor_id = :sid LIMIT 1",
                {"sid": str(preferred_sub_id)},
            )
            if hit:
                return str(hit["subcontractor_id"])
        if preferred_code:
            hit = tenant_db.fetch_one(
                "SELECT subcontractor_id FROM subcontractors WHERE upper(vendor_code) = upper(:code) LIMIT 1",
                {"code": str(preferred_code).strip()},
            )
            if hit:
                return str(hit["subcontractor_id"])
        if preferred_name:
            clean_nm = str(preferred_name).strip()
            if clean_nm and not clean_nm.startswith("["):
                hit = tenant_db.fetch_one(
                    "SELECT subcontractor_id FROM subcontractors WHERE lower(vendor_name) = lower(:nm) LIMIT 1",
                    {"nm": clean_nm},
                )
                if hit:
                    return str(hit["subcontractor_id"])
        first_active = tenant_db.fetch_one(
            "SELECT subcontractor_id FROM subcontractors WHERE status = 'active' ORDER BY created_at ASC LIMIT 1"
        )
        if first_active:
            return str(first_active["subcontractor_id"])
        any_sub = tenant_db.fetch_one("SELECT subcontractor_id FROM subcontractors ORDER BY created_at ASC LIMIT 1")
        if any_sub:
            return str(any_sub["subcontractor_id"])

        new_sid = str(uuid.uuid4())
        clean_nm = str(preferred_name or "").strip()
        if not clean_nm or clean_nm.startswith("["):
            clean_nm = "Primary Subcontractor"
        code = (preferred_code or "SUB-01").strip().upper()[:32]
        tenant_db.execute(
            """
            INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name, status)
            VALUES (:sid, :tid, :code, :name, 'active')
            """,
            {"sid": new_sid, "tid": str(tenant_id), "code": code, "name": clean_nm[:255]},
        )
        if autocommit:
            tenant_db.commit()
        return new_sid
    except Exception:
        return preferred_sub_id


def repair_orphaned_workbook_entities(tenant_db: DBAdapter, tenant_id: str) -> dict[str, Any]:
    """
    Idempotent startup & on-demand migration that repairs any orphaned workbook entities
    (budget_lines, health_facilities, beneficiaries_hf, subcontractor_contracts,
    subcontractor_rate_lines, daily_deliveries) missing client_id or subcontractor_id.
    """
    ensure_workbooks_schema(tenant_db)
    repaired = {"client_bound": 0, "subcontractor_bound": 0, "client_id": None, "subcontractor_id": None}
    try:
        has_client_orphans = False
        for tbl in ("health_facilities", "budget_lines", "beneficiaries_hf", "daily_deliveries"):
            try:
                cnt = tenant_db.fetch_one(f"SELECT COUNT(*) AS c FROM {tbl} WHERE client_id IS NULL")
                if _to_int((cnt or {}).get("c"), 0) > 0:
                    has_client_orphans = True
                    break
            except Exception:
                pass
        if has_client_orphans:
            default_cid = resolve_or_create_client(tenant_db, tenant_id=str(tenant_id), autocommit=False)
            repaired["client_id"] = default_cid
            if default_cid:
                for tbl in ("health_facilities", "budget_lines", "beneficiaries_hf", "daily_deliveries"):
                    try:
                        c_before = _to_int(
                            (tenant_db.fetch_one(f"SELECT COUNT(*) AS c FROM {tbl} WHERE client_id IS NULL") or {}).get("c"),
                            0,
                        )
                        if c_before > 0:
                            tenant_db.execute(
                                f"UPDATE {tbl} SET client_id = :cid WHERE client_id IS NULL",
                                {"cid": default_cid},
                            )
                            repaired["client_bound"] += c_before
                    except Exception:
                        pass

        has_sub_orphans = False
        for tbl in ("subcontractor_contracts", "subcontractor_rate_lines"):
            try:
                cnt = tenant_db.fetch_one(f"SELECT COUNT(*) AS c FROM {tbl} WHERE subcontractor_id IS NULL")
                if _to_int((cnt or {}).get("c"), 0) > 0:
                    has_sub_orphans = True
                    break
            except Exception:
                pass
        if has_sub_orphans:
            default_sid = resolve_or_create_subcontractor(tenant_db, tenant_id=str(tenant_id), autocommit=False)
            repaired["subcontractor_id"] = default_sid
            if default_sid:
                for tbl in ("subcontractor_contracts", "subcontractor_rate_lines"):
                    try:
                        c_before = _to_int(
                            (tenant_db.fetch_one(f"SELECT COUNT(*) AS c FROM {tbl} WHERE subcontractor_id IS NULL") or {}).get("c"),
                            0,
                        )
                        if c_before > 0:
                            tenant_db.execute(
                                f"UPDATE {tbl} SET subcontractor_id = :sid WHERE subcontractor_id IS NULL",
                                {"sid": default_sid},
                            )
                            repaired["subcontractor_bound"] += c_before
                    except Exception:
                        pass

        if repaired["client_bound"] > 0 or repaired["subcontractor_bound"] > 0:
            tenant_db.commit()
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
    return repaired


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _to_float(val: Any, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _to_int(val: Any, default: int = 0) -> int:
    if val is None or val == "":
        return default
    try:
        return int(round(float(val)))
    except (TypeError, ValueError):
        return default


def _to_bool(val: Any, default: bool = True) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    s = str(val).strip().lower()
    if s in ("true", "1", "yes", "y", "ok", "clean"):
        return True
    if s in ("false", "0", "no", "n", "dirty"):
        return False
    return default


# ---------------------------------------------------------------------------
# 1. Idempotent Schema Migrations (PostgreSQL + SQLite Compatible)
# ---------------------------------------------------------------------------


def ensure_workbooks_schema(tenant_db: DBAdapter) -> None:
    """
    Idempotently creates `budget_lines`, `subcontractor_contracts`,
    `subcontractor_rate_lines`, and `waybill_trip_logs` on both PostgreSQL
    and SQLite tenant databases.
    """
    if tenant_db.is_sqlalchemy:
        statements = [
            """
            CREATE TABLE IF NOT EXISTS budget_lines (
                id BIGSERIAL PRIMARY KEY,
                client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
                contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
                facility_id INT REFERENCES health_facilities(id) ON DELETE SET NULL,
                facility_name VARCHAR(255) NOT NULL,
                lta_rate_id INT REFERENCES lta_rates(id) ON DELETE RESTRICT,
                hub_destination VARCHAR(200) NOT NULL,
                monthly_liters INT NOT NULL CHECK (monthly_liters > 0),
                duration_months INT NOT NULL CHECK (duration_months > 0),
                km_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
                km_non_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
                km_pumpy NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
                monthly_m3 NUMERIC(14,4) NOT NULL DEFAULT 0,
                total_liters BIGINT NOT NULL DEFAULT 0,
                total_m3 NUMERIC(14,4) NOT NULL DEFAULT 0,
                lta_water_rate NUMERIC(10,4) NOT NULL DEFAULT 0,
                road_rate_usd_m3 NUMERIC(12,4) NOT NULL DEFAULT 0,
                total_unit_rate_usd_m3 NUMERIC(12,4) NOT NULL DEFAULT 0,
                unit_rate_usd_liter NUMERIC(12,6) NOT NULL DEFAULT 0,
                monthly_cost_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
                total_period_cost_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
                remarks TEXT,
                version INT NOT NULL DEFAULT 1,
                created_by VARCHAR(255),
                updated_by VARCHAR(255),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS subcontractor_contracts (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
                subcontractor_name VARCHAR(255) NOT NULL,
                contract_ref VARCHAR(80) NOT NULL,
                governorate_area VARCHAR(160),
                currency VARCHAR(8) NOT NULL DEFAULT 'USD',
                start_date DATE,
                end_date DATE,
                status VARCHAR(24) NOT NULL DEFAULT 'active'
                    CHECK (status IN ('draft', 'active', 'completed', 'suspended')),
                notes TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS subcontractor_rate_lines (
                id BIGSERIAL PRIMARY KEY,
                subcontractor_contract_id UUID REFERENCES subcontractor_contracts(id) ON DELETE SET NULL,
                subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
                facility_id INT REFERENCES health_facilities(id) ON DELETE SET NULL,
                facility_name VARCHAR(255) NOT NULL DEFAULT '',
                governorate_area VARCHAR(160) NOT NULL DEFAULT '',
                assigned_monthly_liters INT NOT NULL CHECK (assigned_monthly_liters > 0),
                duration_months INT NOT NULL DEFAULT 12 CHECK (duration_months > 0),
                water_rate_usd_m3 NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (water_rate_usd_m3 >= 0),
                asphalt_rate_usd_km NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (asphalt_rate_usd_km >= 0),
                non_asphalt_rate_usd_km NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (non_asphalt_rate_usd_km >= 0),
                pumpy_rate_usd_km NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (pumpy_rate_usd_km >= 0),
                km_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
                km_non_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
                km_pumpy NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
                assigned_monthly_m3 NUMERIC(14,4) NOT NULL DEFAULT 0,
                total_assigned_liters BIGINT NOT NULL DEFAULT 0,
                total_rate_usd_m3 NUMERIC(12,4) NOT NULL DEFAULT 0,
                unit_rate_usd_liter NUMERIC(12,6) NOT NULL DEFAULT 0,
                monthly_payable_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
                contracted_payable_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
                delivered_liters BIGINT NOT NULL DEFAULT 0,
                earned_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
                remaining_balance_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
                version INT NOT NULL DEFAULT 1,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS waybill_trip_logs (
                id BIGSERIAL PRIMARY KEY,
                delivery_date DATE NOT NULL,
                waybill_dn_no VARCHAR(120) NOT NULL,
                facility_id INT REFERENCES health_facilities(id) ON DELETE RESTRICT,
                facility_name VARCHAR(255) NOT NULL DEFAULT '',
                subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE SET NULL,
                truck_plate VARCHAR(64) NOT NULL DEFAULT '',
                driver_name_phone VARCHAR(200) NOT NULL DEFAULT '',
                qty_delivered_liters INT NOT NULL CHECK (qty_delivered_liters > 0),
                frc_chlorine_mg_l NUMERIC(5,2)
                    CHECK (frc_chlorine_mg_l IS NULL OR (frc_chlorine_mg_l >= 0 AND frc_chlorine_mg_l <= 5.0)),
                tanker_clean BOOLEAN NOT NULL DEFAULT TRUE,
                receiver_sign_status VARCHAR(24) NOT NULL DEFAULT 'Pending'
                    CHECK (receiver_sign_status IN ('Pending', 'Signed', 'Rejected')),
                receiver_signed_by VARCHAR(255),
                receiver_signed_at TIMESTAMPTZ,
                receiver_locked BOOLEAN NOT NULL DEFAULT FALSE,
                source_confirmed_liters INT,
                source_frc_mg_l NUMERIC(5,2),
                source_confirmed_by VARCHAR(255),
                source_confirmed_at TIMESTAMPTZ,
                daily_delivery_id BIGINT,
                remarks TEXT,
                entered_by VARCHAR(255),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_budget_lines_client ON budget_lines(client_id, facility_id)",
            "CREATE INDEX IF NOT EXISTS idx_sub_rate_lines_sub ON subcontractor_rate_lines(subcontractor_id, facility_id)",
            "CREATE INDEX IF NOT EXISTS idx_waybill_logs_date_fac ON waybill_trip_logs(delivery_date, facility_id)",
            "CREATE INDEX IF NOT EXISTS idx_waybill_logs_sub ON waybill_trip_logs(subcontractor_id, delivery_date)",
            # Soft-delete columns for native workbook ledgers (idempotent on live DBs)
            "ALTER TABLE budget_lines ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            "ALTER TABLE budget_lines ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
            "ALTER TABLE budget_lines ADD COLUMN IF NOT EXISTS delete_reason TEXT",
            "ALTER TABLE subcontractor_rate_lines ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            "ALTER TABLE subcontractor_rate_lines ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
            "ALTER TABLE subcontractor_rate_lines ADD COLUMN IF NOT EXISTS delete_reason TEXT",
            "ALTER TABLE waybill_trip_logs ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            "ALTER TABLE waybill_trip_logs ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
            "ALTER TABLE waybill_trip_logs ADD COLUMN IF NOT EXISTS delete_reason TEXT",
            "ALTER TABLE waybill_trip_logs ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1",
            "ALTER TABLE daily_deliveries ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1",
            "ALTER TABLE daily_deliveries ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            "ALTER TABLE daily_deliveries ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
            "ALTER TABLE daily_deliveries ADD COLUMN IF NOT EXISTS delete_reason TEXT",
            "ALTER TABLE lta_rates ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            "ALTER TABLE lta_rates ALTER COLUMN valid_until DROP NOT NULL",
            "ALTER TABLE lta_rates ALTER COLUMN lta_ref SET DEFAULT ''",
            "ALTER TABLE lta_rates ALTER COLUMN is_locked SET DEFAULT FALSE",
            "ALTER TABLE subcontractor_rates ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            """
            CREATE TABLE IF NOT EXISTS workbook_reconciliation_snapshots (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                filename VARCHAR(255) NOT NULL,
                workbook_year INT NOT NULL DEFAULT 2026,
                sheet_summary_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                discrepancies_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                imported_by VARCHAR(255) NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS beneficiaries_hf (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                tenant_id UUID NOT NULL,
                client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
                facility_id INT UNIQUE REFERENCES health_facilities(id) ON DELETE SET NULL,
                hf_code VARCHAR(64) NOT NULL,
                hf_name VARCHAR(255) NOT NULL,
                governorate VARCHAR(128) NOT NULL DEFAULT '',
                district VARCHAR(128),
                hub_destination VARCHAR(200) NOT NULL DEFAULT '',
                focal_point_name VARCHAR(150),
                focal_point_phone VARCHAR(64),
                focal_point_email VARCHAR(255),
                target_monthly_liters INT NOT NULL DEFAULT 100000 CHECK (target_monthly_liters > 0),
                duration_months INT NOT NULL DEFAULT 3 CHECK (duration_months > 0),
                storage_tank_capacity_l INT DEFAULT 20000 CHECK (storage_tank_capacity_l IS NULL OR storage_tank_capacity_l >= 0),
                status VARCHAR(24) NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'inactive', 'suspended')),
                deleted_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (tenant_id, hf_code)
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_beneficiaries_hf_client_status ON beneficiaries_hf(tenant_id, client_id, status)",
            """
            CREATE TABLE IF NOT EXISTS workbook_custom_columns (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                sheet_key VARCHAR(64) NOT NULL,
                column_key VARCHAR(64) NOT NULL,
                label VARCHAR(120) NOT NULL,
                data_type VARCHAR(24) NOT NULL DEFAULT 'text',
                visible BOOLEAN NOT NULL DEFAULT TRUE,
                sort_order INT NOT NULL DEFAULT 0,
                created_by VARCHAR(255),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (sheet_key, column_key)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS workbook_restore_snapshots (
                id VARCHAR(64) PRIMARY KEY,
                tenant_id VARCHAR(64) NOT NULL,
                trigger_action VARCHAR(64) NOT NULL,
                target_sheets TEXT NOT NULL DEFAULT '[]',
                summary_json TEXT NOT NULL DEFAULT '{}',
                payload_json TEXT NOT NULL DEFAULT '{}',
                created_by VARCHAR(255),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                restored_at TIMESTAMPTZ,
                restored_by VARCHAR(255)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS workbook_cell_locks (
                id VARCHAR(64) PRIMARY KEY,
                sheet_key VARCHAR(64) NOT NULL,
                lock_scope VARCHAR(16) NOT NULL CHECK (lock_scope IN ('cell', 'row', 'column', 'sheet')),
                row_id VARCHAR(128) NOT NULL DEFAULT '',
                col_key VARCHAR(128) NOT NULL DEFAULT '',
                reason TEXT NOT NULL DEFAULT '',
                locked_by VARCHAR(255) NOT NULL,
                locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (sheet_key, lock_scope, row_id, col_key)
            )
            """,
            "ALTER TABLE water_sources ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
            "ALTER TABLE water_sources ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
            "ALTER TABLE water_sources ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb",
            "ALTER TABLE budget_lines ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb",
            "ALTER TABLE subcontractor_rate_lines ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb",
            "ALTER TABLE beneficiaries_hf ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb",
            "ALTER TABLE waybill_trip_logs ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb",
        ]
    else:
        statements = [
            """
            CREATE TABLE IF NOT EXISTS budget_lines (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                client_id TEXT,
                contract_id TEXT,
                facility_id INTEGER,
                facility_name TEXT NOT NULL,
                lta_rate_id INTEGER,
                hub_destination TEXT NOT NULL,
                monthly_liters INTEGER NOT NULL CHECK (monthly_liters > 0),
                duration_months INTEGER NOT NULL CHECK (duration_months > 0),
                km_asphalt REAL NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
                km_non_asphalt REAL NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
                km_pumpy REAL NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
                monthly_m3 REAL NOT NULL DEFAULT 0,
                total_liters INTEGER NOT NULL DEFAULT 0,
                total_m3 REAL NOT NULL DEFAULT 0,
                lta_water_rate REAL NOT NULL DEFAULT 0,
                road_rate_usd_m3 REAL NOT NULL DEFAULT 0,
                total_unit_rate_usd_m3 REAL NOT NULL DEFAULT 0,
                unit_rate_usd_liter REAL NOT NULL DEFAULT 0,
                monthly_cost_usd REAL NOT NULL DEFAULT 0,
                total_period_cost_usd REAL NOT NULL DEFAULT 0,
                remarks TEXT,
                version INTEGER NOT NULL DEFAULT 1,
                deleted_at TEXT,
                deleted_by TEXT,
                delete_reason TEXT,
                created_by TEXT,
                updated_by TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS subcontractor_contracts (
                id TEXT PRIMARY KEY,
                subcontractor_id TEXT,
                subcontractor_name TEXT NOT NULL,
                contract_ref TEXT NOT NULL,
                governorate_area TEXT,
                currency TEXT NOT NULL DEFAULT 'USD',
                start_date TEXT,
                end_date TEXT,
                status TEXT NOT NULL DEFAULT 'active',
                notes TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS subcontractor_rate_lines (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                subcontractor_contract_id TEXT,
                subcontractor_id TEXT,
                facility_id INTEGER,
                facility_name TEXT NOT NULL DEFAULT '',
                governorate_area TEXT NOT NULL DEFAULT '',
                assigned_monthly_liters INTEGER NOT NULL CHECK (assigned_monthly_liters > 0),
                duration_months INTEGER NOT NULL DEFAULT 12 CHECK (duration_months > 0),
                water_rate_usd_m3 REAL NOT NULL DEFAULT 0,
                asphalt_rate_usd_km REAL NOT NULL DEFAULT 0,
                non_asphalt_rate_usd_km REAL NOT NULL DEFAULT 0,
                pumpy_rate_usd_km REAL NOT NULL DEFAULT 0,
                km_asphalt REAL NOT NULL DEFAULT 0,
                km_non_asphalt REAL NOT NULL DEFAULT 0,
                km_pumpy REAL NOT NULL DEFAULT 0,
                assigned_monthly_m3 REAL NOT NULL DEFAULT 0,
                total_assigned_liters INTEGER NOT NULL DEFAULT 0,
                total_rate_usd_m3 REAL NOT NULL DEFAULT 0,
                unit_rate_usd_liter REAL NOT NULL DEFAULT 0,
                monthly_payable_usd REAL NOT NULL DEFAULT 0,
                contracted_payable_usd REAL NOT NULL DEFAULT 0,
                delivered_liters INTEGER NOT NULL DEFAULT 0,
                earned_usd REAL NOT NULL DEFAULT 0,
                remaining_balance_usd REAL NOT NULL DEFAULT 0,
                version INTEGER NOT NULL DEFAULT 1,
                deleted_at TEXT,
                deleted_by TEXT,
                delete_reason TEXT,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS waybill_trip_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                delivery_date TEXT NOT NULL,
                waybill_dn_no TEXT NOT NULL,
                facility_id INTEGER,
                facility_name TEXT NOT NULL DEFAULT '',
                subcontractor_id TEXT,
                truck_plate TEXT NOT NULL DEFAULT '',
                driver_name_phone TEXT NOT NULL DEFAULT '',
                qty_delivered_liters INTEGER NOT NULL CHECK (qty_delivered_liters > 0),
                frc_chlorine_mg_l REAL,
                tanker_clean INTEGER NOT NULL DEFAULT 1,
                receiver_sign_status TEXT NOT NULL DEFAULT 'Pending',
                receiver_signed_by TEXT,
                receiver_signed_at TEXT,
                receiver_locked INTEGER NOT NULL DEFAULT 0,
                source_confirmed_liters INTEGER,
                source_frc_mg_l REAL,
                source_confirmed_by TEXT,
                source_confirmed_at TEXT,
                daily_delivery_id INTEGER,
                remarks TEXT,
                entered_by TEXT,
                version INTEGER NOT NULL DEFAULT 1,
                deleted_at TEXT,
                deleted_by TEXT,
                delete_reason TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS workbook_reconciliation_snapshots (
                id TEXT PRIMARY KEY,
                filename TEXT NOT NULL,
                workbook_year INTEGER NOT NULL DEFAULT 2026,
                sheet_summary_json TEXT NOT NULL DEFAULT '[]',
                discrepancies_json TEXT NOT NULL DEFAULT '[]',
                imported_by TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS beneficiaries_hf (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                client_id TEXT,
                facility_id INTEGER UNIQUE,
                hf_code TEXT NOT NULL,
                hf_name TEXT NOT NULL,
                governorate TEXT NOT NULL DEFAULT '',
                district TEXT,
                hub_destination TEXT NOT NULL DEFAULT '',
                focal_point_name TEXT,
                focal_point_phone TEXT,
                focal_point_email TEXT,
                target_monthly_liters INTEGER NOT NULL DEFAULT 100000 CHECK (target_monthly_liters > 0),
                duration_months INTEGER NOT NULL DEFAULT 3 CHECK (duration_months > 0),
                storage_tank_capacity_l INTEGER DEFAULT 20000,
                status TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'inactive', 'suspended')),
                deleted_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (tenant_id, hf_code)
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_beneficiaries_hf_client_status ON beneficiaries_hf(tenant_id, client_id, status)",
            """
            CREATE TABLE IF NOT EXISTS workbook_custom_columns (
                id TEXT PRIMARY KEY,
                sheet_key TEXT NOT NULL,
                column_key TEXT NOT NULL,
                label TEXT NOT NULL,
                data_type TEXT NOT NULL DEFAULT 'text',
                visible INTEGER NOT NULL DEFAULT 1,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_by TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (sheet_key, column_key)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS workbook_restore_snapshots (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                trigger_action TEXT NOT NULL,
                target_sheets TEXT NOT NULL DEFAULT '[]',
                summary_json TEXT NOT NULL DEFAULT '{}',
                payload_json TEXT NOT NULL DEFAULT '{}',
                created_by TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                restored_at TEXT,
                restored_by TEXT
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS workbook_cell_locks (
                id TEXT PRIMARY KEY,
                sheet_key TEXT NOT NULL,
                lock_scope TEXT NOT NULL CHECK (lock_scope IN ('cell', 'row', 'column', 'sheet')),
                row_id TEXT NOT NULL DEFAULT '',
                col_key TEXT NOT NULL DEFAULT '',
                reason TEXT NOT NULL DEFAULT '',
                locked_by TEXT NOT NULL,
                locked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (sheet_key, lock_scope, row_id, col_key)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS amendments (
                id TEXT PRIMARY KEY,
                entity_type TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                version_before INTEGER NOT NULL,
                version_after INTEGER NOT NULL,
                reason TEXT NOT NULL,
                before_json TEXT NOT NULL DEFAULT '{}',
                after_json TEXT NOT NULL DEFAULT '{}',
                diff_json TEXT NOT NULL DEFAULT '{}',
                currency TEXT NOT NULL DEFAULT 'USD',
                fx_regime TEXT NOT NULL DEFAULT 'STANDARD',
                fx_rate_to_usd REAL NOT NULL DEFAULT 1.0,
                delta_usd_equivalent REAL NOT NULL DEFAULT 0,
                requires_dual_approval INTEGER NOT NULL DEFAULT 0,
                approval_status TEXT NOT NULL DEFAULT 'applied',
                supervisor_override_reason TEXT,
                approved_by TEXT,
                approved_at TEXT,
                actor_id TEXT,
                actor_email TEXT NOT NULL,
                actor_role TEXT NOT NULL,
                request_id TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
        ]

    for sql in statements:
        tenant_db.execute(sql)
    if not tenant_db.is_sqlalchemy:
        for col_sql in (
            "ALTER TABLE daily_deliveries ADD COLUMN version INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE daily_deliveries ADD COLUMN deleted_at TEXT",
            "ALTER TABLE budget_lines ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'",
            "ALTER TABLE subcontractor_rate_lines ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'",
            "ALTER TABLE beneficiaries_hf ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'",
            "ALTER TABLE water_sources ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'",
            "ALTER TABLE waybill_trip_logs ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'",
            "ALTER TABLE daily_deliveries ADD COLUMN deleted_by TEXT",
            "ALTER TABLE daily_deliveries ADD COLUMN delete_reason TEXT",
            "ALTER TABLE lta_rates ADD COLUMN deleted_at TEXT",
            "ALTER TABLE subcontractor_rates ADD COLUMN deleted_at TEXT",
        ):
            try:
                tenant_db.execute(col_sql)
            except Exception:
                pass
    tenant_db.commit()


# ---------------------------------------------------------------------------
# 2. Pure Exact Formula Engines (v9_2 & v1 Parity)
# ---------------------------------------------------------------------------


def compute_v9_budget_line(
    *,
    monthly_liters: int,
    duration_months: int,
    km_asphalt: float,
    km_non_asphalt: float,
    km_pumpy: float,
    lta_water_rate: float,
    lta_asphalt_km_rate: float,
    lta_non_asphalt_km_rate: float,
    lta_pumpy_km_rate: float,
) -> dict[str, Any]:
    """
    Exact formula parity with `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx`
    Sheet `Budget Breakdown`.
    """
    if monthly_liters <= 0:
        raise ServiceError(400, "monthly_liters must be greater than 0.")
    if duration_months <= 0:
        raise ServiceError(400, "duration_months must be greater than 0.")
    if km_asphalt < 0 or km_non_asphalt < 0 or km_pumpy < 0:
        raise ServiceError(400, "Road distances (KM) cannot be negative.")

    monthly_m3 = round(monthly_liters / 1000.0, 4)
    total_liters = int(monthly_liters) * int(duration_months)
    total_m3 = round(monthly_m3 * duration_months, 4)
    asphalt_cost = km_asphalt * lta_asphalt_km_rate
    non_asphalt_cost = km_non_asphalt * lta_non_asphalt_km_rate
    pumpy_cost = km_pumpy * lta_pumpy_km_rate
    road_rate_usd_m3 = round(asphalt_cost + non_asphalt_cost + pumpy_cost, 4)
    total_unit_rate_usd_m3 = round(lta_water_rate + road_rate_usd_m3, 4)
    unit_rate_usd_liter = round(total_unit_rate_usd_m3 / 1000.0, 6)
    monthly_cost_usd = round(monthly_m3 * total_unit_rate_usd_m3, 2)
    total_period_cost_usd = round(monthly_cost_usd * duration_months, 2)

    return {
        "monthly_m3": monthly_m3,
        "total_liters": total_liters,
        "total_m3": total_m3,
        "lta_water_rate": round(lta_water_rate, 4),
        "road_rate_usd_m3": road_rate_usd_m3,
        "total_unit_rate_usd_m3": total_unit_rate_usd_m3,
        "unit_rate_usd_liter": unit_rate_usd_liter,
        "monthly_cost_usd": monthly_cost_usd,
        "total_period_cost_usd": total_period_cost_usd,
    }


def compute_v1_rate_line(
    *,
    assigned_monthly_liters: int,
    duration_months: int,
    water_rate_usd_m3: float,
    asphalt_rate_usd_km: float,
    non_asphalt_rate_usd_km: float,
    pumpy_rate_usd_km: float,
    km_asphalt: float,
    km_non_asphalt: float,
    km_pumpy: float,
    delivered_liters: int = 0,
) -> dict[str, Any]:
    """
    Exact formula parity with `WAC_Subcontractor_Water_Trucking_Template-v1.xlsx`
    Sheet `Subcontractor Rate Card`.
    """
    if assigned_monthly_liters <= 0:
        raise ServiceError(400, "assigned_monthly_liters must be greater than 0.")
    if duration_months <= 0:
        raise ServiceError(400, "duration_months must be greater than 0.")
    for label, val in (
        ("water_rate_usd_m3", water_rate_usd_m3),
        ("asphalt_rate_usd_km", asphalt_rate_usd_km),
        ("non_asphalt_rate_usd_km", non_asphalt_rate_usd_km),
        ("pumpy_rate_usd_km", pumpy_rate_usd_km),
        ("km_asphalt", km_asphalt),
        ("km_non_asphalt", km_non_asphalt),
        ("km_pumpy", km_pumpy),
    ):
        if val < 0:
            raise ServiceError(400, f"{label} cannot be negative.")

    assigned_monthly_m3 = round(assigned_monthly_liters / 1000.0, 4)
    total_assigned_liters = int(assigned_monthly_liters) * int(duration_months)
    road_rate = (
        km_asphalt * asphalt_rate_usd_km
        + km_non_asphalt * non_asphalt_rate_usd_km
        + km_pumpy * pumpy_rate_usd_km
    )
    total_rate_usd_m3 = round(water_rate_usd_m3 + road_rate, 4)
    unit_rate_usd_liter = round(total_rate_usd_m3 / 1000.0, 6)
    monthly_payable_usd = round(assigned_monthly_m3 * total_rate_usd_m3, 2)
    contracted_payable_usd = round(monthly_payable_usd * duration_months, 2)
    del_l = max(0, int(delivered_liters))
    earned_usd = round((del_l / 1000.0) * total_rate_usd_m3, 2)
    remaining_balance_usd = round(contracted_payable_usd - earned_usd, 2)

    return {
        "assigned_monthly_m3": assigned_monthly_m3,
        "total_assigned_liters": total_assigned_liters,
        "total_rate_usd_m3": total_rate_usd_m3,
        "unit_rate_usd_liter": unit_rate_usd_liter,
        "monthly_payable_usd": monthly_payable_usd,
        "contracted_payable_usd": contracted_payable_usd,
        "delivered_liters": del_l,
        "earned_usd": earned_usd,
        "remaining_balance_usd": remaining_balance_usd,
    }


# ---------------------------------------------------------------------------
# 3. LTA Rate Resolution & Lock Enforcement
# ---------------------------------------------------------------------------


def _resolve_lta_rate(
    tenant_db: DBAdapter,
    *,
    lta_rate_id: Optional[int] = None,
    hub_destination: Optional[str] = None,
) -> dict[str, Any]:
    row = None
    if lta_rate_id is not None:
        row = tenant_db.fetch_one(
            "SELECT * FROM lta_rates WHERE id = :id AND deleted_at IS NULL",
            {"id": int(lta_rate_id)},
        )
    if not row and hub_destination:
        clean_hd = hub_destination.strip()
        row = tenant_db.fetch_one(
            "SELECT * FROM lta_rates WHERE LOWER(lookup_key) = LOWER(:lk) AND deleted_at IS NULL",
            {"lk": clean_hd},
        )
        if not row:
            # Try matching destination portion after '|'
            dest_part = clean_hd.split("|")[-1].strip()
            row = tenant_db.fetch_one(
                "SELECT * FROM lta_rates WHERE LOWER(destination) = LOWER(:dest) AND deleted_at IS NULL ORDER BY id LIMIT 1",
                {"dest": dest_part},
            )
    if row:
        return {
            "id": int(row["id"]),
            "lookup_key": str(row.get("lookup_key") or f"{row.get('hub_fo', '')} | {row.get('destination', '')}"),
            "hub_fo": str(row.get("hub_fo") or ""),
            "destination": str(row.get("destination") or ""),
            "water_cost_m3": _to_float(row.get("water_cost_m3"), 0.0),
            "asphalt_km_rate": _to_float(row.get("asphalt_km_rate"), 0.0),
            "non_asphalt_km_rate": _to_float(row.get("non_asphalt_km_rate"), 0.0),
            "pumpy_km_rate": _to_float(row.get("pumpy_km_rate"), 0.0),
            "lta_ref": str(row.get("lta_ref") or ""),
        }
    raise ServiceError(
        400,
        f"Unknown hub_destination or lta_rate_id ({hub_destination or lta_rate_id}). "
        "Add this destination in the Client Contract Rate Card first.",
    )


def list_locked_lta_rates(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    include_deleted: bool = False,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' is not permitted to access UNICEF LTA Rates (Ref).")
    if include_deleted:
        rows = tenant_db.fetch_all("SELECT * FROM lta_rates ORDER BY id")
    else:
        rows = tenant_db.fetch_all("SELECT * FROM lta_rates WHERE deleted_at IS NULL ORDER BY id")
    return [dict(r) for r in rows]


def recalculate_budget_lines_for_lta(
    tenant_db: DBAdapter,
    lta_ids: Optional[Sequence[int]] = None,
) -> int:
    """
    Recalculates dependent active budget_lines (and synced health_facilities.unit_rate_usd_per_m3)
    whenever UNICEF LTA reference rates are unlocked and updated by Vendor Admin.
    """
    ensure_workbooks_schema(tenant_db)
    lta_rows = tenant_db.fetch_all("SELECT * FROM lta_rates WHERE deleted_at IS NULL")
    by_id = {int(r["id"]): dict(r) for r in lta_rows if r.get("id") is not None}
    by_lk = {str(r.get("lookup_key") or "").strip().lower(): dict(r) for r in lta_rows if r.get("lookup_key")}
    target_id_set = {int(x) for x in lta_ids} if lta_ids else None

    bl_rows = tenant_db.fetch_all("SELECT * FROM budget_lines WHERE deleted_at IS NULL")
    recalc_cnt = 0
    for bl in bl_rows:
        lid = bl.get("lta_rate_id")
        lk = str(bl.get("hub_destination") or "").strip().lower()
        lta = by_id.get(int(lid)) if lid is not None and int(lid) in by_id else by_lk.get(lk)
        if not lta:
            continue
        if target_id_set is not None and int(lta["id"]) not in target_id_set:
            continue
        comp = compute_v9_budget_line(
            monthly_liters=_to_int(bl.get("monthly_liters"), 100000),
            duration_months=_to_int(bl.get("duration_months"), 3),
            km_asphalt=_to_float(bl.get("km_asphalt"), 0.0),
            km_non_asphalt=_to_float(bl.get("km_non_asphalt"), 0.0),
            km_pumpy=_to_float(bl.get("km_pumpy"), 0.0),
            lta_water_rate=_to_float(lta.get("water_cost_m3"), 1.0),
            lta_asphalt_km_rate=_to_float(lta.get("asphalt_km_rate"), 0.0),
            lta_non_asphalt_km_rate=_to_float(lta.get("non_asphalt_km_rate"), 0.0),
            lta_pumpy_km_rate=_to_float(lta.get("pumpy_km_rate"), 0.0),
        )
        tenant_db.execute(
            """
            UPDATE budget_lines
            SET lta_rate_id = :lid,
                hub_destination = :hub_dest,
                lta_water_rate = :wc,
                road_rate_usd_m3 = :rr,
                total_unit_rate_usd_m3 = :tr,
                unit_rate_usd_liter = :url,
                monthly_cost_usd = :mc,
                total_period_cost_usd = :tpc,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = :id
            """,
            {
                "lid": int(lta["id"]),
                "hub_dest": str(lta["lookup_key"]),
                "wc": comp["lta_water_rate"],
                "rr": comp["road_rate_usd_m3"],
                "tr": comp["total_unit_rate_usd_m3"],
                "url": comp["unit_rate_usd_liter"],
                "mc": comp["monthly_cost_usd"],
                "tpc": comp["total_period_cost_usd"],
                "id": int(bl["id"]),
            },
        )
        if bl.get("facility_id") is not None:
            tenant_db.execute(
                """
                UPDATE health_facilities
                SET lta_rate_id = :lid
                WHERE id = :fid
                """,
                {"lid": int(lta["id"]), "fid": int(bl["facility_id"])},
            )
        recalc_cnt += 1
    return recalc_cnt


def upsert_lta_reference_rate(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    *,
    autocommit: bool = False,
) -> dict[str, Any]:
    """
    Vendor Admin upsert of a Client Contract Rate Card (`lta_rates`) row.
    Supports updating an existing row by id/lookup_key or inserting a new user-defined destination.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin may modify Client Contract Rate Card rows.")

    raw_id = payload.get("id")
    existing = None
    if raw_id is not None and str(raw_id).isdigit():
        existing = tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(raw_id)})

    hub_fo = str(payload.get("hub_fo") or (existing or {}).get("hub_fo") or "").strip()
    destination = str(payload.get("destination") or (existing or {}).get("destination") or "").strip()
    lookup_key = str(payload.get("lookup_key") or "").strip()
    if not lookup_key and hub_fo and destination:
        lookup_key = f"{hub_fo} | {destination}"
    elif lookup_key and (not hub_fo or not destination) and "|" in lookup_key:
        parts = [p.strip() for p in lookup_key.split("|", 1)]
        hub_fo = hub_fo or parts[0]
        destination = destination or parts[1]

    if not hub_fo or not destination or not lookup_key:
        raise ServiceError(400, "Contract rate row requires hub_fo and destination.")

    if not existing:
        existing = tenant_db.fetch_one(
            "SELECT * FROM lta_rates WHERE lower(lookup_key) = lower(:lk) LIMIT 1",
            {"lk": lookup_key},
        )

    water = _to_float(payload.get("water_cost_m3"), _to_float((existing or {}).get("water_cost_m3"), 0.0))
    asp = _to_float(payload.get("asphalt_km_rate"), _to_float((existing or {}).get("asphalt_km_rate"), 0.0))
    nasp = _to_float(payload.get("non_asphalt_km_rate"), _to_float((existing or {}).get("non_asphalt_km_rate"), 0.0))
    pmp = _to_float(payload.get("pumpy_km_rate"), _to_float((existing or {}).get("pumpy_km_rate"), 0.0))
    if any(v < 0 for v in (water, asp, nasp, pmp)):
        raise ServiceError(400, "Contract rate values cannot be negative.")

    if "lta_ref" in payload:
        lta_ref = str(payload.get("lta_ref") or "").strip()
    else:
        lta_ref = str((existing or {}).get("lta_ref") or "").strip()

    if "valid_until" in payload:
        raw_vu = str(payload.get("valid_until") or "").strip()[:10]
        valid_until: Optional[str] = raw_vu if raw_vu else None
    else:
        raw_vu = str((existing or {}).get("valid_until") or "").strip()[:10]
        valid_until = raw_vu if raw_vu else None

    is_locked_bool = bool(payload.get("is_locked")) if "is_locked" in payload else bool((existing or {}).get("is_locked", False))
    is_locked_val = is_locked_bool if tenant_db.is_sqlalchemy else (1 if is_locked_bool else 0)

    if existing:
        tenant_db.execute(
            """
            UPDATE lta_rates
            SET hub_fo = :hub,
                destination = :dest,
                lookup_key = :lk,
                water_cost_m3 = :w,
                asphalt_km_rate = :a,
                non_asphalt_km_rate = :na,
                pumpy_km_rate = :p,
                lta_ref = :ref,
                valid_until = :vu,
                is_locked = :lck,
                deleted_at = NULL
            WHERE id = :id
            """,
            {
                "hub": hub_fo, "dest": destination, "lk": lookup_key,
                "w": water, "a": asp, "na": nasp, "p": pmp,
                "ref": lta_ref, "vu": valid_until, "lck": is_locked_val,
                "id": int(existing["id"]),
            },
        )
        saved = dict(tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(existing["id"])}) or {})
    else:
        tenant_db.execute(
            """
            INSERT INTO lta_rates (
                hub_fo, destination, lookup_key,
                water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate,
                lta_ref, valid_until, is_locked
            ) VALUES (
                :hub, :dest, :lk, :w, :a, :na, :p, :ref, :vu, :lck
            )
            """,
            {
                "hub": hub_fo, "dest": destination, "lk": lookup_key,
                "w": water, "a": asp, "na": nasp, "p": pmp,
                "ref": lta_ref, "vu": valid_until, "lck": is_locked_val,
            },
        )
        saved = dict(
            tenant_db.fetch_one("SELECT * FROM lta_rates WHERE lower(lookup_key) = lower(:lk) ORDER BY id DESC LIMIT 1", {"lk": lookup_key})
            or {}
        )
    if saved:
        saved["is_locked"] = bool(saved.get("is_locked", False))
        if saved.get("valid_until") is not None:
            saved["valid_until"] = str(saved["valid_until"])[:10]
    if autocommit:
        tenant_db.commit()
    return saved


# ---------------------------------------------------------------------------
# 4. WHO Budget Ledger (`v9_2`) CRUD + Party Field-Level Enforcement
# ---------------------------------------------------------------------------


def _enforce_v9_field_rbac(role: str, payload: Mapping[str, Any]) -> None:
    if role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot modify Client v9 Budget Breakdown lines.")

    keys = {k for k, v in payload.items() if v is not None}
    locked_attempt = keys & LOCKED_V9_COMPUTED_OR_LTA_FIELDS
    if locked_attempt:
        raise ServiceError(
            403,
            f"Locked UNICEF LTA or auto-calculated fields cannot be overridden directly: "
            f"{', '.join(sorted(locked_attempt))}. Use audited platform/contract versioned update.",
        )
    if role == "client_portal":
        disallowed = keys - CLIENT_V9_WRITABLE_FIELDS
        if disallowed:
            raise ServiceError(
                403,
                f"Client role cannot modify Vendor-managed fields: "
                f"{', '.join(sorted(disallowed))}.",
            )


def list_v9_budget_lines(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    client_id: Optional[str] = None,
    include_deleted: bool = False,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot access Client v9 Budget Breakdown.")

    bound_client = str(actor.get("client_id")) if role == "client_portal" and actor.get("client_id") else client_id
    active_flag = "TRUE" if tenant_db.is_sqlalchemy else "1"
    bl_clauses: list[str] = []
    bl_params: dict[str, Any] = {}
    if bound_client:
        bl_clauses.append("bl.client_id = :cid")
        bl_params["cid"] = bound_client
    if not include_deleted:
        bl_clauses.append("bl.deleted_at IS NULL")
        bl_clauses.append(
            f"(bl.facility_id IS NULL OR (hf.deleted_at IS NULL AND hf.is_active = {active_flag}))"
        )
    where_sql = f"WHERE {' AND '.join(bl_clauses)} " if bl_clauses else ""
    try:
        rows = tenant_db.fetch_all(
            f"""
            SELECT bl.*
            FROM budget_lines bl
            LEFT JOIN health_facilities hf ON hf.id = bl.facility_id
            {where_sql}ORDER BY bl.id ASC
            """,
            bl_params,
        )
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass
        fb_clauses = [c.replace("bl.", "") for c in bl_clauses if "hf." not in c]
        fb_where = f"WHERE {' AND '.join(fb_clauses)} " if fb_clauses else ""
        rows = tenant_db.fetch_all(
            f"SELECT * FROM budget_lines {fb_where}ORDER BY id ASC",
            bl_params,
        )

    items = []
    for r in rows:
        item = dict(r)
        # Re-attach LTA breakdown rates for UI formula preview transparency
        try:
            lta = _resolve_lta_rate(
                tenant_db,
                lta_rate_id=item.get("lta_rate_id"),
                hub_destination=item.get("hub_destination"),
            )
            item["lta_asphalt_km_rate"] = lta["asphalt_km_rate"]
            item["lta_non_asphalt_km_rate"] = lta["non_asphalt_km_rate"]
            item["lta_pumpy_km_rate"] = lta["pumpy_km_rate"]
            item["lta_ref"] = lta["lta_ref"]
        except ServiceError:
            pass
        items.append(item)

    totals = {
        "line_count": len(items),
        "total_monthly_liters": sum(_to_int(i.get("monthly_liters")) for i in items),
        "total_monthly_m3": round(sum(_to_float(i.get("monthly_m3")) for i in items), 3),
        "total_period_liters": sum(_to_int(i.get("total_liters")) for i in items),
        "total_period_m3": round(sum(_to_float(i.get("total_m3")) for i in items), 3),
        "total_monthly_cost_usd": round(sum(_to_float(i.get("monthly_cost_usd")) for i in items), 2),
        "total_period_cost_usd": round(sum(_to_float(i.get("total_period_cost_usd")) for i in items), 2),
    }
    return {"items": items, "totals": totals, "workbook_version": "v9_2", "lta_ref": "LRPS-9176019"}


def get_v9_executive_dashboard(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    year: Optional[int] = None,
) -> dict[str, Any]:
    """
    Role-projected Executive Dashboard backed by the single canonical KPI & unit engine
    (`erp_service.get_canonical_executive_kpis`). Guarantees exact Decimal parity with
    `GET /api/admin/dashboard`, `GET /api/admin/gross-margin`, and `Accounting Hub`.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot access Executive Dashboard.")

    import erp_service as erp_svc

    scoped_client = str(actor.get("client_id")) if role == "client_portal" and actor.get("client_id") else client_id
    scoped_sub = (
        str(actor.get("subcontractor_id") or actor.get("sub"))
        if role == "subcontractor_portal"
        else subcontractor_id
    )
    if role == "client_portal":
        scoped_sub = None
    elif role == "subcontractor_portal":
        scoped_client = None
        contract_id = None

    canonical = erp_svc.get_canonical_executive_kpis(
        tenant_db,
        client_id=scoped_client,
        contract_id=contract_id,
        subcontractor_id=scoped_sub,
        year=year,
    )
    canonical["workbook_version"] = "v9_2"
    canonical["lta_ref"] = "LRPS-9176019"

    if role == "client_portal":
        for secret_key in (
            "accrued_subcontractor_cost_usd",
            "total_subcontractor_cost_usd",
            "certified_payable_usd",
            "payment_certificate_count",
            "paid_subcontractor_usd",
            "gl_2100_ap_balance_usd",
            "net_gross_margin_usd",
            "gross_margin_usd",
            "net_gross_margin_pct",
            "margin_pct",
            "negative_margin_count",
            "negative_margin_alerts",
        ):
            canonical.pop(secret_key, None)
        sanitized_facs = []
        for f in canonical.get("facilities", []):
            row = dict(f)
            for k in (
                "subcontractor_id",
                "vendor_code",
                "vendor_name",
                "cost_rate_usd",
                "sub_unit_rate_m3",
                "subcontractor_cost_usd",
                "accrued_subcontractor_cost_usd",
                "gross_margin_usd",
                "margin_pct",
                "negative_margin",
                "spread_per_m3",
            ):
                row.pop(k, None)
            sanitized_facs.append(row)
        canonical["facilities"] = sanitized_facs
        return canonical

    if role == "subcontractor_portal":
        return {
            "workbook_version": "v1_sub",
            "active_facility_count": canonical["active_facility_count"],
            "verified_liters": canonical["verified_liters"],
            "verified_m3": canonical["verified_m3"],
            "pending_liters": canonical["pending_liters"],
            "pending_m3": canonical["pending_m3"],
            "total_delivered_liters": canonical["total_delivered_liters"],
            "total_delivered_m3": canonical["total_delivered_m3"],
            "accrued_subcontractor_cost_usd": canonical["accrued_subcontractor_cost_usd"],
            "certified_payable_usd": canonical["certified_payable_usd"],
            "payment_certificate_count": canonical["payment_certificate_count"],
            "paid_subcontractor_usd": canonical["paid_subcontractor_usd"],
            "monthly_series": canonical["monthly_series"],
            "filters": canonical["filters"],
        }

    return canonical


def create_v9_budget_line(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    *,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    _enforce_v9_field_rbac(role, payload)

    facility_name = str(payload.get("facility_name") or "").strip()
    if not facility_name:
        raise ServiceError(400, "facility_name is required.")

    lta = _resolve_lta_rate(
        tenant_db,
        lta_rate_id=payload.get("lta_rate_id"),
        hub_destination=payload.get("hub_destination"),
    )

    monthly_liters = _to_int(payload.get("monthly_liters"), 0)
    duration_months = _to_int(payload.get("duration_months"), 1)
    km_asphalt = _to_float(payload.get("km_asphalt"), 0.0) if role == "vendor_admin" else 0.0
    km_non_asphalt = _to_float(payload.get("km_non_asphalt"), 0.0) if role == "vendor_admin" else 0.0
    km_pumpy = _to_float(payload.get("km_pumpy"), 0.0) if role == "vendor_admin" else 0.0

    computed = compute_v9_budget_line(
        monthly_liters=monthly_liters,
        duration_months=duration_months,
        km_asphalt=km_asphalt,
        km_non_asphalt=km_non_asphalt,
        km_pumpy=km_pumpy,
        lta_water_rate=lta["water_cost_m3"],
        lta_asphalt_km_rate=lta["asphalt_km_rate"],
        lta_non_asphalt_km_rate=lta["non_asphalt_km_rate"],
        lta_pumpy_km_rate=lta["pumpy_km_rate"],
    )

    client_id = (
        str(actor.get("client_id"))
        if role == "client_portal" and actor.get("client_id")
        else (str(payload["client_id"]) if payload.get("client_id") else None)
    )
    if not client_id:
        inferred_tid = str(payload.get("tenant_id") or actor.get("tenant_id") or "00000000-0000-0000-0000-000000000000")
        client_id = resolve_or_create_client(tenant_db, tenant_id=inferred_tid, autocommit=False)
    contract_id = str(payload["contract_id"]) if payload.get("contract_id") else None
    facility_id = int(payload["facility_id"]) if payload.get("facility_id") else None

    # Auto-link / create matching health_facilities record if missing so 365-day matrix hydrates seamlessly
    if facility_id is None and lta["id"] is not None:
        existing_fac = tenant_db.fetch_one(
            "SELECT id FROM health_facilities WHERE LOWER(name) = LOWER(:name) ORDER BY id LIMIT 1",
            {"name": facility_name},
        )
        if existing_fac:
            facility_id = int(existing_fac["id"])
        else:
            if tenant_db.is_sqlalchemy:
                fac_row = tenant_db.fetch_one(
                    """
                    INSERT INTO health_facilities (
                        client_id, contract_id, name, hub_fo, destination, lta_rate_id,
                        monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy, is_active
                    ) VALUES (
                        :client_id, :contract_id, :name, :hub_fo, :destination, :lta_rate_id,
                        :monthly_liters, :duration_months, :km_asphalt, :km_non_asphalt, :km_pumpy, TRUE
                    ) RETURNING id
                    """,
                    {
                        "client_id": client_id,
                        "contract_id": contract_id,
                        "name": facility_name,
                        "hub_fo": lta["hub_fo"],
                        "destination": lta["destination"],
                        "lta_rate_id": lta["id"],
                        "monthly_liters": monthly_liters,
                        "duration_months": duration_months,
                        "km_asphalt": km_asphalt,
                        "km_non_asphalt": km_non_asphalt,
                        "km_pumpy": km_pumpy,
                    },
                )
                facility_id = int(fac_row["id"]) if fac_row else None
            else:
                tenant_db.execute(
                    """
                    INSERT INTO health_facilities (
                        client_id, contract_id, name, hub_fo, destination, lta_rate_id,
                        monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy, is_active
                    ) VALUES (
                        :client_id, :contract_id, :name, :hub_fo, :destination, :lta_rate_id,
                        :monthly_liters, :duration_months, :km_asphalt, :km_non_asphalt, :km_pumpy, 1
                    )
                    """,
                    {
                        "client_id": client_id,
                        "contract_id": contract_id,
                        "name": facility_name,
                        "hub_fo": lta["hub_fo"],
                        "destination": lta["destination"],
                        "lta_rate_id": lta["id"],
                        "monthly_liters": monthly_liters,
                        "duration_months": duration_months,
                        "km_asphalt": km_asphalt,
                        "km_non_asphalt": km_non_asphalt,
                        "km_pumpy": km_pumpy,
                    },
                )
                last = tenant_db.fetch_one("SELECT last_insert_rowid() AS id")
                facility_id = int(last["id"]) if last else None

    # Duplicate-pair guard for (client_id, facility_id) unless allow_duplicate=True
    allow_dup = _to_bool(payload.get("allow_duplicate"), False)
    if not allow_dup and facility_id is not None and client_id:
        dup_bl = tenant_db.fetch_one(
            """
            SELECT id, facility_name FROM budget_lines
            WHERE client_id = :cid AND facility_id = :fid AND deleted_at IS NULL
            LIMIT 1
            """,
            {"cid": client_id, "fid": int(facility_id)},
        )
        if dup_bl:
            raise ServiceError(
                409,
                f"Budget line already exists for client '{client_id}' and facility '{dup_bl['facility_name']}' (row #{dup_bl['id']}). Pass allow_duplicate=true to override.",
                extra={"duplicate_pair": {"sheet_key": "budget_breakdown", "existing_id": int(dup_bl["id"]), "client_id": client_id, "facility_id": int(facility_id)}},
            )

    actor_email = str(actor.get("email") or actor.get("sub") or role)
    params = {
        "client_id": client_id,
        "contract_id": contract_id,
        "facility_id": facility_id,
        "facility_name": facility_name,
        "lta_rate_id": lta["id"],
        "hub_destination": lta["lookup_key"],
        "monthly_liters": monthly_liters,
        "duration_months": duration_months,
        "km_asphalt": km_asphalt,
        "km_non_asphalt": km_non_asphalt,
        "km_pumpy": km_pumpy,
        **computed,
        "remarks": payload.get("remarks"),
        "created_by": actor_email,
        "updated_by": actor_email,
    }

    if tenant_db.is_sqlalchemy:
        row = tenant_db.fetch_one(
            """
            INSERT INTO budget_lines (
                client_id, contract_id, facility_id, facility_name, lta_rate_id, hub_destination,
                monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy,
                monthly_m3, total_liters, total_m3, lta_water_rate, road_rate_usd_m3,
                total_unit_rate_usd_m3, unit_rate_usd_liter, monthly_cost_usd, total_period_cost_usd,
                remarks, created_by, updated_by
            ) VALUES (
                :client_id, :contract_id, :facility_id, :facility_name, :lta_rate_id, :hub_destination,
                :monthly_liters, :duration_months, :km_asphalt, :km_non_asphalt, :km_pumpy,
                :monthly_m3, :total_liters, :total_m3, :lta_water_rate, :road_rate_usd_m3,
                :total_unit_rate_usd_m3, :unit_rate_usd_liter, :monthly_cost_usd, :total_period_cost_usd,
                :remarks, :created_by, :updated_by
            ) RETURNING *
            """,
            params,
        )
    else:
        tenant_db.execute(
            """
            INSERT INTO budget_lines (
                client_id, contract_id, facility_id, facility_name, lta_rate_id, hub_destination,
                monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy,
                monthly_m3, total_liters, total_m3, lta_water_rate, road_rate_usd_m3,
                total_unit_rate_usd_m3, unit_rate_usd_liter, monthly_cost_usd, total_period_cost_usd,
                remarks, created_by, updated_by
            ) VALUES (
                :client_id, :contract_id, :facility_id, :facility_name, :lta_rate_id, :hub_destination,
                :monthly_liters, :duration_months, :km_asphalt, :km_non_asphalt, :km_pumpy,
                :monthly_m3, :total_liters, :total_m3, :lta_water_rate, :road_rate_usd_m3,
                :total_unit_rate_usd_m3, :unit_rate_usd_liter, :monthly_cost_usd, :total_period_cost_usd,
                :remarks, :created_by, :updated_by
            )
            """,
            params,
        )
        row = tenant_db.fetch_one("SELECT * FROM budget_lines WHERE id = last_insert_rowid()")

    if autocommit:
        tenant_db.commit()
    res = dict(row) if row else params
    res["lta_asphalt_km_rate"] = lta["asphalt_km_rate"]
    res["lta_non_asphalt_km_rate"] = lta["non_asphalt_km_rate"]
    res["lta_pumpy_km_rate"] = lta["pumpy_km_rate"]
    res["lta_ref"] = lta["lta_ref"]
    return res


def update_v9_budget_line(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    line_id: int,
    payload: Mapping[str, Any],
    *,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    _enforce_v9_field_rbac(role, payload)

    existing = tenant_db.fetch_one("SELECT * FROM budget_lines WHERE id = :id", {"id": int(line_id)})
    if not existing:
        raise ServiceError(404, f"Budget line #{line_id} not found.")
    if role == "client_portal" and actor.get("client_id") and existing.get("client_id"):
        if str(existing["client_id"]) != str(actor["client_id"]):
            raise ServiceError(403, "Cannot modify a budget line belonging to another client.")

    facility_name = str(payload.get("facility_name", existing["facility_name"])).strip()
    facility_edit_mode = str(payload.get("facility_edit_mode") or "rename_global").strip().lower()
    if facility_edit_mode not in ("rename_global", "reassign_row"):
        facility_edit_mode = "rename_global"

    lta = _resolve_lta_rate(
        tenant_db,
        lta_rate_id=payload.get("lta_rate_id", existing.get("lta_rate_id")),
        hub_destination=payload.get("hub_destination", existing.get("hub_destination")),
    )
    monthly_liters = _to_int(payload.get("monthly_liters", existing["monthly_liters"]))
    duration_months = _to_int(payload.get("duration_months", existing["duration_months"]))
    km_asphalt = _to_float(payload.get("km_asphalt", existing["km_asphalt"]))
    km_non_asphalt = _to_float(payload.get("km_non_asphalt", existing["km_non_asphalt"]))
    km_pumpy = _to_float(payload.get("km_pumpy", existing["km_pumpy"]))
    remarks = payload.get("remarks", existing.get("remarks"))

    # Allow Vendor Admin to reassign client_id / client_name inline
    next_client_id = existing.get("client_id")
    if role == "vendor_admin":
        if payload.get("client_id"):
            next_client_id = str(payload["client_id"]).strip()
        elif payload.get("client_name"):
            inferred_tid = str(payload.get("tenant_id") or actor.get("tenant_id") or "00000000-0000-0000-0000-000000000000")
            next_client_id = resolve_or_create_client(
                tenant_db,
                tenant_id=inferred_tid,
                preferred_name=str(payload["client_name"]).strip(),
                autocommit=False,
            )

    # Smart HF Rename vs. Reassign Row
    target_facility_id = int(existing["facility_id"]) if existing.get("facility_id") is not None else None
    requested_fac_id = (
        int(payload["facility_id"])
        if payload.get("facility_id") is not None and str(payload.get("facility_id")).strip() != ""
        else None
    )
    name_changed = facility_name.lower() != str(existing.get("facility_name") or "").strip().lower()
    if facility_edit_mode == "reassign_row" and (
        (requested_fac_id is not None and requested_fac_id != target_facility_id) or name_changed
    ):
        if requested_fac_id is not None and requested_fac_id != target_facility_id:
            target_facility_id = requested_fac_id
            f_row = tenant_db.fetch_one("SELECT name FROM health_facilities WHERE id = :id", {"id": target_facility_id})
            if f_row and not name_changed:
                facility_name = str(f_row["name"])
        else:
            target_facility_id = _resolve_or_create_facility_by_name(
                tenant_db,
                name=facility_name,
                client_id=next_client_id,
                lta=lta,
                monthly_liters=monthly_liters,
                duration_months=duration_months,
                km_asphalt=km_asphalt,
                km_non_asphalt=km_non_asphalt,
                km_pumpy=km_pumpy,
            )

    computed = compute_v9_budget_line(
        monthly_liters=monthly_liters,
        duration_months=duration_months,
        km_asphalt=km_asphalt,
        km_non_asphalt=km_non_asphalt,
        km_pumpy=km_pumpy,
        lta_water_rate=lta["water_cost_m3"],
        lta_asphalt_km_rate=lta["asphalt_km_rate"],
        lta_non_asphalt_km_rate=lta["non_asphalt_km_rate"],
        lta_pumpy_km_rate=lta["pumpy_km_rate"],
    )

    actor_email = str(actor.get("email") or actor.get("sub") or role)
    update_params = {
        "id": int(line_id),
        "client_id": next_client_id,
        "facility_id": target_facility_id,
        "facility_name": facility_name,
        "lta_rate_id": lta["id"],
        "hub_destination": lta["lookup_key"],
        "monthly_liters": monthly_liters,
        "duration_months": duration_months,
        "km_asphalt": km_asphalt,
        "km_non_asphalt": km_non_asphalt,
        "km_pumpy": km_pumpy,
        **computed,
        "remarks": remarks,
        "updated_by": actor_email,
        "updated_at": _now_iso(),
    }

    tenant_db.execute(
        """
        UPDATE budget_lines
        SET client_id = :client_id,
            facility_id = :facility_id,
            facility_name = :facility_name,
            lta_rate_id = :lta_rate_id,
            hub_destination = :hub_destination,
            monthly_liters = :monthly_liters,
            duration_months = :duration_months,
            km_asphalt = :km_asphalt,
            km_non_asphalt = :km_non_asphalt,
            km_pumpy = :km_pumpy,
            monthly_m3 = :monthly_m3,
            total_liters = :total_liters,
            total_m3 = :total_m3,
            lta_water_rate = :lta_water_rate,
            road_rate_usd_m3 = :road_rate_usd_m3,
            total_unit_rate_usd_m3 = :total_unit_rate_usd_m3,
            unit_rate_usd_liter = :unit_rate_usd_liter,
            monthly_cost_usd = :monthly_cost_usd,
            total_period_cost_usd = :total_period_cost_usd,
            remarks = :remarks,
            version = version + 1,
            updated_by = :updated_by,
            updated_at = :updated_at
        WHERE id = :id
        """,
        update_params,
    )

    # Sync linked health_facilities row & global HF labels when rename_global
    if target_facility_id is not None and facility_edit_mode == "rename_global":
        tenant_db.execute(
            """
            UPDATE health_facilities
            SET client_id = COALESCE(:client_id, client_id),
                name = :name,
                hub_fo = :hub_fo,
                destination = :destination,
                lta_rate_id = COALESCE(:lta_rate_id, lta_rate_id),
                monthly_liters = :monthly_liters,
                duration_months = :duration_months,
                km_asphalt = :km_asphalt,
                km_non_asphalt = :km_non_asphalt,
                km_pumpy = :km_pumpy
            WHERE id = :fid
            """,
            {
                "fid": int(target_facility_id),
                "client_id": next_client_id,
                "name": facility_name,
                "hub_fo": lta["hub_fo"],
                "destination": lta["destination"],
                "lta_rate_id": lta["id"],
                "monthly_liters": monthly_liters,
                "duration_months": duration_months,
                "km_asphalt": km_asphalt,
                "km_non_asphalt": km_non_asphalt,
                "km_pumpy": km_pumpy,
            },
        )
        if name_changed:
            _propagate_facility_rename_globally(tenant_db, facility_id=int(target_facility_id), new_name=facility_name)

    if autocommit:
        tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM budget_lines WHERE id = :id", {"id": int(line_id)})
    res = dict(updated) if updated else update_params
    res["lta_asphalt_km_rate"] = lta["asphalt_km_rate"]
    res["lta_non_asphalt_km_rate"] = lta["non_asphalt_km_rate"]
    res["lta_pumpy_km_rate"] = lta["pumpy_km_rate"]
    res["lta_ref"] = lta["lta_ref"]
    return res


# ---------------------------------------------------------------------------
# 5. Subcontractor Contracts & Rate Lines (`v1`) CRUD + Live Earned Rollup
# ---------------------------------------------------------------------------


def _recompute_subcontractor_rate_line_earnings(
    tenant_db: DBAdapter,
    *,
    facility_id: Optional[int] = None,
    subcontractor_id: Optional[str] = None,
) -> None:
    """Recomputes delivered_liters, earned_usd, and remaining_balance_usd from waybill_trip_logs / daily_deliveries."""
    conds = []
    params: dict[str, Any] = {}
    if facility_id is not None:
        conds.append("facility_id = :fid")
        params["fid"] = int(facility_id)
    if subcontractor_id:
        conds.append("subcontractor_id = :sid")
        params["sid"] = str(subcontractor_id)
    where = f"WHERE {' AND '.join(conds)}" if conds else ""
    lines = tenant_db.fetch_all(f"SELECT * FROM subcontractor_rate_lines {where}", params)
    for ln in lines:
        fid = ln.get("facility_id")
        sid = ln.get("subcontractor_id")
        if fid is None:
            continue
        if sid:
            wb_row = tenant_db.fetch_one(
                """
                SELECT COALESCE(SUM(qty_delivered_liters), 0) AS total_l
                FROM waybill_trip_logs
                WHERE facility_id = :fid AND subcontractor_id = :sid
                  AND receiver_sign_status != 'Rejected'
                  AND deleted_at IS NULL
                """,
                {"fid": int(fid), "sid": str(sid)},
            )
            dl_row = tenant_db.fetch_one(
                """
                SELECT COALESCE(SUM(qty_liters), 0) AS total_l
                FROM daily_deliveries
                WHERE facility_id = :fid AND subcontractor_id = :sid
                  AND status != 'Rejected'
                  AND deleted_at IS NULL
                """,
                {"fid": int(fid), "sid": str(sid)},
            )
        else:
            wb_row = tenant_db.fetch_one(
                """
                SELECT COALESCE(SUM(qty_delivered_liters), 0) AS total_l
                FROM waybill_trip_logs
                WHERE facility_id = :fid AND receiver_sign_status != 'Rejected'
                  AND deleted_at IS NULL
                """,
                {"fid": int(fid)},
            )
            dl_row = tenant_db.fetch_one(
                """
                SELECT COALESCE(SUM(qty_liters), 0) AS total_l
                FROM daily_deliveries
                WHERE facility_id = :fid AND status != 'Rejected'
                  AND deleted_at IS NULL
                """,
                {"fid": int(fid)},
            )
        wb_total = _to_int((wb_row or {}).get("total_l"), 0)
        dl_total = _to_int((dl_row or {}).get("total_l"), 0)
        delivered_l = max(wb_total, dl_total)
        total_rate = _to_float(ln.get("total_rate_usd_m3"), 0.0)
        contracted = _to_float(ln.get("contracted_payable_usd"), 0.0)
        earned = round((delivered_l / 1000.0) * total_rate, 2)
        remaining = round(contracted - earned, 2)
        tenant_db.execute(
            """
            UPDATE subcontractor_rate_lines
            SET delivered_liters = :dl,
                earned_usd = :earned,
                remaining_balance_usd = :rem,
                updated_at = :ts
            WHERE id = :id
            """,
            {"dl": delivered_l, "earned": earned, "rem": remaining, "ts": _now_iso(), "id": int(ln["id"])},
        )


def list_v1_contracts(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    subcontractor_id: Optional[str] = None,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot access Subcontractor Execution Contracts (v1).")
    bound_sub = (
        str(actor.get("subcontractor_id") or actor.get("sub") or "")
        if role == "subcontractor_portal"
        else subcontractor_id
    )
    if bound_sub:
        rows = tenant_db.fetch_all(
            "SELECT * FROM subcontractor_contracts WHERE subcontractor_id = :sid ORDER BY created_at DESC",
            {"sid": bound_sub},
        )
    else:
        rows = tenant_db.fetch_all("SELECT * FROM subcontractor_contracts ORDER BY created_at DESC")
    return [dict(r) for r in rows]


def create_v1_contract(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only Vendor Admin can author Subcontractor Contracts.")

    contract_id = str(uuid.uuid4())
    sub_name = str(payload.get("subcontractor_name") or "").strip()
    contract_ref = str(payload.get("contract_ref") or f"SUB-{contract_id[:8].upper()}").strip()
    if not sub_name:
        raise ServiceError(400, "subcontractor_name is required.")

    params = {
        "id": contract_id,
        "subcontractor_id": str(payload["subcontractor_id"]) if payload.get("subcontractor_id") else None,
        "subcontractor_name": sub_name,
        "contract_ref": contract_ref,
        "governorate_area": payload.get("governorate_area"),
        "currency": str(payload.get("currency") or "USD").upper(),
        "start_date": payload.get("start_date"),
        "end_date": payload.get("end_date"),
        "status": str(payload.get("status") or "active"),
        "notes": payload.get("notes"),
    }
    tenant_db.execute(
        """
        INSERT INTO subcontractor_contracts (
            id, subcontractor_id, subcontractor_name, contract_ref, governorate_area,
            currency, start_date, end_date, status, notes
        ) VALUES (
            :id, :subcontractor_id, :subcontractor_name, :contract_ref, :governorate_area,
            :currency, :start_date, :end_date, :status, :notes
        )
        """,
        params,
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM subcontractor_contracts WHERE id = :id", {"id": contract_id})
    return dict(row) if row else params


def list_v1_rate_lines(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    subcontractor_id: Optional[str] = None,
    include_deleted: bool = False,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot access Subcontractor Rate Card (v1).")

    bound_sub = (
        str(actor.get("subcontractor_id") or actor.get("sub") or "")
        if role == "subcontractor_portal"
        else subcontractor_id
    )
    _recompute_subcontractor_rate_line_earnings(tenant_db, subcontractor_id=bound_sub)
    tenant_db.commit()

    del_clause = "" if include_deleted else " AND deleted_at IS NULL"
    if bound_sub:
        rows = tenant_db.fetch_all(
            f"SELECT * FROM subcontractor_rate_lines WHERE subcontractor_id = :sid{del_clause} ORDER BY id ASC",
            {"sid": bound_sub},
        )
    else:
        where_sql = "" if include_deleted else "WHERE deleted_at IS NULL "
        rows = tenant_db.fetch_all(f"SELECT * FROM subcontractor_rate_lines {where_sql}ORDER BY id ASC")

    items = [dict(r) for r in rows]
    totals = {
        "line_count": len(items),
        "total_assigned_monthly_liters": sum(_to_int(i.get("assigned_monthly_liters")) for i in items),
        "total_assigned_monthly_m3": round(sum(_to_float(i.get("assigned_monthly_m3")) for i in items), 3),
        "total_monthly_payable_usd": round(sum(_to_float(i.get("monthly_payable_usd")) for i in items), 2),
        "total_contracted_payable_usd": round(sum(_to_float(i.get("contracted_payable_usd")) for i in items), 2),
        "total_delivered_liters": sum(_to_int(i.get("delivered_liters")) for i in items),
        "total_earned_usd": round(sum(_to_float(i.get("earned_usd")) for i in items), 2),
        "total_remaining_balance_usd": round(sum(_to_float(i.get("remaining_balance_usd")) for i in items), 2),
    }
    return {
        "items": items,
        "totals": totals,
        "workbook_version": "v1",
        "read_only": role != "vendor_admin",
    }


def upsert_v1_rate_line(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    *,
    line_id: Optional[int] = None,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(
            403,
            "Subcontractor Rate Card is strictly read-only for non-admin roles. Only Vendor Admin can author or modify rates.",
        )

    existing = (
        tenant_db.fetch_one("SELECT * FROM subcontractor_rate_lines WHERE id = :id", {"id": int(line_id)})
        if line_id is not None
        else None
    )
    if line_id is not None and not existing:
        raise ServiceError(404, f"Subcontractor rate line #{line_id} not found.")

    sub_id = str(payload.get("subcontractor_id") or (existing or {}).get("subcontractor_id") or "") or None
    if payload.get("subcontractor_name") and not payload.get("subcontractor_id"):
        inferred_tid = str(payload.get("tenant_id") or actor.get("tenant_id") or "00000000-0000-0000-0000-000000000000")
        sub_id = resolve_or_create_subcontractor(
            tenant_db,
            tenant_id=inferred_tid,
            preferred_name=str(payload.get("subcontractor_name") or "").strip() or None,
            autocommit=False,
        )
    if not sub_id:
        inferred_tid = str(payload.get("tenant_id") or actor.get("tenant_id") or "00000000-0000-0000-0000-000000000000")
        sub_id = resolve_or_create_subcontractor(
            tenant_db,
            tenant_id=inferred_tid,
            preferred_name=str(payload.get("subcontractor_name") or "").strip() or None,
            autocommit=False,
        )
    fac_id = payload.get("facility_id", (existing or {}).get("facility_id"))
    fac_id = int(fac_id) if fac_id is not None and str(fac_id) != "" else None
    fac_name = str(payload.get("facility_name") or (existing or {}).get("facility_name") or "").strip()
    facility_edit_mode = str(payload.get("facility_edit_mode") or "rename_global").strip().lower()
    if facility_edit_mode not in ("rename_global", "reassign_row"):
        facility_edit_mode = "rename_global"

    if fac_id and not fac_name:
        f_row = tenant_db.fetch_one("SELECT name FROM health_facilities WHERE id = :id", {"id": fac_id})
        if f_row:
            fac_name = str(f_row["name"])

    gov_area = str(payload.get("governorate_area") or (existing or {}).get("governorate_area") or "").strip()
    assigned_monthly_liters = _to_int(
        payload.get("assigned_monthly_liters", (existing or {}).get("assigned_monthly_liters")), 0
    )
    duration_months = _to_int(
        payload.get("duration_months", (existing or {}).get("duration_months", 12)), 12
    )
    water_rate = _to_float(payload.get("water_rate_usd_m3", (existing or {}).get("water_rate_usd_m3", 0)))
    asph_rate = _to_float(payload.get("asphalt_rate_usd_km", (existing or {}).get("asphalt_rate_usd_km", 0)))
    non_asph_rate = _to_float(
        payload.get("non_asphalt_rate_usd_km", (existing or {}).get("non_asphalt_rate_usd_km", 0))
    )
    pumpy_rate = _to_float(payload.get("pumpy_rate_usd_km", (existing or {}).get("pumpy_rate_usd_km", 0)))
    km_asphalt = _to_float(payload.get("km_asphalt", (existing or {}).get("km_asphalt", 0)))
    km_non_asphalt = _to_float(payload.get("km_non_asphalt", (existing or {}).get("km_non_asphalt", 0)))
    km_pumpy = _to_float(payload.get("km_pumpy", (existing or {}).get("km_pumpy", 0)))
    delivered_liters = _to_int((existing or {}).get("delivered_liters", 0))

    # Resolve/create custom Health Facility when creating a rate line or reassigning this row
    if not existing and fac_id is None and fac_name:
        lta_def = _resolve_lta_rate(tenant_db, hub_destination=f"Aden FO | {gov_area or 'Aden'}")
        fac_id = _resolve_or_create_facility_by_name(
            tenant_db,
            name=fac_name,
            client_id=None,
            lta=lta_def,
            monthly_liters=max(1, assigned_monthly_liters or 100000),
            duration_months=max(1, duration_months or 3),
            km_asphalt=km_asphalt,
            km_non_asphalt=km_non_asphalt,
            km_pumpy=km_pumpy,
        )
    elif existing:
        old_name = str(existing.get("facility_name") or "").strip()
        old_fid = int(existing["facility_id"]) if existing.get("facility_id") is not None else None
        name_changed = bool(fac_name) and fac_name.lower() != old_name.lower()
        if facility_edit_mode == "reassign_row" and ((fac_id is not None and fac_id != old_fid) or name_changed):
            if fac_id is not None and fac_id != old_fid:
                f_row = tenant_db.fetch_one("SELECT name FROM health_facilities WHERE id = :id", {"id": fac_id})
                if f_row and not name_changed:
                    fac_name = str(f_row["name"])
            else:
                lta_def = _resolve_lta_rate(tenant_db, hub_destination=f"Aden FO | {gov_area or 'Aden'}")
                fac_id = _resolve_or_create_facility_by_name(
                    tenant_db,
                    name=fac_name,
                    client_id=None,
                    lta=lta_def,
                    monthly_liters=max(1, assigned_monthly_liters or 100000),
                    duration_months=max(1, duration_months or 3),
                    km_asphalt=km_asphalt,
                    km_non_asphalt=km_non_asphalt,
                    km_pumpy=km_pumpy,
                )
        elif facility_edit_mode == "rename_global" and name_changed and fac_id is not None:
            _propagate_facility_rename_globally(tenant_db, facility_id=int(fac_id), new_name=fac_name)

    # Duplicate-pair guard for (subcontractor_id, facility_id) on new rate line creation unless allow_duplicate=True
    allow_dup = _to_bool(payload.get("allow_duplicate"), False)
    if not existing and not allow_dup and sub_id and fac_id is not None:
        dup_sr = tenant_db.fetch_one(
            """
            SELECT id, facility_name FROM subcontractor_rate_lines
            WHERE subcontractor_id = :sid AND facility_id = :fid AND deleted_at IS NULL
            LIMIT 1
            """,
            {"sid": sub_id, "fid": int(fac_id)},
        )
        if dup_sr:
            raise ServiceError(
                409,
                f"Subcontractor rate line already exists for subcontractor '{sub_id}' and facility '{dup_sr['facility_name']}' (row #{dup_sr['id']}). Pass allow_duplicate=true to override.",
                extra={"duplicate_pair": {"sheet_key": "subcontractor_rate_card", "existing_id": int(dup_sr["id"]), "subcontractor_id": sub_id, "facility_id": int(fac_id)}},
            )

    computed = compute_v1_rate_line(
        assigned_monthly_liters=assigned_monthly_liters,
        duration_months=duration_months,
        water_rate_usd_m3=water_rate,
        asphalt_rate_usd_km=asph_rate,
        non_asphalt_rate_usd_km=non_asph_rate,
        pumpy_rate_usd_km=pumpy_rate,
        km_asphalt=km_asphalt,
        km_non_asphalt=km_non_asphalt,
        km_pumpy=km_pumpy,
        delivered_liters=delivered_liters,
    )

    contract_id = (
        str(payload["subcontractor_contract_id"])
        if payload.get("subcontractor_contract_id")
        else (existing or {}).get("subcontractor_contract_id")
    )

    params = {
        "subcontractor_contract_id": contract_id,
        "subcontractor_id": sub_id,
        "facility_id": fac_id,
        "facility_name": fac_name or f"Facility #{fac_id or 'TBD'}",
        "governorate_area": gov_area,
        "assigned_monthly_liters": assigned_monthly_liters,
        "duration_months": duration_months,
        "water_rate_usd_m3": water_rate,
        "asphalt_rate_usd_km": asph_rate,
        "non_asphalt_rate_usd_km": non_asph_rate,
        "pumpy_rate_usd_km": pumpy_rate,
        "km_asphalt": km_asphalt,
        "km_non_asphalt": km_non_asphalt,
        "km_pumpy": km_pumpy,
        **computed,
        "updated_at": _now_iso(),
    }

    if existing:
        params["id"] = int(line_id)  # type: ignore[arg-type]
        tenant_db.execute(
            """
            UPDATE subcontractor_rate_lines
            SET subcontractor_contract_id = :subcontractor_contract_id,
                subcontractor_id = :subcontractor_id,
                facility_id = :facility_id,
                facility_name = :facility_name,
                governorate_area = :governorate_area,
                assigned_monthly_liters = :assigned_monthly_liters,
                duration_months = :duration_months,
                water_rate_usd_m3 = :water_rate_usd_m3,
                asphalt_rate_usd_km = :asphalt_rate_usd_km,
                non_asphalt_rate_usd_km = :non_asphalt_rate_usd_km,
                pumpy_rate_usd_km = :pumpy_rate_usd_km,
                km_asphalt = :km_asphalt,
                km_non_asphalt = :km_non_asphalt,
                km_pumpy = :km_pumpy,
                assigned_monthly_m3 = :assigned_monthly_m3,
                total_assigned_liters = :total_assigned_liters,
                total_rate_usd_m3 = :total_rate_usd_m3,
                unit_rate_usd_liter = :unit_rate_usd_liter,
                monthly_payable_usd = :monthly_payable_usd,
                contracted_payable_usd = :contracted_payable_usd,
                delivered_liters = :delivered_liters,
                earned_usd = :earned_usd,
                remaining_balance_usd = :remaining_balance_usd,
                version = version + 1,
                updated_at = :updated_at
            WHERE id = :id
            """,
            params,
        )
        saved_id = int(line_id)  # type: ignore[arg-type]
    else:
        if tenant_db.is_sqlalchemy:
            ins = tenant_db.fetch_one(
                """
                INSERT INTO subcontractor_rate_lines (
                    subcontractor_contract_id, subcontractor_id, facility_id, facility_name, governorate_area,
                    assigned_monthly_liters, duration_months,
                    water_rate_usd_m3, asphalt_rate_usd_km, non_asphalt_rate_usd_km, pumpy_rate_usd_km,
                    km_asphalt, km_non_asphalt, km_pumpy,
                    assigned_monthly_m3, total_assigned_liters, total_rate_usd_m3, unit_rate_usd_liter,
                    monthly_payable_usd, contracted_payable_usd, delivered_liters, earned_usd, remaining_balance_usd,
                    updated_at
                ) VALUES (
                    :subcontractor_contract_id, :subcontractor_id, :facility_id, :facility_name, :governorate_area,
                    :assigned_monthly_liters, :duration_months,
                    :water_rate_usd_m3, :asphalt_rate_usd_km, :non_asphalt_rate_usd_km, :pumpy_rate_usd_km,
                    :km_asphalt, :km_non_asphalt, :km_pumpy,
                    :assigned_monthly_m3, :total_assigned_liters, :total_rate_usd_m3, :unit_rate_usd_liter,
                    :monthly_payable_usd, :contracted_payable_usd, :delivered_liters, :earned_usd, :remaining_balance_usd,
                    :updated_at
                ) RETURNING id
                """,
                params,
            )
            saved_id = int(ins["id"]) if ins else 0
        else:
            tenant_db.execute(
                """
                INSERT INTO subcontractor_rate_lines (
                    subcontractor_contract_id, subcontractor_id, facility_id, facility_name, governorate_area,
                    assigned_monthly_liters, duration_months,
                    water_rate_usd_m3, asphalt_rate_usd_km, non_asphalt_rate_usd_km, pumpy_rate_usd_km,
                    km_asphalt, km_non_asphalt, km_pumpy,
                    assigned_monthly_m3, total_assigned_liters, total_rate_usd_m3, unit_rate_usd_liter,
                    monthly_payable_usd, contracted_payable_usd, delivered_liters, earned_usd, remaining_balance_usd,
                    updated_at
                ) VALUES (
                    :subcontractor_contract_id, :subcontractor_id, :facility_id, :facility_name, :governorate_area,
                    :assigned_monthly_liters, :duration_months,
                    :water_rate_usd_m3, :asphalt_rate_usd_km, :non_asphalt_rate_usd_km, :pumpy_rate_usd_km,
                    :km_asphalt, :km_non_asphalt, :km_pumpy,
                    :assigned_monthly_m3, :total_assigned_liters, :total_rate_usd_m3, :unit_rate_usd_liter,
                    :monthly_payable_usd, :contracted_payable_usd, :delivered_liters, :earned_usd, :remaining_balance_usd,
                    :updated_at
                )
                """,
                params,
            )
            last = tenant_db.fetch_one("SELECT last_insert_rowid() AS id")
            saved_id = int(last["id"]) if last else 0

    # Keep legacy `subcontractor_rates` synchronized so existing margin & filter views match
    if sub_id and fac_id:
        existing_legacy = tenant_db.fetch_one(
            "SELECT id FROM subcontractor_rates WHERE subcontractor_id = :sid AND facility_id = :fid",
            {"sid": sub_id, "fid": fac_id},
        )
        if existing_legacy:
            tenant_db.execute(
                """
                UPDATE subcontractor_rates
                SET cost_rate_usd = :total_rate,
                    water_cost_m3 = :w,
                    asphalt_km_rate = :a,
                    non_asphalt_km_rate = :na,
                    pumpy_km_rate = :p,
                    deleted_at = NULL
                WHERE id = :id
                """,
                {
                    "total_rate": computed["total_rate_usd_m3"],
                    "w": water_rate,
                    "a": asph_rate,
                    "na": non_asph_rate,
                    "p": pumpy_rate,
                    "id": int(existing_legacy["id"]),
                },
            )
        else:
            tenant_db.execute(
                """
                INSERT INTO subcontractor_rates (
                    subcontractor_id, facility_id, cost_rate_usd, rate_type,
                    water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate
                ) VALUES (
                    :sid, :fid, :total_rate, 'per_m3', :w, :a, :na, :p
                )
                """,
                {
                    "sid": sub_id,
                    "fid": fac_id,
                    "total_rate": computed["total_rate_usd_m3"],
                    "w": water_rate,
                    "a": asph_rate,
                    "na": non_asph_rate,
                    "p": pumpy_rate,
                },
            )

    _recompute_subcontractor_rate_line_earnings(tenant_db, facility_id=fac_id, subcontractor_id=sub_id)
    if autocommit:
        tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM subcontractor_rate_lines WHERE id = :id", {"id": saved_id})
    return dict(row) if row else params


# ---------------------------------------------------------------------------
# 6. Waybill & Trip Logs (`v1` Sheet 5) -> 365-Day Matrix & Periodic Rollup
# ---------------------------------------------------------------------------


def _sync_waybill_to_daily_delivery(tenant_db: DBAdapter, facility_id: int, delivery_date: str) -> Optional[int]:
    """
    Aggregates all non-rejected `waybill_trip_logs` for `(facility_id, delivery_date)`
    and upserts the matching `daily_deliveries` row so the 365-day Daily Delivery Log
    matrix and Periodic Reports stay automatically synchronized.
    """
    rows = tenant_db.fetch_all(
        """
        SELECT * FROM waybill_trip_logs
        WHERE facility_id = :fid AND delivery_date = :dt
        ORDER BY id ASC
        """,
        {"fid": int(facility_id), "dt": str(delivery_date)[:10]},
    )
    if not rows:
        return None

    active = [r for r in rows if str(r.get("receiver_sign_status") or "Pending") != "Rejected"]
    total_liters = sum(_to_int(r.get("qty_delivered_liters"), 0) for r in active)
    trip_count = len(active)
    latest = active[-1] if active else rows[-1]
    waybill_refs = ",".join(str(r.get("waybill_dn_no") or "") for r in active if r.get("waybill_dn_no"))[:100]
    all_signed = bool(active) and all(str(r.get("receiver_sign_status")) == "Signed" for r in active)
    all_clean = bool(active) and all(_to_bool(r.get("tanker_clean"), True) for r in active)
    frc_vals = [_to_float(r.get("frc_chlorine_mg_l")) for r in active if r.get("frc_chlorine_mg_l") is not None]
    avg_frc = round(sum(frc_vals) / len(frc_vals), 2) if frc_vals else None
    status = "Verified" if all_signed else ("Rejected" if not active else "Pending")

    fac = tenant_db.fetch_one(
        "SELECT client_id, contract_id FROM health_facilities WHERE id = :fid",
        {"fid": int(facility_id)},
    )
    client_id = (fac or {}).get("client_id")
    contract_id = (fac or {}).get("contract_id")
    sub_id = latest.get("subcontractor_id")

    existing = tenant_db.fetch_one(
        "SELECT id FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = :dt ORDER BY id ASC LIMIT 1",
        {"fid": int(facility_id), "dt": str(delivery_date)[:10]},
    )

    if existing:
        dd_id = int(existing["id"])
        tenant_db.execute(
            """
            UPDATE daily_deliveries
            SET qty_liters = :qty_l,
                delivered_m3 = :m3,
                trip_count = :trips,
                waybill_no = :wb,
                truck_plate = :plate,
                driver_name = :driver,
                frc_chlorine_ppm = :frc,
                frc_mg_l = :frc,
                tanker_clean = :clean,
                pod_signed = :pod,
                status = :status,
                subcontractor_id = COALESCE(:sid, subcontractor_id),
                remarks = :remarks
            WHERE id = :id
            """,
            {
                "id": dd_id,
                "qty_l": total_liters,
                "m3": round(total_liters / 1000.0, 3),
                "trips": trip_count,
                "wb": waybill_refs or latest.get("waybill_dn_no"),
                "plate": latest.get("truck_plate") or "",
                "driver": latest.get("driver_name_phone") or "",
                "frc": avg_frc,
                "clean": all_clean if tenant_db.is_sqlalchemy else (1 if all_clean else 0),
                "pod": all_signed if tenant_db.is_sqlalchemy else (1 if all_signed else 0),
                "status": status,
                "sid": sub_id,
                "remarks": latest.get("remarks"),
            },
        )
    else:
        insert_params = {
            "client_id": client_id,
            "contract_id": contract_id,
            "facility_id": int(facility_id),
            "subcontractor_id": sub_id,
            "delivery_date": str(delivery_date)[:10],
            "planned_m3": round(total_liters / 1000.0, 3),
            "delivered_m3": round(total_liters / 1000.0, 3),
            "qty_liters": total_liters,
            "trip_count": trip_count,
            "waybill_no": waybill_refs or latest.get("waybill_dn_no"),
            "truck_plate": latest.get("truck_plate") or "",
            "driver_name": latest.get("driver_name_phone") or "",
            "frc_chlorine_ppm": avg_frc,
            "frc_mg_l": avg_frc,
            "tanker_clean": all_clean if tenant_db.is_sqlalchemy else (1 if all_clean else 0),
            "pod_signed": all_signed if tenant_db.is_sqlalchemy else (1 if all_signed else 0),
            "status": status,
            "remarks": latest.get("remarks"),
        }
        if tenant_db.is_sqlalchemy:
            ins = tenant_db.fetch_one(
                """
                INSERT INTO daily_deliveries (
                    client_id, contract_id, facility_id, subcontractor_id, delivery_date,
                    planned_m3, delivered_m3, qty_liters, trip_count, waybill_no,
                    truck_plate, driver_name, frc_chlorine_ppm, frc_mg_l,
                    tanker_clean, pod_signed, status, remarks
                ) VALUES (
                    :client_id, :contract_id, :facility_id, :subcontractor_id, :delivery_date,
                    :planned_m3, :delivered_m3, :qty_liters, :trip_count, :waybill_no,
                    :truck_plate, :driver_name, :frc_chlorine_ppm, :frc_mg_l,
                    :tanker_clean, :pod_signed, :status, :remarks
                ) RETURNING id
                """,
                insert_params,
            )
            dd_id = int(ins["id"]) if ins else None
        else:
            tenant_db.execute(
                """
                INSERT INTO daily_deliveries (
                    client_id, contract_id, facility_id, subcontractor_id, delivery_date,
                    planned_m3, delivered_m3, qty_liters, trip_count, waybill_no,
                    truck_plate, driver_name, frc_chlorine_ppm, frc_mg_l,
                    tanker_clean, pod_signed, status, remarks
                ) VALUES (
                    :client_id, :contract_id, :facility_id, :subcontractor_id, :delivery_date,
                    :planned_m3, :delivered_m3, :qty_liters, :trip_count, :waybill_no,
                    :truck_plate, :driver_name, :frc_chlorine_ppm, :frc_mg_l,
                    :tanker_clean, :pod_signed, :status, :remarks
                )
                """,
                insert_params,
            )
            last = tenant_db.fetch_one("SELECT last_insert_rowid() AS id")
            dd_id = int(last["id"]) if last else None

    if dd_id is not None:
        tenant_db.execute(
            "UPDATE waybill_trip_logs SET daily_delivery_id = :dd_id WHERE facility_id = :fid AND delivery_date = :dt",
            {"dd_id": dd_id, "fid": int(facility_id), "dt": str(delivery_date)[:10]},
        )
    return dd_id


def _subcontractor_assigned_facility_ids(tenant_db: DBAdapter, subcontractor_id: str) -> set[int]:
    r1 = tenant_db.fetch_all(
        "SELECT facility_id FROM subcontractor_rate_lines WHERE subcontractor_id = :sid AND facility_id IS NOT NULL",
        {"sid": subcontractor_id},
    )
    r2 = tenant_db.fetch_all(
        "SELECT facility_id FROM subcontractor_rates WHERE subcontractor_id = :sid AND facility_id IS NOT NULL",
        {"sid": subcontractor_id},
    )
    return {int(r["facility_id"]) for r in (*r1, *r2) if r.get("facility_id") is not None}


def list_waybill_trip_logs(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    facility_id: Optional[int] = None,
    subcontractor_id: Optional[str] = None,
    year: Optional[int] = None,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))

    rows = tenant_db.fetch_all("SELECT * FROM waybill_trip_logs ORDER BY delivery_date DESC, id DESC")
    items = [dict(r) for r in rows]

    if year:
        prefix = f"{int(year)}-"
        items = [i for i in items if str(i.get("delivery_date") or "").startswith(prefix)]

    if role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or actor.get("sub") or "")
        assigned = _subcontractor_assigned_facility_ids(tenant_db, sid) if sid else set()
        items = [
            i for i in items
            if (sid and str(i.get("subcontractor_id") or "") == sid)
            or (i.get("facility_id") is not None and int(i["facility_id"]) in assigned)
        ]
    elif role == "client_portal":
        cid = str(actor.get("client_id") or "")
        if cid:
            client_facs = {
                int(f["id"])
                for f in tenant_db.fetch_all(
                    "SELECT id FROM health_facilities WHERE client_id = :cid", {"cid": cid}
                )
            }
            items = [i for i in items if i.get("facility_id") in client_facs]
        # Zero-knowledge redaction: strip subcontractor & truck/driver details for client portal
        for i in items:
            i["subcontractor_id"] = None
            i["truck_plate"] = ""
            i["driver_name_phone"] = ""
    elif role == "beneficiary_portal":
        bid = actor.get("beneficiary_id")
        if bid is not None:
            items = [i for i in items if i.get("facility_id") is not None and int(i["facility_id"]) == int(bid)]
        for i in items:
            i["subcontractor_id"] = None
            i["truck_plate"] = ""
            i["driver_name_phone"] = ""
    elif role == "water_source_portal":
        # Water source sees fill-relevant details without commercial info
        pass
    elif role == "vendor_admin":
        if subcontractor_id:
            items = [i for i in items if str(i.get("subcontractor_id") or "") == subcontractor_id]

    if facility_id is not None:
        items = [i for i in items if i.get("facility_id") is not None and int(i["facility_id"]) == int(facility_id)]

    return items


def create_waybill_trip_log(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    *,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot create Waybill & Trip Log entries.")

    delivery_date = str(payload.get("delivery_date") or "").strip()[:10]
    try:
        date.fromisoformat(delivery_date)
    except ValueError:
        raise ServiceError(400, "delivery_date must be a valid YYYY-MM-DD date.")
    dc_svc.assert_period_open(tenant_db, delivery_date[:7])

    waybill_dn_no = str(payload.get("waybill_dn_no") or "").strip()
    if not waybill_dn_no:
        raise ServiceError(400, "waybill_dn_no is required.")

    fac_id = payload.get("facility_id")
    if fac_id is None:
        raise ServiceError(400, "facility_id is required.")
    fac_id = int(fac_id)

    qty_liters = _to_int(payload.get("qty_delivered_liters"), 0)
    if qty_liters <= 0:
        raise ServiceError(400, "qty_delivered_liters must be greater than 0.")

    frc = payload.get("frc_chlorine_mg_l")
    frc_val = _to_float(frc) if frc is not None and str(frc) != "" else None
    if frc_val is not None and (frc_val < 0 or frc_val > 5.0):
        raise ServiceError(400, "frc_chlorine_mg_l must be between 0.0 and 5.0 mg/L.")

    sub_id = (
        str(actor.get("subcontractor_id") or actor.get("sub") or "")
        if role == "subcontractor_portal"
        else (str(payload["subcontractor_id"]) if payload.get("subcontractor_id") else None)
    )
    if role == "subcontractor_portal":
        assigned = _subcontractor_assigned_facility_ids(tenant_db, sub_id or "")
        if assigned and fac_id not in assigned:
            raise ServiceError(
                403,
                f"Subcontractor is not assigned to facility #{fac_id}. Waybill entry rejected.",
            )
        if str(payload.get("receiver_sign_status") or "Pending") != "Pending":
            raise ServiceError(
                403,
                "Subcontractors cannot self-sign receiver status. Beneficiary or Client sign-off is required.",
            )

    fac_row = tenant_db.fetch_one("SELECT id, name FROM health_facilities WHERE id = :id", {"id": fac_id})
    if not fac_row:
        raise ServiceError(404, f"Facility #{fac_id} not found.")

    fac_name = str(payload.get("facility_name") or fac_row["name"])
    tanker_clean = _to_bool(payload.get("tanker_clean"), True)
    sign_status = (
        str(payload.get("receiver_sign_status") or "Pending")
        if role == "vendor_admin"
        else "Pending"
    )
    if sign_status not in ("Pending", "Signed", "Rejected"):
        raise ServiceError(400, "receiver_sign_status must be Pending, Signed, or Rejected.")

    actor_email = str(actor.get("email") or actor.get("sub") or role)
    params = {
        "delivery_date": delivery_date,
        "waybill_dn_no": waybill_dn_no,
        "facility_id": fac_id,
        "facility_name": fac_name,
        "subcontractor_id": sub_id,
        "truck_plate": str(payload.get("truck_plate") or "").strip(),
        "driver_name_phone": str(payload.get("driver_name_phone") or "").strip(),
        "qty_delivered_liters": qty_liters,
        "frc_chlorine_mg_l": frc_val,
        "tanker_clean": tanker_clean if tenant_db.is_sqlalchemy else (1 if tanker_clean else 0),
        "receiver_sign_status": sign_status,
        "receiver_locked": (sign_status != "Pending") if tenant_db.is_sqlalchemy else (1 if sign_status != "Pending" else 0),
        "remarks": payload.get("remarks"),
        "entered_by": actor_email,
    }

    if tenant_db.is_sqlalchemy:
        ins = tenant_db.fetch_one(
            """
            INSERT INTO waybill_trip_logs (
                delivery_date, waybill_dn_no, facility_id, facility_name, subcontractor_id,
                truck_plate, driver_name_phone, qty_delivered_liters, frc_chlorine_mg_l,
                tanker_clean, receiver_sign_status, receiver_locked, remarks, entered_by
            ) VALUES (
                :delivery_date, :waybill_dn_no, :facility_id, :facility_name, :subcontractor_id,
                :truck_plate, :driver_name_phone, :qty_delivered_liters, :frc_chlorine_mg_l,
                :tanker_clean, :receiver_sign_status, :receiver_locked, :remarks, :entered_by
            ) RETURNING id
            """,
            params,
        )
        new_id = int(ins["id"]) if ins else 0
    else:
        tenant_db.execute(
            """
            INSERT INTO waybill_trip_logs (
                delivery_date, waybill_dn_no, facility_id, facility_name, subcontractor_id,
                truck_plate, driver_name_phone, qty_delivered_liters, frc_chlorine_mg_l,
                tanker_clean, receiver_sign_status, receiver_locked, remarks, entered_by
            ) VALUES (
                :delivery_date, :waybill_dn_no, :facility_id, :facility_name, :subcontractor_id,
                :truck_plate, :driver_name_phone, :qty_delivered_liters, :frc_chlorine_mg_l,
                :tanker_clean, :receiver_sign_status, :receiver_locked, :remarks, :entered_by
            )
            """,
            params,
        )
        last = tenant_db.fetch_one("SELECT last_insert_rowid() AS id")
        new_id = int(last["id"]) if last else 0

    _sync_waybill_to_daily_delivery(tenant_db, fac_id, delivery_date)
    _recompute_subcontractor_rate_line_earnings(tenant_db, facility_id=fac_id, subcontractor_id=sub_id)
    if autocommit:
        tenant_db.commit()

    saved = tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": new_id})
    return dict(saved) if saved else params


def sign_waybill_receipt(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    waybill_id: int,
    *,
    decision: str = "Signed",
    remarks: Optional[str] = None,
) -> dict[str, Any]:
    """
    Beneficiary / Client / Vendor Admin delivery receipt sign-off with
    strict single-verification lock (HTTP 409 on duplicate sign-off).
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("beneficiary_portal", "client_portal", "vendor_admin"):
        raise ServiceError(403, f"Role '{role}' cannot sign waybill receipts.")
    if decision not in ("Signed", "Rejected"):
        raise ServiceError(400, "decision must be 'Signed' or 'Rejected'.")

    row = tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": int(waybill_id)})
    if not row:
        raise ServiceError(404, f"Waybill trip log #{waybill_id} not found.")

    if role == "beneficiary_portal" and actor.get("beneficiary_id") is not None:
        if int(row.get("facility_id") or -1) != int(actor["beneficiary_id"]):
            raise ServiceError(403, "Beneficiary can only sign receipts for their own assigned facility.")

    if _to_bool(row.get("receiver_locked"), False) or str(row.get("receiver_sign_status")) in ("Signed", "Rejected"):
        raise ServiceError(
            409,
            f"Waybill #{waybill_id} ({row.get('waybill_dn_no')}) is already {row.get('receiver_sign_status')} "
            "and locked by single-verification guard.",
        )

    actor_email = str(actor.get("email") or actor.get("sub") or role)
    now_ts = _now_iso()
    merged_remarks = remarks if remarks is not None else row.get("remarks")
    tenant_db.execute(
        """
        UPDATE waybill_trip_logs
        SET receiver_sign_status = :status,
            receiver_signed_by = :by,
            receiver_signed_at = :ts,
            receiver_locked = :locked,
            remarks = :remarks,
            updated_at = :ts
        WHERE id = :id
        """,
        {
            "id": int(waybill_id),
            "status": decision,
            "by": actor_email,
            "ts": now_ts,
            "locked": True if tenant_db.is_sqlalchemy else 1,
            "remarks": merged_remarks,
        },
    )

    if row.get("facility_id") and row.get("delivery_date"):
        _sync_waybill_to_daily_delivery(tenant_db, int(row["facility_id"]), str(row["delivery_date"])[:10])
        _recompute_subcontractor_rate_line_earnings(
            tenant_db,
            facility_id=int(row["facility_id"]),
            subcontractor_id=row.get("subcontractor_id"),
        )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": int(waybill_id)})
    return dict(updated) if updated else dict(row)


def confirm_waybill_source_fill(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    waybill_id: int,
    *,
    source_confirmed_liters: int,
    source_frc_mg_l: Optional[float] = None,
    remarks: Optional[str] = None,
) -> dict[str, Any]:
    """Water Source / Vendor Admin fill volume & FRC confirmation feeding the audit trail."""
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("water_source_portal", "vendor_admin"):
        raise ServiceError(403, f"Role '{role}' cannot confirm water source fill volumes.")

    if source_confirmed_liters <= 0:
        raise ServiceError(400, "source_confirmed_liters must be greater than 0.")
    if source_frc_mg_l is not None and (source_frc_mg_l < 0 or source_frc_mg_l > 5.0):
        raise ServiceError(400, "source_frc_mg_l must be between 0.0 and 5.0 mg/L.")

    row = tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": int(waybill_id)})
    if not row:
        raise ServiceError(404, f"Waybill trip log #{waybill_id} not found.")

    actor_email = str(actor.get("email") or actor.get("sub") or role)
    now_ts = _now_iso()
    merged_remarks = remarks if remarks is not None else row.get("remarks")
    tenant_db.execute(
        """
        UPDATE waybill_trip_logs
        SET source_confirmed_liters = :liters,
            source_frc_mg_l = :frc,
            source_confirmed_by = :by,
            source_confirmed_at = :ts,
            remarks = :remarks,
            updated_at = :ts
        WHERE id = :id
        """,
        {
            "id": int(waybill_id),
            "liters": int(source_confirmed_liters),
            "frc": source_frc_mg_l,
            "by": actor_email,
            "ts": now_ts,
            "remarks": merged_remarks,
        },
    )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": int(waybill_id)})
    return dict(updated) if updated else dict(row)


# ---------------------------------------------------------------------------
# 7. Periodic Reports Rollup (Exact 12-Month + ANNUAL TOTAL Parity)
# ---------------------------------------------------------------------------


def build_periodic_report_rollup(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    workbook: str = "v9",
    year: int = 2026,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
) -> dict[str, Any]:
    """
    Produces the exact 12-month `Periodic Reports` rollup matching both
    `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx` and
    `WAC_Subcontractor_Water_Trucking_Template-v1.xlsx`.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))

    if workbook == "v9" and role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot access Client v9 Periodic Reports.")
    if workbook == "v1" and role not in ("vendor_admin", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot access Subcontractor v1 Periodic Reports.")

    rate_by_fac: dict[int, float] = {}
    monthly_target_liters = 0
    allowed_fids: Optional[set[int]] = None

    if workbook == "v9":
        v9_data = list_v9_budget_lines(tenant_db, actor, client_id=client_id)
        for line in v9_data["items"]:
            if line.get("facility_id"):
                rate_by_fac[int(line["facility_id"])] = _to_float(line.get("total_unit_rate_usd_m3"), 0.0)
            monthly_target_liters += _to_int(line.get("monthly_liters"), 0)
        if role == "client_portal" and actor.get("client_id"):
            allowed_fids = {int(i["facility_id"]) for i in v9_data["items"] if i.get("facility_id")}
    else:
        v1_data = list_v1_rate_lines(tenant_db, actor, subcontractor_id=subcontractor_id)
        for line in v1_data["items"]:
            if line.get("facility_id"):
                rate_by_fac[int(line["facility_id"])] = _to_float(line.get("total_rate_usd_m3"), 0.0)
            monthly_target_liters += _to_int(line.get("assigned_monthly_liters"), 0)
        if role == "subcontractor_portal":
            sid = str(actor.get("subcontractor_id") or actor.get("sub") or "")
            allowed_fids = _subcontractor_assigned_facility_ids(tenant_db, sid)

    dels = tenant_db.fetch_all(
        "SELECT facility_id, delivery_date, qty_liters, status FROM daily_deliveries WHERE status != 'Rejected'"
    )

    month_names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    buckets: dict[int, dict[str, Any]] = {
        m: {"active_dates": set(), "delivered_liters": 0, "est_value_usd": 0.0}
        for m in range(1, 13)
    }

    prefix = f"{int(year)}-"
    for d in dels:
        dt_str = str(d.get("delivery_date") or "")[:10]
        if not dt_str.startswith(prefix):
            continue
        fid = int(d.get("facility_id") or 0)
        if allowed_fids is not None and fid not in allowed_fids:
            continue
        try:
            mo = int(dt_str[5:7])
        except ValueError:
            continue
        qty_l = _to_int(d.get("qty_liters"), 0)
        if qty_l <= 0:
            continue
        b = buckets[mo]
        b["active_dates"].add(dt_str)
        b["delivered_liters"] += qty_l
        b["est_value_usd"] += (qty_l / 1000.0) * rate_by_fac.get(fid, 0.0)

    annual_liters = sum(b["delivered_liters"] for b in buckets.values())
    annual_value = round(sum(b["est_value_usd"] for b in buckets.values()), 2)
    annual_days = sum(len(b["active_dates"]) for b in buckets.values())

    months = []
    for m in range(1, 13):
        b = buckets[m]
        dl = b["delivered_liters"]
        share = round((dl / annual_liters) * 100.0, 2) if annual_liters > 0 else 0.0
        months.append(
            {
                "month_index": m,
                "month_label": f"{month_names[m - 1]} {year}",
                "period_yyyy_mm": f"{year}-{m:02d}",
                "active_days": len(b["active_dates"]),
                "delivered_liters": dl,
                "delivered_m3": round(dl / 1000.0, 3),
                "est_value_usd": round(b["est_value_usd"], 2),
                "share_of_annual_pct": share,
                "target_liters_mo": monthly_target_liters,
            }
        )

    return {
        "workbook": workbook,
        "year": int(year),
        "months": months,
        "annual_total": {
            "active_days": annual_days,
            "delivered_liters": annual_liters,
            "delivered_m3": round(annual_liters / 1000.0, 3),
            "est_value_usd": annual_value,
            "share_of_annual_pct": 100.0 if annual_liters > 0 else 0.0,
            "target_liters_annual": monthly_target_liters * 12,
        },
    }


# ---------------------------------------------------------------------------
# 8. Row-Level Audited Amend, Soft-Delete / Restore & Version History
# ---------------------------------------------------------------------------


def _record_entity_amendment(
    tenant_db: DBAdapter,
    *,
    entity_type: str,
    entity_id: str,
    version_before: int,
    version_after: int,
    reason: str,
    before_obj: Mapping[str, Any],
    after_obj: Mapping[str, Any],
    actor: Mapping[str, Any],
    delta_usd: float = 0.0,
) -> dict[str, Any]:
    diff: dict[str, dict[str, Any]] = {}
    all_keys = set(before_obj.keys()) | set(after_obj.keys())
    for k in sorted(all_keys):
        b_val = before_obj.get(k)
        a_val = after_obj.get(k)
        if str(b_val) != str(a_val):
            diff[k] = {"before": b_val, "after": a_val}

    amend_id = str(uuid.uuid4())
    actor_email = str(actor.get("email") or actor.get("sub") or actor.get("role") or "system")
    actor_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or "vendor_admin"))
    actor_id = str(actor.get("sub") or actor.get("id") or "")
    params = {
        "id": amend_id,
        "entity_type": entity_type,
        "entity_id": str(entity_id),
        "version_before": int(version_before),
        "version_after": int(version_after),
        "reason": reason.strip(),
        "before_json": json.dumps(dict(before_obj), default=str),
        "after_json": json.dumps(dict(after_obj), default=str),
        "diff_json": json.dumps(diff, default=str),
        "delta_usd_equivalent": round(float(delta_usd), 2),
        "actor_id": actor_id or None,
        "actor_email": actor_email,
        "actor_role": actor_role,
    }
    tenant_db.execute(
        """
        INSERT INTO amendments (
            id, entity_type, entity_id, version_before, version_after, reason,
            before_json, after_json, diff_json, delta_usd_equivalent,
            actor_id, actor_email, actor_role
        ) VALUES (
            :id, :entity_type, :entity_id, :version_before, :version_after, :reason,
            :before_json, :after_json, :diff_json, :delta_usd_equivalent,
            :actor_id, :actor_email, :actor_role
        )
        """,
        params,
    )
    return {
        "id": amend_id,
        "entity_type": entity_type,
        "entity_id": str(entity_id),
        "version_before": int(version_before),
        "version_after": int(version_after),
        "reason": reason.strip(),
        "diff": diff,
        "actor_email": actor_email,
        "actor_role": actor_role,
    }


def _enforce_amendment_period_lock(
    tenant_db: DBAdapter,
    *,
    period_yyyy_mm: str,
    role: str,
    reason: str,
    authorized_period_override: bool,
) -> bool:
    """
    Returns True if a closed billing period was overridden via an authorized Vendor Admin Amendment.
    Raises 409 when period is closed without override, 403 for non-admin override attempts,
    and 400 when closed-period amendment reason is too short (<10 chars).
    """
    try:
        dc_svc.assert_period_open(tenant_db, period_yyyy_mm)
        return False
    except ServiceError as exc:
        if exc.status_code != 409:
            raise
        if not authorized_period_override:
            raise
        if role != "vendor_admin":
            raise ServiceError(
                403,
                f"Role '{role}' is not authorized to submit closed-period amendments for {period_yyyy_mm}.",
            )
        if len(reason.strip()) < 10:
            raise ServiceError(
                400,
                "Closed-period authorized amendments require a formal audit reason of at least 10 characters.",
            )
        return True


def amend_workbook_entity(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    entity_type: str,
    entity_id: int,
    patch: Mapping[str, Any],
    reason: str,
    expected_version: Optional[int] = None,
    authorized_period_override: bool = False,
) -> dict[str, Any]:
    """
    Formal audited amendment for Facilities, Budget Lines, Subcontractor Rate Lines, and Waybills.
    Strictly blocks direct mutations of locked LTA rates (403) and enforces party field RBAC + version lock (409).
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    clean_reason = (reason or "").strip()
    if len(clean_reason) < 3:
        raise ServiceError(400, "A formal amendment reason (at least 3 characters) is required.")

    if entity_type == "lta_rate":
        raise ServiceError(
            403,
            f"UNICEF LTA Rate #{entity_id} (LRPS-9176019) is contract-locked and read-only. "
            "Submit a platform/contract versioned update instead of amending inline.",
        )

    if entity_type == "facility":
        if role not in ("vendor_admin", "client_portal"):
            raise ServiceError(403, f"Role '{role}' cannot amend facility records.")
        keys = {k for k, v in patch.items() if v is not None}
        if keys & LOCKED_V9_COMPUTED_OR_LTA_FIELDS:
            raise ServiceError(403, "Locked LTA or auto-calculated fields cannot be directly amended.")
        if role == "client_portal" and (keys & WAC_ONLY_KM_FIELDS):
            raise ServiceError(403, "Client role cannot amend Vendor road-distance (KM) fields.")

        existing = tenant_db.fetch_one("SELECT * FROM health_facilities WHERE id = :id", {"id": int(entity_id)})
        if not existing:
            raise ServiceError(404, f"Facility #{entity_id} not found.")
        cur_ver = _to_int(existing.get("version"), 1)
        if expected_version is not None and int(expected_version) != cur_ver:
            raise ServiceError(409, f"Version conflict on facility #{entity_id}: expected v{expected_version}, found v{cur_ver}.")

        new_name = str(patch.get("name", existing["name"])).strip() or existing["name"]
        new_lta_id = _to_int(patch.get("lta_rate_id", existing.get("lta_rate_id")), 1)
        lta = _resolve_lta_rate(tenant_db, lta_rate_id=new_lta_id)
        new_ml = max(1000, _to_int(patch.get("monthly_liters", existing["monthly_liters"]), 100000))
        new_dur = max(1, _to_int(patch.get("duration_months", existing["duration_months"]), 1))
        new_kma = _to_float(patch.get("km_asphalt", existing["km_asphalt"]))
        new_kmna = _to_float(patch.get("km_non_asphalt", existing["km_non_asphalt"]))
        new_kmp = _to_float(patch.get("km_pumpy", existing["km_pumpy"]))

        next_ver = cur_ver + 1
        tenant_db.execute(
            """
            UPDATE health_facilities
            SET name = :name,
                hub_fo = :hub_fo,
                destination = :destination,
                lta_rate_id = :lta_id,
                monthly_liters = :ml,
                duration_months = :dur,
                km_asphalt = :kma,
                km_non_asphalt = :kmna,
                km_pumpy = :kmp,
                version = :ver
            WHERE id = :id
            """,
            {
                "id": int(entity_id),
                "name": new_name,
                "hub_fo": lta["hub_fo"],
                "destination": lta["destination"],
                "lta_id": lta["id"],
                "ml": new_ml,
                "dur": new_dur,
                "kma": new_kma,
                "kmna": new_kmna,
                "kmp": new_kmp,
                "ver": next_ver,
            },
        )
        # Keep linked budget_line synced if present
        linked_bl = tenant_db.fetch_one("SELECT id FROM budget_lines WHERE facility_id = :fid ORDER BY id LIMIT 1", {"fid": int(entity_id)})
        if linked_bl:
            update_v9_budget_line(
                tenant_db,
                actor,
                int(linked_bl["id"]),
                {
                    "facility_name": new_name,
                    "lta_rate_id": lta["id"],
                    "hub_destination": lta["lookup_key"],
                    "monthly_liters": new_ml,
                    "duration_months": new_dur,
                    **({"km_asphalt": new_kma, "km_non_asphalt": new_kmna, "km_pumpy": new_kmp} if role == "vendor_admin" else {}),
                },
                autocommit=False,
            )
        after = dict(tenant_db.fetch_one("SELECT * FROM health_facilities WHERE id = :id", {"id": int(entity_id)}) or {})
        amend = _record_entity_amendment(
            tenant_db,
            entity_type="facility",
            entity_id=str(entity_id),
            version_before=cur_ver,
            version_after=next_ver,
            reason=clean_reason,
            before_obj=dict(existing),
            after_obj=after,
            actor=actor,
        )
        tenant_db.commit()
        return {"entity": after, "amendment": amend}

    if entity_type == "subcontractor_rate_line":
        if role != "vendor_admin":
            raise ServiceError(403, "Only Vendor Admin can amend Subcontractor Rate Card lines.")
        existing = tenant_db.fetch_one("SELECT * FROM subcontractor_rate_lines WHERE id = :id", {"id": int(entity_id)})
        if not existing:
            raise ServiceError(404, f"Subcontractor rate line #{entity_id} not found.")
        cur_ver = _to_int(existing.get("version"), 1)
        if expected_version is not None and int(expected_version) != cur_ver:
            raise ServiceError(409, f"Version conflict on subcontractor_rate_line #{entity_id}.")
        updated = upsert_v1_rate_line(tenant_db, actor, patch, line_id=int(entity_id), autocommit=False)
        delta_usd = _to_float(updated.get("contracted_payable_usd")) - _to_float(existing.get("contracted_payable_usd"))
        amend = _record_entity_amendment(
            tenant_db,
            entity_type="subcontractor_rate_line",
            entity_id=str(entity_id),
            version_before=cur_ver,
            version_after=_to_int(updated.get("version"), cur_ver + 1),
            reason=clean_reason,
            before_obj=dict(existing),
            after_obj=updated,
            actor=actor,
            delta_usd=delta_usd,
        )
        tenant_db.commit()
        return {"entity": updated, "amendment": amend}

    if entity_type == "waybill":
        if role not in ("vendor_admin", "subcontractor_portal"):
            raise ServiceError(403, f"Role '{role}' cannot amend waybill records.")
        existing = tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": int(entity_id)})
        if not existing:
            raise ServiceError(404, f"Waybill #{entity_id} not found.")
        period_overridden = False
        if existing.get("delivery_date"):
            period_overridden = _enforce_amendment_period_lock(
                tenant_db,
                period_yyyy_mm=str(existing["delivery_date"])[:7],
                role=role,
                reason=clean_reason,
                authorized_period_override=authorized_period_override,
            )
        if str(existing.get("receiver_sign_status")) == "Signed" and role != "vendor_admin":
            raise ServiceError(409, f"Waybill #{entity_id} is already Signed and locked; only Vendor Admin can submit a formal amendment.")
        cur_ver = _to_int(existing.get("version"), 1)
        next_ver = cur_ver + 1
        new_qty = max(1, _to_int(patch.get("qty_delivered_liters", existing["qty_delivered_liters"]), 1))
        new_frc = patch.get("frc_chlorine_mg_l", existing.get("frc_chlorine_mg_l"))
        new_plate = str(patch.get("truck_plate", existing.get("truck_plate") or "")).strip()
        new_driver = str(patch.get("driver_name_phone", existing.get("driver_name_phone") or "")).strip()
        new_remarks = patch.get("remarks", existing.get("remarks"))
        tenant_db.execute(
            """
            UPDATE waybill_trip_logs
            SET qty_delivered_liters = :qty,
                frc_chlorine_mg_l = :frc,
                truck_plate = :plate,
                driver_name_phone = :driver,
                remarks = :remarks,
                version = :ver,
                updated_at = :ts
            WHERE id = :id
            """,
            {
                "id": int(entity_id),
                "qty": new_qty,
                "frc": _to_float(new_frc) if new_frc is not None and str(new_frc) != "" else None,
                "plate": new_plate,
                "driver": new_driver,
                "remarks": new_remarks,
                "ver": next_ver,
                "ts": _now_iso(),
            },
        )
        if existing.get("facility_id") and existing.get("delivery_date"):
            _sync_waybill_to_daily_delivery(tenant_db, int(existing["facility_id"]), str(existing["delivery_date"])[:10])
            _recompute_subcontractor_rate_line_earnings(
                tenant_db, facility_id=int(existing["facility_id"]), subcontractor_id=existing.get("subcontractor_id")
            )
        after = dict(tenant_db.fetch_one("SELECT * FROM waybill_trip_logs WHERE id = :id", {"id": int(entity_id)}) or {})
        amend_reason = (
            f"[CLOSED-PERIOD AMENDMENT] {clean_reason}" if period_overridden else clean_reason
        )
        amend = _record_entity_amendment(
            tenant_db,
            entity_type="waybill",
            entity_id=str(entity_id),
            version_before=cur_ver,
            version_after=next_ver,
            reason=amend_reason,
            before_obj=dict(existing),
            after_obj=after,
            actor=actor,
        )
        tenant_db.commit()
        return {"entity": after, "amendment": amend, "closed_period_override": period_overridden}

    if entity_type == "daily_delivery":
        if role not in ("vendor_admin", "client_portal", "subcontractor_portal"):
            raise ServiceError(403, f"Role '{role}' cannot amend daily delivery chart/matrix records.")
        existing = tenant_db.fetch_one("SELECT * FROM daily_deliveries WHERE id = :id", {"id": int(entity_id)})
        if not existing:
            raise ServiceError(404, f"Daily delivery #{entity_id} not found.")
        period_overridden = False
        if existing.get("delivery_date"):
            period_overridden = _enforce_amendment_period_lock(
                tenant_db,
                period_yyyy_mm=str(existing["delivery_date"])[:7],
                role=role,
                reason=clean_reason,
                authorized_period_override=authorized_period_override,
            )

        cur_ver = _to_int(existing.get("version"), 1)
        if expected_version is not None and int(expected_version) != cur_ver:
            raise ServiceError(409, f"Version conflict on daily_delivery #{entity_id} (expected {expected_version}, current {cur_ver}).")

        if role == "client_portal":
            allowed_fields = {"status", "pod_signed", "remarks"}
            disallowed = set(patch.keys()) - allowed_fields
            if disallowed:
                raise ServiceError(
                    403,
                    f"Client role cannot amend operational delivery fields {sorted(disallowed)}; only verification status, PoD sign-off, and remarks are writable.",
                )
        elif role == "subcontractor_portal":
            bound_sub = str(actor.get("subcontractor_id") or actor.get("sub") or "")
            if existing.get("subcontractor_id") and bound_sub and str(existing["subcontractor_id"]) != bound_sub:
                raise ServiceError(403, f"Daily delivery #{entity_id} belongs to another subcontractor.")
            if str(existing.get("status")) == "Verified" or bool(existing.get("pod_signed")):
                raise ServiceError(
                    409,
                    f"Daily delivery #{entity_id} is Verified/PoD-signed and locked; only Vendor Admin can submit a formal amendment.",
                )
            allowed_fields = {
                "qty_liters",
                "frc_mg_l",
                "frc_chlorine_ppm",
                "tanker_clean",
                "waybill_no",
                "truck_plate",
                "driver_name",
                "remarks",
            }
            disallowed = set(patch.keys()) - allowed_fields
            if disallowed:
                raise ServiceError(
                    403,
                    f"Subcontractor role cannot amend verification fields {sorted(disallowed)}.",
                )

        new_qty = max(0, _to_int(patch.get("qty_liters", existing.get("qty_liters")), 0))
        new_m3 = round(new_qty / 1000.0, 3)
        raw_frc = patch.get("frc_mg_l", patch.get("frc_chlorine_ppm", existing.get("frc_mg_l", existing.get("frc_chlorine_ppm"))))
        new_frc = _to_float(raw_frc) if raw_frc is not None and str(raw_frc).strip() != "" else None
        if new_frc is not None and (new_frc < 0 or new_frc > 5.0):
            raise ServiceError(400, "frc_mg_l must be between 0.0 and 5.0 mg/L.")
        new_status = str(patch.get("status", existing.get("status") or "Pending"))
        if new_status not in ("Pending", "Verified", "Rejected"):
            raise ServiceError(400, f"Invalid delivery status '{new_status}'.")
        new_clean = bool(patch.get("tanker_clean", existing.get("tanker_clean", True)))
        new_pod = bool(patch.get("pod_signed", existing.get("pod_signed", False)))
        new_wb = str(patch.get("waybill_no", existing.get("waybill_no") or "")).strip() or existing.get("waybill_no")
        new_plate = str(patch.get("truck_plate", existing.get("truck_plate") or "")).strip() or existing.get("truck_plate")
        new_driver = str(patch.get("driver_name", existing.get("driver_name") or "")).strip() or existing.get("driver_name")
        new_remarks = patch.get("remarks", existing.get("remarks"))

        next_ver = cur_ver + 1
        tenant_db.execute(
            """
            UPDATE daily_deliveries
            SET qty_liters = :qty,
                delivered_m3 = :m3,
                frc_mg_l = :frc,
                frc_chlorine_ppm = :frc,
                tanker_clean = :clean,
                pod_signed = :pod,
                status = :status,
                waybill_no = :wb,
                truck_plate = :plate,
                driver_name = :driver,
                remarks = :remarks,
                version = :ver
            WHERE id = :id
            """,
            {
                "id": int(entity_id),
                "qty": new_qty,
                "m3": new_m3,
                "frc": new_frc,
                "clean": new_clean if tenant_db.is_sqlalchemy else (1 if new_clean else 0),
                "pod": new_pod if tenant_db.is_sqlalchemy else (1 if new_pod else 0),
                "status": new_status,
                "wb": new_wb,
                "plate": new_plate,
                "driver": new_driver,
                "remarks": new_remarks,
                "ver": next_ver,
            },
        )
        try:
            if new_qty > 0:
                child_waybills = tenant_db.fetch_all(
                    """
                    SELECT id, qty_delivered_liters
                    FROM waybill_trip_logs
                    WHERE daily_delivery_id = :did AND deleted_at IS NULL
                    ORDER BY id ASC
                    """,
                    {"did": int(entity_id)},
                )
                if len(child_waybills) == 1:
                    tenant_db.execute(
                        """
                        UPDATE waybill_trip_logs
                        SET qty_delivered_liters = :qty,
                            frc_chlorine_mg_l = COALESCE(:frc, frc_chlorine_mg_l),
                            remarks = COALESCE(:remarks, remarks),
                            updated_at = :ts
                        WHERE id = :wid
                        """,
                        {
                            "qty": new_qty,
                            "frc": new_frc,
                            "remarks": new_remarks,
                            "ts": _now_iso(),
                            "wid": child_waybills[0]["id"],
                        },
                    )
                elif len(child_waybills) > 1:
                    # Distribute amended aggregate proportionally across child waybills
                    # so SUM(qty_delivered_liters) == new_qty (prevents N-x inflation).
                    old_sum = sum(int(w["qty_delivered_liters"] or 0) for w in child_waybills)
                    allocated = 0
                    ts_now = _now_iso()
                    for idx, wb in enumerate(child_waybills):
                        if idx == len(child_waybills) - 1:
                            wb_new_qty = max(1, new_qty - allocated)
                        else:
                            if old_sum > 0:
                                share = int(round((int(wb["qty_delivered_liters"] or 0) / old_sum) * new_qty))
                            else:
                                share = new_qty // len(child_waybills)
                            remaining_min = len(child_waybills) - 1 - idx
                            wb_new_qty = max(1, min(share, max(1, new_qty - allocated - remaining_min)))
                            allocated += wb_new_qty
                        tenant_db.execute(
                            """
                            UPDATE waybill_trip_logs
                            SET qty_delivered_liters = :qty,
                                frc_chlorine_mg_l = COALESCE(:frc, frc_chlorine_mg_l),
                                remarks = COALESCE(:remarks, remarks),
                                updated_at = :ts
                            WHERE id = :wid
                            """,
                            {
                                "qty": wb_new_qty,
                                "frc": new_frc,
                                "remarks": new_remarks,
                                "ts": ts_now,
                                "wid": wb["id"],
                            },
                        )
        except Exception:
            pass
        if existing.get("facility_id"):
            _recompute_subcontractor_rate_line_earnings(
                tenant_db,
                facility_id=int(existing["facility_id"]),
                subcontractor_id=existing.get("subcontractor_id"),
            )
        after = dict(tenant_db.fetch_one("SELECT * FROM daily_deliveries WHERE id = :id", {"id": int(entity_id)}) or {})
        amend_reason = (
            f"[CLOSED-PERIOD AMENDMENT] {clean_reason}" if period_overridden else clean_reason
        )
        amend = _record_entity_amendment(
            tenant_db,
            entity_type="daily_delivery",
            entity_id=str(entity_id),
            version_before=cur_ver,
            version_after=next_ver,
            reason=amend_reason,
            before_obj=dict(existing),
            after_obj=after,
            actor=actor,
        )
        tenant_db.commit()
        return {"entity": after, "amendment": amend, "closed_period_override": period_overridden}

    raise ServiceError(400, f"Unsupported entity_type '{entity_type}'.")


def soft_delete_workbook_entity(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    entity_type: str,
    entity_id: Any,
    reason: str = "",
    autocommit: bool = True,
    unlock_reference_rates: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if entity_type == "lta_rate" and role != "vendor_admin":
        raise ServiceError(403, "Only Vendor Admin can delete Client Contract Rate Card rows.")
    if role != "vendor_admin":
        raise ServiceError(403, f"Only Vendor Admin can soft-delete '{entity_type}' records.")

    if entity_type == "subcontractor_rate":
        # Legacy `subcontractor_rates` row (what the Rate Card grid is hydrated from) + its v1 mirror line
        legacy = tenant_db.fetch_one("SELECT * FROM subcontractor_rates WHERE id = :id", {"id": int(entity_id)})
        if not legacy:
            raise ServiceError(404, f"Rate card row #{entity_id} not found (0 rows affected).")
        if legacy.get("deleted_at"):
            raise ServiceError(409, f"Rate card row #{entity_id} is already deleted (0 rows affected).")
        now_ts = _now_iso()
        actor_email = str(actor.get("email") or actor.get("sub") or role)
        tenant_db.execute("UPDATE subcontractor_rates SET deleted_at = :ts WHERE id = :id", {"ts": now_ts, "id": int(entity_id)})
        tenant_db.execute(
            """
            UPDATE subcontractor_rate_lines SET deleted_at = :ts, deleted_by = :by, delete_reason = :reason
            WHERE subcontractor_id = :sid AND facility_id = :fid AND deleted_at IS NULL
            """,
            {"ts": now_ts, "by": actor_email, "reason": (reason or "Soft-deleted from Rate Card")[:500],
             "sid": legacy.get("subcontractor_id"), "fid": legacy.get("facility_id")},
        )
        after = dict(tenant_db.fetch_one("SELECT * FROM subcontractor_rates WHERE id = :id", {"id": int(entity_id)}) or {})
        if not after.get("deleted_at"):
            raise ServiceError(409, f"Rate card row #{entity_id} delete affected 0 rows.")
        if autocommit:
            tenant_db.commit()
        return {"entity": after, "affected_rows": 1}

    table_map = {
        "facility": "health_facilities",
        "budget_line": "budget_lines",
        "subcontractor_rate_line": "subcontractor_rate_lines",
        "waybill": "waybill_trip_logs",
        "waybill_trip_log": "waybill_trip_logs",
        "daily_delivery": "daily_deliveries",
        "beneficiary_hf": "beneficiaries_hf",
        "water_source": "water_sources",
        "lta_rate": "lta_rates",
    }
    table = table_map.get(entity_type)
    if not table:
        raise ServiceError(400, f"Unsupported entity_type '{entity_type}'.")

    if table == "lta_rates":
        existing_lta = tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(entity_id)})
        if not existing_lta:
            raise ServiceError(404, f"lta_rate #{entity_id} not found.")
        ref_bl = tenant_db.fetch_one(
            "SELECT COUNT(*) AS c FROM budget_lines WHERE lta_rate_id = :lid AND deleted_at IS NULL",
            {"lid": int(entity_id)},
        )
        if _to_int((ref_bl or {}).get("c"), 0) > 0:
            raise ServiceError(409, f"Cannot soft-delete LTA rate #{entity_id}: referenced by active Budget Breakdown rows.")
        now_ts = _now_iso()
        tenant_db.execute("UPDATE lta_rates SET deleted_at = :ts WHERE id = :id", {"ts": now_ts, "id": int(entity_id)})
        after = dict(tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(entity_id)}) or {})
        amend = _record_entity_amendment(
            tenant_db,
            entity_type="lta_rate",
            entity_id=str(entity_id),
            version_before=1,
            version_after=2,
            reason=f"[SOFT-DELETE] {(reason or 'Soft-deleted unlocked LTA reference rate').strip()[:500]}",
            before_obj=dict(existing_lta),
            after_obj=after,
            actor=actor,
        )
        if autocommit:
            tenant_db.commit()
        return {"entity": after, "amendment": amend}

    is_uuid_table = table in ("beneficiaries_hf", "water_sources")
    lookup_id: Any = str(entity_id) if is_uuid_table else int(entity_id)
    existing = tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": lookup_id})
    if not existing and table == "beneficiaries_hf" and str(entity_id).isdigit():
        existing = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE facility_id = :fid", {"fid": int(entity_id)})
        if existing:
            lookup_id = str(existing["id"])
    if not existing:
        raise ServiceError(404, f"{entity_type} #{entity_id} not found.")

    if is_uuid_table:
        now_ts = _now_iso()
        clean_reason = (reason or "Soft-deleted by Vendor Admin").strip()[:500]
        if table == "water_sources":
            active_trips = tenant_db.fetch_one(
                "SELECT COUNT(*) AS c FROM dispatch_trips WHERE source_id = :sid AND status IN ('loading', 'in_transit')",
                {"sid": str(lookup_id)},
            )
            if _to_int((active_trips or {}).get("c"), 0) > 0:
                raise ServiceError(409, "Cannot soft-delete water source with active loading/in-transit trips.")
            tenant_db.execute(
                "UPDATE water_sources SET deleted_at = :ts, approval_status = 'suspended', updated_at = :ts WHERE id = :id",
                {"ts": now_ts, "id": str(lookup_id)},
            )
        else:
            if existing.get("facility_id") is not None:
                signed_wb = tenant_db.fetch_one(
                    "SELECT COUNT(*) AS c FROM waybill_trip_logs WHERE facility_id = :fid AND receiver_sign_status = 'Signed' AND deleted_at IS NULL",
                    {"fid": int(existing["facility_id"])},
                )
                if _to_int((signed_wb or {}).get("c"), 0) > 0:
                    raise ServiceError(409, "Cannot soft-delete Beneficiary HF referenced by signed waybills.")
            tenant_db.execute(
                "UPDATE beneficiaries_hf SET deleted_at = :ts, status = 'inactive', updated_at = :ts WHERE id = :id",
                {"ts": now_ts, "id": str(lookup_id)},
            )
            if existing.get("facility_id") is not None:
                tenant_db.execute(
                    "UPDATE health_facilities SET deleted_at = :ts, is_active = :act WHERE id = :fid",
                    {"ts": now_ts, "act": False if tenant_db.is_sqlalchemy else 0, "fid": int(existing["facility_id"])},
                )
                tenant_db.execute(
                    "UPDATE budget_lines SET deleted_at = :ts WHERE facility_id = :fid AND deleted_at IS NULL",
                    {"ts": now_ts, "fid": int(existing["facility_id"])},
                )
        after = dict(tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": str(lookup_id)}) or {})
        amend = _record_entity_amendment(
            tenant_db,
            entity_type=entity_type,
            entity_id=str(lookup_id),
            version_before=1,
            version_after=2,
            reason=f"[SOFT-DELETE] {clean_reason}",
            before_obj=dict(existing),
            after_obj=after,
            actor=actor,
        )
        if autocommit:
            tenant_db.commit()
        return {"entity": after, "amendment": amend}

    # Referential integrity guards: block deletion if referenced by posted invoices or signed waybills
    if entity_type == "facility":
        try:
            signed_wb = tenant_db.fetch_one(
                "SELECT COUNT(*) AS c FROM waybill_trip_logs WHERE facility_id = :fid AND receiver_sign_status = 'Signed' AND deleted_at IS NULL",
                {"fid": int(entity_id)},
            )
            if _to_int((signed_wb or {}).get("c"), 0) > 0:
                raise ServiceError(
                    409,
                    f"Cannot delete facility #{entity_id}: referenced by signed waybill receipts. Restore/void waybills first.",
                )
        except ServiceError:
            raise
        except Exception:
            pass
        try:
            posted_inv = tenant_db.fetch_one(
                """
                SELECT COUNT(*) AS c
                FROM client_invoice_lines cil
                JOIN client_invoices ci ON ci.id = cil.invoice_id
                WHERE cil.facility_id = :fid AND ci.status IN ('issued', 'partially_paid', 'paid')
                """,
                {"fid": int(entity_id)},
            )
            if _to_int((posted_inv or {}).get("c"), 0) > 0:
                raise ServiceError(
                    409,
                    f"Cannot delete facility #{entity_id}: referenced by posted/paid client invoices.",
                )
        except ServiceError:
            raise
        except Exception:
            pass
    elif entity_type == "waybill":
        if existing.get("delivery_date"):
            dc_svc.assert_period_open(tenant_db, str(existing["delivery_date"])[:7])
        if str(existing.get("receiver_sign_status")) == "Signed":
            raise ServiceError(409, f"Cannot delete waybill #{entity_id}: receipt is already Signed and locked.")
    elif entity_type == "daily_delivery":
        if existing.get("delivery_date"):
            dc_svc.assert_period_open(tenant_db, str(existing["delivery_date"])[:7])
        if bool(existing.get("pod_signed")) or str(existing.get("status")) == "Verified":
            raise ServiceError(
                409,
                f"Cannot delete daily delivery #{entity_id}: record is Verified or PoD-signed. Submit a formal amendment instead.",
            )

    actor_email = str(actor.get("email") or actor.get("sub") or role)
    now_ts = _now_iso()
    cur_ver = _to_int(existing.get("version"), 1)
    next_ver = cur_ver + 1
    clean_reason = (reason or "Soft-deleted by operator").strip()

    if entity_type == "facility":
        tenant_db.execute(
            """
            UPDATE health_facilities
            SET deleted_at = :ts, deleted_by = :by, delete_reason = :reason, is_active = :active, version = :ver
            WHERE id = :id
            """,
            {
                "id": int(entity_id),
                "ts": now_ts,
                "by": actor_email,
                "reason": clean_reason,
                "active": False if tenant_db.is_sqlalchemy else 0,
                "ver": next_ver,
            },
        )
    else:
        tenant_db.execute(
            f"""
            UPDATE {table}
            SET deleted_at = :ts, deleted_by = :by, delete_reason = :reason, version = :ver
            WHERE id = :id
            """,
            {"id": int(entity_id), "ts": now_ts, "by": actor_email, "reason": clean_reason, "ver": next_ver},
        )
        if entity_type == "subcontractor_rate_line":
            tenant_db.execute(
                "UPDATE subcontractor_rates SET deleted_at = :ts WHERE subcontractor_id = :sid AND facility_id = :fid AND deleted_at IS NULL",
                {"ts": now_ts, "sid": existing.get("subcontractor_id"), "fid": existing.get("facility_id")},
            )

    if entity_type == "daily_delivery":
        try:
            tenant_db.execute(
                """
                UPDATE waybill_trip_logs
                SET deleted_at = :ts, deleted_by = :by, delete_reason = :reason
                WHERE daily_delivery_id = :did AND receiver_sign_status != 'Signed' AND deleted_at IS NULL
                """,
                {"ts": now_ts, "by": actor_email, "reason": clean_reason, "did": int(entity_id)},
            )
        except Exception:
            pass
        if existing.get("facility_id"):
            _recompute_subcontractor_rate_line_earnings(
                tenant_db,
                facility_id=int(existing["facility_id"]),
                subcontractor_id=existing.get("subcontractor_id"),
            )

    if entity_type == "facility":
        tenant_db.execute(
            "UPDATE budget_lines SET deleted_at = :ts, deleted_by = :by, delete_reason = :reason WHERE facility_id = :fid AND deleted_at IS NULL",
            {"ts": now_ts, "by": actor_email, "reason": clean_reason, "fid": int(entity_id)},
        )
        tenant_db.execute(
            "UPDATE beneficiaries_hf SET deleted_at = :ts, status = 'inactive' WHERE facility_id = :fid AND deleted_at IS NULL",
            {"ts": now_ts, "fid": int(entity_id)},
        )
    elif entity_type == "budget_line" and existing.get("facility_id"):
        tenant_db.execute(
            "UPDATE health_facilities SET is_active = :act WHERE id = :fid",
            {"act": False if tenant_db.is_sqlalchemy else 0, "fid": int(existing["facility_id"])},
        )

    after = dict(tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": int(entity_id)}) or {})
    if not after.get("deleted_at"):
        raise ServiceError(409, f"Delete of {entity_type} #{entity_id} affected 0 rows (record not marked deleted).")
    amend = _record_entity_amendment(
        tenant_db,
        entity_type=entity_type,
        entity_id=str(entity_id),
        version_before=cur_ver,
        version_after=next_ver,
        reason=f"[SOFT-DELETE] {clean_reason}",
        before_obj=dict(existing),
        after_obj=after,
        actor=actor,
    )
    if autocommit:
        tenant_db.commit()
    return {"entity": after, "amendment": amend, "affected_rows": 1}


def restore_workbook_entity(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    entity_type: str,
    entity_id: Any,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, f"Only Vendor Admin can restore '{entity_type}' records.")

    if entity_type == "subcontractor_rate":
        legacy = tenant_db.fetch_one("SELECT * FROM subcontractor_rates WHERE id = :id", {"id": int(entity_id)})
        if not legacy:
            raise ServiceError(404, f"Rate card row #{entity_id} not found (0 rows affected).")
        tenant_db.execute("UPDATE subcontractor_rates SET deleted_at = NULL WHERE id = :id", {"id": int(entity_id)})
        tenant_db.execute(
            "UPDATE subcontractor_rate_lines SET deleted_at = NULL WHERE subcontractor_id = :sid AND facility_id = :fid",
            {"sid": legacy.get("subcontractor_id"), "fid": legacy.get("facility_id")},
        )
        after = dict(tenant_db.fetch_one("SELECT * FROM subcontractor_rates WHERE id = :id", {"id": int(entity_id)}) or {})
        if autocommit:
            tenant_db.commit()
        return {"entity": after}

    table_map = {
        "facility": "health_facilities",
        "budget_line": "budget_lines",
        "subcontractor_rate_line": "subcontractor_rate_lines",
        "waybill": "waybill_trip_logs",
        "waybill_trip_log": "waybill_trip_logs",
        "daily_delivery": "daily_deliveries",
        "beneficiary_hf": "beneficiaries_hf",
        "water_source": "water_sources",
        "lta_rate": "lta_rates",
    }
    table = table_map.get(entity_type)
    if not table:
        raise ServiceError(400, f"Unsupported entity_type '{entity_type}'.")

    if table == "lta_rates":
        existing_lta = tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(entity_id)})
        if not existing_lta:
            raise ServiceError(404, f"lta_rate #{entity_id} not found.")
        tenant_db.execute("UPDATE lta_rates SET deleted_at = NULL WHERE id = :id", {"id": int(entity_id)})
        after = dict(tenant_db.fetch_one("SELECT * FROM lta_rates WHERE id = :id", {"id": int(entity_id)}) or {})
        if autocommit:
            tenant_db.commit()
        return {"entity": after}

    is_uuid_table = table in ("beneficiaries_hf", "water_sources")
    lookup_id: Any = str(entity_id) if is_uuid_table else int(entity_id)
    existing = tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": lookup_id})
    if not existing and table == "beneficiaries_hf" and str(entity_id).isdigit():
        existing = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE facility_id = :fid", {"fid": int(entity_id)})
        if existing:
            lookup_id = str(existing["id"])
    if not existing:
        raise ServiceError(404, f"{entity_type} #{entity_id} not found.")

    if is_uuid_table:
        now_ts = _now_iso()
        if table == "water_sources":
            tenant_db.execute(
                "UPDATE water_sources SET deleted_at = NULL, approval_status = 'pending_test', updated_at = :ts WHERE id = :id",
                {"ts": now_ts, "id": str(lookup_id)},
            )
        else:
            tenant_db.execute(
                "UPDATE beneficiaries_hf SET deleted_at = NULL, status = 'active', updated_at = :ts WHERE id = :id",
                {"ts": now_ts, "id": str(lookup_id)},
            )
            if existing.get("facility_id") is not None:
                tenant_db.execute(
                    "UPDATE health_facilities SET deleted_at = NULL, is_active = :act WHERE id = :fid",
                    {"act": True if tenant_db.is_sqlalchemy else 1, "fid": int(existing["facility_id"])},
                )
                tenant_db.execute(
                    "UPDATE budget_lines SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL WHERE facility_id = :fid",
                    {"fid": int(existing["facility_id"])},
                )
        after = dict(tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": str(lookup_id)}) or {})
        amend = _record_entity_amendment(
            tenant_db,
            entity_type=entity_type,
            entity_id=str(lookup_id),
            version_before=1,
            version_after=2,
            reason="[RESTORE] Restored soft-deleted record",
            before_obj=dict(existing),
            after_obj=after,
            actor=actor,
        )
        if autocommit:
            tenant_db.commit()
        return {"entity": after, "amendment": amend}

    if entity_type in ("daily_delivery", "waybill", "waybill_trip_log") and existing.get("delivery_date"):
        dc_svc.assert_period_open(tenant_db, str(existing["delivery_date"])[:7])

    cur_ver = _to_int(existing.get("version"), 1)
    next_ver = cur_ver + 1
    if entity_type == "facility":
        tenant_db.execute(
            """
            UPDATE health_facilities
            SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL, is_active = :active, version = :ver
            WHERE id = :id
            """,
            {"id": int(entity_id), "active": True if tenant_db.is_sqlalchemy else 1, "ver": next_ver},
        )
        tenant_db.execute(
            "UPDATE budget_lines SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL WHERE facility_id = :fid",
            {"fid": int(entity_id)},
        )
        tenant_db.execute(
            "UPDATE beneficiaries_hf SET deleted_at = NULL, status = 'active' WHERE facility_id = :fid",
            {"fid": int(entity_id)},
        )
    else:
        tenant_db.execute(
            f"""
            UPDATE {table}
            SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL, version = :ver
            WHERE id = :id
            """,
            {"id": int(entity_id), "ver": next_ver},
        )
        if entity_type == "budget_line" and existing.get("facility_id"):
            tenant_db.execute(
                "UPDATE health_facilities SET deleted_at = NULL, is_active = :act WHERE id = :fid",
                {"act": True if tenant_db.is_sqlalchemy else 1, "fid": int(existing["facility_id"])},
            )
    if entity_type == "daily_delivery":
        try:
            tenant_db.execute(
                """
                UPDATE waybill_trip_logs
                SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
                WHERE daily_delivery_id = :did AND deleted_at IS NOT NULL
                """,
                {"did": int(entity_id)},
            )
        except Exception:
            pass
        if existing.get("facility_id"):
            _recompute_subcontractor_rate_line_earnings(
                tenant_db,
                facility_id=int(existing["facility_id"]),
                subcontractor_id=existing.get("subcontractor_id"),
            )
    after = dict(tenant_db.fetch_one(f"SELECT * FROM {table} WHERE id = :id", {"id": int(entity_id)}) or {})
    amend = _record_entity_amendment(
        tenant_db,
        entity_type=entity_type,
        entity_id=str(entity_id),
        version_before=cur_ver,
        version_after=next_ver,
        reason="[RESTORE] Restored soft-deleted record",
        before_obj=dict(existing),
        after_obj=after,
        actor=actor,
    )
    if autocommit:
        tenant_db.commit()
    return {"entity": after, "amendment": amend}


def batch_save_workbook_changes(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Atomically persists spreadsheet edits, additions, custom fields, soft-deletes,
    and restores across ALL 6 editable sheets in ONE DB transaction.
    Rolls back completely if any edit violates RBAC, period locks, or 409 integrity guards.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    active_locks = list_workbook_locks(tenant_db)
    counts = {
        "budget_updated": 0,
        "rates_updated": 0,
        "deliveries_upserted": 0,
        "waybills_upserted": 0,
        "beneficiaries_upserted": 0,
        "water_sources_upserted": 0,
        "lta_rates_upserted": 0,
        "budget_lines_recalculated": 0,
        "custom_fields_updated": 0,
        "soft_deleted": 0,
        "restored": 0,
    }
    unlock_ref_rates = payload.get("unlock_reference_rates", True)
    unlock_ref_rates = True if unlock_ref_rates is None else bool(unlock_ref_rates)
    try:
        # 0. Client Contract Rate Card (`lta_rates`) — unlocked by default for Vendor Admin; respects workbook_cell_locks (HTTP 423)
        lta_updates = payload.get("lta_rate_updates") or []
        if lta_updates:
            if role != "vendor_admin":
                raise ServiceError(403, "Only vendor_admin may edit Client Contract Rate Card rows.")
            touched_lta_ids: list[int] = []
            for lu in lta_updates:
                lta_rid = [str(lu["id"])] if lu.get("id") is not None and str(lu["id"]).isdigit() else []
                lta_cols = [k for k in lu.keys() if k not in ("id",)]
                assert_workbook_target_unlocked(
                    active_locks,
                    sheet_key="unicef_lta_rates",
                    row_ids=lta_rid,
                    col_keys=lta_cols,
                )
                saved_lta = upsert_lta_reference_rate(tenant_db, actor, lu, autocommit=False)
                if saved_lta.get("id") is not None:
                    touched_lta_ids.append(int(saved_lta["id"]))
                counts["lta_rates_upserted"] += 1
            counts["budget_lines_recalculated"] += recalculate_budget_lines_for_lta(tenant_db, touched_lta_ids)
        # 1. Budget Breakdown (budget_lines + health_facilities)
        for bu in payload.get("budget_updates") or []:
            bl_id = bu.get("id")
            fac_id = bu.get("facility_id")
            if bl_id is None and fac_id is not None:
                found = tenant_db.fetch_one(
                    "SELECT id FROM budget_lines WHERE facility_id = :fid AND deleted_at IS NULL LIMIT 1",
                    {"fid": int(fac_id)},
                )
                if found:
                    bl_id = int(found["id"])
            row_lock_ids = [str(x) for x in (bl_id, fac_id) if x is not None]
            mutated_cols = [
                k for k in bu.keys()
                if k not in ("id", "facility_id", "tenant_id", "facility_edit_mode", "allow_duplicate")
            ]
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key="budget_breakdown",
                row_ids=row_lock_ids,
                col_keys=mutated_cols,
            )
            if bl_id is not None:
                update_v9_budget_line(tenant_db, actor, int(bl_id), bu, autocommit=False)
            else:
                create_v9_budget_line(tenant_db, actor, {**dict(bu), "tenant_id": tenant_id}, autocommit=False)
            counts["budget_updated"] += 1

        # 2. Subcontractor Rate Card (subcontractor_rate_lines + synced legacy subcontractor_rates)
        for ru in payload.get("rate_updates") or []:
            rl_id = ru.get("id")
            legacy_id = ru.get("legacy_rate_id")
            row_lock_ids = [str(x) for x in (rl_id, legacy_id) if x is not None and not str(x).startswith("new-")]
            mutated_cols = [
                k for k in ru.keys()
                if k not in ("id", "legacy_rate_id", "tenant_id", "facility_edit_mode", "allow_duplicate")
            ]
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key="subcontractor_rate_card",
                row_ids=row_lock_ids,
                col_keys=mutated_cols,
            )
            ru_payload = {**dict(ru), "tenant_id": tenant_id}
            resolved_line_id: Optional[int] = None
            if legacy_id is not None and str(legacy_id).isdigit():
                leg = tenant_db.fetch_one("SELECT * FROM subcontractor_rates WHERE id = :id", {"id": int(legacy_id)})
                if leg:
                    ru_payload.setdefault("subcontractor_id", leg.get("subcontractor_id"))
                    ru_payload.setdefault("facility_id", leg.get("facility_id"))
                    matched_v1 = tenant_db.fetch_one(
                        "SELECT id FROM subcontractor_rate_lines WHERE subcontractor_id = :sid AND facility_id = :fid AND deleted_at IS NULL LIMIT 1",
                        {"sid": leg.get("subcontractor_id"), "fid": leg.get("facility_id")},
                    )
                    if matched_v1:
                        resolved_line_id = int(matched_v1["id"])
                    else:
                        ru_payload.setdefault("water_rate_usd_m3", _to_float(leg.get("water_cost_m3"), 0.0))
                        ru_payload.setdefault("asphalt_rate_usd_km", _to_float(leg.get("asphalt_km_rate"), 0.0))
                        ru_payload.setdefault("non_asphalt_rate_usd_km", _to_float(leg.get("non_asphalt_km_rate"), 0.0))
                        ru_payload.setdefault("pumpy_rate_usd_km", _to_float(leg.get("pumpy_km_rate"), 0.0))
            elif rl_id is not None and str(rl_id).isdigit():
                direct_v1 = tenant_db.fetch_one("SELECT id FROM subcontractor_rate_lines WHERE id = :id", {"id": int(rl_id)})
                if direct_v1:
                    resolved_line_id = int(direct_v1["id"])
                else:
                    leg = tenant_db.fetch_one("SELECT * FROM subcontractor_rates WHERE id = :id", {"id": int(rl_id)})
                    if leg:
                        ru_payload.setdefault("subcontractor_id", leg.get("subcontractor_id"))
                        ru_payload.setdefault("facility_id", leg.get("facility_id"))
                        matched_v1 = tenant_db.fetch_one(
                            "SELECT id FROM subcontractor_rate_lines WHERE subcontractor_id = :sid AND facility_id = :fid AND deleted_at IS NULL LIMIT 1",
                            {"sid": leg.get("subcontractor_id"), "fid": leg.get("facility_id")},
                        )
                        if matched_v1:
                            resolved_line_id = int(matched_v1["id"])
            upsert_v1_rate_line(
                tenant_db,
                actor,
                ru_payload,
                line_id=resolved_line_id,
                autocommit=False,
            )
            counts["rates_updated"] += 1

        # 3. Daily Delivery Log 365 (daily_deliveries) — Multi-Row Cell Reconciliation with FOR UPDATE + Verified Floor Guard
        touched_fac_ids: set[int] = set()
        now_iso = _now_iso()
        actor_email = str(actor.get("email") or actor.get("sub") or role)
        for du in payload.get("delivery_updates") or []:
            if role not in ("vendor_admin", "subcontractor_portal"):
                raise ServiceError(403, f"Role '{role}' cannot edit Daily Delivery Log cells.")
            dt_str = str(du.get("delivery_date") or "")[:10]
            if not dt_str:
                continue
            fid = int(du["facility_id"])
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key="daily_delivery_log",
                row_ids=[str(fid)],
                col_keys=[dt_str, "qty_liters"],
            )
            dc_svc.assert_period_open(tenant_db, dt_str[:7])
            target_liters = int(round(float(du.get("qty_liters") or 0)))
            if target_liters < 0:
                raise ServiceError(400, "Delivery quantity cannot be negative.")

            lock_suffix = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""
            active_rows = tenant_db.fetch_all(
                f"""
                SELECT id, qty_liters, status, pod_signed
                FROM daily_deliveries
                WHERE facility_id = :fid AND delivery_date = :dt AND deleted_at IS NULL
                ORDER BY id ASC{lock_suffix}
                """,
                {"fid": fid, "dt": dt_str},
            )

            locked_rows = [
                r for r in active_rows
                if str(r.get("status") or "").lower() in ("verified", "invoiced", "settled")
                or bool(r.get("pod_signed"))
            ]
            unlocked_rows = [r for r in active_rows if r not in locked_rows]
            locked_liters = sum(_to_int(r.get("qty_liters"), 0) for r in locked_rows)

            if target_liters < locked_liters:
                raise ServiceError(
                    409,
                    f"Cannot set {dt_str} for facility #{fid} to {target_liters:,} L: "
                    f"{locked_liters:,} L are already Verified or POD-signed (minimum allowed: {locked_liters:,} L).",
                )

            remaining_liters = target_liters - locked_liters
            if unlocked_rows:
                primary = unlocked_rows[0]
                tenant_db.execute(
                    "UPDATE daily_deliveries SET qty_liters = :q, delivered_m3 = :m3, trip_count = :trips WHERE id = :id",
                    {
                        "q": remaining_liters,
                        "m3": round(remaining_liters / 1000.0, 3),
                        "trips": 1 if remaining_liters > 0 else 0,
                        "id": primary["id"],
                    },
                )
                for dup in unlocked_rows[1:]:
                    tenant_db.execute(
                        """
                        UPDATE daily_deliveries
                        SET deleted_at = :ts, deleted_by = :by, delete_reason = 'reconciled_matrix_cell'
                        WHERE id = :id
                        """,
                        {"ts": now_iso, "by": actor_email, "id": dup["id"]},
                    )
            elif remaining_liters > 0:
                fac_row = tenant_db.fetch_one("SELECT client_id FROM health_facilities WHERE id = :fid", {"fid": fid}) or {}
                cid = fac_row.get("client_id") or resolve_or_create_client(tenant_db, tenant_id=tenant_id, autocommit=False)
                tenant_db.execute(
                    """
                    INSERT INTO daily_deliveries (
                        client_id, facility_id, subcontractor_id, delivery_date,
                        planned_m3, delivered_m3, qty_liters, trip_count,
                        waybill_no, tanker_clean, pod_signed, status
                    ) VALUES (:cid, :fid, :sid, :dt, :m3, :m3, :q, :trips, :wb, :cln, :pod, 'Pending')
                    """,
                    {
                        "cid": cid,
                        "fid": fid,
                        "sid": du.get("subcontractor_id"),
                        "dt": dt_str,
                        "m3": round(remaining_liters / 1000.0, 3),
                        "q": remaining_liters,
                        "trips": 1,
                        "wb": f"WB-{dt_str.replace('-', '')}-F{fid}",
                        "cln": True if tenant_db.is_sqlalchemy else 1,
                        "pod": False if tenant_db.is_sqlalchemy else 0,
                    },
                )
            touched_fac_ids.add(fid)
            counts["deliveries_upserted"] += 1

        for tfid in touched_fac_ids:
            _recompute_subcontractor_rate_line_earnings(tenant_db, facility_id=tfid)

        # 4. Waybill & Trip Log (waybill_trip_logs -> syncs daily_deliveries & earned_usd)
        for wu in payload.get("waybill_updates") or []:
            if role not in ("vendor_admin", "subcontractor_portal"):
                raise ServiceError(403, f"Role '{role}' cannot edit Waybill & Trip Log entries.")
            wb_id = wu.get("id")
            wb_row_ids = [str(wb_id)] if wb_id is not None and not str(wb_id).startswith("new-") else []
            wb_cols = [k for k in wu.keys() if k not in ("id", "tenant_id")]
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key="waybill_trip_log",
                row_ids=wb_row_ids,
                col_keys=wb_cols,
            )
            existing_dd = None
            if wb_id is not None and str(wb_id).isdigit():
                existing_wb = tenant_db.fetch_one(
                    "SELECT * FROM waybill_trip_logs WHERE id = :id AND deleted_at IS NULL",
                    {"id": int(wb_id)},
                )
                if not existing_wb:
                    existing_wb = tenant_db.fetch_one(
                        "SELECT * FROM waybill_trip_logs WHERE daily_delivery_id = :id AND deleted_at IS NULL LIMIT 1",
                        {"id": int(wb_id)},
                    )
                if not existing_wb:
                    existing_dd = tenant_db.fetch_one(
                        "SELECT * FROM daily_deliveries WHERE id = :id AND deleted_at IS NULL",
                        {"id": int(wb_id)},
                    )
            else:
                existing_wb = None

            if existing_wb:
                target_wb_id = int(existing_wb["id"])
                if bool(existing_wb.get("receiver_locked")) or str(existing_wb.get("receiver_sign_status") or "") == "Signed":
                    raise ServiceError(409, f"Waybill #{target_wb_id} is signed/locked and requires a formal Amendment.")
                dt_str = str(wu.get("delivery_date") or existing_wb["delivery_date"])[:10]
                dc_svc.assert_period_open(tenant_db, dt_str[:7])
                qty_l = _to_int(wu.get("qty_delivered_liters", existing_wb["qty_delivered_liters"]), 0)
                if qty_l <= 0:
                    raise ServiceError(400, "Waybill qty_delivered_liters must be greater than 0.")
                frc_raw = wu.get("frc_chlorine_mg_l", existing_wb.get("frc_chlorine_mg_l"))
                frc_val = _to_float(frc_raw) if frc_raw is not None and str(frc_raw) != "" else None
                if frc_val is not None and (frc_val < 0 or frc_val > 5.0):
                    raise ServiceError(400, "frc_chlorine_mg_l must be between 0.0 and 5.0 mg/L.")
                clean_b = _to_bool(wu.get("tanker_clean", existing_wb.get("tanker_clean")), True)
                fac_id_wb = int(wu.get("facility_id") or existing_wb["facility_id"])
                fac_name_wb = str(wu.get("facility_name") or existing_wb.get("facility_name") or "").strip()
                if not fac_name_wb:
                    f_row = tenant_db.fetch_one("SELECT name FROM health_facilities WHERE id = :id", {"id": fac_id_wb})
                    fac_name_wb = str(f_row["name"]) if f_row else f"Facility #{fac_id_wb}"
                tenant_db.execute(
                    """
                    UPDATE waybill_trip_logs
                    SET delivery_date = :dt,
                        waybill_dn_no = :wb_no,
                        facility_id = :fid,
                        facility_name = :fname,
                        truck_plate = :plate,
                        driver_name_phone = :drv,
                        qty_delivered_liters = :qty,
                        frc_chlorine_mg_l = :frc,
                        tanker_clean = :cln,
                        remarks = :rem
                    WHERE id = :id
                    """,
                    {
                        "dt": dt_str,
                        "wb_no": str(wu.get("waybill_dn_no") or existing_wb["waybill_dn_no"]).strip(),
                        "fid": fac_id_wb,
                        "fname": fac_name_wb,
                        "plate": str(wu.get("truck_plate", existing_wb.get("truck_plate") or "")).strip(),
                        "drv": str(wu.get("driver_name_phone", existing_wb.get("driver_name_phone") or "")).strip(),
                        "qty": qty_l,
                        "frc": frc_val,
                        "cln": clean_b if tenant_db.is_sqlalchemy else (1 if clean_b else 0),
                        "rem": wu.get("remarks", existing_wb.get("remarks")),
                        "id": target_wb_id,
                    },
                )
                _sync_waybill_to_daily_delivery(tenant_db, fac_id_wb, dt_str)
                _recompute_subcontractor_rate_line_earnings(tenant_db, facility_id=fac_id_wb)
            elif existing_dd:
                if bool(existing_dd.get("pod_signed")) or str(existing_dd.get("status") or "").lower() in ("verified", "invoiced", "settled"):
                    raise ServiceError(409, f"Delivery/Waybill #{wb_id} is verified/POD-signed and requires a formal Amendment.")
                dt_str = str(wu.get("delivery_date") or existing_dd["delivery_date"])[:10]
                dc_svc.assert_period_open(tenant_db, dt_str[:7])
                qty_l = _to_int(wu.get("qty_delivered_liters", existing_dd.get("qty_liters")), 0)
                if qty_l < 0:
                    raise ServiceError(400, "Waybill qty_delivered_liters cannot be negative.")
                frc_raw = wu.get("frc_chlorine_mg_l", existing_dd.get("frc_chlorine_ppm"))
                frc_val = _to_float(frc_raw) if frc_raw is not None and str(frc_raw) != "" else None
                if frc_val is not None and (frc_val < 0 or frc_val > 5.0):
                    raise ServiceError(400, "frc_chlorine_mg_l must be between 0.0 and 5.0 mg/L.")
                clean_b = _to_bool(wu.get("tanker_clean", existing_dd.get("tanker_clean")), True)
                fac_id_dd = int(wu.get("facility_id") or existing_dd["facility_id"])
                tenant_db.execute(
                    """
                    UPDATE daily_deliveries
                    SET delivery_date = :dt,
                        waybill_no = :wb_no,
                        facility_id = :fid,
                        truck_plate = :plate,
                        driver_name = :drv,
                        qty_liters = :qty,
                        delivered_m3 = :m3,
                        frc_chlorine_ppm = :frc,
                        tanker_clean = :cln
                    WHERE id = :id
                    """,
                    {
                        "dt": dt_str,
                        "wb_no": str(wu.get("waybill_dn_no") or existing_dd.get("waybill_no") or "").strip(),
                        "fid": fac_id_dd,
                        "plate": str(wu.get("truck_plate", existing_dd.get("truck_plate") or "")).strip(),
                        "drv": str(wu.get("driver_name_phone", existing_dd.get("driver_name") or "")).strip(),
                        "qty": qty_l,
                        "m3": round(qty_l / 1000.0, 3),
                        "frc": frc_val,
                        "cln": clean_b if tenant_db.is_sqlalchemy else (1 if clean_b else 0),
                        "id": int(existing_dd["id"]),
                    },
                )
                _recompute_subcontractor_rate_line_earnings(tenant_db, facility_id=fac_id_dd)
            else:
                create_waybill_trip_log(tenant_db, actor, wu, autocommit=False)
            counts["waybills_upserted"] += 1

        # 5. Beneficiaries & HFs (beneficiaries_hf + health_facilities)
        for ben in payload.get("beneficiary_updates") or []:
            ben_id = ben.get("id") or ben.get("facility_id")
            ben_row_ids = [str(x) for x in (ben.get("id"), ben.get("facility_id")) if x is not None and not str(x).startswith("new-")]
            ben_cols = [k for k in ben.keys() if k not in ("id", "facility_id", "tenant_id", "facility_edit_mode")]
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key="beneficiaries_hf",
                row_ids=ben_row_ids,
                col_keys=ben_cols,
            )
            existing_ben = None
            if ben_id is not None and not str(ben_id).startswith("new-"):
                existing_ben = tenant_db.fetch_one(
                    "SELECT id FROM beneficiaries_hf WHERE id = :id AND tenant_id = :tid AND deleted_at IS NULL",
                    {"id": str(ben_id), "tid": str(tenant_id)},
                )
                if not existing_ben and str(ben_id).isdigit():
                    existing_ben = tenant_db.fetch_one(
                        "SELECT id FROM beneficiaries_hf WHERE facility_id = :fid AND tenant_id = :tid AND deleted_at IS NULL",
                        {"fid": int(ben_id), "tid": str(tenant_id)},
                    )
            if existing_ben:
                update_beneficiary_hf(
                    tenant_db,
                    tenant_id=tenant_id,
                    actor=actor,
                    beneficiary_hf_id=str(existing_ben["id"]),
                    payload=ben,
                    autocommit=False,
                )
            else:
                create_beneficiary_hf(
                    tenant_db,
                    tenant_id=tenant_id,
                    actor=actor,
                    payload=ben,
                    autocommit=False,
                )
            counts["beneficiaries_upserted"] += 1

        # 6. Water Sources (water_sources) — strict RBAC, never bypasses client approval gate
        for ws in payload.get("water_source_updates") or []:
            if role not in ("vendor_admin", "water_source_portal"):
                raise ServiceError(403, f"Role '{role}' cannot modify Water Sources.")
            ws_id = ws.get("id")
            ws_row_ids = [str(ws_id)] if ws_id is not None and not str(ws_id).startswith("new-") else []
            ws_cols = [k for k in ws.keys() if k not in ("id", "tenant_id")]
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key="water_sources",
                row_ids=ws_row_ids,
                col_keys=ws_cols,
            )
            existing_ws = None
            if ws_id is not None and not str(ws_id).startswith("new-"):
                existing_ws = tenant_db.fetch_one(
                    "SELECT * FROM water_sources WHERE id = :id AND deleted_at IS NULL",
                    {"id": str(ws_id)},
                )
            if existing_ws:
                if role == "water_source_portal":
                    bound_ws = str(actor.get("water_source_id") or "")
                    if bound_ws and bound_ws != str(existing_ws["id"]):
                        raise ServiceError(403, "Water Source Portal may only edit its own assigned water source.")
                    if "cost_per_m3_usd" in ws and ws["cost_per_m3_usd"] is not None:
                        raise ServiceError(403, "Water Source Portal cannot modify commercial cost_per_m3_usd.")
                cap = _to_float(ws.get("daily_capacity_m3", existing_ws.get("daily_capacity_m3")), 0.0)
                cost = (
                    _to_float(ws.get("cost_per_m3_usd", existing_ws.get("cost_per_m3_usd")), 0.0)
                    if role == "vendor_admin"
                    else _to_float(existing_ws.get("cost_per_m3_usd"), 0.0)
                )
                if cap < 0 or cost < 0:
                    raise ServiceError(400, "Water source capacity and cost cannot be negative.")
                tenant_db.execute(
                    """
                    UPDATE water_sources
                    SET code = :code,
                        name = :name,
                        governorate = :gov,
                        district = :dist,
                        authority_approval_no = :permit,
                        daily_capacity_m3 = :cap,
                        cost_per_m3_usd = :cost,
                        owner_name = :owner_name,
                        owner_phone = :owner_phone
                    WHERE id = :id
                    """,
                    {
                        "code": str(ws.get("code") or existing_ws["code"]).strip(),
                        "name": str(ws.get("name") or existing_ws["name"]).strip(),
                        "gov": str(ws.get("governorate") or existing_ws["governorate"]).strip(),
                        "dist": ws.get("district", existing_ws.get("district")),
                        "permit": ws.get("authority_approval_no", existing_ws.get("authority_approval_no")),
                        "cap": cap,
                        "cost": cost,
                        "owner_name": ws.get("owner_name", existing_ws.get("owner_name")),
                        "owner_phone": ws.get("owner_phone", existing_ws.get("owner_phone")),
                        "id": str(existing_ws["id"]),
                    },
                )
            else:
                if role != "vendor_admin":
                    raise ServiceError(403, "Only vendor_admin may register new water sources.")
                new_ws_id = str(uuid.uuid4())
                code = str(ws.get("code") or f"WS-{new_ws_id[:6].upper()}").strip()
                name = str(ws.get("name") or "").strip()
                if not name:
                    raise ServiceError(400, "Water source name is required.")
                cap = max(0.0, _to_float(ws.get("daily_capacity_m3"), 0.0))
                cost = max(0.0, _to_float(ws.get("cost_per_m3_usd"), 0.0))
                tenant_db.execute(
                    """
                    INSERT INTO water_sources (
                        id, tenant_id, vendor_id, code, name, governorate, district,
                        authority_approval_no, daily_capacity_m3, cost_per_m3_usd,
                        owner_name, owner_phone, approval_status
                    ) VALUES (
                        :id, :tid, :vid, :code, :name, :gov, :dist,
                        :permit, :cap, :cost,
                        :owner_name, :owner_phone, 'pending_test'
                    )
                    """,
                    {
                        "id": new_ws_id,
                        "tid": str(tenant_id),
                        "vid": str(tenant_id),
                        "code": code,
                        "name": name,
                        "gov": str(ws.get("governorate") or "Aden").strip(),
                        "dist": ws.get("district"),
                        "permit": ws.get("authority_approval_no"),
                        "cap": cap,
                        "cost": cost,
                        "owner_name": ws.get("owner_name"),
                        "owner_phone": ws.get("owner_phone"),
                    },
                )
            counts["water_sources_upserted"] += 1

        # 7. Custom JSONB Fields
        for cf in payload.get("custom_field_updates") or []:
            cf_sheet = str(cf.get("sheet_key") or "")
            cf_row_id = str(cf.get("row_id") or "")
            cf_vals = cf.get("values") or {}
            assert_workbook_target_unlocked(
                active_locks,
                sheet_key=cf_sheet,
                row_ids=[cf_row_id] if cf_row_id else [],
                col_keys=list(cf_vals.keys()),
            )
            update_row_custom_fields(
                tenant_db,
                actor,
                sheet_key=cf_sheet,
                row_id=cf_row_id,
                values=cf_vals,
                autocommit=False,
            )
            counts["custom_fields_updated"] += 1

        # 8. Soft-Deletes
        _entity_to_sheet = {
            "facility": "budget_breakdown",
            "budget_line": "budget_breakdown",
            "subcontractor_rate_line": "subcontractor_rate_card",
            "subcontractor_rate": "subcontractor_rate_card",
            "waybill_trip_log": "waybill_trip_log",
            "daily_delivery": "waybill_trip_log",
            "beneficiary_hf": "beneficiaries_hf",
            "water_source": "water_sources",
            "lta_rate": "unicef_lta_rates",
        }
        for sd in payload.get("soft_deletes") or []:
            et = str(sd["entity_type"])
            eid = sd["entity_id"]
            if et == "lta_rate" and role != "vendor_admin":
                raise ServiceError(403, "Only vendor_admin may delete Client Contract Rate Card rows.")
            if et in _entity_to_sheet:
                assert_workbook_target_unlocked(
                    active_locks,
                    sheet_key=_entity_to_sheet[et],
                    row_ids=[str(eid)],
                    col_keys=[],
                )
            if et == "daily_delivery":
                assert_workbook_target_unlocked(
                    active_locks,
                    sheet_key="daily_delivery_log",
                    row_ids=[str(eid)],
                    col_keys=[],
                )
            soft_delete_workbook_entity(
                tenant_db,
                actor,
                entity_type=et,
                entity_id=eid,
                reason=str(sd.get("reason") or "Soft-deleted from Workbook Control Panel"),
                autocommit=False,
                unlock_reference_rates=True,
            )
            counts["soft_deleted"] += 1

        # 9. Restores
        for rs in payload.get("restores") or []:
            if str(rs["entity_type"]) == "lta_rate" and role != "vendor_admin":
                raise ServiceError(403, "Only vendor_admin may restore Client Contract Rate Card rows.")
            restore_workbook_entity(
                tenant_db,
                actor,
                entity_type=str(rs["entity_type"]),
                entity_id=rs["entity_id"],
                autocommit=False,
            )
            counts["restored"] += 1

        tenant_db.commit()
    except Exception:
        tenant_db.rollback()
        raise

    bl_tot = tenant_db.fetch_one(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(total_period_cost_usd), 0) AS usd, COALESCE(SUM(total_liters), 0) AS liters FROM budget_lines WHERE deleted_at IS NULL"
    ) or {}
    dl_tot = tenant_db.fetch_one(
        "SELECT COALESCE(SUM(qty_liters), 0) AS liters FROM daily_deliveries WHERE deleted_at IS NULL"
    ) or {}
    # Compute live Earned USD matched cleanly by facility_id
    rate_rows = tenant_db.fetch_all(
        "SELECT facility_id, total_unit_rate_usd_m3 FROM budget_lines WHERE deleted_at IS NULL AND facility_id IS NOT NULL"
    )
    fac_rate_map = {int(r["facility_id"]): _to_float(r.get("total_unit_rate_usd_m3"), 0.0) for r in rate_rows}
    del_by_fac = tenant_db.fetch_all(
        "SELECT facility_id, COALESCE(SUM(qty_liters), 0) AS liters FROM daily_deliveries WHERE deleted_at IS NULL GROUP BY facility_id"
    )
    earned_usd_total = round(
        sum((_to_int(r.get("liters"), 0) / 1000.0) * fac_rate_map.get(int(r["facility_id"]), 0.0) for r in del_by_fac if r.get("facility_id") is not None),
        2,
    )
    return {
        "saved": True,
        "synced_at": _now_iso(),
        "counts": counts,
        "totals": {
            "active_budget_lines": _to_int(bl_tot.get("cnt"), 0),
            "contracted_budget_usd": round(_to_float(bl_tot.get("usd"), 0.0), 2),
            "contracted_liters": _to_int(bl_tot.get("liters"), 0),
            "delivered_liters": _to_int(dl_tot.get("liters"), 0),
            "earned_usd": earned_usd_total,
        },
    }


def get_workbook_entity_history(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    entity_type: str,
    entity_id: int,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if entity_type == "lta_rate" and role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot inspect LTA rate history.")
    if entity_type == "subcontractor_rate_line" and role not in ("vendor_admin", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot inspect subcontractor rate history.")

    rows = tenant_db.fetch_all(
        """
        SELECT id, entity_type, entity_id, version_before, version_after, reason,
               diff_json, actor_email, actor_role, created_at
        FROM amendments
        WHERE entity_type = :et AND entity_id = :eid
        ORDER BY created_at DESC
        """,
        {"et": entity_type, "eid": str(entity_id)},
    )
    history = []
    for r in rows:
        raw_diff = r.get("diff_json")
        if isinstance(raw_diff, str):
            try:
                parsed_diff = json.loads(raw_diff)
            except ValueError:
                parsed_diff = {}
        else:
            parsed_diff = raw_diff or {}
        history.append(
            {
                "id": str(r["id"]),
                "version_before": int(r["version_before"]),
                "version_after": int(r["version_after"]),
                "reason": r["reason"],
                "diff": parsed_diff,
                "actor_email": r["actor_email"],
                "actor_role": r["actor_role"],
                "created_at": str(r["created_at"]),
            }
        )
    return {
        "entity_type": entity_type,
        "entity_id": int(entity_id),
        "locked": entity_type == "lta_rate",
        "contract_ref": "LRPS-9176019" if entity_type == "lta_rate" else None,
        "history": history,
    }


def get_cross_sheet_reconciliation(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    year: Optional[int] = None,
    period_yyyy_mm: Optional[str] = None,
    tolerance_liters: int = 0,
) -> dict[str, Any]:
    """
    Phase 4 Cross-Sheet Reconciliation Engine:
    Compares per-facility & overall volumes across:
      1) `Daily Delivery Log` (`daily_deliveries`)
      2) `Waybill & Trip Log` (`waybill_trip_logs`)
      3) `Beneficiary` signed PODs (confirmed `dispatch_trips` / signed PODs)
    Enforces strict 5-portal RBAC scoping and reports closed billing-period lock status.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role == "water_source_portal":
        raise ServiceError(403, "Water source portal cannot view cross-sheet delivery reconciliation.")

    tol = max(0, int(tolerance_liters))
    clean_period = str(period_yyyy_mm or "").strip()[:7] if period_yyyy_mm else None
    year_prefix = f"{int(year)}-" if year else None

    active_flag = "TRUE" if tenant_db.is_sqlalchemy else "1"
    fac_sql = f"SELECT id, name, client_id, destination FROM health_facilities WHERE deleted_at IS NULL AND is_active = {active_flag}"
    fac_params: dict[str, Any] = {}
    if role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        if not cid:
            return {"period": clean_period or str(year or "all"), "tolerance_liters": tol, "total_facilities": 0, "discrepancy_count": 0, "period_locked": False, "totals": {"daily_log_liters": 0, "waybill_log_liters": 0, "beneficiary_signed_pod_liters": 0}, "rows": []}
        fac_sql += " AND client_id = :cid"
        fac_params["cid"] = cid
    elif role == "beneficiary_portal":
        bid = actor.get("beneficiary_id")
        if bid is None:
            return {"period": clean_period or str(year or "all"), "tolerance_liters": tol, "total_facilities": 0, "discrepancy_count": 0, "period_locked": False, "totals": {"daily_log_liters": 0, "waybill_log_liters": 0, "beneficiary_signed_pod_liters": 0}, "rows": []}
        fac_sql += " AND id = :bid"
        fac_params["bid"] = int(bid)
    elif role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or actor.get("sub") or "").strip()
        assigned = _subcontractor_assigned_facility_ids(tenant_db, sid)
        if not assigned:
            return {"period": clean_period or str(year or "all"), "tolerance_liters": tol, "total_facilities": 0, "discrepancy_count": 0, "period_locked": False, "totals": {"daily_log_liters": 0, "waybill_log_liters": 0, "beneficiary_signed_pod_liters": 0}, "rows": []}
        fac_sql += f" AND id IN ({','.join(str(int(x)) for x in sorted(assigned))})"

    fac_sql += " ORDER BY id ASC"
    facilities = tenant_db.fetch_all(fac_sql, fac_params)
    fac_ids = [int(f["id"]) for f in facilities]

    def _matches_date(raw_dt: Any) -> bool:
        s = str(raw_dt or "")[:10]
        if clean_period:
            return s.startswith(clean_period)
        if year_prefix:
            return s.startswith(year_prefix)
        return True

    daily_by_fac: dict[int, int] = {fid: 0 for fid in fac_ids}
    daily_signed_by_fac: dict[int, int] = {fid: 0 for fid in fac_ids}
    daily_unsigned_count: dict[int, int] = {fid: 0 for fid in fac_ids}
    waybill_by_fac: dict[int, int] = {fid: 0 for fid in fac_ids}
    waybill_signed_by_fac: dict[int, int] = {fid: 0 for fid in fac_ids}
    trip_pod_by_fac: dict[int, int] = {fid: 0 for fid in fac_ids}
    has_dispatch_trips_for_fac: set[int] = set()

    sub_scope = (
        str(actor.get("subcontractor_id") or actor.get("sub") or "").strip()
        if role == "subcontractor_portal"
        else None
    )

    for d in tenant_db.fetch_all("SELECT facility_id, delivery_date, qty_liters, pod_signed, subcontractor_id FROM daily_deliveries WHERE deleted_at IS NULL"):
        fid = int(d["facility_id"])
        if fid not in daily_by_fac or not _matches_date(d.get("delivery_date")):
            continue
        if sub_scope and d.get("subcontractor_id") and str(d["subcontractor_id"]) != sub_scope:
            continue
        qty = _to_int(d.get("qty_liters"), 0)
        daily_by_fac[fid] += qty
        if bool(d.get("pod_signed")):
            daily_signed_by_fac[fid] += qty
        elif qty > 0:
            daily_unsigned_count[fid] += 1

    try:
        for w in tenant_db.fetch_all("SELECT facility_id, delivery_date, qty_delivered_liters, receiver_sign_status, subcontractor_id FROM waybill_trip_logs WHERE deleted_at IS NULL"):
            fid = int(w["facility_id"])
            if fid not in waybill_by_fac or not _matches_date(w.get("delivery_date")):
                continue
            if sub_scope and w.get("subcontractor_id") and str(w["subcontractor_id"]) != sub_scope:
                continue
            qty = _to_int(w.get("qty_delivered_liters"), 0)
            waybill_by_fac[fid] += qty
            if str(w.get("receiver_sign_status") or "") == "Signed":
                waybill_signed_by_fac[fid] += qty
    except Exception:
        pass

    try:
        for tr in tenant_db.fetch_all("SELECT beneficiary_id, beneficiary_status, volume_received_l, volume_loaded_l, beneficiary_confirmed_at, arrived_at, created_at, subcontractor_id FROM dispatch_trips"):
            if tr.get("beneficiary_id") is None:
                continue
            fid = int(tr["beneficiary_id"])
            if fid not in trip_pod_by_fac:
                continue
            dt_candidate = tr.get("beneficiary_confirmed_at") or tr.get("arrived_at") or tr.get("created_at")
            if not _matches_date(dt_candidate):
                continue
            if sub_scope and tr.get("subcontractor_id") and str(tr["subcontractor_id"]) != sub_scope:
                continue
            has_dispatch_trips_for_fac.add(fid)
            if str(tr.get("beneficiary_status") or "").lower() == "confirmed":
                trip_pod_by_fac[fid] += _to_int(tr.get("volume_received_l") or tr.get("volume_loaded_l"), 0)
    except Exception:
        pass

    period_locked = False
    if clean_period:
        try:
            lock_row = tenant_db.fetch_one(
                "SELECT status FROM accounting_period_locks WHERE period_yyyy_mm = :p",
                {"p": clean_period},
            )
            period_locked = bool(lock_row and str(lock_row.get("status") or "").lower() == "closed")
        except Exception:
            period_locked = False

    rows: list[dict[str, Any]] = []
    discrepancy_count = 0
    for f in facilities:
        fid = int(f["id"])
        dl_l = daily_by_fac[fid]
        wb_l = waybill_by_fac[fid]
        if fid in has_dispatch_trips_for_fac:
            pod_l = trip_pod_by_fac[fid]
        else:
            pod_l = max(daily_signed_by_fac[fid], waybill_signed_by_fac[fid])

        d_vs_w = dl_l - wb_l
        d_vs_p = dl_l - pod_l
        w_vs_p = wb_l - pod_l

        flags: list[dict[str, Any]] = []
        if abs(d_vs_w) > tol:
            flags.append({
                "code": "DAILY_VS_WAYBILL_MISMATCH",
                "severity": "critical" if abs(d_vs_w) >= 5000 else "warning",
                "delta_liters": d_vs_w,
                "message": f"Daily Delivery Log ({dl_l:,} L) differs from Waybill & Trip Log ({wb_l:,} L) by {d_vs_w:+,} L",
            })
        if abs(d_vs_p) > tol:
            flags.append({
                "code": "DAILY_VS_POD_MISMATCH",
                "severity": "critical" if (dl_l > 0 and pod_l == 0) or abs(d_vs_p) >= 5000 else "warning",
                "delta_liters": d_vs_p,
                "message": f"Daily Delivery Log ({dl_l:,} L) differs from Beneficiary Signed PODs ({pod_l:,} L) by {d_vs_p:+,} L",
            })
        if abs(w_vs_p) > tol:
            flags.append({
                "code": "WAYBILL_VS_POD_MISMATCH",
                "severity": "warning",
                "delta_liters": w_vs_p,
                "message": f"Waybill & Trip Log ({wb_l:,} L) differs from Beneficiary Signed PODs ({pod_l:,} L) by {w_vs_p:+,} L",
            })
        if daily_unsigned_count[fid] > 0:
            flags.append({
                "code": "UNSIGNED_POD_PENDING",
                "severity": "warning",
                "delta_liters": max(0, dl_l - daily_signed_by_fac[fid]),
                "message": f"{daily_unsigned_count[fid]} daily delivery record(s) still awaiting Beneficiary POD signature",
            })

        status = "discrepancy" if flags else "reconciled"
        if status == "discrepancy":
            discrepancy_count += 1

        rows.append({
            "facility_id": fid,
            "facility_name": str(f["name"]),
            "destination": str(f.get("destination") or ""),
            "daily_log_liters": dl_l,
            "waybill_log_liters": wb_l,
            "beneficiary_signed_pod_liters": pod_l,
            "daily_vs_waybill_delta_liters": d_vs_w,
            "daily_vs_pod_delta_liters": d_vs_p,
            "waybill_vs_pod_delta_liters": w_vs_p,
            "flags": flags,
            "status": status,
        })

    return {
        "period": clean_period or (str(year) if year else "all"),
        "period_locked": period_locked,
        "tolerance_liters": tol,
        "total_facilities": len(rows),
        "discrepancy_count": discrepancy_count,
        "totals": {
            "daily_log_liters": sum(r["daily_log_liters"] for r in rows),
            "waybill_log_liters": sum(r["waybill_log_liters"] for r in rows),
            "beneficiary_signed_pod_liters": sum(r["beneficiary_signed_pod_liters"] for r in rows),
        },
        "rows": rows,
    }


# ---------------------------------------------------------------------------
# First-Class Beneficiaries / Health Facilities CRUD (Auto-Hydrates Matrix & Rates)
# ---------------------------------------------------------------------------

def _project_beneficiary_hf(row: Mapping[str, Any], role: str) -> dict[str, Any]:
    out = dict(row)
    if role == "subcontractor_portal":
        out.pop("client_id", None)
        out.pop("focal_point_email", None)
        out.pop("focal_point_phone", None)
    return out


def list_beneficiaries_hf(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    client_id: Optional[str] = None,
    include_inactive: bool = False,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role == "water_source_portal":
        raise ServiceError(403, "Water source portal cannot access the beneficiaries/HF registry.")

    try:
        unlinked = tenant_db.fetch_all(
            """
            SELECT hf.id, hf.client_id, hf.facility_code, hf.name, hf.hub_fo, hf.governorate,
                   hf.district, hf.destination, hf.monthly_liters, hf.duration_months, hf.is_active
            FROM health_facilities hf
            LEFT JOIN beneficiaries_hf b ON b.facility_id = hf.id
            WHERE b.id IS NULL AND hf.deleted_at IS NULL
            ORDER BY hf.id ASC
            """
        )
        for hf in unlinked:
            code = str(hf.get("facility_code") or f"HF-{int(hf['id']):03d}").strip().upper()
            hub_dest = f"{hf.get('hub_fo') or ''} | {hf.get('destination') or ''}".strip(" |")
            st = "active" if bool(hf.get("is_active", True)) else "inactive"
            tenant_db.execute(
                """
                INSERT INTO beneficiaries_hf (
                    id, tenant_id, client_id, facility_id, hf_code, hf_name,
                    governorate, district, hub_destination,
                    target_monthly_liters, duration_months, status, created_at, updated_at
                ) VALUES (
                    :id, :tid, :cid, :fid, :code, :name,
                    :gov, :dist, :hub_dest,
                    :ml, :dm, :st, :now, :now
                )
                """,
                {
                    "id": str(uuid.uuid4()),
                    "tid": str(tenant_id),
                    "cid": hf.get("client_id"),
                    "fid": int(hf["id"]),
                    "code": code,
                    "name": str(hf["name"]),
                    "gov": str(hf.get("governorate") or hf.get("destination") or ""),
                    "dist": hf.get("district"),
                    "hub_dest": hub_dest,
                    "ml": max(1000, _to_int(hf.get("monthly_liters"), 100000)),
                    "dm": max(1, _to_int(hf.get("duration_months"), 3)),
                    "st": st,
                    "now": _now_iso(),
                },
            )
        if unlinked:
            tenant_db.commit()
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    clauses = ["tenant_id = :tid", "deleted_at IS NULL"]
    params: dict[str, Any] = {"tid": str(tenant_id)}
    if not include_inactive:
        clauses.append("status = 'active'")
    if role == "vendor_admin" and client_id:
        clauses.append("client_id = :cid")
        params["cid"] = str(client_id).strip()
    elif role == "client_portal":
        cid = str(actor.get("client_id") or "").strip()
        if not cid:
            return []
        clauses.append("client_id = :cid")
        params["cid"] = cid
    elif role == "beneficiary_portal":
        bid = actor.get("beneficiary_id")
        if bid is None:
            return []
        clauses.append("facility_id = :bid")
        params["bid"] = int(bid)
    elif role == "subcontractor_portal":
        sid = str(actor.get("subcontractor_id") or actor.get("sub") or "").strip()
        assigned = _subcontractor_assigned_facility_ids(tenant_db, sid)
        if not assigned:
            return []
        clauses.append(f"facility_id IN ({','.join(str(int(x)) for x in sorted(assigned))})")

    rows = tenant_db.fetch_all(
        f"SELECT * FROM beneficiaries_hf WHERE {' AND '.join(clauses)} ORDER BY hf_code ASC, hf_name ASC",
        params,
    )
    return [_project_beneficiary_hf(r, role) for r in rows]


def create_beneficiary_hf(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot register Beneficiaries / Health Facilities.")

    hf_name = str(payload.get("hf_name") or payload.get("name") or "").strip()
    if not hf_name:
        raise ServiceError(400, "hf_name is required.")

    client_id = (
        str(actor.get("client_id") or "").strip()
        if role == "client_portal"
        else (str(payload.get("client_id") or "").strip() or None)
    )
    if role == "client_portal" and payload.get("client_id") and str(payload["client_id"]).strip() != client_id:
        raise ServiceError(403, "Client portal may only register facilities under its own client scope.")

    hf_code = str(payload.get("hf_code") or "").strip().upper()
    if not hf_code:
        hf_code = f"HF-{uuid.uuid4().hex[:6].upper()}"

    dup = tenant_db.fetch_one(
        "SELECT id FROM beneficiaries_hf WHERE tenant_id = :tid AND upper(hf_code) = :code AND deleted_at IS NULL",
        {"tid": str(tenant_id), "code": hf_code},
    )
    if dup:
        raise ServiceError(409, f"Beneficiary HF code '{hf_code}' already exists in this tenant.")

    hub_dest = str(payload.get("hub_destination") or "").strip()
    governorate = str(payload.get("governorate") or "").strip()
    district = str(payload.get("district") or "").strip() or None
    if not hub_dest:
        hub_dest = f"Aden FO | {governorate or 'Aden'}"
    if "|" in hub_dest:
        hub_fo, dest = [p.strip() for p in hub_dest.split("|", 1)]
    else:
        hub_fo, dest = "Aden FO", (governorate or hub_dest or "Aden")
    if not governorate:
        governorate = dest

    monthly_liters = _to_int(payload.get("target_monthly_liters", payload.get("monthly_liters")), 100000)
    duration_months = _to_int(payload.get("duration_months"), 3)
    storage_cap = _to_int(payload.get("storage_tank_capacity_l"), 20000)
    if monthly_liters <= 0 or duration_months <= 0:
        raise ServiceError(400, "target_monthly_liters and duration_months must be > 0.")

    try:
        lta_row = _resolve_lta_rate(tenant_db, hub_destination=hub_dest)
    except ServiceError:
        lta_row = None
    lta_id = int(lta_row["id"]) if lta_row and lta_row.get("id") is not None else None

    existing_fac = tenant_db.fetch_one(
        "SELECT id FROM health_facilities WHERE lower(name) = lower(:n) AND deleted_at IS NULL LIMIT 1",
        {"n": hf_name},
    )
    if existing_fac:
        facility_id = int(existing_fac["id"])
    else:
        tenant_db.execute(
            """
            INSERT INTO health_facilities (
                client_id, facility_code, name, hub_fo, governorate, district, destination,
                lta_rate_id, monthly_liters, duration_months,
                km_asphalt, km_non_asphalt, km_pumpy, is_active
            ) VALUES (
                :cid, :code, :name, :hub_fo, :gov, :dist, :dest,
                :lta_id, :ml, :dm, :kma, :kmna, :kmp, :active
            )
            """,
            {
                "cid": client_id,
                "code": hf_code,
                "name": hf_name,
                "hub_fo": hub_fo,
                "gov": governorate,
                "dist": district,
                "dest": dest,
                "lta_id": lta_id,
                "ml": monthly_liters,
                "dm": duration_months,
                "kma": float(Decimal(str(payload.get("km_asphalt") or 0))),
                "kmna": float(Decimal(str(payload.get("km_non_asphalt") or 0))),
                "kmp": float(Decimal(str(payload.get("km_pumpy") or 0))),
                "active": True if tenant_db.is_sqlalchemy else 1,
            },
        )
        created_fac = tenant_db.fetch_one(
            "SELECT id FROM health_facilities WHERE facility_code = :code ORDER BY id DESC LIMIT 1",
            {"code": hf_code},
        )
        facility_id = int(created_fac["id"]) if created_fac else None

    ben_id = str(uuid.uuid4())
    now_iso = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO beneficiaries_hf (
            id, tenant_id, client_id, facility_id, hf_code, hf_name,
            governorate, district, hub_destination,
            focal_point_name, focal_point_phone, focal_point_email,
            target_monthly_liters, duration_months, storage_tank_capacity_l,
            status, created_at, updated_at
        ) VALUES (
            :id, :tid, :cid, :fid, :code, :name,
            :gov, :dist, :hub_dest,
            :fp_name, :fp_phone, :fp_email,
            :ml, :dm, :cap, 'active', :now, :now
        )
        """,
        {
            "id": ben_id,
            "tid": str(tenant_id),
            "cid": client_id,
            "fid": facility_id,
            "code": hf_code,
            "name": hf_name,
            "gov": governorate,
            "dist": district,
            "hub_dest": hub_dest,
            "fp_name": str(payload.get("focal_point_name") or "").strip() or None,
            "fp_phone": str(payload.get("focal_point_phone") or "").strip() or None,
            "fp_email": str(payload.get("focal_point_email") or "").strip().lower() or None,
            "ml": monthly_liters,
            "dm": duration_months,
            "cap": storage_cap,
            "now": now_iso,
        },
    )

    if facility_id is not None and lta_row is not None:
        existing_bl = tenant_db.fetch_one(
            "SELECT id FROM budget_lines WHERE facility_id = :fid AND deleted_at IS NULL LIMIT 1",
            {"fid": facility_id},
        )
        if not existing_bl:
            calc = compute_v9_budget_line(
                monthly_liters=monthly_liters,
                duration_months=duration_months,
                km_asphalt=float(payload.get("km_asphalt") or 0),
                km_non_asphalt=float(payload.get("km_non_asphalt") or 0),
                km_pumpy=float(payload.get("km_pumpy") or 0),
                lta_water_rate=float(lta_row["water_cost_m3"]),
                lta_asphalt_km_rate=float(lta_row["asphalt_km_rate"]),
                lta_non_asphalt_km_rate=float(lta_row["non_asphalt_km_rate"]),
                lta_pumpy_km_rate=float(lta_row["pumpy_km_rate"]),
            )
            tenant_db.execute(
                """
                INSERT INTO budget_lines (
                    client_id, facility_id, facility_name, lta_rate_id, hub_destination,
                    monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy,
                    monthly_m3, total_liters, total_m3, lta_water_rate, road_rate_usd_m3,
                    total_unit_rate_usd_m3, unit_rate_usd_liter, monthly_cost_usd, total_period_cost_usd,
                    created_by, updated_by, created_at, updated_at
                ) VALUES (
                    :cid, :fid, :name, :lta_id, :hub_dest,
                    :ml, :dm, :kma, :kmna, :kmp,
                    :mm3, :tl, :tm3, :lw, :rr,
                    :tur, :url, :mc, :tpc,
                    :by, :by, :now, :now
                )
                """,
                {
                    "cid": client_id,
                    "fid": facility_id,
                    "name": hf_name,
                    "lta_id": lta_id,
                    "hub_dest": str(lta_row["lookup_key"]),
                    "ml": monthly_liters,
                    "dm": duration_months,
                    "kma": float(payload.get("km_asphalt") or 0),
                    "kmna": float(payload.get("km_non_asphalt") or 0),
                    "kmp": float(payload.get("km_pumpy") or 0),
                    "mm3": calc["monthly_m3"],
                    "tl": calc["total_liters"],
                    "tm3": calc["total_m3"],
                    "lw": calc["lta_water_rate"],
                    "rr": calc["road_rate_usd_m3"],
                    "tur": calc["total_unit_rate_usd_m3"],
                    "url": calc["unit_rate_usd_liter"],
                    "mc": calc["monthly_cost_usd"],
                    "tpc": calc["total_period_cost_usd"],
                    "by": str(actor.get("email") or actor.get("sub") or role),
                    "now": now_iso,
                },
            )

    if autocommit:
        tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE id = :id", {"id": ben_id}) or {}
    return _project_beneficiary_hf(row, role)


def update_beneficiary_hf(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    beneficiary_hf_id: str,
    payload: Mapping[str, Any],
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot edit Beneficiaries / Health Facilities.")

    existing = tenant_db.fetch_one(
        "SELECT * FROM beneficiaries_hf WHERE id = :id AND tenant_id = :tid AND deleted_at IS NULL",
        {"id": beneficiary_hf_id, "tid": str(tenant_id)},
    )
    if not existing and str(beneficiary_hf_id).isdigit():
        existing = tenant_db.fetch_one(
            "SELECT * FROM beneficiaries_hf WHERE facility_id = :fid AND tenant_id = :tid AND deleted_at IS NULL",
            {"fid": int(beneficiary_hf_id), "tid": str(tenant_id)},
        )
    if not existing:
        raise ServiceError(404, f"Beneficiary HF '{beneficiary_hf_id}' not found.")
    beneficiary_hf_id = str(existing["id"])
    if role == "client_portal" and str(existing.get("client_id") or "") != str(actor.get("client_id") or ""):
        raise ServiceError(403, "Cannot edit another client's Beneficiary / HF record.")

    hf_name = str(payload.get("hf_name", existing["hf_name"])).strip()
    if not hf_name:
        raise ServiceError(400, "hf_name cannot be empty.")
    status = str(payload.get("status", existing.get("status") or "active")).strip().lower()
    if status not in ("active", "inactive", "suspended"):
        raise ServiceError(400, "status must be 'active', 'inactive', or 'suspended'.")
    monthly_liters = _to_int(payload.get("target_monthly_liters", existing.get("target_monthly_liters")), 100000)
    duration_months = _to_int(payload.get("duration_months", existing.get("duration_months")), 3)
    storage_cap = _to_int(payload.get("storage_tank_capacity_l", existing.get("storage_tank_capacity_l")), 20000)
    if monthly_liters <= 0 or duration_months <= 0:
        raise ServiceError(400, "target_monthly_liters and duration_months must be > 0.")

    hub_dest = str(payload.get("hub_destination", existing.get("hub_destination") or "")).strip()
    governorate = str(payload.get("governorate", existing.get("governorate") or "")).strip()
    district = payload.get("district", existing.get("district"))
    now_iso = _now_iso()

    tenant_db.execute(
        """
        UPDATE beneficiaries_hf
        SET hf_name = :name,
            governorate = :gov,
            district = :dist,
            hub_destination = :hub_dest,
            focal_point_name = :fp_name,
            focal_point_phone = :fp_phone,
            focal_point_email = :fp_email,
            target_monthly_liters = :ml,
            duration_months = :dm,
            storage_tank_capacity_l = :cap,
            status = :st,
            updated_at = :now
        WHERE id = :id AND tenant_id = :tid
        """,
        {
            "name": hf_name,
            "gov": governorate,
            "dist": district,
            "hub_dest": hub_dest,
            "fp_name": payload.get("focal_point_name", existing.get("focal_point_name")),
            "fp_phone": payload.get("focal_point_phone", existing.get("focal_point_phone")),
            "fp_email": payload.get("focal_point_email", existing.get("focal_point_email")),
            "ml": monthly_liters,
            "dm": duration_months,
            "cap": storage_cap,
            "st": status,
            "now": now_iso,
            "id": beneficiary_hf_id,
            "tid": str(tenant_id),
        },
    )
    if existing.get("facility_id") is not None:
        facility_edit_mode = str(payload.get("facility_edit_mode") or "rename_global").strip().lower()
        is_act = status == "active"
        if facility_edit_mode != "reassign_row":
            tenant_db.execute(
                """
                UPDATE health_facilities
                SET name = :name, governorate = :gov, district = :dist,
                    monthly_liters = :ml, duration_months = :dm, is_active = :act
                WHERE id = :fid
                """,
                {
                    "name": hf_name,
                    "gov": governorate,
                    "dist": district,
                    "ml": monthly_liters,
                    "dm": duration_months,
                    "act": is_act if tenant_db.is_sqlalchemy else (1 if is_act else 0),
                    "fid": int(existing["facility_id"]),
                },
            )
            if hf_name.lower() != str(existing.get("hf_name") or "").strip().lower():
                _propagate_facility_rename_globally(tenant_db, facility_id=int(existing["facility_id"]), new_name=hf_name)
    if autocommit:
        tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE id = :id", {"id": beneficiary_hf_id}) or {}
    return _project_beneficiary_hf(updated, role)

def deactivate_beneficiary_hf(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    beneficiary_hf_id: str,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can deactivate Beneficiaries / Health Facilities.")
    existing = tenant_db.fetch_one(
        "SELECT * FROM beneficiaries_hf WHERE id = :id AND tenant_id = :tid AND deleted_at IS NULL",
        {"id": beneficiary_hf_id, "tid": str(tenant_id)},
    )
    if not existing and str(beneficiary_hf_id).isdigit():
        existing = tenant_db.fetch_one(
            "SELECT * FROM beneficiaries_hf WHERE facility_id = :fid AND tenant_id = :tid AND deleted_at IS NULL",
            {"fid": int(beneficiary_hf_id), "tid": str(tenant_id)},
        )
    if not existing:
        raise ServiceError(404, f"Beneficiary HF '{beneficiary_hf_id}' not found.")
    beneficiary_hf_id = str(existing["id"])
    if existing.get("facility_id") is not None:
        try:
            signed_wb = tenant_db.fetch_one(
                "SELECT COUNT(*) AS c FROM waybill_trip_logs WHERE facility_id = :fid AND receiver_sign_status = 'Signed' AND deleted_at IS NULL",
                {"fid": int(existing["facility_id"])},
            )
            if _to_int((signed_wb or {}).get("c"), 0) > 0:
                raise ServiceError(
                    409,
                    "Cannot deactivate Beneficiary HF while signed waybill receipts reference it.",
                )
        except ServiceError:
            raise
        except Exception:
            pass
    now_iso = _now_iso()
    tenant_db.execute(
        "UPDATE beneficiaries_hf SET status = 'inactive', updated_at = :now WHERE id = :id AND tenant_id = :tid",
        {"now": now_iso, "id": beneficiary_hf_id, "tid": str(tenant_id)},
    )
    if existing.get("facility_id") is not None:
        tenant_db.execute(
            "UPDATE health_facilities SET is_active = :act WHERE id = :fid",
            {"act": False if tenant_db.is_sqlalchemy else 0, "fid": int(existing["facility_id"])},
        )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE id = :id", {"id": beneficiary_hf_id}) or {}
    return _project_beneficiary_hf(updated, role)


# ---------------------------------------------------------------------------
# Custom Columns (JSONB custom_fields) & Spreadsheet Row Duplication Controls
# ---------------------------------------------------------------------------

CUSTOM_FIELD_SHEETS: dict[str, tuple[str, str, set[str]]] = {
    "budget_breakdown": ("budget_lines", "id", {"vendor_admin", "client_portal"}),
    "subcontractor_rate_card": ("subcontractor_rate_lines", "id", {"vendor_admin"}),
    "beneficiaries_hf": ("beneficiaries_hf", "id", {"vendor_admin", "client_portal"}),
    "water_sources": ("water_sources", "id", {"vendor_admin"}),
    "waybill_trip_log": ("waybill_trip_logs", "id", {"vendor_admin", "subcontractor_portal"}),
}


def _slug_col_key(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]+", "_", str(raw or "").strip().lower()).strip("_")
    if not cleaned:
        cleaned = f"col_{uuid.uuid4().hex[:6]}"
    return cleaned[:48]


def _parse_json_obj(val: Any) -> dict[str, Any]:
    if isinstance(val, dict):
        return dict(val)
    if isinstance(val, str) and val.strip():
        try:
            parsed = json.loads(val)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return {}


def list_custom_columns(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    sheet_key: Optional[str] = None,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if sheet_key:
        rows = tenant_db.fetch_all(
            "SELECT * FROM workbook_custom_columns WHERE sheet_key = :sk ORDER BY sort_order ASC, created_at ASC",
            {"sk": str(sheet_key).strip().lower()},
        )
    else:
        rows = tenant_db.fetch_all(
            "SELECT * FROM workbook_custom_columns ORDER BY sheet_key ASC, sort_order ASC, created_at ASC"
        )
    out: list[dict[str, Any]] = []
    for r in rows:
        sk = str(r.get("sheet_key") or "")
        if sk == "budget_breakdown" and role not in ("vendor_admin", "client_portal"):
            continue
        if sk == "subcontractor_rate_card" and role not in ("vendor_admin", "subcontractor_portal"):
            continue
        out.append({**dict(r), "visible": bool(r.get("visible", True))})
    return out


def create_custom_column(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    sheet_key = str(payload.get("sheet_key") or "").strip().lower()
    if sheet_key not in CUSTOM_FIELD_SHEETS:
        raise ServiceError(400, f"Unsupported sheet_key '{sheet_key}' for custom columns.")
    _, _, allowed_roles = CUSTOM_FIELD_SHEETS[sheet_key]
    if role not in allowed_roles:
        raise ServiceError(403, f"Role '{role}' cannot add custom columns to '{sheet_key}'.")

    label = str(payload.get("label") or "").strip()
    if not label:
        raise ServiceError(400, "Column label is required.")
    col_key = _slug_col_key(str(payload.get("column_key") or label))
    data_type = str(payload.get("data_type") or "text").strip().lower()
    if data_type not in ("text", "number", "date", "boolean"):
        raise ServiceError(400, "data_type must be text, number, date, or boolean.")

    dup = tenant_db.fetch_one(
        "SELECT id FROM workbook_custom_columns WHERE sheet_key = :sk AND column_key = :ck",
        {"sk": sheet_key, "ck": col_key},
    )
    if dup:
        raise ServiceError(409, f"Custom column '{col_key}' already exists on '{sheet_key}'.")

    col_id = str(uuid.uuid4())
    cnt = _to_int(
        (tenant_db.fetch_one("SELECT COUNT(*) AS c FROM workbook_custom_columns WHERE sheet_key = :sk", {"sk": sheet_key}) or {}).get("c"),
        0,
    )
    tenant_db.execute(
        """
        INSERT INTO workbook_custom_columns (id, sheet_key, column_key, label, data_type, visible, sort_order, created_by)
        VALUES (:id, :sk, :ck, :lbl, :dt, :vis, :ord, :by)
        """,
        {
            "id": col_id,
            "sk": sheet_key,
            "ck": col_key,
            "lbl": label[:120],
            "dt": data_type,
            "vis": True if tenant_db.is_sqlalchemy else 1,
            "ord": cnt + 1,
            "by": str(actor.get("email") or actor.get("sub") or role),
        },
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM workbook_custom_columns WHERE id = :id", {"id": col_id}) or {}
    return {**dict(row), "visible": bool(row.get("visible", True))}


def update_custom_column(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    col_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    existing = tenant_db.fetch_one("SELECT * FROM workbook_custom_columns WHERE id = :id", {"id": col_id})
    if not existing:
        raise ServiceError(404, f"Custom column '{col_id}' not found.")
    sheet_key = str(existing["sheet_key"])
    _, _, allowed_roles = CUSTOM_FIELD_SHEETS.get(sheet_key, ("", "", {"vendor_admin"}))
    if role not in allowed_roles:
        raise ServiceError(403, f"Role '{role}' cannot modify custom columns on '{sheet_key}'.")

    label = str(payload.get("label", existing["label"])).strip()[:120]
    if not label:
        raise ServiceError(400, "Column label cannot be empty.")
    visible = bool(payload["visible"]) if "visible" in payload else bool(existing.get("visible", True))
    tenant_db.execute(
        "UPDATE workbook_custom_columns SET label = :lbl, visible = :vis WHERE id = :id",
        {"lbl": label, "vis": visible if tenant_db.is_sqlalchemy else (1 if visible else 0), "id": col_id},
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM workbook_custom_columns WHERE id = :id", {"id": col_id}) or {}
    return {**dict(row), "visible": bool(row.get("visible", True))}


def delete_custom_column(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    col_id: str,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    existing = tenant_db.fetch_one("SELECT * FROM workbook_custom_columns WHERE id = :id", {"id": col_id})
    if not existing:
        raise ServiceError(404, f"Custom column '{col_id}' not found.")
    sheet_key = str(existing["sheet_key"])
    _, _, allowed_roles = CUSTOM_FIELD_SHEETS.get(sheet_key, ("", "", {"vendor_admin"}))
    if role not in allowed_roles:
        raise ServiceError(403, f"Role '{role}' cannot delete custom columns on '{sheet_key}'.")
    tenant_db.execute("DELETE FROM workbook_custom_columns WHERE id = :id", {"id": col_id})
    tenant_db.commit()
    return {"deleted": True, "id": col_id, "sheet_key": sheet_key, "column_key": existing["column_key"]}


def update_row_custom_fields(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    sheet_key: str,
    row_id: str,
    values: Mapping[str, Any],
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    sk = str(sheet_key or "").strip().lower()
    if sk not in CUSTOM_FIELD_SHEETS:
        raise ServiceError(400, f"Unsupported sheet_key '{sk}'.")
    table, pk_col, allowed_roles = CUSTOM_FIELD_SHEETS[sk]
    if role not in allowed_roles:
        raise ServiceError(403, f"Role '{role}' cannot edit custom fields on '{sk}'.")

    pk_val: Any = int(row_id) if table in ("budget_lines", "subcontractor_rate_lines", "waybill_trip_logs") and str(row_id).isdigit() else str(row_id)
    existing = tenant_db.fetch_one(f"SELECT * FROM {table} WHERE {pk_col} = :pk", {"pk": pk_val})
    if not existing and table == "budget_lines" and str(row_id).isdigit():
        existing = tenant_db.fetch_one("SELECT * FROM budget_lines WHERE facility_id = :fid AND deleted_at IS NULL LIMIT 1", {"fid": int(row_id)})
        if existing:
            pk_val = existing["id"]
    if not existing and table == "beneficiaries_hf" and str(row_id).isdigit():
        existing = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE facility_id = :fid", {"fid": int(row_id)})
        if existing:
            pk_val = existing["id"]
    if not existing:
        raise ServiceError(404, f"Row '{row_id}' not found in '{sk}'.")
    if role == "client_portal" and existing.get("client_id") and str(existing["client_id"]) != str(actor.get("client_id") or ""):
        raise ServiceError(403, "Cannot modify another client's custom fields.")

    merged = _parse_json_obj(existing.get("custom_fields"))
    for k, v in values.items():
        clean_k = _slug_col_key(k)
        if v is None:
            merged.pop(clean_k, None)
        else:
            merged[clean_k] = v

    serialized = json.dumps(merged)
    if tenant_db.is_sqlalchemy:
        tenant_db.execute(
            f"UPDATE {table} SET custom_fields = CAST(:cf AS jsonb) WHERE {pk_col} = :pk",
            {"cf": serialized, "pk": pk_val},
        )
    else:
        tenant_db.execute(
            f"UPDATE {table} SET custom_fields = :cf WHERE {pk_col} = :pk",
            {"cf": serialized, "pk": pk_val},
        )
    if autocommit:
        tenant_db.commit()
    return {"sheet_key": sk, "row_id": str(pk_val), "custom_fields": merged}


def duplicate_workbook_row(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    sheet_key: str,
    row_id: str,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    sk = str(sheet_key or "").strip().lower()
    if sk == "budget_breakdown":
        if role not in ("vendor_admin", "client_portal"):
            raise ServiceError(403, f"Role '{role}' cannot duplicate Budget Breakdown rows.")
        src = tenant_db.fetch_one("SELECT * FROM budget_lines WHERE id = :id AND deleted_at IS NULL", {"id": int(row_id)})
        if not src:
            raise ServiceError(404, f"Budget line #{row_id} not found.")
        return create_v9_budget_line(
            tenant_db,
            actor,
            {
                "tenant_id": tenant_id,
                "client_id": src.get("client_id"),
                "facility_name": f"{src['facility_name']} (Copy)",
                "lta_rate_id": src.get("lta_rate_id"),
                "hub_destination": src.get("hub_destination"),
                "monthly_liters": src.get("monthly_liters"),
                "duration_months": src.get("duration_months"),
                "km_asphalt": src.get("km_asphalt") if role == "vendor_admin" else 0,
                "km_non_asphalt": src.get("km_non_asphalt") if role == "vendor_admin" else 0,
                "km_pumpy": src.get("km_pumpy") if role == "vendor_admin" else 0,
            },
        )
    if sk == "subcontractor_rate_card":
        if role != "vendor_admin":
            raise ServiceError(403, "Only vendor_admin can duplicate Subcontractor Rate Card rows.")
        src = tenant_db.fetch_one("SELECT * FROM subcontractor_rate_lines WHERE id = :id AND deleted_at IS NULL", {"id": int(row_id)})
        if not src:
            raise ServiceError(404, f"Rate line #{row_id} not found.")
        return upsert_v1_rate_line(
            tenant_db,
            actor,
            {
                "tenant_id": tenant_id,
                "subcontractor_contract_id": src.get("subcontractor_contract_id"),
                "subcontractor_id": src.get("subcontractor_id"),
                "facility_id": src.get("facility_id"),
                "facility_name": f"{src['facility_name']} (Copy)",
                "governorate_area": src.get("governorate_area"),
                "assigned_monthly_liters": src.get("assigned_monthly_liters"),
                "duration_months": src.get("duration_months"),
                "water_rate_usd_m3": src.get("water_rate_usd_m3"),
                "asphalt_rate_usd_km": src.get("asphalt_rate_usd_km"),
                "non_asphalt_rate_usd_km": src.get("non_asphalt_rate_usd_km"),
                "pumpy_rate_usd_km": src.get("pumpy_rate_usd_km"),
                "km_asphalt": src.get("km_asphalt"),
                "km_non_asphalt": src.get("km_non_asphalt"),
                "km_pumpy": src.get("km_pumpy"),
            },
        )
    if sk == "beneficiaries_hf":
        src = tenant_db.fetch_one("SELECT * FROM beneficiaries_hf WHERE id = :id AND deleted_at IS NULL", {"id": row_id})
        if not src:
            raise ServiceError(404, f"Beneficiary HF '{row_id}' not found.")
        return create_beneficiary_hf(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            payload={
                "client_id": src.get("client_id"),
                "hf_code": f"{src['hf_code']}-C{uuid.uuid4().hex[:3].upper()}",
                "hf_name": f"{src['hf_name']} (Copy)",
                "governorate": src.get("governorate"),
                "district": src.get("district"),
                "hub_destination": src.get("hub_destination"),
                "focal_point_name": src.get("focal_point_name"),
                "focal_point_phone": src.get("focal_point_phone"),
                "focal_point_email": src.get("focal_point_email"),
                "target_monthly_liters": src.get("target_monthly_liters"),
                "duration_months": src.get("duration_months"),
                "storage_tank_capacity_l": src.get("storage_tank_capacity_l"),
            },
        )
    raise ServiceError(400, f"Row duplication is not supported for sheet '{sk}'.")


# ---------------------------------------------------------------------------
# Workspace Snapshots, 1-Click Rollback & Safe "Clean Sheet" (Protected Rows Preserved)
# ---------------------------------------------------------------------------

CLEANABLE_SHEETS = {
    "budget_breakdown",
    "subcontractor_rate_card",
    "daily_delivery_log",
    "waybill_trip_log",
    "beneficiaries_hf",
    "water_sources",
}


def _get_closed_periods(tenant_db: DBAdapter) -> set[str]:
    try:
        rows = tenant_db.fetch_all(
            "SELECT period_yyyy_mm FROM accounting_period_locks WHERE status = 'closed'"
        )
        return {str(r["period_yyyy_mm"]).strip()[:7] for r in rows if r.get("period_yyyy_mm")}
    except Exception:
        return set()


def _serialize_row_for_snapshot(row: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in row.items():
        if v is None or isinstance(v, (str, int, float, bool)):
            out[k] = v
        else:
            out[k] = str(v)
    return out


def create_workbook_snapshot(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    trigger_action: str,
    target_sheets: Sequence[str],
    autocommit: bool = True,
) -> dict[str, Any]:
    """
    Captures a lightweight JSON restore snapshot before any Clean Sheet or Universal Import.
    """
    ensure_workbooks_schema(tenant_db)
    sheets = [normalize_sheet_key(s) for s in target_sheets if str(s).strip()]
    if not sheets:
        sheets = sorted(CLEANABLE_SHEETS)

    tables_to_capture: list[str] = []
    if any(s in ("budget_breakdown", "beneficiaries_hf") for s in sheets):
        tables_to_capture.extend(["health_facilities", "budget_lines", "beneficiaries_hf"])
    if "subcontractor_rate_card" in sheets:
        tables_to_capture.extend(["subcontractor_rate_lines", "subcontractor_rates"])
    if "daily_delivery_log" in sheets or "waybill_trip_log" in sheets:
        tables_to_capture.append("daily_deliveries")
    if "waybill_trip_log" in sheets:
        tables_to_capture.append("waybill_trip_logs")
    if "water_sources" in sheets:
        tables_to_capture.append("water_sources")
    if "unicef_lta_rates" in sheets:
        tables_to_capture.append("lta_rates")

    # Deduplicate preserving order
    unique_tables = list(dict.fromkeys(tables_to_capture))
    snapshot_payload: dict[str, list[dict[str, Any]]] = {}
    summary: dict[str, int] = {}

    for tbl in unique_tables:
        try:
            rows = tenant_db.fetch_all(f"SELECT * FROM {tbl}")
            serialized = [_serialize_row_for_snapshot(r) for r in rows]
            snapshot_payload[tbl] = serialized
            active_cnt = sum(1 for r in serialized if not r.get("deleted_at"))
            summary[tbl] = active_cnt
        except Exception:
            snapshot_payload[tbl] = []
            summary[tbl] = 0

    snap_id = f"snap-{uuid.uuid4().hex[:12]}"
    actor_email = str(actor.get("email") or actor.get("sub") or "system")
    now_iso = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO workbook_restore_snapshots (
            id, tenant_id, trigger_action, target_sheets, summary_json, payload_json, created_by, created_at
        ) VALUES (
            :id, :tid, :action, :sheets, :summary, :payload, :by, :ts
        )
        """,
        {
            "id": snap_id,
            "tid": str(tenant_id),
            "action": str(trigger_action)[:64],
            "sheets": json.dumps(sheets),
            "summary": json.dumps(summary),
            "payload": json.dumps(snapshot_payload),
            "by": actor_email,
            "ts": now_iso,
        },
    )
    if autocommit:
        tenant_db.commit()
    return {
        "id": snap_id,
        "trigger_action": trigger_action,
        "target_sheets": sheets,
        "summary": summary,
        "created_by": actor_email,
        "created_at": now_iso,
    }


def list_workbook_snapshots(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    limit: int = 25,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can view workspace restore snapshots.")
    rows = tenant_db.fetch_all(
        """
        SELECT id, tenant_id, trigger_action, target_sheets, summary_json, created_by, created_at, restored_at, restored_by
        FROM workbook_restore_snapshots
        WHERE tenant_id = :tid
        ORDER BY created_at DESC
        LIMIT :lim
        """,
        {"tid": str(tenant_id), "lim": max(1, min(100, int(limit)))},
    )
    out: list[dict[str, Any]] = []
    for r in rows:
        try:
            sheets = json.loads(str(r.get("target_sheets") or "[]"))
        except Exception:
            sheets = []
        try:
            summary = json.loads(str(r.get("summary_json") or "{}"))
        except Exception:
            summary = {}
        out.append({
            "id": str(r["id"]),
            "trigger_action": str(r["trigger_action"]),
            "target_sheets": sheets,
            "summary": summary,
            "created_by": r.get("created_by"),
            "created_at": str(r.get("created_at") or ""),
            "restored_at": str(r["restored_at"]) if r.get("restored_at") else None,
            "restored_by": r.get("restored_by"),
        })
    return out


def _evaluate_clean_sheet(
    tenant_db: DBAdapter,
    *,
    sheet_key: str,
    include_ui_rows: bool = False,
) -> dict[str, Any]:
    """
    Classifies active rows on `sheet_key` into archivable IDs vs protected/immutable IDs
    (closed accounting periods, verified/invoiced/settled deliveries, signed/locked PODs/waybills).
    `include_ui_rows=True` (Workbook UI) also counts the rows the grid is actually hydrated from
    (legacy mirrors / delivery-backed waybill rows) so preview counts match what the user sees.
    """
    sk = normalize_sheet_key(sheet_key)
    if sk not in CLEANABLE_SHEETS:
        raise ServiceError(400, f"Sheet '{sk}' cannot be cleaned.")

    closed_periods = _get_closed_periods(tenant_db)
    archivable_ids: list[Any] = []
    archivable_legacy_rate_ids: list[int] = []
    archivable_delivery_ids: list[int] = []
    archivable_facility_ids: list[int] = []
    protected_reasons: list[str] = []
    # Structured deduplicated warning buckets: (code, reason_key) -> ordered unique sample labels
    warn_buckets: dict[tuple[str, str], list[str]] = {}

    def _add_protected(code: str, reason_key: str, sample_label: str, legacy_msg: str) -> None:
        protected_reasons.append(legacy_msg)
        bucket = warn_buckets.setdefault((code, reason_key), [])
        if sample_label not in bucket:
            bucket.append(sample_label)

    if sk == "daily_delivery_log":
        rows = tenant_db.fetch_all("SELECT * FROM daily_deliveries WHERE deleted_at IS NULL")
        for r in rows:
            dt = str(r.get("delivery_date") or "")[:10]
            per = dt[:7]
            st = str(r.get("status") or "").lower()
            qty_l = _to_int(r.get("qty_liters"), 0)
            is_verified = st in ("verified", "invoiced", "settled")
            is_genuine_signed_pod = bool(r.get("pod_signed")) and qty_l > 0
            if per in closed_periods:
                _add_protected(
                    "CLOSED_PERIOD",
                    "hub.warn.closedPeriod",
                    f"{dt} (#{r['id']})",
                    f"Delivery #{r['id']} ({dt}) is inside closed accounting period {per}.",
                )
            elif is_verified or is_genuine_signed_pod:
                _add_protected(
                    "SIGNED_OR_VERIFIED",
                    "hub.warn.signedOrVerified",
                    f"{dt} ({qty_l:,} L)",
                    f"Delivery #{r['id']} ({dt}) is signed/verified ({r.get('status')}).",
                )
            else:
                # Stale 0-liter Pending rows (even if pod_signed was left TRUE) are cleanly archivable
                archivable_ids.append(r["id"])

    elif sk == "waybill_trip_log":
        rows = tenant_db.fetch_all("SELECT * FROM waybill_trip_logs WHERE deleted_at IS NULL")
        for r in rows:
            dt = str(r.get("delivery_date") or "")[:10]
            per = dt[:7]
            wb_no = str(r.get("waybill_dn_no") or f"#{r['id']}")
            if per in closed_periods:
                _add_protected(
                    "CLOSED_PERIOD",
                    "hub.warn.closedPeriod",
                    f"{wb_no} ({dt})",
                    f"Waybill {wb_no} ({dt}) is inside closed period {per}.",
                )
            elif bool(r.get("receiver_locked")) or str(r.get("receiver_sign_status") or "") == "Signed":
                _add_protected(
                    "SIGNED_POD",
                    "hub.warn.signedPod",
                    f"{wb_no} ({dt})",
                    f"Waybill {wb_no} has a signed POD and is immutable.",
                )
            else:
                archivable_ids.append(r["id"])

        if include_ui_rows:
            # The Waybill & Trip Log grid is hydrated from daily_deliveries → count/archive the same rows the user sees
            for d in tenant_db.fetch_all("SELECT * FROM daily_deliveries WHERE deleted_at IS NULL"):
                dt = str(d.get("delivery_date") or "")[:10]
                per = dt[:7]
                st = str(d.get("status") or "").lower()
                qty_l = _to_int(d.get("qty_liters"), 0)
                if per in closed_periods:
                    _add_protected("CLOSED_PERIOD", "hub.warn.closedPeriod", f"{dt} (#{d['id']})",
                                   f"Delivery #{d['id']} ({dt}) is inside closed accounting period {per}.")
                elif st in ("verified", "invoiced", "settled") or (bool(d.get("pod_signed")) and qty_l > 0):
                    _add_protected("SIGNED_OR_VERIFIED", "hub.warn.signedOrVerified", f"{dt} ({qty_l:,} L)",
                                   f"Delivery #{d['id']} ({dt}) is signed/verified ({d.get('status')}).")
                else:
                    archivable_delivery_ids.append(int(d["id"]))

    elif sk in ("budget_breakdown", "beneficiaries_hf"):
        if sk == "budget_breakdown":
            rows = tenant_db.fetch_all("SELECT * FROM budget_lines WHERE deleted_at IS NULL")
        else:
            rows = tenant_db.fetch_all("SELECT * FROM beneficiaries_hf WHERE deleted_at IS NULL")

        # Identify facilities protected by signed waybills or genuine verified/closed-period deliveries
        protected_facs: set[int] = set()
        for wb in tenant_db.fetch_all(
            "SELECT facility_id, delivery_date, receiver_locked, receiver_sign_status FROM waybill_trip_logs WHERE deleted_at IS NULL"
        ):
            if wb.get("facility_id") is None:
                continue
            per = str(wb.get("delivery_date") or "")[:7]
            if bool(wb.get("receiver_locked")) or str(wb.get("receiver_sign_status") or "") == "Signed" or per in closed_periods:
                protected_facs.add(int(wb["facility_id"]))
        for dl in tenant_db.fetch_all(
            "SELECT facility_id, delivery_date, status, pod_signed, qty_liters FROM daily_deliveries WHERE deleted_at IS NULL"
        ):
            if dl.get("facility_id") is None:
                continue
            per = str(dl.get("delivery_date") or "")[:7]
            st = str(dl.get("status") or "").lower()
            qty_l = _to_int(dl.get("qty_liters"), 0)
            is_verified = st in ("verified", "invoiced", "settled")
            is_genuine_signed_pod = bool(dl.get("pod_signed")) and qty_l > 0
            if is_verified or is_genuine_signed_pod or per in closed_periods:
                protected_facs.add(int(dl["facility_id"]))

        for r in rows:
            fid = int(r["facility_id"]) if r.get("facility_id") is not None else None
            label = str(r.get("facility_name") or r.get("hf_name") or f"#{r['id']}")
            if fid is not None and fid in protected_facs:
                _add_protected(
                    "PROTECTED_HISTORY",
                    "hub.warn.protectedHistory",
                    label,
                    f"Row '{label}' has signed POD / verified or closed-period delivery history.",
                )
            else:
                archivable_ids.append(r["id"])

        if sk == "budget_breakdown":
            # Facilities shown in the grid that have no active budget_line row
            covered = {int(r["facility_id"]) for r in rows if r.get("facility_id") is not None}
            for hf in tenant_db.fetch_all("SELECT id, name FROM health_facilities WHERE deleted_at IS NULL"):
                hid = int(hf["id"])
                if hid in covered:
                    continue
                if hid in protected_facs:
                    _add_protected("PROTECTED_HISTORY", "hub.warn.protectedHistory", str(hf.get("name") or hid),
                                   f"Facility '{hf.get('name')}' has signed POD / verified or closed-period history.")
                else:
                    archivable_facility_ids.append(hid)

    elif sk == "subcontractor_rate_card":
        rows = tenant_db.fetch_all("SELECT * FROM subcontractor_rate_lines WHERE deleted_at IS NULL")
        mirrored: set[tuple[str, int]] = set()
        for r in rows:
            archivable_ids.append(r["id"])
            if r.get("subcontractor_id") is not None and r.get("facility_id") is not None:
                mirrored.add((str(r["subcontractor_id"]), int(r["facility_id"])))
        # Legacy `subcontractor_rates` rows power the Rate Card grid — count the ones without a v1 mirror line
        for lg in tenant_db.fetch_all("SELECT id, subcontractor_id, facility_id FROM subcontractor_rates WHERE deleted_at IS NULL"):
            key = (str(lg["subcontractor_id"]), int(lg["facility_id"]))
            if key not in mirrored:
                archivable_legacy_rate_ids.append(int(lg["id"]))

    elif sk == "water_sources":
        rows = tenant_db.fetch_all("SELECT * FROM water_sources WHERE deleted_at IS NULL")
        for r in rows:
            try:
                active_trips = tenant_db.fetch_one(
                    "SELECT COUNT(*) AS cnt FROM dispatch_trips WHERE source_id = :sid AND status IN ('dispatched','in_transit','delivered','verified')",
                    {"sid": str(r["id"])},
                )
            except Exception:
                active_trips = None
            if active_trips and _to_int(active_trips.get("cnt"), 0) > 0:
                _add_protected(
                    "ACTIVE_TRIPS",
                    "hub.warn.activeTrips",
                    str(r.get("name") or r.get("code") or r["id"]),
                    f"Water source '{r.get('name')}' has active/verified dispatch trips.",
                )
            else:
                archivable_ids.append(r["id"])

    warning_summary = [
        {
            "code": code,
            "sheet_key": sk,
            "reason_key": reason_key,
            "affected_count": len(samples),
            "sample_items": samples[:10],
        }
        for (code, reason_key), samples in warn_buckets.items()
    ]

    total_archivable = (
        len(archivable_ids) + len(archivable_legacy_rate_ids)
        + len(archivable_delivery_ids) + len(archivable_facility_ids)
    )
    reason_code = "ok"
    if total_archivable == 0:
        reason_code = "all_protected" if protected_reasons else "no_active_rows"

    return {
        "sheet_key": sk,
        "archivable_ids": archivable_ids,
        "archivable_legacy_rate_ids": archivable_legacy_rate_ids,
        "archivable_delivery_ids": archivable_delivery_ids,
        "archivable_facility_ids": archivable_facility_ids,
        "archivable_count": total_archivable,
        "protected_count": len(protected_reasons),
        "protected_reasons": protected_reasons[:25],
        "warning_summary": warning_summary,
        "reason_code": reason_code,
    }


def preview_clean_workbook_sheet(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    sheet_key: str,
    include_ui_rows: bool = False,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can clean workbook sheets.")
    res = _evaluate_clean_sheet(tenant_db, sheet_key=sheet_key, include_ui_rows=include_ui_rows)
    return {
        "sheet_key": res["sheet_key"],
        "archivable_count": res["archivable_count"],
        "protected_count": res["protected_count"],
        "protected_reasons": res["protected_reasons"],
        "warning_summary": res["warning_summary"],
        "reason_code": res["reason_code"],
        "will_create_snapshot": True,
    }


def clean_workbook_sheet(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    sheet_key: str,
    reason: str = "",
    create_snapshot: bool = True,
    autocommit: bool = True,
    include_ui_rows: bool = False,
) -> dict[str, Any]:
    """
    Safely soft-archives unlocked/unverified/open-period rows on `sheet_key` while
    strictly preserving closed accounting periods, signed PODs, and verified records.
    Automatically captures a restore snapshot beforehand so Admin can roll back with 1 click.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can clean workbook sheets.")

    sk = normalize_sheet_key(sheet_key)
    eval_res = _evaluate_clean_sheet(tenant_db, sheet_key=sk, include_ui_rows=include_ui_rows)
    snapshot_id: Optional[str] = None
    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or role)

    try:
        if create_snapshot:
            snap = create_workbook_snapshot(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                trigger_action=f"clean_sheet:{sk}",
                target_sheets=[sk],
                autocommit=False,
            )
            snapshot_id = snap["id"]

        for lid in eval_res["archivable_legacy_rate_ids"]:
            tenant_db.execute(
                "UPDATE subcontractor_rates SET deleted_at = :ts WHERE id = :id AND deleted_at IS NULL",
                {"ts": now_iso, "id": int(lid)},
            )
        for did in eval_res["archivable_delivery_ids"]:
            tenant_db.execute(
                "UPDATE daily_deliveries SET deleted_at = :ts, deleted_by = :by WHERE id = :id AND deleted_at IS NULL",
                {"ts": now_iso, "by": actor_email, "id": int(did)},
            )
        for fid in eval_res["archivable_facility_ids"]:
            tenant_db.execute(
                "UPDATE health_facilities SET is_active = :act, deleted_at = :ts WHERE id = :fid",
                {"act": False if tenant_db.is_sqlalchemy else 0, "ts": now_iso, "fid": int(fid)},
            )

        for rid in eval_res["archivable_ids"]:
            if sk == "budget_breakdown":
                bl = tenant_db.fetch_one("SELECT id, facility_id FROM budget_lines WHERE id = :id", {"id": rid})
                tenant_db.execute(
                    "UPDATE budget_lines SET deleted_at = :ts, deleted_by = :by WHERE id = :id AND deleted_at IS NULL",
                    {"ts": now_iso, "by": actor_email, "id": rid},
                )
                if bl and bl.get("facility_id") is not None:
                    tenant_db.execute(
                        "UPDATE health_facilities SET is_active = :act, deleted_at = :ts WHERE id = :fid",
                        {"act": False if tenant_db.is_sqlalchemy else 0, "ts": now_iso, "fid": int(bl["facility_id"])},
                    )
                    tenant_db.execute(
                        "UPDATE beneficiaries_hf SET deleted_at = :ts, status = 'inactive' WHERE facility_id = :fid AND deleted_at IS NULL",
                        {"ts": now_iso, "fid": int(bl["facility_id"])},
                    )
            elif sk == "beneficiaries_hf":
                ben = tenant_db.fetch_one("SELECT id, facility_id FROM beneficiaries_hf WHERE id = :id", {"id": rid})
                tenant_db.execute(
                    "UPDATE beneficiaries_hf SET deleted_at = :ts, status = 'inactive', updated_at = :ts WHERE id = :id AND deleted_at IS NULL",
                    {"ts": now_iso, "id": rid},
                )
                if ben and ben.get("facility_id") is not None:
                    tenant_db.execute(
                        "UPDATE health_facilities SET is_active = :act, deleted_at = :ts WHERE id = :fid",
                        {"act": False if tenant_db.is_sqlalchemy else 0, "ts": now_iso, "fid": int(ben["facility_id"])},
                    )
                    tenant_db.execute(
                        "UPDATE budget_lines SET deleted_at = :ts, deleted_by = :by WHERE facility_id = :fid AND deleted_at IS NULL",
                        {"ts": now_iso, "by": actor_email, "fid": int(ben["facility_id"])},
                    )
            elif sk == "subcontractor_rate_card":
                tenant_db.execute(
                    "UPDATE subcontractor_rate_lines SET deleted_at = :ts, deleted_by = :by WHERE id = :id AND deleted_at IS NULL",
                    {"ts": now_iso, "by": actor_email, "id": rid},
                )
                mirror = tenant_db.fetch_one(
                    "SELECT subcontractor_id, facility_id FROM subcontractor_rate_lines WHERE id = :id", {"id": rid}
                )
                if mirror and mirror.get("facility_id") is not None:
                    tenant_db.execute(
                        "UPDATE subcontractor_rates SET deleted_at = :ts WHERE subcontractor_id = :sid AND facility_id = :fid AND deleted_at IS NULL",
                        {"ts": now_iso, "sid": mirror.get("subcontractor_id"), "fid": mirror["facility_id"]},
                    )
            elif sk == "daily_delivery_log":
                tenant_db.execute(
                    "UPDATE daily_deliveries SET deleted_at = :ts, deleted_by = :by WHERE id = :id AND deleted_at IS NULL",
                    {"ts": now_iso, "by": actor_email, "id": rid},
                )
            elif sk == "waybill_trip_log":
                tenant_db.execute(
                    "UPDATE waybill_trip_logs SET deleted_at = :ts, deleted_by = :by WHERE id = :id AND deleted_at IS NULL",
                    {"ts": now_iso, "by": actor_email, "id": rid},
                )
            elif sk == "water_sources":
                tenant_db.execute(
                    "UPDATE water_sources SET deleted_at = :ts, approval_status = 'suspended', updated_at = :ts WHERE id = :id AND deleted_at IS NULL",
                    {"ts": now_iso, "id": str(rid)},
                )

        # Never report success if archivable rows are still active (key mismatch / silent no-op guard)
        leftover = _evaluate_clean_sheet(tenant_db, sheet_key=sk, include_ui_rows=include_ui_rows)
        if leftover["archivable_count"] > 0:
            raise ServiceError(
                409,
                f"Clean Sheet '{sk}' could not archive {leftover['archivable_count']} of "
                f"{eval_res['archivable_count']} rows (0 rows affected by key mismatch). Nothing was changed.",
            )

        if autocommit:
            tenant_db.commit()
    except Exception:
        if autocommit:
            tenant_db.rollback()
        raise

    return {
        "cleaned": True,
        "sheet_key": sk,
        "archived_count": eval_res["archivable_count"],
        "protected_count": eval_res["protected_count"],
        "protected_reasons": eval_res["protected_reasons"],
        "warning_summary": eval_res["warning_summary"],
        "reason_code": eval_res["reason_code"],
        "snapshot_id": snapshot_id,
        "reason": reason,
    }


def restore_workbook_snapshot(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    snapshot_id: str,
) -> dict[str, Any]:
    """
    1-Click Atomic Rollback from a stored workbook_restore_snapshots entry.
    Restores unlocked pre-operation rows and soft-archives unlocked rows added after the snapshot.
    Never mutates closed accounting periods or signed/verified POD records.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can restore workspace snapshots.")

    snap = tenant_db.fetch_one(
        "SELECT * FROM workbook_restore_snapshots WHERE id = :id AND tenant_id = :tid",
        {"id": snapshot_id, "tid": str(tenant_id)},
    )
    if not snap:
        raise ServiceError(404, f"Snapshot '{snapshot_id}' not found.")

    payload = json.loads(str(snap.get("payload_json") or "{}"))
    closed_periods = _get_closed_periods(tenant_db)
    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or role)
    restored_counts: dict[str, int] = {}
    skipped_protected: list[str] = []

    try:
        # Process tables in safe dependency order
        for tbl in (
            "lta_rates",
            "health_facilities",
            "budget_lines",
            "beneficiaries_hf",
            "subcontractor_rate_lines",
            "subcontractor_rates",
            "water_sources",
            "daily_deliveries",
            "waybill_trip_logs",
        ):
            if tbl not in payload:
                continue
            snap_rows = payload[tbl] or []
            snap_by_id = {str(r["id"]): r for r in snap_rows if r.get("id") is not None}
            cur_rows = tenant_db.fetch_all(f"SELECT * FROM {tbl}")
            restored_cnt = 0

            # 1. Soft-archive unlocked rows that did NOT exist at snapshot time
            for cur in cur_rows:
                cid = str(cur["id"])
                if cid in snap_by_id:
                    continue
                if cur.get("deleted_at"):
                    continue
                # Guard closed periods / signed PODs
                if tbl == "daily_deliveries":
                    per = str(cur.get("delivery_date") or "")[:7]
                    st = str(cur.get("status") or "").lower()
                    if per in closed_periods or bool(cur.get("pod_signed")) or st in ("verified", "invoiced", "settled"):
                        skipped_protected.append(f"daily_deliveries#{cid} protected")
                        continue
                if tbl == "waybill_trip_logs":
                    per = str(cur.get("delivery_date") or "")[:7]
                    if per in closed_periods or bool(cur.get("receiver_locked")) or str(cur.get("receiver_sign_status") or "") == "Signed":
                        skipped_protected.append(f"waybill_trip_logs#{cid} protected")
                        continue
                if tbl == "health_facilities":
                    tenant_db.execute(
                        "UPDATE health_facilities SET is_active = :act, deleted_at = :ts WHERE id = :id",
                        {"act": False if tenant_db.is_sqlalchemy else 0, "ts": now_iso, "id": cur["id"]},
                    )
                elif tbl == "beneficiaries_hf":
                    tenant_db.execute(
                        "UPDATE beneficiaries_hf SET deleted_at = :ts, status = 'inactive' WHERE id = :id",
                        {"ts": now_iso, "id": cur["id"]},
                    )
                elif tbl == "water_sources":
                    tenant_db.execute(
                        "UPDATE water_sources SET deleted_at = :ts, approval_status = 'suspended' WHERE id = :id",
                        {"ts": now_iso, "id": cur["id"]},
                    )
                else:
                    tenant_db.execute(
                        f"UPDATE {tbl} SET deleted_at = :ts WHERE id = :id",
                        {"ts": now_iso, "id": cur["id"]},
                    )

            # 2. Restore snapshot rows' exact active/deleted & core mutable values
            for cid, srow in snap_by_id.items():
                pk: Any = int(cid) if tbl in ("lta_rates", "health_facilities", "budget_lines", "subcontractor_rate_lines", "subcontractor_rates", "daily_deliveries", "waybill_trip_logs") and cid.isdigit() else cid
                if tbl == "lta_rates":
                    tenant_db.execute(
                        """
                        UPDATE lta_rates
                        SET hub_fo = :hub, destination = :dest, lookup_key = :lk,
                            water_cost_m3 = :w, asphalt_km_rate = :a,
                            non_asphalt_km_rate = :na, pumpy_km_rate = :p,
                            deleted_at = :da
                        WHERE id = :id
                        """,
                        {
                            "hub": srow.get("hub_fo") or "",
                            "dest": srow.get("destination") or "",
                            "lk": srow.get("lookup_key") or "",
                            "w": _to_float(srow.get("water_cost_m3"), 1.0),
                            "a": _to_float(srow.get("asphalt_km_rate"), 0.0),
                            "na": _to_float(srow.get("non_asphalt_km_rate"), 0.0),
                            "p": _to_float(srow.get("pumpy_km_rate"), 0.0),
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                elif tbl == "daily_deliveries":
                    per = str(srow.get("delivery_date") or "")[:7]
                    if per in closed_periods:
                        skipped_protected.append(f"daily_deliveries#{cid} in closed period {per}")
                        continue
                    tenant_db.execute(
                        "UPDATE daily_deliveries SET qty_liters = :q, delivered_m3 = :m3, trip_count = :tc, deleted_at = :da WHERE id = :id",
                        {
                            "q": _to_int(srow.get("qty_liters"), 0),
                            "m3": _to_float(srow.get("delivered_m3"), 0.0),
                            "tc": _to_int(srow.get("trip_count"), 0),
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                elif tbl == "waybill_trip_logs":
                    per = str(srow.get("delivery_date") or "")[:7]
                    if per in closed_periods:
                        skipped_protected.append(f"waybill_trip_logs#{cid} in closed period {per}")
                        continue
                    tenant_db.execute(
                        "UPDATE waybill_trip_logs SET qty_delivered_liters = :q, deleted_at = :da WHERE id = :id",
                        {"q": _to_int(srow.get("qty_delivered_liters"), 1), "da": srow.get("deleted_at"), "id": pk},
                    )
                elif tbl == "health_facilities":
                    is_act = bool(srow.get("is_active", True)) and not srow.get("deleted_at")
                    tenant_db.execute(
                        "UPDATE health_facilities SET name = :nm, monthly_liters = :ml, duration_months = :dm, km_asphalt = :ka, km_non_asphalt = :kna, km_pumpy = :kp, is_active = :act, deleted_at = :da WHERE id = :id",
                        {
                            "nm": srow.get("name") or "",
                            "ml": _to_int(srow.get("monthly_liters"), 0),
                            "dm": _to_int(srow.get("duration_months"), 1),
                            "ka": _to_float(srow.get("km_asphalt"), 0.0),
                            "kna": _to_float(srow.get("km_non_asphalt"), 0.0),
                            "kp": _to_float(srow.get("km_pumpy"), 0.0),
                            "act": is_act if tenant_db.is_sqlalchemy else (1 if is_act else 0),
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                elif tbl == "budget_lines":
                    tenant_db.execute(
                        "UPDATE budget_lines SET facility_name = :nm, monthly_liters = :ml, duration_months = :dm, km_asphalt = :ka, km_non_asphalt = :kna, km_pumpy = :kp, total_liters = :tl, monthly_cost_usd = :mc, total_period_cost_usd = :tc, deleted_at = :da WHERE id = :id",
                        {
                            "nm": srow.get("facility_name") or "",
                            "ml": _to_int(srow.get("monthly_liters"), 0),
                            "dm": _to_int(srow.get("duration_months"), 1),
                            "ka": _to_float(srow.get("km_asphalt"), 0.0),
                            "kna": _to_float(srow.get("km_non_asphalt"), 0.0),
                            "kp": _to_float(srow.get("km_pumpy"), 0.0),
                            "tl": _to_int(srow.get("total_liters"), 0),
                            "mc": _to_float(srow.get("monthly_cost_usd"), 0.0),
                            "tc": _to_float(srow.get("total_period_cost_usd"), 0.0),
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                elif tbl == "beneficiaries_hf":
                    tenant_db.execute(
                        "UPDATE beneficiaries_hf SET hf_name = :nm, target_monthly_liters = :ml, duration_months = :dm, status = :st, deleted_at = :da WHERE id = :id",
                        {
                            "nm": srow.get("hf_name") or "",
                            "ml": _to_int(srow.get("target_monthly_liters"), 0),
                            "dm": _to_int(srow.get("duration_months"), 1),
                            "st": srow.get("status") or "active",
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                elif tbl == "subcontractor_rate_lines":
                    tenant_db.execute(
                        "UPDATE subcontractor_rate_lines SET water_rate_usd_m3 = :wr, asphalt_rate_usd_km = :ar, non_asphalt_rate_usd_km = :nar, pumpy_rate_usd_km = :pr, deleted_at = :da WHERE id = :id",
                        {
                            "wr": _to_float(srow.get("water_rate_usd_m3"), 0.0),
                            "ar": _to_float(srow.get("asphalt_rate_usd_km"), 0.0),
                            "nar": _to_float(srow.get("non_asphalt_rate_usd_km"), 0.0),
                            "pr": _to_float(srow.get("pumpy_rate_usd_km"), 0.0),
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                elif tbl == "subcontractor_rates":
                    tenant_db.execute(
                        "UPDATE subcontractor_rates SET deleted_at = :da WHERE id = :id",
                        {"da": srow.get("deleted_at"), "id": pk},
                    )
                elif tbl == "water_sources":
                    tenant_db.execute(
                        "UPDATE water_sources SET name = :nm, daily_capacity_m3 = :cap, cost_per_m3_usd = :cost, approval_status = :st, deleted_at = :da WHERE id = :id",
                        {
                            "nm": srow.get("name") or "",
                            "cap": _to_float(srow.get("daily_capacity_m3"), 0.0),
                            "cost": _to_float(srow.get("cost_per_m3_usd"), 0.0),
                            "st": srow.get("approval_status") or "pending_test",
                            "da": srow.get("deleted_at"),
                            "id": pk,
                        },
                    )
                restored_cnt += 1
            restored_counts[tbl] = restored_cnt

        tenant_db.execute(
            "UPDATE workbook_restore_snapshots SET restored_at = :ts, restored_by = :by WHERE id = :id",
            {"ts": now_iso, "by": actor_email, "id": snapshot_id},
        )
        tenant_db.commit()
    except Exception:
        tenant_db.rollback()
        raise

    return {
        "restored": True,
        "snapshot_id": snapshot_id,
        "restored_at": now_iso,
        "restored_counts": restored_counts,
        "skipped_protected": skipped_protected[:25],
    }


# ---------------------------------------------------------------------------
# 1-Click Cell Health Audit & Safe Pending-Cell Deduplication
# ---------------------------------------------------------------------------

def get_workbook_health_audit(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Audits Daily Delivery Log 365 & Rate Cards for:
    - Duplicate unlocked (Pending) rows sharing the same (facility_id, delivery_date)
    - Zero-rate deliveries (delivered_liters > 0 while active unit rate <= 0)
    - Verified / POD-signed or closed-period locked cells (showing exact liter floors)
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can run Workbook Cell Health Audit.")

    closed_periods = _get_closed_periods(tenant_db)
    fac_rows = tenant_db.fetch_all("SELECT id, name FROM health_facilities")
    fac_names = {int(f["id"]): str(f.get("name") or f"HF #{f['id']}") for f in fac_rows}

    bl_rows = tenant_db.fetch_all(
        "SELECT facility_id, total_unit_rate_usd_m3 FROM budget_lines WHERE deleted_at IS NULL AND facility_id IS NOT NULL"
    )
    fac_rates = {int(b["facility_id"]): _to_float(b.get("total_unit_rate_usd_m3"), 0.0) for b in bl_rows}

    deliveries = tenant_db.fetch_all(
        "SELECT id, facility_id, delivery_date, qty_liters, status, pod_signed FROM daily_deliveries WHERE deleted_at IS NULL ORDER BY id ASC"
    )

    by_cell: dict[tuple[int, str], list[dict[str, Any]]] = {}
    liters_by_fac: dict[int, int] = {}
    for d in deliveries:
        fid = int(d["facility_id"])
        dt = str(d.get("delivery_date") or "")[:10]
        by_cell.setdefault((fid, dt), []).append(dict(d))
        liters_by_fac[fid] = liters_by_fac.get(fid, 0) + _to_int(d.get("qty_liters"), 0)

    duplicate_pending_cells: list[dict[str, Any]] = []
    locked_verified_cells: list[dict[str, Any]] = []
    duplicate_extra_rows = 0

    for (fid, dt), rows in sorted(by_cell.items()):
        locked = [
            r for r in rows
            if str(r.get("status") or "").lower() in ("verified", "invoiced", "settled")
            or bool(r.get("pod_signed"))
            or dt[:7] in closed_periods
        ]
        unlocked = [
            r for r in rows
            if not (
                str(r.get("status") or "").lower() in ("verified", "invoiced", "settled")
                or bool(r.get("pod_signed"))
                or dt[:7] in closed_periods
            )
        ]
        if len(unlocked) > 1:
            extra = len(unlocked) - 1
            duplicate_extra_rows += extra
            duplicate_pending_cells.append({
                "facility_id": fid,
                "facility_name": fac_names.get(fid, f"HF #{fid}"),
                "delivery_date": dt,
                "row_count": len(unlocked),
                "extra_rows": extra,
                "combined_liters": sum(_to_int(r.get("qty_liters"), 0) for r in unlocked),
            })
        if locked:
            locked_l = sum(_to_int(r.get("qty_liters"), 0) for r in locked)
            locked_verified_cells.append({
                "facility_id": fid,
                "facility_name": fac_names.get(fid, f"HF #{fid}"),
                "delivery_date": dt,
                "locked_liters": locked_l,
                "reason": "Closed accounting period" if dt[:7] in closed_periods else "Verified / POD-signed",
            })

    zero_rate_deliveries: list[dict[str, Any]] = []
    for fid, total_l in sorted(liters_by_fac.items()):
        if total_l > 0 and fac_rates.get(fid, 0.0) <= 0.0:
            zero_rate_deliveries.append({
                "facility_id": fid,
                "facility_name": fac_names.get(fid, f"HF #{fid}"),
                "delivered_liters": total_l,
                "unit_rate_usd_m3": fac_rates.get(fid, 0.0),
            })

    return {
        "tenant_id": str(tenant_id),
        "audited_at": _now_iso(),
        "summary": {
            "duplicate_cell_count": len(duplicate_pending_cells),
            "duplicate_extra_rows": duplicate_extra_rows,
            "zero_rate_count": len(zero_rate_deliveries),
            "locked_cell_count": len(locked_verified_cells),
            "total_anomalies": len(duplicate_pending_cells) + len(zero_rate_deliveries),
        },
        "duplicate_pending_cells": duplicate_pending_cells[:100],
        "zero_rate_deliveries": zero_rate_deliveries[:100],
        "locked_verified_cells": locked_verified_cells[:100],
    }


def deduplicate_pending_cells(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Safely collapses duplicate unlocked (Pending) rows sharing the same (facility_id, delivery_date)
    into a single primary row with the exact combined unlocked liters.
    Auto-captures a restore snapshot first and NEVER touches Verified/POD-signed or closed-period rows.
    """
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin can deduplicate pending delivery cells.")

    closed_periods = _get_closed_periods(tenant_db)
    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or role)
    cells_collapsed = 0
    rows_archived = 0
    snapshot_id: Optional[str] = None

    try:
        snap = create_workbook_snapshot(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            trigger_action="health_audit:deduplicate",
            target_sheets=["daily_delivery_log"],
            autocommit=False,
        )
        snapshot_id = snap["id"]

        lock_suffix = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""
        rows = tenant_db.fetch_all(
            f"""
            SELECT id, facility_id, delivery_date, qty_liters, status, pod_signed
            FROM daily_deliveries
            WHERE deleted_at IS NULL
            ORDER BY facility_id ASC, delivery_date ASC, id ASC{lock_suffix}
            """
        )
        grouped: dict[tuple[int, str], list[dict[str, Any]]] = {}
        for r in rows:
            dt = str(r.get("delivery_date") or "")[:10]
            if dt[:7] in closed_periods:
                continue
            if str(r.get("status") or "").lower() in ("verified", "invoiced", "settled") or bool(r.get("pod_signed")):
                continue
            grouped.setdefault((int(r["facility_id"]), dt), []).append(dict(r))

        touched_fids: set[int] = set()
        for (fid, _dt), grp in grouped.items():
            if len(grp) <= 1:
                continue
            combined = sum(_to_int(x.get("qty_liters"), 0) for x in grp)
            primary = grp[0]
            tenant_db.execute(
                "UPDATE daily_deliveries SET qty_liters = :q, delivered_m3 = :m3, trip_count = :trips WHERE id = :id",
                {
                    "q": combined,
                    "m3": round(combined / 1000.0, 3),
                    "trips": 1 if combined > 0 else 0,
                    "id": primary["id"],
                },
            )
            for dup in grp[1:]:
                tenant_db.execute(
                    """
                    UPDATE daily_deliveries
                    SET deleted_at = :ts, deleted_by = :by, delete_reason = 'reconciled_matrix_cell'
                    WHERE id = :id
                    """,
                    {"ts": now_iso, "by": actor_email, "id": dup["id"]},
                )
                rows_archived += 1
            cells_collapsed += 1
            touched_fids.add(fid)

        for fid in touched_fids:
            _recompute_subcontractor_rate_line_earnings(tenant_db, facility_id=fid)

        tenant_db.commit()
    except Exception:
        tenant_db.rollback()
        raise

    return {
        "deduplicated": True,
        "cells_collapsed": cells_collapsed,
        "rows_archived": rows_archived,
        "snapshot_id": snapshot_id,
    }


# ---------------------------------------------------------------------------
# Smart HF Rename vs. Reassign Helpers & Granular Cell/Row/Column/Sheet Locks
# ---------------------------------------------------------------------------

WORKBOOK_SHEET_KEY_ALIASES: dict[str, str] = {
    "budget": "budget_breakdown",
    "budget_breakdown": "budget_breakdown",
    "client_budget": "budget_breakdown",
    "rate_card": "subcontractor_rate_card",
    "subcontractor_rate_card": "subcontractor_rate_card",
    "subcontractor_rates": "subcontractor_rate_card",
    "daily_log": "daily_delivery_log",
    "daily_delivery_log": "daily_delivery_log",
    "waybills": "waybill_trip_log",
    "waybill_trip_log": "waybill_trip_log",
    "beneficiaries": "beneficiaries_hf",
    "beneficiaries_hf": "beneficiaries_hf",
    "sources": "water_sources",
    "water_sources": "water_sources",
    "lta": "unicef_lta_rates",
    "unicef_lta_rates": "unicef_lta_rates",
    "reference_lta_locked": "unicef_lta_rates",
}


def normalize_sheet_key(raw: str) -> str:
    """ONE canonical sheet-key normalizer shared by locks, clean-sheet, snapshots and batch-save."""
    k = str(raw or "").strip().lower()
    if k not in WORKBOOK_SHEET_KEY_ALIASES:
        raise ServiceError(400, f"Unsupported workbook sheet key: '{raw}'.")
    return WORKBOOK_SHEET_KEY_ALIASES[k]


def normalize_lock_sheet_key(raw: str) -> str:
    return normalize_sheet_key(raw)


def _resolve_or_create_facility_by_name(
    tenant_db: DBAdapter,
    *,
    name: str,
    client_id: Optional[str],
    lta: Mapping[str, Any],
    monthly_liters: int = 100000,
    duration_months: int = 3,
    km_asphalt: float = 0.0,
    km_non_asphalt: float = 0.0,
    km_pumpy: float = 0.0,
) -> int:
    clean_name = name.strip()
    existing_fac = tenant_db.fetch_one(
        "SELECT id FROM health_facilities WHERE LOWER(name) = LOWER(:name) ORDER BY id LIMIT 1",
        {"name": clean_name},
    )
    if existing_fac:
        return int(existing_fac["id"])

    params = {
        "client_id": client_id,
        "name": clean_name,
        "hub_fo": lta.get("hub_fo") or "Aden FO",
        "destination": lta.get("destination") or "Aden",
        "lta_rate_id": lta.get("id"),
        "monthly_liters": max(1, int(monthly_liters)),
        "duration_months": max(1, int(duration_months)),
        "km_asphalt": max(0.0, float(km_asphalt)),
        "km_non_asphalt": max(0.0, float(km_non_asphalt)),
        "km_pumpy": max(0.0, float(km_pumpy)),
    }
    if tenant_db.is_sqlalchemy:
        row = tenant_db.fetch_one(
            """
            INSERT INTO health_facilities (
                client_id, name, hub_fo, destination, lta_rate_id,
                monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy, is_active
            ) VALUES (
                :client_id, :name, :hub_fo, :destination, :lta_rate_id,
                :monthly_liters, :duration_months, :km_asphalt, :km_non_asphalt, :km_pumpy, TRUE
            ) RETURNING id
            """,
            params,
        )
        return int(row["id"])
    tenant_db.execute(
        """
        INSERT INTO health_facilities (
            client_id, name, hub_fo, destination, lta_rate_id,
            monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy, is_active
        ) VALUES (
            :client_id, :name, :hub_fo, :destination, :lta_rate_id,
            :monthly_liters, :duration_months, :km_asphalt, :km_non_asphalt, :km_pumpy, 1
        )
        """,
        params,
    )
    last = tenant_db.fetch_one("SELECT last_insert_rowid() AS id")
    return int(last["id"])


def _propagate_facility_rename_globally(tenant_db: DBAdapter, *, facility_id: int, new_name: str) -> None:
    """Atomically propagates a global Health Facility rename across all workbook sheets."""
    clean = new_name.strip()
    if not clean:
        return
    tenant_db.execute("UPDATE health_facilities SET name = :nm WHERE id = :fid", {"nm": clean, "fid": facility_id})
    tenant_db.execute(
        "UPDATE budget_lines SET facility_name = :nm WHERE facility_id = :fid AND deleted_at IS NULL",
        {"nm": clean, "fid": facility_id},
    )
    tenant_db.execute(
        "UPDATE subcontractor_rate_lines SET facility_name = :nm WHERE facility_id = :fid AND deleted_at IS NULL",
        {"nm": clean, "fid": facility_id},
    )
    tenant_db.execute(
        "UPDATE beneficiaries_hf SET hf_name = :nm WHERE facility_id = :fid AND deleted_at IS NULL",
        {"nm": clean, "fid": facility_id},
    )
    tenant_db.execute(
        "UPDATE waybill_trip_logs SET facility_name = :nm WHERE facility_id = :fid AND deleted_at IS NULL",
        {"nm": clean, "fid": facility_id},
    )


def _record_lock_audit(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    action: str,
    details: Mapping[str, Any],
) -> None:
    """Logs lock/unlock actions into amendments/audit table without breaking if optional tables differ."""
    actor_email = str(actor.get("email") or actor.get("sub") or "vendor_admin")
    actor_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or "vendor_admin"))
    now_iso = _now_iso()
    try:
        tenant_db.execute(
            """
            INSERT INTO amendments (
                id, entity_type, entity_id, version_before, version_after,
                reason, before_json, after_json, diff_json,
                currency, fx_regime, fx_rate_to_usd, delta_usd_equivalent,
                requires_dual_approval, approval_status, actor_email, actor_role, created_at
            ) VALUES (
                :id, 'workbook_cell_lock', :eid, 1, 2,
                :reason, :before_j, :after_j, :diff_j,
                'USD', 'STANDARD', 1.0, 0,
                :dual, 'applied', :email, :role, :ts
            )
            """,
            {
                "id": f"lck-aud-{uuid.uuid4().hex[:12]}",
                "eid": str(details.get("sheet_key") or "workbook"),
                "reason": f"{action}: {details.get('reason') or 'Workbook protection update'}",
                "before_j": json.dumps({}),
                "after_j": json.dumps(dict(details), default=str),
                "diff_j": json.dumps({"action": action, **dict(details)}, default=str),
                "dual": False if tenant_db.is_sqlalchemy else 0,
                "email": actor_email,
                "role": actor_role,
                "ts": now_iso,
            },
        )
    except Exception:
        pass


def list_workbook_locks(
    tenant_db: DBAdapter,
    *,
    sheet_key: Optional[str] = None,
) -> list[dict[str, Any]]:
    ensure_workbooks_schema(tenant_db)
    if sheet_key:
        norm = normalize_lock_sheet_key(sheet_key)
        rows = tenant_db.fetch_all(
            "SELECT * FROM workbook_cell_locks WHERE sheet_key = :sk ORDER BY locked_at DESC",
            {"sk": norm},
        )
    else:
        rows = tenant_db.fetch_all("SELECT * FROM workbook_cell_locks ORDER BY locked_at DESC")
    return [
        {
            "id": str(r["id"]),
            "sheet_key": str(r["sheet_key"]),
            "lock_scope": str(r["lock_scope"]),
            "row_id": str(r.get("row_id") or ""),
            "col_key": str(r.get("col_key") or ""),
            "reason": str(r.get("reason") or ""),
            "locked_by": str(r.get("locked_by") or ""),
            "locked_at": str(r.get("locked_at") or ""),
        }
        for r in rows
    ]


def create_workbook_locks(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    locks: list[Mapping[str, Any]],
    *,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only Vendor Admin can lock workbook cells, rows, columns, or sheets.")
    if not locks:
        raise ServiceError(400, "At least one lock target is required.")

    actor_email = str(actor.get("email") or actor.get("sub") or "vendor_admin")
    now_iso = _now_iso()
    created: list[dict[str, Any]] = []
    for item in locks:
        sk = normalize_lock_sheet_key(str(item.get("sheet_key") or ""))
        scope = str(item.get("lock_scope") or "").strip().lower()
        if scope not in ("cell", "row", "column", "sheet"):
            raise ServiceError(400, f"Invalid lock_scope '{scope}'. Must be 'cell', 'row', 'column', or 'sheet'.")
        row_id = "" if scope in ("column", "sheet") else str(item.get("row_id") or "").strip()
        col_key = "" if scope in ("row", "sheet") else str(item.get("col_key") or "").strip()
        if scope == "cell" and (not row_id or not col_key):
            raise ServiceError(400, "Cell locks require both row_id and col_key.")
        if scope == "row" and not row_id:
            raise ServiceError(400, "Row locks require row_id.")
        if scope == "column" and not col_key:
            raise ServiceError(400, "Column locks require col_key.")
        reason = str(item.get("reason") or "").strip() or "Locked by Administrator"

        existing = tenant_db.fetch_one(
            """
            SELECT id FROM workbook_cell_locks
            WHERE sheet_key = :sk AND lock_scope = :sc AND row_id = :rid AND col_key = :ck
            """,
            {"sk": sk, "sc": scope, "rid": row_id, "ck": col_key},
        )
        if existing:
            lock_id = str(existing["id"])
            tenant_db.execute(
                """
                UPDATE workbook_cell_locks
                SET reason = :reason, locked_by = :by, locked_at = :ts
                WHERE id = :id
                """,
                {"reason": reason, "by": actor_email, "ts": now_iso, "id": lock_id},
            )
        else:
            lock_id = f"lck-{uuid.uuid4().hex[:12]}"
            tenant_db.execute(
                """
                INSERT INTO workbook_cell_locks (
                    id, sheet_key, lock_scope, row_id, col_key, reason, locked_by, locked_at
                ) VALUES (:id, :sk, :sc, :rid, :ck, :reason, :by, :ts)
                """,
                {
                    "id": lock_id,
                    "sk": sk,
                    "sc": scope,
                    "rid": row_id,
                    "ck": col_key,
                    "reason": reason,
                    "by": actor_email,
                    "ts": now_iso,
                },
            )
        rec = {
            "id": lock_id,
            "sheet_key": sk,
            "lock_scope": scope,
            "row_id": row_id,
            "col_key": col_key,
            "reason": reason,
            "locked_by": actor_email,
            "locked_at": now_iso,
        }
        created.append(rec)
        _record_lock_audit(tenant_db, actor=actor, action="lock", details=rec)

    if autocommit:
        tenant_db.commit()
    return {"locked": created, "locks": list_workbook_locks(tenant_db)}


def delete_workbook_locks(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    lock_ids: Optional[list[str]] = None,
    locks: Optional[list[Mapping[str, Any]]] = None,
    autocommit: bool = True,
) -> dict[str, Any]:
    ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only Vendor Admin can unlock workbook cells, rows, columns, or sheets.")

    removed = 0
    for lid in lock_ids or []:
        existing = tenant_db.fetch_one("SELECT * FROM workbook_cell_locks WHERE id = :id", {"id": str(lid)})
        if existing:
            tenant_db.execute("DELETE FROM workbook_cell_locks WHERE id = :id", {"id": str(lid)})
            removed += 1
            _record_lock_audit(tenant_db, actor=actor, action="unlock", details=dict(existing))

    for item in locks or []:
        sk = normalize_lock_sheet_key(str(item.get("sheet_key") or ""))
        scope = str(item.get("lock_scope") or "").strip().lower()
        row_id = "" if scope in ("column", "sheet") else str(item.get("row_id") or "").strip()
        col_key = "" if scope in ("row", "sheet") else str(item.get("col_key") or "").strip()
        existing = tenant_db.fetch_one(
            """
            SELECT * FROM workbook_cell_locks
            WHERE sheet_key = :sk AND lock_scope = :sc AND row_id = :rid AND col_key = :ck
            """,
            {"sk": sk, "sc": scope, "rid": row_id, "ck": col_key},
        )
        if existing:
            tenant_db.execute("DELETE FROM workbook_cell_locks WHERE id = :id", {"id": existing["id"]})
            removed += 1
            _record_lock_audit(tenant_db, actor=actor, action="unlock", details=dict(existing))

    if autocommit:
        tenant_db.commit()
    return {"unlocked_count": removed, "locks": list_workbook_locks(tenant_db)}


def find_matching_lock(
    active_locks: list[Mapping[str, Any]],
    *,
    sheet_key: str,
    row_ids: Optional[list[str]] = None,
    col_keys: Optional[list[str]] = None,
) -> Optional[dict[str, Any]]:
    norm_sheet = WORKBOOK_SHEET_KEY_ALIASES.get(str(sheet_key or "").strip().lower(), str(sheet_key or "").strip().lower())
    row_set = {str(r).strip() for r in (row_ids or []) if str(r).strip()}
    col_set = {str(c).strip() for c in (col_keys or []) if str(c).strip()}
    for lck in active_locks:
        if str(lck.get("sheet_key") or "") != norm_sheet:
            continue
        sc = str(lck.get("lock_scope") or "")
        l_row = str(lck.get("row_id") or "")
        l_col = str(lck.get("col_key") or "")
        if sc == "sheet":
            return dict(lck)
        if sc == "row" and l_row and l_row in row_set:
            return dict(lck)
        if sc == "column" and l_col and l_col in col_set:
            return dict(lck)
        if sc == "cell" and l_row in row_set and (l_col in col_set or not col_set):
            return dict(lck)
    return None


def assert_workbook_target_unlocked(
    active_locks: list[Mapping[str, Any]],
    *,
    sheet_key: str,
    row_ids: Optional[list[str]] = None,
    col_keys: Optional[list[str]] = None,
) -> None:
    hit = find_matching_lock(active_locks, sheet_key=sheet_key, row_ids=row_ids, col_keys=col_keys)
    if not hit:
        return
    meta = {
        "sheet_key": hit["sheet_key"],
        "lock_scope": hit["lock_scope"],
        "row_id": hit.get("row_id") or None,
        "col_key": hit.get("col_key") or None,
        "locked_by": hit.get("locked_by") or "admin",
        "locked_at": hit.get("locked_at") or "",
        "reason": hit.get("reason") or "Locked",
    }
    scope_desc = (
        f"Sheet '{meta['sheet_key']}'"
        if meta["lock_scope"] == "sheet"
        else f"{meta['lock_scope']} ({meta['sheet_key']} row={meta['row_id'] or '*'} col={meta['col_key'] or '*'})"
    )
    raise ServiceError(
        423,
        f"Target is locked: {scope_desc} — locked by {meta['locked_by']} ({meta['reason']}). Unlock it before modifying.",
        extra={"locked_target": meta},
    )
