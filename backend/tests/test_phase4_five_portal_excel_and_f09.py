"""
Phase 4 Backend Security & Regression Suite:
- Firewall-safe 5-portal dataset Excel export (monthly_plans, water_quality_tests, settlement_ledger)
- Role-based redaction inside actual serialized .xlsx header XML
- RBAC denials & audit logging in access_audit_logs
- Quarantined import validation (invalid month, unknown/cross-client facility, out-of-spec lab, cross-source IDOR)
"""

from __future__ import annotations

import sqlite3
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import excel_service as xls
from db_adapter import DBAdapter, ServiceError
from test_phase1_provisioning import TENANT_SQL_PATH, _pg_to_sqlite_ddl


class TestPhase4FivePortalExcelSecurity(unittest.TestCase):
    def setUp(self):
        raw_sql = TENANT_SQL_PATH.read_text(encoding="utf-8")
        self.conn = sqlite3.connect(":memory:")
        self.conn.execute("PRAGMA foreign_keys = ON;")
        self.conn.executescript(_pg_to_sqlite_ddl(raw_sql))
        self.db = DBAdapter(self.conn)
        self.tenant = {
            "tenant_id": "tenant-p4",
            "slug": "prime-ops",
            "primary_color": "#1B54B2",
        }

        # Seed 2 clients, 2 contracts, 2 subcontractors, 2 facilities, 2 sources, plans, tests, ledger
        self.db.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('c-1', 'tenant-p4', 'CL-1', 'Agency One')"
        )
        self.db.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('c-2', 'tenant-p4', 'CL-2', 'Agency Two')"
        )
        self.db.execute(
            "INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name) VALUES ('ctr-1', 'tenant-p4', 'c-1', 'CTR-01', 'North Contract')"
        )
        self.db.execute(
            "INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name) VALUES ('ctr-2', 'tenant-p4', 'c-2', 'CTR-02', 'South Contract')"
        )
        self.db.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('sub-1', 'tenant-p4', 'V-1', 'Fleet One')"
        )
        self.db.execute(
            "INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, destination, district, monthly_liters, duration_months) VALUES (101, 'c-1', 'ctr-1', 'Clinic Alpha', 'HUB-N', 'Dest-A', 'North', 100000, 12)"
        )
        self.db.execute(
            "INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, destination, district, monthly_liters, duration_months) VALUES (202, 'c-2', 'ctr-2', 'Clinic Beta', 'HUB-S', 'Dest-B', 'South', 80000, 12)"
        )
        self.db.execute(
            "INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate, owner_name, cost_per_m3_usd, approval_status) VALUES ('src-1', 'tenant-p4', 'v-prime', 'WS-01', 'Well One', 'North Gov', 'Owner A', 0.8, 'approved')"
        )
        self.db.execute(
            "INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate, owner_name, cost_per_m3_usd, approval_status) VALUES ('src-2', 'tenant-p4', 'v-prime', 'WS-02', 'Well Two', 'South Gov', 'Owner B', 0.9, 'approved')"
        )
        self.db.execute(
            "INSERT INTO monthly_plans (id, client_id, contract_id, beneficiary_id, month_yyyy_mm, target_liters, approved_source_id, assigned_subcontractor_id, status) VALUES ('pln-1', 'c-1', 'ctr-1', 101, '2026-11', 100000, 'src-1', 'sub-1', 'approved')"
        )
        self.db.execute(
            "INSERT INTO water_quality_tests (id, source_id, client_id, contract_id, test_type, ph, turbidity_ntu, frc_mg_l, tds, fecal_coliform_cfu, lab_name, certificate_ref, client_approval_status) VALUES ('wqt-1', 'src-1', 'c-1', 'ctr-1', 'periodic', 7.2, 1.0, 0.35, 350, 0, 'National Lab', 'LAB-001', 'approved')"
        )
        self.db.execute(
            "INSERT INTO settlement_ledger (id, tenant_id, client_id, subcontractor_id, client_amount_usd, subcontractor_amount_usd, gross_margin_usd, client_invoice_green_light, subcontractor_payout_status, reference_no) VALUES ('stl-1', 'tenant-p4', 'c-1', 'sub-1', 1200.0, 800.0, 400.0, 'green_lit', 'verified', 'STL-2026-001')"
        )
        self.db.commit()

    def tearDown(self):
        self.conn.close()

    def _headers_from_xlsx(self, payload: bytes) -> list[str]:
        sheets = xls.parse_xlsx_sheets(payload, filename="export.xlsx")
        first = next(iter(sheets.values()))
        return [str(v) for v in first[0]]

    def test_export_column_redaction_and_audit_logs(self):
        # Client settlement export strips subcontractor and margin columns
        _, cl_bytes = xls.export_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-cl", "role": "client_portal", "client_id": "c-1"},
            dataset="settlement_ledger",
        )
        cl_headers = self._headers_from_xlsx(cl_bytes)
        self.assertIn("client_amount_usd", cl_headers)
        self.assertNotIn("subcontractor_id", cl_headers)
        self.assertNotIn("subcontractor_amount_usd", cl_headers)
        self.assertNotIn("gross_margin_usd", cl_headers)

        # Subcontractor settlement export strips client and margin columns
        _, sub_bytes = xls.export_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-sub", "role": "subcontractor_portal", "subcontractor_id": "sub-1"},
            dataset="settlement_ledger",
        )
        sub_headers = self._headers_from_xlsx(sub_bytes)
        self.assertIn("subcontractor_amount_usd", sub_headers)
        self.assertNotIn("client_id", sub_headers)
        self.assertNotIn("client_amount_usd", sub_headers)
        self.assertNotIn("gross_margin_usd", sub_headers)

        # Water source export strips client_id and contract_id
        _, src_bytes = xls.export_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-src", "role": "water_source_portal", "source_id": "src-1"},
            dataset="water_quality_tests",
        )
        src_headers = self._headers_from_xlsx(src_bytes)
        self.assertNotIn("client_id", src_headers)
        self.assertNotIn("contract_id", src_headers)

        # Beneficiary export strips client_id, contract_id, assigned_subcontractor_id
        _, ben_bytes = xls.export_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-ben", "role": "beneficiary_portal", "beneficiary_id": 101},
            dataset="monthly_plans",
        )
        ben_headers = self._headers_from_xlsx(ben_bytes)
        self.assertNotIn("client_id", ben_headers)
        self.assertNotIn("contract_id", ben_headers)
        self.assertNotIn("assigned_subcontractor_id", ben_headers)

        # Vendor admin monthly_plans export maps id -> plan_id cleanly
        _, adm_bytes = xls.export_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-adm", "role": "vendor_admin"},
            dataset="monthly_plans",
        )
        adm_sheets = xls.parse_xlsx_sheets(adm_bytes, filename="admin.xlsx")
        adm_rows = next(iter(adm_sheets.values()))
        self.assertEqual(adm_rows[0][0], "plan_id")
        self.assertEqual(adm_rows[1][0], "pln-1")

        # Confirm access_audit_logs captured every export
        logs = self.db.fetch_all("SELECT outcome FROM access_audit_logs WHERE action = 'excel.export'")
        self.assertEqual(len(logs), 5)
        self.assertTrue(all(row["outcome"] == "allowed" for row in logs))

    def test_unauthorized_export_raises_403_and_logs_denied(self):
        with self.assertRaises(ServiceError) as ctx:
            xls.export_five_portal_dataset_workbook(
                self.db,
                self.tenant,
                actor={"sub": "u-sub", "role": "subcontractor_portal", "subcontractor_id": "sub-1"},
                dataset="monthly_plans",
            )
        self.assertEqual(ctx.exception.status_code, 403)
        denied = self.db.fetch_all(
            "SELECT actor_role, outcome FROM access_audit_logs WHERE outcome = 'denied'"
        )
        self.assertEqual(len(denied), 1)
        self.assertEqual(denied[0]["actor_role"], "subcontractor_portal")

    def test_import_quarantines_invalid_and_cross_scope_rows(self):
        # Build monthly_plans upload: 1 valid, 1 invalid month, 1 unknown facility, 1 cross-client facility
        plan_sheet = xls._SheetSpec(
            title="Monthly Plans",
            rows=[
                ["month_yyyy_mm", "beneficiary_id", "target_liters", "status"],
                ["2026-12", 101, 90000, "approved"],
                ["12-2026", 101, 90000, "approved"],
                ["2026-12", 999, 90000, "approved"],
                ["2026-12", 202, 50000, "approved"],
            ],
        )
        payload = xls._serialize_sheets([plan_sheet], brand_hex="1B54B2")
        res = xls.import_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-cl", "role": "client_portal", "client_id": "c-1"},
            dataset="monthly_plans",
            content=payload,
            filename="plans.xlsx",
        )
        self.assertEqual(res["accepted_count"], 1)
        self.assertEqual(res["quarantined_count"], 3)
        codes = {q["error_code"] for q in res["quarantined_rows"]}
        self.assertEqual(codes, {"INVALID_MONTH", "UNKNOWN_FACILITY", "UNAUTHORIZED_SCOPE"})

        # Build water_quality_tests upload (redacted: NO client_id column!) as water_source_portal
        lab_sheet = xls._SheetSpec(
            title="Water Quality Tests",
            rows=[
                ["source_id", "ph", "turbidity_ntu", "frc_mg_l", "fecal_coliform_cfu", "lab_name", "certificate_ref"],
                ["src-1", 7.3, 1.2, 0.35, 0, "Regional Lab", "CERT-2026-OK"],
                ["src-1", 7.3, 1.2, 1.5, 0, "Regional Lab", "CERT-2026-HIGH-FRC"],
                ["src-2", 7.3, 1.2, 0.35, 0, "Regional Lab", "CERT-2026-IDOR"],
            ],
        )
        lab_payload = xls._serialize_sheets([lab_sheet], brand_hex="1B54B2")
        lab_res = xls.import_five_portal_dataset_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-src", "role": "water_source_portal", "source_id": "src-1"},
            dataset="water_quality_tests",
            content=lab_payload,
            filename="labs.xlsx",
        )
        self.assertEqual(lab_res["accepted_count"], 1)
        self.assertEqual(lab_res["quarantined_count"], 2)
        lab_codes = {q["error_code"] for q in lab_res["quarantined_rows"]}
        self.assertEqual(lab_codes, {"LAB_OUT_OF_SPEC", "UNAUTHORIZED_SCOPE"})

        # Confirm audit trail recorded both allowed imports
        imp_logs = self.db.fetch_all(
            "SELECT resource_id, outcome FROM access_audit_logs WHERE action = 'excel.import'"
        )
        self.assertEqual(len(imp_logs), 2)
        self.assertTrue(all(row["outcome"] == "allowed" for row in imp_logs))


if __name__ == "__main__":
    unittest.main()
