"""
End-to-End Sub-Ledger & General Ledger Accounting Verification Suite:
1. Client AR flow: F-09 Invoice (DR 1200 / CR 4100) -> Partial Receipt (DR 1100 / CR 1200)
   -> Credit Note (DR 4100 / CR 1200) -> Exact running balance, FIFO AR Aging & EN/AR PDF/CSV exports.
2. Subcontractor AP flow: Payment Certificate (DR 5100 / CR 2100) -> Advance (DR 1250 / CR 1100)
   -> Offset Advance (DR 2100 / CR 1250) -> Final Payout (DR 2100 / CR 1100) -> Exact running balance.
3. Water Source AP accrual (DR 5110 / CR 2110) & Payout (DR 2110 / CR 1100).
4. Live GL <-> Sub-Ledger Reconciliation (`/api/accounting/reconciliation`):
   SUM(Client AR) == GL 1200, SUM(Sub AP) == GL 2100, SUM(WS AP) == GL 2110, Trial Balance DR == CR.
5. IFRS Financial Statements (Trial Balance, Income Statement with per-Client Gross Margin,
   Balance Sheet) + Branded PDF/CSV exports.
6. Immutable Reversing Journal Entry, Closed-Period 409 enforcement, and Strict 5-Portal RBAC 403 isolation.
"""

from __future__ import annotations

import os
import sys
import unittest
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("JWT_SECRET_KEY", "subledger-gl-accounting-secret-key-32-chars")

import auth
import data_control_service as dc_svc
import erp_service as erp
import idempotency as idem
import main as fastapi_main
import platform_control_service as psvc
import tenant_manager as tm_module
from test_phase2_backend import IsolatedERPTestHarness


class TestAccountingSubledgersAndGL(unittest.TestCase):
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
        self.tenant_id = str(self.tenant["id"])

        self.admin_token = auth.create_host_bound_token(
            user_id="10000000-0000-4000-8000-000000000001",
            email="admin@wac.wts-ye.online",
            full_name="WAC Admin",
            role="vendor_admin",
            tenant_id=self.tenant_id,
            tenant_slug="wac",
            host=self.host,
        )
        self.admin_headers = {
            "Host": self.host,
            "Authorization": f"Bearer {self.admin_token}",
            "X-Requested-With": "XMLHttpRequest",
        }
        self.actor = {
            "sub": "10000000-0000-4000-8000-000000000001",
            "email": "admin@wac.wts-ye.online",
            "role": "vendor_admin",
        }

    def tearDown(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.harness.close()

    def _headers_for(
        self,
        *,
        role: str,
        email: str,
        client_id: str | None = None,
        subcontractor_id: str | None = None,
        source_id: str | None = None,
        beneficiary_id: int | None = None,
    ) -> dict[str, str]:
        uid = str(uuid.uuid4())
        self.tdb.execute(
            """
            INSERT INTO users (id, email, password_hash, full_name, role, org_name, client_id, subcontractor_id, source_id, beneficiary_id, is_active, status, session_version)
            VALUES (:id, :email, 'x', :name, :role, 'Test Org', :cid, :sid, :src, :bid, 1, 'active', 1)
            """,
            {
                "id": uid,
                "email": email,
                "name": role,
                "role": role,
                "cid": client_id,
                "sid": subcontractor_id,
                "src": source_id,
                "bid": beneficiary_id,
            },
        )
        self.tdb.commit()
        tok = auth.create_host_bound_token(
            user_id=uid,
            email=email,
            full_name=role,
            role=role,
            tenant_id=self.tenant_id,
            tenant_slug="wac",
            host=self.host,
            client_id=client_id,
            subcontractor_id=subcontractor_id,
            source_id=source_id,
            beneficiary_id=beneficiary_id,
        )
        return {
            "Host": self.host,
            "Authorization": f"Bearer {tok}",
            "X-Requested-With": "XMLHttpRequest",
        }

    def test_end_to_end_client_ar_subcontractor_ap_water_source_reconciliation_and_rbac(self):
        # Seed operational master data: 2 Clients, 2 Subcontractors, 2 Water Sources
        cl_a = erp.create_client(self.tdb, tenant_id=self.tenant_id, payload={"client_code": "WHO-AR", "client_name": "WHO Yemen"})
        cl_b = erp.create_client(self.tdb, tenant_id=self.tenant_id, payload={"client_code": "UNI-AR", "client_name": "UNICEF Yemen"})
        sub_a = erp.create_subcontractor(self.tdb, tenant_id=self.tenant_id, payload={"vendor_code": "SUB-A", "vendor_name": "Al-Amal Tankers"})
        sub_b = erp.create_subcontractor(self.tdb, tenant_id=self.tenant_id, payload={"vendor_code": "SUB-B", "vendor_name": "Red Sea Haulage"})

        ws_a_id = str(uuid.uuid4())
        ws_b_id = str(uuid.uuid4())
        self.tdb.execute(
            """
            INSERT INTO water_sources (id, tenant_id, vendor_id, name, code, governorate, daily_capacity_m3, cost_per_m3_usd, approval_status)
            VALUES (:id, :tid, :vid, :name, :code, 'Aden', 500, 1.50, 'approved')
            """,
            {"id": ws_a_id, "tid": self.tenant_id, "vid": self.tenant_id, "name": "Bir Nasir Well #1", "code": "WS-ADEN-01"},
        )
        self.tdb.execute(
            """
            INSERT INTO water_sources (id, tenant_id, vendor_id, name, code, governorate, daily_capacity_m3, cost_per_m3_usd, approval_status)
            VALUES (:id, :tid, :vid, :name, :code, 'Lahj', 300, 1.75, 'approved')
            """,
            {"id": ws_b_id, "tid": self.tenant_id, "vid": self.tenant_id, "name": "Al-Hawtah Borehole #2", "code": "WS-LAHJ-02"},
        )
        self.tdb.commit()

        lta = self.tdb.fetch_one("SELECT id, hub_fo, destination FROM lta_rates LIMIT 1")
        fac = erp.create_facility(
            self.tdb,
            {
                "client_id": cl_a["client_id"],
                "name": "Al-Gamhouria Hospital",
                "hub_fo": lta["hub_fo"],
                "destination": lta["destination"],
                "lta_rate_id": lta["id"],
                "monthly_liters": 200000,
                "duration_months": 6,
                "km_asphalt": 10,
            },
        )
        erp.upsert_subcontractor_rate(
            self.tdb,
            {"subcontractor_id": sub_a["subcontractor_id"], "facility_id": fac["id"], "cost_rate_usd": 6.0, "rate_type": "per_m3"},
        )
        d1 = erp.create_delivery(
            self.tdb,
            actor=self.actor,
            payload={
                "client_id": cl_a["client_id"],
                "facility_id": fac["id"],
                "subcontractor_id": sub_a["subcontractor_id"],
                "delivery_date": "2026-02-10",
                "qty_liters": 100000,  # 100 m3 -> Subcontractor cost = $600.00
                "waybill_no": "WB-SUBLEDGER-01",
                "pod_signed": True,
            },
        )
        erp.verify_delivery(self.tdb, actor=self.actor, delivery_id=d1["id"], status="Verified")

        # -----------------------------------------------------------------
        # 1. CLIENT AR FLOW: F-09 Invoice -> Partial Receipt -> Credit Note
        # -----------------------------------------------------------------
        cl_inv = erp.generate_client_invoice(
            self.tdb,
            {
                "client_id": cl_a["client_id"],
                "client_name": "WHO Yemen",
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
                "due_date": "2026-03-10",
            },
            master_db=self.mdb,
        )
        erp.update_client_invoice_status(self.tdb, cl_inv["id"], "issued")
        inv_total = round(float(cl_inv["total_usd"]), 2)
        self.assertGreater(inv_total, 200.0)

        # Partial Receipt ($200.00) via POST /api/accounting/payments (idempotent)
        partial_rcp = 200.00
        r_rcp = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "rcp-who-1"},
            json={
                "direction": "receipt",
                "party_type": "client",
                "party_id": cl_a["client_id"],
                "invoice_or_cert_id": cl_inv["id"],
                "amount_usd": partial_rcp,
                "payment_date": "2026-03-05",
                "payment_method": "BANK_TRANSFER",
                "bank_reference": "SWIFT-WHO-200",
            },
        )
        self.assertEqual(r_rcp.status_code, 201, r_rcp.text)
        # Verify invoice status auto-updated to partially_paid
        inv_after_rcp = self.tdb.fetch_one("SELECT paid_usd, status FROM client_invoices WHERE id = :id", {"id": cl_inv["id"]})
        self.assertEqual(float(inv_after_rcp["paid_usd"]), 200.0)
        self.assertEqual(inv_after_rcp["status"], "partially_paid")

        # Issue Client Credit Note ($50.00) via POST /api/accounting/credit-debit-notes
        cn_amt = 50.00
        r_cn = self.client.post(
            "/api/accounting/credit-debit-notes",
            headers={**self.admin_headers, "Idempotency-Key": "cn-who-1"},
            json={
                "note_type": "credit_note",
                "party_type": "client",
                "party_id": cl_a["client_id"],
                "invoice_or_cert_id": cl_inv["id"],
                "amount_usd": cn_amt,
                "reason": "Agreed volume discount credit memo",
                "entry_date": "2026-03-12",
            },
        )
        self.assertEqual(r_cn.status_code, 201, r_cn.text)

        expected_ar_bal = round(inv_total - partial_rcp - cn_amt, 2)
        r_cl_stmt = self.client.get(
            f"/api/accounting/subledgers/client/{cl_a['client_id']}/statement?date_to=2026-04-20",
            headers=self.admin_headers,
        )
        self.assertEqual(r_cl_stmt.status_code, 200, r_cl_stmt.text)
        cl_stmt = r_cl_stmt.json()
        self.assertEqual(cl_stmt["total_debit"], inv_total)
        self.assertEqual(cl_stmt["total_credit"], round(partial_rcp + cn_amt, 2))
        self.assertEqual(cl_stmt["closing_balance"], expected_ar_bal)
        self.assertEqual(len(cl_stmt["entries"]), 3)
        self.assertEqual([e["reference_type"] for e in cl_stmt["entries"]], ["F-09", "PAY", "CN"])
        self.assertEqual(cl_stmt["entries"][-1]["running_balance"], expected_ar_bal)

        # Verify AR Aging buckets (due_date 2026-03-10, as_of_date 2026-04-20 -> 41 days past due -> 31_60 bucket!)
        r_cl_sub = self.client.get("/api/accounting/subledgers/client?as_of_date=2026-04-20", headers=self.admin_headers)
        self.assertEqual(r_cl_sub.status_code, 200)
        who_row = next(x for x in r_cl_sub.json()["items"] if x["party_id"] == cl_a["client_id"])
        self.assertEqual(who_row["closing_balance"], expected_ar_bal)
        self.assertEqual(who_row["aging"]["31_60"], expected_ar_bal)
        self.assertEqual(who_row["overdue_amount"], expected_ar_bal)

        # Branded EN & AR PDF + CSV exports
        for lang in ("en", "ar"):
            r_pdf = self.client.get(
                f"/api/accounting/subledgers/client/{cl_a['client_id']}/statement/export-pdf?lang={lang}",
                headers=self.admin_headers,
            )
            self.assertEqual(r_pdf.status_code, 200)
            self.assertEqual(r_pdf.headers["content-type"], "application/pdf")
            self.assertTrue(r_pdf.content.startswith(b"%PDF-"))

            r_csv = self.client.get(
                f"/api/accounting/subledgers/client/{cl_a['client_id']}/statement/export-csv?lang={lang}",
                headers=self.admin_headers,
            )
            self.assertEqual(r_csv.status_code, 200)
            self.assertTrue(r_csv.content.startswith(b"\xef\xbb\xbf"))  # UTF-8 BOM

        # -----------------------------------------------------------------
        # 2. SUBCONTRACTOR AP FLOW: Cert ($600) -> Advance ($150) -> Offset ($150) -> Payout ($450)
        # -----------------------------------------------------------------
        sub_cert = erp.submit_subcontractor_invoice(
            self.tdb,
            subcontractor_id=sub_a["subcontractor_id"],
            payload={"period_start": "2026-02-01", "period_end": "2026-02-28"},
            master_db=self.mdb,
        )
        erp.review_subcontractor_invoice(self.tdb, invoice_id=sub_cert["id"], decision="approved")

        # Fuel Advance ($150.00 -> DR 1250 / CR 1100)
        r_adv = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "adv-sub-1"},
            json={
                "direction": "advance",
                "party_type": "subcontractor",
                "party_id": sub_a["subcontractor_id"],
                "amount_usd": 150.00,
                "payment_date": "2026-03-01",
                "payment_method": "CASH_OFFICE",
                "notes": "Fuel mobilization advance",
            },
        )
        self.assertEqual(r_adv.status_code, 201, r_adv.text)

        # Over-offsetting advance ($200 > $150) MUST return 409
        r_over_off = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "off-sub-fail"},
            json={
                "direction": "advance_offset",
                "party_type": "subcontractor",
                "party_id": sub_a["subcontractor_id"],
                "amount_usd": 200.00,
                "payment_date": "2026-03-02",
            },
        )
        self.assertEqual(r_over_off.status_code, 409)

        # Offset Advance ($150.00 -> DR 2100 / CR 1250)
        r_off = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "off-sub-1"},
            json={
                "direction": "advance_offset",
                "party_type": "subcontractor",
                "party_id": sub_a["subcontractor_id"],
                "invoice_or_cert_id": sub_cert["id"],
                "amount_usd": 150.00,
                "payment_date": "2026-03-03",
            },
        )
        self.assertEqual(r_off.status_code, 201, r_off.text)

        # Final Payout ($450.00 -> DR 2100 / CR 1100)
        r_pay = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "pay-sub-1"},
            json={
                "direction": "payout",
                "party_type": "subcontractor",
                "party_id": sub_a["subcontractor_id"],
                "invoice_or_cert_id": sub_cert["id"],
                "amount_usd": 450.00,
                "payment_date": "2026-03-06",
                "payment_method": "AL_KURAIMI_MKURAIMI",
                "bank_reference": "KUR-SUB-450",
            },
        )
        self.assertEqual(r_pay.status_code, 201, r_pay.text)

        r_sub_stmt = self.client.get(
            f"/api/accounting/subledgers/subcontractor/{sub_a['subcontractor_id']}/statement",
            headers=self.admin_headers,
        )
        self.assertEqual(r_sub_stmt.status_code, 200)
        sub_stmt = r_sub_stmt.json()
        self.assertEqual(sub_stmt["total_credit"], 600.0)
        self.assertEqual(sub_stmt["total_debit"], 600.0)
        self.assertEqual(sub_stmt["closing_balance"], 0.0)
        self.assertEqual(sub_stmt["advances_balance"], 0.0)
        self.assertEqual([e["reference_type"] for e in sub_stmt["entries"]], ["PC", "OFFSET", "PAY"])

        # -----------------------------------------------------------------
        # 3. WATER SOURCE AP FLOW: 200 m3 * $1.50 = $300.00 Accrual -> $120.00 Payout
        # -----------------------------------------------------------------
        r_ws_chg = self.client.post(
            "/api/accounting/water-source-charges",
            headers={**self.admin_headers, "Idempotency-Key": "ws-chg-1"},
            json={
                "source_id": ws_a_id,
                "entry_date": "2026-03-04",
                "volume_m3": 200.0,
                "rate_per_m3_usd": 1.50,
                "description": "March 2026 Wellhead Extraction (200 m3)",
            },
        )
        self.assertEqual(r_ws_chg.status_code, 201, r_ws_chg.text)

        r_ws_pay = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "ws-pay-1"},
            json={
                "direction": "payout",
                "party_type": "water_source",
                "party_id": ws_a_id,
                "amount_usd": 120.00,
                "payment_date": "2026-03-08",
                "payment_method": "BANK_TRANSFER",
                "bank_reference": "WIRE-WS-120",
            },
        )
        self.assertEqual(r_ws_pay.status_code, 201, r_ws_pay.text)

        r_ws_stmt = self.client.get(
            f"/api/accounting/subledgers/water_source/{ws_a_id}/statement",
            headers=self.admin_headers,
        )
        self.assertEqual(r_ws_stmt.status_code, 200)
        ws_stmt = r_ws_stmt.json()
        self.assertEqual(ws_stmt["total_credit"], 300.0)
        self.assertEqual(ws_stmt["total_debit"], 120.0)
        self.assertEqual(ws_stmt["closing_balance"], 180.0)

        # -----------------------------------------------------------------
        # 4. LIVE GL <-> SUB-LEDGER RECONCILIATION & IFRS REPORTS
        # -----------------------------------------------------------------
        r_rec = self.client.get("/api/accounting/reconciliation?as_of_date=2026-12-31", headers=self.admin_headers)
        self.assertEqual(r_rec.status_code, 200, r_rec.text)
        rec = r_rec.json()
        self.assertTrue(rec["all_reconciled"], rec)
        self.assertTrue(rec["client_ar"]["matched"])
        self.assertEqual(rec["client_ar"]["gl_balance"], expected_ar_bal)
        self.assertEqual(rec["client_ar"]["subledger_total"], expected_ar_bal)
        self.assertTrue(rec["subcontractor_ap"]["matched"])
        self.assertEqual(rec["subcontractor_ap"]["gl_balance"], 0.0)
        self.assertTrue(rec["water_source_ap"]["matched"])
        self.assertEqual(rec["water_source_ap"]["gl_balance"], 180.0)
        self.assertTrue(rec["subcontractor_advances"]["matched"])
        self.assertEqual(rec["subcontractor_advances"]["gl_balance"], 0.0)
        self.assertTrue(rec["trial_balance"]["balanced"])
        self.assertEqual(rec["trial_balance"]["total_debit_usd"], rec["trial_balance"]["total_credit_usd"])

        # IFRS Report endpoints + per-Client Gross Margin + PDF/CSV exports
        r_tb = self.client.get("/api/accounting/reports/trial-balance?as_of_date=2026-12-31", headers=self.admin_headers)
        self.assertEqual(r_tb.status_code, 200)
        self.assertTrue(r_tb.json()["balanced"])

        r_is = self.client.get(
            "/api/accounting/reports/income-statement?period_start=2026-01-01&period_end=2026-12-31",
            headers=self.admin_headers,
        )
        self.assertEqual(r_is.status_code, 200)
        is_data = r_is.json()
        self.assertEqual(is_data["total_revenue_usd"], round(inv_total - cn_amt, 2))
        self.assertEqual(is_data["total_cost_of_services_usd"], 900.0)  # 600 sub + 300 water source
        self.assertTrue(any(cm["client_id"] == cl_a["client_id"] for cm in is_data["client_margins"]))

        r_bs = self.client.get("/api/accounting/reports/balance-sheet?as_of_date=2026-12-31", headers=self.admin_headers)
        self.assertEqual(r_bs.status_code, 200)
        self.assertTrue(r_bs.json()["balanced"])

        for rep in ("trial-balance", "income-statement", "balance-sheet"):
            rp = self.client.get(f"/api/accounting/reports/{rep}/export-pdf?lang=ar", headers=self.admin_headers)
            self.assertEqual(rp.status_code, 200)
            self.assertTrue(rp.content.startswith(b"%PDF-"))
            rc = self.client.get(f"/api/accounting/reports/{rep}/export-csv?lang=en", headers=self.admin_headers)
            self.assertEqual(rc.status_code, 200)
            self.assertTrue(rc.content.startswith(b"\xef\xbb\xbf"))

        # -----------------------------------------------------------------
        # 5. REVERSING JOURNAL ENTRY & CLOSED-PERIOD 409 REJECTION
        # -----------------------------------------------------------------
        r_man = self.client.post(
            "/api/accounting/journals",
            headers={**self.admin_headers, "Idempotency-Key": "man-rev-1"},
            json={
                "entry_date": "2026-03-15",
                "description": "Accidental duplicate admin expense",
                "lines": [
                    {"account_code": "5250", "debit_usd": 75.50, "credit_usd": 0.0},
                    {"account_code": "1100", "debit_usd": 0.0, "credit_usd": 75.50},
                ],
            },
        )
        self.assertEqual(r_man.status_code, 201)
        man_id = r_man.json()["id"]
        r_rev = self.client.post(
            f"/api/accounting/journals/{man_id}/reverse",
            headers={**self.admin_headers, "Idempotency-Key": "man-rev-2"},
            json={"reason": "Entered in error — reversing", "reversal_date": "2026-03-16"},
        )
        self.assertEqual(r_rev.status_code, 201, r_rev.text)
        self.assertEqual(r_rev.json()["entry_type"], "reversal")

        # Close period 2026-05 -> posting payments or notes in 2026-05 MUST return 409
        dc_svc.close_accounting_period(
            self.tdb, tenant_id=self.tenant_id, period_yyyy_mm="2026-05", actor=self.actor, reason="May closed"
        )
        r_closed_pay = self.client.post(
            "/api/accounting/payments",
            headers={**self.admin_headers, "Idempotency-Key": "closed-pay-1"},
            json={
                "direction": "receipt",
                "party_type": "client",
                "party_id": cl_a["client_id"],
                "amount_usd": 10.00,
                "payment_date": "2026-05-15",
            },
        )
        self.assertEqual(r_closed_pay.status_code, 409)
        r_closed_cn = self.client.post(
            "/api/accounting/credit-debit-notes",
            headers={**self.admin_headers, "Idempotency-Key": "closed-cn-1"},
            json={
                "note_type": "credit_note",
                "party_type": "client",
                "party_id": cl_a["client_id"],
                "amount_usd": 10.00,
                "reason": "Backdated into closed month",
                "entry_date": "2026-05-20",
            },
        )
        self.assertEqual(r_closed_cn.status_code, 409)

        # -----------------------------------------------------------------
        # 6. STRICT 5-PORTAL CROSS-PARTY 403 ISOLATION
        # -----------------------------------------------------------------
        client_a_hdrs = self._headers_for(role="client_portal", email="who@client.test", client_id=cl_a["client_id"])
        sub_a_hdrs = self._headers_for(role="subcontractor_portal", email="amal@sub.test", subcontractor_id=sub_a["subcontractor_id"])
        ws_a_hdrs = self._headers_for(role="water_source_portal", email="well1@ws.test", source_id=ws_a_id)
        ben_hdrs = self._headers_for(role="beneficiary_portal", email="hosp@ben.test", client_id=cl_a["client_id"], beneficiary_id=fac["id"])

        # Client A: OWN statement 200 (+ PDF/CSV 200); Client B 403; Subcontractor 403; Admin GL/Recon 403
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/client/{cl_a['client_id']}/statement", headers=client_a_hdrs).status_code,
            200,
        )
        self.assertEqual(
            self.client.get("/api/accounting/subledgers/client/me/statement/export-pdf?lang=en", headers=client_a_hdrs).status_code,
            200,
        )
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/client/{cl_b['client_id']}/statement", headers=client_a_hdrs).status_code,
            403,
        )
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/subcontractor/{sub_a['subcontractor_id']}/statement", headers=client_a_hdrs).status_code,
            403,
        )
        self.assertEqual(self.client.get("/api/accounting/subledgers/client", headers=client_a_hdrs).status_code, 403)
        self.assertEqual(self.client.get("/api/accounting/reconciliation", headers=client_a_hdrs).status_code, 403)
        self.assertEqual(self.client.get("/api/accounting/reports/income-statement", headers=client_a_hdrs).status_code, 403)

        # Subcontractor A: OWN statement 200; Subcontractor B 403; Client A 403
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/subcontractor/{sub_a['subcontractor_id']}/statement", headers=sub_a_hdrs).status_code,
            200,
        )
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/subcontractor/{sub_b['subcontractor_id']}/statement", headers=sub_a_hdrs).status_code,
            403,
        )
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/client/{cl_a['client_id']}/statement", headers=sub_a_hdrs).status_code,
            403,
        )

        # Water Source A: OWN statement 200; Water Source B 403; Subcontractor 403
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/water_source/{ws_a_id}/statement", headers=ws_a_hdrs).status_code,
            200,
        )
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/water_source/{ws_b_id}/statement", headers=ws_a_hdrs).status_code,
            403,
        )
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/subcontractor/{sub_a['subcontractor_id']}/statement", headers=ws_a_hdrs).status_code,
            403,
        )

        # Beneficiary Portal: ALWAYS 403 on all accounting endpoints
        self.assertEqual(
            self.client.get(f"/api/accounting/subledgers/client/{cl_a['client_id']}/statement", headers=ben_hdrs).status_code,
            403,
        )
        self.assertEqual(self.client.get("/api/accounting/reconciliation", headers=ben_hdrs).status_code, 403)
        self.assertEqual(self.client.get("/api/accounting/coa", headers=ben_hdrs).status_code, 403)


if __name__ == "__main__":
    unittest.main()
