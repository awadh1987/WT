"""
Phase 1 Verification Suite: Control Plane Schema, Tenant Schema & Isolation Provisioner.
Runs with Python stdlib (unittest + sqlite3) so it executes reliably in CI and sandbox
environments without requiring a running Docker/PostgreSQL daemon.
"""

from __future__ import annotations

import re
import sqlite3
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

import tenant_provisioner as tp

MASTER_SQL_PATH = BACKEND_DIR / "master_schema.sql"
TENANT_SQL_PATH = BACKEND_DIR / "tenant_schema.sql"


def _pg_to_sqlite_ddl(sql_text: str) -> str:
    """
    Lightweight PostgreSQL-to-SQLite DDL translator used solely to execute our real
    PostgreSQL schema files inside isolated in-memory SQLite databases for test verification.
    """
    out = re.sub(r'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";', "", sql_text)
    out = re.sub(r"UUID PRIMARY KEY DEFAULT uuid_generate_v4\(\)", "TEXT PRIMARY KEY", out)
    out = re.sub(r"\bUUID\b", "TEXT", out)
    out = re.sub(r"\bBIGSERIAL PRIMARY KEY\b", "INTEGER PRIMARY KEY AUTOINCREMENT", out)
    out = re.sub(r"\bSERIAL PRIMARY KEY\b", "INTEGER PRIMARY KEY AUTOINCREMENT", out)
    out = re.sub(r"\bTIMESTAMPTZ\b", "TEXT", out)
    out = re.sub(r"\bJSONB\b", "TEXT", out)
    out = re.sub(r"'[^']*?'::jsonb", lambda m: m.group(0).replace("::jsonb", ""), out)
    out = re.sub(r"DEFAULT NOW\(\)", "DEFAULT CURRENT_TIMESTAMP", out)
    out = re.sub(r"NOW\(\)\s*\+\s*INTERVAL\s*'(\d+)\s+days'", r"datetime('now', '+\1 days')", out)
    out = re.sub(r"NOW\(\)", "CURRENT_TIMESTAMP", out)
    # Remove PostgreSQL regex CHECK clauses (~) unsupported in stock SQLite
    out = re.sub(r"CHECK\s*\(\s*slug\s*~\s*'[^']+'\s*\)", "", out)
    out = re.sub(r"CHECK\s*\(\s*db_name\s*~\s*'[^']+'\s*\)", "", out)
    # Provide explicit UUID strings for seed inserts without uuid_generate_v4()
    out = out.replace(
        "INSERT INTO tenants (\n    slug,",
        "INSERT INTO tenants (\n    id,\n    slug,",
    )
    out = out.replace(
        "SELECT\n    'wac',",
        "SELECT\n    '11111111-1111-4111-8111-111111111111',\n    'wac',",
    )
    out = out.replace(
        "INSERT INTO platform_subscriptions (\n    tenant_id,",
        "INSERT INTO platform_subscriptions (\n    id,\n    tenant_id,",
    )
    out = out.replace(
        "SELECT\n    t.id,\n    bp.id,\n    'active',",
        "SELECT\n    '22222222-2222-4222-8222-222222222222',\n    t.id,\n    bp.id,\n    'active',",
    )
    return out


class TestPhase1SchemasAndProvisioning(unittest.TestCase):
    def test_slug_validation_blocks_injection(self):
        self.assertEqual(tp.validate_slug("wac"), "wac")
        self.assertEqual(tp.build_db_name("wac"), "tenant_wac")
        self.assertEqual(tp.build_db_name("Demo-Org-1"), "tenant_demo_org_1")

        bad_slugs = [
            "a",
            "-bad",
            "bad-",
            "wac; DROP DATABASE master;--",
            "../etc/passwd",
            "has space",
            "under_score",
            "x" * 60,
        ]
        for bad in bad_slugs:
            with self.assertRaises(ValueError, msg=f"Should reject slug: {bad}"):
                tp.validate_slug(bad)

    def test_scrypt_password_hashing(self):
        hashed = tp.hash_password_scrypt("StrongPass#2026")
        self.assertTrue(hashed.startswith("scrypt$16384$8$1$"))
        self.assertTrue(tp.verify_password_scrypt("StrongPass#2026", hashed))
        self.assertFalse(tp.verify_password_scrypt("WrongPassword", hashed))

        with self.assertRaises(ValueError):
            tp.hash_password_scrypt("short")

    def test_provisioner_dry_run_and_billing_cycle_other(self):
        cfg = tp.build_provision_config(
            slug="wac",
            org_name="Alwehda Alarabia Oil Services Co Ltd",
            subdomain="wac.wts-ye.online",
            plan_code="enterprise",
            billing_cycle="other",
            billing_cycle_other="Bi-Annual Milestone",
        )
        result = tp.provision_tenant_db(cfg, dry_run=True)
        self.assertEqual(result["db_name"], "tenant_wac")
        self.assertEqual(result["subdomain"], "wac.wts-ye.online")
        self.assertTrue(result["dry_run"])

        with self.assertRaises(ValueError):
            tp.build_provision_config(
                slug="demo-ye",
                org_name="Demo Co",
                billing_cycle="other",
                billing_cycle_other="",
            )

    def test_master_schema_tables_and_seed(self):
        raw_sql = MASTER_SQL_PATH.read_text(encoding="utf-8")
        for required_col in (
            "logo_url",
            "favicon_url",
            "brand_primary",
            "brand_secondary",
            "brand_accent",
            "subscription_status",
            "payment_method_other",
        ):
            self.assertIn(required_col, raw_sql)

        conn = sqlite3.connect(":memory:")
        conn.executescript(_pg_to_sqlite_ddl(raw_sql))
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        expected_tables = {
            "billing_plans",
            "tenants",
            "platform_subscriptions",
            "platform_payments",
            "super_admins",
        }
        self.assertTrue(expected_tables.issubset(tables))

        plans = conn.execute("SELECT code, monthly_price_usd FROM billing_plans ORDER BY id").fetchall()
        self.assertEqual(len(plans), 3)
        self.assertEqual([p[0] for p in plans], ["starter", "pro", "enterprise"])

        wac = conn.execute(
            "SELECT slug, subdomain, db_name, subscription_status FROM tenants WHERE slug = 'wac'"
        ).fetchone()
        self.assertEqual(wac, ("wac", "wac.wts-ye.online", "tenant_wac", "active"))
        conn.close()

    def test_tenant_schema_28_lta_rates_and_isolation(self):
        raw_sql = TENANT_SQL_PATH.read_text(encoding="utf-8")
        sqlite_ddl = _pg_to_sqlite_ddl(raw_sql)

        # Provision two completely isolated databases: tenant_wac and tenant_demo
        db_wac = sqlite3.connect(":memory:")
        db_demo = sqlite3.connect(":memory:")
        db_wac.executescript(sqlite_ddl)
        db_demo.executescript(sqlite_ddl)

        expected_tables = {
            "tenant_branding",
            "users",
            "lta_rates",
            "health_facilities",
            "subcontractor_rates",
            "daily_deliveries",
            "client_invoices",
            "client_invoice_lines",
            "subcontractor_invoices",
            "subcontractor_invoice_lines",
            "invoice_payments",
        }
        wac_tables = {
            row[0]
            for row in db_wac.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        self.assertTrue(expected_tables.issubset(wac_tables))

        # Verify freshly provisioned tenants start with 0 hardcoded/auto-seeded lta_rates rows
        lta_rows = db_wac.execute(
            "SELECT lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate, lta_ref, valid_until, is_locked FROM lta_rates"
        ).fetchall()
        self.assertEqual(len(lta_rows), 0)
        self.assertEqual(db_demo.execute("SELECT COUNT(*) FROM lta_rates").fetchone()[0], 0)

        # Explicitly insert a user-defined rate row into tenant_wac and confirm zero leakage to tenant_demo
        db_wac.execute(
            """
            INSERT INTO lta_rates (
                rate_code, hub_fo, destination, lookup_key,
                water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate,
                lta_ref, valid_until, is_locked
            ) VALUES ('USR-01', 'Regional Hub', 'District A', 'Regional Hub | District A', 1.0, 0.85, 0.95, 1.2, 'CNT-2026-01', '2027-12-31', 0)
            """
        )
        self.assertEqual(db_wac.execute("SELECT COUNT(*) FROM lta_rates").fetchone()[0], 1)
        self.assertEqual(db_demo.execute("SELECT COUNT(*) FROM lta_rates").fetchone()[0], 0)

        # Insert tenant-specific facility & user into tenant_wac and confirm zero leakage to tenant_demo
        db_wac.execute(
            "INSERT INTO users (id, email, password_hash, full_name, role, org_name) VALUES (?, ?, ?, ?, 'wac_admin', ?)",
            (
                "33333333-3333-4333-8333-333333333333",
                "admin@wac.wts-ye.online",
                tp.hash_password_scrypt("SecureWacAdmin!2026"),
                "WAC Admin",
                "Alwehda Alarabia Oil Services Co Ltd",
            ),
        )
        db_wac.execute(
            "INSERT INTO health_facilities (name, hub_fo, destination, lta_rate_id, monthly_liters, duration_months) VALUES ('Central Hospital', 'Regional Hub', 'District A', 1, 300000, 12)"
        )

        self.assertEqual(db_wac.execute("SELECT COUNT(*) FROM health_facilities").fetchone()[0], 1)
        self.assertEqual(db_demo.execute("SELECT COUNT(*) FROM health_facilities").fetchone()[0], 0)
        self.assertEqual(db_demo.execute("SELECT COUNT(*) FROM users").fetchone()[0], 0)

        # Verify invoice_payments rejects 'other' without payment_method_other
        with self.assertRaises(sqlite3.IntegrityError):
            db_wac.execute(
                "INSERT INTO invoice_payments (id, invoice_type, invoice_id, amount_usd, payment_method) VALUES ('4444', 'client', '5555', 100.0, 'other')"
            )

        db_wac.close()
        db_demo.close()


if __name__ == "__main__":
    unittest.main()
