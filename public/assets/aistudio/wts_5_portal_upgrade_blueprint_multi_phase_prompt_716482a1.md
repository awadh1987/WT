# Water Trucking System (WTS) SaaS ERP — 5-Portal Upgrade Blueprint

> **Purpose:** Complete, ready-to-run **4-Phase Prompt Sequence** for upgrading the `water-trucking-multi-tenant-saas-erp` repository in Google AI Studio from 3 portals to a full **5-Portal Multi-Tenant Architecture** with **strict party-isolation firewalls**.
>
> **Core Architecture Rule:** Keep the entire architecture **100% client-agnostic and vendor-agnostic**. Do NOT hardcode `"WHO"`, `"UNICEF"`, `"WFP"`, or `"WAC"` into table names, column names, route paths, or core business logic. They must be modeled dynamically as tenant/entity data.

---

## 1. Architectural Overview & Strict Information Firewalls

The **Prime Vendor Control Plane** acts as the central orchestration engine and **blind relay** connecting all four surrounding portals. Parties **cannot** see or interact with each other outside their strictly authorized lanes:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                     1. PRIME VENDOR CONTROL PLANE                       │
│  (Global Admin: Manages ALL Portals, Users, LTAs, Dispatch, QC, AR/AP)  │
└──────┬─────────────────────┬─────────────────────┬──────────────────────┘
       │                     │                     │
       ▼                     ▼                     ▼
┌──────────────┐     ┌──────────────────┐   ┌───────────────────────┐
│ 2. WATER     │     │ 3. SUBCONTRACTOR │   │ 4. CLIENT / DONOR     │
│    SOURCES   │     │    PORTAL        │   │    PORTAL             │
│    PORTAL    │     │  ⛔ NO Client    │   │  ⛔ NO Subcontractor  │
│  ⛔ NO Client│     │     Data/Pricing │   │     Names/Rates/Costs │
│  ⛔ NO Sub   │     │  (Sees Vendor &  │   │  ✅ Can provision     │
│     Rates    │     │   Assigned Jobs) │   │     Beneficiary users │
└──────────────┘     └────────┬─────────┘   └──────────┬────────────┘
                              │                        │
                              ▼ (Delivery Only)        ▼ (Full Visibility)
                     ┌───────────────────────────────┐
                     │ 5. BENEFICIARY (END USER)     │
                     │    PORTAL                     │
                     │  (Sees Client & Vendor Only)  │
                     │  ⛔ NO Subcontractor/Cost Info│
                     └───────────────────────────────┘
```

### Mandatory Visibility & Access Matrix (Zero-Knowledge Firewall)

| Portal / Role | Can See | Strictly BLOCKED From Seeing (API + UI + Exports) | User Provisioning Rights |
| :--- | :--- | :--- | :--- |
| **1. Prime Vendor (`vendor_admin`)** | **Everything** across all 5 portals: Clients, LTAs, Water Sources, Subcontractors, Beneficiaries, margins, CAPAs, AR/AP bank ledgers | None (Global Tenant Admin) | Can create, suspend, and manage **all users across all 5 portals** |
| **2. Client / Donor (`client_portal`)** | Prime Vendor, their own LTA contracts/rates, **approved** water source test certificates (masked or anonymized owner cost), their own **Beneficiaries (End Users)**, delivery logs, invoices (`F-09`) | **Zero Subcontractor Visibility:** No subcontractor names, vendor codes, tanker ownership, driver-company links, subcontractor rates, margins, or AP payouts | Can create & manage users for **their own Client staff** AND **their own Beneficiaries (End Users)** |
| **3. Subcontractor (`subcontractor_portal`)** | Prime Vendor, their own fleet/drivers, assigned **dispatch jobs** (generic site code, GPS/location, target volume, water source pickup point), their own **cost rates & payouts** | **Zero Client Visibility:** No Client/Donor name, logo, LTA contract ref, client unit rate, revenue, margin, or unrelated beneficiaries | Can manage **their own drivers/field staff** (subject to Vendor approval) |
| **4. Water Source (`water_source_portal`)** | Prime Vendor, their own well profile/permits, filling schedules, lab test status (`approved`/`rejected`), extraction meter logs | **Zero Client & Subcontractor Commercial Visibility:** No Client identity, no LTA pricing, no Subcontractor rates/margins | Can manage their own well gate operators |
| **5. Beneficiary / End User (`beneficiary_portal`)** | Prime Vendor, their sponsoring Client/Donor, scheduled delivery ETAs, tanker plate (anonymized as Vendor Fleet), seal IDs, FRC/turbidity checks, receipt confirmation | **Zero Subcontractor & Financial Visibility:** No subcontractor identity, no unit rates, no invoice totals, no other beneficiaries | Read/confirm/report only (provisioned by Vendor **or** their sponsoring Client) |

---

## 2. Additional Enterprise Recommendations Included

Beyond strict party isolation, this blueprint adds:

1. **Server-Side DTO Projection (Anti-Leak Guarantee):** Never rely on hiding columns in React. FastAPI endpoints must return **role-specific response schemas (DTOs)** so `subcontractor_id`, `client_id`, `cost_rate_usd`, and `client_unit_rate_usd` are physically stripped before JSON leaves the server.
2. **Scoped Waybill & Identifier Masking:** Generate separate reference codes where needed (`vendor_trip_ref` for Clients/Beneficiaries vs. `dispatch_job_no` for Subcontractors) so PDFs, Excel exports, and filenames never leak the hidden party's name.
3. **White-Label Document Rendering (`F-01` to `F-09`):** Client-facing PDFs/exports (`F-08`, `F-09`) display **only** Prime Vendor + Client branding (never Subcontractor). Subcontractor work orders/certificates display **only** Prime Vendor + Subcontractor branding (never Client).
4. **Hard Compliance Gates:**
   - Unapproved `water_sources` cannot be dispatched.
   - Expired quarterly tanker inspections (`F-01`) or overdue sterilizations block dispatch.
   - **SOP-01 Chlorination Calculator:** Auto-computes required chlorine dosage (`65%` calcium hypochlorite, `70% / 55%` powder, `33g / 1.67g` tablets, `1% OWM` solution) and tracks the mandatory `30-minute` contact time.
   - **Tamper-Evident Seal Chain-of-Custody:** Top Hatch + Discharge Valve Seal IDs logged at source (`F-05`) and verified at delivery (`F-06`).
   - **PoD & Green-Light Gates:** Subcontractor payouts require verified proof; Client invoices require Beneficiary Confirmation + Client Green Light.
5. **Auto-CAPA & 25% Backup Fleet Tracking:** Out-of-spec FRC (`< 0.2` or `> 0.5 mg/L`), turbidity (`>= 5 NTU`), broken seals, or rejections automatically open a `CAPA` ticket (`<= 48h` closure SLA) and isolate the tanker/source until re-tested.
6. **Security Audit Log (`access_audit_logs`):** Log every user creation (including Client-provisioned Beneficiary accounts), role switch, export download, and blocked cross-party access attempt (`403 Forbidden`).

---

## PHASE 1: 5-Portal Data Model, RBAC, Party Firewalls & User Provisioning

**Copy & paste this prompt into Google AI Studio:**

```
# PHASE 1: Upgrade WTS Backend Schema, RBAC & Strict Party-Isolation Firewalls

We are upgrading the Water Trucking Multi-Tenant SaaS ERP (WTS) to a 5-portal architecture where the **Prime Vendor** is the central orchestration engine and **strict zero-knowledge party isolation** is enforced across all portals.

**Critical Rules:**
1. Keep the entire architecture 100% client-agnostic and vendor-agnostic. Do NOT hardcode "WHO", "UNICEF", or "WAC" into table names, column names, route paths, or core business logic.
2. Enforce strict visibility boundaries:
   - **Vendor (`vendor_admin`)** has FULL control over all 5 portals, all relationships, and all users across every portal.
   - **Client (`client_portal`)** can ONLY see/deal with the Prime Vendor and their own Beneficiaries (End Users). Clients must NEVER see subcontractor names, IDs, rates, costs, margins, or AP payouts.
   - **Subcontractor (`subcontractor_portal`)** can ONLY see/deal with the Prime Vendor and their assigned delivery jobs (location/site code, target volume, pickup source). Subcontractors must NEVER see Client/Donor names, IDs, logos, LTA refs, client unit rates, revenue, or margins.
   - **Water Source (`water_source_portal`)** can ONLY see their own wells, lab certificates, and extraction logs (no Client names or commercial pricing).
   - **Beneficiary (`beneficiary_portal`)** can ONLY see deliveries assigned to their own facility, the Prime Vendor, and their sponsoring Client (no Subcontractor info or financial pricing).
3. **Hierarchical User Provisioning:**
   - `vendor_admin` can create/edit/disable users in ALL 5 portals.
   - `client_portal` admins can create/edit/disable users for their **own Client organization** AND for their **own Beneficiaries (`beneficiary_portal`)**, strictly scoped to `client_id`.

## 1. Expand Roles, User Scoping & Audit Schema
Update `backend/auth.py`, `backend/tenant_schema.sql`, and `src/types/erp.ts`:
- Roles: `vendor_admin`, `water_source_portal`, `subcontractor_portal`, `client_portal`, `beneficiary_portal`.
- Add scope foreign keys on `users`: `tenant_id`, `vendor_id`, `client_id` (nullable), `subcontractor_id` (nullable), `source_id` (nullable), `beneficiary_id` (nullable), `created_by_user_id`.
- Add `access_audit_logs` table to record user provisioning events (especially Client-created Beneficiary accounts), exports, and denied cross-party access attempts.

## 2. Add Normalized Operational Tables (`backend/tenant_schema.sql`)
Preserve all existing Phase 2 tables and tests, and add:
- `water_sources`: `id`, `tenant_id`, `vendor_id`, `name`, `code`, `governorate`, `district`, `gps_lat`, `gps_lng`, `owner_name`, `owner_phone`, `authority_approval_no`, `daily_capacity_m3`, `cost_per_m3_usd`, `approval_status` (`pending_test` | `pending_client_approval` | `approved` | `suspended` | `rejected`), `is_backup`, `created_at`
- `water_quality_tests`: `id`, `source_id`, `client_id`, `contract_id`, `test_type` (`baseline` | `periodic` | `incident_retest`), `ph`, `turbidity_ntu`, `frc_mg_l`, `tds`, `fecal_coliform_cfu`, `lab_name`, `certificate_ref`, `submitted_by_vendor_id`, `client_approval_status` (`pending` | `approved` | `rejected`), `client_approved_by`, `client_approved_at`, `expires_at`
- `fleet_tankers`: `id`, `subcontractor_id`, `plate_no`, `internal_code`, `capacity_m3`, `tank_material`, `is_backup_fleet`, `last_sterilization_date`, `next_sterilization_due`, `quarterly_f01_status` (`pass` | `fail` | `expired`), `quarterly_f01_due`, `active`
- `monthly_plans`: `id`, `client_id`, `contract_id`, `beneficiary_id`, `month_yyyy_mm`, `target_liters`, `approved_source_id`, `assigned_subcontractor_id`, `status`
- `dispatch_trips` (with separate `client_waybill_ref` and `sub_job_ref` so party identifiers never leak):
  - `id`, `client_waybill_ref`, `sub_job_ref`, `plan_id`, `source_id`, `subcontractor_id`, `tanker_id`, `beneficiary_id`, `client_id`, `driver_name`, `driver_phone`
  - **F-04 Readiness:** `f04_ok`, `f04_checked_at`
  - **F-05 Filling & Chlorination:** `volume_loaded_l`, `chlorine_method`, `chlorine_dosage_g`, `contact_time_minutes`, `source_frc_mg_l`, `source_turbidity_ntu`, `top_hatch_seal_id`, `discharge_valve_seal_id`, `departed_at`
  - **F-06 Delivery & Beneficiary Verification:** `arrived_at`, `seals_intact`, `delivery_frc_mg_l`, `delivery_turbidity_ntu`, `taste_ok`, `visual_ok`, `smell_ok`, `volume_received_l`, `beneficiary_status` (`pending` | `confirmed` | `rejected`), `beneficiary_confirmed_at`, `beneficiary_notes`
  - **Status:** `scheduled` | `loading` | `in_transit` | `delivered_pending_sub_proof` | `delivered_pending_beneficiary` | `confirmed` | `rejected`
- `capa_incidents`: `id`, `trip_id`, `source_id`, `tanker_id`, `incident_type`, `severity`, `sla_hours`, `root_cause`, `corrective_action`, `status`, `due_at`, `closed_at`
- `bank_accounts` & `settlement_ledger`:
  - Vendor bank accounts (AR from Clients) and Subcontractor bank accounts (AP from Vendor)
  - Track `client_invoice_green_light` (`locked` | `green_lit` | `invoiced` | `paid`) and `subcontractor_payout_status` (`pending_proof` | `verified` | `paid`)

## 3. Verification
Update backend tests and run all existing Python + TypeScript tests to confirm zero regressions. Do NOT modify UI components in this phase.
```

---

## PHASE 2: Server-Side DTO Firewalls, Compliance Gates & API Endpoints

**Copy & paste this prompt after Phase 1 is complete:**

```
# PHASE 2: Implement Zero-Knowledge DTO Firewalls, Workflow Engine & APIs

Building on Phase 1, implement the business logic and REST API endpoints in `backend/erp_service.py` and `backend/main.py` with **strict server-side data projection**.

## 1. Zero-Knowledge API Response Projectors (CRITICAL)
NEVER rely on frontend hiding. Create explicit Pydantic/dict serializers per role:
- `project_trip_for_client(trip)`: includes `client_waybill_ref`, `beneficiary_id`, `volume_received_l`, `delivery_frc_mg_l`, `delivery_turbidity_ntu`, `seals_intact`, `beneficiary_status`, `client_unit_rate_usd`, and masks the carrier as `"Vendor Fleet"`. MUST STRIP `subcontractor_id`, `subcontractor_name`, `sub_job_ref`, `cost_rate_usd`, and `margin_usd`.
- `project_trip_for_subcontractor(trip)`: includes `sub_job_ref`, `source_id`, generic delivery drop-point code/address/coordinates, `volume_loaded_l`, `cost_rate_usd`, `subcontractor_payout_status`. MUST STRIP `client_id`, `client_name`, `contract_id`, `client_waybill_ref`, `client_unit_rate_usd`, `client_invoice_green_light`, and `margin_usd`.
- `project_trip_for_beneficiary(trip)`: includes ETA, `client_waybill_ref`, tanker plate (anonymized as Vendor Fleet), seal IDs, quality test inputs, confirmation status. MUST STRIP all subcontractor identities and ALL pricing/financial fields.
- Return `403 Forbidden` and write to `access_audit_logs` on any unauthorized cross-scope request (e.g., Client A requesting Client B's beneficiary, Subcontractor requesting `/api/clients`, Client requesting `/api/subcontractors`).

## 2. Hierarchical User Management Endpoints
- `POST /api/users`:
  - `vendor_admin` can create users for ANY role/portal in their tenant.
  - `client_portal` admin can create `beneficiary_portal` users ONLY for beneficiaries where `beneficiary.client_id == current_user.client_id` (reject with `403` otherwise).
  - Subcontractors, Water Sources, and Beneficiaries cannot create Client or Vendor accounts.

## 3. End-to-End State Machine & Hard Compliance Gates
1. **LTA -> Water Source Testing -> Client Approval Gate:**
   - Only `water_quality_tests` with `client_approval_status == 'approved'` unlock a source for `monthly_plans` and `dispatch_trips`.
2. **Fleet Readiness & Chlorination Calculator (SOP-01):**
   - Block dispatch if `fleet_tankers.quarterly_f01_status != 'pass'` or sterilization is overdue.
   - Expose `/api/chlorination/calculate` (65% calcium hypochlorite, 70%/55% powder, 33g/1.67g tablets, 1% OWM solution, 30-min contact time).
3. **Subcontractor Delivery Proof -> Vendor Verification -> Subcontractor Payout:**
   - Subcontractor submits delivery proof (F-05 + F-06 + Waybill) -> Vendor verifies -> triggers payout to Subcontractor's registered `bank_accounts` record.
4. **Beneficiary Confirmation -> Client Green Light -> Vendor Invoice & Payment:**
   - Beneficiary confirms receipt (`seals_intact`, taste, visual, smell, FRC `0.2-0.5 mg/L`, turbidity `< 5 NTU`, received volume).
   - Client grants **Green Light for Invoicing** (`client_invoice_green_light = 'green_lit'`).
   - Only green-lit deliveries can roll into an official Client Invoice (`F-09`).
5. **Auto-CAPA & Flash Incident Escalation:**
   - Rejections, broken seals, FRC outside `0.2-0.5 mg/L`, or turbidity `>= 5 NTU` automatically open a `capa_incidents` ticket (`sla_hours = 48`).

## 4. Verification
Add negative security tests proving:
- Client API payloads contain zero subcontractor keys/values.
- Subcontractor API payloads contain zero client keys/values.
- Client can provision a Beneficiary user for their own facility, and receives `403` when attempting it for another Client's facility.
- All compliance gates block invalid actions and all tests pass.
```

---

## PHASE 3: Upgrade Landing Page & Build All 5 Isolated Portal UIs

**Copy & paste this prompt after Phase 2 is complete:**

```
# PHASE 3: Upgrade Landing Page & Build All 5 Isolated Portal Control Planes

Update `src/App.tsx` and `src/components/` so the landing page displays **5 clean portal cards** matching the existing dark theme:
1. **Vendor Control Plane** (Global Admin — core engine)
2. **Water Sources Portal**
3. **Subcontractor Portal**
4. **Client Portal**
5. **Beneficiary (End User) Portal**

## Required Views & Isolation Rules per Portal
- **Vendor Control Plane (`VendorControlPlane.tsx`):**
  - Executive KPIs (Contracted vs. Delivered L, Active Sources, 25% Backup Fleet Status, FRC Compliance %, Open CAPAs, AR from Clients vs. AP to Subcontractors, Gross Margin)
  - Global Relationship Pipeline view (`Client LTA -> Water Source Test -> Subcontractor Dispatch -> Beneficiary Confirmation -> Client Green Light -> Bank Settlements`)
  - **Unified User & Portal Admin:** Create, edit, suspend, and assign users across **all 5 portals**.
  - Tabs: Clients & LTAs, Water Sources, Subcontractors & Bank Payouts, Beneficiaries, Monthly Plans, Flash Incidents & CAPA, Official Invoices (F-09), Security Audit Log.
- **Client Portal (`ClientPortal.tsx`):**
  - Strictly NO mention of subcontractors, subcontractor costs, or margins anywhere in the UI.
  - Manage LTAs/rates, **Beneficiaries (End Users)** list, and a **"Manage Beneficiary Users"** modal allowing the Client to issue/revoke login accounts for their own Beneficiaries.
  - **Water Source Lab Approval Queue** (Approve / Reject Vendor-submitted tests).
  - Monthly Plan vs. Actual Achievement dashboard (`F-08`) & QA/QC compliance metrics.
  - **Invoice Green-Light Queue** (review Beneficiary-confirmed deliveries -> click "Grant Green Light to Invoice") & AR payment status.
- **Subcontractor Portal (`SubcontractorPortal.tsx`):**
  - Strictly NO mention of Client/Donor names, logos, LTA refs, or client unit rates anywhere in the UI.
  - Fleet tankers registry with `F-01` quarterly inspection & sterilization due-date alerts.
  - Assigned **Vendor Dispatch Jobs** (using generic drop-point codes & `sub_job_ref`).
  - Digital `F-04` readiness checklist + `F-05` filling/chlorination calculator + seal ID entry.
  - Submit Delivery Proof (`F-06`) to Vendor and track payouts to Subcontractor bank account.
- **Water Sources Portal (`WaterSourcePortal.tsx`):**
  - Manage well profiles, National Water Authority approval docs, daily capacity (`m3`), baseline/periodic lab certs, and source gate extraction logs (`F-05`). No Client or commercial rate exposure.
- **Beneficiary (End User) Portal (`BeneficiaryPortal.tsx`):**
  - Mobile-friendly interface for Health Facilities / IDP Camps.
  - View incoming deliveries from the Prime Vendor (plate, seal IDs, ETA) — NO subcontractor names or financial data.
  - **Confirm Receipt / Reject Form** (seal integrity, taste, visual, smell, FRC, turbidity, received volume, remarks/complaints).
  - Delivery history & monthly fulfillment progress bar.

Ensure clean TypeScript types, responsive mobile layouts for field users, and passing `npm run build`.
```

---

## PHASE 4: White-Label Forms (`F-01`–`F-09`), Masked Exports & Full Verification

**Copy & paste this prompt after Phase 3 is complete:**

```
# PHASE 4: White-Label Forms (F-01 to F-09), Masked Excel Exports & Security Audit

Integrate printable/exportable operational forms and Excel round-trip syncing while strictly preserving party isolation:
1. **Role-Scoped Forms (`F-01` to `F-09`):**
   - Client-facing exports (`F-08` Achievement Mapping, `F-09` Official Invoice) MUST show only **Prime Vendor + Client** branding and `client_waybill_ref` — NEVER Subcontractor details or internal margins.
   - Subcontractor-facing work orders & payout certificates MUST show only **Prime Vendor + Subcontractor** branding and `sub_job_ref` — NEVER Client/Donor names, logos, or LTA refs.
   - Vendor Control Plane can view the unified audit trail linking both sides.
2. Update `backend/excel_service.py` and `src/components/ExcelRoundTripModal.tsx` so exported `.xlsx` workbooks automatically apply the current user's role-projection filter (zero data leaks in Excel sheets or filenames).
3. Add a **Demo Walkthrough Switcher** in the header/sidebar to test the entire loop AND visually verify the information firewall across all 5 portals (e.g., confirm Client sees zero Subcontractor info, confirm Subcontractor sees zero Client info, test Client issuing a Beneficiary user account, and test Vendor global control).

Run all Python tests, TypeScript tests, and production build checks to verify zero errors.
```