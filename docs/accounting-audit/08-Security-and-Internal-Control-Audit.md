# 08 — Security, Authorization & Internal Controls Audit (`/var/www/wts`)

This report provides a forensic assessment of authentication, RBAC, Segregation of Duties (SoD), multi-tenant & zero-knowledge isolation, period-lock governance, audit trails, and infrastructure hardening across `/var/www/wts` (Audit Spec §4.N, §5 Multi-Tenancy, §6).

---

## 1. Authentication & Session Security (`backend/auth.py`, `backend/main.py`, `backend/media_and_profile_service.py`)

| Control | Implementation Evidence | Status | Audit Finding |
|---|---|---|---|
| **Password Hashing** | `backend/tenant_provisioner.py:121-155` | `IMPLEMENTED` | Strong `hashlib.scrypt(n=16384, r=8, p=1, dklen=32)` with 16-byte salt and `secrets.compare_digest`. |
| **JWT Signing & Host Binding** | `backend/auth.py:500-662` | `PARTIALLY IMPLEMENTED` | Hand-rolled HS256 JWT with `hmac.compare_digest`, `alg == "HS256"` check, mandatory `JWT_SECRET_KEY` in prod, `host`/`tenant_id`/portal-role binding. Fixed 8h TTL (`28800s`), no refresh token rotation. |
| **Cookie & CSRF Protection** | `backend/main.py:644-652`; `backend/auth.py:617-633` | `IMPLEMENTED` | `HttpOnly`, `Secure`, `SameSite=Lax`, host-only cookie (`wac_erp_session`) + `verify_cookie_csrf` (`X-Requested-With` or exact `Origin` host match). |
| **Session Revocation & Logout** | `backend/auth.py:694-706`; `backend/erp_service.py:592-601`; `backend/main.py:656, 3284` | `IMPLEMENTED BUT DEFECTIVE` (`HIGH`) | (1) Logout clears cookie only — JWT stays valid for 8 hours. (2) Pre-profile tenant logins omit `sv` from JWT, **completely bypassing** `user_profiles.session_version` revocation checks (`auth.py:694`: only checked `if claims.get("sv") is not None`). (3) DB errors in `verify_session_against_user_store` fail open (`except Exception: pass`, `L704-706`). |
| **Self-Service Password Change & Reset** | `backend/media_and_profile_service.py:1141-1315` vs `erp_service.py:544-565` | `IMPLEMENTED BUT DEFECTIVE` (`CRITICAL`) | Updates `user_profiles.password_hash` while login verifies `users.password_hash`, AND never calls `commit()` anywhere in the 1,331-line module — all password changes/resets silently roll back on PostgreSQL. |
| **MFA (TOTP)** | `backend/auth.py:326-369`; `backend/main.py:3230-3377` | `PARTIALLY IMPLEMENTED` (`MEDIUM`) | RFC 6238 TOTP works for Super Admins and invite-enrolled users, **but** lacks single-use replay protection within the 90s window, has no mandatory MFA policy for `super_admin`/`vendor_admin`, and provides **zero** tenant endpoints to enroll/disable MFA post-onboarding. |
| **Login Rate Limiting & Client IP Extraction** | `backend/main.py:604-611, 4170`; `platform_control_service.py:143-182`; `deploy/nginx/wts-ye.online:44` | `IMPLEMENTED BUT DEFECTIVE` (`HIGH`) | `_extract_client_ip` takes leftmost `X-Forwarded-For` while Nginx appends via `$proxy_add_x_forwarded_for` — trivial IP spoofing bypasses rate limits and poisons audit logs. Rate-limit buckets are process-local dicts (bypassed across multiple workers). |

---

## 2. RBAC & Zero-Knowledge Isolation Breaches

### A. Role Model Weakness
Tenant roles consist solely of 5 coarse external/portal roles (`vendor_admin`, `client_portal`, `subcontractor_portal`, `water_source_portal`, `beneficiary_portal`, plus 5 legacy aliases in `auth.py:35-51`). **There are zero internal finance roles** (`accountant`, `ap_clerk`, `ar_clerk`, `controller`, `treasurer`, `auditor`). `vendor_admin` has unrestricted God-mode across all operational, accounting, FX, payment, and configuration endpoints.

### B. Verified Critical Authorization & Zero-Knowledge Breaches

1. **CRITICAL — Horizontal Escalation Across ALL `/api/client/*` Endpoints (`main.py:1087-1225, 1418`):**  
   None of `/api/client/lta-rates`, `/api/client/facilities` (GET/POST/PUT), `/api/client/deliveries` (GET/PATCH verify), `/api/client/invoices`, `/api/client/payments` (GET/POST), or `/api/client/excel/export` enforce `client_id = actor["client_id"]`. Any authenticated `client_portal` user can pass another client's `client_id` (or omit it) to exfiltrate sibling clients' invoices, rates, and payments, or modify/verify sibling clients' facilities and deliveries.
2. **CRITICAL — Cross-Party Payment Receipt IDOR & Cost Firewall Breach (`main.py:5129-5152`):**  
   `GET /api/payments/{payment_id}/receipt` accepts `CLIENT_ROLES` via unused `_actor` parameter and queries `SELECT * FROM invoice_payments WHERE id = :id` with **zero ownership or `invoice_type` check**. Any `client_portal` user can read **subcontractor payout receipts** (destroying the zero-knowledge cost firewall) and other clients' payment receipts.
3. **CRITICAL — Canonical Role Desync Across `erp_service.py` & `excel_service.py`:**  
   - `erp_service.py:31-32` defines `ADMIN_ROLES = {"tenant_admin", "wac_admin"}` (omits `"vendor_admin"`) and `CLIENT_ROLES = {"client", "client_who"}` (omits `"client_portal"`), and `erp_service.py:1608` & `excel_service.py:1180` check `actor["role"] == "subcontractor"` (omits `"subcontractor_portal"`).
   - **Exploitable impact:** Canonical `client_portal` users bypass `erp_service.py:2531` and can submit payments against **subcontractor invoices**; canonical `subcontractor_portal` users bypass assigned-facility `403` checks in `POST /api/subcontractor/deliveries` and Excel delivery imports (and can spoof `subcontractor_id`); canonical `vendor_admin` breaks `auto_confirm` and `override_balance_cap`.
4. **CRITICAL — Document Vault NULL-Owner Bypass (`document_vault_service.py:447-465, 582-693, 756-772`):**  
   Owner checks skip enforcement whenever `owner_*_id` is `NULL` (default for admin uploads) or when actor lacks a party ID; upload never validates parent `(entity_type, entity_id)` ownership.
5. **CRITICAL — Zero-Knowledge Chat & Attachment Cross-Party Leak (`comms_chat_webhooks_service.py:341-352`):**  
   `_actor_has_thread_access` checks only role match (`role in (ra, rb)`), never `party_a_id`/`party_b_id` vs. actor's `client_id`/`subcontractor_id` — Client B can read/post/download in Client A's threads, and Subcontractor B can access Subcontractor A's threads.
6. **CRITICAL — Cross-Tenant Leak in Shared `master_db.platform_payments` (`data_control_service.py:1022-1032`):**  
   `check_duplicate_payment_reference` omits `WHERE tenant_id = :tid`, leaking Tenant A's payment UUID/status in HTTP 409 to Tenant B and blocking Tenant B's transfers.

---

## 3. Segregation of Duties (SoD) Matrix

| Incompatible Duties Pair | Enforced? | Exact Code Evidence |
|---|---|---|
| Create Delivery vs. Verify Delivery | **NO (`CRITICAL`)** | Same `vendor_admin` calls `POST /api/admin/deliveries` (`main.py:955`) & `PATCH .../verify` (`main.py:965`); `erp_service.py:1755` never checks `verified_by != entered_by`. |
| Create/Edit Subcontractor + Bank Account + Rates vs. Approve Certificate + Record/Confirm Payout | **NO (`CRITICAL`)** | Same `vendor_admin` holds all endpoints (`main.py:775, 881, 1049, 1073, 1094, 2257`); `confirm_invoice_payment` (`erp_service.py:2666`) never checks `confirmer != recorded_by`. |
| Generate Client Invoice vs. Issue vs. Void vs. Record/Confirm Receipt | **NO (`CRITICAL`)** | All under monolithic `ADMIN_ROLES` with zero two-person check. |
| Modify FX Rates / Dual-Approval Threshold vs. Generate Invoices & Payments | **NO (`CRITICAL`)** | Same `vendor_admin` edits `fx_overrides` and `dual_approval_threshold_usd` (`PATCH /api/admin/erp-settings`, `main.py:4770`, zero audit log) and immediately posts invoices/payments using those rates. |
| Maker vs. Checker on High-Value Data Control Amendments | **BYPASSABLE (`CRITICAL`)** | `data_control_service.py:1864-1872, 2010-2015`: Maker can self-bypass or self-approve simply by passing any non-empty `supervisor_override_reason` string (also exposed directly in `DataControlPanel.tsx:1831-1838`). |
| Beneficiary Confirmation vs. Vendor Green-Light / Settlement | **BYPASSABLE (`HIGH`)** | `wts_five_portal_service.py:1834` lets `vendor_admin` self-verify beneficiary receipt; `L2342-2347` lets `vendor_admin` unilaterally waive even **rejected** deliveries via `waiver_reason`. |
| Close Accounting Period vs. Reopen Closed Period | **BYPASSABLE (`CRITICAL`)** | `POST /api/workbooks/period-locks/{p}/reopen` (`main.py:5701`) lets the same `vendor_admin` reopen closed periods, defeating the Super-Admin-only reopen control (`main.py:4819`). |

---

## 4. Audit Trail & Immutability Assessment

| Audit Layer | Coverage | Immutability / Tamper-Evidence | Critical Gaps |
|---|---|---|---|
| **`platform_audit_logs`** (`master_schema.sql:190`) | Good for `/api/platform/*` mutations (with secret scrubbing, before/after JSON, IP, `request_id`). | **Mutable** (no DB triggers, no hash chain; 200-row CSV export cap & 1,000-row list cap). | Platform logins not logged; `billing_ops` can alter tenant periods/quotas directly without payment. |
| **`access_audit_logs`** (`tenant_schema.sql:603`) | Covers 5-portal *denials*, invites, data-control items, period locks, Excel adapters. | **Mutable** (no DB triggers, no hash chain; app DB role has `DELETE`, see `scripts/purge_test_data.py:135, 157`). | **ZERO audit rows written by `erp_service.py`** (all AR/AP invoices, issue/void, AP review, payments, payment confirmations, rates, deliveries, facilities); **ZERO audit rows** on allowed 5-portal settlements/waivers, `erp-settings` (FX/wallets/thresholds), branding bank edits, and tenant logins; falsified action `reopened_by_super_admin` on `vendor_admin` reopen (`main.py:5701`); silent `except Exception: pass` swallowing (`data_control_service.py:1421`); `ip_address` mostly `None`. |
| **`amendments`** (`tenant_schema.sql:728`) | Before/after JSON diff on `operational_items` and `/api/workbooks/entities/*/amend`. | **Mutable** (comment claims "Immutable Amendments" at `tenant_schema.sql:670`, but **zero DB triggers** enforce immutability). | Bypassed by `erp_service.py`, direct `PUT`/`PATCH`, Excel overwrites, and workbook create/update. |
| **`document_access_audit`** (`tenant_schema.sql:1012`) | Logs vault view/download/verify/delete attempts. | **Mutable** (no DB triggers; silent `except Exception: pass` at `document_vault_service.py:415`). | Action mismatch (`"delete"` vs `"soft_delete"` in history at `L1301`), leaks uploader emails to non-admins (`L1268`). |

---

## 5. Multi-Tenancy, Infrastructure & Transport Hardening

1. **Database Role Isolation (`CRITICAL`):** All tenants and `wac_platform_master` share the single PostgreSQL cluster superuser `wac_admin` (`docker-compose.yml:9, 38`, `tenant_manager.py:220`). Must implement least-privilege per-tenant DB roles and revoke `PUBLIC` `CONNECT`.
2. **Exposed Internal Services (`CRITICAL`):** `docker-compose.yml:11-12, 23-24, 47-48` exposes Postgres `5432`, unauthenticated Redis `6379` (no `requirepass`), and Backend `8000` on `0.0.0.0`. Combined with `main.py:117` blindly trusting `X-Forwarded-Host` and `Dockerfile:19` running `--proxy-headers` without `--forwarded-allow-ips`, direct access to port `8000` allows host/tenant spoofing.
3. **Production CORS & Nginx Hardening (`MEDIUM`):** `main.py:67` allows `http://` and `localhost`/`127.0.0.1` with `allow_credentials=True` even in production. `deploy/nginx/wts-ye.online` lacks `Strict-Transport-Security` (HSTS), `X-Frame-Options` / `CSP frame-ancestors`, and a `default_server` `return 444` block (`deploy/nginx.conf:123-155` has TLS entirely commented out).
4. **Multi-Worker Cache & Lock Split-Brain (`HIGH`):** `TenantCache._memory` (`tenant_manager.py:129-174`) serves stale tenant suspension state for 300s across sibling workers after Redis invalidation; `idempotency._IN_FLIGHT` (`idempotency.py:33`) and login rate limiters (`platform_control_service.py:143`) are process-local.
5. **Unbounded Upload Reads & Plaintext Client Storage (`MEDIUM`):** `main.py:5748, 5909` call unbounded `await file.read()` before size validation; `PaymentModal.tsx:164-184` stores sender names, wallet IDs, transfer refs, and amounts in plaintext `localStorage` with no TTL.
