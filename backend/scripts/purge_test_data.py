#!/usr/bin/env python3
"""
Safe, Auditable, Reversible Production Data Cleanup & Snapshot Script.
1. Takes timestamped `pg_dump` snapshots of `wac_platform_master` and `tenant_wac`
   into `/var/backups/wts/` (mode 0700 dir, 0600 files) with SHA-256 checksums.
2. Captures exact BEFORE row counts for every table in both databases.
3. Removes synthetic `.example` portal users, dummy test trips/dispatches/settlements/CAPAs,
   synthetic onboarding/audit test rows, and stale test payments while preserving:
   - All schemas & migrations
   - `billing_plans`
   - Active `superadmin@wts-ye.online` account
   - Active `wac` tenant registry, subscription, branding, 28 locked `lta_rates`, and `admin@wac.wts-ye.online`
4. Registers the verified `tenant_wac` snapshot in `platform_backups` and outputs a
   clear BEFORE / AFTER row-count report.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT_DIR / "backend"))

BACKUP_DIR = Path(os.getenv("WTS_BACKUP_DIR", "/var/backups/wts"))


def _load_env_file() -> None:
    env_path = ROOT_DIR / ".env.production"
    if not env_path.is_file():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k, v)


def _pg_connect(dbname: str):
    import psycopg2

    return psycopg2.connect(
        host=os.environ.get("POSTGRES_HOST", "localhost"),
        port=os.environ.get("POSTGRES_PORT", "5432"),
        user=os.environ.get("POSTGRES_USER", "wac_admin"),
        password=os.environ["POSTGRES_PASSWORD"],
        dbname=dbname,
    )


def _snapshot_db(dbname: str, ts: str) -> dict:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(BACKUP_DIR, 0o700)
    out_file = BACKUP_DIR / f"{dbname}_preclean_{ts}.sql"
    env = {**os.environ, "PGPASSWORD": os.environ["POSTGRES_PASSWORD"]}
    subprocess.run(
        [
            "pg_dump",
            "-h",
            os.environ.get("POSTGRES_HOST", "localhost"),
            "-p",
            str(os.environ.get("POSTGRES_PORT", "5432")),
            "-U",
            os.environ.get("POSTGRES_USER", "wac_admin"),
            "--no-owner",
            "--no-acl",
            "-f",
            str(out_file),
            dbname,
        ],
        env=env,
        check=True,
        capture_output=True,
        text=True,
        timeout=120,
    )
    os.chmod(out_file, 0o600)
    raw = out_file.read_bytes()
    return {
        "db_name": dbname,
        "file_path": str(out_file),
        "file_size_bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def _table_counts(conn) -> dict[str, int]:
    cur = conn.cursor()
    cur.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")
    counts: dict[str, int] = {}
    for (tbl,) in cur.fetchall():
        cur.execute(f'SELECT COUNT(*) FROM "{tbl}"')
        counts[tbl] = int(cur.fetchone()[0])
    cur.close()
    return counts


def main() -> int:
    _load_env_file()
    master_db = os.environ.get("MASTER_DB", "wac_platform_master")
    tenant_db = "tenant_wac"
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    # 1. Reversible snapshots first
    master_snap = _snapshot_db(master_db, ts)
    tenant_snap = _snapshot_db(tenant_db, ts)

    # 2. Capture BEFORE counts and purge synthetic/test data inside transactions
    m_conn = _pg_connect(master_db)
    t_conn = _pg_connect(tenant_db)
    try:
        before_master = _table_counts(m_conn)
        before_tenant = _table_counts(t_conn)

        # Clean synthetic rows in tenant_wac (preserve lta_rates, tenant_branding, and real admin@wac.wts-ye.online)
        with t_conn.cursor() as tcur:
            tcur.execute(
                """
                DELETE FROM users
                WHERE lower(email) LIKE '%.example'
                   OR lower(email) LIKE '%.example.com'
                   OR lower(email) LIKE 'test%@%'
                """
            )
            tcur.execute("DELETE FROM settlement_ledger WHERE lower(COALESCE(reference_no, '')) LIKE '%test%' OR lower(COALESCE(reference_no, '')) LIKE '%demo%'")
            tcur.execute("DELETE FROM capa_incidents WHERE lower(COALESCE(root_cause, '')) LIKE '%test%' OR lower(COALESCE(root_cause, '')) LIKE '%demo%'")
            tcur.execute("DELETE FROM dispatch_trips WHERE lower(COALESCE(waybill_no, '')) LIKE 'wb-test%' OR lower(COALESCE(waybill_no, '')) LIKE 'wb-demo%'")
            tcur.execute("DELETE FROM portal_invite_links WHERE lower(COALESCE(invite_email, '')) LIKE '%.example%'")
            tcur.execute("DELETE FROM access_audit_logs WHERE lower(COALESCE(reason, '')) LIKE '%test%' OR lower(COALESCE(reason, '')) LIKE '%demo%'")
        t_conn.commit()

        # Clean synthetic rows in wac_platform_master (preserve billing_plans, superadmin@wts-ye.online, wac tenant & subscription)
        with m_conn.cursor() as mcur:
            mcur.execute(
                """
                DELETE FROM vendor_onboarding_requests
                WHERE lower(admin_email) LIKE '%.example%'
                   OR lower(slug) IN ('demo', 'test', 'acme')
                """
            )
            mcur.execute(
                """
                DELETE FROM platform_payments
                WHERE lower(COALESCE(payment_ref, '')) LIKE '%test%'
                   OR lower(COALESCE(payment_ref, '')) LIKE '%demo%'
                   OR lower(COALESCE(notes, '')) LIKE '%test%'
                """
            )
            mcur.execute(
                """
                DELETE FROM onboarding_audit_logs
                WHERE lower(COALESCE(tenant_slug, '')) IN ('demo', 'test', 'acme')
                   OR lower(COALESCE(reason, '')) LIKE '%audit test%'
                """
            )
            # Record the fresh verified tenant_wac pre-cleanup snapshot in platform_backups
            mcur.execute(
                """
                INSERT INTO platform_backups (
                    id, tenant_slug, db_name, file_path, file_size_bytes, sha256, status, created_by, notes, created_at
                )
                VALUES (%s, %s, %s, %s, %s, %s, 'completed', %s, %s, NOW())
                """,
                (
                    str(uuid.uuid4()),
                    "wac",
                    tenant_snap["db_name"],
                    tenant_snap["file_path"],
                    tenant_snap["file_size_bytes"],
                    tenant_snap["sha256"],
                    "system@wts-ye.online",
                    "Pre-cleanup verified production snapshot",
                ),
            )
        m_conn.commit()

        after_master = _table_counts(m_conn)
        after_tenant = _table_counts(t_conn)

        # Verify zero .example users remain
        with t_conn.cursor() as tcur:
            tcur.execute("SELECT COUNT(*) FROM users WHERE lower(email) LIKE '%.example%'")
            example_users_left = int(tcur.fetchone()[0])

        report = {
            "timestamp": ts,
            "snapshots": [master_snap, tenant_snap],
            "wac_platform_master": {
                tbl: {"before": before_master.get(tbl, 0), "after": after_master.get(tbl, 0)}
                for tbl in sorted(set(before_master) | set(after_master))
                if before_master.get(tbl, 0) > 0 or after_master.get(tbl, 0) > 0
            },
            "tenant_wac": {
                tbl: {"before": before_tenant.get(tbl, 0), "after": after_tenant.get(tbl, 0)}
                for tbl in sorted(set(before_tenant) | set(after_tenant))
                if before_tenant.get(tbl, 0) > 0 or after_tenant.get(tbl, 0) > 0
            },
            "example_users_remaining": example_users_left,
        }
        print(json.dumps(report, indent=2))
        return 0 if example_users_left == 0 else 1
    finally:
        m_conn.close()
        t_conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
