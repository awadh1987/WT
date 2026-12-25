"""
Phase 4 Verification Suite:
1. Billing-period close locks preventing unapproved edits/creates/waybills in finalized months (HTTP 409),
   while permitting authorized Vendor Admin Amendments with formal audit reason + immutable before/after diff.
2. Cross-sheet reconciliation flags comparing Daily Delivery Log totals vs. Waybill & Trip Log volumes
   vs. Beneficiary signed PODs, with strict 5-portal RBAC scoping.
3. Immutable before/after audit diff history on Evidence Vault documents (version chains + verify/reject + 403 isolation).
"""

from __future__ import annotations

import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import data_control_service as dc_svc
import document_vault_service as doc_svc
import erp_service as erp_svc
import workbooks_service as wb_svc
from db_adapter import DBAdapter, ServiceError
from test_phase1_provisioning import TENANT_SQL_PATH, _pg_to_sqlite_ddl

SAMPLE_PDF_1 = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /V 1 >>\nendobj\n%%EOF\n"
SAMPLE_PDF_2 = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /V 2 >>\nendobj\n%%EOF\n"


class TestPhase4PeriodLocksAndReconciliation(unittest.TestCase):
    def setUp(self) -> None:
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(_pg_to_sqlite_ddl(TENANT_SQL_PATH.read_text(encoding="utf-8")))
        self.db = DBAdapter(self.conn)
        wb_svc.ensure_workbooks_schema(self.db)
        doc_svc.ensure_document_vault_schema(self.db)
        self.tmpdir = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmpdir.name)

        self.tenant_id = "tenant-wac-p4"
        self.db.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('cli-1', :tid, 'WHO', 'WHO Yemen')",
            {"tid": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('cli-2', :tid, 'UNI', 'UNICEF Yemen')",
            {"tid": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('sub-1', :tid, 'SUB1', 'Fleet One')",
            {"tid": self.tenant_id},
        )
        self.db.execute(
            """
            INSERT INTO health_facilities (id, client_id, name, hub_fo, destination, monthly_liters, duration_months)
            VALUES (1, 'cli-1', 'Al-Sadaqa Hospital', 'Aden FO', 'Aden', 100000, 3),
                   (2, 'cli-2', 'Zinjibar Clinic', 'Aden FO', 'Abyan', 100000, 3)
            """
        )
        self.db.commit()

        self.admin = {"sub": "u-adm", "email": "admin@wac.ye", "role": "vendor_admin", "canonical_role": "vendor_admin"}
        self.client1 = {"sub": "u-c1", "email": "who@who.int", "role": "client_portal", "canonical_role": "client_portal", "client_id": "cli-1"}
        self.sub1 = {"sub": "u-s1", "email": "sub1@fleet.ye", "role": "subcontractor_portal", "canonical_role": "subcontractor_portal", "subcontractor_id": "sub-1"}
        self.ben1 = {"sub": "u-b1", "email": "ben1@hosp.ye", "role": "beneficiary_portal", "canonical_role": "beneficiary_portal", "beneficiary_id": 1}
        self.source1 = {"sub": "u-src", "email": "well@src.ye", "role": "water_source_portal", "canonical_role": "water_source_portal", "source_id": "src-1"}

    def tearDown(self) -> None:
        self.tmpdir.cleanup()
        self.conn.close()

    def test_billing_period_close_lock_blocks_unapproved_edits_and_allows_authorized_amendment(self) -> None:
        # 1. Seed a delivery & waybill in 2026-12 while the period is OPEN
        wb_res = wb_svc.create_waybill_trip_log(
            self.db,
            self.admin,
            {
                "delivery_date": "2026-12-15",
                "waybill_dn_no": "DN-2026-1215",
                "facility_id": 1,
                "subcontractor_id": "sub-1",
                "qty_delivered_liters": 20000,
                "frc_chlorine_mg_l": 0.35,
            },
        )
        waybill_id = int(wb_res["id"])
        dl_row = self.db.fetch_one("SELECT id FROM daily_deliveries WHERE facility_id = 1 AND delivery_date = '2026-12-15'")
        self.assertIsNotNone(dl_row)
        delivery_id = int(dl_row["id"])

        # 2. Close billing period 2026-12
        closed = dc_svc.close_accounting_period(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.admin,
            period_yyyy_mm="2026-12",
            reason="Finalized December 2026 WHO billing cycle",
        )
        self.assertEqual(closed["status"], "closed")

        # 3. Direct unapproved creates/edits in 2026-12 must fail with 409 Conflict
        with self.assertRaises(ServiceError) as wb_lock_ctx:
            wb_svc.create_waybill_trip_log(
                self.db,
                self.admin,
                {
                    "delivery_date": "2026-12-20",
                    "waybill_dn_no": "DN-2026-1220",
                    "facility_id": 1,
                    "qty_delivered_liters": 10000,
                },
            )
        self.assertEqual(wb_lock_ctx.exception.status_code, 409)

        with self.assertRaises(ServiceError) as dl_lock_ctx:
            erp_svc.create_delivery(
                self.db,
                actor={"sub": "u-adm", "role": "wac_admin"},
                payload={"facility_id": 1, "delivery_date": "2026-12-21", "qty_liters": 15000},
            )
        self.assertEqual(dl_lock_ctx.exception.status_code, 409)

        # 4. Unapproved amendment without authorized_period_override fails with 409
        with self.assertRaises(ServiceError) as no_ov_ctx:
            wb_svc.amend_workbook_entity(
                self.db,
                self.admin,
                entity_type="daily_delivery",
                entity_id=delivery_id,
                patch={"qty_liters": 22000},
                reason="Standard edit attempt on closed month",
                authorized_period_override=False,
            )
        self.assertEqual(no_ov_ctx.exception.status_code, 409)

        # 5. Non-admin attempting authorized_period_override fails with 403
        with self.assertRaises(ServiceError) as sub_ov_ctx:
            wb_svc.amend_workbook_entity(
                self.db,
                self.sub1,
                entity_type="waybill",
                entity_id=waybill_id,
                patch={"qty_delivered_liters": 25000},
                reason="Subcontractor trying to override closed billing month",
                authorized_period_override=True,
            )
        self.assertEqual(sub_ov_ctx.exception.status_code, 403)

        # 6. Vendor Admin authorized Amendment with formal audit reason (>=10 chars) succeeds & records immutable diff
        amended = wb_svc.amend_workbook_entity(
            self.db,
            self.admin,
            entity_type="daily_delivery",
            entity_id=delivery_id,
            patch={"qty_liters": 22000, "remarks": "Post-audit meter calibration adjustment"},
            reason="Post-close WHO finance reconciliation credit adjustment #ADJ-09",
            authorized_period_override=True,
        )
        self.assertTrue(amended["closed_period_override"])
        self.assertEqual(int(amended["entity"]["qty_liters"]), 22000)

        hist = wb_svc.get_workbook_entity_history(
            self.db,
            self.admin,
            entity_type="daily_delivery",
            entity_id=delivery_id,
        )
        self.assertGreaterEqual(len(hist["history"]), 1)
        latest = hist["history"][0]
        self.assertIn("[CLOSED-PERIOD AMENDMENT]", latest["reason"])
        self.assertEqual(latest["diff"]["qty_liters"]["before"], 20000)
        self.assertEqual(latest["diff"]["qty_liters"]["after"], 22000)

    def test_cross_sheet_reconciliation_discrepancy_detection_and_rbac(self) -> None:
        # Facility 1: Daily Log = 30,000 L, Waybill = 20,000 L, Beneficiary Signed POD = 15,000 L -> DISCREPANCY
        self.db.execute(
            """
            INSERT INTO daily_deliveries (facility_id, client_id, subcontractor_id, delivery_date, qty_liters, delivered_m3, pod_signed, status)
            VALUES (1, 'cli-1', 'sub-1', '2026-12-10', 30000, 30.0, 0, 'Pending')
            """
        )
        self.db.execute(
            """
            INSERT INTO waybill_trip_logs (facility_id, subcontractor_id, delivery_date, waybill_dn_no, qty_delivered_liters, receiver_sign_status)
            VALUES (1, 'sub-1', '2026-12-10', 'WB-001', 20000, 'Pending')
            """
        )
        self.db.execute(
            """
            INSERT INTO dispatch_trips (
                id, waybill_no, client_id, beneficiary_id, subcontractor_id,
                source_id, tanker_id, driver_name, status,
                volume_loaded_l, volume_received_l, beneficiary_status, beneficiary_confirmed_at
            )
            VALUES (
                'tr-1', 'WB-TR-001', 'cli-1', 1, 'sub-1',
                'src-1', 'tk-1', 'Driver One', 'confirmed',
                20000, 15000, 'confirmed', '2026-12-10T10:00:00Z'
            )
            """
        )

        # Facility 2: Daily Log = 10,000 L, Waybill = 10,000 L, Signed POD = 10,000 L -> RECONCILED
        self.db.execute(
            """
            INSERT INTO daily_deliveries (facility_id, client_id, subcontractor_id, delivery_date, qty_liters, delivered_m3, pod_signed, status)
            VALUES (2, 'cli-2', 'sub-1', '2026-12-12', 10000, 10.0, 1, 'Verified')
            """
        )
        self.db.execute(
            """
            INSERT INTO waybill_trip_logs (facility_id, subcontractor_id, delivery_date, waybill_dn_no, qty_delivered_liters, receiver_sign_status)
            VALUES (2, 'sub-1', '2026-12-12', 'WB-002', 10000, 'Signed')
            """
        )
        self.db.commit()

        rec_admin = wb_svc.get_cross_sheet_reconciliation(self.db, self.admin, period_yyyy_mm="2026-12")
        self.assertEqual(rec_admin["total_facilities"], 2)
        self.assertEqual(rec_admin["discrepancy_count"], 1)
        by_fid = {r["facility_id"]: r for r in rec_admin["rows"]}

        f1 = by_fid[1]
        self.assertEqual(f1["status"], "discrepancy")
        self.assertEqual(f1["daily_log_liters"], 30000)
        self.assertEqual(f1["waybill_log_liters"], 20000)
        self.assertEqual(f1["beneficiary_signed_pod_liters"], 15000)
        self.assertEqual(f1["daily_vs_waybill_delta_liters"], 10000)
        self.assertEqual(f1["daily_vs_pod_delta_liters"], 15000)
        f1_codes = {fl["code"] for fl in f1["flags"]}
        self.assertIn("DAILY_VS_WAYBILL_MISMATCH", f1_codes)
        self.assertIn("DAILY_VS_POD_MISMATCH", f1_codes)
        self.assertIn("WAYBILL_VS_POD_MISMATCH", f1_codes)
        self.assertIn("UNSIGNED_POD_PENDING", f1_codes)

        f2 = by_fid[2]
        self.assertEqual(f2["status"], "reconciled")
        self.assertEqual(f2["flags"], [])

        # Strict RBAC scoping
        rec_cli1 = wb_svc.get_cross_sheet_reconciliation(self.db, self.client1, period_yyyy_mm="2026-12")
        self.assertEqual([r["facility_id"] for r in rec_cli1["rows"]], [1])

        rec_ben1 = wb_svc.get_cross_sheet_reconciliation(self.db, self.ben1, period_yyyy_mm="2026-12")
        self.assertEqual([r["facility_id"] for r in rec_ben1["rows"]], [1])

        with self.assertRaises(ServiceError) as src_ctx:
            wb_svc.get_cross_sheet_reconciliation(self.db, self.source1, period_yyyy_mm="2026-12")
        self.assertEqual(src_ctx.exception.status_code, 403)

    def test_document_immutable_audit_diff_history_and_isolation(self) -> None:
        v1 = doc_svc.upload_document(
            self.db,
            self.sub1,
            tenant_slug="wac",
            entity_type="waybill",
            entity_id="wb-99",
            doc_type="pod",
            title="POD Scan WB-99",
            file_name="pod_v1.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_1,
            owner_client_id="cli-1",
            owner_subcontractor_id="sub-1",
            base_dir=self.base_dir,
        )["document"]
        v2 = doc_svc.replace_document(
            self.db,
            self.sub1,
            tenant_slug="wac",
            doc_id=v1["id"],
            reason="Uploaded sharper stamped copy",
            title="POD Scan WB-99 (Final)",
            file_name="pod_v2.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_2,
            base_dir=self.base_dir,
        )["document"]
        doc_svc.verify_document(self.db, self.client1, doc_id=v2["id"], status="verified")

        hist = doc_svc.get_document_audit_history(self.db, self.client1, doc_id=v2["id"])
        self.assertEqual(hist["entity_type"], "document")
        self.assertGreaterEqual(len(hist["history"]), 3)
        replace_entry = next(h for h in hist["history"] if h["version_before"] == 1 and h["version_after"] == 2)
        self.assertEqual(replace_entry["diff"]["file_name"]["before"], "pod_v1.pdf")
        self.assertEqual(replace_entry["diff"]["file_name"]["after"], "pod_v2.pdf")

        # Cross-party isolation: another subcontractor cannot read v2's audit diff history (403)
        other_sub = {"sub": "u-s2", "email": "sub2@fleet.ye", "role": "subcontractor_portal", "canonical_role": "subcontractor_portal", "subcontractor_id": "sub-2"}
        with self.assertRaises(ServiceError) as cross_ctx:
            doc_svc.get_document_audit_history(self.db, other_sub, doc_id=v2["id"])
        self.assertEqual(cross_ctx.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
