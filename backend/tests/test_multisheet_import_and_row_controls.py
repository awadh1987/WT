"""
Tests for Phase 6:
1. Dry-run multi-sheet workbook manifest preview & atomic multi-sheet ingestion
   for `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_3.xlsx` and
   `WAC_Subcontractor_Water_Trucking_Template-v1.xlsx`.
2. Locked `UNICEF LTA Rates (Ref)` tamper detection + 403 protection.
3. Atomic rollback on invalid negative payload mid-import.
4. Row-level audited Amend, Soft-Delete (with 409 signed-waybill guard), Restore & History.
"""

from __future__ import annotations

import io
import sqlite3
import sys
import unittest
from pathlib import Path

import openpyxl

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import excel_service as excel_svc
import workbooks_service as wb_svc
from db_adapter import DBAdapter, ServiceError


def _make_db() -> DBAdapter:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    db = DBAdapter(conn)
    db.execute(
        """
        CREATE TABLE lta_rates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rate_code TEXT,
            hub_fo TEXT NOT NULL,
            destination TEXT NOT NULL,
            lookup_key TEXT UNIQUE NOT NULL,
            water_cost_m3 REAL NOT NULL,
            asphalt_km_rate REAL NOT NULL,
            non_asphalt_km_rate REAL NOT NULL,
            pumpy_km_rate REAL NOT NULL,
            lta_ref TEXT NOT NULL DEFAULT 'LRPS-9176019',
            is_locked INTEGER NOT NULL DEFAULT 1
        )
        """
    )
    db.execute(
        """
        CREATE TABLE health_facilities (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            client_id TEXT,
            contract_id TEXT,
            facility_code TEXT,
            name TEXT NOT NULL,
            hub_fo TEXT NOT NULL,
            destination TEXT NOT NULL,
            lta_rate_id INTEGER,
            monthly_liters INTEGER NOT NULL,
            duration_months INTEGER NOT NULL,
            km_asphalt REAL NOT NULL DEFAULT 0,
            km_non_asphalt REAL NOT NULL DEFAULT 0,
            km_pumpy REAL NOT NULL DEFAULT 0,
            is_active INTEGER NOT NULL DEFAULT 1,
            version INTEGER NOT NULL DEFAULT 1,
            deleted_at TEXT,
            deleted_by TEXT,
            delete_reason TEXT
        )
        """
    )
    db.execute(
        """
        CREATE TABLE subcontractor_rates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            subcontractor_id TEXT NOT NULL,
            facility_id INTEGER NOT NULL,
            cost_rate_usd REAL NOT NULL DEFAULT 0,
            rate_type TEXT NOT NULL DEFAULT 'per_m3',
            water_cost_m3 REAL NOT NULL DEFAULT 0,
            asphalt_km_rate REAL NOT NULL DEFAULT 0,
            non_asphalt_km_rate REAL NOT NULL DEFAULT 0,
            pumpy_km_rate REAL NOT NULL DEFAULT 0
        )
        """
    )
    db.execute(
        """
        CREATE TABLE daily_deliveries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            client_id TEXT,
            contract_id TEXT,
            facility_id INTEGER NOT NULL,
            subcontractor_id TEXT,
            vendor_code TEXT,
            vendor_name TEXT,
            delivery_date TEXT NOT NULL,
            planned_m3 REAL NOT NULL DEFAULT 0,
            delivered_m3 REAL,
            qty_liters INTEGER NOT NULL,
            trip_count INTEGER NOT NULL DEFAULT 1,
            waybill_no TEXT,
            truck_plate TEXT,
            driver_name TEXT,
            frc_chlorine_ppm REAL,
            frc_mg_l REAL,
            tanker_clean INTEGER NOT NULL DEFAULT 1,
            pod_signed INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'Pending',
            entered_by TEXT,
            remarks TEXT
        )
        """
    )
    db.execute(
        """
        CREATE TABLE access_audit_logs (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            actor_user_id TEXT,
            actor_role TEXT NOT NULL,
            action TEXT NOT NULL,
            resource_type TEXT NOT NULL,
            resource_id TEXT,
            target_role TEXT,
            outcome TEXT NOT NULL,
            reason TEXT,
            metadata_json TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    db.execute(
        """
        INSERT INTO lta_rates (
            rate_code, hub_fo, destination, lookup_key,
            water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate, lta_ref
        ) VALUES
            ('ADN-01', 'Aden FO', 'Aden', 'Aden FO | Aden', 1.0, 0.70, 0.75, 0.85, 'LRPS-9176019'),
            ('ADN-02', 'Aden FO', 'Abyan', 'Aden FO | Abyan', 1.0, 0.85, 0.95, 1.20, 'LRPS-9176019')
        """
    )
    db.commit()
    wb_svc.ensure_workbooks_schema(db)
    return db


class TestMultiSheetImportAndRowControls(unittest.TestCase):
    def setUp(self) -> None:
        self.db = _make_db()
        self.tenant = {"id": "t-wac", "slug": "wac", "primary_color": "#1B54B2"}
        self.admin = {"role": "vendor_admin", "email": "admin@wac.wts-ye.online", "sub": "u-admin"}
        self.client = {"role": "client_portal", "email": "who@who.int", "sub": "u-client", "client_id": "cli-who"}

    def test_multisheet_v9_3_routing_lta_lock_and_snapshot(self) -> None:
        wb = openpyxl.Workbook()
        wb.remove(wb.active)
        ws_exec = wb.create_sheet("Executive Dashboard")
        ws_exec.append(["metric", "value"])
        ws_exec.append(["delivered_liters", 99999])  # Deliberate variance vs actual 35,000 L

        ws_b = wb.create_sheet("Budget Breakdown")
        ws_b.append(["facility_name", "hub_destination", "monthly_liters", "duration_months", "km_asphalt", "km_non_asphalt", "km_pumpy"])
        ws_b.append(["Al-Sadaqa Hospital", "Aden FO | Aden", 100000, 3, 12, 0, 0])

        ws_d = wb.create_sheet("Daily Delivery Log")
        ws_d.append(["facility_id", "facility_name", "2026-05-01", "2026-05-02"])
        ws_d.append(["", "Al-Sadaqa Hospital", 20000, 15000])

        ws_cal = wb.create_sheet("Year Calendar")
        ws_cal.append(["YEAR:", 2026])
        ws_cal.append(["2026-05-01", "May", "W18", "Fri", "YES"])

        ws_pr = wb.create_sheet("Periodic Reports")
        ws_pr.append(["Month", "Active Days", "Delivered Liters"])
        ws_pr.append(["ANNUAL TOTAL", 2, 50000])  # Deliberate mismatch vs 35,000 L to test reconciliation warning

        ws_lta = wb.create_sheet("UNICEF LTA Rates (Ref)")
        ws_lta.append(["hub_fo", "destination", "water_cost_m3", "asphalt_km_rate", "non_asphalt_km_rate", "pumpy_km_rate"])
        ws_lta.append(["Aden FO", "Aden", 9.99, 0.70, 0.75, 0.85])  # Tampered water rate!

        buf = io.BytesIO()
        wb.save(buf)
        raw_bytes = buf.getvalue()

        # 1) Dry-run preview detects tampered LTA + Periodic Reports & Executive Dashboard discrepancies without writing DB
        prev = excel_svc.preview_multisheet_workbook(
            self.db, self.tenant, actor=self.admin, content=raw_bytes, filename="WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_3.xlsx"
        )
        self.assertEqual(prev["sheet_count"], 6)
        self.assertEqual(len(prev["lta_tamper_warnings"]), 1)
        self.assertEqual(len(prev["derived_warnings"]), 2)
        self.assertEqual(self.db.fetch_one("SELECT COUNT(*) AS c FROM budget_lines")["c"], 0)

        # 2) Forcing LTA mutation raises 403
        with self.assertRaises(ServiceError) as ctx_lta:
            excel_svc.import_multisheet_workbook(
                self.db, self.tenant, actor=self.admin, content=raw_bytes, filename="v9_3.xlsx", allow_lta_mutation=True
            )
        self.assertEqual(ctx_lta.exception.status_code, 403)

        # 3) Atomic commit routes Budget Breakdown -> budget_lines/health_facilities, Daily Delivery Log -> daily_deliveries, and logs snapshot
        res = excel_svc.import_multisheet_workbook(
            self.db, self.tenant, actor=self.admin, content=raw_bytes, filename="WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_3.xlsx"
        )
        self.assertTrue(res["atomic"])
        # Locked LTA rate in DB remained $1.00 (never mutated to $9.99!)
        lta_db = self.db.fetch_one("SELECT water_cost_m3 FROM lta_rates WHERE lookup_key = 'Aden FO | Aden'")
        self.assertEqual(float(lta_db["water_cost_m3"]), 1.0)
        # Budget Breakdown landed in budget_lines & health_facilities with exact v9_2 total ($2,820)
        bl = self.db.fetch_one("SELECT * FROM budget_lines WHERE facility_name = 'Al-Sadaqa Hospital'")
        self.assertIsNotNone(bl)
        self.assertEqual(float(bl["total_period_cost_usd"]), 2820.0)
        # Daily Delivery Log landed in daily_deliveries (20,000 + 15,000 = 35,000 L)
        dl_sum = self.db.fetch_one("SELECT COALESCE(SUM(qty_liters), 0) AS s FROM daily_deliveries")["s"]
        self.assertEqual(int(dl_sum), 35000)
        # Reconciliation snapshot stored with tamper + discrepancy warnings
        snap = self.db.fetch_one("SELECT * FROM workbook_reconciliation_snapshots WHERE id = :id", {"id": res["snapshot_id"]})
        self.assertIsNotNone(snap)
        self.assertEqual(int(snap["workbook_year"]), 2026)
        self.assertGreaterEqual(len(res["lta_tamper_warnings"]), 1)
        self.assertGreaterEqual(len(res["reconciliation_warnings"]), 2)
        self.assertGreaterEqual(res["totals"]["variance_flags"], 3)
        # Verify Executive Dashboard & Periodic Reports recorded variance_flags without overwriting daily_deliveries (still 35,000 L!)
        self.assertEqual(int(self.db.fetch_one("SELECT COALESCE(SUM(qty_liters), 0) AS s FROM daily_deliveries")["s"]), 35000)

    def test_multisheet_v1_2_standalone_routing_and_variance_snapshot(self) -> None:
        wb = openpyxl.Workbook()
        wb.remove(wb.active)
        ws_exec = wb.create_sheet("Executive Dashboard")
        ws_exec.append(["metric", "value"])
        ws_exec.append(["delivered_liters", 88888])  # Variance vs 20,000 L

        ws_s = wb.create_sheet("Subcontractor Rate Card")
        ws_s.append(["facility_name", "governorate_area", "assigned_monthly_liters", "duration_months", "water_cost_m3", "asphalt_km_rate", "km_asphalt"])
        ws_s.append(["Standalone v1_2 Clinic", "Aden", 100000, 3, 0.75, 0.50, 10])

        ws_w = wb.create_sheet("Waybill & Trip Log")
        ws_w.append(["delivery_date", "waybill_dn_no", "facility_name", "truck_plate", "driver_name_phone", "qty_delivered_liters", "frc_chlorine_mg_l", "tanker_clean", "receiver_sign_status"])
        ws_w.append(["2026-08-01", "DN-V12-01", "Standalone v1_2 Clinic", "ADN-1212", "Nasser Ali", 20000, 0.35, "Yes", "Pending"])

        ws_d = wb.create_sheet("Daily Delivery Log")
        ws_d.append(["YEAR:", 2026])
        ws_pr = wb.create_sheet("Periodic Reports")
        ws_pr.append(["Month", "Active Days", "Delivered Liters"])
        ws_pr.append(["ANNUAL TOTAL", 1, 20000])
        ws_cal = wb.create_sheet("Year Calendar")
        ws_cal.append(["YEAR:", 2026])

        buf = io.BytesIO()
        wb.save(buf)

        res = excel_svc.import_multisheet_workbook(
            self.db,
            self.tenant,
            actor=self.admin,
            content=buf.getvalue(),
            filename="WAC_Subcontractor_Water_Trucking_Template-v1_2.xlsx",
            subcontractor_id="sub-v12",
        )
        self.assertTrue(res["atomic"])
        sr = self.db.fetch_one("SELECT * FROM subcontractor_rate_lines WHERE facility_name = 'Standalone v1_2 Clinic'")
        self.assertIsNotNone(sr)
        self.assertEqual(float(sr["earned_usd"]), 115.0)
        self.assertEqual(float(sr["remaining_balance_usd"]), 1610.0)  # (100m3 * 3 * 5.75 = 1725) - 115 = 1610
        self.assertEqual(res["totals"]["variance_flags"], 1)  # Executive Dashboard flagged, source row untouched!
        self.assertEqual(int(self.db.fetch_one("SELECT COALESCE(SUM(qty_liters), 0) AS s FROM daily_deliveries")["s"]), 20000)

    def test_multisheet_v1_routing_and_atomic_rollback_on_invalid_payload(self) -> None:
        # First create facility via v9 Budget Breakdown + Subcontractor v1 Rate Card + Waybill & Trip Log
        wb = openpyxl.Workbook()
        wb.remove(wb.active)
        ws_b = wb.create_sheet("Budget Breakdown")
        ws_b.append(["facility_name", "hub_destination", "monthly_liters", "duration_months", "km_asphalt"])
        ws_b.append(["Zinjibar Hospital", "Aden FO | Abyan", 100000, 3, 10])

        ws_s = wb.create_sheet("Subcontractor Rate Card")
        ws_s.append(["facility_name", "governorate_area", "assigned_monthly_liters", "duration_months", "water_cost_m3", "asphalt_km_rate", "km_asphalt"])
        ws_s.append(["Zinjibar Hospital", "Abyan", 100000, 3, 0.75, 0.50, 10])

        ws_w = wb.create_sheet("Waybill & Trip Log")
        ws_w.append(["delivery_date", "waybill_dn_no", "facility_name", "truck_plate", "driver_name_phone", "qty_delivered_liters", "frc_chlorine_mg_l", "tanker_clean", "receiver_sign_status"])
        ws_w.append(["2026-06-01", "DN-260601-01", "Zinjibar Hospital", "ADN-8801", "Salem Ali", 20000, 0.40, "Yes", "Pending"])

        buf = io.BytesIO()
        wb.save(buf)

        res = excel_svc.import_multisheet_workbook(
            self.db, self.tenant, actor=self.admin, content=buf.getvalue(), filename="WAC_Subcontractor_Water_Trucking_Template-v1.xlsx", subcontractor_id="sub-01"
        )
        self.assertEqual(self.db.fetch_one("SELECT COUNT(*) AS c FROM subcontractor_contracts")["c"], 1)
        sr = self.db.fetch_one("SELECT * FROM subcontractor_rate_lines WHERE facility_name = 'Zinjibar Hospital'")
        self.assertIsNotNone(sr)
        # 20 m3 * (0.75 + 10*0.50 = $5.75) = $115.00 earned automatically from Waybill & Trip Log rollup!
        self.assertEqual(float(sr["earned_usd"]), 115.0)
        self.assertEqual(self.db.fetch_one("SELECT COUNT(*) AS c FROM waybill_trip_logs")["c"], 1)

        # Now test ATOMIC ROLLBACK: valid Budget Breakdown row + invalid negative Daily Delivery Log cell -> whole tx rolls back!
        wb_bad = openpyxl.Workbook()
        wb_bad.remove(wb_bad.active)
        ws_b2 = wb_bad.create_sheet("Budget Breakdown")
        ws_b2.append(["facility_name", "hub_destination", "monthly_liters", "duration_months", "km_asphalt"])
        ws_b2.append(["Should Rollback Clinic", "Aden FO | Aden", 50000, 2, 5])
        ws_d2 = wb_bad.create_sheet("Daily Delivery Log")
        ws_d2.append(["facility_id", "facility_name", "2026-06-05"])
        ws_d2.append(["", "Should Rollback Clinic", -5000])
        buf_bad = io.BytesIO()
        wb_bad.save(buf_bad)

        with self.assertRaises(ServiceError) as ctx_rb:
            excel_svc.import_multisheet_workbook(
                self.db, self.tenant, actor=self.admin, content=buf_bad.getvalue(), filename="bad_rollback.xlsx"
            )
        self.assertEqual(ctx_rb.exception.status_code, 400)
        # Verify atomic rollback left ZERO trace of "Should Rollback Clinic"
        self.assertIsNone(
            self.db.fetch_one("SELECT id FROM budget_lines WHERE facility_name = 'Should Rollback Clinic'")
        )

    def test_row_amend_soft_delete_restore_and_history_controls(self) -> None:
        bl = wb_svc.create_v9_budget_line(
            self.db,
            self.admin,
            {
                "facility_name": "Al Wahat Hospital",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 10,
            },
        )
        fid = int(bl["facility_id"])

        # Direct amend on lta_rate via legacy amend_workbook_entity -> 403; soft-deleting an active referenced rate -> 409
        with self.assertRaises(ServiceError) as ctx_lta_amend:
            wb_svc.amend_workbook_entity(self.db, self.admin, entity_type="lta_rate", entity_id=1, patch={"water_cost_m3": 9}, reason="Attempt override")
        self.assertEqual(ctx_lta_amend.exception.status_code, 403)
        with self.assertRaises(ServiceError) as ctx_lta_del:
            wb_svc.soft_delete_workbook_entity(self.db, self.admin, entity_type="lta_rate", entity_id=1)
        self.assertEqual(ctx_lta_del.exception.status_code, 409)

        # Client cannot amend WAC KM field -> 403
        with self.assertRaises(ServiceError) as ctx_cli_km:
            wb_svc.amend_workbook_entity(self.db, self.client, entity_type="facility", entity_id=fid, patch={"km_asphalt": 25}, reason="Client try KM")
        self.assertEqual(ctx_cli_km.exception.status_code, 403)

        # Vendor Admin amends facility -> bumps version & writes immutable amendment diff
        amended = wb_svc.amend_workbook_entity(
            self.db,
            self.admin,
            entity_type="facility",
            entity_id=fid,
            patch={"km_asphalt": 15, "monthly_liters": 120000},
            reason="Road survey distance revision",
            expected_version=1,
        )
        self.assertEqual(int(amended["entity"]["version"]), 2)
        self.assertEqual(amended["amendment"]["version_after"], 2)

        # Stale version conflict -> 409
        with self.assertRaises(ServiceError) as ctx_stale:
            wb_svc.amend_workbook_entity(
                self.db, self.admin, entity_type="facility", entity_id=fid, patch={"km_asphalt": 18}, reason="Stale write", expected_version=1
            )
        self.assertEqual(ctx_stale.exception.status_code, 409)

        # Add a signed waybill -> soft-delete of facility blocked with 409 referential integrity guard!
        wb_rec = wb_svc.create_waybill_trip_log(
            self.db,
            self.admin,
            {
                "delivery_date": "2026-07-01",
                "waybill_dn_no": "DN-SIGNED-01",
                "facility_id": fid,
                "qty_delivered_liters": 20000,
                "receiver_sign_status": "Signed",
            },
        )
        with self.assertRaises(ServiceError) as ctx_ref_fac:
            wb_svc.soft_delete_workbook_entity(self.db, self.admin, entity_type="facility", entity_id=fid, reason="Try delete with signed WB")
        self.assertEqual(ctx_ref_fac.exception.status_code, 409)
        with self.assertRaises(ServiceError) as ctx_ref_wb:
            wb_svc.soft_delete_workbook_entity(self.db, self.admin, entity_type="waybill", entity_id=int(wb_rec["id"]), reason="Try delete signed WB")
        self.assertEqual(ctx_ref_wb.exception.status_code, 409)

        # Soft-delete & restore an unreferenced subcontractor_rate_line + check history
        sr = wb_svc.upsert_v1_rate_line(
            self.db,
            self.admin,
            {
                "facility_id": fid,
                "facility_name": "Al Wahat Hospital",
                "assigned_monthly_liters": 100000,
                "duration_months": 3,
                "water_rate_usd_m3": 0.75,
            },
        )
        sid = int(sr["id"])
        deleted = wb_svc.soft_delete_workbook_entity(self.db, self.admin, entity_type="subcontractor_rate_line", entity_id=sid, reason="Paused route")
        self.assertIsNotNone(deleted["entity"]["deleted_at"])
        restored = wb_svc.restore_workbook_entity(self.db, self.admin, entity_type="subcontractor_rate_line", entity_id=sid)
        self.assertIsNone(restored["entity"]["deleted_at"])
        hist = wb_svc.get_workbook_entity_history(self.db, self.admin, entity_type="subcontractor_rate_line", entity_id=sid)
        self.assertEqual(len(hist["history"]), 2)


if __name__ == "__main__":
    unittest.main()
