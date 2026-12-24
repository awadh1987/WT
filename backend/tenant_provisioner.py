"""
Tenant Provisioner — Phase 1 (Database-per-Tenant Isolation)
Creates an isolated PostgreSQL database (`tenant_<slug>`), registers the tenant
and subscription inside `wac_platform_master`, applies `tenant_schema.sql`
(including all 28 locked LRPS-9176019 LTA destinations), and seeds tenant-specific
branding plus the initial Tenant Admin account using salted scrypt password hashing.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

SLUG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$")
HEX_COLOR_PATTERN = re.compile(r"^#[0-9A-Fa-f]{6}$")
EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
ALLOWED_PLANS = {"starter", "pro", "enterprise"}
ALLOWED_CYCLES = {"monthly", "quarterly", "annual", "other"}

SCHEMA_DIR = Path(__file__).resolve().parent
TENANT_SCHEMA_PATH = SCHEMA_DIR / "tenant_schema.sql"


@dataclass(frozen=True)
class TenantProvisionConfig:
    slug: str
    org_name: str
    subdomain: str
    db_name: str
    plan_code: str = "enterprise"
    billing_cycle: str = "monthly"
    billing_cycle_other: Optional[str] = None
    logo_url: str = "/assets/wac_logo.png"
    favicon_url: str = "/assets/wac_logo.png"
    brand_primary: str = "#1B54B2"
    brand_secondary: str = "#1E8FBC"
    brand_accent: str = "#B88B00"
    admin_email: str = ""
    admin_full_name: str = "Tenant Administrator"
    admin_password: Optional[str] = None


RESERVED_SLUGS: frozenset[str] = frozenset(
    {
        "www",
        "admin",
        "api",
        "vendor",
        "wac",
        "root",
        "app",
        "auth",
        "mail",
        "smtp",
        "ftp",
        "cdn",
        "static",
        "assets",
        "status",
        "health",
        "billing",
        "support",
        "help",
        "portal",
        "master",
        "platform",
        "system",
        "superadmin",
        "localhost",
    }
)


def validate_slug(slug: str) -> str:
    cleaned = slug.strip().lower()
    if not SLUG_PATTERN.match(cleaned):
        raise ValueError(
            "Invalid tenant slug. Use 3-50 lowercase letters, numbers, or hyphens "
            "(must start and end with an alphanumeric character)."
        )
    return cleaned


def validate_onboarding_slug(
    slug: str,
    *,
    existing_slugs: Optional[set[str]] = None,
) -> str:
    """Strict validation for new self-registered vendor slugs (blocks reserved names & collisions)."""
    cleaned = validate_slug(slug)
    if "--" in cleaned:
        raise ValueError(f"Slug '{cleaned}' cannot contain consecutive hyphens.")
    if cleaned in RESERVED_SLUGS:
        raise ValueError(f"Slug '{cleaned}' is reserved and cannot be registered.")
    if existing_slugs and cleaned in {s.strip().lower() for s in existing_slugs}:
        raise ValueError(f"Slug '{cleaned}' is already registered or pending review.")
    return cleaned


def build_db_name(slug: str) -> str:
    valid_slug = validate_slug(slug)
    return f"tenant_{valid_slug.replace('-', '_')}"


def validate_hex_color(value: str, field_name: str) -> str:
    cleaned = value.strip()
    if not HEX_COLOR_PATTERN.match(cleaned):
        raise ValueError(f"{field_name} must be a 6-digit hex color (e.g., #1B54B2).")
    return cleaned.upper()


def hash_password_scrypt(password: str, *, salt: Optional[bytes] = None) -> str:
    """Hash a password using stdlib hashlib.scrypt with a 16-byte random salt."""
    if not password or len(password) < 8:
        raise ValueError("Admin password must be at least 8 characters long.")
    raw_salt = salt if salt is not None else secrets.token_bytes(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=raw_salt,
        n=16384,
        r=8,
        p=1,
        dklen=32,
    )
    salt_b64 = base64.b64encode(raw_salt).decode("ascii")
    hash_b64 = base64.b64encode(derived).decode("ascii")
    return f"scrypt$16384$8$1${salt_b64}${hash_b64}"


def verify_password_scrypt(password: str, stored_hash: str) -> bool:
    try:
        algo, n_str, r_str, p_str, salt_b64, expected_b64 = stored_hash.split("$")
        if algo != "scrypt":
            return False
        raw_salt = base64.b64decode(salt_b64.encode("ascii"))
        expected = base64.b64decode(expected_b64.encode("ascii"))
        derived = hashlib.scrypt(
            password.encode("utf-8"),
            salt=raw_salt,
            n=int(n_str),
            r=int(r_str),
            p=int(p_str),
            dklen=len(expected),
        )
        return secrets.compare_digest(derived, expected)
    except Exception:
        return False


def build_provision_config(
    slug: str,
    org_name: str,
    subdomain: Optional[str] = None,
    plan_code: str = "enterprise",
    billing_cycle: str = "monthly",
    billing_cycle_other: Optional[str] = None,
    logo_url: str = "",
    favicon_url: str = "",
    brand_primary: str = "#0F766E",
    brand_secondary: str = "#0284C7",
    brand_accent: str = "#D97706",
    admin_email: Optional[str] = None,
    admin_full_name: str = "Tenant Administrator",
    admin_password: Optional[str] = None,
) -> TenantProvisionConfig:
    valid_slug = validate_slug(slug)
    clean_org = org_name.strip()
    if not clean_org:
        raise ValueError("org_name must not be empty.")

    root_domain = os.getenv("ROOT_DOMAIN", "wts-ye.online").strip().lower()
    resolved_subdomain = (subdomain or f"{valid_slug}.{root_domain}").strip().lower()

    clean_plan = plan_code.strip().lower()
    if clean_plan not in ALLOWED_PLANS:
        raise ValueError(f"Unsupported plan_code '{plan_code}'. Choose from: {sorted(ALLOWED_PLANS)}.")

    clean_cycle = billing_cycle.strip().lower()
    if clean_cycle not in ALLOWED_CYCLES:
        raise ValueError(f"Unsupported billing_cycle '{billing_cycle}'. Choose from: {sorted(ALLOWED_CYCLES)}.")
    if clean_cycle == "other" and not (billing_cycle_other and billing_cycle_other.strip()):
        raise ValueError("billing_cycle_other is required when billing_cycle is 'other'.")

    resolved_email = (admin_email or f"admin@{resolved_subdomain}").strip().lower()
    if not EMAIL_PATTERN.match(resolved_email):
        raise ValueError(f"Invalid admin_email: {resolved_email}")

    return TenantProvisionConfig(
        slug=valid_slug,
        org_name=clean_org,
        subdomain=resolved_subdomain,
        db_name=build_db_name(valid_slug),
        plan_code=clean_plan,
        billing_cycle=clean_cycle,
        billing_cycle_other=billing_cycle_other.strip() if billing_cycle_other else None,
        logo_url=logo_url.strip(),
        favicon_url=favicon_url.strip(),
        brand_primary=validate_hex_color(brand_primary, "brand_primary"),
        brand_secondary=validate_hex_color(brand_secondary, "brand_secondary"),
        brand_accent=validate_hex_color(brand_accent, "brand_accent"),
        admin_email=resolved_email,
        admin_full_name=admin_full_name.strip() or "Tenant Administrator",
        admin_password=admin_password,
    )


def _get_pg_password() -> str:
    password = os.getenv("POSTGRES_PASSWORD")
    if not password:
        raise RuntimeError(
            "POSTGRES_PASSWORD environment variable is required to connect to PostgreSQL."
        )
    return password


def provision_tenant_db(config: TenantProvisionConfig, *, dry_run: bool = False) -> dict:
    """
    Provision an isolated PostgreSQL tenant database, apply tenant_schema.sql,
    seed tenant_branding, and seed the default wac_admin user.
    """
    if not TENANT_SCHEMA_PATH.is_file():
        raise FileNotFoundError(f"Tenant schema file not found at {TENANT_SCHEMA_PATH}")

    admin_password = config.admin_password or os.getenv("DEFAULT_TENANT_ADMIN_PASSWORD")
    if not admin_password:
        if dry_run:
            admin_password = "DryRunPreviewPassword!2026"
        else:
            raise RuntimeError(
                "Provide --admin-password or set DEFAULT_TENANT_ADMIN_PASSWORD in the environment "
                "so the initial Tenant Admin account is created securely."
            )

    password_hash = hash_password_scrypt(admin_password)

    summary = {
        "slug": config.slug,
        "subdomain": config.subdomain,
        "db_name": config.db_name,
        "org_name": config.org_name,
        "plan_code": config.plan_code,
        "admin_email": config.admin_email,
        "schema_path": str(TENANT_SCHEMA_PATH),
        "dry_run": dry_run,
    }

    if dry_run:
        return summary

    import psycopg2
    from psycopg2 import sql
    from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT

    pg_host = os.getenv("POSTGRES_HOST", "localhost")
    pg_port = os.getenv("POSTGRES_PORT", "5432")
    pg_user = os.getenv("POSTGRES_USER", "wac_admin")
    pg_pass = _get_pg_password()
    master_db = os.getenv("MASTER_DB", "wac_platform_master")

    # 1. Connect to Control Plane DB and create isolated database safely via sql.Identifier
    master_conn = psycopg2.connect(
        host=pg_host,
        port=pg_port,
        user=pg_user,
        password=pg_pass,
        dbname=master_db,
    )
    master_conn.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
    try:
        with master_conn.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (config.db_name,))
            db_created = False
            if not cur.fetchone():
                cur.execute(
                    sql.SQL("CREATE DATABASE {}").format(sql.Identifier(config.db_name))
                )
                db_created = True

            cur.execute("SELECT id FROM billing_plans WHERE code = %s", (config.plan_code,))
            plan_row = cur.fetchone()
            plan_id = plan_row[0] if plan_row else None

            cur.execute(
                """
                INSERT INTO tenants (
                    slug, subdomain, db_name, org_name,
                    logo_url, favicon_url,
                    brand_primary, brand_secondary, brand_accent,
                    plan_id, plan_tier, subscription_status
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'active')
                ON CONFLICT (slug) DO UPDATE SET
                    subdomain = EXCLUDED.subdomain,
                    org_name = EXCLUDED.org_name,
                    logo_url = EXCLUDED.logo_url,
                    favicon_url = EXCLUDED.favicon_url,
                    brand_primary = EXCLUDED.brand_primary,
                    brand_secondary = EXCLUDED.brand_secondary,
                    brand_accent = EXCLUDED.brand_accent,
                    updated_at = NOW()
                RETURNING id
                """,
                (
                    config.slug,
                    config.subdomain,
                    config.db_name,
                    config.org_name,
                    config.logo_url,
                    config.favicon_url,
                    config.brand_primary,
                    config.brand_secondary,
                    config.brand_accent,
                    plan_id,
                    config.plan_code,
                ),
            )
            tenant_id = cur.fetchone()[0]

            if plan_id is not None:
                cur.execute(
                    """
                    INSERT INTO platform_subscriptions (
                        tenant_id, plan_id, status, billing_cycle, billing_cycle_other,
                        current_period_start, current_period_end, grace_period_ends_at
                    )
                    SELECT %s, %s, 'active', %s, %s, NOW(), NOW() + INTERVAL '30 days', NOW() + INTERVAL '37 days'
                    WHERE NOT EXISTS (
                        SELECT 1 FROM platform_subscriptions WHERE tenant_id = %s
                    )
                    """,
                    (tenant_id, plan_id, config.billing_cycle, config.billing_cycle_other, tenant_id),
                )
    finally:
        master_conn.close()

    # 2. Connect to the newly provisioned isolated tenant DB and apply schema + seed data
    tenant_conn = psycopg2.connect(
        host=pg_host,
        port=pg_port,
        user=pg_user,
        password=pg_pass,
        dbname=config.db_name,
    )
    tenant_conn.autocommit = True
    try:
        schema_sql = TENANT_SCHEMA_PATH.read_text(encoding="utf-8")
        with tenant_conn.cursor() as tcur:
            tcur.execute(schema_sql)

            # Seed tenant-specific white-label branding row
            tcur.execute(
                """
                INSERT INTO tenant_branding (
                    id, display_name, logo_url, favicon_url,
                    primary_color, secondary_color, accent_color,
                    support_email, updated_at
                )
                VALUES (1, %s, %s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (id) DO UPDATE SET
                    display_name = EXCLUDED.display_name,
                    logo_url = EXCLUDED.logo_url,
                    favicon_url = EXCLUDED.favicon_url,
                    primary_color = EXCLUDED.primary_color,
                    secondary_color = EXCLUDED.secondary_color,
                    accent_color = EXCLUDED.accent_color,
                    support_email = EXCLUDED.support_email,
                    updated_at = NOW()
                """,
                (
                    config.org_name,
                    config.logo_url,
                    config.favicon_url,
                    config.brand_primary,
                    config.brand_secondary,
                    config.brand_accent,
                    config.admin_email,
                ),
            )

            # Seed default Prime Vendor Admin account (canonical 5-portal role)
            tcur.execute(
                """
                INSERT INTO users (email, password_hash, full_name, role, org_name, is_active)
                VALUES (%s, %s, %s, 'vendor_admin', %s, TRUE)
                ON CONFLICT (email) DO NOTHING
                """,
                (config.admin_email, password_hash, config.admin_full_name, config.org_name),
            )

            tcur.execute("SELECT COUNT(*) FROM lta_rates WHERE lta_ref = 'LRPS-9176019'")
            lta_count = tcur.fetchone()[0]
    finally:
        tenant_conn.close()

    summary["db_created"] = db_created
    summary["lta_rates_seeded"] = lta_count
    return summary


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Provision an isolated PostgreSQL database for a Water Trucking ERP tenant."
    )
    parser.add_argument("slug", help="Tenant slug (e.g., wac)")
    parser.add_argument("org_name", help="Organization display name")
    parser.add_argument("subdomain", nargs="?", default=None, help="Subdomain (e.g., <slug>.wts-ye.online)")
    parser.add_argument("--plan", default="enterprise", choices=sorted(ALLOWED_PLANS))
    parser.add_argument("--billing-cycle", default="monthly", choices=sorted(ALLOWED_CYCLES))
    parser.add_argument("--billing-cycle-other", default=None)
    parser.add_argument("--primary", default="#1B54B2")
    parser.add_argument("--secondary", default="#1E8FBC")
    parser.add_argument("--accent", default="#B88B00")
    parser.add_argument("--logo-url", default="/assets/wac_logo.png")
    parser.add_argument("--favicon-url", default="/assets/wac_logo.png")
    parser.add_argument("--admin-email", default=None)
    parser.add_argument("--admin-name", default="Tenant Administrator")
    parser.add_argument("--admin-password", default=None)
    parser.add_argument("--dry-run", action="store_true", help="Validate inputs and output provisioning plan without DB connection")

    args = parser.parse_args(argv)
    config = build_provision_config(
        slug=args.slug,
        org_name=args.org_name,
        subdomain=args.subdomain,
        plan_code=args.plan,
        billing_cycle=args.billing_cycle,
        billing_cycle_other=args.billing_cycle_other,
        logo_url=args.logo_url,
        favicon_url=args.favicon_url,
        brand_primary=args.primary,
        brand_secondary=args.secondary,
        brand_accent=args.accent,
        admin_email=args.admin_email,
        admin_full_name=args.admin_name,
        admin_password=args.admin_password,
    )
    result = provision_tenant_db(config, dry_run=args.dry_run)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
