"""
Unified Data Control, Yemeni Local Wallets, Multi-Currency YER/FX Snapshot Engine,
Waybill-to-Invoice Reconciliation, Dual-Approval Maker-Checker, Receipts, and Accounting Period Locks.
Strictly parameterized SQL through DBAdapter (compatible with PostgreSQL 16 & SQLite unit tests).
"""

from __future__ import annotations

import csv
import html
import io
import json
import os
import re
import secrets
import uuid
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from typing import Any, Mapping, Optional

from db_adapter import DBAdapter, ServiceError
from idempotency import get_current_request_id

# ---------------------------------------------------------------------------
# Constants: Currencies, FX Regimes, Payment Methods & Receipt Upload Rules
# ---------------------------------------------------------------------------

VALID_CURRENCIES: frozenset[str] = frozenset({"USD", "YER", "SAR", "EUR", "GBP", "AED"})
PRIMARY_CURRENCIES: tuple[str, ...] = ("USD", "YER", "SAR")
VALID_FX_REGIMES: frozenset[str] = frozenset({"STANDARD", "SANAA", "ADEN"})
VALID_ITEM_TYPES: frozenset[str] = frozenset(
    {
        "lta_item",
        "facility",
        "water_source",
        "tank_capacity",
        "dispatch_line_item",
        "invoice_item",
    }
)
VALID_ITEM_STATUSES: frozenset[str] = frozenset({"draft", "active", "settled", "invoiced", "archived"})
PERIOD_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")

YEMENI_PAYMENT_METHODS: list[dict[str, Any]] = [
    {
        "code": "USD_BANK_WIRE",
        "label": "USD International Bank Wire (SWIFT)",
        "label_ar": "تحويل بنكي دولي بالدولار (سويفت)",
        "category": "bank",
        "currencies": ["USD"],
        "requires_wallet_fields": False,
        "requires_exchange_office": False,
    },
    {
        "code": "BANK_TRANSFER",
        "label": "Local Bank Transfer",
        "label_ar": "تحويل بنكي محلي",
        "category": "bank",
        "currencies": ["USD", "YER", "SAR"],
        "requires_wallet_fields": False,
        "requires_exchange_office": False,
    },
    {
        "code": "AL_KURAIMI_MKURAIMI",
        "label": "Al-Kuraimi / mKuraimi (حساب / إم فلوس الكريمي)",
        "label_ar": "بنك الكريمي / محفظة إم كريمي",
        "category": "wallet",
        "wallet_provider_default": "Al-Kuraimi / mKuraimi",
        "currencies": ["YER", "USD", "SAR"],
        "requires_wallet_fields": True,
        "requires_exchange_office": False,
    },
    {
        "code": "JAWALI",
        "label": "Jawali Wallet (محفظة جوالي)",
        "label_ar": "محفظة جوالي",
        "category": "wallet",
        "wallet_provider_default": "Jawali",
        "currencies": ["YER", "USD"],
        "requires_wallet_fields": True,
        "requires_exchange_office": False,
    },
    {
        "code": "FLOOSAK",
        "label": "Floosak Wallet (محفظة فلوسك)",
        "label_ar": "محفظة فلوسك",
        "category": "wallet",
        "wallet_provider_default": "Floosak",
        "currencies": ["YER", "USD"],
        "requires_wallet_fields": True,
        "requires_exchange_office": False,
    },
    {
        "code": "ONECASH",
        "label": "ONE Cash Wallet (ون كاش)",
        "label_ar": "محفظة ون كاش",
        "category": "wallet",
        "wallet_provider_default": "ONE Cash",
        "currencies": ["YER", "USD"],
        "requires_wallet_fields": True,
        "requires_exchange_office": False,
    },
    {
        "code": "EXCHANGE_HOUSE",
        "label": "Exchange House Transfer (صرافة - العمقي / النجم / الامتياز)",
        "label_ar": "حوالة عبر شركة صرافة (العمقي / النجم / الامتياز)",
        "category": "exchange",
        "currencies": ["YER", "USD", "SAR"],
        "requires_wallet_fields": False,
        "requires_exchange_office": True,
    },
    {
        "code": "CASH_OFFICE",
        "label": "Cash Office Voucher (نقدي - الخزينة)",
        "label_ar": "دفع نقدي عبر مكتب الشركة / الخزينة",
        "category": "cash",
        "currencies": ["YER", "USD", "SAR"],
        "requires_wallet_fields": False,
        "requires_exchange_office": False,
    },
]

LEGACY_PAYMENT_METHODS: list[dict[str, Any]] = [
    {"code": "bank_transfer", "label": "Bank Transfer", "label_ar": "تحويل بنكي", "category": "bank", "currencies": ["USD", "YER", "SAR"], "requires_wallet_fields": False, "requires_exchange_office": False},
    {"code": "kuraimi", "label": "Al-Kuraimi Islamic Microfinance Bank", "label_ar": "بنك الكريمي للتمويل الأصغر الإسلامي", "category": "wallet", "currencies": ["YER", "USD", "SAR"], "requires_wallet_fields": False, "requires_exchange_office": False},
    {"code": "wire_usd", "label": "International Wire (USD)", "label_ar": "تحويل دولي بالدولار", "category": "bank", "currencies": ["USD"], "requires_wallet_fields": False, "requires_exchange_office": False},
    {"code": "cheque", "label": "Cheque", "label_ar": "شيك بنكي", "category": "bank", "currencies": ["USD", "YER"], "requires_wallet_fields": False, "requires_exchange_office": False},
    {"code": "cash", "label": "Cash", "label_ar": "نقدي", "category": "cash", "currencies": ["USD", "YER", "SAR"], "requires_wallet_fields": False, "requires_exchange_office": False},
    {"code": "other", "label": "Other (Specify)", "label_ar": "طريقة أخرى (حدد)", "category": "other", "currencies": ["USD", "YER", "SAR"], "requires_wallet_fields": False, "requires_exchange_office": False},
]

ALL_PAYMENT_METHODS: list[dict[str, Any]] = YEMENI_PAYMENT_METHODS + LEGACY_PAYMENT_METHODS
PAYMENT_METHOD_MAP: dict[str, dict[str, Any]] = {m["code"]: m for m in ALL_PAYMENT_METHODS}
PAYMENT_METHOD_LOWER_LOOKUP: dict[str, str] = {m["code"].lower(): m["code"] for m in ALL_PAYMENT_METHODS}

WALLET_REQUIRED_METHODS: frozenset[str] = frozenset(
    {"AL_KURAIMI_MKURAIMI", "JAWALI", "FLOOSAK", "ONECASH"}
)
EXCHANGE_REQUIRED_METHODS: frozenset[str] = frozenset({"EXCHANGE_HOUSE"})

DEFAULT_FX_FALLBACKS: dict[tuple[str, str], Decimal] = {
    ("USD", "STANDARD"): Decimal("1.0000"),
    ("USD", "SANAA"): Decimal("1.0000"),
    ("USD", "ADEN"): Decimal("1.0000"),
    ("YER", "SANAA"): Decimal("535.0000"),
    ("YER", "ADEN"): Decimal("2050.0000"),
    ("YER", "STANDARD"): Decimal("535.0000"),
    ("SAR", "STANDARD"): Decimal("3.7500"),
    ("SAR", "SANAA"): Decimal("3.7500"),
    ("SAR", "ADEN"): Decimal("3.7500"),
    ("EUR", "STANDARD"): Decimal("0.9200"),
    ("AED", "STANDARD"): Decimal("3.6725"),
    ("GBP", "STANDARD"): Decimal("0.7900"),
}

RECEIPT_UPLOAD_DIR = Path(
    os.getenv("WTS_RECEIPT_UPLOAD_DIR", str(Path(__file__).resolve().parent / "uploads" / "receipts"))
)
MAX_RECEIPT_BYTES = 5 * 1024 * 1024  # 5 MB
ALLOWED_RECEIPT_MIMES: dict[str, tuple[str, tuple[bytes, ...]]] = {
    "application/pdf": (".pdf", (b"%PDF-",)),
    "image/png": (".png", (b"\x89PNG\r\n\x1a\n",)),
    "image/jpeg": (".jpg", (b"\xff\xd8\xff",)),
    "image/webp": (".webp", (b"RIFF",)),
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _round_money(value: Decimal | float | int) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _round_qty(value: Decimal | float | int) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP))


def _round_rate(value: Decimal | float | int) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))


def _parse_json(value: Any, default: Any) -> Any:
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


def _sanitize_csv_cell(value: Any) -> str:
    if value is None:
        return ""
    text = str(value)
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r"):
        return f"'{text}"
    return text


# ---------------------------------------------------------------------------
# 1. Idempotent Tenant Schema Upgrades (Safe for Live PostgreSQL DBs)
# ---------------------------------------------------------------------------


def ensure_tenant_schema_upgrades(tenant_db: DBAdapter) -> None:
    """
    Applies idempotent DDL upgrades to live PostgreSQL `tenant_<slug>` databases.
    Never drops data or alters existing rows destructively.
    """
    if not tenant_db.is_sqlalchemy:
        return

    payment_check_list = (
        "'USD_BANK_WIRE', 'BANK_TRANSFER', 'AL_KURAIMI_MKURAIMI', 'JAWALI', "
        "'FLOOSAK', 'ONECASH', 'CASH_OFFICE', 'EXCHANGE_HOUSE', "
        "'bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other'"
    )

    statements = [
        # Version & soft-delete columns on existing tables
        "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1",
        "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
        "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
        "ALTER TABLE health_facilities ADD COLUMN IF NOT EXISTS delete_reason TEXT",
        # client_invoices FX snapshot + version + soft-delete
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS amount_original NUMERIC(16,2)",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS amount_usd_equivalent NUMERIC(14,2)",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
        "ALTER TABLE client_invoices ADD COLUMN IF NOT EXISTS delete_reason TEXT",
        # subcontractor_invoices FX snapshot + version + soft-delete
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'USD'",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS amount_original NUMERIC(16,2)",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS amount_usd_equivalent NUMERIC(14,2)",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(255)",
        "ALTER TABLE subcontractor_invoices ADD COLUMN IF NOT EXISTS delete_reason TEXT",
        # invoice_payments local wallets + FX snapshot + receipt metadata
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'USD'",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS amount_original NUMERIC(16,2)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS amount_usd_equivalent NUMERIC(14,2)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS wallet_provider VARCHAR(80)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS sender_name VARCHAR(160)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS sender_phone_or_wallet_id VARCHAR(120)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS transfer_ref VARCHAR(150)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS exchange_office VARCHAR(150)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS receipt_attachment_ref VARCHAR(500)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS receipt_mime VARCHAR(80)",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS receipt_size_bytes BIGINT",
        "ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS receipt_ref VARCHAR(120)",
        "ALTER TABLE invoice_payments DROP CONSTRAINT IF EXISTS invoice_payments_payment_method_check",
        f"ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_payment_method_check CHECK (payment_method IN ({payment_check_list}))",
        # settlement_ledger FX snapshot
        "ALTER TABLE settlement_ledger ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'USD'",
        "ALTER TABLE settlement_ledger ADD COLUMN IF NOT EXISTS fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'",
        "ALTER TABLE settlement_ledger ADD COLUMN IF NOT EXISTS fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000",
        "ALTER TABLE settlement_ledger ADD COLUMN IF NOT EXISTS amount_usd_equivalent NUMERIC(14,2)",
        # New tables
        """
        CREATE TABLE IF NOT EXISTS tenant_erp_settings (
            id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            default_currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            default_fx_regime VARCHAR(24) NOT NULL DEFAULT 'SANAA'
                CHECK (default_fx_regime IN ('STANDARD', 'SANAA', 'ADEN')),
            fx_override_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            reconciliation_tolerance_pct NUMERIC(5,2) NOT NULL DEFAULT 2.00 CHECK (reconciliation_tolerance_pct >= 0),
            reconciliation_tolerance_m3 NUMERIC(8,3) NOT NULL DEFAULT 0.500 CHECK (reconciliation_tolerance_m3 >= 0),
            dual_approval_threshold_usd NUMERIC(14,2) NOT NULL DEFAULT 5000.00 CHECK (dual_approval_threshold_usd >= 0),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        "INSERT INTO tenant_erp_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS default_language VARCHAR(8) NOT NULL DEFAULT 'en'",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS weekend_days VARCHAR(32) NOT NULL DEFAULT 'Fri-Sat'",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS default_tanker_capacity_l INT NOT NULL DEFAULT 20000",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS auto_lock_accounting_months BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS auto_approve_self_registration BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS focal_point_email VARCHAR(255)",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS focal_point_phone VARCHAR(64)",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS whatsapp_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS payment_wallets_json JSONB NOT NULL DEFAULT '{}'::jsonb",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS active_workbook_year INT NOT NULL DEFAULT 2026",
        "ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS annual_budget_cap_usd NUMERIC(16,2)",
        """
        CREATE TABLE IF NOT EXISTS operational_items (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            item_type VARCHAR(32) NOT NULL
                CHECK (item_type IN (
                    'lta_item', 'facility', 'water_source', 'tank_capacity',
                    'dispatch_line_item', 'invoice_item'
                )),
            code VARCHAR(80) NOT NULL,
            name VARCHAR(255) NOT NULL,
            name_ar VARCHAR(255),
            description TEXT,
            unit VARCHAR(32) NOT NULL DEFAULT 'm3',
            qty NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (qty >= 0),
            unit_price NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'
                CHECK (fx_regime IN ('STANDARD', 'SANAA', 'ADEN')),
            fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
            amount_usd_equivalent NUMERIC(14,2) NOT NULL DEFAULT 0,
            status VARCHAR(32) NOT NULL DEFAULT 'active'
                CHECK (status IN ('draft', 'active', 'settled', 'invoiced', 'archived')),
            accounting_period VARCHAR(7),
            source_table VARCHAR(64),
            source_record_id VARCHAR(120),
            metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
            deleted_at TIMESTAMPTZ,
            deleted_by VARCHAR(255),
            delete_reason TEXT,
            created_by VARCHAR(255),
            updated_by VARCHAR(255),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS amendments (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            entity_type VARCHAR(48) NOT NULL,
            entity_id VARCHAR(120) NOT NULL,
            version_before INT NOT NULL,
            version_after INT NOT NULL,
            reason TEXT NOT NULL,
            before_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            after_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
            fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
            delta_usd_equivalent NUMERIC(14,2) NOT NULL DEFAULT 0,
            requires_dual_approval BOOLEAN NOT NULL DEFAULT FALSE,
            approval_status VARCHAR(32) NOT NULL DEFAULT 'applied'
                CHECK (approval_status IN ('pending_second_approval', 'applied', 'rejected')),
            supervisor_override_reason TEXT,
            approved_by VARCHAR(255),
            approved_at TIMESTAMPTZ,
            actor_id VARCHAR(120),
            actor_email VARCHAR(255) NOT NULL,
            actor_role VARCHAR(48) NOT NULL,
            request_id VARCHAR(64),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS accounting_period_locks (
            period_yyyy_mm VARCHAR(7) PRIMARY KEY,
            status VARCHAR(16) NOT NULL DEFAULT 'closed'
                CHECK (status IN ('open', 'closed')),
            closed_by VARCHAR(255),
            closed_at TIMESTAMPTZ,
            close_reason TEXT,
            reopened_by VARCHAR(255),
            reopened_at TIMESTAMPTZ,
            reopen_reason TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_operational_items_type_status ON operational_items(item_type, status, deleted_at)",
        "CREATE INDEX IF NOT EXISTS idx_operational_items_code ON operational_items(code)",
        "CREATE INDEX IF NOT EXISTS idx_amendments_entity ON amendments(entity_type, entity_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_amendments_approval ON amendments(approval_status, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_invoice_payments_transfer_ref ON invoice_payments(transfer_ref)",
    ]

    for stmt in statements:
        tenant_db.execute(stmt)
    tenant_db.commit()

    # Also apply native workbook-aligned tables (`budget_lines`, `subcontractor_contracts`,
    # `subcontractor_rate_lines`, `waybill_trip_logs`).
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)


# ---------------------------------------------------------------------------
# 2. Multi-Currency & YER Dual-Regime FX Snapshot Engine
# ---------------------------------------------------------------------------


def normalize_currency(raw: Optional[str]) -> str:
    code = str(raw or "USD").strip().upper()
    if code not in VALID_CURRENCIES:
        raise ServiceError(
            400,
            f"Unsupported currency '{code}'. Allowed: {sorted(VALID_CURRENCIES)}.",
        )
    return code


def normalize_fx_regime(raw: Optional[str], currency: str = "USD") -> str:
    default_regime = "SANAA" if currency == "YER" else "STANDARD"
    regime = str(raw or default_regime).strip().upper()
    if regime not in VALID_FX_REGIMES:
        raise ServiceError(
            400,
            f"Unsupported fx_regime '{regime}'. Allowed: {sorted(VALID_FX_REGIMES)}.",
        )
    return regime


def list_platform_fx_rates(master_db: DBAdapter, *, active_only: bool = False) -> dict[str, Any]:
    where = "WHERE is_active = TRUE" if active_only else ""
    rows = master_db.fetch_all(
        f"""
        SELECT id, base_currency, quote_currency, fx_regime, rate_to_usd,
               effective_at, source, notes, created_by, is_active, created_at
        FROM fx_rates
        {where}
        ORDER BY is_active DESC, quote_currency ASC, fx_regime ASC, effective_at DESC
        """
    )
    serialized = [
        {
            "id": str(r["id"]),
            "base_currency": str(r["base_currency"]),
            "quote_currency": str(r["quote_currency"]),
            "fx_regime": str(r["fx_regime"]),
            "rate_to_usd": _round_rate(float(r["rate_to_usd"])),
            "effective_at": str(r["effective_at"]),
            "source": str(r.get("source") or "manual"),
            "notes": r.get("notes"),
            "created_by": str(r.get("created_by") or "system"),
            "is_active": bool(r["is_active"]),
            "created_at": str(r["created_at"]),
        }
        for r in rows
    ]
    active_map: dict[str, dict[str, Any]] = {}
    for item in serialized:
        if item["is_active"]:
            key = f"{item['quote_currency']}:{item['fx_regime']}"
            if key not in active_map:
                active_map[key] = item
    return {
        "rates": serialized,
        "current": list(active_map.values()),
    }


def upsert_platform_fx_rate(
    master_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
    audit_writer: Any = None,
    ip_address: Optional[str] = None,
) -> dict[str, Any]:
    quote_currency = normalize_currency(payload.get("quote_currency"))
    fx_regime = normalize_fx_regime(payload.get("fx_regime"), quote_currency)
    try:
        rate_to_usd = Decimal(str(payload.get("rate_to_usd", 0)))
    except Exception:
        raise ServiceError(400, "rate_to_usd must be a valid positive number.")
    if rate_to_usd <= 0:
        raise ServiceError(400, "rate_to_usd must be > 0.")
    if quote_currency == "USD" and rate_to_usd != Decimal("1"):
        raise ServiceError(400, "USD base rate_to_usd must remain 1.0000.")

    source = str(payload.get("source") or "platform_admin").strip()[:120] or "platform_admin"
    notes = str(payload.get("notes") or "").strip() or None
    now_iso = _now_iso()
    effective_at = str(payload.get("effective_at") or now_iso).strip()

    prev = master_db.fetch_one(
        """
        SELECT id, rate_to_usd, effective_at, source
        FROM fx_rates
        WHERE quote_currency = :cur AND fx_regime = :reg AND is_active = TRUE
        ORDER BY effective_at DESC
        LIMIT 1
        """,
        {"cur": quote_currency, "reg": fx_regime},
    )

    # Deactivate prior active rate for this (quote_currency, fx_regime) — never mutate posted history!
    master_db.execute(
        """
        UPDATE fx_rates
        SET is_active = FALSE
        WHERE quote_currency = :cur AND fx_regime = :reg AND is_active = TRUE
        """,
        {"cur": quote_currency, "reg": fx_regime},
    )

    new_id = str(uuid.uuid4())
    actor_email = str(actor.get("email") or "super_admin")
    master_db.execute(
        """
        INSERT INTO fx_rates (
            id, base_currency, quote_currency, fx_regime, rate_to_usd,
            effective_at, source, notes, created_by, is_active, created_at
        ) VALUES (
            :id, 'USD', :cur, :reg, :rate,
            :eff, :src, :notes, :actor, TRUE, :now
        )
        """,
        {
            "id": new_id,
            "cur": quote_currency,
            "reg": fx_regime,
            "rate": _round_rate(rate_to_usd),
            "eff": effective_at,
            "src": source,
            "notes": notes,
            "actor": actor_email,
            "now": now_iso,
        },
    )
    if audit_writer is not None:
        audit_writer(
            master_db,
            actor=actor,
            action="fx_rate.updated",
            target_tenant=None,
            before_state={
                "quote_currency": quote_currency,
                "fx_regime": fx_regime,
                "rate_to_usd": float(prev["rate_to_usd"]) if prev else None,
            },
            after_state={
                "id": new_id,
                "quote_currency": quote_currency,
                "fx_regime": fx_regime,
                "rate_to_usd": _round_rate(rate_to_usd),
                "source": source,
            },
            reason=notes or f"Updated {quote_currency}/{fx_regime} FX rate to {_round_rate(rate_to_usd)}",
            ip_address=ip_address,
        )
    master_db.commit()
    row = master_db.fetch_one("SELECT * FROM fx_rates WHERE id = :id", {"id": new_id}) or {}
    return {
        "id": str(row.get("id", new_id)),
        "base_currency": "USD",
        "quote_currency": quote_currency,
        "fx_regime": fx_regime,
        "rate_to_usd": _round_rate(rate_to_usd),
        "effective_at": str(row.get("effective_at", effective_at)),
        "source": source,
        "notes": notes,
        "created_by": actor_email,
        "is_active": True,
        "created_at": str(row.get("created_at", now_iso)),
    }


def get_tenant_erp_settings(tenant_db: DBAdapter) -> dict[str, Any]:
    row = None
    try:
        row = tenant_db.fetch_one("SELECT * FROM tenant_erp_settings WHERE id = 1")
    except Exception:
        row = None
    if not row:
        return {
            "default_language": "en",
            "default_currency": "USD",
            "default_fx_regime": "SANAA",
            "weekend_days": "Fri-Sat",
            "default_tanker_capacity_l": 20000,
            "auto_lock_accounting_months": False,
            "auto_approve_self_registration": False,
            "focal_point_email": "",
            "focal_point_phone": "",
            "whatsapp_alerts_enabled": True,
            "payment_wallets": {},
            "fx_overrides": {},
            "reconciliation_tolerance_pct": 2.0,
            "reconciliation_tolerance_m3": 0.5,
            "dual_approval_threshold_usd": 5000.0,
            "annual_budget_cap_usd": None,
            "updated_at": _now_iso(),
        }
    cap_raw = row.get("annual_budget_cap_usd")
    cap_val = _round_money(cap_raw) if cap_raw is not None and float(cap_raw) > 0 else None
    return {
        "default_language": str(row.get("default_language") or "en"),
        "default_currency": str(row.get("default_currency") or "USD"),
        "default_fx_regime": str(row.get("default_fx_regime") or "SANAA"),
        "weekend_days": str(row.get("weekend_days") or "Fri-Sat"),
        "default_tanker_capacity_l": int(row.get("default_tanker_capacity_l") or 20000),
        "auto_lock_accounting_months": bool(row.get("auto_lock_accounting_months", False)),
        "auto_approve_self_registration": bool(row.get("auto_approve_self_registration", False)),
        "focal_point_email": str(row.get("focal_point_email") or ""),
        "focal_point_phone": str(row.get("focal_point_phone") or ""),
        "whatsapp_alerts_enabled": bool(row.get("whatsapp_alerts_enabled", True)),
        "payment_wallets": _parse_json(row.get("payment_wallets_json"), {}),
        "fx_overrides": _parse_json(row.get("fx_override_json"), {}),
        "reconciliation_tolerance_pct": float(row.get("reconciliation_tolerance_pct") or 2.0),
        "reconciliation_tolerance_m3": float(row.get("reconciliation_tolerance_m3") or 0.5),
        "dual_approval_threshold_usd": float(row.get("dual_approval_threshold_usd") or 5000.0),
        "annual_budget_cap_usd": cap_val,
        "updated_at": str(row.get("updated_at") or _now_iso()),
    }


def update_tenant_erp_settings(
    tenant_db: DBAdapter,
    *,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    current = get_tenant_erp_settings(tenant_db)
    default_language = str(payload.get("default_language", current["default_language"])).strip().lower()
    if default_language not in ("en", "ar"):
        raise ServiceError(400, "default_language must be 'en' or 'ar'.")
    default_currency = normalize_currency(payload.get("default_currency", current["default_currency"]))
    default_fx_regime = normalize_fx_regime(
        payload.get("default_fx_regime", current["default_fx_regime"]),
        default_currency,
    )
    weekend_days = str(payload.get("weekend_days", current["weekend_days"])).strip() or "Fri-Sat"
    if weekend_days not in ("Fri-Sat", "Sat-Sun", "Fri"):
        raise ServiceError(400, "weekend_days must be 'Fri-Sat', 'Sat-Sun', or 'Fri'.")
    tanker_cap = int(payload.get("default_tanker_capacity_l", current["default_tanker_capacity_l"]))
    if tanker_cap < 1000 or tanker_cap > 200000:
        raise ServiceError(400, "default_tanker_capacity_l must be between 1,000 and 200,000 liters.")
    auto_lock = bool(payload.get("auto_lock_accounting_months", current["auto_lock_accounting_months"]))
    auto_approve_self_reg = bool(
        payload.get("auto_approve_self_registration", current.get("auto_approve_self_registration", False))
    )
    focal_email = str(payload.get("focal_point_email", current["focal_point_email"]) or "").strip()[:255] or None
    focal_phone = str(payload.get("focal_point_phone", current["focal_point_phone"]) or "").strip()[:64] or None
    wa_alerts = bool(payload.get("whatsapp_alerts_enabled", current["whatsapp_alerts_enabled"]))

    wallets_raw = payload.get("payment_wallets", current["payment_wallets"])
    clean_wallets: dict[str, str] = {}
    if isinstance(wallets_raw, Mapping):
        for k, v in wallets_raw.items():
            clean_k = str(k).strip()[:64]
            clean_v = str(v or "").strip()[:200]
            if clean_k and clean_v:
                clean_wallets[clean_k] = clean_v

    tol_pct = float(payload.get("reconciliation_tolerance_pct", current["reconciliation_tolerance_pct"]))
    tol_m3 = float(payload.get("reconciliation_tolerance_m3", current["reconciliation_tolerance_m3"]))
    dual_thresh = float(payload.get("dual_approval_threshold_usd", current["dual_approval_threshold_usd"]))
    if tol_pct < 0 or tol_pct > 100:
        raise ServiceError(400, "reconciliation_tolerance_pct must be between 0 and 100.")
    if tol_m3 < 0 or dual_thresh < 0:
        raise ServiceError(400, "Tolerance m3 and dual_approval_threshold_usd must be >= 0.")

    if "annual_budget_cap_usd" in payload:
        raw_cap = payload.get("annual_budget_cap_usd")
        if raw_cap is None or raw_cap == "":
            annual_cap: Optional[float] = None
        else:
            cap_num = float(raw_cap)
            if cap_num < 0:
                raise ServiceError(400, "annual_budget_cap_usd must be >= 0.")
            annual_cap = _round_money(cap_num) if cap_num > 0 else None
    else:
        annual_cap = current.get("annual_budget_cap_usd")

    # Ensure annual_budget_cap_usd column exists on both PostgreSQL & SQLite test DBs
    try:
        if tenant_db.is_sqlalchemy:
            tenant_db.execute("ALTER TABLE tenant_erp_settings ADD COLUMN IF NOT EXISTS annual_budget_cap_usd NUMERIC(16,2)")
        else:
            cols = [r["name"] for r in tenant_db.fetch_all("PRAGMA table_info(tenant_erp_settings)")]
            if cols and "annual_budget_cap_usd" not in cols:
                tenant_db.execute("ALTER TABLE tenant_erp_settings ADD COLUMN annual_budget_cap_usd REAL")
    except Exception:
        try:
            tenant_db.rollback()
        except Exception:
            pass

    fx_overrides_raw = payload.get("fx_overrides", current["fx_overrides"])
    clean_overrides: dict[str, float] = {}
    if isinstance(fx_overrides_raw, Mapping):
        for k, v in fx_overrides_raw.items():
            key = str(k).strip().upper()
            if ":" not in key:
                continue
            cur_part, reg_part = key.split(":", 1)
            normalize_currency(cur_part)
            normalize_fx_regime(reg_part, cur_part)
            val = float(v)
            if val <= 0:
                raise ServiceError(400, f"FX override for {key} must be > 0.")
            clean_overrides[f"{cur_part}:{reg_part}"] = _round_rate(val)

    now_iso = _now_iso()
    existing = tenant_db.fetch_one("SELECT id FROM tenant_erp_settings WHERE id = 1")
    params = {
        "lang": default_language,
        "cur": default_currency,
        "reg": default_fx_regime,
        "wknd": weekend_days,
        "tcap": tanker_cap,
        "alock": auto_lock,
        "aapprove": auto_approve_self_reg,
        "femail": focal_email,
        "fphone": focal_phone,
        "wa": wa_alerts,
        "wallets": json.dumps(clean_wallets),
        "ovr": json.dumps(clean_overrides),
        "tpct": round(tol_pct, 2),
        "tm3": _round_qty(tol_m3),
        "thresh": _round_money(dual_thresh),
        "acap": annual_cap,
        "now": now_iso,
    }
    if existing:
        tenant_db.execute(
            """
            UPDATE tenant_erp_settings
            SET default_language = :lang,
                default_currency = :cur,
                default_fx_regime = :reg,
                weekend_days = :wknd,
                default_tanker_capacity_l = :tcap,
                auto_lock_accounting_months = :alock,
                auto_approve_self_registration = :aapprove,
                focal_point_email = :femail,
                focal_point_phone = :fphone,
                whatsapp_alerts_enabled = :wa,
                payment_wallets_json = :wallets,
                fx_override_json = :ovr,
                reconciliation_tolerance_pct = :tpct,
                reconciliation_tolerance_m3 = :tm3,
                dual_approval_threshold_usd = :thresh,
                annual_budget_cap_usd = :acap,
                updated_at = :now
            WHERE id = 1
            """,
            params,
        )
    else:
        tenant_db.execute(
            """
            INSERT INTO tenant_erp_settings (
                id, default_language, default_currency, default_fx_regime,
                weekend_days, default_tanker_capacity_l, auto_lock_accounting_months,
                auto_approve_self_registration,
                focal_point_email, focal_point_phone, whatsapp_alerts_enabled,
                payment_wallets_json, fx_override_json,
                reconciliation_tolerance_pct, reconciliation_tolerance_m3,
                dual_approval_threshold_usd, annual_budget_cap_usd, updated_at
            ) VALUES (
                1, :lang, :cur, :reg,
                :wknd, :tcap, :alock,
                :aapprove,
                :femail, :fphone, :wa,
                :wallets, :ovr,
                :tpct, :tm3, :thresh, :acap, :now
            )
            """,
            params,
        )
    tenant_db.commit()
    return get_tenant_erp_settings(tenant_db)


V9_PERMISSIONS_MATRIX: list[dict[str, Any]] = [
    {
        "role": "client",
        "label": "Client / Partner Organization",
        "label_ar": "الجهة العميلة أو المانحة",
        "can_edit": [
            "Health Facility Name (Items Description)",
            "Hub / Destination (28 locked LTA destinations)",
            "Monthly Quantity (Liter/Mo)",
            "Duration (Months)",
            "Approve / Verify Daily Delivery Log & Lab Tests",
        ],
        "cannot_edit": [
            "KM Asphalt, KM Non-Asphalt, KM Pumpy (Prime Vendor Input)",
            "Locked Reference LTA Rates",
            "Auto-Calculated Unit Rates & Totals",
            "Subcontractor Rates & Vendor Margins (HTTP 403)",
        ],
    },
    {
        "role": "vendor_admin",
        "label": "Vendor Admin (Executing Company)",
        "label_ar": "مدير المقاول الرئيسي",
        "can_edit": [
            "Road Distances (KM Asphalt, KM Non-Asphalt, KM Pumpy)",
            "Facility Assignments & Subcontractors",
            "Daily Dispatches, Invoices, Settings & Branding",
            "Formal Audited Amendments (/amend with reason)",
        ],
        "cannot_edit": [
            "Direct manual override of locked UNICEF LTA Rates (LRPS-9176019)",
            "Direct override of auto-calculated totals without formal amendment",
            "Closed accounting months without Super Admin reopen",
        ],
    },
    {
        "role": "subcontractor",
        "label": "Subcontractor (Fleet Carrier)",
        "label_ar": "المقاول الفرعي (الأسطول)",
        "can_edit": [
            "Log assigned trip / waybill delivery progress",
            "Upload F-04 / F-05 / F-06 delivery proof & tankers",
        ],
        "cannot_edit": [
            "Client LTA budgets, rates, or margins (HTTP 403)",
            "Sibling subcontractors or unassigned sites (HTTP 403)",
        ],
    },
    {
        "role": "beneficiary",
        "label": "Beneficiary (Health Facility Site)",
        "label_ar": "المستفيد (المرفق الصحي)",
        "can_edit": [
            "Confirm / sign received liters & FRC quality check (single-verify guard)",
        ],
        "cannot_edit": [
            "Other facilities, rates, invoices, or budgets (HTTP 403)",
        ],
    },
    {
        "role": "water_source",
        "label": "Water Source Operator",
        "label_ar": "مشغّل مصدر المياه",
        "can_edit": [
            "Confirm tank fill volumes & chlorination / quality checks",
        ],
        "cannot_edit": [
            "Client pricing, subcontractor payouts, or unassigned wells (HTTP 403)",
        ],
    },
]


def get_current_fx_rates(
    master_db: Optional[DBAdapter],
    tenant_db: Optional[DBAdapter] = None,
) -> dict[str, Any]:
    rates_map: dict[str, dict[str, Any]] = {}
    for (cur, reg), val in DEFAULT_FX_FALLBACKS.items():
        rates_map[f"{cur}:{reg}"] = {
            "base_currency": "USD",
            "quote_currency": cur,
            "fx_regime": reg,
            "rate_to_usd": float(val),
            "source": "default_fallback",
            "effective_at": _now_iso(),
            "is_tenant_override": False,
        }

    if master_db is not None:
        try:
            platform_data = list_platform_fx_rates(master_db, active_only=True)
            for item in platform_data["current"]:
                key = f"{item['quote_currency']}:{item['fx_regime']}"
                rates_map[key] = {
                    "id": item["id"],
                    "base_currency": "USD",
                    "quote_currency": item["quote_currency"],
                    "fx_regime": item["fx_regime"],
                    "rate_to_usd": item["rate_to_usd"],
                    "source": item["source"],
                    "effective_at": item["effective_at"],
                    "is_tenant_override": False,
                }
        except Exception:
            pass

    tenant_settings = get_tenant_erp_settings(tenant_db) if tenant_db is not None else None
    if tenant_settings:
        for key, ovr_rate in (tenant_settings.get("fx_overrides") or {}).items():
            if ":" in key:
                cur, reg = key.split(":", 1)
                rates_map[key] = {
                    "base_currency": "USD",
                    "quote_currency": cur,
                    "fx_regime": reg,
                    "rate_to_usd": _round_rate(ovr_rate),
                    "source": "tenant_override",
                    "effective_at": tenant_settings["updated_at"],
                    "is_tenant_override": True,
                }

    return {
        "base_currency": "USD",
        "rates": sorted(rates_map.values(), key=lambda x: (x["quote_currency"], x["fx_regime"])),
        "rate_map": {k: v["rate_to_usd"] for k, v in rates_map.items()},
        "default_currency": tenant_settings["default_currency"] if tenant_settings else "USD",
        "default_fx_regime": tenant_settings["default_fx_regime"] if tenant_settings else "SANAA",
    }


def resolve_fx_snapshot(
    master_db: Optional[DBAdapter],
    tenant_db: Optional[DBAdapter],
    *,
    currency: Optional[str],
    fx_regime: Optional[str] = None,
    amount_original: Optional[float] = None,
    amount_usd: Optional[float] = None,
    explicit_fx_rate: Optional[float] = None,
) -> dict[str, Any]:
    """
    Computes an immutable FX snapshot at posting time.
    `rate_to_usd` represents units of `currency` per 1 USD (e.g., 535.0 YER/USD for SANAA, 2050.0 for ADEN).
    """
    cur = normalize_currency(currency)
    reg = normalize_fx_regime(fx_regime, cur)
    if cur == "USD":
        rate = Decimal("1.0000")
    elif explicit_fx_rate is not None and float(explicit_fx_rate) > 0:
        rate = Decimal(str(explicit_fx_rate))
    else:
        current = get_current_fx_rates(master_db, tenant_db)
        key = f"{cur}:{reg}"
        fallback_key = f"{cur}:STANDARD"
        raw_rate = (
            current["rate_map"].get(key)
            or current["rate_map"].get(fallback_key)
            or float(DEFAULT_FX_FALLBACKS.get((cur, reg), Decimal("1.0000")))
        )
        rate = Decimal(str(raw_rate))

    if rate <= 0:
        raise ServiceError(400, f"Resolved FX rate for {cur}/{reg} must be > 0.")

    if amount_original is not None:
        orig_dec = Decimal(str(amount_original))
        usd_dec = orig_dec / rate
    elif amount_usd is not None:
        usd_dec = Decimal(str(amount_usd))
        orig_dec = usd_dec * rate
    else:
        orig_dec = Decimal("0")
        usd_dec = Decimal("0")

    return {
        "currency": cur,
        "fx_regime": reg,
        "fx_rate_to_usd": _round_rate(rate),
        "amount_original": _round_money(orig_dec),
        "amount_usd_equivalent": _round_money(usd_dec),
    }


# ---------------------------------------------------------------------------
# 3. Local Yemeni Wallets Validation, Duplicate Ref Guard & Receipts
# ---------------------------------------------------------------------------


def validate_payment_method_and_metadata(payload: Mapping[str, Any]) -> dict[str, Any]:
    """
    Validates both new Yemeni local wallet codes and legacy payment method codes.
    Returns normalized structured metadata dict.
    """
    raw_method = str(payload.get("payment_method") or "").strip()
    if not raw_method:
        raise ServiceError(400, "payment_method is required.")

    # Match exact canonical code or case-insensitive lookup
    if raw_method in PAYMENT_METHOD_MAP:
        method = raw_method
    else:
        matched = PAYMENT_METHOD_LOWER_LOOKUP.get(raw_method.lower())
        if not matched:
            raise ServiceError(
                400,
                f"Unsupported payment_method '{raw_method}'. Allowed: {sorted(PAYMENT_METHOD_MAP.keys())}.",
            )
        method = matched

    method_meta = PAYMENT_METHOD_MAP[method]
    method_other = str(payload.get("payment_method_other") or "").strip() or None
    if method == "other" and not method_other:
        raise ServiceError(400, "payment_method_other is required when payment_method is 'other'.")

    wallet_provider = str(
        payload.get("wallet_provider") or method_meta.get("wallet_provider_default") or ""
    ).strip() or None
    sender_name = str(payload.get("sender_name") or "").strip() or None
    sender_phone_or_wallet_id = str(payload.get("sender_phone_or_wallet_id") or "").strip() or None
    transfer_ref = str(
        payload.get("transfer_ref") or payload.get("reference_no") or payload.get("payment_ref") or ""
    ).strip() or None
    exchange_office = str(payload.get("exchange_office") or "").strip() or None
    receipt_attachment_ref = str(payload.get("receipt_attachment_ref") or "").strip() or None

    if method in WALLET_REQUIRED_METHODS:
        missing = []
        if not sender_name:
            missing.append("sender_name")
        if not sender_phone_or_wallet_id:
            missing.append("sender_phone_or_wallet_id")
        if not transfer_ref:
            missing.append("transfer_ref")
        if missing:
            raise ServiceError(
                400,
                f"Local wallet payment '{method}' requires: {', '.join(missing)}.",
            )

    if method in EXCHANGE_REQUIRED_METHODS:
        missing = []
        if not exchange_office:
            missing.append("exchange_office")
        if not transfer_ref:
            missing.append("transfer_ref")
        if missing:
            raise ServiceError(
                400,
                f"Exchange house payment '{method}' requires: {', '.join(missing)}.",
            )

    if receipt_attachment_ref:
        if not (
            receipt_attachment_ref.startswith("/api/payments/receipts/")
            or receipt_attachment_ref.startswith("/")
            or receipt_attachment_ref.startswith("https://")
            or receipt_attachment_ref.startswith("http://")
        ) or ".." in receipt_attachment_ref:
            raise ServiceError(400, "Invalid receipt_attachment_ref path.")

    return {
        "payment_method": method,
        "payment_method_other": method_other,
        "wallet_provider": wallet_provider,
        "sender_name": sender_name,
        "sender_phone_or_wallet_id": sender_phone_or_wallet_id,
        "transfer_ref": transfer_ref,
        "exchange_office": exchange_office,
        "receipt_attachment_ref": receipt_attachment_ref,
        "receipt_mime": str(payload.get("receipt_mime") or "").strip() or None,
        "receipt_size_bytes": int(payload["receipt_size_bytes"])
        if payload.get("receipt_size_bytes") is not None
        else None,
    }


def check_duplicate_payment_reference(
    db: DBAdapter,
    *,
    table: str,
    transfer_ref: Optional[str],
    confirm_duplicate_ref: bool = False,
    tenant_id: Optional[str] = None,
) -> Optional[str]:
    """
    Guards against accidental double-submission of the same wallet/bank transfer reference.
    Raises HTTP 409 Conflict unless confirm_duplicate_ref=True; returns warning string if confirmed.
    Always scopes `platform_payments` checks by `tenant_id` to prevent cross-tenant leakage.
    """
    clean_ref = (transfer_ref or "").strip()
    if not clean_ref:
        return None
    if table == "platform_payments":
        if tenant_id:
            hit = db.fetch_one(
                """
                SELECT id, status, created_at
                FROM platform_payments
                WHERE tenant_id = :tenant_id
                  AND status <> 'rejected'
                  AND (lower(COALESCE(transfer_ref, '')) = :ref OR lower(COALESCE(payment_ref, '')) = :ref)
                LIMIT 1
                """,
                {"tenant_id": str(tenant_id), "ref": clean_ref.lower()},
            )
        else:
            hit = db.fetch_one(
                """
                SELECT id, status, created_at
                FROM platform_payments
                WHERE status <> 'rejected'
                  AND (lower(COALESCE(transfer_ref, '')) = :ref OR lower(COALESCE(payment_ref, '')) = :ref)
                LIMIT 1
                """,
                {"ref": clean_ref.lower()},
            )
    else:
        hit = db.fetch_one(
            """
            SELECT id, status, paid_at AS created_at
            FROM invoice_payments
            WHERE status <> 'rejected'
              AND (lower(COALESCE(transfer_ref, '')) = :ref OR lower(COALESCE(reference_no, '')) = :ref)
            LIMIT 1
            """,
            {"ref": clean_ref.lower()},
        )
    if not hit:
        return None
    msg = (
        f"Duplicate transfer reference '{clean_ref}' already exists on payment {hit['id']} "
        f"(status: {hit['status']})."
    )
    if not confirm_duplicate_ref:
        raise ServiceError(
            409,
            f"{msg} Verify the transfer voucher or pass confirm_duplicate_ref=true to override.",
        )
    return msg


def save_receipt_attachment(
    *,
    tenant_slug: str,
    filename: str,
    content_type: str,
    content: bytes,
) -> dict[str, Any]:
    """
    Validates MIME allowlist, magic header bytes, and max size (5 MB) before storing receipt.
    """
    clean_mime = (content_type or "").split(";")[0].strip().lower()
    if clean_mime not in ALLOWED_RECEIPT_MIMES:
        raise ServiceError(
            400,
            f"Unsupported receipt file type '{clean_mime}'. Allowed: PDF, PNG, JPEG, WEBP.",
        )
    if not content:
        raise ServiceError(400, "Uploaded receipt file is empty.")
    if len(content) > MAX_RECEIPT_BYTES:
        raise ServiceError(
            413,
            f"Receipt file exceeds maximum allowed size of {MAX_RECEIPT_BYTES // (1024 * 1024)} MB.",
        )
    ext, magic_prefixes = ALLOWED_RECEIPT_MIMES[clean_mime]
    if not any(content.startswith(prefix) for prefix in magic_prefixes):
        raise ServiceError(400, "Receipt file signature does not match declared MIME type.")
    if clean_mime == "image/webp" and content[8:12] != b"WEBP":
        raise ServiceError(400, "Invalid WEBP file signature.")

    safe_slug = re.sub(r"[^a-z0-9_-]", "", (tenant_slug or "platform").lower()) or "platform"
    target_dir = RECEIPT_UPLOAD_DIR / safe_slug
    target_dir.mkdir(parents=True, exist_ok=True)
    token = f"rcp_{datetime.now(timezone.utc).strftime('%Y%m%d')}_{secrets.token_hex(8)}{ext}"
    out_path = target_dir / token
    out_path.write_bytes(content)

    return {
        "receipt_attachment_ref": f"/api/payments/receipts/{safe_slug}/{token}",
        "receipt_mime": clean_mime,
        "receipt_size_bytes": len(content),
        "original_filename": Path(filename or token).name[:120],
    }


def render_payment_receipt_html(
    *,
    org_name: str,
    brand_primary: str,
    receipt_title: str,
    receipt_ref: str,
    payment: Mapping[str, Any],
    counterparty: str,
) -> str:
    """
    Generates a clean, self-contained, print-ready branded HTML receipt (safe for Save as PDF).
    All dynamic fields are strictly HTML-escaped; amounts render with tabular-nums and dir="ltr".
    """
    esc = lambda v: html.escape(str(v if v is not None else "—"))
    color = brand_primary if re.fullmatch(r"#[0-9A-Fa-f]{6}", str(brand_primary or "")) else "#1B54B2"
    cur = str(payment.get("currency") or "USD").upper()
    fx_regime = str(payment.get("fx_regime") or "STANDARD").upper()
    fx_rate = float(payment.get("fx_rate_to_usd") or 1.0)
    amount_orig = float(payment.get("amount_original") or payment.get("amount_usd") or 0.0)
    amount_usd = float(payment.get("amount_usd_equivalent") or payment.get("amount_usd") or 0.0)
    status = str(payment.get("status") or "pending").upper()
    method_code = str(payment.get("payment_method") or "")
    method_info = PAYMENT_METHOD_MAP.get(method_code)
    method_label = (
        str(payment.get("payment_method_other"))
        if method_code == "other" and payment.get("payment_method_other")
        else (method_info["label"] if method_info else method_code)
    )
    transfer_ref = payment.get("transfer_ref") or payment.get("reference_no") or payment.get("payment_ref") or "—"

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{esc(receipt_title)} — {esc(receipt_ref)}</title>
<style>
  body {{ font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:#f8fafc; color:#0f172a; margin:0; padding:24px; }}
  .sheet {{ max-width:760px; margin:0 auto; background:#fff; border:1px solid #cbd5e1; border-radius:10px; overflow:hidden; box-shadow:0 8px 30px rgba(15,23,42,.08); }}
  .hdr {{ background:{color}; color:#fff; padding:24px 28px; display:flex; justify-content:space-between; align-items:flex-start; gap:16px; }}
  .hdr h1 {{ margin:0; font-size:20px; }}
  .hdr p {{ margin:4px 0 0; opacity:.9; font-size:13px; }}
  .badge {{ display:inline-block; padding:4px 10px; border-radius:999px; font-size:11px; font-weight:700; letter-spacing:.05em; background:rgba(255,255,255,.2); }}
  .body {{ padding:28px; }}
  .grid {{ display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:22px; font-size:13px; }}
  .card {{ background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:14px; }}
  .lbl {{ color:#64748b; font-size:11px; text-transform:uppercase; letter-spacing:.04em; margin-bottom:4px; }}
  .val {{ font-weight:600; color:#0f172a; }}
  .num {{ font-variant-numeric: tabular-nums; direction:ltr; unicode-bidi:embed; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }}
  .amount-box {{ border:2px solid {color}; border-radius:8px; padding:18px; display:flex; justify-content:space-between; align-items:center; margin:18px 0; }}
  .amount-main {{ font-size:24px; font-weight:700; color:{color}; }}
  .ftr {{ border-top:1px solid #e2e8f0; padding:16px 28px; font-size:11px; color:#64748b; display:flex; justify-content:space-between; }}
  @media print {{ body {{ background:#fff; padding:0; }} .sheet {{ box-shadow:none; border:none; }} .no-print {{ display:none; }} }}
</style>
</head>
<body>
  <div class="sheet">
    <div class="hdr">
      <div>
        <h1>{esc(org_name)}</h1>
        <p>{esc(receipt_title)}</p>
      </div>
      <div style="text-align:right">
        <div class="badge">{esc(status)}</div>
        <div class="num" style="margin-top:8px;font-size:13px;font-weight:700">{esc(receipt_ref)}</div>
      </div>
    </div>
    <div class="body">
      <div class="amount-box">
        <div>
          <div class="lbl">Posted Amount ({esc(cur)})</div>
          <div class="amount-main num">{amount_orig:,.2f} {esc(cur)}</div>
        </div>
        <div style="text-align:right">
          <div class="lbl">USD Reporting Equivalent (Snapshot)</div>
          <div class="val num" style="font-size:18px">${amount_usd:,.2f} USD</div>
          <div class="num" style="font-size:11px;color:#475569">FX Snapshot: 1 USD = {fx_rate:,.4f} {esc(cur)} ({esc(fx_regime)})</div>
        </div>
      </div>

      <div class="grid">
        <div class="card"><div class="lbl">Counterparty / Payer</div><div class="val">{esc(counterparty)}</div></div>
        <div class="card"><div class="lbl">Payment Method</div><div class="val">{esc(method_label)}</div></div>
        <div class="card"><div class="lbl">Transfer / Voucher Reference</div><div class="val num">{esc(transfer_ref)}</div></div>
        <div class="card"><div class="lbl">Wallet Provider / Exchange Office</div><div class="val">{esc(payment.get("wallet_provider") or payment.get("exchange_office") or "—")}</div></div>
        <div class="card"><div class="lbl">Sender Name</div><div class="val">{esc(payment.get("sender_name") or "—")}</div></div>
        <div class="card"><div class="lbl">Sender Phone / Wallet ID</div><div class="val num">{esc(payment.get("sender_phone_or_wallet_id") or "—")}</div></div>
        <div class="card"><div class="lbl">Posted At (UTC)</div><div class="val num">{esc(payment.get("created_at") or payment.get("paid_at") or _now_iso())}</div></div>
        <div class="card"><div class="lbl">Verified At (UTC)</div><div class="val num">{esc(payment.get("verified_at") or "—")}</div></div>
      </div>

      <div class="card" style="font-size:12px">
        <div class="lbl">Notes / Audit Remarks</div>
        <div>{esc(payment.get("notes") or "No additional remarks.")}</div>
      </div>

      <div class="no-print" style="margin-top:20px;text-align:right">
        <button onclick="window.print()" style="background:{color};color:#fff;border:none;border-radius:6px;padding:10px 18px;font-size:13px;font-weight:600;cursor:pointer">Print / Save PDF</button>
      </div>
    </div>
    <div class="ftr">
      <span>Generated by WTS Multi-Tenant ERP · Immutable FX Snapshot</span>
      <span class="num">Payment ID: {esc(payment.get("id"))}</span>
    </div>
  </div>
</body>
</html>"""


# ---------------------------------------------------------------------------
# 4. Accounting Period Lock Guardrails
# ---------------------------------------------------------------------------


def validate_period_str(period_yyyy_mm: str) -> str:
    clean = str(period_yyyy_mm or "").strip()
    if not PERIOD_RE.match(clean):
        raise ServiceError(400, "Accounting period must be formatted as YYYY-MM (e.g. 2026-05).")
    return clean


def assert_period_open(tenant_db: DBAdapter, period_yyyy_mm: Optional[str]) -> None:
    """
    Blocks edits, deletes, amendments, or postings inside a closed accounting period
    unless reopened by an authorized Platform Super Admin.
    Fail-closed on database errors (only permits missing table on minimal legacy SQLite fixtures).
    """
    if not period_yyyy_mm:
        return
    clean = str(period_yyyy_mm).strip()[:7]
    if not PERIOD_RE.match(clean):
        return
    try:
        row = tenant_db.fetch_one(
            "SELECT period_yyyy_mm, status, closed_by, closed_at FROM accounting_period_locks WHERE period_yyyy_mm = :p",
            {"p": clean},
        )
    except Exception as exc:
        msg = str(exc).lower()
        if not tenant_db.is_sqlalchemy and "no such table" in msg:
            return
        try:
            tenant_db.rollback()
        except Exception:
            pass
        raise ServiceError(
            503,
            f"Unable to verify accounting period lock state for {clean}; operation blocked (fail-closed).",
        ) from exc
    if row and str(row.get("status") or "").lower() == "closed":
        raise ServiceError(
            409,
            f"Accounting period {clean} is CLOSED (locked by {row.get('closed_by') or 'admin'}). "
            "Edits and deletes are blocked until a Platform Super Admin reopens this period with an audit reason.",
        )


def list_accounting_periods(tenant_db: DBAdapter) -> list[dict[str, Any]]:
    rows = tenant_db.fetch_all(
        """
        SELECT period_yyyy_mm, status, closed_by, closed_at, close_reason,
               reopened_by, reopened_at, reopen_reason, updated_at
        FROM accounting_period_locks
        ORDER BY period_yyyy_mm DESC
        """
    )
    return [
        {
            "period_yyyy_mm": str(r["period_yyyy_mm"]),
            "status": str(r["status"]),
            "closed_by": r.get("closed_by"),
            "closed_at": str(r["closed_at"]) if r.get("closed_at") else None,
            "close_reason": r.get("close_reason"),
            "reopened_by": r.get("reopened_by"),
            "reopened_at": str(r["reopened_at"]) if r.get("reopened_at") else None,
            "reopen_reason": r.get("reopen_reason"),
            "updated_at": str(r["updated_at"]) if r.get("updated_at") else None,
        }
        for r in rows
    ]


def close_accounting_period(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    period_yyyy_mm: str,
    reason: Optional[str] = None,
) -> dict[str, Any]:
    period = validate_period_str(period_yyyy_mm)
    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    clean_reason = (reason or "Monthly accounting period close").strip()

    existing = tenant_db.fetch_one(
        "SELECT period_yyyy_mm, status FROM accounting_period_locks WHERE period_yyyy_mm = :p",
        {"p": period},
    )
    if existing and str(existing["status"]) == "closed":
        raise ServiceError(409, f"Accounting period {period} is already closed.")

    if existing:
        tenant_db.execute(
            """
            UPDATE accounting_period_locks
            SET status = 'closed', closed_by = :by, closed_at = :now, close_reason = :reason, updated_at = :now
            WHERE period_yyyy_mm = :p
            """,
            {"by": actor_email, "now": now_iso, "reason": clean_reason, "p": period},
        )
    else:
        tenant_db.execute(
            """
            INSERT INTO accounting_period_locks (
                period_yyyy_mm, status, closed_by, closed_at, close_reason, updated_at
            ) VALUES (:p, 'closed', :by, :now, :reason, :now)
            """,
            {"p": period, "by": actor_email, "now": now_iso, "reason": clean_reason},
        )

    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="accounting_period.closed",
        resource_type="accounting_period",
        resource_id=period,
        reason=clean_reason,
    )
    tenant_db.commit()
    return tenant_db.fetch_one(
        "SELECT * FROM accounting_period_locks WHERE period_yyyy_mm = :p", {"p": period}
    ) or {}


def reopen_accounting_period(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    period_yyyy_mm: str,
    reason: str,
) -> dict[str, Any]:
    from auth import normalize_role

    actor_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    platform_role = str(actor.get("platform_role") or "").strip().lower()
    if actor_role != "super_admin" or (platform_role and platform_role not in ("owner", "billing_ops")):
        raise ServiceError(
            403,
            "Forbidden: Only an authorized Platform Super Admin (owner or billing_ops) can reopen a closed accounting period.",
        )
    period = validate_period_str(period_yyyy_mm)
    clean_reason = str(reason or "").strip()
    if len(clean_reason) < 5:
        raise ServiceError(400, "A detailed reopen reason (>= 5 characters) is required.")

    existing = tenant_db.fetch_one(
        "SELECT * FROM accounting_period_locks WHERE period_yyyy_mm = :p",
        {"p": period},
    )
    if not existing or str(existing["status"]) != "closed":
        raise ServiceError(409, f"Accounting period {period} is not currently closed.")

    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "super_admin")
    tenant_db.execute(
        """
        UPDATE accounting_period_locks
        SET status = 'open', reopened_by = :by, reopened_at = :now, reopen_reason = :reason, updated_at = :now
        WHERE period_yyyy_mm = :p
        """,
        {"by": actor_email, "now": now_iso, "reason": clean_reason, "p": period},
    )
    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor={**dict(actor), "role": actor_role, "email": actor_email},
        action="accounting_period.reopened_by_super_admin",
        resource_type="accounting_period",
        resource_id=period,
        reason=clean_reason,
    )
    tenant_db.commit()
    return tenant_db.fetch_one(
        "SELECT * FROM accounting_period_locks WHERE period_yyyy_mm = :p", {"p": period}
    ) or {}


def _write_tenant_audit(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    action: str,
    resource_type: str,
    resource_id: str,
    reason: Optional[str] = None,
    metadata: Optional[Mapping[str, Any]] = None,
) -> None:
    try:
        actor_uid = str(actor.get("sub") or "") or None
        # Only attach actor_user_id if it actually exists in tenant users (super_admin IDs live in master DB)
        if actor_uid:
            u_exists = tenant_db.fetch_one("SELECT id FROM users WHERE id = :id", {"id": actor_uid})
            if not u_exists:
                actor_uid = None
        meta = dict(metadata or {})
        req_id = get_current_request_id()
        if req_id:
            meta["request_id"] = req_id
        if actor.get("email"):
            meta["actor_email"] = str(actor["email"])
        tenant_db.execute(
            """
            INSERT INTO access_audit_logs (
                id, tenant_id, actor_user_id, actor_role, action,
                resource_type, resource_id, outcome, reason, metadata_json, created_at
            ) VALUES (
                :id, :tid, :uid, :role, :action,
                :rtype, :rid, 'allowed', :reason, :meta, :now
            )
            """,
            {
                "id": str(uuid.uuid4()),
                "tid": str(tenant_id),
                "uid": actor_uid,
                "role": str(actor.get("role") or "vendor_admin")[:32],
                "action": action[:120],
                "rtype": resource_type[:64],
                "rid": str(resource_id)[:120],
                "reason": reason,
                "meta": json.dumps(meta, default=str),
                "now": _now_iso(),
            },
        )
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 5. Unified Item / Name / Qty Data Control Engine
# ---------------------------------------------------------------------------


def _serialize_item(row: Mapping[str, Any]) -> dict[str, Any]:
    qty = _round_qty(float(row.get("qty") or 0))
    unit_price = _round_rate(float(row.get("unit_price") or 0))
    line_total_original = _round_money(Decimal(str(qty)) * Decimal(str(unit_price)))
    return {
        "id": str(row["id"]),
        "item_type": str(row["item_type"]),
        "code": str(row["code"]),
        "name": str(row["name"]),
        "name_ar": row.get("name_ar"),
        "description": row.get("description"),
        "unit": str(row.get("unit") or "m3"),
        "qty": qty,
        "unit_price": unit_price,
        "line_total_original": line_total_original,
        "currency": str(row.get("currency") or "USD"),
        "fx_regime": str(row.get("fx_regime") or "STANDARD"),
        "fx_rate_to_usd": _round_rate(float(row.get("fx_rate_to_usd") or 1.0)),
        "amount_usd_equivalent": _round_money(float(row.get("amount_usd_equivalent") or 0)),
        "status": str(row.get("status") or "active"),
        "accounting_period": row.get("accounting_period"),
        "source_table": row.get("source_table"),
        "source_record_id": row.get("source_record_id"),
        "metadata": _parse_json(row.get("metadata_json"), {}),
        "version": int(row.get("version") or 1),
        "deleted_at": str(row["deleted_at"]) if row.get("deleted_at") else None,
        "deleted_by": row.get("deleted_by"),
        "delete_reason": row.get("delete_reason"),
        "created_by": row.get("created_by"),
        "updated_by": row.get("updated_by"),
        "created_at": str(row.get("created_at") or ""),
        "updated_at": str(row.get("updated_at") or ""),
    }


def _serialize_amendment(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "entity_type": str(row["entity_type"]),
        "entity_id": str(row["entity_id"]),
        "version_before": int(row["version_before"]),
        "version_after": int(row["version_after"]),
        "reason": str(row["reason"]),
        "before": _parse_json(row.get("before_json"), {}),
        "after": _parse_json(row.get("after_json"), {}),
        "diff": _parse_json(row.get("diff_json"), {}),
        "currency": str(row.get("currency") or "USD"),
        "fx_regime": str(row.get("fx_regime") or "STANDARD"),
        "fx_rate_to_usd": _round_rate(float(row.get("fx_rate_to_usd") or 1.0)),
        "delta_usd_equivalent": _round_money(float(row.get("delta_usd_equivalent") or 0)),
        "requires_dual_approval": bool(row.get("requires_dual_approval", False)),
        "approval_status": str(row.get("approval_status") or "applied"),
        "supervisor_override_reason": row.get("supervisor_override_reason"),
        "approved_by": row.get("approved_by"),
        "approved_at": str(row["approved_at"]) if row.get("approved_at") else None,
        "actor_id": row.get("actor_id"),
        "actor_email": str(row.get("actor_email") or ""),
        "actor_role": str(row.get("actor_role") or ""),
        "request_id": row.get("request_id"),
        "created_at": str(row.get("created_at") or ""),
    }


def list_operational_items(
    tenant_db: DBAdapter,
    *,
    q: Optional[str] = None,
    item_type: Optional[str] = None,
    status: Optional[str] = None,
    include_deleted: bool = False,
    page: int = 1,
    page_size: int = 100,
) -> dict[str, Any]:
    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if not include_deleted:
        clauses.append("deleted_at IS NULL")
    if item_type and item_type != "all":
        clauses.append("item_type = :itype")
        params["itype"] = item_type
    if status and status != "all":
        clauses.append("status = :status")
        params["status"] = status
    where_sql = " AND ".join(clauses)
    rows = tenant_db.fetch_all(
        f"""
        SELECT * FROM operational_items
        WHERE {where_sql}
        ORDER BY updated_at DESC, code ASC
        """,
        params,
    )
    items = [_serialize_item(r) for r in rows]
    clean_q = (q or "").strip().lower()
    if clean_q:
        items = [
            it
            for it in items
            if clean_q in it["code"].lower()
            or clean_q in it["name"].lower()
            or clean_q in str(it.get("name_ar") or "").lower()
            or clean_q in str(it.get("description") or "").lower()
        ]
    total = len(items)
    safe_size = max(1, min(int(page_size), 500))
    safe_page = max(1, int(page))
    start = (safe_page - 1) * safe_size
    pending_amendments = tenant_db.fetch_all(
        "SELECT * FROM amendments WHERE approval_status = 'pending_second_approval' ORDER BY created_at DESC"
    )
    return {
        "items": items[start : start + safe_size],
        "total": total,
        "page": safe_page,
        "page_size": safe_size,
        "pending_amendments": [_serialize_amendment(a) for a in pending_amendments],
    }


def create_operational_item(
    tenant_db: DBAdapter,
    master_db: Optional[DBAdapter],
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    item_type = str(payload.get("item_type") or "").strip().lower()
    if item_type not in VALID_ITEM_TYPES:
        raise ServiceError(400, f"Invalid item_type '{item_type}'. Allowed: {sorted(VALID_ITEM_TYPES)}.")
    code = str(payload.get("code") or "").strip().upper()
    name = str(payload.get("name") or "").strip()
    if not code or not name:
        raise ServiceError(400, "code and name are required.")

    status = str(payload.get("status") or "active").strip().lower()
    if status not in VALID_ITEM_STATUSES:
        raise ServiceError(400, f"Invalid status '{status}'. Allowed: {sorted(VALID_ITEM_STATUSES)}.")

    qty = float(payload.get("qty", 0))
    unit_price = float(payload.get("unit_price", 0))
    if qty < 0 or unit_price < 0:
        raise ServiceError(400, "qty and unit_price must be >= 0.")

    accounting_period = str(payload.get("accounting_period") or datetime.now(timezone.utc).strftime("%Y-%m")).strip()
    if accounting_period:
        validate_period_str(accounting_period)
        assert_period_open(tenant_db, accounting_period)

    line_total_orig = float(Decimal(str(qty)) * Decimal(str(unit_price)))
    fx = resolve_fx_snapshot(
        master_db,
        tenant_db,
        currency=payload.get("currency"),
        fx_regime=payload.get("fx_regime"),
        amount_original=line_total_orig,
    )

    item_id = str(uuid.uuid4())
    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    meta = payload.get("metadata")
    meta_str = json.dumps(meta if isinstance(meta, Mapping) else {}, default=str)

    tenant_db.execute(
        """
        INSERT INTO operational_items (
            id, item_type, code, name, name_ar, description, unit,
            qty, unit_price, currency, fx_regime, fx_rate_to_usd, amount_usd_equivalent,
            status, accounting_period, source_table, source_record_id, metadata_json,
            version, created_by, updated_by, created_at, updated_at
        ) VALUES (
            :id, :itype, :code, :name, :name_ar, :desc, :unit,
            :qty, :price, :cur, :reg, :rate, :usd_eq,
            :status, :period, :src_tbl, :src_id, :meta,
            1, :actor, :actor, :now, :now
        )
        """,
        {
            "id": item_id,
            "itype": item_type,
            "code": code,
            "name": name,
            "name_ar": str(payload.get("name_ar") or "").strip() or None,
            "desc": str(payload.get("description") or "").strip() or None,
            "unit": str(payload.get("unit") or "m3").strip()[:32] or "m3",
            "qty": _round_qty(qty),
            "price": _round_rate(unit_price),
            "cur": fx["currency"],
            "reg": fx["fx_regime"],
            "rate": fx["fx_rate_to_usd"],
            "usd_eq": fx["amount_usd_equivalent"],
            "status": status,
            "period": accounting_period,
            "src_tbl": payload.get("source_table"),
            "src_id": str(payload["source_record_id"]) if payload.get("source_record_id") is not None else None,
            "meta": meta_str,
            "actor": actor_email,
            "now": now_iso,
        },
    )
    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="operational_item.created",
        resource_type="operational_item",
        resource_id=item_id,
        metadata={"code": code, "item_type": item_type, "currency": fx["currency"], "amount_usd_equivalent": fx["amount_usd_equivalent"]},
    )
    tenant_db.commit()
    row = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    return _serialize_item(row or {})


def patch_operational_item(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    item_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Direct metadata/typo edit with optimistic concurrency (`version` -> 409 Conflict).
    Strictly blocks financial/quantity/currency changes or edits on settled/invoiced items
    and requires formal `/amend` instead.
    """
    existing = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    if not existing:
        raise ServiceError(404, f"Operational item '{item_id}' not found.")
    if existing.get("deleted_at") is not None:
        raise ServiceError(409, "Cannot edit a soft-deleted item. Restore it first.")

    expected_version = payload.get("version")
    if expected_version is None:
        raise ServiceError(400, "Optimistic concurrency 'version' is required.")
    current_version = int(existing["version"])
    if int(expected_version) != current_version:
        raise ServiceError(
            409,
            f"Optimistic concurrency conflict: expected version {expected_version}, current version is {current_version}. Refresh and retry.",
        )

    assert_period_open(tenant_db, existing.get("accounting_period"))

    # Enforce Amend vs Edit boundary
    cur_status = str(existing["status"]).lower()
    if cur_status in ("settled", "invoiced"):
        raise ServiceError(
            409,
            f"Item is '{cur_status}'. Direct edits are blocked; submit a formal amendment via POST /api/data-control/items/{item_id}/amend with a reason.",
        )

    for restricted_field in ("qty", "unit_price", "currency", "fx_regime"):
        if restricted_field in payload and payload[restricted_field] is not None:
            new_val = payload[restricted_field]
            old_val = existing.get(restricted_field)
            if restricted_field in ("qty", "unit_price"):
                if abs(float(new_val) - float(old_val or 0)) > 1e-6:
                    raise ServiceError(
                        409,
                        f"Changes to '{restricted_field}' require a formal audited amendment via POST /api/data-control/items/{item_id}/amend.",
                    )
            elif str(new_val).strip().upper() != str(old_val or "").strip().upper():
                raise ServiceError(
                    409,
                    f"Changes to '{restricted_field}' require a formal audited amendment via POST /api/data-control/items/{item_id}/amend.",
                )

    new_name = str(payload.get("name", existing["name"])).strip()
    if not new_name:
        raise ServiceError(400, "name cannot be empty.")
    new_name_ar = payload["name_ar"].strip() if isinstance(payload.get("name_ar"), str) else existing.get("name_ar")
    new_desc = payload["description"].strip() if isinstance(payload.get("description"), str) else existing.get("description")
    new_unit = str(payload.get("unit", existing["unit"])).strip() or str(existing["unit"])
    new_status = str(payload.get("status", existing["status"])).strip().lower()
    if new_status not in VALID_ITEM_STATUSES:
        raise ServiceError(400, f"Invalid status '{new_status}'.")
    new_meta = (
        json.dumps(payload["metadata"], default=str)
        if isinstance(payload.get("metadata"), Mapping)
        else (
            existing["metadata_json"]
            if isinstance(existing.get("metadata_json"), str)
            else json.dumps(existing.get("metadata_json") or {})
        )
    )

    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    res = tenant_db.execute(
        """
        UPDATE operational_items
        SET name = :name,
            name_ar = :name_ar,
            description = :desc,
            unit = :unit,
            status = :status,
            metadata_json = :meta,
            version = version + 1,
            updated_by = :actor,
            updated_at = :now
        WHERE id = :id AND version = :ver AND deleted_at IS NULL
        """,
        {
            "name": new_name,
            "name_ar": new_name_ar,
            "desc": new_desc,
            "unit": new_unit,
            "status": new_status,
            "meta": new_meta,
            "actor": actor_email,
            "now": now_iso,
            "id": item_id,
            "ver": current_version,
        },
    )
    if getattr(res, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Optimistic concurrency conflict: item was updated concurrently.")

    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="operational_item.edited",
        resource_type="operational_item",
        resource_id=item_id,
        metadata={"version_before": current_version, "version_after": current_version + 1},
    )
    tenant_db.commit()
    return _serialize_item(
        tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id}) or {}
    )


def amend_operational_item(
    tenant_db: DBAdapter,
    master_db: Optional[DBAdapter],
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    item_id: str,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    """
    Formal audited amendment for qty, unit_price, currency, or settled/invoiced items.
    Creates an immutable record in `amendments` with before/after JSON diff and FX snapshot.
    Enforces dual-approval / maker-checker threshold for high-value USD deltas.
    """
    existing = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    if not existing:
        raise ServiceError(404, f"Operational item '{item_id}' not found.")
    if existing.get("deleted_at") is not None:
        raise ServiceError(409, "Cannot amend a soft-deleted item. Restore it first.")

    expected_version = payload.get("version")
    if expected_version is None:
        raise ServiceError(400, "Optimistic concurrency 'version' is required.")
    current_version = int(existing["version"])
    if int(expected_version) != current_version:
        raise ServiceError(
            409,
            f"Optimistic concurrency conflict: expected version {expected_version}, current version is {current_version}.",
        )

    reason = str(payload.get("reason") or "").strip()
    if len(reason) < 3:
        raise ServiceError(400, "A clear amendment 'reason' (>= 3 characters) is required.")

    assert_period_open(tenant_db, existing.get("accounting_period"))
    if payload.get("accounting_period"):
        assert_period_open(tenant_db, str(payload["accounting_period"]))

    before_item = _serialize_item(existing)

    new_name = str(payload.get("name", before_item["name"])).strip() or before_item["name"]
    new_name_ar = payload.get("name_ar", before_item["name_ar"])
    new_desc = payload.get("description", before_item["description"])
    new_unit = str(payload.get("unit", before_item["unit"])).strip() or before_item["unit"]
    new_qty = float(payload.get("qty", before_item["qty"]))
    new_unit_price = float(payload.get("unit_price", before_item["unit_price"]))
    if new_qty < 0 or new_unit_price < 0:
        raise ServiceError(400, "qty and unit_price must be >= 0.")

    new_status = str(payload.get("status", before_item["status"])).strip().lower()
    if new_status not in VALID_ITEM_STATUSES:
        raise ServiceError(400, f"Invalid status '{new_status}'.")

    new_currency = normalize_currency(payload.get("currency", before_item["currency"]))
    new_fx_regime = normalize_fx_regime(payload.get("fx_regime", before_item["fx_regime"]), new_currency)

    line_total_orig = float(Decimal(str(new_qty)) * Decimal(str(new_unit_price)))
    fx = resolve_fx_snapshot(
        master_db,
        tenant_db,
        currency=new_currency,
        fx_regime=new_fx_regime,
        amount_original=line_total_orig,
    )

    after_snapshot = {
        "name": new_name,
        "name_ar": new_name_ar,
        "description": new_desc,
        "unit": new_unit,
        "qty": _round_qty(new_qty),
        "unit_price": _round_rate(new_unit_price),
        "currency": fx["currency"],
        "fx_regime": fx["fx_regime"],
        "fx_rate_to_usd": fx["fx_rate_to_usd"],
        "amount_usd_equivalent": fx["amount_usd_equivalent"],
        "status": new_status,
    }
    before_snapshot = {k: before_item.get(k) for k in after_snapshot.keys()}

    diff: dict[str, dict[str, Any]] = {}
    for k, after_v in after_snapshot.items():
        before_v = before_snapshot.get(k)
        if before_v != after_v:
            diff[k] = {"before": before_v, "after": after_v}

    if not diff:
        raise ServiceError(400, "No changes detected for amendment.")

    delta_usd = _round_money(
        Decimal(str(fx["amount_usd_equivalent"])) - Decimal(str(before_item["amount_usd_equivalent"]))
    )

    # Dual-approval / maker-checker threshold check
    settings = get_tenant_erp_settings(tenant_db)
    threshold_usd = float(settings.get("dual_approval_threshold_usd", 5000.0))
    requires_dual = bool(payload.get("require_dual_approval", False)) or (
        threshold_usd > 0 and abs(delta_usd) >= threshold_usd
    )
    supervisor_override_reason = str(payload.get("supervisor_override_reason") or "").strip() or None

    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    actor_role = str(actor.get("role") or "vendor_admin")
    amendment_id = str(uuid.uuid4())
    req_id = get_current_request_id() or None

    # Dual approval CANNOT be self-bypassed by the maker supplying supervisor_override_reason
    should_defer = requires_dual
    approval_status = "pending_second_approval" if should_defer else "applied"
    next_version = current_version if should_defer else current_version + 1

    if not should_defer:
        res = tenant_db.execute(
            """
            UPDATE operational_items
            SET name = :name,
                name_ar = :name_ar,
                description = :desc,
                unit = :unit,
                qty = :qty,
                unit_price = :price,
                currency = :cur,
                fx_regime = :reg,
                fx_rate_to_usd = :rate,
                amount_usd_equivalent = :usd_eq,
                status = :status,
                version = version + 1,
                updated_by = :actor,
                updated_at = :now
            WHERE id = :id AND version = :ver AND deleted_at IS NULL
            """,
            {
                "name": new_name,
                "name_ar": new_name_ar,
                "desc": new_desc,
                "unit": new_unit,
                "qty": _round_qty(new_qty),
                "price": _round_rate(new_unit_price),
                "cur": fx["currency"],
                "reg": fx["fx_regime"],
                "rate": fx["fx_rate_to_usd"],
                "usd_eq": fx["amount_usd_equivalent"],
                "status": new_status,
                "actor": actor_email,
                "now": now_iso,
                "id": item_id,
                "ver": current_version,
            },
        )
        if getattr(res, "rowcount", 1) == 0:
            tenant_db.rollback()
            raise ServiceError(409, "Optimistic concurrency conflict while applying amendment.")

    tenant_db.execute(
        """
        INSERT INTO amendments (
            id, entity_type, entity_id, version_before, version_after, reason,
            before_json, after_json, diff_json,
            currency, fx_regime, fx_rate_to_usd, delta_usd_equivalent,
            requires_dual_approval, approval_status, supervisor_override_reason,
            approved_by, approved_at, actor_id, actor_email, actor_role, request_id, created_at
        ) VALUES (
            :id, 'operational_item', :eid, :vb, :va, :reason,
            :bjson, :ajson, :djson,
            :cur, :reg, :rate, :delta,
            :req_dual, :astatus, :sup_reason,
            :app_by, :app_at, :actor_id, :actor_email, :actor_role, :req_id, :now
        )
        """,
        {
            "id": amendment_id,
            "eid": item_id,
            "vb": current_version,
            "va": next_version,
            "reason": reason,
            "bjson": json.dumps(before_snapshot, default=str),
            "ajson": json.dumps(after_snapshot, default=str),
            "djson": json.dumps(diff, default=str),
            "cur": fx["currency"],
            "reg": fx["fx_regime"],
            "rate": fx["fx_rate_to_usd"],
            "delta": delta_usd,
            "req_dual": requires_dual,
            "astatus": approval_status,
            "sup_reason": supervisor_override_reason,
            "app_by": actor_email if (not should_defer and supervisor_override_reason) else None,
            "app_at": now_iso if (not should_defer and supervisor_override_reason) else None,
            "actor_id": str(actor.get("sub") or ""),
            "actor_email": actor_email,
            "actor_role": actor_role,
            "req_id": req_id,
            "now": now_iso,
        },
    )

    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="operational_item.amended" if not should_defer else "operational_item.amendment_pending_approval",
        resource_type="operational_item",
        resource_id=item_id,
        reason=reason,
        metadata={
            "amendment_id": amendment_id,
            "delta_usd_equivalent": delta_usd,
            "requires_dual_approval": requires_dual,
            "approval_status": approval_status,
        },
    )
    tenant_db.commit()

    updated_row = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id}) or {}
    amend_row = tenant_db.fetch_one("SELECT * FROM amendments WHERE id = :id", {"id": amendment_id}) or {}
    return {
        "item": _serialize_item(updated_row),
        "amendment": _serialize_amendment(amend_row),
        "dual_approval_pending": should_defer,
    }


def decide_pending_amendment(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    amendment_id: str,
    decision: str,
    supervisor_override_reason: Optional[str] = None,
) -> dict[str, Any]:
    """
    Approves or rejects a high-value pending amendment (Maker-Checker enforcement).
    Blocks the original maker from self-approving unless an explicit supervisor_override_reason is supplied.
    """
    clean_dec = str(decision or "").strip().lower()
    if clean_dec not in ("approve", "reject"):
        raise ServiceError(400, "decision must be 'approve' or 'reject'.")

    amend = tenant_db.fetch_one("SELECT * FROM amendments WHERE id = :id", {"id": amendment_id})
    if not amend:
        raise ServiceError(404, f"Amendment '{amendment_id}' not found.")
    if str(amend["approval_status"]) != "pending_second_approval":
        raise ServiceError(409, f"Amendment is already '{amend['approval_status']}'.")

    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    sup_reason = str(supervisor_override_reason or "").strip() or None
    if clean_dec == "approve" and actor_email.lower() == str(amend["actor_email"]).lower():
        raise ServiceError(
            403,
            "Maker-checker violation: the creator of an amendment cannot self-approve it; a distinct second approver is required.",
        )

    now_iso = _now_iso()
    item_id = str(amend["entity_id"])
    item = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    if not item:
        raise ServiceError(404, f"Target operational item '{item_id}' not found.")
    assert_period_open(tenant_db, item.get("accounting_period"))

    if clean_dec == "reject":
        tenant_db.execute(
            """
            UPDATE amendments
            SET approval_status = 'rejected', approved_by = :by, approved_at = :now,
                supervisor_override_reason = COALESCE(:sup, supervisor_override_reason)
            WHERE id = :id AND approval_status = 'pending_second_approval'
            """,
            {"by": actor_email, "now": now_iso, "sup": sup_reason, "id": amendment_id},
        )
        tenant_db.commit()
        return {
            "amendment": _serialize_amendment(
                tenant_db.fetch_one("SELECT * FROM amendments WHERE id = :id", {"id": amendment_id}) or {}
            ),
            "item": _serialize_item(item),
        }

    # Apply the deferred after_json snapshot with optimistic concurrency check
    if int(item["version"]) != int(amend["version_before"]):
        raise ServiceError(
            409,
            f"Target item version drifted ({item['version']} != {amend['version_before']}). Create a fresh amendment.",
        )
    after = _parse_json(amend["after_json"], {})
    res = tenant_db.execute(
        """
        UPDATE operational_items
        SET name = :name,
            name_ar = :name_ar,
            description = :desc,
            unit = :unit,
            qty = :qty,
            unit_price = :price,
            currency = :cur,
            fx_regime = :reg,
            fx_rate_to_usd = :rate,
            amount_usd_equivalent = :usd_eq,
            status = :status,
            version = version + 1,
            updated_by = :actor,
            updated_at = :now
        WHERE id = :id AND version = :ver
        """,
        {
            "name": after["name"],
            "name_ar": after.get("name_ar"),
            "desc": after.get("description"),
            "unit": after["unit"],
            "qty": after["qty"],
            "price": after["unit_price"],
            "cur": after["currency"],
            "reg": after["fx_regime"],
            "rate": after["fx_rate_to_usd"],
            "usd_eq": after["amount_usd_equivalent"],
            "status": after["status"],
            "actor": actor_email,
            "now": now_iso,
            "id": item_id,
            "ver": int(amend["version_before"]),
        },
    )
    if getattr(res, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Optimistic concurrency conflict while approving amendment.")

    tenant_db.execute(
        """
        UPDATE amendments
        SET approval_status = 'applied',
            version_after = :va,
            approved_by = :by,
            approved_at = :now,
            supervisor_override_reason = COALESCE(:sup, supervisor_override_reason)
        WHERE id = :id AND approval_status = 'pending_second_approval'
        """,
        {
            "va": int(amend["version_before"]) + 1,
            "by": actor_email,
            "now": now_iso,
            "sup": sup_reason,
            "id": amendment_id,
        },
    )
    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="operational_item.amendment_approved",
        resource_type="operational_item",
        resource_id=item_id,
        reason=sup_reason or "Second approver confirmed high-value amendment",
        metadata={"amendment_id": amendment_id},
    )
    tenant_db.commit()
    return {
        "amendment": _serialize_amendment(
            tenant_db.fetch_one("SELECT * FROM amendments WHERE id = :id", {"id": amendment_id}) or {}
        ),
        "item": _serialize_item(
            tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id}) or {}
        ),
    }


def soft_delete_operational_item(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    item_id: str,
    version: int,
    reason: str,
) -> dict[str, Any]:
    existing = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    if not existing:
        raise ServiceError(404, f"Operational item '{item_id}' not found.")
    if existing.get("deleted_at") is not None:
        raise ServiceError(409, "Operational item is already soft-deleted.")
    if int(existing["version"]) != int(version):
        raise ServiceError(
            409,
            f"Optimistic concurrency conflict: expected version {version}, current version is {existing['version']}.",
        )
    clean_reason = str(reason or "").strip()
    if len(clean_reason) < 3:
        raise ServiceError(400, "A delete_reason (>= 3 characters) is required for soft-delete.")

    assert_period_open(tenant_db, existing.get("accounting_period"))

    # Referential integrity guard: block deletion of posted/invoiced/settled records
    cur_status = str(existing["status"]).lower()
    if cur_status in ("settled", "invoiced"):
        raise ServiceError(
            409,
            f"Referential integrity protection: cannot delete a '{cur_status}' item ({existing['code']}). "
            "Use a credit adjustment or formal amendment instead.",
        )

    # Check linked posted client invoice or settled trip if source_table is set
    src_tbl = str(existing.get("source_table") or "")
    src_id = str(existing.get("source_record_id") or "")
    if src_tbl == "client_invoices" and src_id:
        inv = tenant_db.fetch_one("SELECT status FROM client_invoices WHERE id = :id", {"id": src_id})
        if inv and str(inv["status"]) in ("issued", "partially_paid", "paid"):
            raise ServiceError(
                409,
                f"Referential integrity protection: linked invoice is '{inv['status']}' and cannot be deleted.",
            )
    if src_tbl == "dispatch_trips" and src_id:
        trip = tenant_db.fetch_one(
            "SELECT client_invoice_green_light, subcontractor_payout_status FROM dispatch_trips WHERE id = :id",
            {"id": src_id},
        )
        if trip and (
            str(trip.get("client_invoice_green_light")) in ("invoiced", "paid")
            or str(trip.get("subcontractor_payout_status")) == "paid"
        ):
            raise ServiceError(
                409,
                "Referential integrity protection: linked dispatch trip is already invoiced or settled.",
            )

    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    res = tenant_db.execute(
        """
        UPDATE operational_items
        SET deleted_at = :now,
            deleted_by = :by,
            delete_reason = :reason,
            version = version + 1,
            updated_by = :by,
            updated_at = :now
        WHERE id = :id AND version = :ver AND deleted_at IS NULL
        """,
        {
            "now": now_iso,
            "by": actor_email,
            "reason": clean_reason,
            "id": item_id,
            "ver": int(version),
        },
    )
    if getattr(res, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Optimistic concurrency conflict during soft-delete.")

    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="operational_item.soft_deleted",
        resource_type="operational_item",
        resource_id=item_id,
        reason=clean_reason,
    )
    tenant_db.commit()
    return _serialize_item(
        tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id}) or {}
    )


def restore_operational_item(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    item_id: str,
    version: int,
    reason: Optional[str] = None,
) -> dict[str, Any]:
    existing = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    if not existing:
        raise ServiceError(404, f"Operational item '{item_id}' not found.")
    if existing.get("deleted_at") is None:
        raise ServiceError(409, "Operational item is not soft-deleted.")
    if int(existing["version"]) != int(version):
        raise ServiceError(
            409,
            f"Optimistic concurrency conflict: expected version {version}, current version is {existing['version']}.",
        )
    assert_period_open(tenant_db, existing.get("accounting_period"))

    now_iso = _now_iso()
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    res = tenant_db.execute(
        """
        UPDATE operational_items
        SET deleted_at = NULL,
            deleted_by = NULL,
            delete_reason = NULL,
            version = version + 1,
            updated_by = :by,
            updated_at = :now
        WHERE id = :id AND version = :ver AND deleted_at IS NOT NULL
        """,
        {"by": actor_email, "now": now_iso, "id": item_id, "ver": int(version)},
    )
    if getattr(res, "rowcount", 1) == 0:
        tenant_db.rollback()
        raise ServiceError(409, "Optimistic concurrency conflict during restore.")

    _write_tenant_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="operational_item.restored",
        resource_type="operational_item",
        resource_id=item_id,
        reason=(reason or "Restored from soft-delete").strip(),
    )
    tenant_db.commit()
    return _serialize_item(
        tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id}) or {}
    )


def get_operational_item_history(tenant_db: DBAdapter, item_id: str) -> dict[str, Any]:
    existing = tenant_db.fetch_one("SELECT * FROM operational_items WHERE id = :id", {"id": item_id})
    if not existing:
        raise ServiceError(404, f"Operational item '{item_id}' not found.")
    amend_rows = tenant_db.fetch_all(
        """
        SELECT * FROM amendments
        WHERE entity_type = 'operational_item' AND entity_id = :id
        ORDER BY created_at DESC
        """,
        {"id": item_id},
    )
    audit_rows = tenant_db.fetch_all(
        """
        SELECT id, actor_role, action, outcome, reason, metadata_json, created_at
        FROM access_audit_logs
        WHERE resource_type = 'operational_item' AND resource_id = :id
        ORDER BY created_at DESC
        """,
        {"id": item_id},
    )
    return {
        "item": _serialize_item(existing),
        "amendments": [_serialize_amendment(r) for r in amend_rows],
        "audit_events": [
            {
                "id": str(a["id"]),
                "actor_role": str(a["actor_role"]),
                "action": str(a["action"]),
                "outcome": str(a["outcome"]),
                "reason": a.get("reason"),
                "metadata": _parse_json(a.get("metadata_json"), {}),
                "created_at": str(a["created_at"]),
            }
            for a in audit_rows
        ],
    }


def export_operational_items_csv(
    tenant_db: DBAdapter,
    *,
    item_type: Optional[str] = None,
    include_deleted: bool = False,
) -> str:
    data = list_operational_items(
        tenant_db,
        item_type=item_type,
        include_deleted=include_deleted,
        page=1,
        page_size=500,
    )
    headers = [
        "code",
        "item_type",
        "name",
        "name_ar",
        "unit",
        "qty",
        "unit_price",
        "currency",
        "fx_regime",
        "fx_rate_to_usd",
        "amount_usd_equivalent",
        "status",
        "accounting_period",
        "version",
        "deleted_at",
    ]
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(headers)
    for it in data["items"]:
        writer.writerow(
            [
                _sanitize_csv_cell(it["code"]),
                _sanitize_csv_cell(it["item_type"]),
                _sanitize_csv_cell(it["name"]),
                _sanitize_csv_cell(it.get("name_ar") or ""),
                _sanitize_csv_cell(it["unit"]),
                it["qty"],
                it["unit_price"],
                it["currency"],
                it["fx_regime"],
                it["fx_rate_to_usd"],
                it["amount_usd_equivalent"],
                it["status"],
                it.get("accounting_period") or "",
                it["version"],
                it.get("deleted_at") or "",
            ]
        )
    return buf.getvalue()


def import_operational_items(
    tenant_db: DBAdapter,
    master_db: Optional[DBAdapter],
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    rows: list[Mapping[str, Any]],
    dry_run: bool = True,
) -> dict[str, Any]:
    """
    Validated template import with dry-run preview before committing.
    """
    if not rows:
        raise ServiceError(400, "No rows provided for import.")
    if len(rows) > 500:
        raise ServiceError(400, "Maximum 500 rows per import batch.")

    preview: list[dict[str, Any]] = []
    valid_payloads: list[dict[str, Any]] = []
    error_count = 0

    for idx, raw in enumerate(rows, start=1):
        row_errors: list[str] = []
        itype = str(raw.get("item_type") or "").strip().lower()
        code = str(raw.get("code") or "").strip().upper()
        name = str(raw.get("name") or "").strip()
        if itype not in VALID_ITEM_TYPES:
            row_errors.append(f"Invalid item_type '{itype}'")
        if not code:
            row_errors.append("Missing code")
        if not name:
            row_errors.append("Missing name")

        try:
            qty = float(raw.get("qty", 0))
            if qty < 0:
                row_errors.append("qty must be >= 0")
        except Exception:
            qty = 0.0
            row_errors.append("Invalid qty")

        try:
            unit_price = float(raw.get("unit_price", 0))
            if unit_price < 0:
                row_errors.append("unit_price must be >= 0")
        except Exception:
            unit_price = 0.0
            row_errors.append("Invalid unit_price")

        try:
            cur = normalize_currency(raw.get("currency") or "USD")
            reg = normalize_fx_regime(raw.get("fx_regime"), cur)
        except ServiceError as exc:
            cur = "USD"
            reg = "STANDARD"
            row_errors.append(exc.detail)

        period = str(raw.get("accounting_period") or datetime.now(timezone.utc).strftime("%Y-%m")).strip()
        if period and not PERIOD_RE.match(period):
            row_errors.append("Invalid accounting_period (expected YYYY-MM)")

        if row_errors:
            error_count += 1
            preview.append(
                {
                    "row_index": idx,
                    "code": code,
                    "name": name,
                    "valid": False,
                    "errors": row_errors,
                }
            )
            continue

        fx = resolve_fx_snapshot(
            master_db,
            tenant_db,
            currency=cur,
            fx_regime=reg,
            amount_original=float(Decimal(str(qty)) * Decimal(str(unit_price))),
        )
        normalized = {
            "item_type": itype,
            "code": code,
            "name": name,
            "name_ar": str(raw.get("name_ar") or "").strip() or None,
            "description": str(raw.get("description") or "").strip() or None,
            "unit": str(raw.get("unit") or "m3").strip() or "m3",
            "qty": _round_qty(qty),
            "unit_price": _round_rate(unit_price),
            "currency": cur,
            "fx_regime": reg,
            "status": str(raw.get("status") or "active").strip().lower(),
            "accounting_period": period,
        }
        valid_payloads.append(normalized)
        preview.append(
            {
                "row_index": idx,
                "code": code,
                "name": name,
                "item_type": itype,
                "qty": normalized["qty"],
                "unit_price": normalized["unit_price"],
                "currency": cur,
                "fx_regime": reg,
                "amount_usd_equivalent": fx["amount_usd_equivalent"],
                "valid": True,
                "errors": [],
            }
        )

    created_items: list[dict[str, Any]] = []
    if not dry_run:
        if error_count > 0:
            raise ServiceError(
                400,
                f"Import blocked: {error_count} row(s) failed validation. Run dry_run preview and fix invalid rows.",
            )
        for p in valid_payloads:
            created_items.append(
                create_operational_item(
                    tenant_db,
                    master_db,
                    tenant_id=tenant_id,
                    actor=actor,
                    payload=p,
                )
            )

    return {
        "dry_run": dry_run,
        "total_rows": len(rows),
        "valid_rows": len(valid_payloads),
        "invalid_rows": error_count,
        "preview": preview,
        "created_count": len(created_items),
        "created_items": created_items,
    }


# ---------------------------------------------------------------------------
# 6. Waybill-to-Invoice Reconciliation Engine
# ---------------------------------------------------------------------------


def get_waybill_invoice_reconciliation(
    tenant_db: DBAdapter,
    *,
    period_start: Optional[str] = None,
    period_end: Optional[str] = None,
) -> dict[str, Any]:
    """
    Reconciles dispatched qty, delivered/signed qty, and billed qty per facility,
    flagging mismatches beyond the tenant's configured tolerance thresholds.
    """
    settings = get_tenant_erp_settings(tenant_db)
    tol_pct = float(settings["reconciliation_tolerance_pct"])
    tol_m3 = float(settings["reconciliation_tolerance_m3"])

    del_clauses = ["1=1"]
    inv_clauses = ["ci.status <> 'void'"]
    params: dict[str, Any] = {}
    if period_start:
        del_clauses.append("d.delivery_date >= :pstart")
        inv_clauses.append("ci.period_end >= :pstart")
        params["pstart"] = str(period_start)[:10]
    if period_end:
        del_clauses.append("d.delivery_date <= :pend")
        inv_clauses.append("ci.period_start <= :pend")
        params["pend"] = str(period_end)[:10]

    facilities = tenant_db.fetch_all(
        "SELECT id, name, facility_code FROM health_facilities ORDER BY id ASC"
    )
    fac_map: dict[int, dict[str, Any]] = {
        int(f["id"]): {
            "facility_id": int(f["id"]),
            "facility_code": f.get("facility_code"),
            "facility_name": str(f["name"]),
            "dispatched_m3": 0.0,
            "delivered_signed_m3": 0.0,
            "billed_client_m3": 0.0,
            "billed_subcontractor_m3": 0.0,
        }
        for f in facilities
    }

    del_rows = tenant_db.fetch_all(
        f"""
        SELECT d.facility_id,
               COALESCE(SUM(CASE WHEN d.planned_m3 > 0 THEN d.planned_m3 ELSE d.qty_liters / 1000.0 END), 0) AS dispatched_m3,
               COALESCE(SUM(CASE WHEN d.status = 'Verified' AND d.pod_signed = TRUE THEN d.qty_liters / 1000.0 ELSE 0 END), 0) AS delivered_signed_m3
        FROM daily_deliveries d
        WHERE {' AND '.join(del_clauses)}
        GROUP BY d.facility_id
        """,
        params,
    )
    for r in del_rows:
        fid = int(r["facility_id"])
        if fid in fac_map:
            fac_map[fid]["dispatched_m3"] = _round_qty(float(r["dispatched_m3"] or 0))
            fac_map[fid]["delivered_signed_m3"] = _round_qty(float(r["delivered_signed_m3"] or 0))

    # Also incorporate 5-portal dispatch_trips volumes when present
    trip_rows = tenant_db.fetch_all(
        """
        SELECT beneficiary_id AS facility_id,
               COALESCE(SUM(COALESCE(volume_loaded_l, 0)) / 1000.0, 0) AS loaded_m3,
               COALESCE(SUM(CASE WHEN beneficiary_status = 'confirmed' THEN COALESCE(volume_received_l, 0) ELSE 0 END) / 1000.0, 0) AS received_m3
        FROM dispatch_trips
        GROUP BY beneficiary_id
        """
    )
    for r in trip_rows:
        fid = int(r["facility_id"])
        if fid in fac_map and fac_map[fid]["dispatched_m3"] == 0:
            fac_map[fid]["dispatched_m3"] = _round_qty(float(r["loaded_m3"] or 0))
            fac_map[fid]["delivered_signed_m3"] = _round_qty(float(r["received_m3"] or 0))

    inv_rows = tenant_db.fetch_all(
        f"""
        SELECT cil.facility_id, COALESCE(SUM(cil.qty_m3), 0) AS billed_m3
        FROM client_invoice_lines cil
        JOIN client_invoices ci ON ci.id = cil.invoice_id
        WHERE {' AND '.join(inv_clauses)}
        GROUP BY cil.facility_id
        """,
        params,
    )
    for r in inv_rows:
        if r.get("facility_id") is None:
            continue
        fid = int(r["facility_id"])
        if fid in fac_map:
            fac_map[fid]["billed_client_m3"] = _round_qty(float(r["billed_m3"] or 0))

    sub_rows = tenant_db.fetch_all(
        """
        SELECT sil.facility_id, COALESCE(SUM(sil.qty_m3), 0) AS billed_sub_m3
        FROM subcontractor_invoice_lines sil
        JOIN subcontractor_invoices si ON si.id = sil.invoice_id
        WHERE si.status <> 'rejected'
        GROUP BY sil.facility_id
        """
    )
    for r in sub_rows:
        if r.get("facility_id") is None:
            continue
        fid = int(r["facility_id"])
        if fid in fac_map:
            fac_map[fid]["billed_subcontractor_m3"] = _round_qty(float(r["billed_sub_m3"] or 0))

    results = []
    mismatch_count = 0
    for row in fac_map.values():
        disp = row["dispatched_m3"]
        deliv = row["delivered_signed_m3"]
        billed = row["billed_client_m3"]
        if disp == 0 and deliv == 0 and billed == 0:
            continue
        diff_disp_deliv = _round_qty(deliv - disp)
        diff_deliv_billed = _round_qty(billed - deliv)
        base_ref = max(disp, deliv, billed, 0.001)
        pct_disp_deliv = round(abs(diff_disp_deliv) / base_ref * 100.0, 2)
        pct_deliv_billed = round(abs(diff_deliv_billed) / base_ref * 100.0, 2)
        flagged = (
            (abs(diff_disp_deliv) > tol_m3 and pct_disp_deliv > tol_pct)
            or (abs(diff_deliv_billed) > tol_m3 and pct_deliv_billed > tol_pct)
        )
        if flagged:
            mismatch_count += 1
        results.append(
            {
                **row,
                "variance_dispatch_vs_delivered_m3": diff_disp_deliv,
                "variance_delivered_vs_billed_m3": diff_deliv_billed,
                "variance_dispatch_vs_delivered_pct": pct_disp_deliv,
                "variance_delivered_vs_billed_pct": pct_deliv_billed,
                "status": "mismatch" if flagged else "reconciled",
            }
        )

    return {
        "tolerance_pct": tol_pct,
        "tolerance_m3": tol_m3,
        "total_checked": len(results),
        "mismatch_count": mismatch_count,
        "rows": results,
    }
