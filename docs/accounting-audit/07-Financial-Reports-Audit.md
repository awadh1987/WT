# 07 — Financial Reports & Statements Audit (`/var/www/wts`)

This report audits all financial statements, operational financial reports, reconciliation outputs, dashboards, and export engines (Excel, CSV, HTML/PDF) across `/var/www/wts` for completeness, mathematical accuracy, rounding fidelity, traceability/drill-down, and compliance with Section 4.L of `Comprehensive Accounting System Audit.docx`.

---

## 1. Statutory Financial Statements Inventory: 0% Implemented

| Required Financial Statement / Statutory Report | Status | Severity | Verification Evidence |
|---|---|---|---|
| **Trial Balance** (Unadjusted / Adjusted / Post-Closing) | `MISSING` | `CRITICAL` | Zero references in `backend/` and `src/`; no GL accounts or journal lines exist. |
| **Balance Sheet (Statement of Financial Position — IAS 1)** | `MISSING` | `CRITICAL` | Absent across DB, API, and UI. |
| **Income Statement (Profit & Loss — IAS 1)** | `MISSING` | `CRITICAL` | Absent (only operational gross margin on haulage vs. LTA client rate exists; omits water source cost, OpEx, admin, depreciation, FX gain/loss, tax). |
| **Statement of Cash Flows (IAS 7)** | `MISSING` | `CRITICAL` | Absent (no operating/investing/financing cash flow classification). |
| **Statement of Changes in Equity (IAS 1)** | `MISSING` | `HIGH` | Absent (no equity, capital, dividend, or retained earnings accounts). |
| **Notes to Financial Statements** | `MISSING` | `HIGH` | Absent. |
| **General Ledger & Account Ledger Reports** | `MISSING` | `CRITICAL` | Absent. |
| **Journal Register / Posting Batch Report** | `MISSING` | `CRITICAL` | Absent. |
| **AR Aging & AP Aging Reports (0–30 / 31–60 / 61–90 / 90+)** | `MISSING` | `HIGH` | `due_date` stored on `client_invoices`/`subcontractor_invoices`, never aggregated into aging buckets; `overdue` status never auto-computed. |
| **Customer & Supplier Statements of Account** | `MISSING` | `HIGH` | Absent (only raw un-reconciled invoice/payment lists). |
| **Bank Reconciliation & Cash Position Reports** | `MISSING` | `HIGH` | Absent. |
| **Fixed Assets & Depreciation Reports** | `MISSING` | `HIGH` | Absent. |
| **Tax / VAT / Withholding Tax Returns & Reports** | `MISSING` | `HIGH` | Absent. |
| **Consolidated & Comparative Multi-Year Statements** | `MISSING` | `MEDIUM` | Absent (`PeriodicReports` is single-year operational volume/revenue only). |

---

## 2. Audit of Existing Operational Financial Reports & Dashboards

| Report / Endpoint / UI Screen | Source Evidence | Accuracy & Integrity Verdict | Verified Defects & Distortions |
|---|---|---|---|
| **Gross Margin Analytics & Margin Reconciliation** (`GET /api/admin/margins`, `/api/admin/margin-reconciliation`) | `backend/erp_service.py:1340-1560`; `src/utils/erpLogic.ts:495-560` | **`IMPLEMENTED BUT DEFECTIVE` (`HIGH`)** | (1) **Dynamic recomputation**: Computed on-the-fly from `daily_deliveries` joined to *current* mutable `health_facilities`/`subcontractor_rates`, not posted invoices — editing a rate retroactively rewrites historical margins. (2) **Cartesian join inflation (`erp_service.py:1376-1384`)**: Multiple `subcontractor_rates` per facility multiply `daily_deliveries` totals. (3) **Soft-deleted deliveries included (`L1381`, `erpLogic.ts:513`)**. (4) **Water source COGS omitted** (`water_sources.cost_per_m3_usd` never subtracted). (5) **Float math & banker's rounding (`L1462, 1501, 1540`)**. |
| **Executive Dashboard KPIs & Charts** (`ExecutiveDashboard.tsx`) | `src/components/ExecutiveDashboard.tsx` (1,547L); `src/utils/erpLogic.ts:655-820` | **`IMPLEMENTED BUT DEFECTIVE` (`HIGH`)** | (1) **100% client-side computation** (never calls backend report endpoints). (2) **Rounding divergence**: `calculateExecutiveKpis` (`L690`) rounds revenue *per delivery row* then sums, whereas `buildMarginReconciliation` (`L532`) and `generateClientInvoiceFromDeliveries` (`L903`) sum volume per facility first and round once. (3) **Inconsistent source fields**: `buildFacilityFinancialChartData` (`L756-759`) excludes `deletedAt` and uses `qtyLiters/1000` + LTA rate, whereas `calculateExecutiveKpis` (`L670-678`) includes `deletedAt` and uses `deliveredM3` + `clientUnitRateUsd`. |
| **Periodic Reports (Monthly/Quarterly/Annual Rollups)** (`GET /api/workbooks/v9/periodic-reports`, `/v1/periodic-reports`, `PeriodicReports.tsx`) | `backend/workbooks_service.py:1925-2040`; `src/components/PeriodicReports.tsx` (1,164L) | **`IMPLEMENTED BUT DEFECTIVE` (`HIGH`)** | (1) `PeriodicReports.tsx:196` computes all UI financial rollups **client-side** (`buildPeriodicReport`), ignoring backend rollup endpoints. (2) Backend `build_periodic_report_rollup` (`L1937, 1955`) includes **soft-deleted `budget_lines` and soft-deleted `daily_deliveries`**, counts unverified `Pending` deliveries (`status != 'Rejected'`), and uses 100% Python `float` + banker's rounding (`L1985-1997`). (3) Contradicts Excel exact exports' blended-rate formula (`excel_service.py:4412, 4677`). |
| **Waybill-vs-Invoice Volume Reconciliation** (`GET /api/admin/reconciliation/waybill-vs-invoice`) | `backend/data_control_service.py:2523-2667`; `DataControlPanel.tsx` | **`IMPLEMENTED BUT DEFECTIVE` (`HIGH`)** | (1) **Volume-only (`m³`)**, zero USD or GL tie-out. (2) `dispatch_trips` (`L2584-2591`) and `subcontractor_invoices` (`L2615-2623`) **ignore `period_start`/`period_end`**, comparing all-time totals against period-filtered `daily_deliveries`/`client_invoices`! (3) **Soft-deleted rows included** across all 4 tables. (4) `billed_subcontractor_m3` is never evaluated in mismatch flagging (`L2644-2647`). (5) `dispatch_trips` dropped whenever `daily_deliveries > 0` (`L2594`). (6) Overlap filter on `client_invoices` (`L2542`) counts 100% of multi-month overlapping invoices. |
| **Cross-Sheet Workbook Reconciliation** (`GET /api/workbooks/reconciliation/cross-sheet`) | `backend/workbooks_service.py:2775-2960`; `PeriodicReports.tsx:124` | **`PARTIALLY IMPLEMENTED` (`MEDIUM`)** | Compares liters across `daily_deliveries`, `waybill_trip_logs`, and `dispatch_trips` PODs, with **zero monetary USD reconciliation** and no tie-out to `client_invoices`, `subcontractor_invoices`, or `settlement_ledger`; fallback `max(daily_signed, waybill_signed)` (`L2875-2878`) masks mixed-source discrepancies. |
| **Platform SaaS Overview & MRR/ARR** (`GET /api/platform/overview`) | `backend/platform_control_service.py:908-1006` | **`IMPLEMENTED BUT DEFECTIVE` (`MEDIUM`)** | Counts `past_due` tenants inside MRR (`L942`), uses `float` arithmetic (`L944-948`), and `LEFT JOIN billing_plans bp ON bp.id = t.plan_id OR bp.code = t.plan_tier` (`L919`) picks arbitrary plan pricing if `plan_id` and `plan_tier` diverge. |

---

## 3. Audit of Export Engines (Excel `.xlsx`, CSV, HTML/PDF)

| Export Engine | Source Evidence | Critical & High Findings |
|---|---|---|
| **Exact Formula Workbooks (WHO v9 & WAC v1)** | `backend/excel_service.py:4145-4773` | (1) **Formula Injection (`HIGH`):** `export_who_v9_exact_workbook` (`L4326-4327`) and `export_subcontractor_v1_exact_workbook` (`L4582-4583, 4701-4709`) bypass `sanitize_excel_text` and write raw untrusted `facility_name`, `waybill_dn_no`, `driver_name_phone`, `truck_plate`, and `remarks` directly into `.xlsx` cells. (2) **19-Facility Hard Cap (`HIGH`):** Hardcodes `rows 7..25` / `8..26` (`L4247, 4321, 4376, 4523, 4577, 4612`), silently dropping facility #20+ from sheets and grand totals. (3) **Blended-Rate Monthly Distortion (`HIGH`):** Periodic Reports compute monthly USD via `=D{r}*('Daily Delivery Log'!$G$27/'Daily Delivery Log'!$F$27)` (annual weighted average rate, `L4412, 4677`), misstating monthly revenue/payables whenever facility mix varies by month. (4) **Dropped Pumpy Rate (`HIGH`):** WAC v1 formula (`L4591, 4598`) merges `km_non_asphalt + km_pumpy` into col M and prices both at `non_asphalt_rate_usd_km`, ignoring `pumpy_rate_usd_km` (and `_extract_multisheet_payloads:3297` hardcodes `km_pumpy = 0.0`). |
| **Adapter Workbooks (`v9_2`, `v1_2`, `beneficiary_portal`)** | `backend/excel_service.py:2338-2745` | Hardcodes `[0.0, 0.0]` for `subcontractor_cost_rate_usd` & `gross_margin_usd` on `client_budget_v9_2` (`L2468, 2500`) and `0.0` for `client_unit_rate_usd` on `subcontractor_template_v1_2` (`L2612, 2637`); queries `budget_lines`/`health_facilities`/`daily_deliveries` without `deleted_at IS NULL` (`L2401-2405`). |
| **Platform & Data Control CSV Exports** | `platform_control_service.py:2314-2361, 2981-3025`; `data_control_service.py:2321-2374` | **Silent Truncation:** `export_platform_payments_csv` and `export_platform_audit_logs_csv` hardcode `page_size=200`, silently omitting row #201+; `export_operational_items_csv` truncates at 500 rows (`L2341`). `export_platform_payments_csv` omits all multi-currency FX columns (`currency`, `amount_original`, `fx_regime`, `fx_rate_to_usd`, `amount_usd_equivalent`). CSV formula sanitization (`_sanitize_csv_cell`) is properly implemented. |
| **Invoice Preview & Payment Receipts (HTML / Print / PDF)** | `src/components/InvoicePreviewModal.tsx`; `backend/data_control_service.py:1102-1210`; `backend/main.py:5129-5178` | **No server-side PDF generator** (relies on browser `window.print()` in `InvoicePreviewModal.tsx:75` — non-archival, unhashed, un-audited). `InvoicePreviewModal.tsx:36` ignores `vatOrFeeUsd`, formats non-USD currencies with `formatUsd`, and (`L221-222`) prints `unitRateM3` mislabeled as `/trip` for `per_trip` subcontractor certificates. Backend HTML receipt (`main.py:5129-5152`) properly escapes HTML (`html.escape`) **but has a critical IDOR** letting clients read subcontractor payout receipts. |

---

## 4. Traceability & Drill-Down Audit

- **What Works:** `ExecutiveDashboard.tsx` and `PeriodicReports.tsx` allow clicking chart bars/points to inspect underlying `DailyDelivery` records and open `RowHistoryModal` (`/api/workbooks/entities/{type}/{id}/history`), which renders immutable before/after JSON diffs from `amendments`.
- **Where Traceability Breaks:**
  1. **Invoice Line → Deliveries/Waybills:** Impossible. `client_invoice_lines` and `subcontractor_invoice_lines` only store aggregated `facility_id` and `qty_m3` with zero foreign-key or join-table link to the exact `daily_deliveries.id` or `waybill_trip_logs.id` rows billed.
  2. **Settlement Ledger → Invoices/Payments:** Impossible. `settlement_ledger.client_invoice_id` and `subcontractor_invoice_id` are never populated.
  3. **Financial Statement → GL Account → Journal Entry → Source Document:** Impossible (no GL exists).
  4. **Receipt / Invoice Export Audit:** Downloading/printing an invoice or financial export is not consistently logged to an immutable audit table (especially client-side `window.print()`).
