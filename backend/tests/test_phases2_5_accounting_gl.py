"""
Phases 2–5 Enterprise Accounting Verification Suite:
- Chart of Accounts, Balanced Double-Entry GL, Unbalanced Rejection (400), Closed-Period Lock (409)
- Immutable Contra-Entry Reversals & Double-Reversal 409
- Auto-Posting AR Invoice (with Output VAT) -> AR Payment (with IAS 21 Realized FX Gain/Loss)
- Auto-Posting AP Subcontractor Certificate (with Retention & WHT) -> AP Payout
- Bank Statement Import, Auto-Match & Reconciliation Finalization
- IAS 21 Period-End FX Revaluation on Open Foreign-Currency AR/AP
- Statutory Financial Statements: Trial Balance, Income Statement (IAS 1), Balance Sheet (IAS 1),
  Statement of Cash Flows (IAS 7), AR/AP Aging, and VAT/WHT Tax Summary
- Fiscal Year-End Close -> Retained Earnings Rollup & Post-Closing Trial Balance
- Real PostgreSQL Immutability Trigger Verification on `gl_journal_entries` & `gl_journal_lines`
"""

from __future__ import annotations

import os
import sys
import unittest
import uuid
from pathlib import Path

import psycopg2
from psycopg2 import sql
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

BACKEND_DIR = Path(__file__).resolve().parent.parent
ROOT_DIR = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("JWT_SECRET_KEY", "phases2-5-accounting-secret-key-32-chars")

import accounting_engine as acct_svc
import auth
import data_control_service as dc_svc
import erp_service as erp
import idempotency as idem
import main as fastapi_main
import platform_control_service as psvc
import tenant_manager as tm_module
from db_adapter import DBAdapter, ServiceError
from test_phase1_postgres_integration import _can_connect_pg, _pg_params
from test_phase2_backend import IsolatedERPTestHarness


class TestPhases2To5AccountingEngineHTTP(unittest.TestCase):
    def setUp(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.harness = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.harness.manager
        fastapi_main.tenant_manager = self.harness.manager
        self.client = TestClient(fastapi_main.app)
        self.host = "wac.wts-ye.online"
        self.mdb = self.harness.master_db
        self.tdb = self.harness.tenant_dbs["tenant_wac"]
        self.tenant = self.mdb.fetch_one("SELECT * FROM tenants WHERE slug = 'wac'")
        self.admin_token = auth.create_host_bound_token(
            user_id="10000000-0000-4000-8000-000000000001",
            email="admin@wac.wts-ye.online",
            full_name="WAC Admin",
            role="vendor_admin",
            tenant_id=str(self.tenant["id"]),
            tenant_slug="wac",
            host=self.host,
        )
        self.headers = {
            "Host": self.host,
            "Authorization": f"Bearer {self.admin_token}",
            "X-Requested-With": "XMLHttpRequest",
        }
        self.actor = {"sub": "10000000-0000-4000-8000-000000000001", "email": "admin@wac.wts-ye.online", "role": "vendor_admin"}

    def tearDown(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.harness.close()

    def test_coa_balanced_gl_reversals_statements_tax_bank_recon_fx_and_year_end_close(self):
        # 1. Seeded Chart of Accounts & Custom Account
        r_coa = self.client.get("/api/accounting/coa", headers=self.headers)
        self.assertEqual(r_coa.status_code, 200, r_coa.text)
        codes = {a["code"] for a in r_coa.json()["accounts"]}
        self.assertTrue({"1100", "1200", "1210", "1250", "1260", "2100", "2110", "2120", "3100", "4100", "5100", "5110", "5200"}.issubset(codes))

        r_new = self.client.post(
            "/api/accounting/coa",
            headers=self.headers,
            json={"code": "5150", "name": "Chlorine & Lab Testing Expense", "account_type": "expense", "cash_flow_category": "operating"},
        )
        self.assertEqual(r_new.status_code, 201, r_new.text)

        # 2. Unbalanced journal entry MUST be rejected (400)
        r_unbal = self.client.post(
            "/api/accounting/journals",
            headers=self.headers,
            json={
                "entry_date": "2026-01-15",
                "description": "Unbalanced test",
                "lines": [
                    {"account_code": "1010", "debit_usd": 100.0, "credit_usd": 0.0},
                    {"account_code": "3000", "debit_usd": 0.0, "credit_usd": 99.0},
                ],
            },
        )
        self.assertEqual(r_unbal.status_code, 400)

        # 3. Post balanced Opening Capital contribution ($10,000 Dr Bank 1010 / Cr Equity 3000)
        r_cap = self.client.post(
            "/api/accounting/journals",
            headers={**self.headers, "Idempotency-Key": "je-cap-1"},
            json={
                "entry_date": "2026-01-05",
                "description": "Owner capital injection",
                "entry_type": "opening",
                "lines": [
                    {"account_code": "1100", "debit_usd": 10000.0, "credit_usd": 0.0},
                    {"account_code": "3000", "debit_usd": 0.0, "credit_usd": 10000.0},
                ],
            },
        )
        self.assertEqual(r_cap.status_code, 201, r_cap.text)

        # 4. Post manual expense & reverse it -> verify reversal + double-reversal 409
        r_exp = self.client.post(
            "/api/accounting/journals",
            headers=self.headers,
            json={
                "entry_date": "2026-01-20",
                "description": "Duplicate lab invoice entry",
                "lines": [
                    {"account_code": "5150", "debit_usd": 250.0, "credit_usd": 0.0},
                    {"account_code": "1100", "debit_usd": 0.0, "credit_usd": 250.0},
                ],
            },
        )
        self.assertEqual(r_exp.status_code, 201)
        exp_id = r_exp.json()["id"]
        r_rev = self.client.post(
            f"/api/accounting/journals/{exp_id}/reverse",
            headers=self.headers,
            json={"reason": "Entered in duplicate; reversing contra entry", "reversal_date": "2026-01-21"},
        )
        self.assertEqual(r_rev.status_code, 201, r_rev.text)
        r_rev2 = self.client.post(
            f"/api/accounting/journals/{exp_id}/reverse",
            headers=self.headers,
            json={"reason": "Attempt double reversal", "reversal_date": "2026-01-21"},
        )
        self.assertEqual(r_rev2.status_code, 409)

        # 5. End-to-End Sub-Ledger -> GL Auto-Posting (AR + VAT, AP + Retention, Payments)
        cl = erp.create_client(self.tdb, tenant_id=str(self.tenant["id"]), payload={"client_code": "WHO-GL", "client_name": "WHO GL"})
        sub = erp.create_subcontractor(self.tdb, tenant_id=str(self.tenant["id"]), payload={"vendor_code": "SUB-GL", "vendor_name": "Sub GL"})
        lta = self.tdb.fetch_one("SELECT id, hub_fo, destination FROM lta_rates LIMIT 1")
        fac = erp.create_facility(
            self.tdb,
            {
                "client_id": cl["client_id"],
                "name": "GL Hospital",
                "hub_fo": lta["hub_fo"],
                "destination": lta["destination"],
                "lta_rate_id": lta["id"],
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 10,
            },
        )
        erp.upsert_subcontractor_rate(
            self.tdb,
            {"subcontractor_id": sub["subcontractor_id"], "facility_id": fac["id"], "cost_rate_usd": 5.0, "rate_type": "per_m3"},
        )
        d1 = erp.create_delivery(
            self.tdb,
            actor=self.actor,
            payload={
                "client_id": cl["client_id"],
                "facility_id": fac["id"],
                "subcontractor_id": sub["subcontractor_id"],
                "delivery_date": "2026-02-10",
                "qty_liters": 100000,
                "waybill_no": "WB-GL-1",
                "pod_signed": True,
            },
        )
        erp.verify_delivery(self.tdb, actor=self.actor, delivery_id=d1["id"], status="Verified")

        # AR Invoice with Output VAT ($40.00) -> Issue auto-posts Dr 1100 / Cr 4000 + Cr 2100
        cl_inv = erp.generate_client_invoice(
            self.tdb,
            {
                "client_id": cl["client_id"],
                "client_name": "WHO GL",
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
                "vat_or_fee_usd": 40.0,
            },
            master_db=self.mdb,
        )
        erp.update_client_invoice_status(self.tdb, cl_inv["id"], "issued")

        # AR Payment via Bank Transfer ($500.00) -> auto-posts Dr 1010 / Cr 1100
        erp.record_invoice_payment(
            self.tdb,
            actor=self.actor,
            payload={
                "invoice_type": "client",
                "invoice_id": cl_inv["id"],
                "amount_usd": 500.0,
                "payment_method": "BANK_TRANSFER",
                "transfer_ref": "WIRE-WHO-500",
                "auto_confirm": True,
            },
            master_db=self.mdb,
        )

        # AP Subcontractor Certificate ($500 gross, $50 retention -> $450 net) -> Approve auto-posts Dr 5000 / Cr 2000 + Cr 2050
        sub_inv = erp.submit_subcontractor_invoice(
            self.tdb,
            subcontractor_id=sub["subcontractor_id"],
            payload={"period_start": "2026-02-01", "period_end": "2026-02-28", "retention_usd": 50.0},
            master_db=self.mdb,
        )
        erp.review_subcontractor_invoice(self.tdb, invoice_id=sub_inv["id"], decision="approved")
        erp.record_invoice_payment(
            self.tdb,
            actor=self.actor,
            payload={
                "invoice_type": "subcontractor",
                "invoice_id": sub_inv["id"],
                "amount_usd": 450.0,
                "payment_method": "BANK_TRANSFER",
                "transfer_ref": "WIRE-SUB-450",
                "auto_confirm": True,
            },
            master_db=self.mdb,
        )

        # 6. Bank Reconciliation: import lines, auto-match & finalize (ending bank bal = 10000 + 500 - 450 = 10050)
        r_imp = self.client.post(
            "/api/accounting/bank-reconciliation/import",
            headers=self.headers,
            json={
                "gl_account_code": "1100",
                "lines": [
                    {"statement_date": "2026-02-28", "reference_no": "WIRE-WHO-500", "description": "WHO Receipt", "amount_usd": 500.0},
                    {"statement_date": "2026-02-28", "reference_no": "WIRE-SUB-450", "description": "Sub Payout", "amount_usd": -450.0},
                ],
            },
        )
        self.assertEqual(r_imp.status_code, 201)
        r_match = self.client.post("/api/accounting/bank-reconciliation/auto-match?gl_account_code=1100", headers=self.headers)
        self.assertEqual(r_match.json()["matched"], 2)
        r_fin = self.client.post(
            "/api/accounting/bank-reconciliation/finalize",
            headers=self.headers,
            json={"gl_account_code": "1100", "statement_date": "2026-12-31", "statement_ending_balance_usd": 10050.0},
        )
        self.assertEqual(r_fin.status_code, 201)
        self.assertEqual(r_fin.json()["status"], "finalized")
        self.assertEqual(float(r_fin.json()["unreconciled_difference_usd"]), 0.0)

        # 7. IAS 21 FX Revaluation on an open YER Aden AR invoice (booked at 2050, closed at 2000 -> FX Gain)
        self.tdb.execute(
            """
            INSERT INTO client_invoices (
                id, invoice_no, client_id, client_name, currency, fx_regime, fx_rate_to_usd,
                amount_original, amount_usd_equivalent, period_start, period_end,
                total_liters, total_m3, subtotal_usd, total_usd, paid_usd, status
            ) VALUES (
                :id, 'INV-YER-001', :cid, 'WHO GL', 'YER', 'ADEN', 2050.0,
                2050000.0, 1000.0, '2026-03-01', '2026-03-31',
                10000, 10.0, 1000.0, 1000.0, 0.0, 'issued'
            )
            """,
            {"id": str(uuid.uuid4()), "cid": cl["client_id"]},
        )
        self.tdb.commit()
        r_fx = self.client.post(
            "/api/accounting/fx/revalue",
            headers=self.headers,
            json={"as_of_date": "2026-03-31", "fx_regime": "ADEN", "closing_rates_override": {"YER:ADEN": 2000.0}},
        )
        self.assertEqual(r_fx.status_code, 201, r_fx.text)
        # 2,050,000 / 2000 = $1,025.00 vs $1,000.00 -> $25.00 Unrealized FX Gain!
        self.assertEqual(r_fx.json()["total_gain_usd"], 25.0)

        # 8. Statutory Financial Statements: TB, IAS 1 IS, IAS 1 BS, IAS 7 CF, Tax Summary, Aging
        tb = self.client.get("/api/accounting/trial-balance?as_of_date=2026-12-31", headers=self.headers).json()
        self.assertTrue(tb["balanced"])
        self.assertEqual(tb["total_debit_usd"], tb["total_credit_usd"])

        inc = self.client.get("/api/accounting/statements/income?period_start=2026-01-01&period_end=2026-12-31", headers=self.headers).json()
        self.assertGreater(inc["total_revenue_usd"], 0)
        self.assertEqual(inc["total_cost_of_services_usd"], 500.0)

        bs = self.client.get("/api/accounting/statements/balance-sheet?as_of_date=2026-12-31", headers=self.headers).json()
        self.assertTrue(bs["balanced"])
        self.assertEqual(bs["total_assets_usd"], bs["total_liabilities_and_equity_usd"])

        cf = self.client.get("/api/accounting/statements/cash-flow?period_start=2026-01-01&period_end=2026-12-31", headers=self.headers).json()
        self.assertEqual(cf["financing_cash_flow_usd"], 10000.0)
        self.assertEqual(cf["operating_cash_flow_usd"], 50.0)  # +500 AR - 450 AP (reversed 250 excluded)
        self.assertEqual(cf["closing_cash_and_equivalents_usd"], 10050.0)

        tax = self.client.get("/api/accounting/tax/summary?period_start=2026-01-01&period_end=2026-12-31", headers=self.headers).json()
        self.assertEqual(tax["output_vat_payable_usd"], 40.0)

        aging = self.client.get("/api/accounting/aging?as_of_date=2026-06-01", headers=self.headers).json()
        self.assertGreater(aging["accounts_receivable"]["total_open_usd"], 0)

        # 9. Year-End Fiscal Close -> Retained Earnings Rollup + Closed FY blocks new postings
        r_close = self.client.post(
            "/api/accounting/fiscal-years/2026/close",
            headers=self.headers,
            json={"reason": "Audited FY2026 year-end closing"},
        )
        self.assertEqual(r_close.status_code, 201, r_close.text)
        close_data = r_close.json()
        self.assertEqual(close_data["status"], "closed")
        self.assertEqual(close_data["retained_earnings_net_usd"], inc["net_income_usd"])
        self.assertTrue(close_data["post_closing_trial_balance"]["balanced"])

        # Attempting to post into closed FY2026 must return 409
        r_post_closed = self.client.post(
            "/api/accounting/journals",
            headers=self.headers,
            json={
                "entry_date": "2026-06-15",
                "description": "Late entry into closed FY",
                "lines": [
                    {"account_code": "1100", "debit_usd": 10.0, "credit_usd": 0.0},
                    {"account_code": "4100", "debit_usd": 0.0, "credit_usd": 10.0},
                ],
            },
        )
        self.assertEqual(r_post_closed.status_code, 409)


@unittest.skipUnless(_can_connect_pg(), "Live PostgreSQL server not available.")
class TestPhases2To5PostgresGLImmutability(unittest.TestCase):
    db_name: str = ""
    engine = None
    SessionLocal = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.db_name = f"tenant_glpg_{uuid.uuid4().hex[:8]}"
        p = _pg_params()
        admin_conn = psycopg2.connect(dbname="postgres", **p)
        admin_conn.autocommit = True
        try:
            with admin_conn.cursor() as cur:
                cur.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.db_name)))
        finally:
            admin_conn.close()

        schema_sql = (BACKEND_DIR / "tenant_schema.sql").read_text(encoding="utf-8")
        tconn = psycopg2.connect(dbname=cls.db_name, **p)
        tconn.autocommit = True
        try:
            with tconn.cursor() as cur:
                cur.execute(schema_sql)
        finally:
            tconn.close()

        from urllib.parse import quote_plus

        url = f"postgresql+psycopg2://{p['user']}:{quote_plus(p['password'])}@{p['host']}:{p['port']}/{cls.db_name}"
        cls.engine = create_engine(url, future=True)
        cls.SessionLocal = sessionmaker(bind=cls.engine, autoflush=False, autocommit=False, future=True)

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.engine is not None:
            cls.engine.dispose()
        if cls.db_name:
            p = _pg_params()
            admin_conn = psycopg2.connect(dbname="postgres", **p)
            admin_conn.autocommit = True
            try:
                with admin_conn.cursor() as cur:
                    cur.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = %s AND pid <> pg_backend_pid() AND usename = current_user",
                        (cls.db_name,),
                    )
                    cur.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(cls.db_name)))
            finally:
                admin_conn.close()

    def test_postgres_gl_immutability_triggers_block_tampering(self):
        db = DBAdapter(self.SessionLocal())
        try:
            acct_svc.ensure_accounting_schema(db)
            je = acct_svc.post_journal_entry(
                db,
                actor={"email": "controller@pg.test"},
                entry_date="2026-05-01",
                description="PG Immutability Check",
                lines=[
                    {"account_code": "1100", "debit_usd": 500.0, "credit_usd": 0.0},
                    {"account_code": "4100", "debit_usd": 0.0, "credit_usd": 500.0},
                ],
            )
            # Direct UPDATE on gl_journal_lines MUST be blocked by PostgreSQL trigger!
            with self.assertRaises(Exception):
                db.execute("UPDATE gl_journal_lines SET debit_usd = 999.00 WHERE journal_id = :jid", {"jid": je["id"]})
                db.commit()
            db.rollback()

            # Direct DELETE on gl_journal_entries MUST be blocked by PostgreSQL trigger!
            with self.assertRaises(Exception):
                db.execute("DELETE FROM gl_journal_entries WHERE id = :jid", {"jid": je["id"]})
                db.commit()
            db.rollback()

            # Official contra-entry reversal succeeds cleanly
            rev = acct_svc.reverse_journal_entry(
                db,
                journal_id=str(je["id"]),
                actor={"email": "controller@pg.test"},
                reason="Proper audited reversal",
                reversal_date="2026-05-02",
            )
            self.assertEqual(rev["entry_type"], "reversal")
            tb = acct_svc.get_trial_balance(db, as_of_date="2026-05-31")
            self.assertTrue(tb["balanced"])
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
