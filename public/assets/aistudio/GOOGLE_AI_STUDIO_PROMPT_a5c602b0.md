# Google AI Studio Multi-Phase Build Prompt — Multi-Tenant Water Trucking SaaS ERP

Build a complete, production-ready, **white-labeled multi-tenant SaaS Water Trucking ERP** using **Python (FastAPI)** and **PostgreSQL with isolated databases per tenant**, **subdomain-isolated home landing pages**, **Client Invoicing**, **Subcontractor Invoicing**, and **Billing Gates & Payment Methods**, modeled on the two attached Excel workbooks:
1. `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx` (Client / WHO Yemen LTA Billing & 365-Day Log)
2. `WAC_Subcontractor_Water_Trucking_Template-v1.xlsx` (Subcontractor Rate Card, 365-Day Log & Waybill Compliance)

**Execution Rule:** Execute strictly **one phase at a time**. At the end of each phase, summarize what was built, list verification checks passed, and wait for approval before moving to the next phase.

---

## Global Architecture & Constraints
- **Backend:** Python 3.11+, FastAPI, SQLAlchemy 2.0 (dynamic per-tenant engine pool), Alembic, Pydantic v2, PostgreSQL 16, Redis 7, `openpyxl`.
- **Frontend:** React 18, TypeScript, Vite, Tailwind CSS (dark enterprise theme default with dynamic per-tenant white-label CSS variables), Recharts.
- **Database-per-Tenant Isolation:**
  - Control Plane DB (`wac_platform_master`): stores `tenants`, `super_admins`, `billing_plans`, `platform_invoices`, and `payment_methods`.
  - Data Plane DBs (`tenant_<slug>`): each tenant gets a dedicated PostgreSQL database provisioned by `backend/tenant_provisioner.py`. Zero shared business tables across tenants.
- **Subdomain-Isolated Home Landing Page:**
  - Root host (`water-erp.online`): SaaS platform marketing, pricing tiers, onboarding, and `super_admin` login.
  - Tenant subdomain (`<slug>.water-erp.online`, e.g., `wac-ye.water-erp.online`): strictly isolated to that tenant's white-label brand, logo, favicon, colors, and portal entry buttons (**Admin**, **Client Portal**, **Subcontractor Portal**).
- **Host-Bound Sessions & RBAC:** JWT/cookies bound to exact `Host` and `tenant_id` (`HTTP 403` on mismatch).
- **UI Standard:** Every customizable form and dropdown (payment methods, bank names, hubs, road types, billing cycles) must include an **`"Other"`** option that reveals a custom text input.

---

## Phase 1: Control Plane, Tenant DB Schema & Provisioning
1. Create `backend/master_schema.sql` with:
   - `tenants` (`id`, `slug`, `subdomain`, `custom_domain`, `db_name`, `org_name`, `logo_url`, `favicon_url`, `brand_primary`, `brand_secondary`, `brand_accent`, `email_footer`, `invoice_header_text`, `currency_code`, `plan_tier`, `subscription_status` [`trial`, `active`, `past_due`, `suspended`], `is_active`).
   - `billing_plans` (`id`, `code`, `name`, `monthly_price_usd`, `max_facilities`, `max_subcontractors`, `features_json`).
   - `platform_subscriptions` (`id`, `tenant_id`, `plan_id`, `status`, `current_period_start`, `current_period_end`, `grace_period_ends_at`).
   - `platform_payments` (`id`, `tenant_id`, `amount_usd`, `payment_method`, `payment_ref`, `receipt_url`, `status` [`pending`, `verified`, `rejected`], `verified_by`, `verified_at`).
2. Create `backend/tenant_schema.sql` with:
   - `users` (`id`, `email`, `password_hash`, `full_name`, `role` [`wac_admin`, `client_who`, `subcontractor`], `org_name`, `is_active`).
   - `tenant_branding` (`id`, `display_name`, `logo_url`, `favicon_url`, `primary_color`, `secondary_color`, `accent_color`, `dark_mode_default`, `invoice_prefix_client`, `invoice_prefix_sub`, `tax_id`, `bank_details_json`, `footer_text`, `support_email`, `support_phone`).
   - `lta_rates` (seeded with all 28 destinations from `Annex D - BAFO WAC.pdf` / `LRPS-9176019`, valid until `2028-06-20`, `is_locked = TRUE`).
   - `health_facilities`, `subcontractor_rates`, `daily_deliveries` (365-day log + Waybill/DN + FRC chlorine mg/L + tanker cleanliness + WHO verification status).
   - **Client Invoicing:** `client_invoices` (`id`, `invoice_no`, `client_name`, `period_start`, `period_end`, `total_liters`, `total_m3`, `subtotal_usd`, `tax_usd`, `total_usd`, `paid_usd`, `status` [`draft`, `issued`, `partially_paid`, `paid`, `overdue`, `void`], `due_date`, `pdf_url`) and `client_invoice_lines` (`invoice_id`, `facility_id`, `qty_m3`, `unit_rate_m3`, `line_total_usd`).
   - **Subcontractor Invoicing:** `subcontractor_invoices` (`id`, `invoice_no`, `subcontractor_id`, `period_start`, `period_end`, `total_liters`, `total_m3`, `total_usd`, `paid_usd`, `status` [`draft`, `submitted`, `approved`, `partially_paid`, `paid`, `rejected`], `due_date`, `waybill_bundle_url`) and `subcontractor_invoice_lines`.
   - **Payments Ledger (Inside Tenant):** `invoice_payments` (`id`, `invoice_type` [`client`, `subcontractor`], `invoice_id`, `amount_usd`, `payment_method` [`bank_transfer`, `kuraimi`, `cash`, `cheque`, `wire_usd`, `other`], `payment_method_other`, `reference_no`, `receipt_url`, `paid_at`, `recorded_by`, `status` [`pending`, `confirmed`, `rejected`]).
3. Update `backend/tenant_provisioner.py` to create `tenant_<slug>`, apply `tenant_schema.sql`, and seed initial branding + default Admin user.
4. **Verification Gate:** Boot `docker compose up -d`, run `tenant_provisioner.py wac-ye "Alwehda Alarabia Oil Services Co Ltd" wac-ye.water-erp.online`, and verify both DBs exist and are isolated.

---

## Phase 2: FastAPI Backend, Billing Gate, Invoicing & RBAC Isolation
1. Implement `TenantMiddleware` using `backend/tenant_manager.py`:
   - Resolve `Host` / `X-Forwarded-Host` -> lookup in `wac_platform_master` (Redis cached) -> bind isolated SQLAlchemy session to `tenant_<slug>`.
2. Implement **Billing Gate Middleware (`billing_gate.py`)**:
   - Check tenant `subscription_status` from `wac_platform_master`.
   - If `suspended` or `past_due` past grace period: allow **read-only** access (`GET`) and `/api/billing/*` + `/api/auth/*`, and return **HTTP 402 Payment Required** on write/mutation endpoints (`POST`/`PUT`/`PATCH`/`DELETE`) for deliveries, invoicing, and facility creation.
3. Implement **White-Label Branding Endpoints**:
   - `GET /api/public/tenant-info`: returns active subdomain's logo, favicon, colors, org name, and portal links (never other tenants).
   - `PUT /api/admin/branding`: upload/update logo, favicon, colors, invoice prefixes, tax ID, bank details, and email/PDF footer text.
4. Implement **Strict RBAC Portal Endpoints**:
   - **Admin (`/api/admin/*`):** Full CRUD for facilities, LTA rates, subcontractor rates, gross margin analytics, Client Invoices (generate from **Verified** deliveries, issue, mark paid), Subcontractor Invoices (review, approve, pay), and payment recording.
   - **Client Portal (`/api/client/*`):** View contracted facilities, verify daily deliveries, view/download **Client Invoices**, and submit payment receipts (`bank_transfer`, `kuraimi`, `wire_usd`, `cheque`, `cash`, `other`). **HTTP 403** on any subcontractor rate, subcontractor invoice, or margin endpoint.
   - **Subcontractor Portal (`/api/subcontractor/*`):** Enter daily deliveries (365-day matrix), submit Waybill/FRC compliance logs, **submit Subcontractor Invoices** from delivered volume, and track payout status. **HTTP 403** on any UNICEF/WHO LTA rate or client invoice endpoint.
5. **Verification Gate:** Run Pytest suite verifying cross-tenant DB isolation, HTTP 403 RBAC guards, and HTTP 402 billing gate enforcement.

---

## Phase 3: React + TypeScript White-Label Frontend & Portals
1. **Dynamic White-Label Theme Engine:** On app boot, call `GET /api/public/tenant-info` to inject CSS variables (`--brand-primary`, `--brand-secondary`, `--brand-accent`), update `document.title`, and swap the browser tab favicon dynamically per tenant subdomain.
2. **Subdomain-Isolated Home Landing Page (`/`):**
   - Root host renders SaaS marketing + pricing plans + tenant onboarding.
   - Tenant subdomain renders ONLY that tenant's branded dark-theme portal launcher (Admin / Client / Subcontractor).
3. **Executive Dashboard:** KPI cards (Contracted Budget USD, Delivered USD, Invoiced USD, Paid USD, Outstanding Balance USD, Margin USD [Admin only]) + Recharts bar charts.
4. **Interactive 365-Day Delivery Matrix:** Horizontal scrollable grid (`Day 1` to `Day 365`) with grouped Month, ISO Week (`W1`–`W53`), Date, and Day headers (**Fri–Sat** shaded as Yemen weekend), green highlight for quantities `> 0`, inline editing, and WHO verification status badges.
5. **Client Invoicing & Subcontractor Invoicing Modules:**
   - One-click **Generate Invoice from Verified Deliveries** (by date range / month / quarter).
   - White-labeled **Invoice Preview & Print/PDF Layout** displaying the tenant's logo, bank details, tax ID, invoice prefix, line items, and payment status badge.
   - **Payment Recording Modal** supporting `Bank Transfer`, `Al-Kuraimi`, `Wire (USD)`, `Cash`, `Cheque`, and `Other` (custom text input) with receipt upload.
6. **Billing Gate Banner & Subscription Page (`/admin/billing`):** Clear banner when tenant is `past_due`/`suspended` showing plan tiers, active limits, and payment submission form.
7. **Verification Gate:** Run `tsc --noEmit` and `vite build` with zero errors.

---

## Phase 4: Excel Round-Trip, Deployment & Final Audit
1. Implement `openpyxl` import/export matching both `WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx` and `WAC_Subcontractor_Water_Trucking_Template-v1.xlsx`.
2. Finalize `docker-compose.yml` and `deploy/nginx.conf` for wildcard subdomain routing (`*.water-erp.online`).
3. Verify zero-leakage between `tenant_wac_ye` and a second test tenant (`tenant_demo`), test invoice generation end-to-end, and deliver deployment instructions.
