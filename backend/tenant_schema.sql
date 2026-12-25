-- ============================================================================
-- Isolated Tenant Database Schema: tenant_<slug> (Phase 1 - Client/Vendor Agnostic)
-- Provisioned inside a dedicated PostgreSQL database per tenant.
-- Zero shared business tables across tenants.
-- Generic clients, contracts, and subcontractors tables support ANY client/donor
-- (e.g., WHO, UNICEF, WFP, IOM, ministries, NGOs) and ANY executing company.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS tenant_branding (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    display_name VARCHAR(255) NOT NULL DEFAULT 'Water Trucking ERP Tenant',
    logo_url VARCHAR(500) NOT NULL DEFAULT '/assets/tenant_logo.png',
    favicon_url VARCHAR(500) NOT NULL DEFAULT '/assets/tenant_logo.png',
    primary_color VARCHAR(16) NOT NULL DEFAULT '#1B54B2',
    secondary_color VARCHAR(16) NOT NULL DEFAULT '#1E8FBC',
    accent_color VARCHAR(16) NOT NULL DEFAULT '#B88B00',
    dark_mode_default BOOLEAN NOT NULL DEFAULT TRUE,
    invoice_prefix_client VARCHAR(24) NOT NULL DEFAULT 'INV-CL-',
    invoice_prefix_sub VARCHAR(24) NOT NULL DEFAULT 'INV-SUB-',
    tax_id VARCHAR(100),
    bank_details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    footer_text TEXT DEFAULT 'All deliveries verified under active client contract water quality & FRC compliance standards.',
    support_email VARCHAR(255),
    support_phone VARCHAR(64),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    role VARCHAR(32) NOT NULL
        CHECK (role IN (
            'vendor_admin', 'water_source_portal', 'subcontractor_portal',
            'client_portal', 'beneficiary_portal',
            'tenant_admin', 'client', 'subcontractor', 'wac_admin', 'client_who'
        )),
    org_name VARCHAR(255) NOT NULL,
    phone VARCHAR(64),
    is_party_admin BOOLEAN NOT NULL DEFAULT FALSE,
    onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'
        CHECK (onboarding_status IN ('self_registered', 'approved', 'suspended', 'rejected')),
    vendor_id UUID,
    client_id UUID,
    subcontractor_id UUID,
    source_id UUID,
    beneficiary_id INT,
    created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_secret TEXT,
    mfa_enrolled_at TIMESTAMPTZ,
    require_mfa BOOLEAN NOT NULL DEFAULT FALSE,
    must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
    password_set_at TIMESTAMPTZ,
    invited_by_link_id UUID,
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended', 'deactivated')),
    session_version INT NOT NULL DEFAULT 1,
    last_login_at TIMESTAMPTZ,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Generic Client, Contract & Subcontractor Master Registries
-- ============================================================================

CREATE TABLE IF NOT EXISTS clients (
    client_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    client_code VARCHAR(32) NOT NULL,
    client_name VARCHAR(255) NOT NULL,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    default_frc_min_ppm NUMERIC(4,2) NOT NULL DEFAULT 0.20
        CHECK (default_frc_min_ppm >= 0 AND default_frc_min_ppm <= 5.0),
    default_frc_max_ppm NUMERIC(4,2) NOT NULL DEFAULT 0.50
        CHECK (default_frc_max_ppm >= default_frc_min_ppm AND default_frc_max_ppm <= 5.0),
    governorate VARCHAR(128),
    hub_fo VARCHAR(128),
    contact_phone VARCHAR(64),
    contact_email VARCHAR(255),
    onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'
        CHECK (onboarding_status IN ('self_registered', 'approved', 'suspended', 'rejected')),
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive', 'archived', 'suspended')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, client_code)
);

CREATE TABLE IF NOT EXISTS contracts (
    contract_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    client_id UUID NOT NULL REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_ref VARCHAR(64) NOT NULL,
    contract_name VARCHAR(255) NOT NULL,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    annual_budget_cap_usd NUMERIC(14,2)
        CHECK (annual_budget_cap_usd IS NULL OR annual_budget_cap_usd >= 0),
    start_date DATE,
    valid_until DATE,
    is_locked BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('draft', 'active', 'expired', 'closed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, client_id, contract_ref)
);

CREATE TABLE IF NOT EXISTS subcontractors (
    subcontractor_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    vendor_code VARCHAR(32) NOT NULL,
    vendor_name VARCHAR(255) NOT NULL,
    contact_person VARCHAR(150),
    phone VARCHAR(64),
    governorate VARCHAR(128),
    truck_count INT NOT NULL DEFAULT 0 CHECK (truck_count >= 0),
    bank_details JSONB NOT NULL DEFAULT '{}'::jsonb,
    tax_id VARCHAR(100),
    onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'
        CHECK (onboarding_status IN ('self_registered', 'approved', 'suspended', 'rejected')),
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive', 'suspended')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, vendor_code)
);

-- ============================================================================
-- Client Contract LTA Rates & Facilities
-- ============================================================================

CREATE TABLE IF NOT EXISTS lta_rates (
    id SERIAL PRIMARY KEY,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    rate_code VARCHAR(64),
    hub_fo VARCHAR(64) NOT NULL,
    governorate VARCHAR(128),
    district VARCHAR(128),
    destination VARCHAR(128) NOT NULL,
    distance_band_km VARCHAR(64),
    truck_capacity_m3 NUMERIC(8,2) DEFAULT 20.00
        CHECK (truck_capacity_m3 IS NULL OR truck_capacity_m3 > 0),
    lookup_key VARCHAR(200) UNIQUE NOT NULL,
    client_unit_rate_usd NUMERIC(10,4)
        CHECK (client_unit_rate_usd IS NULL OR client_unit_rate_usd >= 0),
    water_cost_m3 NUMERIC(10,4) NOT NULL CHECK (water_cost_m3 >= 0),
    asphalt_km_rate NUMERIC(10,4) NOT NULL CHECK (asphalt_km_rate >= 0),
    non_asphalt_km_rate NUMERIC(10,4) NOT NULL CHECK (non_asphalt_km_rate >= 0),
    pumpy_km_rate NUMERIC(10,4) NOT NULL CHECK (pumpy_km_rate >= 0),
    lta_ref VARCHAR(64) NOT NULL,
    effective_date DATE,
    valid_until DATE NOT NULL,
    is_locked BOOLEAN NOT NULL DEFAULT TRUE,
    deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS health_facilities (
    id SERIAL PRIMARY KEY,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    facility_code VARCHAR(64),
    name VARCHAR(255) NOT NULL,
    hub_fo VARCHAR(64) NOT NULL,
    hub_fo_other VARCHAR(120),
    governorate VARCHAR(128),
    district VARCHAR(128),
    destination VARCHAR(128) NOT NULL,
    category VARCHAR(80),
    assigned_rate_code VARCHAR(64),
    lta_rate_id INT REFERENCES lta_rates(id),
    daily_target_m3 NUMERIC(10,3) CHECK (daily_target_m3 IS NULL OR daily_target_m3 >= 0),
    monthly_cap_m3 NUMERIC(12,3) CHECK (monthly_cap_m3 IS NULL OR monthly_cap_m3 >= 0),
    monthly_liters INT NOT NULL CHECK (monthly_liters > 0),
    duration_months INT NOT NULL CHECK (duration_months > 0),
    km_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
    km_non_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
    km_pumpy NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
    road_type_other VARCHAR(120),
    focal_point_phone VARCHAR(64),
    focal_point_email VARCHAR(255),
    onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'
        CHECK (onboarding_status IN ('self_registered', 'approved', 'suspended', 'rejected')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Subcontractor Fleet Rates & Daily Dispatch Log
-- ============================================================================

CREATE TABLE IF NOT EXISTS subcontractor_rates (
    id SERIAL PRIMARY KEY,
    subcontractor_id UUID NOT NULL REFERENCES subcontractors(subcontractor_id) ON DELETE CASCADE,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    vendor_code VARCHAR(32),
    vendor_name VARCHAR(255),
    governorate VARCHAR(128),
    facility_id INT NOT NULL REFERENCES health_facilities(id) ON DELETE CASCADE,
    truck_plate VARCHAR(64),
    truck_capacity_m3 NUMERIC(8,2) CHECK (truck_capacity_m3 IS NULL OR truck_capacity_m3 > 0),
    cost_rate_usd NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (cost_rate_usd >= 0),
    rate_type VARCHAR(16) NOT NULL DEFAULT 'per_m3'
        CHECK (rate_type IN ('per_m3', 'per_trip')),
    water_cost_m3 NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (water_cost_m3 >= 0),
    asphalt_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (asphalt_km_rate >= 0),
    non_asphalt_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (non_asphalt_km_rate >= 0),
    pumpy_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (pumpy_km_rate >= 0),
    deleted_at TIMESTAMPTZ,
    UNIQUE (subcontractor_id, facility_id)
);

CREATE TABLE IF NOT EXISTS daily_deliveries (
    id BIGSERIAL PRIMARY KEY,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    facility_id INT NOT NULL REFERENCES health_facilities(id) ON DELETE RESTRICT,
    subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE SET NULL,
    vendor_code VARCHAR(32),
    vendor_name VARCHAR(255),
    delivery_date DATE NOT NULL,
    planned_m3 NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (planned_m3 >= 0),
    delivered_m3 NUMERIC(12,3) CHECK (delivered_m3 IS NULL OR delivered_m3 >= 0),
    qty_liters INT NOT NULL CHECK (qty_liters >= 0),
    trip_count INT NOT NULL DEFAULT 1 CHECK (trip_count >= 0),
    waybill_no VARCHAR(100),
    delivery_note_ref VARCHAR(100),
    truck_plate VARCHAR(64),
    driver_name VARCHAR(150),
    frc_chlorine_ppm NUMERIC(4,2)
        CHECK (frc_chlorine_ppm IS NULL OR (frc_chlorine_ppm >= 0 AND frc_chlorine_ppm <= 5.0)),
    frc_mg_l NUMERIC(4,2) CHECK (frc_mg_l IS NULL OR (frc_mg_l >= 0 AND frc_mg_l <= 5.0)),
    tanker_clean BOOLEAN NOT NULL DEFAULT TRUE,
    pod_signed BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(20) NOT NULL DEFAULT 'Pending'
        CHECK (status IN ('Pending', 'Verified', 'Rejected')),
    entered_by UUID REFERENCES users(id),
    verified_by UUID REFERENCES users(id),
    remarks TEXT,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Client Invoicing (Prime Contract Receivables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS client_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_no VARCHAR(64) UNIQUE NOT NULL,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    client_name VARCHAR(255) NOT NULL,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
    fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
    amount_original NUMERIC(16,2),
    amount_usd_equivalent NUMERIC(14,2),
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    total_liters INT NOT NULL DEFAULT 0 CHECK (total_liters >= 0),
    total_m3 NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (total_m3 >= 0),
    subtotal_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (subtotal_usd >= 0),
    vat_or_fee_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (vat_or_fee_usd >= 0),
    tax_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (tax_usd >= 0),
    total_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_usd >= 0),
    paid_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_usd >= 0),
    due_date DATE,
    status VARCHAR(24) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'issued', 'partially_paid', 'paid', 'overdue', 'void')),
    pdf_url VARCHAR(500),
    notes TEXT,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (period_end >= period_start)
);

CREATE TABLE IF NOT EXISTS client_invoice_lines (
    id BIGSERIAL PRIMARY KEY,
    invoice_id UUID NOT NULL REFERENCES client_invoices(id) ON DELETE CASCADE,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    facility_id INT REFERENCES health_facilities(id),
    rate_code VARCHAR(64),
    description VARCHAR(255),
    qty_m3 NUMERIC(12,3) NOT NULL CHECK (qty_m3 >= 0),
    client_unit_rate_usd NUMERIC(10,4)
        CHECK (client_unit_rate_usd IS NULL OR client_unit_rate_usd >= 0),
    unit_rate_m3 NUMERIC(10,4) NOT NULL CHECK (unit_rate_m3 >= 0),
    line_total_usd NUMERIC(12,2) NOT NULL CHECK (line_total_usd >= 0)
);

-- ============================================================================
-- Subcontractor Invoicing & Payment Certificates (Fleet Payables)
-- ============================================================================

CREATE TABLE IF NOT EXISTS subcontractor_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_no VARCHAR(64) UNIQUE NOT NULL,
    cert_no VARCHAR(64),
    subcontractor_id UUID NOT NULL REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
    vendor_code VARCHAR(32),
    vendor_name VARCHAR(255),
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    billing_period VARCHAR(64),
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
    fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
    amount_original NUMERIC(16,2),
    amount_usd_equivalent NUMERIC(14,2),
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    total_liters INT NOT NULL DEFAULT 0 CHECK (total_liters >= 0),
    total_m3 NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (total_m3 >= 0),
    gross_amount_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (gross_amount_usd >= 0),
    retention_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (retention_usd >= 0),
    penalties_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (penalties_usd >= 0),
    advances_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (advances_usd >= 0),
    net_payable_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (net_payable_usd >= 0),
    total_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_usd >= 0),
    paid_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_usd >= 0),
    due_date DATE,
    status VARCHAR(24) NOT NULL DEFAULT 'submitted'
        CHECK (status IN ('draft', 'submitted', 'approved', 'partially_paid', 'paid', 'rejected')),
    waybill_bundle_url VARCHAR(500),
    pdf_url VARCHAR(500),
    notes TEXT,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (period_end >= period_start)
);

CREATE TABLE IF NOT EXISTS subcontractor_invoice_lines (
    id BIGSERIAL PRIMARY KEY,
    invoice_id UUID NOT NULL REFERENCES subcontractor_invoices(id) ON DELETE CASCADE,
    subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    facility_id INT REFERENCES health_facilities(id),
    truck_plate VARCHAR(64),
    description VARCHAR(255),
    qty_m3 NUMERIC(12,3) NOT NULL CHECK (qty_m3 >= 0),
    trip_count INT NOT NULL DEFAULT 1 CHECK (trip_count >= 0),
    rate_type VARCHAR(16) NOT NULL DEFAULT 'per_m3'
        CHECK (rate_type IN ('per_m3', 'per_trip')),
    cost_rate_usd NUMERIC(10,4)
        CHECK (cost_rate_usd IS NULL OR cost_rate_usd >= 0),
    unit_rate_m3 NUMERIC(10,4) NOT NULL CHECK (unit_rate_m3 >= 0),
    pod_signed BOOLEAN NOT NULL DEFAULT TRUE,
    line_total_usd NUMERIC(12,2) NOT NULL CHECK (line_total_usd >= 0)
);

-- ============================================================================
-- Unified Tenant Payments Ledger (Client Receipts & Subcontractor Payouts)
-- ============================================================================

CREATE TABLE IF NOT EXISTS invoice_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_type VARCHAR(16) NOT NULL CHECK (invoice_type IN ('client', 'subcontractor')),
    invoice_id UUID NOT NULL,
    amount_usd NUMERIC(12,2) NOT NULL CHECK (amount_usd > 0),
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    amount_original NUMERIC(16,2),
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'
        CHECK (fx_regime IN ('STANDARD', 'SANAA', 'ADEN')),
    fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
    amount_usd_equivalent NUMERIC(14,2),
    payment_method VARCHAR(32) NOT NULL
        CHECK (payment_method IN (
            'USD_BANK_WIRE', 'BANK_TRANSFER', 'AL_KURAIMI_MKURAIMI', 'JAWALI',
            'FLOOSAK', 'ONECASH', 'CASH_OFFICE', 'EXCHANGE_HOUSE',
            'bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other'
        )),
    payment_method_other VARCHAR(120),
    wallet_provider VARCHAR(80),
    sender_name VARCHAR(160),
    sender_phone_or_wallet_id VARCHAR(120),
    transfer_ref VARCHAR(150),
    exchange_office VARCHAR(150),
    reference_no VARCHAR(150),
    receipt_url VARCHAR(500),
    receipt_attachment_ref VARCHAR(500),
    receipt_mime VARCHAR(80),
    receipt_size_bytes BIGINT,
    receipt_ref VARCHAR(120),
    paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    recorded_by UUID REFERENCES users(id),
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'confirmed', 'rejected')),
    notes TEXT,
    CHECK (payment_method <> 'other' OR (payment_method_other IS NOT NULL AND length(trim(payment_method_other)) > 0))
);

CREATE INDEX IF NOT EXISTS idx_clients_tenant_code ON clients(tenant_id, client_code);
CREATE INDEX IF NOT EXISTS idx_contracts_tenant_client ON contracts(tenant_id, client_id, status);
CREATE INDEX IF NOT EXISTS idx_subcontractors_tenant_code ON subcontractors(tenant_id, vendor_code);
CREATE INDEX IF NOT EXISTS idx_lta_rates_client_contract ON lta_rates(client_id, contract_id);
CREATE INDEX IF NOT EXISTS idx_facilities_client_contract ON health_facilities(client_id, contract_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_date ON daily_deliveries(delivery_date);
CREATE INDEX IF NOT EXISTS idx_deliveries_facility ON daily_deliveries(facility_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON daily_deliveries(status);
CREATE INDEX IF NOT EXISTS idx_deliveries_client_sub ON daily_deliveries(client_id, subcontractor_id, delivery_date);
CREATE INDEX IF NOT EXISTS idx_client_invoices_status ON client_invoices(status, period_start);
CREATE INDEX IF NOT EXISTS idx_client_invoices_client_contract ON client_invoices(client_id, contract_id, status);
CREATE INDEX IF NOT EXISTS idx_sub_invoices_sub_status ON subcontractor_invoices(subcontractor_id, status);
CREATE INDEX IF NOT EXISTS idx_sub_invoices_client ON subcontractor_invoices(client_id, contract_id, status);
CREATE INDEX IF NOT EXISTS idx_inv_payments_lookup ON invoice_payments(invoice_type, invoice_id);
CREATE INDEX IF NOT EXISTS idx_users_role_scopes ON users(role, client_id, subcontractor_id, source_id, beneficiary_id);

-- ============================================================================
-- 5-Portal Operational & Compliance Tables (Client- & Vendor-Agnostic)
-- ============================================================================

CREATE TABLE IF NOT EXISTS water_sources (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    vendor_id UUID NOT NULL,
    name VARCHAR(255) NOT NULL,
    code VARCHAR(64) NOT NULL,
    governorate VARCHAR(128) NOT NULL,
    district VARCHAR(128),
    gps_lat NUMERIC(10,7),
    gps_lng NUMERIC(10,7),
    owner_name VARCHAR(150),
    owner_phone VARCHAR(64),
    authority_approval_no VARCHAR(120),
    daily_capacity_m3 NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (daily_capacity_m3 >= 0),
    cost_per_m3_usd NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (cost_per_m3_usd >= 0),
    approval_status VARCHAR(32) NOT NULL DEFAULT 'pending_test'
        CHECK (approval_status IN (
            'pending_test', 'pending_client_approval', 'approved', 'suspended', 'rejected'
        )),
    onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'
        CHECK (onboarding_status IN ('self_registered', 'approved', 'suspended', 'rejected')),
    location_notes VARCHAR(255),
    is_backup BOOLEAN NOT NULL DEFAULT FALSE,
    custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS beneficiaries_hf (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    facility_id INT UNIQUE REFERENCES health_facilities(id) ON DELETE SET NULL,
    hf_code VARCHAR(64) NOT NULL,
    hf_name VARCHAR(255) NOT NULL,
    governorate VARCHAR(128) NOT NULL DEFAULT '',
    district VARCHAR(128),
    hub_destination VARCHAR(200) NOT NULL DEFAULT '',
    focal_point_name VARCHAR(150),
    focal_point_phone VARCHAR(64),
    focal_point_email VARCHAR(255),
    target_monthly_liters INT NOT NULL DEFAULT 100000 CHECK (target_monthly_liters > 0),
    duration_months INT NOT NULL DEFAULT 3 CHECK (duration_months > 0),
    storage_tank_capacity_l INT DEFAULT 20000 CHECK (storage_tank_capacity_l IS NULL OR storage_tank_capacity_l >= 0),
    onboarding_status VARCHAR(32) NOT NULL DEFAULT 'approved'
        CHECK (onboarding_status IN ('self_registered', 'approved', 'suspended', 'rejected')),
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive', 'suspended')),
    custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, hf_code)
);
CREATE INDEX IF NOT EXISTS idx_beneficiaries_hf_client_status ON beneficiaries_hf(tenant_id, client_id, status);

CREATE TABLE IF NOT EXISTS workbook_custom_columns (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    sheet_key VARCHAR(64) NOT NULL,
    column_key VARCHAR(64) NOT NULL,
    label VARCHAR(120) NOT NULL,
    data_type VARCHAR(24) NOT NULL DEFAULT 'text'
        CHECK (data_type IN ('text', 'number', 'date', 'boolean')),
    visible BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INT NOT NULL DEFAULT 0,
    created_by VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sheet_key, column_key)
);

CREATE TABLE IF NOT EXISTS water_quality_tests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    source_id UUID NOT NULL REFERENCES water_sources(id) ON DELETE CASCADE,
    client_id UUID NOT NULL REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE SET NULL,
    test_type VARCHAR(24) NOT NULL
        CHECK (test_type IN ('baseline', 'periodic', 'incident_retest')),
    ph NUMERIC(4,2) CHECK (ph IS NULL OR (ph >= 0 AND ph <= 14)),
    turbidity_ntu NUMERIC(8,3) CHECK (turbidity_ntu IS NULL OR turbidity_ntu >= 0),
    frc_mg_l NUMERIC(4,2) CHECK (frc_mg_l IS NULL OR (frc_mg_l >= 0 AND frc_mg_l <= 5.0)),
    tds NUMERIC(10,2) CHECK (tds IS NULL OR tds >= 0),
    fecal_coliform_cfu NUMERIC(10,2) CHECK (fecal_coliform_cfu IS NULL OR fecal_coliform_cfu >= 0),
    lab_name VARCHAR(255) NOT NULL,
    certificate_ref VARCHAR(150) NOT NULL,
    submitted_by_vendor_id UUID,
    client_approval_status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (client_approval_status IN ('pending', 'approved', 'rejected')),
    client_approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    client_approved_at TIMESTAMPTZ,
    expires_at DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fleet_tankers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    subcontractor_id UUID NOT NULL REFERENCES subcontractors(subcontractor_id) ON DELETE CASCADE,
    plate_no VARCHAR(64) NOT NULL,
    internal_code VARCHAR(64),
    capacity_m3 NUMERIC(8,2) NOT NULL CHECK (capacity_m3 > 0),
    tank_material VARCHAR(80),
    is_backup_fleet BOOLEAN NOT NULL DEFAULT FALSE,
    last_sterilization_date DATE,
    next_sterilization_due DATE,
    quarterly_f01_status VARCHAR(16) NOT NULL DEFAULT 'pass'
        CHECK (quarterly_f01_status IN ('pass', 'fail', 'expired')),
    quarterly_f01_due DATE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (subcontractor_id, plate_no)
);

CREATE TABLE IF NOT EXISTS monthly_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    client_id UUID NOT NULL REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID NOT NULL REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    beneficiary_id INT NOT NULL REFERENCES health_facilities(id) ON DELETE RESTRICT,
    month_yyyy_mm VARCHAR(7) NOT NULL CHECK (length(month_yyyy_mm) = 7),
    target_liters INT NOT NULL CHECK (target_liters > 0),
    approved_source_id UUID REFERENCES water_sources(id) ON DELETE SET NULL,
    assigned_subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE SET NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'approved', 'in_progress', 'completed', 'cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (client_id, contract_id, beneficiary_id, month_yyyy_mm)
);

CREATE TABLE IF NOT EXISTS dispatch_trips (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    waybill_no VARCHAR(100) UNIQUE NOT NULL,
    client_waybill_ref VARCHAR(100),
    sub_job_ref VARCHAR(100),
    plan_id UUID REFERENCES monthly_plans(id) ON DELETE SET NULL,
    source_id UUID NOT NULL REFERENCES water_sources(id) ON DELETE RESTRICT,
    subcontractor_id UUID NOT NULL REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
    tanker_id UUID NOT NULL REFERENCES fleet_tankers(id) ON DELETE RESTRICT,
    beneficiary_id INT NOT NULL REFERENCES health_facilities(id) ON DELETE RESTRICT,
    client_id UUID NOT NULL REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE SET NULL,
    driver_name VARCHAR(150) NOT NULL,
    driver_phone VARCHAR(64),
    -- F-04 Readiness
    f04_ok BOOLEAN NOT NULL DEFAULT FALSE,
    f04_checked_at TIMESTAMPTZ,
    -- F-05 Filling & Chlorination
    volume_loaded_l INT CHECK (volume_loaded_l IS NULL OR volume_loaded_l >= 0),
    chlorine_method VARCHAR(80),
    chlorine_dosage_g NUMERIC(10,3) CHECK (chlorine_dosage_g IS NULL OR chlorine_dosage_g >= 0),
    contact_time_minutes INT CHECK (contact_time_minutes IS NULL OR contact_time_minutes >= 0),
    source_frc_mg_l NUMERIC(4,2) CHECK (source_frc_mg_l IS NULL OR (source_frc_mg_l >= 0 AND source_frc_mg_l <= 5.0)),
    source_turbidity_ntu NUMERIC(8,3) CHECK (source_turbidity_ntu IS NULL OR source_turbidity_ntu >= 0),
    top_hatch_seal_id VARCHAR(100),
    discharge_valve_seal_id VARCHAR(100),
    departed_at TIMESTAMPTZ,
    -- F-06 Delivery & Beneficiary Verification
    arrived_at TIMESTAMPTZ,
    seals_intact BOOLEAN,
    delivery_frc_mg_l NUMERIC(4,2) CHECK (delivery_frc_mg_l IS NULL OR (delivery_frc_mg_l >= 0 AND delivery_frc_mg_l <= 5.0)),
    delivery_turbidity_ntu NUMERIC(8,3) CHECK (delivery_turbidity_ntu IS NULL OR delivery_turbidity_ntu >= 0),
    taste_ok BOOLEAN,
    visual_ok BOOLEAN,
    smell_ok BOOLEAN,
    volume_received_l INT CHECK (volume_received_l IS NULL OR volume_received_l >= 0),
    beneficiary_status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (beneficiary_status IN ('pending', 'confirmed', 'rejected')),
    beneficiary_confirmed_at TIMESTAMPTZ,
    beneficiary_notes TEXT,
    -- Lifecycle & Settlement Gate Status
    status VARCHAR(40) NOT NULL DEFAULT 'scheduled'
        CHECK (status IN (
            'scheduled', 'loading', 'in_transit',
            'delivered_pending_sub_proof', 'delivered_pending_beneficiary',
            'confirmed', 'rejected'
        )),
    client_invoice_green_light VARCHAR(24) NOT NULL DEFAULT 'locked'
        CHECK (client_invoice_green_light IN ('locked', 'green_lit', 'invoiced', 'paid')),
    subcontractor_payout_status VARCHAR(24) NOT NULL DEFAULT 'pending_proof'
        CHECK (subcontractor_payout_status IN ('pending_proof', 'verified', 'paid')),
    eta_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS capa_incidents (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    trip_id UUID REFERENCES dispatch_trips(id) ON DELETE SET NULL,
    source_id UUID REFERENCES water_sources(id) ON DELETE SET NULL,
    tanker_id UUID REFERENCES fleet_tankers(id) ON DELETE SET NULL,
    incident_type VARCHAR(32) NOT NULL
        CHECK (incident_type IN (
            'water_quality', 'seal_broken', 'delay', 'breakdown', 'security', 'short_volume'
        )),
    severity VARCHAR(16) NOT NULL
        CHECK (severity IN ('high', 'medium', 'low')),
    sla_hours INT NOT NULL DEFAULT 48 CHECK (sla_hours > 0),
    root_cause TEXT,
    corrective_action TEXT,
    status VARCHAR(24) NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'in_progress', 'closed')),
    due_at TIMESTAMPTZ,
    closed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bank_accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    owner_type VARCHAR(24) NOT NULL CHECK (owner_type IN ('vendor', 'subcontractor')),
    owner_id UUID NOT NULL,
    bank_name VARCHAR(255) NOT NULL,
    account_name VARCHAR(255) NOT NULL,
    account_number VARCHAR(120) NOT NULL,
    iban_or_swift VARCHAR(120),
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS settlement_ledger (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    trip_id UUID REFERENCES dispatch_trips(id) ON DELETE SET NULL,
    client_invoice_id UUID REFERENCES client_invoices(id) ON DELETE SET NULL,
    subcontractor_invoice_id UUID REFERENCES subcontractor_invoices(id) ON DELETE SET NULL,
    client_id UUID NOT NULL REFERENCES clients(client_id) ON DELETE RESTRICT,
    subcontractor_id UUID NOT NULL REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
    vendor_bank_account_id UUID REFERENCES bank_accounts(id) ON DELETE SET NULL,
    subcontractor_bank_account_id UUID REFERENCES bank_accounts(id) ON DELETE SET NULL,
    client_amount_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (client_amount_usd >= 0),
    subcontractor_amount_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (subcontractor_amount_usd >= 0),
    gross_margin_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
    fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
    amount_usd_equivalent NUMERIC(14,2),
    client_invoice_green_light VARCHAR(24) NOT NULL DEFAULT 'locked'
        CHECK (client_invoice_green_light IN ('locked', 'green_lit', 'invoiced', 'paid')),
    subcontractor_payout_status VARCHAR(24) NOT NULL DEFAULT 'pending_proof'
        CHECK (subcontractor_payout_status IN ('pending_proof', 'verified', 'paid')),
    reference_no VARCHAR(150),
    notes TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS access_audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_role VARCHAR(32) NOT NULL,
    action VARCHAR(120) NOT NULL,
    resource_type VARCHAR(64) NOT NULL,
    resource_id VARCHAR(120),
    target_role VARCHAR(32),
    outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('allowed', 'denied')),
    reason TEXT,
    ip_address VARCHAR(64),
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS portal_invite_links (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL,
    portal_role VARCHAR(32) NOT NULL
        CHECK (portal_role IN (
            'vendor_admin', 'client_portal', 'subcontractor_portal',
            'water_source_portal', 'beneficiary_portal'
        )),
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    label VARCHAR(200),
    target_host VARCHAR(255) NOT NULL,
    invite_email VARCHAR(255),
    email_domain VARCHAR(120),
    require_mfa BOOLEAN NOT NULL DEFAULT FALSE,
    resend_count INT NOT NULL DEFAULT 0 CHECK (resend_count >= 0),
    last_sent_at TIMESTAMPTZ,
    client_id UUID REFERENCES clients(client_id) ON DELETE CASCADE,
    subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE CASCADE,
    source_id UUID REFERENCES water_sources(id) ON DELETE CASCADE,
    beneficiary_id BIGINT REFERENCES health_facilities(id) ON DELETE CASCADE,
    single_use BOOLEAN NOT NULL DEFAULT TRUE,
    max_uses INT NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
    use_count INT NOT NULL DEFAULT 0 CHECK (use_count >= 0),
    status VARCHAR(20) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'redeemed', 'revoked', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    redeemed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    revoked_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_by_role VARCHAR(32) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_water_sources_status ON water_sources(tenant_id, approval_status);
CREATE INDEX IF NOT EXISTS idx_water_sources_vendor ON water_sources(vendor_id, is_backup);
CREATE INDEX IF NOT EXISTS idx_water_quality_tests_source_client ON water_quality_tests(source_id, client_id, client_approval_status);
CREATE INDEX IF NOT EXISTS idx_fleet_tankers_sub_status ON fleet_tankers(subcontractor_id, quarterly_f01_status, active);
CREATE INDEX IF NOT EXISTS idx_monthly_plans_lookup ON monthly_plans(client_id, beneficiary_id, month_yyyy_mm);
CREATE INDEX IF NOT EXISTS idx_dispatch_trips_client_status ON dispatch_trips(client_id, status, beneficiary_status);
CREATE INDEX IF NOT EXISTS idx_dispatch_trips_sub_status ON dispatch_trips(subcontractor_id, status, subcontractor_payout_status);
CREATE INDEX IF NOT EXISTS idx_dispatch_trips_source_ben ON dispatch_trips(source_id, beneficiary_id);
CREATE INDEX IF NOT EXISTS idx_capa_incidents_status ON capa_incidents(status, severity, due_at);
CREATE INDEX IF NOT EXISTS idx_bank_accounts_owner ON bank_accounts(tenant_id, owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_settlement_ledger_gates ON settlement_ledger(tenant_id, client_invoice_green_light, subcontractor_payout_status);
CREATE INDEX IF NOT EXISTS idx_settlement_ledger_parties ON settlement_ledger(client_id, subcontractor_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_time ON access_audit_logs(tenant_id, outcome, created_at);
CREATE INDEX IF NOT EXISTS idx_portal_invites_tenant_role ON portal_invite_links(tenant_id, portal_role, status);
CREATE INDEX IF NOT EXISTS idx_portal_invites_client ON portal_invite_links(tenant_id, client_id, portal_role);

-- ============================================================================
-- Unified Data Control Panel, Immutable Amendments, Period Locks & ERP Settings
-- ============================================================================

CREATE TABLE IF NOT EXISTS tenant_erp_settings (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    default_language VARCHAR(8) NOT NULL DEFAULT 'en' CHECK (default_language IN ('en', 'ar')),
    default_currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    default_fx_regime VARCHAR(24) NOT NULL DEFAULT 'SANAA'
        CHECK (default_fx_regime IN ('STANDARD', 'SANAA', 'ADEN')),
    weekend_days VARCHAR(32) NOT NULL DEFAULT 'Fri-Sat',
    default_tanker_capacity_l INT NOT NULL DEFAULT 20000 CHECK (default_tanker_capacity_l > 0),
    auto_lock_accounting_months BOOLEAN NOT NULL DEFAULT FALSE,
    auto_approve_self_registration BOOLEAN NOT NULL DEFAULT FALSE,
    focal_point_email VARCHAR(255),
    focal_point_phone VARCHAR(64),
    whatsapp_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    payment_wallets_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    fx_override_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    reconciliation_tolerance_pct NUMERIC(5,2) NOT NULL DEFAULT 2.00 CHECK (reconciliation_tolerance_pct >= 0),
    reconciliation_tolerance_m3 NUMERIC(8,3) NOT NULL DEFAULT 0.500 CHECK (reconciliation_tolerance_m3 >= 0),
    dual_approval_threshold_usd NUMERIC(14,2) NOT NULL DEFAULT 5000.00 CHECK (dual_approval_threshold_usd >= 0),
    annual_budget_cap_usd NUMERIC(16,2) CHECK (annual_budget_cap_usd IS NULL OR annual_budget_cap_usd >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS operational_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    item_type VARCHAR(32) NOT NULL
        CHECK (item_type IN (
            'lta_item', 'facility', 'water_source', 'tank_capacity',
            'dispatch_line_item', 'invoice_item'
        )),
    code VARCHAR(80) NOT NULL,
    name VARCHAR(255) NOT NULL,
    name_ar VARCHAR(255),
    description TEXT,
    unit VARCHAR(32) NOT NULL DEFAULT 'm3',
    qty NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (qty >= 0),
    unit_price NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD'
        CHECK (fx_regime IN ('STANDARD', 'SANAA', 'ADEN')),
    fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
    amount_usd_equivalent NUMERIC(14,2) NOT NULL DEFAULT 0,
    status VARCHAR(32) NOT NULL DEFAULT 'active'
        CHECK (status IN ('draft', 'active', 'settled', 'invoiced', 'archived')),
    accounting_period VARCHAR(7),
    source_table VARCHAR(64),
    source_record_id VARCHAR(120),
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_by VARCHAR(255),
    updated_by VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS amendments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entity_type VARCHAR(48) NOT NULL,
    entity_id VARCHAR(120) NOT NULL,
    version_before INT NOT NULL,
    version_after INT NOT NULL,
    reason TEXT NOT NULL,
    before_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    after_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
    fx_rate_to_usd NUMERIC(14,4) NOT NULL DEFAULT 1.0000 CHECK (fx_rate_to_usd > 0),
    delta_usd_equivalent NUMERIC(14,2) NOT NULL DEFAULT 0,
    requires_dual_approval BOOLEAN NOT NULL DEFAULT FALSE,
    approval_status VARCHAR(32) NOT NULL DEFAULT 'applied'
        CHECK (approval_status IN ('pending_second_approval', 'applied', 'rejected')),
    supervisor_override_reason TEXT,
    approved_by VARCHAR(255),
    approved_at TIMESTAMPTZ,
    actor_id VARCHAR(120),
    actor_email VARCHAR(255) NOT NULL,
    actor_role VARCHAR(48) NOT NULL,
    request_id VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounting_period_locks (
    period_yyyy_mm VARCHAR(7) PRIMARY KEY,
    status VARCHAR(16) NOT NULL DEFAULT 'closed'
        CHECK (status IN ('open', 'closed')),
    closed_by VARCHAR(255),
    closed_at TIMESTAMPTZ,
    close_reason TEXT,
    reopened_by VARCHAR(255),
    reopened_at TIMESTAMPTZ,
    reopen_reason TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_operational_items_type_status ON operational_items(item_type, status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_operational_items_code ON operational_items(code);
CREATE INDEX IF NOT EXISTS idx_amendments_entity ON amendments(entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_amendments_approval ON amendments(approval_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoice_payments_transfer_ref ON invoice_payments(transfer_ref);

-- ============================================================================
-- Native Workbook-Aligned Ledgers (Client Budget v9_2 + Subcontractor v1)
-- ============================================================================

CREATE TABLE IF NOT EXISTS budget_lines (
    id BIGSERIAL PRIMARY KEY,
    client_id UUID REFERENCES clients(client_id) ON DELETE RESTRICT,
    contract_id UUID REFERENCES contracts(contract_id) ON DELETE RESTRICT,
    facility_id INT REFERENCES health_facilities(id) ON DELETE SET NULL,
    facility_name VARCHAR(255) NOT NULL,
    lta_rate_id INT REFERENCES lta_rates(id) ON DELETE RESTRICT,
    hub_destination VARCHAR(200) NOT NULL,
    monthly_liters INT NOT NULL CHECK (monthly_liters > 0),
    duration_months INT NOT NULL CHECK (duration_months > 0),
    km_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
    km_non_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
    km_pumpy NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
    monthly_m3 NUMERIC(14,4) NOT NULL DEFAULT 0,
    total_liters BIGINT NOT NULL DEFAULT 0,
    total_m3 NUMERIC(14,4) NOT NULL DEFAULT 0,
    lta_water_rate NUMERIC(10,4) NOT NULL DEFAULT 0,
    road_rate_usd_m3 NUMERIC(12,4) NOT NULL DEFAULT 0,
    total_unit_rate_usd_m3 NUMERIC(12,4) NOT NULL DEFAULT 0,
    unit_rate_usd_liter NUMERIC(12,6) NOT NULL DEFAULT 0,
    monthly_cost_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
    total_period_cost_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    remarks TEXT,
    custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_by VARCHAR(255),
    updated_by VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subcontractor_contracts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
    subcontractor_name VARCHAR(255) NOT NULL,
    contract_ref VARCHAR(80) NOT NULL,
    governorate_area VARCHAR(160),
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    start_date DATE,
    end_date DATE,
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('draft', 'active', 'completed', 'suspended')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subcontractor_rate_lines (
    id BIGSERIAL PRIMARY KEY,
    subcontractor_contract_id UUID REFERENCES subcontractor_contracts(id) ON DELETE SET NULL,
    subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE RESTRICT,
    facility_id INT REFERENCES health_facilities(id) ON DELETE SET NULL,
    facility_name VARCHAR(255) NOT NULL DEFAULT '',
    governorate_area VARCHAR(160) NOT NULL DEFAULT '',
    assigned_monthly_liters INT NOT NULL CHECK (assigned_monthly_liters > 0),
    duration_months INT NOT NULL DEFAULT 12 CHECK (duration_months > 0),
    water_rate_usd_m3 NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (water_rate_usd_m3 >= 0),
    asphalt_rate_usd_km NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (asphalt_rate_usd_km >= 0),
    non_asphalt_rate_usd_km NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (non_asphalt_rate_usd_km >= 0),
    pumpy_rate_usd_km NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (pumpy_rate_usd_km >= 0),
    km_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
    km_non_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
    km_pumpy NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
    assigned_monthly_m3 NUMERIC(14,4) NOT NULL DEFAULT 0,
    total_assigned_liters BIGINT NOT NULL DEFAULT 0,
    total_rate_usd_m3 NUMERIC(12,4) NOT NULL DEFAULT 0,
    unit_rate_usd_liter NUMERIC(12,6) NOT NULL DEFAULT 0,
    monthly_payable_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
    contracted_payable_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    delivered_liters BIGINT NOT NULL DEFAULT 0,
    earned_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    remaining_balance_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS waybill_trip_logs (
    id BIGSERIAL PRIMARY KEY,
    delivery_date DATE NOT NULL,
    waybill_dn_no VARCHAR(120) NOT NULL,
    facility_id INT REFERENCES health_facilities(id) ON DELETE RESTRICT,
    facility_name VARCHAR(255) NOT NULL DEFAULT '',
    subcontractor_id UUID REFERENCES subcontractors(subcontractor_id) ON DELETE SET NULL,
    truck_plate VARCHAR(64) NOT NULL DEFAULT '',
    driver_name_phone VARCHAR(200) NOT NULL DEFAULT '',
    qty_delivered_liters INT NOT NULL CHECK (qty_delivered_liters > 0),
    frc_chlorine_mg_l NUMERIC(5,2)
        CHECK (frc_chlorine_mg_l IS NULL OR (frc_chlorine_mg_l >= 0 AND frc_chlorine_mg_l <= 5.0)),
    tanker_clean BOOLEAN NOT NULL DEFAULT TRUE,
    receiver_sign_status VARCHAR(24) NOT NULL DEFAULT 'Pending'
        CHECK (receiver_sign_status IN ('Pending', 'Signed', 'Rejected')),
    receiver_signed_by VARCHAR(255),
    receiver_signed_at TIMESTAMPTZ,
    receiver_locked BOOLEAN NOT NULL DEFAULT FALSE,
    source_confirmed_liters INT,
    source_frc_mg_l NUMERIC(5,2),
    source_confirmed_by VARCHAR(255),
    source_confirmed_at TIMESTAMPTZ,
    daily_delivery_id BIGINT,
    remarks TEXT,
    entered_by VARCHAR(255),
    custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
    version INT NOT NULL DEFAULT 1,
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workbook_reconciliation_snapshots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    filename VARCHAR(255) NOT NULL,
    workbook_year INT NOT NULL DEFAULT 2026,
    sheet_summary_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    discrepancies_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    imported_by VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_budget_lines_client ON budget_lines(client_id, facility_id);
CREATE INDEX IF NOT EXISTS idx_sub_rate_lines_sub ON subcontractor_rate_lines(subcontractor_id, facility_id);
CREATE INDEX IF NOT EXISTS idx_waybill_logs_date_fac ON waybill_trip_logs(delivery_date, facility_id);
CREATE INDEX IF NOT EXISTS idx_waybill_logs_sub ON waybill_trip_logs(subcontractor_id, delivery_date);

INSERT INTO tenant_erp_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- Reference Seed Data: 28 Locked Regional LTA Rate Rows (LRPS-9176019)
-- Client and contract IDs are assigned at provision/seed time per tenant.
-- ============================================================================
INSERT INTO lta_rates (
    rate_code, hub_fo, governorate, destination, distance_band_km, truck_capacity_m3, lookup_key,
    client_unit_rate_usd, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate,
    lta_ref, effective_date, valid_until, is_locked
) VALUES
    -- Aden Field Office (6 destinations)
    ('ADN-01', 'Aden FO',     'Aden',               'Aden',               '0-25 km',  20.00, 'Aden FO | Aden',               1.0000, 1.0000, 0.7000, 0.7500, 0.8500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('ADN-02', 'Aden FO',     'Abyan',              'Abyan',              '10-40 km', 20.00, 'Aden FO | Abyan',              1.0000, 1.0000, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('ADN-03', 'Aden FO',     'Lahj',               'Lahj',               '10-35 km', 20.00, 'Aden FO | Lahj',               1.0000, 1.0000, 0.7000, 0.7500, 0.9500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('ADN-04', 'Aden FO',     'Al Dhale''e',        'Al Dhale''e',        '20-60 km', 20.00, 'Aden FO | Al Dhale''e',        1.1000, 1.1000, 0.8500, 0.9500, 1.2500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('ADN-05', 'Aden FO',     'Shabwah',            'Shabwah',            '25-80 km', 20.00, 'Aden FO | Shabwah',            1.1500, 1.1500, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('ADN-06', 'Aden FO',     'Taizz (South)',      'Taizz (South)',      '20-60 km', 20.00, 'Aden FO | Taizz (South)',      1.1000, 1.1000, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),

    -- Mukalla Field Office (4 destinations)
    ('MKL-01', 'Mukalla FO',  'Hadramaut (Coast)',  'Hadramaut (Coast)',  '0-30 km',  20.00, 'Mukalla FO | Hadramaut (Coast)',  1.0500, 1.0500, 0.7500, 0.8500, 1.1000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('MKL-02', 'Mukalla FO',  'Hadramaut (Valley)', 'Hadramaut (Valley)', '20-70 km', 20.00, 'Mukalla FO | Hadramaut (Valley)', 1.1500, 1.1500, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('MKL-03', 'Mukalla FO',  'Al Maharah',         'Al Maharah',         '25-90 km', 20.00, 'Mukalla FO | Al Maharah',         1.2500, 1.2500, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('MKL-04', 'Mukalla FO',  'Socotra',            'Socotra',            '10-50 km', 15.00, 'Mukalla FO | Socotra',            1.4500, 1.4500, 1.1500, 1.3000, 1.5500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),

    -- Sana'a Field Office (9 destinations)
    ('SAN-01', 'Sana''a FO',  'Amanat Al Asimah',   'Amanat Al Asimah',   '0-20 km',  20.00, 'Sana''a FO | Amanat Al Asimah',   0.9500, 0.9500, 0.6500, 0.7500, 0.9000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-02', 'Sana''a FO',  'Sana''a',            'Sana''a',            '10-40 km', 20.00, 'Sana''a FO | Sana''a',            1.0000, 1.0000, 0.7500, 0.8500, 1.0500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-03', 'Sana''a FO',  'Amran',              'Amran',              '15-50 km', 20.00, 'Sana''a FO | Amran',              1.0500, 1.0500, 0.8000, 0.9000, 1.1500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-04', 'Sana''a FO',  'Dhamar',             'Dhamar',             '15-45 km', 20.00, 'Sana''a FO | Dhamar',             1.0000, 1.0000, 0.7500, 0.8500, 1.0500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-05', 'Sana''a FO',  'Al Bayda',           'Al Bayda',           '20-65 km', 20.00, 'Sana''a FO | Al Bayda',           1.1500, 1.1500, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-06', 'Sana''a FO',  'Marib',              'Marib',              '20-75 km', 20.00, 'Sana''a FO | Marib',              1.2000, 1.2000, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-07', 'Sana''a FO',  'Al Jawf',            'Al Jawf',            '25-80 km', 20.00, 'Sana''a FO | Al Jawf',            1.2500, 1.2500, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-08', 'Sana''a FO',  'Al Mahwit',          'Al Mahwit',          '15-55 km', 15.00, 'Sana''a FO | Al Mahwit',          1.1000, 1.1000, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAN-09', 'Sana''a FO',  'Raymah',             'Raymah',             '20-60 km', 15.00, 'Sana''a FO | Raymah',             1.2000, 1.2000, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),

    -- Ibb Field Office (3 destinations)
    ('IBB-01', 'Ibb FO',      'Ibb',                'Ibb',                '0-30 km',  20.00, 'Ibb FO | Ibb',                1.0000, 1.0000, 0.7500, 0.8500, 1.1000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('IBB-02', 'Ibb FO',      'Taizz (North)',      'Taizz (North)',      '15-55 km', 20.00, 'Ibb FO | Taizz (North)',      1.1000, 1.1000, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('IBB-03', 'Ibb FO',      'Al Dhale''e (North)','Al Dhale''e (North)','20-60 km', 20.00, 'Ibb FO | Al Dhale''e (North)',1.1500, 1.1500, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),

    -- Hodeidah Field Office (4 destinations)
    ('HOD-01', 'Hodeidah FO', 'Al Hudaydah',        'Al Hudaydah',        '0-25 km',  20.00, 'Hodeidah FO | Al Hudaydah',        0.9500, 0.9500, 0.7000, 0.8000, 1.0000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('HOD-02', 'Hodeidah FO', 'Hajjah',             'Hajjah',             '20-65 km', 20.00, 'Hodeidah FO | Hajjah',             1.1500, 1.1500, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('HOD-03', 'Hodeidah FO', 'Al Mahwit (West)',   'Al Mahwit (West)',   '15-50 km', 15.00, 'Hodeidah FO | Al Mahwit (West)',   1.1000, 1.1000, 0.8500, 0.9500, 1.1500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('HOD-04', 'Hodeidah FO', 'Raymah (West)',      'Raymah (West)',      '20-55 km', 15.00, 'Hodeidah FO | Raymah (West)',      1.1500, 1.1500, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),

    -- Sa'ada Field Office (2 destinations)
    ('SAD-01', 'Sa''ada FO',  'Sa''adah',           'Sa''adah',           '10-45 km', 20.00, 'Sa''ada FO | Sa''adah',           1.2000, 1.2000, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE),
    ('SAD-02', 'Sa''ada FO',  'Hajjah (North)',     'Hajjah (North)',     '20-70 km', 20.00, 'Sa''ada FO | Hajjah (North)',     1.2000, 1.2000, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2025-06-20', '2028-06-20', TRUE)
ON CONFLICT (lookup_key) DO NOTHING;

-- Seed default branding row (overridden per tenant by tenant_provisioner.py)
INSERT INTO tenant_branding (
    id, display_name, logo_url, favicon_url,
    primary_color, secondary_color, accent_color,
    invoice_prefix_client, invoice_prefix_sub
)
VALUES (
    1,
    'Water Trucking ERP Tenant',
    '/assets/tenant_logo.png',
    '/assets/tenant_logo.png',
    '#1B54B2',
    '#1E8FBC',
    '#B88B00',
    'INV-CL-',
    'INV-SUB-'
)
ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- Party-Scoped Evidence & Document Vault
-- ============================================================================

CREATE TABLE IF NOT EXISTS document_attachments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entity_type VARCHAR(64) NOT NULL,
    entity_id VARCHAR(128) NOT NULL,
    doc_type VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(120) NOT NULL,
    file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
    sha256_hash VARCHAR(64) NOT NULL,
    storage_key VARCHAR(512) NOT NULL,
    version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    supersedes_doc_id UUID REFERENCES document_attachments(id) ON DELETE SET NULL,
    verification_status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (verification_status IN ('pending', 'verified', 'rejected')),
    verified_by VARCHAR(255),
    verified_at TIMESTAMPTZ,
    rejection_reason TEXT,
    uploaded_by_role VARCHAR(64) NOT NULL,
    uploaded_by VARCHAR(255) NOT NULL,
    owner_client_id VARCHAR(128),
    owner_subcontractor_id VARCHAR(128),
    owner_source_id VARCHAR(128),
    owner_beneficiary_id VARCHAR(128),
    deleted_at TIMESTAMPTZ,
    deleted_by VARCHAR(255),
    delete_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS document_access_audit (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    document_id UUID,
    action VARCHAR(48) NOT NULL,
    actor_role VARCHAR(64) NOT NULL,
    actor_email VARCHAR(255) NOT NULL,
    outcome VARCHAR(24) NOT NULL DEFAULT 'allowed',
    detail TEXT,
    request_id VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_doc_attach_entity ON document_attachments(entity_type, entity_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_doc_attach_sha ON document_attachments(entity_type, entity_id, sha256_hash);
CREATE INDEX IF NOT EXISTS idx_doc_attach_status ON document_attachments(verification_status, doc_type);
CREATE INDEX IF NOT EXISTS idx_doc_audit_doc ON document_access_audit(document_id, created_at DESC);

-- ============================================================================
-- Enterprise Accounting Core: Chart of Accounts, Double-Entry GL, Tax,
-- Cash & Bank Reconciliation, IAS 21 FX Revaluation, and Fiscal Years
-- ============================================================================

CREATE TABLE IF NOT EXISTS gl_accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    code VARCHAR(32) UNIQUE NOT NULL,
    name VARCHAR(255) NOT NULL,
    name_ar VARCHAR(255),
    account_type VARCHAR(24) NOT NULL
        CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
    normal_balance VARCHAR(6) NOT NULL
        CHECK (normal_balance IN ('debit', 'credit')),
    parent_code VARCHAR(32),
    is_control BOOLEAN NOT NULL DEFAULT FALSE,
    is_posting BOOLEAN NOT NULL DEFAULT TRUE,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    cash_flow_category VARCHAR(24) NOT NULL DEFAULT 'operating'
        CHECK (cash_flow_category IN ('operating', 'investing', 'financing', 'cash_equivalent', 'none')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fiscal_years (
    year_code VARCHAR(16) PRIMARY KEY,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'closed')),
    closed_by VARCHAR(255),
    closed_at TIMESTAMPTZ,
    closing_journal_id UUID,
    retained_earnings_net_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (end_date >= start_date)
);

CREATE TABLE IF NOT EXISTS gl_journal_entries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entry_no VARCHAR(64) UNIQUE NOT NULL,
    entry_date DATE NOT NULL,
    accounting_period VARCHAR(7) NOT NULL,
    entry_type VARCHAR(32) NOT NULL DEFAULT 'manual',
    reference_type VARCHAR(48),
    reference_id VARCHAR(128),
    description TEXT NOT NULL,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
    fx_rate_to_usd NUMERIC(18,6) NOT NULL DEFAULT 1.000000 CHECK (fx_rate_to_usd > 0),
    total_debit_usd NUMERIC(16,2) NOT NULL CHECK (total_debit_usd > 0),
    total_credit_usd NUMERIC(16,2) NOT NULL CHECK (total_credit_usd > 0),
    status VARCHAR(24) NOT NULL DEFAULT 'posted'
        CHECK (status IN ('draft', 'posted', 'reversed')),
    reversed_by_journal_id UUID,
    reverses_journal_id UUID,
    created_by VARCHAR(255) NOT NULL DEFAULT 'system',
    posted_by VARCHAR(255),
    posted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (total_debit_usd = total_credit_usd)
);

CREATE TABLE IF NOT EXISTS gl_journal_lines (
    id BIGSERIAL PRIMARY KEY,
    journal_id UUID NOT NULL REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
    line_no INT NOT NULL,
    account_code VARCHAR(32) NOT NULL REFERENCES gl_accounts(code) ON DELETE RESTRICT,
    description TEXT,
    party_type VARCHAR(32),
    party_id VARCHAR(128),
    cost_center VARCHAR(64),
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    debit_orig NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit_orig >= 0),
    credit_orig NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit_orig >= 0),
    debit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (debit_usd >= 0),
    credit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (credit_usd >= 0),
    CHECK ((debit_usd > 0 AND credit_usd = 0) OR (credit_usd > 0 AND debit_usd = 0))
);

CREATE TABLE IF NOT EXISTS tax_codes (
    code VARCHAR(32) PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    tax_type VARCHAR(16) NOT NULL
        CHECK (tax_type IN ('vat', 'wht', 'sales_tax', 'exempt')),
    rate_pct NUMERIC(6,4) NOT NULL DEFAULT 0 CHECK (rate_pct >= 0 AND rate_pct <= 100),
    effective_from DATE NOT NULL DEFAULT '2025-01-01',
    gl_account_code VARCHAR(32) NOT NULL REFERENCES gl_accounts(code) ON DELETE RESTRICT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bank_reconciliations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    bank_account_id UUID,
    gl_account_code VARCHAR(32) NOT NULL DEFAULT '1010' REFERENCES gl_accounts(code) ON DELETE RESTRICT,
    statement_date DATE NOT NULL,
    statement_ending_balance_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    book_balance_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    unreconciled_difference_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    status VARCHAR(24) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'finalized')),
    reconciled_by VARCHAR(255),
    finalized_at TIMESTAMPTZ,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bank_statement_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    bank_account_id UUID,
    gl_account_code VARCHAR(32) NOT NULL DEFAULT '1010',
    statement_date DATE NOT NULL,
    value_date DATE,
    reference_no VARCHAR(150),
    description TEXT,
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    amount_orig NUMERIC(16,2) NOT NULL DEFAULT 0,
    amount_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    match_status VARCHAR(24) NOT NULL DEFAULT 'unmatched'
        CHECK (match_status IN ('unmatched', 'matched', 'reconciled')),
    matched_payment_id UUID,
    matched_journal_id UUID,
    reconciliation_id UUID REFERENCES bank_reconciliations(id) ON DELETE SET NULL,
    imported_by VARCHAR(255) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fx_revaluation_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    period_yyyy_mm VARCHAR(7) NOT NULL,
    as_of_date DATE NOT NULL,
    fx_regime VARCHAR(24) NOT NULL DEFAULT 'STANDARD',
    rates_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    total_gain_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    total_loss_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    net_fx_impact_usd NUMERIC(16,2) NOT NULL DEFAULT 0,
    journal_id UUID REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
    created_by VARCHAR(255) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gl_je_period ON gl_journal_entries(accounting_period, entry_date, status);
CREATE INDEX IF NOT EXISTS idx_gl_je_ref ON gl_journal_entries(reference_type, reference_id);
CREATE INDEX IF NOT EXISTS idx_gl_lines_journal ON gl_journal_lines(journal_id);
CREATE INDEX IF NOT EXISTS idx_gl_lines_acct ON gl_journal_lines(account_code);
CREATE INDEX IF NOT EXISTS idx_gl_lines_party ON gl_journal_lines(party_type, party_id, account_code);
CREATE INDEX IF NOT EXISTS idx_bank_stmt_status ON bank_statement_lines(gl_account_code, match_status, statement_date);

-- Sub-Ledger Entries (Clients AR 1200, Subcontractors AP 2100 / Advances 1250, Water Sources AP 2110)
CREATE TABLE IF NOT EXISTS party_ledger_entries (
    id BIGSERIAL PRIMARY KEY,
    journal_entry_id UUID NOT NULL REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
    gl_account_code VARCHAR(32) NOT NULL REFERENCES gl_accounts(code) ON DELETE RESTRICT,
    entry_date DATE NOT NULL,
    due_date DATE,
    party_type VARCHAR(24) NOT NULL
        CHECK (party_type IN ('client', 'subcontractor', 'water_source')),
    party_id VARCHAR(128) NOT NULL,
    reference_type VARCHAR(48) NOT NULL DEFAULT 'JE',
    reference_id VARCHAR(128),
    reference_no VARCHAR(64),
    description TEXT NOT NULL DEFAULT '',
    currency VARCHAR(8) NOT NULL DEFAULT 'USD',
    debit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (debit_usd >= 0),
    credit_usd NUMERIC(16,2) NOT NULL DEFAULT 0 CHECK (credit_usd >= 0),
    status VARCHAR(24) NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'settled', 'reversed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((debit_usd > 0 AND credit_usd = 0) OR (credit_usd > 0 AND debit_usd = 0))
);
CREATE INDEX IF NOT EXISTS idx_party_ledger_lookup ON party_ledger_entries(party_type, party_id, entry_date, id);
CREATE INDEX IF NOT EXISTS idx_party_ledger_acct ON party_ledger_entries(gl_account_code, party_type, party_id);
CREATE INDEX IF NOT EXISTS idx_party_ledger_je ON party_ledger_entries(journal_entry_id);

-- Credit Notes & Debit Notes (Clients, Subcontractors, Water Sources)
CREATE TABLE IF NOT EXISTS credit_debit_notes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    note_no VARCHAR(64) UNIQUE NOT NULL,
    note_type VARCHAR(16) NOT NULL
        CHECK (note_type IN ('credit_note', 'debit_note')),
    party_type VARCHAR(24) NOT NULL
        CHECK (party_type IN ('client', 'subcontractor', 'water_source')),
    party_id VARCHAR(128) NOT NULL,
    invoice_or_cert_id VARCHAR(128),
    amount_usd NUMERIC(16,2) NOT NULL CHECK (amount_usd > 0),
    reason TEXT NOT NULL,
    entry_date DATE NOT NULL,
    journal_entry_id UUID REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
    status VARCHAR(24) NOT NULL DEFAULT 'posted'
        CHECK (status IN ('draft', 'posted', 'reversed')),
    created_by VARCHAR(255) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cd_notes_party ON credit_debit_notes(party_type, party_id, entry_date);

-- Party Payments (Client Receipts, Subcontractor Payouts/Advances/Offsets, Water Source Payouts)
CREATE TABLE IF NOT EXISTS party_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    payment_no VARCHAR(64) UNIQUE NOT NULL,
    direction VARCHAR(24) NOT NULL
        CHECK (direction IN ('receipt', 'payout', 'advance', 'advance_offset')),
    party_type VARCHAR(24) NOT NULL
        CHECK (party_type IN ('client', 'subcontractor', 'water_source')),
    party_id VARCHAR(128) NOT NULL,
    invoice_or_cert_id VARCHAR(128),
    payment_method VARCHAR(64) NOT NULL DEFAULT 'BANK_TRANSFER',
    bank_reference VARCHAR(150),
    amount_usd NUMERIC(16,2) NOT NULL CHECK (amount_usd > 0),
    payment_date DATE NOT NULL,
    journal_entry_id UUID REFERENCES gl_journal_entries(id) ON DELETE RESTRICT,
    notes TEXT,
    created_by VARCHAR(255) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_party_payments_party ON party_payments(party_type, party_id, payment_date);

-- Granular Cell / Row / Column / Sheet Locking Registry
CREATE TABLE IF NOT EXISTS workbook_cell_locks (
    id VARCHAR(64) PRIMARY KEY,
    sheet_key VARCHAR(64) NOT NULL,
    lock_scope VARCHAR(16) NOT NULL CHECK (lock_scope IN ('cell', 'row', 'column', 'sheet')),
    row_id VARCHAR(128) NOT NULL DEFAULT '',
    col_key VARCHAR(128) NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    locked_by VARCHAR(255) NOT NULL,
    locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (sheet_key, lock_scope, row_id, col_key)
);
CREATE INDEX IF NOT EXISTS idx_wb_cell_locks_sheet ON workbook_cell_locks(sheet_key, lock_scope);
