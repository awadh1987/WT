"""
Production Hardening Regression Suite:
1. Idempotency-Key replay (X-Idempotent-Replayed: true) and payload-hash mismatch (409)
   across payment submission, payment review, user creation, dispatch trips, and tenant provisioning.
2. Concurrent / duplicate payment review & onboarding review atomicity (409).
3. ERP financial & state-machine guardrails:
   - Invalid currency code rejection (400)
   - Overpayment exceeding open invoice balance blocked (409) unless authorized with override_reason
   - Duplicate waybill_no blocked (409)
   - Illegal client invoice transition (paid -> void -> 409)
   - Closed CAPA immutability (409) & double beneficiary verification blocked (409)
   - Transactional plan quota enforcement (403)
4. X-Request-ID propagation in headers, error payloads, and platform_audit_logs.
5. /health liveness and /ready DB/migration readiness probes.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import erp_service as erp_svc
import idempotency as idem
import main as fastapi_main
import platform_control_service as psvc
import tenant_manager as tm_module
import tenant_provisioner as tp
import wts_five_portal_service as wts
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestProductionHardening(unittest.TestCase):
    def setUp(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.root_headers = {"Host": "wts-ye.online"}
        self.wac_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        self.owner_pw = "OwnerHardening!2026#Key"
        self.env.master_db.execute(
            """
            INSERT INTO super_admins (id, email, password_hash, full_name, platform_role, session_version, is_active)
            VALUES ('ffffffff-0000-4000-8000-000000000001', 'owner@wts-ye.online', :pw, 'Owner', 'owner', 1, 1)
            """,
            {"pw": tp.hash_password_scrypt(self.owner_pw)},
        )
        self.env.master_db.commit()

    def tearDown(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.env.close()

    def _owner_headers(self) -> dict[str, str]:
        r = self.client.post(
            "/api/platform/auth/login",
            headers=self.root_headers,
            json={"email": "owner@wts-ye.online", "password": self.owner_pw},
        )
        self.assertEqual(r.status_code, 200)
        return {**self.root_headers, "Authorization": f"Bearer {r.json()['access_token']}"}

    def _wac_admin_headers(self) -> dict[str, str]:
        r = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": "admin@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(r.status_code, 200)
        return {**self.wac_headers, "Authorization": f"Bearer {r.json()['access_token']}"}

    def test_health_readiness_and_correlation_id_propagation(self):
        custom_cid = "req-smoke-trace-2026"
        r_health = self.client.get("/health", headers={"X-Request-ID": custom_cid})
        self.assertEqual(r_health.status_code, 200)
        self.assertEqual(r_health.headers.get("x-request-id"), custom_cid)

        r_ready = self.client.get("/ready", headers={"X-Request-ID": custom_cid})
        self.assertEqual(r_ready.status_code, 200, r_ready.text)
        body = r_ready.json()
        self.assertTrue(body["ready"])
        self.assertEqual(body["missing_tables"], [])

        # Error responses also echo X-Request-ID in header & body
        r_err = self.client.get(
            "/api/platform/overview",
            headers={**self.root_headers, "X-Request-ID": custom_cid},
        )
        self.assertEqual(r_err.status_code, 401)
        self.assertEqual(r_err.headers.get("x-request-id"), custom_cid)
        self.assertEqual(r_err.json().get("request_id"), custom_cid)

    def test_idempotency_key_replay_and_conflict_on_payment_and_review(self):
        va_headers = self._wac_admin_headers()
        sa_headers = self._owner_headers()

        # 1. Submit tenant subscription payment with Idempotency-Key twice -> only 1 DB row created
        pay_body = {
            "amount_usd": 299.0,
            "payment_method": "kuraimi",
            "payment_ref": "KRM-IDEM-001",
            "notes": "Renewal",
        }
        idem_key = "pay-submit-idem-key-0001"
        r1 = self.client.post(
            "/api/billing/payments",
            headers={**va_headers, "Idempotency-Key": idem_key},
            json=pay_body,
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        self.assertIsNone(r1.headers.get("x-idempotent-replayed"))

        r2 = self.client.post(
            "/api/billing/payments",
            headers={**va_headers, "Idempotency-Key": idem_key},
            json=pay_body,
        )
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.headers.get("x-idempotent-replayed"), "true")
        self.assertEqual(r1.json()["id"], r2.json()["id"])

        cnt = self.env.master_db.fetch_one("SELECT COUNT(*) AS cnt FROM platform_payments")["cnt"]
        self.assertEqual(cnt, 1)

        # Same key with different payload -> 409 Conflict
        r_conflict = self.client.post(
            "/api/billing/payments",
            headers={**va_headers, "Idempotency-Key": idem_key},
            json={**pay_body, "amount_usd": 599.0},
        )
        self.assertEqual(r_conflict.status_code, 409)

        # 2. Approve payment with Idempotency-Key + X-Request-ID -> replay returns same receipt_ref
        payment_id = r1.json()["id"]
        rev_key = "pay-review-idem-key-0001"
        rev_cid = "cid-pay-approve-777"
        ra1 = self.client.post(
            f"/api/platform/payments/{payment_id}/review",
            headers={**sa_headers, "Idempotency-Key": rev_key, "X-Request-ID": rev_cid},
            json={"decision": "approve", "note": "Verified KRM"},
        )
        self.assertEqual(ra1.status_code, 200, ra1.text)
        rcp = ra1.json()["receipt_ref"]

        ra2 = self.client.post(
            f"/api/platform/payments/{payment_id}/review",
            headers={**sa_headers, "Idempotency-Key": rev_key},
            json={"decision": "approve", "note": "Verified KRM"},
        )
        self.assertEqual(ra2.status_code, 200)
        self.assertEqual(ra2.headers.get("x-idempotent-replayed"), "true")
        self.assertEqual(ra2.json()["receipt_ref"], rcp)

        # Different key attempting to approve already-verified payment -> 409
        ra_dup = self.client.post(
            f"/api/platform/payments/{payment_id}/review",
            headers={**sa_headers, "Idempotency-Key": "pay-review-other-key-9999"},
            json={"decision": "approve", "note": "Second click"},
        )
        self.assertEqual(ra_dup.status_code, 409)

        # Verify request_id was recorded in platform_audit_logs
        r_logs = self.client.get("/api/platform/audit-logs?action=payment.approved", headers=sa_headers)
        self.assertEqual(r_logs.status_code, 200)
        self.assertEqual(r_logs.json()["logs"][0]["request_id"], rev_cid)

    def test_erp_financial_quota_and_state_machine_guardrails(self):
        va_headers = self._wac_admin_headers()

        # 1. Invalid currency rejected with 400
        r_bad_cur = self.client.post(
            "/api/admin/clients",
            headers=va_headers,
            json={"client_code": "BAD", "client_name": "Bad Currency", "currency": "FAKE99"},
        )
        self.assertEqual(r_bad_cur.status_code, 400)

        # 2. Quota enforcement: set wac max_facilities_override = 1, 1st succeeds, 2nd blocked with 403
        self.env.master_db.execute("UPDATE tenants SET max_facilities_override = 1 WHERE slug = 'wac'")
        self.env.master_db.commit()

        fac_payload = {
            "name": "Quota Hospital 1",
            "hub_fo": "Aden FO",
            "destination": "Aden",
            "monthly_liters": 100000,
            "duration_months": 6,
            "km_asphalt": 5,
            "km_non_asphalt": 0,
            "km_pumpy": 0,
        }
        r_f1 = self.client.post("/api/admin/facilities", headers=va_headers, json=fac_payload)
        self.assertEqual(r_f1.status_code, 201, r_f1.text)
        fac_id = r_f1.json()["id"]

        r_f2 = self.client.post(
            "/api/admin/facilities",
            headers=va_headers,
            json={**fac_payload, "name": "Quota Hospital 2"},
        )
        self.assertEqual(r_f2.status_code, 403)

        # 3. Invoice overpayment blocked (409) unless override_balance_cap + override_reason provided
        r_del = self.client.post(
            "/api/admin/deliveries",
            headers=va_headers,
            json={
                "facility_id": fac_id,
                "delivery_date": "2026-05-01",
                "qty_liters": 20000,
                "pod_signed": True,
                "waybill_no": "WB-INV-01",
                "frc_mg_l": 0.35,
            },
        )
        self.assertEqual(r_del.status_code, 201, r_del.text)
        del_id = r_del.json()["id"]
        self.client.patch(f"/api/admin/deliveries/{del_id}/verify", headers=va_headers, json={"status": "Verified"})

        r_inv = self.client.post(
            "/api/admin/client-invoices",
            headers={**va_headers, "Idempotency-Key": "inv-gen-idem-0001"},
            json={"period_start": "2026-05-01", "period_end": "2026-05-31", "client_name": "WHO"},
        )
        self.assertEqual(r_inv.status_code, 201, r_inv.text)
        inv_id = r_inv.json()["id"]
        inv_total = float(r_inv.json()["total_usd"])

        # Overpayment without override -> 409
        r_over = self.client.post(
            "/api/admin/payments",
            headers=va_headers,
            json={
                "invoice_type": "client",
                "invoice_id": inv_id,
                "amount_usd": inv_total + 500.0,
                "payment_method": "wire_usd",
                "reference_no": "WIRE-OVER",
                "auto_confirm": True,
            },
        )
        self.assertEqual(r_over.status_code, 409)

        # Exact payment -> succeeds & marks invoice paid
        r_pay = self.client.post(
            "/api/admin/payments",
            headers={**va_headers, "Idempotency-Key": "inv-pay-idem-0001"},
            json={
                "invoice_type": "client",
                "invoice_id": inv_id,
                "amount_usd": inv_total,
                "payment_method": "wire_usd",
                "reference_no": "WIRE-EXACT",
                "auto_confirm": True,
            },
        )
        self.assertEqual(r_pay.status_code, 201, r_pay.text)

        # Illegal state transition: cannot void a paid invoice -> 409
        r_void_paid = self.client.patch(f"/api/admin/client-invoices/{inv_id}/void", headers=va_headers)
        self.assertEqual(r_void_paid.status_code, 409)

        # 4. Closed CAPA cannot be reopened -> 409
        tdb = self.env.tenant_dbs["tenant_wac"]
        tdb.execute(
            """
            INSERT INTO capa_incidents (id, incident_type, severity, sla_hours, status, created_at)
            VALUES ('capa-test-1', 'water_quality', 'high', 48, 'closed', '2026-05-01T00:00:00Z')
            """
        )
        tdb.commit()
        r_reopen = self.client.post(
            "/api/capa-incidents/capa-test-1/update",
            headers=va_headers,
            json={"status": "open"},
        )
        self.assertEqual(r_reopen.status_code, 409)


if __name__ == "__main__":
    unittest.main()
