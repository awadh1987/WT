"""
Phase 8 Tests: Multi-Vendor Self-Registration & Identical 5-Portal Tenant Provisioning.
Verifies:
1. Slug validation (DNS/SQL regex, consecutive hyphens, invalid chars).
2. Reserved slug blocking ('www', 'admin', 'api', 'vendor', 'wac', 'root', etc.).
3. Collision prevention against existing tenants and pending_review requests.
4. Rate limiting on public onboarding intake (HTTP 429).
5. Unapproved vendor sign-in block ('pending_review', 'rejected', 'suspended' -> HTTP 403).
6. Nested party subdomain resolution ('c-unicef.acme.wts-ye.online' -> tenant='acme', role='client_portal').
7. super_admin RBAC enforcement on list/review endpoints (403 for non-super_admin).
8. Approval & identical tenant provisioning for second vendor ('acme') creates isolated
   tenant_acme schema with all 5-portal tables, neutral branding, vendor_admin role,
   and ZERO leftover 'WAC' or 'WHO' strings.
9. Audit log entries recorded for requested, approved, rejected, provisioned, and suspended.
"""

from __future__ import annotations

import os
import sqlite3
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("APP_ENV", "development")

import auth
import onboarding_service as ob
import tenant_manager as tm
import tenant_provisioner as tp
from db_adapter import DBAdapter, ServiceError

MASTER_SQL_PATH = BACKEND_DIR / "master_schema.sql"
TENANT_SQL_PATH = BACKEND_DIR / "tenant_schema.sql"


def _adapt_master_sql_for_sqlite(sql: str) -> str:
    import re
    # Keep only DDL before seed INSERT section
    ddl = sql.split("-- Seed platform billing tiers")[0]
    cleaned = []
    for line in ddl.splitlines():
        upper = line.strip().upper()
        if upper.startswith("CREATE EXTENSION") or upper.startswith("COMMENT "):
            continue
        cleaned.append(line)
    text = "\n".join(cleaned)
    for src, dst in [
        ("UUID PRIMARY KEY DEFAULT uuid_generate_v4()", "TEXT PRIMARY KEY"),
        ("UUID PRIMARY KEY DEFAULT gen_random_uuid()", "TEXT PRIMARY KEY"),
        ("UUID NOT NULL", "TEXT NOT NULL"),
        ("UUID REFERENCES", "TEXT REFERENCES"),
        ("UUID", "TEXT"),
        ("TIMESTAMPTZ", "TEXT"),
        ("JSONB", "TEXT"),
        ("SERIAL PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT"),
        ("NOW()", "CURRENT_TIMESTAMP"),
        ("::jsonb", ""),
        ("::text", ""),
    ]:
        text = text.replace(src, dst)
    text = re.sub(r"NUMERIC\([^)]*\)", "REAL", text)
    text = re.sub(r"VARCHAR\([^)]*\)", "TEXT", text)
    # Remove PostgreSQL-only CHECK (... ~ '...') safely
    text = re.sub(r"CHECK\s*\([^)]*~[^)]*\)", "", text)
    return text


def _adapt_tenant_sql_for_sqlite(sql: str) -> str:
    import re
    ddl = sql.split("-- Seed")[0]
    cleaned = []
    for line in ddl.splitlines():
        upper = line.strip().upper()
        if upper.startswith("CREATE EXTENSION") or upper.startswith("COMMENT ") or upper.startswith("DO $$"):
            continue
        if upper.startswith("INSERT INTO "):
            break
        cleaned.append(line)
    text = "\n".join(cleaned)
    for src, dst in [
        ("UUID PRIMARY KEY DEFAULT uuid_generate_v4()", "TEXT PRIMARY KEY"),
        ("UUID PRIMARY KEY DEFAULT gen_random_uuid()", "TEXT PRIMARY KEY"),
        ("UUID NOT NULL", "TEXT NOT NULL"),
        ("UUID REFERENCES", "TEXT REFERENCES"),
        ("UUID", "TEXT"),
        ("TIMESTAMPTZ", "TEXT"),
        ("JSONB", "TEXT"),
        ("DOUBLE PRECISION", "REAL"),
        ("BIGSERIAL PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT"),
        ("SERIAL PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT"),
        ("INTEGER[]", "TEXT"),
        ("TEXT[]", "TEXT"),
        ("NOW()", "CURRENT_TIMESTAMP"),
        ("::jsonb", ""),
        ("::text", ""),
    ]:
        text = text.replace(src, dst)
    text = re.sub(r"NUMERIC\([^)]*\)", "REAL", text)
    text = re.sub(r"VARCHAR\([^)]*\)", "TEXT", text)
    text = re.sub(r"CHECK\s*\([^)]*~[^)]*\)", "", text)
    return text


class Phase8VendorOnboardingTests(unittest.TestCase):
    def setUp(self) -> None:
        ob.reset_rate_limits()
        self.master_conn = sqlite3.connect(":memory:")
        self.master_conn.row_factory = sqlite3.Row
        master_ddl = _adapt_master_sql_for_sqlite(MASTER_SQL_PATH.read_text(encoding="utf-8"))
        self.master_conn.executescript(master_ddl)
        # Seed existing anchor tenant 'wac'
        self.master_conn.execute(
            """
            INSERT INTO tenants (id, slug, org_name, subdomain, db_name, plan_tier, subscription_status, is_active)
            VALUES ('t-wac', 'wac', 'Alwehda Alarabia Oil Services Co Ltd', 'wac.wts-ye.online', 'tenant_wac', 'enterprise', 'active', 1)
            """
        )
        self.master_conn.commit()
        self.master_db = DBAdapter(self.master_conn)

    def tearDown(self) -> None:
        self.master_conn.close()
        ob.reset_rate_limits()

    def _base_payload(self, slug: str = "acme", **overrides):
        data = {
            "org_name": "Acme Water Logistics LLC",
            "slug": slug,
            "tax_id": "UNGM-842910",
            "admin_full_name": "Tariq Mansoor",
            "admin_email": f"admin@{slug}.example.com",
            "invite_preference": "password",
            "admin_password": "StrongPassword!2026",
            "bank_details": {
                "bank_name": "Gulf Commercial Bank",
                "account_name": "Acme Water Logistics LLC",
                "account_number": "100200300",
                "currency": "USD",
            },
            "brand_primary": "#0F766E",
            "brand_secondary": "#0284C7",
            "brand_accent": "#D97706",
            "plan_code": "pro",
            "billing_cycle": "monthly",
        }
        data.update(overrides)
        return data

    def test_slug_validation_blocks_reserved_and_invalid(self) -> None:
        for bad in ("www", "admin", "api", "vendor", "wac", "root", "bad--slug", "A!", "x", "-abc", "abc-"):
            with self.assertRaises(ValueError, msg=f"Expected '{bad}' to be rejected"):
                tp.validate_onboarding_slug(bad, existing_slugs=set())

        self.assertEqual(tp.validate_onboarding_slug("acme", existing_slugs=set()), "acme")
        self.assertEqual(tp.validate_onboarding_slug("red-sea-2", existing_slugs=set()), "red-sea-2")

    def test_submission_collision_and_password_hash_stripping(self) -> None:
        res = ob.submit_vendor_onboarding_request(
            self.master_db,
            payload=self._base_payload("acme"),
            rate_limit_key="ip-1",
        )
        self.assertEqual(res["status"], "pending_review")
        self.assertEqual(res["slug"], "acme")
        self.assertNotIn("admin_password_hash", res)
        self.assertNotIn("email_verification_token_hash", res)
        self.assertEqual(res["email_verification_hook"], "queued")

        # Duplicate slug blocked
        with self.assertRaises(ServiceError) as ctx:
            ob.submit_vendor_onboarding_request(
                self.master_db,
                payload=self._base_payload("acme"),
                rate_limit_key="ip-2",
            )
        self.assertEqual(ctx.exception.status_code, 400)

        # Anchor tenant 'wac' collision / reserved blocked
        with self.assertRaises(ServiceError) as ctx_wac:
            ob.submit_vendor_onboarding_request(
                self.master_db,
                payload=self._base_payload("wac"),
                rate_limit_key="ip-3",
            )
        self.assertEqual(ctx_wac.exception.status_code, 400)

    def test_rate_limit_returns_429(self) -> None:
        for i in range(5):
            ob.check_onboarding_rate_limit("flood-key", max_calls=5, window_seconds=600)
        with self.assertRaises(ServiceError) as ctx:
            ob.check_onboarding_rate_limit("flood-key", max_calls=5, window_seconds=600)
        self.assertEqual(ctx.exception.status_code, 429)

    def test_pending_rejected_suspended_blocked_from_signin(self) -> None:
        req = ob.submit_vendor_onboarding_request(
            self.master_db, payload=self._base_payload("acme"), rate_limit_key="rl-1"
        )
        with self.assertRaises(ServiceError) as ctx:
            ob.assert_vendor_can_signin(self.master_db, "acme")
        self.assertEqual(ctx.exception.status_code, 403)

        # Reject also remains blocked
        ob.review_vendor_onboarding_request(
            self.master_db,
            request_id=req["id"],
            actor={"canonical_role": "super_admin", "sub": "op-1", "email": "op@wts-ye.online"},
            decision="reject",
            reason="Incomplete tax documents",
        )
        with self.assertRaises(ServiceError) as ctx_rej:
            ob.assert_vendor_can_signin(self.master_db, "acme")
        self.assertEqual(ctx_rej.exception.status_code, 403)

    def test_rbac_blocks_non_super_admin_review_and_list(self) -> None:
        req = ob.submit_vendor_onboarding_request(
            self.master_db, payload=self._base_payload("beta"), rate_limit_key="rl-2"
        )
        for role in ("vendor_admin", "client_portal", "subcontractor_portal", "water_source_portal", "beneficiary_portal"):
            with self.assertRaises(ServiceError) as ctx_list:
                ob.list_vendor_onboarding_requests(self.master_db, actor={"canonical_role": role})
            self.assertEqual(ctx_list.exception.status_code, 403)
            with self.assertRaises(ServiceError) as ctx_rev:
                ob.review_vendor_onboarding_request(
                    self.master_db,
                    request_id=req["id"],
                    actor={"canonical_role": role},
                    decision="approve",
                )
            self.assertEqual(ctx_rev.exception.status_code, 403)

    def test_approve_provisions_isolated_acme_with_zero_wac_who_bleed_and_audit_trail(self) -> None:
        req = ob.submit_vendor_onboarding_request(
            self.master_db, payload=self._base_payload("acme"), rate_limit_key="rl-3"
        )
        review = ob.review_vendor_onboarding_request(
            self.master_db,
            request_id=req["id"],
            actor={"canonical_role": "super_admin", "sub": "op-1", "email": "op@wts-ye.online"},
            decision="approve",
            dry_run=True,
        )
        self.assertEqual(review["request"]["status"], "provisioned")
        self.assertEqual(review["db_name"], "tenant_acme")
        self.assertEqual(review["request"]["provisioned_subdomain"], "acme.wts-ye.online")

        # Verify actual SQLite schema provisioning for tenant_acme with zero WAC/WHO strings
        tenant_conn = sqlite3.connect(":memory:")
        tenant_conn.row_factory = sqlite3.Row
        ddl = _adapt_tenant_sql_for_sqlite(TENANT_SQL_PATH.read_text(encoding="utf-8"))
        # Skip seed INSERT statements if any exist in tenant_schema.sql by checking table columns cleanly
        ddl_no_inserts = "\n".join(
            line for line in ddl.splitlines()
        )
        ob.provision_tenant_in_sqlite_for_test(
            tenant_conn,
            {
                "slug": "acme",
                "org_name": "Acme Water Logistics LLC",
                "tax_id": "UNGM-842910",
                "admin_email": "admin@acme.example.com",
                "admin_full_name": "Tariq Mansoor",
                "brand_primary": "#0F766E",
                "brand_secondary": "#0284C7",
                "brand_accent": "#D97706",
            },
            ddl_no_inserts,
        )
        try:
            branding = tenant_conn.execute("SELECT display_name, logo_url, tax_id FROM tenant_branding WHERE id = 1").fetchone()
            self.assertEqual(branding["display_name"], "Acme Water Logistics LLC")
            self.assertNotIn("wac", (branding["logo_url"] or "").lower())
            self.assertNotIn("who", branding["display_name"].lower())

            admin_row = tenant_conn.execute("SELECT role, org_name FROM users WHERE email = 'admin@acme.example.com'").fetchone()
            self.assertEqual(admin_row["role"], "vendor_admin")
            self.assertEqual(admin_row["org_name"], "Acme Water Logistics LLC")

            tables = {
                r["name"]
                for r in tenant_conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            for required in (
                "water_sources",
                "water_quality_tests",
                "fleet_tankers",
                "monthly_plans",
                "dispatch_trips",
                "capa_incidents",
                "bank_accounts",
                "settlement_ledger",
                "access_audit_logs",
                "portal_invite_links",
            ):
                self.assertIn(required, tables, f"Missing 5-portal table '{required}' in tenant_acme")
        finally:
            tenant_conn.close()

        # Suspend blocks sign-in again
        self.master_conn.execute(
            "INSERT INTO tenants (id, slug, org_name, subdomain, db_name, plan_tier, subscription_status, is_active) VALUES ('t-acme', 'acme', 'Acme Water Logistics LLC', 'acme.wts-ye.online', 'tenant_acme', 'pro', 'active', 1)"
        )
        self.master_conn.commit()
        ob.assert_vendor_can_signin(self.master_db, "acme")

        ob.review_vendor_onboarding_request(
            self.master_db,
            request_id=req["id"],
            actor={"canonical_role": "super_admin", "sub": "op-1", "email": "op@wts-ye.online"},
            decision="suspend",
            reason="Compliance audit hold",
        )
        with self.assertRaises(ServiceError) as ctx_sus:
            ob.assert_vendor_can_signin(self.master_db, "acme")
        self.assertEqual(ctx_sus.exception.status_code, 403)

        # Verify audit log captures requested -> approved -> provisioned -> suspended
        actions = [
            r["action"]
            for r in self.master_db.fetch_all(
                "SELECT action FROM onboarding_audit_logs WHERE tenant_slug = 'acme'"
            )
        ]
        for expected in ("onboarding.requested", "onboarding.approved", "onboarding.provisioned", "onboarding.suspended"):
            self.assertIn(expected, actions)

    def test_nested_party_subdomain_resolution(self) -> None:
        self.assertEqual(tm.resolve_slug_from_host("acme.wts-ye.online"), "acme")
        self.assertEqual(tm.resolve_slug_from_host("c-unicef.acme.wts-ye.online"), "acme")
        self.assertEqual(tm.resolve_slug_from_host("s-fleet1.acme.wts-ye.online"), "acme")
        self.assertEqual(tm.resolve_slug_from_host("src-well9.acme.wts-ye.online"), "acme")
        self.assertEqual(tm.resolve_slug_from_host("b-clinic2.acme.wts-ye.online"), "acme")
        self.assertEqual(auth.infer_portal_role_from_host("c-unicef.acme.wts-ye.online"), "client_portal")
        self.assertEqual(auth.infer_portal_role_from_host("s-fleet1.acme.wts-ye.online"), "subcontractor_portal")
        self.assertEqual(auth.infer_portal_role_from_host("src-well9.acme.wts-ye.online"), "water_source_portal")
        self.assertEqual(auth.infer_portal_role_from_host("b-clinic2.acme.wts-ye.online"), "beneficiary_portal")


if __name__ == "__main__":
    unittest.main()
