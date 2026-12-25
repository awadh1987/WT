"""
Phase 2 (5-Portal Upgrade) Verification Suite:
- Full happy path across all 5 portals (Source Test -> Client Approval -> Dispatch ->
  Sub F-04/F-05/Proof -> Sub Payout Verification -> Beneficiary Confirmation ->
  Client Green Light -> AR/AP Settlement)
- Zero-knowledge DTO firewall & IDOR denial tests (with access_audit_logs verification)
- Hard compliance gate rejections (source approval, F-01/sterilization, SOP-01 contact time,
  auto-CAPA + isolation on bad FRC/turbidity/broken seals, dual settlement gates)
- SOP-01 chlorination calculator across 10/15/20 m3 and all product types
"""

from __future__ import annotations

import sqlite3
import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import auth
import wts_five_portal_service as wts
from db_adapter import DBAdapter, ServiceError
from test_phase1_provisioning import TENANT_SQL_PATH, _pg_to_sqlite_ddl


CLIENT_FORBIDDEN_KEYS = {
    "subcontractor_id",
    "subcontractor_name",
    "vendor_code",
    "sub_job_ref",
    "tanker_id",
    "plate_no",
    "driver_name",
    "driver_phone",
    "source_id",
    "source_name",
    "owner_name",
    "owner_phone",
    "cost_per_m3_usd",
    "cost_rate_usd",
    "subcontractor_payout_status",
    "gross_margin_usd",
    "margin_usd",
}

SUB_FORBIDDEN_KEYS = {
    "client_id",
    "client_name",
    "client_code",
    "contract_id",
    "contract_ref",
    "client_waybill_ref",
    "client_unit_rate_usd",
    "client_invoice_green_light",
    "beneficiary_name",
    "gross_margin_usd",
    "margin_usd",
}

BENEFICIARY_FORBIDDEN_KEYS = {
    "subcontractor_id",
    "subcontractor_name",
    "sub_job_ref",
    "tanker_id",
    "plate_no",
    "driver_name",
    "driver_phone",
    "source_id",
    "owner_name",
    "cost_per_m3_usd",
    "cost_rate_usd",
    "client_unit_rate_usd",
    "client_invoice_green_light",
    "subcontractor_payout_status",
    "gross_margin_usd",
    "margin_usd",
}


class TestPhase2FivePortalFirewallsAndGates(unittest.TestCase):
    def setUp(self):
        raw_sql = TENANT_SQL_PATH.read_text(encoding="utf-8")
        self.conn = sqlite3.connect(":memory:")
        self.conn.execute("PRAGMA foreign_keys = ON;")
        self.conn.executescript(_pg_to_sqlite_ddl(raw_sql))
        self.db = DBAdapter(self.conn)
        self.tenant_id = "tenant-alpha"
        self.vendor_id = "vendor-prime-1"

        # Seed two isolated clients, two subcontractors, and two facilities
        self.db.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('c-1', :t, 'CL-A', 'Client Alpha')",
            {"t": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('c-2', :t, 'CL-B', 'Client Beta')",
            {"t": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name) VALUES ('ct-1', :t, 'c-1', 'LTA-A1', 'Agreement A')",
            {"t": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name) VALUES ('ct-2', :t, 'c-2', 'LTA-B1', 'Agreement B')",
            {"t": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('s-1', :t, 'SUB-A', 'Fleet A')",
            {"t": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('s-2', :t, 'SUB-B', 'Fleet B')",
            {"t": self.tenant_id},
        )
        self.db.execute(
            "INSERT INTO lta_rates (id, rate_code, hub_fo, destination, lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate, lta_ref, is_locked) VALUES (1, 'RC-01', 'Hub A', 'Dist A', 'Hub A | Dist A', 1.0, 0.7, 0.75, 0.85, 'LTA-A1', 0)"
        )
        self.db.execute(
            "INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, governorate, district, destination, lta_rate_id, monthly_liters, duration_months) VALUES (1, 'c-1', 'ct-1', 'Site One', 'Hub A', 'Gov A', 'Dist A', 'Dist A', 1, 200000, 12)"
        )
        self.db.execute(
            "INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, governorate, district, destination, lta_rate_id, monthly_liters, duration_months) VALUES (2, 'c-2', 'ct-2', 'Site Two', 'Hub B', 'Gov B', 'Dist B', 'Dist B', 1, 150000, 12)"
        )
        # Seed users matching actor IDs for FK references
        for uid, email, role, cid, sid, src_id, ben_id in [
            ("u-vendor", "v@ex.com", "vendor_admin", None, None, None, None),
            ("u-client-1", "c1@ex.com", "client_portal", "c-1", None, None, None),
            ("u-client-2", "c2@ex.com", "client_portal", "c-2", None, None, None),
            ("u-sub-1", "s1@ex.com", "subcontractor_portal", None, "s-1", None, None),
            ("u-sub-2", "s2@ex.com", "subcontractor_portal", None, "s-2", None, None),
            ("u-src-1", "src1@ex.com", "water_source_portal", None, None, "src-1", None),
            ("u-ben-1", "b1@ex.com", "beneficiary_portal", "c-1", None, None, 1),
        ]:
            self.db.execute(
                """
                INSERT INTO users (id, email, password_hash, full_name, role, org_name, client_id, subcontractor_id, source_id, beneficiary_id)
                VALUES (:id, :email, 'hash', :id, :role, 'Org', :cid, :sid, :src_id, :ben_id)
                """,
                {"id": uid, "email": email, "role": role, "cid": cid, "sid": sid, "src_id": src_id, "ben_id": ben_id},
            )
        self.db.commit()

        self.vendor_actor = {"sub": "u-vendor", "role": "vendor_admin", "canonical_role": "vendor_admin", "vendor_id": self.vendor_id}
        self.client1_actor = {"sub": "u-client-1", "role": "client_portal", "canonical_role": "client_portal", "client_id": "c-1"}
        self.client2_actor = {"sub": "u-client-2", "role": "client_portal", "canonical_role": "client_portal", "client_id": "c-2"}
        self.sub1_actor = {"sub": "u-sub-1", "role": "subcontractor_portal", "canonical_role": "subcontractor_portal", "subcontractor_id": "s-1"}
        self.sub2_actor = {"sub": "u-sub-2", "role": "subcontractor_portal", "canonical_role": "subcontractor_portal", "subcontractor_id": "s-2"}
        self.src1_actor = {"sub": "u-src-1", "role": "water_source_portal", "canonical_role": "water_source_portal", "source_id": "src-1"}
        self.ben1_actor = {"sub": "u-ben-1", "role": "beneficiary_portal", "canonical_role": "beneficiary_portal", "client_id": "c-1", "beneficiary_id": "1"}

    def tearDown(self):
        self.conn.close()

    def _seed_approved_source_and_tanker(self):
        future = (date.today() + timedelta(days=90)).isoformat()
        src = wts.create_water_source(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            payload={
                "id": "src-1",
                "name": "Borehole North",
                "code": "WS-N1",
                "governorate": "Gov A",
                "owner_name": "Private Owner X",
                "owner_phone": "+967-770000001",
                "daily_capacity_m3": 400,
                "cost_per_m3_usd": 0.75,
            },
        )
        test = wts.submit_water_quality_test(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.src1_actor,
            payload={
                "source_id": src["id"],
                "client_id": "c-1",
                "contract_id": "ct-1",
                "test_type": "baseline",
                "ph": 7.2,
                "turbidity_ntu": 1.1,
                "frc_mg_l": 0.35,
                "tds": 290,
                "fecal_coliform_cfu": 0,
                "lab_name": "National Reference Lab",
                "certificate_ref": "LAB-001",
                "expires_at": future,
            },
        )
        wts.review_water_quality_test(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.client1_actor,
            test_id=test["id"],
            decision="approved",
        )
        tk = wts.register_fleet_tanker(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.sub1_actor,
            payload={
                "id": "tk-1",
                "subcontractor_id": "s-1",
                "plate_no": "PLT-100",
                "capacity_m3": 20.0,
                "quarterly_f01_status": "pass",
                "quarterly_f01_due": future,
                "next_sterilization_due": future,
            },
        )
        return src, test, tk

    def test_sop01_chlorination_calculator(self):
        res_65 = wts.calculate_chlorination_dosage(volume_m3=20, product="65pct_calcium_hypochlorite", target_dose_mg_l=1.0)
        self.assertEqual(res_65["minimum_contact_time_minutes"], 30)
        self.assertEqual(res_65["calculation"]["required_amount"], 30.77)
        self.assertEqual([r["volume_m3"] for r in res_65["reference_table"]], [10.0, 15.0, 20.0])

        res_70 = wts.calculate_chlorination_dosage(volume_m3=15, product="70%", target_dose_mg_l=1.0)
        self.assertEqual(res_70["calculation"]["required_amount"], 21.43)

        res_tab = wts.calculate_chlorination_dosage(volume_m3=10, product="1.67g", target_dose_mg_l=1.0)
        self.assertEqual(res_tab["calculation"]["unit"], "tablets")
        self.assertEqual(res_tab["calculation"]["required_amount"], 10.0)

        res_sol = wts.calculate_chlorination_dosage(volume_m3=10, product="1% ", target_dose_mg_l=1.0)
        self.assertEqual(res_sol["calculation"]["unit"], "mL")
        self.assertEqual(res_sol["calculation"]["required_amount"], 1000.0)

    def test_full_five_portal_happy_path_and_zero_knowledge_projections(self):
        src, _, tk = self._seed_approved_source_and_tanker()

        # Bank accounts (vendor AR + subcontractor AP)
        wts.create_bank_account(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            payload={"owner_type": "vendor", "owner_id": self.vendor_id, "bank_name": "AR Bank", "account_name": "Prime AR", "account_number": "AR-1"},
        )
        wts.create_bank_account(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.sub1_actor,
            payload={"owner_type": "subcontractor", "owner_id": "s-1", "bank_name": "AP Bank", "account_name": "Fleet A AP", "account_number": "AP-1"},
        )

        # Client 1 provisions a new Beneficiary user strictly within own client_id
        new_ben = wts.create_portal_user(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.client1_actor,
            payload={
                "email": "nurse@site1.example",
                "full_name": "Site Nurse",
                "role": "beneficiary_portal",
                "org_name": "Site One",
                "password": "StrongPassword#2026",
                "beneficiary_id": 1,
            },
        )
        self.assertEqual(new_ben["client_id"], "c-1")
        self.assertEqual(new_ben["canonical_role"], "beneficiary_portal")

        # Vendor creates dispatch trip
        trip = wts.create_dispatch_trip(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            payload={
                "source_id": src["id"],
                "subcontractor_id": "s-1",
                "tanker_id": tk["id"],
                "client_id": "c-1",
                "contract_id": "ct-1",
                "beneficiary_id": 1,
                "driver_name": "Driver One",
                "driver_phone": "+967-770000009",
            },
        )

        # Subcontractor submits F-04/F-05 + delivery proof
        in_transit = wts.submit_trip_f04_f05(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.sub1_actor,
            trip_id=trip["id"],
            payload={
                "f04_ok": True,
                "volume_loaded_l": 20000,
                "chlorine_method": "65pct_calcium_hypochlorite",
                "chlorine_dosage_g": 30.8,
                "contact_time_minutes": 35,
                "source_frc_mg_l": 0.4,
                "source_turbidity_ntu": 1.0,
                "top_hatch_seal_id": "TH-100",
                "discharge_valve_seal_id": "DV-200",
            },
        )
        self.assertEqual(in_transit["status"], "in_transit")

        pending_ben = wts.submit_subcontractor_delivery_proof(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.sub1_actor,
            trip_id=trip["id"],
            payload={"volume_received_l": 20000},
        )
        self.assertEqual(pending_ben["status"], "delivered_pending_beneficiary")

        # Verify DTO firewall projections across ALL 4 external portals
        client_view = wts.get_dispatch_trip(self.db, tenant_id=self.tenant_id, actor=self.client1_actor, trip_id=trip["id"])
        self.assertEqual(CLIENT_FORBIDDEN_KEYS & set(client_view.keys()), set())
        self.assertEqual(client_view["carrier_label"], "Vendor Fleet")

        sub_view = wts.get_dispatch_trip(self.db, tenant_id=self.tenant_id, actor=self.sub1_actor, trip_id=trip["id"])
        self.assertEqual(SUB_FORBIDDEN_KEYS & set(sub_view.keys()), set())
        self.assertEqual(sub_view["drop_point_code"], "SITE-1")

        ben_view = wts.get_dispatch_trip(self.db, tenant_id=self.tenant_id, actor=self.ben1_actor, trip_id=trip["id"])
        self.assertEqual(BENEFICIARY_FORBIDDEN_KEYS & set(ben_view.keys()), set())

        src_view = wts.get_dispatch_trip(self.db, tenant_id=self.tenant_id, actor=self.src1_actor, trip_id=trip["id"])
        self.assertNotIn("client_id", src_view)
        self.assertNotIn("subcontractor_id", src_view)

        # Vendor verifies subcontractor payout eligibility
        wts.verify_subcontractor_payout(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            trip_id=trip["id"],
            payload={"subcontractor_amount_usd": 140.0},
        )

        # Beneficiary confirms clean delivery
        confirmed = wts.submit_beneficiary_verification(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.ben1_actor,
            trip_id=trip["id"],
            payload={
                "beneficiary_status": "confirmed",
                "seals_intact": True,
                "delivery_frc_mg_l": 0.35,
                "delivery_turbidity_ntu": 1.2,
                "taste_ok": True,
                "visual_ok": True,
                "smell_ok": True,
                "volume_received_l": 20000,
            },
        )
        self.assertEqual(confirmed["status"], "confirmed")

        # Client grants Green Light
        gl = wts.grant_client_invoice_green_light(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.client1_actor,
            trip_id=trip["id"],
            payload={"client_amount_usd": 200.0},
        )
        self.assertEqual(gl["client_invoice_green_light"], "green_lit")
        self.assertNotIn("subcontractor_amount_usd", gl)
        self.assertNotIn("gross_margin_usd", gl)

        # Vendor completes AR + AP settlement
        wts.settle_trip_ar_ap(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor, trip_id=trip["id"], payload={"action": "mark_client_invoiced", "reference_no": "INV-001"})
        wts.settle_trip_ar_ap(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor, trip_id=trip["id"], payload={"action": "mark_client_paid", "reference_no": "WIRE-AR-1"})
        final_ledger = wts.settle_trip_ar_ap(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor, trip_id=trip["id"], payload={"action": "mark_sub_paid", "reference_no": "WIRE-AP-1"})
        self.assertEqual(final_ledger["client_invoice_green_light"], "paid")
        self.assertEqual(final_ledger["subcontractor_payout_status"], "paid")
        self.assertEqual(final_ledger["gross_margin_usd"], 60.0)

    def test_negative_idor_firewalls_and_audit_logging(self):
        src, _, tk = self._seed_approved_source_and_tanker()
        trip = wts.create_dispatch_trip(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            payload={
                "source_id": src["id"],
                "subcontractor_id": "s-1",
                "tanker_id": tk["id"],
                "client_id": "c-1",
                "beneficiary_id": 1,
                "driver_name": "Driver One",
            },
        )

        # Client 1 cannot create Beneficiary user for Client 2's facility
        with self.assertRaises(ServiceError) as err1:
            wts.create_portal_user(
                self.db,
                tenant_id=self.tenant_id,
                actor=self.client1_actor,
                payload={
                    "email": "cross@site2.example",
                    "full_name": "Wrong Site",
                    "role": "beneficiary_portal",
                    "org_name": "Site Two",
                    "password": "StrongPassword#2026",
                    "beneficiary_id": 2,
                },
            )
        self.assertEqual(err1.exception.status_code, 403)

        # Client 2 cannot read Client 1's trip (returns 404 to hide existence)
        with self.assertRaises(ServiceError) as err2:
            wts.get_dispatch_trip(self.db, tenant_id=self.tenant_id, actor=self.client2_actor, trip_id=trip["id"])
        self.assertEqual(err2.exception.status_code, 404)

        # Subcontractor 2 cannot read Subcontractor 1's trip
        with self.assertRaises(ServiceError) as err3:
            wts.get_dispatch_trip(self.db, tenant_id=self.tenant_id, actor=self.sub2_actor, trip_id=trip["id"])
        self.assertEqual(err3.exception.status_code, 404)

        # Beneficiary cannot list bank accounts or water sources
        with self.assertRaises(ServiceError) as err4:
            wts.list_bank_accounts(self.db, tenant_id=self.tenant_id, actor=self.ben1_actor)
        self.assertEqual(err4.exception.status_code, 403)

        with self.assertRaises(ServiceError) as err5:
            wts.list_water_sources(self.db, tenant_id=self.tenant_id, actor=self.ben1_actor)
        self.assertEqual(err5.exception.status_code, 403)

        # Water source cannot read settlement ledger
        with self.assertRaises(ServiceError) as err6:
            wts.list_settlement_ledger(self.db, tenant_id=self.tenant_id, actor=self.src1_actor)
        self.assertEqual(err6.exception.status_code, 403)

        # All 6 denials must be recorded in access_audit_logs
        denied_logs = wts.list_access_audit_logs(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor, outcome="denied")
        self.assertGreaterEqual(len(denied_logs), 6)

    def test_compliance_gates_and_auto_capa_isolation(self):
        # 1. Unapproved source blocks dispatch
        raw_src = wts.create_water_source(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            payload={"id": "src-unapp", "name": "Pending Well", "code": "WS-U1", "governorate": "Gov A"},
        )
        expired_tk = wts.register_fleet_tanker(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.sub1_actor,
            payload={"id": "tk-exp", "subcontractor_id": "s-1", "plate_no": "EXP-1", "capacity_m3": 15, "quarterly_f01_status": "expired"},
        )
        with self.assertRaises(ServiceError) as e_src:
            wts.create_dispatch_trip(
                self.db,
                tenant_id=self.tenant_id,
                actor=self.vendor_actor,
                payload={"source_id": raw_src["id"], "subcontractor_id": "s-1", "tanker_id": expired_tk["id"], "client_id": "c-1", "beneficiary_id": 1, "driver_name": "D"},
            )
        self.assertEqual(e_src.exception.status_code, 409)

        # 2. Approved source + expired F-01 tanker still blocks dispatch
        src, _, good_tk = self._seed_approved_source_and_tanker()
        with self.assertRaises(ServiceError) as e_f01:
            wts.create_dispatch_trip(
                self.db,
                tenant_id=self.tenant_id,
                actor=self.vendor_actor,
                payload={"source_id": src["id"], "subcontractor_id": "s-1", "tanker_id": expired_tk["id"], "client_id": "c-1", "beneficiary_id": 1, "driver_name": "D"},
            )
        self.assertEqual(e_f01.exception.status_code, 409)

        # 3. Valid dispatch -> contact time < 30 min blocked
        trip = wts.create_dispatch_trip(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor_actor,
            payload={"source_id": src["id"], "subcontractor_id": "s-1", "tanker_id": good_tk["id"], "client_id": "c-1", "beneficiary_id": 1, "driver_name": "D"},
        )
        with self.assertRaises(ServiceError) as e_ct:
            wts.submit_trip_f04_f05(
                self.db,
                tenant_id=self.tenant_id,
                actor=self.sub1_actor,
                trip_id=trip["id"],
                payload={"f04_ok": True, "volume_loaded_l": 15000, "chlorine_method": "65pct", "chlorine_dosage_g": 23, "contact_time_minutes": 10, "top_hatch_seal_id": "T1", "discharge_valve_seal_id": "D1"},
            )
        self.assertEqual(e_ct.exception.status_code, 409)

        # 4. Invoicing before green light blocked & green light before beneficiary confirmation blocked
        with self.assertRaises(ServiceError) as e_gl:
            wts.grant_client_invoice_green_light(self.db, tenant_id=self.tenant_id, actor=self.client1_actor, trip_id=trip["id"], payload={})
        self.assertEqual(e_gl.exception.status_code, 409)

        with self.assertRaises(ServiceError) as e_inv:
            wts.settle_trip_ar_ap(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor, trip_id=trip["id"], payload={"action": "mark_client_invoiced"})
        self.assertEqual(e_inv.exception.status_code, 409)

        # 5. Valid F-05 -> proof -> beneficiary reports broken seal & bad FRC -> auto-CAPA + tanker isolated
        wts.submit_trip_f04_f05(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.sub1_actor,
            trip_id=trip["id"],
            payload={"f04_ok": True, "volume_loaded_l": 15000, "chlorine_method": "65pct", "chlorine_dosage_g": 23, "contact_time_minutes": 35, "source_frc_mg_l": 0.4, "source_turbidity_ntu": 1.0, "top_hatch_seal_id": "T1", "discharge_valve_seal_id": "D1"},
        )
        wts.submit_subcontractor_delivery_proof(self.db, tenant_id=self.tenant_id, actor=self.sub1_actor, trip_id=trip["id"], payload={})

        # Payout verification blocked without bank account
        with self.assertRaises(ServiceError) as e_bank:
            wts.verify_subcontractor_payout(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor, trip_id=trip["id"], payload={"subcontractor_amount_usd": 100})
        self.assertEqual(e_bank.exception.status_code, 409)

        res = wts.submit_beneficiary_verification(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.ben1_actor,
            trip_id=trip["id"],
            payload={"beneficiary_status": "confirmed", "seals_intact": False, "delivery_frc_mg_l": 0.05, "delivery_turbidity_ntu": 6.2},
        )
        self.assertEqual(res["status"], "rejected")
        self.assertEqual(res["beneficiary_status"], "rejected")

        capas = wts.list_capa_incidents(self.db, tenant_id=self.tenant_id, actor=self.vendor_actor)
        self.assertTrue(any(c["trip_id"] == trip["id"] and c["severity"] == "high" and c["sla_hours"] == 48 for c in capas))

        tk_after = self.db.fetch_one("SELECT quarterly_f01_status FROM fleet_tankers WHERE id = :id", {"id": good_tk["id"]})
        self.assertEqual(tk_after["quarterly_f01_status"], "fail")


if __name__ == "__main__":
    unittest.main()
