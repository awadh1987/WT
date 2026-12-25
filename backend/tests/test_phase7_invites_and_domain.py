"""
Phase 7 Verification Suite:
1. Full wts-ye.online domain hierarchy parsing & fail-closed rejection of unapproved/legacy hosts.
2. Subdomain-to-role host binding lock (vendor., c-, s-, src-, b-).
3. Portal invite link lifecycle: create, scope visibility, revoke, redeem -> host-bound JWT,
   single-use replay rejection, expiry rejection, cross-portal rejection, and access_audit_logs events.
"""

from __future__ import annotations

import sqlite3
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import auth
import wts_five_portal_service as wts
from db_adapter import DBAdapter, ServiceError
from tenant_manager import is_allowed_platform_host, resolve_slug_from_host
from test_phase1_provisioning import TENANT_SQL_PATH, _pg_to_sqlite_ddl


class Phase7InvitesAndDomainTest(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        ddl = _pg_to_sqlite_ddl(TENANT_SQL_PATH.read_text(encoding="utf-8"))
        self.conn.executescript(ddl)
        self.db = DBAdapter(self.conn)
        self.tenant_id = "tenant-wac-001"
        self.slug = "wac"

        # Minimal scoped records for invite target validation
        self.db.execute(
            """
            INSERT INTO clients (client_id, tenant_id, client_code, client_name)
            VALUES ('cl-1', :tid, 'CL1', 'Client Alpha')
            """,
            {"tid": self.tenant_id},
        )
        self.db.execute(
            """
            INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name)
            VALUES ('sub-1', :tid, 'SUB1', 'Carrier One')
            """,
            {"tid": self.tenant_id},
        )
        self.db.execute(
            """
            INSERT INTO water_sources (id, tenant_id, vendor_id, code, name, governorate)
            VALUES ('src-1', :tid, 'v-1', 'WS1', 'Well Alpha', 'Aden')
            """,
            {"tid": self.tenant_id},
        )
        self.db.execute(
            """
            INSERT INTO health_facilities (id, client_id, name, hub_fo, governorate, district, destination, monthly_liters, duration_months)
            VALUES (101, 'cl-1', 'Al-Salam Clinic', 'Aden FO', 'Aden', 'Crater', 'Crater', 150000, 12)
            """
        )
        self.db.commit()

        self.vendor_actor = {"sub": "u-vendor", "role": "vendor_admin", "canonical_role": "vendor_admin"}
        self.client_actor = {
            "sub": "u-client",
            "role": "client_portal",
            "canonical_role": "client_portal",
            "client_id": "cl-1",
        }
        self.other_client_actor = {
            "sub": "u-client-2",
            "role": "client_portal",
            "canonical_role": "client_portal",
            "client_id": "cl-2",
        }
        self.sub_actor = {
            "sub": "u-sub",
            "role": "subcontractor_portal",
            "canonical_role": "subcontractor_portal",
            "subcontractor_id": "sub-1",
        }

    def tearDown(self):
        self.conn.close()

    def test_domain_hierarchy_allowlist_and_party_prefix_parsing(self):
        # Approved hierarchy hosts
        self.assertTrue(is_allowed_platform_host("wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("www.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("vendor.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("wac.vendor.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("c-wac.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("s-wac.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("src-wac.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("b-wac.wts-ye.online"))
        self.assertTrue(is_allowed_platform_host("localhost:3000"))

        # Unapproved / external domains rejected fail-closed
        self.assertFalse(is_allowed_platform_host("unapproved.example.com"))
        self.assertFalse(is_allowed_platform_host("wac.unapproved-legacy.example"))
        with self.assertRaises(ServiceError) as bad_host_ctx:
            resolve_slug_from_host("unapproved.example.com")
        self.assertEqual(bad_host_ctx.exception.status_code, 403)

        # Slug extraction & role inference
        self.assertEqual(resolve_slug_from_host("wac.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("wac.vendor.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("c-wac.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("s-wac.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("src-wac.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("b-wac.wts-ye.online"), "wac")

        self.assertEqual(auth.infer_portal_role_from_host("vendor.wts-ye.online"), "vendor_admin")
        self.assertEqual(auth.infer_portal_role_from_host("wac.vendor.wts-ye.online"), "vendor_admin")
        self.assertEqual(auth.infer_portal_role_from_host("c-wac.wts-ye.online"), "client_portal")
        self.assertEqual(auth.infer_portal_role_from_host("s-wac.wts-ye.online"), "subcontractor_portal")
        self.assertEqual(auth.infer_portal_role_from_host("src-wac.wts-ye.online"), "water_source_portal")
        self.assertEqual(auth.infer_portal_role_from_host("b-wac.wts-ye.online"), "beneficiary_portal")

    def test_host_binding_rejects_party_subdomain_role_mismatch(self):
        token = auth.create_host_bound_token(
            user_id="u-client",
            email="client@alpha.org",
            full_name="Client Alpha User",
            role="client_portal",
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            host="s-wac.wts-ye.online",
            client_id="cl-1",
        )
        claims = auth.decode_host_bound_token(token)
        with self.assertRaises(ServiceError) as ctx:
            auth.verify_host_and_tenant_binding(
                claims,
                incoming_host="s-wac.wts-ye.online",
                tenant_id=self.tenant_id,
            )
        self.assertEqual(ctx.exception.status_code, 403)

    def test_vendor_invite_create_redeem_single_use_and_audit(self):
        created = wts.create_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.vendor_actor,
            payload={
                "portal_role": "client_portal",
                "client_id": "cl-1",
                "label": "Client Alpha Access",
                "ttl_hours": 48,
                "single_use": True,
            },
        )
        self.assertEqual(created["target_host"], "c-wac.wts-ye.online")
        self.assertNotIn("token_hash", created)
        raw_token = created["invite_token"]

        # Reject redeeming on mismatched party subdomain
        with self.assertRaises(ServiceError) as ctx:
            wts.redeem_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="s-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=raw_token,
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Reject redeeming for wrong portal route
        with self.assertRaises(ServiceError) as ctx2:
            wts.redeem_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="subcontractor_portal",
                raw_token=raw_token,
            )
        self.assertEqual(ctx2.exception.status_code, 403)

        # Succeed on matching isolated party host
        redeemed = wts.redeem_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            incoming_host="c-wac.wts-ye.online",
            portal_role="client_portal",
            raw_token=raw_token,
        )
        self.assertIn("access_token", redeemed)
        claims = auth.decode_host_bound_token(redeemed["access_token"])
        self.assertEqual(claims["host"], "c-wac.wts-ye.online")
        self.assertEqual(claims["canonical_role"], "client_portal")
        self.assertEqual(claims["client_id"], "cl-1")

        # Single-use replay must fail
        with self.assertRaises(ServiceError) as replay_ctx:
            wts.redeem_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=raw_token,
            )
        self.assertEqual(replay_ctx.exception.status_code, 403)

        # Audit trail captures created, rejected, and redeemed events
        actions = [
            r["action"]
            for r in self.db.fetch_all(
                "SELECT action FROM access_audit_logs WHERE tenant_id = :tid",
                {"tid": self.tenant_id},
            )
        ]
        self.assertIn("invite.created", actions)
        self.assertIn("invite.redeemed", actions)
        self.assertIn("invite.rejected", actions)

    def test_client_scope_and_revoke_and_expiry(self):
        # Vendor creates a subcontractor invite (must stay hidden from client_portal)
        wts.create_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.vendor_actor,
            payload={
                "portal_role": "subcontractor_portal",
                "subcontractor_id": "sub-1",
                "label": "Carrier Dispatch Link",
            },
        )
        # Client creates a beneficiary invite for own client_id -> allowed
        ben_inv = wts.create_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.client_actor,
            payload={
                "portal_role": "beneficiary_portal",
                "client_id": "cl-1",
                "beneficiary_id": 101,
                "label": "Al-Salam Focal Point",
            },
        )
        self.assertEqual(ben_inv["target_host"], "b-wac.wts-ye.online")

        # Client cannot issue subcontractor invite or another client's beneficiary invite
        with self.assertRaises(ServiceError):
            wts.create_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                actor=self.client_actor,
                payload={"portal_role": "subcontractor_portal", "subcontractor_id": "sub-1"},
            )
        with self.assertRaises(ServiceError):
            wts.create_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                actor=self.client_actor,
                payload={"portal_role": "beneficiary_portal", "client_id": "cl-2", "beneficiary_id": 101},
            )

        # Subcontractor cannot list invites
        with self.assertRaises(ServiceError):
            wts.list_portal_invite_links(self.db, tenant_id=self.tenant_id, actor=self.sub_actor)

        # Client only sees own beneficiary invite
        client_visible = wts.list_portal_invite_links(
            self.db, tenant_id=self.tenant_id, actor=self.client_actor
        )
        self.assertEqual(len(client_visible), 1)
        self.assertEqual(client_visible[0]["id"], ben_inv["id"])

        # Other client cannot revoke cl-1's invite
        with self.assertRaises(ServiceError):
            wts.revoke_portal_invite_link(
                self.db, tenant_id=self.tenant_id, actor=self.other_client_actor, invite_id=ben_inv["id"]
            )

        # Owner revokes invite -> redemption rejected
        revoked = wts.revoke_portal_invite_link(
            self.db, tenant_id=self.tenant_id, actor=self.client_actor, invite_id=ben_inv["id"]
        )
        self.assertEqual(revoked["status"], "revoked")
        with self.assertRaises(ServiceError):
            wts.redeem_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="b-wac.wts-ye.online",
                portal_role="beneficiary_portal",
                raw_token=ben_inv["invite_token"],
            )

        # Expired invite rejected
        exp_inv = wts.create_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.vendor_actor,
            payload={"portal_role": "water_source_portal", "source_id": "src-1", "label": "Expired Well"},
        )
        past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        self.db.execute(
            "UPDATE portal_invite_links SET expires_at = :exp WHERE id = :id",
            {"exp": past, "id": exp_inv["id"]},
        )
        self.db.commit()
        with self.assertRaises(ServiceError):
            wts.redeem_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="src-wac.wts-ye.online",
                portal_role="water_source_portal",
                raw_token=exp_inv["invite_token"],
            )

    def test_preview_host_allowlist_and_strict_production_mode(self):
        dev_host = "ais-dev-mtvverk4smjsc4saumgkts-925737662787.europe-west2.run.app"
        pre_host = "ais-pre-mtvverk4smjsc4saumgkts-925737662787.europe-west2.run.app"

        # Non-production allows strict AI Studio sandbox hosts
        self.assertEqual(auth.classify_host(dev_host, app_env="development"), "preview_allowlist")
        self.assertEqual(auth.classify_host(pre_host, app_env="preview"), "preview_allowlist")
        self.assertIsNone(resolve_slug_from_host(dev_host, app_env="development"))

        # Arbitrary / spoofed Cloud Run or third-party hosts remain rejected (HTTP 403)
        self.assertEqual(auth.classify_host("attacker.run.app", app_env="development"), "rejected")
        self.assertEqual(auth.classify_host("evil.example.com", app_env="preview"), "rejected")
        with self.assertRaises(ServiceError) as spoof_ctx:
            resolve_slug_from_host("attacker.run.app", app_env="development")
        self.assertEqual(spoof_ctx.exception.status_code, 403)

        # Strict production rejects preview & loopback hosts while keeping wts-ye.online active
        self.assertEqual(auth.classify_host(dev_host, app_env="production"), "rejected")
        self.assertEqual(auth.classify_host("localhost", app_env="production"), "rejected")
        self.assertEqual(auth.classify_host("c-wac.wts-ye.online", app_env="production"), "wts_hierarchy")

        # Invite redemption on spoofed host fails with 403 and logs invite.rejected
        with self.assertRaises(ServiceError) as bad_redeem:
            wts.redeem_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="evil.example.com",
                portal_role="client_portal",
                raw_token="bogus-token",
            )
        self.assertEqual(bad_redeem.exception.status_code, 403)
        rejected = self.db.fetch_all(
            "SELECT reason FROM access_audit_logs WHERE tenant_id = :tid AND action = 'invite.rejected'",
            {"tid": self.tenant_id},
        )
        self.assertTrue(any("evil.example.com" in str(r["reason"]) for r in rejected))

    def test_phase1_invite_resend_domain_binding_accept_mfa_and_standard_login(self):
        import erp_service as erp

        # 1. Create invite with party_scope, domain binding, and mandatory MFA
        inv = wts.create_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.vendor_actor,
            payload={
                "role": "client_portal",
                "party_scope": {"client_id": "cl-1"},
                "label": "WHO Yemen WASH Focal Point",
                "email_domain": "who.int",
                "require_mfa": True,
                "ttl_hours": 24,
                "single_use": True,
            },
        )
        self.assertEqual(inv["email_domain"], "who.int")
        self.assertTrue(inv["require_mfa"])
        self.assertEqual(inv["party_scope"]["client_id"], "cl-1")
        old_token = inv["invite_token"]

        # 2. Resend rotates token and invalidates old token
        resent = wts.resend_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.vendor_actor,
            invite_id=inv["id"],
            ttl_hours=48,
        )
        self.assertEqual(resent["resend_count"], 1)
        new_token = resent["invite_token"]
        self.assertNotEqual(old_token, new_token)

        with self.assertRaises(ServiceError) as old_ctx:
            wts.inspect_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=old_token,
            )
        self.assertEqual(old_ctx.exception.status_code, 403)

        # 3. Inspect new token (read-only) returns MFA enrollment secret
        preview = wts.inspect_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            incoming_host="c-wac.wts-ye.online",
            portal_role="client_portal",
            raw_token=new_token,
        )
        self.assertTrue(preview["valid"])
        self.assertTrue(preview["invite"]["require_mfa"])
        mfa_secret = preview["suggested_mfa_secret"]
        self.assertIn("otpauth://totp/", preview["suggested_otpauth_uri"])

        # 4. Cross-tenant accept rejected with 403
        with self.assertRaises(ServiceError) as ct_ctx:
            wts.accept_portal_invite_and_register(
                self.db,
                tenant_id="other-tenant-999",
                tenant_slug="other",
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=new_token,
                full_name="Cross Tenant",
                email="wash@who.int",
                password="StrongPassword!2026",
                enable_mfa=True,
                mfa_secret=mfa_secret,
                mfa_code=auth.compute_totp_code(mfa_secret),
            )
        self.assertEqual(ct_ctx.exception.status_code, 403)

        # 5. Domain mismatch rejected with 403
        with self.assertRaises(ServiceError) as dom_ctx:
            wts.accept_portal_invite_and_register(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=new_token,
                full_name="Outsider",
                email="outsider@gmail.com",
                password="StrongPassword!2026",
                enable_mfa=True,
                mfa_secret=mfa_secret,
                mfa_code=auth.compute_totp_code(mfa_secret),
            )
        self.assertEqual(dom_ctx.exception.status_code, 403)

        # 6. Weak password & bad MFA code rejected with 400
        with self.assertRaises(ServiceError) as weak_ctx:
            wts.accept_portal_invite_and_register(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=new_token,
                full_name="WHO Coordinator",
                email="wash@who.int",
                password="weak",
                enable_mfa=True,
                mfa_secret=mfa_secret,
                mfa_code=auth.compute_totp_code(mfa_secret),
            )
        self.assertEqual(weak_ctx.exception.status_code, 400)

        with self.assertRaises(ServiceError) as bad_mfa_ctx:
            wts.accept_portal_invite_and_register(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=new_token,
                full_name="WHO Coordinator",
                email="wash@who.int",
                password="StrongPassword!2026",
                enable_mfa=True,
                mfa_secret=mfa_secret,
                mfa_code="000000",
            )
        self.assertEqual(bad_mfa_ctx.exception.status_code, 400)

        # 7. Valid accept registers user, enrolls MFA, and issues host-bound JWT
        valid_totp = auth.compute_totp_code(mfa_secret)
        accepted = wts.accept_portal_invite_and_register(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            incoming_host="c-wac.wts-ye.online",
            portal_role="client_portal",
            raw_token=new_token,
            full_name="WHO Coordinator",
            email="wash@who.int",
            password="StrongPassword!2026",
            enable_mfa=True,
            mfa_secret=mfa_secret,
            mfa_code=valid_totp,
        )
        self.assertTrue(accepted["mfa_enabled"])
        self.assertEqual(accepted["user"]["email"], "wash@who.int")
        self.assertEqual(accepted["user"]["canonical_role"], "client_portal")
        self.assertEqual(accepted["user"]["client_id"], "cl-1")

        # 8. Replay accept fails with 403, and resend on redeemed invite fails with 409
        with self.assertRaises(ServiceError) as replay_ctx:
            wts.accept_portal_invite_and_register(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=new_token,
                full_name="WHO Replay",
                email="wash2@who.int",
                password="StrongPassword!2026",
                enable_mfa=True,
                mfa_secret=mfa_secret,
                mfa_code=valid_totp,
            )
        self.assertEqual(replay_ctx.exception.status_code, 403)

        with self.assertRaises(ServiceError) as resend_redeemed_ctx:
            wts.resend_portal_invite_link(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                actor=self.vendor_actor,
                invite_id=inv["id"],
            )
        self.assertEqual(resend_redeemed_ctx.exception.status_code, 409)

        # 9. Duplicate email via a second invite fails with 409
        inv2 = wts.create_portal_invite_link(
            self.db,
            tenant_id=self.tenant_id,
            tenant_slug=self.slug,
            actor=self.vendor_actor,
            payload={
                "portal_role": "client_portal",
                "client_id": "cl-1",
                "invite_email": "wash@who.int",
            },
        )
        with self.assertRaises(ServiceError) as dup_ctx:
            wts.accept_portal_invite_and_register(
                self.db,
                tenant_id=self.tenant_id,
                tenant_slug=self.slug,
                incoming_host="c-wac.wts-ye.online",
                portal_role="client_portal",
                raw_token=inv2["invite_token"],
                full_name="Duplicate WHO",
                email="wash@who.int",
                password="StrongPassword!2026",
            )
        self.assertEqual(dup_ctx.exception.status_code, 409)

        # 10. Standard login for invited user enforces MFA & selected_portal RBAC
        tenant_row = {"id": self.tenant_id, "slug": self.slug}
        with self.assertRaises(ServiceError) as no_mfa_ctx:
            erp.authenticate_tenant_user(
                tenant_db=self.db,
                tenant=tenant_row,
                incoming_host="c-wac.wts-ye.online",
                email="wash@who.int",
                password="StrongPassword!2026",
            )
        self.assertEqual(no_mfa_ctx.exception.status_code, 401)
        self.assertIn("MFA", no_mfa_ctx.exception.detail)

        with self.assertRaises(ServiceError) as wrong_portal_ctx:
            erp.authenticate_tenant_user(
                tenant_db=self.db,
                tenant=tenant_row,
                incoming_host="wac.wts-ye.online",
                email="wash@who.int",
                password="StrongPassword!2026",
                mfa_code=auth.compute_totp_code(mfa_secret),
                selected_portal="vendor_admin",
            )
        self.assertEqual(wrong_portal_ctx.exception.status_code, 403)

        login_ok = erp.authenticate_tenant_user(
            tenant_db=self.db,
            tenant=tenant_row,
            incoming_host="wac.wts-ye.online",
            email="wash@who.int",
            password="StrongPassword!2026",
            mfa_code=auth.compute_totp_code(mfa_secret),
            selected_portal="client_portal",
        )
        self.assertEqual(login_ok["user"]["canonical_role"], "client_portal")
        self.assertEqual(login_ok["user"]["client_id"], "cl-1")

    def test_authenticate_rolls_back_before_legacy_fallback_and_migrates_mfa_columns(self):
        """Simulate PostgreSQL InFailedSqlTransaction when MFA columns are missing on legacy DB."""
        import erp_service as erp
        from tenant_provisioner import hash_password_scrypt

        pw_hash = hash_password_scrypt("LegacyPass!2026")
        self.db.execute(
            """
            INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
            VALUES (:id, :email, :pw, 'Legacy Admin', 'vendor_admin', 'WAC', 1)
            """,
            {"id": "u-legacy-1", "email": "legacy@wac.test", "pw": pw_hash},
        )
        self.db.commit()

        class _StrictPgSimAdapter:
            def __init__(self, inner):
                self._inner = inner
                self.in_failed_tx = False
                self.rollback_count = 0

            def fetch_one(self, query, params=None):
                if self.in_failed_tx:
                    raise RuntimeError("InFailedSqlTransaction: current transaction is aborted")
                if "mfa_enabled" in query:
                    self.in_failed_tx = True
                    raise RuntimeError("UndefinedColumn: column mfa_enabled does not exist")
                return self._inner.fetch_one(query, params)

            def rollback(self):
                self.rollback_count += 1
                self.in_failed_tx = False
                self._inner.rollback()

        sim_db = _StrictPgSimAdapter(self.db)
        tenant_row = {"id": self.tenant_id, "slug": self.slug}

        # Bad password must return 401 (never 500 InFailedSqlTransaction)
        with self.assertRaises(ServiceError) as bad_ctx:
            erp.authenticate_tenant_user(
                tenant_db=sim_db,
                tenant=tenant_row,
                incoming_host="wac.wts-ye.online",
                email="legacy@wac.test",
                password="WrongPassword!2026",
            )
        self.assertEqual(bad_ctx.exception.status_code, 401)
        self.assertGreaterEqual(sim_db.rollback_count, 1)

        # Valid password must succeed after rollback + legacy fallback SELECT
        ok = erp.authenticate_tenant_user(
            tenant_db=sim_db,
            tenant=tenant_row,
            incoming_host="wac.wts-ye.online",
            email="legacy@wac.test",
            password="LegacyPass!2026",
        )
        self.assertEqual(ok["user"]["email"], "legacy@wac.test")
        self.assertEqual(ok["user"]["canonical_role"], "vendor_admin")

        # Idempotent migration helper adds mfa_enrolled_at cleanly
        wts.ensure_auth_and_invite_schema_upgrades(self.db)
        cols = [r["name"] for r in self.db.fetch_all("PRAGMA table_info(users)")]
        self.assertIn("mfa_enabled", cols)
        self.assertIn("mfa_secret", cols)
        self.assertIn("mfa_enrolled_at", cols)


if __name__ == "__main__":
    unittest.main()
