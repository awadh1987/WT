-- WAC Water Trucking ERP PostgreSQL Schema
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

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

CREATE INDEX idx_deliveries_date ON daily_deliveries(delivery_date);
CREATE INDEX idx_deliveries_facility ON daily_deliveries(facility_id);

-- Seed 4 active WHO Yemen Health Facilities (linked to Aden FO)
INSERT INTO lta_rates (hub_fo, destination, lookup_key, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate) VALUES
('Aden FO', 'Abyan', 'Aden FO | Abyan', 1.00, 0.85, 0.95, 1.20),
('Aden FO', 'Aden',  'Aden FO | Aden',  1.00, 0.70, 0.75, 0.85),
('Aden FO', 'Lahj',  'Aden FO | Lahj',  1.00, 0.70, 0.75, 0.95)
ON CONFLICT (lookup_key) DO NOTHING;
