"""
Phase 2 Verification Suite (Pytest & unittest compatible).
Verifies:
1. Cross-tenant DB isolation (tenant_wac vs tenant_demo) & Host/X-Forwarded-Host routing
2. Redis cache hits, TTL, and explicit invalidation on branding update
3. Host-bound JWT & Cookie authentication (HTTP 403 on cross-host/cross-tenant replay & CSRF)
4. Strict RBAC HTTP 403 guards across wac_admin, client_who, and subcontractor
5. Billing Gate HTTP 402 enforcement (suspended, past_due within/after grace period, exempt routes)
6. White-label branding sync (tenant_branding -> wac_platform_master.tenants + Redis invalidation)
7. Client & Subcontractor invoicing, Verified-only filtering, duplicate-billing guard (HTTP 409),
   and unified payments ledger including 'other' custom method validation.
"""

from __future__ import annotations

import ast
import sqlite3
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import auth
import billing_gate
import erp_service as svc
import tenant_provisioner as tp
from db_adapter import DBAdapter, ServiceError
from tenant_manager import TenantCache, TenantManager, resolve_slug_from_host
from test_phase1_provisioning import MASTER_SQL_PATH, TENANT_SQL_PATH, _pg_to_sqlite_ddl


class FakeRedisClient:
    """In-memory Redis double verifying setex/get/delete calls with TTL."""

    def __init__(self):
        self.store: dict[str, tuple[int, str]] = {}
        self.deleted_keys: list[str] = []

    def get(self, key: str):
        item = self.store.get(key)
        return item[1].encode("utf-8") if item else None

    def setex(self, key: str, ttl: int, value: str):
        self.store[key] = (ttl, value)

    def delete(self, *keys: str):
        for k in keys:
            self.deleted_keys.append(k)
            self.store.pop(k, None)


class IsolatedERPTestHarness:
    """
    Boots one Control Plane DB (`wac_platform_master`) and two strictly isolated Tenant DBs
    (`tenant_wac` and `tenant_demo`) using the real Phase 1 SQL schemas.
    """

    def __init__(self):
        self.master_conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.master_conn.executescript(_pg_to_sqlite_ddl(MASTER_SQL_PATH.read_text(encoding="utf-8")))
        self.master_db = DBAdapter(self.master_conn)

        # Register second tenant (demo) and an inactive tenant inside Control Plane
        self.master_db.execute(
            """
            INSERT INTO tenants (
                id, slug, subdomain, db_name, org_name,
                logo_url, favicon_url, brand_primary, brand_secondary, brand_accent,
                plan_id, plan_tier, subscription_status, is_active
            ) VALUES (
                'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                'demo', 'demo.wts-ye.online', 'tenant_demo', 'Demo Coastal Logistics',
                '/assets/demo_logo.png', '/assets/demo_logo.png', '#0F766E', '#14B8A6', '#D97706',
                2, 'pro', 'active', 1
            )
            """
        )
        self.master_db.execute(
            """
            INSERT INTO tenants (
                id, slug, subdomain, db_name, org_name,
                plan_id, plan_tier, subscription_status, is_active
            ) VALUES (
                'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                'disabled-co', 'disabled-co.wts-ye.online', 'tenant_disabled_co', 'Disabled Co',
                1, 'starter', 'suspended', 0
            )
            """
        )
        self.master_db.commit()

        tenant_ddl = _pg_to_sqlite_ddl(TENANT_SQL_PATH.read_text(encoding="utf-8"))
        self.tenant_conns: dict[str, sqlite3.Connection] = {}
        self.tenant_dbs: dict[str, DBAdapter] = {}
        for db_name in ("tenant_wac", "tenant_demo"):
            conn = sqlite3.connect(":memory:", check_same_thread=False)
            conn.executescript(tenant_ddl)
            self.tenant_conns[db_name] = conn
            self.tenant_dbs[db_name] = DBAdapter(conn)

        # Customize demo branding so both DBs have distinct identities
        self.tenant_dbs["tenant_demo"].execute(
            "UPDATE tenant_branding SET display_name = 'Demo Coastal Logistics', primary_color = '#0F766E' WHERE id = 1"
        )
        self.tenant_dbs["tenant_demo"].commit()

        # Seed explicit test fixture contract rate rows into test harness DBs
        # (production tenant_schema.sql starts with 0 rows; tests explicitly create their own rates)
        fixture_rates = [
            ("ADN-01", "Aden FO", "Aden", "Aden", "Aden FO | Aden", 1.0, 1.0, 0.70, 0.75, 0.85, "TEST-LTA-01", "2028-06-20"),
            ("ADN-02", "Aden FO", "Abyan", "Abyan", "Aden FO | Abyan", 1.0, 1.0, 0.85, 0.95, 1.20, "TEST-LTA-01", "2028-06-20"),
            ("ADN-03", "Aden FO", "Lahj", "Lahj", "Aden FO | Lahj", 1.0, 1.0, 0.70, 0.75, 0.95, "TEST-LTA-01", "2028-06-20"),
            ("MKL-01", "Mukalla FO", "Hadramaut (Coast)", "Hadramaut (Coast)", "Mukalla FO | Hadramaut (Coast)", 1.05, 1.05, 0.75, 0.85, 1.10, "TEST-LTA-01", "2028-06-20"),
            ("SAN-01", "Sana'a FO", "Amanat Al Asimah", "Amanat Al Asimah", "Sana'a FO | Amanat Al Asimah", 0.95, 0.95, 0.65, 0.75, 0.90, "TEST-LTA-01", "2028-06-20"),
            ("IBB-01", "Ibb FO", "Ibb", "Ibb", "Ibb FO | Ibb", 1.0, 1.0, 0.75, 0.85, 1.10, "TEST-LTA-01", "2028-06-20"),
        ]
        for db_name in ("tenant_wac", "tenant_demo"):
            for rc, hub, gov, dest, lk, cu, wc, ak, nak, pk, ref, vu in fixture_rates:
                self.tenant_dbs[db_name].execute(
                    """
                    INSERT INTO lta_rates (
                        rate_code, hub_fo, governorate, destination, lookup_key,
                        client_unit_rate_usd, water_cost_m3, asphalt_km_rate,
                        non_asphalt_km_rate, pumpy_km_rate, lta_ref, valid_until, is_locked
                    ) VALUES (
                        :rc, :hub, :gov, :dest, :lk, :cu, :wc, :ak, :nak, :pk, :ref, :vu, 0
                    )
                    """,
                    {"rc": rc, "hub": hub, "gov": gov, "dest": dest, "lk": lk, "cu": cu, "wc": wc, "ak": ak, "nak": nak, "pk": pk, "ref": ref, "vu": vu},
                )
            self.tenant_dbs[db_name].commit()

        # Seed users in tenant_wac (Admin, WHO Client, Subcontractor)
        pw_hash = tp.hash_password_scrypt("StrongPass#2026")
        wac_users = [
            ("10000000-0000-4000-8000-000000000001", "admin@wac.wts-ye.online", "WAC Admin", "wac_admin", "Alwehda Alarabia"),
            ("10000000-0000-4000-8000-000000000002", "who@wac.wts-ye.online", "WHO Aden Focal", "client_who", "WHO Yemen"),
            ("10000000-0000-4000-8000-000000000003", "fleet@wac.wts-ye.online", "Al-Amal Tankers", "subcontractor", "Al-Amal Fleet"),
        ]
        for uid, email, name, role, org in wac_users:
            self.tenant_dbs["tenant_wac"].execute(
                """
                INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
                VALUES (:id, :email, :pw, :name, :role, :org, 1)
                """,
                {"id": uid, "email": email, "pw": pw_hash, "name": name, "role": role, "org": org},
            )
        self.tenant_dbs["tenant_wac"].commit()

        # Seed admin in tenant_demo
        self.tenant_dbs["tenant_demo"].execute(
            """
            INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
            VALUES ('20000000-0000-4000-8000-000000000001', 'admin@demo.wts-ye.online', :pw, 'Demo Admin', 'wac_admin', 'Demo Coastal', 1)
            """,
            {"pw": pw_hash},
        )
        self.tenant_dbs["tenant_demo"].commit()

        self.fake_redis = FakeRedisClient()
        self.cache = TenantCache(redis_client=self.fake_redis, ttl_seconds=300)
        self.manager = TenantManager(
            master_session_factory=lambda: self.master_db,
            tenant_session_factory=lambda name: self.tenant_dbs[name],
            cache=self.cache,
        )

    def close(self):
        self.master_conn.close()
        for conn in self.tenant_conns.values():
            conn.close()


class TestPhase2MultiTenantBackend(unittest.TestCase):
    def setUp(self):
        self.env = IsolatedERPTestHarness()

    def tearDown(self):
        self.env.close()

    # ------------------------------------------------------------------
    # 1. Cross-Tenant DB Isolation, Host Resolution & Redis Cache
    # ------------------------------------------------------------------
    def test_cross_tenant_db_isolation_and_host_resolution(self):
        self.assertIsNone(resolve_slug_from_host("wts-ye.online"))
        self.assertIsNone(resolve_slug_from_host("www.wts-ye.online:443"))
        self.assertEqual(resolve_slug_from_host("wac.wts-ye.online:443"), "wac")
        self.assertEqual(resolve_slug_from_host("demo.wts-ye.online"), "demo")

        is_root, root_tenant = self.env.manager.resolve_request_tenant("wts-ye.online")
        self.assertTrue(is_root)
        self.assertIsNone(root_tenant)

        # Unknown & inactive tenants must be rejected with HTTP 404
        with self.assertRaises(ServiceError) as ctx_unknown:
            self.env.manager.resolve_request_tenant("ghost.wts-ye.online")
        self.assertEqual(ctx_unknown.exception.status_code, 404)

        with self.assertRaises(ServiceError) as ctx_inactive:
            self.env.manager.resolve_request_tenant("disabled-co.wts-ye.online")
        self.assertEqual(ctx_inactive.exception.status_code, 404)

        # Resolve wac & demo; verify Redis caching works on repeat lookup
        misses_before = self.env.cache.misses
        hits_before = self.env.cache.hits
        _, wac_tenant = self.env.manager.resolve_request_tenant("wac.wts-ye.online")
        self.assertEqual(self.env.cache.misses, misses_before + 1)
        _, wac_tenant_cached = self.env.manager.resolve_request_tenant("wac.wts-ye.online")
        self.assertEqual(self.env.cache.hits, hits_before + 1)
        self.assertEqual(wac_tenant["db_name"], "tenant_wac")
        self.assertEqual(wac_tenant_cached["db_name"], "tenant_wac")

        _, demo_tenant = self.env.manager.resolve_request_tenant("demo.wts-ye.online")
        self.assertEqual(demo_tenant["db_name"], "tenant_demo")

        # Create facility inside tenant_wac and verify zero leakage into tenant_demo
        wac_db = self.env.manager.get_tenant_db(wac_tenant["db_name"])
        demo_db = self.env.manager.get_tenant_db(demo_tenant["db_name"])

        svc.create_facility(
            wac_db,
            {
                "name": "Al-Sadaqa Hospital Aden",
                "hub_fo": "Aden FO",
                "destination": "Aden",
                "monthly_liters": 300000,
                "duration_months": 12,
                "km_asphalt": 10,
                "km_non_asphalt": 2,
                "km_pumpy": 0,
            },
        )
        self.assertEqual(len(svc.list_facilities(wac_db)), 1)
        self.assertEqual(len(svc.list_facilities(demo_db)), 0)

    # ------------------------------------------------------------------
    # 2. Host-Bound JWT, Cookie CSRF & Strict RBAC HTTP 403 Guards
    # ------------------------------------------------------------------
    def test_host_bound_jwt_and_rbac_403_isolation(self):
        _, wac_tenant = self.env.manager.resolve_request_tenant("wac.wts-ye.online")
        _, demo_tenant = self.env.manager.resolve_request_tenant("demo.wts-ye.online")
        wac_db = self.env.manager.get_tenant_db("tenant_wac")

        admin_auth = svc.authenticate_tenant_user(
            tenant_db=wac_db,
            tenant=wac_tenant,
            incoming_host="wac.wts-ye.online",
            email="admin@wac.wts-ye.online",
            password="StrongPass#2026",
        )
        client_auth = svc.authenticate_tenant_user(
            tenant_db=wac_db,
            tenant=wac_tenant,
            incoming_host="wac.wts-ye.online",
            email="who@wac.wts-ye.online",
            password="StrongPass#2026",
        )
        sub_auth = svc.authenticate_tenant_user(
            tenant_db=wac_db,
            tenant=wac_tenant,
            incoming_host="wac.wts-ye.online",
            email="fleet@wac.wts-ye.online",
            password="StrongPass#2026",
        )

        # Cross-host / cross-tenant token replay MUST return HTTP 403
        with self.assertRaises(ServiceError) as replay_ctx:
            auth.authenticate_request_context(
                method="GET",
                headers={"Authorization": f"Bearer {admin_auth['access_token']}"},
                cookies=None,
                incoming_host="demo.wts-ye.online",
                tenant=demo_tenant,
                allowed_roles={"wac_admin"},
            )
        self.assertEqual(replay_ctx.exception.status_code, 403)

        # Cookie mutation without matching Origin or X-Requested-With MUST return HTTP 403
        with self.assertRaises(ServiceError) as csrf_ctx:
            auth.authenticate_request_context(
                method="POST",
                headers={"Origin": "https://evil.example.com"},
                cookies={auth.COOKIE_NAME: admin_auth["access_token"]},
                incoming_host="wac.wts-ye.online",
                tenant=wac_tenant,
                allowed_roles={"wac_admin"},
            )
        self.assertEqual(csrf_ctx.exception.status_code, 403)

        # Cookie mutation WITH matching Origin succeeds
        claims = auth.authenticate_request_context(
            method="POST",
            headers={"Origin": "https://wac.wts-ye.online"},
            cookies={auth.COOKIE_NAME: admin_auth["access_token"]},
            incoming_host="wac.wts-ye.online",
            tenant=wac_tenant,
            allowed_roles={"wac_admin"},
        )
        self.assertEqual(claims["role"], "wac_admin")

        # RBAC 403: Client (client_who) blocked from Admin, Subcontractor rates, Subcontractor invoices & Margins
        for restricted_roles in ({"wac_admin"}, {"subcontractor"}):
            with self.assertRaises(ServiceError) as client_block:
                auth.authenticate_request_context(
                    method="GET",
                    headers={"Authorization": f"Bearer {client_auth['access_token']}"},
                    cookies=None,
                    incoming_host="wac.wts-ye.online",
                    tenant=wac_tenant,
                    allowed_roles=restricted_roles,
                )
            self.assertEqual(client_block.exception.status_code, 403)

        # RBAC 403: Client blocked from recording subcontractor payout inside payment service
        client_claims = auth.decode_host_bound_token(client_auth["access_token"])
        with self.assertRaises(ServiceError) as client_pay_sub:
            svc.record_invoice_payment(
                wac_db,
                actor=client_claims,
                payload={
                    "invoice_type": "subcontractor",
                    "invoice_id": "fake-id",
                    "amount_usd": 100.0,
                    "payment_method": "bank_transfer",
                },
            )
        self.assertEqual(client_pay_sub.exception.status_code, 403)

        # RBAC 403: Subcontractor blocked from LTA rates (/api/client/*, /api/admin/*), client invoices & margins
        for restricted_roles in ({"wac_admin"}, {"client_who"}):
            with self.assertRaises(ServiceError) as sub_block:
                auth.authenticate_request_context(
                    method="GET",
                    headers={"Authorization": f"Bearer {sub_auth['access_token']}"},
                    cookies=None,
                    incoming_host="wac.wts-ye.online",
                    tenant=wac_tenant,
                    allowed_roles=restricted_roles,
                )
            self.assertEqual(sub_block.exception.status_code, 403)

        # RBAC 403: Subcontractor blocked from recording payments
        sub_claims = auth.decode_host_bound_token(sub_auth["access_token"])
        with self.assertRaises(ServiceError) as sub_pay:
            svc.record_invoice_payment(
                wac_db,
                actor=sub_claims,
                payload={
                    "invoice_type": "subcontractor",
                    "invoice_id": "fake-id",
                    "amount_usd": 50.0,
                    "payment_method": "cash",
                },
            )
        self.assertEqual(sub_pay.exception.status_code, 403)

    # ------------------------------------------------------------------
    # 3. Billing Gate HTTP 402 Enforcement
    # ------------------------------------------------------------------
    def test_billing_gate_402_enforcement(self):
        suspended_tenant = {"slug": "wac", "subscription_status": "suspended"}

        # Operational writes MUST return HTTP 402
        for method, path in (
            ("POST", "/api/admin/facilities"),
            ("PUT", "/api/admin/branding"),
            ("POST", "/api/admin/client-invoices"),
            ("POST", "/api/subcontractor/deliveries"),
            ("PATCH", "/api/client/deliveries/1/verify"),
            ("DELETE", "/api/admin/facilities/1"),
        ):
            with self.assertRaises(ServiceError) as ctx:
                billing_gate.evaluate_billing_gate(suspended_tenant, method=method, path=path)
            self.assertEqual(ctx.exception.status_code, 402)

        # Reads, /api/auth/*, /api/billing/*, /api/public/*, and /health MUST stay accessible
        for method, path in (
            ("GET", "/api/admin/facilities"),
            ("GET", "/api/admin/client-invoices"),
            ("HEAD", "/api/public/tenant-info"),
            ("OPTIONS", "/api/admin/facilities"),
            ("POST", "/api/auth/login"),
            ("GET", "/api/billing/status"),
            ("POST", "/api/billing/payments"),
            ("GET", "/health"),
        ):
            res = billing_gate.evaluate_billing_gate(suspended_tenant, method=method, path=path)
            self.assertTrue(res["allowed"])

        # past_due within grace period -> allowed with warning
        now = datetime(2026, 6, 10, 12, 0, tzinfo=timezone.utc)
        grace_tenant = {
            "slug": "wac",
            "subscription_status": "past_due",
            "grace_period_ends_at": (now + timedelta(days=3)).isoformat(),
        }
        grace_res = billing_gate.evaluate_billing_gate(
            grace_tenant, method="POST", path="/api/admin/facilities", now=now
        )
        self.assertTrue(grace_res["allowed"])
        self.assertEqual(grace_res["warning"], "past_due_grace_period")

        # past_due PAST grace period -> HTTP 402
        expired_grace_tenant = {
            "slug": "wac",
            "subscription_status": "past_due",
            "grace_period_ends_at": (now - timedelta(hours=1)).isoformat(),
        }
        with self.assertRaises(ServiceError) as expired_ctx:
            billing_gate.evaluate_billing_gate(
                expired_grace_tenant, method="POST", path="/api/admin/facilities", now=now
            )
        self.assertEqual(expired_ctx.exception.status_code, 402)

    # ------------------------------------------------------------------
    # 4. White-Label Branding Sync + Redis Cache Invalidation
    # ------------------------------------------------------------------
    def test_branding_sync_and_redis_invalidation(self):
        _, wac_tenant = self.env.manager.resolve_request_tenant("wac.wts-ye.online")
        wac_db = self.env.manager.get_tenant_db("tenant_wac")

        # Reject XSS javascript: URLs in branding
        with self.assertRaises(ServiceError) as xss_ctx:
            svc.update_tenant_branding(
                master_db=self.env.master_db,
                tenant_db=wac_db,
                tenant=wac_tenant,
                payload={"display_name": "Bad Brand", "logo_url": "javascript:alert(1)"},
                invalidate_cache=self.env.manager.invalidate_tenant,
            )
        self.assertEqual(xss_ctx.exception.status_code, 400)

        # Update branding in tenant_wac -> syncs to wac_platform_master.tenants + invalidates Redis
        updated = svc.update_tenant_branding(
            master_db=self.env.master_db,
            tenant_db=wac_db,
            tenant=wac_tenant,
            payload={
                "display_name": "WAC Yemen Humanitarian Logistics",
                "logo_url": "/assets/wac_custom.png",
                "favicon_url": "/assets/wac_favicon.png",
                "primary_color": "#0A3D62",
                "secondary_color": "#3C6382",
                "accent_color": "#E58E26",
                "invoice_prefix_client": "WAC-WHO-",
                "invoice_prefix_sub": "WAC-SUB-",
                "tax_id": "YE-TAX-9910",
            },
            invalidate_cache=self.env.manager.invalidate_tenant,
        )
        self.assertEqual(updated["org_name"], "WAC Yemen Humanitarian Logistics")
        self.assertEqual(updated["colors"]["primary"], "#0A3D62")
        self.assertTrue(any("wac" in k for k in self.env.fake_redis.deleted_keys))

        # Re-fetch from TenantManager -> must pull fresh synced values from wac_platform_master
        _, refreshed = self.env.manager.resolve_request_tenant("wac.wts-ye.online")
        self.assertEqual(refreshed["org_name"], "WAC Yemen Humanitarian Logistics")
        self.assertEqual(refreshed["brand_primary"], "#0A3D62")
        self.assertEqual(refreshed["logo_url"], "/assets/wac_custom.png")
        self.assertEqual(refreshed["favicon_url"], "/assets/wac_favicon.png")

        # Verify demo tenant was completely unaffected
        _, demo_tenant = self.env.manager.resolve_request_tenant("demo.wts-ye.online")
        self.assertEqual(demo_tenant["org_name"], "Demo Coastal Logistics")

    # ------------------------------------------------------------------
    # 5. Client & Subcontractor Invoicing, Duplicate Guard & Payments Ledger
    # ------------------------------------------------------------------
    def test_invoicing_duplicate_guard_margins_and_payments(self):
        _, wac_tenant = self.env.manager.resolve_request_tenant("wac.wts-ye.online")
        wac_db = self.env.manager.get_tenant_db("tenant_wac")

        admin_actor = {"sub": "10000000-0000-4000-8000-000000000001", "role": "wac_admin"}
        client_actor = {"sub": "10000000-0000-4000-8000-000000000002", "role": "client_who"}
        sub_actor = {"sub": "10000000-0000-4000-8000-000000000003", "role": "subcontractor"}

        # 1. Create facility linked to Aden FO | Abyan (water 1.00, asphalt 0.85, non-asphalt 0.95, pumpy 1.20)
        fac = svc.create_facility(
            wac_db,
            {
                "name": "Zinjibar Rural Hospital",
                "hub_fo": "Aden FO",
                "destination": "Abyan",
                "monthly_liters": 200000,
                "duration_months": 12,
                "km_asphalt": 10,
                "km_non_asphalt": 2,
                "km_pumpy": 0,
            },
        )
        # Expected LTA unit rate = 1.00 + 10*0.85 + 2*0.95 = 11.40 USD/m3

        # 2. Assign subcontractor agreed rates (lower than LTA so Admin sees positive margin)
        svc.upsert_subcontractor_rate(
            wac_db,
            {
                "subcontractor_id": sub_actor["sub"],
                "facility_id": fac["id"],
                "water_cost_m3": 0.70,
                "asphalt_km_rate": 0.60,
                "non_asphalt_km_rate": 0.70,
                "pumpy_km_rate": 0.90,
            },
        )
        # Expected Sub unit rate = 0.70 + 10*0.60 + 2*0.70 = 8.10 USD/m3

        # 3. Subcontractor logs 3 deliveries: 20,000L (will Verify), 10,000L (stays Pending), 5,000L (will Reject)
        d1 = svc.create_delivery(
            wac_db,
            actor=sub_actor,
            payload={
                "facility_id": fac["id"],
                "delivery_date": "2026-05-02",
                "qty_liters": 20000,
                "waybill_no": "WB-2026-001",
                "truck_plate": "ADN-4421",
                "driver_name": "Saleh Ali",
                "frc_mg_l": 0.5,
                "tanker_clean": True,
                "pod_signed": True,
            },
        )
        svc.create_delivery(
            wac_db,
            actor=sub_actor,
            payload={
                "facility_id": fac["id"],
                "delivery_date": "2026-05-03",
                "qty_liters": 10000,
                "waybill_no": "WB-2026-002",
                "frc_mg_l": 0.4,
                "pod_signed": True,
            },
        )
        d3 = svc.create_delivery(
            wac_db,
            actor=sub_actor,
            payload={
                "facility_id": fac["id"],
                "delivery_date": "2026-05-04",
                "qty_liters": 5000,
                "waybill_no": "WB-2026-003",
                "frc_mg_l": 0.0,
            },
        )

        # Client verifies d1 and rejects d3 (zero chlorine)
        svc.verify_delivery(wac_db, actor=client_actor, delivery_id=d1["id"], status="Verified")
        svc.verify_delivery(wac_db, actor=client_actor, delivery_id=d3["id"], status="Rejected", remarks="FRC 0.0")

        # 4. Generate Client Invoice -> MUST include ONLY Verified d1 (20 m3 * $11.40 = $228.00)
        client_inv = svc.generate_client_invoice(
            wac_db,
            {"period_start": "2026-05-01", "period_end": "2026-05-31"},
        )
        self.assertEqual(client_inv["total_liters"], 20000)
        self.assertEqual(client_inv["total_m3"], 20.0)
        self.assertEqual(client_inv["total_usd"], 228.0)
        self.assertEqual(client_inv["status"], "draft")
        self.assertEqual(len(client_inv["lines"]), 1)

        # 5. Duplicate billing guard -> overlapping range MUST return HTTP 409
        with self.assertRaises(ServiceError) as dup_ctx:
            svc.generate_client_invoice(
                wac_db,
                {"period_start": "2026-05-01", "period_end": "2026-06-15"},
            )
        self.assertEqual(dup_ctx.exception.status_code, 409)

        # Explicit credit/adjustment without reason -> HTTP 400; with reason -> allowed
        with self.assertRaises(ServiceError) as adj_no_reason:
            svc.generate_client_invoice(
                wac_db,
                {
                    "period_start": "2026-05-01",
                    "period_end": "2026-05-31",
                    "is_credit_adjustment": True,
                },
            )
        self.assertEqual(adj_no_reason.exception.status_code, 400)

        adj_inv = svc.generate_client_invoice(
            wac_db,
            {
                "period_start": "2026-05-01",
                "period_end": "2026-05-31",
                "is_credit_adjustment": True,
                "adjustment_reason": "Retroactive waybill correction",
            },
        )
        self.assertIn("ADJ-", adj_inv["invoice_no"])

        # 6. Issue client invoice & test partial -> full payment lifecycle + 'other' validation
        svc.update_client_invoice_status(wac_db, client_inv["id"], "issued")

        with self.assertRaises(ServiceError) as bad_other:
            svc.record_invoice_payment(
                wac_db,
                actor=client_actor,
                payload={
                    "invoice_type": "client",
                    "invoice_id": client_inv["id"],
                    "amount_usd": 100.0,
                    "payment_method": "other",
                },
            )
        self.assertEqual(bad_other.exception.status_code, 400)

        p1 = svc.record_invoice_payment(
            wac_db,
            actor=client_actor,
            payload={
                "invoice_type": "client",
                "invoice_id": client_inv["id"],
                "amount_usd": 100.0,
                "payment_method": "kuraimi",
                "reference_no": "KRM-88912",
            },
        )
        self.assertEqual(p1["status"], "pending")
        svc.confirm_invoice_payment(wac_db, payment_id=p1["id"], decision="confirmed")
        inv_after_p1 = wac_db.fetch_one("SELECT paid_usd, status FROM client_invoices WHERE id = :id", {"id": client_inv["id"]})
        self.assertEqual(inv_after_p1["paid_usd"], 100.0)
        self.assertEqual(inv_after_p1["status"], "partially_paid")

        p2 = svc.record_invoice_payment(
            wac_db,
            actor=admin_actor,
            payload={
                "invoice_type": "client",
                "invoice_id": client_inv["id"],
                "amount_usd": 128.0,
                "payment_method": "other",
                "payment_method_other": "CAC Bank Aden Escrow",
                "auto_confirm": True,
            },
        )
        self.assertEqual(p2["status"], "confirmed")
        inv_after_p2 = wac_db.fetch_one("SELECT paid_usd, status FROM client_invoices WHERE id = :id", {"id": client_inv["id"]})
        self.assertEqual(inv_after_p2["paid_usd"], 228.0)
        self.assertEqual(inv_after_p2["status"], "paid")

        # 7. Subcontractor invoice submission, approval & payout tracking
        # Phase 1 strict AP: ONLY Verified + signed PoD deliveries (d1 = 20,000L) are billed;
        # unverified Pending d2 is quarantined and Rejected d3 is excluded.
        sub_inv = svc.submit_subcontractor_invoice(
            wac_db,
            subcontractor_id=sub_actor["sub"],
            payload={"period_start": "2026-05-01", "period_end": "2026-05-31"},
        )
        # Eligible Verified only = 20,000L = 20 m3 * $8.10 = $162.00 (Pending d2 quarantined, Rejected d3 excluded)
        self.assertEqual(sub_inv["total_liters"], 20000)
        self.assertEqual(sub_inv["total_usd"], 162.0)
        self.assertEqual(sub_inv["status"], "submitted")
        self.assertEqual(len(sub_inv["quarantined_deliveries"]), 1)

        approved = svc.review_subcontractor_invoice(
            wac_db, invoice_id=sub_inv["id"], decision="approved"
        )
        self.assertEqual(approved["status"], "approved")

        svc.record_invoice_payment(
            wac_db,
            actor=admin_actor,
            payload={
                "invoice_type": "subcontractor",
                "invoice_id": sub_inv["id"],
                "amount_usd": 162.0,
                "payment_method": "bank_transfer",
                "reference_no": "PAYOUT-001",
                "auto_confirm": True,
            },
        )
        payouts = svc.list_invoice_payments(wac_db, subcontractor_id=sub_actor["sub"])
        self.assertEqual(len(payouts), 1)
        self.assertEqual(payouts[0]["amount_usd"], 162.0)

        # 8. Admin gross margin analytics (Verified 20m3: Revenue $228.00 - Cost $162.00 = Margin $66.00)
        margins = svc.get_gross_margin_analytics(wac_db)
        self.assertEqual(margins["total_revenue_usd"], 228.0)
        self.assertEqual(margins["total_subcontractor_cost_usd"], 162.0)
        self.assertEqual(margins["gross_margin_usd"], 66.0)

        # 9. Billing portal payment submission works even when tenant is suspended
        plat_pay = svc.submit_platform_payment(
            self.env.master_db,
            wac_tenant,
            {
                "amount_usd": 299.0,
                "payment_method": "other",
                "payment_method_other": "Saba Islamic Bank Transfer",
                "payment_ref": "SUB-2026-05",
            },
        )
        self.assertEqual(plat_pay["status"], "pending")

    # ------------------------------------------------------------------
    # 6. FastAPI main.py AST Route & Guard Audit
    # ------------------------------------------------------------------
    def test_fastapi_routes_and_guards_complete(self):
        main_src = (BACKEND_DIR / "main.py").read_text(encoding="utf-8")
        tree = ast.parse(main_src)
        routes = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.FunctionDef):
                for dec in node.decorator_list:
                    if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute):
                        if dec.func.attr in ("get", "post", "put", "patch", "delete") and dec.args:
                            arg0 = dec.args[0]
                            if isinstance(arg0, ast.Constant) and isinstance(arg0.value, str):
                                routes.add(f"{dec.func.attr.upper()} {arg0.value}")

        expected_routes = {
            "GET /health",
            "GET /api/public/tenant-info",
            "POST /api/auth/login",
            "GET /api/billing/status",
            "POST /api/billing/payments",
            "PUT /api/admin/branding",
            "GET /api/admin/lta-rates",
            "POST /api/admin/facilities",
            "PUT /api/admin/subcontractor-rates",
            "GET /api/admin/margins",
            "POST /api/admin/client-invoices",
            "PATCH /api/admin/subcontractor-invoices/{invoice_id}/review",
            "POST /api/admin/payments",
            "GET /api/client/facilities",
            "PATCH /api/client/deliveries/{delivery_id}/verify",
            "GET /api/client/invoices",
            "POST /api/client/payments",
            "GET /api/subcontractor/deliveries",
            "POST /api/subcontractor/deliveries",
            "POST /api/subcontractor/invoices",
            "GET /api/subcontractor/payouts",
        }
        missing = expected_routes - routes
        self.assertEqual(missing, set(), f"Missing expected FastAPI routes: {missing}")

        # Verify no wildcard CORS origin is paired with credentials
        self.assertNotIn('allow_origins=["*"]', main_src)


try:
    from fastapi.testclient import TestClient  # type: ignore
    import main as fastapi_main
    import tenant_manager as tm_module

    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False


if HAS_FASTAPI:

    class TestPhase2FastAPIHttpEndToEnd(unittest.TestCase):
        """Runs live HTTP requests through FastAPI TestClient & TenantAndBillingMiddleware when FastAPI is installed."""

        def setUp(self):
            self.env = IsolatedERPTestHarness()
            tm_module.tenant_manager = self.env.manager
            fastapi_main.tenant_manager = self.env.manager
            self.client = TestClient(fastapi_main.app)

        def tearDown(self):
            self.env.close()

        def test_http_end_to_end_isolation_rbac_and_402(self):
            # 1. Subdomain-isolated public tenant info
            res_root = self.client.get("/api/public/tenant-info", headers={"Host": "wts-ye.online"})
            self.assertEqual(res_root.status_code, 200)
            self.assertTrue(res_root.json()["is_platform_root"])

            res_wac = self.client.get("/api/public/tenant-info", headers={"X-Forwarded-Host": "wac.wts-ye.online"})
            self.assertEqual(res_wac.status_code, 200)
            self.assertEqual(res_wac.json()["slug"], "wac")

            # 2. Login as client_who and verify HTTP 403 on margins & subcontractor endpoints
            login_client = self.client.post(
                "/api/auth/login",
                headers={"X-Forwarded-Host": "wac.wts-ye.online"},
                json={"email": "who@wac.wts-ye.online", "password": "StrongPass#2026"},
            )
            self.assertEqual(login_client.status_code, 200)
            client_token = login_client.json()["access_token"]

            r_margin = self.client.get(
                "/api/admin/margins",
                headers={"X-Forwarded-Host": "wac.wts-ye.online", "Authorization": f"Bearer {client_token}"},
            )
            self.assertEqual(r_margin.status_code, 403)

            # 3. Suspend tenant and verify HTTP 402 on writes, 200 on GET & /api/billing/payments
            self.env.master_db.execute("UPDATE tenants SET subscription_status = 'suspended' WHERE slug = 'wac'")
            self.env.master_db.commit()
            self.env.manager.invalidate_tenant({"slug": "wac", "subdomain": "wac.wts-ye.online"})

            login_admin = self.client.post(
                "/api/auth/login",
                headers={"X-Forwarded-Host": "wac.wts-ye.online"},
                json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
            )
            self.assertEqual(login_admin.status_code, 200)
            admin_token = login_admin.json()["access_token"]

            r_write = self.client.post(
                "/api/admin/facilities",
                headers={"X-Forwarded-Host": "wac.wts-ye.online", "Authorization": f"Bearer {admin_token}"},
                json={"name": "Blocked Hospital", "hub_fo": "Aden FO", "destination": "Aden", "monthly_liters": 50000, "duration_months": 6},
            )
            self.assertEqual(r_write.status_code, 402)

            r_read = self.client.get(
                "/api/admin/facilities",
                headers={"X-Forwarded-Host": "wac.wts-ye.online", "Authorization": f"Bearer {admin_token}"},
            )
            self.assertEqual(r_read.status_code, 200)

            r_billing = self.client.post(
                "/api/billing/payments",
                headers={"X-Forwarded-Host": "wac.wts-ye.online", "Authorization": f"Bearer {admin_token}"},
                json={"amount_usd": 299.0, "payment_method": "kuraimi", "payment_ref": "KRM-SUB-01"},
            )
            self.assertEqual(r_billing.status_code, 200)


if __name__ == "__main__":
    unittest.main()

