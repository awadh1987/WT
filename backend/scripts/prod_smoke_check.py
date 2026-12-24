#!/usr/bin/env python3
"""
Automated Production Smoke & Integrity Check (`backend/scripts/prod_smoke_check.py`).
Verifies live HTTPS deployment across `https://wts-ye.online` and `https://wac.wts-ye.online`:
1. /health (liveness) & /ready (DB + migration readiness) + X-Request-ID correlation header
2. Unauthenticated 401 enforcement on private tenant & platform routes
3. Wrong-host 403 & vendor_admin 403 isolation on /api/platform/*
4. Idempotency-Key replay (X-Idempotent-Replayed: true) and payload-mismatch conflict (409)
   via safe dry_run POST /api/platform/tenants (zero DB writes)
5. Live database cleanliness (zero .example synthetic users in tenant_wac / super_admins)
Never prints passwords, tokens, or secrets.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "backend"))


def _load_env_file() -> None:
    env_path = ROOT_DIR / ".env.production"
    if not env_path.is_file():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k, v)


def _req(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: dict | None = None,
) -> tuple[int, dict[str, str], dict]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = {"Accept": "application/json", **(headers or {})}
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(request, timeout=8) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
            parsed = json.loads(raw) if raw.strip().startswith("{") else {}
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, parsed
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="ignore")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {}
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, parsed


def main() -> int:
    _load_env_file()
    from auth import create_host_bound_token
    from tenant_manager import tenant_manager

    checks: list[tuple[str, bool, str]] = []

    def record(name: str, ok: bool, detail: str = "") -> None:
        checks.append((name, ok, detail))
        status = "PASS" if ok else "FAIL"
        print(f"[{status}] {name}" + (f" — {detail}" if detail else ""))

    # 1. /health + X-Request-ID (Nginx generates authoritative $request_id propagated through FastAPI)
    code, hdrs, body = _req("https://wts-ye.online/health")
    rx_id = hdrs.get("x-request-id", "")
    record(
        "GET /health liveness + X-Request-ID",
        code == 200 and len(rx_id) >= 16,
        f"HTTP {code}, version={body.get('version')}, x-request-id={rx_id}",
    )

    # 2. /ready readiness
    code, hdrs, body = _req("https://wts-ye.online/ready")
    record("GET /ready DB & migrations", code == 200 and body.get("ready") is True, f"HTTP {code}, latency={body.get('db_latency_ms')}ms")

    # 3. Unauth 401 checks
    code_p, _, _ = _req("https://wts-ye.online/api/platform/overview")
    code_t, _, _ = _req("https://wac.wts-ye.online/api/users")
    record("Unauthenticated 401 enforcement", code_p == 401 and code_t == 401, f"platform={code_p}, tenant={code_t}")

    # 4. Wrong-host 403 check
    code_wh, _, _ = _req(
        "https://wac.wts-ye.online/api/platform/auth/login",
        method="POST",
        body={"email": "x@wts-ye.online", "password": "y"},
    )
    record("Wrong-host 403 on platform login", code_wh == 403, f"HTTP {code_wh}")

    # 5. Ephemeral tokens for RBAC & idempotency verification (never printed)
    mdb = tenant_manager.get_master_db()
    sa = mdb.fetch_one("SELECT id, email, full_name, session_version FROM super_admins WHERE is_active = TRUE LIMIT 1")
    wac = mdb.fetch_one("SELECT id, slug, db_name FROM tenants WHERE slug = 'wac'")
    example_sa = mdb.fetch_one("SELECT COUNT(*) AS cnt FROM super_admins WHERE lower(email) LIKE '%.example%'")["cnt"]
    mdb.close()

    tdb = tenant_manager.get_tenant_db(wac["db_name"])
    va = tdb.fetch_one("SELECT id, email, full_name, role FROM users WHERE is_active = TRUE LIMIT 1")
    example_users = tdb.fetch_one("SELECT COUNT(*) AS cnt FROM users WHERE lower(email) LIKE '%.example%'")["cnt"]
    tdb.close()

    record("Zero .example synthetic users in live DBs", int(example_sa) == 0 and int(example_users) == 0, f"sa={example_sa}, tenant_wac={example_users}")

    sa_tok = create_host_bound_token(
        user_id=str(sa["id"]),
        email=sa["email"],
        full_name=sa["full_name"],
        role="super_admin",
        tenant_id="platform",
        tenant_slug="platform",
        host="wts-ye.online",
        ttl_seconds=30,
        session_version=int(sa["session_version"] or 1),
    )
    va_tok = create_host_bound_token(
        user_id=str(va["id"]),
        email=va["email"],
        full_name=va["full_name"],
        role=va["role"],
        tenant_id=str(wac["id"]),
        tenant_slug="wac",
        host="wac.wts-ye.online",
        ttl_seconds=30,
    )

    # 6. RBAC isolation: vendor_admin -> 403 on apex platform route; super_admin -> 403 on wac host
    code_va, _, _ = _req("https://wts-ye.online/api/platform/overview", headers={"Authorization": f"Bearer {va_tok}"})
    code_sa_wrong, _, _ = _req("https://wac.wts-ye.online/api/platform/overview", headers={"Authorization": f"Bearer {sa_tok}"})
    record("RBAC & host isolation (403)", code_va == 403 and code_sa_wrong == 403, f"vendor_on_platform={code_va}, sa_on_tenant={code_sa_wrong}")

    # 7. Authenticated overview & backup verification status
    code_ov, _, ov_body = _req("https://wts-ye.online/api/platform/overview", headers={"Authorization": f"Bearer {sa_tok}"})
    record(
        "Authenticated GET /api/platform/overview",
        code_ov == 200 and not ov_body.get("health", {}).get("backup_stale", True),
        f"HTTP {code_ov}, backup_stale={ov_body.get('health', {}).get('backup_stale')}",
    )

    # 8. Idempotency-Key replay + payload-mismatch 409 via safe dry_run endpoint
    idem_key = f"smoke-idem-{uuid.uuid4().hex[:12]}"
    dry_payload = {
        "slug": "smoke-dryrun-co",
        "org_name": "Smoke DryRun Co",
        "plan_code": "pro",
        "dry_run": True,
    }
    c1, h1, _ = _req(
        "https://wts-ye.online/api/platform/tenants",
        method="POST",
        headers={"Authorization": f"Bearer {sa_tok}", "Idempotency-Key": idem_key},
        body=dry_payload,
    )
    c2, h2, _ = _req(
        "https://wts-ye.online/api/platform/tenants",
        method="POST",
        headers={"Authorization": f"Bearer {sa_tok}", "Idempotency-Key": idem_key},
        body=dry_payload,
    )
    c3, _, _ = _req(
        "https://wts-ye.online/api/platform/tenants",
        method="POST",
        headers={"Authorization": f"Bearer {sa_tok}", "Idempotency-Key": idem_key},
        body={**dry_payload, "org_name": "Different Org Name"},
    )
    record(
        "Idempotency-Key replay & 409 mismatch",
        c1 == 201 and c2 in (200, 201) and h2.get("x-idempotent-replayed") == "true" and c3 == 409,
        f"first={c1}, replay={c2} (replayed={h2.get('x-idempotent-replayed')}), mismatch={c3}",
    )

    passed = sum(1 for _, ok, _ in checks if ok)
    print(f"\nSmoke Check Summary: {passed}/{len(checks)} passed")
    return 0 if passed == len(checks) else 1


if __name__ == "__main__":
    raise SystemExit(main())
