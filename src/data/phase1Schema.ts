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
  hubFo: string;
  destination: string;
  lookupKey: string;
  waterCostM3: number;
  asphaltKmRate: number;
  nonAsphaltKmRate: number;
  pumpyKmRate: number;
  ltaRef: string;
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
export const ROOT_DOMAIN = 'water-erp.online';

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
    purpose: 'Tenant-scoped RBAC identities for Admin, WHO Client, and Subcontractors.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'email', type: 'VARCHAR(255)', constraints: 'UNIQUE NOT NULL' },
      { name: 'password_hash', type: 'VARCHAR(255)', constraints: 'Salted scrypt hash' },
      { name: 'role', type: 'VARCHAR(32)', constraints: 'wac_admin | client_who | subcontractor' },
      { name: 'org_name', type: 'VARCHAR(255)', constraints: 'NOT NULL' },
    ],
  },
  {
    name: 'lta_rates',
    purpose: 'All 28 locked UNICEF/WHO Yemen LTA destinations (LRPS-9176019, valid until 2028-06-20).',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'hub_fo / destination', type: 'VARCHAR', constraints: 'Field Office & Governorate' },
      { name: 'lookup_key', type: 'VARCHAR(200)', constraints: 'UNIQUE NOT NULL' },
      { name: 'water_cost_m3', type: 'NUMERIC(10,4)', constraints: 'USD / m3' },
      { name: 'asphalt / non_asphalt / pumpy_km_rate', type: 'NUMERIC(10,4)', constraints: 'USD / km / m3' },
      { name: 'lta_ref / valid_until / is_locked', type: 'META', constraints: 'LRPS-9176019 · 2028-06-20 · TRUE' },
    ],
  },
  {
    name: 'health_facilities',
    purpose: 'Contracted hospitals and clinics with route distance breakdown and monthly liter budgets.',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'name', type: 'VARCHAR(255)', constraints: 'NOT NULL' },
      { name: 'lta_rate_id', type: 'INT', constraints: 'FK -> lta_rates(id)' },
      { name: 'monthly_liters / duration_months', type: 'INT', constraints: 'CHECK (> 0)' },
      { name: 'km_asphalt / km_non_asphalt / km_pumpy', type: 'NUMERIC(10,2)', constraints: 'CHECK (>= 0)' },
      { name: 'hub_fo_other / road_type_other', type: 'VARCHAR(120)', constraints: 'Custom Other values' },
    ],
  },
  {
    name: 'subcontractor_rates',
    purpose: 'Agreed fleet haulage cost rates per subcontractor and facility (403 to Client Portal).',
    columns: [
      { name: 'id', type: 'SERIAL', constraints: 'PRIMARY KEY' },
      { name: 'subcontractor_id', type: 'UUID', constraints: 'FK -> users(id)' },
      { name: 'facility_id', type: 'INT', constraints: 'FK -> health_facilities(id)' },
      { name: 'water / asphalt / non_asphalt / pumpy', type: 'NUMERIC(10,4)', constraints: 'UNIQUE (sub, facility)' },
    ],
  },
  {
    name: 'daily_deliveries',
    purpose: '365-day delivery ledger with Waybill/DN, FRC chlorine mg/L, tanker hygiene, and WHO status.',
    columns: [
      { name: 'id', type: 'BIGSERIAL', constraints: 'PRIMARY KEY' },
      { name: 'facility_id', type: 'INT', constraints: 'FK -> health_facilities(id)' },
      { name: 'delivery_date / qty_liters', type: 'DATE / INT', constraints: 'CHECK (qty >= 0)' },
      { name: 'waybill_no / truck_plate / driver_name', type: 'VARCHAR', constraints: 'Waybill compliance' },
      { name: 'frc_mg_l / tanker_clean', type: 'NUMERIC(4,2) / BOOL', constraints: 'WHO WASH quality' },
      { name: 'status', type: 'VARCHAR(20)', constraints: 'Pending | Verified | Rejected' },
    ],
  },
  {
    name: 'client_invoices',
    purpose: 'WHO Yemen receivable invoices compiled from Verified deliveries.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'invoice_no', type: 'VARCHAR(64)', constraints: 'UNIQUE NOT NULL' },
      { name: 'period_start / period_end', type: 'DATE', constraints: 'CHECK (end >= start)' },
      { name: 'total_liters / total_m3 / total_usd / paid_usd', type: 'NUMERIC', constraints: 'Financial rollup' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'draft | issued | partially_paid | paid | overdue | void' },
    ],
  },
  {
    name: 'client_invoice_lines',
    purpose: 'Facility-level line items backing each Client Invoice.',
    columns: [
      { name: 'id', type: 'BIGSERIAL', constraints: 'PRIMARY KEY' },
      { name: 'invoice_id', type: 'UUID', constraints: 'FK -> client_invoices(id) CASCADE' },
      { name: 'facility_id', type: 'INT', constraints: 'FK -> health_facilities(id)' },
      { name: 'qty_m3 / unit_rate_m3 / line_total_usd', type: 'NUMERIC', constraints: 'CHECK (>= 0)' },
    ],
  },
  {
    name: 'subcontractor_invoices',
    purpose: 'Subcontractor payable invoices and waybill bundles.',
    columns: [
      { name: 'id', type: 'UUID', constraints: 'PRIMARY KEY' },
      { name: 'invoice_no', type: 'VARCHAR(64)', constraints: 'UNIQUE NOT NULL' },
      { name: 'subcontractor_id', type: 'UUID', constraints: 'FK -> users(id)' },
      { name: 'total_liters / total_m3 / total_usd / paid_usd', type: 'NUMERIC', constraints: 'Payable rollup' },
      { name: 'status', type: 'VARCHAR(24)', constraints: 'draft | submitted | approved | partially_paid | paid | rejected' },
    ],
  },
  {
    name: 'subcontractor_invoice_lines',
    purpose: 'Facility-level haulage line items for each Subcontractor Invoice.',
    columns: [
      { name: 'id', type: 'BIGSERIAL', constraints: 'PRIMARY KEY' },
      { name: 'invoice_id', type: 'UUID', constraints: 'FK -> subcontractor_invoices(id) CASCADE' },
      { name: 'facility_id', type: 'INT', constraints: 'FK -> health_facilities(id)' },
      { name: 'qty_m3 / unit_rate_m3 / line_total_usd', type: 'NUMERIC', constraints: 'CHECK (>= 0)' },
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
  { id: 1, hubFo: 'Aden FO', destination: 'Aden', lookupKey: 'Aden FO | Aden', waterCostM3: 1.0, asphaltKmRate: 0.7, nonAsphaltKmRate: 0.75, pumpyKmRate: 0.85, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 2, hubFo: 'Aden FO', destination: 'Abyan', lookupKey: 'Aden FO | Abyan', waterCostM3: 1.0, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 3, hubFo: 'Aden FO', destination: 'Lahj', lookupKey: 'Aden FO | Lahj', waterCostM3: 1.0, asphaltKmRate: 0.7, nonAsphaltKmRate: 0.75, pumpyKmRate: 0.95, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 4, hubFo: 'Aden FO', destination: "Al Dhale'e", lookupKey: "Aden FO | Al Dhale'e", waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 5, hubFo: 'Aden FO', destination: 'Shabwah', lookupKey: 'Aden FO | Shabwah', waterCostM3: 1.15, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 6, hubFo: 'Aden FO', destination: 'Taizz (South)', lookupKey: 'Aden FO | Taizz (South)', waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },

  { id: 7, hubFo: 'Mukalla FO', destination: 'Hadramaut (Coast)', lookupKey: 'Mukalla FO | Hadramaut (Coast)', waterCostM3: 1.05, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.1, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 8, hubFo: 'Mukalla FO', destination: 'Hadramaut (Valley)', lookupKey: 'Mukalla FO | Hadramaut (Valley)', waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 9, hubFo: 'Mukalla FO', destination: 'Al Maharah', lookupKey: 'Mukalla FO | Al Maharah', waterCostM3: 1.25, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 10, hubFo: 'Mukalla FO', destination: 'Socotra', lookupKey: 'Mukalla FO | Socotra', waterCostM3: 1.45, asphaltKmRate: 1.15, nonAsphaltKmRate: 1.3, pumpyKmRate: 1.55, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },

  { id: 11, hubFo: "Sana'a FO", destination: 'Amanat Al Asimah', lookupKey: "Sana'a FO | Amanat Al Asimah", waterCostM3: 0.95, asphaltKmRate: 0.65, nonAsphaltKmRate: 0.75, pumpyKmRate: 0.9, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 12, hubFo: "Sana'a FO", destination: "Sana'a", lookupKey: "Sana'a FO | Sana'a", waterCostM3: 1.0, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.05, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 13, hubFo: "Sana'a FO", destination: 'Amran', lookupKey: "Sana'a FO | Amran", waterCostM3: 1.05, asphaltKmRate: 0.8, nonAsphaltKmRate: 0.9, pumpyKmRate: 1.15, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 14, hubFo: "Sana'a FO", destination: 'Dhamar', lookupKey: "Sana'a FO | Dhamar", waterCostM3: 1.0, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.05, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 15, hubFo: "Sana'a FO", destination: 'Al Bayda', lookupKey: "Sana'a FO | Al Bayda", waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 16, hubFo: "Sana'a FO", destination: 'Marib', lookupKey: "Sana'a FO | Marib", waterCostM3: 1.2, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 17, hubFo: "Sana'a FO", destination: 'Al Jawf', lookupKey: "Sana'a FO | Al Jawf", waterCostM3: 1.25, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 18, hubFo: "Sana'a FO", destination: 'Al Mahwit', lookupKey: "Sana'a FO | Al Mahwit", waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 19, hubFo: "Sana'a FO", destination: 'Raymah', lookupKey: "Sana'a FO | Raymah", waterCostM3: 1.2, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },

  { id: 20, hubFo: 'Ibb FO', destination: 'Ibb', lookupKey: 'Ibb FO | Ibb', waterCostM3: 1.0, asphaltKmRate: 0.75, nonAsphaltKmRate: 0.85, pumpyKmRate: 1.1, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 21, hubFo: 'Ibb FO', destination: 'Taizz (North)', lookupKey: 'Ibb FO | Taizz (North)', waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 22, hubFo: 'Ibb FO', destination: "Al Dhale'e (North)", lookupKey: "Ibb FO | Al Dhale'e (North)", waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },

  { id: 23, hubFo: 'Hodeidah FO', destination: 'Al Hudaydah', lookupKey: 'Hodeidah FO | Al Hudaydah', waterCostM3: 0.95, asphaltKmRate: 0.7, nonAsphaltKmRate: 0.8, pumpyKmRate: 1.0, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 24, hubFo: 'Hodeidah FO', destination: 'Hajjah', lookupKey: 'Hodeidah FO | Hajjah', waterCostM3: 1.15, asphaltKmRate: 0.85, nonAsphaltKmRate: 1.0, pumpyKmRate: 1.25, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 25, hubFo: 'Hodeidah FO', destination: 'Al Mahwit (West)', lookupKey: 'Hodeidah FO | Al Mahwit (West)', waterCostM3: 1.1, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.15, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 26, hubFo: 'Hodeidah FO', destination: 'Raymah (West)', lookupKey: 'Hodeidah FO | Raymah (West)', waterCostM3: 1.15, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },

  { id: 27, hubFo: "Sa'ada FO", destination: "Sa'adah", lookupKey: "Sa'ada FO | Sa'adah", waterCostM3: 1.2, asphaltKmRate: 0.9, nonAsphaltKmRate: 1.05, pumpyKmRate: 1.3, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
  { id: 28, hubFo: "Sa'ada FO", destination: 'Hajjah (North)', lookupKey: "Sa'ada FO | Hajjah (North)", waterCostM3: 1.2, asphaltKmRate: 0.95, nonAsphaltKmRate: 1.1, pumpyKmRate: 1.35, ltaRef: 'LRPS-9176019', validUntil: '2028-06-20', isLocked: true },
];

export const INITIAL_TENANTS: ProvisionedTenant[] = [
  {
    slug: 'wac-ye',
    orgName: 'Alwehda Alarabia Oil Services Co Ltd',
    subdomain: 'wac-ye.water-erp.online',
    dbName: 'tenant_wac_ye',
    planCode: 'enterprise',
    billingCycle: 'annual',
    subscriptionStatus: 'active',
    brandPrimary: '#1B54B2',
    brandSecondary: '#1E8FBC',
    brandAccent: '#B88B00',
    adminEmail: 'admin@wac-ye.water-erp.online',
    ltaRatesSeeded: 28,
  },
];
