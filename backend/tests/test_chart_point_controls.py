"""
Backend tests for chart/matrix point Edit, Amend, Soft-Delete, Restore, History,
RBAC allowlists, optimistic locking (409), signed/verified locks, and closed-period
accounting locks on `daily_delivery`.
"""

from __future__ import annotations

import sqlite3
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from db_adapter import DBAdapter, ServiceError
import erp_service as erp_svc
import workbooks_service as wb_svc


def _build_chart_db() -> DBAdapter:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE lta_rates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            rate_code TEXT NOT NULL,
            hub_fo TEXT NOT NULL,
            destination TEXT NOT NULL,
            lookup_key TEXT UNIQUE NOT NULL,
            water_cost_m3 REAL NOT NULL,
            asphalt_km_rate REAL NOT NULL,
            non_asphalt_km_rate REAL NOT NULL,
            pumpy_km_rate REAL NOT NULL,
            lta_ref TEXT NOT NULL DEFAULT 'LRPS-9176019'
        );
        CREATE TABLE health_facilities (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            client_id TEXT,
            contract_id TEXT,
            name TEXT NOT NULL,
            hub_fo TEXT NOT NULL,
            destination TEXT NOT NULL,
            lta_rate_id INTEGER,
            monthly_liters INTEGER NOT NULL DEFAULT 100000,
            duration_months INTEGER NOT NULL DEFAULT 12,
            km_asphalt REAL NOT NULL DEFAULT 0,
            km_non_asphalt REAL NOT NULL DEFAULT 0,
            km_pumpy REAL NOT NULL DEFAULT 0,
            is_active INTEGER NOT NULL DEFAULT 1,
            version INTEGER NOT NULL DEFAULT 1,
            deleted_at TEXT,
            deleted_by TEXT,
            delete_reason TEXT
        );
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
            delivered_m3 REAL NOT NULL DEFAULT 0,
            qty_liters INTEGER NOT NULL,
            trip_count INTEGER NOT NULL DEFAULT 1,
            waybill_no TEXT,
            delivery_note_ref TEXT,
            truck_plate TEXT,
            driver_name TEXT,
            frc_chlorine_ppm REAL,
            frc_mg_l REAL,
            tanker_clean INTEGER NOT NULL DEFAULT 1,
            pod_signed INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'Pending',
            remarks TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            deleted_at TEXT,
            deleted_by TEXT,
            delete_reason TEXT
        );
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
        );
        CREATE TABLE accounting_period_locks (
            period_yyyy_mm TEXT PRIMARY KEY,
            status TEXT NOT NULL DEFAULT 'open',
            closed_by TEXT,
            closed_at TEXT,
            close_reason TEXT,
            reopened_by TEXT,
            reopened_at TEXT,
            reopen_reason TEXT,
            updated_at TEXT
        );
        """
    )
    db = DBAdapter(conn)
    wb_svc.ensure_workbooks_schema(db)

    db.execute(
        """
        INSERT INTO lta_rates (rate_code, hub_fo, destination, lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate)
        VALUES ('LTA-01', 'Aden', 'Lahj', 'Aden - Lahj', 4.5, 0.2, 0.35, 0.6)
        """
    )
    db.execute(
        """
        INSERT INTO health_facilities (id, client_id, name, hub_fo, destination, lta_rate_id, monthly_liters, duration_months)
        VALUES (1, 'cli-who', 'Ibn Khaldoun Hospital', 'Aden', 'Lahj', 1, 200000, 12)
        """
    )
    db.commit()
    return db


class TestChartPointControls(unittest.TestCase):
    def setUp(self):
        self.db = _build_chart_db()
        self.admin = {"sub": "adm-1", "email": "admin@wac.ye", "role": "wac_admin", "canonical_role": "vendor_admin"}
        self.client = {"sub": "cli-1", "email": "who@who.int", "role": "client_who", "canonical_role": "client_portal"}
        self.sub = {
            "sub": "sub-1",
            "email": "sub@fleet.ye",
            "role": "subcontractor",
            "canonical_role": "subcontractor_portal",
            "subcontractor_id": "sub-1",
        }
        self.beneficiary = {"sub": "ben-1", "email": "ben@hosp.ye", "role": "beneficiary_portal", "canonical_role": "beneficiary_portal"}

        # Seed a subcontractor rate line so earned_usd rollup can be verified
        wb_svc.upsert_v1_rate_line(
            self.db,
            self.admin,
            {
                "subcontractor_id": "sub-1",
                "facility_id": 1,
                "facility_name": "Ibn Khaldoun Hospital",
                "governorate_area": "Lahj",
                "assigned_monthly_liters": 200000,
                "duration_months": 12,
                "water_rate_usd_m3": 4.0,
                "asphalt_rate_usd_km": 0.1,
                "km_asphalt": 10.0,
            },
        )

        # Seed a Pending unsigned delivery + linked waybill
        self.db.execute(
            """
            INSERT INTO daily_deliveries (
                id, client_id, facility_id, subcontractor_id, delivery_date,
                delivered_m3, qty_liters, waybill_no, truck_plate, driver_name,
                frc_chlorine_ppm, frc_mg_l, tanker_clean, pod_signed, status, version
            ) VALUES (
                10, 'cli-who', 1, 'sub-1', '2026-02-14',
                20.0, 20000, 'WB-26-0214', 'ADN-4421', 'Saleh',
                0.40, 0.40, 1, 0, 'Pending', 1
            )
            """
        )
        self.db.execute(
            """
            INSERT INTO waybill_trip_logs (
                delivery_date, waybill_dn_no, facility_id, facility_name, subcontractor_id,
                truck_plate, driver_name_phone, qty_delivered_liters, frc_chlorine_mg_l,
                tanker_clean, receiver_sign_status, daily_delivery_id
            ) VALUES (
                '2026-02-14', 'WB-26-0214', 1, 'Ibn Khaldoun Hospital', 'sub-1',
                'ADN-4421', 'Saleh', 20000, 0.40, 1, 'Pending', 10
            )
            """
        )
        self.db.commit()

    def test_amend_daily_delivery_syncs_waybill_earnings_and_history(self):
        # 1. Admin formally amends qty_liters 20,000 -> 25,000 L
        res = wb_svc.amend_workbook_entity(
            self.db,
            self.admin,
            entity_type="daily_delivery",
            entity_id=10,
            reason="Corrected meter reading from signed weighbridge ticket",
            patch={"qty_liters": 25000, "frc_mg_l": 0.45},
            expected_version=1,
        )
        self.assertEqual(res["entity"]["qty_liters"], 25000)
        self.assertAlmostEqual(float(res["entity"]["delivered_m3"]), 25.0, places=3)
        self.assertEqual(res["entity"]["version"], 2)

        # Linked waybill synced to 25,000 L
        wb_row = self.db.fetch_one("SELECT qty_delivered_liters, frc_chlorine_mg_l FROM waybill_trip_logs WHERE daily_delivery_id = 10")
        self.assertEqual(wb_row["qty_delivered_liters"], 25000)
        self.assertAlmostEqual(float(wb_row["frc_chlorine_mg_l"]), 0.45, places=2)

        # Subcontractor rate line earned_usd recomputed (25 m3 * (4.0 + 10*0.1 = 5.0 USD/m3) = 125.00 USD)
        sr = self.db.fetch_one("SELECT delivered_liters, earned_usd FROM subcontractor_rate_lines WHERE facility_id = 1")
        self.assertEqual(sr["delivered_liters"], 25000)
        self.assertAlmostEqual(float(sr["earned_usd"]), 125.0, places=2)

        # Optimistic concurrency conflict on stale version=1 -> 409
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.amend_workbook_entity(
                self.db,
                self.admin,
                entity_type="daily_delivery",
                entity_id=10,
                reason="Stale update",
                patch={"qty_liters": 30000},
                expected_version=1,
            )
        self.assertEqual(ctx.exception.status_code, 409)

        # History records the formal diff
        hist = wb_svc.get_workbook_entity_history(
            self.db, self.admin, entity_type="daily_delivery", entity_id=10
        )
        self.assertEqual(len(hist["history"]), 1)
        self.assertIn("qty_liters", hist["history"][0]["diff"])

    def test_rbac_and_signed_lock_on_daily_delivery_amend(self):
        # Client cannot mutate qty_liters -> 403
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.amend_workbook_entity(
                self.db,
                self.client,
                entity_type="daily_delivery",
                entity_id=10,
                reason="Client trying to edit liters",
                patch={"qty_liters": 18000},
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Beneficiary cannot amend daily_delivery -> 403
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.amend_workbook_entity(
                self.db,
                self.beneficiary,
                entity_type="daily_delivery",
                entity_id=10,
                reason="Beneficiary trying to edit",
                patch={"remarks": "ok"},
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Client CAN amend status/pod_signed/remarks
        res = wb_svc.amend_workbook_entity(
            self.db,
            self.client,
            entity_type="daily_delivery",
            entity_id=10,
            reason="WHO field officer verified receipt",
            patch={"status": "Verified", "pod_signed": True, "remarks": "Signed PoD"},
        )
        self.assertEqual(res["entity"]["status"], "Verified")

        # Subcontractor now blocked with 409 because record is Verified/PoD-signed
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.amend_workbook_entity(
                self.db,
                self.sub,
                entity_type="daily_delivery",
                entity_id=10,
                reason="Subcontractor post-sign edit",
                patch={"qty_liters": 22000},
            )
        self.assertEqual(ctx.exception.status_code, 409)

        # Verified/PoD-signed delivery cannot be soft-deleted -> 409
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.soft_delete_workbook_entity(
                self.db,
                self.admin,
                entity_type="daily_delivery",
                entity_id=10,
                reason="Attempt delete on verified",
            )
        self.assertEqual(ctx.exception.status_code, 409)

    def test_soft_delete_restore_and_closed_period_lock(self):
        # Non-admin cannot soft-delete -> 403
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.soft_delete_workbook_entity(
                self.db, self.sub, entity_type="daily_delivery", entity_id=10, reason="sub delete"
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Admin soft-deletes Pending unsigned delivery
        sd = wb_svc.soft_delete_workbook_entity(
            self.db, self.admin, entity_type="daily_delivery", entity_id=10, reason="Duplicate entry"
        )
        self.assertIsNotNone(sd["entity"]["deleted_at"])

        # Excluded from active list_deliveries & earned_usd drops to 0
        active_list = erp_svc.list_deliveries(self.db, include_deleted=False)
        self.assertEqual(len(active_list), 0)
        all_list = erp_svc.list_deliveries(self.db, include_deleted=True)
        self.assertEqual(len(all_list), 1)
        sr_after_del = self.db.fetch_one("SELECT delivered_liters, earned_usd FROM subcontractor_rate_lines WHERE facility_id = 1")
        self.assertEqual(sr_after_del["delivered_liters"], 0)
        self.assertAlmostEqual(float(sr_after_del["earned_usd"]), 0.0, places=2)

        # Close 2026-02 accounting period -> restore blocked with 409
        self.db.execute(
            "INSERT INTO accounting_period_locks (period_yyyy_mm, status, closed_by) VALUES ('2026-02', 'closed', 'sa@wts-ye.online')"
        )
        self.db.commit()
        with self.assertRaises(ServiceError) as ctx:
            wb_svc.restore_workbook_entity(self.db, self.admin, entity_type="daily_delivery", entity_id=10)
        self.assertEqual(ctx.exception.status_code, 409)

        # Reopen period -> restore succeeds and recalculates earnings
        self.db.execute("UPDATE accounting_period_locks SET status = 'open' WHERE period_yyyy_mm = '2026-02'")
        self.db.commit()
        restored = wb_svc.restore_workbook_entity(self.db, self.admin, entity_type="daily_delivery", entity_id=10)
        self.assertIsNone(restored["entity"]["deleted_at"])
        self.assertEqual(len(erp_svc.list_deliveries(self.db, include_deleted=False)), 1)
        sr_restored = self.db.fetch_one("SELECT delivered_liters, earned_usd FROM subcontractor_rate_lines WHERE facility_id = 1")
        self.assertEqual(sr_restored["delivered_liters"], 20000)
        self.assertAlmostEqual(float(sr_restored["earned_usd"]), 100.0, places=2)


if __name__ == "__main__":
    unittest.main()
