"""
Phase 5 (Restoration) Backend Tests:
- Side-by-side opt-in adapters: client_budget_v9_2, subcontractor_template_v1_2, beneficiary_portal
- Exact sheet sets, strict role-based XML header redaction, and RBAC 403 denials
- Beneficiary Receipt Log round-trip import with quarantine of invalid & cross-site rows
- access_audit_logs verification with profile & quarantine metadata
"""

from __future__ import annotations

import json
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


class TestPhase5WorkbookAdapters(unittest.TestCase):
    def setUp(self):
        raw_sql = TENANT_SQL_PATH.read_text(encoding="utf-8")
        self.conn = sqlite3.connect(":memory:")
        self.conn.execute("PRAGMA foreign_keys = ON;")
        self.conn.executescript(_pg_to_sqlite_ddl(raw_sql))
        self.db = DBAdapter(self.conn)
        self.tenant = {
            "tenant_id": "tenant-p5",
            "slug": "ops-ye",
            "primary_color": "#1B54B2",
        }

        self.db.execute("INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('c-1', 'tenant-p5', 'CL-A', 'Agency Alpha')")
        self.db.execute("INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name) VALUES ('ctr-1', 'tenant-p5', 'c-1', 'CTR-A', 'Contract A')")
        self.db.execute("INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('sub-1', 'tenant-p5', 'V-1', 'Fleet One')")
        self.db.execute("INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, destination, district, monthly_liters, duration_months) VALUES (101, 'c-1', 'ctr-1', 'Clinic North', 'HUB-N', 'Dest-N', 'North', 100000, 12)")
        self.db.execute("INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, destination, district, monthly_liters, duration_months) VALUES (202, 'c-1', 'ctr-1', 'Clinic South', 'HUB-S', 'Dest-S', 'South', 90000, 12)")
        self.db.execute("INSERT INTO subcontractor_rates (subcontractor_id, facility_id, cost_rate_usd, rate_type) VALUES ('sub-1', 101, 2.25, 'per_m3')")
        self.db.execute("INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate, owner_name, cost_per_m3_usd, approval_status) VALUES ('src-1', 'tenant-p5', 'v-prime', 'WS-1', 'Well One', 'North Gov', 'Owner A', 0.8, 'approved')")
        self.db.execute("INSERT INTO fleet_tankers (id, subcontractor_id, plate_no, capacity_m3, quarterly_f01_status, active) VALUES ('tnk-1', 'sub-1', 'ADN-100', 15, 'pass', 1)")
        self.db.execute("INSERT INTO daily_deliveries (facility_id, client_id, contract_id, subcontractor_id, delivery_date, qty_liters, waybill_no, truck_plate, driver_name, frc_chlorine_ppm, pod_signed, status) VALUES (101, 'c-1', 'ctr-1', 'sub-1', '2026-04-01', 15000, 'WB-101', 'ADN-100', 'Driver One', 0.35, 1, 'Verified')")
        self.db.execute("INSERT INTO dispatch_trips (id, waybill_no, client_waybill_ref, sub_job_ref, source_id, subcontractor_id, tanker_id, beneficiary_id, client_id, contract_id, driver_name, volume_loaded_l, beneficiary_status) VALUES ('trp-1', 'WB-26-1', 'CWB-26-1', 'JOB-26-1', 'src-1', 'sub-1', 'tnk-1', 101, 'c-1', 'ctr-1', 'Driver One', 15000, 'pending')")
        self.db.execute("INSERT INTO dispatch_trips (id, waybill_no, client_waybill_ref, sub_job_ref, source_id, subcontractor_id, tanker_id, beneficiary_id, client_id, contract_id, driver_name, volume_loaded_l, beneficiary_status) VALUES ('trp-2', 'WB-26-2', 'CWB-26-2', 'JOB-26-2', 'src-1', 'sub-1', 'tnk-1', 202, 'c-1', 'ctr-1', 'Driver Two', 12000, 'pending')")
        self.db.commit()

    def tearDown(self):
        self.conn.close()

    def test_v9_2_and_v1_2_sheet_sets_and_redaction(self):
        _, cl_bytes = xls.export_adapter_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-cl", "role": "client_portal", "client_id": "c-1"},
            profile="client_budget_v9_2",
            year=2026,
        )
        cl_sheets = xls.parse_xlsx_sheets(cl_bytes, filename="v9_2.xlsx")
        self.assertEqual(
            list(cl_sheets.keys()),
            [
                "Executive Dashboard",
                "Budget Breakdown",
                "Daily Delivery Log",
                "Year Calendar",
                "Periodic Reports",
                "Reference LTA Rates",
            ],
        )
        cl_headers = {str(h).lower() for rows in cl_sheets.values() if rows for h in rows[0]}
        for bad in ("subcontractor_id", "truck_plate", "driver_name", "subcontractor_cost_rate_usd", "gross_margin_usd"):
            self.assertNotIn(bad, cl_headers)

        _, sub_bytes = xls.export_adapter_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-sub", "role": "subcontractor_portal", "subcontractor_id": "sub-1"},
            profile="subcontractor_template_v1_2",
            year=2026,
        )
        sub_sheets = xls.parse_xlsx_sheets(sub_bytes, filename="v1_2.xlsx")
        self.assertEqual(
            list(sub_sheets.keys()),
            [
                "Executive Dashboard",
                "Subcontractor Rate Card",
                "Daily Delivery Log",
                "Periodic Reports",
                "Waybill & Trip Log",
                "Year Calendar",
            ],
        )
        sub_headers = {str(h).lower() for rows in sub_sheets.values() if rows for h in rows[0]}
        for bad in ("client_id", "contract_id", "client_waybill_ref", "client_unit_rate_usd", "gross_margin_usd"):
            self.assertNotIn(bad, sub_headers)

        # Denied cross-role adapter access logs outcome='denied'
        with self.assertRaises(ServiceError) as ctx:
            xls.export_adapter_workbook(
                self.db,
                self.tenant,
                actor={"sub": "u-sub", "role": "subcontractor_portal", "subcontractor_id": "sub-1"},
                profile="client_budget_v9_2",
            )
        self.assertEqual(ctx.exception.status_code, 403)
        denied = self.db.fetch_all("SELECT resource_id, metadata_json FROM access_audit_logs WHERE outcome = 'denied'")
        self.assertEqual(len(denied), 1)
        self.assertEqual(json.loads(denied[0]["metadata_json"])["profile"], "client_budget_v9_2")

    def test_beneficiary_portal_export_and_quarantined_import_round_trip(self):
        _, ben_bytes = xls.export_adapter_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-ben", "role": "beneficiary_portal", "beneficiary_id": 101},
            profile="beneficiary_portal",
        )
        ben_sheets = xls.parse_xlsx_sheets(ben_bytes, filename="beneficiary.xlsx")
        self.assertEqual(list(ben_sheets.keys()), ["Beneficiary Receipt Log"])
        ben_headers = [str(h).lower() for h in ben_sheets["Beneficiary Receipt Log"][0]]
        for bad in ("subcontractor_id", "plate_no", "truck_plate", "driver_phone", "source_id", "owner_name", "cost_rate_usd", "gross_margin_usd"):
            self.assertNotIn(bad, ben_headers)

        # Upload 1 valid + 1 cross-site (CWB-26-2 belongs to 202) + 1 invalid status + 1 unknown waybill
        upload_sheet = xls._SheetSpec(
            title="Beneficiary Receipt Log",
            rows=[
                ["client_waybill_ref", "delivery_date", "scheduled_liters", "received_liters", "seal_match", "frc_mg_l", "turbidity_ntu", "taste_ok", "visual_ok", "smell_ok", "beneficiary_status", "notes"],
                ["CWB-26-1", "2026-04-02", 15000, 14900, "YES", 0.34, 1.2, "YES", "YES", "YES", "confirmed", "Clean delivery"],
                ["CWB-26-2", "2026-04-02", 12000, 12000, "YES", 0.35, 1.1, "YES", "YES", "YES", "confirmed", "Cross-site attempt"],
                ["CWB-26-1", "2026-04-02", 15000, 15000, "YES", 0.35, 1.1, "YES", "YES", "YES", "unknown", "Invalid status"],
                ["CWB-MISSING", "2026-04-02", 10000, 10000, "YES", 0.3, 1.0, "YES", "YES", "YES", "confirmed", "Missing waybill"],
            ],
        )
        payload = xls._serialize_sheets([upload_sheet], brand_hex="1B54B2")
        res = xls.import_adapter_workbook(
            self.db,
            self.tenant,
            actor={"sub": "u-ben", "role": "beneficiary_portal", "beneficiary_id": 101},
            profile="beneficiary_portal",
            content=payload,
            filename="receipts.xlsx",
        )
        self.assertEqual(res["accepted_count"], 1)
        self.assertEqual(res["quarantined_count"], 3)
        codes = {q["error_code"] for q in res["quarantined_rows"]}
        self.assertEqual(codes, {"UNAUTHORIZED_SCOPE", "INVALID_STATUS", "UNKNOWN_WAYBILL"})

        # Verify DB updated ONLY beneficiary fields for trp-1 and left trp-2 untouched
        t1 = self.db.fetch_one("SELECT beneficiary_status, volume_received_l, beneficiary_notes FROM dispatch_trips WHERE id = 'trp-1'")
        t2 = self.db.fetch_one("SELECT beneficiary_status FROM dispatch_trips WHERE id = 'trp-2'")
        self.assertEqual(t1["beneficiary_status"], "confirmed")
        self.assertEqual(t1["volume_received_l"], 14900)
        self.assertEqual(t1["beneficiary_notes"], "Clean delivery")
        self.assertEqual(t2["beneficiary_status"], "pending")

        # Verify access_audit_logs captured import + quarantine counts
        imp_logs = self.db.fetch_all("SELECT metadata_json FROM access_audit_logs WHERE action = 'excel.adapter_import'")
        self.assertEqual(len(imp_logs), 1)
        meta = json.loads(imp_logs[0]["metadata_json"])
        self.assertEqual(meta["profile"], "beneficiary_portal")
        self.assertEqual(meta["accepted_count"], 1)
        self.assertEqual(meta["quarantined_count"], 3)


if __name__ == "__main__":
    unittest.main()
