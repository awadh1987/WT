"""
Tests for Native Workbook Modules:
- WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx (`budget_lines` + locked LTA)
- WAC_Subcontractor_Water_Trucking_Template-v1.xlsx (`subcontractor_contracts`,
  `subcontractor_rate_lines`, `waybill_trip_logs`, 365-day sync, periodic rollups)
- Party-scoped field-level 403 enforcement & Beneficiary single-verification lock.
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


def _make_sqlite_tenant_db() -> DBAdapter:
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
            is_active INTEGER NOT NULL DEFAULT 1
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
            ('SOC-01', 'Socotra', 'Mahfarhen', 'Socotra | Mahfarhen', 0.5, 0.70, 0.85, 1.00, 'LRPS-9176019')
        """
    )
    db.commit()
    wb_svc.ensure_workbooks_schema(db)
    return db


class TestNativeWorkbooksV9AndV1(unittest.TestCase):
    def setUp(self) -> None:
        self.db = _make_sqlite_tenant_db()
        self.admin = {"role": "vendor_admin", "email": "admin@wac.wts-ye.online"}
        self.client = {"role": "client_portal", "email": "who@who.int", "client_id": "cli-who"}
        self.sub = {
            "role": "subcontractor_portal",
            "email": "fleet@sub1.ye",
            "subcontractor_id": "sub-001",
        }
        self.water_source = {"role": "water_source_portal", "email": "well@src1.ye"}

    def test_v9_2_exact_formula_parity(self) -> None:
        # Verified sample from WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx:
        # Aden FO | Aden: 100,000 L/mo, 3 months, 12 km asphalt -> $9.40/m3, $0.0094/L, $940/mo, $2,820 total
        calc = wb_svc.compute_v9_budget_line(
            monthly_liters=100000,
            duration_months=3,
            km_asphalt=12,
            km_non_asphalt=0,
            km_pumpy=0,
            lta_water_rate=1.0,
            lta_asphalt_km_rate=0.70,
            lta_non_asphalt_km_rate=0.75,
            lta_pumpy_km_rate=0.85,
        )
        self.assertEqual(calc["monthly_m3"], 100.0)
        self.assertEqual(calc["total_liters"], 300000)
        self.assertEqual(calc["total_m3"], 300.0)
        self.assertEqual(calc["lta_water_rate"], 1.0)
        self.assertEqual(calc["road_rate_usd_m3"], 8.4)
        self.assertEqual(calc["total_unit_rate_usd_m3"], 9.4)
        self.assertEqual(calc["unit_rate_usd_liter"], 0.0094)
        self.assertEqual(calc["monthly_cost_usd"], 940.0)
        self.assertEqual(calc["total_period_cost_usd"], 2820.0)

    def test_v1_exact_formula_parity(self) -> None:
        calc = wb_svc.compute_v1_rate_line(
            assigned_monthly_liters=100000,
            duration_months=3,
            water_rate_usd_m3=0.75,
            asphalt_rate_usd_km=0.50,
            non_asphalt_rate_usd_km=0.60,
            pumpy_rate_usd_km=0.75,
            km_asphalt=10,
            km_non_asphalt=2,
            km_pumpy=0,
            delivered_liters=60000,
        )
        # 0.75 + 10*0.50 + 2*0.60 = 6.95/m3 -> $695/mo -> $2,085 contracted; 60 m3 earned = $417.00; rem = $1,668.00
        self.assertEqual(calc["total_rate_usd_m3"], 6.95)
        self.assertEqual(calc["unit_rate_usd_liter"], 0.00695)
        self.assertEqual(calc["monthly_payable_usd"], 695.0)
        self.assertEqual(calc["contracted_payable_usd"], 2085.0)
        self.assertEqual(calc["earned_usd"], 417.0)
        self.assertEqual(calc["remaining_balance_usd"], 1668.0)

    def test_party_field_403_enforcement_v9_and_v1(self) -> None:
        # 1) Client (WHO) CAN create a WHO budget line with WHO inputs
        created = wb_svc.create_v9_budget_line(
            self.db,
            self.client,
            {
                "facility_name": "Al-Sadaqa Hospital",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 100000,
                "duration_months": 3,
            },
        )
        self.assertEqual(created["facility_name"], "Al-Sadaqa Hospital")
        self.assertEqual(created["total_unit_rate_usd_m3"], 1.0)  # 0 km initially

        # 2) Client gets 403 when attempting to mutate WAC KM fields
        with self.assertRaises(ServiceError) as ctx_km:
            wb_svc.update_v9_budget_line(
                self.db, self.client, int(created["id"]), {"km_asphalt": 12}
            )
        self.assertEqual(ctx_km.exception.status_code, 403)

        # 3) Vendor Admin CAN enter road KM distances and formulas recompute automatically
        updated = wb_svc.update_v9_budget_line(
            self.db, self.admin, int(created["id"]), {"km_asphalt": 12}
        )
        self.assertEqual(updated["road_rate_usd_m3"], 8.4)
        self.assertEqual(updated["total_unit_rate_usd_m3"], 9.4)
        self.assertEqual(updated["total_period_cost_usd"], 2820.0)

        # 4) Vendor Admin gets 403 when attempting to manually override locked LTA rate or computed total
        with self.assertRaises(ServiceError) as ctx_lta:
            wb_svc.update_v9_budget_line(
                self.db, self.admin, int(created["id"]), {"lta_water_rate": 5.0}
            )
        self.assertEqual(ctx_lta.exception.status_code, 403)

        # 5) Subcontractor gets 403 on WHO v9 budget ledger and locked LTA rates
        with self.assertRaises(ServiceError) as ctx_sub_v9:
            wb_svc.list_v9_budget_lines(self.db, self.sub)
        self.assertEqual(ctx_sub_v9.exception.status_code, 403)
        with self.assertRaises(ServiceError) as ctx_sub_lta:
            wb_svc.list_locked_lta_rates(self.db, self.sub)
        self.assertEqual(ctx_sub_lta.exception.status_code, 403)

        # 6) Client gets 403 on Subcontractor v1 rate lines
        with self.assertRaises(ServiceError) as ctx_cli_v1:
            wb_svc.list_v1_rate_lines(self.db, self.client)
        self.assertEqual(ctx_cli_v1.exception.status_code, 403)

        # 7) Subcontractor gets 403 attempting to edit/create v1 rate lines (read-only)
        with self.assertRaises(ServiceError) as ctx_sub_write:
            wb_svc.upsert_v1_rate_line(
                self.db,
                self.sub,
                {
                    "subcontractor_id": "sub-001",
                    "facility_id": created["facility_id"],
                    "assigned_monthly_liters": 100000,
                    "duration_months": 3,
                    "water_rate_usd_m3": 99.0,
                },
            )
        self.assertEqual(ctx_sub_write.exception.status_code, 403)

    def test_waybill_to_matrix_rollup_sign_lock_and_6sheet_excel(self) -> None:
        # Setup WHO v9 line (creates facility_id=1) + WAC v1 subcontractor rate line
        v9_line = wb_svc.create_v9_budget_line(
            self.db,
            self.admin,
            {
                "client_id": "cli-who",
                "facility_name": "Al-Gumhuriya Hospital",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 12,
            },
        )
        fid = int(v9_line["facility_id"])
        wb_svc.upsert_v1_rate_line(
            self.db,
            self.admin,
            {
                "subcontractor_id": "sub-001",
                "facility_id": fid,
                "facility_name": "Al-Gumhuriya Hospital",
                "governorate_area": "Aden",
                "assigned_monthly_liters": 100000,
                "duration_months": 3,
                "water_rate_usd_m3": 0.75,
                "asphalt_rate_usd_km": 0.50,
                "km_asphalt": 10,
            },
        )

        # Subcontractor cannot self-sign waybill -> 403
        with self.assertRaises(ServiceError) as ctx_self_sign:
            wb_svc.create_waybill_trip_log(
                self.db,
                self.sub,
                {
                    "delivery_date": "2026-03-10",
                    "waybill_dn_no": "DN-BAD-01",
                    "facility_id": fid,
                    "qty_delivered_liters": 20000,
                    "receiver_sign_status": "Signed",
                },
            )
        self.assertEqual(ctx_self_sign.exception.status_code, 403)

        # Subcontractor logs 2 waybills on 2026-03-10 (20,000 L + 15,000 L = 35,000 L)
        wb1 = wb_svc.create_waybill_trip_log(
            self.db,
            self.sub,
            {
                "delivery_date": "2026-03-10",
                "waybill_dn_no": "DN-260310-01",
                "facility_id": fid,
                "truck_plate": "ADN-4421",
                "driver_name_phone": "Saleh Naji +967770000001",
                "qty_delivered_liters": 20000,
                "frc_chlorine_mg_l": 0.40,
                "tanker_clean": True,
            },
        )
        wb2 = wb_svc.create_waybill_trip_log(
            self.db,
            self.sub,
            {
                "delivery_date": "2026-03-10",
                "waybill_dn_no": "DN-260310-02",
                "facility_id": fid,
                "truck_plate": "ADN-4422",
                "driver_name_phone": "Ali Hassan +967770000002",
                "qty_delivered_liters": 15000,
                "frc_chlorine_mg_l": 0.35,
                "tanker_clean": True,
            },
        )

        # Check automatic 365-day daily_deliveries sync
        dd = self.db.fetch_one(
            "SELECT * FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-03-10'",
            {"fid": fid},
        )
        self.assertIsNotNone(dd)
        self.assertEqual(int(dd["qty_liters"]), 35000)
        self.assertEqual(int(dd["trip_count"]), 2)

        # Beneficiary signs wb1 -> single-verification lock blocks duplicate signing with 409!
        beneficiary = {"role": "beneficiary_portal", "email": "clinic@who.int", "beneficiary_id": fid}
        signed = wb_svc.sign_waybill_receipt(self.db, beneficiary, int(wb1["id"]), decision="Signed")
        self.assertEqual(signed["receiver_sign_status"], "Signed")
        with self.assertRaises(ServiceError) as ctx_dup:
            wb_svc.sign_waybill_receipt(self.db, beneficiary, int(wb1["id"]), decision="Signed")
        self.assertEqual(ctx_dup.exception.status_code, 409)

        # Water source confirms fill & FRC
        confirmed = wb_svc.confirm_waybill_source_fill(
            self.db, self.water_source, int(wb2["id"]), source_confirmed_liters=15000, source_frc_mg_l=0.42
        )
        self.assertEqual(int(confirmed["source_confirmed_liters"]), 15000)

        # Check Subcontractor v1 earned_usd & remaining_balance_usd rollup (35 m3 * $5.75/m3 = $201.25)
        v1_list = wb_svc.list_v1_rate_lines(self.db, self.sub)
        self.assertTrue(v1_list["read_only"])
        self.assertEqual(len(v1_list["items"]), 1)
        self.assertEqual(v1_list["items"][0]["delivered_liters"], 35000)
        self.assertEqual(v1_list["items"][0]["earned_usd"], 201.25)

        # Check Periodic Reports rollup (March 2026 = 35,000 L = 35 m3, value = 35 * 9.40 = $329.00)
        v9_rep = wb_svc.build_periodic_report_rollup(self.db, self.client, workbook="v9", year=2026)
        mar = v9_rep["months"][2]
        self.assertEqual(mar["period_yyyy_mm"], "2026-03")
        self.assertEqual(mar["delivered_liters"], 35000)
        self.assertEqual(mar["est_value_usd"], 329.0)
        self.assertEqual(v9_rep["annual_total"]["delivered_liters"], 35000)

        # Check 6-sheet Excel round-trip parity for BOTH workbooks
        tenant = {"id": "t-wac", "slug": "wac", "primary_color": "#1B54B2"}
        _, v9_xlsx = excel_svc.export_adapter_workbook(
            self.db, tenant, actor=self.client, profile="client_budget_v9_2", year=2026
        )
        wb_v9 = openpyxl.load_workbook(io.BytesIO(v9_xlsx))
        self.assertEqual(len(wb_v9.sheetnames), 6)
        b_headers = [c.value for c in wb_v9["Budget Breakdown"][1]]
        self.assertIn("total_period_cost_usd", b_headers)
        self.assertNotIn("subcontractor_cost_rate_usd", b_headers)

        _, v1_xlsx = excel_svc.export_adapter_workbook(
            self.db, tenant, actor=self.sub, profile="subcontractor_template_v1_2", year=2026
        )
        wb_v1 = openpyxl.load_workbook(io.BytesIO(v1_xlsx))
        self.assertEqual(len(wb_v1.sheetnames), 6)
        r_headers = [c.value for c in wb_v1["Subcontractor Rate Card"][1]]
        self.assertIn("earned_usd", r_headers)
        self.assertIn("remaining_balance_usd", r_headers)
        self.assertNotIn("client_unit_rate_usd", r_headers)

    def test_import_accepts_native_v9_2_and_v1_workbooks_and_rejects_unrecognized_sheets(self) -> None:
        # Create facility matching template row
        v9_line = wb_svc.create_v9_budget_line(
            self.db,
            self.admin,
            {
                "client_id": "cli-who",
                "facility_name": "Aden-Sheikh Othman-Al-Sadaqa D",
                "hub_destination": "Aden FO | Aden",
                "monthly_liters": 100000,
                "duration_months": 3,
                "km_asphalt": 12,
            },
        )
        fid = int(v9_line["facility_id"])
        tenant = {"id": "t-wac", "slug": "wac", "primary_color": "#1B54B2"}

        # 1) Build native WHO v9_2 workbook (all 6 sheets) and import via import_adapter_workbook
        wb_v9 = openpyxl.Workbook()
        wb_v9.remove(wb_v9.active)
        wb_v9.create_sheet("Executive Dashboard").append(["Metric", "Value"])
        ws_b = wb_v9.create_sheet("Budget Breakdown")
        ws_b.append(["#", "Health Facility", "Hub / Destination", "Monthly Liters", "Duration"])
        ws_b.append([1, "Aden-Sheikh Othman-Al-Sadaqa D", "Aden FO | Aden", 100000, 3])
        ws_d = wb_v9.create_sheet("Daily Delivery Log")
        ws_d.append(["facility_id", "facility_name", "2026-04-01", "2026-04-02"])
        ws_d.append([fid, "Aden-Sheikh Othman-Al-Sadaqa D", 20000, 15000])
        wb_v9.create_sheet("Year Calendar").append(["date", "is_weekend"])
        wb_v9.create_sheet("Periodic Reports").append(["Month", "Delivered Liters"])
        wb_v9.create_sheet("UNICEF LTA Rates (Ref)").append(["Hub / FO", "Destination", "Water"])
        buf_v9 = io.BytesIO()
        wb_v9.save(buf_v9)

        res_v9 = excel_svc.import_adapter_workbook(
            self.db,
            tenant,
            actor=self.admin,
            profile="client_budget_v9_2",
            content=buf_v9.getvalue(),
            filename="WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx",
        )
        self.assertEqual(res_v9["source_sheet"], "Daily Delivery Log")
        self.assertEqual(res_v9["accepted_count"], 2)

        # 2) Build native WAC Subcontractor v1 workbook with row-4 Waybill & Trip Log headers
        wb_v1 = openpyxl.Workbook()
        wb_v1.remove(wb_v1.active)
        wb_v1.create_sheet("Executive Dashboard").append(["Metric", "Value"])
        wb_v1.create_sheet("Subcontractor Rate Card").append(["#", "Health Facility", "Liters / Mo"])
        wb_v1.create_sheet("Daily Delivery Log").append(["YEAR:", 2026])
        wb_v1.create_sheet("Periodic Reports").append(["Month", "Delivered Liters"])
        ws_w = wb_v1.create_sheet("Waybill & Trip Log")
        ws_w.append([None, None, "SUBCONTRACTOR WAYBILL, TRUCK & TRIP LOG"])
        ws_w.append([None, None, "Attach scanned Waybills"])
        ws_w.append([])
        ws_w.append([
            "#",
            "Delivery\nDate",
            "Waybill / DN\nNumber",
            "Health Facility\n(Dropdown)",
            "Truck Plate\nNumber",
            "Driver Name &\nPhone",
            "Qty Delivered\n(Liters)",
            "Chlorine\n(FRC mg/L)",
            "Tanker Clean?\n(Yes/No)",
            "Receiver Sign\nStatus",
            "Remarks",
        ])
        ws_w.append([1, "2026-04-05", "DN-260405-01", "Aden-Sheikh Othman-Al-Sadaqa D", "ADN-7701", "Ali Ahmed", 25000, 0.38, "Yes", "Signed", "Verified"])
        ws_w.append([2, None, None, None, None, None, None, None, None, None, None])
        wb_v1.create_sheet("Year Calendar").append(["date", "is_weekend"])
        buf_v1 = io.BytesIO()
        wb_v1.save(buf_v1)

        res_v1 = excel_svc.import_adapter_workbook(
            self.db,
            tenant,
            actor=self.admin,
            profile="subcontractor_template_v1_2",
            content=buf_v1.getvalue(),
            filename="WAC_Subcontractor_Water_Trucking_Template-v1.xlsx",
        )
        self.assertEqual(res_v1["source_sheet"], "Waybill & Trip Log")
        self.assertEqual(res_v1["accepted_count"], 1)
        self.assertEqual(res_v1["quarantined_count"], 0)

        # 3) Unrecognized sheet raises clean 400 with UNSUPPORTED_WORKBOOK_SHEETS and no .Compliance typo
        wb_bad = openpyxl.Workbook()
        ws_bad = wb_bad.active
        ws_bad.title = "Unrelated Sheet"
        ws_bad.append(["A", "B"])
        buf_bad = io.BytesIO()
        wb_bad.save(buf_bad)

        with self.assertRaises(ServiceError) as ctx_bad:
            excel_svc.import_deliveries_workbook(
                self.db,
                actor=self.admin,
                content=buf_bad.getvalue(),
                filename="bad.xlsx",
            )
        self.assertEqual(ctx_bad.exception.status_code, 400)
        self.assertIn("UNSUPPORTED_WORKBOOK_SHEETS", ctx_bad.exception.detail)
        self.assertIn("Budget Breakdown", ctx_bad.exception.detail)
        self.assertIn("Waybill & Trip Log", ctx_bad.exception.detail)
        self.assertNotIn(".Compliance", ctx_bad.exception.detail)

    def test_zero_delivery_v9_template_imports_budget_lines_and_returns_clear_warning(self) -> None:
        tenant = {"id": "t-wac", "slug": "wac", "primary_color": "#1B54B2"}
        wb_tpl = openpyxl.Workbook()
        wb_tpl.remove(wb_tpl.active)
        wb_tpl.create_sheet("Executive Dashboard").append(["Metric", "Value"])
        ws_b = wb_tpl.create_sheet("Budget Breakdown")
        ws_b.append([None, None, "WHO YEMEN WATER TRUCKING"])
        ws_b.append([None, None, "UNICEF LTA"])
        ws_b.append([])
        ws_b.append([])
        ws_b.append(["#", "Items Description / Health Facility (WHO)", "Hub / Destination", "Monthly Quantity", None, "Duration"])
        ws_b.append([None, None, None, "Liter / Mo (WHO)", "m3 / Mo", None, "Total Liter", "Total m3", "KM Asphalt (WAC)"])
        ws_b.append([1, "Al-Sadaqa DTC", "Aden FO | Aden", 100000, None, 3, None, None, 12, None, None, 0, None, None, 0])
        ws_b.append([2, "Mahfarhen Health Center", "Socotra | Mahfarhen", 80000, None, 3, None, None, 8, None, None, 0, None, None, 0])
        ws_d = wb_tpl.create_sheet("Daily Delivery Log")
        ws_d.append(["YEAR:", 2026])
        wb_tpl.create_sheet("Year Calendar").append(["date", "is_weekend"])
        wb_tpl.create_sheet("Periodic Reports").append(["Month", "Delivered Liters"])
        wb_tpl.create_sheet("UNICEF LTA Rates (Ref)").append(["Hub / FO", "Destination", "Water"])
        buf = io.BytesIO()
        wb_tpl.save(buf)

        res = excel_svc.import_adapter_workbook(
            self.db,
            tenant,
            actor=self.admin,
            profile="client_budget_v9_2",
            content=buf.getvalue(),
            filename="WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx",
        )
        self.assertEqual(res["sheet_count"], 6)
        self.assertEqual(res["accepted_count"], 0)
        self.assertEqual(res["budget_lines_detected"], 2)
        self.assertEqual(res["budget_lines_imported"], 2)
        self.assertIsNotNone(res["warning"])
        self.assertIn("2 Budget Breakdown line(s)", res["warning"])
        # Verify lines were persisted into `budget_lines` with computed v9_2 totals
        persisted = wb_svc.list_v9_budget_lines(self.db, self.admin)
        self.assertEqual(len(persisted["items"]), 2)
        self.assertEqual(persisted["items"][0]["total_period_cost_usd"], 2820.0)

    def test_attached_v9_and_v1_workbooks_formula_import_and_exact_export_parity(self) -> None:
        from test_phase1_provisioning import TENANT_SQL_PATH, _pg_to_sqlite_ddl

        v9_path = wb_svc.resolve_canonical_template_path("client")
        v1_path = wb_svc.resolve_canonical_template_path("subcontractor")
        self.assertTrue(v9_path.exists(), f"Missing {v9_path}")
        self.assertTrue(v1_path.exists(), f"Missing {v1_path}")

        # 1) Verify every single one of the 28 UNICEF LTA (LRPS-9176019) rows in attached v9 workbook matches canonical lookup
        wb_v9_ref = openpyxl.load_workbook(v9_path, data_only=True)
        ws_lta_ref = wb_v9_ref["UNICEF LTA Rates (Ref)"]
        self.assertTrue(ws_lta_ref.protection.sheet)
        ref_count = 0
        for r in range(5, 33):
            hub = str(ws_lta_ref.cell(r, 1).value or "").strip()
            dest = str(ws_lta_ref.cell(r, 3).value or "").strip()
            lk = f"{hub} | {dest}"
            self.assertIn(lk, wb_svc.V9_CANONICAL_LTA_LOOKUP)
            c_hub, c_dest, c_w, c_a, c_na, c_p = wb_svc.V9_CANONICAL_LTA_LOOKUP[lk]
            self.assertEqual(c_hub, hub)
            self.assertEqual(c_dest, dest)
            self.assertAlmostEqual(float(ws_lta_ref.cell(r, 4).value), c_w, places=4)
            self.assertAlmostEqual(float(ws_lta_ref.cell(r, 5).value), c_a, places=4)
            self.assertAlmostEqual(float(ws_lta_ref.cell(r, 6).value), c_na, places=4)
            self.assertAlmostEqual(float(ws_lta_ref.cell(r, 7).value), c_p, places=4)
            ref_count += 1
        self.assertEqual(ref_count, 28)

        # 2) Full tenant DB dry-run + atomic multisheet import of attached WHO v9 workbook
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.executescript(_pg_to_sqlite_ddl(TENANT_SQL_PATH.read_text(encoding="utf-8")))
        full_db = DBAdapter(conn)
        wb_svc.ensure_workbooks_schema(full_db)
        full_db.execute("INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('cli-who', 't-wac', 'WHO', 'WHO Yemen')")
        full_db.execute("INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('sub-001', 't-wac', 'SUB-1', 'Carrier One')")
        # Explicitly insert rate card rows from attached reference sheet into test DB (no auto-seeding in tenant_schema.sql)
        for lk, (hub, dest, w, a, na, p) in wb_svc.V9_CANONICAL_LTA_LOOKUP.items():
            full_db.execute(
                """
                INSERT INTO lta_rates (hub_fo, destination, lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate, lta_ref, is_locked)
                VALUES (:hub, :dest, :lk, :w, :a, :na, :p, 'TEST-REF', 0)
                """,
                {"hub": hub, "dest": dest, "lk": lk, "w": w, "a": a, "na": na, "p": p},
            )
        full_db.commit()

        tenant = {"id": "t-wac", "slug": "wac", "org_name": "Alwehda Alarabia (WAC)", "primary_color": "#1B54B2"}
        v9_bytes = v9_path.read_bytes()
        v9_preview = excel_svc.preview_multisheet_workbook(
            full_db, tenant, actor=self.admin, content=v9_bytes, filename=v9_path.name
        )
        self.assertEqual(v9_preview["sheet_count"], 6)
        self.assertEqual(v9_preview["workbook_year"], 2026)
        by_sheet = {s["sheet_name"]: s for s in v9_preview["sheets"]}
        self.assertEqual(by_sheet["Budget Breakdown"]["detected_rows"], 4)
        self.assertEqual(by_sheet["Daily Delivery Log"]["detected_rows"], 4)

        v9_imp = excel_svc.import_multisheet_workbook(
            full_db,
            tenant,
            actor=self.admin,
            content=v9_bytes,
            filename=v9_path.name,
            client_id="cli-who",
        )
        self.assertTrue(v9_imp["atomic"])
        v9_lines = wb_svc.list_v9_budget_lines(full_db, self.admin)
        self.assertEqual(len(v9_lines["items"]), 4)
        # Verify exact WHO v9 budget totals: $2,820 + $2,850 + $2,820 + $3,105 = $11,595.00; 1,200,000 L
        self.assertAlmostEqual(
            sum(float(i["total_period_cost_usd"]) for i in v9_lines["items"]), 11595.0, places=2
        )
        self.assertEqual(sum(int(i["total_liters"]) for i in v9_lines["items"]), 1200000)

        # Verify all 4 daily deliveries (10,000 L each = 40,000 L total -> $386.50 billable)
        dels = full_db.fetch_all("SELECT facility_id, delivery_date, qty_liters FROM daily_deliveries")
        self.assertEqual(len(dels), 4)
        self.assertEqual(sum(int(d["qty_liters"]) for d in dels), 40000)
        self.assertTrue(all(str(d["delivery_date"]) == "2026-12-20" for d in dels))

        # 3) Atomic multisheet import of attached WAC Subcontractor v1 workbook
        v1_bytes = v1_path.read_bytes()
        v1_preview = excel_svc.preview_multisheet_workbook(
            full_db, tenant, actor=self.admin, content=v1_bytes, filename=v1_path.name
        )
        self.assertEqual(v1_preview["sheet_count"], 6)
        v1_imp = excel_svc.import_multisheet_workbook(
            full_db,
            tenant,
            actor=self.admin,
            content=v1_bytes,
            filename=v1_path.name,
            subcontractor_id="sub-001",
        )
        self.assertTrue(v1_imp["atomic"])
        v1_lines = wb_svc.list_v1_rate_lines(full_db, self.admin, subcontractor_id="sub-001")
        self.assertEqual(len(v1_lines["items"]), 4)
        self.assertEqual(sum(int(i["total_assigned_liters"]) for i in v1_lines["items"]), 1200000)

        # 4) Formula-exact .xlsx export parity for WHO v9_3 and Subcontractor v1_2_exact
        _, exp_v9_bytes = excel_svc.export_adapter_workbook(
            full_db, tenant, actor=self.admin, profile="client_budget_v9_3", year=2026
        )
        wb_exp_v9 = openpyxl.load_workbook(io.BytesIO(exp_v9_bytes), data_only=False)
        self.assertEqual(
            wb_exp_v9.sheetnames,
            [
                "Executive Dashboard",
                "Budget Breakdown",
                "Daily Delivery Log",
                "Year Calendar",
                "Periodic Reports",
                "UNICEF LTA Rates (Ref)",
            ],
        )
        self.assertEqual(wb_exp_v9["Executive Dashboard"]["A5"].value, "=SUM('Budget Breakdown'!V7:V25)")
        self.assertEqual(wb_exp_v9["Executive Dashboard"]["D5"].value, "=SUM('Daily Delivery Log'!G8:G26)")
        self.assertEqual(wb_exp_v9["Executive Dashboard"]["G5"].value, "=A5-D5")
        self.assertEqual(wb_exp_v9["Executive Dashboard"]["J5"].value, "=IF(A5=0,0,D5/A5)")
        self.assertIn("INDEX('UNICEF LTA Rates (Ref)'!$E$5:$E$32", str(wb_exp_v9["Budget Breakdown"]["J7"].value))
        self.assertEqual(wb_exp_v9["Budget Breakdown"]["S7"].value, '=IF(C7="","",R7+K7+N7+Q7)')
        self.assertEqual(wb_exp_v9["Daily Delivery Log"]["E8"].value, "=SUM(I8:NI8)")
        self.assertEqual(wb_exp_v9["Daily Delivery Log"]["H8"].value, '=COUNTIF(I8:NI8,">0")')
        self.assertTrue(wb_exp_v9["UNICEF LTA Rates (Ref)"].protection.sheet)
        self.assertEqual(wb_exp_v9["UNICEF LTA Rates (Ref)"]["H5"].value, '=A5&" | "&C5')

        _, exp_v1_bytes = excel_svc.export_adapter_workbook(
            full_db, tenant, actor=self.sub, profile="subcontractor_v1_2_exact", year=2026
        )
        wb_exp_v1 = openpyxl.load_workbook(io.BytesIO(exp_v1_bytes), data_only=False)
        self.assertEqual(
            wb_exp_v1.sheetnames,
            [
                "Executive Dashboard",
                "Subcontractor Rate Card",
                "Daily Delivery Log",
                "Periodic Reports",
                "Waybill & Trip Log",
                "Year Calendar",
            ],
        )
        self.assertEqual(wb_exp_v1["Executive Dashboard"]["A5"].value, "=SUM('Subcontractor Rate Card'!Q7:Q25)")
        self.assertEqual(wb_exp_v1["Subcontractor Rate Card"]["N7"].value, '=IF(B7="","",H7+(L7*I7)+(M7*J7))')
        # Subcontractor export must NEVER expose UNICEF LTA Rates or Client margins
        self.assertNotIn("UNICEF LTA Rates (Ref)", wb_exp_v1.sheetnames)
        with self.assertRaises(ServiceError) as sub_denied:
            excel_svc.export_adapter_workbook(
                full_db, tenant, actor=self.sub, profile="client_budget_v9_3", year=2026
            )
        self.assertEqual(sub_denied.exception.status_code, 403)
        conn.close()


if __name__ == "__main__":
    unittest.main()
