-- ============================================================================
-- Control Plane Database: wac_platform_master (Phase 1 - v3)
-- Stores SaaS billing plans, tenant registry, white-label brand metadata,
-- platform subscriptions, platform payments, and super_admins.
-- Zero tenant operational/business data is stored in this database.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS billing_plans (
    id SERIAL PRIMARY KEY,
    code VARCHAR(32) UNIQUE NOT NULL,
    name VARCHAR(100) NOT NULL,
    monthly_price_usd NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (monthly_price_usd >= 0),
    max_facilities INT NOT NULL DEFAULT 10 CHECK (max_facilities > 0),
    max_subcontractors INT NOT NULL DEFAULT 5 CHECK (max_subcontractors > 0),
    features_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS super_admins (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    slug VARCHAR(64) UNIQUE NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
    subdomain VARCHAR(128) UNIQUE NOT NULL,
    custom_domain VARCHAR(255) UNIQUE,
    db_name VARCHAR(128) UNIQUE NOT NULL CHECK (db_name ~ '^tenant_[a-z0-9_]{3,50}$'),
    org_name VARCHAR(255) NOT NULL,
    logo_url VARCHAR(500) NOT NULL DEFAULT '/assets/wac_logo.png',
    favicon_url VARCHAR(500) NOT NULL DEFAULT '/assets/wac_logo.png',
    brand_primary VARCHAR(16) NOT NULL DEFAULT '#1B54B2',
    brand_secondary VARCHAR(16) NOT NULL DEFAULT '#1E8FBC',
    brand_accent VARCHAR(16) NOT NULL DEFAULT '#B88B00',
    email_footer TEXT DEFAULT 'Powered by Multi-Tenant Water Trucking ERP',
    invoice_header_text TEXT,
    currency_code VARCHAR(8) NOT NULL DEFAULT 'USD',
    plan_id INT REFERENCES billing_plans(id),
    plan_tier VARCHAR(32) NOT NULL DEFAULT 'enterprise',
    subscription_status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (subscription_status IN ('trial', 'active', 'past_due', 'suspended')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_subscriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    plan_id INT NOT NULL REFERENCES billing_plans(id),
    status VARCHAR(24) NOT NULL DEFAULT 'active'
        CHECK (status IN ('trial', 'active', 'past_due', 'suspended')),
    billing_cycle VARCHAR(24) NOT NULL DEFAULT 'monthly'
        CHECK (billing_cycle IN ('monthly', 'quarterly', 'annual', 'other')),
    billing_cycle_other VARCHAR(100),
    current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    current_period_end TIMESTAMPTZ,
    grace_period_ends_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (billing_cycle <> 'other' OR (billing_cycle_other IS NOT NULL AND length(trim(billing_cycle_other)) > 0))
);

CREATE TABLE IF NOT EXISTS platform_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    amount_usd NUMERIC(12,2) NOT NULL CHECK (amount_usd > 0),
    payment_method VARCHAR(32) NOT NULL
        CHECK (payment_method IN ('bank_transfer', 'kuraimi', 'wire_usd', 'cash', 'cheque', 'other')),
    payment_method_other VARCHAR(120),
    payment_ref VARCHAR(150),
    receipt_url VARCHAR(500),
    status VARCHAR(24) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'verified', 'rejected')),
    verified_by UUID REFERENCES super_admins(id),
    verified_at TIMESTAMPTZ,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (payment_method <> 'other' OR (payment_method_other IS NOT NULL AND length(trim(payment_method_other)) > 0))
);

CREATE INDEX IF NOT EXISTS idx_tenants_subdomain ON tenants(subdomain);
CREATE INDEX IF NOT EXISTS idx_tenants_custom_domain ON tenants(custom_domain);
CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(subscription_status);
CREATE INDEX IF NOT EXISTS idx_platform_subscriptions_tenant ON platform_subscriptions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_platform_payments_tenant ON platform_payments(tenant_id, status);

-- Seed platform billing tiers
INSERT INTO billing_plans (code, name, monthly_price_usd, max_facilities, max_subcontractors, features_json) VALUES
(
    'starter',
    'Starter',
    49.00,
    10,
    5,
    '{"white_label": true, "excel_roundtrip": true, "custom_domain": false, "api_access": false}'::jsonb
),
(
    'pro',
    'Professional',
    129.00,
    50,
    25,
    '{"white_label": true, "excel_roundtrip": true, "custom_domain": true, "api_access": true}'::jsonb
),
(
    'enterprise',
    'Enterprise',
    299.00,
    500,
    200,
    '{"white_label": true, "excel_roundtrip": true, "custom_domain": true, "api_access": true, "dedicated_sla": true}'::jsonb
)
ON CONFLICT (code) DO NOTHING;

-- Seed initial anchor tenant: Alwehda Alarabia Oil Services Co Ltd (wac-ye)
INSERT INTO tenants (
    slug,
    subdomain,
    db_name,
    org_name,
    logo_url,
    favicon_url,
    brand_primary,
    brand_secondary,
    brand_accent,
    invoice_header_text,
    plan_id,
    plan_tier,
    subscription_status
)
SELECT
    'wac-ye',
    'wac-ye.water-erp.online',
    'tenant_wac_ye',
    'Alwehda Alarabia Oil Services Co Ltd',
    '/assets/wac_logo.png',
    '/assets/wac_logo.png',
    '#1B54B2',
    '#1E8FBC',
    '#B88B00',
    'Alwehda Alarabia Oil Services Co Ltd — Water Trucking & Logistics Division',
    bp.id,
    'enterprise',
    'active'
FROM billing_plans bp
WHERE bp.code = 'enterprise'
ON CONFLICT (slug) DO NOTHING;

-- Seed initial subscription record for wac-ye
INSERT INTO platform_subscriptions (
    tenant_id,
    plan_id,
    status,
    billing_cycle,
    current_period_start,
    current_period_end,
    grace_period_ends_at
)
SELECT
    t.id,
    bp.id,
    'active',
    'annual',
    NOW(),
    NOW() + INTERVAL '365 days',
    NOW() + INTERVAL '372 days'
FROM tenants t
JOIN billing_plans bp ON bp.code = 'enterprise'
WHERE t.slug = 'wac-ye'
  AND NOT EXISTS (
      SELECT 1 FROM platform_subscriptions ps WHERE ps.tenant_id = t.id
  );
