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
        "budget breakdown", "budget", "client budget", "facilities", "health facilities",
        "تفصيل الميزانية", "الميزانية", "جدول الموازنة", "المرافق",
    ],
    "subcontractor_rate_card": [
        "subcontractor rate card", "rate card", "subcontractor rates", "contractor rates",
        "بطاقة أسعار المقاول", "أسعار المقاول", "بطاقة الأسعار",
    ],
    "daily_delivery_log": [
        "daily delivery log", "365-day delivery matrix", "delivery log", "daily deliveries",
        "deliveries", "سجل التسليم اليومي", "التسليم اليومي", "التوريدات اليومية",
    ],
    "waybill_trip_log": [
        "waybill & trip log", "waybill & frc log", "waybill & frc compliance", "waybills",
        "trip log", "dispatches", "سجل البوالص", "البوالص والرحلات", "الرحلات",
    ],
    "beneficiaries_hf": [
        "beneficiaries & hfs", "beneficiaries", "hf registry", "sites",
        "المستفيدون والمرافق الصحية", "المستفيدون", "المرافق الصحية",
    ],
    "water_sources": [
        "water sources", "sources", "wells", "boreholes",
        "مصادر المياه", "الآبار", "مصادر",
    ],
    "reference_lta_locked": [
        "unicef lta rates (ref)", "reference lta rates", "lta rates",
        "أسعار lta المرجعية", "الأسعار المرجعية",
    ],
}

COLUMN_SYNONYMS: dict[str, dict[str, list[str]]] = {
    "budget_breakdown": {
        "facility_name": ["facility_name", "health_facility", "items_description_health_facility", "facility", "site_name", "hf_name", "name", "المرفق الصحي", "اسم المرفق", "المرفق"],
        "hub_destination": ["hub_destination", "hub_dest", "hub_destination_dropdown", "lookup_key", "destination", "governorate", "المركز والوجهة", "الوجهة", "المحافظة"],
        "monthly_liters": ["monthly_liters", "liter_mo", "liters_mo", "target_monthly_liters", "qty_monthly", "لتر شهريا", "لتر شهرياً", "الكمية الشهرية", "الكمية الشهرية باللتر"],
        "duration_months": ["duration_months", "duration", "months", "المدة", "المدة بالأشهر", "الأشهر"],
        "km_asphalt": ["km_asphalt", "asphalt_km", "asphalt", "كم إسفلت", "كم اسفلت", "إسفلت"],
        "km_non_asphalt": ["km_non_asphalt", "non_asphalt_km", "non_asphalt", "كم غير معبد", "غير معبد"],
        "km_pumpy": ["km_pumpy", "pumpy_km", "pumpy", "rough_km", "كم وعر", "وعر"],
    },
    "subcontractor_rate_card": {
        "facility_name": ["facility_name", "health_facility", "delivery_location", "hf_name", "name", "المرفق الصحي", "اسم المرفق"],
        "governorate_area": ["governorate_area", "governorate", "area", "destination", "المحافظة", "المنطقة"],
        "assigned_monthly_liters": ["assigned_monthly_liters", "liters_mo", "monthly_liters", "لتر شهريا", "الكمية الشهرية"],
        "duration_months": ["duration_months", "duration", "months", "المدة", "الأشهر"],
        "water_rate_usd_m3": ["water_rate_usd_m3", "water_cost_usd_m3", "water_cost", "water_rate", "سعر المياه", "تكلفة المياه"],
        "asphalt_rate_usd_km": ["asphalt_rate_usd_km", "asphalt_usd_km", "asphalt_rate", "سعر كم إسفلت", "سعر الإسفلت"],
        "non_asphalt_rate_usd_km": ["non_asphalt_rate_usd_km", "non_asp_usd_km", "non_asphalt_rate", "سعر كم غير معبد"],
        "pumpy_rate_usd_km": ["pumpy_rate_usd_km", "pumpy_usd_km", "pumpy_rate", "سعر كم وعر"],
        "km_asphalt": ["km_asphalt", "asphalt_km", "كم إسفلت"],
        "km_non_asphalt": ["km_non_asphalt", "km_non_pumpy", "non_asphalt_km", "كم غير معبد"],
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
}

SHEET_WRITABLE_ROLES: dict[str, set[str]] = {
    "budget_breakdown": {"vendor_admin", "client_portal"},
    "subcontractor_rate_card": {"vendor_admin"},
    "daily_delivery_log": {"vendor_admin", "subcontractor_portal"},
    "waybill_trip_log": {"vendor_admin", "subcontractor_portal"},
    "beneficiaries_hf": {"vendor_admin", "client_portal"},
    "water_sources": {"vendor_admin"},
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
    s = re.sub(r"[\n\r\t]+", " ", s)
    s = re.sub(r"[^\w\u0600-\u06FF]+", "_", s)
    return s.strip("_")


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
        nh = _norm_token(raw_clean)
        best_field: Optional[str] = None
        best_score = 0.0
        for field, syns in syn_map.items():
            if field in used_fields:
                continue
            for syn in syns:
                ns = _norm_token(syn)
                if not ns:
                    continue
                if nh == ns:
                    best_field, best_score = field, 1.0
                    break
                if ns in nh or nh in ns:
                    score = 0.82 if len(ns) >= 4 else 0.7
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


def _detect_sheet_target_and_header(
    sheet_name: str, rows: list[list[Any]]
) -> tuple[Optional[str], int, list[str], dict[int, tuple[str, float]], list[str]]:
    """Detects target entity, header row index, headers, matched columns, and ignored columns."""
    sn_low = sheet_name.strip().lower()
    if sn_low in ("executive dashboard", "periodic reports", "year calendar"):
        return None, 0, [], {}, []

    # 1. Sheet name exact/synonym hint
    hinted_target: Optional[str] = None
    for target, syns in SHEET_TARGET_SYNONYMS.items():
        if any(s in sn_low or sn_low == s for s in syns):
            hinted_target = target
            break

    if hinted_target == "reference_lta_locked":
        return "reference_lta_locked", 0, [], {}, []

    # 2. Scan first 10 rows to find the best header row across candidate targets
    candidates = [hinted_target] if hinted_target else [
        "beneficiaries_hf",
        "water_sources",
        "waybill_trip_log",
        "subcontractor_rate_card",
        "budget_breakdown",
        "daily_delivery_log",
    ]
    best: tuple[int, Optional[str], int, list[str], dict[int, tuple[str, float]], list[str]] = (0, None, 0, [], {}, [])
    for r_idx, row in enumerate(rows[:10]):
        hdrs = [str(c or "").strip() for c in row]
        if sum(1 for h in hdrs if h) < 2:
            continue
        for cand in candidates:
            if not cand:
                continue
            matched, ignored = _score_columns_for_target(hdrs, cand)
            score = len(matched) * 10 + (5 if cand == hinted_target else 0)
            if len(matched) >= 2 and score > best[0]:
                best = (score, cand, r_idx, hdrs, matched, ignored)

    if best[1] is None:
        return None, 0, [], {}, []
    return best[1], best[2], best[3], best[4], best[5]


def universal_preview_file(
    tenant_db: DBAdapter,
    tenant: Mapping[str, Any],
    *,
    actor: Mapping[str, Any],
    content: bytes,
    filename: str,
    column_overrides: Optional[dict[str, dict[str, str]]] = None,
) -> dict[str, Any]:
    """
    Universal dry-run preview for ANY .xlsx or .csv file:
    - Reports matched sheets & columns (will import)
    - Reports ignored/unmatched sheets & extra columns (safely skipped, never fatal)
    - Supports interactive column_overrides
    - Verifies locked LTA reference rates if present
    """
    from auth import normalize_role
    import excel_service as excel_svc

    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    fmt, encoding, delimiter, sheets = _parse_universal_file(content, filename)
    overrides = column_overrides or {}

    matched_sheets: list[dict[str, Any]] = []
    ignored_sheets: list[dict[str, Any]] = []
    lta_tamper_warnings: list[str] = []

    if fmt == "xlsx":
        extracted_legacy = excel_svc._extract_multisheet_payloads(sheets)
        lta_tamper_warnings = excel_svc._verify_lta_rows_against_db(tenant_db, extracted_legacy["lta_rows"])

    for sname, rows in sheets.items():
        target, hdr_idx, hdrs, matched_map, ignored_cols = _detect_sheet_target_and_header(sname, rows)
        if target == "reference_lta_locked":
            ignored_sheets.append({
                "sheet_name": sname,
                "row_count": max(0, len(rows) - 1),
                "reason": "Locked reference rate sheet (read-only verified; never mutated on import)",
            })
            continue
        if not target:
            ignored_sheets.append({
                "sheet_name": sname,
                "row_count": max(0, len(rows) - 1),
                "reason": "Unmatched or derived summary sheet; safely skipped",
            })
            continue

        # Apply interactive column overrides if provided
        sheet_ovr = overrides.get(sname) or {}
        final_matched: list[dict[str, Any]] = []
        final_ignored: list[str] = []
        valid_fields = list(COLUMN_SYNONYMS.get(target, {}).keys())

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

        data_rows = [
            r for r in rows[hdr_idx + 1:]
            if any(str(c or "").strip() for c in r)
            and not str(r[0] if r else "").strip().lower().startswith(("total", "annual total", "daily total"))
            and not str(r[1] if len(r) > 1 else "").strip().lower().startswith(("total", "annual total"))
        ]
        writable = role in SHEET_WRITABLE_ROLES.get(target, set())
        warnings: list[str] = []
        if not writable:
            warnings.append(f"Role '{role}' is read-only for '{target}'.")
        if target == "water_sources":
            warnings.append("Imported water sources start in 'pending_test' status pending client lab approval.")

        sample_rows = []
        for r in data_rows[:5]:
            obj: dict[str, Any] = {}
            for m in final_matched:
                ci = m["col_index"]
                obj[m["target_field"]] = r[ci] if ci < len(r) else ""
            sample_rows.append(obj)

        matched_sheets.append({
            "sheet_name": sname,
            "target_entity": target,
            "header_row_index": hdr_idx,
            "row_count": len(data_rows),
            "writable": writable,
            "default_selected": writable and len(data_rows) > 0,
            "matched_columns": final_matched,
            "ignored_columns": final_ignored,
            "available_target_fields": valid_fields,
            "sample_rows": sample_rows,
            "warnings": warnings,
        })

    return {
        "filename": filename,
        "format": fmt,
        "encoding": encoding,
        "delimiter": delimiter,
        "sheet_count": len(sheets),
        "matched_sheets": matched_sheets,
        "ignored_sheets": ignored_sheets,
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
    client_id: Optional[str] = None,
    subcontractor_id: Optional[str] = None,
    import_mode: str = "merge_update",
) -> dict[str, Any]:
    """
    Universal atomic import for ANY .xlsx or .csv file supporting 3 explicit modes:
    - merge_update (default): Update matched rows + insert new rows; keep untouched rows.
    - append_only: Insert only unmatched new rows; never modify existing rows.
    - clean_replace (vendor_admin only): Auto-snapshot first, soft-archive existing
      unlocked/unverified rows on selected target sheets, then atomically load clean rows.
    Always captures an automatic restore snapshot before mutating sheets.
    """
    from auth import normalize_role
    import excel_service as excel_svc
    import workbooks_service as wb_svc

    wb_svc.ensure_workbooks_schema(tenant_db)
    mode = str(import_mode or "merge_update").strip().lower()
    if mode not in ("merge_update", "append_only", "clean_replace"):
        raise ServiceError(400, f"Unsupported import_mode '{mode}'. Use merge_update, append_only, or clean_replace.")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    tenant_id = str(tenant.get("tenant_id") or tenant.get("id") or "tenant")
    fmt, encoding, delimiter, sheets = _parse_universal_file(content, filename)

    # If standard canonical multi-sheet .xlsx with no overrides & standard 365-day matrix, delegate
    # seamlessly to import_multisheet_workbook if no unmatched sheets exist OR handle universally below!
    preview = universal_preview_file(
        tenant_db,
        tenant,
        actor=actor,
        content=content,
        filename=filename,
        column_overrides=column_overrides,
    )
    selected_set = {s.strip().lower() for s in selected_sheets} if selected_sheets else None

    # Sort matched sheets in dependency order: beneficiaries -> water_sources -> budget -> rate_card -> waybills -> daily_log
    order_rank = {
        "beneficiaries_hf": 1,
        "water_sources": 2,
        "budget_breakdown": 3,
        "subcontractor_rate_card": 4,
        "waybill_trip_log": 5,
        "daily_delivery_log": 6,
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
        if any(w["target_entity"] in ("subcontractor_rate_card", "waybill_trip_log") for w in work_items):
            if role == "subcontractor_portal" and actor.get("subcontractor_id"):
                resolved_sub_id = str(actor["subcontractor_id"])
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
            data_rows = [
                r for r in raw_rows[hdr_idx + 1:]
                if any(str(c or "").strip() for c in r)
                and not str(r[0] if r else "").strip().lower().startswith(("total", "annual total", "daily total"))
                and not str(r[1] if len(r) > 1 else "").strip().lower().startswith(("total", "annual total"))
            ]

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

            if target == "beneficiaries_hf":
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
                    is_bak = excel_svc._parse_yes_no_flag(_val(r, "is_backup"), default=False)
                    existing = tenant_db.fetch_one("SELECT id FROM water_sources WHERE upper(code) = :c AND deleted_at IS NULL", {"c": code})
                    if existing:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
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
                    if not fname:
                        continue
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
                        "client_id": resolved_client_id,
                        "facility_name": fname,
                        "hub_destination": hub_dest,
                        "monthly_liters": max(1, ml),
                        "duration_months": max(1, dm),
                    }
                    if role == "vendor_admin":
                        payload_bl.update({"km_asphalt": kma, "km_non_asphalt": kmna, "km_pumpy": kmp})
                    existing_bl = tenant_db.fetch_one(
                        "SELECT id FROM budget_lines WHERE lower(facility_name) = lower(:fn) AND deleted_at IS NULL LIMIT 1",
                        {"fn": fname},
                    )
                    if existing_bl:
                        if mode == "append_only":
                            skipped_existing += 1
                            continue
                        wb_svc.update_v9_budget_line(tenant_db, actor, int(existing_bl["id"]), payload_bl, autocommit=False)
                        upd_cnt += 1
                    else:
                        wb_svc.create_v9_budget_line(tenant_db, actor, payload_bl, autocommit=False)
                        imp_cnt += 1

            elif target == "subcontractor_rate_card":
                for r in data_rows:
                    fname = _val(r, "facility_name")
                    if not fname:
                        continue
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
                        "subcontractor_id": resolved_sub_id,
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
                        wb_svc.upsert_v1_rate_line(tenant_db, actor, payload_sr, line_id=int(existing_sr["id"]), autocommit=False)
                        upd_cnt += 1
                    else:
                        wb_svc.upsert_v1_rate_line(tenant_db, actor, payload_sr, autocommit=False)
                        imp_cnt += 1

            elif target in ("waybill_trip_log", "daily_delivery_log"):
                closed_periods = wb_svc._get_closed_periods(tenant_db)
                facs = tenant_db.fetch_all("SELECT id, name FROM health_facilities WHERE deleted_at IS NULL")
                by_name = {str(f["name"]).strip().lower(): int(f["id"]) for f in facs}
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
                            if bool(existing_wb.get("receiver_locked")) or str(existing_wb.get("receiver_sign_status") or "") == "Signed":
                                flags.append(f"Waybill '{wb_no}' skipped: signed POD is locked.")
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
                        existing_dl = tenant_db.fetch_one(
                            "SELECT id, status, pod_signed FROM daily_deliveries WHERE facility_id = :fid AND delivery_date = :dt AND deleted_at IS NULL LIMIT 1",
                            {"fid": fid, "dt": dt_raw},
                        )
                        if existing_dl:
                            if mode == "append_only":
                                skipped_existing += 1
                                continue
                            st = str(existing_dl.get("status") or "").lower()
                            if bool(existing_dl.get("pod_signed")) or st in ("verified", "invoiced", "settled"):
                                flags.append(f"Delivery ({dt_raw}, facility #{fid}) skipped: signed/verified.")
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

    return {
        "filename": filename,
        "format": fmt,
        "encoding": encoding,
        "delimiter": delimiter,
        "import_mode": mode,
        "snapshot_id": snapshot_id,
        "cleaned_summary": cleaned_summary,
        "atomic": True,
        "resolved_client_id": resolved_client_id,
        "resolved_subcontractor_id": resolved_sub_id,
        "per_sheet": per_sheet,
        "ignored_sheets": preview["ignored_sheets"],
        "lta_tamper_warnings": preview["lta_tamper_warnings"],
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
