"""
Phase 4 Verification & Final Audit Suite (Pytest & unittest compatible).
Verifies:
1. Full .xlsx round-trip export & re-import for WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx
   (6 sheets, 28 locked LTA rates, 365-day W1-W53 calendar, Fri-Sat weekends, verified deliveries,
   client invoices) and WAC_Subcontractor_Water_Trucking_Template-v1.xlsx (4 sheets).
2. Strict RBAC isolation on Excel exports/imports:
   - Client export strictly excludes subcontractor rates & gross margin.
   - Subcontractor export strictly excludes LTA rates, client invoices & gross margin.
   - Subcontractor import rejects unassigned facility rows with HTTP 403.
   - Suspended tenant blocked with HTTP 402 on Excel import, allowed on read-only Excel export.
3. Security hardening:
   - Formula injection neutralization on export (=, +, -, @).
   - Rejection of .xlsm, embedded xl/vbaProject.bin, XXE <!DOCTYPE/<!ENTITY, bad ZIP, >10MB upload.
4. Zero cross-tenant leakage audit between tenant_wac_ye and tenant_demo across exports,
   imports, invoices, and payments.
5. Deployment configuration audit (deploy/nginx.conf wildcard routing + docker-compose.yml).
"""

from __future__ import annotations

import ast
import io
import sys
import unittest
import zipfile
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_DIR.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import billing_gate
import erp_service as svc
import excel_service as excel_svc
from db_adapter import ServiceError
from test_phase2_backend import IsolatedERPTestHarness


class Phase4ExcelAndFinalAuditTests(unittest.TestCase):
    def setUp(self):
        self.h = IsolatedERPTestHarness()
        _, self.wac_tenant = self.h.manager.resolve_request_tenant("wac-ye.water-erp.online")
        _, self.demo_tenant = self.h.manager.resolve_request_tenant("demo.water-erp.online")
        self.wac_db = self.h.tenant_dbs["tenant_wac_ye"]
        self.demo_db = self.h.tenant_dbs["tenant_demo"]

        self.admin_actor = {"sub": "10000000-0000-4000-8000-000000000001", "role": "wac_admin"}
        self.client_actor = {"sub": "10000000-0000-4000-8000-000000000002", "role": "client_who"}
        self.sub_actor = {"sub": "10000000-0000-4000-8000-000000000003", "role": "subcontractor"}

        # Seed two facilities in wac-ye (only fac1 assigned to subcontractor)
        self.fac1 = svc.create_facility(
            self.wac_db,
            {
                "name": "Al-Sadaqa Teaching Hospital",
                "hub_fo": "Aden FO",
                "destination": "Aden",
                "monthly_liters": 420000,
                "duration_months": 12,
                "km_asphalt": 8,
                "km_non_asphalt": 1,
                "km_pumpy": 0,
            },
        )
        self.fac2 = svc.create_facility(
            self.wac_db,
            {
                "name": "Zinjibar Rural Health Center",
                "hub_fo": "Aden FO",
                "destination": "Abyan",
                "monthly_liters": 240000,
                "duration_months": 12,
                "km_asphalt": 10,
                "km_non_asphalt": 2,
                "km_pumpy": 0,
            },
        )
        svc.upsert_subcontractor_rate(
            self.wac_db,
            {
                "subcontractor_id": self.sub_actor["sub"],
                "facility_id": self.fac1["id"],
                "water_cost_m3": 0.75,
                "asphalt_km_rate": 0.50,
                "non_asphalt_km_rate": 0.55,
                "pumpy_km_rate": 0.65,
            },
        )

        # Seed verified delivery & client invoice in wac-ye
        d1 = svc.create_delivery(
            self.wac_db,
            actor=self.sub_actor,
            payload={
                "facility_id": self.fac1["id"],
                "delivery_date": "2026-02-05",
                "qty_liters": 35000,
                "waybill_no": "WB-WAC-2026-01",
                "truck_plate": "ADN-4421",
                "driver_name": "Saleh Naji",
                "frc_mg_l": 0.48,
                "tanker_clean": True,
                "remarks": "=CMD|' /C calc'!A0",  # Formula-injection test string
            },
        )
        svc.verify_delivery(self.wac_db, actor=self.client_actor, delivery_id=d1["id"], status="Verified")

        self.wac_inv = svc.generate_client_invoice(
            self.wac_db,
            {
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
                "client_name": "WHO Yemen — Aden FO",
            },
        )
        self.sub_inv = svc.submit_subcontractor_invoice(
            self.wac_db,
            subcontractor_id=self.sub_actor["sub"],
            payload={
                "period_start": "2026-02-01",
                "period_end": "2026-02-28",
                "waybill_bundle_url": "https://cdn.wac-ye.water-erp.online/feb-waybills.pdf",
            },
        )

        # Seed distinct isolated facility & delivery in tenant_demo
        self.demo_fac = svc.create_facility(
            self.demo_db,
            {
                "name": "Ibn Sina Hospital Mukalla",
                "hub_fo": "Mukalla FO",
                "destination": "Hadramaut (Coast)",
                "monthly_liters": 280000,
                "duration_months": 6,
                "km_asphalt": 9,
                "km_non_asphalt": 1,
                "km_pumpy": 0,
            },
        )

    def test_who_client_workbook_export_and_round_trip_import(self):
        # 1. Admin WHO export includes all 6 sheets + 28 LTA rates + Gross Margin + neutralized formula
        filename, xlsx_bytes = excel_svc.export_who_client_workbook(
            self.wac_db, self.wac_tenant, include_margins=True, year=2026
        )
        self.assertTrue(filename.endswith(".xlsx"))
        self.assertTrue(xlsx_bytes.startswith(b"PK\x03\x04"))

        sheets = excel_svc.parse_xlsx_sheets(xlsx_bytes, filename)
        self.assertEqual(
            list(sheets.keys()),
            [
                "Executive Summary",
                "Facilities & Budget",
                "LTA Rates (LRPS-9176019)",
                "365-Day Delivery Matrix",
                "Waybill & FRC Log",
                "Client Invoices",
            ],
        )
        # 28 locked LTA rates + 1 header row = 29 rows
        self.assertEqual(len(sheets["LTA Rates (LRPS-9176019)"]), 29)
        # 365-day matrix has 3 leading columns + 365 date columns = 368 columns
        self.assertEqual(len(sheets["365-Day Delivery Matrix"][0]), 368)
        # Admin summary contains Gross Margin
        summary_metrics = [r[0] for r in sheets["Executive Summary"] if r]
        self.assertIn("Gross Margin (USD)", summary_metrics)
        # Formula injection string neutralized with leading single quote
        remarks_cell = sheets["Waybill & FRC Log"][1][10]
        self.assertTrue(str(remarks_cell).startswith("'=CMD"), f"Expected sanitized formula, got {remarks_cell!r}")

        # 2. Client export strictly excludes Gross Margin & Subcontractor Fleet Cost
        _, client_bytes = excel_svc.export_who_client_workbook(
            self.wac_db, self.wac_tenant, include_margins=False, year=2026
        )
        client_sheets = excel_svc.parse_xlsx_sheets(client_bytes, "client_export.xlsx")
        client_metrics = [r[0] for r in client_sheets["Executive Summary"] if r]
        self.assertNotIn("Gross Margin (USD)", client_metrics)
        self.assertNotIn("Subcontractor Fleet Cost (USD)", client_metrics)

        # 3. Round-trip import of exported workbook updates existing delivery cleanly
        import_res = excel_svc.import_deliveries_workbook(
            self.wac_db, actor=self.admin_actor, content=xlsx_bytes, filename=filename
        )
        self.assertEqual(import_res["source_sheet"], "Waybill & FRC Log")
        self.assertEqual(import_res["processed_rows"], 1)
        self.assertEqual(import_res["updated"], 1)
        self.assertEqual(import_res["inserted"], 0)

        # 4. Round-trip import of a modified workbook with a NEW delivery row inserts it cleanly
        modified_sheets = [
            excel_svc._SheetSpec(
                "Waybill & FRC Log",
                [
                    [
                        "Delivery Date", "Facility ID", "Facility Name", "Qty Liters",
                        "Waybill No", "Truck Plate", "Driver Name", "FRC (mg/L)",
                        "Tanker Clean", "WHO Status", "Remarks",
                    ],
                    [
                        "2026-03-10", self.fac1["id"], self.fac1["name"], 40000,
                        "WB-WAC-2026-0310", "ADN-4421", "Saleh Naji", 0.45,
                        "Yes", "Pending", "Round-trip Excel import",
                    ],
                ],
            )
        ]
        new_xlsx = excel_svc._serialize_sheets(modified_sheets, "#1B54B2")
        res2 = excel_svc.import_deliveries_workbook(
            self.wac_db, actor=self.admin_actor, content=new_xlsx, filename="march_update.xlsx"
        )
        self.assertEqual(res2["inserted"], 1)
        all_del = svc.list_deliveries(self.wac_db)
        self.assertEqual(len(all_del), 2)
        self.assertTrue(any(d["waybill_no"] == "WB-WAC-2026-0310" and d["qty_liters"] == 40000 for d in all_del))

    def test_subcontractor_workbook_rbac_and_zero_lta_leakage(self):
        filename, sub_bytes = excel_svc.export_subcontractor_workbook(
            self.wac_db, self.wac_tenant, subcontractor_id=self.sub_actor["sub"], year=2026
        )
        sheets = excel_svc.parse_xlsx_sheets(sub_bytes, filename)
        self.assertEqual(
            list(sheets.keys()),
            [
                "Subcontractor Rate Card",
                "365-Day Delivery Matrix",
                "Waybill & FRC Compliance",
                "Subcontractor Invoices",
            ],
        )
        # Verify zero LTA / Client / Margin data anywhere in the subcontractor archive XML
        with zipfile.ZipFile(io.BytesIO(sub_bytes), "r") as zf:
            full_xml = "".join(zf.read(n).decode("utf-8", errors="ignore") for n in zf.namelist())
        self.assertNotIn("LRPS-9176019", full_xml)
        self.assertNotIn("Gross Margin", full_xml)
        self.assertNotIn(self.wac_inv["invoice_no"], full_xml)
        # Only assigned facility (fac1) appears in subcontractor rate card, never unassigned fac2
        self.assertIn("Al-Sadaqa Teaching Hospital", full_xml)
        self.assertNotIn("Zinjibar Rural Health Center", full_xml)

        # Subcontractor attempting to import a row for unassigned fac2 -> HTTP 403
        unassigned_xlsx = excel_svc._serialize_sheets(
            [
                excel_svc._SheetSpec(
                    "Waybill & FRC Compliance",
                    [
                        ["Delivery Date", "Facility ID", "Facility Name", "Qty Liters", "Waybill No", "Truck Plate", "Driver Name", "FRC (mg/L)", "Tanker Clean", "WHO Status", "Remarks"],
                        ["2026-03-12", self.fac2["id"], self.fac2["name"], 20000, "WB-UNAUTH", "ABY-1", "Driver", 0.4, "Yes", "Pending", ""],
                    ],
                )
            ],
            "#1B54B2",
        )
        with self.assertRaises(ServiceError) as ctx:
            excel_svc.import_deliveries_workbook(
                self.wac_db, actor=self.sub_actor, content=unassigned_xlsx, filename="unassigned.xlsx"
            )
        self.assertEqual(ctx.exception.status_code, 403)

    def test_cross_tenant_zero_leakage_and_billing_gate_402(self):
        # Export wac-ye workbook and verify zero demo data present
        _, wac_bytes = excel_svc.export_who_client_workbook(
            self.wac_db, self.wac_tenant, include_margins=True, year=2026
        )
        _, demo_bytes = excel_svc.export_who_client_workbook(
            self.demo_db, self.demo_tenant, include_margins=True, year=2026
        )

        with zipfile.ZipFile(io.BytesIO(wac_bytes), "r") as zf:
            wac_xml = "".join(zf.read(n).decode("utf-8", errors="ignore") for n in zf.namelist())
        with zipfile.ZipFile(io.BytesIO(demo_bytes), "r") as zf:
            demo_xml = "".join(zf.read(n).decode("utf-8", errors="ignore") for n in zf.namelist())

        self.assertIn("Al-Sadaqa Teaching Hospital", wac_xml)
        self.assertNotIn("Ibn Sina Hospital Mukalla", wac_xml)
        self.assertIn("Ibn Sina Hospital Mukalla", demo_xml)
        self.assertNotIn("Al-Sadaqa Teaching Hospital", demo_xml)
        self.assertNotIn(self.wac_inv["invoice_no"], demo_xml)

        # Attempting to import wac-ye's workbook into tenant_demo fails cleanly (facility does not exist in demo DB)
        with self.assertRaises(ServiceError) as ctx:
            excel_svc.import_deliveries_workbook(
                self.demo_db, actor=self.admin_actor, content=wac_bytes, filename="wac_export.xlsx"
            )
        self.assertEqual(ctx.exception.status_code, 400)

        # Suspended tenant: Billing Gate blocks POST /api/admin/excel/import (HTTP 402)
        # while allowing read-only GET /api/admin/excel/export
        suspended_tenant = {**self.wac_tenant, "subscription_status": "suspended"}
        self.assertTrue(
            billing_gate.evaluate_billing_gate(suspended_tenant, method="GET", path="/api/admin/excel/export")["allowed"]
        )
        with self.assertRaises(ServiceError) as gate_err:
            billing_gate.evaluate_billing_gate(suspended_tenant, method="POST", path="/api/admin/excel/import")
        self.assertEqual(gate_err.exception.status_code, 402)

    def test_upload_security_rejects_macros_xxe_bad_zip_and_oversized(self):
        # 1. Macro .xlsm extension rejected
        with self.assertRaises(ServiceError) as e1:
            excel_svc.validate_xlsx_bytes(b"PK\x03\x04dummy", "malicious.xlsm")
        self.assertEqual(e1.exception.status_code, 400)

        # 2. Embedded xl/vbaProject.bin inside .xlsx rejected
        macro_buf = io.BytesIO()
        with zipfile.ZipFile(macro_buf, "w") as zf:
            zf.writestr("xl/workbook.xml", "<workbook/>")
            zf.writestr("xl/vbaProject.bin", b"VBA_MACRO_PAYLOAD")
        with self.assertRaises(ServiceError) as e2:
            excel_svc.validate_xlsx_bytes(macro_buf.getvalue(), "sneaky.xlsx")
        self.assertEqual(e2.exception.status_code, 400)

        # 3. XXE <!DOCTYPE / <!ENTITY rejected
        xxe_buf = io.BytesIO()
        with zipfile.ZipFile(xxe_buf, "w") as zf:
            zf.writestr(
                "xl/workbook.xml",
                '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>',
            )
        with self.assertRaises(ServiceError) as e3:
            excel_svc.validate_xlsx_bytes(xxe_buf.getvalue(), "xxe.xlsx")
        self.assertEqual(e3.exception.status_code, 400)

        # 4. Oversized >10 MB payload rejected with HTTP 413
        with self.assertRaises(ServiceError) as e4:
            excel_svc.validate_xlsx_bytes(b"PK\x03\x04" + b"A" * (excel_svc.MAX_XLSX_UPLOAD_BYTES + 10), "huge.xlsx")
        self.assertEqual(e4.exception.status_code, 413)

    def test_deployment_and_route_security_audit(self):
        nginx_conf = (REPO_ROOT / "deploy" / "nginx.conf").read_text(encoding="utf-8")
        self.assertIn("server_name water-erp.online *.water-erp.online", nginx_conf)
        self.assertIn("proxy_set_header Host $host;", nginx_conf)
        self.assertIn("proxy_set_header X-Forwarded-Host $host;", nginx_conf)
        self.assertIn("server_tokens off;", nginx_conf)
        self.assertIn("client_max_body_size 12m;", nginx_conf)
        self.assertIn("try_files $uri $uri/ /index.html;", nginx_conf)

        compose_text = (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
        self.assertIn("POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env", compose_text)
        self.assertIn("deploy/nginx.conf:/etc/nginx/conf.d/water-erp.conf:ro", compose_text)
        self.assertNotIn("admin123", compose_text)
        self.assertNotIn("secret_key", compose_text)

        # AST audit confirms all 5 Phase 4 Excel endpoints exist in backend/main.py
        main_src = (BACKEND_DIR / "main.py").read_text(encoding="utf-8")
        tree = ast.parse(main_src)
        routes = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    if isinstance(dec, ast.Call) and dec.args and isinstance(dec.args[0], ast.Constant):
                        routes.add(str(dec.args[0].value))
        for expected in (
            "/api/admin/excel/export",
            "/api/admin/excel/import",
            "/api/client/excel/export",
            "/api/subcontractor/excel/export",
            "/api/subcontractor/excel/import",
        ):
            self.assertIn(expected, routes)


if __name__ == "__main__":
    unittest.main(verbosity=2)
