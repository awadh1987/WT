# 03 — Comprehensive Accounting Requirements Matrix (Domains A–P + Technical, UI & Testing)

Every requirement specified in `Comprehensive Accounting System Audit.docx` (§4.A–§4.P, §5, §6, §7) is classified strictly using:
- **`IMPLEMENTED`** — Present, complete, and verified by evidence.
- **`PARTIALLY IMPLEMENTED`** — Present in part, missing key accounting controls or lifecycle stages.
- **`IMPLEMENTED BUT DEFECTIVE`** — Present in code/UI, but contains verified functional, mathematical, control, or security defects.
- **`MISSING`** — Confirmed absent across database, backend, API, and frontend layers.
- **`NOT VERIFIED`** — Insufficient static evidence (e.g., live production DB runtime state).
- **`NOT APPLICABLE`** — Not applicable to a pure water-trucking logistics/services ERP (explicit rationale given).

Severities: **`CRITICAL`**, **`HIGH`**, **`MEDIUM`**, **`LOW`**.

---

## Domain A — Financial Foundation & Accounting Configuration

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| A.01 | Financial Entity / Organization Setup | `PARTIALLY IMPLEMENTED` | `MEDIUM` | `tenant_branding` (`tenant_schema.sql:11-28`), `tenant_erp_settings` (`L673-691`), `tenants` (`master_schema.sql:42-71`). Stores org name, `tax_id`, `bank_details_json`, default currency; lacks legal entity type, fiscal year start month, accounting basis (accrual/cash), and chart-of-accounts link. |
| A.02 | Chart of Accounts (CoA) | `MISSING` | `CRITICAL` | Zero occurrences of `chart_of_accounts` or `accounts` table across `tenant_schema.sql`, `master_schema.sql`, `backend/*.py`, `src/`. |
| A.03 | Account Types & Normal Balances (Asset/Liability/Equity/Revenue/Expense, Dr/Cr) | `MISSING` | `CRITICAL` | No account classification or normal-balance metadata exists anywhere. |
| A.04 | Account Hierarchy Levels, Rollups & Posting Flags | `MISSING` | `CRITICAL` | No parent-child account tree, summary vs. posting-account enforcement. |
| A.05 | Control Accounts (AR Control, AP Control, Cash/Bank, Retention, Tax) | `MISSING` | `CRITICAL` | Operational sub-ledgers (`client_invoices`, `subcontractor_invoices`, `invoice_payments`) do not tie to GL control accounts. |
| A.06 | Automated Posting Configuration / Account Determination Rules | `MISSING` | `CRITICAL` | No posting rules engine mapping invoices, payments, retentions, penalties, or FX variances to GL accounts. |
| A.07 | Default Transaction Accounts | `MISSING` | `HIGH` | Only display `payment_wallets_json` (`tenant_erp_settings:685`) and `bank_accounts` (`tenant_schema.sql:561`); no GL default accounts. |
| A.08 | Currency, Precision & Rounding Configuration | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | Supported currencies (`USD/YER/SAR/EUR/GBP/AED`) & Yemen FX regimes (`data_control_service.py:28-30`). Defective: SQL `NUMERIC` downgraded to binary `float` in `_round_money` (`erp_service.py:107`, `data_control_service.py:173`), mixed `ROUND_HALF_UP` vs Python banker's `round()`, FX rates limited to 4dp (`NUMERIC(14,4)`), no per-currency decimal config (e.g., 0dp YER vs 2dp USD). |
| A.09 | Fiscal Years & Accounting Periods Configuration | `PARTIALLY IMPLEMENTED` | `HIGH` | Only `accounting_period_locks` (`YYYY-MM`, `tenant_schema.sql:755`) and `active_workbook_year` (`data_control_service.py:296`). No `fiscal_years` or `accounting_periods` calendar, start/end dates, or adjustment period (Period 13). |
| A.10 | Accounting / Analytical Dimensions | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Hardcoded operational foreign keys (`client_id`, `contract_id`, `facility_id`, `hub_fo`, `governorate`). No configurable accounting dimensions (cost center, department, project/grant, fund). |
| A.11 | Accounting Policies Configuration (Revenue/Depreciation/Inventory/FX Method) | `MISSING` | `HIGH` | No policy metadata or configurable accounting treatment rules. |
| A.12 | Document Numbering / Sequential Reference Management | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `tenant_branding.invoice_prefix_client`/`invoice_prefix_sub` (`tenant_schema.sql:20-21`) and `UNIQUE(invoice_no)`. Defective: frontend invents non-atomic sequence numbers (`existingInvoices.length + 1`, `src/utils/erpLogic.ts:925`), `waybill_trip_logs.waybill_dn_no` & `subcontractor_invoices.cert_no` lack `UNIQUE`, and `confirm_invoice_payment` never generates `receipt_ref` (`erp_service.py:2666-2688`). |

---

## Domain B — General Ledger (GL)

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| B.01 | Journal Entries (Header + Lines, Balanced Dr = Cr) | `MISSING` | `CRITICAL` | Zero tables, services, APIs, or UI screens for journal entries. |
| B.02 | Manual Journals | `MISSING` | `CRITICAL` | Absent across backend & frontend. |
| B.03 | Recurring Journals | `MISSING` | `MEDIUM` | Absent; no recurring template or scheduler. |
| B.04 | Reversing Journals | `MISSING` | `HIGH` | Absent; no auto-reversing accrual/adjustment mechanism. |
| B.05 | Accrual Entries | `MISSING` | `HIGH` | Unbilled delivered water or accrued subcontractor haulage/wellhead costs cannot be booked as period-end accruals. |
| B.06 | Adjustment Entries | `MISSING` | `HIGH` | `is_credit_adjustment` (`erp_service.py:1829`) only creates a positive duplicate client invoice, not a GL adjusting entry. |
| B.07 | Opening Balances | `MISSING` | `CRITICAL` | No opening balance entry, migration balance load, or year-end carry-forward. |
| B.08 | Journal Approval Workflow | `MISSING` | `HIGH` | Absent (no journals exist). |
| B.09 | Journal Posting (Atomic Draft → Posted) | `MISSING` | `CRITICAL` | Absent (no posting engine). |
| B.10 | Journal Reversal (Immutable Contra-Entry) | `MISSING` | `CRITICAL` | Absent; posted payments cannot even be reversed in sub-ledger. |
| B.11 | General Ledger (Master Posting Book) | `MISSING` | `CRITICAL` | Absent. |
| B.12 | Trial Balance | `MISSING` | `CRITICAL` | Absent across backend, API, and frontend. |
| B.13 | Account Ledger (Running Balance per Account) | `MISSING` | `CRITICAL` | Absent. |
| B.14 | Account Reconciliation (GL Clearing / Open-Item Matching) | `MISSING` | `HIGH` | Existing reconciliation (`data_control_service.py:2523`, `workbooks_service.py:2775`) compares *liters/m³* only, not financial account balances. |
| B.15 | Suspense / Clearing Accounts | `MISSING` | `MEDIUM` | Absent; unapplied cash or disputed amounts have no suspense account. |
| B.16 | Intercompany Journals | `MISSING` | `MEDIUM` | Absent; no multi-company legal entity model inside a tenant. |
| B.17 | Journal Audit Trail | `MISSING` | `CRITICAL` | Absent (no journals exist; core ERP financial mutations in `erp_service.py` also lack audit logging). |

---

## Domain C — Accounts Receivable (AR)

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| C.01 | Customer Master & Balances | `PARTIALLY IMPLEMENTED` | `HIGH` | `clients` table (`tenant_schema.sql:60-74`), `list_clients`/`create_client` (`erp_service.py:642-686`). Missing AR sub-ledger running balance, credit terms, contact/billing address, tax profile, and GL control link. |
| C.02 | Sales / Client Invoices | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `client_invoices` & `client_invoice_lines` (`tenant_schema.sql:232-277`), `generate_client_invoice` (`erp_service.py:1796-2065`), `InvoicingModule.tsx`. Defects: bills soft-deleted deliveries (`L1855-1881`), ignores `client_unit_rate_usd` (`L1930`), no delivery-to-invoice FK (overlap check blocks late deliveries), no PoD/contract expiry check, no GL posting, `App.tsx:2477-2500` fire-and-forget. |
| C.03 | Debit & Credit Notes | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `is_credit_adjustment` (`erp_service.py:1829-1834`, `erpLogic.ts:925-938`) cannot produce negative amounts (`max(0.0, ...)` at `L150`) and does not reduce original invoice receivable; zero formal `credit_notes` or `debit_notes` tables/APIs. |
| C.04 | Receipts & Collections | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `invoice_payments` (`tenant_schema.sql:348-380`), `record_invoice_payment`/`confirm_invoice_payment` (`erp_service.py:2518-2688`). Defects: allows payment on `draft` invoices (`L2579`), race-condition overpayment & unchecked cap on confirm (`L2666`), no `invoice_id` FK, no payment reversal/refund, `client_portal` role desync allows paying sub invoices (`L2531`), zero audit log. |
| C.05 | Customer Advances / Prepayments | `MISSING` | `HIGH` | No unapplied cash or customer advance liability tracking (`invoice_payments` requires an existing `invoice_id`). |
| C.06 | Customer Settlements & Adjustments | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `settlement_ledger` (`wts_five_portal_service.py:2126-2447`) is disconnected from `client_invoices` and `invoice_payments`; `client_portal` can supply arbitrary `client_amount_usd` on green-light (`L2355`). |
| C.07 | AR Aging Analysis (0–30 / 31–60 / 61–90 / 90+) | `MISSING` | `HIGH` | `due_date` exists on `client_invoices` (`L251`), but zero aging buckets, overdue auto-detection, or aging reports exist anywhere. |
| C.08 | Customer Credit Limits | `MISSING` | `MEDIUM` | Only `contracts.annual_budget_cap_usd` exists (and `enforce_budget_cap` defaults to `False` at `erp_service.py:1984`); no customer credit limit enforcement. |
| C.09 | Customer Statements | `MISSING` | `HIGH` | No statement-of-account report showing opening balance, invoices, credit notes, receipts, and closing balance per client. |
| C.10 | Payment Allocation (Multi-Invoice / Partial / Unapplied) | `MISSING` | `HIGH` | `invoice_payments` is strictly 1:1 with a single `invoice_id`; cannot split one donor wire transfer across multiple invoices. |
| C.11 | Bad Debt Provision (ECL / IFRS 9) | `MISSING` | `MEDIUM` | Zero provision tracking or impairment allowance. |
| C.12 | Write-Off Management | `MISSING` | `MEDIUM` | Only `void` exists (and `partially_paid -> overdue -> void` illegally voids paid invoices at `erp_service.py:2107-2108`); no bad-debt write-off approval or GL posting. |
| C.13 | Revenue Recognition (IFRS 15) | `PARTIALLY IMPLEMENTED` | `HIGH` | Delivery verification (`Verified`) & beneficiary PoD gates (`dispatch_trips.beneficiary_status = 'confirmed'`) approximate performance-obligation delivery, but invoicing does not enforce beneficiary PoD (`erp_service.py:1855`), `vendor_admin` can unilaterally waive rejected deliveries (`wts_five_portal_service.py:2342`), and no accrued/unbilled revenue or deferred revenue GL recognition exists. |

---

## Domain D — Accounts Payable (AP)

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| D.01 | Supplier / Vendor Master Management | `PARTIALLY IMPLEMENTED` | `HIGH` | `subcontractors` (`tenant_schema.sql:94-108`) & `water_sources` (`L405-426`). Missing general expense/fuel/lab/maintenance vendor registry, payment terms, WHT status, and AP control account. |
| D.02 | Purchase Invoices / Subcontractor Payment Certificates | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `subcontractor_invoices` (`tenant_schema.sql:284-322`), `submit_subcontractor_invoice` (`erp_service.py:2131-2416`). **CRITICAL DEFECTS:** (1) zero duplicate overlap guard; (2) bills unverified `Pending` deliveries (`L2159`); (3) caller-controlled `require_pod_signed` bypass (`L2154`); (4) cross-subcontractor delivery theft (missing `d.subcontractor_id = :sub_id` at `L2190`); (5) bills soft-deleted rows; (6) admin-created certificates in UI never POST (`App.tsx:2568`); (7) zero water-source or general vendor bills. |
| D.03 | AP Debit & Credit Notes | `MISSING` | `HIGH` | Deductions (`retention_usd`, `penalties_usd`, `advances_usd`) are inline scalar fields only (clamped to `>= 0` at `erp_service.py:233`, losing excess deductions and never tracking Retention Payable); no AP credit/debit note documents. |
| D.04 | Payment Vouchers / Disbursements | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `record_invoice_payment(invoice_type='subcontractor')` (`erp_service.py:2518`). Allows paying unapproved `submitted` certificates (`L2579`), has overpayment race & unchecked confirmation cap, no payment voucher sequence or approval workflow, no reversal. |
| D.05 | Supplier Advances / Prepayments | `PARTIALLY IMPLEMENTED` | `HIGH` | `subcontractor_invoices.advances_usd` (`tenant_schema.sql:305`) manually deducts a number on a certificate, but there is no Advance Paid asset ledger tracking advance issuance vs. recovery balance. |
| D.06 | Payment Scheduling / Batch Payment Runs | `MISSING` | `MEDIUM` | No AP payment queue, due-date batching, or bank payment file generation. |
| D.07 | 3-Way Matching (PO / Receipt / Invoice) | `MISSING` | `HIGH` | No Purchase Orders exist. Operational waybill/PoD verification is bypassed on AP certificate submission (`require_pod_signed=False`, `Pending` status accepted). |
| D.08 | Vendor Reconciliation | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `get_waybill_invoice_reconciliation` (`data_control_service.py:2523-2667`) ignores `period_start`/`period_end` on `subcontractor_invoices` (`L2615-2623`) and never evaluates `billed_subcontractor_m3` in mismatch flags (`L2644-2647`). |
| D.09 | AP Aging Analysis | `MISSING` | `HIGH` | Zero AP aging buckets or overdue payable reporting. |
| D.10 | Supplier Statements | `MISSING` | `HIGH` | No vendor statement of account (only raw invoice/payout lists). |
| D.11 | Withholding Tax (WHT) | `MISSING` | `HIGH` | Zero WHT columns, calculations, certificates, or payable liabilities on `subcontractor_invoices` (`tenant_schema.sql:284-322`). |
| D.12 | Duplicate Invoice Detection | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `UNIQUE(invoice_no)` only catches identical strings; `submit_subcontractor_invoice` has **ZERO** period/delivery overlap detection (`erp_service.py:2131-2416`), enabling unlimited duplicate AP billing of identical deliveries. |

---

## Domain E — Cash & Bank Management

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| E.01 | Cash Accounts (Ledger & Running Balance) | `MISSING` | `HIGH` | `CASH_OFFICE` / `cash` is only a string enum on `invoice_payments` (`data_control_service.py:107`). No cash account master or cash balance ledger. |
| E.02 | Cash Receipts | `PARTIALLY IMPLEMENTED` | `HIGH` | Recorded in `invoice_payments` without cashbook balance update, cash voucher numbering, or GL debit to Cash. |
| E.03 | Cash Payments | `PARTIALLY IMPLEMENTED` | `HIGH` | Recorded in `invoice_payments` without balance/overdraft check or GL credit to Cash. |
| E.04 | Bank Accounts (Master & Running Ledger) | `PARTIALLY IMPLEMENTED` | `HIGH` | `bank_accounts` (`tenant_schema.sql:561-574`) stores metadata (`bank_name`, `account_number`, `iban_or_swift`, `currency`) with no `owner_id` FK, no hydration in `App.tsx`, no GL link, and no balance tracking. |
| E.05 | Bank / Inter-Wallet Transfers | `MISSING` | `HIGH` | Zero ability to record transfers between bank accounts, exchange houses, or Yemeni wallets (Al-Kuraimi / Jawali / Floosak / OneCash). |
| E.06 | Cheque Management | `MISSING` | `MEDIUM` | `cheque` exists only as a legacy payment method string (`tenant_schema.sql:363`); zero cheque number register, issue/deposit/clear/bounce workflow. |
| E.07 | Post-Dated Cheques (PDC) | `MISSING` | `MEDIUM` | Absent across schema, backend, and frontend. |
| E.08 | Bank Reconciliation | `MISSING` | `CRITICAL` | Zero bank reconciliation tables, workflows, or reports. |
| E.09 | Cash Flow Tracking / Statement | `MISSING` | `HIGH` | Zero operating/investing/financing cash flow tracking or IAS 7 Cash Flow Statement. |
| E.10 | Cash Forecasting | `MISSING` | `MEDIUM` | Absent. |
| E.11 | Petty Cash Management | `MISSING` | `MEDIUM` | Absent (no imprest fund, custodian, replenishment, or expense vouchers). |
| E.12 | Cash Position Reporting | `MISSING` | `HIGH` | No consolidated cash/bank/wallet liquidity dashboard by currency/regime. |
| E.13 | Bank Statement Import (CSV/OFX/MT940) | `MISSING` | `HIGH` | Absent. |
| E.14 | Automatic Bank Matching | `MISSING` | `MEDIUM` | Absent. |

---

## Domain F — Multi-Currency Management

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| F.01 | Multi-Currency Support | `PARTIALLY IMPLEMENTED` | `HIGH` | Supports `USD, YER, SAR, EUR, GBP, AED` (`data_control_service.py:28`) and Yemen `SANAA`/`ADEN`/`STANDARD` regimes (`L30`). Invoices remain USD-centric in UI (`InvoicingModule.tsx`). |
| F.02 | Base, Functional & Presentation Currency | `PARTIALLY IMPLEMENTED` | `HIGH` | Hardcoded base/reporting currency `'USD'` (`data_control_service.py:470, 808`); `tenant_erp_settings.default_currency` exists (`L676`), but no separation of functional vs. presentation currency per IAS 21. |
| F.03 | Historical Exchange Rates (As-Of-Date Lookup) | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `master_schema.sql:fx_rates` stores `effective_at`, **but** `resolve_fx_snapshot` (`data_control_service.py:862-912`) accepts NO `transaction_date` (always uses current active rate), and `upsert_platform_fx_rate` (`L505-525`) deactivates all prior rows even on backdated inserts. |
| F.04 | Transaction-Specific Exchange Rates & Snapshots | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | Invoices, payments, operational items, and amendments snapshot `fx_rate_to_usd` & `amount_usd_equivalent`. Defective: `settlement_ledger` callers never pass FX params (`wts_five_portal_service.py:2295, 2351, 2397`) and never recalculate `amount_usd_equivalent` on update (`L2158`); silent fallback to hardcoded rates or `1.0` on DB error (`data_control_service.py:833, 889`) and unknown currency (`fxAndWallets.ts:114`); tenant override can corrupt `USD` (`data_control_service.py:650-663`). |
| F.05 | Period-End Foreign Currency Revaluation | `MISSING` | `CRITICAL` | Zero revaluation engine for open YER/SAR/EUR AR/AP/cash balances at month-end closing rates (critical under Yemen Aden/Sana'a FX volatility). |
| F.06 | Realized Exchange Gain/Loss | `MISSING` | `CRITICAL` | Paying a foreign-currency invoice after FX movement directly credits spot-converted `paid_usd` against original `total_usd` (`erp_service.py:2492-2515`), creating permanent phantom open balances or false overpayments with zero FX gain/loss posting. |
| F.07 | Unrealized Exchange Gain/Loss | `MISSING` | `HIGH` | Absent (no period-end revaluation or auto-reversing unrealized FX journal). |
| F.08 | Currency Translation (IAS 21 Reporting Currency) | `MISSING` | `MEDIUM` | Absent (no Balance Sheet closing-rate vs. Income Statement average-rate translation or CTA reserve). |
| F.09 | Currency Rounding & Precision | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `fx_rate_to_usd` is `NUMERIC(14,4)` (insufficient for YER inversion `1/2050 = 0.0004878`); USD rounding introduces up to `10.25 YER` drift per payment with no rounding-difference account; UI YER/USD toggles lose precision (`PaymentModal.tsx:222`). |
| F.10 | Foreign Currency Reconciliation | `MISSING` | `HIGH` | No dual-currency (original currency + USD base) sub-ledger reconciliation report. |

---

## Domain G — Fixed Assets Management

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| G.01–G.14 | Asset Register, Categories, Acquisition, Capitalization, Depreciation Methods & Posting, Transfer, Disposal, Revaluation, Impairment, Maintenance, Components, History, Reporting | `MISSING` | `HIGH` *(Register/Deprec/Disposal)* / `MEDIUM` *(Reval/Components)* | `fleet_tankers` (`tenant_schema.sql:452-468`) only tracks subcontractor tanker plate/capacity/sterilization/F-01 compliance. Zero owned-asset accounting tables, services, APIs, or UI screens exist across the entire repo. |

---

## Domain H — Cost & Management Accounting

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| H.01 | Cost Centers | `MISSING` | `HIGH` | Only operational tags (`hub_fo`, `governorate`, `facility_id`, `contract_id`); no cost center master, hierarchy, or posting validation. |
| H.02 | Profit Centers | `MISSING` | `MEDIUM` | Absent. |
| H.03 | Cost Elements | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Hardcoded water-trucking rate elements (`water_cost_m3`, `asphalt_km_rate`, `non_asphalt_km_rate`, `pumpy_km_rate` in `lta_rates` / `subcontractor_rates`). No GL cost elements for fuel, maintenance, labor, admin overhead, or lab testing. |
| H.04 | Cost Allocation & Distribution Rules | `MISSING` | `MEDIUM` | No allocation keys or overhead distribution engine. |
| H.05 | Direct & Indirect Costs | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | Direct haulage cost (`subcontractor_rates`) modeled, **but** direct wellhead water cost (`water_sources.cost_per_m3_usd`) is completely excluded from margins and payables (`wts_five_portal_service.py:783, 2149`), and indirect/overhead costs cannot be recorded. |
| H.06 | Overhead Allocation | `MISSING` | `MEDIUM` | Absent. |
| H.07 | Product Costing | `NOT APPLICABLE` | `LOW` | Water-trucking logistics is a service/delivery operation, not discrete goods manufacturing (water bulk unit costing is covered under Service Costing H.08). |
| H.08 | Service Costing (Haulage & Water Delivery) | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `calculate_unit_rate_m3` (`erp_service.py:125`), `compute_v9_budget_line` & `compute_v1_rate_line` (`workbooks_service.py:423-525`). Defective: float arithmetic, `pumpy_rate_usd_km` dropped in Excel v1 formula (`excel_service.py:4591-4598`), Cartesian join inflation in `get_gross_margin_analytics` (`erp_service.py:1376-1384`), water source cost omitted. |
| H.09 | Project / Contract Costing | `PARTIALLY IMPLEMENTED` | `HIGH` | Scoped by `contract_id` / `client_id` for water delivery revenue vs. subcontractor haulage cost; lacks full project P&L (missing wellhead water, lab tests, admin, CAPA rework costs). |
| H.10 | Manufacturing Costing | `NOT APPLICABLE` | `LOW` | System is a water-trucking logistics & humanitarian WASH delivery ERP, not a manufacturing plant (no BOM/work orders/WIP required). |
| H.11 | Standard Costing vs. Actual Costing | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Contract LTA rates & budget lines act as planned/standard rates, while actual deliveries use the same rates unless amended; no true actual-cost voucher capture vs. standard rate variance posting. |
| H.12 | Variance Analysis | `PARTIALLY IMPLEMENTED` | `MEDIUM` | `calculate_monthly_variance` (`erp_service.py:153`) computes volume/cost variance against monthly facility target; no price vs. volume vs. mix financial variance breakdown. |
| H.13 | Profitability Analysis | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `get_gross_margin_analytics` (`erp_service.py:1340-1560`) & `ExecutiveDashboard.tsx`. Defective: recomputed dynamically from current mutable rates (not posted invoices), inflated by Cartesian join when multiple `subcontractor_rates` exist per facility, includes soft-deleted deliveries, omits water source & overhead costs. |
| H.14 | Analytical Dimensions | `MISSING` | `MEDIUM` | No flexible multi-dimensional tagging across transactions. |

---

## Domain I — Budgeting & Financial Planning

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| I.01 | Annual Budgets | `PARTIALLY IMPLEMENTED` | `MEDIUM` | `contracts.annual_budget_cap_usd` (`tenant_schema.sql:82`) & `budget_lines` (`L778-808`) for client contracts only; no company-wide GL annual operating budget. |
| I.02–I.04 | Department / Branch / Cost Center Budgets | `MISSING` | `MEDIUM` | Absent (only contract/facility level exists). |
| I.05 | Project / Contract Budgets | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | WHO v9_2 `budget_lines` (`workbooks_service.py:710-1026`) & `contracts.annual_budget_cap_usd`. Defective: soft-deleted `budget_lines` still summed (`L669`), float double-rounding (`L452-453`), unlinked from actual invoices. |
| I.06–I.07 | Revenue & Expense Budgets | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Client revenue budget (`budget_lines`) & contracted subcontractor payable (`subcontractor_rate_lines.contracted_payable_usd`) exist; no general OpEx/overhead expense budgets. |
| I.08 | Budget Approval Workflow | `MISSING` | `HIGH` | `create_v9_budget_line` / `update_v9_budget_line` (`workbooks_service.py:710, 897`) apply immediately with zero draft/approval/lock states or `amendments` audit log. |
| I.09 | Budget Revision & Versioning | `MISSING` | `MEDIUM` | No versioned budget baselines (Original vs. Revised Budget). |
| I.10 | Budget Control (Hard/Soft Enforcement) | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `evaluate_budget_cap` (`erp_service.py:174-203`) defines 85% warning / 100% cap, **but** `generate_client_invoice` (`L1984`) defaults `enforce_budget_cap=False` and `create_delivery`/`create_waybill_trip_log` perform zero cap checks. |
| I.11–I.13 | Actual vs. Budget, Variance Analysis & Alerts | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Displayed in `ExecutiveDashboard.tsx` & `PeriodicReports.tsx` using client-side math with soft-delete/rounding drift; no automated budget threshold alert notifications/webhooks. |
| I.14–I.15 | Financial Forecasting & Rolling Forecasts | `MISSING` | `LOW` | Absent. |

---

## Domain J — Tax Management

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| J.01 | Tax Configuration (Codes, Jurisdictions, Accounts) | `MISSING` | `HIGH` | Zero tax tables or configuration. |
| J.02 | VAT (Input & Output) | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `client_invoices` has manual scalar `vat_or_fee_usd` & `tax_usd` (`tenant_schema.sql:247-248`), hardcoded to `0` in UI (`InvoicingModule.tsx`), omitted in `App.tsx:1076-1097` hydration and `InvoicePreviewModal.tsx:36`. Zero input VAT on purchases/subcontractors. |
| J.03 | Withholding Tax (WHT) | `MISSING` | `HIGH` | Zero WHT support on `subcontractor_invoices` or `invoice_payments` (major Yemen statutory compliance gap). |
| J.04–J.12 | Sales Tax, Purchase Tax, Exemptions, Effective-Date Rates, Auto Calculation, Tax Reconciliation, Tax Returns, Tax Reports, Tax Audit Trail | `MISSING` | `HIGH` | Completely absent across database, backend, and frontend. |

---

## Domain K — Financial Closing & Fiscal Year Management

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| K.01 | Fiscal Year Setup | `MISSING` | `CRITICAL` | No `fiscal_years` table; `DeliveryMatrix365.tsx:87` & `InvoicingModule.tsx:92-93` hardcode year `2026`. |
| K.02 | Accounting Period Management | `PARTIALLY IMPLEMENTED` | `HIGH` | `accounting_period_locks` (`tenant_schema.sql:755-766`) tracks `YYYY-MM` rows created on demand when closed. No pre-generated period calendar or soft-close state. |
| K.03–K.04 | Period Opening, Closing & Locking | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `assert_period_open` (`data_control_service.py:1223-1245`) **fails open** on SQL exception (`L1238-1239`); bypassed by payments, invoice issue/void, AP review, 5-portal settlements, waybill sign, multi-month intermediate months, and Excel imports; `POST /api/workbooks/period-locks/{p}/reopen` (`main.py:5701`) allows `vendor_admin` to reopen closed periods while logging `reopened_by_super_admin`; `auto_lock_accounting_months` (`tenant_erp_settings:682`) is dead config. |
| K.05 | Month-End Closing Checklist & Validation | `MISSING` | `HIGH` | `close_accounting_period` (`data_control_service.py:1273`) closes any month with zero checks for unverified deliveries, draft invoices, pending payments, pending dual-approval amendments, or unresolved variances. |
| K.06–K.15 | Year-End Closing, Accruals/Adjustments, Depreciation Close, Inventory Recon, Revenue/Expense Close, P&L Close, Retained Earnings, Opening Balance Carry-Forward, Prior Period Adjustments, Post-Closing Trial Balance | `MISSING` | `CRITICAL` *(Year-End/RE/Carry-Fwd/TB)* / `HIGH` *(Accruals/Prior Period)* / `NOT APPLICABLE` *(Inventory Recon if no inventory)* | Completely absent across the entire system. |

---

## Domain L — Financial Statements & Reporting

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| L.01–L.02 | General Ledger Reports & Journal Reports | `MISSING` | `CRITICAL` | No GL/Journal data exists. |
| L.03–L.08 | Trial Balance, Balance Sheet, Income Statement, Cash Flow Statement, Statement of Changes in Equity, Notes to Financial Statements | `MISSING` | `CRITICAL` | Zero statutory financial statements anywhere in backend or frontend. |
| L.09–L.10 | AR & AP Reports | `PARTIALLY IMPLEMENTED` | `HIGH` | Basic invoice/payment lists (`list_client_invoices`, `list_subcontractor_invoices`, `list_invoice_payments`) and Excel sheet tabs; no reconciliation to GL, no statements of account, no filtering/pagination in UI. |
| L.11 | Aging Reports (AR & AP) | `MISSING` | `HIGH` | Absent. |
| L.12–L.14 | Bank Reconciliation, Fixed Assets & Depreciation Reports | `MISSING` | `HIGH` | Absent. |
| L.15 | Cost Accounting / Margin Reports | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `get_gross_margin_analytics` (`erp_service.py:1340`) & `PeriodicReports.tsx`. Defective: Cartesian join inflation, soft-deleted deliveries included, water source COGS excluded, FE/BE rounding divergence. |
| L.16 | Budget vs. Actual Reports | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `PeriodicReports.tsx`, `ExecutiveDashboard.tsx`, `excel_service.py` exact exports. Defective: 19-facility export cap (`excel_service.py:4247`), blended annual rate distortion in monthly Periodic Reports (`L4412, 4677`), soft-deleted `budget_lines` included (`workbooks_service.py:669`). |
| L.17 | Tax Reports | `MISSING` | `HIGH` | Absent. |
| L.18 | Financial Ratios (Liquidity, Solvency, ROE/ROA, DSO/DPO) | `MISSING` | `MEDIUM` | Only operational KPIs (budget utilization %, gross margin %, PoD/FRC compliance %). |
| L.19 | Profitability Reports | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | Operational gross margin only (excludes water source fees, indirect/OpEx, FX gain/loss); distorted by bugs in `get_gross_margin_analytics`. |
| L.20–L.21 | Consolidated & Comparative Financial Statements | `MISSING` | `MEDIUM` | No multi-year comparative financial statements or consolidated statements (`PeriodicReports` is single-year operational volume/revenue). |
| L.22 | Drill-Down to Source Documents | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Chart drill-down to `daily_deliveries` & `RowHistoryModal` works in `ExecutiveDashboard`/`PeriodicReports`; **missing** drill-down from `client_invoices`/`subcontractor_invoices` lines to source deliveries/waybills and from `settlement_ledger` to invoices/payments. |
| L.23 | Export to Excel & PDF | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | Excel `.xlsx` exports exist (`excel_service.py`) with **formula injection** in exact exports (`L4326, 4582, 4701`), 19-facility cap, and hardcoded `0.0` margin columns (`L2468, 2500`); CSV exports silently truncate at 200/500 rows (`platform_control_service.py:2314`, `data_control_service.py:2341`); **no server-side PDF generation** (`InvoicePreviewModal.tsx:75` uses `window.print()` only). |

---

## Domain M — Financial Consolidation & Multi-Company

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| M.01–M.09 | Multi-Company Accounting, Intercompany Transactions & Reconciliation, Consolidation, Elimination Entries, Currency Translation, Consolidated Statements, Group CoA, Company-to-Group Mapping | `MISSING` | `MEDIUM` *(or `HIGH` for multi-entity North/South Yemen groups)* | `tenant_<slug>` isolates independent SaaS customers; there is zero multi-company entity hierarchy or group consolidation inside a tenant. |

---

## Domain N — Internal Control & Financial Governance

| Req ID | Requirement | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| N.01 | Segregation of Duties (SoD) | `MISSING` | `CRITICAL` | Single monolithic `vendor_admin` creates vendors/bank accounts/rates/FX overrides, enters & verifies deliveries, generates/issues/voids invoices, waives beneficiary rejections, records & confirms payments, and closes/reopens periods. |
| N.02 | Role-Based Access Control (RBAC) | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | 5 portal roles + 3 platform roles exist, **but** critically broken by: (1) horizontal escalation on all `/api/client/*` endpoints (`main.py:1087-1225, 1418`); (2) receipt IDOR (`main.py:5129-5152`); (3) canonical role desync in `erp_service.py:31-32, 1608, 2531` & `excel_service.py:1180`; (4) Document Vault NULL-owner bypass (`document_vault_service.py:447-465`); (5) Chat cross-party leak (`comms_chat_webhooks_service.py:341-352`); (6) zero finance sub-roles (clerk/controller/treasurer/auditor). |
| N.03–N.04 | Approval Workflows & Multi-Level Approval | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Dual-approval exists ONLY on `operational_items` amendments (`data_control_service.py:1861`), and is **self-bypassable by the maker** supplying any 1-char `supervisor_override_reason` (`L1864-1872, 2010-2015`) or setting `dual_approval_threshold_usd = 0` (`L641`). Zero multi-level approval on invoices, payouts, rate changes, FX overrides, or budgets. |
| N.05 | Posting Permissions | `MISSING` | `HIGH` | No GL posting; invoice issue/void and payment confirmation share the same `ADMIN_ROLES` guard with no separate posting authority. |
| N.06 | Period Lock Permissions | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Intended Super-Admin-only reopen (`main.py:4819`) is bypassed by `POST /api/workbooks/period-locks/{p}/reopen` (`main.py:5701`) allowing `vendor_admin` reopen and falsifying audit action `reopened_by_super_admin`, plus `authorized_period_override` in `workbooks_service.py:2147-2177`. |
| N.07 | Audit Trail | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `platform_audit_logs` has strong coverage on `/api/platform/*`, **but `erp_service.py` has ZERO audit logging** (invoices, payments, rates, deliveries, facilities), 5-portal settlements log denials only, `erp-settings`/branding/login events are unlogged, audit inserts swallow exceptions (`data_control_service.py:1421`), and audit tables have no DB immutability triggers or cryptographic hash chain. |
| N.08 | Change History (Before/After Diff) | `PARTIALLY IMPLEMENTED` | `HIGH` | `amendments` tracks before/after/diff JSON for `operational_items` and `/api/workbooks/entities/{type}/{id}/amend`, **but** bypassed by direct `PUT`/`PATCH`, Excel imports, and core `erp_service.py` writes. |
| N.09 | Financial Document Traceability | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | Document Vault (`document_attachments`) has SHA-256 & ZIP bundles, **but** is disconnected from `erp_service` PoD checks & payment receipts, lacks SHA-256 verification on read, and 3 write routes crash with `TypeError` (`main.py:5758, 5883, 5911`). No link from invoice lines to delivery/waybill IDs. |
| N.10 | Duplicate Transaction Prevention | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Client invoice date-overlap check exists; `transfer_ref` check is bypassable via `confirm_duplicate_ref=True` and leaks cross-tenant in `platform_payments`; AP `submit_subcontractor_invoice` has **zero** duplicate guard; Excel Step 4 inserts duplicate waybills; idempotency has multi-worker race & optional header. |
| N.11 | Unauthorized Posting Prevention | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `client_portal` can inject arbitrary `client_amount_usd` (`wts_five_portal_service.py:2355`) and submit payments against subcontractor invoices (`erp_service.py:2531`); `subcontractor_portal` bypasses facility assignment in deliveries & Excel (`erp_service.py:1608`, `excel_service.py:1180`). |
| N.12 | Financial Limits | `PARTIALLY IMPLEMENTED` | `HIGH` | Only `dual_approval_threshold_usd` (self-bypassable) and opt-in `annual_budget_cap_usd`. No per-user approval/payment/discount/write-off limits. |
| N.13–N.14 | Exception Monitoring & Fraud Indicators | `PARTIALLY IMPLEMENTED` | `MEDIUM` | Operational CAPA alerts, negative-margin detector (`detect_negative_margin`), and volume mismatch flags exist; zero financial anomaly detection (unusual FX overrides, split-below-threshold amendments, rapid void/reissue, duplicate bank accounts, off-hours settlements, failed auth spikes). |
| N.15 | Reversal Controls | `MISSING` | `CRITICAL` | No formal reversal/contra-entry workflow for confirmed payments, posted invoices, or settlements; `review_subcontractor_invoice` can silently overwrite `paid` invoices to `rejected` (`erp_service.py:2450-2475`). |

---

## Domain O — Accounting Standards & Compliance (Summary — Full Detail in Report `09`)

| Standard | Status | Severity | Summary Basis |
|---|---|---|---|
| **IAS 1** (Presentation of Financial Statements) | `MISSING` | `CRITICAL` | Zero Balance Sheet, Income Statement, Changes in Equity, Notes, or current/non-current classification. |
| **IAS 2** (Inventories) | `NOT APPLICABLE` *(partial gap for chlorine/consumables)* | `LOW` | Service water-trucking model; chlorine/fuel consumables not tracked as inventory. |
| **IAS 7** (Statement of Cash Flows) | `MISSING` | `HIGH` | Zero Cash Flow Statement (direct or indirect) or cash/equivalents reconciliation. |
| **IAS 8** (Accounting Policies, Estimates & Errors) | `MISSING` | `HIGH` | No policy register, prospective estimate tracking, or prior-period retrospective restatement/disclosure. |
| **IAS 10** (Events After Reporting Period) | `MISSING` | `MEDIUM` | No reporting-date cutoff vs. authorization-for-issue date controls or adjusting/non-adjusting event disclosures. |
| **IAS 12** (Income Taxes) | `MISSING` | `HIGH` | Zero current/deferred income tax calculation, temporary differences, or tax liabilities. |
| **IAS 16** (Property, Plant & Equipment) | `MISSING` | `HIGH` | Zero owned tanker/equipment capitalization, depreciation, component accounting, or disposal gain/loss. |
| **IAS 19** (Employee Benefits) | `MISSING` | `MEDIUM` | Zero payroll, end-of-service indemnity (Yemen labor law), leave accruals, or employee benefit liabilities. |
| **IAS 21** (Foreign Exchange Rates) | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Spot FX snapshot exists, but violates IAS 21: no historical as-of-date rate, no period-end monetary item translation/revaluation, no realized/unrealized FX gain/loss to P&L. |
| **IAS 36** (Impairment of Assets) | `MISSING` | `MEDIUM` | Zero asset impairment testing or loss recognition. |
| **IAS 37** (Provisions & Contingencies) | `MISSING` | `MEDIUM` | No provision engine for disputed CAPA claims, penalties, legal contingencies, or onerous contracts. |
| **IFRS 9** (Financial Instruments / ECL) | `MISSING` | `HIGH` | No financial asset/liability classification, Expected Credit Loss (ECL) allowance on donor/client AR, or amortized cost tracking. |
| **IFRS 15** (Revenue from Contracts) | `PARTIALLY IMPLEMENTED` | `HIGH` | Performance-obligation delivery tracking exists, but billing lacks enforced PoD gate, allows waiving rejected deliveries, lacks unbilled/deferred revenue accruals & variable consideration (penalties/deductions). |
| **IFRS 16** (Leases) | `MISSING` | `MEDIUM` | Long-term tanker/office leases not assessed for ROU asset and lease liability recognition. |

---

## Domain P — ERP Financial Integration

| Req ID | Module | Status | Severity | Exact Evidence & Audit Notes |
|---|---|---|---|---|
| P.01 | Sales / Client Billing Integration | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `daily_deliveries` → `client_invoices` (no FK link, bills soft-deleted rows, no GL posting); disconnected from `dispatch_trips` / `settlement_ledger`. |
| P.02 | Purchasing / Subcontractor AP Integration | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | `daily_deliveries` → `subcontractor_invoices` (cross-sub theft, duplicates, `Pending` rows, PoD bypass, no GL); `water_sources.cost_per_m3_usd` completely unintegrated; zero general PO/purchasing. |
| P.03 | Inventory Integration | `MISSING` | `LOW` | No inventory module (chlorine/spare parts/fuel untracked). |
| P.04 | Point of Sale (POS) | `NOT APPLICABLE` | `LOW` | B2B/humanitarian contract water-trucking ERP; no retail POS operations. |
| P.05 | Payroll Integration | `MISSING` | `MEDIUM` | Zero payroll module or driver wage integration. |
| P.06 | Human Resources (HR) | `MISSING` | `LOW` | Only `driver_name` text string and `users` login table. |
| P.07 | Fixed Assets Integration | `MISSING` | `HIGH` | `fleet_tankers` has zero financial/depreciation integration. |
| P.08 | Manufacturing Integration | `NOT APPLICABLE` | `LOW` | Logistics/WASH delivery service, not manufacturing. |
| P.09 | Projects / Donor Grants Integration | `PARTIALLY IMPLEMENTED` | `HIGH` | `contracts` + `budget_lines` track contract-level water delivery budget vs. volume, but unlinked to full project costs or GL. |
| P.10 | Contracts & LTA Rate Integration | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `lta_rates` linked to `health_facilities` & `budget_lines`, **but** `wts_five_portal_service.py` never queries `lta_rates`/`subcontractor_rates`, and `erp_service.py` ignores `contracts.valid_until`/`status` and `client_unit_rate_usd`. |
| P.11 | Operating Expenses Integration | `MISSING` | `HIGH` | No expense claims, vendor utility/fuel/lab bills, or OpEx ledger. |
| P.12 | Warehouse / Water Source Operations Integration | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `water_sources` & `waybill_trip_logs.source_confirmed_liters` exist operationally, but extraction volumes never generate water-source AP bills or deduct wellhead cost from margin. |
| P.13 | Banking & Wallets Integration | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | `invoice_payments` records transfers/wallets without updating `bank_accounts` balances, GL Cash/Bank, or triggering bank reconciliation. |
| P.14 | Tax Management Integration | `MISSING` | `HIGH` | No automatic tax/VAT/WHT determination or tax ledger posting from AR/AP/payments. |

---

## Sections 5, 6 & 7 — Technical Integrity, UI/UX & Testing Summary Matrix

| Area | Requirement | Status | Severity | Exact Evidence |
|---|---|---|---|---|
| **Tech: Data Integrity** | Decimal Money Math, Rounding & Balance Integrity | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | SQL uses `NUMERIC`, but backend has 343 `float()` calls (vs 73 `Decimal(`), `_round_money` returns `float`, `workbooks_service`/`excel_service`/JS frontend are 100% binary `float`, missing `CHECK (paid_usd <= total_usd)`. |
| **Tech: Transactions** | ACID, Locking, Idempotency, Outbox & Retries | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Zero tenant `FOR UPDATE` locks; multi-worker idempotency race & cross-DB non-atomicity; 3 Document Vault endpoints crash on wrong `execute_idempotent` signature; missing `commit()` in 2 services; simulated webhooks with zero transactional outbox/worker/DLQ. |
| **Tech: DB Integrity** | FKs, UNIQUEs, Triggers, Migrations & Backups | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Missing FKs (`invoice_payments.invoice_id`, `bank_accounts.owner_id`, `users.*_id`, `waybill_trip_logs.daily_delivery_id`); `ON DELETE CASCADE` on invoice lines & platform payments; zero immutability triggers; unused Alembic + request-path DDL + silent migration failure; broken `pg_dump` backups. |
| **Tech: Multi-Tenancy** | Tenant DB Isolation, Pooling, Cache & Credentials | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | Strong DB-per-tenant isolation design, **but** shared Postgres superuser `wac_admin`, exposed DB/Redis/Backend ports, `master_db.platform_payments` cross-tenant dup-ref leak, `TenantCache` stale-memory bug, unbounded connection pools, broken `custom_domain` in prod. |
| **UI / UX** | Accounting Screens, Error Handling, RBAC & Offline Queue | `IMPLEMENTED BUT DEFECTIVE` | `CRITICAL` | All GL/statement screens missing; fire-and-forget optimistic writes in `App.tsx:2447-2771`; admin sub-invoices never POST (`L2568`); fake `OfflineQueueBanner.tsx:100-109` destroys drafts; no pagination/search on `InvoicingModule`; plaintext PII in `localStorage`. |
| **Testing** | 17-Category Financial Test Coverage | `IMPLEMENTED BUT DEFECTIVE` | `HIGH` | 104 BE + 116 FE tests exist, **but** 0 real Postgres tests (100% SQLite with FKs OFF in 16/21 files), 0 React component tests, 0 E2E tests, 0 concurrency tests, 0 GL/FX revaluation tests, no `package.json` test script. |
