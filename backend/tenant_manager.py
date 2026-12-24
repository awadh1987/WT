"""
Tenant Manager, Redis Cache (with TTL & invalidation), and Dynamic DB Session Pool (Phase 2).
Resolves tenant from Host / X-Forwarded-Host -> Redis cache -> wac_platform_master ->
isolated SQLAlchemy engine/session for `tenant_<slug>`.
"""

from __future__ import annotations

import json
import os
import threading
import time
from typing import Any, Callable, Optional

from auth import (
    classify_host,
    classify_host_surface,
    normalize_host,
)
from db_adapter import DBAdapter, ServiceError, validate_db_name

ROOT_DOMAIN = os.getenv("ROOT_DOMAIN", "wts-ye.online").strip().lower()
TENANT_CACHE_TTL_SECONDS = int(os.getenv("TENANT_CACHE_TTL_SECONDS", "300"))
REDIS_URL = os.getenv("REDIS_URL", "redis://redis:6379/0")

_PARTY_PREFIXES = ("src-", "c-", "s-", "b-")


def _strip_party_prefix(label: str) -> str:
    for prefix in _PARTY_PREFIXES:
        if label.startswith(prefix) and len(label) > len(prefix):
            return label[len(prefix):]
    return label


def is_allowed_platform_host(
    host: str,
    root_domain: str = ROOT_DOMAIN,
    *,
    app_env: Optional[str] = None,
    allow_preview_hosts: Optional[bool] = None,
    allowed_preview_suffixes: Optional[tuple[str, ...]] = None,
) -> bool:
    return (
        classify_host(
            host,
            root_domain,
            app_env=app_env,
            allow_preview_hosts=allow_preview_hosts,
            allowed_preview_suffixes=allowed_preview_suffixes,
        )
        != "rejected"
    )


def resolve_slug_from_host(
    host: str,
    root_domain: str = ROOT_DOMAIN,
    *,
    app_env: Optional[str] = None,
    allow_preview_hosts: Optional[bool] = None,
    allowed_preview_suffixes: Optional[tuple[str, ...]] = None,
) -> Optional[str]:
    """
    Extract tenant slug from Host or X-Forwarded-Host header under the wts-ye.online hierarchy:
      - Apex / Control:       wts-ye.online, www.wts-ye.online, vendor.wts-ye.online -> None
      - Vendor tenant host:   <slug>.vendor.wts-ye.online or <slug>.wts-ye.online -> <slug>
      - Isolated party host:  c-<slug>., s-<slug>., src-<slug>., b-<slug>. -> <slug>
      - Dev / preview hosts:  localhost, 127.0.0.1, AI Studio sandbox preview -> None (non-prod only)
    Rejects any host outside the approved hierarchy / preview allowlist (HTTP 403).
    """
    clean_host = normalize_host(host)
    clean_root = root_domain.strip().lower()
    policy = classify_host(
        clean_host,
        clean_root,
        app_env=app_env,
        allow_preview_hosts=allow_preview_hosts,
        allowed_preview_suffixes=allowed_preview_suffixes,
    )
    if policy == "rejected":
        raise ServiceError(403, f"Unapproved host '{clean_host}'. Expected '{clean_root}' hierarchy.")
    if policy == "preview_allowlist":
        return None
    if clean_host in (
        clean_root,
        f"www.{clean_root}",
        f"vendor.{clean_root}",
        "localhost",
        "127.0.0.1",
    ):
        return None
    vendor_suffix = f".vendor.{clean_root}"
    if clean_host.endswith(vendor_suffix):
        sub_part = clean_host[: -len(vendor_suffix)]
        return sub_part.split(".")[0] if sub_part else None
    suffix = f".{clean_root}"
    if clean_host.endswith(suffix):
        labels = [p for p in clean_host[: -len(suffix)].split(".") if p]
        if not labels:
            return None
        if len(labels) >= 2 and any(labels[0].startswith(p) and len(labels[0]) > len(p) for p in _PARTY_PREFIXES):
            return labels[-1]
        return _strip_party_prefix(labels[0])
    # Local subdomain (e.g. wac.localhost, c-wac.localhost, c-who.acme.localhost)
    if clean_host.endswith(".localhost"):
        labels = [p for p in clean_host[: -len(".localhost")].split(".") if p]
        if not labels:
            return None
        if len(labels) >= 2 and any(labels[0].startswith(p) and len(labels[0]) > len(p) for p in _PARTY_PREFIXES):
            return labels[-1]
        return _strip_party_prefix(labels[0])
    return clean_host


def get_host_surface(host: str, root_domain: str = ROOT_DOMAIN) -> str:
    return classify_host_surface(host, root_domain)


class TenantCache:
    """
    Redis-backed tenant cache with TTL and explicit invalidation.
    Falls back cleanly to a thread-safe in-memory TTL store when Redis is unavailable
    (or during isolated test runs).
    """

    def __init__(self, redis_client: Any = None, ttl_seconds: int = TENANT_CACHE_TTL_SECONDS):
        self._redis = redis_client
        self._ttl = ttl_seconds
        self._memory: dict[str, tuple[float, dict[str, Any]]] = {}
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    def _key(self, lookup: str) -> str:
        return f"wac:tenant:lookup:{lookup.strip().lower()}"

    def get(self, lookup: str) -> Optional[dict[str, Any]]:
        key = self._key(lookup)
        if self._redis is not None:
            try:
                raw = self._redis.get(key)
                if raw is not None:
                    self.hits += 1
                    data = raw.decode("utf-8") if isinstance(raw, bytes) else raw
                    return json.loads(data)
            except Exception:
                pass
        with self._lock:
            entry = self._memory.get(key)
            if entry is not None:
                expires_at, payload = entry
                if time.monotonic() < expires_at:
                    self.hits += 1
                    return dict(payload)
                self._memory.pop(key, None)
        self.misses += 1
        return None

    def set(self, lookup: str, payload: dict[str, Any], ttl_seconds: Optional[int] = None) -> None:
        key = self._key(lookup)
        ttl = ttl_seconds if ttl_seconds is not None else self._ttl
        serialized = json.dumps(payload, default=str)
        if self._redis is not None:
            try:
                self._redis.setex(key, ttl, serialized)
            except Exception:
                pass
        with self._lock:
            self._memory[key] = (time.monotonic() + ttl, dict(payload))

    def invalidate(self, *lookups: str) -> None:
        keys = [self._key(item) for item in lookups if item]
        if not keys:
            return
        if self._redis is not None:
            try:
                self._redis.delete(*keys)
            except Exception:
                pass
        with self._lock:
            for key in keys:
                self._memory.pop(key, None)


def _create_default_redis_client() -> Any:
    try:
        import redis

        return redis.Redis.from_url(REDIS_URL, socket_connect_timeout=1, socket_timeout=1)
    except Exception:
        return None


class TenantManager:
    """
    Manages Control Plane lookups, Redis caching, and dynamic isolated per-tenant
    SQLAlchemy 2.0 engine/session pools (`tenant_<slug>`).
    """

    def __init__(
        self,
        *,
        master_session_factory: Optional[Callable[[], DBAdapter]] = None,
        tenant_session_factory: Optional[Callable[[str], DBAdapter]] = None,
        cache: Optional[TenantCache] = None,
        root_domain: str = ROOT_DOMAIN,
    ):
        self._custom_master_factory = master_session_factory
        self._custom_tenant_factory = tenant_session_factory
        self.cache = cache or TenantCache(redis_client=_create_default_redis_client())
        self.root_domain = root_domain
        self._master_session_maker: Any = None
        self._tenant_engines: dict[str, Any] = {}
        self._tenant_session_makers: dict[str, Any] = {}
        self._lock = threading.Lock()

    def _pg_url(self, db_name: str) -> str:
        pg_host = os.getenv("POSTGRES_HOST", "postgres")
        pg_port = os.getenv("POSTGRES_PORT", "5432")
        pg_user = os.getenv("POSTGRES_USER", "wac_admin")
        pg_pass = os.getenv("POSTGRES_PASSWORD", "")
        if not pg_pass:
            raise ServiceError(500, "POSTGRES_PASSWORD environment variable is not configured.")
        return f"postgresql+psycopg2://{pg_user}:{pg_pass}@{pg_host}:{pg_port}/{db_name}"

    def get_master_db(self) -> DBAdapter:
        if self._custom_master_factory is not None:
            return self._custom_master_factory()
        with self._lock:
            if self._master_session_maker is None:
                from sqlalchemy import create_engine
                from sqlalchemy.orm import sessionmaker

                master_db = os.getenv("MASTER_DB", "wac_platform_master")
                stmt_timeout_ms = int(os.getenv("PG_STATEMENT_TIMEOUT_MS", "15000"))
                engine = create_engine(
                    self._pg_url(master_db),
                    pool_pre_ping=True,
                    pool_size=5,
                    max_overflow=10,
                    pool_timeout=15,
                    pool_recycle=1800,
                    connect_args={"options": f"-c statement_timeout={stmt_timeout_ms}"},
                )
                self._master_session_maker = sessionmaker(
                    bind=engine, autoflush=False, autocommit=False
                )
        return DBAdapter(self._master_session_maker())

    def get_tenant_db(self, db_name: str) -> DBAdapter:
        safe_db = validate_db_name(db_name)
        if self._custom_tenant_factory is not None:
            return self._custom_tenant_factory(safe_db)
        with self._lock:
            if safe_db not in self._tenant_session_makers:
                from sqlalchemy import create_engine
                from sqlalchemy.orm import sessionmaker

                stmt_timeout_ms = int(os.getenv("PG_STATEMENT_TIMEOUT_MS", "15000"))
                engine = create_engine(
                    self._pg_url(safe_db),
                    pool_pre_ping=True,
                    pool_size=5,
                    max_overflow=10,
                    pool_timeout=15,
                    pool_recycle=1800,
                    connect_args={"options": f"-c statement_timeout={stmt_timeout_ms}"},
                )
                self._tenant_engines[safe_db] = engine
                self._tenant_session_makers[safe_db] = sessionmaker(
                    bind=engine, autoflush=False, autocommit=False
                )
        return DBAdapter(self._tenant_session_makers[safe_db]())

    def get_tenant_record(self, lookup_key: str) -> Optional[dict[str, Any]]:
        """
        Look up an active tenant by slug, subdomain, or custom_domain.
        Checks Redis cache first, then queries wac_platform_master joined with latest subscription.
        """
        normalized = lookup_key.strip().lower()
        cached = self.cache.get(normalized)
        if cached is not None:
            return cached if cached.get("is_active") else None

        master_db = self.get_master_db()
        should_close = self._custom_master_factory is None
        try:
            row = master_db.fetch_one(
                """
                SELECT
                    t.id,
                    t.slug,
                    t.subdomain,
                    t.custom_domain,
                    t.db_name,
                    t.org_name,
                    t.logo_url,
                    t.favicon_url,
                    t.brand_primary,
                    t.brand_secondary,
                    t.brand_accent,
                    t.currency_code,
                    t.plan_id,
                    t.plan_tier,
                    t.subscription_status,
                    t.is_active,
                    ps.current_period_end,
                    ps.grace_period_ends_at
                FROM tenants t
                LEFT JOIN platform_subscriptions ps
                    ON ps.tenant_id = t.id
                WHERE lower(t.slug) = :lookup
                   OR lower(t.subdomain) = :lookup
                   OR lower(COALESCE(t.custom_domain, '')) = :lookup
                ORDER BY ps.updated_at DESC
                LIMIT 1
                """,
                {"lookup": normalized},
            )
            if not row or not row.get("is_active"):
                return None

            record = dict(row)
            record["id"] = str(record["id"])
            record["is_active"] = bool(record["is_active"])
            self.cache.set(normalized, record)
            if record.get("slug") and record["slug"].lower() != normalized:
                self.cache.set(record["slug"].lower(), record)
            if record.get("subdomain"):
                self.cache.set(record["subdomain"].lower(), record)
            return record
        finally:
            if should_close:
                master_db.close()

    def invalidate_tenant(self, tenant: dict[str, Any]) -> None:
        self.cache.invalidate(
            str(tenant.get("slug", "")),
            str(tenant.get("subdomain", "")),
            str(tenant.get("custom_domain") or ""),
        )

    def resolve_request_tenant(self, raw_host: str) -> tuple[bool, Optional[dict[str, Any]]]:
        """
        Returns (is_platform_root, tenant_record).
        Raises ServiceError(404) if host is a tenant subdomain that does not exist or is inactive.
        """
        slug_or_host = resolve_slug_from_host(raw_host, self.root_domain)
        if slug_or_host is None:
            return True, None
        tenant = self.get_tenant_record(slug_or_host)
        if tenant is None:
            raise ServiceError(404, f"Tenant '{slug_or_host}' not found or inactive.")
        return False, tenant


# Default global manager instance used by FastAPI app
tenant_manager = TenantManager()
