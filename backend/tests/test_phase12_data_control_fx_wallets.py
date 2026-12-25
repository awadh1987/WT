"""
Phase 12 Verification Suite:
1. Item / Name / Qty Data Control Panel (CRUD, Idempotency-Key replay/409, optimistic lock 409,
   Amend vs Edit boundary, immutable before/after JSON diff, Dual-Approval Maker-Checker,
   Soft-Delete/Restore with referential integrity guard, CSV export sanitization, Dry-Run import).
2. Yemeni Local Wallets & Payment Methods (AL_KURAIMI_MKURAIMI, JAWALI, FLOOSAK, ONECASH,
   EXCHANGE_HOUSE, duplicate reference guard, safe receipt upload MIME/magic validation,
   branded HTML receipts, and Super Admin approve unlocking suspended tenant).
3. Multi-Currency YER (SANAA / ADEN / STANDARD) & SAR FX Snapshot Engine:
   updating FX rates NEVER retroactively mutates historical posted invoices/payments/items.
4. Waybill-to-Invoice Reconciliation mismatch flagging & Accounting Period Lock (409 on closed
   month + Super Admin audited reopen) + Super Admin Read-Only Cross-Tenant Catalog Inspector.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import idempotency as idem
import main as fastapi_main
import platform_control_service as psvc
import tenant_manager as tm_module
import tenant_provisioner as tp
from fastapi.testclient import TestClient
from test_phase2_backend import IsolatedERPTestHarness


class TestPhase12DataControlFxWallets(unittest.TestCase):
    def setUp(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.env = IsolatedERPTestHarness()
        tm_module.tenant_manager = self.env.manager
        fastapi_main.tenant_manager = self.env.manager
        self.client = TestClient(fastapi_main.app)
        self.root_headers = {"Host": "wts-ye.online"}
        self.wac_headers = {"X-Forwarded-Host": "wac.wts-ye.online"}

        self.owner_pw = "OwnerPhase12!2026#Key"
        self.env.master_db.execute(
            """
            INSERT INTO super_admins (id, email, password_hash, full_name, platform_role, session_version, is_active)
            VALUES ('eeeeeeee-0000-4000-8000-000000000001', 'owner12@wts-ye.online', :pw, 'Owner 12', 'owner', 1, 1)
            """,
            {"pw": tp.hash_password_scrypt(self.owner_pw)},
        )
        self.env.master_db.commit()

        # Add a second tenant admin for maker-checker dual-approval tests
        pw_hash = tp.hash_password_scrypt("StrongPass#2026")
        self.env.tenant_dbs["tenant_wac"].execute(
            """
            INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
            VALUES ('10000000-0000-4000-8000-000000000099', 'checker@wac.wts-ye.online', :pw, 'Finance Checker', 'wac_admin', 'Alwehda Alarabia', 1)
            """,
            {"pw": pw_hash},
        )
        self.env.tenant_dbs["tenant_wac"].commit()

    def tearDown(self):
        idem.reset_idempotency_store()
        psvc.reset_login_rate_limits()
        self.env.close()

    def _owner_headers(self) -> dict[str, str]:
        r = self.client.post(
            "/api/platform/auth/login",
            headers=self.root_headers,
            json={"email": "owner12@wts-ye.online", "password": self.owner_pw},
        )
        self.assertEqual(r.status_code, 200, r.text)
        return {**self.root_headers, "Authorization": f"Bearer {r.json()['access_token']}"}

    def _wac_admin_headers(self, email: str = "admin@wac.wts-ye.online") -> dict[str, str]:
        r = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": email, "password": "StrongPass#2026"},
        )
        self.assertEqual(r.status_code, 200, r.text)
        return {**self.wac_headers, "Authorization": f"Bearer {r.json()['access_token']}"}

    def test_data_control_idempotency_optimistic_lock_amend_soft_delete_and_restore(self):
        admin_h = self._wac_admin_headers()
        checker_h = self._wac_admin_headers("checker@wac.wts-ye.online")

        # 1. Create item with Idempotency-Key -> replay returns X-Idempotent-Replayed: true; mismatch -> 409
        create_body = {
            "item_type": "lta_item",
            "code": "LTA-ADN-100",
            "name": "Aden Hospital Tanker Supply",
            "name_ar": "توريد مياه مستشفى عدن",
            "unit": "m3",
            "qty": 200.0,
            "unit_price": 2.5,
            "currency": "USD",
            "accounting_period": "2026-05",
        }
        ikey = "dc-create-item-idem-0001"
        r1 = self.client.post(
            "/api/data-control/items",
            headers={**admin_h, "Idempotency-Key": ikey},
            json=create_body,
        )
        self.assertEqual(r1.status_code, 201, r1.text)
        item = r1.json()
        item_id = item["id"]
        self.assertEqual(item["version"], 1)
        self.assertAlmostEqual(item["amount_usd_equivalent"], 500.0)

        r2 = self.client.post(
            "/api/data-control/items",
            headers={**admin_h, "Idempotency-Key": ikey},
            json=create_body,
        )
        self.assertEqual(r2.status_code, 201)
        self.assertEqual(r2.headers.get("x-idempotent-replayed"), "true")
        self.assertEqual(r2.json()["id"], item_id)

        r_bad_idem = self.client.post(
            "/api/data-control/items",
            headers={**admin_h, "Idempotency-Key": ikey},
            json={**create_body, "qty": 999.0},
        )
        self.assertEqual(r_bad_idem.status_code, 409)

        # 2. Minor metadata PATCH succeeds & increments version -> stale version returns 409 Conflict
        r_patch = self.client.patch(
            f"/api/data-control/items/{item_id}",
            headers=admin_h,
            json={"version": 1, "name": "Aden Central Hospital Supply"},
        )
        self.assertEqual(r_patch.status_code, 200, r_patch.text)
        self.assertEqual(r_patch.json()["version"], 2)

        r_stale = self.client.patch(
            f"/api/data-control/items/{item_id}",
            headers=admin_h,
            json={"version": 1, "name": "Stale Overwrite"},
        )
        self.assertEqual(r_stale.status_code, 409)

        # 3. Attempting to change qty via direct PATCH is blocked (409) -> must use /amend
        r_qty_patch = self.client.patch(
            f"/api/data-control/items/{item_id}",
            headers=admin_h,
            json={"version": 2, "qty": 300.0},
        )
        self.assertEqual(r_qty_patch.status_code, 409)

        # 4. Formal /amend creates immutable diff record and bumps version
        r_amend = self.client.post(
            f"/api/data-control/items/{item_id}/amend",
            headers={**admin_h, "Idempotency-Key": "dc-amend-idem-0001"},
            json={
                "version": 2,
                "qty": 300.0,
                "unit_price": 2.5,
                "reason": "Contract variation order +100 m3",
            },
        )
        self.assertEqual(r_amend.status_code, 200, r_amend.text)
        amend_res = r_amend.json()
        self.assertFalse(amend_res["dual_approval_pending"])
        self.assertEqual(amend_res["item"]["version"], 3)
        self.assertEqual(amend_res["item"]["qty"], 300.0)
        self.assertEqual(amend_res["amendment"]["diff"]["qty"], {"before": 200.0, "after": 300.0})
        self.assertAlmostEqual(amend_res["amendment"]["delta_usd_equivalent"], 250.0)

        # 5. Dual-approval threshold: delta >= $5000 queues pending_second_approval; maker cannot self-approve (403); checker approves
        r_big = self.client.post(
            f"/api/data-control/items/{item_id}/amend",
            headers={**admin_h, "Idempotency-Key": "dc-amend-big-0001"},
            json={
                "version": 3,
                "qty": 3000.0,
                "unit_price": 3.0,
                "reason": "Major emergency surge allocation",
            },
        )
        self.assertEqual(r_big.status_code, 200, r_big.text)
        big_data = r_big.json()
        self.assertTrue(big_data["dual_approval_pending"])
        self.assertEqual(big_data["amendment"]["approval_status"], "pending_second_approval")
        self.assertEqual(big_data["item"]["version"], 3)  # Not applied yet
        big_amend_id = big_data["amendment"]["id"]

        # Same maker self-approval blocked (403)
        r_self_app = self.client.post(
            f"/api/data-control/amendments/{big_amend_id}/approve",
            headers=admin_h,
            json={"decision": "approve"},
        )
        self.assertEqual(r_self_app.status_code, 403)

        # Second approver succeeds
        r_checker_app = self.client.post(
            f"/api/data-control/amendments/{big_amend_id}/approve",
            headers={**checker_h, "Idempotency-Key": "dc-checker-app-0001"},
            json={"decision": "approve"},
        )
        self.assertEqual(r_checker_app.status_code, 200, r_checker_app.text)
        self.assertEqual(r_checker_app.json()["item"]["version"], 4)
        self.assertEqual(r_checker_app.json()["item"]["qty"], 3000.0)

        # 6. History endpoint shows both amendments
        r_hist = self.client.get(f"/api/data-control/items/{item_id}/history", headers=admin_h)
        self.assertEqual(r_hist.status_code, 200)
        self.assertEqual(len(r_hist.json()["amendments"]), 2)

        # 7. Soft-delete & Restore (and verify settled/invoiced referential integrity block)
        r_del = self.client.post(
            f"/api/data-control/items/{item_id}/soft-delete",
            headers={**admin_h, "Idempotency-Key": "dc-del-idem-0001"},
            json={"version": 4, "reason": "Superseded by Q3 LTA"},
        )
        self.assertEqual(r_del.status_code, 200, r_del.text)
        self.assertIsNotNone(r_del.json()["deleted_at"])
        self.assertEqual(r_del.json()["version"], 5)

        r_rest = self.client.post(
            f"/api/data-control/items/{item_id}/restore",
            headers={**admin_h, "Idempotency-Key": "dc-rest-idem-0001"},
            json={"version": 5, "reason": "Re-activated"},
        )
        self.assertEqual(r_rest.status_code, 200, r_rest.text)
        self.assertIsNone(r_rest.json()["deleted_at"])
        self.assertEqual(r_rest.json()["version"], 6)

        # Create a settled invoice_item -> soft-delete MUST be blocked (409)
        r_inv_item = self.client.post(
            "/api/data-control/items",
            headers=admin_h,
            json={
                "item_type": "invoice_item",
                "code": "INV-POSTED-01",
                "name": "Posted WHO Invoice Line",
                "qty": 50,
                "unit_price": 10,
                "status": "invoiced",
            },
        )
        self.assertEqual(r_inv_item.status_code, 201)
        inv_item_id = r_inv_item.json()["id"]
        r_del_blocked = self.client.post(
            f"/api/data-control/items/{inv_item_id}/soft-delete",
            headers=admin_h,
            json={"version": 1, "reason": "Try deleting posted invoice"},
        )
        self.assertEqual(r_del_blocked.status_code, 409)

        # 8. Dry-run import & CSV export sanitization
        r_dry = self.client.post(
            "/api/data-control/items/import",
            headers=admin_h,
            json={
                "dry_run": True,
                "rows": [
                    {"item_type": "tank_capacity", "code": "TNK-20", "name": "20m3 Tanker", "qty": 20, "unit_price": 100, "currency": "USD"},
                    {"item_type": "invalid_type", "code": "", "name": "Bad Row", "qty": -5, "unit_price": 1},
                ],
            },
        )
        self.assertEqual(r_dry.status_code, 200)
        self.assertEqual(r_dry.json()["valid_rows"], 1)
        self.assertEqual(r_dry.json()["invalid_rows"], 1)

        r_csv = self.client.get("/api/data-control/items/export", headers=admin_h)
        self.assertEqual(r_csv.status_code, 200)
        self.assertIn("LTA-ADN-100", r_csv.text)

    def test_yer_fx_snapshot_immutability_and_local_wallets_and_receipts(self):
        sa_h = self._owner_headers()
        admin_h = self._wac_admin_headers()

        # 1. Suspend wac tenant to verify Super Admin payment approval unlocks it automatically
        self.env.master_db.execute("UPDATE tenants SET subscription_status = 'suspended' WHERE slug = 'wac'")
        self.env.master_db.commit()
        self.env.manager.cache.invalidate("wac", "wac.wts-ye.online")

        # 2. Check current FX rates (YER SANAA = 535, YER ADEN = 2050)
        r_fx = self.client.get("/api/fx-rates/current", headers=admin_h)
        self.assertEqual(r_fx.status_code, 200, r_fx.text)
        self.assertEqual(r_fx.json()["rate_map"]["YER:SANAA"], 535.0)
        self.assertEqual(r_fx.json()["rate_map"]["YER:ADEN"], 2050.0)

        # 3. Local wallet payment missing required fields -> 400
        r_bad_wallet = self.client.post(
            "/api/billing/payments",
            headers=admin_h,
            json={
                "currency": "YER",
                "fx_regime": "SANAA",
                "amount_original": 160500.0,
                "payment_method": "JAWALI",
            },
        )
        self.assertEqual(r_bad_wallet.status_code, 400)

        # 4. Valid Jawali payment in YER (SANAA @ 535 -> $300.00 USD equivalent)
        pay_body = {
            "currency": "YER",
            "fx_regime": "SANAA",
            "amount_original": 160500.0,
            "payment_method": "JAWALI",
            "sender_name": "Ahmed Al-Haddad",
            "sender_phone_or_wallet_id": "771234567",
            "transfer_ref": "JWL-2026-9901",
            "notes": "Enterprise monthly renewal via Jawali",
        }
        r_pay = self.client.post(
            "/api/billing/payments",
            headers={**admin_h, "Idempotency-Key": "wallet-jawali-0001"},
            json=pay_body,
        )
        self.assertEqual(r_pay.status_code, 200, r_pay.text)
        p_data = r_pay.json()
        pay_id = p_data["id"]
        self.assertEqual(p_data["currency"], "YER")
        self.assertEqual(p_data["fx_regime"], "SANAA")
        self.assertAlmostEqual(float(p_data["fx_rate_to_usd"]), 535.0)
        self.assertAlmostEqual(float(p_data["amount_usd_equivalent"]), 300.0)
        self.assertEqual(p_data["sender_name"], "Ahmed Al-Haddad")

        # Duplicate transfer_ref blocked (409) unless confirm_duplicate_ref=True
        r_dup = self.client.post(
            "/api/billing/payments",
            headers=admin_h,
            json=pay_body,
        )
        self.assertEqual(r_dup.status_code, 409)

        # 5. Super Admin updates YER/SANAA FX rate to 600 -> historical payment MUST remain $300.00 @ 535!
        r_fx_upd = self.client.post(
            "/api/platform/fx-rates",
            headers={**sa_h, "Idempotency-Key": "fx-upd-sanaa-600"},
            json={
                "quote_currency": "YER",
                "fx_regime": "SANAA",
                "rate_to_usd": 600.0,
                "source": "cby_sanaa",
                "notes": "Rate revision test",
            },
        )
        self.assertEqual(r_fx_upd.status_code, 201, r_fx_upd.text)

        r_list_pay = self.client.get("/api/platform/payments", headers=sa_h)
        self.assertEqual(r_list_pay.status_code, 200)
        matched = [p for p in r_list_pay.json()["payments"] if p["id"] == pay_id][0]
        self.assertAlmostEqual(matched["fx_rate_to_usd"], 535.0)
        self.assertAlmostEqual(matched["amount_usd_equivalent"], 300.0)
        self.assertEqual(matched["transfer_ref"], "JWL-2026-9901")

        # 6. Super Admin approves payment -> unlocks suspended tenant back to active!
        r_app = self.client.post(
            f"/api/platform/payments/{pay_id}/review",
            headers={**sa_h, "Idempotency-Key": "review-jawali-0001"},
            json={"decision": "approve", "note": "Verified on Jawali merchant portal"},
        )
        self.assertEqual(r_app.status_code, 200, r_app.text)
        self.assertEqual(r_app.json()["tenant_status"], "active")

        # 7. Branded HTML receipt endpoint works & includes frozen FX snapshot
        r_rcp = self.client.get(f"/api/platform/payments/{pay_id}/receipt", headers=sa_h)
        self.assertEqual(r_rcp.status_code, 200)
        self.assertIn("text/html", r_rcp.headers.get("content-type", ""))
        self.assertIn("JWL-2026-9901", r_rcp.text)
        self.assertIn("535.0000", r_rcp.text)

        # 8. Safe receipt upload rejects HTML/SVG and accepts valid PNG
        r_bad_up = self.client.post(
            "/api/payments/receipts/upload",
            headers=admin_h,
            files={"file": ("evil.html", b"<script>alert(1)</script>", "text/html")},
        )
        self.assertEqual(r_bad_up.status_code, 400)

        png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
        r_good_up = self.client.post(
            "/api/payments/receipts/upload",
            headers=admin_h,
            files={"file": ("slip.png", png_bytes, "image/png")},
        )
        self.assertEqual(r_good_up.status_code, 201, r_good_up.text)
        self.assertTrue(r_good_up.json()["receipt_attachment_ref"].startswith("/api/payments/receipts/wac/"))

    def test_accounting_period_lock_reopen_reconciliation_and_cross_tenant_inspector(self):
        sa_h = self._owner_headers()
        admin_h = self._wac_admin_headers()

        # 1. Close period 2026-06 -> creating item in 2026-06 returns 409 Conflict
        r_close = self.client.post(
            "/api/admin/accounting-periods/2026-06/close",
            headers=admin_h,
            json={"reason": "June monthly audit closed"},
        )
        self.assertEqual(r_close.status_code, 200, r_close.text)

        r_blocked = self.client.post(
            "/api/data-control/items",
            headers=admin_h,
            json={
                "item_type": "dispatch_line_item",
                "code": "DSP-JUNE-01",
                "name": "Late June Entry",
                "qty": 10,
                "unit_price": 5,
                "accounting_period": "2026-06",
            },
        )
        self.assertEqual(r_blocked.status_code, 409)

        # 2. Super Admin reopens 2026-06 with mandatory reason -> audited -> creation now succeeds
        r_reopen = self.client.post(
            "/api/platform/tenants/wac/accounting-periods/2026-06/reopen",
            headers=sa_h,
            json={"reason": "Approved external auditor late adjustment"},
        )
        self.assertEqual(r_reopen.status_code, 200, r_reopen.text)

        r_allowed = self.client.post(
            "/api/data-control/items",
            headers=admin_h,
            json={
                "item_type": "dispatch_line_item",
                "code": "DSP-JUNE-01",
                "name": "Audited June Entry",
                "qty": 10,
                "unit_price": 5,
                "accounting_period": "2026-06",
            },
        )
        self.assertEqual(r_allowed.status_code, 201, r_allowed.text)

        # 3. Super Admin read-only cross-tenant catalog inspector
        r_insp = self.client.get("/api/platform/tenants/wac/catalog", headers=sa_h)
        self.assertEqual(r_insp.status_code, 200, r_insp.text)
        self.assertGreaterEqual(r_insp.json()["total"], 1)
        self.assertEqual(r_insp.json()["accounting_periods"][0]["status"], "open")

        # 4. Waybill-to-Invoice Reconciliation flags mismatch when dispatched > delivered/billed
        r_fac = self.client.post(
            "/api/admin/facilities",
            headers=admin_h,
            json={
                "name": "Reconcile Clinic",
                "hub_fo": "Aden FO",
                "destination": "Aden",
                "monthly_liters": 100000,
                "duration_months": 6,
                "km_asphalt": 5,
                "km_non_asphalt": 0,
                "km_pumpy": 0,
            },
        )
        self.assertEqual(r_fac.status_code, 201)
        fac_id = r_fac.json()["id"]

        r_del = self.client.post(
            "/api/admin/deliveries",
            headers=admin_h,
            json={
                "facility_id": fac_id,
                "delivery_date": "2026-07-10",
                "planned_m3": 40.0,
                "qty_liters": 20000,
                "pod_signed": True,
                "waybill_no": "WB-REC-01",
                "frc_mg_l": 0.35,
            },
        )
        self.assertEqual(r_del.status_code, 201)
        self.client.patch(
            f"/api/admin/deliveries/{r_del.json()['id']}/verify",
            headers=admin_h,
            json={"status": "Verified"},
        )

        r_rec = self.client.get("/api/admin/reconciliation/waybill-vs-invoice", headers=admin_h)
        self.assertEqual(r_rec.status_code, 200, r_rec.text)
        self.assertGreaterEqual(r_rec.json()["mismatch_count"], 1)
        self.assertEqual(r_rec.json()["rows"][0]["status"], "mismatch")

    def test_v9_party_field_level_rbac_and_workspace_settings(self):
        admin_h = self._wac_admin_headers()
        client_login = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": "who@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(client_login.status_code, 200, client_login.text)
        client_h = {
            **self.wac_headers,
            "Authorization": f"Bearer {client_login.json()['access_token']}",
        }

        # 1. Client CAN create a facility with WHO Input fields (locked 28 destination)
        r_cl_create = self.client.post(
            "/api/client/facilities",
            headers={**client_h, "Idempotency-Key": "client-fac-create-0001"},
            json={
                "name": "Al-Thawra General Hospital",
                "hub_fo": "Aden FO",
                "destination": "Aden",
                "monthly_liters": 240000,
                "duration_months": 12,
            },
        )
        self.assertEqual(r_cl_create.status_code, 201, r_cl_create.text)
        fac_id = r_cl_create.json()["id"]

        # 2. Client CAN edit WHO Input fields (name, monthly_liters, duration_months)
        r_cl_edit = self.client.put(
            f"/api/client/facilities/{fac_id}",
            headers=client_h,
            json={"name": "Al-Thawra General Hospital (Updated)", "monthly_liters": 300000, "duration_months": 6},
        )
        self.assertEqual(r_cl_edit.status_code, 200, r_cl_edit.text)
        self.assertEqual(r_cl_edit.json()["monthly_liters"], 300000)

        # 3. Client gets 403 Forbidden when trying to mutate WAC KM fields or locked LTA rates
        r_cl_km = self.client.put(
            f"/api/client/facilities/{fac_id}",
            headers=client_h,
            json={"km_asphalt": 15.0},
        )
        self.assertEqual(r_cl_km.status_code, 403)

        r_cl_lta = self.client.put(
            f"/api/client/facilities/{fac_id}",
            headers=client_h,
            json={"water_cost_m3": 9.99},
        )
        self.assertEqual(r_cl_lta.status_code, 403)

        # 4. Vendor Admin CAN edit WAC KM fields, and gets 403 Forbidden on locked LTA overrides
        r_va_km = self.client.put(
            f"/api/admin/facilities/{fac_id}",
            headers=admin_h,
            json={"km_asphalt": 12.5, "km_non_asphalt": 3.0, "km_pumpy": 1.5},
        )
        self.assertEqual(r_va_km.status_code, 200, r_va_km.text)
        self.assertAlmostEqual(float(r_va_km.json()["km_asphalt"]), 12.5)

        r_va_lta_field = self.client.put(
            f"/api/admin/facilities/{fac_id}",
            headers=admin_h,
            json={"water_cost_m3": 5.5},
        )
        self.assertEqual(r_va_lta_field.status_code, 403)

        # Full unlocked CRUD on /api/admin/lta-rates for vendor_admin + workbook_cell_locks HTTP 423 enforcement
        r_lta_create = self.client.post(
            "/api/admin/lta-rates",
            headers=admin_h,
            json={
                "hub_fo": "Custom Hub",
                "destination": "Custom Dest",
                "water_cost_m3": 1.25,
                "asphalt_km_rate": 0.80,
                "non_asphalt_km_rate": 0.90,
                "pumpy_km_rate": 1.10,
                "lta_ref": "CUSTOM-REF-01",
                "valid_until": "2027-12-31",
            },
        )
        self.assertEqual(r_lta_create.status_code, 201, r_lta_create.text)
        created_rate_id = r_lta_create.json()["id"]

        r_lta_edit = self.client.put(
            f"/api/admin/lta-rates/{created_rate_id}",
            headers=admin_h,
            json={"water_cost_m3": 1.50},
        )
        self.assertEqual(r_lta_edit.status_code, 200, r_lta_edit.text)
        self.assertAlmostEqual(float(r_lta_edit.json()["water_cost_m3"]), 1.50)

        # User-applied workbook_cell_lock blocks edit/delete with HTTP 423
        r_lock = self.client.post(
            "/api/workbook/locks",
            headers={**admin_h, "Idempotency-Key": "idem-lock-lta-row"},
            json={"locks": [{"sheet_key": "unicef_lta_rates", "lock_scope": "row", "row_id": str(created_rate_id)}]},
        )
        self.assertIn(r_lock.status_code, (200, 201), r_lock.text)
        locks_list = r_lock.json().get("locks") or []
        row_lock = next((l for l in locks_list if l.get("sheet_key") == "unicef_lta_rates" and str(l.get("row_id")) == str(created_rate_id)), None)
        self.assertIsNotNone(row_lock)

        r_lta_423 = self.client.put(
            f"/api/admin/lta-rates/{created_rate_id}",
            headers=admin_h,
            json={"water_cost_m3": 2.00},
        )
        self.assertEqual(r_lta_423.status_code, 423, r_lta_423.text)

        r_unlock = self.client.request(
            "DELETE",
            "/api/workbook/locks",
            headers={**admin_h, "Idempotency-Key": "idem-unlock-lta-row"},
            json={"lock_ids": [row_lock["id"]]},
        )
        self.assertEqual(r_unlock.status_code, 200, r_unlock.text)

        r_lta_del = self.client.delete(f"/api/admin/lta-rates/{created_rate_id}", headers=admin_h)
        self.assertEqual(r_lta_del.status_code, 200, r_lta_del.text)

        # 5. Permissions matrix & expanded Workspace Settings endpoints
        r_matrix = self.client.get("/api/permissions/matrix", headers=client_h)
        self.assertEqual(r_matrix.status_code, 200)
        roles = {r["role"] for r in r_matrix.json()["roles"]}
        self.assertEqual(roles, {"client", "vendor_admin", "subcontractor", "beneficiary", "water_source"})

        r_set = self.client.patch(
            "/api/admin/erp-settings",
            headers=admin_h,
            json={
                "default_language": "ar",
                "default_currency": "YER",
                "default_fx_regime": "SANAA",
                "weekend_days": "Fri-Sat",
                "default_tanker_capacity_l": 15000,
                "auto_lock_accounting_months": True,
                "focal_point_email": "ops@wac.ye",
                "focal_point_phone": "+967771234567",
                "whatsapp_alerts_enabled": True,
                "payment_wallets": {"al_kuraimi": "3011223344", "jawali": "771234567"},
            },
        )
        self.assertEqual(r_set.status_code, 200, r_set.text)
        self.assertEqual(r_set.json()["default_language"], "ar")
        self.assertEqual(r_set.json()["default_tanker_capacity_l"], 15000)
        self.assertEqual(r_set.json()["payment_wallets"]["al_kuraimi"], "3011223344")

        r_ws = self.client.get("/api/workspace/settings", headers=client_h)
        self.assertEqual(r_ws.status_code, 200)
        self.assertEqual(r_ws.json()["weekend_days"], "Fri-Sat")

    def test_subcontractor_portal_role_and_chat_attachment_download(self):
        admin_h = self._wac_admin_headers()

        # 1. Provision a canonical 'subcontractor_portal' user, sign in, and verify all /api/subcontractor/* routes work
        r_usr = self.client.post(
            "/api/users",
            headers={**admin_h, "Idempotency-Key": "sub-portal-user-0001"},
            json={
                "email": "fleet.sub@wac.wts-ye.online",
                "full_name": "Fleet Subcontractor Lead",
                "role": "subcontractor_portal",
                "org_name": "Al-Amal Tankers",
                "password": "StrongPass#2026",
                "subcontractor_id": "sub-1",
            },
        )
        self.assertIn(r_usr.status_code, (200, 201), r_usr.text)

        sub_login = self.client.post(
            "/api/auth/login",
            headers=self.wac_headers,
            json={"email": "fleet.sub@wac.wts-ye.online", "password": "StrongPass#2026"},
        )
        self.assertEqual(sub_login.status_code, 200, sub_login.text)
        sub_h = {
            **self.wac_headers,
            "Authorization": f"Bearer {sub_login.json()['access_token']}",
        }

        for path in [
            "/api/subcontractor/facilities",
            "/api/subcontractor/rates",
            "/api/subcontractor/deliveries",
            "/api/subcontractor/invoices",
            "/api/subcontractor/payouts",
        ]:
            r = self.client.get(path, headers=sub_h)
            self.assertEqual(r.status_code, 200, f"{path} returned {r.status_code}: {r.text}")

        # 2. Verify signed chat attachment download route works & rejects bad signatures
        r_thr = self.client.post(
            "/api/chat/threads",
            headers=admin_h,
            json={
                "target_role": "client_portal",
                "target_party_id": "client-who",
                "title_en": "Waybill Audit Thread",
                "title_ar": "محادثة تدقيق سندات الشحن",
            },
        )
        self.assertEqual(r_thr.status_code, 201, r_thr.text)
        thread_id = r_thr.json()["id"]

        r_msg = self.client.post(
            f"/api/chat/threads/{thread_id}/messages",
            headers=admin_h,
            json={"body": "Uploading signed waybill evidence", "message_type": "evidence"},
        )
        self.assertEqual(r_msg.status_code, 201, r_msg.text)
        msg_id = r_msg.json()["id"]

        r_up = self.client.post(
            f"/api/chat/threads/{thread_id}/attachments?message_id={msg_id}",
            headers=admin_h,
            files={"file": ("waybill-proof.pdf", b"%PDF-1.4\n%test-proof\n", "application/pdf")},
        )
        self.assertEqual(r_up.status_code, 201, r_up.text)
        up_json = r_up.json()
        att_id = up_json["id"]
        signed_url = up_json["signed_download"]["url"]

        # Valid signed download succeeds
        r_dl_ok = self.client.get(signed_url, headers=admin_h)
        self.assertEqual(r_dl_ok.status_code, 200, r_dl_ok.text)
        self.assertEqual(r_dl_ok.json()["id"], att_id)
        self.assertTrue(r_dl_ok.json()["signature_verified"])

        # Tampered signature is rejected with 403
        r_dl_bad = self.client.get(
            f"/api/chat/attachments/{att_id}/download?exp=9999999999&sig=deadbeef",
            headers=admin_h,
        )
        self.assertEqual(r_dl_bad.status_code, 403)


if __name__ == "__main__":
    unittest.main()
