"""
Phase 4: Excel Round-Trip Engine (openpyxl + stdlib OOXML fallback).

Supports full multi-sheet export and validated re-import matching:
1. WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx (Admin & Client portals)
2. WAC_Subcontractor_Water_Trucking_Template-v1.xlsx (Admin & Subcontractor portals)

Security controls enforced:
- Spreadsheet formula injection neutralization on all untrusted string cells.
- Upload cap (10 MB), `.xlsx` extension & PKZIP validation, macro (`vbaProject.bin`)
  rejection, ZIP-bomb entry/size limits, and XXE (`<!DOCTYPE`/`<!ENTITY`) blocking.
- Strict RBAC isolation: Client exports never include margins or subcontractor rates;
  Subcontractor exports never include LTA rates, client invoices, or margins;
  Subcontractor imports reject unassigned facilities with HTTP 403.
"""

from __future__ import annotations

import io
import re
import zipfile
from datetime import date, timedelta
from typing import Any, Mapping, Optional
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape as xml_escape

import erp_service as svc
from db_adapter import DBAdapter, ServiceError

try:
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    HAS_OPENPYXL = True
except ImportError:  # pragma: no cover - stdlib OOXML engine used when openpyxl absent
    openpyxl = None
    HAS_OPENPYXL = False

MAX_XLSX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_ZIP_ENTRIES = 200
MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024  # 50 MB ZIP-bomb ceiling
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CELL_REF_RE = re.compile(r"^([A-Z]+)(\d+)$")


# ---------------------------------------------------------------------------
# Security Helpers
# ---------------------------------------------------------------------------

def sanitize_excel_text(value: Any) -> str:
    """Neutralizes Excel/CSV formula injection on untrusted text values."""
    if value is None:
        return ""
    text = str(value).strip()
    if text and text[0] in FORMULA_PREFIXES:
        return "'" + text
    return text


def clean_imported_text(value: Any, max_len: int = 200) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    if text.startswith("'") and len(text) > 1 and text[1] in FORMULA_PREFIXES:
        text = text[1:]
    if not text:
        return None
    return text[:max_len]


def _col_index_to_letter(col_idx: int) -> str:
    """1-based column index to Excel column letters (1 -> A, 27 -> AA)."""
    letters = []
    n = col_idx
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letters.append(chr(65 + rem))
    return "".join(reversed(letters))


def _col_letter_to_index(col_letters: str) -> int:
    idx = 0
    for ch in col_letters:
        idx = idx * 26 + (ord(ch) - 64)
    return idx


def build_365_day_headers(year: int = 2026) -> list[dict[str, Any]]:
    """Builds 365-day operational calendar metadata (W1-W53, Fri-Sat Yemen weekend)."""
    start = date(year, 1, 1)
    weekday_names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    month_names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    days: list[dict[str, Any]] = []
    for i in range(365):
        dt = start + timedelta(days=i)
        wd = dt.weekday()  # Mon=0 .. Fri=4, Sat=5, Sun=6
        iso_wk = min(53, max(1, dt.isocalendar().week))
        days.append(
            {
                "day_index": i + 1,
                "iso_date": dt.isoformat(),
                "month_label": f"{month_names[dt.month - 1]} {dt.year}",
                "iso_week": f"W{iso_wk}",
                "day_of_month": dt.day,
                "weekday": weekday_names[wd],
                "is_yemen_weekend": wd in (4, 5),  # Friday or Saturday
            }
        )
    return days


def validate_xlsx_bytes(content: bytes, filename: str = "upload.xlsx") -> None:
    """Validates uploaded .xlsx binary bytes against size, macro, ZIP-bomb, and XXE threats."""
    lower_name = (filename or "").lower().strip()
    if not lower_name.endswith(".xlsx"):
        raise ServiceError(400, "Only .xlsx Excel workbooks are permitted (macros/.xlsm rejected).")
    if not content:
        raise ServiceError(400, "Uploaded Excel workbook is empty.")
    if len(content) > MAX_XLSX_UPLOAD_BYTES:
        raise ServiceError(413, "Excel workbook exceeds the 10 MB upload limit.")
    if not content.startswith(b"PK\x03\x04"):
        raise ServiceError(400, "Invalid .xlsx file signature (expected OOXML ZIP archive).")

    try:
        with zipfile.ZipFile(io.BytesIO(content), "r") as zf:
            infos = zf.infolist()
            if len(infos) > MAX_ZIP_ENTRIES:
                raise ServiceError(400, "Excel archive contains too many entries.")
            total_uncompressed = 0
            has_workbook = False
            for info in infos:
                name_lower = info.filename.lower()
                if ".." in name_lower or name_lower.startswith("/"):
                    raise ServiceError(400, "Unsafe path entry inside Excel archive.")
                if "vbaproject.bin" in name_lower or name_lower.endswith(".bin"):
                    raise ServiceError(400, "Macro-enabled Excel binaries are strictly forbidden.")
                total_uncompressed += info.file_size
                if total_uncompressed > MAX_UNCOMPRESSED_BYTES:
                    raise ServiceError(400, "Excel archive exceeds maximum safe uncompressed size.")
                if name_lower == "xl/workbook.xml":
                    has_workbook = True
                if name_lower.endswith(".xml") or name_lower.endswith(".rels"):
                    raw_xml = zf.read(info.filename)
                    if b"<!DOCTYPE" in raw_xml or b"<!ENTITY" in raw_xml:
                        raise ServiceError(400, "Unsafe XML declarations (DTD/ENTITY) rejected.")
            if not has_workbook:
                raise ServiceError(400, "Malformed .xlsx archive: missing xl/workbook.xml.")
    except zipfile.BadZipFile:
        raise ServiceError(400, "Corrupted or invalid .xlsx ZIP file.")


# ---------------------------------------------------------------------------
# Dual Backend Workbook Writer (openpyxl primary + compliant OOXML stdlib fallback)
# ---------------------------------------------------------------------------

class _SheetSpec:
    def __init__(
        self,
        title: str,
        rows: list[list[Any]],
        *,
        freeze_cell: Optional[str] = None,
        protect_locked: bool = False,
        formula_cells: Optional[set[tuple[int, int]]] = None,
        weekend_cols: Optional[set[int]] = None,
        positive_highlight_from: Optional[tuple[int, int]] = None,
    ):
        self.title = title[:31]
        self.rows = rows
        self.freeze_cell = freeze_cell
        self.protect_locked = protect_locked
        self.formula_cells = formula_cells or set()
        self.weekend_cols = weekend_cols or set()
        self.positive_highlight_from = positive_highlight_from


def _write_xlsx_with_openpyxl(sheets: list[_SheetSpec], brand_hex: str) -> bytes:
    wb = openpyxl.Workbook()
    # Remove default sheet
    wb.remove(wb.active)

    clean_hex = brand_hex.lstrip("#").upper()
    if len(clean_hex) != 6:
        clean_hex = "1B54B2"

    header_fill = PatternFill(start_color=clean_hex, end_color=clean_hex, fill_type="solid")
    header_font = Font(name="Calibri", size=10, bold=True, color="FFFFFF")
    weekend_fill = PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid")
    positive_fill = PatternFill(start_color="DCFCE7", end_color="DCFCE7", fill_type="solid")
    positive_font = Font(name="Calibri", size=10, bold=True, color="166534")
    thin_side = Side(border_style="thin", color="CBD5E1")
    grid_border = Border(left=thin_side, right=thin_side, top=thin_side, bottom=thin_side)

    for spec in sheets:
        ws = wb.create_sheet(title=spec.title)
        for r_idx, row in enumerate(spec.rows, start=1):
            for c_idx, val in enumerate(row, start=1):
                is_formula = (r_idx, c_idx) in spec.formula_cells
                cell_val = val if is_formula or isinstance(val, (int, float, bool)) or val is None else sanitize_excel_text(val)
                cell = ws.cell(row=r_idx, column=c_idx, value=cell_val)
                cell.border = grid_border

                if r_idx == 1:
                    cell.fill = header_fill
                    cell.font = header_font
                    cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
                elif c_idx in spec.weekend_cols:
                    cell.fill = weekend_fill

                if spec.positive_highlight_from is not None:
                    start_r, start_c = spec.positive_highlight_from
                    if r_idx >= start_r and c_idx >= start_c and isinstance(val, (int, float)) and val > 0:
                        cell.fill = positive_fill
                        cell.font = positive_font

        if spec.freeze_cell:
            ws.freeze_panes = spec.freeze_cell
        if spec.protect_locked:
            ws.protection.sheet = True

        # Set readable widths for initial columns
        max_cols = max((len(r) for r in spec.rows), default=0)
        for c_idx in range(1, min(max_cols, 16) + 1):
            ws.column_dimensions[get_column_letter(c_idx)].width = 18 if c_idx <= 4 else 14

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def _write_xlsx_stdlib_ooxml(sheets: list[_SheetSpec]) -> bytes:
    """
    Pure-Python compliant OOXML (.xlsx) writer used when openpyxl is not installed.
    Generates valid PKZIP containing [Content_Types].xml, _rels/.rels, xl/workbook.xml,
    xl/_rels/workbook.xml.rels, xl/styles.xml, and xl/worksheets/sheetN.xml.
    """
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        sheet_overrides = "".join(
            f'<Override PartName="/xl/worksheets/sheet{i}.xml" '
            f'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            for i in range(1, len(sheets) + 1)
        )
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
            f"{sheet_overrides}</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            "</Relationships>",
        )
        wb_sheets_xml = "".join(
            f'<sheet name="{xml_escape(s.title)}" sheetId="{i}" r:id="rId{i}"/>'
            for i, s in enumerate(sheets, start=1)
        )
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f"<sheets>{wb_sheets_xml}</sheets></workbook>",
        )
        wb_rels = "".join(
            f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>'
            for i in range(1, len(sheets) + 1)
        )
        wb_rels += (
            f'<Relationship Id="rId{len(sheets) + 1}" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f"{wb_rels}</Relationships>",
        )
        zf.writestr(
            "xl/styles.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<fonts count="1"><font><sz val="10"/><name val="Calibri"/></font></fonts>'
            '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
            '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>'
            "</styleSheet>",
        )

        for s_idx, spec in enumerate(sheets, start=1):
            row_chunks: list[str] = []
            for r_idx, row in enumerate(spec.rows, start=1):
                cells_xml: list[str] = []
                for c_idx, val in enumerate(row, start=1):
                    if val is None or val == "":
                        continue
                    ref = f"{_col_index_to_letter(c_idx)}{r_idx}"
                    is_formula = (r_idx, c_idx) in spec.formula_cells
                    if is_formula and isinstance(val, str) and val.startswith("="):
                        cells_xml.append(f'<c r="{ref}"><f>{xml_escape(val[1:])}</f></c>')
                    elif isinstance(val, bool):
                        cells_xml.append(f'<c r="{ref}" t="b"><v>{1 if val else 0}</v></c>')
                    elif isinstance(val, (int, float)):
                        cells_xml.append(f'<c r="{ref}"><v>{val}</v></c>')
                    else:
                        safe_str = sanitize_excel_text(val)
                        cells_xml.append(f'<c r="{ref}" t="inlineStr"><is><t>{xml_escape(safe_str)}</t></is></c>')
                if cells_xml:
                    row_chunks.append(f'<row r="{r_idx}">{"".join(cells_xml)}</row>')

            protection_xml = '<sheetProtection sheet="1"/>' if spec.protect_locked else ""
            zf.writestr(
                f"xl/worksheets/sheet{s_idx}.xml",
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                f'<sheetData>{"".join(row_chunks)}</sheetData>{protection_xml}</worksheet>',
            )
    return buf.getvalue()


def _serialize_sheets(sheets: list[_SheetSpec], brand_hex: str) -> bytes:
    if HAS_OPENPYXL:
        return _write_xlsx_with_openpyxl(sheets, brand_hex)
    return _write_xlsx_stdlib_ooxml(sheets)


def parse_xlsx_sheets(content: bytes, filename: str = "upload.xlsx") -> dict[str, list[list[Any]]]:
    """Reads all sheets from a validated .xlsx workbook into {sheet_name: rows}."""
    validate_xlsx_bytes(content, filename)

    if HAS_OPENPYXL:
        wb = openpyxl.load_workbook(io.BytesIO(content), data_only=True, read_only=True)
        result: dict[str, list[list[Any]]] = {}
        try:
            for name in wb.sheetnames:
                ws = wb[name]
                rows = [list(r) for r in ws.iter_rows(values_only=True)]
                result[name] = rows
        finally:
            wb.close()
        return result

    # Pure-stdlib OOXML reader
    ns_main = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    ns_rel = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
    result = {}
    with zipfile.ZipFile(io.BytesIO(content), "r") as zf:
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in ss_root.findall(f"{ns_main}si"):
                parts = [t.text or "" for t in si.iter(f"{ns_main}t")]
                shared_strings.append("".join(parts))

        rels_map: dict[str, str] = {}
        if "xl/_rels/workbook.xml.rels" in zf.namelist():
            rels_root = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
            for rel in rels_root:
                rid = rel.attrib.get("Id")
                target = rel.attrib.get("Target", "")
                if rid:
                    rels_map[rid] = target if target.startswith("xl/") else f"xl/{target.lstrip('/')}"

        wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
        sheets_el = wb_root.find(f"{ns_main}sheets")
        if sheets_el is None:
            return result

        for sheet_el in sheets_el.findall(f"{ns_main}sheet"):
            name = sheet_el.attrib.get("name", "Sheet")
            rid = sheet_el.attrib.get(f"{ns_rel}id", "")
            target_path = rels_map.get(rid)
            if not target_path or target_path not in zf.namelist():
                continue

            ws_root = ET.fromstring(zf.read(target_path))
            sheet_data = ws_root.find(f"{ns_main}sheetData")
            parsed_rows: list[list[Any]] = []
            if sheet_data is not None:
                for row_el in sheet_data.findall(f"{ns_main}row"):
                    row_num = int(row_el.attrib.get("r", len(parsed_rows) + 1))
                    while len(parsed_rows) < row_num - 1:
                        parsed_rows.append([])
                    row_vals: list[Any] = []
                    for c_el in row_el.findall(f"{ns_main}c"):
                        ref = c_el.attrib.get("r", "")
                        match = CELL_REF_RE.match(ref)
                        c_idx = _col_letter_to_index(match.group(1)) if match else len(row_vals) + 1
                        while len(row_vals) < c_idx - 1:
                            row_vals.append(None)

                        c_type = c_el.attrib.get("t", "")
                        val: Any = None
                        if c_type == "inlineStr":
                            t_el = c_el.find(f".//{ns_main}t")
                            val = t_el.text if t_el is not None else ""
                        elif c_type == "s":
                            v_el = c_el.find(f"{ns_main}v")
                            if v_el is not None and v_el.text is not None:
                                ss_idx = int(v_el.text)
                                val = shared_strings[ss_idx] if 0 <= ss_idx < len(shared_strings) else ""
                        elif c_type == "b":
                            v_el = c_el.find(f"{ns_main}v")
                            val = bool(v_el is not None and v_el.text == "1")
                        else:
                            v_el = c_el.find(f"{ns_main}v")
                            if v_el is not None and v_el.text is not None:
                                raw_num = v_el.text
                                try:
                                    val = int(raw_num) if "." not in raw_num else float(raw_num)
                                except ValueError:
                                    val = raw_num
                        row_vals.append(val)
                    parsed_rows.append(row_vals)
            result[name] = parsed_rows
    return result


# ---------------------------------------------------------------------------
# 1. Export: WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx
# ---------------------------------------------------------------------------

def export_who_client_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    include_margins: bool,
    year: int = 2026,
) -> tuple[str, bytes]:
    """
    Exports a multi-sheet .xlsx workbook matching WHO_Yemen_Water_Trucking_Budget_Breakdown-v9.xlsx.
    When include_margins=False (Client Portal), strictly omits subcontractor costs and margins.
    """
    info = svc.get_public_tenant_info(tenant, tenant_db)
    brand_hex = info["colors"]["primary"]
    facilities = svc.list_facilities(tenant_db, include_lta_rates=True)
    lta_rates = svc.list_lta_rates(tenant_db)
    deliveries = svc.list_deliveries(tenant_db)
    client_invoices = svc.list_client_invoices(tenant_db)
    margins = svc.get_gross_margin_analytics(tenant_db) if include_margins else None

    contracted_budget = 0.0
    for f in facilities:
        unit_rate = float(f.get("lta_unit_rate_m3") or 0.0)
        contracted_budget += (int(f["monthly_liters"]) * int(f["duration_months"]) / 1000.0) * unit_rate
    verified_liters = sum(int(d["qty_liters"]) for d in deliveries if d["status"] == "Verified")
    verified_m3 = round(verified_liters / 1000.0, 3)

    fac_rate_map = {f["id"]: float(f.get("lta_unit_rate_m3") or 0.0) for f in facilities}
    delivered_usd = round(
        sum((int(d["qty_liters"]) / 1000.0) * fac_rate_map.get(d["facility_id"], 0.0) for d in deliveries if d["status"] == "Verified"),
        2,
    )
    active_invs = [i for i in client_invoices if i["status"] != "void"]
    invoiced_usd = round(sum(float(i["total_usd"]) for i in active_invs), 2)
    paid_usd = round(sum(float(i["paid_usd"]) for i in active_invs), 2)
    outstanding_usd = round(max(0.0, invoiced_usd - paid_usd), 2)

    # Sheet 1: Executive Summary
    summary_rows: list[list[Any]] = [
        ["Metric", "Value", "Notes"],
        ["Organization", info["org_name"], info["subdomain"]],
        ["LTA Contract Reference", "LRPS-9176019", "Valid until 2028-06-20 (Locked)"],
        ["Active Health Facilities", len(facilities), f"Isolated DB: {tenant['db_name']}"],
        ["Contracted Budget (USD)", round(contracted_budget, 2), "Annual / contract duration budget"],
        ["Verified Delivered Volume (m3)", verified_m3, f"{verified_liters} liters WHO-Verified"],
        ["Verified Delivered Value (USD)", delivered_usd, "Calculated from locked LTA unit rates"],
        ["Client Invoiced (USD)", invoiced_usd, f"{len(active_invs)} active client invoices"],
        ["Confirmed Paid (USD)", paid_usd, "Confirmed receipts"],
        ["Outstanding Balance (USD)", outstanding_usd, "Unpaid client receivables"],
    ]
    if include_margins and margins is not None:
        summary_rows.append(
            ["Subcontractor Fleet Cost (USD)", margins["total_subcontractor_cost_usd"], "Admin-only cost basis"]
        )
        summary_rows.append(
            ["Gross Margin (USD)", margins["gross_margin_usd"], f"{margins['margin_pct']}% margin (Admin-only)"]
        )

    # Sheet 2: Facilities & Budget
    fac_rows: list[list[Any]] = [
        [
            "Facility ID",
            "Facility Name",
            "Hub FO",
            "Destination",
            "Monthly Liters",
            "Duration (Months)",
            "Asphalt km",
            "Non-Asphalt km",
            "Pumpy km",
            "LTA Unit Rate ($/m3)",
            "Contract Budget (USD)",
        ]
    ]
    for f in facilities:
        unit_rate = float(f.get("lta_unit_rate_m3") or 0.0)
        budget = round((int(f["monthly_liters"]) * int(f["duration_months"]) / 1000.0) * unit_rate, 2)
        hub_label = f["hub_fo_other"] if str(f["hub_fo"]).lower() == "other" and f.get("hub_fo_other") else f["hub_fo"]
        fac_rows.append(
            [
                f["id"],
                f["name"],
                hub_label,
                f["destination"],
                int(f["monthly_liters"]),
                int(f["duration_months"]),
                float(f["km_asphalt"]),
                float(f["km_non_asphalt"]),
                float(f["km_pumpy"]),
                unit_rate,
                budget,
            ]
        )

    # Sheet 3: LTA Rates (LRPS-9176019) — locked
    lta_rows: list[list[Any]] = [
        [
            "ID",
            "Hub FO",
            "Destination",
            "Lookup Key",
            "Water ($/m3)",
            "Asphalt ($/km)",
            "Non-Asphalt ($/km)",
            "Pumpy ($/km)",
            "LTA Ref",
            "Valid Until",
            "Locked",
        ]
    ]
    for r in lta_rates:
        lta_rows.append(
            [
                r["id"],
                r["hub_fo"],
                r["destination"],
                r["lookup_key"],
                float(r["water_cost_m3"]),
                float(r["asphalt_km_rate"]),
                float(r["non_asphalt_km_rate"]),
                float(r["pumpy_km_rate"]),
                r["lta_ref"],
                r["valid_until"],
                "LOCKED" if r["is_locked"] else "UNLOCKED",
            ]
        )

    # Sheet 4: 365-Day Delivery Matrix (Month / ISO Week / Date / Weekday Fri-Sat)
    cal = build_365_day_headers(year)
    weekend_cols = {4 + idx for idx, d in enumerate(cal) if d["is_yemen_weekend"]}
    matrix_rows: list[list[Any]] = [
        ["Facility ID", "Health Facility", "Total Liters"] + [d["iso_date"] for d in cal],
        ["", "Month", ""] + [d["month_label"] for d in cal],
        ["", "ISO Week", ""] + [d["iso_week"] for d in cal],
        ["", "Day (Fri-Sat Weekend)", ""] + [f"{d['weekday']} {d['day_of_month']}" for d in cal],
    ]
    del_map: dict[tuple[int, str], int] = {}
    for d in deliveries:
        key = (int(d["facility_id"]), str(d["delivery_date"])[:10])
        del_map[key] = del_map.get(key, 0) + int(d["qty_liters"])

    matrix_formulas: set[tuple[int, int]] = set()
    last_col_letter = _col_index_to_letter(3 + len(cal))
    for idx, f in enumerate(facilities):
        row_num = 5 + idx
        day_vals = [del_map.get((int(f["id"]), d["iso_date"]), 0) for d in cal]
        total_formula = f"=SUM(D{row_num}:{last_col_letter}{row_num})"
        matrix_formulas.add((row_num, 3))
        matrix_rows.append([f["id"], f["name"], total_formula] + day_vals)

    # Sheet 5: Waybill & FRC Log (Round-trip primary import sheet)
    waybill_rows: list[list[Any]] = [
        [
            "Delivery Date",
            "Facility ID",
            "Facility Name",
            "Qty Liters",
            "Waybill No",
            "Truck Plate",
            "Driver Name",
            "FRC (mg/L)",
            "Tanker Clean",
            "WHO Status",
            "Remarks",
        ]
    ]
    for d in deliveries:
        waybill_rows.append(
            [
                str(d["delivery_date"])[:10],
                d["facility_id"],
                d.get("facility_name", ""),
                int(d["qty_liters"]),
                d.get("waybill_no") or "",
                d.get("truck_plate") or "",
                d.get("driver_name") or "",
                float(d["frc_mg_l"]) if d.get("frc_mg_l") is not None else "",
                "Yes" if d.get("tanker_clean", True) else "No",
                d.get("status", "Pending"),
                d.get("remarks") or "",
            ]
        )

    # Sheet 6: Client Invoices
    inv_rows: list[list[Any]] = [
        [
            "Invoice No",
            "Client Name",
            "Period Start",
            "Period End",
            "Total m3",
            "Subtotal (USD)",
            "Tax (USD)",
            "Total (USD)",
            "Paid (USD)",
            "Balance Due (USD)",
            "Status",
        ]
    ]
    for inv in client_invoices:
        bal = round(max(0.0, float(inv["total_usd"]) - float(inv["paid_usd"])), 2)
        inv_rows.append(
            [
                inv["invoice_no"],
                inv["client_name"],
                str(inv["period_start"])[:10],
                str(inv["period_end"])[:10],
                float(inv["total_m3"]),
                float(inv["subtotal_usd"]),
                float(inv["tax_usd"]),
                float(inv["total_usd"]),
                float(inv["paid_usd"]),
                bal,
                inv["status"],
            ]
        )

    sheets = [
        _SheetSpec("Executive Summary", summary_rows, freeze_cell="A2"),
        _SheetSpec("Facilities & Budget", fac_rows, freeze_cell="C2"),
        _SheetSpec("LTA Rates (LRPS-9176019)", lta_rows, freeze_cell="A2", protect_locked=True),
        _SheetSpec(
            "365-Day Delivery Matrix",
            matrix_rows,
            freeze_cell="D5",
            formula_cells=matrix_formulas,
            weekend_cols=weekend_cols,
            positive_highlight_from=(5, 4),
        ),
        _SheetSpec("Waybill & FRC Log", waybill_rows, freeze_cell="A2"),
        _SheetSpec("Client Invoices", inv_rows, freeze_cell="A2"),
    ]
    filename = f"WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_{tenant['slug']}_{year}.xlsx"
    return filename, _serialize_sheets(sheets, brand_hex)


# ---------------------------------------------------------------------------
# 2. Export: WAC_Subcontractor_Water_Trucking_Template-v1.xlsx
# ---------------------------------------------------------------------------

def export_subcontractor_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    subcontractor_id: Optional[str] = None,
    year: int = 2026,
) -> tuple[str, bytes]:
    """
    Exports a multi-sheet .xlsx workbook matching WAC_Subcontractor_Water_Trucking_Template-v1.xlsx.
    Strictly contains ZERO LTA rates, ZERO Client Invoices, and ZERO Gross Margins.
    """
    info = svc.get_public_tenant_info(tenant, tenant_db)
    brand_hex = info["colors"]["primary"]
    sub_rates = svc.list_subcontractor_rates(tenant_db, subcontractor_id=subcontractor_id)
    facilities = svc.list_facilities(
        tenant_db,
        include_lta_rates=False,
        subcontractor_id=subcontractor_id,
    )
    deliveries = svc.list_deliveries(tenant_db, subcontractor_id=subcontractor_id)
    sub_invoices = svc.list_subcontractor_invoices(tenant_db, subcontractor_id=subcontractor_id)

    fac_by_id = {f["id"]: f for f in facilities}

    # Sheet 1: Subcontractor Rate Card (NO LTA rates!)
    rate_rows: list[list[Any]] = [
        [
            "Subcontractor ID",
            "Facility ID",
            "Facility Name",
            "Hub FO",
            "Destination",
            "Asphalt km",
            "Non-Asphalt km",
            "Pumpy km",
            "Water ($/m3)",
            "Asphalt ($/km)",
            "Non-Asphalt ($/km)",
            "Pumpy ($/km)",
            "Agreed Fleet Rate ($/m3)",
        ]
    ]
    for sr in sub_rates:
        fac = fac_by_id.get(sr["facility_id"])
        km_a = float(fac["km_asphalt"]) if fac else 0.0
        km_n = float(fac["km_non_asphalt"]) if fac else 0.0
        km_p = float(fac["km_pumpy"]) if fac else 0.0
        unit_rate = svc.calculate_unit_rate_m3(
            water_cost_m3=sr["water_cost_m3"],
            asphalt_km_rate=sr["asphalt_km_rate"],
            non_asphalt_km_rate=sr["non_asphalt_km_rate"],
            pumpy_km_rate=sr["pumpy_km_rate"],
            km_asphalt=km_a,
            km_non_asphalt=km_n,
            km_pumpy=km_p,
        )
        rate_rows.append(
            [
                sr["subcontractor_id"],
                sr["facility_id"],
                sr.get("facility_name") or (fac["name"] if fac else ""),
                fac["hub_fo"] if fac else "",
                fac["destination"] if fac else "",
                km_a,
                km_n,
                km_p,
                float(sr["water_cost_m3"]),
                float(sr["asphalt_km_rate"]),
                float(sr["non_asphalt_km_rate"]),
                float(sr["pumpy_km_rate"]),
                unit_rate,
            ]
        )

    # Sheet 2: 365-Day Delivery Matrix
    cal = build_365_day_headers(year)
    weekend_cols = {4 + idx for idx, d in enumerate(cal) if d["is_yemen_weekend"]}
    matrix_rows: list[list[Any]] = [
        ["Facility ID", "Health Facility", "Total Liters"] + [d["iso_date"] for d in cal],
        ["", "Month", ""] + [d["month_label"] for d in cal],
        ["", "ISO Week", ""] + [d["iso_week"] for d in cal],
        ["", "Day (Fri-Sat Weekend)", ""] + [f"{d['weekday']} {d['day_of_month']}" for d in cal],
    ]
    del_map: dict[tuple[int, str], int] = {}
    for d in deliveries:
        key = (int(d["facility_id"]), str(d["delivery_date"])[:10])
        del_map[key] = del_map.get(key, 0) + int(d["qty_liters"])

    matrix_formulas: set[tuple[int, int]] = set()
    last_col_letter = _col_index_to_letter(3 + len(cal))
    for idx, f in enumerate(facilities):
        row_num = 5 + idx
        day_vals = [del_map.get((int(f["id"]), d["iso_date"]), 0) for d in cal]
        matrix_formulas.add((row_num, 3))
        matrix_rows.append([f["id"], f["name"], f"=SUM(D{row_num}:{last_col_letter}{row_num})"] + day_vals)

    # Sheet 3: Waybill & FRC Compliance
    waybill_rows: list[list[Any]] = [
        [
            "Delivery Date",
            "Facility ID",
            "Facility Name",
            "Qty Liters",
            "Waybill No",
            "Truck Plate",
            "Driver Name",
            "FRC (mg/L)",
            "Tanker Clean",
            "WHO Status",
            "Remarks",
        ]
    ]
    for d in deliveries:
        waybill_rows.append(
            [
                str(d["delivery_date"])[:10],
                d["facility_id"],
                d.get("facility_name", ""),
                int(d["qty_liters"]),
                d.get("waybill_no") or "",
                d.get("truck_plate") or "",
                d.get("driver_name") or "",
                float(d["frc_mg_l"]) if d.get("frc_mg_l") is not None else "",
                "Yes" if d.get("tanker_clean", True) else "No",
                d.get("status", "Pending"),
                d.get("remarks") or "",
            ]
        )

    # Sheet 4: Subcontractor Invoices
    sub_inv_rows: list[list[Any]] = [
        [
            "Invoice No",
            "Period Start",
            "Period End",
            "Total m3",
            "Total Payable (USD)",
            "Paid (USD)",
            "Balance (USD)",
            "Status",
            "Waybill Bundle",
        ]
    ]
    for inv in sub_invoices:
        bal = round(max(0.0, float(inv["total_usd"]) - float(inv["paid_usd"])), 2)
        sub_inv_rows.append(
            [
                inv["invoice_no"],
                str(inv["period_start"])[:10],
                str(inv["period_end"])[:10],
                float(inv["total_m3"]),
                float(inv["total_usd"]),
                float(inv["paid_usd"]),
                bal,
                inv["status"],
                inv.get("waybill_bundle_url") or "",
            ]
        )

    sheets = [
        _SheetSpec("Subcontractor Rate Card", rate_rows, freeze_cell="D2"),
        _SheetSpec(
            "365-Day Delivery Matrix",
            matrix_rows,
            freeze_cell="D5",
            formula_cells=matrix_formulas,
            weekend_cols=weekend_cols,
            positive_highlight_from=(5, 4),
        ),
        _SheetSpec("Waybill & FRC Compliance", waybill_rows, freeze_cell="A2"),
        _SheetSpec("Subcontractor Invoices", sub_inv_rows, freeze_cell="A2"),
    ]
    filename = f"WAC_Subcontractor_Water_Trucking_Template-v1_{tenant['slug']}_{year}.xlsx"
    return filename, _serialize_sheets(sheets, brand_hex)


# ---------------------------------------------------------------------------
# 3. Round-Trip Import: Validated .xlsx Delivery Upsert
# ---------------------------------------------------------------------------

def _resolve_facility_id(
    raw_id: Any,
    raw_name: Any,
    id_to_name: dict[int, str],
    name_to_id: dict[str, int],
) -> Optional[int]:
    clean_name = str(raw_name).strip().lower() if raw_name is not None else ""
    parsed_id: Optional[int] = None
    if raw_id is not None and str(raw_id).strip() != "":
        try:
            parsed_id = int(float(raw_id))
        except (ValueError, TypeError):
            parsed_id = None

    if parsed_id is not None and parsed_id in id_to_name:
        if clean_name and id_to_name[parsed_id] != clean_name:
            # Prevent accidental cross-tenant import when two isolated DBs share auto-increment ID 1
            return None
        return parsed_id
    if clean_name and clean_name in name_to_id:
        return name_to_id[clean_name]
    return None


def import_deliveries_workbook(
    tenant_db: DBAdapter,
    *,
    actor: Mapping[str, Any],
    content: bytes,
    filename: str = "upload.xlsx",
) -> dict[str, Any]:
    """
    Imports deliveries from an uploaded .xlsx workbook (either 'Waybill & FRC Log' /
    'Waybill & FRC Compliance' or '365-Day Delivery Matrix') into the active tenant DB.
    Enforces strict tenant facility scoping and subcontractor assignment checks (HTTP 403).
    """
    sheets = parse_xlsx_sheets(content, filename)

    facilities = tenant_db.fetch_all("SELECT id, name FROM health_facilities")
    id_to_name = {int(f["id"]): str(f["name"]).strip().lower() for f in facilities}
    name_to_id = {str(f["name"]).strip().lower(): int(f["id"]) for f in facilities}

    assigned_ids: Optional[set[int]] = None
    if actor["role"] == "subcontractor":
        assigned_rows = tenant_db.fetch_all(
            "SELECT facility_id FROM subcontractor_rates WHERE subcontractor_id = :sub_id",
            {"sub_id": actor["sub"]},
        )
        assigned_ids = {int(r["facility_id"]) for r in assigned_rows}

    records_to_upsert: list[dict[str, Any]] = []
    source_sheet = ""

    # Priority 1: Waybill & FRC sheet (preserves full Waybill/Truck/Driver/FRC metadata)
    waybill_sheet_name = next(
        (s for s in ("Waybill & FRC Log", "Waybill & FRC Compliance") if s in sheets),
        None,
    )
    if waybill_sheet_name:
        source_sheet = waybill_sheet_name
        rows = sheets[waybill_sheet_name]
        for row_idx, row in enumerate(rows[1:], start=2):
            if not row or all(v is None or str(v).strip() == "" for v in row):
                continue
            padded = list(row) + [None] * max(0, 11 - len(row))
            raw_date = str(padded[0] or "").strip()[:10]
            if not ISO_DATE_RE.match(raw_date):
                raise ServiceError(400, f"Row {row_idx}: invalid ISO delivery date '{raw_date}'.")
            fid = _resolve_facility_id(padded[1], padded[2], id_to_name, name_to_id)
            if fid is None:
                raise ServiceError(
                    400,
                    f"Row {row_idx}: health facility '{padded[2] or padded[1]}' does not exist in this tenant database.",
                )
            if assigned_ids is not None and fid not in assigned_ids:
                raise ServiceError(
                    403,
                    f"Row {row_idx}: subcontractor is not assigned to facility ID {fid}.",
                )
            try:
                qty_liters = int(float(padded[3]))
            except (TypeError, ValueError):
                raise ServiceError(400, f"Row {row_idx}: invalid qty_liters '{padded[3]}'.")
            if qty_liters < 0:
                raise ServiceError(400, f"Row {row_idx}: qty_liters must be >= 0.")

            frc_val: Optional[float] = None
            if padded[7] is not None and str(padded[7]).strip() != "":
                try:
                    frc_val = float(padded[7])
                except (TypeError, ValueError):
                    raise ServiceError(400, f"Row {row_idx}: invalid FRC value '{padded[7]}'.")
                if frc_val < 0 or frc_val > 5.0:
                    raise ServiceError(400, f"Row {row_idx}: FRC chlorine reading must be between 0.0 and 5.0 mg/L.")

            clean_flag_raw = str(padded[8] if padded[8] is not None else "Yes").strip().lower()
            tanker_clean = clean_flag_raw not in ("no", "false", "0", "flagged")

            records_to_upsert.append(
                {
                    "facility_id": fid,
                    "delivery_date": raw_date,
                    "qty_liters": qty_liters,
                    "waybill_no": clean_imported_text(padded[4], 100),
                    "truck_plate": clean_imported_text(padded[5], 50),
                    "driver_name": clean_imported_text(padded[6], 150),
                    "frc_mg_l": frc_val,
                    "tanker_clean": tanker_clean,
                    "remarks": clean_imported_text(padded[10], 500),
                }
            )
    elif "365-Day Delivery Matrix" in sheets:
        source_sheet = "365-Day Delivery Matrix"
        rows = sheets["365-Day Delivery Matrix"]
        if len(rows) < 5:
            raise ServiceError(400, "365-Day Delivery Matrix sheet has no facility data rows.")
        header_dates = rows[0]
        date_cols: list[tuple[int, str]] = []
        for col_idx, cell in enumerate(header_dates):
            ds = str(cell or "").strip()[:10]
            if ISO_DATE_RE.match(ds):
                date_cols.append((col_idx, ds))
        if not date_cols:
            raise ServiceError(400, "No valid YYYY-MM-DD date columns found in 365-Day Delivery Matrix.")

        for row_idx, row in enumerate(rows[4:], start=5):
            if not row or all(v is None or str(v).strip() == "" for v in row):
                continue
            fid = _resolve_facility_id(row[0] if len(row) > 0 else None, row[1] if len(row) > 1 else None, id_to_name, name_to_id)
            if fid is None:
                continue
            if assigned_ids is not None and fid not in assigned_ids:
                raise ServiceError(403, f"Row {row_idx}: subcontractor is not assigned to facility ID {fid}.")
            for col_idx, iso_date in date_cols:
                if col_idx >= len(row) or row[col_idx] is None or str(row[col_idx]).strip() == "":
                    continue
                qty = int(float(row[col_idx]))
                if qty <= 0:
                    continue
                records_to_upsert.append(
                    {
                        "facility_id": fid,
                        "delivery_date": iso_date,
                        "qty_liters": qty,
                        "waybill_no": f"XLSX-{iso_date.replace('-', '')}-{fid}",
                        "truck_plate": None,
                        "driver_name": None,
                        "frc_mg_l": None,
                        "tanker_clean": True,
                        "remarks": "Imported from 365-Day Delivery Matrix",
                    }
                )
    else:
        raise ServiceError(
            400,
            "Workbook must contain 'Waybill & FRC Log', 'Waybill & FRC Compliance', or '365-Day Delivery Matrix'.",
        )

    inserted = 0
    updated = 0
    for rec in records_to_upsert:
        existing = tenant_db.fetch_one(
            """
            SELECT id, status FROM daily_deliveries
            WHERE facility_id = :facility_id AND delivery_date = :delivery_date
            LIMIT 1
            """,
            {"facility_id": rec["facility_id"], "delivery_date": rec["delivery_date"]},
        )
        if existing:
            tenant_db.execute(
                """
                UPDATE daily_deliveries
                SET qty_liters = :qty_liters,
                    waybill_no = COALESCE(:waybill_no, waybill_no),
                    truck_plate = COALESCE(:truck_plate, truck_plate),
                    driver_name = COALESCE(:driver_name, driver_name),
                    frc_mg_l = COALESCE(:frc_mg_l, frc_mg_l),
                    tanker_clean = :tanker_clean,
                    remarks = COALESCE(:remarks, remarks)
                WHERE id = :id
                """,
                {"id": existing["id"], **rec},
            )
            updated += 1
        else:
            tenant_db.execute(
                """
                INSERT INTO daily_deliveries (
                    facility_id, delivery_date, qty_liters,
                    waybill_no, truck_plate, driver_name,
                    frc_mg_l, tanker_clean, status, entered_by, remarks
                ) VALUES (
                    :facility_id, :delivery_date, :qty_liters,
                    :waybill_no, :truck_plate, :driver_name,
                    :frc_mg_l, :tanker_clean, 'Pending', :entered_by, :remarks
                )
                """,
                {"entered_by": str(actor["sub"]), **rec},
            )
            inserted += 1

    tenant_db.commit()
    return {
        "source_sheet": source_sheet,
        "processed_rows": len(records_to_upsert),
        "inserted": inserted,
        "updated": updated,
        "engine": "openpyxl" if HAS_OPENPYXL else "ooxml-stdlib",
    }
