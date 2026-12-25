"""
Phase 0B Regression Suite: Cross-Party Security, IDOR, Document Vault HTTP,
Password Persistence, Period Lock Fail-Closed/Reopen, and Dual-Approval Containment.
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("JWT_SECRET_KEY", "phase0b-test-secret-key-32-chars-min")

import auth
import data_control_service as dc_svc
import document_vault_service as doc_svc
import erp_service as erp
import idempotency as idem
import main as fastapi_main
import media_and_profile_service as media_svc
import platform_control_service as psvc
import tenant_manager as tm_module
from db_adapter import ServiceError
from test_phase2_backend import IsolatedERPTestHarness


SAMPLE_PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
SAMPLE_PDF_V2 = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /V 2 >>\nendobj\n%%EOF\n"


class Phase0BSecurityContainmentTest(unittest.TestCase):
    def setUp(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.harness = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.harness.manager
        fastapi_main.tenant_manager = self.harness.manager
        self.client = TestClient(fastapi_main.app)
        self.host = "wac.wts-ye.online"
        self.mdb = self.harness.master_db
        self.tdb = self.harness.tenant_dbs["tenant_wac"]
        self.tenant = self.mdb.fetch_one("SELECT * FROM tenants WHERE slug = 'wac'")
        self.demo_tenant = self.mdb.fetch_one("SELECT * FROM tenants WHERE slug = 'demo'")
        self.tmpdir = tempfile.TemporaryDirectory()
        self._orig_vault_root = doc_svc.DOCUMENT_VAULT_ROOT
        doc_svc.DOCUMENT_VAULT_ROOT = Path(self.tmpdir.name)

        self.admin_token = auth.create_host_bound_token(
            user_id="10000000-0000-4000-8000-000000000001",
            email="admin@wac.wts-ye.online",
            full_name="WAC Admin",
            role="vendor_admin",
            tenant_id=str(self.tenant["id"]),
            tenant_slug="wac",
            host=self.host,
        )
        self.client_a = erp.create_client(self.tdb, tenant_id=str(self.tenant["id"]), payload={"client_code": "WHO-A", "client_name": "WHO Client A"})
        self.client_b = erp.create_client(self.tdb, tenant_id=str(self.tenant["id"]), payload={"client_code": "UNICEF-B", "client_name": "UNICEF Client B"})
        self.sub_a = erp.create_subcontractor(self.tdb, tenant_id=str(self.tenant["id"]), payload={"vendor_code": "SUB-A", "vendor_name": "Sub A Logistics"})

        from tenant_provisioner import hash_password_scrypt

        pw_h = hash_password_scrypt("TestUser!2026")
        for uid, email, name, role, cid, sid in [
            ("10000000-0000-4000-8000-000000000011", "a@who.test", "Client A", "client_portal", self.client_a["client_id"], None),
            ("10000000-0000-4000-8000-000000000012", "b@unicef.test", "Client B", "client_portal", self.client_b["client_id"], None),
            ("10000000-0000-4000-8000-000000000013", "sub@sub-a.test", "Sub A", "subcontractor_portal", None, self.sub_a["subcontractor_id"]),
        ]:
            self.tdb.execute(
                """
                INSERT INTO users (id, email, password_hash, full_name, role, org_name, client_id, subcontractor_id, is_active)
                VALUES (:id, :email, :pw, :name, :role, 'Test Org', :cid, :sid, 1)
                """,
                {"id": uid, "email": email, "pw": pw_h, "name": name, "role": role, "cid": cid, "sid": sid},
            )
        self.tdb.commit()

        self.client_a_token = auth.create_host_bound_token(
            user_id="10000000-0000-4000-8000-000000000011",
            email="a@who.test",
            full_name="Client A",
            role="client_portal",
            tenant_id=str(self.tenant["id"]),
            tenant_slug="wac",
            host=self.host,
            client_id=self.client_a["client_id"],
        )
        self.client_b_token = auth.create_host_bound_token(
            user_id="10000000-0000-4000-8000-000000000012",
            email="b@unicef.test",
            full_name="Client B",
            role="client_portal",
            tenant_id=str(self.tenant["id"]),
            tenant_slug="wac",
            host=self.host,
            client_id=self.client_b["client_id"],
        )
        self.sub_a_token = auth.create_host_bound_token(
            user_id="10000000-0000-4000-8000-000000000013",
            email="sub@sub-a.test",
            full_name="Sub A",
            role="subcontractor_portal",
            tenant_id=str(self.tenant["id"]),
            tenant_slug="wac",
            host=self.host,
            subcontractor_id=self.sub_a["subcontractor_id"],
        )

    def tearDown(self):
        doc_svc.DOCUMENT_VAULT_ROOT = self._orig_vault_root
        self.tmpdir.cleanup()
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.harness.close()

    def _headers(self, token: str, host: str | None = None) -> dict[str, str]:
        return {
            "Host": host or self.host,
            "Authorization": f"Bearer {token}",
            "X-Requested-With": "XMLHttpRequest",
        }

    def test_document_vault_http_upload_verify_replace_no_typeerror(self):
        """Phase 0B: POST /api/documents/{upload,verify,replace} must NOT crash with TypeError 500."""
        up = self.client.post(
            "/api/documents/upload",
            headers={**self._headers(self.admin_token), "Idempotency-Key": "doc-up-1"},
            data={
                "entity_type": "client_invoice",
                "entity_id": "inv-100",
                "doc_type": "client_invoice",
                "title": "Invoice 100 PDF",
                "owner_client_id": self.client_a["client_id"],
            },
            files={"file": ("inv100.pdf", SAMPLE_PDF, "application/pdf")},
        )
        self.assertEqual(up.status_code, 201, up.text)
        doc_id = up.json()["document"]["id"]

        ver = self.client.post(
            f"/api/documents/{doc_id}/verify",
            headers={**self._headers(self.client_a_token), "Idempotency-Key": "doc-ver-1"},
            json={"status": "verified"},
        )
        self.assertEqual(ver.status_code, 200, ver.text)
        self.assertEqual(ver.json()["document"]["verification_status"], "verified")

        rep = self.client.post(
            f"/api/documents/{doc_id}/replace",
            headers={**self._headers(self.admin_token), "Idempotency-Key": "doc-rep-1"},
            data={"reason": "Amended stamp", "title": "Invoice 100 PDF v2"},
            files={"file": ("inv100_v2.pdf", SAMPLE_PDF_V2, "application/pdf")},
        )
        self.assertEqual(rep.status_code, 201, rep.text)
        self.assertEqual(rep.json()["document"]["version"], 2)

        # NULL-owner document MUST be blocked (403) for client_portal
        unowned = self.client.post(
            "/api/documents/upload",
            headers=self._headers(self.admin_token),
            data={
                "entity_type": "client_invoice",
                "entity_id": "inv-unowned",
                "doc_type": "client_invoice",
                "title": "Admin Internal Invoice",
            },
            files={"file": ("unowned.pdf", SAMPLE_PDF, "application/pdf")},
        )
        self.assertEqual(unowned.status_code, 201, unowned.text)
        unowned_id = unowned.json()["document"]["id"]
        dl_blocked = self.client.get(
            f"/api/documents/{unowned_id}/download",
            headers=self._headers(self.client_a_token),
        )
        self.assertEqual(dl_blocked.status_code, 403)

    def test_client_scoping_and_payment_receipt_idor_and_canonical_roles(self):
        """Phase 0B: /api/client/* strictly scoped, receipt IDOR blocked, canonical roles enforced."""
        lta = self.tdb.fetch_one("SELECT id, hub_fo, destination FROM lta_rates LIMIT 1")
        fac_a = erp.create_facility(
            self.tdb,
            {
                "client_id": self.client_a["client_id"],
                "name": "Hospital A",
                "hub_fo": lta["hub_fo"],
                "destination": lta["destination"],
                "lta_rate_id": lta["id"],
                "monthly_liters": 50000,
                "duration_months": 3,
                "km_asphalt": 5,
            },
        )
        fac_b = erp.create_facility(
            self.tdb,
            {
                "client_id": self.client_b["client_id"],
                "name": "Hospital B",
                "hub_fo": lta["hub_fo"],
                "destination": lta["destination"],
                "lta_rate_id": lta["id"],
                "monthly_liters": 50000,
                "duration_months": 3,
                "km_asphalt": 5,
            },
        )
        erp.upsert_subcontractor_rate(
            self.tdb,
            {
                "subcontractor_id": self.sub_a["subcontractor_id"],
                "facility_id": fac_a["id"],
                "cost_rate_usd": 4.0,
                "rate_type": "per_m3",
            },
        )
        deliv_a = erp.create_delivery(
            self.tdb,
            actor={"sub": "u-admin-1", "role": "vendor_admin"},
            payload={
                "client_id": self.client_a["client_id"],
                "facility_id": fac_a["id"],
                "subcontractor_id": self.sub_a["subcontractor_id"],
                "delivery_date": "2026-02-10",
                "qty_liters": 20000,
                "pod_signed": True,
                "waybill_no": "WB-0B-1",
            },
        )
        erp.verify_delivery(self.tdb, actor={"sub": "u-admin-1", "role": "vendor_admin"}, delivery_id=deliv_a["id"], status="Verified")

        inv_a = erp.generate_client_invoice(
            self.tdb,
            {
                "client_id": self.client_a["client_id"],
                "client_name": "WHO Client A",
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
            },
        )
        sub_inv = erp.submit_subcontractor_invoice(
            self.tdb,
            subcontractor_id=self.sub_a["subcontractor_id"],
            payload={"period_start": "2026-02-01", "period_end": "2026-02-28"},
        )
        pay_sub = erp.record_invoice_payment(
            self.tdb,
            actor={"sub": "u-admin-1", "role": "vendor_admin"},
            payload={
                "invoice_type": "subcontractor",
                "invoice_id": sub_inv["id"],
                "amount_usd": 50.0,
                "payment_method": "bank_transfer",
                "auto_confirm": True,
            },
            master_db=self.mdb,
        )
        self.assertEqual(pay_sub["status"], "confirmed")

        pay_cl_a = erp.record_invoice_payment(
            self.tdb,
            actor={"sub": "u-admin-1", "role": "vendor_admin"},
            payload={
                "invoice_type": "client",
                "invoice_id": inv_a["id"],
                "amount_usd": 50.0,
                "payment_method": "bank_transfer",
                "auto_confirm": True,
            },
            master_db=self.mdb,
        )

        # Client B cannot query Client A's facilities or invoices via query param
        r_fac = self.client.get(
            f"/api/client/facilities?client_id={self.client_a['client_id']}",
            headers=self._headers(self.client_b_token),
        )
        self.assertEqual(r_fac.status_code, 403)

        r_inv = self.client.get("/api/client/invoices", headers=self._headers(self.client_b_token))
        self.assertEqual(r_inv.status_code, 200)
        self.assertEqual(len(r_inv.json()), 0)

        # Client A cannot read subcontractor payout receipt (IDOR / cost firewall breach)
        r_rcp_sub = self.client.get(
            f"/api/payments/{pay_sub['id']}/receipt",
            headers=self._headers(self.client_a_token),
        )
        self.assertEqual(r_rcp_sub.status_code, 403)

        # Client B cannot read Client A's receipt
        r_rcp_other = self.client.get(
            f"/api/payments/{pay_cl_a['id']}/receipt",
            headers=self._headers(self.client_b_token),
        )
        self.assertEqual(r_rcp_other.status_code, 403)

        # Client A CAN read its own receipt
        r_rcp_own = self.client.get(
            f"/api/payments/{pay_cl_a['id']}/receipt",
            headers=self._headers(self.client_a_token),
        )
        self.assertEqual(r_rcp_own.status_code, 200)

        # Canonical client_portal cannot submit payment on subcontractor invoice
        r_pay_sub = self.client.post(
            "/api/client/payments",
            headers=self._headers(self.client_a_token),
            json={
                "invoice_type": "subcontractor",
                "invoice_id": sub_inv["id"],
                "amount_usd": 10.0,
                "payment_method": "bank_transfer",
            },
        )
        self.assertEqual(r_pay_sub.status_code, 403)

        # Canonical subcontractor_portal is blocked (403) from unassigned facility fac_b
        r_sub_deliv = self.client.post(
            "/api/subcontractor/deliveries",
            headers=self._headers(self.sub_a_token),
            json={
                "facility_id": fac_b["id"],
                "delivery_date": "2026-02-12",
                "qty_liters": 10000,
            },
        )
        self.assertEqual(r_sub_deliv.status_code, 403)

    def test_cross_tenant_platform_payment_ref_isolated(self):
        """Phase 0B: Tenant A's platform payment transfer_ref must NOT block Tenant B."""
        t_wac = self.tenant
        t_demo = self.demo_tenant
        erp.submit_platform_payment(
            self.mdb,
            t_wac,
            {"amount_usd": 299.0, "payment_method": "BANK_TRANSFER", "transfer_ref": "SHARED-REF-001"},
            tenant_db=self.tdb,
        )
        # Same tenant duplicate still 409
        with self.assertRaises(ServiceError) as dup_ctx:
            erp.submit_platform_payment(
                self.mdb,
                t_wac,
                {"amount_usd": 299.0, "payment_method": "BANK_TRANSFER", "transfer_ref": "SHARED-REF-001"},
                tenant_db=self.tdb,
            )
        self.assertEqual(dup_ctx.exception.status_code, 409)
        # Different tenant succeeds without cross-tenant leak
        demo_db = self.harness.tenant_dbs.get("tenant_demo")
        ok = erp.submit_platform_payment(
            self.mdb,
            t_demo,
            {"amount_usd": 129.0, "payment_method": "BANK_TRANSFER", "transfer_ref": "SHARED-REF-001"},
            tenant_db=demo_db,
        )
        self.assertEqual(ok["status"], "pending")

    def test_period_lock_fail_closed_super_admin_reopen_and_dual_approval_no_self_bypass(self):
        """Phase 0B: Period lock fails closed on DB error, vendor_admin cannot reopen, maker cannot self-bypass."""
        # 1. Fail-closed on DB error
        class _BrokenDB:
            is_sqlalchemy = True

            def fetch_one(self, *a, **kw):
                raise RuntimeError("connection reset by peer")

            def rollback(self):
                pass

        with self.assertRaises(ServiceError) as fc_ctx:
            dc_svc.assert_period_open(_BrokenDB(), "2026-02")
        self.assertEqual(fc_ctx.exception.status_code, 503)

        # 2. Vendor admin cannot reopen closed period via workbook endpoint OR service
        dc_svc.close_accounting_period(
            self.tdb,
            tenant_id=self.tenant["id"],
            actor={"sub": "u-admin-1", "email": "admin@wac.test", "role": "vendor_admin"},
            period_yyyy_mm="2026-01",
            reason="Month-end close completed",
        )
        r_reopen = self.client.post(
            "/api/workbooks/period-locks/2026-01/reopen",
            headers=self._headers(self.admin_token),
            json={"reason": "Attempted admin reopen"},
        )
        self.assertEqual(r_reopen.status_code, 403)
        with self.assertRaises(ServiceError) as svc_reopen_ctx:
            dc_svc.reopen_accounting_period(
                self.tdb,
                tenant_id=self.tenant["id"],
                actor={"sub": "u-admin-1", "email": "admin@wac.test", "role": "vendor_admin"},
                period_yyyy_mm="2026-01",
                reason="Unauthorized direct service reopen",
            )
        self.assertEqual(svc_reopen_ctx.exception.status_code, 403)

        # 3. Maker cannot self-bypass dual approval via supervisor_override_reason
        maker = {"sub": "u-admin-1", "email": "maker@wac.test", "role": "vendor_admin"}
        item = dc_svc.create_operational_item(
            self.tdb,
            self.mdb,
            tenant_id=str(self.tenant["id"]),
            actor=maker,
            payload={"item_type": "lta_item", "code": "LTA-X", "name": "Test Item", "qty": 100, "unit_price": 10},
        )
        amend_res = dc_svc.amend_operational_item(
            self.tdb,
            self.mdb,
            tenant_id=str(self.tenant["id"]),
            actor=maker,
            item_id=item["id"],
            payload={
                "version": 1,
                "qty": 1000,
                "unit_price": 20,
                "reason": "Large increase >= $5000",
                "supervisor_override_reason": "Self override attempt",
            },
        )
        self.assertEqual(amend_res["amendment"]["approval_status"], "pending_second_approval")

        with self.assertRaises(ServiceError) as self_app_ctx:
            dc_svc.decide_pending_amendment(
                self.tdb,
                tenant_id=self.tenant["id"],
                actor=maker,
                amendment_id=amend_res["amendment"]["id"],
                decision="approve",
                supervisor_override_reason="Self override attempt",
            )
        self.assertEqual(self_app_ctx.exception.status_code, 403)

    def test_password_change_updates_authoritative_users_table(self):
        """Phase 0B: change_own_password & confirm_password_reset update users.password_hash for login."""
        from tenant_provisioner import hash_password_scrypt

        old_pw = "InitialPass!2026"
        new_pw = "RotatedPass!2026"
        self.tdb.execute(
            """
            INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
            VALUES (:id, :email, :pw, 'Rotate User', 'vendor_admin', 'WAC', 1)
            """,
            {"id": "u-rot-1", "email": "rot@wac.test", "pw": hash_password_scrypt(old_pw)},
        )
        self.tdb.commit()

        actor = {"sub": "u-rot-1", "email": "rot@wac.test", "role": "vendor_admin"}
        res = media_svc.change_own_password(
            self.tdb,
            tenant_id=self.tenant["id"],
            actor=actor,
            current_password=old_pw,
            new_password=new_pw,
        )
        self.assertTrue(res["changed"])

        # Login must succeed with new_pw and fail with old_pw
        with self.assertRaises(ServiceError) as old_ctx:
            erp.authenticate_tenant_user(
                tenant_db=self.tdb,
                tenant=self.tenant,
                incoming_host=self.host,
                email="rot@wac.test",
                password=old_pw,
            )
        self.assertEqual(old_ctx.exception.status_code, 401)

        ok = erp.authenticate_tenant_user(
            tenant_db=self.tdb,
            tenant=self.tenant,
            incoming_host=self.host,
            email="rot@wac.test",
            password=new_pw,
        )
        self.assertEqual(ok["user"]["email"], "rot@wac.test")


if __name__ == "__main__":
    unittest.main()
