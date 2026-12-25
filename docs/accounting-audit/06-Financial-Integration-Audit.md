# 06 — Financial Integration Audit (`/var/www/wts`)

This report traces **every financially significant operational event** across `/var/www/wts` from source document to database persistence, cross-module propagation, reporting, and external webhooks—following the mandatory 11-point integration trace defined in Section 4.P of `Comprehensive Accounting System Audit.docx`.

---

## 1. Architectural Diagnosis: Four Fragmented Operational Silos, Zero GL Spine

A healthy enterprise ERP routes every financially relevant operational event through a **single centralized Accounting Engine / Posting Service** into a unified General Ledger (`journal_entries` / `journal_lines`), ensuring sub-ledgers and financial statements always reconcile.

In `/var/www/wts`, there is **NO General Ledger** and **NO centralized accounting engine**. Instead, financial data is split across **four disconnected silos** that duplicate operational facts and silently diverge:

```mermaid
flowchart TD
    subgraph S1["Silo 1: Native Workbooks (workbooks_service.py)"]
        BL["budget_lines (WHO v9_2)"]
        SRL["subcontractor_rate_lines (WAC v1)"]
        WTL["waybill_trip_logs"]
    end

    subgraph S2["Silo 2: Core ERP Billing (erp_service.py)"]
        HF["health_facilities + lta_rates + subcontractor_rates"]
        DD["daily_deliveries"]
        CI["client_invoices + lines"]
        SI["subcontractor_invoices + lines"]
        IP["invoice_payments (Polymorphic, No FK)"]
    end

    subgraph S3["Silo 3: 5-Portal Operations (wts_five_portal_service.py)"]
        WS["water_sources (cost_per_m3_usd ORPHANED)"]
        DT["dispatch_trips (F-04/F-05/F-06)"]
        CAPA["capa_incidents (NO financial hold)"]
        SL["settlement_ledger (client_invoice_id & sub_invoice_id ALWAYS NULL)"]
    end

    subgraph S4["Silo 4: Data Control & Evidence (data_control + document_vault)"]
        OI["operational_items + amendments (NO sync to ERP tables)"]
        DV["document_attachments (Disconnected from PoD & Receipts)"]
    end

    GL["MISSING: Double-Entry General Ledger / CoA / Cashbook / Tax Engine"]

    BL -->|"One-way metadata sync"| HF
    WTL -->|"Rollup (no FK; amend bug triples qty)"| DD
    WTL -.->|"max(wb, dl) incl. Pending"| SRL
    DD -->|"Date overlap only (no FK, incl. deleted)"| CI
    DD -->|"No dup guard, cross-sub theft, incl. Pending"| SI
    CI -->|"Paid total sync (no FOR UPDATE)"| IP
    SI -->|"Paid total sync (no FOR UPDATE)"| IP
    DT -->|"Manual user USD input (no rate lookup!)"| SL
    DT -.->|"DISCONNECTED"| DD
    SL -.->|"DISCONNECTED (FKs NULL)"| CI
    SL -.->|"DISCONNECTED (FKs NULL)"| SI
    WS -.->|"NEVER BILLED / NEVER IN MARGIN"| SL
    CAPA -.->|"NEVER FREEZES PAYOUT"| SL
    OI -.->|"NEVER SYNCS"| CI
    DV -.->|"NEVER CHECKED BY PoD GATE"| SI
    CI -.->|"NO POSTING"| GL
    SI -.->|"NO POSTING"| GL
    IP -.->|"NO POSTING"| GL
    SL -.->|"NO POSTING"| GL
```

---

## 2. End-to-End 11-Point Financial Integration Trace Matrix (§4.P)

| # | Operational Flow & Source Document | Trigger Event / Function (`file:line`) | Dr / Cr GL Accounts | Affected Tables | Amount Calculation | Currency & FX | Branch / Cost Center | Timing & Approval | Duplicate / Event-Loss Risk | Traceability to Source Doc |
|---|---|---|---|---|---|---|---|---|---|---|
| **1** | **Client Contract Budget** (`WHO v9_2 Budget Line`) | `create_v9_budget_line`, `update_v9_budget_line` (`workbooks_service.py:710, 897`) | **NONE** (No GL) | `budget_lines`, `health_facilities` | Float `round()` (`L440-453`); double-rounds `monthly_cost * duration_months` | USD only | `client_id`, `contract_id`, `facility_id` | Immediate; **no budget approval**, **no period lock**, **no audit log** | Duplicate facility names allowed; soft-deleted lines still summed (`L669`) | No link to `client_invoices` or actual budget utilization |
| **2** | **Subcontractor Contract Rate Card** (`WAC v1 Rate Line`) | `upsert_v1_rate_line` (`workbooks_service.py:1219`) | **NONE** (No GL) | `subcontractor_rate_lines`, `subcontractor_rates` | Float `round()` (`L498-511`) | USD only | `subcontractor_id`, `facility_id` | `vendor_admin` immediate; **no period lock** | `earned_usd` uses `max(wb, dl)` counting unverified `Pending` trips (`L1069-1114`) | Unlinked from `subcontractor_invoices` |
| **3** | **Waybill Entry & Receipt Sign-Off** (`Waybill / Delivery Note`) | `create_waybill_trip_log`, `sign_waybill_receipt` (`workbooks_service.py:1674, 1774`) | **NONE** (No GL) | `waybill_trip_logs` → `daily_deliveries` → `subcontractor_rate_lines.earned_usd` | Volume (L) × float rate | USD only | `facility_id`, `subcontractor_id` | `create` checks period lock; **`sign` & `source-confirm` bypass period lock** | No `UNIQUE(waybill_dn_no)`; Excel Step 4 inserts duplicates; amending `daily_delivery` overwrites ALL child waybills (`L2478-2489`) | `daily_delivery_id` has **no FK**; unlinked from `dispatch_trips` |
| **4** | **Daily Delivery Log & Verification** (`Daily Delivery`) | `create_delivery`, `verify_delivery` (`erp_service.py:1568, 1755`) | **NONE** (No GL) | `daily_deliveries` | Volume only | — | `client_id`, `contract_id`, `facility_id`, `subcontractor_id` | Checks `assert_period_open` (fail-open); same `vendor_admin` can create & verify (no SoD); **no idempotency** | Retries create duplicates; `subcontractor_portal` bypasses facility check (`L1608`); Excel overwrites `Verified` rows (`excel_service.py:1759`) | Zero audit log; no FK to `client_invoices` or `subcontractor_invoices` |
| **5** | **Client Receivables Invoicing** (`Client Invoice`) | `generate_client_invoice`, `update_client_invoice_status` (`erp_service.py:1796, 2094`) | **NONE** (No GL Dr AR / Cr Revenue / Cr VAT) | `client_invoices`, `client_invoice_lines` | `qty_m3 * calculate_unit_rate_m3` (ignores `client_unit_rate_usd`, float coercion) + manual `tax_usd`/`vat_or_fee_usd` | Snapshots `fx_rate_to_usd` (today's spot rate, silent fallback to `1.0`) | `client_id`, `contract_id`, `facility_id` | Checks start/end month only (**misses intermediate closed months**); `issue`/`void` **bypass period lock**; budget cap opt-in (`False`) | Date-overlap guard blocks late deliveries unless `is_credit_adjustment=True` (which re-bills positively!); bills soft-deleted deliveries; FE fire-and-forget | Line references `facility_id`, **NOT** underlying `daily_deliveries.id` or `waybill_trip_logs.id`; zero audit log |
| **6** | **Subcontractor Payment Certificate** (`AP Certificate`) | `submit_subcontractor_invoice`, `review_subcontractor_invoice` (`erp_service.py:2131, 2450`) | **NONE** (No GL Dr Haulage COGS / Cr AP / Cr Retention Payable / Cr Advances) | `subcontractor_invoices`, `subcontractor_invoice_lines` | `per_m3` or `per_trip` minus manual `retention`/`penalties`/`advances` (clamped `>=0`, excess lost) | Snapshots current spot FX; no WHT | `subcontractor_id`, `client_id`, `contract_id`, `facility_id` | Start/end month lock only; `review` **bypasses period lock & state machine** (can reject `paid` cert); PoD gate bypassable by caller (`L2154`) | **ZERO duplicate guard** (unlimited re-billing); **cross-subcontractor theft** (`L2190`); bills `Pending` & soft-deleted rows; FE admin certs never POST (`App.tsx:2568`) | No link to `daily_deliveries.id` or `document_attachments`; zero audit log |
| **7** | **AR Receipt & AP Payout** (`Invoice Payment`) | `record_invoice_payment`, `confirm_invoice_payment` (`erp_service.py:2518, 2666`) | **NONE** (No GL Dr/Cr Cash/Bank, AR/AP, FX Gain/Loss) | `invoice_payments`, `client_invoices.paid_usd` or `subcontractor_invoices.paid_usd` | `amount_original / fx_rate_to_usd` rounded to float 2dp; **no realized FX gain/loss** | Spot FX at payment time (no historical lookup); Yemen SANAA/ADEN/wallets | None (no bank/cash ledger updated) | **Completely bypasses period lock**; pays `draft`/`submitted` invoices; same `vendor_admin` records & confirms | **No `FOR UPDATE` lock**; pending payments excluded from cap; `confirm` never re-checks cap; multi-worker idempotency race; `transfer_ref` dup check bypassable | Polymorphic `invoice_id` has **no FK**; receipt uploads bypass Document Vault; zero audit log |
| **8** | **5-Portal Dispatch & Trip Settlement** (`Dispatch Trip` → `Settlement Ledger`) | `verify_subcontractor_payout`, `grant_client_invoice_green_light`, `settle_trip_ar_ap` (`wts_five_portal_service.py:2256-2447`) | **NONE** (No GL; also **disconnected from `client_invoices`/`subcontractor_invoices`/`invoice_payments`**) | `dispatch_trips`, `settlement_ledger` | **Manual raw payload USD inputs** (`L2299, 2355, 2398`); never reads LTA/sub rates; `margin = client - sub` (excludes water cost) | FX params declared in `_upsert_settlement_for_trip` but **never passed by callers**; `amount_usd_equivalent` never updates | `client_id`, `subcontractor_id`, `vendor_bank_account_id`, `subcontractor_bank_account_id` | **ZERO period-lock checks**; sub paid before beneficiary confirm; `vendor_admin` can waive rejected trips; `client_portal` can set arbitrary amount | Overwrites `client_amount_usd` freely on `mark_client_invoiced`; CAPA incidents do NOT freeze settlements | `client_invoice_id` & `subcontractor_invoice_id` **ALWAYS NULL**; allowed settlements not audit-logged |
| **9** | **Water Source Extraction** (`Water Source` / `F-05`) | `create_water_source`, `submit_trip_f04_f05`, `confirm_waybill_source_fill` | **NONE** (No AP bill, no COGS, no GL) | `water_sources`, `dispatch_trips`, `waybill_trip_logs` | `water_sources.cost_per_m3_usd` stored as float, **NEVER multiplied by volume anywhere** | USD only | `source_id`, `governorate` | `confirm_waybill_source_fill` bypasses period lock | Entire cost-of-water payable is silently dropped from financials | No `water_source` owner type in `bank_accounts` (`wts_five_portal_service.py:44`) |
| **10** | **Data Control Item Amendment** (`Operational Item`) | `amend_operational_item`, `decide_pending_amendment` (`data_control_service.py:1765, 1986`) | **NONE** (Also **does NOT sync back to core ERP tables**) | `operational_items`, `amendments`, `access_audit_logs` | `float(Decimal(qty)*Decimal(price))` converted via FX snapshot | Spot FX snapshot | Operational tags only | Checks period lock (fail-open); dual-approval self-bypassable via `supervisor_override_reason` | Optimistic lock `version` enforced, but amended values stay trapped inside `operational_items` | Good JSON diff in `amendments`, but disconnected from invoices/facilities/rates |
| **11** | **Excel Multi-Sheet & Adapter Imports** (`.xlsx` Upload) | `import_deliveries_workbook`, `import_adapter_workbook`, `import_multisheet_workbook` (`excel_service.py:1170, 2859, 3667`) | **NONE** (No GL) | `budget_lines`, `health_facilities`, `subcontractor_rate_lines`, `waybill_trip_logs`, `daily_deliveries`, `dispatch_trips`, `workbook_reconciliation_snapshots` | Float `round()` | USD only | Per-sheet entity FKs | **Bypasses period locks** (delivery import, beneficiary import, multisheet Step 5); **bypasses subcontractor RBAC** (`"subcontractor"` vs `"subcontractor_portal"`); **bypasses all beneficiary QA/seal/single-verify gates** | Overwrites `Verified`/billed rows silently; duplicates waybills on Step 4 re-import; same-day overwrite data loss | `import_deliveries_workbook` writes no audit log; no `amendments` diffs on overwrite |
| **12** | **SaaS Subscription Billing** (`Platform Payment`) | `submit_platform_payment`, `review_platform_payment` (`erp_service.py:2765`, `platform_control_service.py:2137`) | **NONE** (No SaaS AR invoice or platform GL) | `platform_payments`, `platform_subscriptions`, `tenants`, `platform_audit_logs` | Caller-supplied `amount_usd` / FX snapshot — **never checked against `billing_plans` price** | Spot FX snapshot (Yemen SANAA/ADEN/wallets) | `tenant_id` | Atomic `FOR UPDATE` on payment row (`L2158`); RBAC in `main.py` only | Approving `$1` extends subscription 365d; `check_duplicate_payment_reference` leaks cross-tenant (`data_control_service.py:1022`) | Logged to `platform_audit_logs`; no SaaS invoice record or refund workflow |
| **13** | **External Financial Webhooks & Notifications** (`invoice.green_lit`, `settlement.paid`) | `enqueue_webhook_delivery`, `queue_notification_dispatch` (`comms_chat_webhooks_service.py:1035, 1361`) | N/A | `webhook_deliveries`, `comms_dispatch_logs` (uncommitted!) | Arbitrary JSON | — | `tenant_id` | `vendor_admin` only; SSRF fails open on DNS error | **100% SIMULATED & UNWIRED**: Zero financial services invoke webhooks; zero HTTP transport; zero transactional outbox/retry worker/DLQ consumer; missing `commit()` | Dead records; financial events are never emitted reliably |

---

## 3. Summary of Critical Integration Failures

1. **Three Conflicting Operational Truths for Water Volume:** Deliveries are recorded independently in `daily_deliveries`, `dispatch_trips`, and `waybill_trip_logs`. `dispatch_trips` never syncs to `daily_deliveries`; `waybill_trip_logs.daily_delivery_id` lacks a foreign key; and `get_waybill_invoice_reconciliation` (`data_control_service.py:2594`) literally ignores `dispatch_trips` whenever `daily_deliveries > 0`!
2. **Two Conflicting Truths for AR & AP Balances:** `settlement_ledger` tracks trip-level `client_amount_usd`, `subcontractor_amount_usd`, and `paid` statuses completely independently from `client_invoices`, `subcontractor_invoices`, and `invoice_payments`. Neither system reads or updates the other.
3. **Orphaned Data Control Silo:** `operational_items` (`data_control_service.py`) implements versioning, soft-delete, and dual-approval amendments—the strongest governance controls in the codebase—but it is a standalone shadow table whose edits never propagate to `client_invoices`, `subcontractor_invoices`, `health_facilities`, or `lta_rates`.
4. **Disconnected Evidence Vault:** `document_attachments` stores verified PODs and certificates, yet `erp_service.py` only inspects boolean `daily_deliveries.pod_signed` (never verifying an attached POD exists), and payment receipt uploads (`data_control_service.py:1058`) bypass the Document Vault completely.
5. **Zero Event-Driven Reliability:** There is no Transactional Outbox table, no message broker/consumer, no background job scheduler (leaving `auto_lock_accounting_months`, subscription expiration, and webhook retries completely dead), and zero GL posting hooks.
