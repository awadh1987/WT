"""
Canonical Workbook Templates, Expanded Beneficiaries/Water Sources Import-Export,
Tenant Control Panel CRUD, Client-Approval & POD/FRC Gates, Double-Entry GL Posting,
and Cross-Party 403/409 Isolation Suite.
"""

from __future__ import annotations

import io
import sys
import unittest
from decimal import Decimal
from pathlib import Path

import openpyxl

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import excel_service as excel_svc
import main as fastapi_main
import tenant_manager as tm_module
import workbooks_service as wb_svc
import wts_five_portal_service as wts
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestCanonicalTemplatesAndTenantControl(unittest.TestCase):
    def setUp(self):
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.host_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        self.tdb = self.env.tenant_dbs["tenant_wac"]
        wac = self.env.master_db.fetch_one("SELECT id FROM tenants WHERE slug = 'wac'")
        self.tenant_id = str(wac["id"])
        wb_svc.ensure_workbooks_schema(self.tdb)

        # Login as vendor_admin
        r_admin = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_admin.status_code, 200, r_admin.text)
        self.admin_token = r_admin.json()["access_token"]
        self.admin_headers = {**self.host_headers, "Authorization": f"Bearer {self.admin_token}"}

    def _auth_headers(self, token: str) -> dict[str, str]:
        return {**self.host_headers, "Authorization": f"Bearer {token}"}

    def _create_and_login_user(self, *, role: str, email: str, full_name: str, **scope) -> tuple[str, str]:
        r = self.client.post(
            "/api/users",
            headers=self.admin_headers,
            json={
                "role": role,
                "email": email,
                "full_name": full_name,
                "org_name": "Test Org",
                "password": "ScopedUser#2026!",
                "generate_temp_password": False,
                "must_change_password": False,
                **scope,
            },
        )
        self.assertIn(r.status_code, (200, 201), r.text)
        uid = r.json()["id"]
        r_login = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": email, "password": "ScopedUser#2026!", "selected_portal": role},
        )
        self.assertEqual(r_login.status_code, 200, r_login.text)
        return uid, r_login.json()["access_token"]

    def test_1_canonical_template_registry_and_workbook_parity(self):
        r = self.client.get("/api/workbooks/templates/registry", headers=self.admin_headers)
        self.assertEqual(r.status_code, 200, r.text)
        reg = r.json()
        self.assertEqual(reg["client"]["lta_ref"], "LRPS-9176019")
        self.assertEqual(reg["client"]["yemen_weekend_days"], ["Fri", "Sat"])
        self.assertEqual(reg["client"]["filename"], "tenant_clint_Water_Trucking_template.xlsx")
        self.assertTrue(reg["client"]["template_present"])
        self.assertIn("Beneficiaries & HFs", reg["client"]["expanded_sheets"])
        self.assertIn("Water Sources", reg["client"]["expanded_sheets"])
        self.assertEqual(reg["subcontractor"]["filename"], "tenant_subcontractor_Water_Trucking_Template.xlsx")
        self.assertTrue(reg["subcontractor"]["template_present"])
        self.assertIn("Beneficiaries & HFs", reg["subcontractor"]["expanded_sheets"])
        self.assertIn("Water Sources", reg["subcontractor"]["expanded_sheets"])

        # Verify actual canonical files on disk preserve exact 6 core sheets & protected LTA sheet
        wb_cli = openpyxl.load_workbook(wb_svc.resolve_canonical_template_path("client"), data_only=False)
        self.assertEqual(
            wb_cli.sheetnames,
            [
                "Executive Dashboard",
                "Budget Breakdown",
                "Daily Delivery Log",
                "Year Calendar",
                "Periodic Reports",
                "UNICEF LTA Rates (Ref)",
            ],
        )
        self.assertTrue(wb_cli["UNICEF LTA Rates (Ref)"].protection.sheet)
        wb_sub = openpyxl.load_workbook(wb_svc.resolve_canonical_template_path("subcontractor"), data_only=False)
        self.assertEqual(
            wb_sub.sheetnames,
            [
                "Executive Dashboard",
                "Subcontractor Rate Card",
                "Daily Delivery Log",
                "Periodic Reports",
                "Waybill & Trip Log",
                "Year Calendar",
            ],
        )

    def test_2_tenant_control_panel_crud_and_403_409_isolation(self):
        # 1. Clients CRUD + duplicate 409 + open invoice deactivate 409
        r_c1 = self.client.post(
            "/api/clients",
            headers=self.admin_headers,
            json={"client_code": "WHO-ADEN", "client_name": "WHO Yemen Aden", "currency": "USD"},
        )
        self.assertEqual(r_c1.status_code, 201, r_c1.text)
        c1_id = r_c1.json()["client_id"]

        r_c1_dup = self.client.post(
            "/api/clients",
            headers=self.admin_headers,
            json={"client_code": "WHO-ADEN", "client_name": "Dup", "currency": "USD"},
        )
        self.assertEqual(r_c1_dup.status_code, 409)

        r_c1_upd = self.client.patch(
            f"/api/clients/{c1_id}",
            headers=self.admin_headers,
            json={"client_name": "WHO Yemen Aden Updated"},
        )
        self.assertEqual(r_c1_upd.status_code, 200, r_c1_upd.text)
        self.assertEqual(r_c1_upd.json()["client_name"], "WHO Yemen Aden Updated")

        r_c2 = self.client.post(
            "/api/clients",
            headers=self.admin_headers,
            json={"client_code": "UNICEF-YE", "client_name": "UNICEF Yemen", "currency": "USD"},
        )
        self.assertEqual(r_c2.status_code, 201, r_c2.text)
        c2_id = r_c2.json()["client_id"]

        # 2. Subcontractors CRUD + duplicate 409
        r_s1 = self.client.post(
            "/api/subcontractors",
            headers=self.admin_headers,
            json={"vendor_code": "SUB-ALAMAL", "vendor_name": "Al-Amal Haulage", "contact_person": "Ali", "phone": "+967770000111"},
        )
        self.assertEqual(r_s1.status_code, 201, r_s1.text)
        s1_id = r_s1.json()["subcontractor_id"]

        r_s1_dup = self.client.post(
            "/api/subcontractors",
            headers=self.admin_headers,
            json={"vendor_code": "SUB-ALAMAL", "vendor_name": "Dup Sub"},
        )
        self.assertEqual(r_s1_dup.status_code, 409)

        r_s1_upd = self.client.patch(
            f"/api/subcontractors/{s1_id}",
            headers=self.admin_headers,
            json={"contact_person": "Saleh"},
        )
        self.assertEqual(r_s1_upd.status_code, 200, r_s1_upd.text)
        self.assertEqual(r_s1_upd.json()["contact_person"], "Saleh")

        # 3. Beneficiaries / HFs CRUD + auto-hydration into health_facilities & budget_lines
        r_hf = self.client.post(
            "/api/beneficiaries",
            headers=self.admin_headers,
            json={
                "client_id": c1_id,
                "hf_code": "HF-ADN-101",
                "hf_name": "Aden-Crater-Al-Jumhouria Hospital",
                "governorate": "Aden",
                "district": "Crater",
                "hub_destination": "Aden FO | Aden",
                "focal_point_name": "Dr. Ahmed",
                "focal_point_phone": "+967771112222",
                "focal_point_email": "ahmed@hf.ye",
                "target_monthly_liters": 120000,
                "duration_months": 3,
                "storage_tank_capacity_l": 30000,
                "km_asphalt": 10,
            },
        )
        self.assertEqual(r_hf.status_code, 201, r_hf.text)
        hf_rec = r_hf.json()
        self.assertIsNotNone(hf_rec["facility_id"])
        # Verify auto-hydration of health_facilities & budget_lines
        fac_row = self.tdb.fetch_one("SELECT * FROM health_facilities WHERE id = :id", {"id": hf_rec["facility_id"]})
        self.assertIsNotNone(fac_row)
        self.assertEqual(fac_row["name"], "Aden-Crater-Al-Jumhouria Hospital")
        bl_row = self.tdb.fetch_one("SELECT * FROM budget_lines WHERE facility_id = :fid", {"fid": hf_rec["facility_id"]})
        self.assertIsNotNone(bl_row)
        self.assertGreater(float(bl_row["total_period_cost_usd"]), 0)

        # Duplicate hf_code -> 409
        r_hf_dup = self.client.post(
            "/api/beneficiaries",
            headers=self.admin_headers,
            json={"client_id": c1_id, "hf_code": "HF-ADN-101", "hf_name": "Dup HF", "governorate": "Aden"},
        )
        self.assertEqual(r_hf_dup.status_code, 409)

        # Update by facility_id (numeric) also works cleanly
        r_hf_upd = self.client.patch(
            f"/api/beneficiaries/{hf_rec['facility_id']}",
            headers=self.admin_headers,
            json={"target_monthly_liters": 150000},
        )
        self.assertEqual(r_hf_upd.status_code, 200, r_hf_upd.text)
        self.assertEqual(int(r_hf_upd.json()["target_monthly_liters"]), 150000)

        # 4. Water Sources CRUD + Client-Approval Gate 409
        r_ws = self.client.post(
            "/api/water-sources",
            headers=self.admin_headers,
            json={
                "code": "WS-ADN-77",
                "name": "Bir Ahmed Borehole 77",
                "governorate": "Aden",
                "district": "Dar Saad",
                "authority_approval_no": "NWRA-ADN-77",
                "daily_capacity_m3": 300,
                "cost_per_m3_usd": 0.45,
                "owner_name": "Nasser",
                "owner_phone": "+967779998888",
                "is_backup": False,
            },
        )
        self.assertIn(r_ws.status_code, (200, 201), r_ws.text)
        ws_id = r_ws.json()["id"]
        self.assertEqual(r_ws.json()["approval_status"], "pending_test")

        # Vendor admin CANNOT self-approve water source without client lab approval -> 409
        r_ws_bypass = self.client.patch(
            f"/api/water-sources/{ws_id}",
            headers=self.admin_headers,
            json={"approval_status": "approved"},
        )
        self.assertEqual(r_ws_bypass.status_code, 409, r_ws_bypass.text)

        # 5. Cross-party 403 isolation across Client 2, Subcontractor, and Water Source roles
        _, cli2_tok = self._create_and_login_user(
            role="client_portal", email="who2@unicef.org", full_name="UNICEF Officer", client_id=c2_id
        )
        _, sub_tok = self._create_and_login_user(
            role="subcontractor_portal", email="ops@alamal.ye", full_name="Al-Amal Ops", subcontractor_id=s1_id
        )
        _, ws_tok = self._create_and_login_user(
            role="water_source_portal", email="well77@sources.ye", full_name="Well 77 Operator", source_id=ws_id
        )

        # Client 2 cannot edit Client 1's beneficiary HF -> 403
        self.assertEqual(
            self.client.patch(
                f"/api/beneficiaries/{hf_rec['id']}",
                headers=self._auth_headers(cli2_tok),
                json={"hf_name": "Hijacked"},
            ).status_code,
            403,
        )
        # Client 2 cannot create clients or subcontractors -> 403
        self.assertEqual(
            self.client.post(
                "/api/clients",
                headers=self._auth_headers(cli2_tok),
                json={"client_code": "BAD", "client_name": "Bad"},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/api/subcontractors",
                headers=self._auth_headers(cli2_tok),
                json={"vendor_code": "BAD", "vendor_name": "Bad"},
            ).status_code,
            403,
        )
        # Subcontractor cannot create Beneficiaries or Water Sources -> 403
        self.assertEqual(
            self.client.post(
                "/api/beneficiaries",
                headers=self._auth_headers(sub_tok),
                json={"hf_code": "HF-SUB", "hf_name": "Sub HF", "governorate": "Aden"},
            ).status_code,
            403,
        )
        # Water source portal cannot list Beneficiaries -> 403
        self.assertEqual(
            self.client.get("/api/beneficiaries", headers=self._auth_headers(ws_tok)).status_code,
            403,
        )

        # Deactivation works when no blocking open invoices/trips exist
        self.assertEqual(self.client.delete(f"/api/water-sources/{ws_id}", headers=self.admin_headers).status_code, 200)
        self.assertEqual(self.client.delete(f"/api/beneficiaries/{hf_rec['id']}", headers=self.admin_headers).status_code, 200)
        self.assertEqual(self.client.delete(f"/api/subcontractors/{s1_id}", headers=self.admin_headers).status_code, 200)
        self.assertEqual(self.client.delete(f"/api/clients/{c2_id}", headers=self.admin_headers).status_code, 200)

    def test_3_expanded_multisheet_import_export_and_redaction(self):
        # Build an expanded workbook containing Beneficiaries & HFs + Water Sources (with an attempted approval bypass)
        wb = openpyxl.Workbook()
        ws_ben = wb.active
        ws_ben.title = "Beneficiaries & HFs"
        ws_ben.append([
            "hf_code", "hf_name", "governorate", "district", "hub_destination",
            "focal_point_name", "focal_point_phone", "focal_point_email",
            "target_monthly_liters", "duration_months", "storage_tank_capacity_l",
        ])
        ws_ben.append([
            "HF-EXP-01", "Lahj-Tuban-Health Center", "Lahj", "Tuban", "Aden FO | Lahj",
            "Dr. Mona", "+967773334444", "mona@lahj.ye", 90000, 3, 25000,
        ])
        ws_src = wb.create_sheet("Water Sources")
        ws_src.append([
            "source_code", "source_name", "governorate", "district", "authority_approval_no",
            "daily_capacity_m3", "cost_per_m3_usd", "approval_status", "is_backup", "owner_name", "owner_phone",
        ])
        ws_src.append([
            "WS-EXP-01", "Tuban Deep Well", "Lahj", "Tuban", "NWRA-LHJ-01",
            220, 0.55, "approved", "No", "Sheikh Omar", "+967775556666",
        ])
        buf = io.BytesIO()
        wb.save(buf)
        raw_bytes = buf.getvalue()

        tenant = {"id": self.tenant_id, "slug": "wac", "org_name": "WAC", "primary_color": "#1B54B2"}
        admin_actor = {"role": "vendor_admin", "canonical_role": "vendor_admin", "email": "admin@wac.wts-ye.online"}

        # Dry-run preview detects both sheets and warns about approval_status bypass
        preview = excel_svc.preview_multisheet_workbook(
            self.tdb, tenant, actor=admin_actor, content=raw_bytes, filename="expanded.xlsx"
        )
        by_s = {s["sheet_name"]: s for s in preview["sheets"]}
        self.assertEqual(by_s["Beneficiaries & HFs"]["detected_rows"], 1)
        self.assertEqual(by_s["Water Sources"]["detected_rows"], 1)
        self.assertTrue(any("pending_test" in w for w in by_s["Water Sources"]["warnings"]))

        # Atomic import persists both, forcing water source to pending_test (never 'approved')
        imp = excel_svc.import_multisheet_workbook(
            self.tdb, tenant, actor=admin_actor, content=raw_bytes, filename="expanded.xlsx"
        )
        self.assertTrue(imp["atomic"])
        ws_row = self.tdb.fetch_one("SELECT approval_status FROM water_sources WHERE code = 'WS-EXP-01'")
        self.assertIsNotNone(ws_row)
        self.assertEqual(ws_row["approval_status"], "pending_test")
        ben_row = self.tdb.fetch_one("SELECT hf_name, facility_id FROM beneficiaries_hf WHERE hf_code = 'HF-EXP-01'")
        self.assertIsNotNone(ben_row)
        self.assertIsNotNone(ben_row["facility_id"])

        # Expanded client export includes all 6 core sheets + Beneficiaries & HFs + Water Sources, redacting cost/phone for client_portal
        _, exp_cli_bytes = excel_svc.export_adapter_workbook(
            self.tdb,
            tenant,
            actor={"role": "client_portal", "canonical_role": "client_portal", "client_id": None, "email": "cli@who.int"},
            profile="tenant_client_expanded",
            year=2026,
        )
        wb_cli = openpyxl.load_workbook(io.BytesIO(exp_cli_bytes), data_only=False)
        self.assertIn("Beneficiaries & HFs", wb_cli.sheetnames)
        self.assertIn("Water Sources", wb_cli.sheetnames)
        ws_src_headers = [wb_cli["Water Sources"].cell(4, c).value for c in range(1, 12)]
        self.assertNotIn("cost_per_m3_usd", ws_src_headers)
        self.assertNotIn("owner_phone", ws_src_headers)

        # Expanded subcontractor export strips focal point PII and source cost/owner fields
        _, exp_sub_bytes = excel_svc.export_adapter_workbook(
            self.tdb,
            tenant,
            actor={"role": "subcontractor_portal", "canonical_role": "subcontractor_portal", "subcontractor_id": "sub-none", "email": "s@sub.ye"},
            profile="tenant_subcontractor_expanded",
            year=2026,
        )
        wb_sub = openpyxl.load_workbook(io.BytesIO(exp_sub_bytes), data_only=False)
        self.assertIn("Beneficiaries & HFs", wb_sub.sheetnames)
        self.assertIn("Water Sources", wb_sub.sheetnames)
        sub_ben_headers = [wb_sub["Beneficiaries & HFs"].cell(4, c).value for c in range(1, 13)]
        self.assertNotIn("focal_point_phone", sub_ben_headers)
        self.assertNotIn("focal_point_email", sub_ben_headers)
        sub_src_headers = [wb_sub["Water Sources"].cell(4, c).value for c in range(1, 12)]
        self.assertNotIn("cost_per_m3_usd", sub_src_headers)
        self.assertNotIn("owner_name", sub_src_headers)

    def test_4_settlement_pod_frc_source_gates_and_balanced_gl_posting(self):
        # Seed unapproved source + trip lacking POD/FRC -> invoicing MUST return 409
        self.tdb.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('cli-gl', :tid, 'WHO-GL', 'WHO GL')",
            {"tid": self.tenant_id},
        )
        self.tdb.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('sub-gl', :tid, 'SUB-GL', 'Sub GL')",
            {"tid": self.tenant_id},
        )
        self.tdb.execute(
            "INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate, approval_status) VALUES ('ws-gl', :tid, 'v1', 'WS-GL', 'Well GL', 'Aden', 'pending_test')",
            {"tid": self.tenant_id},
        )
        self.tdb.execute(
            "INSERT INTO fleet_tankers (id, subcontractor_id, plate_no, capacity_m3, quarterly_f01_status) VALUES ('tnk-gl', 'sub-gl', 'ADN-999', 15.0, 'pass')"
        )
        self.tdb.execute(
            "INSERT INTO health_facilities (id, client_id, facility_code, name, hub_fo, destination, monthly_liters, duration_months) VALUES (901, 'cli-gl', 'HF-901', 'GL Clinic', 'Aden FO', 'Aden', 100000, 3)"
        )
        self.tdb.execute(
            """
            INSERT INTO dispatch_trips (
                id, waybill_no, client_id, beneficiary_id, source_id,
                subcontractor_id, tanker_id, driver_name, volume_loaded_l, volume_received_l,
                delivery_frc_mg_l, beneficiary_status, status,
                client_invoice_green_light, subcontractor_payout_status
            ) VALUES (
                'trip-gl-1', 'WB-GL-1', 'cli-gl', 901, 'ws-gl',
                'sub-gl', 'tnk-gl', 'Driver GL', 10000, 10000,
                0.05, 'pending', 'confirmed',
                'green_lit', 'verified'
            )
            """
        )
        self.tdb.execute(
            """
            INSERT INTO bank_accounts (
                id, tenant_id, owner_type, owner_id, bank_name, account_name, account_number, currency, is_primary, is_active
            ) VALUES (
                'ba-vendor-gl', :tid, 'vendor', :tid, 'CAC Bank', 'WAC Operating USD', '1000-001', 'USD', 1, 1
            )
            """,
            {"tid": self.tenant_id},
        )
        self.tdb.execute(
            """
            INSERT INTO bank_accounts (
                id, tenant_id, owner_type, owner_id, bank_name, account_name, account_number, currency, is_primary, is_active
            ) VALUES (
                'ba-sub-gl', :tid, 'subcontractor', 'sub-gl', 'Al-Kuraimi Bank', 'Sub GL USD', '2000-001', 'USD', 1, 1
            )
            """,
            {"tid": self.tenant_id},
        )
        self.tdb.execute(
            """
            INSERT INTO settlement_ledger (
                id, tenant_id, trip_id, client_id, subcontractor_id,
                client_amount_usd, subcontractor_amount_usd, gross_margin_usd,
                client_invoice_green_light, subcontractor_payout_status
            ) VALUES (
                'set-gl-1', :tid, 'trip-gl-1', 'cli-gl', 'sub-gl',
                94.00, 62.50, 31.50, 'green_lit', 'verified'
            )
            """,
            {"tid": self.tenant_id},
        )
        self.tdb.commit()

        admin_actor = {"id": "adm-1", "role": "vendor_admin", "canonical_role": "vendor_admin", "email": "admin@wac.wts-ye.online"}

        # Gate 1: Unconfirmed POD -> 409
        with self.assertRaises(Exception) as ctx1:
            wts.settle_trip_ar_ap(self.tdb, tenant_id=self.tenant_id, actor=admin_actor, trip_id="trip-gl-1", payload={"action": "mark_client_invoiced"})
        self.assertEqual(getattr(ctx1.exception, "status_code", None), 409)

        # Confirm POD, but water source is still pending_test -> 409
        self.tdb.execute("UPDATE dispatch_trips SET beneficiary_status = 'confirmed' WHERE id = 'trip-gl-1'")
        self.tdb.commit()
        with self.assertRaises(Exception) as ctx2:
            wts.settle_trip_ar_ap(self.tdb, tenant_id=self.tenant_id, actor=admin_actor, trip_id="trip-gl-1", payload={"action": "mark_client_invoiced"})
        self.assertEqual(getattr(ctx2.exception, "status_code", None), 409)

        # Approve source, but FRC is 0.05 (out of 0.20–0.50 band) -> 409
        self.tdb.execute("UPDATE water_sources SET approval_status = 'approved' WHERE id = 'ws-gl'")
        self.tdb.commit()
        with self.assertRaises(Exception) as ctx3:
            wts.settle_trip_ar_ap(self.tdb, tenant_id=self.tenant_id, actor=admin_actor, trip_id="trip-gl-1", payload={"action": "mark_client_invoiced"})
        self.assertEqual(getattr(ctx3.exception, "status_code", None), 409)

        # Fix FRC to 0.35 -> mark_client_invoiced, mark_client_paid, mark_sub_paid all succeed & post balanced GL entries!
        self.tdb.execute("UPDATE dispatch_trips SET delivery_frc_mg_l = 0.35 WHERE id = 'trip-gl-1'")
        self.tdb.commit()

        wts.settle_trip_ar_ap(self.tdb, tenant_id=self.tenant_id, actor=admin_actor, trip_id="trip-gl-1", payload={"action": "mark_client_invoiced"})
        wts.settle_trip_ar_ap(self.tdb, tenant_id=self.tenant_id, actor=admin_actor, trip_id="trip-gl-1", payload={"action": "mark_client_paid"})
        wts.settle_trip_ar_ap(self.tdb, tenant_id=self.tenant_id, actor=admin_actor, trip_id="trip-gl-1", payload={"action": "mark_sub_paid"})

        # Verify 3 balanced double-entry journals posted in gl_journal_entries / gl_journal_lines
        entries = self.tdb.fetch_all("SELECT id, reference_type, status FROM gl_journal_entries ORDER BY id")
        self.assertGreaterEqual(len(entries), 3)
        for je in entries:
            self.assertEqual(je["status"], "posted")
            lines = self.tdb.fetch_all("SELECT debit_usd, credit_usd FROM gl_journal_lines WHERE journal_id = :jid", {"jid": je["id"]})
            tot_dr = sum(Decimal(str(l["debit_usd"])) for l in lines)
            tot_cr = sum(Decimal(str(l["credit_usd"])) for l in lines)
            self.assertEqual(tot_dr, tot_cr, f"Journal {je['id']} unbalanced: Dr={tot_dr} != Cr={tot_cr}")
            self.assertGreater(tot_dr, Decimal("0"))

    def test_5_unified_workbook_pipeline_auto_binds_entities_and_enforces_export_rbac(self):
        # Verify starting with ZERO clients & ZERO subcontractors in tenant DB
        self.assertEqual(int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM clients")["c"]), 0)
        self.assertEqual(int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM subcontractors")["c"]), 0)

        # 1. Preview & import canonical Client workbook via unified /api/workbook/* endpoints (NO client_id passed!)
        cli_tpl = wb_svc.resolve_canonical_template_path("client")
        sub_tpl = wb_svc.resolve_canonical_template_path("subcontractor")

        r_prev = self.client.post(
            "/api/workbook/preview",
            headers=self.admin_headers,
            files={"file": (cli_tpl.name, cli_tpl.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        self.assertEqual(r_prev.json()["sheet_count"], 6)

        r_imp_cli = self.client.post(
            "/api/workbook/import",
            headers={**self.admin_headers, "Idempotency-Key": "idem-canonical-cli-1"},
            files={"file": (cli_tpl.name, cli_tpl.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_imp_cli.status_code, 200, r_imp_cli.text)
        imp_cli = r_imp_cli.json()
        self.assertIsNotNone(imp_cli["resolved_client_id"])
        self.assertGreaterEqual(imp_cli["entity_counts"]["clients"], 1)
        self.assertEqual(imp_cli["entity_counts"]["budget_lines"], 4)

        # Confirm ZERO orphaned budget_lines or health_facilities
        self.assertEqual(int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM budget_lines WHERE client_id IS NULL")["c"]), 0)
        self.assertEqual(int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM health_facilities WHERE client_id IS NULL")["c"]), 0)

        # 2. Import canonical Subcontractor workbook (NO subcontractor_id passed!) -> auto-creates subcontractor & binds rate lines
        r_imp_sub = self.client.post(
            "/api/workbook/import",
            headers={**self.admin_headers, "Idempotency-Key": "idem-canonical-sub-1"},
            files={"file": (sub_tpl.name, sub_tpl.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_imp_sub.status_code, 200, r_imp_sub.text)
        imp_sub = r_imp_sub.json()
        self.assertIsNotNone(imp_sub["resolved_subcontractor_id"])
        self.assertGreaterEqual(imp_sub["entity_counts"]["subcontractors"], 1)
        self.assertEqual(
            int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM subcontractor_rate_lines WHERE subcontractor_id IS NULL")["c"]),
            0,
        )

        # 3. Verify idempotent orphan repair binds manually orphaned legacy rows cleanly
        self.tdb.execute("UPDATE budget_lines SET client_id = NULL WHERE id = (SELECT id FROM budget_lines LIMIT 1)")
        self.tdb.commit()
        rep = wb_svc.repair_orphaned_workbook_entities(self.tdb, self.tenant_id)
        self.assertGreaterEqual(rep["client_bound"], 1)
        self.assertEqual(int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM budget_lines WHERE client_id IS NULL")["c"]), 0)

        # 4. Verify unified GET /api/workbook/export scopes & strict per-portal 403 isolation
        r_exp_full = self.client.get("/api/workbook/export?scope=full&include_extended=true", headers=self.admin_headers)
        self.assertEqual(r_exp_full.status_code, 200, r_exp_full.text)
        wb_full = openpyxl.load_workbook(io.BytesIO(r_exp_full.content), data_only=False)
        for expected_sheet in (
            "Executive Dashboard",
            "Budget Breakdown",
            "Daily Delivery Log",
            "Year Calendar",
            "Periodic Reports",
            "UNICEF LTA Rates (Ref)",
            "Subcontractor Rate Card",
            "Waybill & Trip Log",
            "Beneficiaries & HFs",
            "Water Sources",
        ):
            self.assertIn(expected_sheet, wb_full.sheetnames)
        self.assertTrue(wb_full["UNICEF LTA Rates (Ref)"].protection.sheet)
        # Check live formulas preserved in full export
        self.assertEqual(wb_full["Executive Dashboard"]["A5"].value, "=SUM('Budget Breakdown'!V7:V25)")
        self.assertEqual(wb_full["Executive Dashboard"]["D5"].value, "=SUM('Daily Delivery Log'!G8:G26)")

        # Create scoped client & subcontractor users and assert strict 403 isolation on /api/workbook/export
        _, cli_tok = self._create_and_login_user(
            role="client_portal", email="client_wb@who.int", full_name="Client WB", client_id=imp_cli["resolved_client_id"]
        )
        _, sub_tok = self._create_and_login_user(
            role="subcontractor_portal", email="sub_wb@carrier.ye", full_name="Sub WB", subcontractor_id=imp_sub["resolved_subcontractor_id"]
        )
        self.assertEqual(self.client.get("/api/workbook/export?scope=client", headers=self._auth_headers(cli_tok)).status_code, 200)
        self.assertEqual(self.client.get("/api/workbook/export?scope=subcontractor", headers=self._auth_headers(cli_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/workbook/export?scope=full", headers=self._auth_headers(cli_tok)).status_code, 403)

        self.assertEqual(self.client.get("/api/workbook/export?scope=subcontractor", headers=self._auth_headers(sub_tok)).status_code, 200)
        self.assertEqual(self.client.get("/api/workbook/export?scope=client", headers=self._auth_headers(sub_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/workbook/export?scope=full", headers=self._auth_headers(sub_tok)).status_code, 403)

    def test_6_universal_xlsx_and_csv_import_skips_extra_sheets_and_columns(self):
        # 1. Messy .xlsx with matched sheets + extra ignored columns + unrecognized Scratchpad sheet
        wb = openpyxl.Workbook()
        ws_b = wb.active
        ws_b.title = "Beneficiaries & HFs"
        ws_b.append(["hf_code", "hf_name", "governorate", "target_monthly_liters", "Internal Random Memo"])
        ws_b.append(["HF-UNI-01", "Al-Mansoora Health Center", "Aden", 85000, "ignore me safely"])
        ws_s = wb.create_sheet("Water Sources")
        ws_s.append(["source_code", "source_name", "governorate", "daily_capacity_m3", "approval_status", "Extra Junk Col"])
        ws_s.append(["WS-UNI-01", "Mansoora Well 1", "Aden", 180, "approved", "skip me"])
        ws_junk = wb.create_sheet("Scratchpad Notes")
        ws_junk.append(["Notes", "Owner"])
        ws_junk.append(["Call driver tomorrow", "Ops"])
        buf = io.BytesIO()
        wb.save(buf)

        r_prev = self.client.post(
            "/api/workbook/universal-preview",
            headers=self.admin_headers,
            files={"file": ("messy.xlsx", buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        prev = r_prev.json()
        self.assertEqual(len(prev["matched_sheets"]), 2)
        self.assertEqual(len(prev["ignored_sheets"]), 1)
        self.assertEqual(prev["ignored_sheets"][0]["sheet_name"], "Scratchpad Notes")
        ben_m = next(s for s in prev["matched_sheets"] if s["target_entity"] == "beneficiaries_hf")
        self.assertIn("Internal Random Memo", ben_m["ignored_columns"])

        r_imp = self.client.post(
            "/api/workbook/universal-import",
            headers={**self.admin_headers, "Idempotency-Key": "idem-uni-xlsx-1"},
            files={"file": ("messy.xlsx", buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_imp.status_code, 200, r_imp.text)
        self.assertEqual(
            self.tdb.fetch_one("SELECT approval_status FROM water_sources WHERE code = 'WS-UNI-01'")["approval_status"],
            "pending_test",
        )
        self.assertIsNotNone(
            self.tdb.fetch_one("SELECT id FROM beneficiaries_hf WHERE hf_code = 'HF-UNI-01'")
        )

        # 2. Arabic UTF-8 CSV with an extra unmatched Arabic column
        ar_csv = (
            "\ufeffالمرفق الصحي,المحافظة,لتر شهرياً,الأشهر,ملاحظة إضافية غير مطابقة\n"
            "مركز خورمكسر الصحي,Aden,95000,3,تجاهل هذا العمود\n"
        ).encode("utf-8")
        r_csv_prev = self.client.post(
            "/api/workbook/universal-preview",
            headers=self.admin_headers,
            files={"file": ("budget_ar.csv", ar_csv, "text/csv")},
        )
        self.assertEqual(r_csv_prev.status_code, 200, r_csv_prev.text)
        csv_prev = r_csv_prev.json()
        self.assertEqual(csv_prev["format"], "csv")
        self.assertEqual(len(csv_prev["matched_sheets"]), 1)
        self.assertIn("ملاحظة إضافية غير مطابقة", csv_prev["matched_sheets"][0]["ignored_columns"])

        r_csv_imp = self.client.post(
            "/api/workbook/universal-import",
            headers={**self.admin_headers, "Idempotency-Key": "idem-uni-csv-ar-1"},
            files={"file": ("budget_ar.csv", ar_csv, "text/csv")},
        )
        self.assertEqual(r_csv_imp.status_code, 200, r_csv_imp.text)
        self.assertIsNotNone(r_csv_imp.json()["resolved_client_id"])

    def test_7_custom_columns_jsonb_crud_and_row_duplication(self):
        # Create a budget line first
        r_bl = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"facility_name": "Custom Col Clinic", "hub_destination": "Aden FO | Aden", "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 8},
        )
        self.assertEqual(r_bl.status_code, 201, r_bl.text)
        bl_id = r_bl.json()["id"]

        # Create, rename/hide, and persist JSONB custom_fields value
        r_cc = self.client.post(
            "/api/workbook/custom-columns",
            headers=self.admin_headers,
            json={"sheet_key": "budget_breakdown", "label": "Donor Grant Code", "data_type": "text"},
        )
        self.assertEqual(r_cc.status_code, 201, r_cc.text)
        col = r_cc.json()
        self.assertEqual(col["column_key"], "donor_grant_code")

        r_cc_upd = self.client.patch(
            f"/api/workbook/custom-columns/{col['id']}",
            headers=self.admin_headers,
            json={"label": "Grant Ref", "visible": True},
        )
        self.assertEqual(r_cc_upd.status_code, 200, r_cc_upd.text)
        self.assertEqual(r_cc_upd.json()["label"], "Grant Ref")

        r_cf = self.client.patch(
            f"/api/workbook/rows/budget_breakdown/{bl_id}/custom-fields",
            headers=self.admin_headers,
            json={"values": {"donor_grant_code": "GR-2026-88"}},
        )
        self.assertEqual(r_cf.status_code, 200, r_cf.text)
        self.assertEqual(r_cf.json()["custom_fields"]["donor_grant_code"], "GR-2026-88")

        # Duplicate row
        r_dup = self.client.post(
            f"/api/workbook/rows/budget_breakdown/duplicate/{bl_id}",
            headers=self.admin_headers,
        )
        self.assertEqual(r_dup.status_code, 201, r_dup.text)
        self.assertIn("(Copy)", r_dup.json()["facility_name"])

        # Delete custom column
        self.assertEqual(self.client.delete(f"/api/workbook/custom-columns/{col['id']}", headers=self.admin_headers).status_code, 200)

    def test_8_csv_bom_and_branded_pdf_export_with_portal_403_isolation(self):
        # Seed a client, subcontractor, and budget line
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-EXP", "client_name": "Export Client"}
        ).json()["client_id"]
        s1_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-EXP", "vendor_name": "Export Sub"}
        ).json()["subcontractor_id"]
        self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"client_id": c1_id, "facility_name": "مستشفى عدن العام", "hub_destination": "Aden FO | Aden", "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 10},
        )

        # Admin CSV (UTF-8 BOM) & Arabic RTL Branded PDF
        r_csv = self.client.get("/api/workbook/export-csv?sheet=budget_breakdown", headers=self.admin_headers)
        self.assertEqual(r_csv.status_code, 200)
        self.assertTrue(r_csv.content.startswith(b"\xef\xbb\xbf"), "CSV must start with UTF-8 BOM for Excel Arabic support")
        self.assertIn("مستشفى عدن العام", r_csv.content.decode("utf-8-sig"))

        r_pdf = self.client.get("/api/workbook/export-pdf?sheet=budget_breakdown&lang=ar", headers=self.admin_headers)
        self.assertEqual(r_pdf.status_code, 200)
        self.assertTrue(r_pdf.content.startswith(b"%PDF-"), "PDF export must return valid PDF bytes")

        # Strict per-portal 403 isolation on CSV & PDF
        _, cli_tok = self._create_and_login_user(role="client_portal", email="cli_exp@org.ye", full_name="Cli Exp", client_id=c1_id)
        _, sub_tok = self._create_and_login_user(role="subcontractor_portal", email="sub_exp@org.ye", full_name="Sub Exp", subcontractor_id=s1_id)

        self.assertEqual(self.client.get("/api/workbook/export-csv?sheet=budget_breakdown", headers=self._auth_headers(cli_tok)).status_code, 200)
        self.assertEqual(self.client.get("/api/workbook/export-csv?sheet=subcontractor_rate_card", headers=self._auth_headers(cli_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/workbook/export-pdf?sheet=subcontractor_rate_card", headers=self._auth_headers(cli_tok)).status_code, 403)

        self.assertEqual(self.client.get("/api/workbook/export-csv?sheet=subcontractor_rate_card", headers=self._auth_headers(sub_tok)).status_code, 200)
        self.assertEqual(self.client.get("/api/workbook/export-csv?sheet=budget_breakdown", headers=self._auth_headers(sub_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/workbook/export-pdf?sheet=budget_breakdown", headers=self._auth_headers(sub_tok)).status_code, 403)

    def test_9_batch_save_soft_delete_restore_and_rollup_reflection(self):
        # Seed Client, Subcontractor, Budget Line (auto-creates health_facility & beneficiary_hf),
        # Subcontractor Rate Line, Water Source, and Waybill Trip Log
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-BS", "client_name": "Batch Client"}
        ).json()["client_id"]
        s1_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-BS", "vendor_name": "Batch Sub"}
        ).json()["subcontractor_id"]

        r_bl1 = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"client_id": c1_id, "facility_name": "Batch Clinic A", "hub_destination": "Aden FO | Aden", "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 10},
        )
        self.assertEqual(r_bl1.status_code, 201, r_bl1.text)
        bl1 = r_bl1.json()
        fac1_id = bl1["facility_id"]

        r_bl2 = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"client_id": c1_id, "facility_name": "Batch Clinic B", "hub_destination": "Aden FO | Aden", "monthly_liters": 200000, "duration_months": 3, "km_asphalt": 12},
        )
        self.assertEqual(r_bl2.status_code, 201, r_bl2.text)
        bl2 = r_bl2.json()
        fac2_id = bl2["facility_id"]

        r_sr = self.client.post(
            "/api/workbooks/v1/rate-lines",
            headers=self.admin_headers,
            json={
                "subcontractor_id": s1_id,
                "facility_id": fac1_id,
                "facility_name": "Batch Clinic A",
                "governorate_area": "Aden",
                "assigned_monthly_liters": 100000,
                "duration_months": 3,
                "water_rate_usd_m3": 0.75,
                "asphalt_rate_usd_km": 0.5,
                "km_asphalt": 10,
            },
        )
        self.assertEqual(r_sr.status_code, 201, r_sr.text)
        sr_id = r_sr.json()["id"]

        r_ws = self.client.post(
            "/api/water-sources",
            headers=self.admin_headers,
            json={"code": "WS-BS-01", "name": "Batch Well 1", "governorate": "Aden", "daily_capacity_m3": 500, "cost_per_m3_usd": 0.9},
        )
        self.assertIn(r_ws.status_code, (200, 201), r_ws.text)
        ws_id = r_ws.json()["id"]

        r_wb = self.client.post(
            "/api/workbooks/v1/waybills",
            headers=self.admin_headers,
            json={
                "delivery_date": "2026-04-10",
                "waybill_dn_no": "WB-BS-001",
                "facility_id": fac1_id,
                "facility_name": "Batch Clinic A",
                "subcontractor_id": s1_id,
                "truck_plate": "ADN-777",
                "driver_name_phone": "Ali 777111",
                "qty_delivered_liters": 10000,
                "frc_chlorine_mg_l": 0.35,
            },
        )
        self.assertEqual(r_wb.status_code, 201, r_wb.text)
        wb_id = r_wb.json()["id"]

        # 1. Atomic batch-save: update Clinic A liters (100k -> 150k), log daily delivery, and soft-delete Clinic B
        r_batch = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-batch-save-1"},
            json={
                "budget_updates": [
                    {"facility_id": fac1_id, "monthly_liters": 150000, "km_asphalt": 11},
                ],
                "delivery_updates": [
                    {"facility_id": fac1_id, "delivery_date": "2026-04-12", "qty_liters": 15000, "subcontractor_id": s1_id},
                ],
                "soft_deletes": [
                    {"entity_type": "facility", "entity_id": str(fac2_id), "reason": "Removed via spreadsheet toolbar"},
                ],
            },
        )
        self.assertEqual(r_batch.status_code, 200, r_batch.text)
        body = r_batch.json()
        self.assertTrue(body["saved"])
        self.assertEqual(body["counts"]["budget_updated"], 1)
        self.assertEqual(body["counts"]["deliveries_upserted"], 1)
        self.assertEqual(body["counts"]["soft_deleted"], 1)

        # Immediately verify rollup reflects Clinic B soft-delete and Clinic A edit (150k * 3 = 450k L)
        r_list_after = self.client.get("/api/workbooks/v9/budget-lines", headers=self.admin_headers)
        self.assertEqual(r_list_after.status_code, 200)
        active_lines = r_list_after.json()["items"]
        self.assertEqual(len(active_lines), 1)
        self.assertEqual(active_lines[0]["facility_id"], fac1_id)
        self.assertEqual(active_lines[0]["monthly_liters"], 150000)
        self.assertEqual(r_list_after.json()["totals"]["total_period_liters"], 450000)

        # 2. Restore Clinic B via batch-save restores list and verify rollup jumps back up (+600k L = 1,050,000 L)
        r_restore_batch = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-batch-save-2"},
            json={"restores": [{"entity_type": "facility", "entity_id": str(fac2_id)}]},
        )
        self.assertEqual(r_restore_batch.status_code, 200, r_restore_batch.text)
        r_list_restored = self.client.get("/api/workbooks/v9/budget-lines", headers=self.admin_headers)
        self.assertEqual(len(r_list_restored.json()["items"]), 2)
        self.assertEqual(r_list_restored.json()["totals"]["total_period_liters"], 1050000)

        # 3. Direct soft-delete + restore on water_source (UUID), subcontractor_rate_line, waybill_trip_log, beneficiary_hf
        r_del_ws = self.client.post(
            f"/api/workbooks/entities/water_source/{ws_id}/soft-delete",
            headers=self.admin_headers,
            json={"reason": "Temporarily offline"},
        )
        self.assertEqual(r_del_ws.status_code, 200, r_del_ws.text)
        self.assertEqual(
            self.tdb.fetch_one("SELECT approval_status FROM water_sources WHERE id = :id", {"id": ws_id})["approval_status"],
            "suspended",
        )
        r_res_ws = self.client.post(f"/api/workbooks/entities/water_source/{ws_id}/restore", headers=self.admin_headers)
        self.assertEqual(r_res_ws.status_code, 200, r_res_ws.text)

        r_del_sr = self.client.post(
            f"/api/workbooks/entities/subcontractor_rate_line/{sr_id}/soft-delete",
            headers=self.admin_headers,
            json={"reason": "Rate line superseded"},
        )
        self.assertEqual(r_del_sr.status_code, 200, r_del_sr.text)
        self.assertEqual(self.client.post(f"/api/workbooks/entities/subcontractor_rate_line/{sr_id}/restore", headers=self.admin_headers).status_code, 200)

        r_del_wb = self.client.post(
            f"/api/workbooks/entities/waybill_trip_log/{wb_id}/soft-delete",
            headers=self.admin_headers,
            json={"reason": "Duplicate waybill draft"},
        )
        self.assertEqual(r_del_wb.status_code, 200, r_del_wb.text)
        self.assertEqual(self.client.post(f"/api/workbooks/entities/waybill_trip_log/{wb_id}/restore", headers=self.admin_headers).status_code, 200)

        ben_row = self.tdb.fetch_one("SELECT id FROM beneficiaries_hf WHERE facility_id = :fid", {"fid": fac1_id})
        if ben_row:
            ben_id = str(ben_row["id"])
            self.assertEqual(
                self.client.post(
                    f"/api/workbooks/entities/beneficiary_hf/{ben_id}/soft-delete",
                    headers=self.admin_headers,
                    json={"reason": "Archive beneficiary HF"},
                ).status_code,
                200,
            )
            self.assertEqual(
                self.client.post(f"/api/workbooks/entities/beneficiary_hf/{ben_id}/restore", headers=self.admin_headers).status_code,
                200,
            )

        # 4. Non-admin (subcontractor) gets 403 on facility soft-delete
        _, sub_tok = self._create_and_login_user(role="subcontractor_portal", email="sub_bs@org.ye", full_name="Sub BS", subcontractor_id=s1_id)
        r_forbid = self.client.post(
            f"/api/workbooks/entities/facility/{fac1_id}/soft-delete",
            headers=self._auth_headers(sub_tok),
            json={"reason": "Unauthorized attempt"},
        )
        self.assertEqual(r_forbid.status_code, 403)

    def test_10_batch_save_all_six_editable_sheets_zero_clear_rollback_and_dashboard_reflection(self):
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-ALL6", "client_name": "All6 Client"}
        ).json()["client_id"]
        s1_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-ALL6", "vendor_name": "All6 Sub"}
        ).json()["subcontractor_id"]
        bl1 = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"client_id": c1_id, "facility_name": "All6 Hospital", "hub_destination": "Aden FO | Aden", "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 10},
        ).json()
        fac1_id = bl1["facility_id"]
        sr1 = self.client.post(
            "/api/workbooks/v1/rate-lines",
            headers=self.admin_headers,
            json={
                "subcontractor_id": s1_id,
                "facility_id": fac1_id,
                "facility_name": "All6 Hospital",
                "governorate_area": "Aden",
                "assigned_monthly_liters": 100000,
                "duration_months": 3,
                "water_rate_usd_m3": 0.75,
                "asphalt_rate_usd_km": 0.5,
                "km_asphalt": 10,
            },
        ).json()

        # 1. Single atomic batch-save across ALL 6 editable sheets + custom_field_updates
        r_all = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-all6-1"},
            json={
                "budget_updates": [{"facility_id": fac1_id, "monthly_liters": 120000, "km_asphalt": 12}],
                "rate_updates": [{"id": sr1["id"], "water_rate_usd_m3": 0.90}],
                "delivery_updates": [{"facility_id": fac1_id, "delivery_date": "2026-05-10", "qty_liters": 20000, "subcontractor_id": s1_id}],
                "waybill_updates": [
                    {
                        "delivery_date": "2026-05-11",
                        "waybill_dn_no": "WB-ALL6-01",
                        "facility_id": fac1_id,
                        "facility_name": "All6 Hospital",
                        "subcontractor_id": s1_id,
                        "truck_plate": "ADN-606",
                        "driver_name_phone": "Saleh 777",
                        "qty_delivered_liters": 15000,
                        "frc_chlorine_mg_l": 0.35,
                    }
                ],
                "beneficiary_updates": [
                    {
                        "client_id": c1_id,
                        "hf_code": "HF-ALL6-NEW",
                        "hf_name": "All6 New Clinic",
                        "governorate": "Aden",
                        "hub_destination": "Aden FO | Aden",
                        "target_monthly_liters": 80000,
                        "duration_months": 3,
                    }
                ],
                "water_source_updates": [
                    {
                        "code": "WS-ALL6-01",
                        "name": "All6 Borehole",
                        "governorate": "Aden",
                        "daily_capacity_m3": 400,
                        "cost_per_m3_usd": 0.85,
                    }
                ],
                "custom_field_updates": [
                    {"sheet_key": "budget_breakdown", "row_id": str(fac1_id), "values": {"donor_code": "WHO-ALL6"}}
                ],
            },
        )
        self.assertEqual(r_all.status_code, 200, r_all.text)
        cnts = r_all.json()["counts"]
        self.assertEqual(cnts["budget_updated"], 1)
        self.assertEqual(cnts["rates_updated"], 1)
        self.assertEqual(cnts["deliveries_upserted"], 1)
        self.assertEqual(cnts["waybills_upserted"], 1)
        self.assertEqual(cnts["beneficiaries_upserted"], 1)
        self.assertEqual(cnts["water_sources_upserted"], 1)
        self.assertEqual(cnts["custom_fields_updated"], 1)

        # Verify delivered total reflects BOTH 20,000 L (May 10) + 15,000 L (May 11 waybill sync) = 35,000 L
        self.assertEqual(r_all.json()["totals"]["delivered_liters"], 35000)

        # 2. Clearing a Daily Delivery Log cell cleanly to 0 resets qty_liters=0, delivered_m3=0, trip_count=0
        r_clear = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-all6-clear-0"},
            json={"delivery_updates": [{"facility_id": fac1_id, "delivery_date": "2026-05-10", "qty_liters": 0}]},
        )
        self.assertEqual(r_clear.status_code, 200, r_clear.text)
        cleared_row = self.tdb.fetch_one(
            "SELECT qty_liters, delivered_m3, trip_count FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-05-10'",
            {"fid": fac1_id},
        )
        self.assertEqual(int(cleared_row["qty_liters"]), 0)
        self.assertEqual(float(cleared_row["delivered_m3"]), 0.0)
        self.assertEqual(int(cleared_row["trip_count"]), 0)
        self.assertEqual(r_clear.json()["totals"]["delivered_liters"], 15000)

        # 3. Atomic rollback on period-close lock: valid budget edit + locked-month delivery -> 409 and ZERO partial writes!
        r_close = self.client.post(
            "/api/workbooks/period-locks/2026-02/close",
            headers=self.admin_headers,
            json={"reason": "Close Feb 2026 for audit"},
        )
        self.assertEqual(r_close.status_code, 200, r_close.text)
        r_fail = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-all6-rollback"},
            json={
                "budget_updates": [{"facility_id": fac1_id, "monthly_liters": 999000}],
                "delivery_updates": [{"facility_id": fac1_id, "delivery_date": "2026-02-15", "qty_liters": 10000}],
            },
        )
        self.assertEqual(r_fail.status_code, 409, r_fail.text)
        bl_after = self.tdb.fetch_one("SELECT monthly_liters FROM budget_lines WHERE facility_id = :fid AND deleted_at IS NULL", {"fid": fac1_id})
        self.assertEqual(int(bl_after["monthly_liters"]), 120000, "Atomic rollback must revert budget_updates on period-lock error")

        # 4. Strict RBAC 403 checks on batch-save
        _, cli_tok = self._create_and_login_user(role="client_portal", email="cli_all6@org.ye", full_name="Cli All6", client_id=c1_id)
        r_cli_forbid = self.client.post(
            "/api/workbook/batch-save",
            headers={**self._auth_headers(cli_tok), "Idempotency-Key": "idem-all6-cli-403"},
            json={"delivery_updates": [{"facility_id": fac1_id, "delivery_date": "2026-05-12", "qty_liters": 5000}]},
        )
        self.assertEqual(r_cli_forbid.status_code, 403)

    def test_11_clean_sheet_3mode_import_protection_and_snapshot_rollback(self):
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-CLN", "client_name": "Clean Client"}
        ).json()["client_id"]
        bl_open = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"client_id": c1_id, "facility_name": "Open Clinic", "hub_destination": "Aden FO | Aden", "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 10},
        ).json()
        fac_open_id = bl_open["facility_id"]

        # Seed 2 deliveries: one open/pending (May 2026), one verified/POD-signed (May 2026), and one in closed period (Jan 2026)
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-05-05', 10, 10, 10000, 1, 'WB-OPEN-1', 1, 0, 'Pending')
            """,
            {"cid": c1_id, "fid": fac_open_id},
        )
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-05-06', 15, 15, 15000, 1, 'WB-SIGNED-1', 1, 1, 'Verified')
            """,
            {"cid": c1_id, "fid": fac_open_id},
        )
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-01-15', 20, 20, 20000, 2, 'WB-CLOSED-1', 1, 0, 'Pending')
            """,
            {"cid": c1_id, "fid": fac_open_id},
        )
        self.tdb.commit()

        # Close Jan 2026 period
        self.assertEqual(
            self.client.post(
                "/api/workbooks/period-locks/2026-01/close",
                headers=self.admin_headers,
                json={"reason": "Close Jan 2026"},
            ).status_code,
            200,
        )

        # 1. Clean Sheet preview & execution on daily_delivery_log: archives ONLY open pending row; preserves signed POD + closed period!
        r_prev = self.client.get("/api/workbook/clean-sheet/preview?sheet_key=daily_delivery_log", headers=self.admin_headers)
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        self.assertEqual(r_prev.json()["archivable_count"], 1)
        self.assertEqual(r_prev.json()["protected_count"], 2)

        r_clean = self.client.post(
            "/api/workbook/clean-sheet",
            headers={**self.admin_headers, "Idempotency-Key": "idem-clean-dl-1"},
            json={"sheet_key": "daily_delivery_log", "reason": "Clean draft deliveries"},
        )
        self.assertEqual(r_clean.status_code, 200, r_clean.text)
        clean_res = r_clean.json()
        self.assertEqual(clean_res["archived_count"], 1)
        self.assertEqual(clean_res["protected_count"], 2)
        snap_id = clean_res["snapshot_id"]
        self.assertTrue(snap_id and snap_id.startswith("snap-"))

        active_after_clean = self.tdb.fetch_all("SELECT waybill_no FROM daily_deliveries WHERE deleted_at IS NULL")
        active_wbs = {r["waybill_no"] for r in active_after_clean}
        self.assertEqual(active_wbs, {"WB-SIGNED-1", "WB-CLOSED-1"})

        # 2. List snapshots & 1-Click Rollback restores WB-OPEN-1 back to active!
        r_snaps = self.client.get("/api/workbook/snapshots", headers=self.admin_headers)
        self.assertEqual(r_snaps.status_code, 200)
        self.assertTrue(any(s["id"] == snap_id for s in r_snaps.json()["snapshots"]))

        r_restore = self.client.post(
            f"/api/workbook/snapshots/{snap_id}/restore",
            headers={**self.admin_headers, "Idempotency-Key": "idem-snap-res-1"},
        )
        self.assertEqual(r_restore.status_code, 200, r_restore.text)
        active_after_restore = {r["waybill_no"] for r in self.tdb.fetch_all("SELECT waybill_no FROM daily_deliveries WHERE deleted_at IS NULL")}
        self.assertEqual(active_after_restore, {"WB-OPEN-1", "WB-SIGNED-1", "WB-CLOSED-1"})

        # 3. 3-Mode Universal Import (append_only -> merge_update -> clean_replace + rollback) on Water Sources CSV
        csv_v1 = (
            "Code,Water Source Name,Governorate,Daily Capacity (m3),Cost (USD/m3)\n"
            "WS-M1,Well Alpha,Aden,300,0.70\n"
            "WS-M2,Well Beta,Abyan,400,0.80\n"
        ).encode("utf-8")
        r_imp1 = self.client.post(
            "/api/workbook/universal-import?import_mode=merge_update",
            headers={**self.admin_headers, "Idempotency-Key": "idem-3m-1"},
            files={"file": ("ws_v1.csv", csv_v1, "text/csv")},
        )
        self.assertEqual(r_imp1.status_code, 200, r_imp1.text)
        self.assertEqual(r_imp1.json()["import_mode"], "merge_update")
        self.assertIsNotNone(r_imp1.json()["snapshot_id"])

        # append_only: WS-M1 exists (must NOT overwrite 300 -> 999!), WS-M3 is new (inserted!)
        csv_append = (
            "Code,Water Source Name,Governorate,Daily Capacity (m3),Cost (USD/m3)\n"
            "WS-M1,Well Alpha Modified,Aden,999,0.70\n"
            "WS-M3,Well Gamma,Lahj,500,0.90\n"
        ).encode("utf-8")
        r_imp_app = self.client.post(
            "/api/workbook/universal-import?import_mode=append_only",
            headers={**self.admin_headers, "Idempotency-Key": "idem-3m-append"},
            files={"file": ("ws_app.csv", csv_append, "text/csv")},
        )
        self.assertEqual(r_imp_app.status_code, 200, r_imp_app.text)
        self.assertEqual(r_imp_app.json()["per_sheet"][0]["skipped_existing"], 1)
        self.assertEqual(r_imp_app.json()["per_sheet"][0]["imported"], 1)
        self.assertEqual(float(self.tdb.fetch_one("SELECT daily_capacity_m3 FROM water_sources WHERE code = 'WS-M1'")["daily_capacity_m3"]), 300.0)

        # clean_replace: archives WS-M1/M2/M3 and loads ONLY WS-FRESH, with snapshot_id for 1-click rollback!
        csv_clean = (
            "Code,Water Source Name,Governorate,Daily Capacity (m3),Cost (USD/m3)\n"
            "WS-FRESH,Fresh Borehole,Aden,750,0.65\n"
        ).encode("utf-8")
        r_imp_cr = self.client.post(
            "/api/workbook/universal-import?import_mode=clean_replace",
            headers={**self.admin_headers, "Idempotency-Key": "idem-3m-cr"},
            files={"file": ("ws_cr.csv", csv_clean, "text/csv")},
        )
        self.assertEqual(r_imp_cr.status_code, 200, r_imp_cr.text)
        cr_snap_id = r_imp_cr.json()["snapshot_id"]
        active_ws = {r["code"] for r in self.tdb.fetch_all("SELECT code FROM water_sources WHERE deleted_at IS NULL")}
        self.assertEqual(active_ws, {"WS-FRESH"})

        # 1-Click Rollback of clean_replace restores WS-M1, WS-M2, WS-M3 and archives WS-FRESH!
        r_cr_rb = self.client.post(
            f"/api/workbook/snapshots/{cr_snap_id}/restore",
            headers={**self.admin_headers, "Idempotency-Key": "idem-3m-cr-rb"},
        )
        self.assertEqual(r_cr_rb.status_code, 200, r_cr_rb.text)
        restored_ws = {r["code"] for r in self.tdb.fetch_all("SELECT code FROM water_sources WHERE deleted_at IS NULL")}
        self.assertEqual(restored_ws, {"WS-M1", "WS-M2", "WS-M3"})

        # 4. Strict RBAC 403 for non-admin on Clean Sheet, Snapshots, and clean_replace
        _, cli_tok = self._create_and_login_user(role="client_portal", email="cli_cln@org.ye", full_name="Cli Cln", client_id=c1_id)
        self.assertEqual(self.client.get("/api/workbook/snapshots", headers=self._auth_headers(cli_tok)).status_code, 403)
        self.assertEqual(
            self.client.post(
                "/api/workbook/clean-sheet",
                headers={**self._auth_headers(cli_tok), "Idempotency-Key": "idem-cli-cln-403"},
                json={"sheet_key": "budget_breakdown"},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/api/workbook/universal-import?import_mode=clean_replace",
                headers={**self._auth_headers(cli_tok), "Idempotency-Key": "idem-cli-cr-403"},
                files={"file": ("ws_cr.csv", csv_clean, "text/csv")},
            ).status_code,
            403,
        )

    def test_12_multi_row_cell_reconciliation_verified_floor_409_earned_usd_and_health_audit(self):
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-REC", "client_name": "Reconcile Client"}
        ).json()["client_id"]
        bl = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={"client_id": c1_id, "facility_name": "Reconcile Hospital", "hub_destination": "Aden FO | Aden", "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 12},
        ).json()
        fid = bl["facility_id"]
        unit_rate = float(bl["total_unit_rate_usd_m3"])
        self.assertGreater(unit_rate, 0.0)

        # 1. Seed 5 duplicate Pending rows (10,000 L each = 50,000 L) on the exact same (facility_id, delivery_date)
        for i in range(5):
            self.tdb.execute(
                """
                INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
                VALUES (:cid, :fid, '2026-06-10', 10, 10, 10000, 1, :wb, 1, 0, 'Pending')
                """,
                {"cid": c1_id, "fid": fid, "wb": f"WB-DUP-{i + 1}"},
            )
        self.tdb.commit()

        # Verify Health Audit detects the 5-row duplicate cell (4 extra rows)
        r_aud = self.client.get("/api/workbook/health-audit", headers=self.admin_headers)
        self.assertEqual(r_aud.status_code, 200, r_aud.text)
        self.assertEqual(r_aud.json()["summary"]["duplicate_cell_count"], 1)
        self.assertEqual(r_aud.json()["summary"]["duplicate_extra_rows"], 4)

        # 2. Save 0 via batch-save -> reloads as EXACTLY 0 with ZERO leftover duplicates!
        r_zero = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-rec-zero"},
            json={"delivery_updates": [{"facility_id": fid, "delivery_date": "2026-06-10", "qty_liters": 0}]},
        )
        self.assertEqual(r_zero.status_code, 200, r_zero.text)
        active_after_zero = self.tdb.fetch_all(
            "SELECT id, qty_liters, trip_count FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-06-10' AND deleted_at IS NULL",
            {"fid": fid},
        )
        self.assertEqual(len(active_after_zero), 1)
        self.assertEqual(int(active_after_zero[0]["qty_liters"]), 0)
        self.assertEqual(int(active_after_zero[0]["trip_count"]), 0)
        soft_deleted = self.tdb.fetch_all(
            "SELECT delete_reason FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-06-10' AND deleted_at IS NOT NULL",
            {"fid": fid},
        )
        self.assertEqual(len(soft_deleted), 4)
        self.assertTrue(all(r["delete_reason"] == "reconciled_matrix_cell" for r in soft_deleted))

        # 3. Save 20000 via batch-save -> reloads as EXACTLY 20000 with Earned USD > 0!
        r_20k = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-rec-20k"},
            json={"delivery_updates": [{"facility_id": fid, "delivery_date": "2026-06-10", "qty_liters": 20000}]},
        )
        self.assertEqual(r_20k.status_code, 200, r_20k.text)
        active_after_20k = self.tdb.fetch_all(
            "SELECT qty_liters FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-06-10' AND deleted_at IS NULL",
            {"fid": fid},
        )
        self.assertEqual(len(active_after_20k), 1)
        self.assertEqual(int(active_after_20k[0]["qty_liters"]), 20000)
        self.assertAlmostEqual(float(r_20k.json()["totals"]["earned_usd"]), round(20.0 * unit_rate, 2), places=2)
        self.assertGreater(float(r_20k.json()["totals"]["earned_usd"]), 0.0)

        # 4. Add a Verified / pod_signed row (15,000 L) -> saving below floor (10,000 L) MUST return HTTP 409!
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-06-10', 15, 15, 15000, 1, 'WB-VERIFIED-FLOOR', 1, 1, 'Verified')
            """,
            {"cid": c1_id, "fid": fid},
        )
        self.tdb.commit()

        r_below = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-rec-floor-409"},
            json={"delivery_updates": [{"facility_id": fid, "delivery_date": "2026-06-10", "qty_liters": 10000}]},
        )
        self.assertEqual(r_below.status_code, 409, r_below.text)
        self.assertIn("15,000", r_below.text)

        # Saving 25,000 L (>= 15,000 floor) succeeds: Verified stays 15,000 L, Pending becomes 10,000 L!
        r_above = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-rec-floor-ok"},
            json={"delivery_updates": [{"facility_id": fid, "delivery_date": "2026-06-10", "qty_liters": 25000}]},
        )
        self.assertEqual(r_above.status_code, 200, r_above.text)
        rows_final = self.tdb.fetch_all(
            "SELECT qty_liters, status, pod_signed FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-06-10' AND deleted_at IS NULL",
            {"fid": fid},
        )
        self.assertEqual(sum(int(r["qty_liters"]) for r in rows_final), 25000)
        ver_rows = [r for r in rows_final if r["status"] == "Verified"]
        self.assertEqual(int(ver_rows[0]["qty_liters"]), 15000)

        # 5. Seed 3 duplicate Pending rows on another date & test 1-click deduplicate + snapshot creation!
        for i in range(3):
            self.tdb.execute(
                """
                INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
                VALUES (:cid, :fid, '2026-06-11', 5, 5, 5000, 1, :wb, 1, 0, 'Pending')
                """,
                {"cid": c1_id, "fid": fid, "wb": f"WB-DEDUP-{i + 1}"},
            )
        self.tdb.commit()

        r_dedup = self.client.post(
            "/api/workbook/health-audit/deduplicate",
            headers={**self.admin_headers, "Idempotency-Key": "idem-rec-dedup-1"},
        )
        self.assertEqual(r_dedup.status_code, 200, r_dedup.text)
        self.assertEqual(r_dedup.json()["cells_collapsed"], 1)
        self.assertEqual(r_dedup.json()["rows_archived"], 2)
        self.assertTrue(str(r_dedup.json()["snapshot_id"]).startswith("snap-"))
        after_dedup = self.tdb.fetch_all(
            "SELECT qty_liters FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-06-11' AND deleted_at IS NULL",
            {"fid": fid},
        )
        self.assertEqual(len(after_dedup), 1)
        self.assertEqual(int(after_dedup[0]["qty_liters"]), 15000)

    def test_13_operational_forms_f01_to_f09_pdf_csv_hydration_and_rbac_403(self):
        # Seed a client, subcontractor, water source, budget line, and daily delivery so F-02, F-03, F-08, F-09 hydrate live
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-FRM", "client_name": "Forms Org"}
        ).json()["client_id"]
        sub_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-FRM", "vendor_name": "Forms Fleet"}
        ).json()["subcontractor_id"]
        bl = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": c1_id,
                "facility_name": "Al-Sadaqa Hospital",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 10,
            },
        ).json()
        fid = bl["facility_id"]

        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-07-02', 20, 20, 20000, 1, 'WB-FRM-01', 1, 1, 'Verified')
            """,
            {"cid": c1_id, "fid": fid},
        )
        self.tdb.commit()

        # 1. Live hydration of F-03 Monthly Plan & F-08 Achievement Map directly from budget_lines + daily_deliveries
        for code in ("F-03", "F-08"):
            r_data = self.client.get(f"/api/forms/{code}/data", headers=self.admin_headers)
            self.assertEqual(r_data.status_code, 200, r_data.text)
            body = r_data.json()
            self.assertEqual(body["form_code"], code)
            self.assertTrue(body["doc_serial"].startswith(f"DOC-{code.replace('-', '')}-"))
            self.assertGreaterEqual(len(body["records"]), 1)
            row0 = next(r for r in body["records"] if r["facility_name"] == "Al-Sadaqa Hospital")
            self.assertEqual(int(row0["target_liters"]), 300000)
            self.assertEqual(int(row0["delivered_liters"]), 20000)

        # 2. Official Branded PDF export (EN & AR) + UTF-8 BOM CSV export
        r_pdf_ar = self.client.get("/api/forms/F-03/export-pdf?lang=ar", headers=self.admin_headers)
        self.assertEqual(r_pdf_ar.status_code, 200, r_pdf_ar.text)
        self.assertEqual(r_pdf_ar.headers["content-type"], "application/pdf")
        self.assertTrue(r_pdf_ar.content.startswith(b"%PDF-"))

        r_pdf_en = self.client.get("/api/forms/F-09/export-pdf?lang=en", headers=self.admin_headers)
        self.assertEqual(r_pdf_en.status_code, 200, r_pdf_en.text)
        self.assertTrue(r_pdf_en.content.startswith(b"%PDF-"))

        r_csv_ar = self.client.get("/api/forms/F-08/export-csv?lang=ar", headers=self.admin_headers)
        self.assertEqual(r_csv_ar.status_code, 200, r_csv_ar.text)
        self.assertTrue(r_csv_ar.content.startswith(b"\xef\xbb\xbf"), "CSV must include UTF-8 BOM for Arabic Excel compatibility")
        self.assertIn("Al-Sadaqa Hospital", r_csv_ar.content.decode("utf-8-sig"))

        # 3. Strict per-portal RBAC 403 isolation across F-01–F-09
        _, sub_tok = self._create_and_login_user(
            role="subcontractor_portal", email="sub_frm@org.ye", full_name="Sub Frm", subcontractor_id=sub_id
        )
        _, cli_tok = self._create_and_login_user(
            role="client_portal", email="cli_frm@org.ye", full_name="Cli Frm", client_id=c1_id
        )
        # Subcontractor denied F-09 (Client Invoice) and F-03 (Client Monthly Plan)
        self.assertEqual(self.client.get("/api/forms/F-09/data", headers=self._auth_headers(sub_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/forms/F-09/export-pdf", headers=self._auth_headers(sub_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/forms/F-03/export-csv", headers=self._auth_headers(sub_tok)).status_code, 403)
        # Subcontractor allowed F-01 & F-07
        self.assertEqual(self.client.get("/api/forms/F-01/data", headers=self._auth_headers(sub_tok)).status_code, 200)
        # Client denied F-01 (Fleet Inspection) and F-04 (Readiness) and F-05 (Source Filling)
        self.assertEqual(self.client.get("/api/forms/F-01/data", headers=self._auth_headers(cli_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/forms/F-04/export-pdf", headers=self._auth_headers(cli_tok)).status_code, 403)
        self.assertEqual(self.client.get("/api/forms/F-05/export-csv", headers=self._auth_headers(cli_tok)).status_code, 403)
        # Client allowed F-03, F-08, F-09
        self.assertEqual(self.client.get("/api/forms/F-03/export-pdf?lang=ar", headers=self._auth_headers(cli_tok)).status_code, 200)
        self.assertEqual(self.client.get("/api/forms/F-09/data", headers=self._auth_headers(cli_tok)).status_code, 200)

    def test_14_custom_row_hf_rename_vs_reassign_duplicate_guard_and_granular_locks(self):
        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-LCK", "client_name": "Lock Test Org"}
        ).json()["client_id"]
        sub_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-LCK", "vendor_name": "Lock Fleet"}
        ).json()["subcontractor_id"]

        # 1. Custom row creation with brand-new custom HF name + duplicate-pair 409 guard (and allow_duplicate override)
        r_bl1 = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": c1_id,
                "facility_name": "Custom Alpha Clinic",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 120000,
                "duration_months": 3,
                "km_asphalt": 8,
            },
        )
        self.assertEqual(r_bl1.status_code, 201, r_bl1.text)
        bl1 = r_bl1.json()
        fid1 = bl1["facility_id"]

        # Duplicate (client_id, facility_id) must be blocked with HTTP 409 unless allow_duplicate=True
        r_bl_dup = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": c1_id,
                "facility_id": fid1,
                "facility_name": "Custom Alpha Clinic",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 120000,
                "duration_months": 3,
            },
        )
        self.assertEqual(r_bl_dup.status_code, 409, r_bl_dup.text)

        # Override with allow_duplicate=True succeeds
        r_bl_dup_ok = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": c1_id,
                "facility_id": fid1,
                "facility_name": "Custom Alpha Clinic",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 90000,
                "duration_months": 3,
                "allow_duplicate": True,
            },
        )
        self.assertEqual(r_bl_dup_ok.status_code, 201, r_bl_dup_ok.text)
        bl2_id = r_bl_dup_ok.json()["id"]

        # Subcontractor rate line with brand-new custom HF + duplicate-pair 409 guard
        r_sr1 = self.client.post(
            "/api/workbooks/v1/rate-lines",
            headers=self.admin_headers,
            json={
                "subcontractor_id": sub_id,
                "facility_id": fid1,
                "facility_name": "Custom Alpha Clinic",
                "governorate_area": "Aden",
                "assigned_monthly_liters": 120000,
                "duration_months": 3,
                "water_rate_usd_m3": 1.0,
                "asphalt_rate_usd_km": 0.55,
                "km_asphalt": 8,
            },
        )
        self.assertEqual(r_sr1.status_code, 201, r_sr1.text)
        sr1_id = r_sr1.json()["id"]

        r_sr_dup = self.client.post(
            "/api/workbooks/v1/rate-lines",
            headers=self.admin_headers,
            json={
                "subcontractor_id": sub_id,
                "facility_id": fid1,
                "facility_name": "Custom Alpha Clinic",
                "assigned_monthly_liters": 120000,
                "duration_months": 3,
                "water_rate_usd_m3": 1.0,
            },
        )
        self.assertEqual(r_sr_dup.status_code, 409, r_sr_dup.text)

        # 2. Smart HF rename_global vs. reassign_row
        # 2a. rename_global propagates across health_facilities, budget_lines, AND subcontractor_rate_lines!
        r_ren = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-hf-ren-global"},
            json={
                "budget_updates": [
                    {
                        "id": bl1["id"],
                        "facility_id": fid1,
                        "facility_name": "Custom Alpha Hospital Global",
                        "facility_edit_mode": "rename_global",
                    }
                ]
            },
        )
        self.assertEqual(r_ren.status_code, 200, r_ren.text)
        sr_after_ren = self.tdb.fetch_one("SELECT facility_name FROM subcontractor_rate_lines WHERE id = :id", {"id": sr1_id})
        self.assertEqual(sr_after_ren["facility_name"], "Custom Alpha Hospital Global")
        hf_after_ren = self.tdb.fetch_one("SELECT name FROM health_facilities WHERE id = :id", {"id": fid1})
        self.assertEqual(hf_after_ren["name"], "Custom Alpha Hospital Global")

        # 2b. reassign_row on bl2 changes ONLY bl2 (creates a new HF) and leaves bl1 & sr1 untouched!
        r_reas = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-hf-reassign"},
            json={
                "budget_updates": [
                    {
                        "id": bl2_id,
                        "facility_name": "Standalone Beta Clinic",
                        "facility_edit_mode": "reassign_row",
                    }
                ]
            },
        )
        self.assertEqual(r_reas.status_code, 200, r_reas.text)
        bl1_check = self.tdb.fetch_one("SELECT facility_id, facility_name FROM budget_lines WHERE id = :id", {"id": bl1["id"]})
        bl2_check = self.tdb.fetch_one("SELECT facility_id, facility_name FROM budget_lines WHERE id = :id", {"id": bl2_id})
        self.assertEqual(bl1_check["facility_name"], "Custom Alpha Hospital Global")
        self.assertEqual(bl2_check["facility_name"], "Standalone Beta Clinic")
        self.assertNotEqual(int(bl1_check["facility_id"]), int(bl2_check["facility_id"]))

        # 3. Granular Cell, Row, Column & Sheet Locks + 423 Enforcement on batch-save & universal-import
        # Non-admin denied locking (403)
        _, cli_tok = self._create_and_login_user(
            role="client_portal", email="cli_lck@org.ye", full_name="Cli Lck", client_id=c1_id
        )
        r_cli_lck = self.client.post(
            "/api/workbook/locks",
            headers={**self._auth_headers(cli_tok), "Idempotency-Key": "idem-cli-lck-403"},
            json={"locks": [{"sheet_key": "budget_breakdown", "lock_scope": "sheet"}]},
        )
        self.assertEqual(r_cli_lck.status_code, 403)

        # 3a. Cell lock on (budget_breakdown, row bl1, col monthly_liters) -> 423 on batch-save
        r_cell_lck = self.client.post(
            "/api/workbook/locks",
            headers={**self.admin_headers, "Idempotency-Key": "idem-lck-cell-1"},
            json={
                "locks": [
                    {
                        "sheet_key": "budget_breakdown",
                        "lock_scope": "cell",
                        "row_id": str(bl1["id"]),
                        "col_key": "monthly_liters",
                        "reason": "Approved budget freeze",
                    }
                ]
            },
        )
        self.assertEqual(r_cell_lck.status_code, 200, r_cell_lck.text)
        cell_lock_id = r_cell_lck.json()["locked"][0]["id"]

        r_blocked_save = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-save-blocked-423"},
            json={"budget_updates": [{"id": bl1["id"], "monthly_liters": 250000}]},
        )
        self.assertEqual(r_blocked_save.status_code, 423, r_blocked_save.text)
        meta = r_blocked_save.json().get("locked_target") or {}
        self.assertEqual(meta.get("sheet_key"), "budget_breakdown")
        self.assertEqual(meta.get("col_key"), "monthly_liters")
        self.assertEqual(meta.get("reason"), "Approved budget freeze")

        # Unlock cell -> save now succeeds cleanly!
        r_unlk = self.client.request(
            "DELETE",
            "/api/workbook/locks",
            headers={**self.admin_headers, "Idempotency-Key": "idem-unlk-cell-1"},
            json={"lock_ids": [cell_lock_id]},
        )
        self.assertEqual(r_unlk.status_code, 200, r_unlk.text)

        r_ok_save = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-save-unlk-ok"},
            json={"budget_updates": [{"id": bl1["id"], "monthly_liters": 150000}]},
        )
        self.assertEqual(r_ok_save.status_code, 200, r_ok_save.text)

        # 3b. Sheet lock on water_sources blocks universal-import with HTTP 423 until unlocked!
        r_sheet_lck = self.client.post(
            "/api/workbook/locks",
            headers={**self.admin_headers, "Idempotency-Key": "idem-lck-sheet-ws"},
            json={
                "locks": [
                    {
                        "sheet_key": "water_sources",
                        "lock_scope": "sheet",
                        "reason": "Audit freeze on water sources",
                    }
                ]
            },
        )
        self.assertEqual(r_sheet_lck.status_code, 200, r_sheet_lck.text)
        ws_lock_id = r_sheet_lck.json()["locked"][0]["id"]

        ws_csv = b"Code,Water Source Name,Governorate,Daily Capacity (m3),Cost (USD/m3)\nWS-LCK1,Locked Well,Aden,250,0.60\n"
        r_imp_423 = self.client.post(
            "/api/workbook/universal-import?import_mode=merge_update",
            headers={**self.admin_headers, "Idempotency-Key": "idem-imp-423"},
            files={"file": ("ws_locked.csv", ws_csv, "text/csv")},
        )
        self.assertEqual(r_imp_423.status_code, 423, r_imp_423.text)
        self.assertEqual((r_imp_423.json().get("locked_target") or {}).get("sheet_key"), "water_sources")

        # Unlock sheet -> universal-import succeeds cleanly!
        self.assertEqual(
            self.client.request(
                "DELETE",
                "/api/workbook/locks",
                headers={**self.admin_headers, "Idempotency-Key": "idem-unlk-sheet-ws"},
                json={"lock_ids": [ws_lock_id]},
            ).status_code,
            200,
        )
        r_imp_ok = self.client.post(
            "/api/workbook/universal-import?import_mode=merge_update",
            headers={**self.admin_headers, "Idempotency-Key": "idem-imp-ok-after-unlk"},
            files={"file": ("ws_locked.csv", ws_csv, "text/csv")},
        )
        self.assertEqual(r_imp_ok.status_code, 200, r_imp_ok.text)

    def test_15_ten_sheet_deep_header_import_sheet_override_0l_pending_clean_and_warning_summary(self):
        import io
        import json
        import openpyxl

        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-10S", "client_name": "TenSheet Org"}
        ).json()["client_id"]
        sub_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-10S", "vendor_name": "TenSheet Fleet"}
        ).json()["subcontractor_id"]

        # Build a realistic 10-sheet .xlsx: 6 editable sheets (with deep banners & 2-row merged headers + wide 365-day matrix)
        # + 3 derived sheets + 1 locked UNICEF LTA reference sheet!
        wb = openpyxl.Workbook()

        # 1. Derived: Executive Dashboard
        ws_exec = wb.active
        ws_exec.title = "Executive Dashboard"
        ws_exec.append(["EXECUTIVE DASHBOARD SUMMARY"])
        ws_exec.append(["Contracted Budget", 12000])

        # 2. Editable #1: Water Sources (header deep at row 13 after banner rows!)
        ws_src = wb.create_sheet("Water Sources")
        for i in range(12):
            ws_src.append([f"Letterhead / Banner Line {i + 1}"])
        ws_src.append(["Code", "Water Source Name", "Governorate", "Permit No", "Daily Capacity (m3)", "Cost (USD/m3)", "Approval Status"])
        ws_src.append(["WS-10S-1", "Al-Buraika Borehole", "Aden", "PRM-101", 400, 0.70, "approved"])

        # 3. Editable #2: Beneficiaries & HFs (header at row 8)
        ws_ben = wb.create_sheet("Beneficiaries & HFs")
        for i in range(7):
            ws_ben.append([f"Banner {i + 1}"])
        ws_ben.append(["HF Code", "Health Facility", "Governorate", "Hub / Destination", "Monthly Liters", "Months"])
        ws_ben.append(["HF-10S-1", "Al-Mansoura Central Clinic", "Aden", "Aden FO | Aden", 150000, 3])

        # 4. Editable #3: Budget Breakdown (2-row merged grouped header at rows 6 & 7!)
        ws_bud = wb.create_sheet("Budget Breakdown")
        for i in range(5):
            ws_bud.append([f"Title Banner {i + 1}"])
        ws_bud.append(["#", "Health Facility", "Hub / Destination", "Monthly Quantity", "", "Duration", "Asphalt Road", "Non Asphalt Road", "Pumpy Road"])
        ws_bud.append(["", "", "", "Liter / Mo", "m3 / Mo", "Months", "KM Asphalt", "KM Non Asphalt", "KM Pumpy"])
        ws_bud.append([1, "Al-Mansoura Central Clinic", "Aden FO | Aden", 150000, 150, 3, 12, 0, 0])

        # 5. Editable #4: Subcontractor Rate Card (2-row grouped header at rows 6 & 7!)
        ws_rc = wb.create_sheet("Subcontractor Rate Card")
        for i in range(5):
            ws_rc.append([f"Contractor Rate Banner {i + 1}"])
        ws_rc.append(["#", "Health Facility", "Governorate / Area", "Contracted Volume", "Duration", "Agreed Rates", "", "", "", "Road Distance"])
        ws_rc.append(["", "", "", "Liters / Mo", "Months", "Water Cost (USD/m3)", "Asphalt (USD/KM)", "Non Asp. (USD/KM)", "Pumpy (USD/KM)", "KM Asphalt"])
        ws_rc.append([1, "Al-Mansoura Central Clinic", "Aden", 150000, 3, 1.0, 0.55, 0.65, 0.80, 12])

        # 6. Editable #5: Daily Delivery Log (Wide 365-Day Date Matrix!)
        ws_dl = wb.create_sheet("Daily Delivery Log")
        ws_dl.append(["DAILY WATER TRUCKING DELIVERY LOG — 365-DAY MATRIX"])
        ws_dl.append(["YEAR:", 2026])
        ws_dl.append(["#", "Health Facility", "Hub / Dest", "1-Aug", "2-Aug", "3-Aug"])
        ws_dl.append(["", "", "", "Sat", "Sun", "Mon"])
        ws_dl.append([1, "Al-Mansoura Central Clinic", "Aden FO | Aden", 20000, 0, 15000])

        # 7. Editable #6: Waybill & Trip Log (header at row 12!)
        ws_wb = wb.create_sheet("Waybill & Trip Log")
        for i in range(11):
            ws_wb.append([f"Waybill Banner {i + 1}"])
        ws_wb.append(["Date", "Waybill No", "Health Facility", "Truck Plate", "Driver", "Quantity (L)", "FRC (mg/L)", "Tanker Clean"])
        ws_wb.append(["2026-08-05", "WB-10S-001", "Al-Mansoura Central Clinic", "ADN-777", "Tariq", 18000, 0.35, "YES"])

        # 8-9. Derived: Periodic Reports & Year Calendar
        ws_pr = wb.create_sheet("Periodic Reports")
        ws_pr.append(["MONTHLY ROLLUP"])
        ws_cal = wb.create_sheet("Year Calendar")
        ws_cal.append(["YEAR CALENDAR 2026"])

        # 10. Locked Reference: UNICEF LTA Rates (Ref)
        ws_lta = wb.create_sheet("UNICEF LTA Rates (Ref)")
        ws_lta.append(["Hub / FO", "#", "Destination", "Cost of water", "1 KM Asphalt"])
        ws_lta.append(["Aden FO", 4, "Aden", 1.0, 0.70])

        buf = io.BytesIO()
        wb.save(buf)
        xlsx_bytes = buf.getvalue()

        # 1. Dry-run preview must detect ALL 6 editable sheets and classify all 10 tabs cleanly!
        r_prev = self.client.post(
            "/api/workbook/universal-preview",
            headers=self.admin_headers,
            files={"file": ("full_10_sheets.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        prev = r_prev.json()
        self.assertEqual(prev["sheet_count"], 10)
        self.assertEqual(len(prev["matched_sheets"]), 6, [m["sheet_name"] for m in prev["matched_sheets"]])
        by_name = {s["sheet_name"]: s["status"] for s in prev["sheets"]}
        self.assertEqual(by_name["Executive Dashboard"], "derived_auto")
        self.assertEqual(by_name["Periodic Reports"], "derived_auto")
        self.assertEqual(by_name["Year Calendar"], "derived_auto")
        self.assertEqual(by_name["UNICEF LTA Rates (Ref)"], "locked_reference")
        for editable_name in (
            "Water Sources", "Beneficiaries & HFs", "Budget Breakdown",
            "Subcontractor Rate Card", "Daily Delivery Log", "Waybill & Trip Log",
        ):
            self.assertEqual(by_name[editable_name], "matched", f"Expected {editable_name} matched")

        # 2. Atomic 6-sheet import in strict dependency order (water_sources -> beneficiaries -> budget -> rate_card -> daily -> waybill)
        r_imp = self.client.post(
            f"/api/workbook/universal-import?import_mode=merge_update&client_id={c1_id}&subcontractor_id={sub_id}",
            headers={**self.admin_headers, "Idempotency-Key": "idem-10sheet-imp"},
            files={"file": ("full_10_sheets.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_imp.status_code, 200, r_imp.text)
        imp = r_imp.json()
        self.assertEqual(imp["sheets_imported"], 6)
        imported_order = [p["target_entity"] for p in imp["per_sheet"]]
        self.assertEqual(
            imported_order,
            ["water_sources", "beneficiaries_hf", "budget_breakdown", "subcontractor_rate_card", "daily_delivery_log", "waybill_trip_log"],
        )
        # Verify wide 365-day deliveries (20,000 L on 2026-08-01 + 15,000 L on 2026-08-03) and waybill landed cleanly
        dl_aug = self.tdb.fetch_all(
            "SELECT delivery_date, qty_liters FROM daily_deliveries WHERE delivery_date IN ('2026-08-01', '2026-08-03') AND deleted_at IS NULL ORDER BY delivery_date"
        )
        self.assertEqual([(str(r["delivery_date"])[:10], int(r["qty_liters"])) for r in dl_aug], [("2026-08-01", 20000), ("2026-08-03", 15000)])
        # Water source requested 'approved' -> structured warning_summary contains SOURCE_PENDING_LAB
        self.assertTrue(any(w["code"] == "SOURCE_PENDING_LAB" for w in imp["warning_summary"]))

        # 3. Clean & Replace MUST archive stale 0-liter Pending rows (even with pod_signed=1) while protecting genuine >0L signed/verified rows!
        fac_row = self.tdb.fetch_one("SELECT id FROM health_facilities WHERE name = 'Al-Mansoura Central Clinic'")
        fid = int(fac_row["id"])
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-08-10', 0, 0, 0, 0, 'WB-STALE-0L', 1, 1, 'Pending')
            """,
            {"cid": c1_id, "fid": fid},
        )
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, '2026-08-11', 25, 25, 25000, 2, 'WB-GENUINE-VER', 1, 1, 'Verified')
            """,
            {"cid": c1_id, "fid": fid},
        )
        self.tdb.commit()

        r_cln = self.client.post(
            "/api/workbook/clean-sheet",
            headers={**self.admin_headers, "Idempotency-Key": "idem-clean-0l-check"},
            json={"sheet_key": "daily_delivery_log", "reason": "Verify 0L Pending archived"},
        )
        self.assertEqual(r_cln.status_code, 200, r_cln.text)
        cln = r_cln.json()
        # Only the 1 genuine Verified row (25,000 L) is protected; WB-STALE-0L (0L Pending even with pod_signed=1) is archived!
        self.assertEqual(cln["protected_count"], 1)
        self.assertEqual(len(cln["warning_summary"]), 1)
        self.assertEqual(cln["warning_summary"][0]["code"], "SIGNED_OR_VERIFIED")
        active_wbs = {r["waybill_no"] for r in self.tdb.fetch_all("SELECT waybill_no FROM daily_deliveries WHERE deleted_at IS NULL")}
        self.assertNotIn("WB-STALE-0L", active_wbs)
        self.assertIn("WB-GENUINE-VER", active_wbs)

        # 4. Unmatched custom tab mapped via sheet_overrides imports cleanly!
        wb_custom = openpyxl.Workbook()
        ws_custom = wb_custom.active
        ws_custom.title = "My Custom Borehole List"
        ws_custom.append(["Code", "Name", "Governorate", "Capacity"])
        ws_custom.append(["WS-OVR-9", "Mapped Custom Well", "Lahj", 320])
        buf2 = io.BytesIO()
        wb_custom.save(buf2)
        custom_bytes = buf2.getvalue()

        sh_ovr = json.dumps({"My Custom Borehole List": "water_sources"})
        r_ovr = self.client.post(
            f"/api/workbook/universal-import?import_mode=merge_update&sheet_overrides={sh_ovr}",
            headers={**self.admin_headers, "Idempotency-Key": "idem-sh-ovr-1"},
            files={"file": ("custom_tab.xlsx", custom_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_ovr.status_code, 200, r_ovr.text)
        self.assertEqual(r_ovr.json()["sheets_imported"], 1)
        self.assertIsNotNone(self.tdb.fetch_one("SELECT id FROM water_sources WHERE code = 'WS-OVR-9' AND deleted_at IS NULL"))

    def test_16_full_canonical_export_roundtrip_index_column_guard_and_note_footer_filter(self):
        import io
        import openpyxl

        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-RT16", "client_name": "RoundTrip Org"}
        ).json()["client_id"]
        sub_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-RT16", "vendor_name": "RoundTrip Fleet"}
        ).json()["subcontractor_id"]

        # Seed all 6 editable sheets so a full 10-sheet canonical export contains real rows on every sheet
        r_ben = self.client.post(
            "/api/beneficiaries",
            headers=self.admin_headers,
            json={
                "client_id": c1_id,
                "hf_code": "HF-RT16-1",
                "hf_name": "Al-Sadaqa Central Hospital",
                "governorate": "Aden",
                "district": "Sheikh Othman",
                "hub_destination": "Aden FO | Aden",
                "target_monthly_liters": 120000,
                "duration_months": 3,
            },
        )
        self.assertIn(r_ben.status_code, (200, 201), r_ben.text)

        self.tdb.execute(
            """
            INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate, district, authority_approval_no, daily_capacity_m3, cost_per_m3_usd, approval_status)
            VALUES ('ws-rt16-1', :tid, :tid, 'WS-RT16-1', 'Bir Ahmed Borehole', 'Aden', 'Dar Saad', 'PRM-RT16', 350, 0.55, 'approved')
            """,
            {"tid": self.tenant_id},
        )
        bl_ex = self.tdb.fetch_one("SELECT id, facility_id FROM budget_lines WHERE lower(facility_name) = lower('Al-Sadaqa Central Hospital') LIMIT 1")
        self.assertIsNotNone(bl_ex)
        wb_svc.update_v9_budget_line(self.tdb, {"id": "admin", "canonical_role": "vendor_admin"}, int(bl_ex["id"]), {"km_asphalt": 12})

        r_rc = self.client.post(
            "/api/workbooks/v1/rate-lines",
            headers=self.admin_headers,
            json={
                "subcontractor_id": sub_id,
                "facility_name": "Al-Sadaqa Central Hospital",
                "governorate_area": "Aden",
                "assigned_monthly_liters": 120000,
                "duration_months": 3,
                "water_rate_usd_m3": 1.25,
                "asphalt_rate_usd_km": 0.65,
                "non_asphalt_rate_usd_km": 0.85,
                "pumpy_rate_usd_km": 1.05,
                "km_asphalt": 12,
                "km_non_asphalt": 0,
                "km_pumpy": 0,
            },
        )
        self.assertIn(r_rc.status_code, (200, 201), r_rc.text)

        fid = int(bl_ex["facility_id"])
        self.tdb.execute(
            """
            INSERT INTO daily_deliveries (client_id, facility_id, subcontractor_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status)
            VALUES (:cid, :fid, :sid, '2026-03-10', 15, 15, 15000, 1, 'WB-RT16-001', 1, 0, 'Pending')
            """,
            {"cid": c1_id, "fid": fid, "sid": sub_id},
        )
        wb_svc.create_waybill_trip_log(
            self.tdb,
            {"id": "admin", "canonical_role": "vendor_admin"},
            {
                "delivery_date": "2026-03-10",
                "waybill_dn_no": "WB-RT16-001",
                "facility_id": fid,
                "facility_name": "Al-Sadaqa Central Hospital",
                "subcontractor_id": sub_id,
                "truck_plate": "ADN-888",
                "driver_name_phone": "Saleh 777",
                "qty_delivered_liters": 15000,
                "frc_chlorine_mg_l": 0.35,
            },
        )
        self.tdb.commit()

        # 1. Export full 10-sheet WTS workbook (.xlsx) via canonical endpoint
        r_exp = self.client.get(
            f"/api/workbook/export?scope=full&year=2026&include_extended=true&client_id={c1_id}&subcontractor_id={sub_id}",
            headers=self.admin_headers,
        )
        self.assertEqual(r_exp.status_code, 200, r_exp.text)
        wb_exp = openpyxl.load_workbook(io.BytesIO(r_exp.content), data_only=False)
        self.assertEqual(len(wb_exp.sheetnames), 10, wb_exp.sheetnames)

        # Inject realistic '*Note: Enter agreed subcontractor rates...' footer row + Total row into Subcontractor Rate Card
        ws_rc_exp = wb_exp["Subcontractor Rate Card"]
        ws_rc_exp.cell(28, 1, "*Note: Enter agreed subcontractor rates (USD/m³ or USD/KM) in Gold cells (Cols H–K). Client UNICEF/WHO LTA rates are intentionally excluded from this subcontractor copy.")
        ws_rc_exp.cell(29, 2, "Grand Total")
        buf_rt = io.BytesIO()
        wb_exp.save(buf_rt)
        rt_bytes = buf_rt.getvalue()

        # 2. Dry-run universal-preview must match ALL 6 editable sheets with exact mapped_columns and clean sample_rows
        r_prev = self.client.post(
            "/api/workbook/universal-preview",
            headers=self.admin_headers,
            files={"file": ("full_roundtrip_10sheets.xlsx", rt_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        prev = r_prev.json()
        self.assertEqual(prev["sheet_count"], 10)
        self.assertEqual(len(prev["matched_sheets"]), 6, [m["sheet_name"] for m in prev["matched_sheets"]])

        by_target = {m["target_entity"]: m for m in prev["matched_sheets"]}
        for expected_target in (
            "budget_breakdown",
            "subcontractor_rate_card",
            "daily_delivery_log",
            "waybill_trip_log",
            "beneficiaries_hf",
            "water_sources",
        ):
            self.assertIn(expected_target, by_target)
            ms = by_target[expected_target]
            self.assertIn("mapped_columns", ms)
            # Column '#' must NEVER map to facility_name or any entity field
            self.assertNotIn("#", ms["mapped_columns"])
            self.assertLessEqual(len(ms["sample_rows"]), 3)
            self.assertGreaterEqual(len(ms["sample_rows"]), 1)
            for sr in ms["sample_rows"]:
                for lbl_k in ("facility_name", "hf_name", "name"):
                    if lbl_k in sr:
                        lbl_val = str(sr[lbl_k]).strip()
                        self.assertNotIn(lbl_val, ("1", "2", "3", "4"))
                        self.assertFalse(lbl_val.lower().startswith(("*note", "note:", "total", "grand total")))

        rc_sample = by_target["subcontractor_rate_card"]["sample_rows"][0]
        self.assertEqual(rc_sample["facility_name"], "Al-Sadaqa Central Hospital")
        self.assertAlmostEqual(float(rc_sample["water_rate_usd_m3"]), 1.25, places=2)
        self.assertAlmostEqual(float(rc_sample["asphalt_rate_usd_km"]), 0.65, places=2)

        # 3. Re-import atomically via universal-import -> sheets_imported == 6, exact non-zero rates, ZERO garbage facilities!
        # First zero out existing rate line values to prove import restores exact 1.25 / 0.65 values!
        self.tdb.execute("UPDATE subcontractor_rate_lines SET water_rate_usd_m3 = 0, asphalt_rate_usd_km = 0")
        self.tdb.commit()

        r_imp = self.client.post(
            f"/api/workbook/universal-import?import_mode=merge_update&client_id={c1_id}&subcontractor_id={sub_id}",
            headers={**self.admin_headers, "Idempotency-Key": "idem-rt16-imp"},
            files={"file": ("full_roundtrip_10sheets.xlsx", rt_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_imp.status_code, 200, r_imp.text)
        imp = r_imp.json()
        self.assertEqual(imp["sheets_imported"], 6)

        rl_after = self.tdb.fetch_one(
            "SELECT facility_name, water_rate_usd_m3, asphalt_rate_usd_km FROM subcontractor_rate_lines WHERE lower(facility_name) = lower('Al-Sadaqa Central Hospital') AND deleted_at IS NULL"
        )
        self.assertIsNotNone(rl_after)
        self.assertAlmostEqual(float(rl_after["water_rate_usd_m3"]), 1.25, places=2)
        self.assertAlmostEqual(float(rl_after["asphalt_rate_usd_km"]), 0.65, places=2)

        # Assert ZERO numeric ('1','2','3','4') or '*Note:' garbage facilities exist in any table!
        for tbl, col in (
            ("health_facilities", "name"),
            ("budget_lines", "facility_name"),
            ("subcontractor_rate_lines", "facility_name"),
            ("beneficiaries_hf", "hf_name"),
        ):
            all_names = [str(r[col] or "").strip() for r in self.tdb.fetch_all(f"SELECT {col} FROM {tbl} WHERE deleted_at IS NULL")]
            for nm in all_names:
                self.assertNotIn(nm, ("1", "2", "3", "4"), f"Garbage numeric row '{nm}' found in {tbl}")
                self.assertFalse(nm.lower().startswith(("*note", "note:", "grand total")), f"Footer row '{nm}' imported into {tbl}")

        # 4. Also verify both canonical templates on disk preview with zero index/footer corruption
        for tpl_key in ("client", "subcontractor"):
            tpl_path = wb_svc.resolve_canonical_template_path(tpl_key)
            r_tpl = self.client.post(
                "/api/workbook/universal-preview",
                headers=self.admin_headers,
                files={"file": (tpl_path.name, tpl_path.read_bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            self.assertEqual(r_tpl.status_code, 200, r_tpl.text)
            tpl_prev = r_tpl.json()
            self.assertGreaterEqual(len(tpl_prev["matched_sheets"]), 2)
            for ms in tpl_prev["matched_sheets"]:
                self.assertNotIn("#", ms["mapped_columns"])
                for sr in ms["sample_rows"]:
                    if "facility_name" in sr:
                        self.assertNotIn(str(sr["facility_name"]).strip(), ("1", "2", "3", "4"))
                        self.assertFalse(str(sr["facility_name"]).strip().lower().startswith("*note"))

    def test_17_unlock_import_unicef_lta_rates_subcontractor_c3_and_inline_lta_recalc(self):
        import io
        import openpyxl

        c1_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-LTA17", "client_name": "LTA Unlock Org"}
        ).json()["client_id"]
        _, cli_tok = self._create_and_login_user(
            role="client_portal", email="cli_lta17@org.ye", full_name="Client LTA17", client_id=c1_id
        )

        # 1. Client canonical template: locked by default (2 data + 1 locked_reference + 3 derived_auto = 6/6)
        cli_path = wb_svc.resolve_canonical_template_path("client")
        cli_bytes = cli_path.read_bytes()

        r_prev_locked = self.client.post(
            "/api/workbook/universal-preview?unlock_reference_rates=false",
            headers=self.admin_headers,
            files={"file": (cli_path.name, cli_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev_locked.status_code, 200, r_prev_locked.text)
        pl = r_prev_locked.json()
        self.assertEqual(pl["sheet_accounting"]["total_sheets"], 6)
        self.assertEqual(pl["sheet_accounting"]["importable_data_sheets"], 2)
        self.assertEqual(pl["sheet_accounting"]["derived_auto_sheets"], 3)
        self.assertEqual(pl["sheet_accounting"]["locked_reference_sheets"], 1)
        self.assertTrue(pl["sheet_accounting"]["has_reference_lta_sheet"])

        # 2. Client canonical template with unlock_reference_rates=true: previews & imports ALL 3 data sheets (including 28 LTA rows!)
        r_prev_unlocked = self.client.post(
            "/api/workbook/universal-preview?unlock_reference_rates=true",
            headers=self.admin_headers,
            files={"file": (cli_path.name, cli_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_prev_unlocked.status_code, 200, r_prev_unlocked.text)
        pu = r_prev_unlocked.json()
        self.assertEqual(pu["sheet_accounting"]["importable_data_sheets"], 3)
        self.assertEqual(pu["sheet_accounting"]["derived_auto_sheets"], 3)
        self.assertEqual(pu["sheet_accounting"]["locked_reference_sheets"], 0)
        lta_matched = [m for m in pu["matched_sheets"] if m["target_entity"] == "unicef_lta_rates"]
        self.assertEqual(len(lta_matched), 1)
        self.assertEqual(lta_matched[0]["row_count"], 28)

        # Non-admin denied unlock_reference_rates=true on universal-import (HTTP 403)
        r_cli_unlock_403 = self.client.post(
            "/api/workbook/universal-import?unlock_reference_rates=true",
            headers={**self._auth_headers(cli_tok), "Idempotency-Key": "idem-cli-lta-403"},
            files={"file": (cli_path.name, cli_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_cli_unlock_403.status_code, 403, r_cli_unlock_403.text)

        # Vendor Admin atomic 3-sheet import with unlock_reference_rates=true succeeds!
        r_imp_unlocked = self.client.post(
            f"/api/workbook/universal-import?unlock_reference_rates=true&client_id={c1_id}",
            headers={**self.admin_headers, "Idempotency-Key": "idem-adm-lta-imp"},
            files={"file": (cli_path.name, cli_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_imp_unlocked.status_code, 200, r_imp_unlocked.text)
        imp_u = r_imp_unlocked.json()
        self.assertEqual(imp_u["sheets_imported"], 3)
        self.assertTrue(imp_u["unlock_reference_rates"])
        self.assertIsNotNone(imp_u["snapshot_id"])
        lta_sheet_rep = [p for p in imp_u["per_sheet"] if p["target_entity"] == "unicef_lta_rates"][0]
        self.assertEqual(lta_sheet_rep["imported"] + lta_sheet_rep["updated"], 28)

        # 3. Subcontractor canonical template: C3 metadata detection + default_subcontractor_name override + 6/6 sheet accounting
        sub_path = wb_svc.resolve_canonical_template_path("subcontractor")
        wb_sub = openpyxl.load_workbook(io.BytesIO(sub_path.read_bytes()), data_only=False)
        wb_sub["Subcontractor Rate Card"]["C3"] = "Al-Noor Transport Fleet"
        sub_buf = io.BytesIO()
        wb_sub.save(sub_buf)
        sub_c3_bytes = sub_buf.getvalue()

        r_sub_prev = self.client.post(
            "/api/workbook/universal-preview",
            headers=self.admin_headers,
            files={"file": (sub_path.name, sub_c3_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_sub_prev.status_code, 200, r_sub_prev.text)
        sp = r_sub_prev.json()
        self.assertEqual(sp["detected_subcontractor_name"], "Al-Noor Transport Fleet")
        self.assertEqual(sp["sheet_accounting"]["total_sheets"], 6)
        self.assertEqual(sp["sheet_accounting"]["importable_data_sheets"], 2)
        self.assertEqual(sp["sheet_accounting"]["empty_sheets"], 1)
        self.assertEqual(sp["sheet_accounting"]["derived_auto_sheets"], 3)

        r_sub_imp = self.client.post(
            "/api/workbook/universal-import?import_mode=merge_update",
            headers={**self.admin_headers, "Idempotency-Key": "idem-sub-c3-imp"},
            files={"file": (sub_path.name, sub_c3_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_sub_imp.status_code, 200, r_sub_imp.text)
        self.assertEqual(r_sub_imp.json()["resolved_subcontractor_name"], "Al-Noor Transport Fleet")
        sub_row = self.tdb.fetch_one(
            "SELECT subcontractor_id, vendor_name FROM subcontractors WHERE lower(vendor_name) = lower('Al-Noor Transport Fleet')"
        )
        self.assertIsNotNone(sub_row)
        self.assertEqual(r_sub_imp.json()["resolved_subcontractor_id"], str(sub_row["subcontractor_id"]))

        # Also test explicit default_subcontractor_name override
        r_sub_ovr = self.client.post(
            "/api/workbook/universal-import?import_mode=merge_update&default_subcontractor_name=Override%20Fleet%20Co",
            headers={**self.admin_headers, "Idempotency-Key": "idem-sub-ovr-imp"},
            files={"file": (sub_path.name, sub_c3_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        self.assertEqual(r_sub_ovr.status_code, 200, r_sub_ovr.text)
        self.assertEqual(r_sub_ovr.json()["resolved_subcontractor_name"], "Override Fleet Co")
        self.assertIsNotNone(
            self.tdb.fetch_one("SELECT subcontractor_id FROM subcontractors WHERE lower(vendor_name) = lower('Override Fleet Co')")
        )

        # 4. Inline edit of a UNICEF LTA Rates (Ref) row via batch-save:
        #    - Locked by default (403 without unlock_reference_rates=true)
        #    - Non-admin blocked (403 even with unlock_reference_rates=true)
        #    - Vendor Admin with unlock_reference_rates=true succeeds & recalculates dependent Budget Breakdown lines!
        aden_lta = self.tdb.fetch_one("SELECT id, asphalt_km_rate FROM lta_rates WHERE lower(lookup_key) = lower('Aden FO | Aden')")
        self.assertIsNotNone(aden_lta)
        aden_id = int(aden_lta["id"])

        r_lta_locked_403 = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-lta-bs-locked"},
            json={
                "unlock_reference_rates": False,
                "lta_rate_updates": [{"id": aden_id, "asphalt_km_rate": 0.90}],
            },
        )
        self.assertEqual(r_lta_locked_403.status_code, 403, r_lta_locked_403.text)

        r_lta_cli_403 = self.client.post(
            "/api/workbook/batch-save",
            headers={**self._auth_headers(cli_tok), "Idempotency-Key": "idem-lta-bs-cli-403"},
            json={
                "unlock_reference_rates": True,
                "lta_rate_updates": [{"id": aden_id, "asphalt_km_rate": 0.90}],
            },
        )
        self.assertEqual(r_lta_cli_403.status_code, 403, r_lta_cli_403.text)

        r_lta_ok = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-lta-bs-ok"},
            json={
                "unlock_reference_rates": True,
                "lta_rate_updates": [
                    {"id": aden_id, "asphalt_km_rate": 0.90},
                    {
                        "hub_fo": "Aden FO",
                        "destination": "Custom New District",
                        "water_cost_m3": 1.15,
                        "asphalt_km_rate": 0.75,
                        "non_asphalt_km_rate": 0.85,
                        "pumpy_km_rate": 1.00,
                    },
                ],
            },
        )
        self.assertEqual(r_lta_ok.status_code, 200, r_lta_ok.text)
        self.assertEqual(r_lta_ok.json()["counts"]["lta_rates_upserted"], 2)
        self.assertGreaterEqual(r_lta_ok.json()["counts"]["budget_lines_recalculated"], 1)

        # Verify Al-Sadaqa budget line (12 KM asphalt * 0.90 + 1.00 water = 11.80 USD/m3) recalculated automatically!
        bl_recalc = self.tdb.fetch_one(
            "SELECT total_unit_rate_usd_m3 FROM budget_lines WHERE lower(facility_name) LIKE '%al-sadaqa%' AND deleted_at IS NULL LIMIT 1"
        )
        self.assertIsNotNone(bl_recalc)
        self.assertAlmostEqual(float(bl_recalc["total_unit_rate_usd_m3"]), 11.80, places=2)

        # Soft-delete the newly added custom LTA destination when unlocked
        new_lta = self.tdb.fetch_one("SELECT id FROM lta_rates WHERE lower(destination) = lower('Custom New District')")
        self.assertIsNotNone(new_lta)
        r_lta_del = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-lta-bs-del"},
            json={
                "unlock_reference_rates": True,
                "soft_deletes": [{"entity_type": "lta_rate", "entity_id": str(new_lta["id"])}],
            },
        )
        self.assertEqual(r_lta_del.status_code, 200, r_lta_del.text)
        del_chk = self.tdb.fetch_one("SELECT deleted_at FROM lta_rates WHERE id = :id", {"id": int(new_lta["id"])})
        self.assertIsNotNone(del_chk["deleted_at"])

    def test_18_clean_sheet_counts_and_row_deletes_persist_across_reload_on_all_sheets(self):
        actor = {"id": "admin", "email": "admin@wac.wts-ye.online", "canonical_role": "vendor_admin", "role": "vendor_admin"}
        c_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-T18", "client_name": "T18 Org"}
        ).json()["client_id"]
        s_id = self.client.post(
            "/api/subcontractors", headers=self.admin_headers, json={"vendor_code": "SUB-T18", "vendor_name": "T18 Fleet"}
        ).json()["subcontractor_id"]
        n = {"i": 0}

        def seed_budget(name: str) -> dict:
            r = self.client.post(
                "/api/workbooks/v9/budget-lines",
                headers=self.admin_headers,
                json={"client_id": c_id, "facility_name": name, "hub_destination": "Aden FO | Aden",
                      "monthly_liters": 100000, "duration_months": 3, "km_asphalt": 10},
            )
            self.assertEqual(r.status_code, 201, r.text)
            return r.json()

        def seed_rate(fac_id: int, name: str) -> dict:
            r = self.client.post(
                "/api/workbooks/v1/rate-lines",
                headers=self.admin_headers,
                json={"subcontractor_id": s_id, "facility_id": fac_id, "facility_name": name, "governorate_area": "Aden",
                      "assigned_monthly_liters": 100000, "duration_months": 3, "water_rate_usd_m3": 1.0,
                      "asphalt_rate_usd_km": 0.5, "km_asphalt": 10},
            )
            self.assertEqual(r.status_code, 201, r.text)
            return r.json()

        def seed_source(code: str) -> str:
            sid = f"ws-t18-{code}"
            self.tdb.execute(
                "INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate, authority_approval_no, daily_capacity_m3, cost_per_m3_usd, approval_status) "
                "VALUES (:id, :tid, :tid, :code, :name, 'Aden', 'P', 100, 0.5, 'approved')",
                {"id": sid, "tid": self.tenant_id, "code": code, "name": f"Source {code}"},
            )
            self.tdb.commit()
            return sid

        def seed_delivery(fid: int, day: str, wb: str) -> int:
            self.tdb.execute(
                "INSERT INTO daily_deliveries (client_id, facility_id, subcontractor_id, delivery_date, planned_m3, delivered_m3, qty_liters, trip_count, waybill_no, tanker_clean, pod_signed, status) "
                "VALUES (:c, :f, :s, :d, 10, 10, 10000, 1, :wb, 1, 0, 'Pending')",
                {"c": c_id, "f": fid, "s": s_id, "d": day, "wb": wb},
            )
            self.tdb.commit()
            return int(self.tdb.fetch_one("SELECT id FROM daily_deliveries WHERE waybill_no = :wb", {"wb": wb})["id"])

        def save(body: dict, key: str):
            n["i"] += 1
            return self.client.post(
                "/api/workbook/batch-save",
                headers={**self.admin_headers, "Idempotency-Key": f"idem-t18-{key}-{n['i']}"},
                json=body,
            )

        # ---- PART A: row deletes via batch-save never come back after reload -------------------------------------
        bl_a = seed_budget("T18 Delete Clinic A")
        fac_a = int(bl_a["facility_id"])
        rl_a = seed_rate(fac_a, "T18 Delete Clinic A")
        legacy_a = self.tdb.fetch_one(
            "SELECT id FROM subcontractor_rates WHERE subcontractor_id = :s AND facility_id = :f", {"s": s_id, "f": fac_a}
        )
        self.assertIsNotNone(legacy_a)
        dl_id = seed_delivery(fac_a, "2026-07-01", "WB-T18-DEL-1")
        ws_id = seed_source("T18-A")
        ben = self.client.post(
            "/api/beneficiaries", headers=self.admin_headers,
            json={"client_id": c_id, "hf_code": "HF-T18-A", "hf_name": "T18 Beneficiary A", "governorate": "Aden",
                  "hub_destination": "Aden FO | Aden", "target_monthly_liters": 90000, "duration_months": 3},
        )
        self.assertEqual(ben.status_code, 201, ben.text)
        ben_id = str(ben.json().get("id") or ben.json().get("beneficiary_hf_id"))

        # Rate Card grid is hydrated from legacy subcontractor_rates -> inline edit by legacy_rate_id persists cleanly!
        r_ed = save(
            {"rate_updates": [{"id": int(legacy_a["id"]), "legacy_rate_id": int(legacy_a["id"]), "water_rate_usd_m3": 1.35}]},
            "rate-edit",
        )
        self.assertEqual(r_ed.status_code, 200, r_ed.text)
        rates_edited = self.client.get("/api/admin/subcontractor-rates", headers=self.admin_headers).json()
        edited_match = [x for x in rates_edited if int(x["id"]) == int(legacy_a["id"])]
        self.assertEqual(len(edited_match), 1)
        self.assertAlmostEqual(float(edited_match[0]["water_cost_m3"]), 1.35, places=2)

        # Active workbook sheet lock on subcontractor_rate_card blocks delete with HTTP 423 until unlocked!
        r_lck = self.client.post(
            "/api/workbook/locks",
            headers={**self.admin_headers, "Idempotency-Key": "idem-t18-lck-rc"},
            json={"locks": [{"sheet_key": "subcontractor_rate_card", "lock_scope": "sheet", "reason": "T18 freeze"}]},
        )
        self.assertEqual(r_lck.status_code, 200, r_lck.text)
        rc_lck_id = r_lck.json()["locked"][0]["id"]
        r_del_423 = save({"soft_deletes": [{"entity_type": "subcontractor_rate", "entity_id": str(legacy_a["id"])}]}, "rate-423")
        self.assertEqual(r_del_423.status_code, 423, r_del_423.text)
        self.assertEqual(
            self.client.request(
                "DELETE",
                "/api/workbook/locks",
                headers={**self.admin_headers, "Idempotency-Key": "idem-t18-unlk-rc"},
                json={"lock_ids": [rc_lck_id]},
            ).status_code,
            200,
        )

        # Delete by legacy_rate_id persists, disappears from default list, appears under include_deleted=true, and restores cleanly!
        r = save({"soft_deletes": [{"entity_type": "subcontractor_rate", "entity_id": str(legacy_a["id"])}]}, "rate")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["counts"]["soft_deleted"], 1)
        rates_after = self.client.get("/api/admin/subcontractor-rates", headers=self.admin_headers).json()
        self.assertNotIn(int(legacy_a["id"]), [int(x["id"]) for x in rates_after])
        rates_incl_del = self.client.get("/api/admin/subcontractor-rates?include_deleted=true", headers=self.admin_headers).json()
        del_match = [x for x in rates_incl_del if int(x["id"]) == int(legacy_a["id"])]
        self.assertEqual(len(del_match), 1)
        self.assertIsNotNone(del_match[0].get("deleted_at"))
        self.assertIsNotNone(
            self.tdb.fetch_one("SELECT deleted_at FROM subcontractor_rate_lines WHERE id = :id", {"id": rl_a["id"]})["deleted_at"]
        )

        # 1-Click Restore via batch-save brings the rate card row back, then re-delete for remaining checks
        r_res = save({"restores": [{"entity_type": "subcontractor_rate", "entity_id": str(legacy_a["id"])}]}, "rate-res")
        self.assertEqual(r_res.status_code, 200, r_res.text)
        rates_restored = self.client.get("/api/admin/subcontractor-rates", headers=self.admin_headers).json()
        self.assertIn(int(legacy_a["id"]), [int(x["id"]) for x in rates_restored])
        self.assertEqual(save({"soft_deletes": [{"entity_type": "subcontractor_rate", "entity_id": str(legacy_a["id"])}]}, "rate-redel").status_code, 200)

        # Waybill grid is hydrated from daily_deliveries
        r = save({"soft_deletes": [{"entity_type": "daily_delivery", "entity_id": str(dl_id)}]}, "wb")
        self.assertEqual(r.status_code, 200, r.text)
        deliveries_after = self.client.get("/api/admin/deliveries", headers=self.admin_headers).json()
        deliveries_after = deliveries_after.get("items", deliveries_after) if isinstance(deliveries_after, dict) else deliveries_after
        self.assertNotIn(dl_id, [int(x["id"]) for x in deliveries_after])

        # Water source + beneficiary + budget facility
        r = save({"soft_deletes": [{"entity_type": "water_source", "entity_id": ws_id}]}, "ws")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNotNone(self.tdb.fetch_one("SELECT deleted_at FROM water_sources WHERE id = :id", {"id": ws_id})["deleted_at"])
        r = save({"soft_deletes": [{"entity_type": "beneficiary_hf", "entity_id": ben_id}]}, "ben")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIsNotNone(self.tdb.fetch_one("SELECT deleted_at FROM beneficiaries_hf WHERE id = :id", {"id": ben_id})["deleted_at"])
        r = save({"soft_deletes": [{"entity_type": "facility", "entity_id": str(fac_a)}]}, "fac")
        self.assertEqual(r.status_code, 200, r.text)
        fac_row = self.tdb.fetch_one("SELECT deleted_at, is_active FROM health_facilities WHERE id = :id", {"id": fac_a})
        self.assertIsNotNone(fac_row["deleted_at"])
        self.assertEqual(
            int(self.tdb.fetch_one("SELECT COUNT(*) AS c FROM budget_lines WHERE facility_id = :f AND deleted_at IS NULL", {"f": fac_a})["c"]), 0
        )

        # Deleting a non-existent / already-deleted row is NEVER a silent 200
        r = save({"soft_deletes": [{"entity_type": "subcontractor_rate", "entity_id": str(legacy_a["id"])}]}, "rate-again")
        self.assertIn(r.status_code, (404, 409), r.text)
        r = save({"soft_deletes": [{"entity_type": "subcontractor_rate", "entity_id": "99999999"}]}, "rate-missing")
        self.assertEqual(r.status_code, 404, r.text)

        # ---- PART B: Clean Sheet preview/execute report REAL counts on all 6 sheets (incl. legacy aliases) --------
        bl_b = seed_budget("T18 Clean Clinic B")
        fac_b = int(bl_b["facility_id"])
        seed_rate(fac_b, "T18 Clean Clinic B")
        seed_delivery(fac_b, "2026-08-01", "WB-T18-CLN-1")
        wb_svc.create_waybill_trip_log(
            self.tdb, actor,
            {"delivery_date": "2026-08-02", "waybill_dn_no": "WB-T18-LOG-1", "facility_id": fac_b,
             "facility_name": "T18 Clean Clinic B", "subcontractor_id": s_id, "truck_plate": "T18-1",
             "driver_name_phone": "Driver", "qty_delivered_liters": 5000, "frc_chlorine_mg_l": 0.35},
        )
        self.tdb.commit()
        seed_source("T18-B")
        self.client.post(
            "/api/beneficiaries", headers=self.admin_headers,
            json={"client_id": c_id, "hf_code": "HF-T18-B", "hf_name": "T18 Beneficiary B", "governorate": "Aden",
                  "hub_destination": "Aden FO | Aden", "target_monthly_liters": 90000, "duration_months": 3},
        )

        # Legacy aliases resolve to the same canonical sheet (never 400/0)
        prev_alias = self.client.get("/api/workbook/clean-sheet/preview?sheet_key=rate_card", headers=self.admin_headers)
        self.assertEqual(prev_alias.status_code, 200, prev_alias.text)
        self.assertEqual(prev_alias.json()["sheet_key"], "subcontractor_rate_card")
        self.assertEqual(prev_alias.json()["archivable_count"], 1)  # 1 visible row (line + legacy mirror counted once)

        snapshots: dict[str, str] = {}
        for alias, canonical in (
            ("daily_log", "daily_delivery_log"),
            ("waybills", "waybill_trip_log"),
            ("rate_card", "subcontractor_rate_card"),
            ("sources", "water_sources"),
            ("beneficiaries", "beneficiaries_hf"),
            ("budget", "budget_breakdown"),
        ):
            pv = self.client.get(f"/api/workbook/clean-sheet/preview?sheet_key={alias}", headers=self.admin_headers)
            self.assertEqual(pv.status_code, 200, f"{alias}: {pv.text}")
            self.assertEqual(pv.json()["sheet_key"], canonical)
            self.assertGreater(pv.json()["archivable_count"], 0, f"{canonical} reported 0 archivable with active rows")
            cl = self.client.post(
                "/api/workbook/clean-sheet",
                headers={**self.admin_headers, "Idempotency-Key": f"idem-t18-clean-{alias}"},
                json={"sheet_key": alias, "reason": "t18"},
            )
            self.assertEqual(cl.status_code, 200, f"{alias}: {cl.text}")
            self.assertEqual(cl.json()["archived_count"], pv.json()["archivable_count"])
            snapshots[canonical] = cl.json()["snapshot_id"]
            after = self.client.get(f"/api/workbook/clean-sheet/preview?sheet_key={alias}", headers=self.admin_headers).json()
            self.assertEqual(after["archivable_count"], 0, f"{canonical} rows came back after clean")
            self.assertIn(after["reason_code"], ("no_active_rows", "all_protected"))

        # Rate card rows stay gone on reload and return on 1-click snapshot restore
        rates_now = self.client.get("/api/admin/subcontractor-rates", headers=self.admin_headers).json()
        self.assertEqual([x for x in rates_now if int(x["facility_id"]) == fac_b], [])
        rs = self.client.post(
            f"/api/workbook/snapshots/{snapshots['subcontractor_rate_card']}/restore",
            headers={**self.admin_headers, "Idempotency-Key": "idem-t18-restore-rate"},
        )
        self.assertEqual(rs.status_code, 200, rs.text)
        rates_back = self.client.get("/api/admin/subcontractor-rates", headers=self.admin_headers).json()
        self.assertEqual(len([x for x in rates_back if int(x["facility_id"]) == fac_b]), 1)

        # Unknown sheet key is a loud 400, never a silent zero
        bad = self.client.get("/api/workbook/clean-sheet/preview?sheet_key=nonsense_sheet", headers=self.admin_headers)
        self.assertEqual(bad.status_code, 400, bad.text)

    def test_19_soft_deleted_facilities_excluded_by_default_and_included_only_with_flag(self):
        c_id = self.client.post(
            "/api/clients", headers=self.admin_headers, json={"client_code": "CLI-T19", "client_name": "T19 Org"}
        ).json()["client_id"]
        _, cli_tok = self._create_and_login_user(
            role="client_portal", email="cli_t19@org.ye", full_name="Client T19", client_id=c_id
        )

        bl_keep = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": c_id,
                "facility_name": "T19 Active Hospital",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 8,
            },
        ).json()
        bl_del = self.client.post(
            "/api/workbooks/v9/budget-lines",
            headers=self.admin_headers,
            json={
                "client_id": c_id,
                "facility_name": "T19 Deleted Ghost HF",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 80000,
                "duration_months": 3,
                "km_asphalt": 6,
            },
        ).json()
        fid_keep = int(bl_keep["facility_id"])
        fid_del = int(bl_del["facility_id"])

        # Soft-delete fid_del via batch-save
        r_del = self.client.post(
            "/api/workbook/batch-save",
            headers={**self.admin_headers, "Idempotency-Key": "idem-t19-del-fac"},
            json={"soft_deletes": [{"entity_type": "facility", "entity_id": str(fid_del)}]},
        )
        self.assertEqual(r_del.status_code, 200, r_del.text)

        # 1. Default GET /api/admin/facilities MUST exclude soft-deleted facility!
        r_adm_def = self.client.get("/api/admin/facilities", headers=self.admin_headers)
        self.assertEqual(r_adm_def.status_code, 200, r_adm_def.text)
        adm_def_ids = [int(f["id"]) for f in r_adm_def.json()]
        self.assertIn(fid_keep, adm_def_ids)
        self.assertNotIn(fid_del, adm_def_ids)

        # 2. Default GET /api/client/facilities MUST exclude soft-deleted facility!
        r_cli_def = self.client.get("/api/client/facilities", headers=self._auth_headers(cli_tok))
        self.assertEqual(r_cli_def.status_code, 200, r_cli_def.text)
        cli_def_ids = [int(f["id"]) for f in r_cli_def.json()]
        self.assertIn(fid_keep, cli_def_ids)
        self.assertNotIn(fid_del, cli_def_ids)

        # 3. Default Daily Delivery Matrix / Cross-sheet facility rollup MUST exclude soft-deleted facility!
        r_recon = self.client.get("/api/workbooks/reconciliation/cross-sheet", headers=self.admin_headers)
        self.assertEqual(r_recon.status_code, 200, r_recon.text)
        recon_fac_ids = [int(f["facility_id"]) for f in r_recon.json().get("facilities", []) if f.get("facility_id") is not None]
        self.assertNotIn(fid_del, recon_fac_ids)

        # 4. GET /api/admin/facilities?include_deleted=true MUST include the soft-deleted facility with deleted_at set!
        r_adm_inc = self.client.get("/api/admin/facilities?include_deleted=true", headers=self.admin_headers)
        self.assertEqual(r_adm_inc.status_code, 200, r_adm_inc.text)
        inc_rows = {int(f["id"]): f for f in r_adm_inc.json()}
        self.assertIn(fid_del, inc_rows)
        self.assertIsNotNone(inc_rows[fid_del].get("deleted_at"))
        self.assertFalse(bool(inc_rows[fid_del].get("is_active")))


if __name__ == "__main__":
    unittest.main()
