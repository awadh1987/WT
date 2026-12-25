"""
Phase 1 (5-Portal Upgrade) Verification Suite:
- 5 canonical portal roles + legacy alias normalization in backend/auth.py
- Scoped host-bound JWT claims & hierarchical user provisioning checks
- Normalized 5-portal tables, foreign keys, CHECK constraints & F-04/F-05/F-06/F-07 lifecycle
- Zero cross-tenant leakage between isolated tenant databases
- Client- & vendor-agnostic schema naming check
"""

from __future__ import annotations

import sqlite3
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import auth
from db_adapter import ServiceError
from test_phase1_provisioning import TENANT_SQL_PATH, _pg_to_sqlite_ddl


class TestPhase1FivePortalSchemaAndRBAC(unittest.TestCase):
    def setUp(self):
        raw_sql = TENANT_SQL_PATH.read_text(encoding="utf-8")
        self.ddl = _pg_to_sqlite_ddl(raw_sql)
        self.db_a = sqlite3.connect(":memory:")
        self.db_b = sqlite3.connect(":memory:")
        self.db_a.execute("PRAGMA foreign_keys = ON;")
        self.db_b.execute("PRAGMA foreign_keys = ON;")
        self.db_a.executescript(self.ddl)
        self.db_b.executescript(self.ddl)

    def tearDown(self):
        self.db_a.close()
        self.db_b.close()

    def test_five_portal_roles_normalization_and_scoped_jwt(self):
        expected_canonical = {
            "vendor_admin",
            "water_source_portal",
            "subcontractor_portal",
            "client_portal",
            "beneficiary_portal",
        }
        self.assertEqual(auth.CANONICAL_PORTAL_ROLES, expected_canonical)
        self.assertEqual(auth.normalize_role("wac_admin"), "vendor_admin")
        self.assertEqual(auth.normalize_role("tenant_admin"), "vendor_admin")
        self.assertEqual(auth.normalize_role("client_who"), "client_portal")
        self.assertEqual(auth.normalize_role("client"), "client_portal")
        self.assertEqual(auth.normalize_role("subcontractor"), "subcontractor_portal")
        self.assertEqual(auth.normalize_role("super_admin"), "super_admin")

        # Issue a beneficiary_portal token scoped to client & facility
        token = auth.create_host_bound_token(
            user_id="u-ben-1",
            email="receiver@site-alpha.example",
            full_name="Site Receiver",
            role="beneficiary_portal",
            tenant_id="tenant-alpha",
            tenant_slug="alpha-ops",
            host="alpha-ops.wts-ye.online",
            client_id="client-001",
            beneficiary_id=42,
        )
        claims = auth.decode_host_bound_token(token)
        self.assertEqual(claims["canonical_role"], "beneficiary_portal")
        self.assertEqual(claims["client_id"], "client-001")
        self.assertEqual(claims["beneficiary_id"], "42")

        # Verify authenticate_request_context honors canonical equivalence
        legacy_admin_tok = auth.create_host_bound_token(
            user_id="u-adm-1",
            email="admin@alpha-ops.wts-ye.online",
            full_name="Vendor Admin",
            role="wac_admin",
            tenant_id="tenant-alpha",
            tenant_slug="alpha-ops",
            host="alpha-ops.wts-ye.online",
        )
        ctx = auth.authenticate_request_context(
            method="GET",
            headers={"Authorization": f"Bearer {legacy_admin_tok}"},
            cookies=None,
            incoming_host="alpha-ops.wts-ye.online",
            tenant={"id": "tenant-alpha"},
            allowed_roles={"vendor_admin"},
        )
        self.assertEqual(ctx["canonical_role"], "vendor_admin")

        # Strict isolation: beneficiary token rejected on vendor_admin & client_portal routes
        with self.assertRaises(ServiceError) as err:
            auth.authenticate_request_context(
                method="GET",
                headers={"Authorization": f"Bearer {token}"},
                cookies=None,
                incoming_host="alpha-ops.wts-ye.online",
                tenant={"id": "tenant-alpha"},
                allowed_roles={"vendor_admin", "client_portal"},
            )
        self.assertEqual(err.exception.status_code, 403)

    def test_hierarchical_provisioning_and_party_scope_helpers(self):
        vendor_claims = {"canonical_role": "vendor_admin", "tenant_id": "t-1"}
        client_claims = {"canonical_role": "client_portal", "tenant_id": "t-1", "client_id": "c-1"}
        sub_claims = {"canonical_role": "subcontractor_portal", "tenant_id": "t-1", "subcontractor_id": "s-1"}
        src_claims = {"canonical_role": "water_source_portal", "tenant_id": "t-1", "source_id": "src-1"}
        ben_claims = {"canonical_role": "beneficiary_portal", "tenant_id": "t-1", "client_id": "c-1", "beneficiary_id": "10"}

        # Prime Vendor can provision ALL 5 portals
        for target in auth.CANONICAL_PORTAL_ROLES:
            self.assertTrue(auth.can_provision_role(vendor_claims, target))

        # Client can provision own client_portal and own beneficiary_portal ONLY
        self.assertTrue(auth.can_provision_role(client_claims, "client_portal", target_client_id="c-1"))
        self.assertTrue(auth.can_provision_role(client_claims, "beneficiary_portal", target_client_id="c-1"))
        self.assertFalse(auth.can_provision_role(client_claims, "beneficiary_portal", target_client_id="c-2"))
        self.assertFalse(auth.can_provision_role(client_claims, "subcontractor_portal", target_client_id="c-1"))
        self.assertFalse(auth.can_provision_role(client_claims, "vendor_admin", target_client_id="c-1"))

        # Subcontractor, Water Source, Beneficiary cannot provision cross-portal accounts
        self.assertFalse(auth.can_provision_role(sub_claims, "client_portal"))
        self.assertFalse(auth.can_provision_role(src_claims, "beneficiary_portal"))
        self.assertFalse(auth.can_provision_role(ben_claims, "beneficiary_portal", target_client_id="c-1"))

        # Party-scope firewall checks
        self.assertTrue(auth.has_party_scope_access(vendor_claims, resource_client_id="c-2", resource_subcontractor_id="s-9"))
        self.assertTrue(auth.has_party_scope_access(client_claims, resource_client_id="c-1"))
        self.assertFalse(auth.has_party_scope_access(client_claims, resource_client_id="c-2"))
        self.assertTrue(auth.has_party_scope_access(sub_claims, resource_subcontractor_id="s-1"))
        self.assertFalse(auth.has_party_scope_access(sub_claims, resource_subcontractor_id="s-2"))
        self.assertTrue(auth.has_party_scope_access(src_claims, resource_source_id="src-1"))
        self.assertFalse(auth.has_party_scope_access(src_claims, resource_source_id="src-2"))
        self.assertTrue(auth.has_party_scope_access(ben_claims, resource_client_id="c-1", resource_beneficiary_id=10))
        self.assertFalse(auth.has_party_scope_access(ben_claims, resource_client_id="c-1", resource_beneficiary_id=11))

    def test_five_portal_tables_lifecycle_constraints_and_isolation(self):
        tables = {
            r[0]
            for r in self.db_a.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        required_new = {
            "water_sources",
            "water_quality_tests",
            "fleet_tankers",
            "monthly_plans",
            "dispatch_trips",
            "capa_incidents",
            "bank_accounts",
            "settlement_ledger",
            "access_audit_logs",
        }
        self.assertTrue(required_new.issubset(tables))

        # Ensure schema DDL contains zero hardcoded client/vendor names in CREATE TABLE definitions
        raw_sql = TENANT_SQL_PATH.read_text(encoding="utf-8")
        new_section = raw_sql.split("5-Portal Operational & Compliance Tables")[1].split("-- Seed default branding row")[0]
        for forbidden in ("WHO", "UNICEF", "WFP", "WAC"):
            self.assertNotIn(forbidden, new_section.upper())

        # Seed minimal generic entities
        self.db_a.execute(
            "INSERT INTO lta_rates (id, rate_code, hub_fo, destination, lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate, lta_ref, is_locked) VALUES (1, 'RC-01', 'Hub A', 'Dist A', 'Hub A | Dist A', 1.0, 0.7, 0.75, 0.85, 'LTA-100', 0)"
        )
        self.db_a.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('c-1', 't-1', 'CL-A', 'Client Alpha')"
        )
        self.db_a.execute(
            "INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name) VALUES ('ct-1', 't-1', 'c-1', 'LTA-100', 'Framework Agreement')"
        )
        self.db_a.execute(
            "INSERT INTO users (id, email, password_hash, full_name, role, org_name, vendor_id) VALUES ('u-v', 'v@ex.com', 'hash', 'Prime Vendor', 'vendor_admin', 'Prime Co', 'v-1')"
        )
        self.db_a.execute(
            "INSERT INTO users (id, email, password_hash, full_name, role, org_name, client_id, created_by_user_id) VALUES ('u-c', 'c@ex.com', 'hash', 'Client Admin', 'client_portal', 'Client Alpha', 'c-1', 'u-v')"
        )
        self.db_a.execute(
            "INSERT INTO users (id, email, password_hash, full_name, role, org_name, client_id, beneficiary_id, created_by_user_id) VALUES ('u-b', 'b@ex.com', 'hash', 'Site Receiver', 'beneficiary_portal', 'Site One', 'c-1', 1, 'u-c')"
        )
        self.db_a.execute(
            "INSERT INTO health_facilities (id, client_id, contract_id, name, hub_fo, destination, lta_rate_id, monthly_liters, duration_months) VALUES (1, 'c-1', 'ct-1', 'Site One Clinic', 'Hub A', 'Dist A', 1, 100000, 12)"
        )
        self.db_a.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('s-1', 't-1', 'SUB-1', 'Fleet Partner 1')"
        )

        # Water source + baseline lab test
        self.db_a.execute(
            "INSERT INTO water_sources (id, tenant_id, vendor_id, name, code, governorate, daily_capacity_m3, cost_per_m3_usd, approval_status, is_backup) VALUES ('src-1', 't-1', 'v-1', 'Well North', 'WS-001', 'Gov A', 500, 0.85, 'approved', 0)"
        )
        self.db_a.execute(
            "INSERT INTO water_quality_tests (id, source_id, client_id, contract_id, test_type, ph, turbidity_ntu, frc_mg_l, tds, fecal_coliform_cfu, lab_name, certificate_ref, client_approval_status, client_approved_by) VALUES ('t-lab-1', 'src-1', 'c-1', 'ct-1', 'baseline', 7.2, 1.4, 0.35, 320, 0, 'National Lab', 'LAB-2026-01', 'approved', 'u-c')"
        )

        # Fleet tanker + monthly plan + dispatch trip (F-04/F-05/F-06/F-07)
        self.db_a.execute(
            "INSERT INTO fleet_tankers (id, subcontractor_id, plate_no, capacity_m3, is_backup_fleet, quarterly_f01_status, active) VALUES ('tk-1', 's-1', 'PLT-990', 20.0, 1, 'pass', 1)"
        )
        self.db_a.execute(
            "INSERT INTO monthly_plans (id, client_id, contract_id, beneficiary_id, month_yyyy_mm, target_liters, approved_source_id, assigned_subcontractor_id, status) VALUES ('pl-1', 'c-1', 'ct-1', 1, '2026-04', 100000, 'src-1', 's-1', 'approved')"
        )
        self.db_a.execute(
            """INSERT INTO dispatch_trips (
                id, waybill_no, client_waybill_ref, sub_job_ref, plan_id,
                source_id, subcontractor_id, tanker_id, beneficiary_id, client_id, contract_id,
                driver_name, f04_ok, volume_loaded_l, chlorine_method, chlorine_dosage_g,
                contact_time_minutes, source_frc_mg_l, source_turbidity_ntu,
                top_hatch_seal_id, discharge_valve_seal_id, seals_intact,
                delivery_frc_mg_l, delivery_turbidity_ntu, taste_ok, visual_ok, smell_ok,
                volume_received_l, beneficiary_status, status,
                client_invoice_green_light, subcontractor_payout_status
            ) VALUES (
                'tr-1', 'WB-001', 'CL-WB-001', 'JOB-001', 'pl-1',
                'src-1', 's-1', 'tk-1', 1, 'c-1', 'ct-1',
                'Driver A', 1, 20000, '65pct_calcium_hypochlorite', 30.8,
                35, 0.45, 1.2, 'TOP-101', 'VAL-202', 1,
                0.35, 1.5, 1, 1, 1,
                20000, 'confirmed', 'confirmed',
                'green_lit', 'verified'
            )"""
        )

        # CAPA incident, bank accounts, settlement ledger, access audit log
        self.db_a.execute(
            "INSERT INTO capa_incidents (id, trip_id, source_id, tanker_id, incident_type, severity, sla_hours, status) VALUES ('cp-1', 'tr-1', 'src-1', 'tk-1', 'water_quality', 'high', 48, 'open')"
        )
        self.db_a.execute(
            "INSERT INTO bank_accounts (id, tenant_id, owner_type, owner_id, bank_name, account_name, account_number, currency, is_primary) VALUES ('ba-v', 't-1', 'vendor', 'v-1', 'Intl Bank', 'Prime Vendor AR', '100-AR', 'USD', 1)"
        )
        self.db_a.execute(
            "INSERT INTO bank_accounts (id, tenant_id, owner_type, owner_id, bank_name, account_name, account_number, currency, is_primary) VALUES ('ba-s', 't-1', 'subcontractor', 's-1', 'Local Bank', 'Fleet Partner AP', '200-AP', 'USD', 1)"
        )
        self.db_a.execute(
            "INSERT INTO settlement_ledger (id, tenant_id, trip_id, client_id, subcontractor_id, vendor_bank_account_id, subcontractor_bank_account_id, client_amount_usd, subcontractor_amount_usd, gross_margin_usd, client_invoice_green_light, subcontractor_payout_status) VALUES ('sl-1', 't-1', 'tr-1', 'c-1', 's-1', 'ba-v', 'ba-s', 200.0, 140.0, 60.0, 'green_lit', 'verified')"
        )
        self.db_a.execute(
            "INSERT INTO access_audit_logs (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, target_role, outcome) VALUES ('al-1', 't-1', 'u-c', 'client_portal', 'user.create', 'user', 'u-b', 'beneficiary_portal', 'allowed')"
        )

        # Cross-tenant isolation check
        self.assertEqual(self.db_a.execute("SELECT COUNT(*) FROM dispatch_trips").fetchone()[0], 1)
        self.assertEqual(self.db_b.execute("SELECT COUNT(*) FROM dispatch_trips").fetchone()[0], 0)
        self.assertEqual(self.db_b.execute("SELECT COUNT(*) FROM water_sources").fetchone()[0], 0)
        self.assertEqual(self.db_b.execute("SELECT COUNT(*) FROM access_audit_logs").fetchone()[0], 0)

        # Enum CHECK constraints enforce strict values
        bad_inserts = [
            "INSERT INTO users (id, email, password_hash, full_name, role, org_name) VALUES ('bad-u', 'x@y.com', 'h', 'X', 'invalid_role', 'Org')",
            "INSERT INTO water_sources (id, tenant_id, vendor_id, name, code, governorate, approval_status) VALUES ('bad-ws', 't-1', 'v-1', 'Bad', 'WS-BAD', 'Gov', 'open')",
            "INSERT INTO fleet_tankers (id, subcontractor_id, plate_no, capacity_m3, quarterly_f01_status) VALUES ('bad-tk', 's-1', 'BAD-1', 10, 'pending')",
            "INSERT INTO capa_incidents (id, incident_type, severity) VALUES ('bad-cp', 'unknown', 'high')",
            "INSERT INTO settlement_ledger (id, tenant_id, client_id, subcontractor_id, client_invoice_green_light) VALUES ('bad-sl', 't-1', 'c-1', 's-1', 'unpaid')",
        ]
        for sql in bad_inserts:
            with self.assertRaises(sqlite3.IntegrityError, msg=f"Should reject invalid enum: {sql}"):
                self.db_a.execute(sql)


if __name__ == "__main__":
    unittest.main()
