"""
Enterprise Accounting Core, Full Sub-Ledger Accounts & Double-Entry General Ledger Engine.

Implements:
- Canonical IFRS Chart of Accounts (`gl_accounts`) for Water-Trucking ERP:
    1100 Cash & Bank, 1200 AR — Clients (Control), 1210 Accrued/Unbilled Revenue,
    1250 Subcontractor Advances Receivable, 1260 Client Retentions Receivable,
    2100 AP — Subcontractors (Control), 2110 AP — Water Sources (Control),
    2120 Accrued Subcontractor Costs, 4100 Water Trucking Service Revenue,
    5100 Subcontractor Trucking Cost, 5110 Water Source Cost,
    5200 Operational Deductions & Adjustments (+ VAT/WHT/Equity/FX accounts).
- Strict Decimal (2dp, ROUND_HALF_UP) Double-Entry General Ledger (`gl_journal_entries`,
  `gl_journal_lines`) with DB CHECK constraints, PostgreSQL immutability triggers,
  period-lock enforcement (409), and immutable contra-entry reversals.
- Full Debit & Credit Sub-Ledger Accounts (`party_ledger_entries`, `credit_debit_notes`,
  `party_payments`) for Clients, Subcontractors, and Water Sources, with FIFO Aging
  Buckets (current, 1_30, 31_60, 61_90, 90_plus) and live GL <-> Sub-Ledger Control
  Reconciliation.
- End-to-End Automated Posting Hooks for F-09 Client Invoices, Client Receipts,
  Subcontractor Payment Certificates, Subcontractor Payouts/Advances/Advance Offsets,
  Water Source m3 Charges & Payouts, and Credit/Debit Notes.
- Statutory Financial Statements (Trial Balance, IAS 1 Income Statement with per-Client
  Gross Margin breakdown, IAS 1 Balance Sheet, IAS 7 Cash Flow, VAT/WHT Summary,
  Bank Reconciliation, IAS 21 FX Revaluation, Year-End Fiscal Close).
- Tenant-Branded Bilingual EN/AR PDF (`fpdf2` + `DejaVuSans` + Arabic shaping) &
  UTF-8 BOM CSV exports for Statements of Account and IFRS Financial Statements.
"""

from __future__ import annotations

import csv
import io
import json
import os
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from typing import Any, Mapping, Optional

import data_control_service as dc_svc
from db_adapter import DBAdapter, ServiceError

MONEY_Q = Decimal("0.01")
FX_Q = Decimal("0.000001")

VALID_ACCOUNT_TYPES = {"asset", "liability", "equity", "revenue", "expense"}
VALID_NORMAL_BALANCES = {"debit", "credit"}
VALID_CF_CATEGORIES = {"operating", "investing", "financing", "cash_equivalent", "none"}
VALID_PARTY_TYPES = {"client", "subcontractor", "water_source"}
VALID_ENTRY_TYPES = {
    "manual",
    "ar_invoice",
    "ar_payment",
    "ap_certificate",
    "ap_payment",
    "water_source_charge",
    "water_source_payment",
    "credit_note",
    "debit_note",
    "advance",
    "advance_offset",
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

PARTY_CONTROL_ACCOUNT: dict[str, str] = {
    "client": "1200",
    "subcontractor": "2100",
    "water_source": "2110",
}

CONTROL_ACCOUNT_TO_PARTY: dict[str, str] = {
    "1200": "client",
    "2100": "subcontractor",
    "2110": "water_source",
}

PARTY_NORMAL_BALANCE: dict[str, str] = {
    "client": "debit",
    "subcontractor": "credit",
    "water_source": "credit",
}

SUBLEDGER_TRACKED_ACCOUNTS = {"1200", "1250", "1260", "2050", "2100", "2110"}

DEFAULT_COA: list[dict[str, Any]] = [
    {"code": "1000", "name": "Cash on Hand", "name_ar": "الصندوق والنقدية", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1010", "name": "Bank Accounts", "name_ar": "الحسابات البنكية الفرعية", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1020", "name": "Local Wallets & Exchange Houses", "name_ar": "المحافظ المحلية وشركات الصرافة", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1100", "name": "Cash & Bank", "name_ar": "النقدية والبنوك", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "cash_equivalent"},
    {"code": "1200", "name": "Accounts Receivable — Clients", "name_ar": "ذمم العملاء المدينة (حساب رقابي)", "account_type": "asset", "normal_balance": "debit", "is_control": True, "cash_flow_category": "operating"},
    {"code": "1210", "name": "Accrued / Unbilled Revenue", "name_ar": "إيرادات مستحقة غير مفوترة", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "1220", "name": "Input VAT Receivable", "name_ar": "ضريبة القيمة المضافة للمدخلات", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "1250", "name": "Subcontractor Advances Receivable", "name_ar": "سلف المقاولين من الباطن المدينة", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "1260", "name": "Client Retentions Receivable", "name_ar": "محتجزات الضمان لدى العملاء", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "1500", "name": "Fleet & Equipment (PP&E)", "name_ar": "الأسطول والمعدات (أصول ثابتة)", "account_type": "asset", "normal_balance": "debit", "is_control": False, "cash_flow_category": "investing"},
    {"code": "1590", "name": "Accumulated Depreciation", "name_ar": "مجمع الإهلاك", "account_type": "asset", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2050", "name": "Retention Payable", "name_ar": "محتجزات الضمان الدائنة", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2100", "name": "Accounts Payable — Subcontractors", "name_ar": "ذمم المقاولين من الباطن الدائنة (حساب رقابي)", "account_type": "liability", "normal_balance": "credit", "is_control": True, "cash_flow_category": "operating"},
    {"code": "2110", "name": "Accounts Payable — Water Sources", "name_ar": "ذمم مصادر المياه الدائنة (حساب رقابي)", "account_type": "liability", "normal_balance": "credit", "is_control": True, "cash_flow_category": "operating"},
    {"code": "2120", "name": "Accrued Subcontractor Costs", "name_ar": "تكاليف مقاولين مستحقة", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2200", "name": "Output VAT Payable", "name_ar": "ضريبة القيمة المضافة للمخرجات", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "2210", "name": "Withholding Tax (WHT) Payable", "name_ar": "ضريبة الاستقطاع الدائنة", "account_type": "liability", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "3000", "name": "Share Capital / Owner Equity", "name_ar": "رأس المال وحقوق الملكية", "account_type": "equity", "normal_balance": "credit", "is_control": False, "cash_flow_category": "financing"},
    {"code": "3100", "name": "Retained Earnings", "name_ar": "الأرباح المحتجزة", "account_type": "equity", "normal_balance": "credit", "is_control": False, "cash_flow_category": "none"},
    {"code": "3200", "name": "Current Year Earnings", "name_ar": "أرباح وخسائر العام الجاري", "account_type": "equity", "normal_balance": "credit", "is_control": False, "cash_flow_category": "none"},
    {"code": "4100", "name": "Water Trucking Service Revenue", "name_ar": "إيرادات خدمات نقل المياه", "account_type": "revenue", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "4200", "name": "Foreign Exchange Gain", "name_ar": "أرباح فروقات العملة", "account_type": "revenue", "normal_balance": "credit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5100", "name": "Subcontractor Trucking Cost", "name_ar": "تكلفة نقل المقاولين من الباطن", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5110", "name": "Water Source Cost", "name_ar": "تكلفة مصادر المياه", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5200", "name": "Operational Deductions & Adjustments", "name_ar": "الخصومات والتسويات التشغيلية", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5250", "name": "Operating & Administrative Expenses", "name_ar": "المصروفات التشغيلية والإدارية", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5280", "name": "Depreciation Expense", "name_ar": "مصروف الإهلاك", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
    {"code": "5300", "name": "Foreign Exchange Loss", "name_ar": "خسائر فروقات العملة", "account_type": "expense", "normal_balance": "debit", "is_control": False, "cash_flow_category": "operating"},
]

DEFAULT_TAX_CODES: list[dict[str, Any]] = [
    {"code": "VAT-EXEMPT-UN", "name": "Humanitarian / UN Exempt (0%)", "tax_type": "exempt", "rate_pct": "0.0000", "gl_account_code": "2200"},
    {"code": "VAT-STD-5", "name": "Standard Output VAT (5%)", "tax_type": "vat", "rate_pct": "5.0000", "gl_account_code": "2200"},
    {"code": "WHT-SUB-2", "name": "Subcontractor Withholding Tax (2%)", "tax_type": "wht", "rate_pct": "2.0000", "gl_account_code": "2210"},
    {"code": "WHT-SUB-5", "name": "Subcontractor Withholding Tax (5%)", "tax_type": "wht", "rate_pct": "5.0000", "gl_account_code": "2210"},
]

COGS_ACCOUNT_CODES = {"5100", "5110", "5200"}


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


def _cash_account_for_payment_method(method: str, *, override_account: Optional[str] = None) -> str:
    """Routes all standard receipts/payouts to canonical 1100 Cash & Bank unless overridden."""
    if override_account and str(override_account).strip():
        return str(override_account).strip()
    return "1100"


def _doc_code_for_entry_type(entry_type: str, reference_type: Optional[str] = None) -> str:
    rt = (reference_type or "").lower()
    et = (entry_type or "").lower()
    if et == "ar_invoice" or "client_invoice" in rt or "f-09" in rt:
        return "F-09"
    if et == "ap_certificate" or "subcontractor_invoice" in rt:
        return "PC"
    if et == "water_source_charge" or "water_source" in rt:
        return "WS"
    if et == "credit_note" or rt == "credit_note":
        return "CN"
    if et == "debit_note" or rt == "debit_note":
        return "DN"
    if et == "advance" or rt == "advance":
        return "ADV"
    if et == "advance_offset" or rt == "advance_offset":
        return "OFFSET"
    if et in ("ar_payment", "ap_payment", "water_source_payment") or "payment" in rt:
        return "PAY"
    if et == "reversal":
        return "REV"
    return "JE"


# ---------------------------------------------------------------------------
# 1. Idempotent Schema Migration & Canonical IFRS CoA Seed (PostgreSQL + SQLite)
# ---------------------------------------------------------------------------

def ensure_accounting_schema(tenant_db: DBAdapter) -> None:
    """Idempotently create GL, Sub-Ledger, Credit/Debit Notes, Party Payments, Tax, Bank Recon & FX tables."""
    is_pg = tenant_db.is_sqlalchemy

    # Fast-path read-only check on PostgreSQL to avoid ACCESS EXCLUSIVE DDL/trigger locks on hot request paths
    if is_pg:
        has_core = tenant_db.fetch_one(
            """
            SELECT
                (SELECT COUNT(*) FROM information_schema.tables
                 WHERE table_schema = 'public'
                   AND table_name IN (
                       'gl_accounts','fiscal_years','gl_journal_entries','gl_journal_lines',
                       'tax_codes','bank_reconciliations','bank_statement_lines','fx_revaluation_runs',
                       'party_ledger_entries','credit_debit_notes','party_payments'
                   )) AS tbl_cnt,
                (SELECT COUNT(*) FROM pg_trigger
                 WHERE tgname IN ('trg_gl_lines_immutable','trg_gl_je_immutable') AND NOT tgisinternal) AS trg_cnt,
                (SELECT COUNT(*) FROM gl_accounts
                 WHERE (code = '1200' AND is_control = TRUE)
                    OR (code = '2100' AND is_control = TRUE)
                    OR (code = '2110' AND is_control = TRUE)
                    OR (code = '5110')) AS coa_cnt
            """
        )
        if has_core and int(has_core["tbl_cnt"]) == 11 and int(has_core["trg_cnt"]) == 2 and int(has_core["coa_cnt"]) == 4:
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
        CREATE TABLE IF NOT EXISTS party_ledger_entries (
            id {pk_big},
            journal_entry_id {uuid_t} NOT NULL REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
            gl_account_code VARCHAR(32) NOT NULL REFERENCES gl_accounts(code) ON DELETE RESTRICT,
            entry_date DATE NOT NULL,
            due_date DATE,
            party_type VARCHAR(24) NOT NULL
                CHECK (party_type IN ('client', 'subcontractor', 'water_source')),
            party_id VARCHAR(128) NOT NULL,
            reference_type VARCHAR(48) NOT NULL DEFAULT 'JE',
            reference_id VARCHAR(128),
            reference_no VARCHAR(64),
            description TEXT NOT NULL DEFAULT '',
            currency VARCHAR(8) NOT NULL DEFAULT 'USD',
            debit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (debit_usd >= 0),
            credit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (credit_usd >= 0),
            status VARCHAR(24) NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'settled', 'reversed')),
            created_at {ts_t},
            CHECK ((debit_usd > 0 AND credit_usd = 0) OR (credit_usd > 0 AND debit_usd = 0))
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS credit_debit_notes (
            id {uuid_t} PRIMARY KEY,
            note_no VARCHAR(64) UNIQUE NOT NULL,
            note_type VARCHAR(16) NOT NULL
                CHECK (note_type IN ('credit_note', 'debit_note')),
            party_type VARCHAR(24) NOT NULL
                CHECK (party_type IN ('client', 'subcontractor', 'water_source')),
            party_id VARCHAR(128) NOT NULL,
            invoice_or_cert_id VARCHAR(128),
            amount_usd NUMERIC(16,2) NOT NULL CHECK (amount_usd > 0),
            reason TEXT NOT NULL,
            entry_date DATE NOT NULL,
            journal_entry_id {uuid_t} REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
            status VARCHAR(24) NOT NULL DEFAULT 'posted'
                CHECK (status IN ('draft', 'posted', 'reversed')),
            created_by VARCHAR(255) NOT NULL DEFAULT 'system',
            created_at {ts_t}
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS party_payments (
            id {uuid_t} PRIMARY KEY,
            payment_no VARCHAR(64) UNIQUE NOT NULL,
            direction VARCHAR(24) NOT NULL
                CHECK (direction IN ('receipt', 'payout', 'advance', 'advance_offset')),
            party_type VARCHAR(24) NOT NULL
                CHECK (party_type IN ('client', 'subcontractor', 'water_source')),
            party_id VARCHAR(128) NOT NULL,
            invoice_or_cert_id VARCHAR(128),
            payment_method VARCHAR(64) NOT NULL DEFAULT 'BANK_TRANSFER',
            bank_reference VARCHAR(150),
            amount_usd NUMERIC(16,2) NOT NULL CHECK (amount_usd > 0),
            payment_date DATE NOT NULL,
            journal_entry_id {uuid_t} REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
            notes TEXT,
            created_by VARCHAR(255) NOT NULL DEFAULT 'system',
            created_at {ts_t}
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
            gl_account_code VARCHAR(32) NOT NULL DEFAULT '1100' REFERENCES gl_accounts(code) ON DELETE RESTRICT,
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
            gl_account_code VARCHAR(32) NOT NULL DEFAULT '1100',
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
        "CREATE INDEX IF NOT EXISTS idx_gl_lines_party ON gl_journal_lines(party_type, party_id, account_code)",
        "CREATE INDEX IF NOT EXISTS idx_party_ledger_lookup ON party_ledger_entries(party_type, party_id, entry_date, id)",
        "CREATE INDEX IF NOT EXISTS idx_party_ledger_acct ON party_ledger_entries(gl_account_code, party_type, party_id)",
        "CREATE INDEX IF NOT EXISTS idx_party_ledger_je ON party_ledger_entries(journal_entry_id)",
        "CREATE INDEX IF NOT EXISTS idx_cd_notes_party ON credit_debit_notes(party_type, party_id, entry_date)",
        "CREATE INDEX IF NOT EXISTS idx_party_payments_party ON party_payments(party_type, party_id, payment_date)",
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
    is_pg = tenant_db.is_sqlalchemy
    # 1. Insert missing accounts & upgrade legacy canonical codes safely
    for acct in DEFAULT_COA:
        existing = tenant_db.fetch_one("SELECT code, name, is_control FROM gl_accounts WHERE code = :code", {"code": acct["code"]})
        is_ctrl_val = (True if acct["is_control"] else False) if is_pg else (1 if acct["is_control"] else 0)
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
                    "is_control": is_ctrl_val,
                    "is_posting": True if is_pg else 1,
                    "cf": acct["cash_flow_category"],
                    "active": True if is_pg else 1,
                },
            )
        else:
            # Align canonical accounts cleanly (idempotent upgrade for pre-existing tenant DBs)
            if existing.get("name") != acct["name"] or bool(existing.get("is_control")) != bool(acct["is_control"]):
                tenant_db.execute(
                    """
                    UPDATE gl_accounts
                    SET name = :name,
                        name_ar = :name_ar,
                        account_type = :account_type,
                        normal_balance = :normal_balance,
                        is_control = :is_control,
                        cash_flow_category = :cf
                    WHERE code = :code
                    """,
                    {
                        "code": acct["code"],
                        "name": acct["name"],
                        "name_ar": acct.get("name_ar"),
                        "account_type": acct["account_type"],
                        "normal_balance": acct["normal_balance"],
                        "is_control": is_ctrl_val,
                        "cf": acct["cash_flow_category"],
                    },
                )

    # 2. Seed/migrate default tax codes to point to canonical 2200 (VAT) & 2210 (WHT)
    for tc in DEFAULT_TAX_CODES:
        existing = tenant_db.fetch_one("SELECT code, gl_account_code FROM tax_codes WHERE code = :code", {"code": tc["code"]})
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
                    "active": True if is_pg else 1,
                },
            )
        elif existing.get("gl_account_code") in ("2100", "2110") and tc["gl_account_code"] in ("2200", "2210"):
            tenant_db.execute(
                "UPDATE tax_codes SET gl_account_code = :gl WHERE code = :code",
                {"gl": tc["gl_account_code"], "code": tc["code"]},
            )

    # 3. Seed default open fiscal year 2026
    fy = tenant_db.fetch_one("SELECT year_code FROM fiscal_years WHERE year_code = '2026'")
    if not fy:
        tenant_db.execute(
            """
            INSERT INTO fiscal_years (year_code, start_date, end_date, status)
            VALUES ('2026', '2026-01-01', '2026-12-31', 'open')
            """
        )


# ---------------------------------------------------------------------------
# 2. Chart of Accounts Management & Party Registry Lookup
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


def _load_party_registry(tenant_db: DBAdapter, party_type: str) -> dict[str, dict[str, Any]]:
    """Returns {party_id: {party_id, party_type, party_code, party_name, currency}}."""
    pt = str(party_type or "").strip().lower()
    if pt not in VALID_PARTY_TYPES:
        raise ServiceError(400, f"Invalid party_type '{party_type}'. Expected client, subcontractor, or water_source.")
    out: dict[str, dict[str, Any]] = {}
    if pt == "client":
        rows = tenant_db.fetch_all(
            "SELECT client_id, client_code, client_name, currency FROM clients ORDER BY client_name ASC"
        )
        for r in rows:
            pid = str(r["client_id"])
            out[pid] = {
                "party_id": pid,
                "party_type": "client",
                "party_code": str(r.get("client_code") or ""),
                "party_name": str(r.get("client_name") or pid),
                "currency": str(r.get("currency") or "USD"),
            }
    elif pt == "subcontractor":
        rows = tenant_db.fetch_all(
            "SELECT subcontractor_id, vendor_code, vendor_name FROM subcontractors ORDER BY vendor_name ASC"
        )
        for r in rows:
            pid = str(r["subcontractor_id"])
            out[pid] = {
                "party_id": pid,
                "party_type": "subcontractor",
                "party_code": str(r.get("vendor_code") or ""),
                "party_name": str(r.get("vendor_name") or pid),
                "currency": "USD",
            }
    else:
        try:
            rows = tenant_db.fetch_all(
                "SELECT id, code, name, cost_per_m3_usd FROM water_sources WHERE deleted_at IS NULL ORDER BY name ASC"
            )
        except Exception:
            if tenant_db.is_sqlalchemy:
                tenant_db.rollback()
            rows = []
        for r in rows:
            pid = str(r["id"])
            out[pid] = {
                "party_id": pid,
                "party_type": "water_source",
                "party_code": str(r.get("code") or ""),
                "party_name": str(r.get("name") or pid),
                "currency": "USD",
                "cost_per_m3_usd": _money_float(r.get("cost_per_m3_usd", 0)),
            }
    return out


def _resolve_party_or_404(tenant_db: DBAdapter, party_type: str, party_id: str) -> dict[str, Any]:
    reg = _load_party_registry(tenant_db, party_type)
    pid = str(party_id or "").strip()
    if pid in reg:
        return reg[pid]
    # Also allow resolving if party has historical ledger entries
    hist = tenant_db.fetch_one(
        "SELECT party_id FROM party_ledger_entries WHERE party_type = :pt AND party_id = :pid LIMIT 1",
        {"pt": party_type, "pid": pid},
    )
    if hist:
        return {
            "party_id": pid,
            "party_type": party_type,
            "party_code": pid[:12],
            "party_name": pid,
            "currency": "USD",
        }
    raise ServiceError(404, f"{party_type.replace('_', ' ').title()} '{pid}' not found.")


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
    reference_no: Optional[str] = None,
    due_date: Optional[str] = None,
    currency: str = "USD",
    fx_regime: str = "STANDARD",
    fx_rate_to_usd: Any = Decimal("1.000000"),
    reverses_journal_id: Optional[str] = None,
    allow_closed_period: bool = False,
) -> dict[str, Any]:
    """
    Posts an atomic, strictly balanced (SUM(debit_usd) == SUM(credit_usd)) double-entry
    journal entry using exact Decimal arithmetic (2dp, ROUND_HALF_UP), and automatically
    writes synchronized sub-ledger rows to `party_ledger_entries` for any control/advance
    lines carrying a valid `party_type` and `party_id`.
    """
    ensure_accounting_schema(tenant_db)
    clean_date = str(entry_date or _today_iso()).strip()[:10]
    clean_due = str(due_date or clean_date).strip()[:10]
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

        pt_raw = str(ln.get("party_type") or "").strip().lower() or None
        pid_raw = str(ln.get("party_id")).strip() if ln.get("party_id") is not None and str(ln.get("party_id")).strip() else None
        if acct_code in CONTROL_ACCOUNT_TO_PARTY and pt_raw and pt_raw != CONTROL_ACCOUNT_TO_PARTY[acct_code]:
            raise ServiceError(
                400,
                f"Line {idx}: GL control account '{acct_code}' requires party_type '{CONTROL_ACCOUNT_TO_PARTY[acct_code]}', got '{pt_raw}'.",
            )
        if acct_code in CONTROL_ACCOUNT_TO_PARTY and pid_raw and not pt_raw:
            pt_raw = CONTROL_ACCOUNT_TO_PARTY[acct_code]

        dr_orig = _money(ln.get("debit_orig")) if ln.get("debit_orig") is not None else _money(dr_usd * fx_dec)
        cr_orig = _money(ln.get("credit_orig")) if ln.get("credit_orig") is not None else _money(cr_usd * fx_dec)
        total_dr += dr_usd
        total_cr += cr_usd
        normalized_lines.append(
            {
                "line_no": idx,
                "account_code": acct_code,
                "description": str(ln.get("description") or clean_desc),
                "party_type": pt_raw,
                "party_id": pid_raw,
                "cost_center": ln.get("cost_center"),
                "currency": str(ln.get("currency") or currency or "USD").strip().upper(),
                "debit_orig": dr_orig,
                "credit_orig": cr_orig,
                "debit_usd": dr_usd,
                "credit_usd": cr_usd,
                "due_date": str(ln.get("due_date") or clean_due)[:10],
                "doc_ref_type": str(ln.get("doc_ref_type") or _doc_code_for_entry_type(clean_type, reference_type)),
                "doc_ref_id": str(ln.get("doc_ref_id") or reference_id or "") or None,
                "doc_ref_no": str(ln.get("doc_ref_no") or reference_no or "") or None,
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
        # Synchronize control & sub-ledger lines into party_ledger_entries inside the same atomic transaction
        if (
            nl["account_code"] in SUBLEDGER_TRACKED_ACCOUNTS
            and nl["party_type"] in VALID_PARTY_TYPES
            and nl["party_id"]
        ):
            tenant_db.execute(
                """
                INSERT INTO party_ledger_entries (
                    journal_entry_id, gl_account_code, entry_date, due_date,
                    party_type, party_id, reference_type, reference_id, reference_no,
                    description, currency, debit_usd, credit_usd, status
                ) VALUES (
                    :jid, :acct, :edt, :ddt,
                    :ptype, :pid, :rtype, :rid, :rno,
                    :desc, :cur, :dr, :cr, 'open'
                )
                """,
                {
                    "jid": journal_id,
                    "acct": nl["account_code"],
                    "edt": clean_date,
                    "ddt": nl["due_date"],
                    "ptype": nl["party_type"],
                    "pid": nl["party_id"],
                    "rtype": nl["doc_ref_type"],
                    "rid": nl["doc_ref_id"] or journal_id,
                    "rno": nl["doc_ref_no"] or entry_no,
                    "desc": nl["description"],
                    "cur": nl["currency"],
                    "dr": str(nl["debit_usd"]),
                    "cr": str(nl["credit_usd"]),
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
            "doc_ref_type": "REV",
            "doc_ref_id": str(orig["id"]),
            "doc_ref_no": str(orig["entry_no"]),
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
        reference_no=str(orig["entry_no"]),
        currency=str(orig.get("currency") or "USD"),
        fx_regime=str(orig.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=_fx(orig.get("fx_rate_to_usd", 1)),
        reverses_journal_id=str(orig["id"]),
    )
    tenant_db.execute(
        "UPDATE gl_journal_entries SET status = 'reversed', reversed_by_journal_id = :rev_id WHERE id = :orig_id",
        {"rev_id": rev_je["id"], "orig_id": orig["id"]},
    )
    tenant_db.execute(
        "UPDATE party_ledger_entries SET status = 'reversed' WHERE journal_entry_id = :orig_id",
        {"orig_id": orig["id"]},
    )
    tenant_db.commit()
    return rev_je


def list_journal_entries(
    tenant_db: DBAdapter,
    *,
    period: Optional[str] = None,
    entry_type: Optional[str] = None,
    account_code: Optional[str] = None,
    party_type: Optional[str] = None,
    party_id: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    limit: int = 100,
) -> list[dict[str, Any]]:
    ensure_accounting_schema(tenant_db)
    clauses = ["1=1"]
    params: dict[str, Any] = {"lim": max(1, min(int(limit), 500))}
    if period:
        clauses.append("je.accounting_period = :p")
        params["p"] = str(period)[:7]
    if entry_type:
        clauses.append("je.entry_type = :et")
        params["et"] = str(entry_type).strip().lower()
    if date_from:
        clauses.append("je.entry_date >= :df")
        params["df"] = str(date_from)[:10]
    if date_to:
        clauses.append("je.entry_date <= :dt")
        params["dt"] = str(date_to)[:10]
    if account_code:
        clauses.append("EXISTS (SELECT 1 FROM gl_journal_lines gl WHERE gl.journal_id = je.id AND gl.account_code = :ac)")
        params["ac"] = str(account_code).strip()
    if party_type:
        clauses.append("EXISTS (SELECT 1 FROM gl_journal_lines gl WHERE gl.journal_id = je.id AND gl.party_type = :pt)")
        params["pt"] = str(party_type).strip().lower()
    if party_id:
        clauses.append("EXISTS (SELECT 1 FROM gl_journal_lines gl WHERE gl.journal_id = je.id AND gl.party_id = :pid)")
        params["pid"] = str(party_id).strip()

    rows = tenant_db.fetch_all(
        f"""
        SELECT je.* FROM gl_journal_entries je
        WHERE {' AND '.join(clauses)}
        ORDER BY je.entry_date DESC, je.created_at DESC
        LIMIT :lim
        """,
        params,
    )
    for r in rows:
        r["lines"] = tenant_db.fetch_all(
            "SELECT * FROM gl_journal_lines WHERE journal_id = :jid ORDER BY line_no ASC",
            {"jid": r["id"]},
        )
    return rows


# ---------------------------------------------------------------------------
# 4. Automated Sub-Ledger -> GL Posting Hooks (AR, AP, Water Source, Payments, CN/DN)
# ---------------------------------------------------------------------------

def post_client_invoice_to_gl(
    tenant_db: DBAdapter,
    *,
    invoice: Mapping[str, Any],
    actor: Mapping[str, Any],
    clear_accrued_revenue: bool = False,
) -> Optional[dict[str, Any]]:
    """DR 1200 AR — Clients / CR 4100 Water Trucking Service Revenue (or 1210) / CR 2200 Output VAT."""
    total = _money(invoice.get("total_usd", 0))
    if total <= Decimal("0.00"):
        return None
    subtotal = _money(invoice.get("subtotal_usd", 0))
    vat_amt = _money(_d(invoice.get("tax_usd", 0)) + _d(invoice.get("vat_or_fee_usd", 0)))
    if subtotal + vat_amt != total:
        subtotal = total - vat_amt
    inv_no = str(invoice.get("invoice_no") or invoice.get("id"))
    entry_dt = str(invoice.get("period_end") or invoice.get("period_start") or _today_iso())[:10]
    due_dt = str(invoice.get("due_date") or entry_dt)[:10]
    rev_acct = "1210" if clear_accrued_revenue else "4100"

    lines: list[dict[str, Any]] = [
        {
            "account_code": "1200",
            "description": f"F-09 Client Invoice {inv_no} — {invoice.get('client_name') or ''}".strip(),
            "party_type": "client",
            "party_id": invoice.get("client_id"),
            "debit_usd": total,
            "credit_usd": Decimal("0.00"),
            "due_date": due_dt,
            "doc_ref_type": "F-09",
            "doc_ref_id": str(invoice["id"]),
            "doc_ref_no": inv_no,
        }
    ]
    if subtotal > Decimal("0.00"):
        lines.append(
            {
                "account_code": rev_acct,
                "description": f"Service Revenue — {inv_no}",
                "party_type": "client",
                "party_id": invoice.get("client_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": subtotal,
            }
        )
    if vat_amt > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2200",
                "description": f"Output VAT/Tax — {inv_no}",
                "party_type": "client",
                "party_id": invoice.get("client_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": vat_amt,
            }
        )
    return post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=entry_dt,
        due_date=due_dt,
        description=f"Auto-post F-09 AR Client Invoice {inv_no}",
        lines=lines,
        entry_type="ar_invoice",
        reference_type="client_invoice",
        reference_id=str(invoice["id"]),
        reference_no=inv_no,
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
    DR 5100 Subcontractor Trucking Cost (Gross - Penalties)
    CR 2100 AP — Subcontractors (Net Payable - WHT)
    CR 2050 Retention Payable (Retention)
    CR 1250 Subcontractor Advances Receivable (Advance Recovery)
    CR 2210 Withholding Tax Payable (WHT if applicable)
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

    total_cr = ap_credit + retention + advances + wht_amt
    if total_cr <= Decimal("0.00"):
        return None
    dr_cost = total_cr

    inv_no = str(invoice.get("invoice_no") or invoice.get("id"))
    entry_dt = str(invoice.get("period_end") or invoice.get("period_start") or _today_iso())[:10]
    due_dt = str(invoice.get("due_date") or entry_dt)[:10]

    lines: list[dict[str, Any]] = [
        {
            "account_code": "5100",
            "description": f"Subcontractor Trucking Cost — {inv_no}",
            "party_type": "subcontractor",
            "party_id": invoice.get("subcontractor_id"),
            "debit_usd": dr_cost,
            "credit_usd": Decimal("0.00"),
        }
    ]
    if ap_credit > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2100",
                "description": f"Payment Certificate {inv_no}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": ap_credit,
                "due_date": due_dt,
                "doc_ref_type": "PC",
                "doc_ref_id": str(invoice["id"]),
                "doc_ref_no": inv_no,
            }
        )
    if retention > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2050",
                "description": f"Retention Payable — {inv_no}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": retention,
                "due_date": due_dt,
                "doc_ref_type": "PC",
                "doc_ref_id": str(invoice["id"]),
                "doc_ref_no": inv_no,
            }
        )
    if advances > Decimal("0.00"):
        lines.append(
            {
                "account_code": "1250",
                "description": f"Advance Recovery — {inv_no}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": advances,
                "due_date": due_dt,
                "doc_ref_type": "OFFSET",
                "doc_ref_id": str(invoice["id"]),
                "doc_ref_no": inv_no,
            }
        )
    if wht_amt > Decimal("0.00"):
        lines.append(
            {
                "account_code": "2210",
                "description": f"Withholding Tax ({wht_pct}%) — {inv_no}",
                "party_type": "subcontractor",
                "party_id": invoice.get("subcontractor_id"),
                "debit_usd": Decimal("0.00"),
                "credit_usd": wht_amt,
            }
        )

    return post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=entry_dt,
        due_date=due_dt,
        description=f"Auto-post AP Subcontractor Certificate {inv_no}",
        lines=lines,
        entry_type="ap_certificate",
        reference_type="subcontractor_invoice",
        reference_id=str(invoice["id"]),
        reference_no=inv_no,
        currency=str(invoice.get("currency") or "USD"),
        fx_regime=str(invoice.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=_fx(invoice.get("fx_rate_to_usd") or 1),
    )


def post_water_source_charge_to_gl(
    tenant_db: DBAdapter,
    *,
    source_id: str,
    actor: Mapping[str, Any],
    entry_date: Optional[str] = None,
    due_date: Optional[str] = None,
    volume_m3: Any = None,
    rate_per_m3_usd: Any = None,
    amount_usd: Any = None,
    reference_id: Optional[str] = None,
    reference_no: Optional[str] = None,
    description: Optional[str] = None,
) -> dict[str, Any]:
    """DR 5110 Water Source Cost / CR 2110 Accounts Payable — Water Sources."""
    ensure_accounting_schema(tenant_db)
    party = _resolve_party_or_404(tenant_db, "water_source", source_id)
    if amount_usd is not None and _money(amount_usd) > Decimal("0.00"):
        amt = _money(amount_usd)
    else:
        vol = _d(volume_m3)
        rate = _d(rate_per_m3_usd if rate_per_m3_usd is not None else party.get("cost_per_m3_usd", 0))
        amt = _money(vol * rate)
    if amt <= Decimal("0.00"):
        raise ServiceError(400, "Water source charge amount_usd (or volume_m3 * rate_per_m3_usd) must be > 0.")

    clean_dt = str(entry_date or _today_iso())[:10]
    clean_due = str(due_date or clean_dt)[:10]
    ref_id = str(reference_id or f"ws-{uuid.uuid4().hex[:12]}")
    ref_no = str(reference_no or f"WS-{clean_dt.replace('-', '')}-{ref_id[:6].upper()}")
    desc = str(description or f"Water Source Extraction Charge ({party['party_name']})").strip()

    return post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=clean_dt,
        due_date=clean_due,
        description=desc,
        entry_type="water_source_charge",
        reference_type="water_source_charge",
        reference_id=ref_id,
        reference_no=ref_no,
        lines=[
            {
                "account_code": "5110",
                "description": desc,
                "party_type": "water_source",
                "party_id": party["party_id"],
                "debit_usd": amt,
                "credit_usd": Decimal("0.00"),
            },
            {
                "account_code": "2110",
                "description": desc,
                "party_type": "water_source",
                "party_id": party["party_id"],
                "debit_usd": Decimal("0.00"),
                "credit_usd": amt,
                "due_date": clean_due,
                "doc_ref_type": "WS",
                "doc_ref_id": ref_id,
                "doc_ref_no": ref_no,
            },
        ],
    )


def post_payment_to_gl(
    tenant_db: DBAdapter,
    *,
    payment: Mapping[str, Any],
    invoice: Mapping[str, Any],
    actor: Mapping[str, Any],
    cash_account_code: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    """
    Posts confirmed AR Receipt (DR 1100 / CR 1200) or AP Payout (DR 2100 / CR 1100) to GL,
    including automatic IAS 21 Realized FX Gain (4200) / Loss (5300) when settlement rate
    differs from invoice booking rate.
    """
    pay_usd = _money(payment.get("amount_usd_equivalent") or payment.get("amount_usd") or 0)
    if pay_usd <= Decimal("0.00"):
        return None
    inv_type = str(payment.get("invoice_type") or "client").lower()
    cash_acct = _cash_account_for_payment_method(
        str(payment.get("payment_method") or ""),
        override_account=cash_account_code,
    )
    pay_cur = str(payment.get("currency") or "USD").upper()
    inv_cur = str(invoice.get("currency") or "USD").upper()
    pay_rate = _fx(payment.get("fx_rate_to_usd") or 1)
    inv_rate = _fx(invoice.get("fx_rate_to_usd") or 1)
    amt_orig = _money(payment.get("amount_original") or pay_usd)

    booked_usd = pay_usd
    if pay_cur != "USD" and pay_cur == inv_cur and inv_rate > Decimal("0") and pay_rate != inv_rate:
        booked_usd = _money(amt_orig / inv_rate)

    fx_diff = _money(pay_usd - booked_usd)
    lines: list[dict[str, Any]] = []
    party_type = "client" if inv_type == "client" else "subcontractor"
    party_id = invoice.get("client_id") if inv_type == "client" else invoice.get("subcontractor_id")
    rcp_ref = str(payment.get("receipt_ref") or payment.get("transfer_ref") or payment.get("id"))

    if inv_type == "client":
        lines.append(
            {
                "account_code": cash_acct,
                "description": f"AR Receipt {rcp_ref} ({payment.get('payment_method')})",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": pay_usd,
                "credit_usd": Decimal("0.00"),
            }
        )
        lines.append(
            {
                "account_code": "1200",
                "description": f"AR Settlement — Invoice {invoice.get('invoice_no')}",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": Decimal("0.00"),
                "credit_usd": booked_usd,
                "doc_ref_type": "PAY",
                "doc_ref_id": str(payment["id"]),
                "doc_ref_no": rcp_ref,
            }
        )
        if fx_diff > Decimal("0.00"):
            lines.append(
                {
                    "account_code": "4200",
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
                "account_code": "2100",
                "description": f"AP Settlement — Certificate {invoice.get('invoice_no')}",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": booked_usd,
                "credit_usd": Decimal("0.00"),
                "doc_ref_type": "PAY",
                "doc_ref_id": str(payment["id"]),
                "doc_ref_no": rcp_ref,
            }
        )
        lines.append(
            {
                "account_code": cash_acct,
                "description": f"AP Payout {rcp_ref} ({payment.get('payment_method')})",
                "party_type": party_type,
                "party_id": party_id,
                "debit_usd": Decimal("0.00"),
                "credit_usd": pay_usd,
            }
        )
        if fx_diff > Decimal("0.00"):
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
            lines.append(
                {
                    "account_code": "4200",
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
        description=f"Auto-post {e_type.upper()} {rcp_ref}",
        lines=lines,
        entry_type=e_type,
        reference_type="invoice_payment",
        reference_id=str(payment["id"]),
        reference_no=rcp_ref,
        currency=pay_cur,
        fx_regime=str(payment.get("fx_regime") or "STANDARD"),
        fx_rate_to_usd=pay_rate,
    )


def record_party_payment(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    direction: str,
    party_type: str,
    party_id: str,
    amount_usd: Any,
    payment_date: Optional[str] = None,
    payment_method: str = "BANK_TRANSFER",
    bank_reference: Optional[str] = None,
    invoice_or_cert_id: Optional[str] = None,
    notes: Optional[str] = None,
    cash_account_code: str = "1100",
) -> dict[str, Any]:
    """
    Records a Client Receipt, Subcontractor Payout, Subcontractor Advance,
    Subcontractor Advance Offset against AP, or Water Source Payout with atomic
    double-entry GL posting, invoice status sync, and period-lock enforcement.
    """
    ensure_accounting_schema(tenant_db)
    clean_dir = str(direction or "").strip().lower()
    clean_pt = str(party_type or "").strip().lower()
    if clean_dir not in ("receipt", "payout", "advance", "advance_offset"):
        raise ServiceError(400, "direction must be 'receipt', 'payout', 'advance', or 'advance_offset'.")
    if clean_pt not in VALID_PARTY_TYPES:
        raise ServiceError(400, "party_type must be 'client', 'subcontractor', or 'water_source'.")

    if clean_dir == "receipt" and clean_pt != "client":
        raise ServiceError(400, "Receipts are only valid for party_type='client'.")
    if clean_dir == "payout" and clean_pt not in ("subcontractor", "water_source"):
        raise ServiceError(400, "Payouts are only valid for party_type='subcontractor' or 'water_source'.")
    if clean_dir in ("advance", "advance_offset") and clean_pt != "subcontractor":
        raise ServiceError(400, "Advances and advance offsets are only valid for party_type='subcontractor'.")

    amt = _money(amount_usd)
    if amt <= Decimal("0.00"):
        raise ServiceError(400, "amount_usd must be > 0.")

    party = _resolve_party_or_404(tenant_db, clean_pt, party_id)
    pay_dt = str(payment_date or _today_iso())[:10]
    dc_svc.assert_period_open(tenant_db, pay_dt[:7])

    pay_id = str(uuid.uuid4())
    prefix_map = {"receipt": "RCP", "payout": "PAY", "advance": "ADV", "advance_offset": "OFF"}
    pay_no = f"{prefix_map[clean_dir]}-{pay_dt.replace('-', '')}-{pay_id[:6].upper()}"
    bank_ref = str(bank_reference or "").strip() or None
    method = str(payment_method or "BANK_TRANSFER").strip()
    clean_notes = str(notes or "").strip() or None
    cash_acct = _cash_account_for_payment_method(method, override_account=cash_account_code)
    for_update = " FOR UPDATE" if tenant_db.is_sqlalchemy else ""

    # Validate Advance Offset balance
    if clean_dir == "advance_offset":
        adv_row = tenant_db.fetch_one(
            """
            SELECT COALESCE(SUM(gl.debit_usd - gl.credit_usd), 0) AS bal
            FROM gl_journal_lines gl
            JOIN gl_journal_entries je ON je.id = gl.journal_id
            WHERE je.status IN ('posted', 'reversed')
              AND gl.account_code = '1250'
              AND gl.party_type = 'subcontractor'
              AND gl.party_id = :pid
            """,
            {"pid": party["party_id"]},
        )
        open_adv = _money((adv_row or {}).get("bal", 0))
        if amt > open_adv:
            raise ServiceError(
                409,
                f"Offset amount (${amt:.2f}) exceeds open Subcontractor Advance balance (${open_adv:.2f}).",
            )

    # Optional linked invoice/certificate balance sync
    inv_ref_label = ""
    if invoice_or_cert_id:
        if clean_pt == "client" and clean_dir == "receipt":
            inv = tenant_db.fetch_one(
                f"SELECT id, invoice_no, client_id, total_usd, paid_usd, status FROM client_invoices WHERE id = :id AND deleted_at IS NULL{for_update}",
                {"id": str(invoice_or_cert_id)},
            )
            if not inv:
                raise ServiceError(404, f"Client invoice '{invoice_or_cert_id}' not found.")
            if str(inv.get("client_id") or "") != party["party_id"]:
                raise ServiceError(403, "Invoice does not belong to the specified client.")
            if str(inv.get("status") or "").lower() == "void":
                raise ServiceError(409, "Cannot record receipt against a void invoice.")
            new_paid = _money(_d(inv.get("paid_usd", 0)) + amt)
            tot_inv = _money(inv.get("total_usd", 0))
            if tot_inv > Decimal("0.00") and new_paid > tot_inv + Decimal("0.01"):
                raise ServiceError(
                    409,
                    f"Receipt (${amt:.2f}) exceeds remaining open balance on {inv['invoice_no']} (${_money(tot_inv - _d(inv.get('paid_usd', 0))):.2f}).",
                )
            new_st = "paid" if (tot_inv > Decimal("0.00") and new_paid >= tot_inv - Decimal("0.01")) else "partially_paid"
            tenant_db.execute(
                "UPDATE client_invoices SET paid_usd = :p, status = :st WHERE id = :id",
                {"p": str(new_paid), "st": new_st, "id": inv["id"]},
            )
            inv_ref_label = f" ({inv['invoice_no']})"
        elif clean_pt == "subcontractor" and clean_dir in ("payout", "advance_offset"):
            inv = tenant_db.fetch_one(
                f"SELECT id, invoice_no, subcontractor_id, total_usd, net_payable_usd, paid_usd, status FROM subcontractor_invoices WHERE id = :id AND deleted_at IS NULL{for_update}",
                {"id": str(invoice_or_cert_id)},
            )
            if not inv:
                raise ServiceError(404, f"Subcontractor certificate '{invoice_or_cert_id}' not found.")
            if str(inv.get("subcontractor_id") or "") != party["party_id"]:
                raise ServiceError(403, "Certificate does not belong to the specified subcontractor.")
            if str(inv.get("status") or "").lower() == "rejected":
                raise ServiceError(409, "Cannot settle a rejected certificate.")
            new_paid = _money(_d(inv.get("paid_usd", 0)) + amt)
            tot_inv = _money(inv.get("net_payable_usd") or inv.get("total_usd") or 0)
            if tot_inv > Decimal("0.00") and new_paid > tot_inv + Decimal("0.01"):
                raise ServiceError(
                    409,
                    f"Settlement (${amt:.2f}) exceeds remaining open balance on {inv['invoice_no']} (${_money(tot_inv - _d(inv.get('paid_usd', 0))):.2f}).",
                )
            new_st = "paid" if (tot_inv > Decimal("0.00") and new_paid >= tot_inv - Decimal("0.01")) else "partially_paid"
            tenant_db.execute(
                "UPDATE subcontractor_invoices SET paid_usd = :p, status = :st WHERE id = :id",
                {"p": str(new_paid), "st": new_st, "id": inv["id"]},
            )
            inv_ref_label = f" ({inv['invoice_no']})"

    # Build double-entry lines
    if clean_dir == "receipt":
        desc = clean_notes or f"Client Payment Receipt {pay_no} — {party['party_name']}{inv_ref_label}"
        entry_type = "ar_payment"
        lines = [
            {"account_code": cash_acct, "description": desc, "party_type": "client", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00")},
            {"account_code": "1200", "description": desc, "party_type": "client", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt, "doc_ref_type": "PAY", "doc_ref_id": pay_id, "doc_ref_no": pay_no},
        ]
    elif clean_dir == "payout" and clean_pt == "subcontractor":
        desc = clean_notes or f"Subcontractor Payout {pay_no} — {party['party_name']}{inv_ref_label}"
        entry_type = "ap_payment"
        lines = [
            {"account_code": "2100", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "PAY", "doc_ref_id": pay_id, "doc_ref_no": pay_no},
            {"account_code": cash_acct, "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt},
        ]
    elif clean_dir == "payout" and clean_pt == "water_source":
        desc = clean_notes or f"Water Source Payout {pay_no} — {party['party_name']}"
        entry_type = "water_source_payment"
        lines = [
            {"account_code": "2110", "description": desc, "party_type": "water_source", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "PAY", "doc_ref_id": pay_id, "doc_ref_no": pay_no},
            {"account_code": cash_acct, "description": desc, "party_type": "water_source", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt},
        ]
    elif clean_dir == "advance":
        desc = clean_notes or f"Subcontractor Advance {pay_no} — {party['party_name']}"
        entry_type = "advance"
        lines = [
            {"account_code": "1250", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "ADV", "doc_ref_id": pay_id, "doc_ref_no": pay_no},
            {"account_code": cash_acct, "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt},
        ]
    else:  # advance_offset
        desc = clean_notes or f"Offset Subcontractor Advance {pay_no} — {party['party_name']}{inv_ref_label}"
        entry_type = "advance_offset"
        lines = [
            {"account_code": "2100", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "OFFSET", "doc_ref_id": pay_id, "doc_ref_no": pay_no},
            {"account_code": "1250", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt, "doc_ref_type": "OFFSET", "doc_ref_id": pay_id, "doc_ref_no": pay_no},
        ]

    je = post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=pay_dt,
        description=desc,
        lines=lines,
        entry_type=entry_type,
        reference_type="party_payment",
        reference_id=pay_id,
        reference_no=pay_no,
    )

    actor_email = str(actor.get("email") or actor.get("sub") or "system")
    tenant_db.execute(
        """
        INSERT INTO party_payments (
            id, payment_no, direction, party_type, party_id, invoice_or_cert_id,
            payment_method, bank_reference, amount_usd, payment_date,
            journal_entry_id, notes, created_by
        ) VALUES (
            :id, :pno, :dir, :pt, :pid, :iid,
            :pm, :bref, :amt, :pdt,
            :jid, :notes, :by
        )
        """,
        {
            "id": pay_id,
            "pno": pay_no,
            "dir": clean_dir,
            "pt": clean_pt,
            "pid": party["party_id"],
            "iid": str(invoice_or_cert_id) if invoice_or_cert_id else None,
            "pm": method,
            "bref": bank_ref,
            "amt": str(amt),
            "pdt": pay_dt,
            "jid": je["id"],
            "notes": clean_notes,
            "by": actor_email,
        },
    )
    tenant_db.commit()
    rec = tenant_db.fetch_one("SELECT * FROM party_payments WHERE id = :id", {"id": pay_id}) or {}
    return {"payment": rec, "journal_entry": je}


def post_credit_debit_note(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    note_type: str,
    party_type: str,
    party_id: str,
    amount_usd: Any,
    reason: str,
    entry_date: Optional[str] = None,
    invoice_or_cert_id: Optional[str] = None,
) -> dict[str, Any]:
    """
    Issues & posts a balanced Credit Note (credits party control account) or
    Debit Note (debits party control account) for a Client, Subcontractor, or Water Source:
      - Client Credit Note: DR 4100 Revenue / CR 1200 AR — Client
      - Client Debit Note:  DR 1200 AR — Client / CR 4100 Revenue
      - Subcontractor Debit Note:  DR 2100 AP — Subcontractor / CR 5200 Operational Deductions
      - Subcontractor Credit Note: DR 5100 Subcontractor Cost / CR 2100 AP — Subcontractor
      - Water Source Debit Note:   DR 2110 AP — Water Source / CR 5200 Operational Deductions
      - Water Source Credit Note:  DR 5110 Water Source Cost / CR 2110 AP — Water Source
    """
    ensure_accounting_schema(tenant_db)
    clean_nt = str(note_type or "").strip().lower()
    clean_pt = str(party_type or "").strip().lower()
    clean_reason = str(reason or "").strip()
    if clean_nt not in ("credit_note", "debit_note"):
        raise ServiceError(400, "note_type must be 'credit_note' or 'debit_note'.")
    if clean_pt not in VALID_PARTY_TYPES:
        raise ServiceError(400, "party_type must be 'client', 'subcontractor', or 'water_source'.")
    if len(clean_reason) < 3:
        raise ServiceError(400, "Reason (>= 3 characters) is required for a Credit/Debit Note.")

    amt = _money(amount_usd)
    if amt <= Decimal("0.00"):
        raise ServiceError(400, "amount_usd must be > 0.")

    party = _resolve_party_or_404(tenant_db, clean_pt, party_id)
    edt = str(entry_date or _today_iso())[:10]
    dc_svc.assert_period_open(tenant_db, edt[:7])

    note_id = str(uuid.uuid4())
    doc_code = "CN" if clean_nt == "credit_note" else "DN"
    note_no = f"{doc_code}-{edt.replace('-', '')}-{note_id[:6].upper()}"
    desc = f"{doc_code} {note_no} ({party['party_name']}): {clean_reason}"

    if clean_pt == "client":
        if clean_nt == "credit_note":
            lines = [
                {"account_code": "4100", "description": desc, "party_type": "client", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00")},
                {"account_code": "1200", "description": desc, "party_type": "client", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt, "doc_ref_type": "CN", "doc_ref_id": note_id, "doc_ref_no": note_no},
            ]
        else:
            lines = [
                {"account_code": "1200", "description": desc, "party_type": "client", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "DN", "doc_ref_id": note_id, "doc_ref_no": note_no},
                {"account_code": "4100", "description": desc, "party_type": "client", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt},
            ]
    elif clean_pt == "subcontractor":
        if clean_nt == "debit_note":
            lines = [
                {"account_code": "2100", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "DN", "doc_ref_id": note_id, "doc_ref_no": note_no},
                {"account_code": "5200", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt},
            ]
        else:
            lines = [
                {"account_code": "5100", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00")},
                {"account_code": "2100", "description": desc, "party_type": "subcontractor", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt, "doc_ref_type": "CN", "doc_ref_id": note_id, "doc_ref_no": note_no},
            ]
    else:  # water_source
        if clean_nt == "debit_note":
            lines = [
                {"account_code": "2110", "description": desc, "party_type": "water_source", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00"), "doc_ref_type": "DN", "doc_ref_id": note_id, "doc_ref_no": note_no},
                {"account_code": "5200", "description": desc, "party_type": "water_source", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt},
            ]
        else:
            lines = [
                {"account_code": "5110", "description": desc, "party_type": "water_source", "party_id": party["party_id"], "debit_usd": amt, "credit_usd": Decimal("0.00")},
                {"account_code": "2110", "description": desc, "party_type": "water_source", "party_id": party["party_id"], "debit_usd": Decimal("0.00"), "credit_usd": amt, "doc_ref_type": "CN", "doc_ref_id": note_id, "doc_ref_no": note_no},
            ]

    je = post_journal_entry(
        tenant_db,
        actor=actor,
        entry_date=edt,
        description=desc,
        lines=lines,
        entry_type=clean_nt,
        reference_type="credit_debit_note",
        reference_id=note_id,
        reference_no=note_no,
    )

    actor_email = str(actor.get("email") or actor.get("sub") or "system")
    tenant_db.execute(
        """
        INSERT INTO credit_debit_notes (
            id, note_no, note_type, party_type, party_id, invoice_or_cert_id,
            amount_usd, reason, entry_date, journal_entry_id, status, created_by
        ) VALUES (
            :id, :nno, :nt, :pt, :pid, :iid,
            :amt, :rsn, :edt, :jid, 'posted', :by
        )
        """,
        {
            "id": note_id,
            "nno": note_no,
            "nt": clean_nt,
            "pt": clean_pt,
            "pid": party["party_id"],
            "iid": str(invoice_or_cert_id) if invoice_or_cert_id else None,
            "amt": str(amt),
            "rsn": clean_reason,
            "edt": edt,
            "jid": je["id"],
            "by": actor_email,
        },
    )
    tenant_db.commit()
    note = tenant_db.fetch_one("SELECT * FROM credit_debit_notes WHERE id = :id", {"id": note_id}) or {}
    return {"note": note, "journal_entry": je}


# ---------------------------------------------------------------------------
# 5. Full Party Sub-Ledgers, FIFO Aging, Statements & Live GL Reconciliation
# ---------------------------------------------------------------------------

def _compute_fifo_aging(
    entries: list[Mapping[str, Any]],
    *,
    normal_balance: str,
    as_of_date: str,
) -> tuple[dict[str, Decimal], Decimal]:
    """
    Computes exact FIFO aging buckets (current, 1_30, 31_60, 61_90, 90_plus)
    so SUM(buckets) == max(0, closing_balance) to the cent.
    """
    ref_dt = date.fromisoformat(str(as_of_date)[:10])
    charges: list[tuple[date, Decimal]] = []
    settlements = Decimal("0.00")

    for e in entries:
        dr = _money(e.get("debit_usd", 0))
        cr = _money(e.get("credit_usd", 0))
        due_str = str(e.get("due_date") or e.get("entry_date") or as_of_date)[:10]
        due_dt = date.fromisoformat(due_str)
        if normal_balance == "debit":
            if dr > Decimal("0.00"):
                charges.append((due_dt, dr))
            if cr > Decimal("0.00"):
                settlements += cr
        else:
            if cr > Decimal("0.00"):
                charges.append((due_dt, cr))
            if dr > Decimal("0.00"):
                settlements += dr

    charges.sort(key=lambda x: x[0])
    remaining_credit = settlements
    buckets: dict[str, Decimal] = {
        "current": Decimal("0.00"),
        "1_30": Decimal("0.00"),
        "31_60": Decimal("0.00"),
        "61_90": Decimal("0.00"),
        "90_plus": Decimal("0.00"),
    }

    for due_dt, amt in charges:
        if remaining_credit >= amt:
            remaining_credit -= amt
            continue
        open_amt = _money(amt - remaining_credit)
        remaining_credit = Decimal("0.00")
        days_past = (ref_dt - due_dt).days
        if days_past <= 0:
            buckets["current"] += open_amt
        elif days_past <= 30:
            buckets["1_30"] += open_amt
        elif days_past <= 60:
            buckets["31_60"] += open_amt
        elif days_past <= 90:
            buckets["61_90"] += open_amt
        else:
            buckets["90_plus"] += open_amt

    overdue = _money(buckets["1_30"] + buckets["31_60"] + buckets["61_90"] + buckets["90_plus"])
    return buckets, overdue


def get_party_subledger_summary(
    tenant_db: DBAdapter,
    *,
    party_type: str,
    as_of_date: Optional[str] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    search: Optional[str] = None,
) -> dict[str, Any]:
    """
    Lists every party in `party_type` (client | subcontractor | water_source) with
    opening_balance, total_debit, total_credit, closing_balance, overdue_amount,
    advances_balance (for subcontractors), and exact FIFO aging buckets.
    """
    ensure_accounting_schema(tenant_db)
    pt = str(party_type or "").strip().lower()
    if pt not in VALID_PARTY_TYPES:
        raise ServiceError(400, f"Invalid party_type '{party_type}'.")

    control_acct = PARTY_CONTROL_ACCOUNT[pt]
    normal_bal = PARTY_NORMAL_BALANCE[pt]
    ref_dt = str(as_of_date or date_to or _today_iso())[:10]
    registry = _load_party_registry(tenant_db, pt)

    # Pull all control-account ledger entries up to ref_dt
    clauses = ["je.status IN ('posted', 'reversed')", "ple.party_type = :pt", "ple.gl_account_code = :acct", "ple.entry_date <= :ref"]
    params: dict[str, Any] = {"pt": pt, "acct": control_acct, "ref": ref_dt}
    rows = tenant_db.fetch_all(
        f"""
        SELECT ple.*
        FROM party_ledger_entries ple
        JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
        WHERE {' AND '.join(clauses)}
        ORDER BY ple.entry_date ASC, ple.id ASC
        """,
        params,
    )

    # Pull subcontractor advances (1250) and retentions (2050/1260) if applicable
    adv_map: dict[str, Decimal] = {}
    ret_map: dict[str, Decimal] = {}
    if pt == "subcontractor":
        adv_rows = tenant_db.fetch_all(
            """
            SELECT ple.party_id, COALESCE(SUM(ple.debit_usd - ple.credit_usd), 0) AS bal
            FROM party_ledger_entries ple
            JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
            WHERE je.status IN ('posted', 'reversed')
              AND ple.party_type = 'subcontractor'
              AND ple.gl_account_code = '1250'
              AND ple.entry_date <= :ref
            GROUP BY ple.party_id
            """,
            {"ref": ref_dt},
        )
        adv_map = {str(r["party_id"]): _money(r["bal"]) for r in adv_rows}
        ret_rows = tenant_db.fetch_all(
            """
            SELECT ple.party_id, COALESCE(SUM(ple.credit_usd - ple.debit_usd), 0) AS bal
            FROM party_ledger_entries ple
            JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
            WHERE je.status IN ('posted', 'reversed')
              AND ple.party_type = 'subcontractor'
              AND ple.gl_account_code = '2050'
              AND ple.entry_date <= :ref
            GROUP BY ple.party_id
            """,
            {"ref": ref_dt},
        )
        ret_map = {str(r["party_id"]): _money(r["bal"]) for r in ret_rows}
    elif pt == "client":
        ret_rows = tenant_db.fetch_all(
            """
            SELECT ple.party_id, COALESCE(SUM(ple.debit_usd - ple.credit_usd), 0) AS bal
            FROM party_ledger_entries ple
            JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
            WHERE je.status IN ('posted', 'reversed')
              AND ple.party_type = 'client'
              AND ple.gl_account_code = '1260'
              AND ple.entry_date <= :ref
            GROUP BY ple.party_id
            """,
            {"ref": ref_dt},
        )
        ret_map = {str(r["party_id"]): _money(r["bal"]) for r in ret_rows}

    by_party: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        pid = str(r["party_id"])
        by_party.setdefault(pid, []).append(r)
        if pid not in registry:
            registry[pid] = {
                "party_id": pid,
                "party_type": pt,
                "party_code": pid[:12],
                "party_name": pid,
                "currency": str(r.get("currency") or "USD"),
            }

    q_search = str(search or "").strip().lower()
    items: list[dict[str, Any]] = []
    grand_debit = Decimal("0.00")
    grand_credit = Decimal("0.00")
    grand_closing = Decimal("0.00")
    grand_overdue = Decimal("0.00")
    grand_advances = Decimal("0.00")

    for pid, meta in registry.items():
        if q_search and q_search not in meta["party_name"].lower() and q_search not in meta["party_code"].lower():
            continue
        p_entries = by_party.get(pid, [])
        open_bal = Decimal("0.00")
        tot_dr = Decimal("0.00")
        tot_cr = Decimal("0.00")
        for e in p_entries:
            edt = str(e["entry_date"])[:10]
            dr = _money(e["debit_usd"])
            cr = _money(e["credit_usd"])
            delta = (dr - cr) if normal_bal == "debit" else (cr - dr)
            if date_from and edt < str(date_from)[:10]:
                open_bal += delta
            else:
                tot_dr += dr
                tot_cr += cr

        period_net = (tot_dr - tot_cr) if normal_bal == "debit" else (tot_cr - tot_dr)
        closing_bal = _money(open_bal + period_net)
        buckets, overdue = _compute_fifo_aging(p_entries, normal_balance=normal_bal, as_of_date=ref_dt)
        adv_bal = adv_map.get(pid, Decimal("0.00"))
        ret_bal = ret_map.get(pid, Decimal("0.00"))

        grand_debit += tot_dr
        grand_credit += tot_cr
        grand_closing += closing_bal
        grand_overdue += overdue
        grand_advances += adv_bal

        items.append(
            {
                "party_id": pid,
                "party_type": pt,
                "party_code": meta["party_code"],
                "party_name": meta["party_name"],
                "currency": meta["currency"],
                "opening_balance": _money_float(open_bal),
                "total_debit": _money_float(tot_dr),
                "total_credit": _money_float(tot_cr),
                "closing_balance": _money_float(closing_bal),
                "advances_balance": _money_float(adv_bal),
                "retentions_balance": _money_float(ret_bal),
                "overdue_amount": _money_float(overdue),
                "aging": {k: _money_float(v) for k, v in buckets.items()},
                "entry_count": len(p_entries),
            }
        )

    # Verify against GL control account directly
    gl_row = tenant_db.fetch_one(
        """
        SELECT COALESCE(SUM(gl.debit_usd), 0) AS dr, COALESCE(SUM(gl.credit_usd), 0) AS cr
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        WHERE je.status IN ('posted', 'reversed')
          AND gl.account_code = :acct
          AND je.entry_date <= :ref
        """,
        {"acct": control_acct, "ref": ref_dt},
    )
    gl_dr = _money((gl_row or {}).get("dr", 0))
    gl_cr = _money((gl_row or {}).get("cr", 0))
    gl_control_bal = _money((gl_dr - gl_cr) if normal_bal == "debit" else (gl_cr - gl_dr))

    return {
        "party_type": pt,
        "control_account_code": control_acct,
        "normal_balance": normal_bal,
        "as_of_date": ref_dt,
        "date_from": date_from,
        "date_to": date_to,
        "items": items,
        "totals": {
            "party_count": len(items),
            "total_debit": _money_float(grand_debit),
            "total_credit": _money_float(grand_credit),
            "closing_balance": _money_float(grand_closing),
            "overdue_amount": _money_float(grand_overdue),
            "advances_balance": _money_float(grand_advances),
            "gl_control_balance": _money_float(gl_control_bal),
            "reconciled": (not q_search) and (grand_closing == gl_control_bal),
        },
    }


def get_party_statement_of_account(
    tenant_db: DBAdapter,
    *,
    party_type: str,
    party_id: str,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
) -> dict[str, Any]:
    """
    Full chronological Statement of Account (Debit / Credit / Running Balance) for a
    single Client (GL 1200), Subcontractor (GL 2100 + 1250 advances), or Water Source (GL 2110).
    """
    ensure_accounting_schema(tenant_db)
    pt = str(party_type or "").strip().lower()
    if pt not in VALID_PARTY_TYPES:
        raise ServiceError(400, f"Invalid party_type '{party_type}'.")
    party = _resolve_party_or_404(tenant_db, pt, party_id)
    control_acct = PARTY_CONTROL_ACCOUNT[pt]
    normal_bal = PARTY_NORMAL_BALANCE[pt]
    ref_dt = str(date_to or _today_iso())[:10]

    clauses = [
        "je.status IN ('posted', 'reversed')",
        "ple.party_type = :pt",
        "ple.party_id = :pid",
        "ple.gl_account_code = :acct",
    ]
    params: dict[str, Any] = {"pt": pt, "pid": party["party_id"], "acct": control_acct}
    if date_to:
        clauses.append("ple.entry_date <= :dt")
        params["dt"] = str(date_to)[:10]

    all_rows = tenant_db.fetch_all(
        f"""
        SELECT ple.*, je.entry_no, je.entry_type, je.status AS journal_status
        FROM party_ledger_entries ple
        JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
        WHERE {' AND '.join(clauses)}
        ORDER BY ple.entry_date ASC, ple.id ASC
        """,
        params,
    )

    opening_bal = Decimal("0.00")
    running = Decimal("0.00")
    total_dr = Decimal("0.00")
    total_cr = Decimal("0.00")
    statement_entries: list[dict[str, Any]] = []

    for r in all_rows:
        edt = str(r["entry_date"])[:10]
        dr = _money(r["debit_usd"])
        cr = _money(r["credit_usd"])
        delta = (dr - cr) if normal_bal == "debit" else (cr - dr)
        if date_from and edt < str(date_from)[:10]:
            opening_bal += delta
            running = opening_bal
            continue
        running = _money(running + delta)
        total_dr += dr
        total_cr += cr
        statement_entries.append(
            {
                "id": r["id"],
                "entry_date": edt,
                "due_date": str(r.get("due_date") or edt)[:10],
                "journal_entry_id": str(r["journal_entry_id"]),
                "entry_no": str(r.get("entry_no") or ""),
                "entry_type": str(r.get("entry_type") or ""),
                "reference_type": str(r.get("reference_type") or "JE"),
                "reference_id": str(r.get("reference_id") or ""),
                "reference_no": str(r.get("reference_no") or r.get("entry_no") or ""),
                "description": str(r.get("description") or ""),
                "currency": str(r.get("currency") or "USD"),
                "debit_usd": _money_float(dr),
                "credit_usd": _money_float(cr),
                "running_balance": _money_float(running),
                "status": str(r.get("status") or "open"),
            }
        )

    closing_bal = _money(opening_bal + ((total_dr - total_cr) if normal_bal == "debit" else (total_cr - total_dr)))
    buckets, overdue = _compute_fifo_aging(all_rows, normal_balance=normal_bal, as_of_date=ref_dt)

    # Subcontractor advances sub-schedule (GL 1250)
    advances_balance = Decimal("0.00")
    advances_entries: list[dict[str, Any]] = []
    if pt == "subcontractor":
        adv_rows = tenant_db.fetch_all(
            """
            SELECT ple.*, je.entry_no
            FROM party_ledger_entries ple
            JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
            WHERE je.status IN ('posted', 'reversed')
              AND ple.party_type = 'subcontractor'
              AND ple.party_id = :pid
              AND ple.gl_account_code = '1250'
            ORDER BY ple.entry_date ASC, ple.id ASC
            """,
            {"pid": party["party_id"]},
        )
        adv_run = Decimal("0.00")
        for ar in adv_rows:
            dr = _money(ar["debit_usd"])
            cr = _money(ar["credit_usd"])
            adv_run = _money(adv_run + dr - cr)
            advances_entries.append(
                {
                    "id": ar["id"],
                    "entry_date": str(ar["entry_date"])[:10],
                    "entry_no": str(ar.get("entry_no") or ""),
                    "reference_type": str(ar.get("reference_type") or "ADV"),
                    "reference_no": str(ar.get("reference_no") or ar.get("entry_no") or ""),
                    "description": str(ar.get("description") or ""),
                    "debit_usd": _money_float(dr),
                    "credit_usd": _money_float(cr),
                    "running_balance": _money_float(adv_run),
                }
            )
        advances_balance = adv_run

    return {
        "party": party,
        "control_account_code": control_acct,
        "normal_balance": normal_bal,
        "date_from": date_from,
        "date_to": date_to,
        "as_of_date": ref_dt,
        "generated_at": _now_iso(),
        "opening_balance": _money_float(opening_bal),
        "total_debit": _money_float(total_dr),
        "total_credit": _money_float(total_cr),
        "closing_balance": _money_float(closing_bal),
        "advances_balance": _money_float(advances_balance),
        "overdue_amount": _money_float(overdue),
        "aging": {k: _money_float(v) for k, v in buckets.items()},
        "entries": statement_entries,
        "advances_entries": advances_entries,
    }


def get_gl_subledger_reconciliation(
    tenant_db: DBAdapter,
    *,
    as_of_date: Optional[str] = None,
) -> dict[str, Any]:
    """
    Live GL-to-Sub-Ledger Control Check verifying:
      - SUM(Client AR Sub-Ledger) == GL 1200
      - SUM(Subcontractor AP Sub-Ledger) == GL 2100
      - SUM(Water Source AP Sub-Ledger) == GL 2110
      - SUM(Subcontractor Advances Sub-Ledger) == GL 1250
      - Total Debits == Total Credits across the entire Trial Balance
    Plus live executive accounting KPIs (Total AR, Total AP, Net Cash, Gross Margin).
    """
    ensure_accounting_schema(tenant_db)
    ref_dt = str(as_of_date or _today_iso())[:10]

    def _gl_net(code: str, normal: str) -> Decimal:
        row = tenant_db.fetch_one(
            """
            SELECT COALESCE(SUM(gl.debit_usd), 0) AS dr, COALESCE(SUM(gl.credit_usd), 0) AS cr
            FROM gl_journal_lines gl
            JOIN gl_journal_entries je ON je.id = gl.journal_id
            WHERE je.status IN ('posted', 'reversed')
              AND gl.account_code = :c
              AND je.entry_date <= :dt
            """,
            {"c": code, "dt": ref_dt},
        )
        dr, cr = _money((row or {}).get("dr", 0)), _money((row or {}).get("cr", 0))
        return _money((dr - cr) if normal == "debit" else (cr - dr))

    def _sub_net(party_type: str, acct_code: str, normal: str) -> tuple[Decimal, int]:
        row = tenant_db.fetch_one(
            """
            SELECT COALESCE(SUM(ple.debit_usd), 0) AS dr,
                   COALESCE(SUM(ple.credit_usd), 0) AS cr,
                   COUNT(DISTINCT ple.party_id) AS cnt
            FROM party_ledger_entries ple
            JOIN gl_journal_entries je ON je.id = ple.journal_entry_id
            WHERE je.status IN ('posted', 'reversed')
              AND ple.party_type = :pt
              AND ple.gl_account_code = :c
              AND ple.entry_date <= :dt
            """,
            {"pt": party_type, "c": acct_code, "dt": ref_dt},
        )
        dr, cr = _money((row or {}).get("dr", 0)), _money((row or {}).get("cr", 0))
        bal = _money((dr - cr) if normal == "debit" else (cr - dr))
        return bal, int((row or {}).get("cnt", 0))

    def _check(party_type: str, acct_code: str, normal: str) -> dict[str, Any]:
        gl_b = _gl_net(acct_code, normal)
        sub_b, cnt = _sub_net(party_type, acct_code, normal)
        var = _money(gl_b - sub_b)
        return {
            "control_account_code": acct_code,
            "party_type": party_type,
            "gl_balance": _money_float(gl_b),
            "subledger_total": _money_float(sub_b),
            "variance": _money_float(var),
            "matched": var == Decimal("0.00"),
            "active_party_count": cnt,
        }

    client_ar = _check("client", "1200", "debit")
    sub_ap = _check("subcontractor", "2100", "credit")
    ws_ap = _check("water_source", "2110", "credit")
    sub_adv = _check("subcontractor", "1250", "debit")

    tb = get_trial_balance(tenant_db, as_of_date=ref_dt)
    tb_dr = _money(tb["total_debit_usd"])
    tb_cr = _money(tb["total_credit_usd"])
    tb_var = _money(tb_dr - tb_cr)
    tb_balanced = bool(tb["balanced"]) and tb_var == Decimal("0.00")

    # Executive KPIs
    cash_row = tenant_db.fetch_one(
        """
        SELECT COALESCE(SUM(gl.debit_usd - gl.credit_usd), 0) AS bal
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed')
          AND a.cash_flow_category = 'cash_equivalent'
          AND je.entry_date <= :dt
        """,
        {"dt": ref_dt},
    )
    net_cash = _money((cash_row or {}).get("bal", 0))
    inc = get_income_statement_ias1(tenant_db, period_start=f"{ref_dt[:4]}-01-01", period_end=ref_dt)
    rev_d = _money(inc["total_revenue_usd"])
    gp_d = _money(inc["gross_profit_usd"])
    gm_pct = _money((gp_d * Decimal("100")) / rev_d) if rev_d > Decimal("0.00") else Decimal("0.00")

    all_reconciled = (
        client_ar["matched"]
        and sub_ap["matched"]
        and ws_ap["matched"]
        and sub_adv["matched"]
        and tb_balanced
    )

    return {
        "as_of_date": ref_dt,
        "all_reconciled": all_reconciled,
        "client_ar": client_ar,
        "subcontractor_ap": sub_ap,
        "water_source_ap": ws_ap,
        "subcontractor_advances": sub_adv,
        "trial_balance": {
            "total_debit_usd": _money_float(tb_dr),
            "total_credit_usd": _money_float(tb_cr),
            "variance": _money_float(tb_var),
            "balanced": tb_balanced,
        },
        "kpis": {
            "total_ar_usd": client_ar["gl_balance"],
            "total_ap_usd": _money_float(_money(sub_ap["gl_balance"]) + _money(ws_ap["gl_balance"])),
            "subcontractor_ap_usd": sub_ap["gl_balance"],
            "water_source_ap_usd": ws_ap["gl_balance"],
            "subcontractor_advances_usd": sub_adv["gl_balance"],
            "net_cash_usd": _money_float(net_cash),
            "total_revenue_usd": inc["total_revenue_usd"],
            "total_cogs_usd": inc["total_cost_of_services_usd"],
            "gross_margin_usd": inc["gross_profit_usd"],
            "gross_margin_pct": _money_float(gm_pct),
            "net_income_usd": inc["net_income_usd"],
        },
    }


# ---------------------------------------------------------------------------
# 6. Tax Management (VAT & WHT Summary)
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
    gl_acct = str(payload.get("gl_account_code") or ("2210" if tax_type == "wht" else "2200")).strip()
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
    clauses = ["je.status IN ('posted', 'reversed')", "gl.account_code IN ('1220', '2200', '2210')"]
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
    input_vat = by_acct.get("1220", (Decimal("0"), Decimal("0")))[0] - by_acct.get("1220", (Decimal("0"), Decimal("0")))[1]
    output_vat = by_acct.get("2200", (Decimal("0"), Decimal("0")))[1] - by_acct.get("2200", (Decimal("0"), Decimal("0")))[0]
    wht_payable = by_acct.get("2210", (Decimal("0"), Decimal("0")))[1] - by_acct.get("2210", (Decimal("0"), Decimal("0")))[0]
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
# 7. Cash & Bank Reconciliation
# ---------------------------------------------------------------------------

def import_bank_statement_lines(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    lines: list[Mapping[str, Any]],
    gl_account_code: str = "1100",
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
    gl_account_code: str = "1100",
) -> dict[str, Any]:
    """Automatically matches unmatched bank statement lines against confirmed invoice_payments & party_payments."""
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
                continue
        if ref:
            pp = tenant_db.fetch_one(
                """
                SELECT id, amount_usd, journal_entry_id
                FROM party_payments
                WHERE (lower(COALESCE(bank_reference, '')) = :ref OR lower(payment_no) = :ref)
                  AND id NOT IN (
                      SELECT matched_payment_id FROM bank_statement_lines WHERE matched_payment_id IS NOT NULL
                  )
                LIMIT 1
                """,
                {"ref": ref},
            )
            if pp and abs(_money(pp["amount_usd"]) - abs_amt) <= Decimal("0.01"):
                tenant_db.execute(
                    """
                    UPDATE bank_statement_lines
                    SET match_status = 'matched', matched_payment_id = :pid, matched_journal_id = :jid
                    WHERE id = :id
                    """,
                    {"pid": str(pp["id"]), "jid": str(pp["journal_entry_id"]) if pp.get("journal_entry_id") else None, "id": st["id"]},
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
    gl_account_code: str = "1100",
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


def list_bank_reconciliations(tenant_db: DBAdapter, *, gl_account_code: str = "1100") -> dict[str, Any]:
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
# 8. IAS 21 Period-End Foreign Currency Revaluation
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
    monetary balances at closing FX rates per IAS 21, posting unrealized FX Gain (4200) /
    Loss (5300) into the General Ledger & Sub-Ledgers (1200 / 2100).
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
        delta = _money(revalued_usd - open_usd)
        if delta > Decimal("0.00"):
            total_gain += delta
            lines.append({"account_code": "1200", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": delta, "credit_usd": Decimal("0.00"), "description": f"IAS 21 AR Reval Gain {inv['invoice_no']} ({cur} {book_rate}->{close_rate})"})
            lines.append({"account_code": "4200", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": Decimal("0.00"), "credit_usd": delta, "description": f"IAS 21 Unrealized FX Gain {inv['invoice_no']}"})
        elif delta < Decimal("0.00"):
            loss = abs(delta)
            total_loss += loss
            lines.append({"account_code": "5300", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": loss, "credit_usd": Decimal("0.00"), "description": f"IAS 21 Unrealized FX Loss {inv['invoice_no']}"})
            lines.append({"account_code": "1200", "party_type": "client", "party_id": inv.get("client_id"), "debit_usd": Decimal("0.00"), "credit_usd": loss, "description": f"IAS 21 AR Reval Loss {inv['invoice_no']} ({cur} {book_rate}->{close_rate})"})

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
        delta = _money(revalued_usd - open_usd)
        if delta > Decimal("0.00"):
            total_loss += delta
            lines.append({"account_code": "5300", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": delta, "credit_usd": Decimal("0.00"), "description": f"IAS 21 AP Reval Loss {inv['invoice_no']}"})
            lines.append({"account_code": "2100", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": Decimal("0.00"), "credit_usd": delta, "description": f"IAS 21 AP Reval Liability Adj {inv['invoice_no']}"})
        elif delta < Decimal("0.00"):
            gain = abs(delta)
            total_gain += gain
            lines.append({"account_code": "2100", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": gain, "credit_usd": Decimal("0.00"), "description": f"IAS 21 AP Reval Gain {inv['invoice_no']}"})
            lines.append({"account_code": "4200", "party_type": "subcontractor", "party_id": inv.get("subcontractor_id"), "debit_usd": Decimal("0.00"), "credit_usd": gain, "description": f"IAS 21 Unrealized FX Gain {inv['invoice_no']}"})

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
# 9. Statutory Financial Statements (Trial Balance, IAS 1 IS/BS, IAS 7 CF, Aging)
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


def _compute_client_margin_breakdown(
    tenant_db: DBAdapter,
    *,
    period_start: str,
    period_end: str,
    total_cogs: Decimal,
) -> list[dict[str, Any]]:
    """
    Computes per-Client Revenue, Direct Cost, Gross Margin USD, and Gross Margin %
    using exact Decimal math from GL 4100 revenue lines + verified delivery/subcontractor costs.
    """
    clients_reg = _load_party_registry(tenant_db, "client")
    rev_rows = tenant_db.fetch_all(
        """
        SELECT gl.party_id,
               COALESCE(SUM(gl.credit_usd - gl.debit_usd), 0) AS rev
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        WHERE je.status IN ('posted', 'reversed')
          AND je.entry_type <> 'closing'
          AND je.entry_date >= :ps AND je.entry_date <= :pe
          AND gl.account_code = '4100'
          AND gl.party_type = 'client'
          AND gl.party_id IS NOT NULL
        GROUP BY gl.party_id
        """,
        {"ps": period_start, "pe": period_end},
    )
    rev_by_client: dict[str, Decimal] = {str(r["party_id"]): _money(r["rev"]) for r in rev_rows}

    # Direct cost attribution from daily_deliveries (subcontractor_cost_usd) where linked to client
    cost_by_client: dict[str, Decimal] = {}
    try:
        del_rows = tenant_db.fetch_all(
            """
            SELECT client_id, COALESCE(SUM(subcontractor_cost_usd), 0) AS sub_cost
            FROM daily_deliveries
            WHERE deleted_at IS NULL
              AND status = 'Verified'
              AND delivery_date >= :ps AND delivery_date <= :pe
              AND client_id IS NOT NULL
            GROUP BY client_id
            """,
            {"ps": period_start, "pe": period_end},
        )
        for dr in del_rows:
            cid = str(dr["client_id"])
            cost_by_client[cid] = _money(dr["sub_cost"])
    except Exception:
        if tenant_db.is_sqlalchemy:
            tenant_db.rollback()

    total_rev_clients = sum(rev_by_client.values(), Decimal("0.00"))
    total_direct_mapped = sum(cost_by_client.values(), Decimal("0.00"))

    client_ids = sorted(set(rev_by_client.keys()) | set(cost_by_client.keys()))
    breakdown: list[dict[str, Any]] = []
    for cid in client_ids:
        rev = rev_by_client.get(cid, Decimal("0.00"))
        if total_direct_mapped > Decimal("0.00"):
            direct_cost = cost_by_client.get(cid, Decimal("0.00"))
        elif total_rev_clients > Decimal("0.00") and total_cogs > Decimal("0.00"):
            direct_cost = _money(total_cogs * (rev / total_rev_clients))
        else:
            direct_cost = Decimal("0.00")
        margin = _money(rev - direct_cost)
        margin_pct = _money((margin * Decimal("100")) / rev) if rev > Decimal("0.00") else Decimal("0.00")
        meta = clients_reg.get(cid, {"party_code": cid[:10], "party_name": cid})
        breakdown.append(
            {
                "client_id": cid,
                "client_code": meta.get("party_code", ""),
                "client_name": meta.get("party_name", cid),
                "revenue_usd": _money_float(rev),
                "direct_cost_usd": _money_float(direct_cost),
                "gross_margin_usd": _money_float(margin),
                "gross_margin_pct": _money_float(margin_pct),
            }
        )
    breakdown.sort(key=lambda x: x["revenue_usd"], reverse=True)
    return breakdown


def get_income_statement_ias1(
    tenant_db: DBAdapter,
    *,
    period_start: str,
    period_end: str,
) -> dict[str, Any]:
    """IAS 1 Statement of Profit or Loss (Revenue, COGS, Gross Profit + per-Client Margin, OpEx, Net Income)."""
    ensure_accounting_schema(tenant_db)
    ps, pe = str(period_start)[:10], str(period_end)[:10]
    rows = tenant_db.fetch_all(
        """
        SELECT a.code, a.name, a.name_ar, a.account_type,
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
        GROUP BY a.code, a.name, a.name_ar, a.account_type
        ORDER BY a.code ASC
        """,
        {"ps": ps, "pe": pe},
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
            revenue_lines.append({"account_code": r["code"], "account_name": r["name"], "account_name_ar": r.get("name_ar"), "amount_usd": _money_float(amt)})
        else:
            amt = _money(dr - cr)
            item = {"account_code": r["code"], "account_name": r["name"], "account_name_ar": r.get("name_ar"), "amount_usd": _money_float(amt)}
            if str(r["code"]) in COGS_ACCOUNT_CODES or str(r["code"]).startswith("50") or str(r["code"]).startswith("51"):
                total_cogs += amt
                cogs_lines.append(item)
            else:
                total_opex += amt
                opex_lines.append(item)

    gross_profit = _money(total_rev - total_cogs)
    net_income = _money(gross_profit - total_opex)
    gm_pct = _money((gross_profit * Decimal("100")) / total_rev) if total_rev > Decimal("0.00") else Decimal("0.00")
    client_margins = _compute_client_margin_breakdown(tenant_db, period_start=ps, period_end=pe, total_cogs=total_cogs)

    return {
        "standard": "IAS 1",
        "statement": "Income Statement (Profit & Loss)",
        "period_start": ps,
        "period_end": pe,
        "revenue": revenue_lines,
        "total_revenue_usd": _money_float(total_rev),
        "cost_of_services": cogs_lines,
        "total_cost_of_services_usd": _money_float(total_cogs),
        "gross_profit_usd": _money_float(gross_profit),
        "gross_margin_pct": _money_float(gm_pct),
        "operating_and_other_expenses": opex_lines,
        "total_operating_expenses_usd": _money_float(total_opex),
        "net_income_usd": _money_float(net_income),
        "client_margins": client_margins,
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
        SELECT a.code, a.name, a.name_ar, a.account_type, a.normal_balance,
               COALESCE(SUM(gl.debit_usd), 0) AS dr,
               COALESCE(SUM(gl.credit_usd), 0) AS cr
        FROM gl_journal_lines gl
        JOIN gl_journal_entries je ON je.id = gl.journal_id
        JOIN gl_accounts a ON a.code = gl.account_code
        WHERE je.status IN ('posted', 'reversed') AND je.entry_date <= :dt
        GROUP BY a.code, a.name, a.name_ar, a.account_type, a.normal_balance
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
            assets.append({"account_code": r["code"], "account_name": r["name"], "account_name_ar": r.get("name_ar"), "balance_usd": _money_float(bal)})
        elif atype == "liability":
            bal = _money(cr - dr)
            total_liabilities += bal
            liabilities.append({"account_code": r["code"], "account_name": r["name"], "account_name_ar": r.get("name_ar"), "balance_usd": _money_float(bal)})
        elif atype == "equity":
            bal = _money(cr - dr)
            total_equity += bal
            equity.append({"account_code": r["code"], "account_name": r["name"], "account_name_ar": r.get("name_ar"), "balance_usd": _money_float(bal)})
        elif atype == "revenue":
            unclosed_net_income += _money(cr - dr)
        elif atype == "expense":
            unclosed_net_income -= _money(dr - cr)

    if unclosed_net_income != Decimal("0.00"):
        equity.append(
            {
                "account_code": "3200",
                "account_name": "Current Year Unclosed Net Income",
                "account_name_ar": "صافي أرباح العام الجاري غير المغلقة",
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
    """IAS 7 Direct-Method Statement of Cash Flows across Cash & Bank accounts (1000/1010/1020/1100)."""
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
        net_cash_delta = sum(
            (_money(l["debit_usd"]) - _money(l["credit_usd"]) for l in lines if l["cash_flow_category"] == "cash_equivalent"),
            Decimal("0.00"),
        )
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
# 10. Year-End Fiscal Close & Retained Earnings Rollup
# ---------------------------------------------------------------------------

def close_fiscal_year(
    tenant_db: DBAdapter,
    *,
    year_code: str,
    actor: Mapping[str, Any],
    reason: str = "Year-end P&L close to Retained Earnings",
) -> dict[str, Any]:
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


# ---------------------------------------------------------------------------
# 11. Tenant-Branded Bilingual EN/AR PDF (fpdf2) & UTF-8 BOM CSV Exports
# ---------------------------------------------------------------------------

def _shape_pdf_text(val: Any) -> str:
    txt = "" if val is None else str(val)
    if any("\u0600" <= ch <= "\u06FF" or "\u0750" <= ch <= "\u077F" for ch in txt):
        try:
            import arabic_reshaper
            from bidi.algorithm import get_display

            return get_display(arabic_reshaper.reshape(txt))
        except Exception:
            return txt
    return txt


def _resolve_tenant_branding(tenant_db: DBAdapter, tenant: Mapping[str, Any]) -> dict[str, Any]:
    branding: dict[str, Any] = {
        "org_name": str(tenant.get("org_name") or tenant.get("display_name") or tenant.get("slug") or "Water Trucking ERP"),
        "slug": str(tenant.get("slug") or "tenant"),
        "subdomain": str(tenant.get("subdomain") or f"{tenant.get('slug') or 'tenant'}.wts-ye.online"),
        "primary_color": str(tenant.get("primary_color") or "#1B54B2"),
        "secondary_color": str(tenant.get("secondary_color") or "#1E6C9E"),
        "logo_url": str(tenant.get("logo_url") or ""),
        "footer_text": "",
    }
    try:
        row = tenant_db.fetch_one("SELECT display_name, logo_url, primary_color, secondary_color, footer_text FROM tenant_branding WHERE id = 1")
        if row:
            if row.get("display_name"):
                branding["org_name"] = str(row["display_name"])
            if row.get("primary_color"):
                branding["primary_color"] = str(row["primary_color"])
            if row.get("secondary_color"):
                branding["secondary_color"] = str(row["secondary_color"])
            if row.get("logo_url"):
                branding["logo_url"] = str(row["logo_url"])
            if row.get("footer_text"):
                branding["footer_text"] = str(row["footer_text"])
    except Exception:
        if tenant_db.is_sqlalchemy:
            tenant_db.rollback()
    return branding


def _resolve_local_logo_path(logo_url: str) -> Optional[str]:
    clean = str(logo_url or "").strip().lstrip("/")
    if not clean or clean.startswith("http://") or clean.startswith("https://") or ".." in clean:
        return None
    root = Path(__file__).resolve().parent.parent
    for base in (root / "public", root / "dist", root):
        cand = base / clean
        if cand.is_file() and cand.suffix.lower() in (".png", ".jpg", ".jpeg"):
            return str(cand)
    return None


def _hex_to_rgb(hex_color: str, fallback: tuple[int, int, int] = (27, 84, 178)) -> tuple[int, int, int]:
    h = str(hex_color or "").lstrip("#")
    try:
        if len(h) == 6:
            return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except Exception:
        pass
    return fallback


def _fmt_usd_str(val: Any) -> str:
    d = _money(val)
    return f"${d:,.2f}"


def _init_branded_pdf(
    branding: Mapping[str, Any],
    *,
    title: str,
    subtitle: str,
    lang: str = "en",
) -> tuple[Any, str, bool]:
    from fpdf import FPDF

    pdf = FPDF(orientation="L", unit="mm", format="A4")
    pdf.set_auto_page_break(auto=True, margin=14)
    pdf.add_page()

    font_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    bold_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    if os.path.exists(font_path):
        pdf.add_font("DejaVu", "", font_path)
        pdf.add_font("DejaVu", "B", bold_path if os.path.exists(bold_path) else font_path)
        font_family = "DejaVu"
    else:
        font_family = "Helvetica"

    is_rtl = str(lang or "en").lower().startswith("ar")
    align = "R" if is_rtl else "L"
    r_c, g_c, b_c = _hex_to_rgb(str(branding.get("primary_color") or "#1B54B2"))

    # Letterhead Banner
    pdf.set_fill_color(r_c, g_c, b_c)
    pdf.rect(10, 10, 277, 26, "F")

    logo_path = _resolve_local_logo_path(str(branding.get("logo_url") or ""))
    text_x = 14
    text_w = 269
    if logo_path:
        try:
            logo_x = 266 if is_rtl else 13
            pdf.image(logo_path, x=logo_x, y=13, h=18)
            if not is_rtl:
                text_x = 36
            text_w = 246
        except Exception:
            pass

    pdf.set_xy(text_x, 13)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 13)
    pdf.cell(text_w, 8, _shape_pdf_text(f"{branding['org_name']}  |  {title}"), new_x="LMARGIN", new_y="NEXT", align=align)
    pdf.set_xy(text_x, 22)
    pdf.set_font(font_family, "", 8.5)
    pdf.cell(text_w, 6, _shape_pdf_text(subtitle), new_x="LMARGIN", new_y="NEXT", align=align)
    pdf.ln(7)
    return pdf, font_family, is_rtl


def export_party_statement_csv(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    party_type: str,
    party_id: str,
    lang: str = "en",
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
) -> tuple[str, bytes]:
    stmt = get_party_statement_of_account(
        tenant_db, party_type=party_type, party_id=party_id, date_from=date_from, date_to=date_to
    )
    is_ar = str(lang or "en").lower().startswith("ar")
    buf = io.StringIO()
    w = csv.writer(buf)
    if is_ar:
        w.writerow(["التاريخ", "رقم القيد", "المرجع", "نوع المستند", "البيان", "مدين (USD)", "دائن (USD)", "الرصيد الجاري (USD)"])
        w.writerow([stmt.get("date_from") or "", "", "", "", "الرصيد الافتتاحي", "", "", f"{stmt['opening_balance']:.2f}"])
    else:
        w.writerow(["Date", "Journal No", "Document Ref", "Doc Type", "Description", "Debit (USD)", "Credit (USD)", "Running Balance (USD)"])
        w.writerow([stmt.get("date_from") or "", "", "", "", "Opening Balance", "", "", f"{stmt['opening_balance']:.2f}"])

    for e in stmt["entries"]:
        w.writerow([
            e["entry_date"],
            e["entry_no"],
            e["reference_no"],
            e["reference_type"],
            e["description"],
            f"{e['debit_usd']:.2f}",
            f"{e['credit_usd']:.2f}",
            f"{e['running_balance']:.2f}",
        ])

    totals_lbl = "الإجمالي / الرصيد الختامي" if is_ar else "Totals / Closing Balance"
    w.writerow(["", "", "", "", totals_lbl, f"{stmt['total_debit']:.2f}", f"{stmt['total_credit']:.2f}", f"{stmt['closing_balance']:.2f}"])

    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    code = (stmt["party"].get("party_code") or party_id[:8]).replace(" ", "_")
    return f"{slug}_statement_{party_type}_{code}_{'ar' if is_ar else 'en'}.csv", ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_party_statement_pdf(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    party_type: str,
    party_id: str,
    lang: str = "en",
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
) -> tuple[str, bytes]:
    stmt = get_party_statement_of_account(
        tenant_db, party_type=party_type, party_id=party_id, date_from=date_from, date_to=date_to
    )
    branding = _resolve_tenant_branding(tenant_db, tenant)
    is_ar = str(lang or "en").lower().startswith("ar")
    align = "R" if is_ar else "L"
    pt_label_map = {
        "client": ("Client Statement of Account (AR 1200)", "كشف حساب العميل (ذمم مدينة 1200)"),
        "subcontractor": ("Subcontractor Statement of Account (AP 2100)", "كشف حساب المقاول من الباطن (ذمم دائنة 2100)"),
        "water_source": ("Water Source Statement of Account (AP 2110)", "كشف حساب مصدر المياه (ذمم دائنة 2110)"),
    }
    title = pt_label_map[stmt["party"]["party_type"]][1 if is_ar else 0]
    p_name = stmt["party"]["party_name"]
    p_code = stmt["party"]["party_code"]
    range_str = f"{date_from or 'Inception'} -> {date_to or stmt['as_of_date']}"
    subtitle = (
        f"الطرف: {p_name} ({p_code})  |  الفترة: {range_str}  |  العملة: USD"
        if is_ar
        else f"Party: {p_name} ({p_code})  |  Period: {range_str}  |  Control Account: {stmt['control_account_code']}  |  Currency: USD"
    )
    pdf, font_family, is_rtl = _init_branded_pdf(branding, title=title, subtitle=subtitle, lang=lang)

    # KPI Summary Strip
    kpis = (
        [
            ("الرصيد الافتتاحي", _fmt_usd_str(stmt["opening_balance"])),
            ("إجمالي المدين", _fmt_usd_str(stmt["total_debit"])),
            ("إجمالي الدائن", _fmt_usd_str(stmt["total_credit"])),
            ("الرصيد الختامي", _fmt_usd_str(stmt["closing_balance"])),
            ("المبلغ المتأخر", _fmt_usd_str(stmt["overdue_amount"])),
        ]
        if is_ar
        else [
            ("Opening Balance", _fmt_usd_str(stmt["opening_balance"])),
            ("Total Debit", _fmt_usd_str(stmt["total_debit"])),
            ("Total Credit", _fmt_usd_str(stmt["total_credit"])),
            ("Closing Balance", _fmt_usd_str(stmt["closing_balance"])),
            ("Overdue Amount", _fmt_usd_str(stmt["overdue_amount"])),
        ]
    )
    box_w = 277.0 / len(kpis)
    pdf.set_draw_color(203, 213, 225)
    pdf.set_fill_color(248, 250, 252)
    pdf.set_text_color(15, 23, 42)
    pdf.set_font(font_family, "B", 8)
    for lbl, val in (list(reversed(kpis)) if is_rtl else kpis):
        pdf.cell(box_w, 10, _shape_pdf_text(f"{lbl}: {val}"), border=1, align="C", fill=True)
    pdf.ln(13)

    # Statement Table
    headers = (
        ["التاريخ", "المرجع", "النوع", "البيان", "مدين", "دائن", "الرصيد"]
        if is_ar
        else ["Date", "Doc Ref", "Type", "Description", "Debit (USD)", "Credit (USD)", "Running Balance"]
    )
    widths = [24.0, 34.0, 18.0, 111.0, 30.0, 30.0, 30.0]
    r_s, g_s, b_s = _hex_to_rgb(str(branding.get("secondary_color") or "#1E6C9E"), (30, 108, 158))
    pdf.set_fill_color(r_s, g_s, b_s)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 8)
    cols = list(zip(headers, widths))
    for h, w in (list(reversed(cols)) if is_rtl else cols):
        pdf.cell(w, 8, _shape_pdf_text(h), border=1, align="C", fill=True)
    pdf.ln()

    pdf.set_text_color(15, 23, 42)
    pdf.set_font(font_family, "", 7.5)
    if not stmt["entries"]:
        msg = "لا توجد حركات محاسبية في هذه الفترة" if is_ar else "No ledger transactions recorded in this period."
        pdf.cell(277, 10, _shape_pdf_text(msg), border=1, align="C")
        pdf.ln()
    else:
        for idx, e in enumerate(stmt["entries"][:200]):
            fill = idx % 2 == 1
            pdf.set_fill_color(241, 245, 249) if fill else pdf.set_fill_color(255, 255, 255)
            row_vals = [
                (e["entry_date"], 24.0, "C"),
                (e["reference_no"][:22], 34.0, "C"),
                (e["reference_type"][:10], 18.0, "C"),
                (e["description"][:58], 111.0, align),
                (_fmt_usd_str(e["debit_usd"]) if e["debit_usd"] > 0 else "-", 30.0, "R"),
                (_fmt_usd_str(e["credit_usd"]) if e["credit_usd"] > 0 else "-", 30.0, "R"),
                (_fmt_usd_str(e["running_balance"]), 30.0, "R"),
            ]
            for val, w, a in (list(reversed(row_vals)) if is_rtl else row_vals):
                pdf.cell(w, 7, _shape_pdf_text(val), border=1, align=a, fill=fill)
            pdf.ln()

    # Totals Row
    pdf.set_fill_color(226, 232, 240)
    pdf.set_font(font_family, "B", 8)
    tot_cells = [
        ("الإجمالي" if is_ar else "TOTAL / CLOSING BALANCE", 187.0, align),
        (_fmt_usd_str(stmt["total_debit"]), 30.0, "R"),
        (_fmt_usd_str(stmt["total_credit"]), 30.0, "R"),
        (_fmt_usd_str(stmt["closing_balance"]), 30.0, "R"),
    ]
    for val, w, a in (list(reversed(tot_cells)) if is_rtl else tot_cells):
        pdf.cell(w, 8, _shape_pdf_text(val), border=1, align=a, fill=True)
    pdf.ln(10)

    # Aging Summary Bar
    ag = stmt["aging"]
    ag_cells = (
        [
            ("حالي", _fmt_usd_str(ag["current"])),
            ("1-30 يوم", _fmt_usd_str(ag["1_30"])),
            ("31-60 يوم", _fmt_usd_str(ag["31_60"])),
            ("61-90 يوم", _fmt_usd_str(ag["61_90"])),
            ("+90 يوم", _fmt_usd_str(ag["90_plus"])),
        ]
        if is_ar
        else [
            ("Current", _fmt_usd_str(ag["current"])),
            ("1-30 Days", _fmt_usd_str(ag["1_30"])),
            ("31-60 Days", _fmt_usd_str(ag["31_60"])),
            ("61-90 Days", _fmt_usd_str(ag["61_90"])),
            ("90+ Days", _fmt_usd_str(ag["90_plus"])),
        ]
    )
    pdf.set_fill_color(248, 250, 252)
    pdf.set_font(font_family, "B", 7.5)
    for lbl, val in (list(reversed(ag_cells)) if is_rtl else ag_cells):
        pdf.cell(277.0 / 5.0, 8, _shape_pdf_text(f"{lbl}: {val}"), border=1, align="C", fill=True)
    pdf.ln(10)

    # Signature Block
    pdf.set_draw_color(148, 163, 184)
    pdf.set_text_color(51, 65, 85)
    sigs = (
        ["أعده المحاسب", "اعتماد المدير المالي", "توقيع ومصادقة الطرف الآخر"]
        if is_ar
        else ["Prepared By (Accountant)", "Approved By (Finance Manager)", "Partner Confirmation & Stamp"]
    )
    for lbl in (list(reversed(sigs)) if is_rtl else sigs):
        pdf.cell(92.3, 12, _shape_pdf_text(f"{lbl}: _________________"), border=1, align=align)
    pdf.ln()

    slug = str(branding["slug"]).replace("-", "_")
    code = (stmt["party"].get("party_code") or party_id[:8]).replace(" ", "_")
    return f"{slug}_statement_{party_type}_{code}_{'ar' if is_ar else 'en'}.pdf", bytes(pdf.output())


def export_financial_report_csv(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    report_type: str,
    lang: str = "en",
    as_of_date: Optional[str] = None,
    period_start: str = "2026-01-01",
    period_end: str = "2026-12-31",
) -> tuple[str, bytes]:
    is_ar = str(lang or "en").lower().startswith("ar")
    buf = io.StringIO()
    w = csv.writer(buf)
    rt = str(report_type).lower()
    if rt == "trial_balance":
        data = get_trial_balance(tenant_db, as_of_date=as_of_date or period_end)
        w.writerow(["الرمز", "الحساب", "النوع", "مدين", "دائن", "رصيد مدين", "رصيد دائن"] if is_ar else ["Code", "Account", "Type", "Period Debit", "Period Credit", "Closing Debit", "Closing Credit"])
        for ln in data["lines"]:
            w.writerow([ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], ln["account_type"], f"{ln['period_debit_usd']:.2f}", f"{ln['period_credit_usd']:.2f}", f"{ln['closing_debit_usd']:.2f}", f"{ln['closing_credit_usd']:.2f}"])
        w.writerow(["", "الإجمالي" if is_ar else "TOTAL", "", f"{data['total_debit_usd']:.2f}", f"{data['total_credit_usd']:.2f}", f"{data['closing_debit_total_usd']:.2f}", f"{data['closing_credit_total_usd']:.2f}"])
    elif rt == "income_statement":
        data = get_income_statement_ias1(tenant_db, period_start=period_start, period_end=period_end)
        w.writerow(["القسم", "الرمز", "الحساب", "المبلغ (USD)"] if is_ar else ["Section", "Code", "Account", "Amount (USD)"])
        for ln in data["revenue"]:
            w.writerow(["الإيرادات" if is_ar else "Revenue", ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], f"{ln['amount_usd']:.2f}"])
        w.writerow(["إجمالي الإيرادات" if is_ar else "Total Revenue", "", "", f"{data['total_revenue_usd']:.2f}"])
        for ln in data["cost_of_services"]:
            w.writerow(["تكلفة الخدمات" if is_ar else "Cost of Services", ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], f"{ln['amount_usd']:.2f}"])
        w.writerow(["إجمالي التكاليف" if is_ar else "Total Cost of Services", "", "", f"{data['total_cost_of_services_usd']:.2f}"])
        w.writerow(["مجمل الربح" if is_ar else "Gross Profit", "", "", f"{data['gross_profit_usd']:.2f}"])
        for ln in data["operating_and_other_expenses"]:
            w.writerow(["المصروفات التشغيلية" if is_ar else "Operating Expenses", ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], f"{ln['amount_usd']:.2f}"])
        w.writerow(["صافي الدخل" if is_ar else "Net Income", "", "", f"{data['net_income_usd']:.2f}"])
    elif rt == "balance_sheet":
        data = get_balance_sheet_ias1(tenant_db, as_of_date=as_of_date or period_end)
        w.writerow(["القسم", "الرمز", "الحساب", "الرصيد (USD)"] if is_ar else ["Section", "Code", "Account", "Balance (USD)"])
        for ln in data["assets"]:
            w.writerow(["الأصول" if is_ar else "Assets", ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], f"{ln['balance_usd']:.2f}"])
        w.writerow(["إجمالي الأصول" if is_ar else "Total Assets", "", "", f"{data['total_assets_usd']:.2f}"])
        for ln in data["liabilities"]:
            w.writerow(["الالتزامات" if is_ar else "Liabilities", ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], f"{ln['balance_usd']:.2f}"])
        w.writerow(["إجمالي الالتزامات" if is_ar else "Total Liabilities", "", "", f"{data['total_liabilities_usd']:.2f}"])
        for ln in data["equity"]:
            w.writerow(["حقوق الملكية" if is_ar else "Equity", ln["account_code"], ln.get("account_name_ar") if is_ar and ln.get("account_name_ar") else ln["account_name"], f"{ln['balance_usd']:.2f}"])
        w.writerow(["إجمالي الالتزامات وحقوق الملكية" if is_ar else "Total Liabilities & Equity", "", "", f"{data['total_liabilities_and_equity_usd']:.2f}"])
    else:
        raise ServiceError(400, f"Unknown report_type '{report_type}'.")

    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    return f"{slug}_{rt}_{'ar' if is_ar else 'en'}.csv", ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_financial_report_pdf(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    report_type: str,
    lang: str = "en",
    as_of_date: Optional[str] = None,
    period_start: str = "2026-01-01",
    period_end: str = "2026-12-31",
) -> tuple[str, bytes]:
    branding = _resolve_tenant_branding(tenant_db, tenant)
    is_ar = str(lang or "en").lower().startswith("ar")
    align = "R" if is_ar else "L"
    rt = str(report_type).lower()

    if rt == "trial_balance":
        data = get_trial_balance(tenant_db, as_of_date=as_of_date or period_end)
        title = "ميزان المراجعة (IFRS)" if is_ar else "Trial Balance (IFRS)"
        subtitle = f"As of {data['as_of_date']}  |  {'Balanced (DR = CR)' if data['balanced'] else 'OUT OF BALANCE'}"
        headers = ["الرمز", "الحساب", "النوع", "مدين الفترة", "دائن الفترة", "رصيد مدين", "رصيد دائن"] if is_ar else ["Code", "Account Name", "Type", "Period Debit", "Period Credit", "Closing Debit", "Closing Credit"]
        widths = [24.0, 93.0, 28.0, 33.0, 33.0, 33.0, 33.0]
        rows = [
            [
                ln["account_code"],
                (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"],
                ln["account_type"].upper(),
                _fmt_usd_str(ln["period_debit_usd"]),
                _fmt_usd_str(ln["period_credit_usd"]),
                _fmt_usd_str(ln["closing_debit_usd"]),
                _fmt_usd_str(ln["closing_credit_usd"]),
            ]
            for ln in data["lines"]
        ]
        rows.append(["", "الإجمالي" if is_ar else "TOTAL", "", _fmt_usd_str(data["total_debit_usd"]), _fmt_usd_str(data["total_credit_usd"]), _fmt_usd_str(data["closing_debit_total_usd"]), _fmt_usd_str(data["closing_credit_total_usd"])])
    elif rt == "income_statement":
        data = get_income_statement_ias1(tenant_db, period_start=period_start, period_end=period_end)
        title = "قائمة الدخل والأرباح والخسائر (IAS 1)" if is_ar else "Income Statement — Profit & Loss (IAS 1)"
        subtitle = f"Period: {data['period_start']} -> {data['period_end']}  |  Gross Profit: {_fmt_usd_str(data['gross_profit_usd'])}  |  Net Income: {_fmt_usd_str(data['net_income_usd'])}"
        headers = ["القسم", "الرمز", "اسم الحساب", "المبلغ (USD)"] if is_ar else ["Section", "Code", "Account Name", "Amount (USD)"]
        widths = [65.0, 32.0, 130.0, 50.0]
        rows = []
        for ln in data["revenue"]:
            rows.append(["الإيرادات" if is_ar else "Revenue", ln["account_code"], (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"], _fmt_usd_str(ln["amount_usd"])])
        rows.append(["إجمالي الإيرادات" if is_ar else "TOTAL REVENUE", "", "", _fmt_usd_str(data["total_revenue_usd"])])
        for ln in data["cost_of_services"]:
            rows.append(["تكلفة الخدمات" if is_ar else "Cost of Services", ln["account_code"], (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"], _fmt_usd_str(ln["amount_usd"])])
        rows.append(["مجمل الربح" if is_ar else "GROSS PROFIT", "", "", _fmt_usd_str(data["gross_profit_usd"])])
        for ln in data["operating_and_other_expenses"]:
            rows.append(["المصروفات" if is_ar else "Operating Expenses", ln["account_code"], (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"], _fmt_usd_str(ln["amount_usd"])])
        rows.append(["صافي الدخل" if is_ar else "NET INCOME", "", "", _fmt_usd_str(data["net_income_usd"])])
    elif rt == "balance_sheet":
        data = get_balance_sheet_ias1(tenant_db, as_of_date=as_of_date or period_end)
        title = "الميزانية العمومية — قائمة المركز المالي (IAS 1)" if is_ar else "Balance Sheet — Statement of Financial Position (IAS 1)"
        subtitle = f"As of {data['as_of_date']}  |  Assets: {_fmt_usd_str(data['total_assets_usd'])}  |  Liabilities + Equity: {_fmt_usd_str(data['total_liabilities_and_equity_usd'])}"
        headers = ["القسم", "الرمز", "اسم الحساب", "الرصيد (USD)"] if is_ar else ["Section", "Code", "Account Name", "Balance (USD)"]
        widths = [65.0, 32.0, 130.0, 50.0]
        rows = []
        for ln in data["assets"]:
            rows.append(["الأصول" if is_ar else "Assets", ln["account_code"], (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"], _fmt_usd_str(ln["balance_usd"])])
        rows.append(["إجمالي الأصول" if is_ar else "TOTAL ASSETS", "", "", _fmt_usd_str(data["total_assets_usd"])])
        for ln in data["liabilities"]:
            rows.append(["الالتزامات" if is_ar else "Liabilities", ln["account_code"], (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"], _fmt_usd_str(ln["balance_usd"])])
        rows.append(["إجمالي الالتزامات" if is_ar else "TOTAL LIABILITIES", "", "", _fmt_usd_str(data["total_liabilities_usd"])])
        for ln in data["equity"]:
            rows.append(["حقوق الملكية" if is_ar else "Equity", ln["account_code"], (ln.get("account_name_ar") or ln["account_name"]) if is_ar else ln["account_name"], _fmt_usd_str(ln["balance_usd"])])
        rows.append(["إجمالي الالتزامات وحقوق الملكية" if is_ar else "TOTAL LIABILITIES & EQUITY", "", "", _fmt_usd_str(data["total_liabilities_and_equity_usd"])])
    else:
        raise ServiceError(400, f"Unknown report_type '{report_type}'.")

    pdf, font_family, is_rtl = _init_branded_pdf(branding, title=title, subtitle=subtitle, lang=lang)
    r_s, g_s, b_s = _hex_to_rgb(str(branding.get("secondary_color") or "#1E6C9E"), (30, 108, 158))
    pdf.set_fill_color(r_s, g_s, b_s)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 8)
    cols = list(zip(headers, widths))
    for h, w in (list(reversed(cols)) if is_rtl else cols):
        pdf.cell(w, 8, _shape_pdf_text(h), border=1, align="C", fill=True)
    pdf.ln()

    pdf.set_text_color(15, 23, 42)
    for idx, r in enumerate(rows[:200]):
        is_total = any(k in str(r[0]).upper() or k in str(r[1]).upper() for k in ("TOTAL", "GROSS PROFIT", "NET INCOME", "الإجمالي", "إجمالي", "مجمل", "صافي"))
        if is_total:
            pdf.set_fill_color(226, 232, 240)
            pdf.set_font(font_family, "B", 8)
            fill = True
        else:
            fill = idx % 2 == 1
            pdf.set_fill_color(241, 245, 249) if fill else pdf.set_fill_color(255, 255, 255)
            pdf.set_font(font_family, "", 7.5)
        cells = list(zip(r, widths))
        for val, w in (list(reversed(cells)) if is_rtl else cells):
            pdf.cell(w, 7, _shape_pdf_text(val)[:52], border=1, align=align, fill=fill)
        pdf.ln()

    slug = str(branding["slug"]).replace("-", "_")
    return f"{slug}_{rt}_{'ar' if is_ar else 'en'}.pdf", bytes(pdf.output())
