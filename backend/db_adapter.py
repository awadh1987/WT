"""
Database adapter & validation helpers (Phase 2).
Supports both SQLAlchemy 2.0 Sessions (production PostgreSQL) and standard DB-API 2.0
connections (isolated in-memory SQLite testing) using strictly parameterized queries.
"""

from __future__ import annotations

import re
from typing import Any, Mapping, Optional
from urllib.parse import urlparse

DB_NAME_PATTERN = re.compile(r"^tenant_[a-z0-9_]{3,50}$")


class ServiceError(Exception):
    """Domain/HTTP error raised by service & guard layers."""

    def __init__(
        self,
        status_code: int,
        detail: str,
        headers: Optional[dict[str, str]] = None,
        extra: Optional[dict[str, Any]] = None,
    ):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        self.headers = headers or {}
        self.extra = extra or {}


def validate_db_name(db_name: str) -> str:
    cleaned = (db_name or "").strip()
    if not DB_NAME_PATTERN.match(cleaned):
        raise ServiceError(400, f"Invalid isolated database identifier: '{cleaned}'")
    return cleaned


def validate_safe_url(value: Optional[str], field_name: str) -> Optional[str]:
    """Allow relative paths (/...) or http/https URLs; block javascript:/data: XSS schemes."""
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if cleaned.startswith("/") and not cleaned.startswith("//"):
        return cleaned
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() in ("http", "https") and parsed.netloc:
        return cleaned
    raise ServiceError(
        400,
        f"{field_name} must be a relative path starting with '/' or an http(s) URL.",
    )


class DBAdapter:
    """
    Unified parameterized SQL execution wrapper over either a SQLAlchemy 2.0 Session
    or a DB-API 2.0 connection (sqlite3 / psycopg2).
    All queries MUST use :named_param placeholders; raw string interpolation is forbidden.
    """

    def __init__(self, conn_or_session: Any):
        self._conn = conn_or_session
        self._is_sqlalchemy = hasattr(conn_or_session, "bind") or hasattr(
            conn_or_session, "get_bind"
        )

    @property
    def is_sqlalchemy(self) -> bool:
        return self._is_sqlalchemy

    def execute(self, query: str, params: Optional[Mapping[str, Any]] = None) -> Any:
        bound = dict(params or {})
        if self._is_sqlalchemy:
            from sqlalchemy import text

            return self._conn.execute(text(query), bound)
        return self._conn.execute(query, bound)

    def fetch_one(self, query: str, params: Optional[Mapping[str, Any]] = None) -> Optional[dict[str, Any]]:
        res = self.execute(query, params)
        if self._is_sqlalchemy:
            row = res.mappings().first()
            return dict(row) if row is not None else None
        row = res.fetchone()
        if row is None:
            return None
        columns = [col[0] for col in res.description]
        return dict(zip(columns, row))

    def fetch_all(self, query: str, params: Optional[Mapping[str, Any]] = None) -> list[dict[str, Any]]:
        res = self.execute(query, params)
        if self._is_sqlalchemy:
            return [dict(r) for r in res.mappings().all()]
        rows = res.fetchall()
        columns = [col[0] for col in res.description] if res.description else []
        return [dict(zip(columns, row)) for row in rows]

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()

    def close(self) -> None:
        self._conn.close()
