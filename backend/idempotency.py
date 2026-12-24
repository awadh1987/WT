"""
Production Idempotency-Key Store & Structured Correlation ID (`X-Request-ID`) Context.
- Prevents double-click / retry duplicate mutations across critical POST endpoints.
- Computes canonical SHA-256 payload hash:
  - Same key + in-flight -> HTTP 409 Conflict
  - Same key + identical payload hash -> Replays stored response with `X-Idempotent-Replayed: true`
  - Same key + different payload hash -> HTTP 409 Conflict
- Automatically releases in-flight lock if the underlying handler fails so corrected retries succeed.
- Supports both in-memory TTL store (SQLite/unit tests & fast local lock) and PostgreSQL persistence
  (`platform_idempotency_keys`) for multi-worker consistency.
"""

from __future__ import annotations

import contextvars
import hashlib
import json
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Optional

from db_adapter import DBAdapter, ServiceError

REQUEST_ID_CTX: contextvars.ContextVar[str] = contextvars.ContextVar("wts_request_id", default="")
SAFE_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
SAFE_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{8,128}$")
DEFAULT_IDEMPOTENCY_TTL_SECONDS = 86400  # 24 hours

_LOCK = threading.Lock()
_IN_FLIGHT: set[str] = set()
_MEMORY_STORE: dict[str, tuple[float, str, int, Any]] = {}


def resolve_request_id(raw_header: Optional[str]) -> str:
    candidate = (raw_header or "").strip()
    if candidate and SAFE_REQUEST_ID_RE.match(candidate):
        return candidate
    return str(uuid.uuid4())


def get_current_request_id() -> str:
    return REQUEST_ID_CTX.get() or ""


def canonical_payload_hash(payload: Any) -> str:
    serialized = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def validate_idempotency_key(raw_key: Optional[str]) -> Optional[str]:
    if raw_key is None:
        return None
    cleaned = raw_key.strip()
    if not cleaned:
        return None
    if not SAFE_IDEMPOTENCY_KEY_RE.match(cleaned):
        raise ServiceError(
            400,
            "Invalid Idempotency-Key header. Use 8-128 alphanumeric, '.', '_', ':', or '-' characters.",
        )
    return cleaned


def reset_idempotency_store() -> None:
    """Clears in-memory idempotency cache & in-flight locks (for isolated unit tests)."""
    with _LOCK:
        _IN_FLIGHT.clear()
        _MEMORY_STORE.clear()


def _db_lookup(master_db: Optional[DBAdapter], scope_key: str) -> Optional[dict[str, Any]]:
    if master_db is None:
        return None
    try:
        row = master_db.fetch_one(
            """
            SELECT payload_hash, status_code, response_json, expires_at
            FROM platform_idempotency_keys
            WHERE scope_key = :sk
            """,
            {"sk": scope_key},
        )
        if not row:
            return None
        exp = row.get("expires_at")
        if exp:
            try:
                exp_dt = (
                    exp
                    if isinstance(exp, datetime)
                    else datetime.fromisoformat(str(exp).replace("Z", "+00:00"))
                )
                if exp_dt.tzinfo is None:
                    exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                if exp_dt < datetime.now(timezone.utc):
                    return None
            except ValueError:
                pass
        return {
            "payload_hash": str(row["payload_hash"]),
            "status_code": int(row["status_code"]),
            "response_body": json.loads(row["response_json"])
            if isinstance(row["response_json"], str)
            else row["response_json"],
        }
    except Exception:
        return None


def _db_store(
    master_db: Optional[DBAdapter],
    *,
    scope_key: str,
    idempotency_key: str,
    endpoint: str,
    payload_hash: str,
    status_code: int,
    response_body: Any,
    ttl_seconds: int,
) -> None:
    if master_db is None:
        return
    try:
        now = datetime.now(timezone.utc)
        exp = now + timedelta(seconds=ttl_seconds)
        serialized = json.dumps(response_body, default=str)
        master_db.execute(
            """
            INSERT INTO platform_idempotency_keys (
                scope_key, idempotency_key, endpoint, payload_hash,
                status_code, response_json, created_at, expires_at
            )
            VALUES (:sk, :ikey, :ep, :ph, :sc, :body, :now, :exp)
            ON CONFLICT (scope_key) DO NOTHING
            """,
            {
                "sk": scope_key,
                "ikey": idempotency_key,
                "ep": endpoint[:160],
                "ph": payload_hash,
                "sc": int(status_code),
                "body": serialized,
                "now": now.isoformat(),
                "exp": exp.isoformat(),
            },
        )
        master_db.commit()
    except Exception:
        try:
            master_db.rollback()
        except Exception:
            pass


def execute_idempotent(
    *,
    idempotency_key: Optional[str],
    scope: str,
    endpoint: str,
    payload: Any,
    status_code: int,
    handler: Callable[[], Any],
    master_db: Optional[DBAdapter] = None,
    ttl_seconds: int = DEFAULT_IDEMPOTENCY_TTL_SECONDS,
) -> tuple[Any, bool]:
    """
    Executes `handler()` with strict Idempotency-Key deduplication and in-flight lock.
    Returns `(result_payload, replayed)`.
    """
    clean_key = validate_idempotency_key(idempotency_key)
    if clean_key is None:
        return handler(), False

    payload_hash = canonical_payload_hash(payload)
    scope_key = f"{scope}:{endpoint}:{clean_key}"
    now_mono = time.monotonic()

    with _LOCK:
        # 1. Check in-memory cache first
        cached = _MEMORY_STORE.get(scope_key)
        if cached is not None:
            exp_mono, stored_hash, _stored_status, stored_body = cached
            if now_mono < exp_mono:
                if stored_hash != payload_hash:
                    raise ServiceError(
                        409,
                        "Idempotency-Key was already used with a different request payload.",
                    )
                return stored_body, True
            _MEMORY_STORE.pop(scope_key, None)

        # 2. Check persistent store (multi-worker PostgreSQL consistency)
        db_hit = _db_lookup(master_db, scope_key)
        if db_hit is not None:
            if db_hit["payload_hash"] != payload_hash:
                raise ServiceError(
                    409,
                    "Idempotency-Key was already used with a different request payload.",
                )
            _MEMORY_STORE[scope_key] = (
                now_mono + ttl_seconds,
                db_hit["payload_hash"],
                db_hit["status_code"],
                db_hit["response_body"],
            )
            return db_hit["response_body"], True

        # 3. Acquire in-flight lock
        if scope_key in _IN_FLIGHT:
            raise ServiceError(
                409,
                "A request with this Idempotency-Key is already in progress. Please wait.",
            )
        _IN_FLIGHT.add(scope_key)

    try:
        result = handler()
        with _LOCK:
            _MEMORY_STORE[scope_key] = (
                time.monotonic() + ttl_seconds,
                payload_hash,
                status_code,
                result,
            )
        _db_store(
            master_db,
            scope_key=scope_key,
            idempotency_key=clean_key,
            endpoint=endpoint,
            payload_hash=payload_hash,
            status_code=status_code,
            response_body=result,
            ttl_seconds=ttl_seconds,
        )
        return result, False
    finally:
        with _LOCK:
            _IN_FLIGHT.discard(scope_key)
