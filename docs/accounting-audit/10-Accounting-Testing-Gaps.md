# 10 — Accounting Testing Gaps Audit (`/var/www/wts`)

This report audits the entire automated test suite of `/var/www/wts` (**21 backend files / 104 test functions / 8,515 LOC** + **23 frontend test files / 116 test cases / 4,151 LOC**), evaluates coverage across all **17 mandatory audit testing categories** (Audit Spec §7), exposes test-infrastructure blind spots, and enumerates the critical untested financial scenarios.

> **Read-Only Audit Notice:** Per strict read-only audit rules, test suites were inspected statically line-by-line rather than executed against the workspace/environment to guarantee zero database, filesystem, or git mutations. Runtime pass/fail status on live PostgreSQL is therefore classified as `NOT VERIFIED` (and structurally impossible today because 0 PostgreSQL tests exist).

---

## 1. Test Suite Overview & Structural Blind Spots

### A. Backend Test Infrastructure (`backend/tests/*.py` — 21 files, 104 functions)
- **100% SQLite `:memory:` & `FakeRedisClient` — 0% Real PostgreSQL/Redis:**  
  `IsolatedERPTestHarness` (`backend/tests/test_phase2_backend.py:61-155`) monkeypatches `tenant_manager` to serve `sqlite3.connect(":memory:")` connections and replaces PostgreSQL DDL via regex translation `_pg_to_sqlite_ddl()` (`test_phase1_provisioning.py:24-60`).
- **Foreign Keys DISABLED in 16 of 21 Test Files:**  
  Only 4 five-portal test files execute `PRAGMA foreign_keys = ON;`. **ALL 5 FastAPI `TestClient` HTTP test suites** (`test_phase2_backend.py`, `test_phase12_data_control_fx_wallets.py`, `test_platform_control_plane.py`, `test_production_hardening.py`, `test_security_auth_enforcement.py`) run with **SQLite foreign keys OFF**, meaning referential integrity is never exercised through HTTP routes!
- **Silent PostgreSQL Precision & Transaction Blind Spots:**  
  - SQLite stores `NUMERIC(14,2)` as IEEE-754 `REAL` float — masking PostgreSQL `Decimal` serialization, `NUMERIC` overflow, `UUID` casting, `JSONB` operators, and regex `CHECK` constraints stripped by `_pg_to_sqlite_ddl()`.
  - Because `DBAdapter` in SQLite auto-commits differently or shares a single in-memory connection, tests **completely missed** the missing `commit()` calls in `media_and_profile_service.py` (1,331L) and `comms_chat_webhooks_service.py` (1,462L) — bugs that silently roll back every write on PostgreSQL!
  - Because `test_document_vault.py` calls Python service functions directly instead of FastAPI `TestClient`, it **completely missed** the guaranteed HTTP 500 `TypeError` crash on `POST /api/documents/{upload,verify,replace}` (`backend/main.py:5758, 5883, 5911`)!

### B. Frontend Test Infrastructure (`src/**/*.test.ts` — 23 files, 116 test cases)
- **No `"test"` Script & Zero UI Test Frameworks (`package.json:1-36`):** No `vitest`, `jest`, `@testing-library/react`, `jsdom`, `playwright`, or `cypress` installed. All 23 files are pure Node `node:test` scripts testing utility functions only.
- **0 React Component Tests (`.test.tsx`) & 0 Browser E2E Tests:** Files like `authService.test.ts`, `apexHostIsolation.test.ts`, `chartActionState.test.ts`, `evidenceVaultState.test.ts`, and `workbookManifest.test.ts` perform `fs.readFileSync(...).includes(...)` string/regex greps on `.tsx` source code instead of rendering components or executing handlers—missing `App.tsx`'s fire-and-forget `.catch(() => {})` mutations, `App.tsx:2568`'s non-persisting admin sub-invoices, `ExecutiveDashboard.tsx:871`'s broken client CTA, and `OfflineQueueBanner.tsx:100-109`'s fake sync stub.

---

## 2. Coverage Matrix Across the 17 Audit Test Categories (§7)

| # | Test Category | Status | Severity | Existing Tests (Exact Files) | Verified Gaps |
|---|---|---|---|---|---|
| 1 | **Unit Tests** | `PARTIALLY IMPLEMENTED` | `MEDIUM` | 23 FE `src/**/*.test.ts` (116 tests); BE `test_native_workbooks_v9_v1.py`, `test_phase9_apex_and_host_isolation.py`, `test_phase1_provisioning.py` | Strong on operational formulas & DTOs; **0** GL/accounting engine unit tests; clean integer-friendly inputs hide rounding bugs. |
| 2 | **Integration Tests** | `PARTIALLY IMPLEMENTED` | `HIGH` | 16 BE SQLite service-to-DB files (`test_phase2_five_portal_firewalls.py`, `test_chart_point_controls.py`, `test_document_vault.py`, `test_multisheet_import_and_row_controls.py`, etc.) | **0** real PostgreSQL/Redis/file-storage integration tests; misses PG commits, pool exhaustion, and transaction rollbacks. |
| 3 | **API Tests** | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | 5 BE `TestClient` files (`test_phase2_backend.py`, `test_phase12_data_control_fx_wallets.py`, `test_platform_control_plane.py`, `test_production_hardening.py`, `test_security_auth_enforcement.py`) | **Major API blind spots:** Document Vault routes (`main.py:5733-5925`), Workbook v9/v1 routes, 5-portal routes, and Excel adapter routes are NOT tested via HTTP `TestClient` — directly letting 3 `TypeError` crashes and `/api/payments/{id}/receipt` IDOR ship! |
| 4 | **Database Tests** | `MISSING` | `CRITICAL` | SQLite regex-translated DDL only (`test_phase1_provisioning.py:24-60`) | **0** real PostgreSQL schema/migration/trigger/FK/CHECK/NUMERIC precision tests; FKs disabled in 16/21 test files. |
| 5 | **Frontend Component Tests** | `MISSING` | `HIGH` | 0 `.test.tsx` files (`authService.test.ts` etc. only grep source text) | Zero DOM rendering, form validation, error-rollback, or modal interaction tests for `InvoicingModule`, `PaymentModal`, `DataControlPanel`, `PeriodicReports`, `App.tsx`. |
| 6 | **UI / E2E Tests** | `MISSING` | `HIGH` | None | Zero Playwright/Cypress end-to-end financial workflows (Login → Delivery → Verify → Invoice → Payment → Receipt → Period Close). |
| 7 | **Financial Calculation Tests** | `PARTIALLY IMPLEMENTED` | `HIGH` | `test_phase2_backend.py:448`, `test_phase4_excel_and_audit.py:438`, `test_native_workbooks_v9_v1.py:157,181`, `src/utils/erpLogic.test.ts`, `workbookFormulas.test.ts` | Only round-number fixtures (`20 * 11.40 = 228`, `160,500 / 535 = 300`). Zero fractional-penny, negative-adjustment, tax/VAT, FE-vs-BE parity, or `Decimal` precision tests. |
| 8 | **Journal Balancing Tests** | `MISSING` | `CRITICAL` | None | No double-entry GL or `SUM(debit) == SUM(credit)` invariant exists or is tested. |
| 9 | **Multi-Currency Tests** | `PARTIALLY IMPLEMENTED` | `HIGH` | `test_phase12_data_control_fx_wallets.py:278-392`, `src/utils/fxAndWallets.test.ts` | Tests spot YER SANAA (535)/ADEN (2050)/SAR (3.75) & immutable payment snapshot only. Untested: multi-currency AR/AP invoices, partial cross-currency settlements, historical as-of-date rates, backdated rate inserts, unknown currency fallback. |
| 10 | **Exchange Revaluation Tests** | `MISSING` | `CRITICAL` | None | Zero realized FX gain/loss or month-end unrealized revaluation tests. |
| 11 | **Period Closing Tests** | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `test_phase12_data_control_fx_wallets.py:393`, `test_phase4_period_locks_and_reconciliation.py:77`, `test_chart_point_controls.py:293` | Only tests locks on `operational_items`, `waybill_trip_logs`, and `daily_deliveries`. **Never tests** closed periods against invoice issue/void, AP review, payments, 5-portal settlements, multi-month spans, or Excel imports; never catches `vendor_admin` reopen bypass (`main.py:5701`). |
| 12 | **Concurrency Tests** | `MISSING` | `CRITICAL` | None (`grep` confirms zero `threading`/`ThreadPool`/`asyncio.gather`/`FOR UPDATE` tests) | Zero parallel payment overpayment race tests, zero concurrent invoice generation tests, zero multi-worker idempotency race tests, zero concurrent version-replacement tests. |
| 13 | **Idempotency Tests** | `PARTIALLY IMPLEMENTED` | `HIGH` | `test_production_hardening.py:103-176`, `test_phase12_data_control_fx_wallets.py:89-135`, `src/hooks/useAsyncLock.test.ts` | Tests sequential replay & 409 mismatch using reset in-memory store only. Untested: multi-worker concurrent replay, DB failure recovery, 24h TTL reuse bug, client/sub invoice & tenant payment idempotency. |
| 14 | **Authorization (RBAC) Tests** | `PARTIALLY IMPLEMENTED` | `CRITICAL` | `test_security_auth_enforcement.py`, `test_platform_control_plane.py`, `test_phase2_five_portal_firewalls.py`, `test_phase12:490,596` | Good positive/negative portal role coverage, **but missed**: `/api/client/*` cross-client escalation, `/api/payments/{id}/receipt` IDOR, `client_portal`/`subcontractor_portal`/`vendor_admin` canonical role desync in `erp_service.py` & `excel_service.py`, Document Vault NULL-owner bypass, Chat cross-party leak, and same-user `supervisor_override_reason` bypass. |
| 15 | **Multi-Tenant Isolation Tests** | `PARTIALLY IMPLEMENTED` | `HIGH` | `test_phase2_backend.py:163,743`, `test_phase9_apex_and_host_isolation.py`, `test_phase8_vendor_onboarding.py:236` | Tests host routing & separate SQLite `:memory:` DBs; **missed** `master_db.platform_payments` cross-tenant `transfer_ref` leak, `TenantCache` multi-worker stale-memory bug, and shared PG superuser isolation. |
| 16 | **Accounting Integration Tests** | `MISSING` | `CRITICAL` | None | Zero GL posting integration tests; zero tests verifying consistency between `daily_deliveries`, `waybill_trip_logs`, `dispatch_trips`, `client_invoices`, `subcontractor_invoices`, `invoice_payments`, and `settlement_ledger`. |
| 17 | **Financial Regression Tests** | `MISSING` | `HIGH` | Minimal happy-path assertions only | Zero regression suites for repeating decimals (`100000/535`, `100000/2050`), soft-deleted delivery exclusion, AP duplicate/cross-subcontractor guards, multi-trip waybill amendment math, or FE-vs-BE parity. |

---

## 3. Complete Inventory of Test Files

### Backend (`backend/tests/` — 21 files, 104 tests)
1. `test_chart_point_controls.py` (337L, 3 tests) — Delivery amend sync, RBAC, soft-delete/period lock (SQLite, FK OFF)
2. `test_document_vault.py` (333L, 4 tests) — Storage path traversal, SHA-256 dedup, locked-cert 409, cross-party 403 (SQLite direct service — bypassed crashing FastAPI routes!)
3. `test_multisheet_import_and_row_controls.py` (411L, 4 tests) — Multi-sheet v9_3/v1_2 routing, rollback, row controls (SQLite, FK OFF)
4. `test_native_workbooks_v9_v1.py` (697L, 7 tests) — WHO v9_2 & WAC v1 formula parity, field RBAC, 6-sheet Excel (SQLite, FK OFF)
5. `test_phase10_media_theme_and_profile.py` (332L, 8 tests) — Media/SVG/PPTX safety, profile/password (SQLite — missed PG missing `commit()` and `users` vs `user_profiles` login mismatch!)
6. `test_phase11_chat_comms_webhooks.py` (355L, 8 tests) — Chat role firewall, simulated webhooks/DLQ (SQLite — missed cross-party same-role leak and missing `commit()`!)
7. `test_phase12_data_control_fx_wallets.py` (682L, 5 tests) — Data Control idempotency/amend/dual-approval, YER FX snapshots, period locks, reconciliation (`TestClient` + SQLite, FK OFF)
8. `test_phase1_five_portal_schema.py` (260L, 3 tests) — Role normalization, JWT scopes, 5-portal tables (SQLite, FK ON)
9. `test_phase1_provisioning.py` (227L, 5 tests) — Slug regex, scrypt, dry-run provisioner, 28 LTA rates (SQLite regex-translated DDL)
10. `test_phase2_backend.py` (804L, 7 tests) — Multi-tenant isolation, billing 402, client/sub invoicing, margins, payments (`TestClient` + SQLite, FK OFF)
11. `test_phase2_five_portal_firewalls.py` (529L, 4 tests) — SOP-01, 5-portal happy path & `settlement_ledger`, IDOR firewalls, auto-CAPA (SQLite, FK ON)
12. `test_phase4_excel_and_audit.py` (595L, 7 tests) — Excel round-trip, XXE/macro guard, PoD gate, budget cap 85%/100% (SQLite, FK OFF)
13. `test_phase4_five_portal_excel_and_f09.py` (226L, 3 tests) — Column redaction, unauthorized export 403, quarantine (SQLite, FK ON)
14. `test_phase4_period_locks_and_reconciliation.py` (301L, 3 tests) — Period close lock, admin override, cross-sheet volume recon (SQLite, FK OFF)
15. `test_phase5_excel_adapters.py` (171L, 2 tests) — `v9_2`, `v1_2`, `beneficiary_portal` adapters (SQLite, FK ON)
16. `test_phase7_invites_and_domain.py` (611L, 6 tests) — Invite tokens, host binding, MFA accept (SQLite, FK OFF)
17. `test_phase8_vendor_onboarding.py` (344L, 7 tests) — Slug validation, rate limit, `acme` provisioning (SQLite, FK OFF)
18. `test_phase9_apex_and_host_isolation.py` (130L, 5 tests) — Pure unit host classification & cross-tenant replay
19. `test_platform_control_plane.py` (516L, 5 tests) — 37 platform routes 403, operator roles, SaaS payment approve, TOTP, backups (`TestClient` + SQLite, FK OFF)
20. `test_production_hardening.py` (291L, 3 tests) — Health, idempotency replay/409, overpayment 409, paid->void 409 (`TestClient` + SQLite, FK OFF)
21. `test_security_auth_enforcement.py` (281L, 5 tests) — 20 routes 401, scrypt cookies, cross-tenant 403, missing JWT secret (`TestClient` + SQLite, FK OFF)

### Frontend (`src/**/*.test.ts` — 23 files, 116 tests)
- **Financial utils (5 files, 28 tests):** `erpLogic.test.ts` (6), `fxAndWallets.test.ts` (6), `workbookFormulas.test.ts` (3), `excelAdapters.test.ts` (8), `excelWorkbook.test.ts` (5).
- **Operational/Auth/UI-state utils (18 files, 88 tests):** `ProcessingFeedbackContext.test.ts` (5), `phase1Schema.test.ts` (6), `useAsyncLock.test.ts` (4), `translations.test.ts` (6), `authService.test.ts` (4), `apexHostIsolation.test.ts` (5), `chartActionState.test.ts` (3), `commsAndChat.test.ts` (8), `evidenceVaultState.test.ts` (3), `mediaAndSlides.test.ts` (5), `operationalForms.test.ts` (4), `operationalTools.test.ts` (5), `portalInvites.test.ts` (9), `themeSystem.test.ts` (5), `userProfileAndAuth.test.ts` (3), `vendorOnboarding.test.ts` (5), `workbookManifest.test.ts` (3), `wtsFivePortal.test.ts` (5).

---

## 4. Top 15 Critical Untested Financial Scenarios (Mandatory Future Test Suite)

1. **Concurrent double-payment & pending-payment confirmation cap bypass** (two parallel threads paying 60% each on the same invoice against real PostgreSQL with `SELECT ... FOR UPDATE`).
2. **AP duplicate-certificate submission, cross-subcontractor facility sharing, unverified `Pending` deliveries, and `require_pod_signed=False` attack**.
3. **Horizontal privilege escalation tests**: Client A requesting Client B's `/api/client/*` data and `GET /api/payments/{sub_payment_id}/receipt`; canonical `client_portal` paying a subcontractor invoice; canonical `subcontractor_portal` importing Excel for unassigned facilities.
4. **Closed-period enforcement matrix**: Testing closed `YYYY-MM` rejection across EVERY mutating financial endpoint (deliveries, waybill sign, multi-month invoices spanning a closed middle month, invoice issue/void, AP review, payments, payment confirmation, 5-portal settlements, Excel imports) AND verifying `vendor_admin` cannot reopen closed periods.
5. **Maker-checker enforcement**: Attempting maker self-approval via `supervisor_override_reason` and lowering `dual_approval_threshold_usd = 0`.
6. **Multi-trip `daily_delivery` amendment**: Verifying amending a 3-waybill daily aggregate does NOT overwrite each individual waybill with the full aggregate volume.
7. **Soft-delete exclusion across all billing, margin, budget, rollup, and reconciliation queries**.
8. **Cross-tenant isolation on `master_db.platform_payments` duplicate `transfer_ref`** and multi-worker `TenantCache` invalidation.
9. **HTTP `TestClient` end-to-end tests for Document Vault** (`/upload`, `/verify`, `/replace`, `/download` with tampered bytes on disk, NULL-owner isolation).
10. **Real PostgreSQL transactional commit & rollback tests** (catching missing `commit()`, password change/reset login round-trip, `NUMERIC(18,6)` arithmetic, FK enforcement, DB immutability triggers).
11. **Multi-currency settlement & IAS 21 FX gain/loss tests**: Invoicing in YER/SAR at rate R1, settling partially/fully at rate R2, month-end revaluation, repeating-decimal penny allocation (`100,000 / 535`, `100,000 / 2050`), and FE-vs-BE parity.
12. **Double-entry GL invariants** (once GL is built): `SUM(debit) == SUM(credit)` on every auto-posted invoice, credit note, payment, retention, WHT, FX gain/loss, and reversal; Trial Balance balance check; Year-End Retained Earnings close.
13. **Excel formula-injection & 25-facility export parity tests** (verifying sites #20–25 are preserved and `=CMD|...` payloads are sanitized in exact v9/v1 exports).
14. **Platform SaaS payment underpayment test** (verifying `$1.00` cannot unlock an annual `$2,990` Enterprise plan).
15. **Frontend Component & Playwright E2E tests** verifying backend 409/403/500 errors roll back optimistic UI state, admin AP certificates persist to DB, and offline drafts actually replay with idempotency keys.
