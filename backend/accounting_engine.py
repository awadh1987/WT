"""
Enterprise Accounting Core & Double-Entry General Ledger Engine (Phases 2–5).

Implements:
- Chart of Accounts (`gl_accounts`) with default IFRS / Water-Trucking seed
- Fiscal Years (`fiscal_years`) & Period-End / Year-End Closing rollups
- Balanced Double-Entry General Ledger (`gl_journal_entries`, `gl_journal_lines`)
  with strict Decimal(ROUND_HALF_UP) arithmetic, DB CHECK constraints, PostgreSQL
  immutability triggers, and immutable contra-entry reversals
- Automatic idempotent sub-ledger -> GL posting hooks for AR Invoices, AP Certificates,
  AR/AP Payments (incl. Cash/Bank/Yemeni Wallets + Realized FX Gain/Loss), Retentions,
  Advances, VAT, and Withholding Tax (WHT)
- Tax Configuration & VAT/WHT Reporting (`tax_codes`)
- Cash & Bank Statement Import, Auto-Matching & Reconciliation (`bank_statement_lines`,
  `bank_reconciliations`)
- IAS 21 Period-End Foreign Currency Revaluation (`fx_revaluation_runs`)
- Statutory Financial Statements: Trial Balance, Income Statement (IAS 1),
  Balance Sheet (IAS 1), Statement of Cash Flows (IAS 7), and AR/AP Aging
"""

from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Mapping, Optional

import data_control_service as dc_svc
from db_adapter import DBAdapter, ServiceError

MONEY_Q = Decimal("0.01")
FX_Q = Decimal("0.000001")

VALID_ACCOUNT_TYPES = {"asset", "liability", "equity", "revenue", "expense"}
VALID_NORMAL_BALANCES = {"debit", "credit"}
VALID_CF_CATEGORIES = {"operating", "investing", "financing", "cash_equivalent", "none"}
VALID_ENTRY_TYPES = {
    "manual",
    "ar_invoice",
    "ar_payment",
    "ap_certificate",
    "ap_payment",
    "tax_vat",
    "tax_wht",
    "fx_revaluation",
    "fx_realized",
    "bank_transfer",
    "closing",
    "reversal",
    "adjustment",
    "opening",
}

DEFAULT_COA: list[dict[str, Any]] = [
    {"code": "1000", "name": "Cash on Hand", "name_ar": "الصندوق والنقدية", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1010", "name": "Bank Accounts", "name_ar": "الحسابات البنكية", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1020", "name": "Local Wallets & Exchange Houses", "name_ar": "المحافظ المحلية وشركات الصرافة", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1100", "name": "Accounts Receivable Control", "name_ar": "ذمم العملاء المدينة (حساب رقابي)", "account_type": "asset", "normal_balance": "debit", "is_control": True, "cash_flow_category": "operating"},
    {"code": "1150", "name": "Subcontractor Advances", "name_ar": "سلف المقاولين من الباطن", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "1200", "name": "Input VAT Receivable", "name_ar": "ضريبة القيمة المضافة للمدخلات", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "1500", "name": "Fleet & Equipment (PP&E)", "name_ar": "الأسطول والمعدات (أصول ثابتة)", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "investing"},
    {"code": "1590", "name": "Accumulated Depreciation", "name_ar": "مجمع الإهلاك", "account_type": "asset", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2000", "name": "Accounts Payable — Subcontractors", "name_ar": "ذمم المقاولين الدائنة (حساب رقابي)", "account_type": "liability", "normal_balance": "credit", "is_control": True, "cash_flow_category": "operating"},
    {"code": "2010", "name": "Accounts Payable — Water Sources", "name_ar": "ذمم مصادر المياه الدائنة", "account_type": "liability", "normal_balance": "credit", "is_control": True, "cash_flow_category": "operating"},
    {"code": "2050", "name": "Retention Payable", "name_ar": "محتجزات الضمان الدائنة", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2100", "name": "Output VAT Payable", "name_ar": "ضريبة القيمة المضافة للمخرجات", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2110", "name": "Withholding Tax (WHT) Payable", "name_ar": "ضريبة الاستقطاع الدائنة", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "3000", "name": "Share Capital / Owner Equity", "name_ar": "رأس المال وحقوق الملكية", "account_type": "equity", "normal_balance": "credit", "is_control": False, "cash_flow_category": "financing"},
    {"code": "3100", "name": "Retained Earnings", "name_ar": "الأرباح المحتجزة", "account_type": "equity", "normal_balance": "credit", "is_control": False, "cash_flow_category": "none"},
    {"code": "3200", "name": "Current Year Earnings", "name_ar": "أرباح وخسائر العام الجاري", "account_type": "equity", "normal_balance": "credit", "is_control": False, "cash_flow_category": "none"},
    {"code": "4000", "name": "Water Trucking Service Revenue", "name_ar": "إيرادات خدمات نقل المياه", "account_type": "revenue", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "4100", "name": "Foreign Exchange Gain", "name_ar": "أرباح فروقات العملة", "account_type": "revenue", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5000", "name": "Subcontractor Haulage Cost", "name_ar": "تكلفة نقل المقاولين من الباطن", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5010", "name": "Water Source Extraction Cost", "name_ar": "تكلفة استخراج المياه", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5100", "name": "Operating & Administrative Expenses", "name_ar": "المصروفات التشغيلية والإدارية", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5200", "name": "Depreciation Expense", "name_ar": "مصروف الإهلاك", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5300", "name": "Foreign Exchange Loss", "name_ar": "خسائر فروقات العملة", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
]

DEFAULT_TAX_CODES: list[dict[str, Any]] = [
    {"code": "VAT-EXEMPT-UN", "name": "Humanitarian / UN Exempt (0%)", "tax_type": "exempt", "rate_pct": "0.0000", "gl_account_code": "2100"},
    {"code": "VAT-STD-5", "name": "Standard Output VAT (5%)", "tax_type": "vat", "rate_pct": "5.0000", "gl_account_code": "2100"},
    {"code": "WHT-SUB-2", "name": "Subcontractor Withholding Tax (2%)", "tax_type": "wht", "rate_pct": "2.0000", "gl_account_code": "2110"},
    {"code": "WHT-SUB-5", "name": "Subcontractor Withholding Tax (5%)", "tax_type": "wht", "rate_pct": "5.0000", "gl_account_code": "2110"},
]

CASH_METHODS = {"CASH_OFFICE", "cash"}
WALLET_METHODS = {"AL_KURAIMI_MKURAIMI", "JAWALI", "FLOOSAK", "ONECASH", "EXCHANGE_HOUSE", "kuraimi"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _today_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _d(val: Any) -> Decimal:
    if val is None or val == "":
        return Decimal("0.00")
    if isinstance(val, Decimal):
        return val
    return Decimal(str(val))


def _money(val: Any) -> Decimal:
    return _d(val).quantize(MONEY_Q, rounding=ROUND_HALF_UP)


def _fx(val: Any) -> Decimal:
    return _d(val).quantize(FX_Q, rounding=ROUND_HALF_UP)


def _money_float(val: Any) -> float:
    return float(_money(val))


def _cash_account_for_payment_method(method: str) -> str:
    m = (method or "").strip()
    if m in CASH_METHODS:
        return "1000"
    if m in WALLET_METHODS:
        return "1020"
    return "1010"


# ---------------------------------------------------------------------------
# 1. Idempotent Schema Migration & Default Seed (PostgreSQL + SQLite)
# ---------------------------------------------------------------------------

def ensure_accounting_schema(tenant_db: DBAdapter) -> None:
    """Idempotently create GL, Fiscal Year, Tax, Bank Recon, and FX Revaluation tables."""
    is_pg = tenant_db.is_sqlalchemy

    # Fast-path read-only check on PostgreSQL to avoid ACCESS EXCLUSIVE DDL/trigger locks on hot request paths
    if is_pg:
        has_core = tenant_db.fetch_one(
            """
            SELECT
                (SELECT COUNT(*) FROM information_schema.tables
                 WHERE table_schema = 'public'
                   AND table_name IN ('gl_accounts','fiscal_years','gl_journal_entries','gl_journal_lines','tax_codes','bank_reconciliations','bank_statement_lines','fx_revaluation_runs')) AS tbl_cnt,
                (SELECT COUNT(*) FROM pg_trigger
                 WHERE tgname IN ('trg_gl_lines_immutable','trg_gl_je_immutable') AND NOT tgisinternal) AS trg_cnt
            """
        )
        if has_core and int(has_core["tbl_cnt"]) == 8 and int(has_core["trg_cnt"]) == 2:
            coa_cnt = tenant_db.fetch_one("SELECT COUNT(*) AS c FROM gl_accounts")
            if coa_cnt and int(coa_cnt["c"]) > 0:
                return

    pk_big = "BIGSERIAL PRIMARY KEY" if is_pg else "INTEGER PRIMARY KEY AUTOINCREMENT"
    uuid_t = "UUID" if is_pg else "TEXT"
    ts_t = "TIMESTAMPTZ NOT NULL DEFAULT NOW()" if is_pg else "TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP"
    ts_null = "TIMESTAMPTZ" if is_pg else "TEXT"
    json_t = "JSONB NOT NULL DEFAULT '{}'::jsonb" if is_pg else "TEXT NOT NULL DEFAULT '{}'"
    bool_t = "BOOLEAN NOT NULL DEFAULT TRUE" if is_pg else "INTEGER NOT NULL DEFAULT 1"
    bool_f = "BOOLEAN NOT NULL DEFAULT FALSE" if is_pg else "INTEGER NOT NULL DEFAULT 0"

    statements = [
        f"""
        CREATE TABLE IF NOT EXISTS gl_accounts (
            id {uuid_t} PRIMARY KEY,
            code VARCHAR(32) UNIQUE NOT NULL,
            name VARCHAR(255) NOT NULL,
            name_ar VARCHAR(255),
            account_type VARCHAR(24) NOT NULL
                CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
            normal_balance VARCHAR(6) NOT NULL
                CHECK (normal_balance IN ('debit', 'credit')),
            parent_code VARCHAR(32),
            is_control {bool_f},
            is_posting {bool_t},
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            cash_flow_category VARCHAR(24) NOT NULL DEFAULT 'operating'
                CHECK (cash_flow_category IN ('operating', 'investing', 'financing', 'cash_equivalent', 'none')),
            is_active {bool_t},
            created_at {ts_t}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS fiscal_years (
            year_code VARCHAR(16) PRIMARY KEY,
            start_date DATE NOT NULL,
            end_date DATE NOT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'closed')),
            closed_by VARCHAR(255),
            closed_at {ts_null},
            closing_journal_id {uuid_t},
            retained_earnings_net_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            created_at {ts_t},
            CHECK (end_date >= start_date)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS gl_journal_entries (
            id {uuid_t} PRIMARY KEY,
            entry_no VARCHAR(64) UNIQUE NOT NULL,
            entry_date DATE NOT NULL,
            accounting_period VARCHAR(7) NOT NULL,
            entry_type VARCHAR(32) NOT NULL DEFAULT 'manual',
            reference_type VARCHAR(48),
            reference_id VARCHAR(128),
            description TEXT NOT NULL,
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
            fx_rate_to_usd NUMERIC(18,6) NOT NULL DEFAULT 1.000000 CHECK (fx_rate_to_usd > 0),
            total_debit_usd NUMERIC(16,2) NOT NULL CHECK (total_debit_usd > 0),
            total_credit_usd NUMERIC(16,2) NOT NULL CHECK (total_credit_usd > 0),
            status VARCHAR(24) NOT NULL DEFAULT 'posted'
                CHECK (status IN ('draft', 'posted', 'reversed')),
            reversed_by_journal_id {uuid_t},
            reverses_journal_id {uuid_t},
            created_by VARCHAR(255) NOT NULL DEFAULT 'system',
            posted_by VARCHAR(255),
            posted_at {ts_null},
            created_at {ts_t},
            CHECK (total_debit_usd = total_credit_usd)
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS gl_journal_lines (
            id {pk_big},
            journal_id {uuid_t} NOT NULL REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
            line_no INT NOT NULL,
            account_code VARCHAR(32) NOT NULL REFERENCES gl_accounts(code) ON DELETE RESTRICT,
            description TEXT,
            party_type VARCHAR(32),
            party_id VARCHAR(128),
            cost_center VARCHAR(64),
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            debit_orig NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit_orig >= 0),
            credit_orig NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit_orig >= 0),
            debit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (debit_usd >= 0),
            credit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (credit_usd >= 0),
            CHECK ((debit_usd > 0 AND credit_usd = 0) OR (credit_usd > 0 AND debit_usd = 0))
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS tax_codes (
            code VARCHAR(32) PRIMARY KEY,
            name VARCHAR(150) NOT NULL,
            tax_type VARCHAR(16) NOT NULL
                CHECK (tax_type IN ('vat', 'wht', 'sales_tax', 'exempt')),
            rate_pct NUMERIC(6,4) NOT NULL DEFAULT 0 CHECK (rate_pct >= 0 AND rate_pct <= 100),
            effective_from DATE NOT NULL DEFAULT '2025-01-01',
            gl_account_code VARCHAR(32) NOT NULL REFERENCES gl_accounts(code) ON DELETE RESTRICT,
            is_active {bool_t},
            created_at {ts_t}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS bank_reconciliations (
            id {uuid_t} PRIMARY KEY,
            bank_account_id {uuid_t},
            gl_account_code VARCHAR(32) NOT NULL DEFAULT '1010' REFERENCES gl_accounts(code) ON DELETE RESTRICT,
            statement_date DATE NOT NULL,
            statement_ending_balance_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            book_balance_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            unreconciled_difference_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            status VARCHAR(24) NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft', 'finalized')),
            reconciled_by VARCHAR(255),
            finalized_at {ts_null},
            notes TEXT,
            created_at {ts_t}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS bank_statement_lines (
            id {uuid_t} PRIMARY KEY,
            bank_account_id {uuid_t},
            gl_account_code VARCHAR(32) NOT NULL DEFAULT '1010',
            statement_date DATE NOT NULL,
            value_date DATE,
            reference_no VARCHAR(150),
            description TEXT,
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            amount_orig NUMERIC(16,2) NOT NULL DEFAULT 0,
            amount_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            match_status VARCHAR(24) NOT NULL DEFAULT 'unmatched'
                CHECK (match_status IN ('unmatched', 'matched', 'reconciled')),
            matched_payment_id {uuid_t},
            matched_journal_id {uuid_t},
            reconciliation_id {uuid_t} REFERENCES bank_reconciliations(id) ON DELETE SET NULL,
            imported_by VARCHAR(255) NOT NULL DEFAULT 'system',
            created_at {ts_t}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS fx_revaluation_runs (
            id {uuid_t} PRIMARY KEY,
            period_yyyy_mm VARCHAR(7) NOT NULL,
            as_of_date DATE NOT NULL,
            fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
            rates_json {json_t},
            total_gain_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            total_loss_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            net_fx_impact_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
            journal_id {uuid_t} REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
            created_by VARCHAR(255) NOT NULL DEFAULT 'system',
            created_at {ts_t}
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_gl_je_period ON gl_journal_entries(accounting_period, entry_date, status)",
        "CREATE INDEX IF NOT EXISTS idx_gl_je_ref ON gl_journal_entries(reference_type, reference_id)",
        "CREATE INDEX IF NOT EXISTS idx_gl_lines_journal ON gl_journal_lines(journal_id)",
        "CREATE INDEX IF NOT EXISTS idx_gl_lines_acct ON gl_journal_lines(account_code)",
        "CREATE INDEX IF NOT EXISTS idx_bank_stmt_status ON bank_statement_lines(gl_account_code, match_status, statement_date)",
    ]

    for stmt in statements:
        tenant_db.execute(stmt)

    # PostgreSQL DB-level immutability triggers for posted GL journals & lines
    if is_pg:
        tenant_db.execute(
            """
            CREATE OR REPLACE FUNCTION wts_prevent_gl_line_mutation() RETURNS trigger AS $$
            BEGIN
                RAISE EXCEPTION 'GL journal lines are strictly immutable; post a contra-entry reversal instead.';
            END;
            $$ LANGUAGE plpgsql;
            """
        )
        tenant_db.execute("DROP TRIGGER IF EXISTS trg_gl_lines_immutable ON gl_journal_lines")
        tenant_db.execute(
            """
            CREATE TRIGGER trg_gl_lines_immutable
            BEFORE UPDATE OR DELETE ON gl_journal_lines
            FOR EACH ROW EXECUTE FUNCTION wts_prevent_gl_line_mutation();
            """
        )
        tenant_db.execute(
            """
            CREATE OR REPLACE FUNCTION wts_prevent_gl_je_mutation() RETURNS trigger AS $$
            BEGIN
                IF TG_OP = 'DELETE' THEN
                    RAISE EXCEPTION 'GL journal entries cannot be deleted.';
                END IF;
                IF OLD.status = 'posted'
                   AND NEW.status = 'reversed'
                   AND NEW.reversed_by_journal_id IS NOT NULL
                   AND NEW.total_debit_usd = OLD.total_debit_usd
                   AND NEW.total_credit_usd = OLD.total_credit_usd
                   AND NEW.entry_date = OLD.entry_date THEN
                    RETURN NEW;
                END IF;
                RAISE EXCEPTION 'Posted or reversed GL journal entries are immutable.';
            END;
            $$ LANGUAGE plpgsql;
            """
        )
        tenant_db.execute("DROP TRIGGER IF EXISTS trg_gl_je_immutable ON gl_journal_entries")
        tenant_db.execute(
            """
            CREATE TRIGGER trg_gl_je_immutable
            BEFORE UPDATE OR DELETE ON gl_journal_entries
            FOR EACH ROW EXECUTE FUNCTION wts_prevent_gl_je_mutation();
            """
        )

    seed_default_coa_and_taxes(tenant_db)
    tenant_db.commit()


def seed_default_coa_and_taxes(tenant_db: DBAdapter) -> None:
    for acct in DEFAULT_COA:
        existing = tenant_db.fetch_one("SELECT code FROM gl_accounts WHERE code = :code", {"code": acct["code"]})
        if not existing:
            tenant_db.execute(
                """
                INSERT INTO gl_accounts (
                    id, code, name, name_ar, account_type, normal_balance,
                    is_control, is_posting, currency, cash_flow_category, is_active
                ) VALUES (
                    :id, :code, :name, :name_ar, :account_type, :normal_balance,
                    :is_control, :is_posting, 'USD', :cf, :active
                )
                """,
                {
                    "id": str(uuid.uuid4()),
                    "code": acct["code"],
                    "name": acct["name"],
                    "name_ar": acct.get("name_ar"),
                    "account_type": acct["account_type"],
                    "normal_balance": acct["normal_balance"],
                    "is_control": True if (tenant_db.is_sqlalchemy and acct["is_control"]) else (1 if acct["is_control"] else (False if tenant_db.is_sqlalchemy else 0)),
                    "is_posting": True if tenant_db.is_sqlalchemy else 1,
                    "cf": acct["cash_flow_category"],
                    "active": True if tenant_db.is_sqlalchemy else 1,
                },
            )
    for tc in DEFAULT_TAX_CODES:
        existing = tenant_db.fetch_one("SELECT code FROM tax_codes WHERE code = :code", {"code": tc["code"]})
        if not existing:
            tenant_db.execute(
                """
                INSERT INTO tax_codes (code, name, tax_type, rate_pct, gl_account_code, is_active)
                VALUES (:code, :name, :tax_type, :rate_pct, :gl, :active)
                """,
                {
                    "code": tc["code"],
                    "name": tc["name"],
                    "tax_type": tc["tax_type"],
                    "rate_pct": str(tc["rate_pct"]),
                    "gl": tc["gl_account_code"],
                    "active": True if tenant_db.is_sqlalchemy else 1,
                },
            )
    # Seed default open fiscal year 2026
    fy = tenant_db.fetch_one("SELECT year_code FROM fiscal_years WHERE year_code = '2026'")
    if not fy:
        tenant_db.execute(
            """
            INSERT INTO fiscal_years (year_code, start_date, end_date, status)
            VALUES ('2026', '2026-01-01', '2026-12-31', 'open')
            """
        )


# ---------------------------------------------------------------------------
# 2. Chart of Accounts Management
# ---------------------------------------------------------------------------

def list_coa(tenant_db: DBAdapter, *, active_only: bool = True) -> list[dict[str, Any]]:
    ensure_accounting_schema(tenant_db)
    if active_only:
        flag = True if tenant_db.is_sqlalchemy else 1
        return tenant_db.fetch_all(
            "SELECT * FROM gl_accounts WHERE is_active = :flag ORDER BY code ASC",
            {"flag": flag},
        )
    return tenant_db.fetch_all("SELECT * FROM gl_accounts ORDER BY code ASC")


def create_gl_account(tenant_db: DBAdapter, payload: Mapping[str, Any]) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    code = str(payload.get("code") or "").strip()
    name = str(payload.get("name") or "").strip()
    acct_type = str(payload.get("account_type") or "").strip().lower()
    normal_bal = str(payload.get("normal_balance") or "").strip().lower()
    cf_cat = str(payload.get("cash_flow_category") or "operating").strip().lower()
    if not code or not name:
        raise ServiceError(400, "Account code and name are required.")
    if acct_type not in VALID_ACCOUNT_TYPES:
        raise ServiceError(400, f"Invalid account_type '{acct_type}'.")
    if normal_bal not in VALID_NORMAL_BALANCES:
        normal_bal = "debit" if acct_type in ("asset", "expense") else "credit"
    if cf_cat not in VALID_CF_CATEGORIES:
        raise ServiceError(400, f"Invalid cash_flow_category '{cf_cat}'.")
    if tenant_db.fetch_one("SELECT code FROM gl_accounts WHERE code = :c", {"c": code}):
        raise ServiceError(409, f"GL account code '{code}' already exists.")
    aid = str(uuid.uuid4())
    is_ctrl = bool(payload.get("is_control", False))
    is_post = bool(payload.get("is_posting", True))
    tenant_db.execute(
        """
        INSERT INTO gl_accounts (
            id, code, name, name_ar, account_type, normal_balance, parent_code,
            is_control, is_posting, currency, cash_flow_category, is_active
        ) VALUES (
            :id, :code, :name, :name_ar, :account_type, :normal_balance, :parent_code,
            :is_control, :is_posting, :currency, :cf, :active
        )
        """,
        {
            "id": aid,
            "code": code,
            "name": name,
            "name_ar": payload.get("name_ar"),
            "account_type": acct_type,
            "normal_balance": normal_bal,
            "parent_code": payload.get("parent_code"),
            "is_control": is_ctrl if tenant_db.is_sqlalchemy else (1 if is_ctrl else 0),
            "is_posting": is_post if tenant_db.is_sqlalchemy else (1 if is_post else 0),
            "currency": str(payload.get("currency") or "USD").strip().upper(),
            "cf": cf_cat,
            "active": True if tenant_db.is_sqlalchemy else 1,
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM gl_accounts WHERE id = :id", {"id": aid}) or {}


# ---------------------------------------------------------------------------
# 3. Double-Entry Journal Posting & Immutable Contra-Entry Reversals
# ---------------------------------------------------------------------------

def post_journal_entry(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    entry_date: str,
    description: str,
    lines: list[Mapping[str, Any]],
    entry_type: str = "manual",
    reference_type: Optional[str] = None,
    reference_id: Optional[str] = None,
    currency: str = "USD",
    fx_regime: str = "STANDARD",
    fx_rate_to_usd: Any = Decimal("1.000000"),
    reverses_journal_id: Optional[str] = None,
    allow_closed_period: bool = False,
) -> dict[str, Any]:
    """
    Posts an atomic, strictly balanced (SUM(debit_usd) == SUM(credit_usd)) double-entry
    journal entry using exact Decimal arithmetic.
    Idempotent on (reference_type, reference_id) for sub-ledger auto-postings.
    """
    ensure_accounting_schema(tenant_db)
    clean_date = str(entry_date or _today_iso()).strip()[:10]
    period = clean_date[:7]
    if not allow_closed_period:
        dc_svc.assert_period_open(tenant_db, period)

    fy_row = tenant_db.fetch_one(
        "SELECT year_code, status FROM fiscal_years WHERE start_date <= :dt AND end_date >= :dt LIMIT 1",
        {"dt": clean_date},
    )
    if fy_row and str(fy_row.get("status") or "").lower() == "closed" and not allow_closed_period:
        raise ServiceError(409, f"Fiscal year {fy_row['year_code']} is CLOSED; posting blocked.")

    clean_type = str(entry_type or "manual").strip().lower()
    if clean_type not in VALID_ENTRY_TYPES:
        raise ServiceError(400, f"Invalid entry_type '{clean_type}'.")
    clean_desc = str(description or "").strip()
    if not clean_desc:
        raise ServiceError(400, "Journal entry description is required.")
    if not lines or len(lines) < 2:
        raise ServiceError(400, "A double-entry journal requires at least 2 balanced lines.")

    # Idempotent sub-ledger posting guard
    if reference_type and reference_id:
        existing_ref = tenant_db.fetch_one(
            """
            SELECT * FROM gl_journal_entries
            WHERE reference_type = :rt AND reference_id = :rid AND status <> 'reversed'
            LIMIT 1
            """,
            {"rt": reference_type, "rid": str(reference_id)},
        )
        if existing_ref:
            existing_ref["lines"] = tenant_db.fetch_all(
                "SELECT * FROM gl_journal_lines WHERE journal_id = :jid ORDER BY line_no ASC",
                {"jid": existing_ref["id"]},
            )
            existing_ref["idempotent_existing"] = True
            return existing_ref

    total_dr = Decimal("0.00")
    total_cr = Decimal("0.00")
    normalized_lines: list[dict[str, Any]] = []
    fx_dec = _fx(fx_rate_to_usd)
    if fx_dec <= Decimal("0"):
        raise ServiceError(400, "fx_rate_to_usd must be > 0.")

    for idx, ln in enumerate(lines, start=1):
        acct_code = str(ln.get("account_code") or "").strip()
        acct = tenant_db.fetch_one(
            "SELECT code, is_posting, is_active FROM gl_accounts WHERE code = :c",
            {"c": acct_code},
        )
        if not acct:
            raise ServiceError(400, f"Line {idx}: GL account '{acct_code}' does not exist.")
        if not acct.get("is_active") or not acct.get("is_posting"):
            raise ServiceError(400, f"Line {idx}: GL account '{acct_code}' is inactive or non-posting.")

        dr_usd = _money(ln.get("debit_usd", 0))
        cr_usd = _money(ln.get("credit_usd", 0))
        if dr_usd < 0 or cr_usd < 0:
            raise ServiceError(400, f"Line {idx}: debit_usd and credit_usd must be >= 0.")
        if (dr_usd > 0 and cr_usd > 0) or (dr_usd == 0 and cr_usd == 0):
            raise ServiceError(400, f"Line {idx}: each line must have strictly one positive side (debit OR credit).")

        dr_orig = _money(ln.get("debit_orig")) if ln.get("debit_orig") is not None else _money(dr_usd * fx_dec)
        cr_orig = _money(ln.get("credit_orig")) if ln.get("credit_orig") is not None else _money(cr_usd * fx_dec)
        total_dr += dr_usd
        total_cr += cr_usd
        normalized_lines.append(
            {
                "line_no": idx,
                "account_code": acct_code,
                "description": str(ln.get("description") or clean_desc),
                "party_type": ln.get("party_type"),
                "party_id": str(ln["party_id"]) if ln.get("party_id") is not None else None,
                "cost_center": ln.get("cost_center"),
                "currency": str(ln.get("currency") or currency or "USD").strip().upper(),
                "debit_orig": dr_orig,
                "credit_orig": cr_orig,
                "debit_usd": dr_usd,
                "credit_usd": cr_usd,
            }
        )

    if total_dr <= Decimal("0.00") or total_dr != total_cr:
        raise ServiceError(
            400,
            f"Unbalanced journal entry rejected: Total Debit (${total_dr:.2f}) != Total Credit (${total_cr:.2f}).",
        )

    journal_id = str(uuid.uuid4())
    entry_no = f"JE-{clean_date.replace('-', '')}-{journal_id[:8].upper()}"
    actor_email = str(actor.get("email") or actor.get("sub") or "system")
    now_iso = _now_iso()

    tenant_db.execute(
        """
        INSERT INTO gl_journal_entries (
            id, entry_no, entry_date, accounting_period, entry_type,
            reference_type, reference_id, description,
            currency, fx_regime, fx_rate_to_usd,
            total_debit_usd, total_credit_usd, status,
            reverses_journal_id, created_by, posted_by, posted_at
        ) VALUES (
            :id, :entry_no, :entry_date, :period, :entry_type,
            :ref_type, :ref_id, :description,
            :currency, :fx_regime, :fx_rate,
            :tot_dr, :tot_cr, 'posted',
            :reverses_id, :created_by, :posted_by, :posted_at
        )
        """,
        {
            "id": journal_id,
            "entry_no": entry_no,
            "entry_date": clean_date,
            "period": period,
            "entry_type": clean_type,
            "ref_type": reference_type,
            "ref_id": str(reference_id) if reference_id is not None else None,
            "description": clean_desc,
            "currency": str(currency or "USD").strip().upper(),
            "fx_regime": str(fx_regime or "STANDARD").strip().upper(),
            "fx_rate": str(fx_dec),
            "tot_dr": str(total_dr),
            "tot_cr": str(total_cr),
            "reverses_id": reverses_journal_id,
            "created_by": actor_email,
            "posted_by": actor_email,
            "posted_at": now_iso,
        },
    )

    for nl in normalized_lines:
        tenant_db.execute(
            """
            INSERT INTO gl_journal_lines (
                journal_id, line_no, account_code, description,
                party_type, party_id, cost_center, currency,
                debit_orig, credit_orig, debit_usd, credit_usd
            ) VALUES (
                :jid, :line_no, :acct, :desc,
                :ptype, :pid, :cc, :cur,
                :dr_orig, :cr_orig, :dr_usd, :cr_usd
            )
            """,
            {
                "jid": journal_id,
                "line_no": nl["line_no"],
                "acct": nl["account_code"],
                "desc": nl["description"],
                "ptype": nl["party_type"],
                "pid": nl["party_id"],
                "cc": nl["cost_center"],
                "cur": nl["currency"],
                "dr_orig": str(nl["debit_orig"]),
                "cr_orig": str(nl["credit_orig"]),
                "dr_usd": str(nl["debit_usd"]),
                "cr_usd": str(nl["credit_usd"]),
            },
        )

    tenant_db.commit()
    je = tenant_db.fetch_one("SELECT * FROM gl_journal_entries WHERE id = :id", {"id": journal_id}) or {}
    je["lines"] = tenant_db.fetch_all(
        "SELECT * FROM gl_journal_lines WHERE journal_id = :jid ORDER BY line_no ASC",
        {"jid": journal_id},
    )
    return je


def reverse_journal_entry(
    tenant_db: DBAdapter,
    *,
    journal_id: str,
    actor: Mapping[str, Any],
    reason: str,
    reversal_date: Optional[str] = None,
) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    clean_reason = str(reason or "").strip()
    if len(clean_reason) < 5:
        raise ServiceError(400, "Reversal reason (>= 5 characters) is required.")
    for_update = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""
    orig = tenant_db.fetch_one(
        f"SELECT * FROM gl_journal_entries WHERE id = :id{for_update}",
        {"id": journal_id},
    )
    if not orig:
        raise ServiceError(404, f"Journal entry '{journal_id}' not found.")
    if str(orig.get("status")) != "posted":
        raise ServiceError(409, f"Journal entry '{orig['entry_no']}' is already '{orig['status']}' and cannot be reversed.")

    orig_lines = tenant_db.fetch_all(
        "SELECT * FROM gl_journal_lines WHERE journal_id = :jid ORDER BY line_no ASC",
        {"jid": journal_id},
    )
    contra_lines = [
        {
            "account_code": ln["account_code"],
            "description": f"Reversal of {orig['entry_no']}: {clean_reason}",
            "party_type": ln.get("party_type"),
            "party_id": ln.get("party_id"),
            "cost_center": ln.get("cost_center"),
            "currency": ln.get("currency", "USD"),
            "debit_orig": _money(ln.get("credit_orig", 0)),
            "credit_orig": _money(ln.get("debit_orig", 0)),
            "debit_usd": _money(ln.get("credit_usd", 0)),
            "credit_usd": _money(ln.get("debit_usd", 0)),
        }
        for ln in orig_lines
    ]
    rev_date = str(reversal_date or _today_iso())[:10]
    rev_je = post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=rev_date,
        description=f"REVERSAL of {orig['entry_no']}: {clean_reason}",
        lines=contra_lines,
        entry_type="reversal",
        currency=str(orig.get("currency") or "USD"),
        fx_regime=str(orig.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=_fx(orig.get("fx_rate_to_usd", 1)),
        reverses_journal_id=str(orig["id"]),
    )
    tenant_db.execute(
        "UPDATE gl_journal_entries SET status = 'reversed', reversed_by_journal_id = :rev_id WHERE id = :orig_id",
        {"rev_id": rev_je["id"], "orig_id": orig["id"]},
    )
    tenant_db.commit()
    return rev_je


def list_journal_entries(
    tenant_db: DBAdapter,
    *,
    period: Optional[str] = None,
    entry_type: Optional[str] = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    ensure_accounting_schema(tenant_db)
    clauses = ["1=1"]
    params: dict[str, Any] = {"lim": max(1, min(int(limit), 500))}
    if period:
        clauses.append("accounting_period = :p")
        params["p"] = str(period)[:7]
    if entry_type:
        clauses.append("entry_type = :et")
        params["et"] = str(entry_type).strip().lower()
    rows = tenant_db.fetch_all(
        f"SELECT * FROM gl_journal_entries WHERE {' AND '.join(clauses)} ORDER BY entry_date DESC, created_at DESC LIMIT :lim",
        params,
    )
    for r in rows:
        r["lines"] = tenant_db.fetch_all(
            "SELECT * FROM gl_journal_lines WHERE journal_id = :jid ORDER BY line_no ASC",
            {"jid": r["id"]},
        )
    return rows


# ---------------------------------------------------------------------------
# 4. Automated Sub-Ledger -> GL Posting Hooks (AR, AP, Payments, VAT/WHT, FX)
# ---------------------------------------------------------------------------

def post_client_invoice_to_gl(
    tenant_db: DBAdapter,
    *,
    invoice: Mapping[str, Any],
    actor: Mapping[str, Any],
) -> Optional[dict[str, Any]]:
    """Dr 1100 AR Control / Cr 4000 Water Revenue / Cr 2100 Output VAT."""
    total = _money(invoice.get("total_usd", 0))
    if total <= Decimal("0.00"):
        return None
    subtotal = _money(invoice.get("subtotal_usd", 0))
    vat_amt = _money(_d(invoice.get("tax_usd", 0)) + _d(invoice.get("vat_or_fee_usd", 0)))
    if subtotal + vat_amt != total:
        subtotal = total - vat_amt
    lines: list[dict[str, Any]] = [
        {
            "account_code": "1100",
            "description": f"AR Invoice {invoice.get('invoice_no')} — {invoice.get('client_name')}",
            "party_type": "client",
            "party_id": invoice.get("client_id"),
            "debit_usd": total,
            "credit_usd": Decimal("0.00"),
        }
    ]
    if subtotal > Decimal("0.00"):
        lines.append(
            {
                "account_code": "4000",
                "description": f"Service Revenue — {invoice.get('invoice_no')}",
                "party_type": "client",
                "party_id": invoice.get("client_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": subtotal,
            }
        )
    if vat_amt > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2100",
                "description": f"Output VAT/Tax — {invoice.get('invoice_no')}",
                "party_type": "client",
                "party_id": invoice.get("client_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": vat_amt,
            }
        )
    entry_dt = str(invoice.get("period_end") or invoice.get("period_start") or _today_iso())[:10]
    return post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=entry_dt,
        description=f"Auto-post AR Client Invoice {invoice.get('invoice_no')}",
        lines=lines,
        entry_type="ar_invoice",
        reference_type="client_invoice",
        reference_id=str(invoice["id"]),
        currency=str(invoice.get("currency") or "USD"),
        fx_regime=str(invoice.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=_fx(invoice.get("fx_rate_to_usd") or 1),
    )


def post_subcontractor_invoice_to_gl(
    tenant_db: DBAdapter,
    *,
    invoice: Mapping[str, Any],
    actor: Mapping[str, Any],
    wht_rate_pct: Any = Decimal("0"),
) -> Optional[dict[str, Any]]:
    """
    Dr 5000 Subcontractor Haulage Cost (Gross - Penalties)
    Cr 2000 AP Subcontractors (Net Payable - WHT)
    Cr 2050 Retention Payable (Retention)
    Cr 1150 Subcontractor Advances (Advance Recovery)
    Cr 2110 Withholding Tax Payable (WHT if applicable)
    """
    gross = _money(invoice.get("gross_amount_usd", 0))
    penalties = _money(invoice.get("penalties_usd", 0))
    retention = _money(invoice.get("retention_usd", 0))
    advances = _money(invoice.get("advances_usd", 0))
    net_payable = _money(invoice.get("net_payable_usd", 0))
    expense_net = _money(max(Decimal("0.00"), gross - penalties))
    if expense_net <= Decimal("0.00"):
        return None

    wht_pct = _d(wht_rate_pct)
    wht_amt = _money(net_payable * wht_pct / Decimal("100")) if wht_pct > 0 else Decimal("0.00")
    ap_credit = _money(max(Decimal("0.00"), net_payable - wht_amt))

    # Reconcile exact Dr == Cr (handles cases where gross - penalties differs from net + retention + advances)
    total_cr = ap_credit + retention + advances + wht_amt
    if total_cr <= Decimal("0.00"):
        return None
    dr_cost = total_cr

    lines: list[dict[str, Any]] = [
        {
            "account_code": "5000",
            "description": f"Haulage Cost — {invoice.get('invoice_no')}",
            "party_type": "subcontractor",
            "party_id": invoice.get("subcontractor_id"),
            "debit_usd": dr_cost,
            "credit_usd": Decimal("0.00"),
        }
    ]
    if ap_credit > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2000",
                "description": f"AP Subcontractor — {invoice.get('invoice_no')}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": ap_credit,
            }
        )
    if retention > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2050",
                "description": f"Retention Payable — {invoice.get('invoice_no')}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": retention,
            }
        )
    if advances > Decimal("0.00"):
        lines.append(
            {
                "account_code": "1150",
                "description": f"Advance Recovery — {invoice.get('invoice_no')}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": advances,
            }
        )
    if wht_amt > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2110",
                "description": f"Withholding Tax ({wht_pct}%) — {invoice.get('invoice_no')}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": wht_amt,
            }
        )

    entry_dt = str(invoice.get("period_end") or invoice.get("period_start") or _today_iso())[:10]
    return post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=entry_dt,
        description=f"Auto-post AP Subcontractor Certificate {invoice.get('invoice_no')}",
        lines=lines,
        entry_type="ap_certificate",
        reference_type="subcontractor_invoice",
        reference_id=str(invoice["id"]),
        currency=str(invoice.get("currency") or "USD"),
        fx_regime=str(invoice.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=_fx(invoice.get("fx_rate_to_usd") or 1),
    )


def post_payment_to_gl(
    tenant_db: DBAdapter,
    *,
    payment: Mapping[str, Any],
    invoice: Mapping[str, Any],
    actor: Mapping[str, Any],
) -> Optional[dict[str, Any]]:
    """
    Posts confirmed AR Receipt or AP Payout to GL, including automatic IAS 21 Realized
    FX Gain (4100) / Loss (5300) when foreign-currency payment rate differs from invoice booking rate.
    """
    pay_usd = _money(payment.get("amount_usd_equivalent") or payment.get("amount_usd") or 0)
    if pay_usd <= Decimal("0.00"):
        return None
    inv_type = str(payment.get("invoice_type") or "client").lower()
    cash_acct = _cash_account_for_payment_method(str(payment.get("payment_method") or ""))
    pay_cur = str(payment.get("currency") or "USD").upper()
    inv_cur = str(invoice.get("currency") or "USD").upper()
    pay_rate = _fx(payment.get("fx_rate_to_usd") or 1)
    inv_rate = _fx(invoice.get("fx_rate_to_usd") or 1)
    amt_orig = _money(payment.get("amount_original") or pay_usd)

    # Calculate IAS 21 Realized FX difference when settling same foreign currency at a moved rate
    booked_usd = pay_usd
    if pay_cur != "USD" and pay_cur == inv_cur and inv_rate > Decimal("0") and pay_rate != inv_rate:
        booked_usd = _money(amt_orig / inv_rate)

    fx_diff = _money(pay_usd - booked_usd)  # For AR: >0 means received MORE USD than booked -> FX Gain
    lines: list[dict[str, Any]] = []
    party_type = "client" if inv_type == "client" else "subcontractor"
    party_id = invoice.get("client_id") if inv_type == "client" else invoice.get("subcontractor_id")

    if inv_type == "client":
        lines.append(
            {
                "account_code": cash_acct,
                "description": f"AR Receipt {payment.get('receipt_ref') or payment.get('id')} ({payment.get('payment_method')})",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": pay_usd,
                "credit_usd": Decimal("0.00"),
            }
        )
        lines.append(
            {
                "account_code": "1100",
                "description": f"AR Settlement — Invoice {invoice.get('invoice_no')}",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": Decimal("0.00"),
                "credit_usd": booked_usd,
            }
        )
        if fx_diff > Decimal("0.00"):
            lines.append(
                {
                    "account_code": "4100",
                    "description": f"Realized FX Gain ({pay_cur} {inv_rate} -> {pay_rate})",
                    "party_type": party_type,
                    "party_id": party_id,
                    "debit_usd": Decimal("0.00"),
                    "credit_usd": fx_diff,
                }
            )
        elif fx_diff < Decimal("0.00"):
            lines.append(
                {
                    "account_code": "5300",
                    "description": f"Realized FX Loss ({pay_cur} {inv_rate} -> {pay_rate})",
                    "party_type": party_type,
                    "party_id": party_id,
                    "debit_usd": abs(fx_diff),
                    "credit_usd": Decimal("0.00"),
                }
            )
        e_type = "ar_payment"
    else:
        lines.append(
            {
                "account_code": "2000",
                "description": f"AP Settlement — Certificate {invoice.get('invoice_no')}",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": booked_usd,
                "credit_usd": Decimal("0.00"),
            }
        )
        lines.append(
            {
                "account_code": cash_acct,
                "description": f"AP Payout {payment.get('receipt_ref') or payment.get('id')} ({payment.get('payment_method')})",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": Decimal("0.00"),
                "credit_usd": pay_usd,
            }
        )
        if fx_diff > Decimal("0.00"):
            # Paid MORE USD than booked AP liability -> FX Loss
            lines.append(
                {
                    "account_code": "5300",
                    "description": f"Realized FX Loss on AP ({pay_cur} {inv_rate} -> {pay_rate})",
                    "party_type": party_type,
                    "party_id": party_id,
                    "debit_usd": fx_diff,
                    "credit_usd": Decimal("0.00"),
                }
            )
        elif fx_diff < Decimal("0.00"):
            # Paid LESS USD than booked AP liability -> FX Gain
            lines.append(
                {
                    "account_code": "4100",
                    "description": f"Realized FX Gain on AP ({pay_cur} {inv_rate} -> {pay_rate})",
                    "party_type": party_type,
                    "party_id": party_id,
                    "debit_usd": Decimal("0.00"),
                    "credit_usd": abs(fx_diff),
                }
            )
        e_type = "ap_payment"

    paid_dt = str(payment.get("paid_at") or _today_iso())[:10]
    return post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=paid_dt,
        description=f"Auto-post {e_type.upper()} {payment.get('receipt_ref') or payment['id']}",
        lines=lines,
        entry_type=e_type,
        reference_type="invoice_payment",
        reference_id=str(payment["id"]),
        currency=pay_cur,
        fx_regime=str(payment.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=pay_rate,
    )


# ---------------------------------------------------------------------------
# 5. Tax Management (VAT & WHT Summary)
# ---------------------------------------------------------------------------

def list_tax_codes(tenant_db: DBAdapter) -> list[dict[str, Any]]:
    ensure_accounting_schema(tenant_db)
    return tenant_db.fetch_all("SELECT * FROM tax_codes ORDER BY tax_type ASC, code ASC")


def create_tax_code(tenant_db: DBAdapter, payload: Mapping[str, Any]) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    code = str(payload.get("code") or "").strip().upper()
    name = str(payload.get("name") or "").strip()
    tax_type = str(payload.get("tax_type") or "").strip().lower()
    rate_pct = _d(payload.get("rate_pct", 0))
    gl_acct = str(payload.get("gl_account_code") or ("2110" if tax_type == "wht" else "2100")).strip()
    if not code or not name or tax_type not in ("vat", "wht", "sales_tax", "exempt"):
        raise ServiceError(400, "Valid code, name, and tax_type (vat|wht|sales_tax|exempt) are required.")
    if rate_pct < 0 or rate_pct > 100:
        raise ServiceError(400, "rate_pct must be between 0 and 100.")
    if not tenant_db.fetch_one("SELECT code FROM gl_accounts WHERE code = :c", {"c": gl_acct}):
        raise ServiceError(400, f"GL account '{gl_acct}' does not exist.")
    tenant_db.execute(
        """
        INSERT INTO tax_codes (code, name, tax_type, rate_pct, effective_from, gl_account_code, is_active)
        VALUES (:code, :name, :tt, :rp, :ef, :gl, :active)
        """,
        {
            "code": code,
            "name": name,
            "tt": tax_type,
            "rp": str(rate_pct),
            "ef": str(payload.get("effective_from") or "2025-01-01")[:10],
            "gl": gl_acct,
            "active": True if tenant_db.is_sqlalchemy else 1,
        },
    )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM tax_codes WHERE code = :c", {"c": code}) or {}


def get_tax_summary_report(
    tenant_db: DBAdapter,
    *,
    period_start: Optional[str] = None,
    period_end: Optional[str] = None,
) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    clauses = ["je.status IN ('posted', 'reversed')", "gl.account_code IN ('1200', '2100', '2110')"]
    params: dict[str, Any] = {}
    if period_start:
        clauses.append("je.entry_date >= :ps")
        params["ps"] = str(period_start)[:10]
    if period_end:
        clauses.append("je.entry_date <= :pe")
        params["pe"] = str(period_end)[:10]
    rows = tenant_db.fetch_all(
        f"""
        SELECT gl.account_code,
               COALESCE(SUM(gl.debit_usd), 0) AS dr,
               COALESCE(SUM(gl.credit_usd), 0) AS cr
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        WHERE {' AND '.join(clauses)}
        GROUP BY gl.account_code
        """,
        params,
    )
    by_acct = {r["account_code"]: (_money(r["dr"]), _money(r["cr"])) for r in rows}
    input_vat = by_acct.get("1200", (Decimal("0"), Decimal("0")))[0] - by_acct.get("1200", (Decimal("0"), Decimal("0")))[1]
    output_vat = by_acct.get("2100", (Decimal("0"), Decimal("0")))[1] - by_acct.get("2100", (Decimal("0"), Decimal("0")))[0]
    wht_payable = by_acct.get("2110", (Decimal("0"), Decimal("0")))[1] - by_acct.get("2110", (Decimal("0"), Decimal("0")))[0]
    net_vat_payable = _money(output_vat - input_vat)
    return {
        "period_start": period_start,
        "period_end": period_end,
        "input_vat_receivable_usd": _money_float(input_vat),
        "output_vat_payable_usd": _money_float(output_vat),
        "net_vat_payable_usd": _money_float(net_vat_payable),
        "withholding_tax_payable_usd": _money_float(wht_payable),
        "total_tax_liability_usd": _money_float(net_vat_payable + wht_payable),
    }


# ---------------------------------------------------------------------------
# 6. Cash & Bank Reconciliation
# ---------------------------------------------------------------------------

def import_bank_statement_lines(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    lines: list[Mapping[str, Any]],
    gl_account_code: str = "1010",
    bank_account_id: Optional[str] = None,
) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    if not lines:
        raise ServiceError(400, "At least one bank statement line is required.")
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    inserted_ids: list[str] = []
    for ln in lines:
        stmt_date = str(ln.get("statement_date") or _today_iso())[:10]
        amt_usd = _money(ln.get("amount_usd", 0))
        amt_orig = _money(ln.get("amount_orig")) if ln.get("amount_orig") is not None else amt_usd
        lid = str(uuid.uuid4())
        tenant_db.execute(
            """
            INSERT INTO bank_statement_lines (
                id, bank_account_id, gl_account_code, statement_date, value_date,
                reference_no, description, currency, amount_orig, amount_usd,
                match_status, imported_by
            ) VALUES (
                :id, :baid, :gl, :sd, :vd, :ref, :desc, :cur, :ao, :au, 'unmatched', :imp
            )
            """,
            {
                "id": lid,
                "baid": bank_account_id,
                "gl": gl_account_code,
                "sd": stmt_date,
                "vd": str(ln.get("value_date") or stmt_date)[:10],
                "ref": str(ln.get("reference_no") or "").strip() or None,
                "desc": str(ln.get("description") or "").strip(),
                "cur": str(ln.get("currency") or "USD").strip().upper(),
                "ao": str(amt_orig),
                "au": str(amt_usd),
                "imp": actor_email,
            },
        )
        inserted_ids.append(lid)
    tenant_db.commit()
    return {"imported_count": len(inserted_ids), "line_ids": inserted_ids}


def auto_match_bank_statement_lines(
    tenant_db: DBAdapter,
    *,
    gl_account_code: str = "1010",
) -> dict[str, Any]:
    """Automatically matches unmatched bank statement lines against confirmed invoice_payments."""
    ensure_accounting_schema(tenant_db)
    unmatched = tenant_db.fetch_all(
        "SELECT * FROM bank_statement_lines WHERE gl_account_code = :gl AND match_status = 'unmatched'",
        {"gl": gl_account_code},
    )
    matched_count = 0
    for st in unmatched:
        ref = str(st.get("reference_no") or "").strip().lower()
        amt = _money(st.get("amount_usd", 0))
        expected_type = "client" if amt >= 0 else "subcontractor"
        abs_amt = abs(amt)
        pay = None
        if ref:
            pay = tenant_db.fetch_one(
                """
                SELECT id, amount_usd, amount_usd_equivalent, invoice_type
                FROM invoice_payments
                WHERE status = 'confirmed'
                  AND invoice_type = :it
                  AND (lower(COALESCE(transfer_ref, '')) = :ref OR lower(COALESCE(reference_no, '')) = :ref)
                  AND id NOT IN (
                      SELECT matched_payment_id FROM bank_statement_lines WHERE matched_payment_id IS NOT NULL
                  )
                LIMIT 1
                """,
                {"it": expected_type, "ref": ref},
            )
        if pay:
            pay_amt = _money(pay.get("amount_usd_equivalent") or pay.get("amount_usd") or 0)
            if abs(pay_amt - abs_amt) <= Decimal("0.01"):
                je = tenant_db.fetch_one(
                    "SELECT id FROM gl_journal_entries WHERE reference_type = 'invoice_payment' AND reference_id = :pid LIMIT 1",
                    {"pid": str(pay["id"])},
                )
                tenant_db.execute(
                    """
                    UPDATE bank_statement_lines
                    SET match_status = 'matched', matched_payment_id = :pid, matched_journal_id = :jid
                    WHERE id = :id
                    """,
                    {"pid": str(pay["id"]), "jid": str(je["id"]) if je else None, "id": st["id"]},
                )
                matched_count += 1
    tenant_db.commit()
    return {"checked": len(unmatched), "matched": matched_count}


def finalize_bank_reconciliation(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    statement_date: str,
    statement_ending_balance_usd: Any,
    gl_account_code: str = "1010",
    bank_account_id: Optional[str] = None,
    notes: Optional[str] = None,
) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    stmt_dt = str(statement_date)[:10]
    stmt_bal = _money(statement_ending_balance_usd)
    book_row = tenant_db.fetch_one(
        """
        SELECT COALESCE(SUM(gl.debit_usd - gl.credit_usd), 0) AS bal
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        WHERE je.status IN ('posted', 'reversed')
          AND gl.account_code = :gl
          AND je.entry_date <= :dt
        """,
        {"gl": gl_account_code, "dt": stmt_dt},
    )
    book_bal = _money((book_row or {}).get("bal", 0))
    diff = _money(stmt_bal - book_bal)
    rec_id = str(uuid.uuid4())
    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    status = "finalized" if diff == Decimal("0.00") else "draft"

    tenant_db.execute(
        """
        INSERT INTO bank_reconciliations (
            id, bank_account_id, gl_account_code, statement_date,
            statement_ending_balance_usd, book_balance_usd, unreconciled_difference_usd,
            status, reconciled_by, finalized_at, notes
        ) VALUES (
            :id, :baid, :gl, :sd, :sb, :bb, :diff, :st, :by, :fin, :notes
        )
        """,
        {
            "id": rec_id,
            "baid": bank_account_id,
            "gl": gl_account_code,
            "sd": stmt_dt,
            "sb": str(stmt_bal),
            "bb": str(book_bal),
            "diff": str(diff),
            "st": status,
            "by": actor_email,
            "fin": _now_iso() if status == "finalized" else None,
            "notes": notes,
        },
    )
    if status == "finalized":
        tenant_db.execute(
            """
            UPDATE bank_statement_lines
            SET match_status = 'reconciled', reconciliation_id = :rid
            WHERE gl_account_code = :gl AND match_status = 'matched' AND statement_date <= :dt
            """,
            {"rid": rec_id, "gl": gl_account_code, "dt": stmt_dt},
        )
    tenant_db.commit()
    return tenant_db.fetch_one("SELECT * FROM bank_reconciliations WHERE id = :id", {"id": rec_id}) or {}


def list_bank_reconciliations(tenant_db: DBAdapter, *, gl_account_code: str = "1010") -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    recs = tenant_db.fetch_all(
        "SELECT * FROM bank_reconciliations WHERE gl_account_code = :gl ORDER BY statement_date DESC, created_at DESC",
        {"gl": gl_account_code},
    )
    lines = tenant_db.fetch_all(
        "SELECT * FROM bank_statement_lines WHERE gl_account_code = :gl ORDER BY statement_date DESC, created_at DESC LIMIT 200",
        {"gl": gl_account_code},
    )
    return {"reconciliations": recs, "statement_lines": lines}


# ---------------------------------------------------------------------------
# 7. IAS 21 Period-End Foreign Currency Revaluation
# ---------------------------------------------------------------------------

def run_ias21_fx_revaluation(
    tenant_db: DBAdapter,
    master_db: Optional[DBAdapter],
    *,
    actor: Mapping[str, Any],
    as_of_date: str,
    fx_regime: str = "STANDARD",
    closing_rates_override: Optional[Mapping[str, Any]] = None,
) -> dict[str, Any]:
    """
    Revalues all open foreign-currency AR (client_invoices) and AP (subcontractor_invoices)
    monetary balances at closing FX rates per IAS 21, posting unrealized FX Gain (4100) /
    Loss (5300) into the General Ledger.
    """
    ensure_accounting_schema(tenant_db)
    clean_date = str(as_of_date)[:10]
    period = clean_date[:7]
    dc_svc.assert_period_open(tenant_db, period)
    regime = str(fx_regime or "STANDARD").strip().upper()

    fx_payload = dc_svc.get_current_fx_rates(master_db, tenant_db)
    rate_table = fx_payload.get("rates_map") or fx_payload.get("rates") or {}
    closing_rates: dict[str, Decimal] = {}
    if isinstance(rate_table, Mapping):
        for k, v in rate_table.items():
            if isinstance(v, Mapping) and v.get("rate_to_usd"):
                closing_rates[str(k).upper()] = _fx(v["rate_to_usd"])
            elif isinstance(v, (int, float, Decimal, str)):
                try:
                    closing_rates[str(k).upper()] = _fx(v)
                except Exception:
                    pass
    elif isinstance(rate_table, list):
        for row in rate_table:
            if isinstance(row, Mapping) and row.get("rate_to_usd"):
                qc = str(row.get("quote_currency") or row.get("currency") or "").upper()
                rg = str(row.get("fx_regime") or "STANDARD").upper()
                if qc:
                    closing_rates[f"{qc}:{rg}"] = _fx(row["rate_to_usd"])
    if closing_rates_override:
        for k, v in closing_rates_override.items():
            closing_rates[str(k).upper()] = _fx(v)

    def _lookup_closing(cur: str, reg: str) -> Decimal:
        for key in (f"{cur}:{reg}", f"{cur}:{regime}", f"{cur}:STANDARD", cur):
            if key in closing_rates and closing_rates[key] > Decimal("0"):
                return closing_rates[key]
        raise ServiceError(400, f"No closing FX rate available for currency '{cur}' (regime '{reg}').")

    ar_open = tenant_db.fetch_all(
        """
        SELECT id, invoice_no, client_id, currency, fx_regime, fx_rate_to_usd,
               total_usd, paid_usd, amount_original
        FROM client_invoices
        WHERE deleted_at IS NULL
          AND status IN ('issued', 'partially_paid', 'overdue')
          AND upper(currency) <> 'USD'
        """
    )
    ap_open = tenant_db.fetch_all(
        """
        SELECT id, invoice_no, subcontractor_id, currency, fx_regime, fx_rate_to_usd,
               total_usd, paid_usd, amount_original
        FROM subcontractor_invoices
        WHERE deleted_at IS NULL
          AND status IN ('approved', 'partially_paid')
          AND upper(currency) <> 'USD'
        """
    )

    lines: list[dict[str, Any]] = []
    total_gain = Decimal("0.00")
    total_loss = Decimal("0.00")
    used_rates: dict[str, str] = {}

    for inv in ar_open:
        open_usd = _money(_d(inv["total_usd"]) - _d(inv["paid_usd"]))
        if open_usd <= Decimal("0.00"):
            continue
        cur = str(inv["currency"]).upper()
        reg = str(inv.get("fx_regime") or regime).upper()
        book_rate = _fx(inv.get("fx_rate_to_usd") or 1)
        close_rate = _lookup_closing(cur, reg)
        used_rates[f"{cur}:{reg}"] = str(close_rate)
        open_orig = _money(open_usd * book_rate)
        revalued_usd = _money(open_orig / close_rate)
        delta = _money(revalued_usd - open_usd)  # >0 = AR asset rose in USD -> FX Gain
        if delta > Decimal("0.00"):
            total_gain += delta
            lines.append({"account_code": "1100", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": delta, "credit_usd": Decimal("0.00"), "description": f"IAS 21 AR Reval Gain {inv['invoice_no']} ({cur} {book_rate}->{close_rate})"})
            lines.append({"account_code": "4100", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": Decimal("0.00"), "credit_usd": delta, "description": f"IAS 21 Unrealized FX Gain {inv['invoice_no']}"})
        elif delta < Decimal("0.00"):
            loss = abs(delta)
            total_loss += loss
            lines.append({"account_code": "5300", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": loss, "credit_usd": Decimal("0.00"), "description": f"IAS 21 Unrealized FX Loss {inv['invoice_no']}"})
            lines.append({"account_code": "1100", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": Decimal("0.00"), "credit_usd": loss, "description": f"IAS 21 AR Reval Loss {inv['invoice_no']} ({cur} {book_rate}->{close_rate})"})

    for inv in ap_open:
        open_usd = _money(_d(inv["total_usd"]) - _d(inv["paid_usd"]))
        if open_usd <= Decimal("0.00"):
            continue
        cur = str(inv["currency"]).upper()
        reg = str(inv.get("fx_regime") or regime).upper()
        book_rate = _fx(inv.get("fx_rate_to_usd") or 1)
        close_rate = _lookup_closing(cur, reg)
        used_rates[f"{cur}:{reg}"] = str(close_rate)
        open_orig = _money(open_usd * book_rate)
        revalued_usd = _money(open_orig / close_rate)
        delta = _money(revalued_usd - open_usd)  # >0 = AP liability rose in USD -> FX Loss
        if delta > Decimal("0.00"):
            total_loss += delta
            lines.append({"account_code": "5300", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": delta, "credit_usd": Decimal("0.00"), "description": f"IAS 21 AP Reval Loss {inv['invoice_no']}"})
            lines.append({"account_code": "2000", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": Decimal("0.00"), "credit_usd": delta, "description": f"IAS 21 AP Reval Liability Adj {inv['invoice_no']}"})
        elif delta < Decimal("0.00"):
            gain = abs(delta)
            total_gain += gain
            lines.append({"account_code": "2000", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": gain, "credit_usd": Decimal("0.00"), "description": f"IAS 21 AP Reval Gain {inv['invoice_no']}"})
            lines.append({"account_code": "4100", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": Decimal("0.00"), "credit_usd": gain, "description": f"IAS 21 Unrealized FX Gain {inv['invoice_no']}"})

    je = None
    if lines:
        je = post_journal_entry(
            tenant_db,
            actor=actor,
            entry_date=clean_date,
            description=f"IAS 21 Foreign Currency Revaluation — {period} ({regime})",
            lines=lines,
            entry_type="fx_revaluation",
            reference_type="fx_revaluation",
            reference_id=f"{period}:{regime}:{clean_date}",
            fx_regime=regime,
        )

    run_id = str(uuid.uuid4())
    net_impact = _money(total_gain - total_loss)
    tenant_db.execute(
        """
        INSERT INTO fx_revaluation_runs (
            id, period_yyyy_mm, as_of_date, fx_regime, rates_json,
            total_gain_usd, total_loss_usd, net_fx_impact_usd, journal_id, created_by
        ) VALUES (
            :id, :p, :dt, :reg, :rj, :g, :l, :net, :jid, :by
        )
        """,
        {
            "id": run_id,
            "p": period,
            "dt": clean_date,
            "reg": regime,
            "rj": json.dumps(used_rates),
            "g": str(total_gain),
            "l": str(total_loss),
            "net": str(net_impact),
            "jid": je["id"] if je else None,
            "by": str(actor.get("email") or actor.get("sub") or "admin"),
        },
    )
    tenant_db.commit()
    return {
        "revaluation_id": run_id,
        "period": period,
        "as_of_date": clean_date,
        "fx_regime": regime,
        "rates_used": used_rates,
        "total_gain_usd": _money_float(total_gain),
        "total_loss_usd": _money_float(total_loss),
        "net_fx_impact_usd": _money_float(net_impact),
        "journal_entry": je,
    }


# ---------------------------------------------------------------------------
# 8. Statutory Financial Statements (Trial Balance, IAS 1 IS/BS, IAS 7 CF, Aging)
# ---------------------------------------------------------------------------

def get_trial_balance(
    tenant_db: DBAdapter,
    *,
    as_of_date: Optional[str] = None,
    period_start: Optional[str] = None,
    period_end: Optional[str] = None,
) -> dict[str, Any]:
    ensure_accounting_schema(tenant_db)
    clauses = ["je.status IN ('posted', 'reversed')"]
    params: dict[str, Any] = {}
    if as_of_date:
        clauses.append("je.entry_date <= :aod")
        params["aod"] = str(as_of_date)[:10]
    if period_start:
        clauses.append("je.entry_date >= :ps")
        params["ps"] = str(period_start)[:10]
    if period_end:
        clauses.append("je.entry_date <= :pe")
        params["pe"] = str(period_end)[:10]

    rows = tenant_db.fetch_all(
        f"""
        SELECT a.code, a.name, a.name_ar, a.account_type, a.normal_balance,
               COALESCE(SUM(gl.debit_usd), 0) AS total_debit,
               COALESCE(SUM(gl.credit_usd), 0) AS total_credit
        FROM gl_accounts a
        LEFT JOIN gl_journal_lines gl ON gl.account_code = a.code
        LEFT JOIN gl_journal_entries je ON je.id = gl.journal_id AND {' AND '.join(clauses)}
        GROUP BY a.code, a.name, a.name_ar, a.account_type, a.normal_balance
        ORDER BY a.code ASC
        """,
        params,
    )
    # Wait: LEFT JOIN with filter in ON works cleanly, but ensure unjoined lines with non-matching je are excluded!
    # Run explicit inner aggregation for accuracy across SQLite & PostgreSQL:
    agg_rows = tenant_db.fetch_all(
        f"""
        SELECT gl.account_code,
               COALESCE(SUM(gl.debit_usd), 0) AS total_debit,
               COALESCE(SUM(gl.credit_usd), 0) AS total_credit
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        WHERE {' AND '.join(clauses)}
        GROUP BY gl.account_code
        """,
        params,
    )
    agg_map = {r["account_code"]: (_money(r["total_debit"]), _money(r["total_credit"])) for r in agg_rows}
    accounts = tenant_db.fetch_all("SELECT code, name, name_ar, account_type, normal_balance FROM gl_accounts ORDER BY code ASC")

    tb_lines: list[dict[str, Any]] = []
    sum_dr = Decimal("0.00")
    sum_cr = Decimal("0.00")
    sum_bal_dr = Decimal("0.00")
    sum_bal_cr = Decimal("0.00")

    for a in accounts:
        dr, cr = agg_map.get(a["code"], (Decimal("0.00"), Decimal("0.00")))
        if dr == Decimal("0.00") and cr == Decimal("0.00"):
            continue
        net = dr - cr
        bal_dr = net if net > 0 else Decimal("0.00")
        bal_cr = abs(net) if net < 0 else Decimal("0.00")
        sum_dr += dr
        sum_cr += cr
        sum_bal_dr += bal_dr
        sum_bal_cr += bal_cr
        tb_lines.append(
            {
                "account_code": a["code"],
                "account_name": a["name"],
                "account_name_ar": a.get("name_ar"),
                "account_type": a["account_type"],
                "normal_balance": a["normal_balance"],
                "period_debit_usd": _money_float(dr),
                "period_credit_usd": _money_float(cr),
                "closing_debit_usd": _money_float(bal_dr),
                "closing_credit_usd": _money_float(bal_cr),
            }
        )

    return {
        "as_of_date": as_of_date or period_end or _today_iso(),
        "period_start": period_start,
        "period_end": period_end,
        "lines": tb_lines,
        "total_debit_usd": _money_float(sum_dr),
        "total_credit_usd": _money_float(sum_cr),
        "closing_debit_total_usd": _money_float(sum_bal_dr),
        "closing_credit_total_usd": _money_float(sum_bal_cr),
        "balanced": (sum_dr == sum_cr) and (sum_bal_dr == sum_bal_cr),
    }


def get_income_statement_ias1(
    tenant_db: DBAdapter,
    *,
    period_start: str,
    period_end: str,
) -> dict[str, Any]:
    """IAS 1 Statement of Profit or Loss (Revenue, COGS, Gross Profit, OpEx, FX, Net Income)."""
    ensure_accounting_schema(tenant_db)
    rows = tenant_db.fetch_all(
        """
        SELECT a.code, a.name, a.account_type,
               COALESCE(SUM(gl.debit_usd), 0) AS dr,
               COALESCE(SUM(gl.credit_usd), 0) AS cr
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed')
          AND je.entry_type <> 'closing'
          AND je.entry_date >= :ps
          AND je.entry_date <= :pe
          AND a.account_type IN ('revenue', 'expense')
        GROUP BY a.code, a.name, a.account_type
        ORDER BY a.code ASC
        """,
        {"ps": str(period_start)[:10], "pe": str(period_end)[:10]},
    )
    revenue_lines: list[dict[str, Any]] = []
    cogs_lines: list[dict[str, Any]] = []
    opex_lines: list[dict[str, Any]] = []
    total_rev = Decimal("0.00")
    total_cogs = Decimal("0.00")
    total_opex = Decimal("0.00")

    for r in rows:
        dr, cr = _money(r["dr"]), _money(r["cr"])
        if r["account_type"] == "revenue":
            amt = _money(cr - dr)
            total_rev += amt
            revenue_lines.append({"account_code": r["code"], "account_name": r["name"], "amount_usd": _money_float(amt)})
        else:
            amt = _money(dr - cr)
            item = {"account_code": r["code"], "account_name": r["name"], "amount_usd": _money_float(amt)}
            if str(r["code"]).startswith("50"):
                total_cogs += amt
                cogs_lines.append(item)
            else:
                total_opex += amt
                opex_lines.append(item)

    gross_profit = _money(total_rev - total_cogs)
    net_income = _money(gross_profit - total_opex)
    return {
        "standard": "IAS 1",
        "statement": "Income Statement (Profit & Loss)",
        "period_start": str(period_start)[:10],
        "period_end": str(period_end)[:10],
        "revenue": revenue_lines,
        "total_revenue_usd": _money_float(total_rev),
        "cost_of_services": cogs_lines,
        "total_cost_of_services_usd": _money_float(total_cogs),
        "gross_profit_usd": _money_float(gross_profit),
        "operating_and_other_expenses": opex_lines,
        "total_operating_expenses_usd": _money_float(total_opex),
        "net_income_usd": _money_float(net_income),
    }


def get_balance_sheet_ias1(
    tenant_db: DBAdapter,
    *,
    as_of_date: str,
) -> dict[str, Any]:
    """IAS 1 Statement of Financial Position verifying Assets == Liabilities + Equity."""
    ensure_accounting_schema(tenant_db)
    dt = str(as_of_date)[:10]
    rows = tenant_db.fetch_all(
        """
        SELECT a.code, a.name, a.account_type, a.normal_balance,
               COALESCE(SUM(gl.debit_usd), 0) AS dr,
               COALESCE(SUM(gl.credit_usd), 0) AS cr
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed') AND je.entry_date <= :dt
        GROUP BY a.code, a.name, a.account_type, a.normal_balance
        ORDER BY a.code ASC
        """,
        {"dt": dt},
    )
    assets: list[dict[str, Any]] = []
    liabilities: list[dict[str, Any]] = []
    equity: list[dict[str, Any]] = []
    total_assets = Decimal("0.00")
    total_liabilities = Decimal("0.00")
    total_equity = Decimal("0.00")
    unclosed_net_income = Decimal("0.00")

    for r in rows:
        dr, cr = _money(r["dr"]), _money(r["cr"])
        atype = r["account_type"]
        if atype == "asset":
            bal = _money(dr - cr)
            total_assets += bal
            assets.append({"account_code": r["code"], "account_name": r["name"], "balance_usd": _money_float(bal)})
        elif atype == "liability":
            bal = _money(cr - dr)
            total_liabilities += bal
            liabilities.append({"account_code": r["code"], "account_name": r["name"], "balance_usd": _money_float(bal)})
        elif atype == "equity":
            bal = _money(cr - dr)
            total_equity += bal
            equity.append({"account_code": r["code"], "account_name": r["name"], "balance_usd": _money_float(bal)})
        elif atype == "revenue":
            unclosed_net_income += _money(cr - dr)
        elif atype == "expense":
            unclosed_net_income -= _money(dr - cr)

    if unclosed_net_income != Decimal("0.00"):
        equity.append(
            {
                "account_code": "3200",
                "account_name": "Current Year Unclosed Net Income",
                "balance_usd": _money_float(unclosed_net_income),
            }
        )
        total_equity += unclosed_net_income

    tot_liab_eq = _money(total_liabilities + total_equity)
    return {
        "standard": "IAS 1",
        "statement": "Balance Sheet (Statement of Financial Position)",
        "as_of_date": dt,
        "assets": assets,
        "total_assets_usd": _money_float(total_assets),
        "liabilities": liabilities,
        "total_liabilities_usd": _money_float(total_liabilities),
        "equity": equity,
        "total_equity_usd": _money_float(total_equity),
        "total_liabilities_and_equity_usd": _money_float(tot_liab_eq),
        "balanced": total_assets == tot_liab_eq,
    }


def get_cash_flow_statement_ias7(
    tenant_db: DBAdapter,
    *,
    period_start: str,
    period_end: str,
) -> dict[str, Any]:
    """IAS 7 Direct-Method Statement of Cash Flows across Cash, Bank & Local Wallets (1000/1010/1020)."""
    ensure_accounting_schema(tenant_db)
    ps, pe = str(period_start)[:10], str(period_end)[:10]

    open_row = tenant_db.fetch_one(
        """
        SELECT COALESCE(SUM(gl.debit_usd - gl.credit_usd), 0) AS bal
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed')
          AND a.cash_flow_category = 'cash_equivalent'
          AND je.entry_date < :ps
        """,
        {"ps": ps},
    )
    opening_cash = _money((open_row or {}).get("bal", 0))

    # Inspect every posted journal touching a cash_equivalent account during [ps, pe]
    cash_jes = tenant_db.fetch_all(
        """
        SELECT DISTINCT je.id, je.entry_type
        FROM gl_journal_entries je
        JOIN gl_journal_lines gl ON gl.journal_id = je.id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed')
          AND a.cash_flow_category = 'cash_equivalent'
          AND je.entry_date >= :ps AND je.entry_date <= :pe
        """,
        {"ps": ps, "pe": pe},
    )

    operating = Decimal("0.00")
    investing = Decimal("0.00")
    financing = Decimal("0.00")

    for cj in cash_jes:
        lines = tenant_db.fetch_all(
            """
            SELECT gl.debit_usd, gl.credit_usd, a.cash_flow_category
            FROM gl_journal_lines gl
            JOIN gl_accounts a ON a.code = gl.account_code
            WHERE gl.journal_id = :jid
            """,
            {"jid": cj["id"]},
        )
        net_cash_delta = sum((_money(l["debit_usd"]) - _money(l["credit_usd"]) for l in lines if l["cash_flow_category"] == "cash_equivalent"), Decimal("0.00"))
        if net_cash_delta == Decimal("0.00"):
            continue
        non_cash_cats = {l["cash_flow_category"] for l in lines if l["cash_flow_category"] != "cash_equivalent"}
        if "investing" in non_cash_cats:
            investing += net_cash_delta
        elif "financing" in non_cash_cats:
            financing += net_cash_delta
        else:
            operating += net_cash_delta

    net_change = _money(operating + investing + financing)
    closing_cash = _money(opening_cash + net_change)
    return {
        "standard": "IAS 7",
        "statement": "Statement of Cash Flows",
        "period_start": ps,
        "period_end": pe,
        "opening_cash_and_equivalents_usd": _money_float(opening_cash),
        "operating_cash_flow_usd": _money_float(operating),
        "investing_cash_flow_usd": _money_float(investing),
        "financing_cash_flow_usd": _money_float(financing),
        "net_change_in_cash_usd": _money_float(net_change),
        "closing_cash_and_equivalents_usd": _money_float(closing_cash),
    }


def get_ar_ap_aging_report(tenant_db: DBAdapter, *, as_of_date: Optional[str] = None) -> dict[str, Any]:
    """Standard 0-30 / 31-60 / 61-90 / 90+ days AR & AP Aging Schedule."""
    ref_str = str(as_of_date or _today_iso())[:10]
    ref_dt = date.fromisoformat(ref_str)

    def _bucketize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        buckets = {
            "current": Decimal("0.00"),
            "days_1_30": Decimal("0.00"),
            "days_31_60": Decimal("0.00"),
            "days_61_90": Decimal("0.00"),
            "days_90_plus": Decimal("0.00"),
        }
        items: list[dict[str, Any]] = []
        for r in rows:
            bal = _money(_d(r.get("total_usd", 0)) - _d(r.get("paid_usd", 0)))
            if bal <= Decimal("0.00"):
                continue
            due_str = str(r.get("due_date") or r.get("period_end") or ref_str)[:10]
            days_past = (ref_dt - date.fromisoformat(due_str)).days
            if days_past <= 0:
                b = "current"
            elif days_past <= 30:
                b = "days_1_30"
            elif days_past <= 60:
                b = "days_31_60"
            elif days_past <= 90:
                b = "days_61_90"
            else:
                b = "days_90_plus"
            buckets[b] += bal
            items.append(
                {
                    "invoice_id": str(r["id"]),
                    "invoice_no": r["invoice_no"],
                    "due_date": due_str,
                    "days_past_due": max(0, days_past),
                    "bucket": b,
                    "open_balance_usd": _money_float(bal),
                }
            )
        total = sum(buckets.values(), Decimal("0.00"))
        return {
            "buckets": {k: _money_float(v) for k, v in buckets.items()},
            "total_open_usd": _money_float(total),
            "invoices": items,
        }

    ar_rows = tenant_db.fetch_all(
        """
        SELECT id, invoice_no, due_date, period_end, total_usd, paid_usd
        FROM client_invoices
        WHERE deleted_at IS NULL AND status IN ('issued', 'partially_paid', 'overdue')
        """
    )
    ap_rows = tenant_db.fetch_all(
        """
        SELECT id, invoice_no, due_date, period_end, total_usd, paid_usd
        FROM subcontractor_invoices
        WHERE deleted_at IS NULL AND status IN ('approved', 'partially_paid')
        """
    )
    return {
        "as_of_date": ref_str,
        "accounts_receivable": _bucketize(ar_rows),
        "accounts_payable": _bucketize(ap_rows),
    }


# ---------------------------------------------------------------------------
# 9. Year-End Fiscal Close & Retained Earnings Rollup
# ---------------------------------------------------------------------------

def close_fiscal_year(
    tenant_db: DBAdapter,
    *,
    year_code: str,
    actor: Mapping[str, Any],
    reason: str = "Year-end P&L close to Retained Earnings",
) -> dict[str, Any]:
    """
    Closes all Revenue (4xxx) and Expense (5xxx) accounts for `year_code` into
    3100 Retained Earnings via an atomic balanced closing journal entry and locks
    the fiscal year.
    """
    ensure_accounting_schema(tenant_db)
    yc = str(year_code).strip()
    fy = tenant_db.fetch_one("SELECT * FROM fiscal_years WHERE year_code = :yc", {"yc": yc})
    if not fy:
        if len(yc) == 4 and yc.isdigit():
            tenant_db.execute(
                "INSERT INTO fiscal_years (year_code, start_date, end_date, status) VALUES (:yc, :sd, :ed, 'open')",
                {"yc": yc, "sd": f"{yc}-01-01", "ed": f"{yc}-12-31"},
            )
            fy = tenant_db.fetch_one("SELECT * FROM fiscal_years WHERE year_code = :yc", {"yc": yc})
        else:
            raise ServiceError(404, f"Fiscal year '{yc}' not found.")
    if str(fy["status"]) == "closed":
        raise ServiceError(409, f"Fiscal year '{yc}' is already closed.")

    start_dt, end_dt = str(fy["start_date"])[:10], str(fy["end_date"])[:10]
    rows = tenant_db.fetch_all(
        """
        SELECT a.code, a.name, a.account_type,
               COALESCE(SUM(gl.debit_usd), 0) AS dr,
               COALESCE(SUM(gl.credit_usd), 0) AS cr
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed')
          AND je.entry_date >= :sd AND je.entry_date <= :ed
          AND a.account_type IN ('revenue', 'expense')
        GROUP BY a.code, a.name, a.account_type
        ORDER BY a.code ASC
        """,
        {"sd": start_dt, "ed": end_dt},
    )

    closing_lines: list[dict[str, Any]] = []
    net_income = Decimal("0.00")
    for r in rows:
        dr, cr = _money(r["dr"]), _money(r["cr"])
        if r["account_type"] == "revenue":
            bal = _money(cr - dr)
            if bal > 0:
                closing_lines.append({"account_code": r["code"], "debit_usd": bal, "credit_usd": Decimal("0.00"), "description": f"Close {r['code']} {r['name']} FY{yc}"})
                net_income += bal
            elif bal < 0:
                closing_lines.append({"account_code": r["code"], "debit_usd": Decimal("0.00"), "credit_usd": abs(bal), "description": f"Close {r['code']} {r['name']} FY{yc}"})
                net_income += bal
        else:
            bal = _money(dr - cr)
            if bal > 0:
                closing_lines.append({"account_code": r["code"], "debit_usd": Decimal("0.00"), "credit_usd": bal, "description": f"Close {r['code']} {r['name']} FY{yc}"})
                net_income -= bal
            elif bal < 0:
                closing_lines.append({"account_code": r["code"], "debit_usd": abs(bal), "credit_usd": Decimal("0.00"), "description": f"Close {r['code']} {r['name']} FY{yc}"})
                net_income -= bal

    closing_je = None
    if closing_lines:
        if net_income > Decimal("0.00"):
            closing_lines.append({"account_code": "3100", "debit_usd": Decimal("0.00"), "credit_usd": net_income, "description": f"Transfer FY{yc} Net Income to Retained Earnings"})
        elif net_income < Decimal("0.00"):
            closing_lines.append({"account_code": "3100", "debit_usd": abs(net_income), "credit_usd": Decimal("0.00"), "description": f"Transfer FY{yc} Net Loss to Retained Earnings"})

        closing_je = post_journal_entry(
            tenant_db,
            actor=actor,
            entry_date=end_dt,
            description=f"Year-End Closing Entry FY{yc}: {reason}",
            lines=closing_lines,
            entry_type="closing",
            reference_type="fiscal_year_close",
            reference_id=yc,
            allow_closed_period=True,
        )

    actor_email = str(actor.get("email") or actor.get("sub") or "admin")
    tenant_db.execute(
        """
        UPDATE fiscal_years
        SET status = 'closed', closed_by = :by, closed_at = :now,
            closing_journal_id = :jid, retained_earnings_net_usd = :net
        WHERE year_code = :yc
        """,
        {
            "by": actor_email,
            "now": _now_iso(),
            "jid": closing_je["id"] if closing_je else None,
            "net": str(net_income),
            "yc": yc,
        },
    )
    tenant_db.commit()
    post_closing_tb = get_trial_balance(tenant_db, as_of_date=end_dt)
    return {
        "year_code": yc,
        "status": "closed",
        "retained_earnings_net_usd": _money_float(net_income),
        "closing_journal": closing_je,
        "post_closing_trial_balance": post_closing_tb,
    }
