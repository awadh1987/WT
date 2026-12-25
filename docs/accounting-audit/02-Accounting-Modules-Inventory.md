# 02 — Accounting Modules Inventory (`/var/www/wts`)

This inventory catalogs **every actual module, database table, backend service, API group, and frontend screen** in `/var/www/wts` that touches financial, billing, budgetary, settlement, currency, compliance, or audit data—explicitly distinguishing **real persisted functionality** from **client-only/simulated/disconnected implementations**.

---

## 1. High-Level Architectural Reality

`/var/www/wts` implements a **multi-tenant SaaS architecture** using:
- **Control Plane Database (`wac_platform_master`):** 12 schema tables (`backend/master_schema.sql`) + 1 runtime table (`platform_media_assets`) storing SaaS tenants, billing plans, subscriptions, platform payments, central FX rates, onboarding requests, backups, idempotency keys, and platform audit logs.
- **Isolated Tenant Database (`tenant_<slug>`):** 35 schema tables (`backend/tenant_schema.sql`) + 13 runtime tables (created lazily in `comms_chat_webhooks_service.py` and `media_and_profile_service.py`) storing water-trucking operations, contracts, LTA rates, facilities, deliveries, waybills, dispatch trips, client/subcontractor invoices, payments, settlements, period locks, amendments, and evidence documents.
- **No Accounting Engine Layer:** There is **no** Domain/Aggregate/Command/Handler accounting engine, **no** `accounts`/`journal_entries`/`journal_lines` tables, and **no** posting service. Financial state is spread across four loosely coupled sub-systems:
  1. **Core ERP Invoicing & Payments (`erp_service.py`)**
  2. **5-Portal Compliance & Trip Settlement (`wts_five_portal_service.py`)**
  3. **Native Workbooks & Excel Round-Trip (`workbooks_service.py` + `excel_service.py`)**
  4. **Unified Data Control, FX, Period Locks & Reconciliation (`data_control_service.py`)**
  *(Plus Platform SaaS Billing in `platform_control_service.py` and Evidence Vault in `document_vault_service.py`.)*

---

## 2. Database Tables Inventory (Accounting & Financially Relevant)

### A. Tenant Database (`backend/tenant_schema.sql` — 35 Tables)

| Module / Domain | Table Name | Schema Line | Monetary/Qty Types | Version / Soft-Delete | Reality & Accounting Status |
|---|---|---:|---|---|---|
| **Tenant Config** | `tenant_branding` | L11 | — | Singleton `id=1` | Stores `invoice_prefix_client`, `invoice_prefix_sub`, `tax_id`, `bank_details_json`. No CoA or fiscal year. |
| **Tenant Config** | `tenant_erp_settings` | L673 | `NUMERIC(5,2)`, `(8,3)`, `(14,2)` | Singleton `id=1` | Stores `default_currency`, `default_fx_regime`, `payment_wallets_json`, `fx_override_json`, tolerances, `dual_approval_threshold_usd`, `auto_lock_accounting_months` (dead config). Schema drift: `active_workbook_year` added only in Python (`data_control_service.py:296`). |
| **AR Master** | `clients` | L60 | `NUMERIC(4,2)` | `status` | Client/donor master (`client_code`, `currency`). No credit limit, no AR control account, no payment terms. |
| **AR Master** | `contracts` | L76 | `NUMERIC(14,2)` | `status`, `is_locked` | Stores `annual_budget_cap_usd`, `start_date`, `valid_until`. Expiry not enforced on invoicing; cap opt-in. |
| **AR Pricing** | `lta_rates` | L114 | `NUMERIC(10,4)`, `(8,2)` | `is_locked` | 28 locked Yemen UNICEF `LRPS-9176019` rate rows unconditionally seeded (`L909-960`). `client_unit_rate_usd` ignored by `generate_client_invoice`. |
| **AR / Operations** | `health_facilities` | L139 | `INT`, `NUMERIC(10,2..12,3)` | `version`, `deleted_at` | Facility master with `monthly_liters`, `duration_months`, `km_asphalt`/`non_asphalt`/`pumpy`. |
| **AR Invoicing** | `client_invoices` | L232 | `NUMERIC(12,2..16,2)`, FX `(14,4)` | `version`, `deleted_at` | Prime client AR invoices (`subtotal_usd`, `vat_or_fee_usd`, `tax_usd`, `total_usd`, `paid_usd`, FX snapshot). Missing CHECK `paid_usd <= total_usd` & total arithmetic checks; `total_liters` is 32-bit `INT`. |
| **AR Invoicing** | `client_invoice_lines` | L265 | `NUMERIC(10,4..12,3)` | `ON DELETE CASCADE` | Invoice lines per facility. No link to individual `daily_deliveries` or `waybill_trip_logs`. |
| **AP Master** | `subcontractors` | L94 | — | `status` | Subcontractor master (`vendor_code`, `bank_details`, `tax_id`). No AP control account or WHT profile. |
| **AP Pricing** | `subcontractor_rates` | L173 | `NUMERIC(10,4)`, `(8,2)` | `ON DELETE CASCADE` | Fleet haulage cost rates (`per_m3` / `per_trip`) per `(subcontractor_id, facility_id)`. |
| **AP Workbook** | `subcontractor_contracts` | L811 | — | `status` | Workbook v1 subcontractor contract header (unlinked from `subcontractor_invoices`). |
| **AP Workbook** | `subcontractor_rate_lines` | L827 | `NUMERIC(10,4..16,2)` | `version`, `deleted_at` | Workbook v1 materialized `monthly_payable_usd`, `contracted_payable_usd`, `earned_usd`, `remaining_balance_usd`. Counts unsigned pending trips & soft-deleted rows. |
| **AP Invoicing** | `subcontractor_invoices` | L284 | `NUMERIC(12,2..16,2)`, FX `(14,4)` | `version`, `deleted_at` | Subcontractor Payment Certificates (`gross_amount_usd`, `retention_usd`, `penalties_usd`, `advances_usd`, `net_payable_usd`, `total_usd`, `paid_usd`). Zero tax/WHT columns; zero duplicate overlap guard. |
| **AP Invoicing** | `subcontractor_invoice_lines` | L324 | `NUMERIC(10,4..12,3)` | `ON DELETE CASCADE` | Subcontractor certificate line items. No link to individual deliveries/waybills. |
| **Payments** | `invoice_payments` | L348 | `NUMERIC(12,2..16,2)`, FX `(14,4)` | None | Polymorphic AR/AP payment ledger (`invoice_type`, `invoice_id` — **NO FK**). Supports Yemeni wallets/exchange houses/bank/cash/cheque. No UNIQUE on `transfer_ref`; no reversal/void status. |
| **Treasury Master** | `bank_accounts` | L561 | — | `is_active` | Bank account registry for `vendor`/`subcontractor` (`owner_id` **NO FK**; omits `water_source`). No account balance or statement reconciliation. |
| **5-Portal Settlement** | `settlement_ledger` | L576 | `NUMERIC(12,2..14,2)`, FX `(14,4)` | None | Trip-level `client_amount_usd`, `subcontractor_amount_usd`, `gross_margin_usd`. `client_invoice_id` & `subcontractor_invoice_id` **never populated**. Completely disconnected from `client_invoices`/`subcontractor_invoices`/`invoice_payments`. |
| **Water Source** | `water_sources` | L405 | `NUMERIC(10,4)`, `(12,3)` | `approval_status` | Stores `cost_per_m3_usd` — **orphaned**, never used in payables or gross margin. |
| **Budgeting** | `budget_lines` | L778 | `NUMERIC(10,4..16,2)` | `version`, `deleted_at` | Native WHO v9_2 budget breakdown lines. Unlinked from `client_invoices` or budget enforcement; soft-deleted rows still summed. |
| **Operations (Silo 1)** | `daily_deliveries` | L194 | `INT`, `NUMERIC(12,3)` | `version`, `deleted_at` | Feeds `erp_service` invoicing & margin analytics. Overlaps with `dispatch_trips` & `waybill_trip_logs`. |
| **Operations (Silo 2)** | `dispatch_trips` | L485 | `INT`, `NUMERIC(4,2..8,3)` | None | 5-portal F-04/F-05/F-06 lifecycle & AR/AP green-light gates. Never writes to `daily_deliveries` or `waybill_trip_logs`. |
| **Operations (Silo 3)** | `waybill_trip_logs` | L859 | `INT`, `NUMERIC(5,2)` | `version`, `deleted_at` | Workbook v1 trip log; rolls up to `daily_deliveries` (`daily_delivery_id` has **NO FK**). No UNIQUE on `waybill_dn_no`. |
| **Period Closing** | `accounting_period_locks` | L755 | — | None | `YYYY-MM` `open`/`closed` lock table. No DB triggers; fail-open in Python; bypassable by `vendor_admin`. |
| **Data Control** | `operational_items` | L693 | `NUMERIC(14,3..14,4)` | `version`, `deleted_at` | Polymorphic Data Control Panel item abstraction. Amendments do **not** sync back to core ERP tables. |
| **Change History** | `amendments` | L728 | `NUMERIC(14,2..14,4)` | None | Immutable-by-intent JSON diff & dual-approval queue (no DB immutability trigger). |
| **Reconciliation** | `workbook_reconciliation_snapshots` | L892 | JSONB | None | Stores Excel import discrepancy snapshots. |
| **Evidence Vault** | `document_attachments` | L982 | `BIGINT` | `version`, `deleted_at` | SHA-256 deduplicated file vault with verification status. Disconnected from `erp_service` PoD gate & payment receipts. |
| **Audit Logs** | `access_audit_logs` / `document_access_audit` | L603 / L1012 | JSONB | None | Access/vault audit tables. No DB append-only triggers; zero rows written by `erp_service.py`. |
| **Operational / Auth** | `users`, `portal_invite_links`, `water_quality_tests`, `fleet_tankers`, `monthly_plans`, `capa_incidents` | L30, L429-555, L619 | — | — | Operational compliance, user scoping (`users.*_id` lack FKs), and CAPA (unlinked from settlement holds). |
| **Runtime-Only (Undocumented)** | 13 tables in `comms_chat_webhooks_service.py` (10) & `media_and_profile_service.py` (3) | Python DDL | — | — | `chat_*`, `evidence_form_links`, `comms_*`, `external_share_links`, `webhook_*`, `tenant_media_assets`, `user_profiles`, `password_reset_tokens`. Missing from `tenant_schema.sql`; services omit `commit()`. |

### B. Control Plane Database (`backend/master_schema.sql` — 12 Tables + 1 Runtime)

| Table Name | Line | Purpose | Financial / Audit Notes |
|---|---:|---|---|
| `billing_plans` | L10 | SaaS tier pricing (`starter`, `pro`, `enterprise`) & quotas | `monthly_price_usd`, `annual_price_usd` (`NUMERIC(10,2)`). Not enforced on payment approval! |
| `tenants` | L42 | Tenant registry (`slug`, `subdomain`, `custom_domain`, `db_name`) | `subscription_status` can drift from `platform_subscriptions.status`. |
| `platform_subscriptions` | L73 | Subscription periods & grace windows | `ON DELETE CASCADE`; no unique active subscription constraint; expiry never auto-enforced. |
| `platform_payments` | L90 | Tenant SaaS payments with multi-currency/Yemeni wallets | `ON DELETE CASCADE`; `check_duplicate_payment_reference` queries without `tenant_id` (cross-tenant leak). |
| `fx_rates` | L129 | Central USD-anchored FX table (`STANDARD`/`SANAA`/`ADEN`) | `NUMERIC(14,4)` (4 dp only); backdated upsert clobbers active rate. |
| `vendor_onboarding_requests` | L145 | Self-service tenant signup queue | Unvalidated `tax_id`/`bank_details`/`plan_code`; default `dry_run=True` marks `provisioned`. |
| `super_admins` | L26 | Platform operator accounts (`owner`, `billing_ops`, `support_readonly`) | TOTP + `session_version`. |
| `platform_audit_logs` / `onboarding_audit_logs` | L190 / L178 | Platform & onboarding audit trails | Good before/after scrubbing on platform routes; no DB immutability triggers; 200-row CSV cap. |
| `platform_idempotency_keys` | L205 | Cross-worker idempotency cache | Written *after* handler in separate DB with swallowed exceptions; expired keys never pruned. |
| `platform_backups` / `platform_announcements` | L216 / L230 | Backup metadata & banners | `pg_dump` binary missing from `backend/Dockerfile`; `/var/backups/wts` unmounted. |
| `platform_media_assets` | Python DDL | Platform media registry (`media_and_profile_service.py:305`) | Absent from `master_schema.sql`; missing `commit()`. |

---

## 3. Backend Services & Accounting Capabilities Inventory

| Backend Service File | LOC | Functions | Financial / Accounting Role | Critical Reality Check |
|---|---:|---:|---|---|
| `backend/erp_service.py` | 2,854 | 51 | Master registries, LTA/subcontractor rates, deliveries, client invoices (AR), subcontractor invoices (AP), invoice payments, margin analytics, tenant SaaS billing submission | Pure operational billing sub-ledger. Zero GL, zero audit logging, binary `float` math, canonical role desync, unlimited AP duplicates, cross-sub theft, overpayment race. |
| `backend/data_control_service.py` | 2,667 | 37 | Multi-currency FX resolution, payment wallet validation, duplicate transfer_ref guard, receipt HTML/upload, accounting period locks, Data Control `operational_items` CRUD/amendments/dual-approval, waybill-vs-invoice reconciliation | Best structured governance module, but `assert_period_open` fails open, dual-approval is self-bypassable, `operational_items` amendments don't sync to core ERP tables, `platform_payments` dup check leaks cross-tenant, reconciliation ignores dates on trips/AP. |
| `backend/wts_five_portal_service.py` | 3,657 | 46+ | 5-portal zero-knowledge firewalls, water sources, lab tests, tankers, monthly plans, dispatch trips (F-04/F-05/F-06), CAPA, bank accounts, `settlement_ledger`, invites | Completely isolated from `erp_service` invoices/payments; settlement amounts are raw user inputs (even from `client_portal`); zero period-lock checks; `water_sources.cost_per_m3_usd` unused; no audit on successful settlements. |
| `backend/workbooks_service.py` | 3,006 | 30+ | Native WHO v9_2 Budget Breakdown (`budget_lines`), WAC v1 Subcontractor Rate Card (`subcontractor_rate_lines`), `waybill_trip_logs`, periodic report rollups, row-level amend/delete/restore, cross-sheet volume reconciliation | 100% Python `float` + banker's rounding; soft-deleted rows still summed; amending `daily_delivery` corrupts multi-trip waybills; waybill signing bypasses period locks; admin override bypasses closed periods without dual approval. |
| `backend/excel_service.py` | 4,776 | 40+ | 6-sheet/4-sheet exports, adapter exports (`v9_2`, `v1_2`, `beneficiary_portal`), exact formula exports, multi-sheet & delivery imports | Overwrites verified/billed deliveries; bypasses period locks & subcontractor RBAC (`"subcontractor"` vs `"subcontractor_portal"`); beneficiary import bypasses ALL QA/seal/single-verification gates; formula injection in exact exports; 19-facility export cap. |
| `backend/document_vault_service.py` | 1,318 | 21 | Party-scoped evidence upload, SHA-256 dedup, versioning, verification, soft-delete/restore, ZIP audit bundle | Disconnected from `erp_service` PoD gate & payment receipts; NULL-owner cross-party bypass; **3 write endpoints crash with `TypeError` in `main.py`**. |
| `backend/platform_control_service.py` | 3,134 | 45+ | Super-Admin operator auth, tenant lifecycle, billing plans, platform payment review, MRR overview, backups, audit logs | Payment approval ignores plan price (`$1` unlocks 365 days); no service-layer role enforcement; 200-row CSV truncation; broken `pg_dump` backup; MRR counts `past_due`. |
| `backend/onboarding_service.py` | 506 | 8 | Vendor tenant self-registration & provisioning review | Default `dry_run=True` marks `provisioned`; discards applicant password; non-atomic approval; no dup `tax_id`/`email` check. |
| `backend/comms_chat_webhooks_service.py` | 1,462 | 25+ | Scoped chat, evidence links, notifications, share links, webhooks | Financial webhooks (`invoice.green_lit`, `settlement.paid`) 100% simulated & unwired; zero `commit()` calls; ephemeral encryption key; chat leaks across same-role parties. |
| `backend/media_and_profile_service.py` | 1,331 | 22+ | Media assets, user profiles, password change/reset | Password change/reset writes wrong table (`user_profiles` vs `users`) and never commits. |
| `backend/main.py` | 5,964 | 150+ routes | FastAPI routing, middleware, RBAC dependencies, idempotency wrapper, startup DDL | Horizontal escalation on `/api/client/*`; receipt IDOR; `vendor_admin` period reopen bypass; 3 crashing Document Vault routes; silent migration error swallowing; permissive prod CORS. |
| `backend/auth.py` | 836 | 25+ | HS256 JWT, TOTP, host classification, portal invites, CSRF check | Session revocation bypass when `sv` absent; DB error fail-open; no TOTP replay guard; no refresh tokens; custom domain broken in prod. |
| `backend/tenant_manager.py` / `tenant_provisioner.py` / `db_adapter.py` / `idempotency.py` / `billing_gate.py` | 1,261 | 30+ | DB-per-tenant pooling, provisioning, SQL adapter, idempotency, 402 billing gate | Shared Postgres superuser; unbounded connection pools; `TenantCache` stale-memory bug; multi-worker idempotency race; billing gate ignores `current_period_end` & invites. |

---

## 4. Frontend Accounting & Financial Screens Inventory (`src/`)

| Screen / Component | File (`LOC`) | Visible Roles (`App.tsx`) | Real Backend Wiring? | Financial Assessment |
|---|---|---|---:|---|
| **Root State & Financial Handlers** | `src/App.tsx` (4,930) | All | **Mixed / Defective** | All invoice, payment, delivery, and settlement handlers are **fire-and-forget optimistic writes** (`.catch(() => {})`) with zero rollback; admin subcontractor certificates never POST (`L2568`); drops `vatOrFeeUsd`/`certNo` on hydration. |
| **Invoicing & Payments Hub** | `src/components/InvoicingModule.tsx` (1,182) | `vendor_admin` only | **Via `App.tsx` (broken)** | No search/filter/pagination; no Tax/VAT inputs; no Void button; no Credit Note/Reversal; hardcoded 2026 presets; clients & subcontractors cannot access self-service invoicing. |
| **Multi-Currency Payment Modal** | `src/components/PaymentModal.tsx` (737) | `vendor_admin` | **Partial** (`GET fx`, `POST receipt`) | Silent fallback to hardcoded FX; receipt upload errors swallowed; plaintext PII/financial drafts in `localStorage`; allows overpayment on UI. |
| **Invoice Preview / Print** | `src/components/InvoicePreviewModal.tsx` (309) | `vendor_admin` | **Client-only** | `window.print()` only; ignores `vatOrFeeUsd`; mislabels `per_trip` unit rate using `unitRateM3`. |
| **Data Control & Period Locks** | `src/components/DataControlPanel.tsx` (2,098) | `vendor_admin` | **Yes (Real API)** | Strongest backend wiring (`operational_items`, amendments, reconciliation, period close, ERP settings). No pagination; UI exposes maker self-override for dual approval; broken Escape key lock names. |
| **Periodic Reports & Rollups** | `src/components/PeriodicReports.tsx` (1,164) | `vendor_admin`, `client_portal`, `subcontractor_portal` | **Partial** (recon + locks) | KPIs computed 100% client-side; exposes `vendor_admin` period **reopen** button contradicting `DataControlPanel`; silently flips lock UI on fetch error. |
| **Executive Dashboard** | `src/components/ExecutiveDashboard.tsx` (1,547) | `vendor_admin`, `client_portal` | **Client-only** | 100% client-side KPIs; per-delivery rounding diverges from invoices; doesn't exclude soft-deleted deliveries; broken client CTA (`L871`). |
| **Facilities, LTA & Sub Rates** | `src/components/FacilitiesAndRates.tsx` (1,612) & `LtaRateTable.tsx` (325) | `vendor_admin`, `client_portal` | **Partial** (`v1/rate-lines`, `PUT facility`) | `LtaRateTable` renders hardcoded static `LTA_RATES_28`; double-write bug on facility amend (`L975`). |
| **365-Day Matrix & Waybills** | `src/components/DeliveryMatrix365.tsx` (1,640) & `WaybillTripLog.tsx` (1,096) | `vendor_admin`, `subcontractor_portal`, `client_portal`, `water_source_portal`, `beneficiary_portal` | **Partial** (Waybills API; Matrix fire-and-forget) | Matrix hardcoded to year 2026 (`L87`); fire-and-forget delivery updates. |
| **5-Portal Consoles** | `VendorControlPlane` (915), `ClientPortal` (620), `SubcontractorPortal` (1,018), `WaterSourcePortal` (550), `BeneficiaryPortal` (432) | Scoped by role | **Mostly `App.tsx` optimistic** | `monthlyPlans` & `bankAccounts` never hydrated from backend; `ClientPortal` has no invoice/payment UI; `SubcontractorPortal` has no certificate submission UI; `WaterSourcePortal` has no AP billing. |
| **Excel Round-Trip Modal** | `src/components/ExcelRoundTripModal.tsx` (1,617) | Scoped by role | **Partial (swallows errors)** | Swallows backend import failures (`L739-741`) and still mutates local React state. |
| **Evidence Vault Panel** | `src/components/EvidenceVaultPanel.tsx` (1,055) | All 5 roles | **Yes (Real API — 3 routes crash on BE!)** | Calls `/api/documents/{upload,verify,replace}` which currently return HTTP 500 `TypeError` on backend (`main.py:5758, 5883, 5911`). |
| **Admin Branding & SaaS Billing** | `src/components/AdminBrandingAndBilling.tsx` (700) | `vendor_admin` | **Yes (awaited)** | SaaS subscription payment submission & receipt view only. |
| **Settings Control Panel** | `src/components/SettingsControlPanel.tsx` (608) | All (RO) / `vendor_admin` (RW) | **Yes (Real API)** | Configures FX overrides, wallets, tolerances, dual-approval threshold, dead `auto_lock_accounting_months` toggle. |
| **Super Admin Console** | `src/components/SuperAdminConsole.tsx` + `super-admin/*` (4,723) | `super_admin` | **Yes (Real API)** | Platform SaaS control plane, FX rate publisher, period reopen, backups, audit logs. |
| **Offline Queue Banner** | `src/components/OfflineQueueBanner.tsx` (198) | All | **NONE (Fake stub)** | `handleRetrySync` (`L100-109`) waits 450ms and wipes queue without making any HTTP request. |
| **Missing Enterprise Accounting Screens** | *None exist in `src/`* | — | **0%** | Zero CoA, Manual/Recurring Journals, General Ledger, Trial Balance, Balance Sheet, Income Statement, Cash Flow, Bank Reconciliation, AR/AP Aging, Credit/Debit Notes, Tax/VAT Returns, Fixed Assets, FX Revaluation, Year-End Closing, or Cost Centers. |
