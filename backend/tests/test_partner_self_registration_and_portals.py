"""
End-to-End Partner Self-Registration, Strict Party Isolation, Self-Service Account Control,
Party Admin Team Management & Vendor Governance Queue Suite.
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
import tenant_manager as tm_module
import wts_five_portal_service as wts
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestPartnerSelfRegistrationAndPortals(unittest.TestCase):
    def setUp(self):
        wts.clear_self_register_rate_limits_for_tests()
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.host_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        tdb = self.env.tenant_dbs["tenant_wac"]
        wts.ensure_auth_and_invite_schema_upgrades(tdb)
        wac = self.env.master_db.fetch_one("SELECT id FROM tenants WHERE slug = 'wac'")
        self.tenant_id = str(wac["id"])

        # Seed existing sibling client + contract for cross-party isolation & linking checks
        tdb.execute(
            """
            INSERT INTO clients (client_id, tenant_id, client_code, client_name, status)
            VALUES ('aaaa1111-1111-4111-8111-111111111111', :tid, 'SIB-CL', 'Sibling Donor Agency', 'active')
            """,
            {"tid": self.tenant_id},
        )
        tdb.execute(
            """
            INSERT INTO contracts (contract_id, tenant_id, client_id, contract_ref, contract_name, status)
            VALUES ('bbbb2222-2222-4222-8222-222222222222', :tid, 'aaaa1111-1111-4111-8111-111111111111', 'LTA-SIB-01', 'Sibling LTA', 'active')
            """,
            {"tid": self.tenant_id},
        )
        tdb.commit()

        # Vendor Admin login
        r_admin = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r_admin.status_code, 200, r_admin.text)
        self.admin_token = r_admin.json()["access_token"]
        self.admin_headers = {**self.host_headers, "Authorization": f"Bearer {self.admin_token}"}

    def tearDown(self):
        self.env.close()

    def test_self_register_rejects_vendor_admin_403_and_duplicate_email_409(self):
        r_va = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "vendor_admin",
                "full_name": "Unauthorized Admin",
                "email": "rogue@agency.org",
                "password": "StrongRegPass#2026!",
            },
        )
        self.assertEqual(r_va.status_code, 403, r_va.text)

        # Weak password -> 400
        r_weak = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "client_portal",
                "full_name": "Weak Pw",
                "email": "weak@agency.org",
                "password": "short",
                "organization_name": "Org X",
                "governorate": "Aden",
            },
        )
        self.assertEqual(r_weak.status_code, 400, r_weak.text)

        # Valid registration -> 201 + cookie
        r_ok = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "client_portal",
                "full_name": "Nadia Client",
                "email": "Nadia.Client@partner.org",
                "phone": "+967771234567",
                "password": "StrongRegPass#2026!",
                "organization_name": "Horizon Relief",
                "governorate": "Aden",
            },
        )
        self.assertEqual(r_ok.status_code, 201, r_ok.text)
        self.assertIn(auth.COOKIE_NAME, r_ok.cookies)

        # Case-insensitive duplicate email -> 409
        r_dup = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "subcontractor_portal",
                "full_name": "Dup Person",
                "email": "nadia.client@PARTNER.ORG",
                "password": "StrongRegPass#2026!",
                "company_name": "Dup Fleet",
                "governorate": "Aden",
                "truck_count": 3,
            },
        )
        self.assertEqual(r_dup.status_code, 409, r_dup.text)

    def test_all_four_partner_portals_self_register_immediate_login_and_zero_leakage(self):
        cases = [
            (
                "client_portal",
                {
                    "portal_role": "client_portal",
                    "full_name": "Client Lead",
                    "email": "lead@relief-alpha.org",
                    "phone": "+967770001111",
                    "password": "StrongRegPass#2026!",
                    "organization_name": "Relief Alpha",
                    "governorate": "Aden",
                },
                "subcontractor_portal",
                "client",
            ),
            (
                "subcontractor_portal",
                {
                    "portal_role": "subcontractor_portal",
                    "full_name": "Fleet Owner",
                    "email": "dispatch@alnoor-fleet.ye",
                    "phone": "+967770002222",
                    "password": "StrongRegPass#2026!",
                    "company_name": "Al-Noor Fleet",
                    "governorate": "Taiz",
                    "truck_count": 8,
                },
                "client_portal",
                "subcontractor",
            ),
            (
                "water_source_portal",
                {
                    "portal_role": "water_source_portal",
                    "full_name": "Well Manager",
                    "email": "well@alsalam.ye",
                    "phone": "+967770003333",
                    "password": "StrongRegPass#2026!",
                    "source_name": "Bir Al-Salam Well #2",
                    "governorate": "Lahj",
                    "location": "Tuban",
                    "daily_capacity_m3": 350.0,
                },
                "vendor_admin",
                "water_source",
            ),
            (
                "beneficiary_portal",
                {
                    "portal_role": "beneficiary_portal",
                    "full_name": "Facility Focal",
                    "email": "focal@central-hf.ye",
                    "phone": "+967770004444",
                    "password": "StrongRegPass#2026!",
                    "facility_name": "Central District Hospital",
                    "governorate": "Ibb",
                    "district": "Al-Mashannah",
                },
                "client_portal",
                "facility",
            ),
        ]

        tokens: dict[str, str] = {}
        for role, payload, wrong_portal, scope_key in cases:
            r_reg = self.client.post("/api/auth/register", headers=self.host_headers, json=payload)
            self.assertEqual(r_reg.status_code, 201, f"{role}: {r_reg.text}")
            body = r_reg.json()
            self.assertEqual(body["portal_role"], role)
            self.assertEqual(body["onboarding_status"], "self_registered")
            self.assertTrue(body["user"]["is_party_admin"])
            tokens[role] = body["access_token"]

            hdrs = {**self.host_headers, "Authorization": f"Bearer {tokens[role]}"}
            # Immediate /api/auth/me works
            r_me = self.client.get("/api/auth/me", headers=hdrs)
            self.assertEqual(r_me.status_code, 200, r_me.text)
            self.assertEqual(r_me.json()["user"]["canonical_role"], role)
            self.assertTrue(r_me.json()["user"]["is_party_admin"])

            # /api/portal/my-scope returns ONLY own party entity
            r_scope = self.client.get("/api/portal/my-scope", headers=hdrs)
            self.assertEqual(r_scope.status_code, 200, r_scope.text)
            self.assertIsNotNone(r_scope.json()[scope_key])

            # Zero leakage: cannot access vendor admin clients/subcontractors/partner queue
            self.assertEqual(self.client.get("/api/admin/clients", headers=hdrs).status_code, 403)
            self.assertEqual(self.client.get("/api/admin/subcontractors", headers=hdrs).status_code, 403)
            self.assertEqual(self.client.get("/api/admin/partner-registrations", headers=hdrs).status_code, 403)

            # Wrong-portal login mismatch -> 403
            r_wrong = self.client.post(
                "/api/auth/login",
                headers=self.host_headers,
                json={"email": payload["email"], "password": payload["password"], "selected_portal": wrong_portal},
            )
            self.assertEqual(r_wrong.status_code, 403, f"Expected 403 for {role} -> {wrong_portal}")

            # Correct-portal login -> 200
            r_login = self.client.post(
                "/api/auth/login",
                headers=self.host_headers,
                json={"email": payload["email"], "password": payload["password"], "selected_portal": role},
            )
            self.assertEqual(r_login.status_code, 200, r_login.text)

        # Verify immutable audit log contains partner_self_registered events
        r_aud = self.client.get("/api/audit-logs", headers=self.admin_headers)
        self.assertEqual(r_aud.status_code, 200)
        actions = [l["action"] for l in r_aud.json()["logs"]]
        self.assertGreaterEqual(actions.count("partner_self_registered"), 4)

    def test_self_register_with_totp_mfa_and_auto_approve_setting(self):
        # Enable auto_approve_self_registration via Vendor Admin settings
        r_set = self.client.patch(
            "/api/admin/erp-settings",
            headers=self.admin_headers,
            json={"auto_approve_self_registration": True},
        )
        self.assertEqual(r_set.status_code, 200, r_set.text)
        self.assertTrue(r_set.json()["auto_approve_self_registration"])

        # Preview MFA secret & compute valid TOTP code
        r_prev = self.client.post(
            "/api/auth/register/mfa-preview",
            headers=self.host_headers,
            json={"email": "mfa-partner@agency.org"},
        )
        self.assertEqual(r_prev.status_code, 200, r_prev.text)
        secret = r_prev.json()["secret"]
        code = auth.compute_totp_code(secret)

        r_reg = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "client_portal",
                "full_name": "MFA Partner",
                "email": "mfa-partner@agency.org",
                "password": "StrongRegPass#2026!",
                "organization_name": "Secure NGO",
                "governorate": "Aden",
                "enable_mfa": True,
                "mfa_secret": secret,
                "mfa_code": code,
            },
        )
        self.assertEqual(r_reg.status_code, 201, r_reg.text)
        self.assertEqual(r_reg.json()["onboarding_status"], "approved")
        self.assertTrue(r_reg.json()["user"]["mfa_enabled"])

        # Login without MFA code -> 401; with valid code -> 200
        r_no_mfa = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "mfa-partner@agency.org", "password": "StrongRegPass#2026!", "selected_portal": "client_portal"},
        )
        self.assertEqual(r_no_mfa.status_code, 401)
        r_with_mfa = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={
                "email": "mfa-partner@agency.org",
                "password": "StrongRegPass#2026!",
                "selected_portal": "client_portal",
                "mfa_code": auth.compute_totp_code(secret),
            },
        )
        self.assertEqual(r_with_mfa.status_code, 200, r_with_mfa.text)

    def test_self_service_profile_session_revocation_party_team_and_vendor_queue_review(self):
        # 1. Self-register Subcontractor A and Subcontractor B
        r_sub_a = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "subcontractor_portal",
                "full_name": "Sub A Admin",
                "email": "suba@fleet-a.ye",
                "phone": "+967771000001",
                "password": "StrongRegPass#2026!",
                "company_name": "Fleet Alpha",
                "governorate": "Aden",
                "truck_count": 4,
            },
        )
        self.assertEqual(r_sub_a.status_code, 201, r_sub_a.text)
        sub_a_id = r_sub_a.json()["user"]["subcontractor_id"]
        sub_a_token_old = r_sub_a.json()["access_token"]
        sub_a_hdrs = {**self.host_headers, "Authorization": f"Bearer {sub_a_token_old}"}

        r_sub_b = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "subcontractor_portal",
                "full_name": "Sub B Admin",
                "email": "subb@fleet-b.ye",
                "password": "StrongRegPass#2026!",
                "company_name": "Fleet Beta",
                "governorate": "Taiz",
                "truck_count": 6,
            },
        )
        self.assertEqual(r_sub_b.status_code, 201, r_sub_b.text)
        sub_b_id = r_sub_b.json()["user"]["subcontractor_id"]

        # 2. PATCH /api/auth/profile persists full_name, phone, bank details, truck count
        r_prof = self.client.patch(
            "/api/auth/profile",
            headers=sub_a_hdrs,
            json={
                "full_name": "Sub A Updated",
                "phone": "+967779999999",
                "org_name": "Fleet Alpha Logistics",
                "party": {
                    "vendor_name": "Fleet Alpha Logistics",
                    "truck_count": 12,
                    "tax_id": "TAX-SUB-A-99",
                    "bank_details": {"bank_name": "Al-Kuraimi", "account_number": "123456789"},
                },
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        self.assertEqual(r_prof.json()["user"]["full_name"], "Sub A Updated")
        self.assertEqual(r_prof.json()["user"]["phone"], "+967779999999")
        self.assertEqual(r_prof.json()["scope"]["subcontractor"]["truck_count"], 12)
        self.assertEqual(r_prof.json()["scope"]["subcontractor"]["bank_details"]["bank_name"], "Al-Kuraimi")

        # 3. Party Admin creates a sub-user strictly inside OWN subcontractor_id
        r_member = self.client.post(
            "/api/users",
            headers=sub_a_hdrs,
            json={
                "role": "subcontractor_portal",
                "full_name": "Sub A Driver Ops",
                "email": "ops@fleet-a.ye",
                "org_name": "Fleet Alpha Logistics",
                "subcontractor_id": sub_a_id,
                "generate_temp_password": True,
                "must_change_password": True,
            },
        )
        self.assertEqual(r_member.status_code, 200, r_member.text)
        member_id = r_member.json()["id"]
        self.assertTrue(r_member.json()["temporary_password"])

        # Party Admin cannot escalate role to vendor_admin (403) or create user in Sub B (403)
        r_esc = self.client.post(
            "/api/users",
            headers=sub_a_hdrs,
            json={
                "role": "vendor_admin",
                "full_name": "Escalated",
                "email": "esc@fleet-a.ye",
                "org_name": "Fleet Alpha",
            },
        )
        self.assertEqual(r_esc.status_code, 403)

        r_cross = self.client.post(
            "/api/users",
            headers=sub_a_hdrs,
            json={
                "role": "subcontractor_portal",
                "full_name": "Cross Party",
                "email": "cross@fleet-b.ye",
                "org_name": "Fleet Beta",
                "subcontractor_id": sub_b_id,
            },
        )
        self.assertEqual(r_cross.status_code, 403)

        # Party Admin lists ONLY own party users (never Sub B or Vendor Admin)
        r_list = self.client.get("/api/users", headers=sub_a_hdrs)
        self.assertEqual(r_list.status_code, 200)
        emails = {u["email"] for u in r_list.json()["users"]}
        self.assertIn("suba@fleet-a.ye", emails)
        self.assertIn("ops@fleet-a.ye", emails)
        self.assertNotIn("subb@fleet-b.ye", emails)
        self.assertNotIn("admin@wac.wts-ye.online", emails)

        # Party Admin deactivates own team member -> 200
        r_deact = self.client.patch(
            f"/api/users/{member_id}/status",
            headers=sub_a_hdrs,
            json={"status": "deactivated"},
        )
        self.assertEqual(r_deact.status_code, 200)

        # 4. Self-service Revoke All Other Sessions invalidates old token while returning new valid token
        r_rev = self.client.post("/api/auth/revoke-other-sessions", headers=sub_a_hdrs)
        self.assertEqual(r_rev.status_code, 200, r_rev.text)
        sub_a_token_new = r_rev.json()["access_token"]
        self.assertEqual(self.client.get("/api/auth/me", headers=sub_a_hdrs).status_code, 401)
        new_hdrs = {**self.host_headers, "Authorization": f"Bearer {sub_a_token_new}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=new_hdrs).status_code, 200)

        # 5. My Audit Activity shows own events
        r_my_aud = self.client.get("/api/auth/my-audit-logs", headers=new_hdrs)
        self.assertEqual(r_my_aud.status_code, 200)
        my_actions = {l["action"] for l in r_my_aud.json()["logs"]}
        self.assertIn("partner_self_registered", my_actions)
        self.assertIn("auth.profile_updated", my_actions)
        self.assertIn("auth.sessions_revoked", my_actions)

        # 6. Beneficiary self-registers -> Vendor Control Plane lists in queue & Approves + Links to Client & Contract
        r_ben = self.client.post(
            "/api/auth/register",
            headers=self.host_headers,
            json={
                "portal_role": "beneficiary_portal",
                "full_name": "Rural Clinic Focal",
                "email": "clinic@rural-hf.ye",
                "password": "StrongRegPass#2026!",
                "facility_name": "Al-Hawtah Clinic",
                "governorate": "Lahj",
                "district": "Al-Hawtah",
            },
        )
        self.assertEqual(r_ben.status_code, 201, r_ben.text)
        ben_id = str(r_ben.json()["user"]["beneficiary_id"])

        r_q = self.client.get("/api/admin/partner-registrations", headers=self.admin_headers)
        self.assertEqual(r_q.status_code, 200, r_q.text)
        queue_ids = {(it["party_type"], it["party_id"]) for it in r_q.json()["items"]}
        self.assertIn(("subcontractor", sub_a_id), queue_ids)
        self.assertIn(("beneficiary", ben_id), queue_ids)

        r_approve = self.client.post(
            f"/api/admin/partner-registrations/beneficiary/{ben_id}/review",
            headers=self.admin_headers,
            json={
                "action": "approve",
                "client_id": "aaaa1111-1111-4111-8111-111111111111",
                "contract_id": "bbbb2222-2222-4222-8222-222222222222",
            },
        )
        self.assertEqual(r_approve.status_code, 200, r_approve.text)
        self.assertEqual(r_approve.json()["onboarding_status"], "approved")

        # Vendor suspends Sub B -> Sub B login now blocked (403)
        r_susp = self.client.post(
            f"/api/admin/partner-registrations/subcontractor/{sub_b_id}/review",
            headers=self.admin_headers,
            json={"action": "suspend", "reason": "Pending insurance docs"},
        )
        self.assertEqual(r_susp.status_code, 200, r_susp.text)
        r_b_login = self.client.post(
            "/api/auth/login",
            headers=self.host_headers,
            json={"email": "subb@fleet-b.ye", "password": "StrongRegPass#2026!", "selected_portal": "subcontractor_portal"},
        )
        self.assertEqual(r_b_login.status_code, 403)


if __name__ == "__main__":
    unittest.main()
