# 04 — Missing Features Report (`/var/www/wts`)

This report catalogs every **completely missing** (`MISSING`) or **structurally absent** enterprise accounting module and capability identified across the database (`tenant_schema.sql`, `master_schema.sql`), backend (`backend/*.py`), and frontend (`src/`), explaining **why it is required** and the **operational, financial, and regulatory impact** of its absence.

---

## 1. Tier 1 — Critical Missing Foundations (Blocks Enterprise Accounting Use)

### 1.1 Chart of Accounts (CoA) & Accounting Core Configuration
- **What Is Missing:**
  - `accounts` table with hierarchical account codes, parent-child rollups, account classes (`Asset`, `Liability`, `Equity`, `Revenue`, `COGS`, `Expense`), normal balance (`DR`/`CR`), posting vs. header flags, currency restrictions, and active/frozen controls.
  - Control account definitions (AR Control, AP Control, Retention Payable, Advances to Subcontractors, Unbilled Revenue, Deferred Revenue, VAT Output/Input, WHT Payable, FX Gain/Loss, Retained Earnings).
  - Account determination / auto-posting configuration rules mapping every operational event (client invoice, credit note, payment receipt, subcontractor certificate, retention deduction, water-source charge, bank transfer, FX revaluation) to deterministic GL accounts.
- **Business & Audit Impact:** Without a CoA, transactions cannot be classified into statutory financial elements. Every balance exists only in disconnected operational tables with no unifying chart or control check.

### 1.2 Double-Entry General Ledger & Journal Engine
- **What Is Missing:**
  - `journal_entries` (header: journal number, posting date, accounting period, source module, source document ID, status `draft`/`pending_approval`/`posted`/`reversed`, reversal link, currency, FX rate) and `journal_lines` (account_id, debit_base, credit_base, debit_orig, credit_orig, cost_center_id, party_id).
  - Database-enforced balanced-entry invariant (`SUM(debit) = SUM(credit)` per posted journal).
  - Manual Journals, Recurring Journals, Auto-Reversing Accrual Journals, Adjusting Entries, Opening Balance Load, Journal Approval Workflow, Atomic Posting, and Contra-Entry Reversals.
  - General Ledger Explorer, Account Ledger (running balance), and Unadjusted/Adjusted/Post-Closing Trial Balance.
- **Business & Audit Impact:** **Zero mathematical proof of accounting completeness.** Double-entry self-balancing (`Assets = Liabilities + Equity`) does not exist; silent errors, missing sides of entries (e.g., recording a payment without crediting Cash/Bank or booking retention without a Retention Payable liability), and balance manipulation go completely undetected.

### 1.3 Statutory Financial Statements (IAS 1 & IAS 7)
- **What Is Missing:**
  - **Trial Balance** (opening, period movement, closing debit/credit columns).
  - **Balance Sheet / Statement of Financial Position** (current vs. non-current assets/liabilities, equity).
  - **Income Statement / Statement of Profit or Loss** (revenue, COGS including water + haulage, gross profit, OpEx, FX gains/losses, finance costs, tax, net income).
  - **Statement of Cash Flows** (operating, investing, financing activities — IAS 7).
  - **Statement of Changes in Equity** & **Notes to Financial Statements** (accounting policies, FX exposure, contract receivables, commitments).
  - Comparative prior-period columns and drill-down from financial statement lines to GL accounts and source documents.
- **Business & Audit Impact:** The organization **cannot close books, satisfy external auditors, report to donors (WHO/UNICEF/WFP), file tax returns, or secure bank credit** using this system alone.

### 1.4 Fiscal Year & Full Period-End / Year-End Closing Engine
- **What Is Missing:**
  - `fiscal_years` and `accounting_periods` tables (with open, soft-closed, hard-closed, and Period 13 adjustment states).
  - Pre-close validation checklist (blocking close if unverified deliveries, draft invoices, unconfirmed payments, pending dual-approval amendments, unposted journals, or unmatched sub-ledger variances exist).
  - Automated year-end closing routine: closing Revenue & Expense accounts to Income Summary → Retained Earnings, carrying forward Balance Sheet opening balances to the new fiscal year, and generating a Post-Closing Trial Balance.
  - Controlled Prior-Period Adjustment (IAS 8) workflow.
- **Business & Audit Impact:** Currently only a bypassable `YYYY-MM` string lock exists (`accounting_period_locks`). Year-to-date and multi-year financial continuity cannot be maintained (even UI screens hardcode year `2026`).

### 1.5 Multi-Currency FX Revaluation & Realized/Unrealized Gain/Loss (IAS 21)
- **What Is Missing:**
  - As-of-date historical FX rate lookup (`effective_at <= transaction_date`).
  - Automatic **Realized FX Gain/Loss** calculation and GL posting when a foreign-currency invoice (e.g., YER Aden/Sana'a or SAR) is settled at a different rate than the invoice booking rate.
  - Month-end **Unrealized FX Revaluation** batch revaluing all open monetary AR, AP, Cash, and Bank balances at closing spot rates, with auto-reversing entries on Day 1 of the next period.
  - Dual-currency reconciliation (original currency vs. USD functional currency) and currency rounding-difference account.
- **Business & Audit Impact:** Operating in Yemen's split dual-rate economy (Sana'a ~535 YER/USD vs. Aden ~2,050 YER/USD) without FX gain/loss or revaluation causes **massive P&L distortion and permanent phantom open balances** on settled invoices.

### 1.6 Cashbook, Bank/Wallet Ledgers & Bank Reconciliation
- **What Is Missing:**
  - Dedicated Cash, Bank, Exchange House, and Mobile Wallet (Al-Kuraimi, Jawali, Floosak, OneCash) ledger accounts with live running balances and overdraft/concurrency guards.
  - Inter-bank / bank-to-wallet / exchange-house transfer vouchers (including transfer fees and FX spreads).
  - Bank statement import (CSV / OFX / MT940), automated & manual statement-to-book matching, outstanding deposits/cheques tracking, and formal Bank Reconciliation Statements.
  - Cheque register & Post-Dated Cheques (PDC) clearing/bounce lifecycle; Petty Cash imprest management.
- **Business & Audit Impact:** Payments are logged as isolated metadata rows in `invoice_payments` with zero verification against actual bank/wallet balances or statements—leaving cash theft, unrecorded bank charges, and duplicate transfers undetectable.

### 1.7 Formal Credit Notes, Debit Notes & Payment Reversals
- **What Is Missing:**
  - Dedicated `credit_notes` and `debit_notes` entities for both AR and AP (referencing the original invoice, reason/CAPA link, negative balance impact, approval workflow, and GL reversal posting).
  - Payment void/reversal/refund/bounced-transfer workflow that creates an auditable contra-transaction and reopens the invoice balance.
- **Business & Audit Impact:** Today, confirmed payments cannot be reversed, partially paid invoices can be illegally voided leaving orphaned `paid_usd`, and client "credit adjustments" generate positive duplicate invoices.

### 1.8 Intra-Tenant Segregation of Duties (SoD) & Granular Finance Roles
- **What Is Missing:**
  - Granular internal roles within each tenant: `ap_clerk`, `ar_clerk`, `dispatcher`, `accountant`, `finance_controller`, `treasury_approver`, `external_auditor` (read-only).
  - Configurable multi-level approval matrices by transaction type and monetary threshold (without maker self-override).
  - Enforced SoD rules preventing any user from both creating and approving/posting/confirming the same vendor, bank account, rate, delivery, invoice, payment, or period lock.
- **Business & Audit Impact:** A single `vendor_admin` holds unrestricted end-to-end financial authority, creating a textbook internal-control material weakness and high internal fraud exposure.

---

## 2. Tier 2 — High-Impact Missing Operational Accounting & Compliance Modules

### 2.1 Tax Management Engine (VAT & Withholding Tax)
- **What Is Missing:** Tax codes, effective-dated rate tables, tax exemptions (critical for UN/humanitarian VAT-exempt contracts like WHO/UNICEF vs. taxable commercial contracts), automatic Input/Output VAT calculation, **Withholding Tax (WHT) deduction & remittance tracking on subcontractor payouts**, tax reconciliation, and statutory tax returns.
- **Impact:** High statutory penalty exposure in Yemen and inability to segregate exempt humanitarian billing from taxable services or track WHT owed to tax authorities.

### 2.2 Complete Accounts Payable (Water Sources, General Vendors, 3-Way Match, Retention & Advance Ledgers)
- **What Is Missing:**
  - **Water Source AP Billing:** `water_sources.cost_per_m3_usd` exists in master data (`tenant_schema.sql:418`) but has zero billing, payable, or bank-account settlement flow.
  - **General Vendor Bills / OpEx AP:** No ability to record chlorine purchases, lab testing fees, fuel, tanker maintenance, office rent, or administrative overhead bills.
  - **Retention Payable & Advance Recovery Sub-Ledgers:** Deductions on `subcontractor_invoices` (`retention_usd`, `advances_usd`) reduce net payout without creating a trackable Retention Payable liability (for later release) or decrementing an Advance-to-Subcontractor asset balance.
  - **Purchase Orders & True 3-Way Matching** (PO ↔ Verified Delivery/Receipt ↔ Vendor Bill).
  - **AP Payment Scheduling & Batch Runs.**
- **Impact:** True operating costs and liabilities are materially understated; subcontractor retentions and advances cannot be reconciled over contract lifecycles.

### 2.3 AR/AP Aging, Statements of Account, Credit Limits & Multi-Invoice Payment Allocation
- **What Is Missing:**
  - Standard Aging Reports (`Current`, `1-30`, `31-60`, `61-90`, `90+` days) for both AR and AP, plus automated `overdue` status calculation.
  - Printable/exportable Customer & Supplier Statements of Account.
  - `payment_allocations` join table enabling one lump-sum donor/client wire transfer or subcontractor batch payout to allocate across multiple invoices, handle unapplied cash/overpayments, and track partial settlements cleanly.
  - Customer credit limit controls, IFRS 9 Expected Credit Loss (ECL) bad-debt provision, and formal write-off approval workflows.
- **Impact:** Treasury cannot manage working capital, chase overdue donor receivables, or properly apply lump-sum UN/NGO transfers covering multiple monthly invoices.

### 2.4 Fixed Assets & Depreciation (IAS 16)
- **What Is Missing:** Owned asset register (distinct from subcontractor `fleet_tankers`), asset categories, capitalization, depreciation schedules (straight-line/declining-balance/units-of-production), monthly depreciation posting, transfers, disposals with gain/loss, revaluation, impairment (IAS 36), and maintenance capitalization.
- **Impact:** Executing companies that own water tankers, pumps, testing labs, or generators cannot capitalize or depreciate capital expenditures, misstating both Balance Sheet assets and P&L operating margins.

### 2.5 Cost Centers, Profit Centers & Full Project/Donor Fund Accounting
- **What Is Missing:** Configurable cost-center/profit-center hierarchies, grant/donor fund dimensions, overhead allocation rules, full project P&L (aggregating revenue, haulage, water source cost, lab testing, CAPA rework, and allocated admin overhead), and budget approval/revision baselines.
- **Impact:** Management and humanitarian donors cannot measure true net profitability by governorate, field office, contract, or grant.

### 2.6 Database-Enforced Immutability, Formal Migrations & Reliable Disaster Recovery
- **What Is Missing:**
  - PostgreSQL `BEFORE UPDATE OR DELETE` triggers protecting posted invoices, confirmed payments, future GL entries, `amendments`, and all audit logs, plus cryptographic hash chaining (tamper-evidence).
  - Formal Alembic migration pipeline (`alembic/` versions, `alembic_version` tracking, rollback scripts, removal of request-path DDL).
  - Working automated PostgreSQL backups (`postgresql-client` in Docker image, mounted backup volume, scheduled `pg_dump` + WAL archiving / PITR, restore testing).
  - Transactional Outbox pattern & real background worker for webhooks, email/WhatsApp notifications, and automated subscription expiry/period-lock enforcement.
- **Impact:** Financial records can be altered directly in DB without trace; schema drift occurs silently; backups currently crash and lose data on container restart.

---

## 3. Tier 3 — Medium / Conditional Missing Modules

| Missing Module | Applicability to `/var/www/wts` | Impact of Absence |
|---|---|---|
| **Multi-Company Consolidation & Intercompany** | Conditional — High if an executing group operates separate legal entities across North (Sana'a) & South (Aden) Yemen; Low for single-entity tenants. | No group CoA, intercompany eliminations, or consolidated reporting across sister entities. |
| **Payroll & Employee Benefits (IAS 19)** | Medium — Applicable for executing companies employing drivers, dispatchers, lab technicians, and finance staff. | Driver/staff wages, leave accruals, and Yemen statutory end-of-service indemnities cannot be accrued or allocated to contracts. |
| **Consumables Inventory (IAS 2)** | Low/Medium — Bulk water is pass-through service, but chlorine (HTH/NaOCl), testing reagents, seals, and spare parts are consumables. | No stock valuation or usage-cost posting to contracts. |
| **Lease Accounting (IFRS 16)** | Low/Medium — Applicable if the company holds multi-year tanker or depot leases. | Missing ROU asset & lease liability schedules. |
| **Server-Side Archival PDF Engine** | High for external billing — Currently relies on browser `window.print()`. | Non-deterministic client rendering, no immutable stored invoice PDF hash, no automated email attachment. |
| **UI Pagination, Advanced Filtering & Real Offline Sync** | High at operational scale — Tenant tables load unbounded rows; `OfflineQueueBanner` destroys drafts. | Browser performance degradation on high-volume annual ledgers and silent loss of field/offline entries. |
| **Real PostgreSQL, Component, E2E & Concurrency Test Suite** | Critical for quality assurance — Currently 0% real PG, 0% React component, 0% E2E, 0% concurrency tests. | Production-only bugs (missing commits, `TypeError` crashes, race conditions, PG numeric/FK errors) ship undetected. |
