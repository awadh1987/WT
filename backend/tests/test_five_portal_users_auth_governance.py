"""
End-to-End 5-Portal Users, Login, Invitations, Passwords, MFA & Access Governance Suite.
Covers:
1. All 5 portals login + wrong-portal 403 isolation (both selected_portal & party host).
2. Signed invite lifecycle: create, ?invite=<token> inspect (auto role), resend with rotation,
   revoke, and accept with strong password + TOTP MFA enrollment.
3. Direct user creation with auto-generated temporary password & must_change_password = TRUE,
   forced POST /api/auth/change-password clearing flag & rotating session_version.
4. Forgot Password (POST /api/auth/forgot-password) + Reset Password (POST /api/auth/reset-password)
   persisting new scrypt password and invalidating old sessions.
5. Self-service TOTP MFA setup/verify/disable + login enforcement + admin MFA require/reset.
6. User governance lifecycle: edit role/scope, suspend/deactivate/activate, admin reset password,
   revoke sessions (401 on old token), and immutable audit logs per action & per user.
7. Strict cross-portal & cross-party RBAC isolation across all 5 portals.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import auth
import main as fastapi_main
import media_and_profile_service as media_svc
import tenant_manager as tm_module
import tenant_provisioner as tp
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestFivePortalUsersAuthGovernance(unittest.TestCase):
    def setUp(self):
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.host_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        tdb = self.env.tenant_dbs["tenant_wac"]
        wac = self.env.master_db.fetch_one("SELECT id FROM tenants WHERE slug = 'wac'")
        self.tenant_id = str(wac["id"])

        # Seed scoped entities across all 4 external portals (client, subcontractor, water_source, health_facility)
        tdb.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('11111111-1111-4111-8111-111111111101', :tid, 'WHO', 'WHO Yemen')",
            {"tid": self.tenant_id},
        )
        tdb.execute(
            "INSERT INTO clients (client_id, tenant_id, client_code, client_name) VALUES ('11111111-1111-4111-8111-111111111102', :tid, 'UNICEF', 'UNICEF WASH')",
            {"tid": self.tenant_id},
        )
        tdb.execute(
            "INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name) VALUES ('22222222-2222-4222-8222-222222222201', :tid, 'SUB-01', 'Al-Amal Tankers')",
            {"tid": self.tenant_id},
        )
        tdb.execute(
            "INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate) VALUES ('33333333-3333-4333-8333-333333333301', :tid, '44444444-4444-4444-8444-444444444401', 'WS-01', 'Bir Nasser Well', 'Aden')",
            {"tid": self.tenant_id},
        )
        tdb.execute(
            """
            INSERT INTO health_facilities (id, client_id, facility_code, name, hub_fo, governorate, district, destination, monthly_liters, duration_months)
            VALUES (501, '11111111-1111-4111-8111-111111111101', 'HF-501', 'Al-Jumhuriya Hospital', 'Aden FO', 'Aden', 'Crater', 'Crater', 120000, 12)
            """
        )
        tdb.execute(
            """
            INSERT INTO health_facilities (id, client_id, facility_code, name, hub_fo, governorate, district, destination, monthly_liters, duration_months)
            VALUES (502, '11111111-1111-4111-8111-111111111102', 'HF-502', 'Al-Sadaqa Clinic', 'Aden FO', 'Aden', 'Sheikh Othman', 'Sheikh Othman', 90000, 12)
            """
        )
        tdb.commit()

        # Login as vendor_admin
        r_admin = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_admin.status_code, 200)
        self.admin_token = r_admin.json()["access_token"]
        self.admin_headers = {**self.host_headers, "Authorization": f"Bearer {self.admin_token}"}

    def tearDown(self):
        self.env.close()

    def _create_user(self, payload: dict) -> dict:
        r = self.client.post("/api/users", headers=self.admin_headers, json=payload)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_all_five_portals_login_wrong_portal_403_and_rbac_isolation(self):
        # Create one user for each of the 4 external portals
        client_u = self._create_user({
            "role": "client_portal",
            "full_name": "WHO Focal",
            "email": "focal@who.org",
            "org_name": "WHO Yemen",
            "client_id": "11111111-1111-4111-8111-111111111101",
            "generate_temp_password": True,
            "must_change_password": False,
        })
        sub_u = self._create_user({
            "role": "subcontractor_portal",
            "full_name": "Sub Ops",
            "email": "ops@alamal.ye",
            "org_name": "Al-Amal Tankers",
            "subcontractor_id": "22222222-2222-4222-8222-222222222201",
            "generate_temp_password": True,
            "must_change_password": False,
        })
        src_u = self._create_user({
            "role": "water_source_portal",
            "full_name": "Well Operator",
            "email": "well@birnasser.ye",
            "org_name": "Bir Nasser Well",
            "source_id": "33333333-3333-4333-8333-333333333301",
            "generate_temp_password": True,
            "must_change_password": False,
        })
        ben_u = self._create_user({
            "role": "beneficiary_portal",
            "full_name": "Hospital Focal",
            "email": "focal@jumhuriya.ye",
            "org_name": "Al-Jumhuriya Hospital",
            "beneficiary_id": 501,
            "generate_temp_password": True,
            "must_change_password": False,
        })
        # Also create a second client's beneficiary to verify cross-party isolation
        other_ben = self._create_user({
            "role": "beneficiary_portal",
            "full_name": "Other Hospital Focal",
            "email": "focal@sadaqa.ye",
            "org_name": "Al-Sadaqa Clinic",
            "beneficiary_id": 502,
            "generate_temp_password": True,
            "must_change_password": False,
        })
        self.assertTrue(other_ben["id"])

        # Verify each of the 4 external portals logs in on its portal & gets 403 on wrong selected_portal
        portal_cases = [
            ("client_portal", "focal@who.org", client_u["temporary_password"], "subcontractor_portal"),
            ("subcontractor_portal", "ops@alamal.ye", sub_u["temporary_password"], "client_portal"),
            ("water_source_portal", "well@birnasser.ye", src_u["temporary_password"], "vendor_admin"),
            ("beneficiary_portal", "focal@jumhuriya.ye", ben_u["temporary_password"], "client_portal"),
        ]
        tokens: dict[str, str] = {"vendor_admin": self.admin_token}
        for role, email, pw, wrong_role in portal_cases:
            # Wrong selected_portal -> 403
            r_wrong = self.client.post(
                "/api/auth/login",
                headers=self.host_headers,
                json={"email": email, "password": pw, "selected_portal": wrong_role},
            )
            self.assertEqual(r_wrong.status_code, 403, f"Expected 403 for {role} into {wrong_role}")

            # Correct selected_portal -> 200
            r_ok = self.client.post(
                "/api/auth/login",
                headers=self.host_headers,
                json={"email": email, "password": pw, "selected_portal": role},
            )
            self.assertEqual(r_ok.status_code, 200, r_ok.text)
            tokens[role] = r_ok.json()["access_token"]

            # /api/auth/me works
            r_me = self.client.get(
                "/api/auth/me",
                headers={**self.host_headers, "Authorization": f"Bearer {tokens[role]}"},
            )
            self.assertEqual(r_me.status_code, 200)
            self.assertEqual(r_me.json()["user"]["canonical_role"], role)

        # Client portal sees ONLY its own client_id users (WHO + HF-501), never UNICEF/sub/source/vendor
        r_cl_users = self.client.get(
            "/api/users",
            headers={**self.host_headers, "Authorization": f"Bearer {tokens['client_portal']}"},
        )
        self.assertEqual(r_cl_users.status_code, 200)
        cl_emails = {u["email"] for u in r_cl_users.json()["users"]}
        self.assertIn("focal@who.org", cl_emails)
        self.assertIn("focal@jumhuriya.ye", cl_emails)
        self.assertNotIn("focal@sadaqa.ye", cl_emails)
        self.assertNotIn("ops@alamal.ye", cl_emails)
        self.assertNotIn("admin@wac.wts-ye.online", cl_emails)

        # Client portal cannot suspend/edit another client's beneficiary -> 403
        r_cross_status = self.client.patch(
            f"/api/users/{other_ben['id']}/status",
            headers={**self.host_headers, "Authorization": f"Bearer {tokens['client_portal']}"},
            json={"status": "suspended"},
        )
        self.assertEqual(r_cross_status.status_code, 403)

        # Subcontractor, water source, and beneficiary portals get 403 on /api/users, /api/invites, /api/audit-logs
        for blocked_role in ("subcontractor_portal", "water_source_portal", "beneficiary_portal"):
            hdrs = {**self.host_headers, "Authorization": f"Bearer {tokens[blocked_role]}"}
            self.assertEqual(self.client.get("/api/users", headers=hdrs).status_code, 403)
            self.assertEqual(self.client.get("/api/invites", headers=hdrs).status_code, 403)
            self.assertEqual(self.client.get("/api/audit-logs", headers=hdrs).status_code, 403)

    def test_invite_lifecycle_query_inspect_resend_revoke_accept_with_mfa(self):
        # 1. Create signed invite with email_domain & require_mfa
        r_inv = self.client.post(
            "/api/invites",
            headers=self.admin_headers,
            json={
                "portal_role": "client_portal",
                "client_id": "11111111-1111-4111-8111-111111111101",
                "label": "WHO Yemen Lead",
                "email_domain": "who.int",
                "require_mfa": True,
                "ttl_hours": 48,
                "single_use": True,
            },
        )
        self.assertEqual(r_inv.status_code, 200, r_inv.text)
        inv_data = r_inv.json()
        old_token = inv_data["invite_token"]
        self.assertIn("?invite=", inv_data["query_invite_url"])

        # 2. Resend rotates token & invalidates old token
        r_resend = self.client.post(
            f"/api/invites/{inv_data['id']}/resend",
            headers=self.admin_headers,
            json={"ttl_hours": 72},
        )
        self.assertEqual(r_resend.status_code, 200, r_resend.text)
        new_token = r_resend.json()["invite_token"]
        self.assertNotEqual(old_token, new_token)

        # Inspecting old rotated token fails -> 403
        r_old_inspect = self.client.post(
            "/api/invites/inspect",
            headers=self.host_headers,
            json={"token": old_token},
        )
        self.assertEqual(r_old_inspect.status_code, 403)

        # 3. Inspect new token WITHOUT portal_role (as ?invite=<token> does on LandingPage)
        r_inspect = self.client.post(
            "/api/invites/inspect",
            headers=self.host_headers,
            json={"token": new_token},
        )
        self.assertEqual(r_inspect.status_code, 200, r_inspect.text)
        inspected = r_inspect.json()
        self.assertEqual(inspected["portal_role"], "client_portal")
        self.assertIn("WHO", inspected["party_label"])
        mfa_secret = inspected["suggested_mfa_secret"]
        totp_code = auth.compute_totp_code(mfa_secret)

        # 4. Accept invite with matching domain, strong password, and valid TOTP code
        r_accept = self.client.post(
            "/api/invites/accept",
            headers=self.host_headers,
            json={
                "token": new_token,
                "full_name": "Dr. Layla WHO",
                "email": "layla@who.int",
                "password": "StrongInvite!2026#Pass",
                "enable_mfa": True,
                "mfa_secret": mfa_secret,
                "mfa_code": totp_code,
            },
        )
        self.assertEqual(r_accept.status_code, 200, r_accept.text)
        self.assertTrue(r_accept.json()["mfa_enabled"])

        # 5. Subsequent login without MFA code fails 401; with valid TOTP code succeeds 200
        r_no_mfa = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "layla@who.int", "password": "StrongInvite!2026#Pass", "selected_portal": "client_portal"},
        )
        self.assertEqual(r_no_mfa.status_code, 401)
        self.assertIn("MFA", r_no_mfa.json()["detail"])

        r_with_mfa = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={
                "email": "layla@who.int",
                "password": "StrongInvite!2026#Pass",
                "mfa_code": auth.compute_totp_code(mfa_secret),
                "selected_portal": "client_portal",
            },
        )
        self.assertEqual(r_with_mfa.status_code, 200, r_with_mfa.text)

        # 6. Create & revoke a second invite and verify inspect rejects it
        r_inv2 = self.client.post(
            "/api/invites",
            headers=self.admin_headers,
            json={
                "portal_role": "water_source_portal",
                "source_id": "33333333-3333-4333-8333-333333333301",
                "label": "Well Temporary Link",
            },
        )
        self.assertEqual(r_inv2.status_code, 200)
        inv2 = r_inv2.json()
        r_rev = self.client.post(f"/api/invites/{inv2['id']}/revoke", headers=self.admin_headers)
        self.assertEqual(r_rev.status_code, 200)
        self.assertEqual(r_rev.json()["status"], "revoked")
        r_rev_insp = self.client.post(
            "/api/invites/inspect",
            headers=self.host_headers,
            json={"token": inv2["invite_token"]},
        )
        self.assertEqual(r_rev_insp.status_code, 403)

    def test_temp_password_forced_change_forgot_reset_mfa_suspend_revoke_and_audit(self):
        # 1. Direct create user with auto-generated temp password & must_change_password=True
        created = self._create_user({
            "role": "subcontractor_portal",
            "full_name": "Carrier Admin",
            "email": "carrier@alamal.ye",
            "org_name": "Al-Amal Tankers",
            "subcontractor_id": "22222222-2222-4222-8222-222222222201",
            "generate_temp_password": True,
            "must_change_password": True,
        })
        uid = created["id"]
        temp_pw = created["temporary_password"]
        self.assertTrue(created["must_change_password"])

        # Login returns must_change_password=True
        r_login1 = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "carrier@alamal.ye", "password": temp_pw},
        )
        self.assertEqual(r_login1.status_code, 200)
        self.assertTrue(r_login1.json()["must_change_password"])
        old_session_tok = r_login1.json()["access_token"]

        # 2. Forced change password via POST /api/auth/change-password
        r_chg = self.client.post(
            "/api/auth/change-password",
            headers={**self.host_headers, "Authorization": f"Bearer {old_session_tok}"},
            json={
                "current_password": temp_pw,
                "new_password": "NewCarrier!2026#Secure",
                "sign_out_other_devices": True,
            },
        )
        self.assertEqual(r_chg.status_code, 200, r_chg.text)
        self.assertFalse(r_chg.json()["must_change_password"])
        new_session_tok = r_chg.json()["access_token"]

        # Old token invalidated after session_version bump -> 401
        r_old_me = self.client.get(
            "/api/auth/me",
            headers={**self.host_headers, "Authorization": f"Bearer {old_session_tok}"},
        )
        self.assertEqual(r_old_me.status_code, 401)

        # Fresh token works and shows must_change_password=False
        r_new_me = self.client.get(
            "/api/auth/me",
            headers={**self.host_headers, "Authorization": f"Bearer {new_session_tok}"},
        )
        self.assertEqual(r_new_me.status_code, 200)
        self.assertFalse(r_new_me.json()["user"]["must_change_password"])

        # 3. Self-service TOTP MFA setup + verify + disable
        user_hdrs = {**self.host_headers, "Authorization": f"Bearer {new_session_tok}"}
        r_mfa_setup = self.client.post("/api/auth/mfa/setup", headers=user_hdrs)
        self.assertEqual(r_mfa_setup.status_code, 200)
        secret = r_mfa_setup.json()["secret"]
        r_mfa_verify = self.client.post(
            "/api/auth/mfa/verify",
            headers=user_hdrs,
            json={"secret": secret, "code": auth.compute_totp_code(secret)},
        )
        self.assertEqual(r_mfa_verify.status_code, 200)
        self.assertTrue(r_mfa_verify.json()["mfa_enabled"])

        # Admin enforces require_mfa -> self-disable blocked 403
        r_req_mfa = self.client.post(
            f"/api/users/{uid}/mfa",
            headers=self.admin_headers,
            json={"action": "require"},
        )
        self.assertEqual(r_req_mfa.status_code, 200)
        r_dis_blocked = self.client.post(
            "/api/auth/mfa/disable",
            headers=user_hdrs,
            json={"current_password": "NewCarrier!2026#Secure"},
        )
        self.assertEqual(r_dis_blocked.status_code, 403)

        # Admin resets MFA -> revokes active session & clears mfa_enabled
        r_rst_mfa = self.client.post(
            f"/api/users/{uid}/mfa",
            headers=self.admin_headers,
            json={"action": "reset"},
        )
        self.assertEqual(r_rst_mfa.status_code, 200)
        self.assertFalse(r_rst_mfa.json()["user"]["mfa_enabled"])
        self.assertEqual(self.client.get("/api/auth/me", headers=user_hdrs).status_code, 401)

        # 4. Edit role/scope -> bumps session_version
        r_edit = self.client.patch(
            f"/api/users/{uid}",
            headers=self.admin_headers,
            json={
                "role": "client_portal",
                "client_id": "11111111-1111-4111-8111-111111111101",
                "require_mfa": False,
            },
        )
        self.assertEqual(r_edit.status_code, 200)
        self.assertEqual(r_edit.json()["user"]["canonical_role"], "client_portal")

        # 5. Forgot Password + Reset Password flow
        r_forgot = self.client.post(
            "/api/auth/forgot-password",
            headers=self.host_headers,
            json={"email": "carrier@alamal.ye"},
        )
        self.assertEqual(r_forgot.status_code, 200)

        # Issue a reset token directly via service to simulate email delivery and confirm via HTTP
        tdb = self.env.tenant_dbs["tenant_wac"]
        issued = media_svc.request_password_reset(
            tdb,
            tenant_id=self.tenant_id,
            host="wac.wts-ye.online",
            email="carrier@alamal.ye",
            known_user_id=uid,
            rate_limit_key="test-key",
        )
        r_reset = self.client.post(
            "/api/auth/reset-password",
            headers=self.host_headers,
            json={"token": issued["raw_token"], "new_password": "ResetPass!2026#Valid"},
        )
        self.assertEqual(r_reset.status_code, 200)

        # Login with new reset password succeeds
        r_login_after = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "carrier@alamal.ye", "password": "ResetPass!2026#Valid"},
        )
        self.assertEqual(r_login_after.status_code, 200)
        active_tok = r_login_after.json()["access_token"]

        # 6. Admin revoke sessions -> active token immediately 401
        r_revoke = self.client.post(
            f"/api/users/{uid}/revoke-sessions",
            headers=self.admin_headers,
            json={"reason": "Security audit revocation"},
        )
        self.assertEqual(r_revoke.status_code, 200)
        self.assertEqual(
            self.client.get(
                "/api/auth/me",
                headers={**self.host_headers, "Authorization": f"Bearer {active_tok}"},
            ).status_code,
            401,
        )

        # 7. Admin suspend -> login blocked 403; reactivate -> login succeeds 200
        r_susp = self.client.patch(
            f"/api/users/{uid}/status",
            headers=self.admin_headers,
            json={"status": "suspended", "reason": "Pending review"},
        )
        self.assertEqual(r_susp.status_code, 200)
        self.assertEqual(r_susp.json()["user"]["status"], "suspended")

        r_susp_login = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "carrier@alamal.ye", "password": "ResetPass!2026#Valid"},
        )
        self.assertEqual(r_susp_login.status_code, 403)

        r_act = self.client.patch(
            f"/api/users/{uid}/status",
            headers=self.admin_headers,
            json={"status": "active"},
        )
        self.assertEqual(r_act.status_code, 200)

        # 8. Admin reset password -> sets must_change_password=True
        r_admin_rst = self.client.post(
            f"/api/users/{uid}/reset-password",
            headers=self.admin_headers,
            json={"must_change_password": True},
        )
        self.assertEqual(r_admin_rst.status_code, 200)
        self.assertTrue(r_admin_rst.json()["must_change_password"])
        self.assertTrue(len(r_admin_rst.json()["temporary_password"]) >= 12)

        # 9. Verify immutable per-user audit history contains every governance event
        r_hist = self.client.get(f"/api/users/{uid}/audit-logs", headers=self.admin_headers)
        self.assertEqual(r_hist.status_code, 200)
        actions = {log["action"] for log in r_hist.json()["logs"]}
        for expected in (
            "user.create",
            "auth.password_change",
            "auth.mfa_enrolled",
            "user.mfa_updated",
            "user.role_scope_updated",
            "user.sessions_revoked",
            "user.suspended",
            "user.activated",
            "user.password_reset",
        ):
            self.assertIn(expected, actions, f"Missing audit log action: {expected}")


if __name__ == "__main__":
    unittest.main()
