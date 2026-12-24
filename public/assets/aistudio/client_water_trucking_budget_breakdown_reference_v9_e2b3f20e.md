# Client Water Trucking Budget Breakdown (Reference Profile: v9)

> **Source Workbook Example:** `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx`  
> **Architecture Rule:** **Client-agnostic & Vendor-agnostic.** Neither **WHO** nor **WAC** is hardcoded at the root. Any client/donor (WHO, UNICEF, WFP, IOM, NGOs, Ministries) uses this same structure via a dynamic `client_id` / `client_code` and `contract_id`, and any executing company/subcontractor uses `subcontractor_id` / `vendor_code`.  
> **Target ERP Module:** Multi-Tenant Water Trucking SaaS ERP (`master_schema.sql`, `tenant_schema.sql`, `FacilitiesAndRates.tsx`, `DeliveryMatrix365.tsx`, `InvoicingModule.tsx`, `excel_service.py`)

---

## 1. Purpose & Role in the ERP

This workbook serves as the **Generic Client / Donor Prime Contract Budget & Billing Baseline** (using the v9 layout as a reference template). It defines:
- Client & Contract metadata (`client_id`, `client_name`, `contract_ref`, `currency`).
- Authorized health facilities or distribution sites (governorate, district, facility code, name, and tank/bed category).
- Long-Term Agreement (LTA) unit rates per cubic meter ($\text{m}^3$) or per truckload, tiered by distance zone / governorate.
- Annual and monthly planned water volumes (365-day operational baseline).
- Budget caps, contingency lines, and invoice reconciliation rules for client billing.

---

## 2. Standard Workbook Sheet Mapping

| Sheet Name (Expected) | ERP Database Table / Target | Key Columns / Data Elements |
| :--- | :--- | :--- |
| `01_Executive_Summary` | `ExecutiveDashboard.tsx` | `client_id`, Total Contract Value (USD), Total Planned Volume ($\text{m}^3$), Active Facilities Count, Burn Rate (%) |
| `02_LTA_Rates_Matrix` | `client_lta_rates` (`phase1Schema.ts`, `LtaRateTable.tsx`) | `client_id`, `contract_id`, `rate_code`, `governorate`, `district`, `distance_band_km`, `truck_capacity_m3`, `client_unit_rate_usd`, `effective_date` |
| `03_Facilities_Master` | `facilities` (`FacilitiesAndRates.tsx`) | `client_id`, `facility_id`, `facility_name`, `governorate`, `district`, `category`, `assigned_rate_code`, `daily_target_m3`, `monthly_cap_m3` |
| `04_Annual_Volume_365` | `delivery_logs` (`DeliveryMatrix365.tsx`) | `client_id`, `facility_id`, `date` (Day 1 to Day 365), `planned_m3`, `delivered_m3`, `trip_count`, `delivery_note_ref` |
| `05_Monthly_Budget_Breakdown` | `client_invoices` & `client_invoice_lines` (`InvoicingModule.tsx`) | `client_id`, `contract_id`, `month`, `governorate`, `facility_id`, `volume_m3`, `client_unit_rate_usd`, `subtotal_usd`, `vat_or_fee_usd`, `total_usd` |

---

## 3. Core Financial & Operational Formulas

All backend (`backend/erp_service.py`, `backend/excel_service.py`) and frontend (`src/utils/erpLogic.ts`, `src/utils/excelWorkbook.ts`) calculations must remain **client-agnostic and vendor-agnostic** and enforce the following rules:

1. **Line-Item Total (Client Revenue):**
   $$\text{Line Total} = \text{Delivered Volume (m}^3\text{)} \times \text{Client LTA Unit Rate (USD/m}^3\text{)}$$
2. **Budget Utilization (%):**
   $$\text{Utilization (\%)} = \left( \frac{\sum \text{Actual Delivered Cost}}{\text{Approved Annual Contract Budget Cap}} \right) \times 100$$
3. **Monthly Variance ($\text{m}^3$ and USD):**
   $$\text{Volume Variance} = \text{Actual Delivered (m}^3\text{)} - \text{Planned Baseline (m}^3\text{)}$$
   $$\text{Cost Variance} = \text{Actual Billed (USD)} - \text{Monthly Budget Allocation (USD)}$$
4. **Hard Budget Cap Check:**
   - Flag any facility/contract whose cumulative YTD spend reaches $\ge 85\%$ (Warning) or $\ge 100\%$ (Blocked / Requires Variation Order) of its annual ceiling.

---

## 4. Import / Export Round-Trip Requirements (`excel_service.py` & `excelWorkbook.ts`)

- **Client Profile Binding:** On import, require or select `client_id` / `contract_id` (e.g., `WHO`, `UNICEF`, `WFP`, `IOM`, or custom client). Do **not** assume any specific client by default.
- **Column Header Tolerance:** Support trimmed, case-insensitive matching for workbook headers (e.g., `Facility ID`, `Facility_Code`, `Rate (USD/m3)`, `WHO Rate`, `UNICEF Rate`, `Client Rate`).
- **Date Normalization:** Convert Excel serial dates and `DD/MM/YYYY` strings into ISO `YYYY-MM-DD` format for the 365-day delivery matrix.
- **Validation Gate:** Reject or quarantine rows with missing `facility_id`, negative `volume_m3`, or unmapped `rate_code` before committing to `tenant_schema.sql`.
- **Export Fidelity:** When exporting back to `.xlsx`, preserve summary rows, formula columns, currency formatting (`$#,##0.00`), volume formatting (`#,##0.00 m³`), and dynamic client branding/metadata.