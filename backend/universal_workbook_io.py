"""
Universal Multi-Format Workbook Engine:
- Universal .xlsx & .csv dry-run preview & atomic import with EN/AR synonym + fuzzy column matching,
  safe skipping of unmatched sheets/columns, interactive column override mapping, locked reference
  rate protection, and zero-orphan entity binding.
- UTF-8 with BOM .csv export (Arabic-safe in Microsoft Excel) with strict per-portal RBAC.
- Branded RTL/LTR print-ready .pdf export using fpdf2 + DejaVuSans + Arabic shaping, stamped
  with the active tenant's real name, color, and scope.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Mapping, Optional

from db_adapter import DBAdapter, ServiceError

# ---------------------------------------------------------------------------
# EN / AR Synonym & Fuzzy Matching Registry
# ---------------------------------------------------------------------------

SHEET_TARGET_SYNONYMS: dict[str, list[str]] = {
    "budget_breakdown": [
        "budget breakdown", "budget", "client budget", "facilities & budget", "facilities and budget",
        "تفصيل الميزانية", "الميزانية", "جدول الموازنة",
    ],
    "subcontractor_rate_card": [
        "subcontractor rate card", "rate card", "subcontractor rates", "vendor rates", "contractor rates",
        "بطاقة أسعار المقاول الفرعي", "بطاقة أسعار المقاول", "أسعار المقاول", "بطاقة الأسعار",
    ],
    "daily_delivery_log": [
        "daily delivery log 365", "daily delivery log", "365-day matrix", "365-day delivery matrix",
        "delivery log", "daily deliveries", "deliveries",
        "سجل التسليم اليومي 365", "سجل التسليم اليومي", "التسليم اليومي", "التوريدات اليومية",
    ],
    "waybill_trip_log": [
        "waybill & trip log", "waybill and trip log", "waybill & frc log", "frc log",
        "waybill & frc compliance", "waybills", "trip log", "dispatches",
        "سجل البوالص والرحلات", "سجل البوالص", "البوالص والرحلات", "الرحلات",
    ],
    "beneficiaries_hf": [
        "beneficiaries & hfs", "beneficiaries and hfs", "beneficiaries", "health facilities",
        "hf registry", "sites",
        "المستفيدون والمرافق الصحية", "المستفيدون", "المرافق الصحية",
    ],
    "water_sources": [
        "water sources", "sources", "wells", "boreholes",
        "مصادر المياه", "الآبار", "مصادر",
    ],
    "unicef_lta_rates": [
        "client contract rate card", "contract rate card",
        "unicef lta rates (ref)", "unicef lta rates", "reference lta rates", "lta rates", "lrps-9176019",
        "بطاقة أسعار العقد", "أسعار العقد", "أسعار العقود",
        "أسعار lta المرجعية", "الأسعار المرجعية",
    ],
}

DERIVED_AUTO_SHEET_SYNONYMS: list[str] = [
    "executive dashboard", "periodic reports", "periodic report", "year calendar",
    "annual calendar", "dashboard", "summary",
    "لوحة التحكم التنفيذية", "التقارير الدورية", "التقويم السنوي", "ملخص تنفيذي",
]

EDITABLE_TARGET_ENTITIES: tuple[str, ...] = (
    "water_sources",
    "beneficiaries_hf",
    "budget_breakdown",
    "subcontractor_rate_card",
    "daily_delivery_log",
    "waybill_trip_log",
)

INDEX_COLUMN_HEADERS: set[str] = {
    "#", "no", "no.", "sr", "sr.", "sr no", "sr. no.", "s/n", "sn", "row",
    "id", "index", "idx", "item no", "item #", "م", "الرقم", "تسلسل", "ر.ت",
}

NON_DATA_PREFIXES: tuple[str, ...] = (
    "*", "note:", "*note", "ملاحظة", "ملاحظات",
    "total", "grand total", "sub-total", "subtotal", "daily total", "annual total",
    "الإجمالي", "المجموع", "ملخص", "[enter ",
)

CALCULATED_SKIP_TOKENS: set[str] = {
    "lta_rate", "lta_rate_ref", "total_rate", "total_rate_usd_m3", "unit_rate",
    "unit_rate_usd_liter", "monthly_cost", "monthly_cost_usd", "total_period_cost",
    "total_period_cost_usd", "monthly_payable", "monthly_payable_usd",
    "total_contract_payable", "total_contract_payable_usd", "m3_mo", "m3_mo_auto",
    "total_liter", "total_liters", "total_m3",
}

COLUMN_SYNONYMS: dict[str, dict[str, list[str]]] = {
    "budget_breakdown": {
        "facility_name": [
            "facility_name", "health_facility", "items_description_health_facility",
            "health_facility_who", "facility", "site_name", "hf_name",
            "المرفق الصحي", "اسم المرفق", "المرفق",
        ],
        "client_name": ["client_name", "client", "العميل", "اسم العميل"],
        "hub_destination": [
            "hub_destination", "hub_dest", "hub_destination_dropdown",
            "lookup_key", "destination", "governorate", "المركز والوجهة", "الوجهة", "المحافظة",
        ],
        "monthly_liters": [
            "monthly_liters", "liter_mo", "liters_mo", "target_monthly_liters",
            "qty_monthly", "لتر شهريا", "لتر شهرياً", "الكمية الشهرية", "الكمية الشهرية باللتر",
        ],
        "duration_months": ["duration_months", "duration", "months", "المدة", "المدة بالأشهر", "الأشهر"],
        "km_asphalt": ["km_asphalt", "asphalt_km", "كم إسفلت", "كم اسفلت"],
        "km_non_asphalt": ["km_non_asphalt", "km_non_asp", "non_asphalt_km", "non_asp_km", "كم غير معبد"],
        "km_pumpy": ["km_pumpy", "pumpy_km", "rough_km", "كم وعر"],
    },
    "subcontractor_rate_card": {
        "facility_name": [
            "facility_name", "health_facility", "delivery_location",
            "health_facility_delivery_location", "hf_name",
            "المرفق الصحي", "اسم المرفق",
        ],
        "subcontractor_name": [
            "subcontractor_name", "subcontractor", "vendor_name", "contractor",
            "المقاول الفرعي", "اسم المقاول", "المقاول",
        ],
        "governorate_area": ["governorate_area", "governorate", "area", "destination", "المحافظة", "المنطقة"],
        "assigned_monthly_liters": [
            "assigned_monthly_liters", "liters_mo", "liter_mo", "monthly_liters",
            "لتر شهريا", "لتر شهرياً", "الكمية الشهرية",
        ],
        "duration_months": ["duration_months", "duration", "months", "المدة", "المدة بالأشهر", "الأشهر"],
        "water_rate_usd_m3": [
            "water_rate_usd_m3", "water_cost_usd_m3", "water_usd_m3",
            "water_cost", "water_rate", "سعر المياه", "تكلفة المياه",
        ],
        "asphalt_rate_usd_km": [
            "asphalt_rate_usd_km", "asphalt_usd_km", "asphalt_rate",
            "سعر كم إسفلت", "سعر الإسفلت",
        ],
        "non_asphalt_rate_usd_km": [
            "non_asphalt_rate_usd_km", "non_asphalt_usd_km", "non_asp_usd_km",
            "non_asphalt_rate", "سعر كم غير معبد",
        ],
        "pumpy_rate_usd_km": [
            "pumpy_rate_usd_km", "pumpy_usd_km", "pumpy_rate", "سعر كم وعر",
        ],
        "km_asphalt": ["km_asphalt", "asphalt_km", "كم إسفلت", "كم اسفلت"],
        "km_non_asphalt": ["km_non_asphalt", "km_non_pumpy", "km_non_asp", "non_asphalt_km", "كم غير معبد"],
        "km_pumpy": ["km_pumpy", "pumpy_km", "كم وعر"],
    },
    "daily_delivery_log": {
        "facility_name": ["facility_name", "health_facility", "hf_name", "site", "المرفق الصحي", "اسم المرفق"],
        "delivery_date": ["delivery_date", "date", "trip_date", "التاريخ", "تاريخ التسليم"],
        "qty_liters": ["qty_liters", "qty_delivered_liters", "liters", "delivered_liters", "الكمية", "الكمية باللتر", "المسلم باللتر"],
    },
    "waybill_trip_log": {
        "delivery_date": ["delivery_date", "date", "التاريخ", "تاريخ التسليم"],
        "waybill_dn_no": ["waybill_dn_no", "waybill_no", "waybill", "dn_no", "رقم البوليصة", "البوليصة"],
        "facility_name": ["facility_name", "health_facility", "hf_name", "المرفق الصحي", "اسم المرفق"],
        "truck_plate": ["truck_plate", "plate_no", "plate", "لوحة الصهريج", "رقم اللوحة"],
        "driver_name_phone": ["driver_name_phone", "driver", "driver_name", "السائق", "اسم السائق"],
        "qty_delivered_liters": ["qty_delivered_liters", "qty_liters", "liters", "الكمية باللتر", "الكمية"],
        "frc_chlorine_mg_l": ["frc_chlorine_mg_l", "frc", "chlorine", "frc_mg_l", "الكلور الحر", "الكلور"],
        "tanker_clean": ["tanker_clean", "clean", "النظافة"],
        "receiver_sign_status": ["receiver_sign_status", "receiver_sign", "pod_status", "توقيع المستلم"],
        "remarks": ["remarks", "notes", "ملاحظات"],
    },
    "beneficiaries_hf": {
        "hf_code": ["hf_code", "facility_code", "code", "رمز المرفق", "الرمز"],
        "hf_name": ["hf_name", "facility_name", "health_facility", "name", "اسم المرفق الصحي", "اسم المرفق"],
        "governorate": ["governorate", "gov", "المحافظة"],
        "district": ["district", "المديرية"],
        "hub_destination": ["hub_destination", "hub_dest", "lookup_key", "المركز والوجهة"],
        "focal_point_name": ["focal_point_name", "focal_point", "ضابط الاتصال", "اسم ضابط الاتصال"],
        "focal_point_phone": ["focal_point_phone", "phone", "هاتف ضابط الاتصال", "الهاتف"],
        "focal_point_email": ["focal_point_email", "email", "بريد ضابط الاتصال", "البريد"],
        "target_monthly_liters": ["target_monthly_liters", "monthly_liters", "liters_mo", "الكمية الشهرية باللتر", "الكمية الشهرية"],
        "duration_months": ["duration_months", "months", "المدة بالأشهر", "الأشهر"],
        "storage_tank_capacity_l": ["storage_tank_capacity_l", "tank_capacity_l", "سعة الخزان باللتر", "سعة الخزان"],
    },
    "water_sources": {
        "code": ["source_code", "code", "رمز المصدر", "الرمز"],
        "name": ["source_name", "name", "اسم مصدر المياه", "اسم المصدر"],
        "governorate": ["governorate", "gov", "المحافظة"],
        "district": ["district", "المديرية"],
        "authority_approval_no": ["authority_approval_no", "permit_no", "permit", "رقم تصريح الهيئة", "رقم التصريح"],
        "daily_capacity_m3": ["daily_capacity_m3", "capacity_m3", "capacity", "السعة اليومية", "السعة"],
        "cost_per_m3_usd": ["cost_per_m3_usd", "water_cost_m3", "cost_usd_m3", "تكلفة البئر", "التكلفة"],
        "is_backup": ["is_backup", "backup", "مصدر احتياطي", "احتياطي"],
        "owner_name": ["owner_name", "owner", "المالك", "المالك أو المشغل"],
        "owner_phone": ["owner_phone", "phone", "هاتف المالك", "الهاتف"],
        "approval_status": ["approval_status", "status", "الحالة"],
    },
    "unicef_lta_rates": {
        "hub_fo": ["hub_fo", "hub", "field_office", "المركز", "المكتب الميداني"],
        "destination": ["destination", "dest", "الوجهة", "المحافظة"],
        "water_cost_m3": [
            "cost_of_water_usd_m3", "cost_of_water", "water_cost_m3",
            "water_cost_usd_m3", "water_usd_m3", "water_cost", "سعر المياه", "تكلفة المياه",
        ],
        "asphalt_km_rate": [
            "1_km_asphalt_usd", "1_km_asphalt", "asphalt_km_rate",
            "asphalt_usd", "asphalt_usd_km", "سعر كم إسفلت",
        ],
        "non_asphalt_km_rate": [
            "1_km_non_asphalt_usd", "1_km_non_asphalt", "non_asphalt_km_rate",
            "non_asphalt_usd", "non_asphalt_usd_km", "سعر كم غير معبد",
        ],
        "pumpy_km_rate": [
            "1_km_pumpy_usd", "1_km_pumpy", "pumpy_km_rate",
            "pumpy_usd", "pumpy_usd_km", "سعر كم وعر",
        ],
        "lookup_key": ["lookup_key_dropdown_label", "lookup_key", "dropdown_label", "مفتاح البحث"],
        "lta_ref": ["lta_ref", "contract_ref", "contract_number", "reference", "مرجع العقد", "رقم العقد"],
        "valid_until": ["valid_until", "expiry_date", "valid_to", "صالح حتى", "تاريخ الانتهاء"],
    },
}

SHEET_WRITABLE_ROLES: dict[str, set[str]] = {
    "budget_breakdown": {"vendor_admin", "client_portal"},
    "subcontractor_rate_card": {"vendor_admin"},
    "daily_delivery_log": {"vendor_admin", "subcontractor_portal"},
    "waybill_trip_log": {"vendor_admin", "subcontractor_portal"},
    "beneficiaries_hf": {"vendor_admin", "client_portal"},
    "water_sources": {"vendor_admin"},
    "unicef_lta_rates": {"vendor_admin"},
    "reference_lta_locked": set(),
}

SHEET_READ_ROLES: dict[str, set[str]] = {
    "executive_dashboard": {"vendor_admin", "client_portal", "subcontractor_portal"},
    "budget_breakdown": {"vendor_admin", "client_portal"},
    "subcontractor_rate_card": {"vendor_admin", "subcontractor_portal"},
    "daily_delivery_log": {"vendor_admin", "client_portal", "subcontractor_portal"},
    "waybill_trip_log": {"vendor_admin", "subcontractor_portal", "beneficiary_portal"},
    "periodic_reports": {"vendor_admin", "client_portal", "subcontractor_portal"},
    "beneficiaries_hf": {"vendor_admin", "client_portal", "subcontractor_portal", "beneficiary_portal"},
    "water_sources": {"vendor_admin", "client_portal", "water_source_portal", "subcontractor_portal"},
}


def _norm_token(text: Any) -> str:
    s = str(text or "").strip().lower()
    s = s.replace("$", " usd ").replace("³", "3")
    s = re.sub(r"[\n\r\t]+", " ", s)
    s = re.sub(r"[^\w\u0600-\u06FF]+", "_", s)
    return s.strip("_")


INDEX_COLUMN_TOKENS: set[str] = {
    _norm_token(h) for h in INDEX_COLUMN_HEADERS if _norm_token(h)
} | {"", "no", "sr", "sn", "s_n", "sr_no", "row", "id", "index", "idx", "item_no", "م", "الرقم", "تسلسل"}


def _is_index_header(raw_header: Any) -> bool:
    raw_clean = str(raw_header or "").strip()
    if not raw_clean:
        return True
    low = raw_clean.lower()
    if low in INDEX_COLUMN_HEADERS:
        return True
    tok = _norm_token(raw_clean)
    return not tok or tok in INDEX_COLUMN_TOKENS or len(tok) < 2


def _is_non_data_label(val: Any) -> bool:
    s = str(val or "").strip()
    if not s:
        return True
    if len(s) > 120:
        return True
    low = s.lower()
    if low.startswith(NON_DATA_PREFIXES):
        return True
    if "enter agreed subcontractor rates" in low or "client unicef/who lta rates" in low:
        return True
    return False


def _is_pure_integer_label(val: Any) -> bool:
    s = str(val or "").strip()
    return bool(s) and bool(re.match(r"^\d+(?:\.0+)?$", s))


def _is_repeated_header_row(row: list[Any], headers: list[str]) -> bool:
    if not row or not headers:
        return False
    hits = 0
    for ci, h in enumerate(headers):
        if ci >= len(row):
            break
        nh = _norm_token(h)
        nc = _norm_token(row[ci])
        if nh and nc and len(nh) >= 3 and nh == nc:
            hits += 1
    return hits >= 2


def _col_letter_to_idx(col_letters: str) -> int:
    idx = 0
    for ch in col_letters.upper():
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def _hydrate_uncached_xlsx_formulas(
    content: bytes,
    sheets: dict[str, list[list[Any]]],
) -> dict[str, list[list[Any]]]:
    """
    Hydrates uncached openpyxl formulas (where data_only=True yields None) for:
    - =DATE($B$3,1,1) and =DATE($B$3,1,1)+N (365-day date headers)
    - =IF('Budget Breakdown'!B7="","",'Budget Breakdown'!B7) and ='Sheet'!B7 (linked HF names)
    - =TEXT(I6,"ddd") (weekday subheaders)
    """
    from datetime import date as _date, timedelta as _timedelta
    import openpyxl

    try:
        wb_f = openpyxl.load_workbook(io.BytesIO(content), data_only=False, read_only=True)
    except Exception:
        return sheets

    sheet_lookup = {k.strip().lower(): k for k in sheets.keys()}

    def _get_cell_val(sh_name: str, col_letters: str, row_1based: int) -> Any:
        real_key = sheet_lookup.get(sh_name.strip().lower())
        if not real_key:
            return None
        sh_rows = sheets.get(real_key) or []
        ri = row_1based - 1
        ci = _col_letter_to_idx(col_letters)
        if 0 <= ri < len(sh_rows) and 0 <= ci < len(sh_rows[ri]):
            return sh_rows[ri][ci]
        return None

    re_date = re.compile(
        r"^=\s*DATE\(\s*(?:\$?[A-Z]+\$?\d+|(\d{4}))\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\)(?:\s*\+\s*(\d+))?\s*$",
        re.IGNORECASE,
    )
    re_if_ref = re.compile(
        r"^=\s*IF\(\s*'?([^'!]+)'?!\$?([A-Z]+)\$?(\d+)\s*=\s*\"\"\s*,\s*\"\"\s*,\s*'?([^'!]+)'?!\$?([A-Z]+)\$?(\d+)\s*\)\s*$",
        re.IGNORECASE,
    )
    re_direct_ref = re.compile(
        r"^=\s*'?([^'!]+)'?!\$?([A-Z]+)\$?(\d+)\s*$",
        re.IGNORECASE,
    )
    re_text_dow = re.compile(
        r"^=\s*TEXT\(\s*\$?([A-Z]+)\$?(\d+)\s*,\s*\"ddd\"\s*\)\s*$",
        re.IGNORECASE,
    )
    re_concat_pipe = re.compile(
        r"^=\s*\$?([A-Z]+)\$?(\d+)\s*&\s*\"\s*\|\s*\"\s*&\s*\$?([A-Z]+)\$?(\d+)\s*$",
        re.IGNORECASE,
    )

    formula_grid: dict[str, list[list[Any]]] = {}
    try:
        for sname in wb_f.sheetnames:
            ws = wb_f[sname]
            formula_grid[sname] = [list(r) for r in ws.iter_rows(values_only=True)]
    finally:
        wb_f.close()

    # Pass 1: hydrate =DATE(...) and cross-sheet cell references
    for sname, f_rows in formula_grid.items():
        v_rows = sheets.get(sname)
        if not v_rows:
            continue
        yr_hint = _detect_year_hint(v_rows)
        for ri, f_row in enumerate(f_rows):
            if ri >= len(v_rows):
                break
            v_row = v_rows[ri]
            for ci, fml in enumerate(f_row):
                if ci >= len(v_row):
                    continue
                if v_row[ci] is not None and str(v_row[ci]).strip() != "":
                    continue
                if not isinstance(fml, str) or not fml.startswith("="):
                    continue
                m_dt = re_date.match(fml.strip())
                if m_dt:
                    yr = int(m_dt.group(1)) if m_dt.group(1) else yr_hint
                    mon = int(m_dt.group(2))
                    day = int(m_dt.group(3))
                    offset = int(m_dt.group(4) or 0)
                    try:
                        v_row[ci] = (_date(yr, mon, day) + _timedelta(days=offset)).isoformat()
                    except ValueError:
                        pass
                    continue
                m_ifr = re_if_ref.match(fml.strip())
                if m_ifr:
                    ref_val = _get_cell_val(m_ifr.group(4), m_ifr.group(5), int(m_ifr.group(6)))
                    if ref_val is not None and str(ref_val).strip() != "":
                        v_row[ci] = ref_val
                    continue
                m_dir = re_direct_ref.match(fml.strip())
                if m_dir:
                    ref_val = _get_cell_val(m_dir.group(1), m_dir.group(2), int(m_dir.group(3)))
                    if ref_val is not None and str(ref_val).strip() != "":
                        v_row[ci] = ref_val
                    continue
                m_cat = re_concat_pipe.match(fml.strip())
                if m_cat:
                    lv = _get_cell_val(sname, m_cat.group(1), int(m_cat.group(2)))
                    rv = _get_cell_val(sname, m_cat.group(3), int(m_cat.group(4)))
                    if lv is not None and rv is not None and str(lv).strip() and str(rv).strip():
                        v_row[ci] = f"{str(lv).strip()} | {str(rv).strip()}"
                    continue

    # Pass 2: hydrate =TEXT(<col><row>, "ddd") weekday subheaders from Pass 1 dates
    _dows = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    for sname, f_rows in formula_grid.items():
        v_rows = sheets.get(sname)
        if not v_rows:
            continue
        for ri, f_row in enumerate(f_rows):
            if ri >= len(v_rows):
                break
            v_row = v_rows[ri]
            for ci, fml in enumerate(f_row):
                if ci >= len(v_row) or (v_row[ci] is not None and str(v_row[ci]).strip() != ""):
                    continue
                if not isinstance(fml, str) or not fml.startswith("="):
                    continue
                m_dow = re_text_dow.match(fml.strip())
                if m_dow:
                    ref_ri = int(m_dow.group(2)) - 1
                    ref_ci = _col_letter_to_idx(m_dow.group(1))
                    if 0 <= ref_ri < len(v_rows) and 0 <= ref_ci < len(v_rows[ref_ri]):
                        iso = _parse_matrix_date_header(v_rows[ref_ri][ref_ci])
                        if iso:
                            try:
                                d_obj = _date.fromisoformat(iso)
                                v_row[ci] = _dows[d_obj.weekday()]
                            except ValueError:
                                pass
    return sheets


def _decode_csv_bytes(content: bytes) -> tuple[str, str, str]:
    """Decodes CSV bytes supporting UTF-8-BOM, UTF-8, Windows-1256 (Arabic), and Latin-1."""
    encoding = "utf-8"
    text = ""
    for enc in ("utf-8-sig", "utf-8", "cp1256", "latin-1"):
        try:
            text = content.decode(enc)
            encoding = enc
            break
        except UnicodeDecodeError:
            continue
    sample = "\n".join(text.splitlines()[:10])
    delimiter = ","
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        delimiter = dialect.delimiter
    except Exception:
        for cand in (",", ";", "\t", "|"):
            if sample.count(cand) >= 2:
                delimiter = cand
                break
    return text, encoding, delimiter


def _parse_universal_file(content: bytes, filename: str) -> tuple[str, str, Optional[str], dict[str, list[list[Any]]]]:
    """Returns (format, encoding, delimiter, sheets_dict)."""
    import excel_service as excel_svc

    ext = Path(filename or "upload.xlsx").suffix.lower()
    is_csv = ext in (".csv", ".tsv", ".txt") or (not content[:2] == b"PK" and ext != ".xlsx")
    if is_csv:
        text, encoding, delimiter = _decode_csv_bytes(content)
        reader = csv.reader(io.StringIO(text), delimiter=delimiter)
        rows = [[cell.strip() for cell in r] for r in reader if any(str(c).strip() for c in r)]
        stem = Path(filename or "Sheet1").stem
        return "csv", encoding, delimiter, {stem or "CSV Data": rows}
    sheets = excel_svc.parse_xlsx_sheets(content, filename)
    sheets = _hydrate_uncached_xlsx_formulas(content, sheets)
    return "xlsx", "binary-xlsx", None, sheets


def _score_columns_for_target(headers: list[str], target: str) -> tuple[dict[int, tuple[str, float]], list[str]]:
    """Matches raw headers against target canonical fields using exact + token-subset synonyms."""
    syn_map = COLUMN_SYNONYMS.get(target, {})
    matched: dict[int, tuple[str, float]] = {}
    used_fields: set[str] = set()
    ignored: list[str] = []

    for ci, raw_h in enumerate(headers):
        raw_clean = str(raw_h or "").strip()
        if not raw_clean:
            continue
        if _is_index_header(raw_clean):
            ignored.append(raw_clean)
            continue
        nh = _norm_token(raw_clean)
        if not nh or nh in CALCULATED_SKIP_TOKENS or (target == "budget_breakdown" and nh == "cost_usd_m3"):
            ignored.append(raw_clean)
            continue
        # Detect rate/currency vs distance semantic polarity
        has_rate_cue = any(k in nh for k in ("usd", "rate", "cost", "سعر", "تكلفة"))
        has_non_asp_cue = any(k in nh for k in ("non_asp", "non_asphalt", "km_non", "non_pumpy", "غير_معبد"))
        has_pumpy_cue = "pumpy" in nh or "وعر" in nh

        best_field: Optional[str] = None
        best_score = 0.0
        for field, syns in syn_map.items():
            if field in used_fields:
                continue
            # Entity name fields must never hijack currency/rate columns (e.g. "Agreed Subcontractor Rate Components... Water Cost")
            if field in ("facility_name", "subcontractor_name", "client_name", "hf_name", "name") and has_rate_cue:
                continue
            # Prevent non-asphalt / pumpy headers from hijacking asphalt columns
            if field in ("km_asphalt", "asphalt_rate_usd_km", "asphalt_km_rate") and has_non_asp_cue:
                continue
            if field in ("km_non_asphalt", "non_asphalt_km_rate") and has_pumpy_cue and not has_non_asp_cue:
                continue
            # Prevent currency/rate columns from hijacking KM distance columns and vice versa
            if field.startswith("km_") and has_rate_cue:
                continue
            if field.endswith(("_usd_m3", "_usd_km")) and not has_rate_cue and ("km_" in nh or nh.endswith("_km")):
                continue
            for syn in syns:
                ns = _norm_token(syn)
                if not ns or len(ns) < 2:
                    continue
                if nh == ns:
                    best_field, best_score = field, 1.0
                    break
                if len(nh) >= 2 and (ns in nh or nh in ns):
                    # Prefer longer, more specific synonym matches
                    score = 0.72 + min(0.24, len(ns) / 60.0)
                    if score > best_score:
                        best_field, best_score = field, score
            if best_score == 1.0:
                break
        if best_field and best_score >= 0.7:
            matched[ci] = (best_field, best_score)
            used_fields.add(best_field)
        else:
            ignored.append(raw_clean)
    return matched, ignored


def _filter_valid_data_rows(
    rows: list[list[Any]],
    *,
    hdr_idx: int,
    headers: list[str],
    target: str,
    col_map: dict[str, int],
    matrix_mode: str = "table",
    fac_col_index: Optional[int] = None,
) -> list[list[Any]]:
    """
    Strictly filters out blank rows, footer/total/note rows (*Note:..., Total, الإجمالي),
    repeated header rows, and pure-integer index rows ('1', '2', '3', '4') across BOTH
    preview and atomic import so counts, sample_rows, and imported records match 100%.
    """
    out: list[list[Any]] = []
    entity_label_fields = {
        "budget_breakdown": ("facility_name",),
        "subcontractor_rate_card": ("facility_name",),
        "daily_delivery_log": ("facility_name",),
        "beneficiaries_hf": ("hf_name", "hf_code"),
        "water_sources": ("name", "code"),
        "waybill_trip_log": ("waybill_dn_no", "facility_name", "delivery_date"),
    }.get(target, ("facility_name",))

    for r in rows[hdr_idx + 1:]:
        if not any(str(c or "").strip() for c in r):
            continue
        if _is_repeated_header_row(r, headers):
            continue
        # Reject footer/legend/total rows placed in col 0 or col 1
        c0 = str(r[0] if len(r) > 0 and r[0] is not None else "").strip()
        c1 = str(r[1] if len(r) > 1 and r[1] is not None else "").strip()
        if c0 and _is_non_data_label(c0):
            continue
        if c1 and _is_non_data_label(c1):
            continue

        if matrix_mode == "wide_365":
            fci = int(fac_col_index if fac_col_index is not None else col_map.get("facility_name", 1))
            fname = str(r[fci] if fci < len(r) and r[fci] is not None else "").strip()
            if not fname or _is_non_data_label(fname) or _is_pure_integer_label(fname):
                continue
            out.append(r)
            continue

        # Table mode: require primary entity identifier(s) to be present and valid
        if target in ("budget_breakdown", "subcontractor_rate_card", "daily_delivery_log"):
            fci = col_map.get("facility_name")
            if fci is None or fci >= len(r):
                continue
            fname = str(r[fci] if r[fci] is not None else "").strip()
            if not fname or _is_non_data_label(fname):
                continue
            # Reject pure integer values ('1','2','3','4') as facility_name (especially when other text exists or always)
            if _is_pure_integer_label(fname):
                continue
            out.append(r)
        elif target == "beneficiaries_hf":
            nci = col_map.get("hf_name")
            cci = col_map.get("hf_code")
            hname = str(r[nci] if nci is not None and nci < len(r) and r[nci] is not None else "").strip()
            hcode = str(r[cci] if cci is not None and cci < len(r) and r[cci] is not None else "").strip()
            if not hname and not hcode:
                continue
            if hname and (_is_non_data_label(hname) or _is_pure_integer_label(hname)):
                continue
            if not hname and _is_non_data_label(hcode):
                continue
            out.append(r)
        elif target == "water_sources":
            nci = col_map.get("name")
            cci = col_map.get("code")
            sname = str(r[nci] if nci is not None and nci < len(r) and r[nci] is not None else "").strip()
            scode = str(r[cci] if cci is not None and cci < len(r) and r[cci] is not None else "").strip()
            if not sname and not scode:
                continue
            if sname and (_is_non_data_label(sname) or _is_pure_integer_label(sname)):
                continue
            if not sname and _is_non_data_label(scode):
                continue
            out.append(r)
        elif target == "unicef_lta_rates":
            hci = col_map.get("hub_fo")
            dci = col_map.get("destination")
            hv = str(r[hci] if hci is not None and hci < len(r) and r[hci] is not None else "").strip()
            dv = str(r[dci] if dci is not None and dci < len(r) and r[dci] is not None else "").strip()
            if not hv or not dv:
                continue
            if _is_non_data_label(hv) or _is_non_data_label(dv) or _is_pure_integer_label(hv) or _is_pure_integer_label(dv):
                continue
            out.append(r)
        elif target == "waybill_trip_log":
            dci = col_map.get("delivery_date")
            wci = col_map.get("waybill_dn_no")
            fci = col_map.get("facility_name")
            dt_v = str(r[dci] if dci is not None and dci < len(r) and r[dci] is not None else "").strip()
            wb_v = str(r[wci] if wci is not None and wci < len(r) and r[wci] is not None else "").strip()
            fn_v = str(r[fci] if fci is not None and fci < len(r) and r[fci] is not None else "").strip()
            if not dt_v and not wb_v and not fn_v:
                continue
            if fn_v and (_is_non_data_label(fn_v) or _is_pure_integer_label(fn_v)):
                continue
            if wb_v and _is_non_data_label(wb_v):
                continue
            if not dt_v:
                continue
            out.append(r)
        else:
            # Fallback for any other sheet
            has_label = any(
                col_map.get(fld) is not None
                and col_map[fld] < len(r)
                and str(r[col_map[fld]] or "").strip()
                and not _is_non_data_label(r[col_map[fld]])
                for fld in entity_label_fields
            )
            if has_label:
                out.append(r)
    return out


_MONTH_ABBR_MAP = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}


def _parse_matrix_date_header(cell: Any, default_year: int = 2026) -> Optional[str]:
    """Parses a wide 365-day matrix column header into YYYY-MM-DD (or None if not a date)."""
    from datetime import date as _date, timedelta as _timedelta

    if cell is None:
        return None
    if isinstance(cell, datetime):
        return cell.strftime("%Y-%m-%d")
    if isinstance(cell, _date):
        return cell.strftime("%Y-%m-%d")
    s = str(cell).strip()
    if not s:
        return None
    # ISO YYYY-MM-DD
    m_iso = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if m_iso:
        try:
            return _date(int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3))).isoformat()
        except ValueError:
            return None
    # DD-Mon or Mon-DD (e.g. 1-Jan, 05-Dec, Jan-15)
    m_dm = re.match(r"^(\d{1,2})[-/\s]([A-Za-z]{3})(?:[-/\s](\d{2,4}))?$", s)
    if m_dm:
        mon = _MONTH_ABBR_MAP.get(m_dm.group(2).lower())
        if mon:
            yr = int(m_dm.group(3)) if m_dm.group(3) else default_year
            if yr < 100:
                yr += 2000
            try:
                return _date(yr, mon, int(m_dm.group(1))).isoformat()
            except ValueError:
                return None
    m_md = re.match(r"^([A-Za-z]{3})[-/\s](\d{1,2})(?:[-/\s](\d{2,4}))?$", s)
    if m_md:
        mon = _MONTH_ABBR_MAP.get(m_md.group(1).lower())
        if mon:
            yr = int(m_md.group(3)) if m_md.group(3) else default_year
            if yr < 100:
                yr += 2000
            try:
                return _date(yr, mon, int(m_md.group(2))).isoformat()
            except ValueError:
                return None
    # Excel serial date (40000..55000 covers 2009..2050)
    if re.match(r"^\d{5}(?:\.0+)?$", s):
        serial = int(float(s))
        if 40000 <= serial <= 55000:
            return (_date(1899, 12, 30) + _timedelta(days=serial)).isoformat()
    return None


def _detect_year_hint(rows: list[list[Any]]) -> int:
    for r in rows[:6]:
        for c in r[:6]:
            s = str(c or "").strip()
            if re.match(r"^20[2-3]\d$", s):
                return int(s)
    return 2026


def _detect_wide_daily_matrix(
    rows: list[list[Any]],
) -> Optional[tuple[int, int, list[dict[str, Any]], list[str]]]:
    """
    Detects a 365-day wide matrix layout (Health Facility column + >=2 date header columns)
    scanning up to the first 20 rows (handling merged multi-row WHO/WAC banners).
    Returns (data_start_header_idx, fac_col_idx, date_cols, merged_headers).
    """
    yr_hint = _detect_year_hint(rows)
    scan_limit = min(20, len(rows))
    for r_idx in range(scan_limit):
        row = rows[r_idx]
        date_cols: list[dict[str, Any]] = []
        for ci, cell in enumerate(row):
            iso = _parse_matrix_date_header(cell, default_year=yr_hint)
            if iso:
                date_cols.append({"col_index": ci, "iso_date": iso, "raw_header": str(cell).strip()})
        if len(date_cols) < 2:
            continue
        # Locate facility column in this row OR up to 2 rows above (merged Excel header!)
        fac_col: Optional[int] = None
        merged_hdrs = [str(c or "").strip() for c in row]
        for back in range(0, min(3, r_idx + 1)):
            cand_row = rows[r_idx - back]
            for ci, cell in enumerate(cand_row[:8]):
                tok = _norm_token(cell)
                if any(_norm_token(syn) in tok or tok == _norm_token(syn) for syn in COLUMN_SYNONYMS["daily_delivery_log"]["facility_name"]):
                    fac_col = ci
                    if not merged_hdrs[ci]:
                        merged_hdrs[ci] = str(cell).strip()
                    break
            if fac_col is not None:
                break
        if fac_col is None:
            fac_col = 1 if len(row) > 1 else 0
        # Skip weekday subheader row (Sun/Mon/Tue...) immediately under date row if present
        hdr_end_idx = r_idx
        if r_idx + 1 < len(rows):
            next_r = rows[r_idx + 1]
            dow_hits = sum(
                1 for dc in date_cols[:10]
                if dc["col_index"] < len(next_r)
                and str(next_r[dc["col_index"]] or "").strip().lower()[:3] in ("sun", "mon", "tue", "wed", "thu", "fri", "sat")
            )
            if dow_hits >= 2:
                hdr_end_idx = r_idx + 1
        return hdr_end_idx, fac_col, date_cols, merged_hdrs
    return None


def _build_combined_header_row(parent: list[Any], child: list[Any]) -> list[str]:
    """Combines a 2-row merged Excel header so grouped parent & child labels both match."""
    width = max(len(parent), len(child))
    out: list[str] = []
    for ci in range(width):
        p = str(parent[ci] if ci < len(parent) and parent[ci] is not None else "").strip()
        c = str(child[ci] if ci < len(child) and child[ci] is not None else "").strip()
        if c and p and c.lower() != p.lower():
            # Prefer child when child is already descriptive, else combine parent + child
            out.append(f"{p} {c}")
        else:
            out.append(c or p)
    return out


def _is_derived_summary_sheet(sheet_name: str) -> bool:
    sn_low = sheet_name.strip().lower()
    return any(s in sn_low or sn_low == s for s in DERIVED_AUTO_SHEET_SYNONYMS)


def _extract_subcontractor_c3_metadata(sheets: Mapping[str, list[list[Any]]]) -> Optional[str]:
    """
    Reads cell C3 ('Subcontractor Name') on the Subcontractor Rate Card sheet
    when it is filled and not a bracketed placeholder like '[Enter Subcontractor Company / Fleet Name]'.
    """
    sub_syns = SHEET_TARGET_SYNONYMS.get("subcontractor_rate_card", [])
    for sname, rows in sheets.items():
        sn_low = sname.strip().lower()
        if not any(s in sn_low or sn_low == s for s in sub_syns):
            continue
        # Primary canonical location: row 3 (index 2), col C (index 2)
        if len(rows) > 2 and len(rows[2]) > 2:
            raw_c3 = str(rows[2][2] or "").strip()
            if raw_c3 and not (raw_c3.startswith("[") and raw_c3.endswith("]")) and not _is_non_data_label(raw_c3):
                return raw_c3
        # Fallback: scan rows 0..4 for a 'Subcontractor Name:' label followed by a non-placeholder value
        for r in rows[:5]:
            for ci, cell in enumerate(r[:-1]):
                if "subcontractor name" in str(cell or "").strip().lower():
                    cand = str(r[ci + 1] or "").strip()
                    if cand and not (cand.startswith("[") and cand.endswith("]")) and not _is_non_data_label(cand):
                        return cand
    return None


def _detect_sheet_target_and_header(
    sheet_name: str,
    rows: list[list[Any]],
    forced_target: Optional[str] = None,
    unlock_reference_rates: bool = True,
) -> dict[str, Any]:
    """
    Deeply scans up to the first 20 rows of a sheet (supporting title banners, 2-row grouped headers,
    and wide 365-day delivery matrices) and classifies EVERY sheet into:
    'matched' | 'derived_auto' | 'locked_reference' | 'empty' | 'unmatched'.
    """
    sn_low = sheet_name.strip().lower()

    if not forced_target:
        if _is_derived_summary_sheet(sheet_name):
            return {
                "status": "derived_auto",
                "target": None,
                "header_row_index": 0,
                "headers": [],
                "matched_map": {},
                "ignored_cols": [],
                "matrix_mode": "table",
                "date_columns": [],
                "reason_key": "hub.sheetStatus.derivedReason",
            }

    # 1. Sheet name exact/synonym hint
    hinted_target: Optional[str] = forced_target
    if not hinted_target:
        for target, syns in SHEET_TARGET_SYNONYMS.items():
            if any(s in sn_low or sn_low == s for s in syns):
                hinted_target = target
                break

    # Check if sheet has any non-empty content at all
    if not rows or not any(any(str(c or "").strip() for c in r) for r in rows):
        return {
            "status": "empty",
            "target": hinted_target,
            "header_row_index": 0,
            "headers": [],
            "matched_map": {},
            "ignored_cols": [],
            "matrix_mode": "table",
            "date_columns": [],
            "reason_key": "hub.sheetStatus.emptyReason",
        }

    # 2. Check wide 365-day matrix for daily_delivery_log (when hinted or unhinted)
    if hinted_target in (None, "daily_delivery_log"):
        wide = _detect_wide_daily_matrix(rows)
        if wide is not None:
            hdr_end_idx, fac_col, date_cols, merged_hdrs = wide
            matched_map = {fac_col: ("facility_name", 1.0)}
            # Represent first date column in matched_map so UI clearly shows date matrix match
            if date_cols:
                matched_map[date_cols[0]["col_index"]] = ("delivery_date", 1.0)
            return {
                "status": "matched",
                "target": "daily_delivery_log",
                "header_row_index": hdr_end_idx,
                "headers": merged_hdrs,
                "matched_map": matched_map,
                "ignored_cols": [],
                "matrix_mode": "wide_365",
                "date_columns": date_cols,
                "facility_col_index": fac_col,
                "reason_key": "hub.sheetStatus.matchedReason",
            }

    # 3. Deep scan first 20 rows (single row AND 2-row merged Excel headers!)
    candidates = [hinted_target] if hinted_target else list(EDITABLE_TARGET_ENTITIES)
    best: tuple[int, Optional[str], int, list[str], dict[int, tuple[str, float]], list[str]] = (0, None, 0, [], {}, [])
    scan_limit = min(20, len(rows))

    for r_idx in range(scan_limit):
        single_hdrs = [str(c or "").strip() for c in rows[r_idx]]
        header_variants: list[tuple[int, list[str], bool]] = []
        if sum(1 for h in single_hdrs if h) >= 2:
            header_variants.append((r_idx, single_hdrs, False))
        if r_idx + 1 < scan_limit:
            next_row = rows[r_idx + 1]
            # Never merge a data row (containing pure numbers or ISO dates) as a 2nd header row!
            next_has_data_values = any(
                isinstance(c, (int, float))
                or bool(re.match(r"^\d+(?:\.\d+)?$", str(c or "").strip()))
                or bool(re.match(r"^\d{4}-\d{2}-\d{2}", str(c or "").strip()))
                for c in next_row
                if c is not None and str(c).strip() != ""
            )
            if not next_has_data_values:
                merged_hdrs = _build_combined_header_row(rows[r_idx], next_row)
                if sum(1 for h in merged_hdrs if h) >= 2:
                    header_variants.append((r_idx + 1, merged_hdrs, True))

        for eff_hdr_idx, hdrs, is_merged in header_variants:
            for cand in candidates:
                if not cand:
                    continue
                matched, ignored = _score_columns_for_target(hdrs, cand)
                min_cols = 1 if forced_target else 2
                if len(matched) < min_cols:
                    continue
                # Slight bonus for hinted target, single-row exact header over merged tie, and matching more canonical fields
                score = len(matched) * 12 + (8 if cand == hinted_target else 0) + (0 if is_merged else 2) - (eff_hdr_idx // 6)
                if score > best[0]:
                    best = (score, cand, eff_hdr_idx, hdrs, matched, ignored)

    if best[1] is None:
        if forced_target:
            # User explicitly overrode target sheet: use first non-empty row as header so user can map columns
            first_idx = next((i for i, r in enumerate(rows[:20]) if sum(1 for c in r if str(c or "").strip()) >= 1), 0)
            hdrs = [str(c or "").strip() or f"Col {i + 1}" for i, c in enumerate(rows[first_idx])]
            matched, ignored = _score_columns_for_target(hdrs, forced_target)
            return {
                "status": "matched",
                "target": forced_target,
                "header_row_index": first_idx,
                "headers": hdrs,
                "matched_map": matched,
                "ignored_cols": ignored,
                "matrix_mode": "table",
                "date_columns": [],
                "reason_key": "hub.sheetStatus.matchedReason",
            }
        return {
            "status": "unmatched",
            "target": None,
            "header_row_index": 0,
            "headers": [],
            "matched_map": {},
            "ignored_cols": [],
            "matrix_mode": "table",
            "date_columns": [],
            "reason_key": "hub.sheetStatus.unmatchedReason",
        }

    return {
        "status": "matched",
        "target": best[1],
        "header_row_index": best[2],
        "headers": best[3],
        "matched_map": best[4],
        "ignored_cols": best[5],
        "matrix_mode": "table",
        "date_columns": [],
        "reason_key": "hub.sheetStatus.matchedReason",
    }


def universal_preview_file(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    content: bytes,
    filename: str,
    column_overrides: Optional[dict[str, dict[str, str]]] = None,
    sheet_overrides: Optional[dict[str, str]] = None,
    unlock_reference_rates: bool = True,
) -> dict[str, Any]:
    """
    Universal dry-run preview for ANY .xlsx or .csv file:
    - Deep-scans up to 20 header rows (supporting title banners, merged 2-row headers, and wide 365-day matrices)
    - Classifies EVERY sheet explicitly: matched | derived_auto | locked_reference | empty | unmatched
    - Supports interactive sheet_overrides, column_overrides, and Vendor Admin unlock_reference_rates
    - Extracts Subcontractor Rate Card C3 metadata when filled (non-placeholder)
    - Verifies locked LTA reference rates if present
    """
    from auth import normalize_role
    import excel_service as excel_svc

    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    can_unlock_ref = bool(unlock_reference_rates) and role == "vendor_admin"
    fmt, encoding, delimiter, sheets = _parse_universal_file(content, filename)
    overrides = column_overrides or {}
    allowed_override_targets = set(EDITABLE_TARGET_ENTITIES) | ({"unicef_lta_rates"} if can_unlock_ref else set())
    sh_overrides = {
        k: v for k, v in (sheet_overrides or {}).items()
        if v in allowed_override_targets
    }

    detected_subcontractor_name = _extract_subcontractor_c3_metadata(sheets) if fmt == "xlsx" else None
    all_sheets_report: list[dict[str, Any]] = []
    matched_sheets: list[dict[str, Any]] = []
    ignored_sheets: list[dict[str, Any]] = []
    lta_tamper_warnings: list[str] = []

    if fmt == "xlsx" and not can_unlock_ref:
        extracted_legacy = excel_svc._extract_multisheet_payloads(sheets)
        lta_tamper_warnings = excel_svc._verify_lta_rows_against_db(tenant_db, extracted_legacy["lta_rows"])

    for sname, rows in sheets.items():
        forced = sh_overrides.get(sname)
        det = _detect_sheet_target_and_header(
            sname,
            rows,
            forced_target=forced,
            unlock_reference_rates=can_unlock_ref,
        )
        status = det["status"]
        target = det["target"]
        hdr_idx = det["header_row_index"]
        hdrs = det["headers"]
        matched_map = det["matched_map"]
        matrix_mode = det.get("matrix_mode", "table")
        date_columns = det.get("date_columns") or []

        if status in ("derived_auto", "locked_reference", "empty", "unmatched") or not target:
            reason_map = {
                "locked_reference": "Locked reference rate sheet (read-only verified; unlock to import as Vendor Admin)",
                "derived_auto": "Derived summary sheet (auto-calculated from imported operational data)",
                "empty": "Sheet contains no data rows",
                "unmatched": "Unmatched custom tab; select a target WTS sheet to import or skip safely",
            }
            ignored_sheets.append({
                "sheet_name": sname,
                "status": status,
                "row_count": max(0, len(rows) - 1),
                "reason": reason_map.get(status, "Safely skipped"),
                "reason_key": det.get("reason_key", "hub.sheetStatus.unmatchedReason"),
            })
            all_sheets_report.append({
                "sheet_name": sname,
                "status": status,
                "target_entity": target,
                "header_row_index": hdr_idx,
                "row_count": 0 if status == "empty" else max(0, len(rows) - 1),
                "writable": False,
                "unlockable": target == "unicef_lta_rates" and role == "vendor_admin",
                "matched_columns": [],
                "ignored_columns": [],
                "reason_key": det.get("reason_key", "hub.sheetStatus.unmatchedReason"),
            })
            continue

        # Apply interactive column overrides if provided
        sheet_ovr = overrides.get(sname) or {}
        final_matched: list[dict[str, Any]] = []
        final_ignored: list[str] = []
        valid_fields = list(COLUMN_SYNONYMS.get(target, {}).keys())

        if matrix_mode == "wide_365":
            fac_ci = int(det.get("facility_col_index", 1))
            final_matched.append({
                "col_index": fac_ci,
                "source_header": hdrs[fac_ci] if fac_ci < len(hdrs) and hdrs[fac_ci] else "Health Facility",
                "target_field": "facility_name",
                "confidence": 1.0,
                "overridden": False,
            })
            final_matched.append({
                "col_index": date_columns[0]["col_index"] if date_columns else fac_ci + 1,
                "source_header": f"{len(date_columns)} Date Columns ({date_columns[0]['iso_date']} .. {date_columns[-1]['iso_date']})" if date_columns else "Dates",
                "target_field": "delivery_date",
                "confidence": 1.0,
                "overridden": False,
            })
        else:
            for ci, raw_h in enumerate(hdrs):
                if not raw_h:
                    continue
                if raw_h in sheet_ovr:
                    ov = str(sheet_ovr[raw_h]).strip()
                    if ov and ov != "__ignore__" and ov in valid_fields:
                        final_matched.append({"col_index": ci, "source_header": raw_h, "target_field": ov, "confidence": 1.0, "overridden": True})
                    else:
                        final_ignored.append(raw_h)
                elif ci in matched_map:
                    fld, conf = matched_map[ci]
                    final_matched.append({"col_index": ci, "source_header": raw_h, "target_field": fld, "confidence": conf, "overridden": False})
                else:
                    final_ignored.append(raw_h)

        col_map_preview = {m["target_field"]: m["col_index"] for m in final_matched}
        data_rows = _filter_valid_data_rows(
            rows,
            hdr_idx=hdr_idx,
            headers=hdrs,
            target=target,
            col_map=col_map_preview,
            matrix_mode=matrix_mode,
            fac_col_index=det.get("facility_col_index"),
        )

        # UNICEF LTA Rates (Ref): protected by default unless Vendor Admin explicitly enables unlock_reference_rates=True
        if target == "unicef_lta_rates" and not can_unlock_ref:
            ignored_sheets.append({
                "sheet_name": sname,
                "status": "locked_reference",
                "row_count": len(data_rows),
                "reason": "Locked reference rate sheet (enable 'Unlock & Import Reference Rates' as Vendor Admin to import)",
                "reason_key": "hub.sheetStatus.lockedReason",
            })
            all_sheets_report.append({
                "sheet_name": sname,
                "status": "locked_reference",
                "target_entity": "unicef_lta_rates",
                "header_row_index": hdr_idx,
                "row_count": len(data_rows),
                "writable": False,
                "unlockable": role == "vendor_admin",
                "matched_columns": final_matched,
                "mapped_columns": {m["source_header"]: m["target_field"] for m in final_matched},
                "ignored_columns": final_ignored,
                "reason_key": "hub.sheetStatus.lockedReason",
            })
            continue

        if len(data_rows) == 0:
            ignored_sheets.append({
                "sheet_name": sname,
                "status": "empty",
                "row_count": 0,
                "reason": "Matched header but 0 data rows found",
                "reason_key": "hub.sheetStatus.emptyReason",
            })
            all_sheets_report.append({
                "sheet_name": sname,
                "status": "empty",
                "target_entity": target,
                "header_row_index": hdr_idx,
                "row_count": 0,
                "writable": False,
                "matched_columns": final_matched,
                "mapped_columns": {m["source_header"]: m["target_field"] for m in final_matched},
                "ignored_columns": final_ignored,
                "reason_key": "hub.sheetStatus.emptyReason",
            })
            continue

        writable = role in SHEET_WRITABLE_ROLES.get(target, set())
        warnings: list[str] = []
        if not writable:
            warnings.append(f"Role '{role}' is read-only for '{target}'.")
        if target == "water_sources":
            warnings.append("Imported water sources start in 'pending_test' status pending client lab approval.")

        mapped_columns = {m["source_header"]: m["target_field"] for m in final_matched}
        sample_rows: list[dict[str, Any]] = []
        if matrix_mode == "wide_365":
            fac_ci = int(det.get("facility_col_index", 1))
            for r in data_rows[:3]:
                fname = str(r[fac_ci] if fac_ci < len(r) and r[fac_ci] is not None else "").strip()
                active_days = 0
                total_l = 0
                first_dt = ""
                for dc in date_columns:
                    dci = int(dc["col_index"])
                    raw_q = r[dci] if dci < len(r) else None
                    if raw_q is None or str(raw_q).strip() == "":
                        continue
                    try:
                        qv = int(round(float(str(raw_q).replace(",", "").strip())))
                    except ValueError:
                        continue
                    if qv > 0:
                        active_days += 1
                        total_l += qv
                        if not first_dt:
                            first_dt = str(dc["iso_date"])[:10]
                sample_rows.append({
                    "facility_name": fname,
                    "delivery_date": first_dt or (date_columns[0]["iso_date"] if date_columns else ""),
                    "qty_liters": total_l,
                    "active_days": active_days,
                })
        else:
            for r in data_rows[:3]:
                obj: dict[str, Any] = {}
                for m in final_matched:
                    ci = m["col_index"]
                    val = r[ci] if ci < len(r) and r[ci] is not None else ""
                    obj[m["target_field"]] = val
                sample_rows.append(obj)

        sheet_entry = {
            "sheet_name": sname,
            "status": "matched",
            "target_entity": target,
            "header_row_index": hdr_idx,
            "headers": hdrs,
            "row_count": len(data_rows),
            "matrix_mode": matrix_mode,
            "date_columns_count": len(date_columns),
            "date_columns": date_columns,
            "facility_col_index": det.get("facility_col_index"),
            "writable": writable,
            "default_selected": writable and len(data_rows) > 0,
            "matched_columns": final_matched,
            "mapped_columns": mapped_columns,
            "ignored_columns": final_ignored,
            "available_target_fields": valid_fields,
            "sample_rows": sample_rows,
            "warnings": warnings,
            "sheet_overridden": bool(forced),
        }
        matched_sheets.append(sheet_entry)
        all_sheets_report.append({
            "sheet_name": sname,
            "status": "matched",
            "target_entity": target,
            "header_row_index": hdr_idx,
            "row_count": len(data_rows),
            "writable": writable,
            "matched_columns": final_matched,
            "mapped_columns": mapped_columns,
            "ignored_columns": final_ignored,
            "reason_key": "hub.sheetStatus.matchedReason",
        })

    sheet_accounting = {
        "total_sheets": len(sheets),
        "importable_data_sheets": len(matched_sheets),
        "derived_auto_sheets": sum(1 for s in all_sheets_report if s["status"] == "derived_auto"),
        "locked_reference_sheets": sum(1 for s in all_sheets_report if s["status"] == "locked_reference"),
        "empty_sheets": sum(1 for s in all_sheets_report if s["status"] == "empty"),
        "unmatched_sheets": sum(1 for s in all_sheets_report if s["status"] == "unmatched"),
        "has_reference_lta_sheet": any(s.get("target_entity") == "unicef_lta_rates" for s in all_sheets_report),
    }

    return {
        "filename": filename,
        "format": fmt,
        "encoding": encoding,
        "delimiter": delimiter,
        "sheet_count": len(sheets),
        "sheets": all_sheets_report,
        "matched_sheets": matched_sheets,
        "ignored_sheets": ignored_sheets,
        "available_sheet_targets": list(EDITABLE_TARGET_ENTITIES) + (["unicef_lta_rates"] if can_unlock_ref else []),
        "unlock_reference_rates": can_unlock_ref,
        "detected_subcontractor_name": detected_subcontractor_name,
        "sheet_accounting": sheet_accounting,
        "lta_tamper_warnings": lta_tamper_warnings,
    }


def universal_import_file(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    content: bytes,
    filename: str,
    selected_sheets: Optional[list[str]] = None,
    column_overrides: Optional[dict[str, dict[str, str]]] = None,
    sheet_overrides: Optional[dict[str, str]] = None,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    import_mode: str = "merge_update",
    unlock_reference_rates: bool = True,
    default_subcontractor_name: Optional[str] = None,
) -> dict[str, Any]:
    """
    Universal atomic import for ANY .xlsx or .csv file supporting 3 explicit modes:
    - merge_update (default): Update matched rows + insert new rows; keep untouched rows.
    - append_only: Insert only unmatched new rows; never modify existing rows.
    - clean_replace (vendor_admin only): Auto-snapshot first, soft-archive existing
      unlocked/unverified rows on selected target sheets, then atomically load clean rows.
    Executes in strict dependency order:
      unicef_lta_rates (when unlocked) -> water_sources -> beneficiaries_hf -> budget_breakdown -> subcontractor_rate_card -> daily_delivery_log -> waybill_trip_log
    Strictly enforces workbook_cell_locks (HTTP 423) across all targeted sheets/rows/columns/cells.
    """
    from auth import normalize_role
    import excel_service as excel_svc
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    mode = str(import_mode or "merge_update").strip().lower()
    if mode not in ("merge_update", "append_only", "clean_replace"):
        raise ServiceError(400, f"Unsupported import_mode '{mode}'. Use merge_update, append_only, or clean_replace.")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if unlock_reference_rates and role != "vendor_admin":
        # Non-admin users can still import their allowed operational sheets; rate card sheet stays read-only/excluded unless explicitly targeted
        unlock_reference_rates = False
    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    fmt, encoding, delimiter, sheets = _parse_universal_file(content, filename)

    preview = universal_preview_file(
        tenant_db,
        tenant,
        actor=actor,
        content=content,
        filename=filename,
        column_overrides=column_overrides,
        sheet_overrides=sheet_overrides,
        unlock_reference_rates=bool(unlock_reference_rates),
    )
    selected_set = {s.strip().lower() for s in selected_sheets} if selected_sheets else None

    # Strict dependency order: unicef_lta_rates -> water_sources -> beneficiaries_hf -> budget_breakdown -> subcontractor_rate_card -> daily_delivery_log -> waybill_trip_log
    order_rank = {
        "unicef_lta_rates": 0,
        "water_sources": 1,
        "beneficiaries_hf": 2,
        "budget_breakdown": 3,
        "subcontractor_rate_card": 4,
        "daily_delivery_log": 5,
        "waybill_trip_log": 6,
    }
    work_items = sorted(
        [
            ms for ms in preview["matched_sheets"]
            if (selected_set is None or ms["sheet_name"].strip().lower() in selected_set)
        ],
        key=lambda x: order_rank.get(x["target_entity"], 99),
    )

    per_sheet: list[dict[str, Any]] = []
    resolved_client_id = client_id
    resolved_sub_id = subcontractor_id
    snapshot_id: Optional[str] = None
    cleaned_summary: dict[str, dict[str, Any]] = {}
    warning_buckets: dict[tuple[str, str, str], list[str]] = {}

    def _push_warning(code: str, sheet_key: str, reason_key: str, sample: str) -> None:
        bucket = warning_buckets.setdefault((code, sheet_key, reason_key), [])
        if sample and sample not in bucket:
            bucket.append(sample)

    if mode == "clean_replace" and role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin may run Clean & Replace import.")

    try:
        # Always capture an automatic restore snapshot before mutating workspace sheets!
        target_sheet_keys = [w["target_entity"] for w in work_items]
        if target_sheet_keys:
            snap = wb_svc.create_workbook_snapshot(
                tenant_db,
                tenant_id=tenant_id,
                actor=actor,
                trigger_action=f"universal_import:{mode}",
                target_sheets=target_sheet_keys,
                autocommit=False,
            )
            snapshot_id = snap["id"]

        # Enforce workbook_cell_locks BEFORE clean_replace or any sheet mutations
        active_locks = wb_svc.list_workbook_locks(tenant_db)
        for item in work_items:
            tkey_chk = item["target_entity"]
            matched_col_keys = [m["target_field"] for m in item.get("matched_columns") or []]
            wb_svc.assert_workbook_target_unlocked(
                active_locks,
                sheet_key=tkey_chk,
                row_ids=[],
                col_keys=matched_col_keys,
            )

        # Mode 3: clean_replace -> safely soft-archive unlocked/open-period rows on selected target sheets first
        if mode == "clean_replace":
            for tkey in list(dict.fromkeys(target_sheet_keys)):
                if tkey in wb_svc.CLEANABLE_SHEETS:
                    cleaned_summary[tkey] = wb_svc.clean_workbook_sheet(
                        tenant_db,
                        tenant_id=tenant_id,
                        actor=actor,
                        sheet_key=tkey,
                        reason=f"Clean & Replace import ({filename})",
                        create_snapshot=False,
                        autocommit=False,
                    )

        # Auto-resolve Client & Subcontractor if needed
        if any(w["target_entity"] in ("beneficiaries_hf", "budget_breakdown", "daily_delivery_log") for w in work_items):
            if role == "client_portal" and actor.get("client_id"):
                resolved_client_id = str(actor["client_id"])
            else:
                resolved_client_id = wb_svc.resolve_or_create_client(
                    tenant_db, tenant_id=tenant_id, preferred_client_id=client_id, autocommit=False
                )
        resolved_sub_name: Optional[str] = None
        effective_sub_name = str(default_subcontractor_name or preview.get("detected_subcontractor_name") or "").strip()
        if effective_sub_name.startswith("[") and effective_sub_name.endswith("]"):
            effective_sub_name = ""

        if any(w["target_entity"] in ("subcontractor_rate_card", "waybill_trip_log") for w in work_items):
            if role == "subcontractor_portal" and actor.get("subcontractor_id"):
                resolved_sub_id = str(actor["subcontractor_id"])
            elif subcontractor_id and subcontractor_id != "all":
                resolved_sub_id = wb_svc.resolve_or_create_subcontractor(
                    tenant_db, tenant_id=tenant_id, preferred_sub_id=subcontractor_id, autocommit=False
                )
            elif effective_sub_name and role == "vendor_admin":
                hit_sub = tenant_db.fetch_one(
                    "SELECT subcontractor_id, vendor_name FROM subcontractors WHERE lower(vendor_name) = lower(:nm) LIMIT 1",
                    {"nm": effective_sub_name},
                )
                if hit_sub:
                    resolved_sub_id = str(hit_sub["subcontractor_id"])
                    resolved_sub_name = str(hit_sub["vendor_name"])
                else:
                    new_sid = str(uuid.uuid4())
                    sub_code = f"SUB-{uuid.uuid4().hex[:5].upper()}"
                    tenant_db.execute(
                        """
                        INSERT INTO subcontractors (subcontractor_id, tenant_id, vendor_code, vendor_name, status)
                        VALUES (:sid, :tid, :code, :name, 'active')
                        """,
                        {"sid": new_sid, "tid": str(tenant_id), "code": sub_code, "name": effective_sub_name[:255]},
                    )
                    resolved_sub_id = new_sid
                    resolved_sub_name = effective_sub_name
            else:
                resolved_sub_id = wb_svc.resolve_or_create_subcontractor(
                    tenant_db, tenant_id=tenant_id, preferred_sub_id=subcontractor_id, autocommit=False
                )

        for item in work_items:
            sname = item["sheet_name"]
            target = item["target_entity"]
            if not item["writable"]:
                raise ServiceError(403, f"Role '{role}' is not authorized to import '{target}' from '{sname}'.")

            raw_rows = sheets[sname]
            hdr_idx = item["header_row_index"]
            col_map = {m["target_field"]: m["col_index"] for m in item["matched_columns"]}
            data_rows = _filter_valid_data_rows(
                raw_rows,
                hdr_idx=hdr_idx,
                headers=item.get("headers") or [],
                target=target,
                col_map=col_map,
                matrix_mode=str(item.get("matrix_mode") or "table"),
                fac_col_index=item.get("facility_col_index"),
            )

            def _val(r: list[Any], fld: str, default: str = "") -> str:
                ci = col_map.get(fld)
                if ci is None or ci >= len(r) or r[ci] is None:
                    return default
                return str(r[ci]).strip()

            def _num(r: list[Any], fld: str, default: float = 0.0) -> float:
                raw = _val(r, fld, "")
                if not raw:
                    return default
                cleaned = raw.replace(",", "").replace("$", "").strip()
                try:
                    return float(cleaned)
                except ValueError:
                    return default

            imp_cnt = 0
            upd_cnt = 0
            skipped_existing = 0
            flags: list[str] = []
            if target in cleaned_summary and cleaned_summary[target].get("protected_count", 0) > 0:
                flags.extend(cleaned_summary[target].get("protected_reasons") or [])
                for ws_item in cleaned_summary[target].get("warning_summary") or []:
                    for smp in ws_item.get("sample_items") or []:
                        _push_warning(ws_item["code"], ws_item["sheet_key"], ws_item["reason_key"], str(smp))

            if target == "unicef_lta_rates":
                if role != "vendor_admin":
                    raise ServiceError(403, "Only vendor_admin may import Client Contract Rate Card rows.")
                touched_lta_ids: list[int] = []
                for r in data_rows:
                    hub_fo = _val(r, "hub_fo")
                    dest = _val(r, "destination")
                    lk = _val(r, "lookup_key") or (f"{hub_fo} | {dest}" if hub_fo and dest else "")
                    if not hub_fo or not dest:
                        continue
                    w_cost = _num(r, "water_cost_m3", 0.0)
                    a_rate = _num(r, "asphalt_km_rate", 0.0)
                    na_rate = _num(r, "non_asphalt_km_rate", 0.0)
                    p_rate = _num(r, "pumpy_km_rate", 0.0)
                    lta_ref_val = _val(r, "lta_ref")
                    valid_until_val = _val(r, "valid_until")
                    if any(x < 0 for x in (w_cost, a_rate, na_rate, p_rate)):
                        raise ServiceError(400, f"Sheet '{sname}': negative rate in Client Contract Rate Card.")
                    existing_lta = tenant_db.fetch_one(
                        "SELECT id FROM lta_rates WHERE lower(lookup_key) = lower(:lk) LIMIT 1",
                        {"lk": lk},
                    )
                    if existing_lta:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
                        wb_svc.assert_workbook_target_unlocked(
                            active_locks,
                            sheet_key="unicef_lta_rates",
                            row_ids=[str(existing_lta["id"])],
                            col_keys=list(col_map.keys()),
                        )
                        saved_lta = wb_svc.upsert_lta_reference_rate(
                            tenant_db,
                            actor,
                            {
                                "id": int(existing_lta["id"]),
                                "hub_fo": hub_fo,
                                "destination": dest,
                                "lookup_key": lk,
                                "water_cost_m3": w_cost,
                                "asphalt_km_rate": a_rate,
                                "non_asphalt_km_rate": na_rate,
                                "pumpy_km_rate": p_rate,
                                **({"lta_ref": lta_ref_val} if lta_ref_val else {}),
                                **({"valid_until": valid_until_val} if valid_until_val else {}),
                            },
                            autocommit=False,
                        )
                        if saved_lta.get("id") is not None:
                            touched_lta_ids.append(int(saved_lta["id"]))
                        upd_cnt += 1
                    else:
                        saved_lta = wb_svc.upsert_lta_reference_rate(
                            tenant_db,
                            actor,
                            {
                                "hub_fo": hub_fo,
                                "destination": dest,
                                "lookup_key": lk,
                                "water_cost_m3": w_cost,
                                "asphalt_km_rate": a_rate,
                                "non_asphalt_km_rate": na_rate,
                                "pumpy_km_rate": p_rate,
                                **({"lta_ref": lta_ref_val} if lta_ref_val else {}),
                                **({"valid_until": valid_until_val} if valid_until_val else {}),
                            },
                            autocommit=False,
                        )
                        if saved_lta.get("id") is not None:
                            touched_lta_ids.append(int(saved_lta["id"]))
                        imp_cnt += 1
                if touched_lta_ids:
                    wb_svc.recalculate_budget_lines_for_lta(tenant_db, touched_lta_ids)

            elif target == "beneficiaries_hf":
                for r in data_rows:
                    hf_name = _val(r, "hf_name")
                    hf_code = _val(r, "hf_code").upper()
                    if not hf_name and not hf_code:
                        continue
                    ml = int(round(_num(r, "target_monthly_liters", 100000)))
                    dm = int(round(_num(r, "duration_months", 3)))
                    tank = int(round(_num(r, "storage_tank_capacity_l", 20000)))
                    if ml < 0 or dm < 0 or tank < 0:
                        raise ServiceError(400, f"Sheet '{sname}': negative numeric value in Beneficiaries & HFs.")
                    existing = (
                        tenant_db.fetch_one("SELECT id FROM beneficiaries_hf WHERE upper(hf_code) = :c AND deleted_at IS NULL", {"c": hf_code})
                        if hf_code else None
                    )
                    if not existing and hf_name:
                        existing = tenant_db.fetch_one("SELECT id FROM beneficiaries_hf WHERE lower(hf_name) = lower(:n) AND deleted_at IS NULL", {"n": hf_name})
                    payload = {
                        "client_id": resolved_client_id,
                        "hf_code": hf_code or None,
                        "hf_name": hf_name or hf_code,
                        "governorate": _val(r, "governorate", "Aden"),
                        "district": _val(r, "district"),
                        "hub_destination": _val(r, "hub_destination"),
                        "focal_point_name": _val(r, "focal_point_name"),
                        "focal_point_phone": _val(r, "focal_point_phone"),
                        "focal_point_email": _val(r, "focal_point_email"),
                        "target_monthly_liters": max(1, ml),
                        "duration_months": max(1, dm),
                        "storage_tank_capacity_l": max(0, tank),
                    }
                    if existing:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
                        wb_svc.assert_workbook_target_unlocked(
                            active_locks,
                            sheet_key="beneficiaries_hf",
                            row_ids=[str(existing["id"])],
                            col_keys=list(col_map.keys()),
                        )
                        wb_svc.update_beneficiary_hf(tenant_db, tenant_id=tenant_id, actor=actor, beneficiary_hf_id=str(existing["id"]), payload=payload, autocommit=False)
                        upd_cnt += 1
                    else:
                        wb_svc.create_beneficiary_hf(tenant_db, tenant_id=tenant_id, actor=actor, payload=payload, autocommit=False)
                        imp_cnt += 1

            elif target == "water_sources":
                for idx_r, r in enumerate(data_rows, start=1):
                    name = _val(r, "name")
                    code = _val(r, "code").upper() or f"WS-IMP-{idx_r:03d}"
                    if not name and not _val(r, "code"):
                        continue
                    cap = _num(r, "daily_capacity_m3", 200.0)
                    cost = _num(r, "cost_per_m3_usd", 0.45)
                    if cap < 0 or cost < 0:
                        raise ServiceError(400, f"Sheet '{sname}': negative capacity or cost in Water Sources.")
                    if _val(r, "approval_status").lower() == "approved":
                        flags.append(f"Source '{code}' requested 'approved' status on import; forced to 'pending_test' pending client lab approval.")
                        _push_warning("SOURCE_PENDING_LAB", "water_sources", "hub.warn.sourcePendingLab", f"{code} ({name or code})")
                    is_bak = excel_svc._parse_yes_no_flag(_val(r, "is_backup"), default=False)
                    existing = tenant_db.fetch_one("SELECT id FROM water_sources WHERE upper(code) = :c AND deleted_at IS NULL", {"c": code})
                    if existing:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
                        wb_svc.assert_workbook_target_unlocked(
                            active_locks,
                            sheet_key="water_sources",
                            row_ids=[str(existing["id"])],
                            col_keys=list(col_map.keys()),
                        )
                        tenant_db.execute(
                            """
                            UPDATE water_sources
                            SET name = :nm, governorate = :gov, district = :dist,
                                authority_approval_no = :perm, daily_capacity_m3 = :cap,
                                cost_per_m3_usd = :cost, is_backup = :bak,
                                owner_name = :own, owner_phone = :ph, updated_at = CURRENT_TIMESTAMP
                            WHERE id = :id
                            """,
                            {
                                "id": existing["id"], "nm": name or code, "gov": _val(r, "governorate", "Aden"),
                                "dist": _val(r, "district"), "perm": _val(r, "authority_approval_no"),
                                "cap": cap, "cost": cost, "bak": is_bak if tenant_db.is_sqlalchemy else (1 if is_bak else 0),
                                "own": _val(r, "owner_name"), "ph": _val(r, "owner_phone"),
                            },
                        )
                        upd_cnt += 1
                    else:
                        tenant_db.execute(
                            """
                            INSERT INTO water_sources (
                                id, tenant_id, vendor_id, code, name, governorate, district,
                                authority_approval_no, daily_capacity_m3, cost_per_m3_usd,
                                approval_status, is_backup, owner_name, owner_phone
                            ) VALUES (
                                :id, :tid, :vid, :code, :nm, :gov, :dist,
                                :perm, :cap, :cost, 'pending_test', :bak, :own, :ph
                            )
                            """,
                            {
                                "id": str(uuid.uuid4()), "tid": tenant_id, "vid": tenant_id,
                                "code": code, "nm": name or code, "gov": _val(r, "governorate", "Aden"),
                                "dist": _val(r, "district"), "perm": _val(r, "authority_approval_no", "PERMIT-PENDING"),
                                "cap": cap, "cost": cost, "bak": is_bak if tenant_db.is_sqlalchemy else (1 if is_bak else 0),
                                "own": _val(r, "owner_name", "Source Operator"), "ph": _val(r, "owner_phone"),
                            },
                        )
                        imp_cnt += 1

            elif target == "budget_breakdown":
                for r in data_rows:
                    fname = _val(r, "facility_name")
                    if not fname or _is_non_data_label(fname) or _is_pure_integer_label(fname):
                        continue
                    row_client_id = resolved_client_id
                    cname_row = _val(r, "client_name")
                    if cname_row and role == "vendor_admin" and not _is_non_data_label(cname_row):
                        c_match = tenant_db.fetch_one(
                            "SELECT client_id FROM clients WHERE lower(client_name) = lower(:n) LIMIT 1",
                            {"n": cname_row},
                        )
                        if c_match:
                            row_client_id = str(c_match["client_id"])
                    ml = int(round(_num(r, "monthly_liters", 100000)))
                    dm = int(round(_num(r, "duration_months", 3)))
                    kma = _num(r, "km_asphalt", 0.0)
                    kmna = _num(r, "km_non_asphalt", 0.0)
                    kmp = _num(r, "km_pumpy", 0.0)
                    if ml < 0 or dm < 0 or kma < 0 or kmna < 0 or kmp < 0:
                        raise ServiceError(400, f"Sheet '{sname}': negative quantity or KM distance in Budget Breakdown.")
                    hub_dest = _val(r, "hub_destination", "Aden FO | Aden")
                    payload_bl: dict[str, Any] = {
                        "tenant_id": tenant_id,
                        "client_id": row_client_id,
                        "facility_name": fname,
                        "hub_destination": hub_dest,
                        "monthly_liters": max(1, ml),
                        "duration_months": max(1, dm),
                    }
                    if role == "vendor_admin":
                        payload_bl.update({"km_asphalt": kma, "km_non_asphalt": kmna, "km_pumpy": kmp})
                    existing_bl = tenant_db.fetch_one(
                        "SELECT id, facility_id FROM budget_lines WHERE lower(facility_name) = lower(:fn) AND deleted_at IS NULL LIMIT 1",
                        {"fn": fname},
                    )
                    if existing_bl:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
                        bl_rids = [str(x) for x in (existing_bl["id"], existing_bl.get("facility_id")) if x is not None]
                        wb_svc.assert_workbook_target_unlocked(
                            active_locks,
                            sheet_key="budget_breakdown",
                            row_ids=bl_rids,
                            col_keys=list(col_map.keys()),
                        )
                        wb_svc.update_v9_budget_line(tenant_db, actor, int(existing_bl["id"]), payload_bl, autocommit=False)
                        upd_cnt += 1
                    else:
                        wb_svc.create_v9_budget_line(tenant_db, actor, payload_bl, autocommit=False)
                        imp_cnt += 1

            elif target == "subcontractor_rate_card":
                for r in data_rows:
                    fname = _val(r, "facility_name")
                    if not fname or _is_non_data_label(fname) or _is_pure_integer_label(fname):
                        continue
                    row_sub_id = resolved_sub_id
                    sname_row = _val(r, "subcontractor_name")
                    if sname_row and role == "vendor_admin" and not _is_non_data_label(sname_row):
                        s_match = tenant_db.fetch_one(
                            "SELECT subcontractor_id FROM subcontractors WHERE lower(vendor_name) = lower(:n) LIMIT 1",
                            {"n": sname_row},
                        )
                        if s_match:
                            row_sub_id = str(s_match["subcontractor_id"])
                    ml = int(round(_num(r, "assigned_monthly_liters", 100000)))
                    dm = int(round(_num(r, "duration_months", 3)))
                    wr = _num(r, "water_rate_usd_m3", 0.0)
                    ar = _num(r, "asphalt_rate_usd_km", 0.0)
                    nar = _num(r, "non_asphalt_rate_usd_km", 0.0)
                    pr = _num(r, "pumpy_rate_usd_km", 0.0)
                    kma = _num(r, "km_asphalt", 0.0)
                    kmna = _num(r, "km_non_asphalt", 0.0)
                    kmp = _num(r, "km_pumpy", 0.0)
                    if any(x < 0 for x in (ml, dm, wr, ar, nar, pr, kma, kmna, kmp)):
                        raise ServiceError(400, f"Sheet '{sname}': negative rate or distance in Subcontractor Rate Card.")
                    existing_sr = tenant_db.fetch_one(
                        "SELECT id FROM subcontractor_rate_lines WHERE lower(facility_name) = lower(:fn) AND deleted_at IS NULL LIMIT 1",
                        {"fn": fname},
                    )
                    payload_sr = {
                        "tenant_id": tenant_id,
                        "subcontractor_id": row_sub_id,
                        "facility_name": fname,
                        "governorate_area": _val(r, "governorate_area", "Aden"),
                        "assigned_monthly_liters": max(1, ml),
                        "duration_months": max(1, dm),
                        "water_rate_usd_m3": wr,
                        "asphalt_rate_usd_km": ar,
                        "non_asphalt_rate_usd_km": nar,
                        "pumpy_rate_usd_km": pr,
                        "km_asphalt": kma,
                        "km_non_asphalt": kmna,
                        "km_pumpy": kmp,
                    }
                    if existing_sr:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
                        wb_svc.assert_workbook_target_unlocked(
                            active_locks,
                            sheet_key="subcontractor_rate_card",
                            row_ids=[str(existing_sr["id"])],
                            col_keys=list(col_map.keys()),
                        )
                        wb_svc.upsert_v1_rate_line(tenant_db, actor, payload_sr, line_id=int(existing_sr["id"]), autocommit=False)
                        upd_cnt += 1
                    else:
                        wb_svc.upsert_v1_rate_line(tenant_db, actor, payload_sr, autocommit=False)
                        imp_cnt += 1

            elif target in ("waybill_trip_log", "daily_delivery_log"):
                closed_periods = wb_svc._get_closed_periods(tenant_db)
                facs = tenant_db.fetch_all("SELECT id, name FROM health_facilities WHERE deleted_at IS NULL")
                by_name = {str(f["name"]).strip().lower(): int(f["id"]) for f in facs}

                # Wide 365-day matrix import for Daily Delivery Log (Facility col + date header columns!)
                if target == "daily_delivery_log" and item.get("matrix_mode") == "wide_365":
                    fac_ci = int(item.get("facility_col_index", 1))
                    date_cols = item.get("date_columns") or []
                    for r in data_rows:
                        fname = str(r[fac_ci] if fac_ci < len(r) else "").strip()
                        if not fname:
                            continue
                        fid = by_name.get(fname.lower())
                        if fid is None and facs:
                            fid = int(facs[0]["id"])
                        if fid is None:
                            continue
                        for dc in date_cols:
                            ci = int(dc["col_index"])
                            dt_raw = str(dc["iso_date"])[:10]
                            raw_qty = r[ci] if ci < len(r) else None
                            if raw_qty is None or str(raw_qty).strip() == "":
                                continue
                            try:
                                qty = int(round(float(str(raw_qty).replace(",", "").strip())))
                            except ValueError:
                                continue
                            if qty < 0:
                                raise ServiceError(400, f"Sheet '{sname}': negative liters ({qty}).")
                            if qty == 0:
                                continue
                            if dt_raw[:7] in closed_periods:
                                _push_warning("CLOSED_PERIOD", "daily_delivery_log", "hub.warn.closedPeriod", f"{fname} ({dt_raw})")
                                continue
                            wb_svc.assert_workbook_target_unlocked(
                                active_locks,
                                sheet_key="daily_delivery_log",
                                row_ids=[str(fid)],
                                col_keys=[dt_raw, "qty_liters"],
                            )
                            existing_dl = tenant_db.fetch_one(
                                "SELECT id, status, pod_signed, qty_liters FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = :dt AND deleted_at IS NULL LIMIT 1",
                                {"fid": fid, "dt": dt_raw},
                            )
                            if existing_dl:
                                if mode == "append_only":
                                    skipped_existing += 1
                                    continue
                                st = str(existing_dl.get("status") or "").lower()
                                is_verified = st in ("verified", "invoiced", "settled")
                                is_genuine_signed = bool(existing_dl.get("pod_signed")) and wb_svc._to_int(existing_dl.get("qty_liters"), 0) > 0
                                if is_verified or is_genuine_signed:
                                    _push_warning("SIGNED_OR_VERIFIED", "daily_delivery_log", "hub.warn.signedOrVerified", f"{fname} ({dt_raw})")
                                    continue
                                tenant_db.execute(
                                    "UPDATE daily_deliveries SET qty_liters = :q, delivered_m3 = :m3, trip_count = :tc WHERE id = :id",
                                    {"q": qty, "m3": round(qty / 1000.0, 3), "tc": max(1, (qty + 9999) // 10000), "id": existing_dl["id"]},
                                )
                                upd_cnt += 1
                            else:
                                tenant_db.execute(
                                    """
                                    INSERT INTO daily_deliveries (
                                        client_id, facility_id, subcontractor_id, delivery_date,
                                        planned_m3, delivered_m3, qty_liters, trip_count,
                                        waybill_no, tanker_clean, pod_signed, status
                                    ) VALUES (:cid, :fid, :sid, :dt, :m3, :m3, :q, 1, :wb, :cln, :pod, 'Pending')
                                    """,
                                    {
                                        "cid": resolved_client_id, "fid": fid, "sid": resolved_sub_id,
                                        "dt": dt_raw, "m3": round(qty / 1000.0, 3), "q": qty,
                                        "wb": f"DL-{dt_raw}-F{fid}",
                                        "cln": True if tenant_db.is_sqlalchemy else 1,
                                        "pod": False if tenant_db.is_sqlalchemy else 0,
                                    },
                                )
                                imp_cnt += 1
                else:
                    for idx_r, r in enumerate(data_rows, start=1):
                        fname = _val(r, "facility_name")
                        dt_raw = excel_svc.normalize_excel_date(_val(r, "delivery_date"))
                        qty = int(round(_num(r, "qty_delivered_liters" if target == "waybill_trip_log" else "qty_liters", 0)))
                        if qty < 0:
                            raise ServiceError(400, f"Sheet '{sname}': negative liters ({qty}).")
                        if not dt_raw or qty == 0:
                            continue
                        if dt_raw[:7] in closed_periods:
                            flags.append(f"Row {idx_r} ({dt_raw}) skipped: accounting period {dt_raw[:7]} is closed.")
                            _push_warning("CLOSED_PERIOD", target, "hub.warn.closedPeriod", f"{fname or f'Row {idx_r}'} ({dt_raw})")
                            continue
                        fid = by_name.get(fname.lower())
                        if fid is None and facs:
                            fid = int(facs[0]["id"])
                        if fid is None:
                            continue
                        if target == "waybill_trip_log":
                            wb_no = _val(r, "waybill_dn_no") or f"WB-UNI-{idx_r}"
                            existing_wb = tenant_db.fetch_one(
                                "SELECT id, receiver_locked, receiver_sign_status FROM waybill_trip_logs WHERE lower(waybill_dn_no) = lower(:w) AND deleted_at IS NULL LIMIT 1",
                                {"w": wb_no},
                            )
                            if existing_wb:
                                if mode == "append_only":
                                    skipped_existing += 1
                                    continue
                                wb_svc.assert_workbook_target_unlocked(
                                    active_locks,
                                    sheet_key="waybill_trip_log",
                                    row_ids=[str(existing_wb["id"])],
                                    col_keys=list(col_map.keys()),
                                )
                                if bool(existing_wb.get("receiver_locked")) or str(existing_wb.get("receiver_sign_status") or "") == "Signed":
                                    flags.append(f"Waybill '{wb_no}' skipped: signed POD is locked.")
                                    _push_warning("SIGNED_POD", "waybill_trip_log", "hub.warn.signedPod", f"{wb_no} ({dt_raw})")
                                    continue
                            wb_svc.create_waybill_trip_log(
                                tenant_db,
                                actor,
                                {
                                    "delivery_date": dt_raw,
                                    "waybill_dn_no": wb_no,
                                    "facility_id": fid,
                                    "facility_name": fname or f"Facility #{fid}",
                                    "subcontractor_id": resolved_sub_id,
                                    "truck_plate": _val(r, "truck_plate"),
                                    "driver_name_phone": _val(r, "driver_name_phone"),
                                    "qty_delivered_liters": qty,
                                    "frc_chlorine_mg_l": _num(r, "frc_chlorine_mg_l", 0.35),
                                    "tanker_clean": excel_svc._parse_yes_no_flag(_val(r, "tanker_clean"), default=True),
                                    "receiver_sign_status": "Pending",
                                    "remarks": _val(r, "remarks"),
                                },
                                autocommit=False,
                            )
                            imp_cnt += 1
                        else:
                            wb_svc.assert_workbook_target_unlocked(
                                active_locks,
                                sheet_key="daily_delivery_log",
                                row_ids=[str(fid)],
                                col_keys=[dt_raw, "qty_liters"],
                            )
                            existing_dl = tenant_db.fetch_one(
                                "SELECT id, status, pod_signed, qty_liters FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = :dt AND deleted_at IS NULL LIMIT 1",
                                {"fid": fid, "dt": dt_raw},
                            )
                            if existing_dl:
                                if mode == "append_only":
                                    skipped_existing += 1
                                    continue
                                st = str(existing_dl.get("status") or "").lower()
                                is_verified = st in ("verified", "invoiced", "settled")
                                is_genuine_signed = bool(existing_dl.get("pod_signed")) and wb_svc._to_int(existing_dl.get("qty_liters"), 0) > 0
                                if is_verified or is_genuine_signed:
                                    flags.append(f"Delivery ({dt_raw}, facility #{fid}) skipped: signed/verified.")
                                    _push_warning("SIGNED_OR_VERIFIED", "daily_delivery_log", "hub.warn.signedOrVerified", f"{fname or f'HF #{fid}'} ({dt_raw})")
                                    continue
                                tenant_db.execute(
                                    "UPDATE daily_deliveries SET qty_liters = :q, delivered_m3 = :m3, trip_count = :tc WHERE id = :id",
                                    {"q": qty, "m3": round(qty / 1000.0, 3), "tc": max(1, (qty + 9999) // 10000), "id": existing_dl["id"]},
                                )
                                upd_cnt += 1
                            else:
                                tenant_db.execute(
                                    """
                                    INSERT INTO daily_deliveries (
                                        client_id, facility_id, subcontractor_id, delivery_date,
                                        planned_m3, delivered_m3, qty_liters, trip_count,
                                        waybill_no, tanker_clean, pod_signed, status
                                    ) VALUES (:cid, :fid, :sid, :dt, :m3, :m3, :q, 1, :wb, :cln, :pod, 'Pending')
                                    """,
                                    {
                                        "cid": resolved_client_id, "fid": fid, "sid": resolved_sub_id,
                                        "dt": dt_raw, "m3": round(qty / 1000.0, 3), "q": qty,
                                        "wb": f"DL-{dt_raw}-F{fid}",
                                        "cln": True if tenant_db.is_sqlalchemy else 1,
                                        "pod": False if tenant_db.is_sqlalchemy else 0,
                                    },
                                )
                                imp_cnt += 1

            per_sheet.append({
                "sheet_name": sname,
                "target_entity": target,
                "imported": imp_cnt,
                "updated": upd_cnt,
                "skipped_existing": skipped_existing,
                "ignored_columns": item["ignored_columns"],
                "variance_flags": flags,
                "status": "Applied",
            })

        tenant_db.commit()
    except Exception:
        tenant_db.rollback()
        raise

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
            entity_counts[key] = int((tenant_db.fetch_one(sql) or {}).get("c") or 0)
        except Exception:
            entity_counts[key] = 0

    for lta_w in preview.get("lta_tamper_warnings") or []:
        _push_warning("LTA_LOCKED_DIFF", "reference_lta_locked", "hub.warn.ltaLockedDiff", str(lta_w))

    warning_summary = [
        {
            "code": code,
            "sheet_key": sk,
            "reason_key": rk,
            "affected_count": len(samples),
            "sample_items": samples[:12],
        }
        for (code, sk, rk), samples in warning_buckets.items()
    ]

    return {
        "filename": filename,
        "format": fmt,
        "encoding": encoding,
        "delimiter": delimiter,
        "import_mode": mode,
        "snapshot_id": snapshot_id,
        "sheets_imported": len(per_sheet),
        "cleaned_summary": cleaned_summary,
        "atomic": True,
        "resolved_client_id": resolved_client_id,
        "resolved_subcontractor_id": resolved_sub_id,
        "resolved_subcontractor_name": resolved_sub_name or effective_sub_name or None,
        "unlock_reference_rates": bool(unlock_reference_rates),
        "per_sheet": per_sheet,
        "ignored_sheets": preview["ignored_sheets"],
        "lta_tamper_warnings": preview["lta_tamper_warnings"],
        "warning_summary": warning_summary,
        "entity_counts": entity_counts,
    }


# ---------------------------------------------------------------------------
# Multi-Format Export: UTF-8 BOM CSV & Branded RTL/LTR PDF
# ---------------------------------------------------------------------------

def _extract_export_table(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: Mapping[str, Any],
    sheet: str,
    year: int = 2026,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
) -> tuple[str, list[str], list[list[Any]]]:
    """Enforces strict per-portal RBAC and extracts (title, headers, rows) for CSV/PDF export."""
    from auth import normalize_role
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    clean_sheet = str(sheet or "executive_dashboard").strip().lower()
    if clean_sheet not in SHEET_READ_ROLES:
        raise ServiceError(400, f"Unsupported export sheet '{clean_sheet}'.")
    if role not in SHEET_READ_ROLES[clean_sheet]:
        raise ServiceError(403, f"Role '{role}' is not authorized to export '{clean_sheet}'.")

    bound_cid = str(actor.get("client_id") or "") if role == "client_portal" else client_id
    bound_sid = str(actor.get("subcontractor_id") or "") if role == "subcontractor_portal" else subcontractor_id

    if clean_sheet == "budget_breakdown":
        res = wb_svc.list_v9_budget_lines(tenant_db, actor, client_id=bound_cid)
        headers = ["Facility", "Hub / Destination", "Monthly Liters", "Months", "Total Liters", "KM Asphalt", "Unit Rate (USD/m3)", "Monthly (USD)", "Total Period (USD)"]
        rows = [
            [
                i.get("facility_name", ""), i.get("hub_destination", ""),
                i.get("monthly_liters", 0), i.get("duration_months", 3), i.get("total_liters", 0),
                i.get("km_asphalt", 0), round(float(i.get("total_unit_rate_usd_m3") or 0), 2),
                round(float(i.get("monthly_cost_usd") or 0), 2), round(float(i.get("total_period_cost_usd") or 0), 2),
            ]
            for i in res.get("items", [])
        ]
        return "Budget Breakdown", headers, rows

    if clean_sheet == "subcontractor_rate_card":
        res = wb_svc.list_v1_rate_lines(tenant_db, actor, subcontractor_id=bound_sid)
        headers = ["Facility", "Governorate", "Monthly Liters", "Months", "Water USD/m3", "Asphalt USD/KM", "Total Rate USD/m3", "Monthly Payable USD", "Total Payable USD"]
        rows = [
            [
                i.get("facility_name", ""), i.get("governorate_area", ""),
                i.get("assigned_monthly_liters", 0), i.get("duration_months", 3),
                round(float(i.get("water_rate_usd_m3") or 0), 2), round(float(i.get("asphalt_rate_usd_km") or 0), 2),
                round(float(i.get("total_rate_usd_m3") or 0), 2), round(float(i.get("monthly_payable_usd") or 0), 2),
                round(float(i.get("contracted_payable_usd") or 0), 2),
            ]
            for i in res.get("items", [])
        ]
        return "Subcontractor Rate Card", headers, rows

    if clean_sheet == "beneficiaries_hf":
        items = wb_svc.list_beneficiaries_hf(tenant_db, tenant_id=tenant_id, actor=actor, client_id=bound_cid)
        is_sub = role == "subcontractor_portal"
        headers = (
            ["HF Code", "Health Facility", "Governorate", "District", "Monthly Liters", "Months", "Status"]
            if is_sub
            else ["HF Code", "Health Facility", "Governorate", "Hub / Destination", "Focal Point", "Monthly Liters", "Months", "Status"]
        )
        rows = [
            (
                [b.get("hf_code", ""), b.get("hf_name", ""), b.get("governorate", ""), b.get("district", ""), b.get("target_monthly_liters", 0), b.get("duration_months", 3), b.get("status", "active")]
                if is_sub
                else [b.get("hf_code", ""), b.get("hf_name", ""), b.get("governorate", ""), b.get("hub_destination", ""), b.get("focal_point_name", ""), b.get("target_monthly_liters", 0), b.get("duration_months", 3), b.get("status", "active")]
            )
            for b in items
        ]
        return "Beneficiaries & HFs", headers, rows

    if clean_sheet == "water_sources":
        src_rows = tenant_db.fetch_all("SELECT * FROM water_sources WHERE deleted_at IS NULL ORDER BY code, name")
        is_admin = role == "vendor_admin"
        headers = (
            ["Code", "Water Source", "Governorate", "Permit No", "Capacity m3/d", "Cost USD/m3", "Approval Status"]
            if is_admin
            else ["Code", "Water Source", "Governorate", "Permit No", "Capacity m3/d", "Approval Status"]
        )
        rows = [
            (
                [s.get("code", ""), s.get("name", ""), s.get("governorate", ""), s.get("authority_approval_no", ""), s.get("daily_capacity_m3", 0), s.get("cost_per_m3_usd", 0), s.get("approval_status", "pending_test")]
                if is_admin
                else [s.get("code", ""), s.get("name", ""), s.get("governorate", ""), s.get("authority_approval_no", ""), s.get("daily_capacity_m3", 0), s.get("approval_status", "pending_test")]
            )
            for s in src_rows
        ]
        return "Water Sources", headers, rows

    if clean_sheet == "periodic_reports":
        wb_kind = "v1" if role == "subcontractor_portal" else "v9"
        rollup = wb_svc.build_periodic_report_rollup(
            tenant_db, actor, workbook=wb_kind, year=year, client_id=bound_cid, subcontractor_id=bound_sid
        )
        headers = ["Month", "Active Days", "Delivered Liters", "Delivered m3", "Est. Value (USD)", "Share %", "Target Liters/Mo"]
        rows = [
            [
                m["period_yyyy_mm"], m["active_days"], m["delivered_liters"],
                round(float(m["delivered_m3"]), 2), round(float(m["est_value_usd"]), 2),
                round(float(m["share_of_annual_pct"]), 1), m["target_liters_mo"],
            ]
            for m in rollup.get("months", [])
        ]
        return f"Periodic Reports ({year})", headers, rows

    if clean_sheet == "waybill_trip_log":
        wbs = tenant_db.fetch_all("SELECT * FROM waybill_trip_logs WHERE deleted_at IS NULL ORDER BY delivery_date DESC LIMIT 250")
        headers = ["Date", "Waybill No", "Facility", "Truck Plate", "Driver", "Liters", "FRC mg/L", "Receiver Sign"]
        rows = [
            [
                w.get("delivery_date", ""), w.get("waybill_dn_no", ""), w.get("facility_name", ""),
                w.get("truck_plate", ""), w.get("driver_name_phone", ""), w.get("qty_delivered_liters", 0),
                w.get("frc_chlorine_mg_l", ""), w.get("receiver_sign_status", "Pending"),
            ]
            for w in wbs
        ]
        return "Waybill & Trip Log", headers, rows

    # Default: executive_dashboard or daily_delivery_log
    dels = tenant_db.fetch_all(
        """
        SELECT d.delivery_date, f.name AS facility_name, d.qty_liters, d.delivered_m3, d.waybill_no, d.status
        FROM daily_deliveries d
        LEFT JOIN health_facilities f ON f.id = d.facility_id
        WHERE d.deleted_at IS NULL
        ORDER BY d.delivery_date DESC LIMIT 250
        """
    )
    headers = ["Delivery Date", "Health Facility", "Qty (Liters)", "Volume (m3)", "Waybill Ref", "Status"]
    rows = [
        [d.get("delivery_date", ""), d.get("facility_name", ""), d.get("qty_liters", 0), d.get("delivered_m3", 0), d.get("waybill_no", ""), d.get("status", "")]
        for d in dels
    ]
    title = "Executive Summary" if clean_sheet == "executive_dashboard" else f"Daily Delivery Log ({year})"
    return title, headers, rows


def export_sheet_csv(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    sheet: str = "budget_breakdown",
    year: int = 2026,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
) -> tuple[str, bytes]:
    """Exports the requested role-scoped sheet as UTF-8 with BOM CSV (Arabic-safe in Excel)."""
    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    _, headers, rows = _extract_export_table(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        sheet=sheet,
        year=year,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
    )
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(headers)
    for r in rows:
        writer.writerow(["" if v is None else v for v in r])
    csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    return f"{slug}_{sheet}_{year}.csv", csv_bytes


def _shape_pdf_text(val: Any) -> str:
    txt = str(val if val is not None else "")
    if not txt:
        return ""
    if any("\u0600" <= ch <= "\u06FF" for ch in txt):
        try:
            import arabic_reshaper
            from bidi.algorithm import get_display

            return get_display(arabic_reshaper.reshape(txt))
        except Exception:
            return txt
    return txt


def export_sheet_pdf(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    sheet: str = "executive_dashboard",
    lang: str = "en",
    year: int = 2026,
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
) -> tuple[str, bytes]:
    """Exports a branded, RTL/LTR print-ready landscape A4 PDF report for the active tenant."""
    from fpdf import FPDF

    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    title, headers, rows = _extract_export_table(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        sheet=sheet,
        year=year,
        client_id=client_id,
        subcontractor_id=subcontractor_id,
    )
    org_name = str(tenant.get("org_name") or tenant.get("display_name") or tenant.get("slug") or "Water Trucking ERP")
    hex_color = str(tenant.get("primary_color") or "#1B54B2").lstrip("#")
    try:
        r_c, g_c, b_c = int(hex_color[0:2], 16), int(hex_color[2:4], 16), int(hex_color[4:6], 16)
    except Exception:
        r_c, g_c, b_c = 27, 84, 178

    pdf = FPDF(orientation="L", unit="mm", format="A4")
    pdf.set_auto_page_break(auto=True, margin=14)
    pdf.add_page()

    font_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    bold_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    use_unicode = os.path.exists(font_path)
    if use_unicode:
        pdf.add_font("DejaVu", "", font_path)
        pdf.add_font("DejaVu", "B", bold_path if os.path.exists(bold_path) else font_path)
        font_family = "DejaVu"
    else:
        font_family = "Helvetica"

    is_rtl = str(lang or "en").lower().startswith("ar")
    align = "R" if is_rtl else "L"

    # Branded Navy Header Banner
    pdf.set_fill_color(r_c, g_c, b_c)
    pdf.rect(10, 10, 277, 22, "F")
    pdf.set_xy(14, 13)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 13)
    pdf.cell(269, 8, _shape_pdf_text(f"{org_name} — {title}"), new_x="LMARGIN", new_y="NEXT", align=align)
    pdf.set_xy(14, 22)
    pdf.set_font(font_family, "", 8.5)
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    meta_line = f"Year: {year}  |  Records: {len(rows)}  |  Generated: {stamp}"
    pdf.cell(269, 6, _shape_pdf_text(meta_line), new_x="LMARGIN", new_y="NEXT", align=align)

    pdf.ln(7)
    col_count = max(1, len(headers))
    col_w = 277.0 / col_count

    # Table Header
    pdf.set_fill_color(30, 108, 158)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 8)
    for h in (list(reversed(headers)) if is_rtl else headers):
        pdf.cell(col_w, 8, _shape_pdf_text(h)[:28], border=1, align=align, fill=True)
    pdf.ln()

    # Table Body
    pdf.set_text_color(15, 23, 42)
    pdf.set_font(font_family, "", 7.5)
    if not rows:
        pdf.cell(277, 10, _shape_pdf_text("No records available for the selected scope."), border=1, align="C")
        pdf.ln()
    else:
        for idx, row in enumerate(rows[:180]):
            if idx % 2 == 1:
                pdf.set_fill_color(241, 245, 249)
                fill = True
            else:
                pdf.set_fill_color(255, 255, 255)
                fill = False
            ordered = list(reversed(row)) if is_rtl else row
            for val in ordered:
                pdf.cell(col_w, 7, _shape_pdf_text(val)[:28], border=1, align=align, fill=fill)
            pdf.ln()

    raw_pdf = bytes(pdf.output())
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    return f"{slug}_{sheet}_{year}.pdf", raw_pdf


# ---------------------------------------------------------------------------
# Official Tenant-Branded Operational Forms (F-01 to F-09):
# Live Workbook Hydration + Branded EN/AR RTL PDF & UTF-8 BOM CSV Export
# ---------------------------------------------------------------------------

FORM_RBAC: dict[str, set[str]] = {
    "F-01": {"vendor_admin", "subcontractor_portal"},
    "F-02": {"vendor_admin", "water_source_portal", "client_portal"},
    "F-03": {"vendor_admin", "client_portal", "beneficiary_portal"},
    "F-04": {"vendor_admin", "subcontractor_portal"},
    "F-05": {"vendor_admin", "water_source_portal", "subcontractor_portal"},
    "F-06": {"vendor_admin", "client_portal", "beneficiary_portal"},
    "F-07": {"vendor_admin", "subcontractor_portal", "client_portal"},
    "F-08": {"vendor_admin", "client_portal", "beneficiary_portal"},
    "F-09": {"vendor_admin", "client_portal"},
}

FORM_TITLES: dict[str, tuple[str, str]] = {
    "F-01": ("Quarterly Tanker Inspection", "فحص الصهاريج الربع سنوي"),
    "F-02": ("Water Source Agreement & Authority Approval", "اتفاقية وموافقة مصادر المياه"),
    "F-03": ("Implementation Plan & Monthly Targets", "خطة التنفيذ والأهداف الشهرية"),
    "F-04": ("Transport Truck Readiness Checklist", "قائمة جاهزية صهاريج النقل"),
    "F-05": ("Filling & SOP-01 Chlorination Record", "سجل التعبئة والكلورة (SOP-01)"),
    "F-06": ("Delivery & Beneficiary Receipt Inspection", "فحص التسليم واستلام المرفق المستفيد"),
    "F-07": ("Transport & Movement Log", "سجل الحركة والنقل والتوصيل"),
    "F-08": ("Daily / Monthly Achievement Mapping", "خريطة الإنجاز اليومي والشهري"),
    "F-09": ("Official Service Invoice", "فاتورة الخدمة الرسمية"),
}


def extract_operational_form_data(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    form_code: str,
    lang: str = "en",
) -> dict[str, Any]:
    """
    Live-hydrates operational form F-01 through F-09 from PostgreSQL workbook & operational tables
    with strict per-portal RBAC (403 on unauthorized form) and zero-knowledge counterparty redaction.
    """
    from auth import normalize_role
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    code = str(form_code or "").strip().upper()
    if code not in FORM_RBAC:
        raise ServiceError(400, f"Unknown operational form code '{form_code}'. Expected F-01 through F-09.")

    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in FORM_RBAC[code]:
        raise ServiceError(403, f"Role '{role}' is not authorized to access operational form {code}.")

    is_ar = str(lang or "en").lower().startswith("ar")
    title = FORM_TITLES[code][1] if is_ar else FORM_TITLES[code][0]
    bound_client = str(actor.get("client_id") or "") if role == "client_portal" else None
    bound_sub = str(actor.get("subcontractor_id") or actor.get("sub") or "") if role == "subcontractor_portal" else None
    bound_src = str(actor.get("water_source_id") or "") if role == "water_source_portal" else None
    bound_fac = int(actor["facility_id"]) if role == "beneficiary_portal" and str(actor.get("facility_id") or "").isdigit() else None

    headers: list[str] = []
    rows: list[list[Any]] = []
    records: list[dict[str, Any]] = []

    if code in ("F-01", "F-04"):
        headers = (
            ["رقم اللوحة", "الرمز", "السعة (م³)", "البطانة", "الأسطول", "حالة F-01", "الاستحقاق", "الحالة"]
            if is_ar
            else ["Plate No", "Code", "Capacity (m3)", "Lining", "Fleet", "F-01 Status", "Due Date", "Status"]
        )
        try:
            q = "SELECT * FROM fleet_tankers"
            params: dict[str, Any] = {}
            if bound_sub:
                q += " WHERE subcontractor_id = :sid"
                params["sid"] = bound_sub
            tankers = tenant_db.fetch_all(q, params)
        except Exception:
            tankers = []
        for tk in tankers:
            rec = {
                "id": str(tk.get("id") or ""),
                "plate_no": tk.get("plate_no") or "",
                "internal_code": tk.get("internal_code") or "—",
                "capacity_m3": float(tk.get("capacity_m3") or 0),
                "tank_material": tk.get("tank_material") or "Standard",
                "fleet_type": ("احتياطي" if tk.get("is_backup_fleet") else "أساسي") if is_ar else ("Backup" if tk.get("is_backup_fleet") else "Primary"),
                "f01_status": str(tk.get("quarterly_f01_status") or "pending"),
                "f01_due": str(tk.get("quarterly_f01_due") or "—")[:10],
                "active": bool(tk.get("active", True)),
            }
            records.append(rec)
            rows.append([
                rec["plate_no"], rec["internal_code"], rec["capacity_m3"], rec["tank_material"],
                rec["fleet_type"], rec["f01_status"], rec["f01_due"],
                ("نشط" if rec["active"] else "معزول") if is_ar else ("Active" if rec["active"] else "Isolated"),
            ])

    elif code == "F-02":
        if role == "client_portal":
            headers = (
                ["رمز المصدر", "المحافظة", "السعة اليومية (م³)", "حالة الاعتماد"]
                if is_ar
                else ["Source Code", "Governorate", "Daily Capacity (m3)", "Approval Status"]
            )
        else:
            headers = (
                ["رمز المصدر", "اسم المصدر", "المحافظة", "رقم التصريح", "السعة اليومية (م³)", "التكلفة ($/م³)", "حالة الاعتماد"]
                if is_ar
                else ["Source Code", "Source Name", "Governorate", "Authority Permit", "Daily Capacity (m3)", "Cost (USD/m3)", "Approval Status"]
            )
        q = "SELECT * FROM water_sources WHERE deleted_at IS NULL"
        params = {}
        if bound_src:
            q += " AND id = :sid"
            params["sid"] = bound_src
        srcs = tenant_db.fetch_all(q + " ORDER BY code ASC", params)
        for ws in srcs:
            if role == "client_portal":
                rec = {
                    "id": str(ws["id"]),
                    "code": ws.get("code") or "",
                    "governorate": ws.get("governorate") or "",
                    "daily_capacity_m3": float(ws.get("daily_capacity_m3") or 0),
                    "approval_status": ws.get("approval_status") or "pending_test",
                }
                records.append(rec)
                rows.append([rec["code"], rec["governorate"], rec["daily_capacity_m3"], rec["approval_status"]])
            else:
                rec = {
                    "id": str(ws["id"]),
                    "code": ws.get("code") or "",
                    "name": ws.get("name") or "",
                    "governorate": ws.get("governorate") or "",
                    "authority_approval_no": ws.get("authority_approval_no") or "—",
                    "daily_capacity_m3": float(ws.get("daily_capacity_m3") or 0),
                    "cost_per_m3_usd": float(ws.get("cost_per_m3_usd") or 0) if role == "vendor_admin" else None,
                    "approval_status": ws.get("approval_status") or "pending_test",
                }
                records.append(rec)
                rows.append([
                    rec["code"], rec["name"], rec["governorate"], rec["authority_approval_no"],
                    rec["daily_capacity_m3"],
                    f"${rec['cost_per_m3_usd']:.2f}" if rec["cost_per_m3_usd"] is not None else "—",
                    rec["approval_status"],
                ])

    elif code in ("F-03", "F-08"):
        headers = (
            ["الشهر", "المرفق الصحي المستفيد", "المحور / الوجهة", "المستهدف (لتر)", "المُسلّم (لتر)", "نسبة الإنجاز %", "الحالة"]
            if is_ar
            else ["Period", "Beneficiary Facility", "Hub / Destination", "Target (L)", "Delivered (L)", "Achievement %", "Status"]
        )
        # Live hydration directly from active budget_lines + daily_deliveries!
        bl_clauses = ["deleted_at IS NULL"]
        bl_params: dict[str, Any] = {}
        if bound_client:
            bl_clauses.append("client_id = :cid")
            bl_params["cid"] = bound_client
        if bound_fac is not None:
            bl_clauses.append("facility_id = :fid")
            bl_params["fid"] = bound_fac
        bls = tenant_db.fetch_all(f"SELECT * FROM budget_lines WHERE {' AND '.join(bl_clauses)} ORDER BY id ASC", bl_params)
        del_rows = tenant_db.fetch_all(
            "SELECT facility_id, COALESCE(SUM(qty_liters), 0) AS total_l, MAX(delivery_date) AS latest_dt FROM daily_deliveries WHERE deleted_at IS NULL GROUP BY facility_id"
        )
        del_by_fid = {int(d["facility_id"]): (int(d["total_l"] or 0), str(d.get("latest_dt") or "")[:7]) for d in del_rows if d.get("facility_id") is not None}
        default_period = datetime.now(timezone.utc).strftime("%Y-%m")

        for b in bls:
            fid = int(b["facility_id"]) if b.get("facility_id") is not None else 0
            target_l = int(b.get("total_liters") or (int(b.get("monthly_liters") or 0) * max(1, int(b.get("duration_months") or 1))))
            delivered_l, latest_per = del_by_fid.get(fid, (0, ""))
            pct = round((delivered_l / target_l) * 100.0, 1) if target_l > 0 else 0.0
            status_lbl = (
                ("مكتمل" if pct >= 100 else "قيد التنفيذ" if delivered_l > 0 else "مخطط")
                if is_ar
                else ("Completed" if pct >= 100 else "In Progress" if delivered_l > 0 else "Planned")
            )
            rec = {
                "id": f"plan-bl-{b['id']}",
                "period": latest_per or default_period,
                "facility_id": fid,
                "facility_name": b.get("facility_name") or f"HF #{fid}",
                "hub_destination": b.get("hub_destination") or "—",
                "target_liters": target_l,
                "delivered_liters": delivered_l,
                "achievement_pct": pct,
                "status": status_lbl,
            }
            records.append(rec)
            rows.append([
                rec["period"], rec["facility_name"], rec["hub_destination"],
                f"{target_l:,}", f"{delivered_l:,}", f"{pct:.1f}%", status_lbl,
            ])

    elif code in ("F-05", "F-06", "F-07"):
        headers = (
            ["التاريخ", "مرجع البوليصة", "المرفق الصحي", "الكمية (لتر)", "الكلور (ملغم/لتر)", "نظافة الصهريج", "توقيع الاستلام", "الحالة"]
            if is_ar
            else ["Date", "Waybill Ref", "Health Facility", "Quantity (L)", "FRC (mg/L)", "Tanker Clean", "POD Signed", "Status"]
        )
        wb_clauses = ["deleted_at IS NULL"]
        wb_params: dict[str, Any] = {}
        if bound_sub:
            wb_clauses.append("subcontractor_id = :sid")
            wb_params["sid"] = bound_sub
        if bound_fac is not None:
            wb_clauses.append("facility_id = :fid")
            wb_params["fid"] = bound_fac
        wbs = tenant_db.fetch_all(
            f"SELECT * FROM waybill_trip_logs WHERE {' AND '.join(wb_clauses)} ORDER BY delivery_date DESC, id DESC LIMIT 150",
            wb_params,
        )
        if wbs:
            for w in wbs:
                rec = {
                    "id": str(w["id"]),
                    "delivery_date": str(w.get("delivery_date") or "")[:10],
                    "waybill_no": w.get("waybill_dn_no") or "",
                    "facility_name": "—" if role == "water_source_portal" else (w.get("facility_name") or f"HF #{w.get('facility_id')}"),
                    "qty_liters": int(w.get("qty_delivered_liters") or 0),
                    "frc_mg_l": float(w["frc_chlorine_mg_l"]) if w.get("frc_chlorine_mg_l") is not None else 0.35,
                    "tanker_clean": bool(w.get("tanker_clean", True)),
                    "pod_signed": str(w.get("receiver_sign_status") or "") == "Signed",
                    "status": str(w.get("receiver_sign_status") or "Pending"),
                }
                records.append(rec)
                rows.append([
                    rec["delivery_date"], rec["waybill_no"], rec["facility_name"], f"{rec['qty_liters']:,}",
                    f"{rec['frc_mg_l']:.2f}", ("نعم" if rec["tanker_clean"] else "لا") if is_ar else ("Yes" if rec["tanker_clean"] else "No"),
                    ("موقّع" if rec["pod_signed"] else "معلق") if is_ar else ("Signed" if rec["pod_signed"] else "Pending"),
                    rec["status"],
                ])
        else:
            # Fallback live hydration from daily_deliveries
            dl_clauses = ["d.deleted_at IS NULL"]
            dl_params: dict[str, Any] = {}
            if bound_client:
                dl_clauses.append("d.client_id = :cid")
                dl_params["cid"] = bound_client
            if bound_sub:
                dl_clauses.append("d.subcontractor_id = :sid")
                dl_params["sid"] = bound_sub
            if bound_fac is not None:
                dl_clauses.append("d.facility_id = :fid")
                dl_params["fid"] = bound_fac
            dels = tenant_db.fetch_all(
                f"""
                SELECT d.*, f.name AS fac_name
                FROM daily_deliveries d
                LEFT JOIN health_facilities f ON f.id = d.facility_id
                WHERE {' AND '.join(dl_clauses)}
                ORDER BY d.delivery_date DESC, d.id DESC LIMIT 150
                """,
                dl_params,
            )
            for d in dels:
                rec = {
                    "id": str(d["id"]),
                    "delivery_date": str(d.get("delivery_date") or "")[:10],
                    "waybill_no": d.get("waybill_no") or f"DL-{d['id']}",
                    "facility_name": "—" if role == "water_source_portal" else (d.get("fac_name") or f"HF #{d.get('facility_id')}"),
                    "qty_liters": int(d.get("qty_liters") or 0),
                    "frc_mg_l": float(d["frc_mg_l"]) if d.get("frc_mg_l") is not None else 0.35,
                    "tanker_clean": bool(d.get("tanker_clean", True)),
                    "pod_signed": bool(d.get("pod_signed", False)),
                    "status": str(d.get("status") or "Pending"),
                }
                records.append(rec)
                rows.append([
                    rec["delivery_date"], rec["waybill_no"], rec["facility_name"], f"{rec['qty_liters']:,}",
                    f"{rec['frc_mg_l']:.2f}", ("نعم" if rec["tanker_clean"] else "لا") if is_ar else ("Yes" if rec["tanker_clean"] else "No"),
                    ("موقّع" if rec["pod_signed"] else "معلق") if is_ar else ("Signed" if rec["pod_signed"] else "Pending"),
                    rec["status"],
                ])

    elif code == "F-09":
        headers = (
            ["التاريخ", "مرجع البوليصة", "المرفق الصحي", "الكمية (لتر)", "سعر الوحدة ($/م³)", "المبلغ ($)", "بوابة الاعتماد"]
            if is_ar
            else ["Date", "Waybill Ref", "Beneficiary Facility", "Volume (L)", "Unit Rate ($/m3)", "Amount (USD)", "F-09 Gate"]
        )
        bl_map = {
            int(b["facility_id"]): float(b.get("total_unit_rate_usd_m3") or 0)
            for b in tenant_db.fetch_all("SELECT facility_id, total_unit_rate_usd_m3 FROM budget_lines WHERE deleted_at IS NULL AND facility_id IS NOT NULL")
        }
        dl_clauses = ["d.deleted_at IS NULL", "d.qty_liters > 0"]
        dl_params = {}
        if bound_client:
            dl_clauses.append("d.client_id = :cid")
            dl_params["cid"] = bound_client
        dels = tenant_db.fetch_all(
            f"""
            SELECT d.*, f.name AS fac_name
            FROM daily_deliveries d
            LEFT JOIN health_facilities f ON f.id = d.facility_id
            WHERE {' AND '.join(dl_clauses)}
            ORDER BY d.delivery_date DESC, d.id DESC LIMIT 150
            """,
            dl_params,
        )
        for d in dels:
            fid = int(d.get("facility_id") or 0)
            qty_l = int(d.get("qty_liters") or 0)
            rate = bl_map.get(fid, 0.0)
            eligible = bool(d.get("pod_signed")) or str(d.get("status") or "").lower() in ("verified", "invoiced", "settled")
            amt = round((qty_l / 1000.0) * rate, 2)
            gate_lbl = (("جاهز للفوترة" if eligible else "مقفل بانتظار POD") if is_ar else ("Ready" if eligible else "Locked (POD Pending)"))
            rec = {
                "id": str(d["id"]),
                "delivery_date": str(d.get("delivery_date") or "")[:10],
                "waybill_no": d.get("waybill_no") or f"DL-{d['id']}",
                "facility_name": d.get("fac_name") or f"HF #{fid}",
                "qty_liters": qty_l,
                "unit_rate_usd_m3": rate,
                "amount_usd": amt if eligible else 0.0,
                "eligible": eligible,
                "gate_status": gate_lbl,
            }
            records.append(rec)
            rows.append([
                rec["delivery_date"], rec["waybill_no"], rec["facility_name"],
                f"{qty_l:,}", f"${rate:.2f}", f"${amt:.2f}" if eligible else "—", gate_lbl,
            ])

    now = datetime.now(timezone.utc)
    slug_val = str(tenant.get("slug") or "tenant")
    date_tag = now.strftime("%Y%m%d")
    serial = f"DOC-{code.replace('-', '')}-{now.year}-{abs(hash(f'{slug_val}:{code}:{date_tag}')) % 9000 + 1000}"
    display_name = str(tenant.get("display_name") or tenant.get("org_name") or slug_val.upper())
    subdomain = str(tenant.get("subdomain") or f"{slug_val}.wts-ye.online")
    return {
        "form_code": code,
        "title": title,
        "lang": "ar" if is_ar else "en",
        "serial": serial,
        "doc_serial": serial,
        "generated_at": now.strftime("%Y-%m-%d %H:%M UTC"),
        "role": role,
        "tenant": {
            "display_name": display_name,
            "subdomain": subdomain,
            "primary_color": str(tenant.get("primary_color") or "#1B4F72"),
            "accent_color": str(tenant.get("accent_color") or "#1E8FBC"),
            "logo_url": str(tenant.get("logo_url") or ""),
        },
        "headers": headers,
        "rows": rows,
        "records": records,
        "record_count": len(records),
    }


def export_operational_form_csv(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    form_code: str,
    lang: str = "en",
) -> tuple[str, bytes]:
    data = extract_operational_form_data(tenant_db, tenant, actor=actor, form_code=form_code, lang=lang)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(data["headers"])
    for r in data["rows"]:
        writer.writerow(["" if v is None else v for v in r])
    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    return f"{slug}_{data['form_code']}_{data['lang']}.csv", ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_operational_form_pdf(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    form_code: str,
    lang: str = "en",
) -> tuple[str, bytes]:
    """Exports an official tenant-branded letterhead A4 PDF for operational forms F-01 through F-09."""
    from fpdf import FPDF

    data = extract_operational_form_data(tenant_db, tenant, actor=actor, form_code=form_code, lang=lang)
    org_name = str(tenant.get("org_name") or tenant.get("display_name") or tenant.get("slug") or "Water Trucking ERP")
    subdomain = str(tenant.get("subdomain") or f"{tenant.get('slug') or 'tenant'}.wts-ye.online")
    hex_color = str(tenant.get("primary_color") or "#1B54B2").lstrip("#")
    try:
        r_c, g_c, b_c = int(hex_color[0:2], 16), int(hex_color[2:4], 16), int(hex_color[4:6], 16)
    except Exception:
        r_c, g_c, b_c = 27, 84, 178

    pdf = FPDF(orientation="L", unit="mm", format="A4")
    pdf.set_auto_page_break(auto=True, margin=14)
    pdf.add_page()

    font_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    bold_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    if os.path.exists(font_path):
        pdf.add_font("DejaVu", "", font_path)
        pdf.add_font("DejaVu", "B", bold_path if os.path.exists(bold_path) else font_path)
        font_family = "DejaVu"
    else:
        font_family = "Helvetica"

    is_rtl = data["lang"] == "ar"
    align = "R" if is_rtl else "L"

    # Official Tenant Letterhead Band
    pdf.set_fill_color(r_c, g_c, b_c)
    pdf.rect(10, 10, 277, 26, "F")
    pdf.set_xy(14, 13)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 13)
    pdf.cell(269, 8, _shape_pdf_text(f"{org_name}  |  {data['form_code']} — {data['title']}"), new_x="LMARGIN", new_y="NEXT", align=align)
    pdf.set_xy(14, 22)
    pdf.set_font(font_family, "", 8.5)
    meta_lbl = (
        f"الرقم التسلسلي: {data['serial']}  |  النطاق: {subdomain}  |  التاريخ: {data['generated_at']}  |  السجلات: {data['record_count']}"
        if is_rtl
        else f"Serial: {data['serial']}  |  Host: {subdomain}  |  Generated: {data['generated_at']}  |  Records: {data['record_count']}"
    )
    pdf.cell(269, 6, _shape_pdf_text(meta_lbl), new_x="LMARGIN", new_y="NEXT", align=align)

    pdf.ln(8)
    headers = data["headers"]
    rows = data["rows"]
    col_count = max(1, len(headers))
    col_w = 277.0 / col_count

    # Table Header
    pdf.set_fill_color(30, 108, 158)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font(font_family, "B", 8)
    for h in (list(reversed(headers)) if is_rtl else headers):
        pdf.cell(col_w, 8, _shape_pdf_text(h)[:30], border=1, align=align, fill=True)
    pdf.ln()

    # Table Rows
    pdf.set_text_color(15, 23, 42)
    pdf.set_font(font_family, "", 7.5)
    if not rows:
        empty_msg = "لا توجد سجلات متاحة لهذا النموذج ضمن صلاحيات هذا الدور" if is_rtl else "No records available for this operational form in the active role scope."
        pdf.cell(277, 10, _shape_pdf_text(empty_msg), border=1, align="C")
        pdf.ln()
    else:
        for idx, row in enumerate(rows[:150]):
            fill = idx % 2 == 1
            pdf.set_fill_color(241, 245, 249) if fill else pdf.set_fill_color(255, 255, 255)
            for val in (list(reversed(row)) if is_rtl else row):
                pdf.cell(col_w, 7, _shape_pdf_text(val)[:30], border=1, align=align, fill=fill)
            pdf.ln()

    # Official 3-Column Signature Block
    pdf.ln(8)
    pdf.set_draw_color(148, 163, 184)
    pdf.set_text_color(51, 65, 85)
    pdf.set_font(font_family, "B", 8)
    sig_labels = (
        ["أُعد بواسطة / التوقيع", "رُوجع بواسطة / التوقيع", "اعتماد المدير والتاريخ"]
        if is_rtl
        else ["Prepared By / Signature", "Verified By / Signature", "Approved By / Date & Stamp"]
    )
    for lbl in (list(reversed(sig_labels)) if is_rtl else sig_labels):
        pdf.cell(92.3, 14, _shape_pdf_text(f"{lbl}: _________________"), border=1, align=align)
    pdf.ln()

    slug = str(tenant.get("slug") or "tenant").replace("-", "_")
    return f"{slug}_{data['form_code']}_{data['lang']}.pdf", bytes(pdf.output())
