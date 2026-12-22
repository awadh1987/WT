"""
Billing Gate Enforcement Middleware & Policy Evaluator (Phase 2).
- `active` / `trial`: Full read and write access.
- `past_due`: Allowed during grace window (with warning metadata); blocked with HTTP 402 once
  grace_period_ends_at has elapsed.
- `suspended`: Read-only (`GET`/`HEAD`/`OPTIONS`) + `/api/auth/*` + `/api/billing/*` + `/api/public/*`
  + `/health` allowed; all operational write endpoints (`POST`/`PUT`/`PATCH`/`DELETE`) return
  HTTP 402 Payment Required.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from db_adapter import ServiceError

READ_ONLY_METHODS = {"GET", "HEAD", "OPTIONS"}
EXEMPT_PREFIXES = (
    "/health",
    "/api/public/",
    "/api/auth/",
    "/api/billing/",
    "/api/platform/",
    "/docs",
    "/openapi.json",
)


def _parse_timestamp(value: Any) -> Optional[datetime]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned:
            return None
        try:
            dt = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            return None
    return None


def evaluate_billing_gate(
    tenant: Mapping[str, Any],
    *,
    method: str,
    path: str,
    now: Optional[datetime] = None,
) -> dict[str, Any]:
    """
    Evaluates subscription status for an incoming request.
    Raises ServiceError(402) when operational mutations are blocked.
    Returns status metadata including optional billing warning for grace periods.
    """
    upper_method = method.upper()
    if upper_method in READ_ONLY_METHODS or path.startswith(EXEMPT_PREFIXES):
        return {"allowed": True, "warning": None}

    status = str(tenant.get("subscription_status") or "active").strip().lower()
    current_time = now or datetime.now(timezone.utc)

    if status in ("active", "trial"):
        return {"allowed": True, "warning": None}

    if status == "past_due":
        grace_end = _parse_timestamp(tenant.get("grace_period_ends_at"))
        if grace_end is not None and current_time <= grace_end:
            return {
                "allowed": True,
                "warning": "past_due_grace_period",
                "grace_period_ends_at": grace_end.isoformat(),
            }
        raise ServiceError(
            402,
            "Subscription is past due and the grace period has expired. "
            "Please submit payment in /api/billing/payments to resume write operations.",
        )

    if status == "suspended":
        raise ServiceError(
            402,
            "Subscription suspended. Read-only access remains enabled; please settle your "
            "platform invoice in the Billing portal to resume operational writes.",
        )

    raise ServiceError(
        402,
        f"Subscription status '{status}' does not allow write operations.",
    )


def enforce_billing_gate(tenant: Mapping[str, Any], request: Any) -> dict[str, Any]:
    """FastAPI-friendly helper raising HTTPException(402) on billing gate failure."""
    try:
        return evaluate_billing_gate(
            tenant,
            method=request.method,
            path=request.url.path,
        )
    except ServiceError as exc:
        from fastapi import HTTPException

        raise HTTPException(status_code=exc.status_code, detail=exc.detail)
