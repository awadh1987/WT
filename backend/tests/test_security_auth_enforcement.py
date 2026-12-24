"""
Security Audit Regression Suite:
Verifies strict backend authentication & tenant enforcement across private API routes:
1. Unauthenticated requests to private/tenant endpoints return HTTP 401 (including on suspended tenants).
2. Cross-tenant / cross-host token replay returns HTTP 403.
3. Sessions are verified live against the tenant `users` store (deactivated/deleted users -> 401).
4. Login enforces scrypt verification (`verify_password_scrypt`), rejects empty/default/non-scrypt credentials,
   and issues HttpOnly Secure SameSite=Lax cookies.
5. Production mode refuses missing JWT_SECRET_KEY.
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import auth
import main as fastapi_main
import tenant_manager as tm_module
from db_adapter import ServiceError
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestSecurityAuthEnforcement(unittest.TestCase):
    def setUp(self):
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)

    def tearDown(self):
        self.env.close()

    def test_private_tenant_routes_require_auth_401(self):
        headers = {"X-Forwarded-Host": "wac.wts-ye.online"}
        private_gets = [
            "/api/auth/me",
            "/api/billing/payment-methods",
            "/api/billing/status",
            "/api/admin/clients",
            "/api/admin/contracts",
            "/api/admin/facilities",
            "/api/admin/deliveries",
            "/api/admin/margins",
            "/api/admin/client-invoices",
            "/api/admin/subcontractor-invoices",
            "/api/dispatch-trips",
            "/api/settlement-ledger",
            "/api/water-sources",
            "/api/fleet-tankers",
            "/api/capa-incidents",
            "/api/users",
            "/api/audit-logs",
            "/api/invites",
            "/api/profile",
            "/api/chat/threads",
        ]
        for path in private_gets:
            res = self.client.get(path, headers=headers)
            self.assertEqual(res.status_code, 401, f"Expected 401 for unauthenticated GET {path}, got {res.status_code}")

        # Even when tenant is suspended, unauthenticated writes MUST return 401 (not 402)
        self.env.master_db.execute("UPDATE tenants SET subscription_status = 'suspended' WHERE slug = 'wac'")
        self.env.master_db.commit()
        self.env.manager.invalidate_tenant({"slug": "wac", "subdomain": "wac.wts-ye.online"})
        res_post = self.client.post(
            "/api/admin/facilities",
            headers=headers,
            json={"name": "Unauthorized", "hub_fo": "Aden", "destination": "Aden", "monthly_liters": 1000, "duration_months": 1},
        )
        self.assertEqual(res_post.status_code, 401)

    def test_login_scrypt_and_empty_or_invalid_credentials_rejected(self):
        headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        # Empty password
        r_empty = self.client.post(
            "/api/auth/login",
            headers=headers,
            json={"email": "admin@wac.wts-ye.online", "password": ""},
        )
        self.assertEqual(r_empty.status_code, 401)

        # Whitespace password
        r_ws = self.client.post(
            "/api/auth/login",
            headers=headers,
            json={"email": "admin@wac.wts-ye.online", "password": "   "},
        )
        self.assertEqual(r_ws.status_code, 401)

        # Wrong password
        r_bad = self.client.post(
            "/api/auth/login",
            headers=headers,
            json={"email": "admin@wac.wts-ye.online", "password": "wrong-password"},
        )
        self.assertEqual(r_bad.status_code, 401)

        # Non-scrypt hash stored in DB is rejected
        self.env.tenant_dbs["tenant_wac"].execute(
            """
            INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
            VALUES ('99999999-0000-4000-8000-000000000099', 'plain@wac.wts-ye.online', 'plaintext-not-scrypt', 'Plain User', 'vendor_admin', 'WAC', 1)
            """
        )
        self.env.tenant_dbs["tenant_wac"].commit()
        r_plain = self.client.post(
            "/api/auth/login",
            headers=headers,
            json={"email": "plain@wac.wts-ye.online", "password": "plaintext-not-scrypt"},
        )
        self.assertEqual(r_plain.status_code, 401)

        # Valid scrypt login succeeds and sets HttpOnly Secure SameSite=Lax cookie
        r_ok = self.client.post(
            "/api/auth/login",
            headers=headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_ok.status_code, 200)
        set_cookie = r_ok.headers.get("set-cookie", "").lower()
        self.assertIn("wac_erp_session=", set_cookie)
        self.assertIn("httponly", set_cookie)
        self.assertIn("secure", set_cookie)
        self.assertIn("samesite=lax", set_cookie)

    def test_session_verified_against_tenant_user_store_and_cross_tenant_403(self):
        # Login on wac
        r_login = self.client.post(
            "/api/auth/login",
            headers={"X-Forwarded-Host": "wac.wts-ye.online"},
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_login.status_code, 200)
        token = r_login.json()["access_token"]

        # Valid token works on wac
        r_me = self.client.get(
            "/api/auth/me",
            headers={"X-Forwarded-Host": "wac.wts-ye.online", "Authorization": f"Bearer {token}"},
        )
        self.assertEqual(r_me.status_code, 200)

        # Cross-tenant replay on demo -> 403 Forbidden
        r_cross = self.client.get(
            "/api/auth/me",
            headers={"X-Forwarded-Host": "demo.wts-ye.online", "Authorization": f"Bearer {token}"},
        )
        self.assertEqual(r_cross.status_code, 403)

        # Deactivating user in tenant_wac immediately invalidates existing token -> 401
        self.env.tenant_dbs["tenant_wac"].execute(
            "UPDATE users SET is_active = 0 WHERE email = 'admin@wac.wts-ye.online'"
        )
        self.env.tenant_dbs["tenant_wac"].commit()
        r_inactive = self.client.get(
            "/api/auth/me",
            headers={"X-Forwarded-Host": "wac.wts-ye.online", "Authorization": f"Bearer {token}"},
        )
        self.assertEqual(r_inactive.status_code, 401)

    def test_missing_jwt_secret_fails_in_production(self):
        prev_env = os.environ.get("APP_ENV")
        prev_secret = os.environ.get("JWT_SECRET_KEY")
        try:
            os.environ["APP_ENV"] = "production"
            os.environ.pop("JWT_SECRET_KEY", None)
            with self.assertRaises(ServiceError) as ctx:
                auth._get_jwt_secret()
            self.assertEqual(ctx.exception.status_code, 500)
        finally:
            if prev_env is None:
                os.environ.pop("APP_ENV", None)
            else:
                os.environ["APP_ENV"] = prev_env
            if prev_secret is None:
                os.environ.pop("JWT_SECRET_KEY", None)
            else:
                os.environ["JWT_SECRET_KEY"] = prev_secret


if __name__ == "__main__":
    unittest.main()
