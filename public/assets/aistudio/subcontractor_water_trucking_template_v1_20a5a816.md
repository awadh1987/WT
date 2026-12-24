# Subcontractor Water Trucking Template (Reference Profile: v1)

> **Source Workbook Example:** `WAC_Subcontractor_Water_Trucking_Template-v1.xlsx`  
> **Architecture Rule:** **Client-agnostic & Vendor-agnostic.** Neither **WAC** (or any specific executing company) nor **WHO** (or any specific client) is hardcoded at the root. Subcontractor dispatch, costing, and settlement link **any** active vendor/subcontractor (`subcontractor_id`, `vendor_code`, `vendor_name`) to **any** active client contract (`client_id`, `contract_id`).  
> **Target ERP Module:** Multi-Tenant Water Trucking SaaS ERP (`tenant_schema.sql`, `erp_service.py`, `InvoicingModule.tsx`, `PaymentModal.tsx`, `AdminBrandingAndBilling.tsx`)

---

## 1. Purpose & Role in the ERP

This workbook serves as the **Generic Operational Subcontractor Dispatch, Costing & Settlement Template**. While the Client Budget workbook defines *client revenue*, the Subcontractor Template defines *operational cost, vendor verification, and net margin* for any contracting company (WAC or any other vendor):
- Subcontractor/company profiles, assigned governorates/routes, and truck fleet capacities.
- Subcontractor unit rates (cost per $\text{m}^3$ or per trip), compared directly against the active **Client LTA billing rate** (`client_unit_rate_usd`).
- Proof-of-Delivery (PoD) / Waybill tracking linking physical truck trips to monthly subcontractor payment certificates.
- Deductions (penalties, water quality/chlorine failures, missing signatures, fuel advances, retention fees).

---

## 2. Standard Workbook Sheet Mapping

| Sheet Name (Expected) | ERP Database Table / Target | Key Columns / Data Elements |
| :--- | :--- | :--- |
| `01_Subcontractor_Registry` | `subcontractors` | `subcontractor_id`, `vendor_code`, `vendor_name`, `contact_person`, `phone`, `bank_details`, `tax_id`, `status` |
| `02_Truck_Fleet_Rates` | `subcontractor_rates` | `subcontractor_id`, `client_id`, `governorate`, `facility_id`, `truck_plate`, `capacity_m3`, `cost_rate_usd`, `rate_type` (`per_m3` / `per_trip`) |
| `03_Daily_Dispatch_Log` | `delivery_logs` (linked via `waybill_no`) | `date`, `waybill_no`, `client_id`, `contract_id`, `facility_id`, `subcontractor_id`, `truck_plate`, `delivered_m3`, `frc_chlorine_ppm`, `pod_signed` (`YES`/`NO`) |
| `04_Payment_Certificate` | `subcontractor_invoices` & `PaymentModal.tsx` | `cert_no`, `subcontractor_id`, `client_id`, `billing_period`, `gross_amount_usd`, `retention_usd`, `penalties_usd`, `advances_usd`, `net_payable_usd` |
| `05_Margin_Reconciliation` | `ExecutiveDashboard.tsx` | `client_id`, `subcontractor_id`, `facility_id`, `client_revenue_usd`, `subcontractor_cost_usd`, `gross_margin_usd`, `margin_pct` |

---

## 3. Core Subcontractor Cost & Margin Formulas

1. **Gross Subcontractor Cost:**
   $$\text{Gross Cost} = \begin{cases} \text{Verified Volume (m}^3\text{)} \times \text{Cost Rate (USD/m}^3\text{)} & \text{if rate\_type = per\_m3} \\ \text{Verified Trip Count} \times \text{Trip Rate (USD/trip)} & \text{if rate\_type = per\_trip} \end{cases}$$
2. **Net Payable Amount (Payment Certificate):**
   $$\text{Net Payable} = \text{Gross Cost} - (\text{Retention} + \text{Quality/PoD Penalties} + \text{Fuel/Cash Advances})$$
3. **Gross Margin & Margin Percentage (vs. Client Revenue):**
   $$\text{Gross Margin (USD)} = \text{Client Revenue (USD)} - \text{Subcontractor Gross Cost (USD)}$$
   $$\text{Margin (\%)} = \left( \frac{\text{Gross Margin (USD)}}{\text{Client Revenue (USD)}} \right) \times 100$$

---

## 4. Compliance & Verification Rules

- **Vendor/Company Binding:** On import, require or select `subcontractor_id` / `vendor_code` (e.g., `WAC` or any other executing company/subcontractor). Do **not** assume WAC by default.
- **PoD Gate:** Trips where `pod_signed == NO` or `waybill_no` is empty **cannot** be included in an approved subcontractor payment certificate.
- **Water Quality Check (FRC):** Track Free Residual Chlorine (`frc_chlorine_ppm`, standard $0.2\text{–}0.5\text{ mg/L}$ at delivery, configurable per client contract). Flag out-of-spec deliveries for review or penalty deduction.
- **Dual-Rate Integrity:** A facility must never have a subcontractor `cost_rate_usd` that silently exceeds the assigned `client_unit_rate_usd` without displaying a **Negative Margin Warning** in the UI (`FacilitiesAndRates.tsx` and `InvoicingModule.tsx`).