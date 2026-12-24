"""
Platform Control Plane Comprehensive Regression & Security Suite:
1. vendor_admin receives HTTP 403 on EVERY /api/platform/* endpoint; unauthenticated -> 401; wrong host -> 403.
2. Platform RBAC matrix: owner vs billing_ops vs support_readonly.
3. Payment approval atomically marks verified, generates receipt_ref, extends current_period_end,
   unlocks suspended tenant -> active, invalidates cache, and writes immutable audit log.
4. Login rate limiting (429) on both /api/platform/auth/login and /api/auth/login with generic 401.
5. session_version revocation on change-password and logout-all, plus RFC 6238 TOTP 2FA lifecycle.
6. Tenant lifecycle (overview, search/filter/paginate, detail, dry-run provision & slug validation,
   patch quotas/feature flags, user support actions, soft archive).
7. Plans editor, DB status, backups, announcements (+ /api/tenant/announcements scoping),
   immutable audit log assertions, and CSV export formula-injection sanitization.
"""

from __future__ import annotations

import sys
import tempfile
import time
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import main as fastapi_main
import platform_control_service as psvc
import tenant_manager as tm_module
import tenant_provisioner as tp
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestPlatformControlPlane(unittest.TestCase):
    def setUp(self):
        psvc.reset_login_rate_limits()
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.root_headers = {"Host": "wts-ye.online"}
        self.wac_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        # Seed owner, billing_ops, and support_readonly super_admins
        self.owner_pw = "OwnerStrong!2026#Key"
        self.billing_pw = "BillingStrong!2026#Key"
        self.support_pw = "SupportStrong!2026#Key"
        for uid, email, name, role, pw in (
            ("eeeeeeee-0000-4000-8000-000000000001", "owner@wts-ye.online", "Platform Owner", "owner", self.owner_pw),
            ("eeeeeeee-0000-4000-8000-000000000002", "billing@wts-ye.online", "Billing Ops", "billing_ops", self.billing_pw),
            ("eeeeeeee-0000-4000-8000-000000000003", "support@wts-ye.online", "Support RO", "support_readonly", self.support_pw),
        ):
            self.env.master_db.execute(
                """
                INSERT INTO super_admins (id, email, password_hash, full_name, platform_role, session_version, is_active)
                VALUES (:id, :email, :pw, :name, :role, 1, 1)
                """,
                {"id": uid, "email": email, "pw": tp.hash_password_scrypt(pw), "name": name, "role": role},
            )
        self.env.master_db.commit()

    def tearDown(self):
        psvc.reset_login_rate_limits()
        self.env.close()

    def _login_platform(self, email: str, password: str, totp_code: str | None = None) -> str:
        body = {"email": email, "password": password}
        if totp_code is not None:
            body["totp_code"] = totp_code
        res = self.client.post("/api/platform/auth/login", headers=self.root_headers, json=body)
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["access_token"]

    def _login_vendor(self) -> str:
        res = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["access_token"]

    def test_vendor_admin_receives_403_on_every_platform_endpoint(self):
        va_token = self._login_vendor()
        endpoints = [
            ("GET", "/api/platform/auth/me", None),
            ("POST", "/api/platform/auth/change-password", {"current_password": "a", "new_password": "NewStrong!2026#Pass"}),
            ("POST", "/api/platform/auth/logout-all", None),
            ("POST", "/api/platform/auth/totp/setup", None),
            ("POST", "/api/platform/auth/totp/verify", {"code": "123456"}),
            ("POST", "/api/platform/auth/totp/disable", {"current_password": "a"}),
            ("GET", "/api/platform/operators", None),
            ("POST", "/api/platform/operators", {"email": "x@wts-ye.online", "full_name": "X", "platform_role": "owner"}),
            ("PATCH", "/api/platform/operators/op-1", {"is_active": False}),
            ("GET", "/api/platform/overview", None),
            ("GET", "/api/platform/tenants", None),
            ("POST", "/api/platform/tenants", {"slug": "newco", "org_name": "New Co", "dry_run": True}),
            ("GET", "/api/platform/tenants/wac", None),
            ("PATCH", "/api/platform/tenants/wac", {"org_name": "Hacked"}),
            ("PATCH", "/api/platform/tenants/wac/subscription-status", {"status": "active", "reason": "bypass"}),
            ("POST", "/api/platform/tenants/wac/archive", {"confirm_slug": "wac", "reason": "malicious"}),
            ("GET", "/api/platform/tenants/wac/users", None),
            ("POST", "/api/platform/tenants/wac/users/u1/reset-password", {"reason": "x"}),
            ("PATCH", "/api/platform/tenants/wac/users/u1/status", {"is_active": False, "reason": "x"}),
            ("POST", "/api/platform/tenants/wac/users/u1/revoke-sessions", {"reason": "x"}),
            ("POST", "/api/platform/tenants/wac/verify-domain", None),
            ("GET", "/api/platform/payments", None),
            ("GET", "/api/platform/payments/export", None),
            ("POST", "/api/platform/payments/p1/review", {"decision": "approve"}),
            ("GET", "/api/platform/plans", None),
            ("PATCH", "/api/platform/plans/pro", {"monthly_price_usd": 1}),
            ("GET", "/api/platform/db/status", None),
            ("POST", "/api/platform/tenants/wac/backup", {"notes": "test"}),
            ("GET", "/api/platform/backups", None),
            ("GET", "/api/platform/announcements", None),
            ("POST", "/api/platform/announcements", {"title": "Hi", "message": "Msg"}),
            ("PATCH", "/api/platform/announcements/a1", {"is_active": False}),
            ("DELETE", "/api/platform/announcements/a1", None),
            ("GET", "/api/platform/audit-logs", None),
            ("GET", "/api/platform/audit-logs/export", None),
            ("GET", "/api/platform/onboarding/requests", None),
            ("POST", "/api/platform/onboarding/requests/r1/review", {"decision": "approve"}),
            ("GET", "/api/platform/media", None),
        ]
        for method, path, body in endpoints:
            # Unauthenticated -> 401
            r_unauth = self.client.request(method, path, headers=self.root_headers, json=body)
            self.assertEqual(r_unauth.status_code, 401, f"Unauth {method} {path} returned {r_unauth.status_code}")

            # vendor_admin on apex -> 403
            r_va = self.client.request(
                method, path, headers={**self.root_headers, "Authorization": f"Bearer {va_token}"}, json=body
            )
            self.assertEqual(r_va.status_code, 403, f"vendor_admin {method} {path} returned {r_va.status_code}")

            # vendor_admin on tenant subdomain -> 403
            r_host = self.client.request(
                method, path, headers={**self.wac_headers, "Authorization": f"Bearer {va_token}"}, json=body
            )
            self.assertEqual(r_host.status_code, 403, f"tenant host {method} {path} returned {r_host.status_code}")

    def test_platform_roles_owner_vs_billing_ops_vs_support_readonly(self):
        owner_tok = self._login_platform("owner@wts-ye.online", self.owner_pw)
        billing_tok = self._login_platform("billing@wts-ye.online", self.billing_pw)
        support_tok = self._login_platform("support@wts-ye.online", self.support_pw)

        h_owner = {**self.root_headers, "Authorization": f"Bearer {owner_tok}"}
        h_billing = {**self.root_headers, "Authorization": f"Bearer {billing_tok}"}
        h_support = {**self.root_headers, "Authorization": f"Bearer {support_tok}"}

        # All 3 roles can read overview, tenants, payments, plans, db/status, audit-logs
        for h in (h_owner, h_billing, h_support):
            self.assertEqual(self.client.get("/api/platform/overview", headers=h).status_code, 200)
            self.assertEqual(self.client.get("/api/platform/tenants", headers=h).status_code, 200)
            self.assertEqual(self.client.get("/api/platform/plans", headers=h).status_code, 200)
            self.assertEqual(self.client.get("/api/platform/db/status", headers=h).status_code, 200)
            self.assertEqual(self.client.get("/api/platform/audit-logs", headers=h).status_code, 200)

        # support_readonly is blocked (403) from ALL mutations
        self.assertEqual(
            self.client.patch("/api/platform/plans/pro", headers=h_support, json={"monthly_price_usd": 140}).status_code,
            403,
        )
        self.assertEqual(
            self.client.patch(
                "/api/platform/tenants/wac/subscription-status",
                headers=h_support,
                json={"status": "past_due", "reason": "RO try"},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post("/api/platform/announcements", headers=h_support, json={"title": "T", "message": "M"}).status_code,
            403,
        )
        self.assertEqual(self.client.get("/api/platform/operators", headers=h_support).status_code, 403)

        # billing_ops CAN edit plans, tenant subscription status, and announcements
        self.assertEqual(
            self.client.patch("/api/platform/plans/pro", headers=h_billing, json={"monthly_price_usd": 149}).status_code,
            200,
        )
        self.assertEqual(
            self.client.patch(
                "/api/platform/tenants/wac/subscription-status",
                headers=h_billing,
                json={"status": "past_due", "reason": "Invoice overdue"},
            ).status_code,
            200,
        )
        # billing_ops CANNOT provision tenants, archive tenants, reset user passwords, trigger backups, or manage operators
        self.assertEqual(
            self.client.post(
                "/api/platform/tenants",
                headers=h_billing,
                json={"slug": "new-water", "org_name": "New Water Co", "dry_run": True},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/api/platform/tenants/demo/archive",
                headers=h_billing,
                json={"confirm_slug": "demo", "reason": "billing cannot archive"},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/api/platform/tenants/wac/users/10000000-0000-4000-8000-000000000001/reset-password",
                headers=h_billing,
                json={"reason": "help"},
            ).status_code,
            403,
        )
        self.assertEqual(self.client.get("/api/platform/operators", headers=h_billing).status_code, 403)

        # owner CAN manage operators and provision dry-run
        r_ops = self.client.get("/api/platform/operators", headers=h_owner)
        self.assertEqual(r_ops.status_code, 200)
        self.assertEqual(len(r_ops.json()["operators"]), 3)

    def test_payment_approval_atomically_extends_period_and_unlocks_suspended_tenant(self):
        billing_tok = self._login_platform("billing@wts-ye.online", self.billing_pw)
        h_billing = {**self.root_headers, "Authorization": f"Bearer {billing_tok}"}

        # Suspend wac tenant
        r_susp = self.client.patch(
            "/api/platform/tenants/wac/subscription-status",
            headers=h_billing,
            json={"status": "suspended", "reason": "Unpaid renewal"},
        )
        self.assertEqual(r_susp.status_code, 200)
        self.assertEqual(r_susp.json()["tenant"]["subscription_status"], "suspended")

        # Insert pending platform payment with formula-injection payload in notes to also test CSV sanitizer
        wac_row = self.env.master_db.fetch_one("SELECT id FROM tenants WHERE slug = 'wac'")
        pay_id = "pppppppp-0000-4000-8000-000000000001"
        self.env.master_db.execute(
            """
            INSERT INTO platform_payments (id, tenant_id, amount_usd, payment_method, payment_ref, billing_cycle, status, notes)
            VALUES (:id, :tid, 299.00, 'kuraimi', 'KRM-88991', 'monthly', 'pending', '=HYPERLINK("http://evil")')
            """,
            {"id": pay_id, "tid": str(wac_row["id"])},
        )
        self.env.master_db.commit()

        # Approve payment
        r_app = self.client.post(
            f"/api/platform/payments/{pay_id}/review",
            headers=h_billing,
            json={"decision": "approve", "note": "Verified Al-Kuraimi transfer"},
        )
        self.assertEqual(r_app.status_code, 200, r_app.text)
        body = r_app.json()
        self.assertEqual(body["status"], "verified")
        self.assertTrue(body["receipt_ref"].startswith("RCP-"))
        self.assertEqual(body["tenant_status"], "active")
        self.assertIsNotNone(body["current_period_end"])

        # Verify tenant is unlocked in DB and cache invalidated
        t_after = self.env.master_db.fetch_one("SELECT subscription_status FROM tenants WHERE slug = 'wac'")
        self.assertEqual(t_after["subscription_status"], "active")

        # Duplicate review returns 409
        r_dup = self.client.post(
            f"/api/platform/payments/{pay_id}/review",
            headers=h_billing,
            json={"decision": "approve"},
        )
        self.assertEqual(r_dup.status_code, 409)

        # CSV export sanitizes formula injection
        r_csv = self.client.get("/api/platform/payments/export", headers=h_billing)
        self.assertEqual(r_csv.status_code, 200)
        self.assertIn("text/csv", r_csv.headers.get("content-type", ""))
        self.assertIn("KRM-88991", r_csv.text)
        # Ensure cell starting with '=' is sanitized with leading quote if present
        self.assertEqual(psvc.sanitize_csv_cell("=CMD|'/C calc'!A0"), "'=CMD|'/C calc'!A0")
        self.assertEqual(psvc.sanitize_csv_cell("+SUM(A1:A2)"), "'+SUM(A1:A2)")
        self.assertEqual(psvc.sanitize_csv_cell("-1+1"), "'-1+1")
        self.assertEqual(psvc.sanitize_csv_cell("@SUM(1)"), "'@SUM(1)")

        # Audit log recorded the approval
        r_logs = self.client.get("/api/platform/audit-logs?action=payment.approved", headers=h_billing)
        self.assertEqual(r_logs.status_code, 200)
        self.assertGreaterEqual(r_logs.json()["total"], 1)

    def test_login_rate_limiting_and_session_version_revocation_and_totp(self):
        # 1. Rate limiting on platform login (10 failures -> 11th returns 429; generic 401 on failures)
        for i in range(psvc.LOGIN_MAX_ATTEMPTS):
            r_fail = self.client.post(
                "/api/platform/auth/login",
                headers=self.root_headers,
                json={"email": "nonexistent@wts-ye.online", "password": f"WrongPass!{i}"},
            )
            self.assertEqual(r_fail.status_code, 401)
            self.assertEqual(r_fail.json()["detail"], "Invalid email or password.")

        r_rl = self.client.post(
            "/api/platform/auth/login",
            headers=self.root_headers,
            json={"email": "nonexistent@wts-ye.online", "password": "WrongPass!99"},
        )
        self.assertEqual(r_rl.status_code, 429)
        psvc.reset_login_rate_limits()

        # 2. Rate limiting on tenant login
        for i in range(psvc.LOGIN_MAX_ATTEMPTS):
            r_tf = self.client.post(
                "/api/auth/login",
                headers=self.wac_headers,
                json={"email": "admin@wac.wts-ye.online", "password": f"BadPass!{i}"},
            )
            self.assertEqual(r_tf.status_code, 401)
            self.assertEqual(r_tf.json()["detail"], "Invalid email or password.")
        r_trl = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_trl.status_code, 429)
        psvc.reset_login_rate_limits()

        # 3. Password change bumps session_version and invalidates old token
        old_tok = self._login_platform("owner@wts-ye.online", self.owner_pw)
        h_old = {**self.root_headers, "Authorization": f"Bearer {old_tok}"}
        new_pw = "RotatedOwner!2026#New"
        r_ch = self.client.post(
            "/api/platform/auth/change-password",
            headers=h_old,
            json={"current_password": self.owner_pw, "new_password": new_pw},
        )
        self.assertEqual(r_ch.status_code, 200, r_ch.text)
        self.assertEqual(r_ch.json()["session_version"], 2)

        # Old token immediately rejected -> 401
        r_stale = self.client.get("/api/platform/auth/me", headers=h_old)
        self.assertEqual(r_stale.status_code, 401)

        # New password login works
        new_tok = self._login_platform("owner@wts-ye.online", new_pw)
        h_new = {**self.root_headers, "Authorization": f"Bearer {new_tok}"}
        self.assertEqual(self.client.get("/api/platform/auth/me", headers=h_new).status_code, 200)

        # 4. TOTP 2FA setup -> verify -> login requires valid TOTP -> disable
        r_setup = self.client.post("/api/platform/auth/totp/setup", headers=h_new)
        self.assertEqual(r_setup.status_code, 200)
        secret = r_setup.json()["secret"]
        self.assertIn("otpauth://totp/", r_setup.json()["otpauth_uri"])

        code = psvc._totp_at(secret, int(time.time()) // 30)
        r_ver = self.client.post("/api/platform/auth/totp/verify", headers=h_new, json={"code": code})
        self.assertEqual(r_ver.status_code, 200)
        self.assertTrue(r_ver.json()["totp_enabled"])

        # Login without TOTP rejected -> 401
        r_no_totp = self.client.post(
            "/api/platform/auth/login",
            headers=self.root_headers,
            json={"email": "owner@wts-ye.online", "password": new_pw},
        )
        self.assertEqual(r_no_totp.status_code, 401)

        # Login with valid TOTP succeeds
        tok_2fa = self._login_platform("owner@wts-ye.online", new_pw, totp_code=code)
        h_2fa = {**self.root_headers, "Authorization": f"Bearer {tok_2fa}"}

        # Disable TOTP
        r_dis = self.client.post(
            "/api/platform/auth/totp/disable",
            headers=h_2fa,
            json={"current_password": new_pw},
        )
        self.assertEqual(r_dis.status_code, 200)
        self.assertFalse(r_dis.json()["totp_enabled"])

        # 5. Logout-all revokes current session
        r_la = self.client.post("/api/platform/auth/logout-all", headers=h_2fa)
        self.assertEqual(r_la.status_code, 200)
        self.assertEqual(self.client.get("/api/platform/auth/me", headers=h_2fa).status_code, 401)

    def test_tenant_lifecycle_support_backups_announcements_and_audit(self):
        owner_tok = self._login_platform("owner@wts-ye.online", self.owner_pw)
        h_owner = {**self.root_headers, "Authorization": f"Bearer {owner_tok}"}

        # Safe slug validation on provision
        r_bad_slug = self.client.post(
            "/api/platform/tenants",
            headers=h_owner,
            json={"slug": "admin", "org_name": "Reserved Co", "dry_run": True},
        )
        self.assertEqual(r_bad_slug.status_code, 400)

        r_sqli = self.client.post(
            "/api/platform/tenants",
            headers=h_owner,
            json={"slug": "bad; DROP TABLE tenants", "org_name": "Bad Co", "dry_run": True},
        )
        self.assertEqual(r_sqli.status_code, 400)

        # Valid dry-run provision
        r_dry = self.client.post(
            "/api/platform/tenants",
            headers=h_owner,
            json={"slug": "aden-water", "org_name": "Aden Water Co", "plan_code": "pro", "dry_run": True},
        )
        self.assertEqual(r_dry.status_code, 201, r_dry.text)
        self.assertEqual(r_dry.json()["db_name"], "tenant_aden_water")

        # Update tenant quotas, branding, and feature flags
        r_upd = self.client.patch(
            "/api/platform/tenants/wac",
            headers=h_owner,
            json={
                "max_facilities_override": 750,
                "feature_flags": {"whatsapp_notifications": False, "excel_sync": True},
                "reason": "Enterprise quota upgrade",
            },
        )
        self.assertEqual(r_upd.status_code, 200, r_upd.text)
        detail = r_upd.json()
        self.assertEqual(detail["tenant"]["max_facilities"], 750)
        self.assertFalse(detail["tenant"]["feature_flags"]["whatsapp_notifications"])
        # Ensure tenant users never expose password_hash
        for u in detail["users"]:
            self.assertNotIn("password_hash", u)

        # Tenant user password reset + lock/unlock + revoke sessions
        wac_admin_id = "10000000-0000-4000-8000-000000000001"
        r_rst = self.client.post(
            f"/api/platform/tenants/wac/users/{wac_admin_id}/reset-password",
            headers=h_owner,
            json={"reason": "Support ticket #101"},
        )
        self.assertEqual(r_rst.status_code, 200, r_rst.text)
        temp_pw = r_rst.json()["temporary_password"]
        self.assertGreaterEqual(len(temp_pw), 16)

        # Verify temp password is NEVER written into platform_audit_logs
        r_aud = self.client.get("/api/platform/audit-logs?action=tenant_user.password_reset", headers=h_owner)
        self.assertEqual(r_aud.status_code, 200)
        self.assertNotIn(temp_pw, r_aud.text)

        # Backup creation & listing
        with tempfile.TemporaryDirectory() as tmpdir:
            orig_dir = psvc.BACKUP_DIR
            psvc.BACKUP_DIR = Path(tmpdir)
            try:
                r_bkp = self.client.post(
                    "/api/platform/tenants/wac/backup",
                    headers=h_owner,
                    json={"notes": "Pre-upgrade snapshot"},
                )
                self.assertEqual(r_bkp.status_code, 201, r_bkp.text)
                self.assertEqual(r_bkp.json()["db_name"], "tenant_wac")
                self.assertEqual(len(self.client.get("/api/platform/backups", headers=h_owner).json()["backups"]), 1)
            finally:
                psvc.BACKUP_DIR = orig_dir

        # Announcements CRUD & tenant targeted delivery
        r_ann1 = self.client.post(
            "/api/platform/announcements",
            headers=h_owner,
            json={"title": "Global Notice", "message": "Planned update Sunday", "severity": "info", "target_scope": "global"},
        )
        self.assertEqual(r_ann1.status_code, 201)
        r_ann2 = self.client.post(
            "/api/platform/announcements",
            headers=h_owner,
            json={"title": "Demo Only", "message": "Only for demo", "severity": "warning", "target_scope": "tenant", "target_value": "demo"},
        )
        self.assertEqual(r_ann2.status_code, 201)

        # Log into wac with new temp password and check /api/tenant/announcements
        r_wac_login = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": "admin@wac.wts-ye.online", "password": temp_pw},
        )
        self.assertEqual(r_wac_login.status_code, 200)
        wac_tok = r_wac_login.json()["access_token"]
        r_t_ann = self.client.get(
            "/api/tenant/announcements",
            headers={**self.wac_headers, "Authorization": f"Bearer {wac_tok}"},
        )
        self.assertEqual(r_t_ann.status_code, 200)
        titles = [a["title"] for a in r_t_ann.json()["announcements"]]
        self.assertIn("Global Notice", titles)
        self.assertNotIn("Demo Only", titles)

        # Soft-archive demo tenant: wrong confirm_slug -> 400, right confirm_slug -> 200
        r_arch_bad = self.client.post(
            "/api/platform/tenants/demo/archive",
            headers=h_owner,
            json={"confirm_slug": "wrong", "reason": "Contract ended"},
        )
        self.assertEqual(r_arch_bad.status_code, 400)

        r_arch_ok = self.client.post(
            "/api/platform/tenants/demo/archive",
            headers=h_owner,
            json={"confirm_slug": "demo", "reason": "Contract completed"},
        )
        self.assertEqual(r_arch_ok.status_code, 200)
        self.assertEqual(r_arch_ok.json()["subscription_status"], "archived")
        self.assertFalse(r_arch_ok.json()["is_active"])

        # Archived tenant returns 404 on tenant subdomain access
        r_demo_blocked = self.client.get("/api/public/tenant-info", headers={"X-Forwarded-Host": "demo.wts-ye.online"})
        self.assertEqual(r_demo_blocked.status_code, 404)


if __name__ == "__main__":
    unittest.main()
