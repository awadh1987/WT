# 11 — Recommended Implementation Roadmap (`/var/www/wts`)

This roadmap organizes all remediation and enterprise accounting build work into **six strictly sequenced phases**, prioritized by **severity, financial risk, and technical dependencies**. **Do not skip Phase 0 or Phase 1 to jump straight to General Ledger features**—building a GL on top of broken RBAC, float math, un-committed services, and bypassable period locks will corrupt the GL from Day 1.

---

## Phase 0 — Emergency Security, Isolation & Balance-Corruption Containment (Weeks 1–3 | `P0 — BLOCKER`)

**Objective:** Stop active cross-party data leaks, runtime crashes, duplicate payouts, and silent balance corruption before any live operational or financial use.

| Workstream | Exact Remediation Targets | Verification Gate |
|---|---|---|
| **0.1 Patch Critical Security & IDOR Breaches** | - Enforce `actor["client_id"]` binding on ALL `/api/client/*` endpoints (`main.py:1087-1225, 1418`).<br>- Enforce strict party ownership & `invoice_type == 'client'` on `GET /api/payments/{payment_id}/receipt` (`main.py:5129-5152`).<br>- Replace all raw role strings with `normalize_role()` in `erp_service.py:31-32, 1608, 2531` and `excel_service.py:1180`.<br>- Fix NULL-owner bypass & add parent entity ownership check in `document_vault_service.py:447-465, 582-693`.<br>- Enforce party ID matching in `_actor_has_thread_access` (`comms_chat_webhooks_service.py:341-352`).<br>- Add `WHERE tenant_id = :tid` to `check_duplicate_payment_reference` (`data_control_service.py:1022-1032`). | Cross-client, cross-subcontractor, and cross-tenant negative security tests pass via HTTP `TestClient` on PostgreSQL. |
| **0.2 Fix Immediate Runtime Crashes & Broken Auth** | - Fix `idem.execute_idempotent` calls on `/api/documents/{upload,verify,replace}` (`main.py:5758, 5883, 5911`) to use `_run_idempotent`.<br>- Fix `media_and_profile_service.py:1141-1315` to update `users.password_hash` and `commit()`; add `commit()` to `comms_chat_webhooks_service.py`.<br>- Require JWT `sv` claim on all tenant logins (fail-closed on missing `sv` or DB error in `auth.py:694-706`); implement token denylist/session bump on logout.<br>- Fix `X-Forwarded-For` trusted-proxy parsing (`main.py:604`), move rate limits to Redis, and restrict prod CORS (`main.py:67`). | Document Vault upload/verify/replace, password change/reset login round-trip, and session revocation pass on PostgreSQL. |
| **0.3 Halt AP/AR Balance Corruption & Lock Bypasses** | - Add `client_invoice_id` & `subcontractor_invoice_id` FKs to `daily_deliveries` (or link table); add AP overlap/duplicate guard, enforce `d.subcontractor_id = :sub_id`, restrict AP to `Verified` + server-enforced PoD (`erp_service.py:2131-2416`).<br>- Add `SELECT ... FOR UPDATE` on `record_invoice_payment` & `confirm_invoice_payment`; include pending payments in balance cap; block payments on `draft`/`submitted` invoices; block voiding when `paid_usd > 0`; guard `review_subcontractor_invoice` state transitions.<br>- Filter `deleted_at IS NULL` in EVERY invoicing, margin, budget, workbook, reconciliation, and FE billing query.<br>- Remove `vendor_admin` period reopen (`main.py:5701`), remove fail-open `except Exception: return` in `assert_period_open`, enforce period locks across ALL intermediate months, invoice status, AP review, payments, 5-portal settlements, waybill sign, and Excel imports.<br>- Remove maker self-bypass (`supervisor_override_reason`) on dual approval (`data_control_service.py:1864, 2010`) and require `super_admin` or dual approval to lower `dual_approval_threshold_usd`.<br>- Fix `workbooks_service.py:2478` multi-trip waybill overwrite bug & Excel verified-delivery / beneficiary-QA bypasses (`excel_service.py:1759, 2980`).<br>- Enforce `billing_plans` price validation in `review_platform_payment` (`platform_control_service.py:2218`) & check `current_period_end` in `billing_gate.py`. | Parallel concurrency payment test, closed-period matrix test, and AP duplicate/cross-sub tests pass. |
| **0.4 Fix Frontend Financial State Divergence** | - Replace fire-and-forget `.catch(() => {})` writes in `src/App.tsx:2447-2771` with awaited API calls + authoritative server-response state updates.<br>- Enable backend persistence for admin-created subcontractor certificates (`App.tsx:2568`).<br>- Disable or properly implement `OfflineQueueBanner.tsx:100-109` (remove fake wipe timer); remove plaintext financial/PII drafts from `localStorage`. | Playwright E2E + React tests confirm 409/403/500 backend errors never leave phantom UI invoices/payments. |

---

## Phase 1 — Technical, Database & Multi-Tenant Hardening (Weeks 4–7 | `P1 — FOUNDATION`)

**Objective:** Establish institutional-grade database integrity, exact decimal math, formal migrations, real backups, and multi-tenant isolation before adding GL tables.

1. **Formal Alembic Migrations & Schema Reconciliation:** Initialize `alembic/` for both `master_db` and `tenant_db`; reconcile all 14 undocumented Python tables and `active_workbook_year` into versioned migrations; remove all per-request DDL (`ensure_*_schema`) and startup `except Exception: pass` swallowing.
2. **PostgreSQL Integrity, Immutability & Constraints:**
   - Add missing FKs (`invoice_payments.invoice_id` split or validated trigger, `waybill_trip_logs.daily_delivery_id`, `users.*_id`, `bank_accounts.owner_id`).
   - Add arithmetic & integrity `CHECK`s (`paid_usd <= total_usd`, `total_usd = subtotal + tax + vat`, `net_payable = gross - retention - penalties - advances`, `period_yyyy_mm` regex).
   - Add `UNIQUE` constraints on `(invoice_type, transfer_ref)` (partial `WHERE status <> 'rejected'`), `waybill_dn_no`, `settlement_ledger.trip_id`.
   - Replace `ON DELETE CASCADE` on financial lines & `platform_payments` with `ON DELETE RESTRICT`.
   - Upgrade `fx_rate_to_usd` to `NUMERIC(18,6)` and `total_liters` to `BIGINT`.
   - Install PostgreSQL `BEFORE UPDATE OR DELETE` immutability triggers on posted invoices, confirmed payments, `amendments`, `access_audit_logs`, `platform_audit_logs`, and `document_access_audit`, plus cryptographic hash-chaining.
3. **100% `Decimal` Money Arithmetic:** Replace all 343 `float()` monetary coercions across `erp_service.py`, `data_control_service.py`, `workbooks_service.py`, `excel_service.py`, `wts_five_portal_service.py`, and FastAPI Pydantic models with `Decimal` (`ROUND_HALF_UP` standardized); introduce `decimal.js` or integer-cent arithmetic in `src/utils/`.
4. **Multi-Tenancy, Pooling, Idempotency & DR:**
   - Provision least-privilege per-tenant PostgreSQL roles (revoke cluster superuser `wac_admin` from app runtime); close exposed Docker ports (`5432`, `6379`, `8000`) to private Docker network; require Redis `requirepass`; enable Nginx TLS/HSTS/CSP/`default_server 444`.
   - Deploy PgBouncer and cap/evict per-tenant SQLAlchemy engines; remove stale local `_memory` fallback from `TenantCache`.
   - Re-architect `idempotency.py`: store idempotency table **inside each tenant DB** using atomic pre-execution `INSERT ... ON CONFLICT` inside the same ACID transaction as the financial write, with scheduled TTL pruning.
   - Install `postgresql-client` in `backend/Dockerfile`, mount persistent encrypted backup storage, and configure automated daily `pg_dump` + WAL archiving (PITR).
5. **Comprehensive Financial Audit Logging & Granular Tenant Roles:** Add mandatory atomic audit logging to every financial mutation in `erp_service.py`, `wts_five_portal_service.py`, and `data_control_service.py`; split monolithic `vendor_admin` into granular RBAC roles (`dispatcher`, `ar_clerk`, `ap_clerk`, `accountant`, `finance_controller`, `treasury_approver`, `auditor`) with enforced SoD policies.

---

## Phase 2 — Accounting Core & Double-Entry General Ledger Engine (Weeks 8–14 | `P1 — CORE ERP`)

**Objective:** Build the centralized double-entry accounting spine required by Domains A, B, and K.

1. **Accounting Core Tables & Configuration:** `fiscal_years`, `accounting_periods` (open/soft-close/hard-close/Period 13), `accounts` (hierarchical CoA with classes, normal balances, posting/header flags, control-account flags), `cost_centers` / `analytical_dimensions`, `account_determination_rules`, and `document_sequences`.
2. **Centralized Accounting Engine (`accounting_engine.py`):**
   - `journal_entries` & `journal_lines` with DB-enforced `SUM(debit_base) = SUM(credit_base)` trigger on post.
   - Support Manual, Recurring, Auto-Reversing Accrual, Adjusting, and Opening Balance journals with Maker-Checker approval workflow, atomic posting, and contra-entry reversals.
   - Strict period-open validation at both service and DB trigger level.
3. **Core GL Views & UI:** Chart of Accounts tree manager, Journal Entry screen (Dr/Cr live balancer, attachments, approval/post/reverse), General Ledger Explorer, Account Ledger (running balance), and real-time Unadjusted/Adjusted Trial Balance.

---

## Phase 3 — Integrated AR/AP, Cash & Bank, Multi-Currency (IAS 21) & Tax Engine (Weeks 15–22 | `P1/P2`)

**Objective:** Unify the fragmented operational silos into the GL spine and close Domains C, D, E, F, J, and P.

1. **Unify Operational & Settlement Silos:** Consolidate `dispatch_trips`, `waybill_trip_logs`, and `daily_deliveries` into a single canonical trip/delivery ledger; link `settlement_ledger` foreign keys to actual `client_invoices`/`subcontractor_invoices`; derive all settlement amounts from locked LTA/subcontractor rates (zero arbitrary client/manual overrides); enforce CAPA settlement holds.
2. **Complete AR & AP Sub-Ledgers:**
   - Auto-post AR Invoices, **Credit Notes / Debit Notes** (true negative/contra documents), AR Receipts, AP Subcontractor Certificates, **Water Source AP Bills** (`water_sources.cost_per_m3_usd` × confirmed volume), General OpEx Vendor Bills, **Retention Payable** liability & release, **Subcontractor Advance** asset & recovery, and Payment Reversals into GL.
   - Add `payment_allocations` (multi-invoice split & unapplied cash), AR/AP Aging (0–30/31–60/61–90/90+), Customer/Supplier Statements of Account, Credit Limits, and IFRS 9 ECL Bad Debt Provision / Write-Off workflows.
3. **Cashbook, Bank & Yemeni Wallet Reconciliation:** Upgrade `bank_accounts` to full Cash/Bank/Wallet/Exchange-House ledger accounts (linked to GL) with running balances, inter-account transfers, cheque/PDC lifecycle, Petty Cash, bank statement import (CSV/OFX/MT940), and automated/manual Bank Reconciliation Statements.
4. **IAS 21 Multi-Currency Engine:** Implement as-of-date historical FX lookup (`effective_at <= txn_date`), fix backdated FX upsert, build automatic **Realized FX Gain/Loss** posting on cross-date settlements, and implement month-end **Unrealized FX Revaluation** (auto-reversing) across dual Sana'a/Aden regimes.
5. **Tax & Withholding Tax (WHT) Engine:** Implement `tax_codes`, effective-dated `tax_rates`, UN/humanitarian tax-exemption certificates, Input/Output VAT posting, **Subcontractor Withholding Tax (WHT)** deduction & remittance ledger, and Tax Return reports.
6. **Transactional Outbox & Real Background Worker:** Replace simulated webhooks/notifications (`comms_chat_webhooks_service.py`) with a Transactional Outbox table + dedicated worker (Celery/ARQ) handling real HTTP HMAC webhooks with retry/DLQ, Email/WhatsApp alerts, automated subscription expiry, and `auto_lock_accounting_months`.

---

## Phase 4 — Financial Closing, Statutory Statements, Costing & Fixed Assets (Weeks 23–30 | `P2`)

**Objective:** Deliver audit-ready statutory financial reporting (IAS 1/IAS 7) and complete Domains G, H, I, K, and L.

1. **Statutory Financial Statements & Reporting Suite:** Balance Sheet (IAS 1), Income Statement (P&L), Cash Flow Statement (IAS 7), Statement of Changes in Equity, Comparative Multi-Year Statements, Notes templates, Financial Ratios, and full **Statement → GL Account → Journal → Source Document** drill-down.
2. **Archival Server-Side PDF & Fixed Excel Exports:** Server-side deterministic PDF generation (WeasyPrint/ReportLab) archived in Document Vault with SHA-256; remove 19-facility export cap, fix blended-rate monthly distortion, restore `pumpy_rate_usd_km`, sanitize all exact-export cells against formula injection, remove 200/500-row CSV truncation, and add UI pagination/filtering.
3. **Month-End & Year-End Closing Engine:** Automated pre-close checklist (unverified trips, draft invoices, unconfirmed payments, pending approvals, bank recon & sub-ledger-to-GL tie-out), period-end accruals (unbilled revenue & accrued haulage/water costs), Revenue/Expense → Retained Earnings close, opening balance carry-forward, and Post-Closing Trial Balance.
4. **Budget Governance, Cost Centers & Fixed Assets (IAS 16):** Enforce mandatory contract budget caps with budget approval & versioned revisions; implement Cost Center / Grant P&L & overhead allocation; build Fixed Assets register (owned tankers/equipment), depreciation schedules, monthly depreciation posting, transfers, and disposals.

---

## Phase 5 — Multi-Company Consolidation, Enterprise QA & Certification (Weeks 31–36 | `P3`)

1. **Multi-Company & Intercompany (Conditional):** Add legal-entity hierarchy within a tenant (supporting North/South Yemen dual-entity groups), Group CoA mapping, intercompany journals, eliminations, and consolidated statements (IAS 21 translation / CTA).
2. **Enterprise Financial QA & CI Gate:**
   - Add real PostgreSQL + Redis CI test suite (Docker/Testcontainers) with FK/trigger/migration verification.
   - Add concurrency/race stress tests (`ThreadPoolExecutor` / `asyncio.gather`) for payments, invoicing, and idempotency.
   - Add fractional-penny / multi-currency / GL double-entry invariant regression suite + FE-vs-BE parity suite.
   - Configure `package.json` `"test"` script with Vitest + React Testing Library + Playwright E2E financial workflows.
3. **External CPA / IFRS Sign-Off:** Engage an independent Chartered Accountant to review CoA mapping, IAS 21 dual-regime policy, IFRS 15 Principal-vs-Agent determination, and Yemen VAT/WHT tax filing compliance prior to financial go-live.
