export interface SchemaColumn {
  name: string;
  type: string;
  constraints: string;
}

export interface SchemaTable {
  name: string;
  purpose: string;
  columns: SchemaColumn[];
}

export interface LtaRateRow {
  id: number;
  clientId?: string;
  contractId?: string;
  rateCode?: string;
  hubFo: string;
  governorate?: string;
  district?: string;
  destination: string;
  distanceBandKm?: string;
  truckCapacityM3?: number;
  lookupKey: string;
  clientUnitRateUsd?: number;
  waterCostM3: number;
  asphaltKmRate: number;
  nonAsphaltKmRate: number;
  pumpyKmRate: number;
  ltaRef: string;
  effectiveDate?: string;
  validUntil: string;
  isLocked: boolean;
}

export interface BillingPlan {
  code: 'starter' | 'pro' | 'enterprise';
  name: string;
  audience: string;
  monthlyPriceUsd: number;
  maxFacilities: number;
  maxSubcontractors: number;
  customDomain: boolean;
}

export interface ProvisionedTenant {
  slug: string;
  orgName: string;
  subdomain: string;
  dbName: string;
  planCode: string;
  billingCycle: string;
  subscriptionStatus: 'active' | 'trial' | 'past_due' | 'suspended';
  brandPrimary: string;
  brandSecondary: string;
  brandAccent: string;
  adminEmail: string;
  ltaRatesSeeded: number;
}

export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
export const ROOT_DOMAIN = 'wts-ye.online';

export function validateTenantSlug(raw: string): { valid: boolean; normalized: string; error?: string } {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { valid: false, normalized, error: 'Tenant slug is required.' };
  }
  if (!SLUG_REGEX.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: 'Use 3–50 lowercase letters, numbers, or hyphens (start and end with a letter or number).',
    };
  }
  return { valid: true, normalized };
}

export function deriveTenantDbName(slug: string): string {
  const check = validateTenantSlug(slug);
  if (!check.valid) {
    throw new Error(check.error ?? 'Invalid tenant slug');
  }
  return `tenant_${check.normalized.replace(/-/g, '_')}`;
}

export function buildProvisionerCliCommand(params: {
  slug: string;
  orgName: string;
  subdomain: string;
  planCode: string;
  billingCycle: string;
  billingCycleOther?: string;
}): string {
  const safeOrg = params.orgName.replace(/"/g, '\\"');
  const parts = [
    'python3 backend/tenant_provisioner.py',
    params.slug,
    `"${safeOrg}"`,
    params.subdomain,
    `--plan ${params.planCode}`,
    `--billing-cycle ${params.billingCycle}`,
  ];
  if (params.billingCycle === 'other' && params.billingCycleOther?.trim()) {
    parts.push(`--billing-cycle-other "${params.billingCycleOther.trim().replace(/"/g, '\\"')}"`);
  }
  return parts.join(' ');
}

export const BILLING_PLANS: BillingPlan[] = [
  {
    code: 'starter',
    name: 'Starter',
    audience: 'For early-stage operators',
    monthlyPriceUsd: 49,
    maxFacilities: 10,
    maxSubcontractors: 5,
    customDomain: false,
  },
  {
    code: 'pro',
    name: 'Professional',
    audience: 'For regional water contractors',
    monthlyPriceUsd: 129,
    maxFacilities: 50,
    maxSubcontractors: 25,
    customDomain: true,
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    audience: 'For multi-hub LTA operations',
    monthlyPriceUsd: 299,
    maxFacilities: 500,
    maxSubcontractors: 200,
    customDomain: true,
  },
];

export const CONTROL_PLANE_TABLES: SchemaTable[] = [
  {
    name: 'billing_plans',
    purpose: 'SaaS pricing tiers, facility quotas, subcontractor caps, and feature flags.',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'code', type: 'VARCHAR(32)', constraints: 'UNIQUE NOT NULL' },
      { name: 'name', type: 'VARCHAR(100)', constraints: 'NOT NULL' },
      { name: 'monthly_price_usd', type: 'NUMERIC(10,2)', constraints: 'CHECK (>= 0)' },
      { name: 'max_facilities', type: 'INT', constraints: 'CHECK (> 0)' },
      { name: 'max_subcontractors', type: 'INT', constraints: 'CHECK (> 0)' },
      { name: 'features_json', type: 'JSONB', constraints: 'DEFAULT {}' },
    ],
  },
  {
    name: 'tenants',
    purpose: 'Subdomain-to-database routing registry and white-label brand metadata.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'slug', type: 'VARCHAR(64)', constraints: 'UNIQUE, regex validated' },
      { name: 'subdomain', type: 'VARCHAR(128)', constraints: 'UNIQUE NOT NULL' },
      { name: 'custom_domain', type: 'VARCHAR(255)', constraints: 'UNIQUE' },
      { name: 'db_name', type: 'VARCHAR(128)', constraints: 'UNIQUE (tenant_<slug>)' },
      { name: 'logo_url / favicon_url', type: 'VARCHAR(500)', constraints: 'White-label assets' },
      { name: 'brand_primary / secondary / accent', type: 'VARCHAR(16)', constraints: 'Dynamic CSS tokens' },
      { name: 'subscription_status', type: 'VARCHAR(24)', constraints: 'trial | active | past_due | suspended' },
    ],
  },
  {
    name: 'platform_subscriptions',
    purpose: 'Active billing period, grace window, and cycle tracking for billing gate enforcement.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'tenant_id', type: 'UUID', constraints: 'FK -> tenants(id)' },
      { name: 'plan_id', type: 'INT', constraints: 'FK -> billing_plans(id)' },
      { name: 'billing_cycle', type: 'VARCHAR(24)', constraints: 'monthly | quarterly | annual | other' },
      { name: 'billing_cycle_other', type: 'VARCHAR(100)', constraints: 'Required when other' },
      { name: 'current_period_end / grace_period_ends_at', type: 'TIMESTAMPTZ', constraints: 'Billing gate window' },
    ],
  },
  {
    name: 'platform_payments',
    purpose: 'SaaS subscription payment ledger supporting Al-Kuraimi, wire, bank transfer, and Other.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'tenant_id', type: 'UUID', constraints: 'FK -> tenants(id)' },
      { name: 'amount_usd', type: 'NUMERIC(12,2)', constraints: 'CHECK (> 0)' },
      { name: 'payment_method', type: 'VARCHAR(32)', constraints: 'bank_transfer | kuraimi | wire_usd | cash | cheque | other' },
      { name: 'payment_method_other', type: 'VARCHAR(120)', constraints: 'Required when other' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'pending | verified | rejected' },
      { name: 'verified_by', type: 'UUID', constraints: 'FK -> super_admins(id)' },
    ],
  },
  {
    name: 'super_admins',
    purpose: 'Root-domain platform operators authorized to provision tenants and verify platform payments.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'email', type: 'VARCHAR(255)', constraints: 'UNIQUE NOT NULL' },
      { name: 'password_hash', type: 'VARCHAR(255)', constraints: 'Salted scrypt hash' },
      { name: 'full_name', type: 'VARCHAR(150)', constraints: 'NOT NULL' },
      { name: 'is_active', type: 'BOOLEAN', constraints: 'DEFAULT TRUE' },
    ],
  },
];

export const DATA_PLANE_TABLES: SchemaTable[] = [
  {
    name: 'tenant_branding',
    purpose: 'Single-row white-label settings, invoice prefixes, tax ID, and bank JSON.',
    columns: [
      { name: 'id', type: 'INT', constraints: 'PK DEFAULT 1 CHECK (id = 1)' },
      { name: 'display_name', type: 'VARCHAR(255)', constraints: 'NOT NULL' },
      { name: 'logo_url / favicon_url', type: 'VARCHAR(500)', constraints: 'Subdomain branding' },
      { name: 'primary / secondary / accent_color', type: 'VARCHAR(16)', constraints: 'Hex colors' },
      { name: 'invoice_prefix_client / sub', type: 'VARCHAR(24)', constraints: 'INV-CL- / INV-SUB-' },
      { name: 'bank_details_json', type: 'JSONB', constraints: 'Invoice remittance block' },
    ],
  },
  {
    name: 'users',
    purpose: 'Tenant-scoped RBAC identities for Admin, Client Portal, and Subcontractors.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'email', type: 'VARCHAR(255)', constraints: 'UNIQUE NOT NULL' },
      { name: 'password_hash', type: 'VARCHAR(255)', constraints: 'Salted scrypt hash' },
      { name: 'role', type: 'VARCHAR(32)', constraints: 'tenant_admin | client | subcontractor' },
      { name: 'org_name', type: 'VARCHAR(255)', constraints: 'NOT NULL' },
    ],
  },
  {
    name: 'clients',
    purpose: 'Data-driven registry for any client or donor (e.g., WHO, UNICEF, WFP, IOM, ministries, NGOs).',
    columns: [
      { name: 'client_id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'tenant_id', type: 'UUID', constraints: 'NOT NULL' },
      { name: 'client_code / client_name', type: 'VARCHAR', constraints: 'UNIQUE (tenant_id, client_code)' },
      { name: 'currency', type: 'VARCHAR(8)', constraints: "DEFAULT 'USD'" },
      { name: 'default_frc_min_ppm / default_frc_max_ppm', type: 'NUMERIC(4,2)', constraints: 'Contract chlorine threshold' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'active | inactive | archived' },
    ],
  },
  {
    name: 'contracts',
    purpose: 'Client prime contracts and LTAs carrying budget ceilings, validity windows, and rate lock flags.',
    columns: [
      { name: 'contract_id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'tenant_id / client_id', type: 'UUID', constraints: 'FK -> clients(client_id)' },
      { name: 'contract_ref / contract_name', type: 'VARCHAR', constraints: 'UNIQUE (tenant_id, client_id, ref)' },
      { name: 'currency / annual_budget_cap_usd', type: 'VARCHAR / NUMERIC', constraints: 'Budget ceiling control' },
      { name: 'start_date / valid_until / is_locked', type: 'DATE / BOOL', constraints: 'Contract term' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'draft | active | expired | closed' },
    ],
  },
  {
    name: 'subcontractors',
    purpose: 'Data-driven registry for any executing company or fleet subcontractor vendor.',
    columns: [
      { name: 'subcontractor_id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'tenant_id', type: 'UUID', constraints: 'NOT NULL' },
      { name: 'vendor_code / vendor_name', type: 'VARCHAR', constraints: 'UNIQUE (tenant_id, vendor_code)' },
      { name: 'contact_person / phone / tax_id', type: 'VARCHAR', constraints: 'Vendor profile' },
      { name: 'bank_details', type: 'JSONB', constraints: 'Payout remittance details' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'active | inactive | suspended' },
    ],
  },
  {
    name: 'lta_rates',
    purpose: 'Client contract unit rate matrix keyed by field office, governorate, and distance band.',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'client_id / contract_id', type: 'UUID', constraints: 'FK -> clients / contracts' },
      { name: 'rate_code / distance_band_km / truck_capacity_m3', type: 'VARCHAR / NUMERIC', constraints: 'Generic LTA tier fields' },
      { name: 'hub_fo / destination', type: 'VARCHAR', constraints: 'Field Office & Governorate' },
      { name: 'lookup_key', type: 'VARCHAR(200)', constraints: 'UNIQUE NOT NULL' },
      { name: 'client_unit_rate_usd / water_cost_m3', type: 'NUMERIC(10,4)', constraints: 'USD / m3' },
      { name: 'asphalt / non_asphalt / pumpy_km_rate', type: 'NUMERIC(10,4)', constraints: 'USD / km / m3' },
      { name: 'lta_ref / effective_date / valid_until / is_locked', type: 'META', constraints: 'Contract rate metadata' },
    ],
  },
  {
    name: 'health_facilities',
    purpose: 'Client-linked facilities and water distribution sites with daily targets, monthly caps, and route distances.',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'client_id / contract_id', type: 'UUID', constraints: 'FK -> clients / contracts' },
      { name: 'facility_code / name / category', type: 'VARCHAR', constraints: 'Site registry metadata' },
      { name: 'assigned_rate_code / lta_rate_id', type: 'VARCHAR / INT', constraints: 'FK -> lta_rates(id)' },
      { name: 'daily_target_m3 / monthly_cap_m3', type: 'NUMERIC', constraints: 'CHECK (>= 0)' },
      { name: 'monthly_liters / duration_months', type: 'INT', constraints: 'CHECK (> 0)' },
      { name: 'km_asphalt / km_non_asphalt / km_pumpy', type: 'NUMERIC(10,2)', constraints: 'CHECK (>= 0)' },
      { name: 'hub_fo_other / road_type_other', type: 'VARCHAR(120)', constraints: 'Custom Other values' },
    ],
  },
  {
    name: 'subcontractor_rates',
    purpose: 'Agreed fleet haulage cost rates per subcontractor, client contract, and facility (403 to Client Portal).',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'subcontractor_id', type: 'UUID', constraints: 'FK -> subcontractors(subcontractor_id)' },
      { name: 'client_id / contract_id', type: 'UUID', constraints: 'FK -> clients / contracts' },
      { name: 'vendor_code / vendor_name', type: 'VARCHAR', constraints: 'Executing vendor metadata' },
      { name: 'facility_id', type: 'INT', constraints: 'FK -> health_facilities(id)' },
      { name: 'truck_plate / truck_capacity_m3', type: 'VARCHAR / NUMERIC', constraints: 'Fleet assignment' },
      { name: 'cost_rate_usd / rate_type', type: 'NUMERIC / VARCHAR', constraints: 'per_m3 | per_trip' },
      { name: 'water / asphalt / non_asphalt / pumpy', type: 'NUMERIC(10,4)', constraints: 'UNIQUE (sub, facility)' },
    ],
  },
  {
    name: 'daily_deliveries',
    purpose: '365-day dispatch & delivery log linking client, contract, subcontractor, waybill, FRC ppm, and signed PoD.',
    columns: [
      { name: 'id', type: 'BIGSERIAL', constraints: 'PRIMARY KEY' },
      { name: 'client_id / contract_id / facility_id', type: 'UUID / INT', constraints: 'FK -> clients / contracts / facilities' },
      { name: 'subcontractor_id / vendor_code / vendor_name', type: 'UUID / VARCHAR', constraints: 'FK -> subcontractors' },
      { name: 'delivery_date / planned_m3 / delivered_m3 / trip_count', type: 'DATE / NUMERIC', constraints: 'CHECK (>= 0)' },
      { name: 'waybill_no / delivery_note_ref / truck_plate / driver_name', type: 'VARCHAR', constraints: 'Waybill & dispatch compliance' },
      { name: 'frc_chlorine_ppm / tanker_clean / pod_signed', type: 'NUMERIC / BOOL', constraints: 'Water quality & PoD gate' },
      { name: 'status', type: 'VARCHAR(20)', constraints: 'Pending | Verified | Rejected' },
    ],
  },
  {
    name: 'client_invoices',
    purpose: 'Generic client receivable invoices compiled from verified deliveries under an active contract.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'invoice_no', type: 'VARCHAR(64)', constraints: 'UNIQUE NOT NULL' },
      { name: 'client_id / contract_id / currency', type: 'UUID / VARCHAR', constraints: 'FK -> clients / contracts' },
      { name: 'period_start / period_end', type: 'DATE', constraints: 'CHECK (end >= start)' },
      { name: 'total_liters / total_m3 / subtotal_usd / vat_or_fee_usd / total_usd / paid_usd', type: 'NUMERIC', constraints: 'Financial rollup' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'draft | issued | partially_paid | paid | overdue | void' },
    ],
  },
  {
    name: 'client_invoice_lines',
    purpose: 'Facility-level line items backing each Client Invoice.',
    columns: [
      { name: 'id', type: 'BIGSERIAL', constraints: 'PRIMARY KEY' },
      { name: 'invoice_id', type: 'UUID', constraints: 'FK -> client_invoices(id) CASCADE' },
      { name: 'client_id / contract_id / facility_id', type: 'UUID / INT', constraints: 'FK -> clients / contracts / facilities' },
      { name: 'rate_code / qty_m3 / client_unit_rate_usd / line_total_usd', type: 'VARCHAR / NUMERIC', constraints: 'CHECK (>= 0)' },
    ],
  },
  {
    name: 'subcontractor_invoices',
    purpose: 'Subcontractor payment certificates with gross cost, retention, penalties, advances, and net payable.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'invoice_no / cert_no', type: 'VARCHAR(64)', constraints: 'Certificate identifiers' },
      { name: 'subcontractor_id / vendor_code / vendor_name', type: 'UUID / VARCHAR', constraints: 'FK -> subcontractors' },
      { name: 'client_id / contract_id', type: 'UUID', constraints: 'FK -> clients / contracts' },
      { name: 'gross_amount_usd / retention_usd / penalties_usd / advances_usd / net_payable_usd', type: 'NUMERIC(12,2)', constraints: 'Net Payable breakdown' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'draft | submitted | approved | partially_paid | paid | rejected' },
    ],
  },
  {
    name: 'subcontractor_invoice_lines',
    purpose: 'Facility and truck-level haulage line items for each Subcontractor Payment Certificate.',
    columns: [
      { name: 'id', type: 'BIGSERIAL', constraints: 'PRIMARY KEY' },
      { name: 'invoice_id', type: 'UUID', constraints: 'FK -> subcontractor_invoices(id) CASCADE' },
      { name: 'subcontractor_id / client_id / contract_id / facility_id', type: 'UUID / INT', constraints: 'Entity links' },
      { name: 'truck_plate / qty_m3 / trip_count / rate_type / cost_rate_usd / pod_signed / line_total_usd', type: 'MIXED', constraints: 'per_m3 | per_trip line math' },
    ],
  },
  {
    name: 'invoice_payments',
    purpose: 'Unified tenant payment receipts & payouts supporting Bank, Al-Kuraimi, Wire, Cash, Cheque, Other.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'invoice_type', type: 'VARCHAR(16)', constraints: 'client | subcontractor' },
      { name: 'invoice_id', type: 'UUID', constraints: 'Indexed pair with invoice_type' },
      { name: 'amount_usd', type: 'NUMERIC(12,2)', constraints: 'CHECK (> 0)' },
      { name: 'payment_method / payment_method_other', type: 'VARCHAR', constraints: 'Requires other detail when other' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'pending | confirmed | rejected' },
    ],
  },
];

export const LTA_RATES_28: LtaRateRow[] = [
  { id: 1, rateCode: 'ADN-01', hubFo: 'Aden FO', governorate: 'Aden', destination: 'Aden', distanceBandKm: '0-25 km', truckCapacityM3: 20, lookupKey: 'Aden FO | Aden', clientUnitRateUsd: 1.0, waterCostM3: 1.0, asphaltKmRate: 0.7, nonAsphaltKmRate: 0.75, pumpyKmRate: 0.85, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 2, rateCode: 'ADN-02', hubFo: 'Aden FO', governorate: 'Abyan', destination: 'Abyan', distanceBandKm: '10-40 km', truckCapacityM3: 20, lookupKey: 'Aden FO | Abyan', clientUnitRateUsd: 1.0, waterCostM3: 1.0, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 3, rateCode: 'ADN-03', hubFo: 'Aden FO', governorate: 'Lahj', destination: 'Lahj', distanceBandKm: '10-35 km', truckCapacityM3: 20, lookupKey: 'Aden FO | Lahj', clientUnitRateUsd: 1.0, waterCostM3: 1.0, asphaltKmRate: 0.7, nonAsphaltKmRate: 0.75, pumpyKmRate: 0.95, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 4, rateCode: 'ADN-04', hubFo: 'Aden FO', governorate: "Al Dhale'e", destination: "Al Dhale'e", distanceBandKm: '20-60 km', truckCapacityM3: 20, lookupKey: "Aden FO | Al Dhale'e", clientUnitRateUsd: 1.1, waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 5, rateCode: 'ADN-05', hubFo: 'Aden FO', governorate: 'Shabwah', destination: 'Shabwah', distanceBandKm: '25-80 km', truckCapacityM3: 20, lookupKey: 'Aden FO | Shabwah', clientUnitRateUsd: 1.15, waterCostM3: 1.15, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 6, rateCode: 'ADN-06', hubFo: 'Aden FO', governorate: 'Taizz (South)', destination: 'Taizz (South)', distanceBandKm: '20-60 km', truckCapacityM3: 20, lookupKey: 'Aden FO | Taizz (South)', clientUnitRateUsd: 1.1, waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },

  { id: 7, rateCode: 'MKL-01', hubFo: 'Mukalla FO', governorate: 'Hadramaut (Coast)', destination: 'Hadramaut (Coast)', distanceBandKm: '0-30 km', truckCapacityM3: 20, lookupKey: 'Mukalla FO | Hadramaut (Coast)', clientUnitRateUsd: 1.05, waterCostM3: 1.05, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.1, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 8, rateCode: 'MKL-02', hubFo: 'Mukalla FO', governorate: 'Hadramaut (Valley)', destination: 'Hadramaut (Valley)', distanceBandKm: '20-70 km', truckCapacityM3: 20, lookupKey: 'Mukalla FO | Hadramaut (Valley)', clientUnitRateUsd: 1.15, waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 9, rateCode: 'MKL-03', hubFo: 'Mukalla FO', governorate: 'Al Maharah', destination: 'Al Maharah', distanceBandKm: '25-90 km', truckCapacityM3: 20, lookupKey: 'Mukalla FO | Al Maharah', clientUnitRateUsd: 1.25, waterCostM3: 1.25, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 10, rateCode: 'MKL-04', hubFo: 'Mukalla FO', governorate: 'Socotra', destination: 'Socotra', distanceBandKm: '10-50 km', truckCapacityM3: 15, lookupKey: 'Mukalla FO | Socotra', clientUnitRateUsd: 1.45, waterCostM3: 1.45, asphaltKmRate: 1.15, nonAsphaltKmRate: 1.3, pumpyKmRate: 1.55, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },

  { id: 11, rateCode: 'SAN-01', hubFo: "Sana'a FO", governorate: 'Amanat Al Asimah', destination: 'Amanat Al Asimah', distanceBandKm: '0-20 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Amanat Al Asimah", clientUnitRateUsd: 0.95, waterCostM3: 0.95, asphaltKmRate: 0.65, nonAsphaltKmRate: 0.75, pumpyKmRate: 0.9, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 12, rateCode: 'SAN-02', hubFo: "Sana'a FO", governorate: "Sana'a", destination: "Sana'a", distanceBandKm: '10-40 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Sana'a", clientUnitRateUsd: 1.0, waterCostM3: 1.0, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.05, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 13, rateCode: 'SAN-03', hubFo: "Sana'a FO", governorate: 'Amran', destination: 'Amran', distanceBandKm: '15-50 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Amran", clientUnitRateUsd: 1.05, waterCostM3: 1.05, asphaltKmRate: 0.8, nonAsphaltKmRate: 0.9, pumpyKmRate: 1.15, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 14, rateCode: 'SAN-04', hubFo: "Sana'a FO", governorate: 'Dhamar', destination: 'Dhamar', distanceBandKm: '15-45 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Dhamar", clientUnitRateUsd: 1.0, waterCostM3: 1.0, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.05, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 15, rateCode: 'SAN-05', hubFo: "Sana'a FO", governorate: 'Al Bayda', destination: 'Al Bayda', distanceBandKm: '20-65 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Al Bayda", clientUnitRateUsd: 1.15, waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 16, rateCode: 'SAN-06', hubFo: "Sana'a FO", governorate: 'Marib', destination: 'Marib', distanceBandKm: '20-75 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Marib", clientUnitRateUsd: 1.2, waterCostM3: 1.2, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 17, rateCode: 'SAN-07', hubFo: "Sana'a FO", governorate: 'Al Jawf', destination: 'Al Jawf', distanceBandKm: '25-80 km', truckCapacityM3: 20, lookupKey: "Sana'a FO | Al Jawf", clientUnitRateUsd: 1.25, waterCostM3: 1.25, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 18, rateCode: 'SAN-08', hubFo: "Sana'a FO", governorate: 'Al Mahwit', destination: 'Al Mahwit', distanceBandKm: '15-55 km', truckCapacityM3: 15, lookupKey: "Sana'a FO | Al Mahwit", clientUnitRateUsd: 1.1, waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 19, rateCode: 'SAN-09', hubFo: "Sana'a FO", governorate: 'Raymah', destination: 'Raymah', distanceBandKm: '20-60 km', truckCapacityM3: 15, lookupKey: "Sana'a FO | Raymah", clientUnitRateUsd: 1.2, waterCostM3: 1.2, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },

  { id: 20, rateCode: 'IBB-01', hubFo: 'Ibb FO', governorate: 'Ibb', destination: 'Ibb', distanceBandKm: '0-30 km', truckCapacityM3: 20, lookupKey: 'Ibb FO | Ibb', clientUnitRateUsd: 1.0, waterCostM3: 1.0, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.1, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 21, rateCode: 'IBB-02', hubFo: 'Ibb FO', governorate: 'Taizz (North)', destination: 'Taizz (North)', distanceBandKm: '15-55 km', truckCapacityM3: 20, lookupKey: 'Ibb FO | Taizz (North)', clientUnitRateUsd: 1.1, waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 22, rateCode: 'IBB-03', hubFo: 'Ibb FO', governorate: "Al Dhale'e (North)", destination: "Al Dhale'e (North)", distanceBandKm: '20-60 km', truckCapacityM3: 20, lookupKey: "Ibb FO | Al Dhale'e (North)", clientUnitRateUsd: 1.15, waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },

  { id: 23, rateCode: 'HOD-01', hubFo: 'Hodeidah FO', governorate: 'Al Hudaydah', destination: 'Al Hudaydah', distanceBandKm: '0-25 km', truckCapacityM3: 20, lookupKey: 'Hodeidah FO | Al Hudaydah', clientUnitRateUsd: 0.95, waterCostM3: 0.95, asphaltKmRate: 0.7, nonAsphaltKmRate: 0.8, pumpyKmRate: 1.0, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 24, rateCode: 'HOD-02', hubFo: 'Hodeidah FO', governorate: 'Hajjah', destination: 'Hajjah', distanceBandKm: '20-65 km', truckCapacityM3: 20, lookupKey: 'Hodeidah FO | Hajjah', clientUnitRateUsd: 1.15, waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 25, rateCode: 'HOD-03', hubFo: 'Hodeidah FO', governorate: 'Al Mahwit (West)', destination: 'Al Mahwit (West)', distanceBandKm: '15-50 km', truckCapacityM3: 15, lookupKey: 'Hodeidah FO | Al Mahwit (West)', clientUnitRateUsd: 1.1, waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.15, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 26, rateCode: 'HOD-04', hubFo: 'Hodeidah FO', governorate: 'Raymah (West)', destination: 'Raymah (West)', distanceBandKm: '20-55 km', truckCapacityM3: 15, lookupKey: 'Hodeidah FO | Raymah (West)', clientUnitRateUsd: 1.15, waterCostM3: 1.15, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },

  { id: 27, rateCode: 'SAD-01', hubFo: "Sa'ada FO", governorate: "Sa'adah", destination: "Sa'adah", distanceBandKm: '10-45 km', truckCapacityM3: 20, lookupKey: "Sa'ada FO | Sa'adah", clientUnitRateUsd: 1.2, waterCostM3: 1.2, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
  { id: 28, rateCode: 'SAD-02', hubFo: "Sa'ada FO", governorate: 'Hajjah (North)', destination: 'Hajjah (North)', distanceBandKm: '20-70 km', truckCapacityM3: 20, lookupKey: "Sa'ada FO | Hajjah (North)", clientUnitRateUsd: 1.2, waterCostM3: 1.2, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', effectiveDate: '2025-06-20', validUntil: '2028-06-20', isLocked: true },
];

export const INITIAL_TENANTS: ProvisionedTenant[] = [
  {
    slug: 'wac',
    orgName: 'Alwehda Alarabia Oil Services Co Ltd',
    subdomain: 'wac.wts-ye.online',
    dbName: 'tenant_wac',
    planCode: 'enterprise',
    billingCycle: 'annual',
    subscriptionStatus: 'active',
    brandPrimary: '#1B54B2',
    brandSecondary: '#1E8FBC',
    brandAccent: '#B88B00',
    adminEmail: 'admin@wac.wts-ye.online',
    ltaRatesSeeded: 28,
  },
];
