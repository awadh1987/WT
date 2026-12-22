# Multi-Tenant Water Trucking ERP — Architecture (v3)

## 1. Control Plane vs. Data Plane
- **Control Plane (`wac_platform_master`):** `tenants`, `super_admins`, `billing_plans`, `platform_subscriptions`, `platform_payments`.
- **Data Plane (`tenant_<slug>`):** Dedicated PostgreSQL DB per tenant containing `users`, `tenant_branding`, `lta_rates`, `health_facilities`, `subcontractor_rates`, `daily_deliveries`, `client_invoices`, `client_invoice_lines`, `subcontractor_invoices`, `subcontractor_invoice_lines`, and `invoice_payments`.

## 2. Billing Gate Flow (HTTP 402)
- `active` / `trial` (within period) -> Full Read & Write access.
- `past_due` (within grace period) -> Full access with warning banner in Admin Portal.
- `suspended` / expired -> Read-only (`GET`) + `/api/billing/*` + `/api/auth/*` allowed; all operational write endpoints return `HTTP 402 Payment Required`.

## 3. White-Label Branding per Tenant
- Each tenant controls `display_name`, `logo_url`, `favicon_url`, `primary_color`, `secondary_color`, `accent_color`, `invoice_prefix_client`, `invoice_prefix_sub`, `tax_id`, `bank_details_json`, and `footer_text`.
- Applied dynamically to the subdomain home landing page, browser tab favicon, sidebar, and Client/Subcontractor PDF invoices.

## 4. Dual Invoicing & RBAC Matrix
| Capability | Tenant Admin (`/admin`) | Client Portal (`/client`) | Subcontractor Portal (`/subcontractor`) |
| :--- | :---: | :---: | :---: |
| White-Label Branding & Billing | Full | Read-only brand | Read-only brand |
| UNICEF/WHO LTA Rates (28 dest.) | Read / Lock | Read | **HTTP 403** |
| Subcontractor Agreed Rates | Read / Write | **HTTP 403** | Read (own only) |
| Client Invoices & Payments | Generate / Issue / Confirm | View / Download / Submit Payment | **HTTP 403** |
| Subcontractor Invoices & Payouts | Review / Approve / Pay | **HTTP 403** | Submit / View / Track |
| Gross Margin & Profit | Read | **HTTP 403** | **HTTP 403** |
| 365-Day Delivery Matrix | Read / Write | Read / Verify | Read / Write (own HFs) |
