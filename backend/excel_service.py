"""
Phase 4: Client- & Vendor-Agnostic Excel Round-Trip Engine (openpyxl + stdlib OOXML fallback).

Supports full multi-sheet export and validated re-import for ANY client contract
and ANY executing subcontractor/company:
1. Client Budget & Delivery Workbook (Admin & Client portals)
2. Subcontractor Rate Card, 365-Day Log & Compliance Workbook (Admin & Subcontractor portals)

Security controls enforced:
- Spreadsheet formula injection neutralization on all untrusted string cells.
- Upload cap (10 MB), `.xlsx` extension & PKZIP validation, macro (`vbaProject.bin`)
  rejection, ZIP-bomb entry/size limits, and XXE (`<!DOCTYPE`/`<!ENTITY`) blocking.
- Strict RBAC isolation: Client exports never include margins or subcontractor rates;
  Subcontractor exports never include client contract rates, client invoices, or margins;
  Subcontractor imports reject unassigned facilities with HTTP 403.
"""

from __future__ import annotations

import io
import re
import uuid
import zipfile
from datetime import date, datetime, timedelta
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
DMY_DATE_RE = re.compile(r"^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$")
YMD_SLASH_RE = re.compile(r"^(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})$")
HEADER_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
CELL_REF_RE = re.compile(r"^([A-Z]+)(\d+)$")

HEADER_ALIASES: dict[str, tuple[str, ...]] = {
    "delivery_date": ("delivery_date", "date", "dispatch_date", "trip_date", "log_date"),
    "facility_id": ("facility_id", "site_id", "id"),
    "facility_code": ("facility_code", "site_code", "hf_code"),
    "facility_name": (
        "facility_name",
        "health_facility",
        "health_facility_dropdown",
        "health_facility_from_budget",
        "health_facility_from_rate_card",
        "facility",
        "site_name",
        "hf_name",
    ),
    "qty_liters": (
        "qty_liters",
        "qty_delivered_liters",
        "qty_delivered",
        "quantity_liters",
        "liters",
        "delivered_liters",
        "volume_liters",
    ),
    "delivered_m3": ("delivered_m3", "actual_m3", "qty_m3", "volume_m3", "actual_delivered_m3"),
    "planned_m3": ("planned_m3", "target_m3", "daily_target_m3"),
    "trip_count": ("trip_count", "trips", "loads", "no_of_trips"),
    "waybill_no": (
        "waybill_no",
        "waybill_dn_number",
        "waybill_dn_no",
        "job_ref",
        "client_waybill_ref",
        "waybill",
        "wb_no",
        "delivery_note",
        "delivery_note_ref",
    ),
    "truck_plate": ("truck_plate", "truck_plate_number", "plate_no", "vehicle_plate", "tanker_plate", "truck_no"),
    "driver_name": ("driver_name", "driver_name_phone", "driver_name_and_phone", "driver"),
    "frc_chlorine_ppm": (
        "frc_chlorine_ppm",
        "frc_chlorine_mg_l",
        "chlorine_frc",
        "chlorine",
        "frc_mg_l",
        "frc",
        "chlorine_ppm",
        "free_residual_chlorine",
        "frc_ppm",
    ),
    "tanker_clean": ("tanker_clean", "tanker_clean_yes_no", "clean_tanker", "hygiene_ok", "tanker_hygiene"),
    "pod_signed": ("pod_signed", "pod", "signed_pod", "proof_of_delivery"),
    "status": ("status", "receiver_sign_status", "verification_status", "who_status", "client_status"),
    "remarks": ("remarks", "notes", "comments"),
    "client_unit_rate_usd": (
        "client_unit_rate_usd",
        "client_rate",
        "client_rate_usd",
        "client_unit_rate",
        "lta_rate",
        "lta_unit_rate_m3",
        "lta_unit_rate_usd_m3",
        "rate_usd_m3",
        "who_rate",
        "unicef_rate",
        "wfp_rate",
        "iom_rate",
    ),
    "cost_rate_usd": (
        "cost_rate_usd",
        "subcontractor_rate",
        "vendor_rate",
        "agreed_fleet_rate_m3",
        "agreed_fleet_rate_usd_m3",
        "fleet_rate",
        "wac_rate",
        "cost_rate",
    ),
    "rate_type": ("rate_type", "billing_basis", "unit_basis"),
    "rate_code": ("rate_code", "assigned_rate_code", "lta_code"),
    "vendor_code": ("vendor_code", "subcontractor_code"),
    "vendor_name": ("vendor_name", "subcontractor", "subcontractor_name", "company_name"),
    "client_code": ("client_code", "donor_code"),
    "client_name": ("client_name", "donor_name", "client"),
}

_HEADER_LOOKUP: dict[str, str] = {
    alias: canonical
    for canonical, aliases in HEADER_ALIASES.items()
    for alias in aliases
}


def normalize_header_key(raw_header: Any) -> str:
    if raw_header is None:
        return ""
    cleaned = str(raw_header).strip().lower()
    cleaned = cleaned.replace("$/m3", " usd m3 ").replace("($/m3)", " usd m3 ")
    cleaned = cleaned.replace("(mg/l)", " ").replace("(ppm)", " ")
    return HEADER_NON_ALNUM_RE.sub("_", cleaned).strip("_")


def map_workbook_headers(header_row: list[Any]) -> dict[str, int]:
    """Maps canonical field names -> 0-based column index using tolerant case/alias matching."""
    mapping: dict[str, int] = {}
    for idx, raw in enumerate(header_row):
        norm = normalize_header_key(raw)
        if not norm:
            continue
        canonical = _HEADER_LOOKUP.get(norm)
        if canonical and canonical not in mapping:
            mapping[canonical] = idx
            continue
        # Tolerant suffix matching for legacy "<Client> Rate" / "<Vendor> Rate" headers
        if norm.endswith("_rate") or norm.endswith("_rate_usd_m3"):
            if any(tok in norm for tok in ("subcontractor", "vendor", "fleet", "cost", "wac")):
                mapping.setdefault("cost_rate_usd", idx)
            elif any(tok in norm for tok in ("client", "lta", "who", "unicef", "wfp", "iom", "donor")):
                mapping.setdefault("client_unit_rate_usd", idx)
    return mapping


def normalize_excel_date(value: Any) -> Optional[str]:
    """Normalizes Excel serial numbers, date/datetime, ISO, YYYY/MM/DD, and DD/MM/YYYY to YYYY-MM-DD."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()

    # Numeric Excel serial date (days since 1899-12-30)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if 1 <= float(value) <= 100000:
            try:
                return (date(1899, 12, 30) + timedelta(days=int(float(value)))).isoformat()
            except ValueError:
                return None
        return None

    text = str(value).strip()
    if not text:
        return None

    # Numeric string Excel serial date
    if re.fullmatch(r"\d{5}(\.\d+)?", text):
        serial = int(float(text))
        if 1 <= serial <= 100000:
            try:
                return (date(1899, 12, 30) + timedelta(days=serial)).isoformat()
            except ValueError:
                return None

    head = text[:10]
    if ISO_DATE_RE.match(head):
        try:
            date.fromisoformat(head)
            return head
        except ValueError:
            return None

    m_ymd = YMD_SLASH_RE.match(text)
    if m_ymd:
        yr, mo, dy = int(m_ymd.group(1)), int(m_ymd.group(2)), int(m_ymd.group(3))
        try:
            return date(yr, mo, dy).isoformat()
        except ValueError:
            return None

    m_dmy = DMY_DATE_RE.match(text)
    if m_dmy:
        first, second, yr = int(m_dmy.group(1)), int(m_dmy.group(2)), int(m_dmy.group(3))
        dy, mo = (second, first) if second > 12 and first <= 12 else (first, second)
        try:
            return date(yr, mo, dy).isoformat()
        except ValueError:
            return None

    return None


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
                elif spec.title == "Year Calendar" and len(row) >= 5 and str(row[4]).upper() == "YES":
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
# 1. Export: Client Budget & Delivery Workbook (Client-Agnostic)
# ---------------------------------------------------------------------------

def export_client_budget_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    include_margins: bool,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    client_code: Optional[str] = None,
    year: int = 2026,
) -> tuple[str, bytes]:
    """
    Exports a multi-sheet .xlsx workbook scoped by tenant_id and optional client_id / contract_id.
    When include_margins=False (Client Portal), strictly omits subcontractor costs and margins.
    """
    info = svc.get_public_tenant_info(tenant, tenant_db)
    brand_hex = info["colors"]["primary"]

    resolved_client_code = client_code
    resolved_client_name = None
    if client_id:
        c_row = tenant_db.fetch_one(
            "SELECT client_code, client_name FROM clients WHERE client_id = :id",
            {"id": client_id},
        )
        if c_row:
            resolved_client_code = resolved_client_code or c_row["client_code"]
            resolved_client_name = c_row["client_name"]
    elif client_code:
        c_row = tenant_db.fetch_one(
            "SELECT client_id, client_code, client_name FROM clients WHERE upper(client_code) = upper(:code)",
            {"code": client_code},
        )
        if c_row:
            client_id = c_row["client_id"]
            resolved_client_code = c_row["client_code"]
            resolved_client_name = c_row["client_name"]

    facilities = svc.list_facilities(
        tenant_db, include_lta_rates=True, client_id=client_id, contract_id=contract_id
    )
    lta_rates = svc.list_lta_rates(tenant_db, client_id=client_id, contract_id=contract_id)
    deliveries = svc.list_deliveries(tenant_db, client_id=client_id, contract_id=contract_id)
    client_invoices = svc.list_client_invoices(tenant_db, client_id=client_id, contract_id=contract_id)
    margins = (
        svc.get_gross_margin_analytics(tenant_db, client_id=client_id, contract_id=contract_id)
        if include_margins
        else None
    )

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

    lta_ref_summary = sorted({str(r.get("lta_ref") or "").strip() for r in lta_rates if str(r.get("lta_ref") or "").strip()})
    valid_until_summary = sorted({str(r.get("valid_until") or "").strip() for r in lta_rates if str(r.get("valid_until") or "").strip()})

    # Sheet 1: Executive Summary
    summary_rows: list[list[Any]] = [
        ["Metric", "Value", "Notes"],
        ["Organization", info["org_name"], info["subdomain"]],
        [
            "Contract Rate Reference",
            ", ".join(lta_ref_summary) if lta_ref_summary else "User-Defined",
            f"Valid until {valid_until_summary[-1]}" if valid_until_summary else f"{len(lta_rates)} destination(s)",
        ],
        ["Active Health Facilities", len(facilities), f"Isolated DB: {tenant['db_name']}"],
        ["Contracted Budget (USD)", round(contracted_budget, 2), "Annual / contract duration budget"],
        ["Verified Delivered Volume (m3)", verified_m3, f"{verified_liters} liters Client-Verified"],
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
            "Verification Status",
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
    slug_tag = resolved_client_code.lower() if resolved_client_code else "all-clients"
    filename = f"client_budget_workbook_{slug_tag}_{tenant['slug']}_{year}.xlsx"
    return filename, _serialize_sheets(sheets, brand_hex)


def export_who_client_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    include_margins: bool,
    year: int = 2026,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    client_code: Optional[str] = None,
) -> tuple[str, bytes]:
    """Backward-compatible wrapper around export_client_budget_workbook."""
    return export_client_budget_workbook(
        tenant_db,
        tenant,
        include_margins=include_margins,
        client_id=client_id,
        contract_id=contract_id,
        client_code=client_code,
        year=year,
    )


# ---------------------------------------------------------------------------
# 2. Export: Subcontractor Rate Card & Compliance Workbook (Vendor-Agnostic)
# ---------------------------------------------------------------------------

def export_subcontractor_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    subcontractor_id: Optional[str] = None,
    vendor_code: Optional[str] = None,
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    year: int = 2026,
) -> tuple[str, bytes]:
    """
    Exports a multi-sheet .xlsx workbook scoped by tenant_id, subcontractor_id/vendor_code, and client/contract.
    Strictly contains ZERO client contract rates, ZERO Client Invoices, and ZERO Gross Margins.
    """
    info = svc.get_public_tenant_info(tenant, tenant_db)
    brand_hex = info["colors"]["primary"]
    resolved_vendor_code = vendor_code
    if subcontractor_id is None and vendor_code:
        v_row = tenant_db.fetch_one(
            "SELECT subcontractor_id, vendor_code FROM subcontractors WHERE upper(vendor_code) = upper(:code)",
            {"code": vendor_code},
        )
        if v_row:
            subcontractor_id = v_row["subcontractor_id"]
            resolved_vendor_code = v_row["vendor_code"]

    sub_rates = svc.list_subcontractor_rates(
        tenant_db,
        subcontractor_id=subcontractor_id,
        client_id=client_id,
        contract_id=contract_id,
    )
    facilities = svc.list_facilities(
        tenant_db,
        include_lta_rates=False,
        subcontractor_id=subcontractor_id,
        client_id=client_id,
        contract_id=contract_id,
    )
    deliveries = svc.list_deliveries(
        tenant_db,
        subcontractor_id=subcontractor_id,
        vendor_code=resolved_vendor_code,
        client_id=client_id,
        contract_id=contract_id,
    )
    sub_invoices = svc.list_subcontractor_invoices(
        tenant_db,
        subcontractor_id=subcontractor_id,
        client_id=client_id,
        contract_id=contract_id,
    )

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
            "Verification Status",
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
    vendor_tag = resolved_vendor_code.lower() if resolved_vendor_code else "all-vendors"
    filename = f"subcontractor_workbook_{vendor_tag}_{tenant['slug']}_{year}.xlsx"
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
    client_id: Optional[str] = None,
    contract_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    vendor_code: Optional[str] = None,
    quarantine_invalid_rows: bool = False,
) -> dict[str, Any]:
    """
    Imports deliveries from an uploaded .xlsx workbook ('Waybill & FRC Log',
    'Waybill & FRC Compliance', or '365-Day Delivery Matrix') into the active tenant DB.
    Supports tolerant header matching (case-insensitive, legacy client/vendor rate aliases),
    Excel serial/DMY/ISO date normalization, and row-level accepted vs quarantined reports.
    Enforces strict tenant facility scoping and subcontractor assignment checks (HTTP 403).
    """
    sheets = parse_xlsx_sheets(content, filename)

    facilities = tenant_db.fetch_all("SELECT id, name, facility_code, client_id, contract_id FROM health_facilities")
    id_to_name = {int(f["id"]): str(f["name"]).strip().lower() for f in facilities}
    name_to_id = {str(f["name"]).strip().lower(): int(f["id"]) for f in facilities}
    code_to_id = {
        str(f["facility_code"]).strip().lower(): int(f["id"])
        for f in facilities
        if f.get("facility_code")
    }
    fac_meta = {int(f["id"]): f for f in facilities}

    from auth import normalize_role

    actor_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    actor_sub_id = str(actor.get("subcontractor_id") or actor["sub"]) if actor_role == "subcontractor_portal" else None
    assigned_ids: Optional[set[int]] = None
    if actor_role == "subcontractor_portal":
        assigned_rows = tenant_db.fetch_all(
            "SELECT facility_id FROM subcontractor_rates WHERE subcontractor_id = :sub_id",
            {"sub_id": actor_sub_id},
        )
        assigned_ids = {int(r["facility_id"]) for r in assigned_rows}

    records_to_upsert: list[dict[str, Any]] = []
    accepted_rows: list[dict[str, Any]] = []
    quarantined_rows: list[dict[str, Any]] = []
    header_mapping: dict[str, int] = {}
    source_sheet = ""

    def _get_cell(row: list[Any], col_key: str, fallback_idx: Optional[int] = None) -> Any:
        idx = header_mapping.get(col_key, fallback_idx)
        if idx is None or idx >= len(row):
            return None
        return row[idx]

    def _find_sheet_ci(candidates: tuple[str, ...]) -> Optional[str]:
        by_lower = {k.strip().lower(): k for k in sheets.keys()}
        for cand in candidates:
            found = by_lower.get(cand.strip().lower())
            if found:
                return found
        return None

    def _detect_header_row(rows: list[list[Any]], max_scan: int = 8) -> tuple[int, dict[str, int]]:
        best_idx = 0
        best_map = map_workbook_headers(rows[0]) if rows else {}
        best_score = len(best_map)
        for idx in range(1, min(len(rows), max_scan)):
            cand_map = map_workbook_headers(rows[idx])
            if len(cand_map) > best_score:
                best_idx = idx
                best_map = cand_map
                best_score = len(cand_map)
        return best_idx, best_map

    def _extract_budget_breakdown_rows() -> list[dict[str, Any]]:
        b_sheet = _find_sheet_ci(("Budget Breakdown",))
        if not b_sheet:
            return []
        b_rows = sheets.get(b_sheet) or []
        if not b_rows:
            return []
        out: list[dict[str, Any]] = []
        first_norm = [normalize_header_key(c) for c in b_rows[0]]
        if "facility_name" in first_norm and "monthly_liters" in first_norm:
            i_name = first_norm.index("facility_name")
            i_hub = first_norm.index("hub_fo") if "hub_fo" in first_norm else -1
            i_dest = first_norm.index("destination") if "destination" in first_norm else -1
            i_hd = first_norm.index("hub_destination") if "hub_destination" in first_norm else -1
            i_liters = first_norm.index("monthly_liters")
            i_dur = first_norm.index("duration_months") if "duration_months" in first_norm else -1
            i_kma = first_norm.index("km_asphalt") if "km_asphalt" in first_norm else -1
            i_kmna = first_norm.index("km_non_asphalt") if "km_non_asphalt" in first_norm else -1
            i_kmp = first_norm.index("km_pumpy") if "km_pumpy" in first_norm else -1
            for r in b_rows[1:]:
                if i_name >= len(r):
                    continue
                fname = clean_imported_text(r[i_name], 255)
                if not fname or fname.lower().startswith("total"):
                    continue
                try:
                    liters = int(float(r[i_liters])) if i_liters < len(r) and r[i_liters] is not None else 0
                except (TypeError, ValueError):
                    liters = 0
                if liters <= 0:
                    continue
                if i_hd >= 0 and i_hd < len(r) and r[i_hd]:
                    hd = str(r[i_hd]).strip()
                else:
                    hub = str(r[i_hub]).strip() if i_hub >= 0 and i_hub < len(r) and r[i_hub] else "Aden FO"
                    dest = str(r[i_dest]).strip() if i_dest >= 0 and i_dest < len(r) and r[i_dest] else "Aden"
                    hd = f"{hub} | {dest}"
                out.append(
                    {
                        "facility_name": fname,
                        "hub_destination": hd,
                        "monthly_liters": liters,
                        "duration_months": max(1, int(float(r[i_dur]))) if i_dur >= 0 and i_dur < len(r) and r[i_dur] else 1,
                        "km_asphalt": max(0.0, float(r[i_kma])) if i_kma >= 0 and i_kma < len(r) and r[i_kma] is not None else 0.0,
                        "km_non_asphalt": max(0.0, float(r[i_kmna])) if i_kmna >= 0 and i_kmna < len(r) and r[i_kmna] is not None else 0.0,
                        "km_pumpy": max(0.0, float(r[i_kmp])) if i_kmp >= 0 and i_kmp < len(r) and r[i_kmp] is not None else 0.0,
                    }
                )
            return out

        start_idx = 6
        for idx in range(min(len(b_rows), 10)):
            joined = " ".join(str(c or "") for c in b_rows[idx]).lower()
            if "liter / mo" in joined or "km asphalt" in joined:
                start_idx = idx + 1
                break
        for r in b_rows[start_idx:]:
            if len(r) < 4:
                continue
            fname = clean_imported_text(r[1], 255)
            if not fname or fname.lower().startswith("total") or fname.lower().startswith("grand total"):
                continue
            try:
                liters = int(float(r[3])) if r[3] is not None else 0
            except (TypeError, ValueError):
                liters = 0
            if liters <= 0:
                continue
            hd = clean_imported_text(r[2], 200) or "Aden FO | Aden"
            try:
                dur = max(1, int(float(r[5]))) if len(r) > 5 and r[5] is not None else 1
            except (TypeError, ValueError):
                dur = 1

            def _num_at(pos: int) -> float:
                if len(r) <= pos or r[pos] is None or str(r[pos]).strip() == "":
                    return 0.0
                try:
                    return max(0.0, float(r[pos]))
                except (TypeError, ValueError):
                    return 0.0

            out.append(
                {
                    "facility_name": fname,
                    "hub_destination": hd,
                    "monthly_liters": liters,
                    "duration_months": dur,
                    "km_asphalt": _num_at(8),
                    "km_non_asphalt": _num_at(11),
                    "km_pumpy": _num_at(14),
                }
            )
        return out

    def _extract_sub_rate_card_rows() -> list[dict[str, Any]]:
        s_sheet = _find_sheet_ci(("Subcontractor Rate Card",))
        if not s_sheet:
            return []
        s_rows = sheets.get(s_sheet) or []
        if not s_rows:
            return []
        out: list[dict[str, Any]] = []
        start_idx = 6
        for idx in range(min(len(s_rows), 10)):
            joined = " ".join(str(c or "") for c in s_rows[idx]).lower()
            if "liters / mo" in joined or "water cost" in joined:
                start_idx = idx + 1
                break
        for r in s_rows[start_idx:]:
            if len(r) < 4:
                continue
            fname = clean_imported_text(r[1], 255)
            if not fname or fname.lower().startswith("total"):
                continue
            try:
                liters = int(float(r[3])) if r[3] is not None else 0
            except (TypeError, ValueError):
                liters = 0
            if liters <= 0:
                continue
            out.append(
                {
                    "facility_name": fname,
                    "governorate_area": clean_imported_text(r[2], 160) or "",
                    "assigned_monthly_liters": liters,
                }
            )
        return out

    detected_budget_rows = _extract_budget_breakdown_rows()
    detected_sub_rate_rows = _extract_sub_rate_card_rows()
    budget_lines_imported = 0
    if detected_budget_rows:
        from auth import normalize_role as _norm_role
        import workbooks_service as wb_svc

        actor_canon = _norm_role(str(actor.get("canonical_role") or actor.get("role") or ""))
        if actor_canon in ("vendor_admin", "client_portal"):
            wb_svc.ensure_workbooks_schema(tenant_db)
            for bl_row in detected_budget_rows:
                payload_bl: dict[str, Any] = {
                    "client_id": client_id,
                    "contract_id": contract_id,
                    "facility_name": bl_row["facility_name"],
                    "hub_destination": bl_row["hub_destination"],
                    "monthly_liters": bl_row["monthly_liters"],
                    "duration_months": bl_row["duration_months"],
                }
                if actor_canon == "vendor_admin":
                    payload_bl["km_asphalt"] = bl_row["km_asphalt"]
                    payload_bl["km_non_asphalt"] = bl_row["km_non_asphalt"]
                    payload_bl["km_pumpy"] = bl_row["km_pumpy"]
                existing_bl = tenant_db.fetch_one(
                    "SELECT id FROM budget_lines WHERE LOWER(facility_name) = LOWER(:fn) ORDER BY id LIMIT 1",
                    {"fn": bl_row["facility_name"]},
                )
                try:
                    if existing_bl:
                        wb_svc.update_v9_budget_line(tenant_db, actor, int(existing_bl["id"]), payload_bl)
                    else:
                        wb_svc.create_v9_budget_line(tenant_db, actor, payload_bl)
                    budget_lines_imported += 1
                except ServiceError:
                    pass
            # Refresh facility lookup maps so deliveries in the same workbook match newly imported facilities
            facilities = tenant_db.fetch_all("SELECT id, name, facility_code, client_id, contract_id FROM health_facilities")
            id_to_name = {int(f["id"]): str(f["name"]).strip().lower() for f in facilities}
            name_to_id = {str(f["name"]).strip().lower(): int(f["id"]) for f in facilities}
            code_to_id = {
                str(f["facility_code"]).strip().lower(): int(f["id"])
                for f in facilities
                if f.get("facility_code")
            }
            fac_meta = {int(f["id"]): f for f in facilities}

    # Priority 1: Waybill & FRC / Waybill & Trip Log sheet (preserves full Waybill/Truck/Driver/FRC/PoD metadata)
    waybill_sheet_name = _find_sheet_ci(
        ("Waybill & FRC Log", "Waybill & FRC Compliance", "Waybill & Trip Log")
    )
    matrix_sheet_name = _find_sheet_ci(("365-Day Delivery Matrix", "Daily Delivery Log"))
    native_ref_sheet_name = _find_sheet_ci(
        (
            "Budget Breakdown",
            "Subcontractor Rate Card",
            "Daily Delivery Log",
            "Waybill & Trip Log",
            "Executive Dashboard",
            "Periodic Reports",
            "Year Calendar",
            "UNICEF LTA Rates (Ref)",
            "Reference LTA Rates",
        )
    )
    if waybill_sheet_name:
        source_sheet = waybill_sheet_name
        rows = sheets[waybill_sheet_name]
        header_idx, header_mapping = _detect_header_row(rows)

        for row_idx, row in enumerate(rows[header_idx + 1 :], start=header_idx + 2):
            if not row or all(v is None or str(v).strip() == "" for v in row):
                continue
            # Skip blank numbered rows in template Waybill & Trip Log sheets
            if not any(v is not None and str(v).strip() != "" for v in row[1:]):
                continue

            raw_date_val = _get_cell(row, "delivery_date", 0)
            iso_date = normalize_excel_date(raw_date_val)
            if not iso_date:
                quarantined_rows.append(
                    {
                        "row": row_idx,
                        "reason": f"Invalid delivery date '{raw_date_val}'.",
                        "error_code": "INVALID_DATE",
                    }
                )
                continue

            has_headers = bool(header_mapping)
            raw_fid = _get_cell(row, "facility_id", None if has_headers else 1)
            raw_fname = _get_cell(row, "facility_name", None if has_headers else 2)
            raw_fcode = _get_cell(row, "facility_code", None)
            fid = _resolve_facility_id(raw_fid, raw_fname, id_to_name, name_to_id)
            if fid is None and raw_fcode:
                code_norm = str(raw_fcode).strip().lower()
                fid = code_to_id.get(code_norm)
                if fid is None:
                    m_site = re.fullmatch(r"site-(\d+)", code_norm)
                    if m_site and int(m_site.group(1)) in id_to_name:
                        fid = int(m_site.group(1))
            if fid is None:
                quarantined_rows.append(
                    {
                        "row": row_idx,
                        "reason": f"Health facility '{raw_fname or raw_fcode or raw_fid}' does not exist in this tenant database.",
                        "error_code": "FACILITY_NOT_FOUND",
                    }
                )
                continue

            if assigned_ids is not None and fid not in assigned_ids:
                raise ServiceError(
                    403,
                    f"Row {row_idx}: subcontractor is not assigned to facility ID {fid}.",
                )

            raw_qty_liters = _get_cell(row, "qty_liters", 3)
            raw_delivered_m3 = _get_cell(row, "delivered_m3", None)
            qty_liters: Optional[int] = None
            if raw_qty_liters is not None and str(raw_qty_liters).strip() != "":
                try:
                    qty_liters = int(float(raw_qty_liters))
                except (TypeError, ValueError):
                    quarantined_rows.append(
                        {
                            "row": row_idx,
                            "reason": f"Invalid qty_liters '{raw_qty_liters}'.",
                            "error_code": "INVALID_QUANTITY",
                        }
                    )
                    continue
            elif raw_delivered_m3 is not None and str(raw_delivered_m3).strip() != "":
                try:
                    qty_liters = int(round(float(raw_delivered_m3) * 1000))
                except (TypeError, ValueError):
                    quarantined_rows.append(
                        {
                            "row": row_idx,
                            "reason": f"Invalid delivered_m3 '{raw_delivered_m3}'.",
                            "error_code": "INVALID_QUANTITY",
                        }
                    )
                    continue
            else:
                quarantined_rows.append(
                    {
                        "row": row_idx,
                        "reason": "Missing qty_liters / delivered_m3 value.",
                        "error_code": "MISSING_QUANTITY",
                    }
                )
                continue

            if qty_liters < 0:
                quarantined_rows.append(
                    {
                        "row": row_idx,
                        "reason": f"qty_liters must be >= 0 (got {qty_liters}).",
                        "error_code": "NEGATIVE_QUANTITY",
                    }
                )
                continue

            raw_frc = _get_cell(row, "frc_chlorine_ppm", 7)
            frc_val: Optional[float] = None
            if raw_frc is not None and str(raw_frc).strip() != "":
                try:
                    frc_val = float(raw_frc)
                except (TypeError, ValueError):
                    quarantined_rows.append(
                        {
                            "row": row_idx,
                            "reason": f"Invalid FRC chlorine value '{raw_frc}'.",
                            "error_code": "INVALID_FRC",
                        }
                    )
                    continue
                if frc_val < 0 or frc_val > 5.0:
                    quarantined_rows.append(
                        {
                            "row": row_idx,
                            "reason": f"FRC chlorine reading must be between 0.0 and 5.0 ppm (got {frc_val}).",
                            "error_code": "FRC_OUT_OF_RANGE",
                        }
                    )
                    continue

            clean_flag_raw = str(_get_cell(row, "tanker_clean", 8) if _get_cell(row, "tanker_clean", 8) is not None else "Yes").strip().lower()
            tanker_clean = clean_flag_raw not in ("no", "false", "0", "flagged")

            raw_pod = _get_cell(row, "pod_signed", None)
            pod_signed = (
                str(raw_pod).strip().lower() in ("yes", "true", "1", "signed")
                if raw_pod is not None and str(raw_pod).strip() != ""
                else False
            )

            raw_trips = _get_cell(row, "trip_count", None)
            trip_count = 1
            if raw_trips is not None and str(raw_trips).strip() != "":
                try:
                    trip_count = max(0, int(float(raw_trips)))
                except (TypeError, ValueError):
                    trip_count = 1

            raw_planned = _get_cell(row, "planned_m3", None)
            planned_m3 = 0.0
            if raw_planned is not None and str(raw_planned).strip() != "":
                try:
                    planned_m3 = max(0.0, float(raw_planned))
                except (TypeError, ValueError):
                    planned_m3 = 0.0

            rec = {
                "client_id": client_id or fac_meta[fid].get("client_id"),
                "contract_id": contract_id or fac_meta[fid].get("contract_id"),
                "facility_id": fid,
                "subcontractor_id": actor_sub_id if actor_role == "subcontractor_portal" else subcontractor_id,
                "vendor_code": vendor_code or clean_imported_text(_get_cell(row, "vendor_code", None), 32),
                "vendor_name": clean_imported_text(_get_cell(row, "vendor_name", None), 255),
                "delivery_date": iso_date,
                "planned_m3": planned_m3,
                "delivered_m3": round(qty_liters / 1000.0, 3),
                "qty_liters": qty_liters,
                "trip_count": trip_count,
                "waybill_no": clean_imported_text(_get_cell(row, "waybill_no", 4), 100),
                "truck_plate": clean_imported_text(_get_cell(row, "truck_plate", 5), 50),
                "driver_name": clean_imported_text(_get_cell(row, "driver_name", 6), 150),
                "frc_chlorine_ppm": frc_val,
                "frc_mg_l": frc_val,
                "tanker_clean": tanker_clean,
                "pod_signed": pod_signed,
                "remarks": clean_imported_text(_get_cell(row, "remarks", 10), 500),
            }
            records_to_upsert.append(rec)
            accepted_rows.append(
                {
                    "row": row_idx,
                    "facility_id": fid,
                    "delivery_date": iso_date,
                    "qty_liters": qty_liters,
                    "waybill_no": rec["waybill_no"],
                }
            )

        # Preserve hard HTTP 400 rejection when zero rows succeed and quarantine mode wasn't explicitly requested
        # (protects cross-tenant workbook uploads from silently returning 200 OK with 0 inserts).
        if not quarantine_invalid_rows and not accepted_rows and quarantined_rows:
            first = quarantined_rows[0]
            raise ServiceError(400, f"Row {first['row']}: {first['reason']}")

    elif matrix_sheet_name:
        source_sheet = matrix_sheet_name
        rows = sheets[matrix_sheet_name]
        is_legacy_matrix = matrix_sheet_name.strip().lower() == "365-day delivery matrix"
        if is_legacy_matrix and len(rows) < 5:
            raise ServiceError(400, "365-Day Delivery Matrix sheet has no facility data rows.")

        def _as_header_date(val: Any) -> Optional[str]:
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                # Reject facility IDs (1..999) and liter quantities (1000..35000) from being misread as Excel serial dates
                if not (36526 <= float(val) <= 73050):
                    return None
            elif isinstance(val, str) and re.fullmatch(r"\d+(\.\d+)?", val.strip()):
                num = float(val.strip())
                if not (36526 <= num <= 73050):
                    return None
            return normalize_excel_date(val)

        date_cols: list[tuple[int, str]] = []
        date_header_row_idx = 0
        scan_max = min(len(rows), 8)
        for r_i in range(scan_max):
            cand_cols: list[tuple[int, str]] = []
            for col_idx, cell in enumerate(rows[r_i]):
                ds = _as_header_date(cell)
                if ds:
                    cand_cols.append((col_idx, ds))
            if len(cand_cols) > len(date_cols):
                date_cols = cand_cols
                date_header_row_idx = r_i

        data_start_idx = 4 if is_legacy_matrix else date_header_row_idx + 1
        if not date_cols:
            # Support native v9_2 / v1 Excel templates where Day 1..365 columns (I..NI = col 8+) use formula dates
            template_year = 2026
            for r_i in range(scan_max):
                row_vals = rows[r_i]
                for c_i in range(min(len(row_vals), 4)):
                    if str(row_vals[c_i] or "").strip().upper().startswith("YEAR") and c_i + 1 < len(row_vals):
                        try:
                            yr = int(float(row_vals[c_i + 1]))
                            if 2020 <= yr <= 2100:
                                template_year = yr
                        except (TypeError, ValueError):
                            pass
            date_cols = [(8 + i, d["iso_date"]) for i, d in enumerate(build_365_day_headers(template_year))]
            data_start_idx = min(len(rows), 7)

        for row_idx, row in enumerate(rows[data_start_idx:], start=data_start_idx + 1):
            if not row or all(v is None or str(v).strip() == "" for v in row):
                continue
            col0 = str(row[0] if len(row) > 0 and row[0] is not None else "").strip()
            col1 = str(row[1] if len(row) > 1 and row[1] is not None else "").strip()
            if not col1 and not col0.isdigit():
                continue
            if col0.lower().startswith("total") or col1.lower().startswith("total"):
                continue

            row_has_positive = False
            for col_idx, _ in date_cols:
                if col_idx < len(row) and row[col_idx] is not None and str(row[col_idx]).strip() != "":
                    try:
                        if float(row[col_idx]) > 0:
                            row_has_positive = True
                            break
                    except (TypeError, ValueError):
                        row_has_positive = True
                        break

            fid = _resolve_facility_id(
                row[0] if len(row) > 0 else None,
                row[1] if len(row) > 1 else None,
                id_to_name,
                name_to_id,
            )
            if fid is None:
                if row_has_positive or is_legacy_matrix:
                    quarantined_rows.append(
                        {
                            "row": row_idx,
                            "reason": f"Facility '{row[1] if len(row) > 1 else row[0]}' not found in tenant DB.",
                            "error_code": "FACILITY_NOT_FOUND",
                        }
                    )
                continue
            if assigned_ids is not None and fid not in assigned_ids:
                raise ServiceError(403, f"Row {row_idx}: subcontractor is not assigned to facility ID {fid}.")
            for col_idx, iso_date in date_cols:
                if col_idx >= len(row) or row[col_idx] is None or str(row[col_idx]).strip() == "":
                    continue
                try:
                    qty = int(float(row[col_idx]))
                except (TypeError, ValueError):
                    quarantined_rows.append(
                        {
                            "row": row_idx,
                            "reason": f"Invalid matrix volume '{row[col_idx]}' on {iso_date}.",
                            "error_code": "INVALID_QUANTITY",
                        }
                    )
                    continue
                if qty <= 0:
                    continue
                rec = {
                    "client_id": client_id or fac_meta[fid].get("client_id"),
                    "contract_id": contract_id or fac_meta[fid].get("contract_id"),
                    "facility_id": fid,
                    "subcontractor_id": actor_sub_id if actor_role == "subcontractor_portal" else subcontractor_id,
                    "vendor_code": vendor_code,
                    "vendor_name": None,
                    "delivery_date": iso_date,
                    "planned_m3": 0.0,
                    "delivered_m3": round(qty / 1000.0, 3),
                    "qty_liters": qty,
                    "trip_count": 1,
                    "waybill_no": f"XLSX-{iso_date.replace('-', '')}-{fid}",
                    "truck_plate": None,
                    "driver_name": None,
                    "frc_chlorine_ppm": None,
                    "frc_mg_l": None,
                    "tanker_clean": True,
                    "pod_signed": False,
                    "remarks": f"Imported from {matrix_sheet_name}",
                }
                records_to_upsert.append(rec)
                accepted_rows.append(
                    {
                        "row": row_idx,
                        "facility_id": fid,
                        "delivery_date": iso_date,
                        "qty_liters": qty,
                        "waybill_no": rec["waybill_no"],
                    }
                )
    elif native_ref_sheet_name:
        source_sheet = native_ref_sheet_name
        _, header_mapping = _detect_header_row(sheets[native_ref_sheet_name])
    else:
        raise ServiceError(
            400,
            "UNSUPPORTED_WORKBOOK_SHEETS: Workbook must contain a recognized Client v9 sheet "
            "('Budget Breakdown', 'Daily Delivery Log', 'Executive Dashboard', 'Periodic Reports', "
            "'Year Calendar', 'UNICEF LTA Rates (Ref)'), a Subcontractor v1 sheet "
            "('Subcontractor Rate Card', 'Daily Delivery Log', 'Waybill & Trip Log'), or a legacy sheet "
            "('Waybill & FRC Log', 'Waybill & FRC Compliance', '365-Day Delivery Matrix').",
        )

    import data_control_service as dc_svc

    inserted = 0
    updated = 0
    for rec in records_to_upsert:
        dc_svc.assert_period_open(tenant_db, str(rec["delivery_date"])[:7])
        existing = tenant_db.fetch_one(
            """
            SELECT id, status, pod_signed FROM daily_deliveries
            WHERE facility_id = :facility_id AND delivery_date = :delivery_date
              AND deleted_at IS NULL
            LIMIT 1
            """,
            {"facility_id": rec["facility_id"], "delivery_date": rec["delivery_date"]},
        )
        if existing:
            if str(existing.get("status") or "") == "Verified":
                quarantined_rows.append(
                    {
                        "row": rec.get("delivery_date"),
                        "facility_id": rec["facility_id"],
                        "reason": f"Protected Verified delivery #{existing['id']} on {rec['delivery_date']} cannot be overwritten by Excel import; use formal Amend workflow.",
                        "error_code": "VERIFIED_DELIVERY_LOCKED",
                    }
                )
                continue
            tenant_db.execute(
                """
                UPDATE daily_deliveries
                SET client_id = COALESCE(:client_id, client_id),
                    contract_id = COALESCE(:contract_id, contract_id),
                    subcontractor_id = COALESCE(:subcontractor_id, subcontractor_id),
                    vendor_code = COALESCE(:vendor_code, vendor_code),
                    vendor_name = COALESCE(:vendor_name, vendor_name),
                    planned_m3 = COALESCE(:planned_m3, planned_m3),
                    delivered_m3 = :delivered_m3,
                    qty_liters = :qty_liters,
                    trip_count = :trip_count,
                    waybill_no = COALESCE(:waybill_no, waybill_no),
                    truck_plate = COALESCE(:truck_plate, truck_plate),
                    driver_name = COALESCE(:driver_name, driver_name),
                    frc_chlorine_ppm = COALESCE(:frc_chlorine_ppm, frc_chlorine_ppm),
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
                    client_id, contract_id, facility_id,
                    subcontractor_id, vendor_code, vendor_name,
                    delivery_date, planned_m3, delivered_m3, qty_liters, trip_count,
                    waybill_no, truck_plate, driver_name,
                    frc_chlorine_ppm, frc_mg_l, tanker_clean, pod_signed,
                    status, entered_by, remarks
                ) VALUES (
                    :client_id, :contract_id, :facility_id,
                    :subcontractor_id, :vendor_code, :vendor_name,
                    :delivery_date, :planned_m3, :delivered_m3, :qty_liters, :trip_count,
                    :waybill_no, :truck_plate, :driver_name,
                    :frc_chlorine_ppm, :frc_mg_l, :tanker_clean, :pod_signed,
                    'Pending', :entered_by, :remarks
                )
                """,
                {"entered_by": str(actor.get("sub") or actor.get("id") or actor.get("email") or "system"), **rec},
            )
            inserted += 1

    tenant_db.commit()
    warning_msg: Optional[str] = None
    if len(accepted_rows) == 0 and len(quarantined_rows) == 0:
        if budget_lines_imported > 0:
            warning_msg = (
                f"Imported {budget_lines_imported} Budget Breakdown line(s) across {len(sheets)} sheet(s); "
                f"no daily delivery entries were logged yet in '{source_sheet}'"
            )
        elif detected_sub_rate_rows:
            warning_msg = (
                f"Detected {len(detected_sub_rate_rows)} Subcontractor Rate Card facility row(s) across {len(sheets)} sheet(s); "
                f"no trip or delivery quantities were logged yet in '{source_sheet}'"
            )
        else:
            warning_msg = (
                f"Workbook validated ({len(sheets)} sheet(s)), but '{source_sheet}' contains 0 logged delivery rows"
            )
    return {
        "source_sheet": source_sheet,
        "sheet_names": list(sheets.keys()),
        "sheet_count": len(sheets),
        "budget_lines_detected": len(detected_budget_rows),
        "budget_lines_imported": budget_lines_imported,
        "sub_rate_lines_detected": len(detected_sub_rate_rows),
        "warning": warning_msg,
        "processed_rows": len(records_to_upsert),
        "accepted_rows": accepted_rows,
        "quarantined_rows": quarantined_rows,
        "accepted_count": len(accepted_rows),
        "quarantined_count": len(quarantined_rows),
        "header_mapping": header_mapping,
        "inserted": inserted,
        "updated": updated,
        "engine": "openpyxl" if HAS_OPENPYXL else "ooxml-stdlib",
    }


# ---------------------------------------------------------------------------
# Phase 4: Firewall-Safe 5-Portal Dataset Excel Sync & Audit Logging
# ---------------------------------------------------------------------------

def _record_excel_audit(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    action: str,
    dataset: str,
    outcome: str = "allowed",
    reason: Optional[str] = None,
) -> None:
    try:
        from auth import normalize_role

        role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or "unknown"))
        raw_uid = str(actor.get("sub")) if actor.get("sub") else None
        resolved_uid: Optional[str] = None
        if raw_uid:
            found_user = tenant_db.fetch_one("SELECT id FROM users WHERE id = :id", {"id": raw_uid})
            resolved_uid = raw_uid if found_user else None
        tenant_db.execute(
            """
            INSERT INTO access_audit_logs (
                id, tenant_id, actor_user_id, actor_role, action,
                resource_type, resource_id, outcome, reason, metadata_json
            )
            VALUES (
                :id, :tenant_id, :actor_user_id, :actor_role, :action,
                :resource_type, :resource_id, :outcome, :reason, :metadata_json
            )
            """,
            {
                "id": str(uuid.uuid4()),
                "tenant_id": str(tenant_id),
                "actor_user_id": resolved_uid,
                "actor_role": role or "unknown",
                "action": action,
                "resource_type": "excel_dataset",
                "resource_id": dataset,
                "outcome": "denied" if outcome == "denied" else "allowed",
                "reason": reason,
                "metadata_json": "{}",
            },
        )
        tenant_db.commit()
    except Exception:
        # Never crash Excel operations if a legacy unit-test DB omits access_audit_logs
        pass


_ALLOWED_EXCEL_DATASETS: dict[str, set[str]] = {
    "vendor_admin": {"monthly_plans", "water_quality_tests", "settlement_ledger"},
    "client_portal": {"monthly_plans", "water_quality_tests", "settlement_ledger"},
    "subcontractor_portal": {"settlement_ledger"},
    "water_source_portal": {"water_quality_tests"},
    "beneficiary_portal": {"monthly_plans"},
}


def export_five_portal_dataset_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    dataset: str,
) -> tuple[str, bytes]:
    from auth import normalize_role

    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    brand_hex = str(tenant.get("primary_color") or "1B54B2").lstrip("#")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))

    if dataset not in _ALLOWED_EXCEL_DATASETS.get(role, set()):
        _record_excel_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="excel.export",
            dataset=dataset,
            outcome="denied",
            reason=f"Role '{role}' cannot export '{dataset}'.",
        )
        raise ServiceError(403, f"Role '{role}' cannot export dataset '{dataset}'.")

    headers: list[str] = []
    rows: list[list[Any]] = []
    title = dataset

    if dataset == "monthly_plans":
        title = "Monthly Plans"
        if role == "vendor_admin":
            raw = tenant_db.fetch_all("SELECT * FROM monthly_plans ORDER BY month_yyyy_mm DESC")
            headers = [
                "plan_id", "month_yyyy_mm", "client_id", "contract_id",
                "beneficiary_id", "target_liters", "approved_source_id",
                "assigned_subcontractor_id", "status",
            ]
            rows = [[r.get("id", "") if h == "plan_id" else r.get(h, "") for h in headers] for r in raw]
        elif role == "client_portal":
            cid = str(actor.get("client_id") or "")
            raw = tenant_db.fetch_all(
                "SELECT * FROM monthly_plans WHERE client_id = :cid ORDER BY month_yyyy_mm DESC",
                {"cid": cid},
            )
            headers = [
                "plan_id", "month_yyyy_mm", "contract_id",
                "beneficiary_id", "target_liters", "status",
            ]
            rows = [[r.get("id", "") if h == "plan_id" else r.get(h, "") for h in headers] for r in raw]
        else:
            bid = actor.get("beneficiary_id")
            raw = tenant_db.fetch_all(
                "SELECT * FROM monthly_plans WHERE beneficiary_id = :bid ORDER BY month_yyyy_mm DESC",
                {"bid": int(bid) if bid is not None else -1},
            )
            headers = ["month_yyyy_mm", "beneficiary_id", "target_liters", "status"]
            rows = [[r.get(h, "") for h in headers] for r in raw]

    elif dataset == "water_quality_tests":
        title = "Water Quality Tests"
        if role == "vendor_admin":
            raw = tenant_db.fetch_all("SELECT * FROM water_quality_tests ORDER BY created_at DESC")
            headers = [
                "id", "source_id", "client_id", "contract_id", "test_type",
                "ph", "turbidity_ntu", "frc_mg_l", "tds", "fecal_coliform_cfu",
                "lab_name", "certificate_ref", "client_approval_status", "expires_at",
            ]
            rows = [[r.get(h, "") for h in headers] for r in raw]
        elif role == "client_portal":
            cid = str(actor.get("client_id") or "")
            raw = tenant_db.fetch_all(
                "SELECT * FROM water_quality_tests WHERE client_id = :cid ORDER BY created_at DESC",
                {"cid": cid},
            )
            headers = [
                "id", "source_id", "contract_id", "test_type",
                "ph", "turbidity_ntu", "frc_mg_l", "tds", "fecal_coliform_cfu",
                "lab_name", "certificate_ref", "client_approval_status", "expires_at",
            ]
            rows = [[r.get(h, "") for h in headers] for r in raw]
        else:
            sid = str(actor.get("source_id") or "")
            raw = tenant_db.fetch_all(
                "SELECT * FROM water_quality_tests WHERE source_id = :sid ORDER BY created_at DESC",
                {"sid": sid},
            )
            headers = [
                "id", "source_id", "test_type", "ph", "turbidity_ntu",
                "frc_mg_l", "tds", "fecal_coliform_cfu", "lab_name",
                "certificate_ref", "client_approval_status", "expires_at",
            ]
            rows = [[r.get(h, "") for h in headers] for r in raw]

    else:  # settlement_ledger
        title = "Settlement Ledger"
        if role == "vendor_admin":
            raw = tenant_db.fetch_all("SELECT * FROM settlement_ledger ORDER BY created_at DESC")
            headers = [
                "reference_no", "client_id", "subcontractor_id",
                "client_amount_usd", "subcontractor_amount_usd", "gross_margin_usd",
                "client_invoice_green_light", "subcontractor_payout_status",
            ]
            rows = [[r.get(h, "") for h in headers] for r in raw]
        elif role == "client_portal":
            cid = str(actor.get("client_id") or "")
            raw = tenant_db.fetch_all(
                "SELECT * FROM settlement_ledger WHERE client_id = :cid ORDER BY created_at DESC",
                {"cid": cid},
            )
            headers = [
                "reference_no", "client_invoice_id",
                "client_amount_usd", "client_invoice_green_light",
            ]
            rows = [[r.get(h, "") for h in headers] for r in raw]
        else:
            sub_id = str(actor.get("subcontractor_id") or actor.get("sub") or "")
            raw = tenant_db.fetch_all(
                "SELECT * FROM settlement_ledger WHERE subcontractor_id = :sid ORDER BY created_at DESC",
                {"sid": sub_id},
            )
            headers = [
                "reference_no", "subcontractor_invoice_id",
                "subcontractor_amount_usd", "subcontractor_payout_status",
            ]
            rows = [[r.get(h, "") for h in headers] for r in raw]

    spec = _SheetSpec(title=title, rows=[headers, *rows])
    payload = _serialize_sheets([spec], brand_hex=brand_hex)
    _record_excel_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="excel.export",
        dataset=dataset,
        outcome="allowed",
        reason=f"Exported {len(rows)} role-redacted rows.",
    )
    return f"{slug}_{dataset}_{role}.xlsx", payload


def import_five_portal_dataset_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    dataset: str,
    content: bytes,
    filename: str = "upload.xlsx",
) -> dict[str, Any]:
    from auth import normalize_role

    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))

    if dataset == "monthly_plans" and role not in ("vendor_admin", "client_portal"):
        _record_excel_audit(
            tenant_db, tenant_id=tenant_id, actor=actor,
            action="excel.import", dataset=dataset, outcome="denied",
            reason=f"Role '{role}' cannot import monthly_plans.",
        )
        raise ServiceError(403, f"Role '{role}' cannot import monthly_plans.")

    if dataset == "water_quality_tests" and role not in ("vendor_admin", "water_source_portal"):
        _record_excel_audit(
            tenant_db, tenant_id=tenant_id, actor=actor,
            action="excel.import", dataset=dataset, outcome="denied",
            reason=f"Role '{role}' cannot import water_quality_tests.",
        )
        raise ServiceError(403, f"Role '{role}' cannot import water_quality_tests.")

    if dataset not in ("monthly_plans", "water_quality_tests"):
        raise ServiceError(400, f"Dataset '{dataset}' does not support workbook import.")

    sheets = parse_xlsx_sheets(content, filename=filename)
    first_sheet_name = next(iter(sheets.keys()), "")
    raw_rows = sheets.get(first_sheet_name, [])
    if not raw_rows:
        return {"dataset": dataset, "accepted_count": 0, "quarantined_count": 0, "quarantined_rows": []}

    header_idx = {normalize_header_key(h): idx for idx, h in enumerate(raw_rows[0]) if normalize_header_key(h)}

    def _cell(row: list[Any], *keys: str) -> str:
        for k in keys:
            i = header_idx.get(normalize_header_key(k))
            if i is not None and i < len(row) and row[i] is not None:
                return str(row[i]).strip()
        return ""

    accepted = 0
    quarantined: list[dict[str, Any]] = []

    for r_idx, row in enumerate(raw_rows[1:], start=2):
        if all(str(v or "").strip() == "" for v in row):
            continue

        if dataset == "monthly_plans":
            month = _cell(row, "month_yyyy_mm", "month")
            ben_raw = _cell(row, "beneficiary_id", "facility_id")
            target_raw = _cell(row, "target_liters")
            if not re.match(r"^\d{4}-\d{2}$", month):
                quarantined.append({"row": r_idx, "error_code": "INVALID_MONTH", "reason": f"Invalid month '{month}'."})
                continue
            try:
                ben_id = int(float(ben_raw))
                target_l = int(round(float(target_raw)))
            except (TypeError, ValueError):
                quarantined.append({"row": r_idx, "error_code": "INVALID_NUMBER", "reason": "beneficiary_id and target_liters must be numeric."})
                continue
            if target_l <= 0:
                quarantined.append({"row": r_idx, "error_code": "NEGATIVE_TARGET", "reason": "target_liters must be > 0."})
                continue

            fac = tenant_db.fetch_one("SELECT id, client_id, contract_id FROM health_facilities WHERE id = :id", {"id": ben_id})
            if not fac:
                quarantined.append({"row": r_idx, "error_code": "UNKNOWN_FACILITY", "reason": f"Facility #{ben_id} not found."})
                continue
            if role == "client_portal" and str(fac.get("client_id")) != str(actor.get("client_id") or ""):
                quarantined.append({"row": r_idx, "error_code": "UNAUTHORIZED_SCOPE", "reason": f"Facility #{ben_id} belongs to another client."})
                continue

            cid = str(actor.get("client_id")) if role == "client_portal" else (_cell(row, "client_id") or str(fac.get("client_id") or ""))
            ctr_id = _cell(row, "contract_id") or str(fac.get("contract_id") or "")
            plan_id = _cell(row, "plan_id") or str(uuid.uuid4())
            status = _cell(row, "status") or "approved"
            if status not in ("draft", "approved", "in_progress", "completed", "cancelled"):
                status = "approved"

            tenant_db.execute(
                """
                INSERT INTO monthly_plans (
                    id, client_id, contract_id, beneficiary_id, month_yyyy_mm,
                    target_liters, approved_source_id, assigned_subcontractor_id, status
                ) VALUES (
                    :id, :client_id, :contract_id, :beneficiary_id, :month_yyyy_mm,
                    :target_liters, :approved_source_id, :assigned_subcontractor_id, :status
                )
                """,
                {
                    "id": plan_id,
                    "client_id": cid,
                    "contract_id": ctr_id,
                    "beneficiary_id": ben_id,
                    "month_yyyy_mm": month,
                    "target_liters": target_l,
                    "approved_source_id": _cell(row, "approved_source_id") or None,
                    "assigned_subcontractor_id": (_cell(row, "assigned_subcontractor_id") or None) if role == "vendor_admin" else None,
                    "status": status,
                },
            )
            accepted += 1
        else:
            src_id = _cell(row, "source_id")
            if role == "water_source_portal":
                bound_src = str(actor.get("source_id") or "")
                if src_id and src_id != bound_src:
                    quarantined.append({"row": r_idx, "error_code": "UNAUTHORIZED_SCOPE", "reason": f"Source '{src_id}' outside session scope."})
                    continue
                src_id = bound_src
            lab_name = clean_imported_text(_cell(row, "lab_name"), 120) or ""
            cert_ref = clean_imported_text(_cell(row, "certificate_ref"), 120) or ""
            if not src_id or not lab_name or not cert_ref:
                quarantined.append({"row": r_idx, "error_code": "MISSING_REQUIRED", "reason": "source_id, lab_name, and certificate_ref required."})
                continue
            try:
                ph = float(_cell(row, "ph"))
                turb = float(_cell(row, "turbidity_ntu"))
                frc = float(_cell(row, "frc_mg_l"))
                coli = float(_cell(row, "fecal_coliform_cfu") or "0")
            except (TypeError, ValueError):
                quarantined.append({"row": r_idx, "error_code": "INVALID_LAB_VALUE", "reason": "pH, turbidity, FRC, and coliform must be numeric."})
                continue
            if not (6.5 <= ph <= 8.5) or turb >= 5.0 or not (0.2 <= frc <= 0.5) or coli > 0:
                quarantined.append({"row": r_idx, "error_code": "LAB_OUT_OF_SPEC", "reason": f"Out-of-spec lab readings (pH={ph}, turb={turb}, FRC={frc}, coli={coli})."})
                continue
            test_type = _cell(row, "test_type") or "periodic"
            if test_type not in ("baseline", "periodic", "incident_retest"):
                test_type = "periodic"
            resolved_client_id = _cell(row, "client_id") or None
            if not resolved_client_id:
                existing_link = tenant_db.fetch_one(
                    "SELECT client_id FROM water_quality_tests WHERE source_id = :sid LIMIT 1",
                    {"sid": src_id},
                )
                if existing_link and existing_link.get("client_id"):
                    resolved_client_id = str(existing_link["client_id"])
                else:
                    first_client = tenant_db.fetch_one("SELECT client_id FROM clients LIMIT 1")
                    resolved_client_id = str(first_client["client_id"]) if first_client else None
            if not resolved_client_id:
                quarantined.append({"row": r_idx, "error_code": "MISSING_CLIENT", "reason": "No client available to bind lab certificate."})
                continue
            tenant_db.execute(
                """
                INSERT INTO water_quality_tests (
                    id, source_id, client_id, contract_id, test_type,
                    ph, turbidity_ntu, frc_mg_l, tds, fecal_coliform_cfu,
                    lab_name, certificate_ref, client_approval_status, expires_at
                ) VALUES (
                    :id, :source_id, :client_id, :contract_id, :test_type,
                    :ph, :turbidity_ntu, :frc_mg_l, :tds, :fecal_coliform_cfu,
                    :lab_name, :certificate_ref, 'pending', :expires_at
                )
                """,
                {
                    "id": _cell(row, "id") or str(uuid.uuid4()),
                    "source_id": src_id,
                    "client_id": resolved_client_id,
                    "contract_id": _cell(row, "contract_id") or None,
                    "test_type": test_type,
                    "ph": ph,
                    "turbidity_ntu": turb,
                    "frc_mg_l": frc,
                    "tds": float(_cell(row, "tds") or "400"),
                    "fecal_coliform_cfu": coli,
                    "lab_name": lab_name,
                    "certificate_ref": cert_ref,
                    "expires_at": _cell(row, "expires_at") or None,
                },
            )
            accepted += 1

    tenant_db.commit()
    _record_excel_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="excel.import",
        dataset=dataset,
        outcome="allowed",
        reason=f"Accepted={accepted}, quarantined={len(quarantined)}",
    )
    return {
        "dataset": dataset,
        "source_sheet": first_sheet_name,
        "accepted_count": accepted,
        "quarantined_count": len(quarantined),
        "quarantined_rows": quarantined,
    }


# ---------------------------------------------------------------------------
# Phase 5 (Restoration): Side-by-Side Workbook Adapters
#   - client_budget_v9_2
#   - subcontractor_template_v1_2
#   - beneficiary_portal (Beneficiary Receipt Log)
# ---------------------------------------------------------------------------

ALLOWED_WORKBOOK_ADAPTERS: dict[str, set[str]] = {
    "vendor_admin": {
        "client_budget_v9_2",
        "client_budget_v9_3",
        "tenant_client_expanded",
        "subcontractor_template_v1_2",
        "subcontractor_v1_2_exact",
        "tenant_subcontractor_expanded",
        "beneficiary_portal",
    },
    "client_portal": {"client_budget_v9_2", "client_budget_v9_3", "tenant_client_expanded"},
    "subcontractor_portal": {"subcontractor_template_v1_2", "subcontractor_v1_2_exact", "tenant_subcontractor_expanded"},
    "beneficiary_portal": {"beneficiary_portal"},
    "water_source_portal": set(),
}


def _record_adapter_audit(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    action: str,
    profile: str,
    outcome: str = "allowed",
    reason: Optional[str] = None,
    metadata: Optional[dict[str, Any]] = None,
) -> None:
    try:
        import json as _json
        from auth import normalize_role

        role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or "unknown"))
        raw_uid = str(actor.get("sub")) if actor.get("sub") else None
        resolved_uid: Optional[str] = None
        if raw_uid:
            found = tenant_db.fetch_one("SELECT id FROM users WHERE id = :id", {"id": raw_uid})
            resolved_uid = raw_uid if found else None
        payload_meta = {"profile": profile, **(metadata or {})}
        tenant_db.execute(
            """
            INSERT INTO access_audit_logs (
                id, tenant_id, actor_user_id, actor_role, action,
                resource_type, resource_id, outcome, reason, metadata_json
            )
            VALUES (
                :id, :tenant_id, :actor_user_id, :actor_role, :action,
                :resource_type, :resource_id, :outcome, :reason, :metadata_json
            )
            """,
            {
                "id": str(uuid.uuid4()),
                "tenant_id": str(tenant_id),
                "actor_user_id": resolved_uid,
                "actor_role": role or "unknown",
                "action": action,
                "resource_type": "workbook_adapter",
                "resource_id": profile,
                "outcome": "denied" if outcome == "denied" else "allowed",
                "reason": reason,
                "metadata_json": _json.dumps(payload_meta),
            },
        )
        tenant_db.commit()
    except Exception:
        pass


def _parse_yes_no_flag(val: Any, default: bool = True) -> bool:
    text = str(val or "").strip().lower()
    if not text:
        return default
    if text in ("yes", "y", "true", "1", "pass", "ok", "intact"):
        return True
    if text in ("no", "n", "false", "0", "fail", "broken", "bad"):
        return False
    return default


def _build_year_calendar_spec(year: int) -> _SheetSpec:
    start = date(year, 1, 1)
    end = date(year, 12, 31)
    cur = start
    rows: list[list[Any]] = [["date", "month", "week_code", "day_name", "is_weekend"]]
    while cur <= end:
        iso_week = cur.isocalendar()[1]
        is_wknd = cur.weekday() in (4, 5)  # Fri-Sat weekend
        rows.append([cur.isoformat(), cur.strftime("%b"), f"W{iso_week:02d}", cur.strftime("%a"), "YES" if is_wknd else "NO"])
        cur += timedelta(days=1)
    return _SheetSpec(title="Year Calendar", rows=rows)


def export_adapter_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    profile: str,
    year: int = 2026,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    beneficiary_id: Optional[int] = None,
) -> tuple[str, bytes]:
    from auth import normalize_role

    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    brand_hex = str(tenant.get("primary_color") or "1B54B2").lstrip("#")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))

    if profile not in ALLOWED_WORKBOOK_ADAPTERS.get(role, set()):
        _record_adapter_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="excel.adapter_export",
            profile=profile,
            outcome="denied",
            reason=f"Role '{role}' cannot export adapter profile '{profile}'.",
        )
        raise ServiceError(403, f"Role '{role}' cannot export workbook profile '{profile}'.")

    if profile in ("client_budget_v9_3", "tenant_client_expanded"):
        return export_who_v9_exact_workbook(
            tenant_db,
            tenant,
            actor=actor,
            year=year,
            client_id=client_id,
            include_extended_sheets=(profile == "tenant_client_expanded"),
        )

    if profile in ("subcontractor_v1_2_exact", "tenant_subcontractor_expanded"):
        return export_subcontractor_v1_exact_workbook(
            tenant_db,
            tenant,
            actor=actor,
            year=year,
            subcontractor_id=subcontractor_id,
            include_extended_sheets=(profile == "tenant_subcontractor_expanded"),
        )

    sheets: list[_SheetSpec] = []
    if profile == "client_budget_v9_2":
        import workbooks_service as wb_svc

        wb_svc.ensure_workbooks_schema(tenant_db)
        is_admin = role == "vendor_admin"
        bound_cid = str(actor.get("client_id")) if role == "client_portal" else client_id
        if bound_cid:
            facs = tenant_db.fetch_all("SELECT * FROM health_facilities WHERE client_id = :cid ORDER BY id", {"cid": bound_cid})
            blines = tenant_db.fetch_all("SELECT * FROM budget_lines WHERE client_id = :cid ORDER BY id", {"cid": bound_cid})
        else:
            facs = tenant_db.fetch_all("SELECT * FROM health_facilities ORDER BY id")
            blines = tenant_db.fetch_all("SELECT * FROM budget_lines ORDER BY id")
        fac_ids = {int(f["id"]) for f in facs}
        dels = tenant_db.fetch_all("SELECT * FROM daily_deliveries ORDER BY delivery_date DESC")
        scoped_dels = [d for d in dels if (not fac_ids) or int(d.get("facility_id") or -1) in fac_ids]
        lta_rows = tenant_db.fetch_all("SELECT * FROM lta_rates ORDER BY id")
        lta_by_id = {int(r["id"]): r for r in lta_rows}

        exec_rows: list[list[Any]] = [
            ["metric", "value"],
            ["adapter_profile", "client_budget_v9_2"],
            ["year", year],
            ["facility_count", max(len(facs), len(blines))],
            ["delivery_rows", len(scoped_dels)],
        ]
        if is_admin:
            exec_rows.append(["visibility", "prime_vendor_full"])
        else:
            exec_rows.append(["visibility", "client_redacted"])
        sheets.append(_SheetSpec(title="Executive Dashboard", rows=exec_rows, freeze_cell="A2"))

        b_headers = [
            "facility_id",
            "facility_name",
            "hub_fo",
            "destination",
            "monthly_liters",
            "monthly_m3",
            "duration_months",
            "total_liters",
            "total_m3",
            "km_asphalt",
            "km_non_asphalt",
            "km_pumpy",
            "lta_water_rate",
            "road_rate_usd_m3",
            "client_unit_rate_usd",
            "unit_rate_usd_liter",
            "monthly_cost_usd",
            "total_period_cost_usd",
        ]
        if is_admin:
            b_headers.extend(["subcontractor_cost_rate_usd", "gross_margin_usd"])
        b_rows: list[list[Any]] = [b_headers]
        if blines:
            for bl in blines:
                hd = str(bl.get("hub_destination") or "")
                hub_part, dest_part = (hd.split("|", 1) + [""])[:2] if "|" in hd else ("", hd)
                line: list[Any] = [
                    bl.get("facility_id") or bl.get("id"),
                    bl.get("facility_name", ""),
                    hub_part.strip(),
                    dest_part.strip(),
                    int(bl.get("monthly_liters") or 0),
                    float(bl.get("monthly_m3") or 0),
                    int(bl.get("duration_months") or 1),
                    int(bl.get("total_liters") or 0),
                    float(bl.get("total_m3") or 0),
                    float(bl.get("km_asphalt") or 0),
                    float(bl.get("km_non_asphalt") or 0),
                    float(bl.get("km_pumpy") or 0),
                    float(bl.get("lta_water_rate") or 0),
                    float(bl.get("road_rate_usd_m3") or 0),
                    float(bl.get("total_unit_rate_usd_m3") or 0),
                    float(bl.get("unit_rate_usd_liter") or 0),
                    float(bl.get("monthly_cost_usd") or 0),
                    float(bl.get("total_period_cost_usd") or 0),
                ]
                if is_admin:
                    line.extend([0.0, 0.0])
                b_rows.append(line)
        else:
            for f in facs:
                lta = lta_by_id.get(int(f.get("lta_rate_id") or 1), {})
                calc = wb_svc.compute_v9_budget_line(
                    monthly_liters=max(1, int(f.get("monthly_liters") or 1000)),
                    duration_months=max(1, int(f.get("duration_months") or 1)),
                    km_asphalt=float(f.get("km_asphalt") or 0),
                    km_non_asphalt=float(f.get("km_non_asphalt") or 0),
                    km_pumpy=float(f.get("km_pumpy") or 0),
                    lta_water_rate=float(lta.get("water_cost_m3") or 1.0),
                    lta_asphalt_km_rate=float(lta.get("asphalt_km_rate") or 0.7),
                    lta_non_asphalt_km_rate=float(lta.get("non_asphalt_km_rate") or 0.75),
                    lta_pumpy_km_rate=float(lta.get("pumpy_km_rate") or 0.85),
                )
                line = [
                    f.get("id"),
                    f.get("name", ""),
                    f.get("hub_fo", ""),
                    f.get("destination", ""),
                    int(f.get("monthly_liters") or 0),
                    calc["monthly_m3"],
                    int(f.get("duration_months") or 1),
                    calc["total_liters"],
                    calc["total_m3"],
                    float(f.get("km_asphalt") or 0),
                    float(f.get("km_non_asphalt") or 0),
                    float(f.get("km_pumpy") or 0),
                    calc["lta_water_rate"],
                    calc["road_rate_usd_m3"],
                    calc["total_unit_rate_usd_m3"],
                    calc["unit_rate_usd_liter"],
                    calc["monthly_cost_usd"],
                    calc["total_period_cost_usd"],
                ]
                if is_admin:
                    line.extend([0.0, 0.0])
                b_rows.append(line)
        sheets.append(_SheetSpec(title="Budget Breakdown", rows=b_rows, freeze_cell="C2"))

        cal_days = build_365_day_headers(year)
        weekend_cols = {idx + 3 for idx, d in enumerate(cal_days) if d["is_yemen_weekend"]}
        del_map: dict[tuple[int, str], int] = {}
        for d in scoped_dels:
            key = (int(d.get("facility_id") or 0), str(d.get("delivery_date") or "")[:10])
            del_map[key] = del_map.get(key, 0) + int(d.get("qty_liters") or 0)
        m_rows: list[list[Any]] = [["facility_id", "facility_name", *[d["iso_date"] for d in cal_days]]]
        for f in facs:
            fid = int(f["id"])
            m_rows.append([fid, f.get("name", ""), *[del_map.get((fid, d["iso_date"]), 0) for d in cal_days]])
        sheets.append(
            _SheetSpec(
                title="Daily Delivery Log",
                rows=m_rows,
                freeze_cell="C2",
                weekend_cols=weekend_cols,
                positive_highlight_from=(2, 3),
            )
        )
        sheets.append(_build_year_calendar_spec(year))

        rollup = wb_svc.build_periodic_report_rollup(
            tenant_db, actor, workbook="v9", year=year, client_id=bound_cid
        )
        p_rows: list[list[Any]] = [
            ["period_month", "active_days", "delivered_liters", "delivered_m3", "est_value_usd", "share_of_annual_pct", "target_liters_mo"]
        ]
        for mo in rollup["months"]:
            p_rows.append([
                mo["period_yyyy_mm"],
                mo["active_days"],
                mo["delivered_liters"],
                mo["delivered_m3"],
                mo["est_value_usd"],
                mo["share_of_annual_pct"],
                mo["target_liters_mo"],
            ])
        tot = rollup["annual_total"]
        p_rows.append([
            "ANNUAL TOTAL",
            tot["active_days"],
            tot["delivered_liters"],
            tot["delivered_m3"],
            tot["est_value_usd"],
            tot["share_of_annual_pct"],
            tot["target_liters_annual"],
        ])
        sheets.append(_SheetSpec(title="Periodic Reports", rows=p_rows, freeze_cell="A2"))

        l_rows: list[list[Any]] = [
            ["rate_code", "hub_fo", "destination", "water_cost_m3", "asphalt_km_rate", "non_asphalt_km_rate", "pumpy_km_rate", "lta_ref"]
        ]
        for r in lta_rows:
            l_rows.append([
                r.get("rate_code", ""),
                r.get("hub_fo", ""),
                r.get("destination", ""),
                float(r.get("water_cost_m3") or 0),
                float(r.get("asphalt_km_rate") or 0),
                float(r.get("non_asphalt_km_rate") or 0),
                float(r.get("pumpy_km_rate") or 0),
                r.get("lta_ref", "LRPS-9176019"),
            ])
        sheets.append(_SheetSpec(title="Reference LTA Rates", rows=l_rows, freeze_cell="A2", protect_locked=True))

    elif profile == "subcontractor_template_v1_2":
        import workbooks_service as wb_svc

        wb_svc.ensure_workbooks_schema(tenant_db)
        is_admin = role == "vendor_admin"
        bound_sub = str(actor.get("subcontractor_id") or actor.get("sub") or "") if role == "subcontractor_portal" else subcontractor_id
        if bound_sub:
            rates = tenant_db.fetch_all("SELECT * FROM subcontractor_rates WHERE subcontractor_id = :sid ORDER BY id", {"sid": bound_sub})
            v1_lines = tenant_db.fetch_all("SELECT * FROM subcontractor_rate_lines WHERE subcontractor_id = :sid ORDER BY id", {"sid": bound_sub})
        else:
            rates = tenant_db.fetch_all("SELECT * FROM subcontractor_rates ORDER BY id")
            v1_lines = tenant_db.fetch_all("SELECT * FROM subcontractor_rate_lines ORDER BY id")
        assigned_fids = {int(r["facility_id"]) for r in (*rates, *v1_lines) if r.get("facility_id") is not None}
        dels = tenant_db.fetch_all("SELECT * FROM daily_deliveries ORDER BY delivery_date DESC")
        scoped_dels = [
            d for d in dels
            if (not bound_sub)
            or str(d.get("subcontractor_id") or "") == bound_sub
            or int(d.get("facility_id") or -1) in assigned_fids
        ]
        waybills = wb_svc.list_waybill_trip_logs(
            tenant_db, actor, subcontractor_id=bound_sub, year=year
        )

        exec_rows = [
            ["metric", "value"],
            ["adapter_profile", "subcontractor_template_v1_2"],
            ["year", year],
            ["assigned_sites", len(assigned_fids) if assigned_fids else max(len(rates), len(v1_lines))],
            ["delivery_rows", len(scoped_dels)],
            ["waybill_rows", len(waybills)],
        ]
        sheets.append(_SheetSpec(title="Executive Dashboard", rows=exec_rows, freeze_cell="A2"))

        r_headers = [
            "facility_id",
            "site_code",
            "governorate_area",
            "assigned_monthly_liters",
            "duration_months",
            "water_cost_m3",
            "asphalt_km_rate",
            "non_asphalt_km_rate",
            "pumpy_km_rate",
            "km_asphalt",
            "km_non_asphalt",
            "km_pumpy",
            "cost_rate_usd",
            "unit_rate_usd_liter",
            "monthly_payable_usd",
            "contracted_payable_usd",
            "earned_usd",
            "remaining_balance_usd",
        ]
        if is_admin:
            r_headers.append("client_unit_rate_usd")
        r_rows: list[list[Any]] = [r_headers]
        if v1_lines:
            for ln in v1_lines:
                fid = int(ln.get("facility_id") or 0)
                row_vals: list[Any] = [
                    fid,
                    f"SITE-{fid:03d}",
                    ln.get("governorate_area", ""),
                    int(ln.get("assigned_monthly_liters") or 0),
                    int(ln.get("duration_months") or 12),
                    float(ln.get("water_rate_usd_m3") or 0),
                    float(ln.get("asphalt_rate_usd_km") or 0),
                    float(ln.get("non_asphalt_rate_usd_km") or 0),
                    float(ln.get("pumpy_rate_usd_km") or 0),
                    float(ln.get("km_asphalt") or 0),
                    float(ln.get("km_non_asphalt") or 0),
                    float(ln.get("km_pumpy") or 0),
                    float(ln.get("total_rate_usd_m3") or 0),
                    float(ln.get("unit_rate_usd_liter") or 0),
                    float(ln.get("monthly_payable_usd") or 0),
                    float(ln.get("contracted_payable_usd") or 0),
                    float(ln.get("earned_usd") or 0),
                    float(ln.get("remaining_balance_usd") or 0),
                ]
                if is_admin:
                    row_vals.append(0.0)
                r_rows.append(row_vals)
        else:
            for r in rates:
                fid = int(r.get("facility_id") or 0)
                row_vals = [
                    fid,
                    f"SITE-{fid:03d}",
                    r.get("governorate", ""),
                    0,
                    12,
                    float(r.get("water_cost_m3") or 0),
                    float(r.get("asphalt_km_rate") or 0),
                    float(r.get("non_asphalt_km_rate") or 0),
                    float(r.get("pumpy_km_rate") or 0),
                    0.0,
                    0.0,
                    0.0,
                    float(r.get("cost_rate_usd") or 0),
                    round(float(r.get("cost_rate_usd") or 0) / 1000.0, 6),
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                ]
                if is_admin:
                    row_vals.append(0.0)
                r_rows.append(row_vals)
        sheets.append(_SheetSpec(title="Subcontractor Rate Card", rows=r_rows, freeze_cell="C2"))

        cal_days = build_365_day_headers(year)
        weekend_cols = {idx + 3 for idx, d in enumerate(cal_days) if d["is_yemen_weekend"]}
        del_map_sub: dict[tuple[int, str], int] = {}
        for d in scoped_dels:
            key = (int(d.get("facility_id") or 0), str(d.get("delivery_date") or "")[:10])
            del_map_sub[key] = del_map_sub.get(key, 0) + int(d.get("qty_liters") or 0)
        d_rows: list[list[Any]] = [["facility_id", "site_code", *[d["iso_date"] for d in cal_days]]]
        for fid in sorted(assigned_fids):
            d_rows.append([fid, f"SITE-{fid:03d}", *[del_map_sub.get((fid, d["iso_date"]), 0) for d in cal_days]])
        sheets.append(
            _SheetSpec(
                title="Daily Delivery Log",
                rows=d_rows,
                freeze_cell="C2",
                weekend_cols=weekend_cols,
                positive_highlight_from=(2, 3),
            )
        )

        rollup_v1 = wb_svc.build_periodic_report_rollup(
            tenant_db, actor, workbook="v1", year=year, subcontractor_id=bound_sub
        )
        p_rows = [
            ["period_month", "active_days", "delivered_liters", "delivered_m3", "est_payable_usd", "share_of_annual_pct", "target_liters_mo"]
        ]
        for mo in rollup_v1["months"]:
            p_rows.append([
                mo["period_yyyy_mm"],
                mo["active_days"],
                mo["delivered_liters"],
                mo["delivered_m3"],
                mo["est_value_usd"],
                mo["share_of_annual_pct"],
                mo["target_liters_mo"],
            ])
        tot_v1 = rollup_v1["annual_total"]
        p_rows.append([
            "ANNUAL TOTAL",
            tot_v1["active_days"],
            tot_v1["delivered_liters"],
            tot_v1["delivered_m3"],
            tot_v1["est_value_usd"],
            tot_v1["share_of_annual_pct"],
            tot_v1["target_liters_annual"],
        ])
        sheets.append(_SheetSpec(title="Periodic Reports", rows=p_rows, freeze_cell="A2"))

        w_headers = [
            "delivery_date",
            "facility_id",
            "site_code",
            "job_ref",
            "qty_liters",
            "truck_plate",
            "driver_name",
            "frc_mg_l",
            "tanker_clean",
            "pod_signed",
            "receiver_sign_status",
            "remarks",
        ]
        if is_admin:
            w_headers.extend(["client_id", "client_waybill_ref"])
        w_rows: list[list[Any]] = [w_headers]
        if waybills:
            for wb_row in waybills:
                fid = int(wb_row.get("facility_id") or 0)
                w_line: list[Any] = [
                    str(wb_row.get("delivery_date") or "")[:10],
                    fid,
                    f"SITE-{fid:03d}",
                    wb_row.get("waybill_dn_no", ""),
                    int(wb_row.get("qty_delivered_liters") or 0),
                    wb_row.get("truck_plate", ""),
                    wb_row.get("driver_name_phone", ""),
                    wb_row.get("frc_chlorine_mg_l", ""),
                    "YES" if wb_row.get("tanker_clean") else "NO",
                    "YES" if str(wb_row.get("receiver_sign_status")) == "Signed" else "NO",
                    wb_row.get("receiver_sign_status", "Pending"),
                    wb_row.get("remarks", ""),
                ]
                if is_admin:
                    w_line.extend(["", wb_row.get("waybill_dn_no", "")])
                w_rows.append(w_line)
        else:
            for d in scoped_dels:
                fid = int(d.get("facility_id") or 0)
                w_line = [
                    d.get("delivery_date", ""),
                    fid,
                    f"SITE-{fid:03d}",
                    d.get("waybill_no", ""),
                    d.get("qty_liters", 0),
                    d.get("truck_plate", ""),
                    d.get("driver_name", ""),
                    d.get("frc_chlorine_ppm", ""),
                    "YES" if d.get("tanker_clean", True) else "NO",
                    "YES" if d.get("pod_signed") else "NO",
                    "Signed" if d.get("pod_signed") else str(d.get("status", "Pending")),
                    d.get("remarks", ""),
                ]
                if is_admin:
                    w_line.extend([d.get("client_id", ""), d.get("waybill_no", "")])
                w_rows.append(w_line)
        sheets.append(_SheetSpec(title="Waybill & Trip Log", rows=w_rows, freeze_cell="A2"))
        sheets.append(_build_year_calendar_spec(year))

    else:  # beneficiary_portal
        bound_bid = int(actor.get("beneficiary_id")) if role == "beneficiary_portal" and actor.get("beneficiary_id") is not None else beneficiary_id
        if role == "beneficiary_portal":
            trips = tenant_db.fetch_all(
                "SELECT * FROM dispatch_trips WHERE beneficiary_id = :bid ORDER BY created_at DESC",
                {"bid": bound_bid if bound_bid is not None else -1},
            )
        elif bound_bid is not None:
            trips = tenant_db.fetch_all(
                "SELECT * FROM dispatch_trips WHERE beneficiary_id = :bid ORDER BY created_at DESC",
                {"bid": bound_bid},
            )
        else:
            trips = tenant_db.fetch_all("SELECT * FROM dispatch_trips ORDER BY created_at DESC")

        # Strict allow-list: zero subcontractor, fleet, driver, source owner, or financial columns
        b_headers = [
            "client_waybill_ref",
            "delivery_date",
            "scheduled_liters",
            "received_liters",
            "seal_match",
            "frc_mg_l",
            "turbidity_ntu",
            "taste_ok",
            "visual_ok",
            "smell_ok",
            "beneficiary_status",
            "notes",
        ]
        b_rows = [b_headers]
        for t in trips:
            dt_str = str(t.get("arrived_at") or t.get("departed_at") or t.get("created_at") or "")[:10]
            b_rows.append([
                t.get("client_waybill_ref") or t.get("waybill_no") or "",
                dt_str,
                int(t.get("volume_loaded_l") or 0),
                int(t.get("volume_received_l") or t.get("volume_loaded_l") or 0),
                "NO" if t.get("seals_intact") in (0, False) else "YES",
                t.get("delivery_frc_mg_l") if t.get("delivery_frc_mg_l") is not None else "",
                t.get("delivery_turbidity_ntu") if t.get("delivery_turbidity_ntu") is not None else "",
                "NO" if t.get("taste_ok") in (0, False) else "YES",
                "NO" if t.get("visual_ok") in (0, False) else "YES",
                "NO" if t.get("smell_ok") in (0, False) else "YES",
                str(t.get("beneficiary_status") or "pending"),
                clean_imported_text(t.get("beneficiary_notes") or "", 250) or "",
            ])
        sheets.append(_SheetSpec(title="Beneficiary Receipt Log", rows=b_rows))

    payload = _serialize_sheets(sheets, brand_hex=brand_hex)
    _record_adapter_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="excel.adapter_export",
        profile=profile,
        outcome="allowed",
        reason=f"Exported {profile} ({len(sheets)} sheets).",
        metadata={"sheet_count": len(sheets)},
    )
    return f"{slug}_{profile}_{role}.xlsx", payload


def import_adapter_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    profile: str,
    content: bytes,
    filename: str = "upload.xlsx",
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    beneficiary_id: Optional[int] = None,
) -> dict[str, Any]:
    from auth import normalize_role

    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))

    if profile not in ALLOWED_WORKBOOK_ADAPTERS.get(role, set()):
        _record_adapter_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="excel.adapter_import",
            profile=profile,
            outcome="denied",
            reason=f"Role '{role}' cannot import adapter profile '{profile}'.",
        )
        raise ServiceError(403, f"Role '{role}' cannot import workbook profile '{profile}'.")

    if profile in ("client_budget_v9_2", "subcontractor_template_v1_2"):
        result = import_deliveries_workbook(
            tenant_db,
            actor=actor,
            content=content,
            filename=filename,
            client_id=client_id,
            subcontractor_id=subcontractor_id or (str(actor.get("subcontractor_id") or actor.get("sub")) if role == "subcontractor_portal" else None),
            quarantine_invalid_rows=True,
        )
        _record_adapter_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="excel.adapter_import",
            profile=profile,
            outcome="allowed",
            reason=f"Accepted={result.get('accepted_count', 0)}, quarantined={result.get('quarantined_count', 0)}",
            metadata={
                "accepted_count": result.get("accepted_count", 0),
                "quarantined_count": result.get("quarantined_count", 0),
            },
        )
        return {"profile": profile, **result}

    # beneficiary_portal: parse strictly scoped Beneficiary Receipt Log
    sheets = parse_xlsx_sheets(content, filename=filename)
    sheet_name = next(
        (name for name in sheets.keys() if "beneficiary" in name.lower() or "receipt" in name.lower()),
        next(iter(sheets.keys()), ""),
    )
    raw_rows = sheets.get(sheet_name, [])
    if not raw_rows:
        return {"profile": profile, "source_sheet": sheet_name, "accepted_count": 0, "quarantined_count": 0, "quarantined_rows": []}

    header_idx = {normalize_header_key(h): idx for idx, h in enumerate(raw_rows[0]) if normalize_header_key(h)}

    def _cell(row: list[Any], *aliases: str) -> str:
        for a in aliases:
            i = header_idx.get(normalize_header_key(a))
            if i is not None and i < len(row) and row[i] is not None:
                return str(row[i]).strip()
        return ""

    bound_bid = int(actor.get("beneficiary_id")) if role == "beneficiary_portal" and actor.get("beneficiary_id") is not None else beneficiary_id
    accepted = 0
    quarantined: list[dict[str, Any]] = []

    for r_idx, row in enumerate(raw_rows[1:], start=2):
        if all(str(v or "").strip() == "" for v in row):
            continue
        waybill_ref = _cell(row, "client_waybill_ref", "waybill_ref", "waybill_no")
        if not waybill_ref:
            quarantined.append({"row": r_idx, "error_code": "MISSING_WAYBILL", "reason": "client_waybill_ref is required."})
            continue
        trip = tenant_db.fetch_one(
            "SELECT id, beneficiary_id FROM dispatch_trips WHERE LOWER(client_waybill_ref) = LOWER(:w) OR LOWER(waybill_no) = LOWER(:w) LIMIT 1",
            {"w": waybill_ref},
        )
        if not trip:
            quarantined.append({"row": r_idx, "error_code": "UNKNOWN_WAYBILL", "reason": f"Waybill '{waybill_ref}' not found."})
            continue
        if role == "beneficiary_portal" and bound_bid is not None and int(trip["beneficiary_id"]) != bound_bid:
            quarantined.append({"row": r_idx, "error_code": "UNAUTHORIZED_SCOPE", "reason": f"Waybill '{waybill_ref}' belongs to another beneficiary site."})
            continue
        norm_date = normalize_excel_date(_cell(row, "delivery_date", "date"))
        if not norm_date:
            quarantined.append({"row": r_idx, "error_code": "INVALID_DATE", "reason": "Invalid delivery_date."})
            continue
        try:
            recv_l = int(round(float(_cell(row, "received_liters", "delivered_liters"))))
            frc = float(_cell(row, "frc_mg_l", "frc", "frc_chlorine_ppm"))
            turb = float(_cell(row, "turbidity_ntu", "turbidity"))
        except (TypeError, ValueError):
            quarantined.append({"row": r_idx, "error_code": "INVALID_NUMBER", "reason": "received_liters, frc_mg_l, and turbidity_ntu must be numeric."})
            continue
        if recv_l < 0 or frc < 0 or turb < 0:
            quarantined.append({"row": r_idx, "error_code": "NEGATIVE_VALUE", "reason": "Volume and QA readings must be non-negative."})
            continue
        status = _cell(row, "beneficiary_status", "status").lower()
        if status not in ("confirmed", "rejected"):
            quarantined.append({"row": r_idx, "error_code": "INVALID_STATUS", "reason": f"beneficiary_status '{status}' must be 'confirmed' or 'rejected'."})
            continue

        seals_ok = _parse_yes_no_flag(_cell(row, "seal_match", "hatch_valve_seal_match", "seals_intact"), True)
        taste_ok = _parse_yes_no_flag(_cell(row, "taste_ok", "taste"), True)
        visual_ok = _parse_yes_no_flag(_cell(row, "visual_ok", "visual"), True)
        smell_ok = _parse_yes_no_flag(_cell(row, "smell_ok", "smell"), True)
        notes = clean_imported_text(_cell(row, "notes", "remarks"), 500) or ""

        tenant_db.execute(
            """
            UPDATE dispatch_trips
            SET volume_received_l = :recv_l,
                seals_intact = :seals_intact,
                delivery_frc_mg_l = :frc,
                delivery_turbidity_ntu = :turb,
                taste_ok = :taste_ok,
                visual_ok = :visual_ok,
                smell_ok = :smell_ok,
                beneficiary_status = :status,
                beneficiary_notes = :notes
            WHERE id = :id
            """,
            {
                "recv_l": recv_l,
                "seals_intact": 1 if seals_ok else 0,
                "frc": frc,
                "turb": turb,
                "taste_ok": 1 if taste_ok else 0,
                "visual_ok": 1 if visual_ok else 0,
                "smell_ok": 1 if smell_ok else 0,
                "status": status,
                "notes": notes,
                "id": trip["id"],
            },
        )
        accepted += 1

    tenant_db.commit()
    _record_adapter_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="excel.adapter_import",
        profile=profile,
        outcome="allowed",
        reason=f"Accepted={accepted}, quarantined={len(quarantined)}",
        metadata={"accepted_count": accepted, "quarantined_count": len(quarantined)},
    )
    return {
        "profile": profile,
        "source_sheet": sheet_name,
        "accepted_count": accepted,
        "quarantined_count": len(quarantined),
        "quarantined_rows": quarantined,
    }


# ---------------------------------------------------------------------------
# Phase 6: Full Multi-Sheet Workbook Dry-Run Manifest & Atomic Ingestion Engine
# ---------------------------------------------------------------------------

MULTISHEET_ROUTING_SPEC: dict[str, dict[str, Any]] = {
    "unicef lta rates (ref)": {"target_module": "lta_rates (Read-Only Verify)", "writable": False, "order": 1},
    "reference lta rates": {"target_module": "lta_rates (Read-Only Verify)", "writable": False, "order": 1},
    "beneficiaries & hfs": {"target_module": "beneficiaries_hf -> health_facilities + budget_lines", "writable": True, "order": 2},
    "water sources": {"target_module": "water_sources (Client Lab Approval Gated)", "writable": True, "order": 2},
    "budget breakdown": {"target_module": "health_facilities + budget_lines", "writable": True, "order": 2},
    "subcontractor rate card": {"target_module": "subcontractor_contracts + subcontractor_rate_lines", "writable": True, "order": 3},
    "waybill & trip log": {"target_module": "waybill_trip_logs -> daily_deliveries + earned_usd", "writable": True, "order": 4},
    "waybill & frc log": {"target_module": "waybill_trip_logs -> daily_deliveries", "writable": True, "order": 4},
    "waybill & frc compliance": {"target_module": "waybill_trip_logs -> daily_deliveries", "writable": True, "order": 4},
    "daily delivery log": {"target_module": "daily_deliveries (365-Day Matrix)", "writable": True, "order": 5},
    "365-day delivery matrix": {"target_module": "daily_deliveries (365-Day Matrix)", "writable": True, "order": 5},
    "year calendar": {"target_module": "workbook_reconciliation_snapshots (Synced Year)", "writable": False, "order": 6},
    "periodic reports": {"target_module": "workbook_reconciliation_snapshots (Rollup Audit)", "writable": False, "order": 6},
    "executive dashboard": {"target_module": "workbook_reconciliation_snapshots (KPI Audit)", "writable": False, "order": 6},
}


def _detect_workbook_year(sheets: Mapping[str, list[list[Any]]]) -> int:
    for sname in ("Year Calendar", "Daily Delivery Log", "365-Day Delivery Matrix"):
        rows = sheets.get(sname) or []
        for row in rows[:8]:
            for idx, cell in enumerate(row[:6]):
                if str(cell or "").strip().upper().startswith("YEAR") and idx + 1 < len(row):
                    try:
                        yr = int(float(row[idx + 1]))
                        if 2020 <= yr <= 2100:
                            return yr
                    except (TypeError, ValueError):
                        pass
                ds = normalize_excel_date(cell)
                if ds and len(ds) >= 4:
                    try:
                        yr = int(ds[:4])
                        if 2020 <= yr <= 2100:
                            return yr
                    except ValueError:
                        pass
    return 2026


def _extract_multisheet_payloads(sheets: Mapping[str, list[list[Any]]]) -> dict[str, Any]:
    """Extracts structured rows from every recognized sheet in a v9_3 / v9_2 / v1 / legacy workbook."""
    by_lower = {k.strip().lower(): k for k in sheets.keys()}

    def _get(name: str) -> tuple[Optional[str], list[list[Any]]]:
        actual = by_lower.get(name.lower())
        return (actual, sheets[actual]) if actual else (None, [])

    # 1. LTA rows
    lta_sheet_name, lta_raw = _get("UNICEF LTA Rates (Ref)")
    if not lta_sheet_name:
        lta_sheet_name, lta_raw = _get("Reference LTA Rates")
    lta_parsed: list[dict[str, Any]] = []
    if lta_raw:
        first_norm = [normalize_header_key(c) for c in lta_raw[0]]
        if "destination" in first_norm and "water_cost_m3" in first_norm:
            i_hub = first_norm.index("hub_fo") if "hub_fo" in first_norm else -1
            i_dest = first_norm.index("destination")
            i_w = first_norm.index("water_cost_m3")
            i_a = first_norm.index("asphalt_km_rate") if "asphalt_km_rate" in first_norm else -1
            i_na = first_norm.index("non_asphalt_km_rate") if "non_asphalt_km_rate" in first_norm else -1
            i_p = first_norm.index("pumpy_km_rate") if "pumpy_km_rate" in first_norm else -1
            for r in lta_raw[1:]:
                if i_dest >= len(r) or not r[i_dest]:
                    continue
                hub = str(r[i_hub]).strip() if i_hub >= 0 and i_hub < len(r) and r[i_hub] else ""
                dest = str(r[i_dest]).strip()
                try:
                    lta_parsed.append({
                        "lookup_key": f"{hub} | {dest}" if hub else dest,
                        "destination": dest,
                        "water_cost_m3": float(r[i_w]) if i_w < len(r) and r[i_w] is not None else 0.0,
                        "asphalt_km_rate": float(r[i_a]) if i_a >= 0 and i_a < len(r) and r[i_a] is not None else 0.0,
                        "non_asphalt_km_rate": float(r[i_na]) if i_na >= 0 and i_na < len(r) and r[i_na] is not None else 0.0,
                        "pumpy_km_rate": float(r[i_p]) if i_p >= 0 and i_p < len(r) and r[i_p] is not None else 0.0,
                    })
                except (TypeError, ValueError):
                    pass
        else:
            for r in lta_raw[4:]:
                if len(r) < 7 or not r[2]:
                    continue
                hub = str(r[0] or "").strip()
                dest = str(r[2] or "").strip()
                try:
                    lta_parsed.append({
                        "lookup_key": f"{hub} | {dest}" if hub else dest,
                        "destination": dest,
                        "water_cost_m3": float(r[3]),
                        "asphalt_km_rate": float(r[4]),
                        "non_asphalt_km_rate": float(r[5]),
                        "pumpy_km_rate": float(r[6]),
                    })
                except (TypeError, ValueError):
                    pass

    # 2. Budget Breakdown
    b_sheet_name, b_raw = _get("Budget Breakdown")
    budget_parsed: list[dict[str, Any]] = []
    if b_raw:
        first_norm = [normalize_header_key(c) for c in b_raw[0]]
        if "facility_name" in first_norm and "monthly_liters" in first_norm:
            i_name = first_norm.index("facility_name")
            i_hub = first_norm.index("hub_fo") if "hub_fo" in first_norm else -1
            i_dest = first_norm.index("destination") if "destination" in first_norm else -1
            i_hd = first_norm.index("hub_destination") if "hub_destination" in first_norm else -1
            i_lit = first_norm.index("monthly_liters")
            i_dur = first_norm.index("duration_months") if "duration_months" in first_norm else -1
            i_kma = first_norm.index("km_asphalt") if "km_asphalt" in first_norm else -1
            i_kmna = first_norm.index("km_non_asphalt") if "km_non_asphalt" in first_norm else -1
            i_kmp = first_norm.index("km_pumpy") if "km_pumpy" in first_norm else -1
            for r_idx, r in enumerate(b_raw[1:], start=2):
                if i_name >= len(r):
                    continue
                fname = clean_imported_text(r[i_name], 255)
                if not fname or fname.lower().startswith("total"):
                    continue
                try:
                    liters = int(float(r[i_lit])) if i_lit < len(r) and r[i_lit] is not None else 0
                except (TypeError, ValueError):
                    liters = 0
                if liters <= 0:
                    continue
                hd = (
                    str(r[i_hd]).strip()
                    if i_hd >= 0 and i_hd < len(r) and r[i_hd]
                    else f"{str(r[i_hub]).strip() if i_hub >= 0 and i_hub < len(r) and r[i_hub] else 'Aden FO'} | {str(r[i_dest]).strip() if i_dest >= 0 and i_dest < len(r) and r[i_dest] else 'Aden'}"
                )
                budget_parsed.append({
                    "row": r_idx,
                    "facility_name": fname,
                    "hub_destination": hd,
                    "monthly_liters": liters,
                    "duration_months": max(1, int(float(r[i_dur]))) if i_dur >= 0 and i_dur < len(r) and r[i_dur] else 1,
                    "km_asphalt": float(r[i_kma]) if i_kma >= 0 and i_kma < len(r) and r[i_kma] is not None else 0.0,
                    "km_non_asphalt": float(r[i_kmna]) if i_kmna >= 0 and i_kmna < len(r) and r[i_kmna] is not None else 0.0,
                    "km_pumpy": float(r[i_kmp]) if i_kmp >= 0 and i_kmp < len(r) and r[i_kmp] is not None else 0.0,
                })
        else:
            start_idx = 6
            for idx in range(min(len(b_raw), 10)):
                joined = " ".join(str(c or "") for c in b_raw[idx]).lower()
                if "liter / mo" in joined or "km asphalt" in joined:
                    start_idx = idx + 1
                    break
            for r_idx, r in enumerate(b_raw[start_idx:], start=start_idx + 1):
                if len(r) < 4:
                    continue
                fname = clean_imported_text(r[1], 255)
                if not fname or fname.lower().startswith("total") or fname.lower().startswith("grand total"):
                    continue
                try:
                    liters = int(float(r[3])) if r[3] is not None else 0
                except (TypeError, ValueError):
                    liters = 0
                if liters <= 0:
                    continue
                def _flt(pos: int) -> float:
                    if len(r) <= pos or r[pos] is None or str(r[pos]).strip() == "":
                        return 0.0
                    try:
                        return float(r[pos])
                    except (TypeError, ValueError):
                        return 0.0
                budget_parsed.append({
                    "row": r_idx,
                    "facility_name": fname,
                    "hub_destination": clean_imported_text(r[2], 200) or "Aden FO | Aden",
                    "monthly_liters": liters,
                    "duration_months": max(1, int(float(r[5]))) if len(r) > 5 and r[5] is not None else 1,
                    "km_asphalt": _flt(8),
                    "km_non_asphalt": _flt(11),
                    "km_pumpy": _flt(14),
                })

    # 3. Subcontractor Rate Card
    s_sheet_name, s_raw = _get("Subcontractor Rate Card")
    sub_parsed: list[dict[str, Any]] = []
    sub_contract_name = ""
    if s_raw:
        first_norm = [normalize_header_key(c) for c in s_raw[0]]
        if "assigned_monthly_liters" in first_norm or "water_cost_m3" in first_norm:
            i_name = first_norm.index("facility_name") if "facility_name" in first_norm else (first_norm.index("site_code") if "site_code" in first_norm else -1)
            i_gov = first_norm.index("governorate_area") if "governorate_area" in first_norm else (first_norm.index("destination") if "destination" in first_norm else -1)
            i_lit = first_norm.index("assigned_monthly_liters") if "assigned_monthly_liters" in first_norm else -1
            i_dur = first_norm.index("duration_months") if "duration_months" in first_norm else -1
            i_w = first_norm.index("water_cost_m3") if "water_cost_m3" in first_norm else -1
            i_a = first_norm.index("asphalt_km_rate") if "asphalt_km_rate" in first_norm else -1
            i_na = first_norm.index("non_asphalt_km_rate") if "non_asphalt_km_rate" in first_norm else -1
            i_p = first_norm.index("pumpy_km_rate") if "pumpy_km_rate" in first_norm else -1
            i_kma = first_norm.index("km_asphalt") if "km_asphalt" in first_norm else -1
            i_kmna = first_norm.index("km_non_asphalt") if "km_non_asphalt" in first_norm else -1
            i_kmp = first_norm.index("km_pumpy") if "km_pumpy" in first_norm else -1
            for r_idx, r in enumerate(s_raw[1:], start=2):
                fname = clean_imported_text(r[i_name], 255) if i_name >= 0 and i_name < len(r) else None
                if not fname or fname.lower().startswith("total"):
                    continue
                def _fn(idx: int, dflt: float = 0.0) -> float:
                    if idx < 0 or idx >= len(r) or r[idx] is None or str(r[idx]).strip() == "":
                        return dflt
                    try:
                        return float(r[idx])
                    except (TypeError, ValueError):
                        return dflt
                sub_parsed.append({
                    "row": r_idx,
                    "facility_name": fname,
                    "governorate_area": clean_imported_text(r[i_gov], 160) if i_gov >= 0 and i_gov < len(r) else "",
                    "assigned_monthly_liters": max(1000, int(round(_fn(i_lit, 100000)))),
                    "duration_months": max(1, int(round(_fn(i_dur, 12)))),
                    "water_rate_usd_m3": _fn(i_w),
                    "asphalt_rate_usd_km": _fn(i_a),
                    "non_asphalt_rate_usd_km": _fn(i_na),
                    "pumpy_rate_usd_km": _fn(i_p),
                    "km_asphalt": _fn(i_kma),
                    "km_non_asphalt": _fn(i_kmna),
                    "km_pumpy": _fn(i_kmp),
                })
        else:
            for row_hdr in s_raw[:5]:
                for c_idx, cell in enumerate(row_hdr[:4]):
                    if "subcontractor name" in str(cell or "").lower() and c_idx + 1 < len(row_hdr):
                        cand = str(row_hdr[c_idx + 1] or "").strip()
                        if cand and not cand.startswith("["):
                            sub_contract_name = cand
            start_idx = 6
            for idx in range(min(len(s_raw), 10)):
                joined = " ".join(str(c or "") for c in s_raw[idx]).lower()
                if "liters / mo" in joined or "water cost" in joined:
                    start_idx = idx + 1
                    break
            for r_idx, r in enumerate(s_raw[start_idx:], start=start_idx + 1):
                if len(r) < 4:
                    continue
                fname = clean_imported_text(r[1], 255)
                if not fname or fname.lower().startswith("total"):
                    continue
                def _fv(pos: int, dflt: float = 0.0) -> float:
                    if len(r) <= pos or r[pos] is None or str(r[pos]).strip() == "":
                        return dflt
                    try:
                        return float(r[pos])
                    except (TypeError, ValueError):
                        return dflt
                liters = int(round(_fv(3, 0)))
                if liters <= 0:
                    continue
                sub_parsed.append({
                    "row": r_idx,
                    "facility_name": fname,
                    "governorate_area": clean_imported_text(r[2], 160) or "",
                    "assigned_monthly_liters": liters,
                    "duration_months": max(1, int(round(_fv(6, 12)))),
                    "water_rate_usd_m3": _fv(7),
                    "asphalt_rate_usd_km": _fv(8),
                    "non_asphalt_rate_usd_km": _fv(9),
                    "pumpy_rate_usd_km": _fv(10),
                    "km_asphalt": _fv(11),
                    "km_non_asphalt": _fv(12),
                    "km_pumpy": 0.0,
                })

    # 4. Waybill & Trip Log (or legacy Waybill & FRC)
    wb_sheet_name = None
    wb_raw: list[list[Any]] = []
    for cand in ("Waybill & Trip Log", "Waybill & FRC Log", "Waybill & FRC Compliance"):
        sn, rows = _get(cand)
        if sn:
            wb_sheet_name, wb_raw = sn, rows
            break
    waybills_parsed: list[dict[str, Any]] = []
    waybills_quarantined: list[dict[str, Any]] = []
    if wb_raw:
        best_idx = 0
        best_map = map_workbook_headers(wb_raw[0])
        for idx in range(1, min(len(wb_raw), 8)):
            cm = map_workbook_headers(wb_raw[idx])
            if len(cm) > len(best_map):
                best_idx, best_map = idx, cm
        for r_idx, row in enumerate(wb_raw[best_idx + 1 :], start=best_idx + 2):
            if not row or not any(v is not None and str(v).strip() != "" for v in row[1:]):
                continue
            def _gc(key: str, fb: Optional[int] = None) -> Any:
                idx = best_map.get(key, fb)
                return row[idx] if idx is not None and idx < len(row) else None
            iso_dt = normalize_excel_date(_gc("delivery_date", 0))
            if not iso_dt:
                waybills_quarantined.append({"row": r_idx, "error_code": "INVALID_DATE", "reason": f"Invalid date '{_gc('delivery_date', 0)}'"})
                continue
            raw_qty = _gc("qty_liters")
            raw_m3 = _gc("delivered_m3")
            try:
                qty_l = int(round(float(raw_qty))) if raw_qty is not None and str(raw_qty).strip() != "" else int(round(float(raw_m3) * 1000))
            except (TypeError, ValueError):
                waybills_quarantined.append({"row": r_idx, "error_code": "INVALID_QUANTITY", "reason": f"Invalid quantity '{raw_qty or raw_m3}'"})
                continue
            if qty_l <= 0:
                waybills_quarantined.append({"row": r_idx, "error_code": "NEGATIVE_QUANTITY", "reason": f"Quantity must be > 0 (got {qty_l})"})
                continue
            raw_frc = _gc("frc_chlorine_ppm")
            frc_val = None
            if raw_frc is not None and str(raw_frc).strip() != "":
                try:
                    frc_val = float(raw_frc)
                except (TypeError, ValueError):
                    pass
            waybills_parsed.append({
                "row": r_idx,
                "delivery_date": iso_dt,
                "waybill_dn_no": clean_imported_text(_gc("waybill_no"), 120) or f"DN-{iso_dt.replace('-', '')}-{r_idx}",
                "facility_id": _gc("facility_id"),
                "facility_name": clean_imported_text(_gc("facility_name"), 255) or "",
                "facility_code": clean_imported_text(_gc("facility_code"), 64) or "",
                "truck_plate": clean_imported_text(_gc("truck_plate"), 64) or "",
                "driver_name_phone": clean_imported_text(_gc("driver_name"), 200) or "",
                "qty_delivered_liters": qty_l,
                "frc_chlorine_mg_l": frc_val,
                "tanker_clean": _parse_yes_no_flag(_gc("tanker_clean"), True),
                "receiver_sign_status": "Signed" if str(_gc("status") or "").strip().lower() in ("signed", "verified") else "Pending",
                "remarks": clean_imported_text(_gc("remarks"), 300),
            })

    # 5. Daily Delivery Log (or 365-Day Delivery Matrix)
    mat_sheet_name, mat_raw = _get("Daily Delivery Log")
    if not mat_sheet_name:
        mat_sheet_name, mat_raw = _get("365-Day Delivery Matrix")
    matrix_cells: list[dict[str, Any]] = []
    matrix_quarantined: list[dict[str, Any]] = []
    wb_year = _detect_workbook_year(sheets)
    if mat_raw:
        is_legacy = (mat_sheet_name or "").strip().lower() == "365-day delivery matrix"
        def _hdr_dt(v: Any) -> Optional[str]:
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                if not (36526 <= float(v) <= 73050):
                    return None
            elif isinstance(v, str) and re.fullmatch(r"\d+(\.\d+)?", v.strip()):
                if not (36526 <= float(v.strip()) <= 73050):
                    return None
            return normalize_excel_date(v)
        date_cols: list[tuple[int, str]] = []
        date_hdr_idx = 0
        for r_i in range(min(len(mat_raw), 8)):
            cands = [(ci, ds) for ci, cell in enumerate(mat_raw[r_i]) if (ds := _hdr_dt(cell))]
            if len(cands) > len(date_cols):
                date_cols, date_hdr_idx = cands, r_i
        start_row = 4 if is_legacy else date_hdr_idx + 1
        if not date_cols:
            date_cols = [(8 + i, d["iso_date"]) for i, d in enumerate(build_365_day_headers(wb_year))]
            start_row = min(len(mat_raw), 7)
        for r_offset, row in enumerate(mat_raw[start_row:]):
            r_idx = start_row + 1 + r_offset
            if not row or all(v is None or str(v).strip() == "" for v in row):
                continue
            col0 = str(row[0] if len(row) > 0 and row[0] is not None else "").strip()
            col1 = str(row[1] if len(row) > 1 and row[1] is not None else "").strip()
            # Formula-only v9/v1 workbooks saved without cached values have None in A8/B8
            # because they link via ='Budget Breakdown'!B7 or ='Subcontractor Rate Card'!B7.
            resolved_raw_id = row[0] if len(row) > 0 else None
            resolved_raw_name = row[1] if len(row) > 1 else None
            if not col1 and not col0.isdigit():
                has_numeric_delivery = any(
                    col_idx < len(row)
                    and row[col_idx] is not None
                    and isinstance(row[col_idx], (int, float))
                    and not isinstance(row[col_idx], bool)
                    and float(row[col_idx]) > 0
                    for col_idx, _ in date_cols
                )
                if not has_numeric_delivery:
                    continue
                linked_source = budget_parsed if budget_parsed else sub_parsed
                if r_offset < len(linked_source):
                    resolved_raw_name = linked_source[r_offset].get("facility_name")
                    resolved_raw_id = r_offset + 1
                    col1 = str(resolved_raw_name or "").strip()
                if not col1:
                    continue
            if col0.lower().startswith("total") or col1.lower().startswith("total") or col0.lower().startswith("daily total"):
                continue
            for col_idx, iso_dt in date_cols:
                if col_idx >= len(row) or row[col_idx] is None or str(row[col_idx]).strip() == "":
                    continue
                try:
                    qty = int(round(float(row[col_idx])))
                except (TypeError, ValueError):
                    matrix_quarantined.append({"row": r_idx, "error_code": "INVALID_QUANTITY", "reason": f"Non-numeric matrix cell '{row[col_idx]}' on {iso_dt}"})
                    continue
                if qty < 0:
                    matrix_quarantined.append({"row": r_idx, "error_code": "NEGATIVE_QUANTITY", "reason": f"Negative matrix liters {qty} on {iso_dt}"})
                    continue
                if qty > 0:
                    matrix_cells.append({
                        "row": r_idx,
                        "raw_id": resolved_raw_id,
                        "raw_name": resolved_raw_name,
                        "delivery_date": iso_dt,
                        "qty_liters": qty,
                    })

    # 6. Derived totals in Periodic Reports & Executive Dashboard for reconciliation check
    pr_sheet_name, pr_raw = _get("Periodic Reports")
    derived_periodic_liters: Optional[int] = None
    if pr_raw:
        liters_col_idx: Optional[int] = None
        for r in pr_raw[:10]:
            if not r:
                continue
            for ci, cell in enumerate(r):
                hk = normalize_header_key(str(cell or ""))
                if hk in ("delivered_liters", "delivered_volume_liters", "qty_liters", "total_liters", "liters", "delivered_l") or (
                    "delivered" in hk and "liter" in hk and "target" not in hk
                ):
                    liters_col_idx = ci
                    break
            if liters_col_idx is not None:
                break
        for r in pr_raw:
            if r and "annual total" in str(r[0] or "").lower():
                if liters_col_idx is not None and liters_col_idx < len(r):
                    val = r[liters_col_idx]
                    if isinstance(val, (int, float)) and val >= 0:
                        derived_periodic_liters = int(round(float(val)))
                        break
                else:
                    for cell in r[1:4]:
                        if isinstance(cell, (int, float)) and cell > 0:
                            derived_periodic_liters = int(round(float(cell)))
                            break

    exec_sheet_name, exec_raw = _get("Executive Dashboard")
    derived_exec_liters: Optional[int] = None
    if exec_raw:
        for r in exec_raw:
            if not r:
                continue
            label = str(r[0] or "").strip().lower()
            if label in ("delivered_liters", "delivered volume (liters)") and len(r) > 1:
                try:
                    val = int(round(float(r[1])))
                    if val >= 0:
                        derived_exec_liters = val
                except (TypeError, ValueError):
                    pass

    # 6b. Beneficiaries & HFs (canonical extended entity sheet)
    ben_sheet_name, ben_raw = _get("Beneficiaries & HFs")
    beneficiaries_parsed: list[dict[str, Any]] = []
    if ben_raw:
        hdr_idx = None
        hdr_map: dict[str, int] = {}
        for r_idx, row in enumerate(ben_raw[:10]):
            norms = [normalize_header_key(c) for c in row]
            if any(k in norms for k in ("hf_code", "hf_name", "facility_name", "health_facility")):
                hdr_idx = r_idx
                hdr_map = {k: i for i, k in enumerate(norms) if k}
                break
        if hdr_idx is not None:
            def _bget(r: list[Any], *keys: str) -> str:
                for k in keys:
                    ci = hdr_map.get(k)
                    if ci is not None and ci < len(r) and r[ci] is not None:
                        s = str(r[ci]).strip()
                        if s:
                            return s
                return ""
            for r_off, r in enumerate(ben_raw[hdr_idx + 1:], start=hdr_idx + 2):
                hf_name = _bget(r, "hf_name", "facility_name", "health_facility", "name")
                hf_code = _bget(r, "hf_code", "facility_code", "code")
                if not hf_name and not hf_code:
                    continue
                if hf_name.lower().startswith("total"):
                    continue
                try:
                    t_liters = int(round(float(_bget(r, "target_monthly_liters", "monthly_liters", "liters_mo") or "100000")))
                except ValueError:
                    t_liters = 100000
                try:
                    dur = int(round(float(_bget(r, "duration_months", "months") or "3")))
                except ValueError:
                    dur = 3
                try:
                    tank = int(round(float(_bget(r, "storage_tank_capacity_l", "tank_capacity_l") or "20000")))
                except ValueError:
                    tank = 20000
                beneficiaries_parsed.append({
                    "row": r_off,
                    "hf_code": hf_code,
                    "hf_name": hf_name or hf_code,
                    "governorate": _bget(r, "governorate", "gov", "destination") or "Aden",
                    "district": _bget(r, "district"),
                    "hub_destination": _bget(r, "hub_destination", "hub_dest", "lookup_key"),
                    "focal_point_name": _bget(r, "focal_point_name", "focal_point"),
                    "focal_point_phone": _bget(r, "focal_point_phone", "phone"),
                    "focal_point_email": _bget(r, "focal_point_email", "email"),
                    "target_monthly_liters": max(0, t_liters),
                    "duration_months": max(1, dur),
                    "storage_tank_capacity_l": max(0, tank),
                    "status": (_bget(r, "status") or "active").lower(),
                })

    # 6c. Water Sources (canonical extended entity sheet)
    ws_sheet_name, ws_raw = _get("Water Sources")
    sources_parsed: list[dict[str, Any]] = []
    if ws_raw:
        hdr_idx = None
        hdr_map_s: dict[str, int] = {}
        for r_idx, row in enumerate(ws_raw[:10]):
            norms = [normalize_header_key(c) for c in row]
            if any(k in norms for k in ("source_code", "code", "source_name", "name")):
                hdr_idx = r_idx
                hdr_map_s = {k: i for i, k in enumerate(norms) if k}
                break
        if hdr_idx is not None:
            def _sget(r: list[Any], *keys: str) -> str:
                for k in keys:
                    ci = hdr_map_s.get(k)
                    if ci is not None and ci < len(r) and r[ci] is not None:
                        s = str(r[ci]).strip()
                        if s:
                            return s
                return ""
            for r_off, r in enumerate(ws_raw[hdr_idx + 1:], start=hdr_idx + 2):
                sname = _sget(r, "source_name", "name")
                scode = _sget(r, "source_code", "code")
                if not sname and not scode:
                    continue
                if sname.lower().startswith("total"):
                    continue
                try:
                    cap = float(_sget(r, "daily_capacity_m3", "capacity_m3") or "250")
                except ValueError:
                    cap = 250.0
                try:
                    cost = float(_sget(r, "cost_per_m3_usd", "water_cost_m3", "cost_usd_m3") or "0.45")
                except ValueError:
                    cost = 0.45
                sources_parsed.append({
                    "row": r_off,
                    "code": scode or f"WS-{r_off:03d}",
                    "name": sname or scode,
                    "governorate": _sget(r, "governorate", "gov") or "Aden",
                    "district": _sget(r, "district") or "Sheikh Othman",
                    "authority_approval_no": _sget(r, "authority_approval_no", "permit_no", "approval_no") or "NWRA-PENDING",
                    "daily_capacity_m3": cap,
                    "cost_per_m3_usd": cost,
                    "is_backup": _parse_yes_no_flag(_sget(r, "is_backup", "backup"), default=False),
                    "owner_name": _sget(r, "owner_name", "owner") or "Source Operator",
                    "owner_phone": _sget(r, "owner_phone", "phone"),
                    "requested_approval_status": _sget(r, "approval_status", "status").lower(),
                })

    return {
        "workbook_year": wb_year,
        "lta_sheet_name": lta_sheet_name,
        "lta_rows": lta_parsed,
        "beneficiaries_sheet_name": ben_sheet_name,
        "beneficiaries_rows": beneficiaries_parsed,
        "sources_sheet_name": ws_sheet_name,
        "sources_rows": sources_parsed,
        "budget_sheet_name": b_sheet_name,
        "budget_rows": budget_parsed,
        "sub_sheet_name": s_sheet_name,
        "sub_contract_name": sub_contract_name,
        "sub_rows": sub_parsed,
        "waybill_sheet_name": wb_sheet_name,
        "waybill_rows": waybills_parsed,
        "waybill_quarantined": waybills_quarantined,
        "matrix_sheet_name": mat_sheet_name,
        "matrix_cells": matrix_cells,
        "matrix_quarantined": matrix_quarantined,
        "periodic_sheet_name": pr_sheet_name,
        "derived_periodic_liters": derived_periodic_liters,
        "exec_sheet_name": exec_sheet_name,
        "derived_exec_liters": derived_exec_liters,
    }


def _verify_lta_rows_against_db(tenant_db: DBAdapter, lta_rows: list[dict[str, Any]]) -> list[str]:
    warnings: list[str] = []
    if not lta_rows:
        return warnings
    db_lta = tenant_db.fetch_all("SELECT lookup_key, destination, water_cost_m3, asphalt_km_rate, non_asphalt_km_rate, pumpy_km_rate FROM lta_rates")
    by_key = {str(r["lookup_key"]).strip().lower(): r for r in db_lta}
    for row in lta_rows:
        matched = by_key.get(row["lookup_key"].strip().lower())
        if not matched:
            continue
        for fld in ("water_cost_m3", "asphalt_km_rate", "non_asphalt_km_rate", "pumpy_km_rate"):
            db_val = float(matched[fld])
            up_val = float(row[fld])
            if abs(db_val - up_val) > 0.001:
                warnings.append(
                    f"Locked LTA mismatch on '{row['lookup_key']}' ({fld}: uploaded {up_val} vs locked {db_val}) — locked rate preserved"
                )
    return warnings


def preview_multisheet_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    content: bytes,
    filename: str = "upload.xlsx",
) -> dict[str, Any]:
    """Dry-run parses every sheet in a workbook and returns per-sheet routing manifest & warnings without writing to DB."""
    from auth import normalize_role

    sheets = parse_xlsx_sheets(content, filename)
    extracted = _extract_multisheet_payloads(sheets)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    lta_warnings = _verify_lta_rows_against_db(tenant_db, extracted["lta_rows"])
    derived_warnings: list[str] = []

    sum_matrix_l = sum(c["qty_liters"] for c in extracted["matrix_cells"])
    sum_wb_l = sum(w["qty_delivered_liters"] for w in extracted["waybill_rows"])
    server_expected_l = max(sum_matrix_l, sum_wb_l)
    if extracted["derived_periodic_liters"] is not None and abs(extracted["derived_periodic_liters"] - server_expected_l) > 0:
        derived_warnings.append(
            f"Periodic Reports total ({extracted['derived_periodic_liters']:,} L) differs from logged sheet deliveries ({server_expected_l:,} L)"
        )
    if extracted.get("derived_exec_liters") is not None and abs(int(extracted["derived_exec_liters"]) - server_expected_l) > 0:
        derived_warnings.append(
            f"Executive Dashboard delivered_liters ({int(extracted['derived_exec_liters']):,} L) differs from logged sheet deliveries ({server_expected_l:,} L)"
        )

    manifest: list[dict[str, Any]] = []
    for sname in sheets.keys():
        norm = sname.strip().lower()
        spec = MULTISHEET_ROUTING_SPEC.get(norm)
        if not spec:
            manifest.append({
                "sheet_name": sname,
                "target_module": "Unrecognized Sheet",
                "detected_rows": max(0, len(sheets[sname]) - 1),
                "writable": False,
                "default_selected": False,
                "status": "Quarantined",
                "warnings": ["Unrecognized sheet name; ignored during import"],
            })
            continue

        detected = 0
        warnings_s: list[str] = []
        writable = bool(spec["writable"])
        if norm in ("unicef lta rates (ref)", "reference lta rates"):
            detected = len(extracted["lta_rows"])
            warnings_s.extend(lta_warnings)
            status = "Read-Only Check"
        elif norm == "beneficiaries & hfs":
            detected = len(extracted["beneficiaries_rows"])
            if role not in ("vendor_admin", "client_portal"):
                writable = False
                warnings_s.append(f"Role '{role}' cannot write Beneficiaries & HFs")
            status = "Ready" if (detected > 0 and writable) else ("Read-Only Check" if not writable else "Empty")
        elif norm == "water sources":
            detected = len(extracted["sources_rows"])
            if role != "vendor_admin":
                writable = False
                warnings_s.append("Only Vendor Admin can register Water Sources")
            if any(s.get("requested_approval_status") == "approved" for s in extracted["sources_rows"]):
                warnings_s.append("Client-Approval Gate enforced: imported water sources start as 'pending_test' until client lab approval")
            status = "Ready" if (detected > 0 and writable) else ("Read-Only Check" if not writable else "Empty")
        elif norm == "budget breakdown":
            detected = len(extracted["budget_rows"])
            if role not in ("vendor_admin", "client_portal"):
                writable = False
                warnings_s.append(f"Role '{role}' cannot write Budget Breakdown")
            status = "Ready" if (detected > 0 and writable) else ("Read-Only Check" if not writable else "Empty")
        elif norm == "subcontractor rate card":
            detected = len(extracted["sub_rows"])
            if role != "vendor_admin":
                writable = False
                warnings_s.append("Only Vendor Admin can author Subcontractor Rate Card")
            status = "Ready" if (detected > 0 and writable) else ("Read-Only Check" if not writable else "Empty")
        elif norm in ("waybill & trip log", "waybill & frc log", "waybill & frc compliance"):
            detected = len(extracted["waybill_rows"])
            if extracted["waybill_quarantined"]:
                warnings_s.append(f"{len(extracted['waybill_quarantined'])} malformed waybill row(s) quarantined")
            if role not in ("vendor_admin", "subcontractor_portal"):
                writable = False
            status = "Quarantined" if (detected == 0 and extracted["waybill_quarantined"]) else ("Ready" if detected > 0 and writable else "Empty")
        elif norm in ("daily delivery log", "365-day delivery matrix"):
            detected = len(extracted["matrix_cells"])
            if extracted["matrix_quarantined"]:
                warnings_s.append(f"{len(extracted['matrix_quarantined'])} invalid matrix cell(s) detected")
            if role not in ("vendor_admin", "subcontractor_portal"):
                writable = False
            status = "Quarantined" if (detected == 0 and extracted["matrix_quarantined"]) else ("Ready" if detected > 0 and writable else "Empty")
        else:
            detected = max(0, len(sheets[sname]) - 1)
            if norm == "periodic reports":
                warnings_s.extend(derived_warnings)
            status = "Read-Only Check"

        manifest.append({
            "sheet_name": sname,
            "target_module": spec["target_module"],
            "detected_rows": detected,
            "writable": writable,
            "default_selected": writable and detected > 0,
            "status": status,
            "warnings": warnings_s,
            "order": spec["order"],
        })

    manifest.sort(key=lambda item: item.get("order", 99))
    return {
        "filename": filename,
        "workbook_year": extracted["workbook_year"],
        "sheet_count": len(sheets),
        "sheets": manifest,
        "lta_tamper_warnings": lta_warnings,
        "derived_warnings": derived_warnings,
        "budget_rows_preview": extracted["budget_rows"][:10],
        "sub_rows_preview": extracted["sub_rows"][:10],
        "beneficiaries_rows_preview": extracted["beneficiaries_rows"][:10],
        "sources_rows_preview": extracted["sources_rows"][:10],
    }


def import_multisheet_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    content: bytes,
    filename: str = "upload.xlsx",
    selected_sheets: Optional[list[str]] = None,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    allow_lta_mutation: bool = False,
) -> dict[str, Any]:
    """
    Atomically routes all selected sheets in dependency order inside ONE single tenant DB transaction:
    1) UNICEF LTA Rates (Ref) verify only (never mutates locked LTA; 403 if allow_lta_mutation=True)
    2) Budget Breakdown -> health_facilities + budget_lines
    3) Subcontractor Rate Card -> subcontractor_contracts + subcontractor_rate_lines
    4) Waybill & Trip Log -> waybill_trip_logs -> daily_deliveries + earned_usd rollups
    5) Daily Delivery Log -> daily_deliveries 365-day cells
    6) Year Calendar & Periodic Reports -> workbook_reconciliation_snapshots
    Rolls back atomically if any sheet write fails or contains invalid negative payloads.
    """
    import json as _json
    from auth import normalize_role
    import workbooks_service as wb_svc

    if allow_lta_mutation:
        raise ServiceError(403, "Locked UNICEF LTA Rates (LRPS-9176019) cannot be mutated via Excel import.")

    wb_svc.ensure_workbooks_schema(tenant_db)
    sheets = parse_xlsx_sheets(content, filename)
    extracted = _extract_multisheet_payloads(sheets)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    actor_email = str(actor.get("email") or actor.get("sub") or role)

    selected_lower = (
        {s.strip().lower() for s in selected_sheets}
        if selected_sheets is not None
        else {k.strip().lower() for k in sheets.keys()}
    )

    per_sheet: list[dict[str, Any]] = []
    lta_warnings = _verify_lta_rows_against_db(tenant_db, extracted["lta_rows"])
    derived_warnings: list[str] = []

    # Pre-validate accounting period locks for all incoming daily delivery cells
    # BEFORE beginning the atomic multi-sheet transaction (prevents partial rollbacks).
    import data_control_service as dc_svc

    if extracted["matrix_sheet_name"] and extracted["matrix_sheet_name"].strip().lower() in selected_lower:
        checked_periods: set[str] = set()
        for cell in extracted["matrix_cells"]:
            p_str = str(cell.get("delivery_date") or "")[:7]
            if p_str and p_str not in checked_periods:
                dc_svc.assert_period_open(tenant_db, p_str)
                checked_periods.add(p_str)

    try:
        # 0. Auto-resolve or create real Client & Subcontractor bindings so imported
        # workbook rows are NEVER orphaned (Clients / Subcontractors never stay 0).
        resolved_client_id = client_id
        needs_client = any(
            sname and sname.strip().lower() in selected_lower
            for sname in (
                extracted.get("beneficiaries_sheet_name"),
                extracted.get("budget_sheet_name"),
                extracted.get("matrix_sheet_name"),
            )
        )
        if role == "client_portal" and actor.get("client_id"):
            resolved_client_id = str(actor["client_id"])
        elif needs_client:
            fname_low = str(filename or "").lower()
            pref_name = "WHO Yemen" if "who" in fname_low else None
            pref_code = "WHO-YE" if "who" in fname_low else None
            resolved_client_id = wb_svc.resolve_or_create_client(
                tenant_db,
                tenant_id=tenant_id,
                preferred_client_id=client_id,
                preferred_code=pref_code,
                preferred_name=pref_name,
                autocommit=False,
            )

        resolved_sub_id = subcontractor_id
        needs_sub = any(
            sname and sname.strip().lower() in selected_lower
            for sname in (
                extracted.get("sub_sheet_name"),
                extracted.get("waybill_sheet_name"),
            )
        )
        if role == "subcontractor_portal" and actor.get("subcontractor_id"):
            resolved_sub_id = str(actor["subcontractor_id"])
        elif needs_sub:
            resolved_sub_id = wb_svc.resolve_or_create_subcontractor(
                tenant_db,
                tenant_id=tenant_id,
                preferred_sub_id=subcontractor_id,
                preferred_name=extracted.get("sub_contract_name") or None,
                autocommit=False,
            )

        client_id = resolved_client_id
        subcontractor_id = resolved_sub_id

        # 1. UNICEF LTA Rates (Ref): verify/audit only, NEVER mutate locked LTA rates
        if extracted["lta_sheet_name"]:
            per_sheet.append({
                "sheet_name": extracted["lta_sheet_name"],
                "target_module": "lta_rates (Read-Only Verify)",
                "imported": 0,
                "updated": 0,
                "skipped_readonly": len(extracted["lta_rows"]),
                "quarantined": 0,
                "variance_flags": list(lta_warnings),
                "status": "Tamper Warning" if lta_warnings else "Verified Read-Only",
            })

        # 1b. Beneficiaries & HFs -> beneficiaries_hf + health_facilities + budget_lines
        if extracted["beneficiaries_sheet_name"] and extracted["beneficiaries_sheet_name"].strip().lower() in selected_lower:
            if role not in ("vendor_admin", "client_portal"):
                raise ServiceError(403, f"Role '{role}' is not allowed to import Beneficiaries & HFs.")
            ben_imp = 0
            ben_upd = 0
            for b_row in extracted["beneficiaries_rows"]:
                existing_ben = None
                if b_row.get("hf_code"):
                    existing_ben = tenant_db.fetch_one(
                        "SELECT id FROM beneficiaries_hf WHERE LOWER(hf_code) = LOWER(:code) AND deleted_at IS NULL LIMIT 1",
                        {"code": b_row["hf_code"]},
                    )
                if not existing_ben:
                    existing_ben = tenant_db.fetch_one(
                        "SELECT id FROM beneficiaries_hf WHERE LOWER(hf_name) = LOWER(:nm) AND deleted_at IS NULL LIMIT 1",
                        {"nm": b_row["hf_name"]},
                    )
                ben_payload = {
                    "client_id": client_id,
                    "hf_code": b_row.get("hf_code"),
                    "hf_name": b_row["hf_name"],
                    "governorate": b_row["governorate"],
                    "district": b_row.get("district") or "",
                    "hub_destination": b_row.get("hub_destination") or "",
                    "focal_point_name": b_row.get("focal_point_name") or "",
                    "focal_point_phone": b_row.get("focal_point_phone") or "",
                    "focal_point_email": b_row.get("focal_point_email") or "",
                    "target_monthly_liters": b_row["target_monthly_liters"],
                    "duration_months": b_row["duration_months"],
                    "storage_tank_capacity_l": b_row["storage_tank_capacity_l"],
                    "status": "inactive" if b_row.get("status") == "inactive" else "active",
                }
                if existing_ben:
                    wb_svc.update_beneficiary_hf(
                        tenant_db,
                        tenant_id=tenant_id,
                        actor=actor,
                        beneficiary_hf_id=str(existing_ben["id"]),
                        payload=ben_payload,
                        autocommit=False,
                    )
                    ben_upd += 1
                else:
                    wb_svc.create_beneficiary_hf(
                        tenant_db,
                        tenant_id=tenant_id,
                        actor=actor,
                        payload=ben_payload,
                        autocommit=False,
                    )
                    ben_imp += 1
            per_sheet.append({
                "sheet_name": extracted["beneficiaries_sheet_name"],
                "target_module": "beneficiaries_hf -> health_facilities + budget_lines",
                "imported": ben_imp,
                "updated": ben_upd,
                "skipped_readonly": 0,
                "quarantined": 0,
                "variance_flags": [],
                "status": "Applied",
            })

        # 1c. Water Sources -> water_sources (strictly gated: never bypasses client lab approval)
        if extracted["sources_sheet_name"] and extracted["sources_sheet_name"].strip().lower() in selected_lower:
            if role != "vendor_admin":
                raise ServiceError(403, "Only Vendor Admin can import Water Sources.")
            ws_imp = 0
            ws_upd = 0
            ws_flags: list[str] = []
            for s_row in extracted["sources_rows"]:
                if float(s_row["daily_capacity_m3"]) <= 0 or float(s_row["cost_per_m3_usd"]) < 0:
                    raise ServiceError(400, f"Water Sources row {s_row['row']}: capacity must be > 0 and cost >= 0.")
                if s_row.get("requested_approval_status") == "approved":
                    ws_flags.append(
                        f"Water source '{s_row['code']}' requested 'approved' status on import; forced to 'pending_test' pending Client Lab Approval Gate."
                    )
                existing_ws = tenant_db.fetch_one(
                    "SELECT id, approval_status FROM water_sources WHERE LOWER(code) = LOWER(:code) AND deleted_at IS NULL LIMIT 1",
                    {"code": s_row["code"]},
                )
                if existing_ws:
                    tenant_db.execute(
                        """
                        UPDATE water_sources
                        SET name = :name, governorate = :gov, district = :dist,
                            authority_approval_no = :permit, daily_capacity_m3 = :cap,
                            cost_per_m3_usd = :cost, is_backup = :bak,
                            owner_name = :owner, owner_phone = :phone,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = :id
                        """,
                        {
                            "id": existing_ws["id"],
                            "name": s_row["name"],
                            "gov": s_row["governorate"],
                            "dist": s_row["district"],
                            "permit": s_row["authority_approval_no"],
                            "cap": s_row["daily_capacity_m3"],
                            "cost": s_row["cost_per_m3_usd"],
                            "bak": bool(s_row["is_backup"]) if tenant_db.is_sqlalchemy else (1 if s_row["is_backup"] else 0),
                            "owner": s_row["owner_name"],
                            "phone": s_row["owner_phone"],
                        },
                    )
                    ws_upd += 1
                else:
                    tenant_db.execute(
                        """
                        INSERT INTO water_sources (
                            id, tenant_id, vendor_id, code, name, governorate, district, authority_approval_no,
                            daily_capacity_m3, cost_per_m3_usd, approval_status, is_backup,
                            owner_name, owner_phone
                        ) VALUES (
                            :id, :tid, :vid, :code, :name, :gov, :dist, :permit,
                            :cap, :cost, 'pending_test', :bak,
                            :owner, :phone
                        )
                        """,
                        {
                            "id": str(uuid.uuid4()),
                            "tid": tenant_id,
                            "vid": tenant_id,
                            "code": s_row["code"],
                            "name": s_row["name"],
                            "gov": s_row["governorate"],
                            "dist": s_row["district"],
                            "permit": s_row["authority_approval_no"],
                            "cap": s_row["daily_capacity_m3"],
                            "cost": s_row["cost_per_m3_usd"],
                            "bak": bool(s_row["is_backup"]) if tenant_db.is_sqlalchemy else (1 if s_row["is_backup"] else 0),
                            "owner": s_row["owner_name"],
                            "phone": s_row["owner_phone"],
                        },
                    )
                    ws_imp += 1
            per_sheet.append({
                "sheet_name": extracted["sources_sheet_name"],
                "target_module": "water_sources (Client Lab Approval Gated)",
                "imported": ws_imp,
                "updated": ws_upd,
                "skipped_readonly": 0,
                "quarantined": 0,
                "variance_flags": ws_flags,
                "status": "Applied with Gate Notices" if ws_flags else "Applied",
            })

        # 2. Budget Breakdown -> health_facilities + budget_lines
        if extracted["budget_sheet_name"] and extracted["budget_sheet_name"].strip().lower() in selected_lower:
            if role not in ("vendor_admin", "client_portal"):
                raise ServiceError(403, f"Role '{role}' is not allowed to import Budget Breakdown.")
            b_imp = 0
            b_upd = 0
            for bl in extracted["budget_rows"]:
                if bl["km_asphalt"] < 0 or bl["km_non_asphalt"] < 0 or bl["km_pumpy"] < 0:
                    raise ServiceError(400, f"Budget Breakdown row {bl['row']}: negative road distance KM is invalid.")
                payload_bl: dict[str, Any] = {
                    "client_id": client_id,
                    "facility_name": bl["facility_name"],
                    "hub_destination": bl["hub_destination"],
                    "monthly_liters": bl["monthly_liters"],
                    "duration_months": bl["duration_months"],
                }
                if role == "vendor_admin":
                    payload_bl["km_asphalt"] = bl["km_asphalt"]
                    payload_bl["km_non_asphalt"] = bl["km_non_asphalt"]
                    payload_bl["km_pumpy"] = bl["km_pumpy"]
                existing_bl = tenant_db.fetch_one(
                    "SELECT id FROM budget_lines WHERE LOWER(facility_name) = LOWER(:fn) ORDER BY id LIMIT 1",
                    {"fn": bl["facility_name"]},
                )
                if existing_bl:
                    wb_svc.update_v9_budget_line(tenant_db, actor, int(existing_bl["id"]), payload_bl, autocommit=False)
                    b_upd += 1
                else:
                    wb_svc.create_v9_budget_line(tenant_db, actor, payload_bl, autocommit=False)
                    b_imp += 1
            per_sheet.append({
                "sheet_name": extracted["budget_sheet_name"],
                "target_module": "health_facilities + budget_lines",
                "imported": b_imp,
                "updated": b_upd,
                "skipped_readonly": 0,
                "quarantined": 0,
                "variance_flags": [],
                "status": "Applied",
            })

        # Refresh facility map after Budget Breakdown upserts
        facilities = tenant_db.fetch_all("SELECT id, name, facility_code, client_id, contract_id FROM health_facilities")
        id_to_name = {int(f["id"]): str(f["name"]).strip().lower() for f in facilities}
        name_to_id = {str(f["name"]).strip().lower(): int(f["id"]) for f in facilities}
        code_to_id = {str(f["facility_code"]).strip().lower(): int(f["id"]) for f in facilities if f.get("facility_code")}
        fac_meta = {int(f["id"]): f for f in facilities}

        # 3. Subcontractor Rate Card -> subcontractor_contracts + subcontractor_rate_lines
        if extracted["sub_sheet_name"] and extracted["sub_sheet_name"].strip().lower() in selected_lower:
            if role != "vendor_admin":
                per_sheet.append({
                    "sheet_name": extracted["sub_sheet_name"],
                    "target_module": "subcontractor_rate_lines",
                    "imported": 0,
                    "updated": 0,
                    "skipped_readonly": len(extracted["sub_rows"]),
                    "quarantined": 0,
                    "status": "Skipped (Read-Only Role)",
                })
            else:
                contract_id = None
                if extracted["sub_rows"]:
                    cname = extracted["sub_contract_name"] or f"Imported Contract ({filename[:40]})"
                    existing_c = tenant_db.fetch_one(
                        "SELECT id FROM subcontractor_contracts WHERE LOWER(subcontractor_name) = LOWER(:sn) LIMIT 1",
                        {"sn": cname},
                    )
                    if existing_c:
                        contract_id = str(existing_c["id"])
                    else:
                        cid_new = str(uuid.uuid4())
                        tenant_db.execute(
                            """
                            INSERT INTO subcontractor_contracts (id, subcontractor_id, subcontractor_name, contract_ref, status)
                            VALUES (:id, :sid, :sn, :ref, 'active')
                            """,
                            {"id": cid_new, "sid": subcontractor_id, "sn": cname, "ref": f"SUB-{cid_new[:8].upper()}"},
                        )
                        contract_id = cid_new

                s_imp = 0
                s_upd = 0
                for sr in extracted["sub_rows"]:
                    for fld in ("water_rate_usd_m3", "asphalt_rate_usd_km", "non_asphalt_rate_usd_km", "pumpy_rate_usd_km", "km_asphalt", "km_non_asphalt", "km_pumpy"):
                        if sr[fld] < 0:
                            raise ServiceError(400, f"Subcontractor Rate Card row {sr['row']}: negative value for {fld}.")
                    fid = name_to_id.get(sr["facility_name"].strip().lower())
                    if fid is None:
                        # Ensure standalone v1_2 subcontractor rate card facilities exist in health_facilities
                        default_lta = tenant_db.fetch_one("SELECT id, hub_fo, destination FROM lta_rates ORDER BY id LIMIT 1")
                        lta_id_val = int(default_lta["id"]) if default_lta else None
                        hub_val = str(default_lta["hub_fo"]) if default_lta else "Aden FO"
                        dest_val = sr["governorate_area"] or (str(default_lta["destination"]) if default_lta else "Aden")
                        if tenant_db.is_sqlalchemy:
                            ins_f = tenant_db.fetch_one(
                                """
                                INSERT INTO health_facilities (
                                    client_id, name, hub_fo, destination, lta_rate_id,
                                    monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy, is_active
                                ) VALUES (:cid, :name, :hub, :dest, :lta_id, :ml, :dur, :kma, :kmna, :kmp, TRUE)
                                RETURNING id
                                """,
                                {
                                    "cid": client_id,
                                    "name": sr["facility_name"],
                                    "hub": hub_val,
                                    "dest": dest_val,
                                    "lta_id": lta_id_val,
                                    "ml": sr["assigned_monthly_liters"],
                                    "dur": sr["duration_months"],
                                    "kma": sr["km_asphalt"],
                                    "kmna": sr["km_non_asphalt"],
                                    "kmp": sr["km_pumpy"],
                                },
                            )
                            fid = int(ins_f["id"]) if ins_f else None
                        else:
                            tenant_db.execute(
                                """
                                INSERT INTO health_facilities (
                                    client_id, name, hub_fo, destination, lta_rate_id,
                                    monthly_liters, duration_months, km_asphalt, km_non_asphalt, km_pumpy, is_active
                                ) VALUES (:cid, :name, :hub, :dest, :lta_id, :ml, :dur, :kma, :kmna, :kmp, 1)
                                """,
                                {
                                    "cid": client_id,
                                    "name": sr["facility_name"],
                                    "hub": hub_val,
                                    "dest": dest_val,
                                    "lta_id": lta_id_val,
                                    "ml": sr["assigned_monthly_liters"],
                                    "dur": sr["duration_months"],
                                    "kma": sr["km_asphalt"],
                                    "kmna": sr["km_non_asphalt"],
                                    "kmp": sr["km_pumpy"],
                                },
                            )
                            last_f = tenant_db.fetch_one("SELECT last_insert_rowid() AS id")
                            fid = int(last_f["id"]) if last_f else None
                        if fid is not None:
                            name_to_id[sr["facility_name"].strip().lower()] = fid
                            id_to_name[fid] = sr["facility_name"].strip().lower()
                            fac_meta[fid] = {"id": fid, "client_id": client_id, "contract_id": None}
                    existing_sr = tenant_db.fetch_one(
                        "SELECT id FROM subcontractor_rate_lines WHERE LOWER(facility_name) = LOWER(:fn) ORDER BY id LIMIT 1",
                        {"fn": sr["facility_name"]},
                    )
                    payload_sr = {
                        "subcontractor_contract_id": contract_id,
                        "subcontractor_id": subcontractor_id,
                        "facility_id": fid,
                        "facility_name": sr["facility_name"],
                        "governorate_area": sr["governorate_area"],
                        "assigned_monthly_liters": sr["assigned_monthly_liters"],
                        "duration_months": sr["duration_months"],
                        "water_rate_usd_m3": sr["water_rate_usd_m3"],
                        "asphalt_rate_usd_km": sr["asphalt_rate_usd_km"],
                        "non_asphalt_rate_usd_km": sr["non_asphalt_rate_usd_km"],
                        "pumpy_rate_usd_km": sr["pumpy_rate_usd_km"],
                        "km_asphalt": sr["km_asphalt"],
                        "km_non_asphalt": sr["km_non_asphalt"],
                        "km_pumpy": sr["km_pumpy"],
                    }
                    if existing_sr:
                        wb_svc.upsert_v1_rate_line(tenant_db, actor, payload_sr, line_id=int(existing_sr["id"]), autocommit=False)
                        s_upd += 1
                    else:
                        wb_svc.upsert_v1_rate_line(tenant_db, actor, payload_sr, autocommit=False)
                        s_imp += 1
                per_sheet.append({
                    "sheet_name": extracted["sub_sheet_name"],
                    "target_module": "subcontractor_contracts + subcontractor_rate_lines",
                    "imported": s_imp,
                    "updated": s_upd,
                    "skipped_readonly": 0,
                    "quarantined": 0,
                    "variance_flags": [],
                    "status": "Applied",
                })

        # 4. Waybill & Trip Log -> waybill_trip_logs -> daily_deliveries + earned_usd rollups
        if extracted["waybill_sheet_name"] and extracted["waybill_sheet_name"].strip().lower() in selected_lower:
            w_imp = 0
            w_q = len(extracted["waybill_quarantined"])
            for wb_row in extracted["waybill_rows"]:
                fid = _resolve_facility_id(wb_row.get("facility_id"), wb_row.get("facility_name"), id_to_name, name_to_id)
                if fid is None and wb_row.get("facility_code"):
                    cn = wb_row["facility_code"].strip().lower()
                    fid = code_to_id.get(cn)
                    if fid is None:
                        ms = re.fullmatch(r"site-(\d+)", cn)
                        if ms and int(ms.group(1)) in id_to_name:
                            fid = int(ms.group(1))
                if fid is None:
                    w_q += 1
                    continue
                wb_svc.create_waybill_trip_log(
                    tenant_db,
                    actor,
                    {
                        "delivery_date": wb_row["delivery_date"],
                        "waybill_dn_no": wb_row["waybill_dn_no"],
                        "facility_id": fid,
                        "facility_name": wb_row["facility_name"] or id_to_name.get(fid, f"Facility #{fid}"),
                        "subcontractor_id": subcontractor_id,
                        "truck_plate": wb_row["truck_plate"],
                        "driver_name_phone": wb_row["driver_name_phone"],
                        "qty_delivered_liters": wb_row["qty_delivered_liters"],
                        "frc_chlorine_mg_l": wb_row["frc_chlorine_mg_l"],
                        "tanker_clean": wb_row["tanker_clean"],
                        "receiver_sign_status": wb_row["receiver_sign_status"] if role == "vendor_admin" else "Pending",
                        "remarks": wb_row["remarks"],
                    },
                    autocommit=False,
                )
                w_imp += 1
            per_sheet.append({
                "sheet_name": extracted["waybill_sheet_name"],
                "target_module": "waybill_trip_logs -> daily_deliveries + earned_usd",
                "imported": w_imp,
                "updated": 0,
                "skipped_readonly": 0,
                "quarantined": w_q,
                "variance_flags": [],
                "status": "Applied",
            })

        # 5. Daily Delivery Log -> 365-day daily_deliveries
        if extracted["matrix_sheet_name"] and extracted["matrix_sheet_name"].strip().lower() in selected_lower:
            if any(q["error_code"] == "NEGATIVE_QUANTITY" for q in extracted["matrix_quarantined"]):
                first_bad = next(q for q in extracted["matrix_quarantined"] if q["error_code"] == "NEGATIVE_QUANTITY")
                raise ServiceError(400, f"Daily Delivery Log row {first_bad['row']}: {first_bad['reason']}")
            import data_control_service as dc_svc

            m_imp = 0
            m_upd = 0
            m_q = len(extracted["matrix_quarantined"])
            m_skip_verified = 0
            for cell in extracted["matrix_cells"]:
                fid = _resolve_facility_id(cell["raw_id"], cell["raw_name"], id_to_name, name_to_id)
                if fid is None:
                    m_q += 1
                    continue
                dc_svc.assert_period_open(tenant_db, str(cell["delivery_date"])[:7])
                existing_d = tenant_db.fetch_one(
                    "SELECT id, status FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = :dt AND deleted_at IS NULL LIMIT 1",
                    {"fid": fid, "dt": cell["delivery_date"]},
                )
                if existing_d:
                    if str(existing_d.get("status") or "") == "Verified":
                        m_skip_verified += 1
                        continue
                    tenant_db.execute(
                        "UPDATE daily_deliveries SET qty_liters = :q, delivered_m3 = :m3 WHERE id = :id",
                        {"q": cell["qty_liters"], "m3": round(cell["qty_liters"] / 1000.0, 3), "id": existing_d["id"]},
                    )
                    m_upd += 1
                else:
                    tenant_db.execute(
                        """
                        INSERT INTO daily_deliveries (
                            client_id, contract_id, facility_id, subcontractor_id, delivery_date,
                            planned_m3, delivered_m3, qty_liters, trip_count, waybill_no,
                            tanker_clean, pod_signed, status, remarks
                        ) VALUES (
                            :cid, :ctid, :fid, :sid, :dt,
                            :m3, :m3, :q, 1, :wb,
                            :clean, :pod, 'Pending', :rem
                        )
                        """,
                        {
                            "cid": client_id or fac_meta[fid].get("client_id"),
                            "ctid": fac_meta[fid].get("contract_id"),
                            "fid": fid,
                            "sid": subcontractor_id,
                            "dt": cell["delivery_date"],
                            "m3": round(cell["qty_liters"] / 1000.0, 3),
                            "q": cell["qty_liters"],
                            "wb": f"XLSX-{cell['delivery_date'].replace('-', '')}-{fid}",
                            "clean": True if tenant_db.is_sqlalchemy else 1,
                            "pod": False if tenant_db.is_sqlalchemy else 0,
                            "rem": f"Imported from {extracted['matrix_sheet_name']}",
                        },
                    )
                    m_imp += 1
            per_sheet.append({
                "sheet_name": extracted["matrix_sheet_name"],
                "target_module": "daily_deliveries (365-Day Matrix)",
                "imported": m_imp,
                "updated": m_upd,
                "skipped_readonly": 0,
                "quarantined": m_q,
                "variance_flags": [],
                "status": "Applied",
            })

        # 6. Year Calendar, Periodic Reports & Executive Dashboard reconciliation snapshot
        sum_del = tenant_db.fetch_one(
            "SELECT COALESCE(SUM(qty_liters), 0) AS total_l FROM daily_deliveries WHERE delivery_date LIKE :yr",
            {"yr": f"{extracted['workbook_year']}-%"},
        )
        server_yr_liters = int((sum_del or {}).get("total_l") or 0)
        periodic_flags: list[str] = []
        exec_flags: list[str] = []
        if extracted["derived_periodic_liters"] is not None and abs(extracted["derived_periodic_liters"] - server_yr_liters) > 0:
            msg_pr = (
                f"Periodic Reports total ({extracted['derived_periodic_liters']:,} L) differs from server-calculated {extracted['workbook_year']} total ({server_yr_liters:,} L)"
            )
            periodic_flags.append(msg_pr)
            derived_warnings.append(msg_pr)
        if extracted.get("derived_exec_liters") is not None and abs(int(extracted["derived_exec_liters"]) - server_yr_liters) > 0:
            msg_ex = (
                f"Executive Dashboard delivered_liters ({int(extracted['derived_exec_liters']):,} L) differs from server-calculated {extracted['workbook_year']} total ({server_yr_liters:,} L)"
            )
            exec_flags.append(msg_ex)
            derived_warnings.append(msg_ex)

        # Persist active workbook year preference when Year Calendar is present (safe on both PG & SQLite)
        if any(k.strip().lower() == "year calendar" for k in sheets.keys()):
            has_year_col = False
            if tenant_db.is_sqlalchemy:
                col_chk = tenant_db.fetch_one(
                    "SELECT 1 AS ok FROM information_schema.columns WHERE table_name = 'tenant_erp_settings' AND column_name = 'active_workbook_year' LIMIT 1"
                )
                has_year_col = bool(col_chk)
            else:
                tbl_chk = tenant_db.fetch_one("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'tenant_erp_settings'")
                if tbl_chk:
                    cols = [r["name"] for r in tenant_db.fetch_all("PRAGMA table_info(tenant_erp_settings)")]
                    has_year_col = "active_workbook_year" in cols
            if has_year_col:
                tenant_db.execute(
                    "UPDATE tenant_erp_settings SET active_workbook_year = :yr WHERE id = 1",
                    {"yr": int(extracted["workbook_year"])},
                )

        for ro_name in ("Year Calendar", "Periodic Reports", "Executive Dashboard"):
            if any(k.strip().lower() == ro_name.lower() for k in sheets.keys()):
                actual = next(k for k in sheets.keys() if k.strip().lower() == ro_name.lower())
                v_flags = (
                    periodic_flags
                    if ro_name == "Periodic Reports"
                    else exec_flags
                    if ro_name == "Executive Dashboard"
                    else []
                )
                per_sheet.append({
                    "sheet_name": actual,
                    "target_module": "workbook_reconciliation_snapshots",
                    "imported": 0,
                    "updated": 0,
                    "skipped_readonly": max(0, len(sheets[actual]) - 1),
                    "quarantined": 0,
                    "variance_flags": v_flags,
                    "status": "Variance Flagged" if v_flags else "Snapshot Logged",
                })

        snap_id = str(uuid.uuid4())
        tenant_db.execute(
            """
            INSERT INTO workbook_reconciliation_snapshots (
                id, filename, workbook_year, sheet_summary_json, discrepancies_json, imported_by
            ) VALUES (:id, :fn, :yr, :summary, :disc, :by)
            """,
            {
                "id": snap_id,
                "fn": filename[:255],
                "yr": extracted["workbook_year"],
                "summary": _json.dumps(per_sheet),
                "disc": _json.dumps([*lta_warnings, *derived_warnings]),
                "by": actor_email,
            },
        )

        tenant_db.commit()
    except Exception:
        tenant_db.rollback()
        raise

    if lta_warnings:
        _record_adapter_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="excel.lta_tamper_detected",
            profile="multisheet_import",
            outcome="denied",
            reason="; ".join(lta_warnings[:3]),
            metadata={"filename": filename, "warnings": lta_warnings},
        )
    _record_adapter_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="excel.multisheet_import",
        profile="multisheet_import",
        outcome="allowed",
        reason=f"Atomically routed {len(per_sheet)} sheet(s) from {filename}",
        metadata={"per_sheet": per_sheet, "workbook_year": extracted["workbook_year"]},
    )

    import idempotency as _idem

    # Collect refreshed entity counts for immediate UI state hydration
    entity_counts: dict[str, int] = {}
    for key, sql in (
        ("clients", "SELECT COUNT(*) AS c FROM clients"),
        ("subcontractors", "SELECT COUNT(*) AS c FROM subcontractors"),
        ("beneficiaries_hf", "SELECT COUNT(*) AS c FROM beneficiaries_hf WHERE deleted_at IS NULL"),
        ("water_sources", "SELECT COUNT(*) AS c FROM water_sources WHERE deleted_at IS NULL"),
        ("budget_lines", "SELECT COUNT(*) AS c FROM budget_lines WHERE deleted_at IS NULL"),
        ("rate_lines", "SELECT COUNT(*) AS c FROM subcontractor_rate_lines WHERE deleted_at IS NULL"),
        ("deliveries", "SELECT COUNT(*) AS c FROM daily_deliveries WHERE deleted_at IS NULL"),
        ("waybills", "SELECT COUNT(*) AS c FROM waybill_trip_logs WHERE deleted_at IS NULL"),
    ):
        try:
            row_c = tenant_db.fetch_one(sql)
            entity_counts[key] = int(row_c["c"]) if row_c and row_c.get("c") is not None else 0
        except Exception:
            entity_counts[key] = 0

    all_variance_flags = [*lta_warnings, *derived_warnings]
    return {
        "filename": filename,
        "workbook_year": extracted["workbook_year"],
        "atomic": True,
        "request_id": _idem.get_current_request_id() or None,
        "snapshot_id": snap_id,
        "resolved_client_id": client_id,
        "resolved_subcontractor_id": subcontractor_id,
        "entity_counts": entity_counts,
        "per_sheet": per_sheet,
        "totals": {
            "imported": sum(s["imported"] for s in per_sheet),
            "updated": sum(s["updated"] for s in per_sheet),
            "skipped_readonly": sum(s["skipped_readonly"] for s in per_sheet),
            "quarantined": sum(s["quarantined"] for s in per_sheet),
            "variance_flags": len(all_variance_flags),
        },
        "variance_flags": all_variance_flags,
        "lta_tamper_warnings": lta_warnings,
        "reconciliation_warnings": derived_warnings,
    }


# ---------------------------------------------------------------------------
# Phase 2: Formula-Exact .xlsx Exports (WHO v9/v9_3 & WAC Subcontractor v1/v1_2)
# Preserves exact sheet hierarchy, color semantics, Yemen Fri-Sat shading,
# protected UNICEF LTA Rates (Ref) sheet, and live Excel formulas.
# ---------------------------------------------------------------------------

def _apply_v9_banner(ws: Any, title: str, subtitle: str, end_col: int, brand_hex: str = "1B54B2") -> None:
    ws.merge_cells(start_row=1, start_column=3, end_row=1, end_column=end_col)
    ws.merge_cells(start_row=2, start_column=3, end_row=2, end_column=end_col)
    c1 = ws.cell(1, 3, title)
    c1.fill = PatternFill("solid", fgColor=brand_hex)
    c1.font = Font(bold=True, color="FFFFFF", size=12)
    c1.alignment = Alignment(horizontal="center", vertical="center")
    c2 = ws.cell(2, 3, subtitle)
    c2.fill = PatternFill("solid", fgColor="1E8FBC")
    c2.font = Font(italic=True, color="FFFFFF", size=9)
    c2.alignment = Alignment(horizontal="center", vertical="center")


def _write_yemen_year_calendar_sheet(wb: openpyxl.Workbook, year: int, daily_log_year_ref: str) -> None:
    ws = wb.create_sheet("Year Calendar")
    _apply_v9_banner(
        ws,
        "INTERACTIVE YEAR DELIVERY CALENDAR",
        "Days with Logged Deliveries in 'Daily Delivery Log' Highlight Automatically | Fri-Sat Shaded (Yemen Weekend)",
        23,
    )
    ws["A4"] = "YEAR:"
    ws["B4"] = f"={daily_log_year_ref}"
    ws["D4"] = "Delivery Logged (Auto)"
    ws["I4"] = "Weekend (Fri-Sat)"
    ws["Q4"] = f'=COUNTIF(\'Daily Delivery Log\'!I27:NI27,">0")&" Trip(s) Logged in "&$B$4'

    weekend_hdr_fill = PatternFill("solid", fgColor="B88B00")
    weekday_hdr_fill = PatternFill("solid", fgColor="1E8FBC")
    month_hdr_fill = PatternFill("solid", fgColor="1B54B2")
    wknd_cell_fill = PatternFill("solid", fgColor="FFF7DB")

    day_names = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]
    for m in range(1, 13):
        block_row = 6 + ((m - 1) // 3) * 9
        block_col = 1 + ((m - 1) % 3) * 8
        ws.merge_cells(start_row=block_row, start_column=block_col, end_row=block_row, end_column=block_col + 6)
        mh = ws.cell(block_row, block_col, f'=TEXT(DATE($B$4,{m},1),"mmmm yyyy")')
        mh.fill = month_hdr_fill
        mh.font = Font(bold=True, color="FFFFFF", size=10)
        mh.alignment = Alignment(horizontal="center")

        for di, dname in enumerate(day_names):
            hc = ws.cell(block_row + 1, block_col + di, dname)
            hc.fill = weekend_hdr_fill if di in (5, 6) else weekday_hdr_fill
            hc.font = Font(bold=True, color="FFFFFF", size=9)
            hc.alignment = Alignment(horizontal="center")

        for week_idx in range(6):
            for di in range(7):
                slot = week_idx * 7 + di + 1
                dc = ws.cell(
                    block_row + 2 + week_idx,
                    block_col + di,
                    f'=IF(MONTH(DATE($B$4,{m},1)-WEEKDAY(DATE($B$4,{m},1),1)+{slot})={m},'
                    f'DATE($B$4,{m},1)-WEEKDAY(DATE($B$4,{m},1),1)+{slot},"")',
                )
                dc.number_format = "d"
                dc.alignment = Alignment(horizontal="center")
                if di in (5, 6):
                    dc.fill = wknd_cell_fill


def _append_extended_entity_sheets(
    wb: openpyxl.Workbook,
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    role: str,
    client_id: Optional[str],
    brand_hex: str,
) -> None:
    """
    Appends canonical 'Beneficiaries & HFs' and 'Water Sources' sheets to an exact
    tenant workbook export while enforcing zero-knowledge RBAC redaction.
    """
    import workbooks_service as wb_svc

    is_admin = role == "vendor_admin"
    is_sub = role == "subcontractor_portal"

    # 1. Beneficiaries & HFs sheet
    ws_ben = wb.create_sheet("Beneficiaries & HFs")
    _apply_v9_banner(
        ws_ben,
        "BENEFICIARIES / HEALTH FACILITIES MASTER REGISTRY",
        "Auto-linked to Budget Breakdown, Subcontractor Rate Card, and 365-Day Daily Delivery Log",
        11 if not is_sub else 7,
        brand_hex,
    )
    ben_rows = wb_svc.list_beneficiaries_hf(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        client_id=client_id if is_admin else None,
        include_inactive=False,
    )
    if is_sub:
        ben_headers = [
            "hf_code", "hf_name", "governorate", "district",
            "target_monthly_liters", "duration_months", "storage_tank_capacity_l",
        ]
    else:
        ben_headers = [
            "hf_code", "hf_name", "governorate", "district", "hub_destination",
            "focal_point_name", "focal_point_phone", "focal_point_email",
            "target_monthly_liters", "duration_months", "storage_tank_capacity_l", "status",
        ]
    for ci, h in enumerate(ben_headers, start=1):
        c = ws_ben.cell(4, ci, h)
        c.fill = PatternFill("solid", fgColor="1E6C9E")
        c.font = Font(bold=True, color="FFFFFF", size=9)
    for idx, br in enumerate(ben_rows, start=5):
        if is_sub:
            vals = [
                br.get("hf_code") or "",
                br.get("hf_name") or "",
                br.get("governorate") or "",
                br.get("district") or "",
                int(br.get("target_monthly_liters") or 0),
                int(br.get("duration_months") or 3),
                int(br.get("storage_tank_capacity_l") or 0),
            ]
        else:
            vals = [
                br.get("hf_code") or "",
                br.get("hf_name") or "",
                br.get("governorate") or "",
                br.get("district") or "",
                br.get("hub_destination") or "",
                br.get("focal_point_name") or "",
                br.get("focal_point_phone") or "",
                br.get("focal_point_email") or "",
                int(br.get("target_monthly_liters") or 0),
                int(br.get("duration_months") or 3),
                int(br.get("storage_tank_capacity_l") or 0),
                br.get("status") or "active",
            ]
        for ci, v in enumerate(vals, start=1):
            ws_ben.cell(idx, ci, v)

    # 2. Water Sources sheet (strictly redacted for non-admin roles)
    ws_src = wb.create_sheet("Water Sources")
    _apply_v9_banner(
        ws_src,
        "WATER SOURCES REGISTRY (CLIENT LAB APPROVAL GATED)",
        "Approved boreholes & desalination plants | Source approval requires verified client water-quality lab test",
        11 if is_admin else 7,
        brand_hex,
    )
    src_rows = tenant_db.fetch_all(
        "SELECT * FROM water_sources WHERE deleted_at IS NULL ORDER BY code, name"
    )
    if is_admin:
        src_headers = [
            "source_code", "source_name", "governorate", "district",
            "authority_approval_no", "daily_capacity_m3", "cost_per_m3_usd",
            "approval_status", "is_backup", "owner_name", "owner_phone",
        ]
    else:
        src_headers = [
            "source_code", "source_name", "governorate", "district",
            "authority_approval_no", "daily_capacity_m3", "approval_status", "is_backup",
        ]
    for ci, h in enumerate(src_headers, start=1):
        c = ws_src.cell(4, ci, h)
        c.fill = PatternFill("solid", fgColor="17698F")
        c.font = Font(bold=True, color="FFFFFF", size=9)
    for idx, sr in enumerate(src_rows, start=5):
        if is_admin:
            vals = [
                sr.get("code") or "",
                sr.get("name") or "",
                sr.get("governorate") or "",
                sr.get("district") or "",
                sr.get("authority_approval_no") or "",
                float(sr.get("daily_capacity_m3") or 0),
                float(sr.get("cost_per_m3_usd") or 0),
                sr.get("approval_status") or "pending_test",
                "Yes" if sr.get("is_backup") else "No",
                sr.get("owner_name") or "",
                sr.get("owner_phone") or "",
            ]
        else:
            vals = [
                sr.get("code") or "",
                sr.get("name") or "",
                sr.get("governorate") or "",
                sr.get("district") or "",
                sr.get("authority_approval_no") or "",
                float(sr.get("daily_capacity_m3") or 0),
                sr.get("approval_status") or "pending_test",
                "Yes" if sr.get("is_backup") else "No",
            ]
        for ci, v in enumerate(vals, start=1):
            ws_src.cell(idx, ci, v)


def export_who_v9_exact_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    year: int = 2026,
    client_id: Optional[str] = None,
    include_extended_sheets: bool = False,
) -> tuple[str, bytes]:
    """
    Exports an exact WHO v9/v9_3 6-sheet .xlsx workbook preserving exact sheet names,
    formula chains, Yemen Fri-Sat shading, and locked UNICEF LTA Rates (Ref) protection.
    """
    from auth import normalize_role
    import workbooks_service as wb_svc

    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal"):
        raise ServiceError(403, f"Role '{role}' cannot export Client v9 workbook.")

    wb_svc.ensure_workbooks_schema(tenant_db)
    bound_cid = str(actor.get("client_id")) if role == "client_portal" else client_id
    if bound_cid:
        blines = tenant_db.fetch_all(
            "SELECT * FROM budget_lines WHERE client_id = :cid AND deleted_at IS NULL ORDER BY id",
            {"cid": bound_cid},
        )
        facs = tenant_db.fetch_all(
            "SELECT * FROM health_facilities WHERE client_id = :cid AND deleted_at IS NULL ORDER BY id",
            {"cid": bound_cid},
        )
    else:
        blines = tenant_db.fetch_all("SELECT * FROM budget_lines WHERE deleted_at IS NULL ORDER BY id")
        facs = tenant_db.fetch_all("SELECT * FROM health_facilities WHERE deleted_at IS NULL ORDER BY id")

    lta_rows = tenant_db.fetch_all("SELECT * FROM lta_rates WHERE deleted_at IS NULL ORDER BY id")
    lta_by_id = {int(r["id"]): r for r in lta_rows if r.get("id") is not None}

    # Build canonical row list (prefer budget_lines, fallback to health_facilities)
    rows_src: list[dict[str, Any]] = []
    if blines:
        for b in blines:
            rows_src.append({
                "facility_id": b.get("facility_id"),
                "name": b.get("facility_name") or "",
                "hub_dest": b.get("hub_destination") or "",
                "monthly_liters": int(b.get("monthly_liters") or 0),
                "duration_months": int(b.get("duration_months") or 3),
                "km_asphalt": float(b.get("km_asphalt") or 0),
                "km_non_asphalt": float(b.get("km_non_asphalt") or 0),
                "km_pumpy": float(b.get("km_pumpy") or 0),
            })
    else:
        for f in facs:
            lta = lta_by_id.get(int(f["lta_rate_id"])) if f.get("lta_rate_id") else None
            hub_dest = (lta["lookup_key"] if lta else f"{f.get('hub_fo', '')} | {f.get('destination', '')}").strip()
            rows_src.append({
                "facility_id": f.get("id"),
                "name": f.get("name") or "",
                "hub_dest": hub_dest,
                "monthly_liters": int(f.get("monthly_liters") or 0),
                "duration_months": int(f.get("duration_months") or 3),
                "km_asphalt": float(f.get("km_asphalt") or 0),
                "km_non_asphalt": float(f.get("km_non_asphalt") or 0),
                "km_pumpy": float(f.get("km_pumpy") or 0),
            })

    dels = tenant_db.fetch_all(
        "SELECT facility_id, delivery_date, qty_liters FROM daily_deliveries WHERE deleted_at IS NULL"
    )
    del_by_fac_date: dict[tuple[int, str], int] = {}
    for d in dels:
        fid = int(d["facility_id"])
        dt_str = str(d["delivery_date"])[:10]
        del_by_fac_date[(fid, dt_str)] = del_by_fac_date.get((fid, dt_str), 0) + int(d["qty_liters"] or 0)

    org_title = str(tenant.get("org_name") or tenant.get("slug") or "WTS").upper()
    brand_hex = str(tenant.get("primary_color") or "1B54B2").lstrip("#")
    wb = openpyxl.Workbook()

    # 1. Executive Dashboard
    ws_exec = wb.active
    ws_exec.title = "Executive Dashboard"
    _apply_v9_banner(
        ws_exec,
        f"{org_title} — WATER TRUCKING EXECUTIVE DASHBOARD",
        "End-to-End Contract, Delivery & Billing Tracker | UNICEF LTA Piggybacking (LRPS-9176019, Valid until 20 June 2028)",
        12,
        brand_hex,
    )
    kpi_r4 = [
        ("A4", "CONTRACTED BUDGET (3-MONTH)", "A5", "=SUM('Budget Breakdown'!V7:V25)", "A6", "Total approved value across active HFs", "1B54B2", "$#,##0.00"),
        ("D4", "DELIVERED TO DATE (USD)", "D5", "=SUM('Daily Delivery Log'!G8:G26)", "D6", "Actual billable amount from Daily Log", "1E8FBC", "$#,##0.00"),
        ("G4", "REMAINING BUDGET (USD)", "G5", "=A5-D5", "G6", "Contract balance remaining", "B88B00", "$#,##0.00"),
        ("J4", "BUDGET UTILIZATION (%)", "J5", "=IF(A5=0,0,D5/A5)", "J6", "Delivered USD / Contracted USD", "17698F", "0.0%"),
    ]
    kpi_r8 = [
        ("A8", "CONTRACTED VOLUME (LITERS)", "A9", "=SUM('Budget Breakdown'!G7:G25)", "A10", "Total contracted liters", "1E6C9E", "#,##0"),
        ("D8", "DELIVERED VOLUME (LITERS)", "D9", "=SUM('Daily Delivery Log'!E8:E26)", "D10", "Actual delivered liters (Daily Log)", "1E8FBC", "#,##0"),
        ("G8", "REMAINING VOLUME (LITERS)", "G9", "=A9-D9", "G10", "Liters pending delivery", "B88B00", "#,##0"),
        ("J8", "VOLUME FULFILLMENT (%)", "J9", "=IF(A9=0,0,D9/A9)", "J10", "Delivered L / Contracted L", "1B54B2", "0.0%"),
    ]
    for hdr_ref, hdr_txt, val_ref, formula, sub_ref, sub_txt, color, num_fmt in kpi_r4 + kpi_r8:
        hc = ws_exec[hdr_ref]
        hc.value = hdr_txt
        hc.fill = PatternFill("solid", fgColor=color)
        hc.font = Font(bold=True, color="FFFFFF", size=9)
        vc = ws_exec[val_ref]
        vc.value = formula
        vc.font = Font(bold=True, size=14)
        vc.number_format = num_fmt
        ws_exec[sub_ref] = sub_txt

    ws_exec["A12"] = "HEALTH FACILITY PERFORMANCE & UTILIZATION SUMMARY (AUTO-LINKED)"
    exec_headers = [
        "#", "Health Facility", "Hub / Dest", "Contracted\nLiters", "Delivered\nLiters",
        "Remaining\nLiters", "Delivery\n%", "Contracted\nUSD", "Delivered\nUSD",
        "Remaining\nUSD", "Invoiced\nUSD", "Status",
    ]
    for ci, h in enumerate(exec_headers, start=1):
        c = ws_exec.cell(13, ci, h)
        c.fill = PatternFill("solid", fgColor="1E6C9E")
        c.font = Font(bold=True, color="FFFFFF", size=9)

    active_count = max(1, min(len(rows_src), 19))
    for i in range(active_count):
        er = 14 + i
        br = 7 + i
        dr = 8 + i
        ws_exec.cell(er, 1, f"='Budget Breakdown'!A{br}")
        ws_exec.cell(er, 2, f"='Budget Breakdown'!B{br}")
        ws_exec.cell(er, 3, f"='Budget Breakdown'!C{br}")
        ws_exec.cell(er, 4, f"='Budget Breakdown'!G{br}")
        ws_exec.cell(er, 5, f"='Daily Delivery Log'!E{dr}")
        ws_exec.cell(er, 6, f"=D{er}-E{er}")
        ws_exec.cell(er, 7, f"=IF(D{er}=0,0,E{er}/D{er})")
        ws_exec.cell(er, 8, f"='Budget Breakdown'!V{br}")
        ws_exec.cell(er, 9, f"='Daily Delivery Log'!G{dr}")
        ws_exec.cell(er, 10, f"=H{er}-I{er}")
        ws_exec.cell(er, 11, f"='Daily Delivery Log'!G{dr}")
        ws_exec.cell(er, 12, f'=IF(G{er}>=1,"Completed",IF(G{er}>0,"In Progress","Pending"))')

    tot_r = 14 + active_count
    ws_exec.cell(tot_r, 1, "TOTAL (Active Health Facilities)")
    for ci, col_l in ((4, "D"), (5, "E"), (6, "F"), (8, "H"), (9, "I"), (10, "J"), (11, "K")):
        ws_exec.cell(tot_r, ci, f"=SUM({col_l}14:{col_l}{tot_r - 1})")
    ws_exec.cell(tot_r, 7, f"=IF(D{tot_r}=0,0,E{tot_r}/D{tot_r})")
    ws_exec.cell(tot_r, 12, f'=IF(G{tot_r}>=1,"Completed",IF(G{tot_r}>0,"In Progress","Pending"))')

    # 2. Budget Breakdown
    ws_b = wb.create_sheet("Budget Breakdown")
    _apply_v9_banner(
        ws_b,
        f"{org_title} — INTERACTIVE WATER TRUCKING BUDGET TEMPLATE",
        "UNICEF LTA Piggybacking (LRPS-9176019, Valid until 20 June 2028) | Both Parties Editable — LTA Ref Sheet is Locked",
        22,
        brand_hex,
    )
    ws_b["C3"] = "CLIENT INPUT: Facility, Hub/Dest, Liters/Mo, Months"
    ws_b["I3"] = "VENDOR INPUT: Road Distance in KM (Asphalt / Non Asphalt / Pumpy)"
    ws_b["P3"] = "AUTO-CALCULATED: LTA Rates, Unit Costs & Totals"
    b_r5 = {
        1: "#", 2: "Items Description /\nHealth Facility (Client)", 3: "Hub / Destination\nDropdown (Client)",
        4: "Monthly Quantity", 6: "Duration\n(Months) (Client)", 7: "Total Period Volume (Auto)",
        9: "Asphalt Road (per m3)", 12: "Non Asphalt Road (per m3)", 15: "Pumpy Road (per m3)",
        18: "Total Unit Rate (Auto)", 21: "Monthly Cost\n(USD)", 22: "Total Period\nCost (USD)",
    }
    b_r6 = {
        4: "Liter / Mo\n(Client)", 5: "m3 / Mo\n(Auto)", 7: "Total Liter", 8: "Total m3",
        9: "KM Asphalt\n(Vendor)", 10: "LTA Rate\n(Ref)", 11: "Cost\n(USD/m3)",
        12: "KM Non Asp.\n(Vendor)", 13: "LTA Rate\n(Ref)", 14: "Cost\n(USD/m3)",
        15: "KM Pumpy\n(Vendor)", 16: "LTA Rate\n(Ref)", 17: "Cost\n(USD/m3)",
        18: "Water LTA\n(USD/m3)", 19: "Total Rate\n(USD/m3)", 20: "Unit Rate\n(USD/Liter)",
    }
    for ci, txt in b_r5.items():
        c = ws_b.cell(5, ci, txt)
        c.fill = PatternFill("solid", fgColor="1E6C9E")
        c.font = Font(bold=True, color="FFFFFF", size=9)
    for ci, txt in b_r6.items():
        c = ws_b.cell(6, ci, txt)
        c.fill = PatternFill("solid", fgColor="B88B00" if ci in (9, 12, 15) else "1E8FBC")
        c.font = Font(bold=True, color="FFFFFF", size=9)

    who_fill = PatternFill("solid", fgColor="EBF5FB")
    wac_fill = PatternFill("solid", fgColor="FFF9E6")
    for idx in range(19):
        r = 7 + idx
        item = rows_src[idx] if idx < len(rows_src) else None
        if item:
            ws_b.cell(r, 1, idx + 1)
            ws_b.cell(r, 2, item["name"]).fill = who_fill
            ws_b.cell(r, 3, item["hub_dest"]).fill = who_fill
            ws_b.cell(r, 4, item["monthly_liters"]).fill = who_fill
            ws_b.cell(r, 6, item["duration_months"]).fill = who_fill
            ws_b.cell(r, 9, item["km_asphalt"]).fill = wac_fill
            ws_b.cell(r, 12, item["km_non_asphalt"]).fill = wac_fill
            ws_b.cell(r, 15, item["km_pumpy"]).fill = wac_fill
        else:
            ws_b.cell(r, 9, 0).fill = wac_fill
            ws_b.cell(r, 12, 0).fill = wac_fill
            ws_b.cell(r, 15, 0).fill = wac_fill
        ws_b.cell(r, 5, f'=IF(D{r}="","",D{r}/1000)')
        ws_b.cell(r, 7, f'=IF(OR(D{r}="",F{r}=""),"",D{r}*F{r})')
        ws_b.cell(r, 8, f'=IF(OR(E{r}="",F{r}=""),"",E{r}*F{r})')
        ws_b.cell(r, 10, f'=IF(C{r}="","",IFERROR(INDEX(\'UNICEF LTA Rates (Ref)\'!$E$5:$E$32,MATCH(C{r},\'UNICEF LTA Rates (Ref)\'!$H$5:$H$32,0)),0))')
        ws_b.cell(r, 11, f'=IF(C{r}="","",IF(I{r}="",0,I{r})*J{r})')
        ws_b.cell(r, 13, f'=IF(C{r}="","",IFERROR(INDEX(\'UNICEF LTA Rates (Ref)\'!$F$5:$F$32,MATCH(C{r},\'UNICEF LTA Rates (Ref)\'!$H$5:$H$32,0)),0))')
        ws_b.cell(r, 14, f'=IF(C{r}="","",IF(L{r}="",0,L{r})*M{r})')
        ws_b.cell(r, 16, f'=IF(C{r}="","",IFERROR(INDEX(\'UNICEF LTA Rates (Ref)\'!$G$5:$G$32,MATCH(C{r},\'UNICEF LTA Rates (Ref)\'!$H$5:$H$32,0)),0))')
        ws_b.cell(r, 17, f'=IF(C{r}="","",IF(O{r}="",0,O{r})*P{r})')
        ws_b.cell(r, 18, f'=IF(C{r}="","",IFERROR(INDEX(\'UNICEF LTA Rates (Ref)\'!$D$5:$D$32,MATCH(C{r},\'UNICEF LTA Rates (Ref)\'!$H$5:$H$32,0)),0))')
        ws_b.cell(r, 19, f'=IF(C{r}="","",R{r}+K{r}+N{r}+Q{r})')
        ws_b.cell(r, 20, f'=IF(S{r}="","",S{r}/1000)')
        ws_b.cell(r, 21, f'=IF(OR(E{r}="",S{r}=""),"",E{r}*S{r})')
        ws_b.cell(r, 22, f'=IF(OR(U{r}="",F{r}=""),"",U{r}*F{r})')

    ws_b.cell(26, 2, "TOTAL (All Active Health Facilities)")
    for ci, col_l in ((4, "D"), (5, "E"), (7, "G"), (8, "H"), (9, "I"), (11, "K"), (12, "L"), (14, "N"), (15, "O"), (17, "Q"), (19, "S"), (20, "T"), (21, "U"), (22, "V")):
        ws_b.cell(26, ci, f"=SUM({col_l}7:{col_l}25)")
    ws_b.freeze_panes = "D7"

    # 3. Daily Delivery Log (365-Day Matrix)
    ws_d = wb.create_sheet("Daily Delivery Log")
    _apply_v9_banner(
        ws_d,
        "DAILY WATER TRUCKING DELIVERY LOG — FULL 365-DAY MATRIX (QTY DELIVERED IN LITERS)",
        "Enter daily Qty Delivered (Liters) under Day 1-365 | Fri-Sat shaded (Yemen Weekend)",
        20,
        brand_hex,
    )
    ws_d["A3"] = "YEAR:"
    ws_d["B3"] = int(year)
    d_headers = ["#", "Health Facility\n(from Budget)", "Hub / Dest\n(from Budget)", "Unit Rate\n(USD/m3)", "Total Qty\n(Liters)", "Total Qty\n(m3)", "Total Value\n(USD)", "Active\nDays"]
    for ci, h in enumerate(d_headers, start=1):
        c = ws_d.cell(5, ci, h)
        c.fill = PatternFill("solid", fgColor="1B54B2")
        c.font = Font(bold=True, color="FFFFFF", size=9)

    day_headers = build_365_day_headers(year)
    wknd_hdr_fill = PatternFill("solid", fgColor="B88B00")
    wkdy_hdr_fill = PatternFill("solid", fgColor="1E8FBC")
    wknd_col_fill = PatternFill("solid", fgColor="FFF9E6")
    for di, dh in enumerate(day_headers):
        col = 9 + di
        col_l = get_column_letter(col)
        ws_d.cell(5, col, f'="W"&WEEKNUM({col_l}6,21)')
        dc = ws_d.cell(6, col, f"=DATE($B$3,1,1)+{di}" if di > 0 else "=DATE($B$3,1,1)")
        dc.number_format = "d-mmm"
        dc.fill = wknd_hdr_fill if dh["is_yemen_weekend"] else wkdy_hdr_fill
        dc.font = Font(bold=True, color="FFFFFF", size=8)
        ws_d.cell(7, col, f'=TEXT({col_l}6,"ddd")')

    last_day_col = get_column_letter(9 + len(day_headers) - 1)
    for idx in range(19):
        r = 8 + idx
        br = 7 + idx
        ws_d.cell(r, 1, f"='Budget Breakdown'!A{br}")
        ws_d.cell(r, 2, f'=IF(\'Budget Breakdown\'!B{br}="","",\'Budget Breakdown\'!B{br})')
        ws_d.cell(r, 3, f'=IF(\'Budget Breakdown\'!C{br}="","",\'Budget Breakdown\'!C{br})')
        ws_d.cell(r, 4, f'=IF(\'Budget Breakdown\'!S{br}="",0,\'Budget Breakdown\'!S{br})')
        ws_d.cell(r, 5, f"=SUM(I{r}:{last_day_col}{r})")
        ws_d.cell(r, 6, f"=E{r}/1000")
        ws_d.cell(r, 7, f"=F{r}*D{r}")
        ws_d.cell(r, 8, f'=COUNTIF(I{r}:{last_day_col}{r},">0")')
        fac_id = rows_src[idx]["facility_id"] if idx < len(rows_src) else None
        for di, dh in enumerate(day_headers):
            col = 9 + di
            cell = ws_d.cell(r, col)
            if dh["is_yemen_weekend"]:
                cell.fill = wknd_col_fill
            if fac_id is not None:
                qty = del_by_fac_date.get((int(fac_id), dh["iso_date"]), 0)
                if qty > 0:
                    cell.value = qty

    ws_d.cell(27, 1, "DAILY TOTAL (All Active Health Facilities — Liters)")
    for ci, col_l in ((5, "E"), (6, "F"), (7, "G"), (8, "H")):
        ws_d.cell(27, ci, f"=SUM({col_l}8:{col_l}26)")
    for di in range(len(day_headers)):
        col = 9 + di
        col_l = get_column_letter(col)
        ws_d.cell(27, col, f"=SUM({col_l}8:{col_l}26)")
    ws_d.freeze_panes = "I8"

    # 4. Year Calendar
    _write_yemen_year_calendar_sheet(wb, year, "'Daily Delivery Log'!$B$3")

    # 5. Periodic Reports
    ws_pr = wb.create_sheet("Periodic Reports")
    _apply_v9_banner(
        ws_pr,
        "PERIODIC DELIVERY REPORTS — MONTHLY, QUARTERLY & ANNUAL (AUTO-LINKED)",
        "Automated Rollup from 365-Day 'Daily Delivery Log' Matrix | Year follows cell B3 in Daily Delivery Log",
        7,
        brand_hex,
    )
    ws_pr["A4"] = "1. MONTHLY DELIVERY SUMMARY (ALL 12 MONTHS)"
    pr_headers = ["Month", "Active\nDays", "Delivered\nLiters", "Delivered\nm3", "Est. Value\n(USD)*", "Share of\nAnnual %", "Target\nLiters/Mo"]
    for ci, h in enumerate(pr_headers, start=1):
        c = ws_pr.cell(5, ci, h)
        c.fill = PatternFill("solid", fgColor="1E8FBC")
        c.font = Font(bold=True, color="FFFFFF", size=9)
    for m in range(1, 13):
        r = 5 + m
        ws_pr.cell(r, 1, f'=TEXT(DATE(\'Daily Delivery Log\'!$B$3,{m},1),"mmmm yyyy")')
        ws_pr.cell(r, 2, f'=COUNTIFS(\'Daily Delivery Log\'!$I$6:${last_day_col}$6,">="&DATE(\'Daily Delivery Log\'!$B$3,{m},1),\'Daily Delivery Log\'!$I$6:${last_day_col}$6,"<="&EOMONTH(DATE(\'Daily Delivery Log\'!$B$3,{m},1),0),\'Daily Delivery Log\'!$I$27:${last_day_col}$27,">0")')
        ws_pr.cell(r, 3, f'=SUMIFS(\'Daily Delivery Log\'!$I$27:${last_day_col}$27,\'Daily Delivery Log\'!$I$6:${last_day_col}$6,">="&DATE(\'Daily Delivery Log\'!$B$3,{m},1),\'Daily Delivery Log\'!$I$6:${last_day_col}$6,"<="&EOMONTH(DATE(\'Daily Delivery Log\'!$B$3,{m},1),0))')
        ws_pr.cell(r, 4, f"=C{r}/1000")
        ws_pr.cell(r, 5, f"=IF('Daily Delivery Log'!$F$27=0,0,D{r}*('Daily Delivery Log'!$G$27/'Daily Delivery Log'!$F$27))")
        ws_pr.cell(r, 6, f"=IF($C$18=0,0,C{r}/$C$18)")
        ws_pr.cell(r, 7, "=SUM('Budget Breakdown'!$D$7:$D$25)")
    ws_pr.cell(18, 1, "ANNUAL TOTAL")
    for ci, col_l in ((2, "B"), (3, "C"), (4, "D"), (5, "E"), (6, "F"), (7, "G")):
        ws_pr.cell(18, ci, f"=SUM({col_l}6:{col_l}17)")

    # 6. UNICEF LTA Rates (Ref) — Protected / Read-Only
    ws_lta = wb.create_sheet("UNICEF LTA Rates (Ref)")
    _apply_v9_banner(
        ws_lta,
        f"{org_title} — LOCKED UNICEF LTA RATE TABLE (LRPS-9176019)",
        f"Source: Annex D - BAFO {org_title} (Pages 1 & 2) | PROTECTED / READ-ONLY — All 6 Hubs / Field Offices (28 Destinations)",
        8,
        brand_hex,
    )
    lta_headers = ["Hub / FO", "#", "Destination", "Cost of water\n(USD / m3)", "1 KM Asphalt\n(USD)", "1 KM Non Asphalt\n(USD)", "1 KM Pumpy\n(USD)", "Lookup Key\n(Dropdown Label)"]
    for ci, h in enumerate(lta_headers, start=1):
        c = ws_lta.cell(4, ci, h)
        c.fill = PatternFill("solid", fgColor="B88B00" if ci == 8 else "1B54B2")
        c.font = Font(bold=True, color="FFFFFF", size=9)
    hub_counter: dict[str, int] = {}
    for idx, lr in enumerate(lta_rows[:28]):
        r = 5 + idx
        hub = str(lr["hub_fo"])
        hub_counter[hub] = hub_counter.get(hub, 0) + 1
        ws_lta.cell(r, 1, hub)
        ws_lta.cell(r, 2, hub_counter[hub])
        ws_lta.cell(r, 3, str(lr["destination"]))
        ws_lta.cell(r, 4, float(lr["water_cost_m3"]))
        ws_lta.cell(r, 5, float(lr["asphalt_km_rate"]))
        ws_lta.cell(r, 6, float(lr["non_asphalt_km_rate"]))
        ws_lta.cell(r, 7, float(lr["pumpy_km_rate"]))
        ws_lta.cell(r, 8, f'=A{r}&" | "&C{r}')
    ws_lta.protection.sheet = True

    if include_extended_sheets:
        _append_extended_entity_sheets(
            wb,
            tenant_db,
            tenant_id=str(tenant.get("tenant_id") or tenant.get("id") or "tenant"),
            actor=actor,
            role=role,
            client_id=bound_cid,
            brand_hex=brand_hex,
        )

    buf = io.BytesIO()
    wb.save(buf)
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    suffix = "Client_Expanded" if include_extended_sheets else "Client_Water_Trucking_Budget_Breakdown_v9_3"
    return f"{slug}_{suffix}_{year}.xlsx", buf.getvalue()


def export_subcontractor_v1_exact_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    year: int = 2026,
    subcontractor_id: Optional[str] = None,
    include_extended_sheets: bool = False,
) -> tuple[str, bytes]:
    """
    Exports an exact WAC Subcontractor v1/v1_2 6-sheet .xlsx workbook preserving exact
    sheet hierarchy and live Excel formulas with ZERO client LTA rates or gross margins.
    """
    from auth import normalize_role
    import workbooks_service as wb_svc

    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "subcontractor_portal"):
        raise ServiceError(403, f"Role '{role}' cannot export Subcontractor v1 workbook.")

    wb_svc.ensure_workbooks_schema(tenant_db)
    bound_sid = str(actor.get("subcontractor_id")) if role == "subcontractor_portal" else subcontractor_id
    if bound_sid:
        rate_lines = tenant_db.fetch_all(
            "SELECT * FROM subcontractor_rate_lines WHERE subcontractor_id = :sid AND deleted_at IS NULL ORDER BY id",
            {"sid": bound_sid},
        )
        waybills = tenant_db.fetch_all(
            "SELECT * FROM waybill_trip_logs WHERE subcontractor_id = :sid AND deleted_at IS NULL ORDER BY delivery_date DESC",
            {"sid": bound_sid},
        )
    else:
        rate_lines = tenant_db.fetch_all("SELECT * FROM subcontractor_rate_lines WHERE deleted_at IS NULL ORDER BY id")
        waybills = tenant_db.fetch_all("SELECT * FROM waybill_trip_logs WHERE deleted_at IS NULL ORDER BY delivery_date DESC")

    dels = tenant_db.fetch_all(
        "SELECT facility_id, delivery_date, qty_liters, subcontractor_id FROM daily_deliveries WHERE deleted_at IS NULL"
    )
    del_by_fac_date: dict[tuple[int, str], int] = {}
    for d in dels:
        if bound_sid and str(d.get("subcontractor_id") or "") != bound_sid:
            continue
        fid = int(d["facility_id"])
        dt_str = str(d["delivery_date"])[:10]
        del_by_fac_date[(fid, dt_str)] = del_by_fac_date.get((fid, dt_str), 0) + int(d["qty_liters"] or 0)

    org_title = str(tenant.get("org_name") or tenant.get("slug") or "WTS").upper()
    brand_hex = str(tenant.get("primary_color") or "1B54B2").lstrip("#")
    wb = openpyxl.Workbook()

    # 1. Executive Dashboard (External Subcontractor Copy — Client Rates Excluded)
    ws_exec = wb.active
    ws_exec.title = "Executive Dashboard"
    _apply_v9_banner(
        ws_exec,
        f"{org_title} × SUBCONTRACTOR — WATER TRUCKING OPERATIONS DASHBOARD",
        "Subcontractor Execution & Payable Tracker | External Subcontractor Copy — Client Rates Excluded",
        12,
        brand_hex,
    )
    sub_kpis = [
        ("A4", "CONTRACTED PAYABLE (USD)", "A5", "=SUM('Subcontractor Rate Card'!Q7:Q25)", "A6", "Total approved subcontractor budget"),
        ("D4", "EARNED TO DATE (USD)", "D5", "=SUM('Daily Delivery Log'!G8:G26)", "D6", "Based on logged deliveries × agreed rate"),
        ("G4", "REMAINING BALANCE (USD)", "G5", "=A5-D5", "G6", "Unfulfilled contract value"),
        ("J4", "BUDGET UTILIZATION (%)", "J5", "=IF(A5=0,0,D5/A5)", "J6", "Earned USD / Contracted Payable"),
        ("A8", "ASSIGNED VOLUME (LITERS)", "A9", "=SUM('Subcontractor Rate Card'!F7:F25)", "A10", "Total contracted liters (all HFs)"),
        ("D8", "DELIVERED VOLUME (LITERS)", "D9", "=SUM('Daily Delivery Log'!E8:E26)", "D10", "Total delivered from 365-day log"),
        ("G8", "REMAINING VOLUME (LITERS)", "G9", "=A9-D9", "G10", "Liters pending delivery"),
        ("J8", "DELIVERY COMPLETION (%)", "J9", "=IF(A9=0,0,D9/A9)", "J10", "Delivered L / Assigned L"),
    ]
    for h_ref, h_txt, v_ref, formula, s_ref, s_txt in sub_kpis:
        ws_exec[h_ref] = h_txt
        ws_exec[v_ref] = formula
        ws_exec[s_ref] = s_txt

    ws_exec["A12"] = "SUBCONTRACTOR DELIVERY & PAYABLE SUMMARY BY HEALTH FACILITY"
    for ci, h in enumerate(["#", "Health Facility", "Governorate / Area", "Assigned\nLiters", "Delivered\nLiters", "Remaining\nLiters", "Delivery\n%", "Agreed Rate\n(USD/m3)", "Contracted\nUSD", "Earned\nUSD", "Balance\nUSD", "Status"], start=1):
        ws_exec.cell(13, ci, h)
    active_count = max(1, min(len(rate_lines), 19))
    for i in range(active_count):
        er = 14 + i
        sr = 7 + i
        dr = 8 + i
        ws_exec.cell(er, 1, f"='Subcontractor Rate Card'!A{sr}")
        ws_exec.cell(er, 2, f"='Subcontractor Rate Card'!B{sr}")
        ws_exec.cell(er, 3, f"='Subcontractor Rate Card'!C{sr}")
        ws_exec.cell(er, 4, f"='Subcontractor Rate Card'!F{sr}")
        ws_exec.cell(er, 5, f"='Daily Delivery Log'!E{dr}")
        ws_exec.cell(er, 6, f"=D{er}-E{er}")
        ws_exec.cell(er, 7, f"=IF(D{er}=0,0,E{er}/D{er})")
        ws_exec.cell(er, 8, f"='Subcontractor Rate Card'!N{sr}")
        ws_exec.cell(er, 9, f"='Subcontractor Rate Card'!Q{sr}")
        ws_exec.cell(er, 10, f"='Daily Delivery Log'!G{dr}")
        ws_exec.cell(er, 11, f"=I{er}-J{er}")
        ws_exec.cell(er, 12, f'=IF(G{er}>=1,"Completed",IF(G{er}>0,"In Progress","Pending"))')

    # 2. Subcontractor Rate Card
    ws_rc = wb.create_sheet("Subcontractor Rate Card")
    _apply_v9_banner(
        ws_rc,
        "SUBCONTRACTOR RATE CARD & CONTRACTED ASSIGNMENT SCHEDULE",
        "Subcontracting Agreement | Enter Agreed Subcontractor Rates in Gold Cells (Client LTA Rates Not Included)",
        17,
        brand_hex,
    )
    ws_rc["A3"] = "SUB:"
    ws_rc["B3"] = "Subcontractor Name:"
    ws_rc["G3"] = "VENDOR INPUT (Sky Blue): Locations, Liters, Months, Water & Road Rates"
    ws_rc["M3"] = "AUTO-CALCULATED: Total Rate (USD/m3), USD/Liter & Payable Totals"
    rc_headers = [
        "#", "Health Facility /\nDelivery Location (Vendor Input)", "Governorate /\nArea (Vendor Input)",
        "Liters / Mo", "m3 / Mo", "Total Liters", "Duration\n(Months)",
        "Water Cost\n(USD/m3)", "Asphalt\n(USD/KM)", "Non Asp.\n(USD/KM)", "Pumpy\n(USD/KM)",
        "KM\nAsphalt", "KM Non /\nPumpy", "Total Rate\n(USD/m3)", "Unit Rate\n(USD/Liter)",
        "Monthly\nPayable (USD)", "Total Contract\nPayable (USD)",
    ]
    for ci, h in enumerate(rc_headers, start=1):
        c = ws_rc.cell(6, ci, h)
        c.fill = PatternFill("solid", fgColor="B88B00" if 8 <= ci <= 13 else "1E6C9E")
        c.font = Font(bold=True, color="FFFFFF", size=9)

    for idx in range(19):
        r = 7 + idx
        rl = rate_lines[idx] if idx < len(rate_lines) else None
        if rl:
            ws_rc.cell(r, 1, idx + 1)
            ws_rc.cell(r, 2, rl.get("facility_name") or "")
            ws_rc.cell(r, 3, rl.get("governorate_area") or "")
            ws_rc.cell(r, 4, int(rl.get("assigned_monthly_liters") or 0))
            ws_rc.cell(r, 7, int(rl.get("duration_months") or 3))
            ws_rc.cell(r, 8, float(rl.get("water_rate_usd_m3") or 0))
            ws_rc.cell(r, 9, float(rl.get("asphalt_rate_usd_km") or 0))
            ws_rc.cell(r, 10, float(rl.get("non_asphalt_rate_usd_km") or 0))
            ws_rc.cell(r, 11, float(rl.get("pumpy_rate_usd_km") or 0))
            ws_rc.cell(r, 12, float(rl.get("km_asphalt") or 0))
            ws_rc.cell(r, 13, float(rl.get("km_non_asphalt") or 0) + float(rl.get("km_pumpy") or 0))
        else:
            ws_rc.cell(r, 12, 0)
            ws_rc.cell(r, 13, 0)
        ws_rc.cell(r, 5, f'=IF(D{r}="","",D{r}/1000)')
        ws_rc.cell(r, 6, f'=IF(OR(D{r}="",G{r}=""),"",D{r}*G{r})')
        ws_rc.cell(r, 14, f'=IF(B{r}="","",H{r}+(L{r}*I{r})+(M{r}*J{r}))')
        ws_rc.cell(r, 15, f'=IF(N{r}="","",N{r}/1000)')
        ws_rc.cell(r, 16, f'=IF(OR(E{r}="",N{r}=""),"",E{r}*N{r})')
        ws_rc.cell(r, 17, f'=IF(OR(P{r}="",G{r}=""),"",P{r}*G{r})')
    ws_rc.cell(26, 2, "TOTAL (All Assigned Health Facilities)")
    for ci, col_l in ((4, "D"), (5, "E"), (6, "F"), (16, "P"), (17, "Q")):
        ws_rc.cell(26, ci, f"=SUM({col_l}7:{col_l}25)")
    ws_rc.freeze_panes = "D7"

    # 3. Daily Delivery Log (365-Day Matrix linked to Subcontractor Rate Card)
    ws_d = wb.create_sheet("Daily Delivery Log")
    _apply_v9_banner(
        ws_d,
        "SUBCONTRACTOR DAILY DELIVERY LOG — FULL 365-DAY MATRIX (QTY DELIVERED IN LITERS)",
        "Enter daily Qty Delivered (Liters) under Day 1-365 | Feeds Dashboard & Periodic Reports",
        20,
        brand_hex,
    )
    ws_d["A3"] = "YEAR:"
    ws_d["B3"] = int(year)
    day_headers = build_365_day_headers(year)
    for di, dh in enumerate(day_headers):
        col = 9 + di
        col_l = get_column_letter(col)
        ws_d.cell(5, col, f'="W"&WEEKNUM({col_l}6,21)')
        dc = ws_d.cell(6, col, f"=DATE($B$3,1,1)+{di}" if di > 0 else "=DATE($B$3,1,1)")
        dc.number_format = "d-mmm"
        ws_d.cell(7, col, f'=TEXT({col_l}6,"ddd")')
    last_day_col = get_column_letter(9 + len(day_headers) - 1)
    for idx in range(19):
        r = 8 + idx
        sr = 7 + idx
        ws_d.cell(r, 1, f"='Subcontractor Rate Card'!A{sr}")
        ws_d.cell(r, 2, f'=IF(\'Subcontractor Rate Card\'!B{sr}="","",\'Subcontractor Rate Card\'!B{sr})')
        ws_d.cell(r, 3, f'=IF(\'Subcontractor Rate Card\'!C{sr}="","",\'Subcontractor Rate Card\'!C{sr})')
        ws_d.cell(r, 4, f'=IF(\'Subcontractor Rate Card\'!N{sr}="",0,\'Subcontractor Rate Card\'!N{sr})')
        ws_d.cell(r, 5, f"=SUM(I{r}:{last_day_col}{r})")
        ws_d.cell(r, 6, f"=E{r}/1000")
        ws_d.cell(r, 7, f"=F{r}*D{r}")
        ws_d.cell(r, 8, f'=COUNTIF(I{r}:{last_day_col}{r},">0")')
        fac_id = rate_lines[idx].get("facility_id") if idx < len(rate_lines) else None
        if fac_id is not None:
            for di, dh in enumerate(day_headers):
                qty = del_by_fac_date.get((int(fac_id), dh["iso_date"]), 0)
                if qty > 0:
                    ws_d.cell(r, 9 + di, qty)
    ws_d.cell(27, 1, "DAILY TOTAL (All Active Health Facilities — Liters)")
    for ci, col_l in ((5, "E"), (6, "F"), (7, "G"), (8, "H")):
        ws_d.cell(27, ci, f"=SUM({col_l}8:{col_l}26)")
    for di in range(len(day_headers)):
        col = 9 + di
        col_l = get_column_letter(col)
        ws_d.cell(27, col, f"=SUM({col_l}8:{col_l}26)")
    ws_d.freeze_panes = "I8"

    # 4. Periodic Reports
    ws_pr = wb.create_sheet("Periodic Reports")
    _apply_v9_banner(
        ws_pr,
        "SUBCONTRACTOR MONTHLY DELIVERY & PAYABLE REPORT",
        "Automated Rollup from 365-Day 'Daily Delivery Log' | Use for Monthly Subcontractor Payment Certificates",
        7,
        brand_hex,
    )
    ws_pr["A4"] = "1. MONTHLY DELIVERY & PAYABLE SUMMARY (ALL 12 MONTHS)"
    for ci, h in enumerate(["Month", "Active\nDays", "Delivered\nLiters", "Delivered\nm3", "Est. Payable\n(USD)", "Share of\nAnnual %", "Target\nLiters/Mo"], start=1):
        ws_pr.cell(5, ci, h)
    for m in range(1, 13):
        r = 5 + m
        ws_pr.cell(r, 1, f'=TEXT(DATE(\'Daily Delivery Log\'!$B$3,{m},1),"mmmm yyyy")')
        ws_pr.cell(r, 2, f'=COUNTIFS(\'Daily Delivery Log\'!$I$6:${last_day_col}$6,">="&DATE(\'Daily Delivery Log\'!$B$3,{m},1),\'Daily Delivery Log\'!$I$6:${last_day_col}$6,"<="&EOMONTH(DATE(\'Daily Delivery Log\'!$B$3,{m},1),0),\'Daily Delivery Log\'!$I$27:${last_day_col}$27,">0")')
        ws_pr.cell(r, 3, f'=SUMIFS(\'Daily Delivery Log\'!$I$27:${last_day_col}$27,\'Daily Delivery Log\'!$I$6:${last_day_col}$6,">="&DATE(\'Daily Delivery Log\'!$B$3,{m},1),\'Daily Delivery Log\'!$I$6:${last_day_col}$6,"<="&EOMONTH(DATE(\'Daily Delivery Log\'!$B$3,{m},1),0))')
        ws_pr.cell(r, 4, f"=C{r}/1000")
        ws_pr.cell(r, 5, f"=IF('Daily Delivery Log'!$F$27=0,0,D{r}*('Daily Delivery Log'!$G$27/'Daily Delivery Log'!$F$27))")
        ws_pr.cell(r, 6, f"=IF($C$18=0,0,C{r}/$C$18)")
        ws_pr.cell(r, 7, "=SUM('Subcontractor Rate Card'!$D$7:$D$25)")
    ws_pr.cell(18, 1, "ANNUAL TOTAL")
    for ci, col_l in ((2, "B"), (3, "C"), (4, "D"), (5, "E"), (6, "F"), (7, "G")):
        ws_pr.cell(18, ci, f"=SUM({col_l}6:{col_l}17)")

    # 5. Waybill & Trip Log
    ws_wb = wb.create_sheet("Waybill & Trip Log")
    _apply_v9_banner(
        ws_wb,
        "SUBCONTRACTOR WAYBILL & TRIP COMPLIANCE LOG",
        "Delivery Note, Tanker Plate, Chlorine FRC (0.2-0.5 mg/L), Cleanliness & Receiver Sign-Off",
        10,
        brand_hex,
    )
    for ci, h in enumerate(["Delivery Date", "Waybill / DN No", "Health Facility", "Truck Plate", "Driver", "Qty (Liters)", "FRC (mg/L)", "Tanker Clean", "Receiver Sign", "Remarks"], start=1):
        ws_wb.cell(4, ci, h)
    for idx, w in enumerate(waybills, start=5):
        ws_wb.cell(idx, 1, str(w.get("delivery_date") or ""))
        ws_wb.cell(idx, 2, str(w.get("waybill_dn_no") or ""))
        ws_wb.cell(idx, 3, str(w.get("facility_name") or ""))
        ws_wb.cell(idx, 4, str(w.get("truck_plate") or ""))
        ws_wb.cell(idx, 5, str(w.get("driver_name_phone") or ""))
        ws_wb.cell(idx, 6, int(w.get("qty_delivered_liters") or 0))
        ws_wb.cell(idx, 7, w.get("frc_chlorine_mg_l"))
        ws_wb.cell(idx, 8, "Yes" if w.get("tanker_clean") else "No")
        ws_wb.cell(idx, 9, str(w.get("receiver_sign_status") or "Pending"))
        ws_wb.cell(idx, 10, str(w.get("remarks") or ""))

    # 6. Year Calendar
    _write_yemen_year_calendar_sheet(wb, year, "'Daily Delivery Log'!$B$3")

    if include_extended_sheets:
        _append_extended_entity_sheets(
            wb,
            tenant_db,
            tenant_id=str(tenant.get("tenant_id") or tenant.get("id") or "tenant"),
            actor=actor,
            role=role,
            client_id=None,
            brand_hex=brand_hex,
        )

    buf = io.BytesIO()
    wb.save(buf)
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    suffix = "Subcontractor_Expanded" if include_extended_sheets else "Subcontractor_Water_Trucking_Template_v1_2"
    return f"{slug}_{suffix}_{year}.xlsx", buf.getvalue()


def export_canonical_workbook(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    scope: str = "client",
    year: int = 2026,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    include_extended: bool = True,
) -> tuple[str, bytes]:
    """
    ONE canonical workbook export pipeline for Client, Subcontractor, or Full Tenant Workbook.
    Enforces strict per-portal RBAC:
      - client_portal -> scope='client' only (403 on 'subcontractor' or 'full')
      - subcontractor_portal -> scope='subcontractor' only (403 on 'client' or 'full')
      - vendor_admin -> 'client', 'subcontractor', or 'full' (Client + Subcontractor + HFs + Sources)
      - beneficiary_portal -> 'beneficiary_portal' redacted receipt log
    """
    from auth import normalize_role

    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    clean_scope = str(scope or "client").strip().lower()
    if clean_scope not in ("client", "subcontractor", "full", "beneficiary"):
        raise ServiceError(400, f"Invalid workbook export scope '{clean_scope}'. Expected client, subcontractor, or full.")

    if role == "client_portal":
        if clean_scope != "client":
            raise ServiceError(403, "Client Portal can only export the Client canonical workbook.")
        return export_who_v9_exact_workbook(
            tenant_db,
            tenant,
            actor=actor,
            year=year,
            client_id=str(actor.get("client_id") or "") or client_id,
            include_extended_sheets=include_extended,
        )

    if role == "subcontractor_portal":
        if clean_scope != "subcontractor":
            raise ServiceError(403, "Subcontractor Portal can only export the Subcontractor canonical workbook.")
        return export_subcontractor_v1_exact_workbook(
            tenant_db,
            tenant,
            actor=actor,
            year=year,
            subcontractor_id=str(actor.get("subcontractor_id") or "") or subcontractor_id,
            include_extended_sheets=include_extended,
        )

    if role == "beneficiary_portal":
        if clean_scope not in ("beneficiary", "client"):
            raise ServiceError(403, "Beneficiary Portal can only export its scoped Beneficiary Receipt Log.")
        return export_adapter_workbook(
            tenant_db,
            tenant,
            actor=actor,
            profile="beneficiary_portal",
            year=year,
            beneficiary_id=int(actor["beneficiary_id"]) if actor.get("beneficiary_id") is not None else None,
        )

    if role != "vendor_admin":
        raise ServiceError(403, f"Role '{role}' cannot export canonical workbooks.")

    if clean_scope == "client":
        return export_who_v9_exact_workbook(
            tenant_db,
            tenant,
            actor=actor,
            year=year,
            client_id=client_id,
            include_extended_sheets=include_extended,
        )
    if clean_scope == "subcontractor":
        return export_subcontractor_v1_exact_workbook(
            tenant_db,
            tenant,
            actor=actor,
            year=year,
            subcontractor_id=subcontractor_id,
            include_extended_sheets=include_extended,
        )
    if clean_scope == "beneficiary":
        return export_adapter_workbook(
            tenant_db,
            tenant,
            actor=actor,
            profile="beneficiary_portal",
            year=year,
        )

    # scope == "full": build exact Client Workbook + append Subcontractor Rate Card, Waybill & Trip Log,
    # Beneficiaries & HFs, and Water Sources inside ONE formula-live workbook.
    _, client_bytes = export_who_v9_exact_workbook(
        tenant_db,
        tenant,
        actor=actor,
        year=year,
        client_id=client_id,
        include_extended_sheets=False,
    )
    _, sub_bytes = export_subcontractor_v1_exact_workbook(
        tenant_db,
        tenant,
        actor=actor,
        year=year,
        subcontractor_id=subcontractor_id,
        include_extended_sheets=False,
    )
    wb_full = openpyxl.load_workbook(io.BytesIO(client_bytes), data_only=False)
    wb_sub = openpyxl.load_workbook(io.BytesIO(sub_bytes), data_only=False)
    for extra_name in ("Subcontractor Rate Card", "Waybill & Trip Log"):
        if extra_name in wb_sub.sheetnames and extra_name not in wb_full.sheetnames:
            src_ws = wb_sub[extra_name]
            dst_ws = wb_full.create_sheet(extra_name)
            for row in src_ws.iter_rows():
                for cell in row:
                    dst_ws.cell(cell.row, cell.column, cell.value)
            dst_ws.freeze_panes = src_ws.freeze_panes

    if include_extended:
        _append_extended_entity_sheets(
            wb_full,
            tenant_db,
            tenant_id=str(tenant.get("tenant_id") or tenant.get("id") or "tenant"),
            actor=actor,
            role=role,
            client_id=client_id,
            brand_hex=str(tenant.get("primary_color") or "1B54B2").lstrip("#"),
        )

    out_buf = io.BytesIO()
    wb_full.save(out_buf)
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    return f"{slug}_Full_Tenant_Workbook_{year}.xlsx", out_buf.getvalue()



