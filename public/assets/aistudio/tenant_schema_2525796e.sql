-- Isolated Tenant Database Schema (v3: White-Label + Client & Subcontractor Invoicing + Payments)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE tenant_branding (
    id INT PRIMARY KEY DEFAULT 1,
    display_name VARCHAR(255) NOT NULL,
    logo_url VARCHAR(500) DEFAULT '/assets/wac_logo.png',
    favicon_url VARCHAR(500) DEFAULT '/assets/wac_logo.png',
    primary_color VARCHAR(16) DEFAULT '#1B54B2',
    secondary_color VARCHAR(16) DEFAULT '#1E8FBC',
    accent_color VARCHAR(16) DEFAULT '#B88B00',
    dark_mode_default BOOLEAN DEFAULT TRUE,
    invoice_prefix_client VARCHAR(24) DEFAULT 'INV-CL-',
    invoice_prefix_sub VARCHAR(24) DEFAULT 'INV-SUB-',
    tax_id VARCHAR(100),
    bank_details_json JSONB DEFAULT '{}'::jsonb,
    footer_text TEXT,
    support_email VARCHAR(255),
    support_phone VARCHAR(64),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    role VARCHAR(32) NOT NULL CHECK (role IN ('wac_admin', 'client_who', 'subcontractor')),
    org_name VARCHAR(255) NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE lta_rates (
    id SERIAL PRIMARY KEY,
    hub_fo VARCHAR(64) NOT NULL,
    destination VARCHAR(128) NOT NULL,
    lookup_key VARCHAR(200) UNIQUE NOT NULL,
    water_cost_m3 NUMERIC(10,4) NOT NULL,
    asphalt_km_rate NUMERIC(10,4) NOT NULL,
    non_asphalt_km_rate NUMERIC(10,4) NOT NULL,
    pumpy_km_rate NUMERIC(10,4) NOT NULL,
    lta_ref VARCHAR(64) DEFAULT 'LRPS-9176019',
    valid_until DATE DEFAULT '2028-06-20',
    is_locked BOOLEAN DEFAULT TRUE
);

CREATE TABLE health_facilities (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    hub_fo VARCHAR(64) NOT NULL,
    destination VARCHAR(128) NOT NULL,
    lta_rate_id INT REFERENCES lta_rates(id),
    monthly_liters INT NOT NULL CHECK (monthly_liters > 0),
    duration_months INT NOT NULL CHECK (duration_months > 0),
    km_asphalt NUMERIC(10,2) DEFAULT 0,
    km_non_asphalt NUMERIC(10,2) DEFAULT 0,
    km_pumpy NUMERIC(10,2) DEFAULT 0,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE subcontractor_rates (
    id SERIAL PRIMARY KEY,
    subcontractor_id UUID REFERENCES users(id),
    facility_id INT REFERENCES health_facilities(id),
    water_cost_m3 NUMERIC(10,4) NOT NULL DEFAULT 0,
    asphalt_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0,
    non_asphalt_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0,
    pumpy_km_rate NUMERIC(10,4) NOT NULL DEFAULT 0,
    UNIQUE (subcontractor_id, facility_id)
);

CREATE TABLE daily_deliveries (
    id BIGSERIAL PRIMARY KEY,
    facility_id INT REFERENCES health_facilities(id) NOT NULL,
    delivery_date DATE NOT NULL,
    qty_liters INT NOT NULL CHECK (qty_liters >= 0),
    waybill_no VARCHAR(100),
    truck_plate VARCHAR(64),
    driver_name VARCHAR(150),
    frc_mg_l NUMERIC(4,2),
    tanker_clean BOOLEAN DEFAULT TRUE,
    status VARCHAR(20) DEFAULT 'Pending' CHECK (status IN ('Pending', 'Verified', 'Rejected')),
    entered_by UUID REFERENCES users(id),
    verified_by UUID REFERENCES users(id),
    remarks TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Client Invoicing (e.g., WHO Yemen billing)
CREATE TABLE client_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_no VARCHAR(64) UNIQUE NOT NULL,
    client_name VARCHAR(255) NOT NULL DEFAULT 'WHO Yemen',
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    total_liters INT NOT NULL DEFAULT 0,
    total_m3 NUMERIC(12,3) NOT NULL DEFAULT 0,
    subtotal_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    tax_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    total_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    paid_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    due_date DATE,
    status VARCHAR(24) DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'partially_paid', 'paid', 'overdue', 'void')),
    pdf_url VARCHAR(500),
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE client_invoice_lines (
    id BIGSERIAL PRIMARY KEY,
    invoice_id UUID REFERENCES client_invoices(id) ON DELETE CASCADE,
    facility_id INT REFERENCES health_facilities(id),
    description VARCHAR(255),
    qty_m3 NUMERIC(12,3) NOT NULL,
    unit_rate_m3 NUMERIC(10,4) NOT NULL,
    line_total_usd NUMERIC(12,2) NOT NULL
);

-- Subcontractor Invoicing (Payables)
CREATE TABLE subcontractor_invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_no VARCHAR(64) UNIQUE NOT NULL,
    subcontractor_id UUID REFERENCES users(id) NOT NULL,
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    total_liters INT NOT NULL DEFAULT 0,
    total_m3 NUMERIC(12,3) NOT NULL DEFAULT 0,
    total_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    paid_usd NUMERIC(12,2) NOT NULL DEFAULT 0,
    due_date DATE,
    status VARCHAR(24) DEFAULT 'submitted' CHECK (status IN ('draft', 'submitted', 'approved', 'partially_paid', 'paid', 'rejected')),
    waybill_bundle_url VARCHAR(500),
    pdf_url VARCHAR(500),
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE subcontractor_invoice_lines (
    id BIGSERIAL PRIMARY KEY,
    invoice_id UUID REFERENCES subcontractor_invoices(id) ON DELETE CASCADE,
    facility_id INT REFERENCES health_facilities(id),
    description VARCHAR(255),
    qty_m3 NUMERIC(12,3) NOT NULL,
    unit_rate_m3 NUMERIC(10,4) NOT NULL,
    line_total_usd NUMERIC(12,2) NOT NULL
);

-- Unified Payments Ledger (Client Receipts + Subcontractor Payouts)
CREATE TABLE invoice_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    invoice_type VARCHAR(16) NOT NULL CHECK (invoice_type IN ('client', 'subcontractor')),
    invoice_id UUID NOT NULL,
    amount_usd NUMERIC(12,2) NOT NULL CHECK (amount_usd > 0),
    payment_method VARCHAR(32) NOT NULL CHECK (payment_method IN ('bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other')),
    payment_method_other VARCHAR(120),
    reference_no VARCHAR(150),
    receipt_url VARCHAR(500),
    paid_at TIMESTAMPTZ DEFAULT NOW(),
    recorded_by UUID REFERENCES users(id),
    status VARCHAR(24) DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
    notes TEXT
);

CREATE INDEX idx_deliveries_date ON daily_deliveries(delivery_date);
CREATE INDEX idx_deliveries_facility ON daily_deliveries(facility_id);
CREATE INDEX idx_inv_payments_lookup ON invoice_payments(invoice_type, invoice_id);

-- Seed Aden FO LTA rates (LRPS-9176019)
INSERT INTO lta_rates (hub_fo, destination, lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate) VALUES
('Aden FO', 'Abyan', 'Aden FO | Abyan', 1.00, 0.85, 0.95, 1.20),
('Aden FO', 'Aden',  'Aden FO | Aden',  1.00, 0.70, 0.75, 0.85),
('Aden FO', 'Lahj',  'Aden FO | Lahj',  1.00, 0.70, 0.75, 0.95)
ON CONFLICT (lookup_key) DO NOTHING;

INSERT INTO tenant_branding (id, display_name, primary_color, secondary_color, accent_color)
VALUES (1, 'Alwehda Alarabia Oil Services Co Ltd', '#1B54B2', '#1E8FBC', '#B88B00')
ON CONFLICT (id) DO NOTHING;
