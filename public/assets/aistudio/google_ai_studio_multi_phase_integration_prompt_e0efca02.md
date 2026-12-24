# Google AI Studio Agent — Multi-Phase Integration Prompt (Client- & Vendor-Agnostic)

Use the phases below **one at a time** in Google AI Studio after uploading:

1. Your project codebase (`water-trucking-multi-tenant-saas-erp.zip`)
2. `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.md` (reference spec for **any** Client Budget)
3. `WAC_Subcontractor_Water_Trucking_Template-v1.md` (reference spec for **any** Subcontractor/Company)

> **Core Architecture Mandate:** Neither **WHO** nor **WAC** may be hardcoded at the root of the code, schema, or UI. Every client/donor (**WHO**, **UNICEF**, **WFP**, **IOM**, ministries, NGOs, or custom clients) must be modeled dynamically via `clients` (`client_id`, `client_code`, `client_name`) and `contracts`. Every executing company or subcontractor (**WAC** or any other vendor) must be modeled dynamically via `subcontractors` (`subcontractor_id`, `vendor_code`, `vendor_name`).

## Phase 1: Client- & Vendor-Agnostic Database Schema & TypeScript Type Alignment

**Copy & paste this prompt into Google AI Studio:**

```
You are a Senior Full-Stack Engineer working on the `water-trucking-multi-tenant-saas-erp` repository.
Review the two newly uploaded specification files:
1. `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.md` (reference profile for ANY client budget)
2. `WAC_Subcontractor_Water_Trucking_Template-v1.md` (reference profile for ANY subcontractor/company)

CRITICAL RULE: Do NOT hardcode "WHO" or "WAC" in table names, column names, variable names, types, or business logic. WHO, UNICEF, WFP, IOM, or any other client must be data-driven records under a generic `clients` / `contracts` model. WAC or any other executing company must be data-driven records under a generic `subcontractors` model.

Your task in Phase 1 is to inspect and update ONLY the database schema, TypeScript types, and seed data:
1. Inspect `backend/tenant_schema.sql`, `src/data/phase1Schema.ts`, `src/types/erp.ts`, and `src/data/seedTenants.ts`.
2. Add or verify:
   - `clients` table (`client_id`, `tenant_id`, `client_code`, `client_name`, `currency`, `default_frc_min_ppm`, `default_frc_max_ppm`, `status`)
   - `subcontractors` table (`subcontractor_id`, `tenant_id`, `vendor_code`, `vendor_name`, `contact_person`, `phone`, `bank_details`, `tax_id`, `status`)
   Ensure rates, facilities, delivery logs, and invoices link via `client_id` / `contract_id` and `subcontractor_id`.
3. Ensure the tenant schema and TypeScript interfaces use generic naming:
   - Client Budget & LTA fields: `client_id`, `contract_id`, `rate_code`, `distance_band_km`, `truck_capacity_m3`, `client_unit_rate_usd`, `daily_target_m3`, `monthly_cap_m3`.
   - Subcontractor fields: `subcontractor_id`, `vendor_code`, `vendor_name`, `truck_plate`, `cost_rate_usd`, `rate_type` (`per_m3` | `per_trip`), `waybill_no`, `frc_chlorine_ppm`, `pod_signed`, `retention_usd`, `penalties_usd`, `advances_usd`, `net_payable_usd`.
4. Update `src/data/seedTenants.ts` with realistic sample records for multiple clients (e.g., WHO, UNICEF, WFP) AND multiple subcontractors/companies (e.g., WAC and at least one other sample company) so multi-client and multi-vendor switching is testable immediately.
5. Do NOT modify UI components yet. Run or verify `src/data/phase1Schema.test.ts` expectations and list every file updated.
```

## Phase 2: Backend Services & Excel Round-Trip Engine

**Copy & paste this prompt after Phase 1 is complete:**

```
Proceed to Phase 2: Backend Business Logic & Excel Round-Trip Integration (Client- & Vendor-Agnostic).
Using the updated schema from Phase 1 and the formulas in the two uploaded Markdown specs:

1. Update `backend/erp_service.py` and `src/utils/erpLogic.ts` to compute (scoped by `tenant_id`, `client_id`, and `subcontractor_id`):
   - Client Revenue (`delivered_m3 * client_unit_rate_usd`), monthly variance, and budget cap warnings (>=85% warning, >=100% hard cap).
   - Subcontractor Gross Cost (`per_m3` or `per_trip`), Net Payable (`Gross - Retention - Penalties - Advances`), and Gross Margin vs. Client Revenue.
   - Negative Margin detection (`cost_rate_usd > client_unit_rate_usd`).
   - PoD Gate validation (block unsigned deliveries from subcontractor payment certificates).
2. Update `backend/excel_service.py` and `src/utils/excelWorkbook.ts` to support importing/exporting for ANY client AND ANY subcontractor/company:
   - Accept `client_id` / `contract_id` and `subcontractor_id` as parameters (do NOT assume WHO or WAC).
   - Tolerant header matching (case-insensitive, trimmed, mapping legacy labels like "WHO Rate", "UNICEF Rate", or "WAC Rate" cleanly to `client_unit_rate_usd` / `cost_rate_usd`).
   - Date normalization to `YYYY-MM-DD`.
   - Row-level validation report returning accepted vs. quarantined rows with explicit error reasons.
3. Update `backend/main.py` endpoints only where needed to expose client/vendor filtering, margin reconciliation, subcontractor certificates, and workbook validation payloads.
4. Update unit tests in `src/utils/erpLogic.test.ts`, `src/utils/excelWorkbook.test.ts`, and `backend/tests/test_phase4_excel_and_audit.py`.
```

## Phase 3: Frontend UI Integration (Multi-Client & Multi-Vendor ERP Modules)

**Copy & paste this prompt after Phase 2 is complete:**

```
Proceed to Phase 3: Frontend UI Integration (Client- & Vendor-Agnostic).
Preserve the existing multi-tenant styling and layout while replacing any hardcoded "WHO" or "WAC" labels with the active client's and subcontractor's dynamic name/code:

1. Global / Active Selectors:
   - Ensure users can filter or switch the active client (`client_id`: All Clients, WHO, UNICEF, WFP, or newly added clients) AND the active subcontractor/company (`subcontractor_id`: All Vendors, WAC, or newly added companies) across the dashboard, rates, delivery matrix, and invoicing modules.
2. `src/components/FacilitiesAndRates.tsx` & `src/components/LtaRateTable.tsx`:
   - Display `Client Unit Rate (USD/m³)` alongside `Subcontractor Cost Rate`.
   - Show a clear **Margin %** badge and highlight negative margins in red.
3. `src/components/DeliveryMatrix365.tsx`:
   - Add quick indicators/modal fields for `client_id`, `waybill_no`, `subcontractor_id`, `frc_chlorine_ppm` (highlight out-of-spec against the client's FRC threshold), and `pod_signed`.
4. `src/components/InvoicingModule.tsx`, `src/components/InvoicePreviewModal.tsx`, & `src/components/PaymentModal.tsx`:
   - Add a tab or toggle between **Client Invoices** (dynamically displaying the selected client's branding/name) and **Subcontractor Payment Certificates** (dynamically displaying the selected vendor/company's name).
   - Show the Net Payable breakdown (Gross Cost, Retention, Penalties, Advances, Net Payable).
   - Enforce the PoD Gate so unsigned trips cannot be added to a certificate.
5. `src/components/ExecutiveDashboard.tsx`:
   - Add KPI cards for Total Client Revenue, Total Subcontractor Cost, Net Gross Margin ($ and %), and Budget Cap Alerts (with optional breakdown by client and by subcontractor).
6. `src/components/ExcelRoundTripModal.tsx`:
   - Allow selecting the **Client** (`WHO`, `UNICEF`, `WFP`, custom), the **Subcontractor/Company** (`WAC`, custom), and the **Template Profile** (`Client_Budget_v9` or `Subcontractor_Template_v1`) on import/export, and display the row-level validation summary.
```

## Phase 4: Final Verification, Audit & Build Check

**Copy & paste this prompt after Phase 3 is complete:**

```
Proceed to Phase 4: Verification & Quality Audit.
1. Search the codebase to confirm NEITHER "WHO" NOR "WAC" is hardcoded at the root of database schemas, service logic, or component props—they should only appear as seed data or optional reference labels.
2. Check for any TypeScript type errors across `src/`, paying special attention to `src/App.tsx` and all modified components.
3. Verify that all imports, Excel round-trip mappings, and multi-tenant isolation rules (`tenant_id` + `client_id` + `subcontractor_id` scoping) are intact.
4. Provide a concise summary of all changed files, any remaining edge cases (e.g., mapping exact custom column headers from raw `.xlsx` uploads), and the commands to run backend and frontend tests.
```