-- ============================================================================
-- Isolated Tenant Database Schema: tenant_<slug> (Phase 1 - v3)
-- Provisioned inside a dedicated PostgreSQL database per tenant.
-- Zero shared business tables across tenants.
-- Includes all 28 locked UNICEF/WHO Yemen LTA destinations (LRPS-9176019).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS tenant_branding (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    display_name VARCHAR(255) NOT NULL,
    logo_url VARCHAR(500) NOT NULL DEFAULT '/assets/wac_logo.png',
    favicon_url VARCHAR(500) NOT NULL DEFAULT '/assets/wac_logo.png',
    primary_color VARCHAR(16) NOT NULL DEFAULT '#1B54B2',
    secondary_color VARCHAR(16) NOT NULL DEFAULT '#1E8FBC',
    accent_color VARCHAR(16) NOT NULL DEFAULT '#B88B00',
    dark_mode_default BOOLEAN NOT NULL DEFAULT TRUE,
    invoice_prefix_client VARCHAR(24) NOT NULL DEFAULT 'INV-CL-',
    invoice_prefix_sub VARCHAR(24) NOT NULL DEFAULT 'INV-SUB-',
    tax_id VARCHAR(100),
    bank_details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    footer_text TEXT DEFAULT 'All deliveries verified under LRPS-9176019 water quality & FRC compliance standards.',
    support_email VARCHAR(255),
    support_phone VARCHAR(64),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    role VARCHAR(32) NOT NULL CHECK (role IN ('wac_admin', 'client_who', 'subcontractor')),
    org_name VARCHAR(255) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lta_rates (
    id SERIAL PRIMARY KEY,
    hub_fo VARCHAR(64) NOT NULL,
    destination VARCHAR(128) NOT NULL,
    lookup_key VARCHAR(200) UNIQUE NOT NULL,
    water_cost_m3 NUMERIC(10,4) NOT NULL CHECK (water_cost_m3 >= 0),
    asphalt_km_rate NUMERIC(10,4) NOT NULL CHECK (asphalt_km_rate >= 0),
    non_asphalt_km_rate NUMERIC(10,4) NOT NULL CHECK (non_asphalt_km_rate >= 0),
    pumpy_km_rate NUMERIC(10,4) NOT NULL CHECK (pumpy_km_rate >= 0),
    lta_ref VARCHAR(64) NOT NULL DEFAULT 'LRPS-9176019',
    valid_until DATE NOT NULL DEFAULT '2028-06-20',
    is_locked BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS health_facilities (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    hub_fo VARCHAR(64) NOT NULL,
    hub_fo_other VARCHAR(120),
    destination VARCHAR(128) NOT NULL,
    lta_rate_id INT REFERENCES lta_rates(id),
    monthly_liters INT NOT NULL CHECK (monthly_liters > 0),
    duration_months INT NOT NULL CHECK (duration_months > 0),
    km_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_asphalt >= 0),
    km_non_asphalt NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_non_asphalt >= 0),
    km_pumpy NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (km_pumpy >= 0),
    road_type_other VARCHAR(120),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subcontractor_rates (
    id SERIAL PRIMARY KEY,
    subcontractor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    facility_id INT NOT NULL REFERENCES health_facilities(id) ON DELETE CASCADE,
    water_cost_m3 NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (water_cost_m3 >= 0),
    asphalt_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (asphalt_km_rate >= 0),
    non_asphalt_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (non_asphalt_km_rate >= 0),
    pumpy_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (pumpy_km_rate >= 0),
    UNIQUE (subcontractor_id, facility_id)
);

CREATE TABLE IF NOT EXISTS daily_deliveries (
    id BIGSERIAL PRIMARY KEY,
    facility_id INT NOT NULL REFERENCES health_facilities(id) ON DELETE RESTRICT,
    delivery_date DATE NOT NULL,
    qty_liters INT NOT NULL CHECK (qty_liters >= 0),
    waybill_no VARCHAR(100),
    truck_plate VARCHAR(64),
    driver_name VARCHAR(150),
    frc_mg_l NUMERIC(4,2) CHECK (frc_mg_l IS NULL OR (frc_mg_l >= 0 AND frc_mg_l <= 5.0)),
    tanker_clean BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(20) NOT NULL DEFAULT 'Pending'
        CHECK (status IN ('Pending', 'Verified', 'Rejected')),
    entered_by UUID REFERENCES users(id),
    verified_by UUID REFERENCES users(id),
    remarks TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Client Invoicing (WHO Yemen LTA Receivables)
CREATE TABLE IF NOT EXISTS client_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_no VARCHAR(64) UNIQUE NOT NULL,
    client_name VARCHAR(255) NOT NULL DEFAULT 'WHO Yemen',
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    total_liters INT NOT NULL DEFAULT 0 CHECK (total_liters >= 0),
    total_m3 NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (total_m3 >= 0),
    subtotal_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (subtotal_usd >= 0),
    tax_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (tax_usd >= 0),
    total_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_usd >= 0),
    paid_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_usd >= 0),
    due_date DATE,
    status VARCHAR(24) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'issued', 'partially_paid', 'paid', 'overdue', 'void')),
    pdf_url VARCHAR(500),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (period_end >= period_start)
);

CREATE TABLE IF NOT EXISTS client_invoice_lines (
    id BIGSERIAL PRIMARY KEY,
    invoice_id UUID NOT NULL REFERENCES client_invoices(id) ON DELETE CASCADE,
    facility_id INT REFERENCES health_facilities(id),
    description VARCHAR(255),
    qty_m3 NUMERIC(12,3) NOT NULL CHECK (qty_m3 >= 0),
    unit_rate_m3 NUMERIC(10,4) NOT NULL CHECK (unit_rate_m3 >= 0),
    line_total_usd NUMERIC(12,2) NOT NULL CHECK (line_total_usd >= 0)
);

-- Subcontractor Invoicing (Fleet Payables)
CREATE TABLE IF NOT EXISTS subcontractor_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_no VARCHAR(64) UNIQUE NOT NULL,
    subcontractor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    total_liters INT NOT NULL DEFAULT 0 CHECK (total_liters >= 0),
    total_m3 NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (total_m3 >= 0),
    total_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_usd >= 0),
    paid_usd NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_usd >= 0),
    due_date DATE,
    status VARCHAR(24) NOT NULL DEFAULT 'submitted'
        CHECK (status IN ('draft', 'submitted', 'approved', 'partially_paid', 'paid', 'rejected')),
    waybill_bundle_url VARCHAR(500),
    pdf_url VARCHAR(500),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (period_end >= period_start)
);

CREATE TABLE IF NOT EXISTS subcontractor_invoice_lines (
    id BIGSERIAL PRIMARY KEY,
    invoice_id UUID NOT NULL REFERENCES subcontractor_invoices(id) ON DELETE CASCADE,
    facility_id INT REFERENCES health_facilities(id),
    description VARCHAR(255),
    qty_m3 NUMERIC(12,3) NOT NULL CHECK (qty_m3 >= 0),
    unit_rate_m3 NUMERIC(10,4) NOT NULL CHECK (unit_rate_m3 >= 0),
    line_total_usd NUMERIC(12,2) NOT NULL CHECK (line_total_usd >= 0)
);

-- Unified Tenant Payments Ledger (Client Receipts & Subcontractor Payouts)
CREATE TABLE IF NOT EXISTS invoice_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_type VARCHAR(16) NOT NULL CHECK (invoice_type IN ('client', 'subcontractor')),
    invoice_id UUID NOT NULL,
    amount_usd NUMERIC(12,2) NOT NULL CHECK (amount_usd > 0),
    payment_method VARCHAR(32) NOT NULL
        CHECK (payment_method IN ('bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other')),
    payment_method_other VARCHAR(120),
    reference_no VARCHAR(150),
    receipt_url VARCHAR(500),
    paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    recorded_by UUID REFERENCES users(id),
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'confirmed', 'rejected')),
    notes TEXT,
    CHECK (payment_method <> 'other' OR (payment_method_other IS NOT NULL AND length(trim(payment_method_other)) > 0))
);

CREATE INDEX IF NOT EXISTS idx_deliveries_date ON daily_deliveries(delivery_date);
CREATE INDEX IF NOT EXISTS idx_deliveries_facility ON daily_deliveries(facility_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON daily_deliveries(status);
CREATE INDEX IF NOT EXISTS idx_client_invoices_status ON client_invoices(status, period_start);
CREATE INDEX IF NOT EXISTS idx_sub_invoices_sub_status ON subcontractor_invoices(subcontractor_id, status);
CREATE INDEX IF NOT EXISTS idx_inv_payments_lookup ON invoice_payments(invoice_type, invoice_id);

-- ============================================================================
-- Seed all 28 locked UNICEF / WHO Yemen LTA destinations
-- Reference: LRPS-9176019 (Annex D - BAFO WAC), valid until 2028-06-20
-- ============================================================================
INSERT INTO lta_rates (
    hub_fo, destination, lookup_key,
    water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate,
    lta_ref, valid_until, is_locked
) VALUES
    -- Aden Field Office (6 destinations)
    ('Aden FO',     'Aden',               'Aden FO | Aden',               1.0000, 0.7000, 0.7500, 0.8500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Aden FO',     'Abyan',              'Aden FO | Abyan',              1.0000, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Aden FO',     'Lahj',               'Aden FO | Lahj',               1.0000, 0.7000, 0.7500, 0.9500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Aden FO',     'Al Dhale''e',        'Aden FO | Al Dhale''e',        1.1000, 0.8500, 0.9500, 1.2500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Aden FO',     'Shabwah',            'Aden FO | Shabwah',            1.1500, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Aden FO',     'Taizz (South)',      'Aden FO | Taizz (South)',      1.1000, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2028-06-20', TRUE),

    -- Mukalla Field Office (4 destinations)
    ('Mukalla FO',  'Hadramaut (Coast)',  'Mukalla FO | Hadramaut (Coast)',  1.0500, 0.7500, 0.8500, 1.1000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Mukalla FO',  'Hadramaut (Valley)', 'Mukalla FO | Hadramaut (Valley)', 1.1500, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Mukalla FO',  'Al Maharah',         'Mukalla FO | Al Maharah',         1.2500, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Mukalla FO',  'Socotra',            'Mukalla FO | Socotra',            1.4500, 1.1500, 1.3000, 1.5500, 'LRPS-9176019', '2028-06-20', TRUE),

    -- Sana'a Field Office (9 destinations)
    ('Sana''a FO',  'Amanat Al Asimah',   'Sana''a FO | Amanat Al Asimah',   0.9500, 0.6500, 0.7500, 0.9000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Sana''a',            'Sana''a FO | Sana''a',            1.0000, 0.7500, 0.8500, 1.0500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Amran',              'Sana''a FO | Amran',              1.0500, 0.8000, 0.9000, 1.1500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Dhamar',             'Sana''a FO | Dhamar',             1.0000, 0.7500, 0.8500, 1.0500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Al Bayda',           'Sana''a FO | Al Bayda',           1.1500, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Marib',              'Sana''a FO | Marib',              1.2000, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Al Jawf',            'Sana''a FO | Al Jawf',            1.2500, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Al Mahwit',          'Sana''a FO | Al Mahwit',          1.1000, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sana''a FO',  'Raymah',             'Sana''a FO | Raymah',             1.2000, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2028-06-20', TRUE),

    -- Ibb Field Office (3 destinations)
    ('Ibb FO',      'Ibb',                'Ibb FO | Ibb',                1.0000, 0.7500, 0.8500, 1.1000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Ibb FO',      'Taizz (North)',      'Ibb FO | Taizz (North)',      1.1000, 0.8500, 0.9500, 1.2000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Ibb FO',      'Al Dhale''e (North)','Ibb FO | Al Dhale''e (North)',1.1500, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2028-06-20', TRUE),

    -- Hodeidah Field Office (4 destinations)
    ('Hodeidah FO', 'Al Hudaydah',        'Hodeidah FO | Al Hudaydah',        0.9500, 0.7000, 0.8000, 1.0000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Hodeidah FO', 'Hajjah',             'Hodeidah FO | Hajjah',             1.1500, 0.8500, 1.0000, 1.2500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Hodeidah FO', 'Al Mahwit (West)',   'Hodeidah FO | Al Mahwit (West)',   1.1000, 0.8500, 0.9500, 1.1500, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Hodeidah FO', 'Raymah (West)',      'Hodeidah FO | Raymah (West)',      1.1500, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2028-06-20', TRUE),

    -- Sa'ada Field Office (2 destinations)
    ('Sa''ada FO',  'Sa''adah',           'Sa''ada FO | Sa''adah',           1.2000, 0.9000, 1.0500, 1.3000, 'LRPS-9176019', '2028-06-20', TRUE),
    ('Sa''ada FO',  'Hajjah (North)',     'Sa''ada FO | Hajjah (North)',     1.2000, 0.9500, 1.1000, 1.3500, 'LRPS-9176019', '2028-06-20', TRUE)
ON CONFLICT (lookup_key) DO NOTHING;

-- Seed default branding row (overridden per tenant by tenant_provisioner.py)
INSERT INTO tenant_branding (
    id, display_name, logo_url, favicon_url,
    primary_color, secondary_color, accent_color,
    invoice_prefix_client, invoice_prefix_sub
)
VALUES (
    1,
    'Alwehda Alarabia Oil Services Co Ltd',
    '/assets/wac_logo.png',
    '/assets/wac_logo.png',
    '#1B54B2',
    '#1E8FBC',
    '#B88B00',
    'INV-CL-',
    'INV-SUB-'
)
ON CONFLICT (id) DO NOTHING;
