import os
from typing import Optional
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker, Session
from fastapi import Request, HTTPException

PG_HOST = os.getenv("POSTGRES_HOST", "postgres")
PG_PORT = os.getenv("POSTGRES_PORT", "5432")
PG_USER = os.getenv("POSTGRES_USER", "wac_admin")
PG_PASS = os.getenv("POSTGRES_PASSWORD", "change_me_in_prod")
MASTER_DB = os.getenv("MASTER_DB", "wac_platform_master")
ROOT_DOMAIN = os.getenv("ROOT_DOMAIN", "water-erp.online")

MASTER_URL = f"postgresql+psycopg2://{PG_USER}:{PG_PASS}@{PG_HOST}:{PG_PORT}/{MASTER_DB}"
master_engine = create_engine(MASTER_URL, pool_pre_ping=True)
MasterSession = sessionmaker(bind=master_engine, autoflush=False, autocommit=False)

_tenant_engines = {}

def resolve_slug_from_host(host: str) -> Optional[str]:
    """Extract tenant subdomain slug from Host header. Returns None on root host."""
    clean_host = host.split(":")[0].lower().strip()
    if clean_host in (ROOT_DOMAIN, f"www.{ROOT_DOMAIN}", "localhost", "127.0.0.1"):
        return None
    if clean_host.endswith(f".{ROOT_DOMAIN}"):
        return clean_host.replace(f".{ROOT_DOMAIN}", "").split(".")[0]
    return clean_host.split(".")[0]

def get_tenant_record(slug: str) -> Optional[dict]:
    with MasterSession() as db:
        row = db.execute(
            text("SELECT id, slug, subdomain, db_name, org_name, logo_url, brand_primary, brand_secondary, brand_accent, is_active FROM tenants WHERE slug = :slug"),
            {"slug": slug},
        ).mappings().first()
        return dict(row) if row and row["is_active"] else None

def get_tenant_session(db_name: str) -> Session:
    if db_name not in _tenant_engines:
        url = f"postgresql+psycopg2://{PG_USER}:{PG_PASS}@{PG_HOST}:{PG_PORT}/{db_name}"
        _tenant_engines[db_name] = create_engine(url, pool_pre_ping=True)
    return sessionmaker(bind=_tenant_engines[db_name], autoflush=False, autocommit=False)()

def require_tenant(request: Request) -> dict:
    host = request.headers.get("x-forwarded-host") or request.headers.get("host", "")
    slug = resolve_slug_from_host(host)
    if not slug:
        raise HTTPException(status_code=400, detail="Tenant subdomain required for this endpoint")
    tenant = get_tenant_record(slug)
    if not tenant:
        raise HTTPException(status_code=404, detail=f"Tenant '{slug}' not found or inactive")
    return tenant
