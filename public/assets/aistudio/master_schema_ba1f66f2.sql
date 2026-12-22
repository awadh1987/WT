-- Control Plane Database: wac_platform_master (v3)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE billing_plans (
    id SERIAL PRIMARY KEY,
    code VARCHAR(32) UNIQUE NOT NULL,
    name VARCHAR(100) NOT NULL,
    monthly_price_usd NUMERIC(10,2) NOT NULL DEFAULT 0,
    max_facilities INT NOT NULL DEFAULT 10,
    max_subcontractors INT NOT NULL DEFAULT 5,
    features_json JSONB DEFAULT '{}'::jsonb,
    is_active BOOLEAN DEFAULT TRUE
);

CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    slug VARCHAR(64) UNIQUE NOT NULL,
    subdomain VARCHAR(128) UNIQUE NOT NULL,
    custom_domain VARCHAR(255) UNIQUE,
    db_name VARCHAR(128) UNIQUE NOT NULL,
    org_name VARCHAR(255) NOT NULL,
    logo_url VARCHAR(500) DEFAULT '/assets/wac_logo.png',
    favicon_url VARCHAR(500) DEFAULT '/assets/wac_logo.png',
    brand_primary VARCHAR(16) DEFAULT '#1B54B2',
    brand_secondary VARCHAR(16) DEFAULT '#1E8FBC',
    brand_accent VARCHAR(16) DEFAULT '#B88B00',
    currency_code VARCHAR(8) DEFAULT 'USD',
    plan_id INT REFERENCES billing_plans(id),
    subscription_status VARCHAR(24) DEFAULT 'active' CHECK (subscription_status IN ('trial', 'active', 'past_due', 'suspended')),
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE platform_subscriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) NOT NULL,
    plan_id INT REFERENCES billing_plans(id) NOT NULL,
    status VARCHAR(24) DEFAULT 'active' CHECK (status IN ('trial', 'active', 'past_due', 'suspended')),
    current_period_start TIMESTAMPTZ DEFAULT NOW(),
    current_period_end TIMESTAMPTZ,
    grace_period_ends_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE platform_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID REFERENCES tenants(id) NOT NULL,
    amount_usd NUMERIC(12,2) NOT NULL CHECK (amount_usd > 0),
    payment_method VARCHAR(32) NOT NULL CHECK (payment_method IN ('bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other')),
    payment_method_other VARCHAR(120),
    payment_ref VARCHAR(150),
    receipt_url VARCHAR(500),
    status VARCHAR(24) DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected')),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    verified_at TIMESTAMPTZ
);

CREATE TABLE super_admins (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO billing_plans (code, name, monthly_price_usd, max_facilities, max_subcontractors) VALUES
('starter', 'Starter', 49.00, 10, 5),
('pro', 'Professional', 129.00, 50, 25),
('enterprise', 'Enterprise', 299.00, 500, 200)
ON CONFLICT (code) DO NOTHING;

INSERT INTO tenants (slug, subdomain, db_name, org_name, brand_primary, brand_secondary, brand_accent, subscription_status)
VALUES ('wac-ye', 'wac-ye.water-erp.online', 'tenant_wac_ye', 'Alwehda Alarabia Oil Services Co Ltd', '#1B54B2', '#1E8FBC', '#B88B00', 'active')
ON CONFLICT (slug) DO NOTHING;
