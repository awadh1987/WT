"""
Phase 1 Real PostgreSQL Integration Suite (Foreign Keys Enabled):
Creates an isolated ephemeral PostgreSQL database `tenant_pgtest_<hex>`, applies the real
`backend/tenant_schema.sql`, verifies PostgreSQL foreign keys, AP isolation/dedup/verified-only,
SELECT ... FOR UPDATE payment concurrency & confirmation balance re-checks, multi-trip waybill
amendment integrity, and Excel verified-delivery protection, then drops the temporary DB cleanly.
"""

from __future__ import annotations

import os
import sys
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psycopg2
from psycopg2 import sql
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

BACKEND_DIR = Path(__file__).resolve().parent.parent
ROOT_DIR = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _load_pg_env() -> None:
    env_file = ROOT_DIR / ".env.production"
    if env_file.is_file():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k, v)


_load_pg_env()

import erp_service as erp
import excel_service as excel_svc
import workbooks_service as wb_svc
from db_adapter import DBAdapter, ServiceError


def _pg_params() -> dict[str, str]:
    return {
        "host": os.getenv("POSTGRES_HOST", "127.0.0.1"),
        "port": os.getenv("POSTGRES_PORT", "5432"),
        "user": os.getenv("POSTGRES_USER", "wac_admin"),
        "password": os.getenv("POSTGRES_PASSWORD", ""),
    }


def _can_connect_pg() -> bool:
    p = _pg_params()
    if not p["password"]:
        return False
    try:
        conn = psycopg2.connect(dbname="postgres", **p, connect_timeout=3)
        conn.close()
        return True
    except Exception:
        return False


@unittest.skipUnless(_can_connect_pg(), "Live PostgreSQL server not available for Phase 1 PG integration test.")
class Phase1PostgresIntegrationTest(unittest.TestCase):
    db_name: str = ""
    engine = None
    SessionLocal = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.db_name = f"tenant_pgtest_{uuid.uuid4().hex[:8]}"
        p = _pg_params()
        admin_conn = psycopg2.connect(dbname="postgres", **p)
        admin_conn.autocommit = True
        try:
            with admin_conn.cursor() as cur:
                cur.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.db_name)))
        finally:
            admin_conn.close()

        schema_sql = (BACKEND_DIR / "tenant_schema.sql").read_text(encoding="utf-8")
        tconn = psycopg2.connect(dbname=cls.db_name, **p)
        tconn.autocommit = True
        try:
            with tconn.cursor() as cur:
                cur.execute(schema_sql)
        finally:
            tconn.close()

        from urllib.parse import quote_plus

        url = f"postgresql+psycopg2://{p['user']}:{quote_plus(p['password'])}@{p['host']}:{p['port']}/{cls.db_name}"
        cls.engine = create_engine(url, pool_size=6, max_overflow=4, future=True)
        cls.SessionLocal = sessionmaker(bind=cls.engine, autoflush=False, autocommit=False, future=True)

        import accounting_engine as acct_svc

        init_db = DBAdapter(cls.SessionLocal())
        try:
            acct_svc.ensure_accounting_schema(init_db)
        finally:
            init_db.close()

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.engine is not None:
            cls.engine.dispose()
        if cls.db_name:
            p = _pg_params()
            admin_conn = psycopg2.connect(dbname="postgres", **p)
            admin_conn.autocommit = True
            try:
                with admin_conn.cursor() as cur:
                    cur.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = %s AND pid <> pg_backend_pid()",
                        (cls.db_name,),
                    )
                    cur.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(cls.db_name)))
            finally:
                admin_conn.close()

    def _new_db(self) -> DBAdapter:
        return DBAdapter(self.SessionLocal())

    def test_postgres_foreign_keys_enforced(self):
        db = self._new_db()
        try:
            with self.assertRaises(Exception):
                db.execute(
                    """
                    INSERT INTO daily_deliveries (facility_id, delivery_date, qty_liters)
                    VALUES (999999, '2026-03-01', 10000)
                    """
                )
                db.commit()
            db.rollback()
        finally:
            db.close()

    def test_ap_subcontractor_isolation_dedup_verified_and_deleted_guards(self):
        db = self._new_db()
        try:
            tenant_id = str(uuid.uuid4())
            admin_uid = str(uuid.uuid4())
            db.execute(
                """
                INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
                VALUES (:id, 'pgadmin@test.local', 'scrypt$dummy', 'PG Admin', 'vendor_admin', 'PG Co', TRUE)
                """,
                {"id": admin_uid},
            )
            db.commit()
            admin_actor = {"sub": admin_uid, "email": "pgadmin@test.local", "role": "vendor_admin"}

            cl = erp.create_client(db, tenant_id=tenant_id, payload={"client_code": "PG-CL1", "client_name": "PG Client"})
            sub1 = erp.create_subcontractor(db, tenant_id=tenant_id, payload={"vendor_code": "PG-S1", "vendor_name": "Sub One"})
            sub2 = erp.create_subcontractor(db, tenant_id=tenant_id, payload={"vendor_code": "PG-S2", "vendor_name": "Sub Two"})
            # Verify fresh PostgreSQL tenant starts with 0 hardcoded lta_rates rows, then create explicit test rate row
            self.assertEqual(int((db.fetch_one("SELECT COUNT(*) AS c FROM lta_rates") or {}).get("c", 0)), 0)
            lta = erp.create_lta_rate(
                db,
                actor=admin_actor,
                payload={
                    "hub_fo": "Regional Hub",
                    "destination": "District One",
                    "water_cost_m3": 1.0,
                    "asphalt_km_rate": 0.70,
                    "non_asphalt_km_rate": 0.75,
                    "pumpy_km_rate": 0.85,
                },
            )
            fac = erp.create_facility(
                db,
                {
                    "client_id": cl["client_id"],
                    "name": "PG Shared Hospital",
                    "hub_fo": lta["hub_fo"],
                    "destination": lta["destination"],
                    "lta_rate_id": lta["id"],
                    "monthly_liters": 200000,
                    "duration_months": 6,
                    "km_asphalt": 10,
                },
            )
            erp.upsert_subcontractor_rate(
                db, {"subcontractor_id": sub1["subcontractor_id"], "facility_id": fac["id"], "cost_rate_usd": 5.0, "rate_type": "per_m3"}
            )
            erp.upsert_subcontractor_rate(
                db, {"subcontractor_id": sub2["subcontractor_id"], "facility_id": fac["id"], "cost_rate_usd": 6.0, "rate_type": "per_m3"}
            )

            # sub1 verified + signed (20m3 -> $100)
            d1 = erp.create_delivery(
                db,
                actor=admin_actor,
                payload={
                    "client_id": cl["client_id"],
                    "facility_id": fac["id"],
                    "subcontractor_id": sub1["subcontractor_id"],
                    "delivery_date": "2026-03-05",
                    "qty_liters": 20000,
                    "waybill_no": "WB-PG-1",
                    "pod_signed": True,
                },
            )
            erp.verify_delivery(db, actor=admin_actor, delivery_id=d1["id"], status="Verified")

            # sub1 pending + signed (must be quarantined, NOT billed)
            erp.create_delivery(
                db,
                actor=admin_actor,
                payload={
                    "client_id": cl["client_id"],
                    "facility_id": fac["id"],
                    "subcontractor_id": sub1["subcontractor_id"],
                    "delivery_date": "2026-03-06",
                    "qty_liters": 10000,
                    "waybill_no": "WB-PG-2",
                    "pod_signed": True,
                },
            )

            # sub1 verified + soft-deleted (must NOT be billed)
            d_del = erp.create_delivery(
                db,
                actor=admin_actor,
                payload={
                    "client_id": cl["client_id"],
                    "facility_id": fac["id"],
                    "subcontractor_id": sub1["subcontractor_id"],
                    "delivery_date": "2026-03-07",
                    "qty_liters": 15000,
                    "waybill_no": "WB-PG-DEL",
                    "pod_signed": True,
                },
            )
            erp.verify_delivery(db, actor=admin_actor, delivery_id=d_del["id"], status="Verified")
            db.execute("UPDATE daily_deliveries SET deleted_at = NOW() WHERE id = :id", {"id": d_del["id"]})
            db.commit()

            # sub2 verified + signed on SAME facility (30m3 -> must NOT be stolen by sub1!)
            d_sub2 = erp.create_delivery(
                db,
                actor=admin_actor,
                payload={
                    "client_id": cl["client_id"],
                    "facility_id": fac["id"],
                    "subcontractor_id": sub2["subcontractor_id"],
                    "delivery_date": "2026-03-08",
                    "qty_liters": 30000,
                    "waybill_no": "WB-PG-S2",
                    "pod_signed": True,
                },
            )
            erp.verify_delivery(db, actor=admin_actor, delivery_id=d_sub2["id"], status="Verified")

            # Even if caller passes require_pod_signed=False, server enforces strict AP gates
            cert1 = erp.submit_subcontractor_invoice(
                db,
                subcontractor_id=sub1["subcontractor_id"],
                payload={"period_start": "2026-03-01", "period_end": "2026-03-31", "require_pod_signed": False},
            )
            self.assertEqual(cert1["total_liters"], 20000)
            self.assertEqual(cert1["total_usd"], 100.0)
            self.assertEqual(len(cert1["quarantined_deliveries"]), 1)

            # Duplicate certificate for overlapping period MUST fail with 409
            with self.assertRaises(ServiceError) as dup_ctx:
                erp.submit_subcontractor_invoice(
                    db,
                    subcontractor_id=sub1["subcontractor_id"],
                    payload={"period_start": "2026-03-01", "period_end": "2026-03-31"},
                )
            self.assertEqual(dup_ctx.exception.status_code, 409)

            # Client invoice also excludes soft-deleted delivery (20m3 + 30m3 = 50m3, NOT 65m3)
            cl_inv = erp.generate_client_invoice(
                db,
                {
                    "client_id": cl["client_id"],
                    "client_name": "PG Client",
                    "period_start": "2026-03-01",
                    "period_end": "2026-03-31",
                },
            )
            self.assertEqual(cl_inv["total_liters"], 50000)

            # Concurrent SELECT ... FOR UPDATE payment race test on real PostgreSQL
            erp.update_client_invoice_status(db, cl_inv["id"], "issued")
            inv_total = float(cl_inv["total_usd"])
            over_half = round(inv_total * 0.70, 2)

            def _attempt_pay(tag: str) -> str:
                sdb = self._new_db()
                try:
                    erp.record_invoice_payment(
                        sdb,
                        actor=admin_actor,
                        payload={
                            "invoice_type": "client",
                            "invoice_id": cl_inv["id"],
                            "amount_usd": over_half,
                            "payment_method": "bank_transfer",
                            "transfer_ref": f"RACE-{tag}",
                            "auto_confirm": True,
                        },
                    )
                    return "ok"
                except ServiceError as exc:
                    sdb.rollback()
                    return f"err:{exc.status_code}"
                finally:
                    sdb.close()

            with ThreadPoolExecutor(max_workers=2) as pool:
                r1, r2 = list(pool.map(_attempt_pay, ["A", "B"]))
            self.assertEqual(sorted([r1, r2]), ["err:409", "ok"])

            # Verify confirm_invoice_payment re-checks balance cap when two pending payments exist
            sub_inv = erp.review_subcontractor_invoice(db, invoice_id=cert1["id"], decision="approved")
            p_a = str(uuid.uuid4())
            p_b = str(uuid.uuid4())
            for pid, amt in [(p_a, 70.0), (p_b, 70.0)]:
                db.execute(
                    """
                    INSERT INTO invoice_payments (id, invoice_type, invoice_id, amount_usd, payment_method, status)
                    VALUES (:id, 'subcontractor', :iid, :amt, 'bank_transfer', 'pending')
                    """,
                    {"id": pid, "iid": sub_inv["id"], "amt": amt},
                )
            db.commit()
            erp.confirm_invoice_payment(db, payment_id=p_a, decision="confirmed")
            with self.assertRaises(ServiceError) as cap_ctx:
                erp.confirm_invoice_payment(db, payment_id=p_b, decision="confirmed")
            self.assertEqual(cap_ctx.exception.status_code, 409)
        finally:
            db.close()

    def test_multitrip_delivery_amend_no_inflation_and_excel_protects_verified(self):
        db = self._new_db()
        try:
            tenant_id = str(uuid.uuid4())
            admin_uid = str(uuid.uuid4())
            db.execute(
                """
                INSERT INTO users (id, email, password_hash, full_name, role, org_name, is_active)
                VALUES (:id, 'pgwb@test.local', 'scrypt$dummy', 'PG WB Admin', 'vendor_admin', 'PG Co', TRUE)
                """,
                {"id": admin_uid},
            )
            db.commit()
            admin_actor = {"sub": admin_uid, "email": "pgwb@test.local", "role": "vendor_admin"}

            cl = erp.create_client(db, tenant_id=tenant_id, payload={"client_code": "PG-WB", "client_name": "PG WB Client"})
            sub = erp.create_subcontractor(db, tenant_id=tenant_id, payload={"vendor_code": "PG-WBS", "vendor_name": "PG WB Sub"})
            lta = erp.create_lta_rate(
                db,
                actor=admin_actor,
                payload={
                    "hub_fo": "Regional Hub",
                    "destination": "District Two",
                    "water_cost_m3": 1.0,
                    "asphalt_km_rate": 0.70,
                    "non_asphalt_km_rate": 0.75,
                    "pumpy_km_rate": 0.85,
                },
            )
            fac = erp.create_facility(
                db,
                {
                    "client_id": cl["client_id"],
                    "name": "PG Multi-Trip Clinic",
                    "hub_fo": lta["hub_fo"],
                    "destination": lta["destination"],
                    "lta_rate_id": lta["id"],
                    "monthly_liters": 100000,
                    "duration_months": 3,
                    "km_asphalt": 5,
                },
            )

            # Create 3 waybills (10,000L each = 30,000L aggregate daily delivery)
            for idx in range(1, 4):
                wb_svc.create_waybill_trip_log(
                    db,
                    actor=admin_actor,
                    payload={
                        "delivery_date": "2026-04-10",
                        "waybill_dn_no": f"DN-MULTI-{idx}",
                        "facility_id": fac["id"],
                        "subcontractor_id": sub["subcontractor_id"],
                        "qty_delivered_liters": 10000,
                    },
                )
            dd = db.fetch_one(
                "SELECT id, qty_liters FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = '2026-04-10'",
                {"fid": fac["id"]},
            )
            self.assertEqual(int(dd["qty_liters"]), 30000)

            # Amend aggregate daily_delivery from 30,000L -> 24,000L
            wb_svc.amend_workbook_entity(
                db,
                admin_actor,
                entity_type="daily_delivery",
                entity_id=int(dd["id"]),
                patch={"qty_liters": 24000},
                reason="Verified meter reading adjustment",
            )
            wb_sum = db.fetch_one(
                "SELECT SUM(qty_delivered_liters) AS s, COUNT(*) AS cnt FROM waybill_trip_logs WHERE daily_delivery_id = :did AND deleted_at IS NULL",
                {"did": dd["id"]},
            )
            self.assertEqual(int(wb_sum["cnt"]), 3)
            self.assertEqual(int(wb_sum["s"]), 24000)

            # Mark delivery Verified, then attempt Excel import overwrite -> must be protected!
            erp.verify_delivery(db, actor=admin_actor, delivery_id=dd["id"], status="Verified")
            tenant_meta = {"id": tenant_id, "slug": "pgtest", "subdomain": "pgtest.wts-ye.online", "db_name": self.db_name, "org_name": "PG Co"}
            _, xlsx_bytes = excel_svc.export_client_budget_workbook(db, tenant_meta, include_margins=False)
            # Mutate the 2026-04-10 qty cell in memory via openpyxl or test direct import with tampered xlsx
            import io
            import openpyxl

            wb = openpyxl.load_workbook(io.BytesIO(xlsx_bytes))
            ws = wb["Waybill & FRC Log"]
            for row_idx in range(2, ws.max_row + 1):
                if str(ws.cell(row_idx, 1).value or "").startswith("2026-04-10"):
                    ws.cell(row_idx, 4).value = 99000
            buf = io.BytesIO()
            wb.save(buf)

            res = excel_svc.import_deliveries_workbook(
                db,
                actor=admin_actor,
                content=buf.getvalue(),
                filename="tampered.xlsx",
            )
            dd_after = db.fetch_one("SELECT qty_liters, status FROM daily_deliveries WHERE id = :id", {"id": dd["id"]})
            self.assertEqual(int(dd_after["qty_liters"]), 24000)
            self.assertEqual(dd_after["status"], "Verified")
            self.assertTrue(any(q.get("error_code") == "VERIFIED_DELIVERY_LOCKED" for q in res.get("quarantined_rows", [])))
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
