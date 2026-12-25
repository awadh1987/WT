"""
Canonical KPI & Unit Reconciliation Test Suite (`backend/tests/test_canonical_kpi_reconciliation.py`).
Verifies exact Decimal parity across:
  - GET /api/admin/dashboard
  - GET /api/workbooks/v9/executive-dashboard
  - GET /api/admin/gross-margin
  - GET /api/admin/deliveries
  - GET /api/workbooks/v9/budget-lines
  - GET /api/accounting/reconciliation (all_reconciled=true, Trial Balance DR == CR)
with active + soft-deleted facilities, Verified + Pending + Rejected + soft-deleted deliveries,
subcontractor_rate_lines accrual before payment certificates, annual_budget_cap_usd settings,
and strict 5-portal zero-knowledge role projection.
"""

from __future__ import annotations

import sys
import unittest
from decimal import Decimal
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import main as fastapi_main
import tenant_manager as tm_module
import workbooks_service as wb_svc
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestCanonicalKpiReconciliation(unittest.TestCase):
    def setUp(self):
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.host_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}
        self.tdb = self.env.tenant_dbs["tenant_wac"]
        wb_svc.ensure_workbooks_schema(self.tdb)

        r_admin = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_admin.status_code, 200, r_admin.text)
        self.admin_headers = {
            **self.host_headers,
            "Authorization": f"Bearer {r_admin.json()['access_token']}",
        }

    def _create_and_login_user(self, *, role: str, email: str, full_name: str, **scope) -> dict[str, str]:
        r = self.client.post(
            "/api/users",
            headers=self.admin_headers,
            json={
                "role": role,
                "email": email,
                "full_name": full_name,
                "org_name": "Scoped Org",
                "password": "ScopedUser#2026!",
                "generate_temp_password": False,
                "must_change_password": False,
                **scope,
            },
        )
        self.assertIn(r.status_code, (200, 201), r.text)
        r_login = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": email, "password": "ScopedUser#2026!", "selected_portal": role},
        )
        self.assertEqual(r_login.status_code, 200, r_login.text)
        return {
            **self.host_headers,
            "Authorization": f"Bearer {r_login.json()['access_token']}",
        }

    def test_canonical_kpis_reconcile_across_all_modules_with_zero_soft_delete_leaks(self):
        # 1. Create client & subcontractor
        r_cl = self.client.post(
            "/api/clients",
            headers=self.admin_headers,
            json={"client_code": "WHO-REC", "client_name": "WHO Reconciliation Client"},
        )
        self.assertEqual(r_cl.status_code, 201, r_cl.text)
        client_id = r_cl.json()["client_id"]

        r_sub = self.client.post(
            "/api/subcontractors",
            headers=self.admin_headers,
            json={"vendor_code": "SUB-REC", "vendor_name": "Sahar Reconciliation Fleet"},
        )
        self.assertEqual(r_sub.status_code, 201, r_sub.text)
        sub_id = r_sub.json()["subcontractor_id"]

        # 2. Seed active facility A via Workbook v9 budget-lines:
        #    monthly_liters = 200,000 L, duration_months = 3 -> contracted_liters = 600,000 L (600 m3)
        #    Aden FO | Abyan: water 1.00 + 10*0.85 + 2*0.95 = $11.40/m3 -> contracted_budget = $6,840.00
        r_bl_a = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": client_id,
                "facility_name": "Active Hospital A",
                "hub_destination": "Aden FO | Abyan",
                "monthly_liters": 200000,
                "duration_months": 3,
                "km_asphalt": 10,
                "km_non_asphalt": 2,
                "km_pumpy": 0,
            },
        )
        self.assertEqual(r_bl_a.status_code, 201, r_bl_a.text)
        bl_a = r_bl_a.json()
        fac_a = int(bl_a["facility_id"])

        # 3. Seed facility B and soft-delete it (deleted_at IS NOT NULL, is_active = FALSE)
        r_bl_b = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": client_id,
                "facility_name": "Soft-Deleted Clinic B",
                "hub_destination": "Aden FO | Abyan",
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 10,
                "km_non_asphalt": 2,
                "km_pumpy": 0,
            },
        )
        self.assertEqual(r_bl_b.status_code, 201, r_bl_b.text)
        fac_b = int(r_bl_b.json()["facility_id"])
        r_del_b = self.client.delete(f"/api/admin/facilities/{fac_b}", headers=self.admin_headers)
        self.assertEqual(r_del_b.status_code, 200, r_del_b.text)

        # 4. Assign Subcontractor Rate Line ONLY in `subcontractor_rate_lines` (Workbook V1 Rate Card):
        #    water 0.70 + 10*0.60 + 2*0.70 = $8.10/m3 -> for 60 m3 verified, accrued cost = $486.00
        r_rl = self.client.post(
            "/api/workbooks/v1/rate-lines",
            headers=self.admin_headers,
            json={
                "subcontractor_id": sub_id,
                "facility_id": fac_a,
                "facility_name": "Active Hospital A",
                "governorate_area": "Abyan",
                "assigned_monthly_liters": 200000,
                "duration_months": 3,
                "water_rate_usd_m3": 0.70,
                "asphalt_rate_usd_km": 0.60,
                "non_asphalt_rate_usd_km": 0.70,
                "pumpy_rate_usd_km": 0.90,
                "km_asphalt": 10,
                "km_non_asphalt": 2,
                "km_pumpy": 0,
            },
        )
        self.assertEqual(r_rl.status_code, 201, r_rl.text)

        # 5. Seed deliveries:
        #    - Active fac A: 60,000 L Verified (60 m3)
        #    - Active fac A: 25,000 L Pending  (25 m3)
        #    - Active fac A: 15,000 L Rejected (excluded)
        #    - Active fac A: 10,000 L Verified but soft-deleted (excluded)
        #    - Soft-deleted fac B: 100,000 L Verified (MUST be excluded everywhere!)
        deliveries_seed = [
            (fac_a, "2026-06-01", 60000, "WB-A-VER", "Verified", 1, None),
            (fac_a, "2026-06-02", 25000, "WB-A-PEN", "Pending", 0, None),
            (fac_a, "2026-06-03", 15000, "WB-A-REJ", "Rejected", 0, None),
            (fac_a, "2026-06-04", 10000, "WB-A-DEL", "Verified", 1, "2026-06-05T00:00:00Z"),
            (fac_b, "2026-06-05", 100000, "WB-B-LEAK", "Verified", 1, None),
        ]
        for fid, dt, qty, wb, st, pod, del_at in deliveries_seed:
            self.tdb.execute(
                """
                INSERT INTO daily_deliveries (
                    client_id, facility_id, subcontractor_id, delivery_date,
                    planned_m3, delivered_m3, qty_liters, trip_count,
                    waybill_no, tanker_clean, pod_signed, status, deleted_at
                ) VALUES (
                    :cid, :fid, :sid, :dt,
                    :m3, :m3, :qty, 1,
                    :wb, 1, :pod, :st, :del_at
                )
                """,
                {
                    "cid": client_id,
                    "fid": fid,
                    "sid": sub_id,
                    "dt": dt,
                    "m3": qty / 1000.0,
                    "qty": qty,
                    "wb": wb,
                    "pod": pod,
                    "st": st,
                    "del_at": del_at,
                },
            )
        self.tdb.commit()

        # 6. Configure workspace annual_budget_cap_usd = $800.00 -> utilization = 684/800 = 85.50% (warning)
        r_set = self.client.patch(
            "/api/admin/erp-settings",
            headers=self.admin_headers,
            json={"annual_budget_cap_usd": 800.00},
        )
        self.assertEqual(r_set.status_code, 200, r_set.text)
        self.assertEqual(Decimal(str(r_set.json()["annual_budget_cap_usd"])), Decimal("800.0"))

        # 7. Query ALL canonical endpoints scoped to client_id
        r_dash = self.client.get(f"/api/admin/dashboard?client_id={client_id}", headers=self.admin_headers)
        r_wb_exec = self.client.get(
            f"/api/workbooks/v9/executive-dashboard?client_id={client_id}", headers=self.admin_headers
        )
        r_margin = self.client.get(f"/api/admin/gross-margin?client_id={client_id}", headers=self.admin_headers)
        r_deliv = self.client.get(f"/api/admin/deliveries?client_id={client_id}", headers=self.admin_headers)
        r_bl_list = self.client.get(f"/api/workbooks/v9/budget-lines?client_id={client_id}", headers=self.admin_headers)
        r_acct = self.client.get("/api/accounting/reconciliation", headers=self.admin_headers)

        for resp in (r_dash, r_wb_exec, r_margin, r_deliv, r_bl_list, r_acct):
            self.assertEqual(resp.status_code, 200, resp.text)

        dash = r_dash.json()
        wb_exec = r_wb_exec.json()
        margin = r_margin.json()
        deliveries = r_deliv.json()
        bl_list = r_bl_list.json()
        acct = r_acct.json()

        # 8. Confirm zero soft-deleted facility leaks in /api/admin/deliveries and /api/workbooks/v9/budget-lines
        deliv_fids = {int(d["facility_id"]) for d in deliveries}
        self.assertNotIn(fac_b, deliv_fids, "Soft-deleted facility delivery leaked into /api/admin/deliveries")
        self.assertNotIn("WB-A-DEL", {d.get("waybill_no") for d in deliveries})
        self.assertEqual(bl_list["totals"]["total_period_liters"], 600000)

        # 9. Exact Decimal parity across Executive Dashboard, Workbook Core v9, and Gross Margin Analytics
        expected_unit_lta = Decimal("11.40")
        expected_unit_sub = Decimal("8.10")
        expected_contracted_budget = Decimal("6840.00")  # 600 m3 * 11.40
        expected_verified_rev = Decimal("60") * expected_unit_lta  # 684.00
        expected_accrued_cost = Decimal("60") * expected_unit_sub  # 486.00
        expected_net_margin = expected_verified_rev - expected_accrued_cost  # 198.00

        for label, payload in (("dashboard", dash), ("wb_exec", wb_exec), ("gross_margin", margin)):
            self.assertEqual(payload["active_facility_count"], 1, label)
            self.assertEqual(payload["contracted_liters"], 600000, label)
            self.assertEqual(payload["verified_liters"], 60000, label)
            self.assertEqual(payload["pending_liters"], 25000, label)
            self.assertEqual(payload["total_delivered_liters"], 85000, label)
            self.assertEqual(Decimal(str(payload["verified_m3"])), Decimal("60.0"), label)
            self.assertEqual(Decimal(str(payload["pending_m3"])), Decimal("25.0"), label)
            self.assertEqual(Decimal(str(payload["total_delivered_m3"])), Decimal("85.0"), label)
            self.assertEqual(Decimal(str(payload["contracted_budget_usd"])), expected_contracted_budget, label)
            self.assertEqual(Decimal(str(payload["verified_revenue_usd"])), expected_verified_rev, label)
            self.assertEqual(Decimal(str(payload["accrued_subcontractor_cost_usd"])), expected_accrued_cost, label)
            self.assertEqual(Decimal(str(payload["net_gross_margin_usd"])), expected_net_margin, label)
            self.assertEqual(Decimal(str(payload["certified_payable_usd"])), Decimal("0.0"), label)
            self.assertEqual(payload["budget_cap_source"], "workspace_settings", label)
            self.assertEqual(Decimal(str(payload["effective_budget_cap_usd"])), Decimal("800.0"), label)
            self.assertEqual(payload["budget_cap_status"]["status"], "warning", label)

        # 10. Accounting Hub GL reconciliation remains 100% intact
        self.assertTrue(acct["all_reconciled"])
        self.assertTrue(acct["trial_balance"]["balanced"])

        # 11. Zero-knowledge role projection on /api/workbooks/v9/executive-dashboard
        client_headers = self._create_and_login_user(
            role="client_portal",
            email="client.rec@wac.wts-ye.online",
            full_name="Client Rec User",
            client_id=client_id,
        )
        r_cl_exec = self.client.get("/api/workbooks/v9/executive-dashboard", headers=client_headers)
        self.assertEqual(r_cl_exec.status_code, 200, r_cl_exec.text)
        cl_exec = r_cl_exec.json()
        self.assertEqual(cl_exec["verified_liters"], 60000)
        self.assertNotIn("accrued_subcontractor_cost_usd", cl_exec)
        self.assertNotIn("net_gross_margin_usd", cl_exec)

        sub_headers = self._create_and_login_user(
            role="subcontractor_portal",
            email="sub.rec@wac.wts-ye.online",
            full_name="Sub Rec User",
            subcontractor_id=sub_id,
        )
        r_sub_exec = self.client.get("/api/workbooks/v9/executive-dashboard", headers=sub_headers)
        self.assertEqual(r_sub_exec.status_code, 200, r_sub_exec.text)
        sub_exec = r_sub_exec.json()
        self.assertEqual(sub_exec["verified_liters"], 60000)
        self.assertEqual(Decimal(str(sub_exec["accrued_subcontractor_cost_usd"])), expected_accrued_cost)
        self.assertNotIn("verified_revenue_usd", sub_exec)
        self.assertNotIn("net_gross_margin_usd", sub_exec)


if __name__ == "__main__":
    unittest.main()
