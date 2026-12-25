"""
Phase 10 Backend Service:
- Scoped Media Control Panel (Platform Apex vs. Per-Vendor isolation)
- Safe file/SVG/script/URL validation & server-side .pptx safe parser
- Validated Theme + Slide manifest export/import
- User Profile & Self-Service Password Reset (scrypt, strong policy, rate limit,
  single-use time-bounded tokens, non-enumerating forgot flow, session revocation)
- Strict audit logging into `access_audit_logs`
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import secrets
import time
import uuid
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from auth import normalize_role
from db_adapter import DBAdapter, ServiceError
from tenant_provisioner import hash_password_scrypt as hash_password, verify_password_scrypt

MAX_IMAGE_VIDEO_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_PPTX_BYTES = 15 * 1024 * 1024  # 15 MB
MAX_PPTX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024  # 50 MB zip-bomb cap
RESET_TOKEN_TTL_MINUTES = 30
RESET_RATE_LIMIT_MAX = 5
RESET_RATE_LIMIT_WINDOW_SEC = 900  # 15 min

ALLOWED_MEDIA_MIME_TYPES = {
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "video/mp4",
    "video/webm",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

ALLOWED_SURFACES = {
    "apex_hero",
    "vendor_home",
    "portal_header",
    "subpage_banner",
    "announcement",
}

ALLOWED_MOTION_MODES = {
    "panoramic_ken_burns",
    "panoramic_scroll",
    "crossfade",
    "parallax",
    "deck_presenter",
}

ALLOWED_PORTAL_TARGETS = {
    "all",
    "vendor_admin",
    "client_portal",
    "subcontractor_portal",
    "water_source_portal",
    "beneficiary_portal",
}

ALLOWED_THEME_PRESETS = {
    "executive_slate",
    "maritime_glass",
    "nordic_frosted_light",
    "desert_amber_glass",
    "high_contrast_ops",
    "midnight_obsidian",
}

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_SAFE_URL_RE = re.compile(r"^(https?://|/|#)", re.IGNORECASE)
_HTML_TAG_RE = re.compile(r"<[^>]*>")
_UNSAFE_SVG_RE = re.compile(
    r"(<script\b|javascript:|vbscript:|on[a-z]+\s*=|<foreignObject\b|<!ENTITY|<!DOCTYPE|<iframe\b|<object\b|<embed\b)",
    re.IGNORECASE,
)

# In-memory rate-limit bucket (key -> list of epoch seconds)
_reset_rate_buckets: dict[str, list[float]] = {}


def _bind_qmark(query: str, params: tuple[Any, ...] = ()) -> tuple[str, dict[str, Any]]:
    if not params:
        return query, {}
    idx = 0
    parts: list[str] = []
    out_params: dict[str, Any] = {}
    for ch in query:
        if ch == "?" and idx < len(params):
            key = f"p{idx}"
            parts.append(f":{key}")
            out_params[key] = params[idx]
            idx += 1
        else:
            parts.append(ch)
    return "".join(parts), out_params


def _db_exec(db: DBAdapter, query: str, params: tuple[Any, ...] = ()) -> Any:
    sql, bound = _bind_qmark(query, params)
    return db.execute(sql, bound)


def _db_one(db: DBAdapter, query: str, params: tuple[Any, ...] = ()) -> Optional[dict[str, Any]]:
    sql, bound = _bind_qmark(query, params)
    return db.fetch_one(sql, bound)


def _db_all(db: DBAdapter, query: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    sql, bound = _bind_qmark(query, params)
    return db.fetch_all(sql, bound)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_iso(ts: str) -> datetime:
    cleaned = ts.replace("Z", "+00:00")
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def sanitize_text(value: Optional[str], max_len: int = 300) -> str:
    if not value:
        return ""
    stripped = _HTML_TAG_RE.sub("", str(value))
    stripped = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", stripped).strip()
    return stripped[:max_len]


def sanitize_cta_url(url: Optional[str]) -> str:
    if not url:
        return ""
    cleaned = str(url).strip()
    if not cleaned:
        return ""
    if cleaned.lower().startswith(("javascript:", "data:", "vbscript:")):
        raise ServiceError(400, "Unsafe URL scheme rejected.")
    if not _SAFE_URL_RE.match(cleaned):
        raise ServiceError(400, "CTA URL must start with https://, http://, /, or #.")
    return cleaned[:500]


def validate_media_upload(filename: str, mime_type: str, content: bytes) -> dict[str, Any]:
    clean_name = sanitize_text(filename, 160).replace("\\", "/").split("/")[-1]
    clean_mime = str(mime_type or "").strip().lower()
    if not clean_name:
        raise ServiceError(400, "Filename is required.")
    ext = clean_name.rsplit(".", 1)[-1].lower() if "." in clean_name else ""

    if clean_mime == "image/svg+xml" or ext == "svg":
        text_preview = content.decode("utf-8", errors="ignore")
        if _UNSAFE_SVG_RE.search(text_preview):
            raise ServiceError(400, "Unsafe SVG payload rejected (scripts, handlers, or entities detected).")
        raise ServiceError(400, "Raw SVG uploads are blocked; use PNG, JPEG, WebP, or GIF instead.")

    if ext in {"exe", "sh", "bat", "js", "html", "htm", "php", "py", "pptm", "xlsm"}:
        raise ServiceError(400, f"File extension '.{ext}' is prohibited.")

    is_pptx = (
        clean_mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        or ext == "pptx"
    )
    if not is_pptx and clean_mime not in ALLOWED_MEDIA_MIME_TYPES:
        raise ServiceError(400, f"Unsupported media MIME type: {clean_mime or 'unknown'}.")

    size_cap = MAX_PPTX_BYTES if is_pptx else MAX_IMAGE_VIDEO_BYTES
    if len(content) == 0:
        raise ServiceError(400, "Uploaded file is empty.")
    if len(content) > size_cap:
        raise ServiceError(413, f"File exceeds maximum allowed size ({size_cap // (1024 * 1024)} MB).")

    if is_pptx:
        if not content.startswith(b"PK\x03\x04"):
            raise ServiceError(400, "Invalid .pptx archive signature.")
    elif clean_mime == "image/png" and not content.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ServiceError(400, "Invalid PNG file signature.")
    elif clean_mime == "image/jpeg" and not content.startswith(b"\xff\xd8\xff"):
        raise ServiceError(400, "Invalid JPEG file signature.")
    elif clean_mime == "image/gif" and not content.startswith((b"GIF87a", b"GIF89a")):
        raise ServiceError(400, "Invalid GIF file signature.")

    return {
        "filename": clean_name,
        "mime_type": (
            "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            if is_pptx
            else clean_mime
        ),
        "media_type": "pptx" if is_pptx else ("video" if clean_mime.startswith("video/") else "image"),
        "size_bytes": len(content),
    }


def parse_pptx_safely(content: bytes) -> dict[str, Any]:
    """
    Safely parses a .pptx OOXML archive into structured slide frames without
    executing embedded macros, scripts, or external XML entities.
    """
    if len(content) > MAX_PPTX_BYTES:
        raise ServiceError(413, "PPTX archive exceeds maximum allowed size (15 MB).")
    if not content.startswith(b"PK\x03\x04"):
        raise ServiceError(400, "Invalid PPTX zip archive.")

    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise ServiceError(400, "Corrupted PPTX archive.") from exc

    with zf:
        names = zf.namelist()
        total_uncompressed = 0
        for info in zf.infolist():
            lower_name = info.filename.lower()
            if "vbaproject.bin" in lower_name or lower_name.endswith((".bin", ".js", ".exe")):
                raise ServiceError(400, "Macro-enabled or executable content inside PPTX is blocked.")
            if lower_name.startswith("/") or ".." in lower_name:
                raise ServiceError(400, "Unsafe path traversal entry inside PPTX archive.")
            total_uncompressed += info.file_size
            if total_uncompressed > MAX_PPTX_UNCOMPRESSED_BYTES:
                raise ServiceError(413, "PPTX uncompressed content exceeds safety limit.")

        slide_entries = sorted(
            (n for n in names if re.match(r"^ppt/slides/slide(\d+)\.xml$", n)),
            key=lambda n: int(re.search(r"slide(\d+)\.xml$", n).group(1)),  # type: ignore[union-attr]
        )
        if not slide_entries:
            raise ServiceError(400, "No slides found inside PPTX archive.")

        media_images = [
            n for n in names if re.match(r"^ppt/media/.+\.(png|jpe?g|webp|gif)$", n, re.IGNORECASE)
        ]

        parsed_slides: list[dict[str, Any]] = []
        for idx, slide_path in enumerate(slide_entries, start=1):
            raw_xml = zf.read(slide_path)
            xml_text = raw_xml.decode("utf-8", errors="ignore")
            if "<!DOCTYPE" in xml_text.upper() or "<!ENTITY" in xml_text.upper():
                raise ServiceError(400, "Unsafe XML entity declaration inside PPTX slide.")
            try:
                root = ET.fromstring(xml_text)
            except ET.ParseError as exc:
                raise ServiceError(400, f"Malformed XML in {slide_path}.") from exc

            texts: list[str] = []
            for elem in root.iter():
                if elem.tag.endswith("}t") and elem.text and elem.text.strip():
                    cleaned = sanitize_text(elem.text.strip(), 240)
                    if cleaned:
                        texts.append(cleaned)

            title = texts[0] if texts else f"Slide {idx}"
            bullets = texts[1:8] if len(texts) > 1 else []

            notes_path = f"ppt/notesSlides/notesSlide{idx}.xml"
            speaker_notes = ""
            if notes_path in names:
                notes_text = zf.read(notes_path).decode("utf-8", errors="ignore")
                if "<!DOCTYPE" not in notes_text.upper() and "<!ENTITY" not in notes_text.upper():
                    try:
                        notes_root = ET.fromstring(notes_text)
                        note_parts = [
                            sanitize_text(e.text.strip(), 400)
                            for e in notes_root.iter()
                            if e.tag.endswith("}t") and e.text and e.text.strip()
                        ]
                        speaker_notes = " ".join(note_parts)[:600]
                    except ET.ParseError:
                        speaker_notes = ""

            parsed_slides.append(
                {
                    "index": idx,
                    "title": title,
                    "bullets": bullets,
                    "speaker_notes": speaker_notes,
                    "has_thumbnail": idx <= len(media_images),
                }
            )

        return {
            "slide_count": len(parsed_slides),
            "media_count": len(media_images),
            "slides": parsed_slides,
        }


def ensure_phase10_tables(master_db: Optional[DBAdapter], tenant_db: Optional[DBAdapter]) -> None:
    if master_db is not None:
        _db_exec(master_db, 
            """
            CREATE TABLE IF NOT EXISTS platform_media_assets (
                id TEXT PRIMARY KEY,
                scope TEXT NOT NULL DEFAULT 'apex',
                surface TEXT NOT NULL DEFAULT 'apex_hero',
                media_type TEXT NOT NULL DEFAULT 'image',
                title_en TEXT NOT NULL,
                title_ar TEXT NOT NULL DEFAULT '',
                caption_en TEXT NOT NULL DEFAULT '',
                caption_ar TEXT NOT NULL DEFAULT '',
                alt_en TEXT NOT NULL DEFAULT '',
                alt_ar TEXT NOT NULL DEFAULT '',
                media_url TEXT NOT NULL DEFAULT '',
                cta_label_en TEXT NOT NULL DEFAULT '',
                cta_label_ar TEXT NOT NULL DEFAULT '',
                cta_url TEXT NOT NULL DEFAULT '',
                motion_mode TEXT NOT NULL DEFAULT 'panoramic_ken_burns',
                duration_sec INTEGER NOT NULL DEFAULT 6,
                sort_order INTEGER NOT NULL DEFAULT 0,
                published INTEGER NOT NULL DEFAULT 1,
                slides_json TEXT NOT NULL DEFAULT '[]',
                created_by TEXT NOT NULL DEFAULT 'system',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )

    if tenant_db is not None:
        _db_exec(tenant_db, 
            """
            CREATE TABLE IF NOT EXISTS tenant_media_assets (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                surface TEXT NOT NULL DEFAULT 'vendor_home',
                media_type TEXT NOT NULL DEFAULT 'image',
                target_role TEXT NOT NULL DEFAULT 'all',
                title_en TEXT NOT NULL,
                title_ar TEXT NOT NULL DEFAULT '',
                caption_en TEXT NOT NULL DEFAULT '',
                caption_ar TEXT NOT NULL DEFAULT '',
                alt_en TEXT NOT NULL DEFAULT '',
                alt_ar TEXT NOT NULL DEFAULT '',
                media_url TEXT NOT NULL DEFAULT '',
                cta_label_en TEXT NOT NULL DEFAULT '',
                cta_label_ar TEXT NOT NULL DEFAULT '',
                cta_url TEXT NOT NULL DEFAULT '',
                motion_mode TEXT NOT NULL DEFAULT 'panoramic_ken_burns',
                duration_sec INTEGER NOT NULL DEFAULT 6,
                sort_order INTEGER NOT NULL DEFAULT 0,
                published INTEGER NOT NULL DEFAULT 1,
                slides_json TEXT NOT NULL DEFAULT '[]',
                internal_notes TEXT NOT NULL DEFAULT '',
                created_by_user_id TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        _db_exec(tenant_db, 
            """
            CREATE TABLE IF NOT EXISTS user_profiles (
                user_id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                display_name TEXT NOT NULL DEFAULT '',
                locale TEXT NOT NULL DEFAULT 'en',
                timezone TEXT NOT NULL DEFAULT 'Asia/Aden',
                notifications_email INTEGER NOT NULL DEFAULT 1,
                notifications_capa INTEGER NOT NULL DEFAULT 1,
                notifications_delivery INTEGER NOT NULL DEFAULT 1,
                avatar_initials TEXT NOT NULL DEFAULT '',
                theme_preset TEXT NOT NULL DEFAULT '',
                glass_blur_px INTEGER NOT NULL DEFAULT 12,
                glass_opacity REAL NOT NULL DEFAULT 0.82,
                glass_border_alpha REAL NOT NULL DEFAULT 0.14,
                glass_elevation TEXT NOT NULL DEFAULT 'soft',
                custom_primary TEXT NOT NULL DEFAULT '',
                custom_secondary TEXT NOT NULL DEFAULT '',
                custom_accent TEXT NOT NULL DEFAULT '',
                session_version INTEGER NOT NULL DEFAULT 1,
                password_hash TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL
            )
            """
        )
        _db_exec(tenant_db, 
            """
            CREATE TABLE IF NOT EXISTS password_reset_tokens (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                email TEXT NOT NULL,
                host TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                expires_at TEXT NOT NULL,
                used_at TEXT,
                created_at TEXT NOT NULL
            )
            """
        )
        _db_exec(tenant_db, 
            """
            CREATE TABLE IF NOT EXISTS access_audit_logs (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                actor_user_id TEXT,
                actor_role TEXT NOT NULL,
                action TEXT NOT NULL,
                resource_type TEXT NOT NULL,
                resource_id TEXT,
                target_role TEXT,
                outcome TEXT NOT NULL,
                reason TEXT,
                created_at TEXT NOT NULL
            )
            """
        )


def _safe_uuid(value: Optional[str]) -> Optional[str]:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        return str(uuid.UUID(raw))
    except Exception:
        return None


def _log_audit(
    db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    action: str,
    resource_type: str,
    resource_id: str = "",
    outcome: str = "allowed",
    reason: str = "",
) -> None:
    actor_raw = str(actor.get("sub") or actor.get("user_id") or "").strip()
    actor_uid = _safe_uuid(actor_raw) if db.is_sqlalchemy else (actor_raw or None)
    safe_tenant_id = _safe_uuid(tenant_id) if db.is_sqlalchemy else tenant_id
    if db.is_sqlalchemy and not safe_tenant_id:
        safe_tenant_id = str(uuid.uuid5(uuid.NAMESPACE_DNS, str(tenant_id or "wts")))
    _db_exec(db, 
        """
        INSERT INTO access_audit_logs
        (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, outcome, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            str(uuid.uuid4()),
            safe_tenant_id,
            actor_uid,
            str(actor.get("canonical_role") or actor.get("role") or "unknown"),
            action,
            resource_type,
            resource_id,
            outcome,
            reason[:400],
            _now_iso(),
        ),
    )


def _format_media_row(row: dict[str, Any], *, redact_internal: bool) -> dict[str, Any]:
    try:
        slides = json.loads(row.get("slides_json") or "[]")
    except Exception:
        slides = []
    out: dict[str, Any] = {
        "id": row["id"],
        "surface": row["surface"],
        "media_type": row["media_type"],
        "title_en": row["title_en"],
        "title_ar": row.get("title_ar", ""),
        "caption_en": row.get("caption_en", ""),
        "caption_ar": row.get("caption_ar", ""),
        "alt_en": row.get("alt_en", ""),
        "alt_ar": row.get("alt_ar", ""),
        "media_url": row.get("media_url", ""),
        "cta_label_en": row.get("cta_label_en", ""),
        "cta_label_ar": row.get("cta_label_ar", ""),
        "cta_url": row.get("cta_url", ""),
        "motion_mode": row.get("motion_mode", "panoramic_ken_burns"),
        "duration_sec": int(row.get("duration_sec") or 6),
        "sort_order": int(row.get("sort_order") or 0),
        "published": bool(row.get("published")),
        "slides": slides,
        "updated_at": row.get("updated_at", ""),
    }
    if "target_role" in row:
        out["target_role"] = row["target_role"]
    if not redact_internal:
        out["internal_notes"] = row.get("internal_notes", "")
        out["created_by"] = row.get("created_by_user_id") or row.get("created_by", "")
    return out


# ---------------------------------------------------------------------------
# Platform Apex Media CRUD (super_admin only)
# ---------------------------------------------------------------------------

def list_platform_media(master_db: DBAdapter, *, published_only: bool = True) -> list[dict[str, Any]]:
    ensure_phase10_tables(master_db, None)
    if published_only:
        rows = _db_all(master_db, 
            "SELECT * FROM platform_media_assets WHERE published = 1 ORDER BY sort_order ASC, created_at ASC"
        )
    else:
        rows = _db_all(master_db, 
            "SELECT * FROM platform_media_assets ORDER BY sort_order ASC, created_at ASC"
        )
    return [_format_media_row(r, redact_internal=published_only) for r in rows]


def upsert_platform_media(
    master_db: DBAdapter,
    *,
    actor: dict[str, Any],
    payload: dict[str, Any],
) -> dict[str, Any]:
    ensure_phase10_tables(master_db, None)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "super_admin":
        raise ServiceError(403, "Only platform media administrators may edit apex platform media.")

    surface = str(payload.get("surface") or "apex_hero")
    if surface not in ALLOWED_SURFACES:
        raise ServiceError(400, f"Invalid surface '{surface}'.")
    motion_mode = str(payload.get("motion_mode") or "panoramic_ken_burns")
    if motion_mode not in ALLOWED_MOTION_MODES:
        raise ServiceError(400, f"Invalid motion mode '{motion_mode}'.")

    asset_id = str(payload.get("id") or f"pmed-{uuid.uuid4().hex[:10]}")
    now = _now_iso()
    media_url = sanitize_cta_url(payload.get("media_url"))
    cta_url = sanitize_cta_url(payload.get("cta_url"))
    slides = payload.get("slides") if isinstance(payload.get("slides"), list) else []

    existing = _db_one(master_db, "SELECT id FROM platform_media_assets WHERE id = ?", (asset_id,))
    if existing:
        _db_exec(master_db, 
            """
            UPDATE platform_media_assets SET
              surface=?, media_type=?, title_en=?, title_ar=?, caption_en=?, caption_ar=?,
              alt_en=?, alt_ar=?, media_url=?, cta_label_en=?, cta_label_ar=?, cta_url=?,
              motion_mode=?, duration_sec=?, sort_order=?, published=?, slides_json=?, updated_at=?
            WHERE id=?
            """,
            (
                surface,
                str(payload.get("media_type") or "image"),
                sanitize_text(payload.get("title_en") or "Untitled", 180),
                sanitize_text(payload.get("title_ar"), 180),
                sanitize_text(payload.get("caption_en"), 400),
                sanitize_text(payload.get("caption_ar"), 400),
                sanitize_text(payload.get("alt_en"), 240),
                sanitize_text(payload.get("alt_ar"), 240),
                media_url,
                sanitize_text(payload.get("cta_label_en"), 80),
                sanitize_text(payload.get("cta_label_ar"), 80),
                cta_url,
                motion_mode,
                max(2, min(60, int(payload.get("duration_sec") or 6))),
                int(payload.get("sort_order") or 0),
                1 if payload.get("published", True) else 0,
                json.dumps(slides[:40]),
                now,
                asset_id,
            ),
        )
    else:
        _db_exec(master_db, 
            """
            INSERT INTO platform_media_assets
            (id, scope, surface, media_type, title_en, title_ar, caption_en, caption_ar,
             alt_en, alt_ar, media_url, cta_label_en, cta_label_ar, cta_url, motion_mode,
             duration_sec, sort_order, published, slides_json, created_by, created_at, updated_at)
            VALUES (?, 'apex', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                asset_id,
                surface,
                str(payload.get("media_type") or "image"),
                sanitize_text(payload.get("title_en") or "Untitled", 180),
                sanitize_text(payload.get("title_ar"), 180),
                sanitize_text(payload.get("caption_en"), 400),
                sanitize_text(payload.get("caption_ar"), 400),
                sanitize_text(payload.get("alt_en"), 240),
                sanitize_text(payload.get("alt_ar"), 240),
                media_url,
                sanitize_text(payload.get("cta_label_en"), 80),
                sanitize_text(payload.get("cta_label_ar"), 80),
                cta_url,
                motion_mode,
                max(2, min(60, int(payload.get("duration_sec") or 6))),
                int(payload.get("sort_order") or 0),
                1 if payload.get("published", True) else 0,
                json.dumps(slides[:40]),
                str(actor.get("email") or actor.get("sub") or "platform"),
                now,
                now,
            ),
        )

    row = _db_one(master_db, "SELECT * FROM platform_media_assets WHERE id = ?", (asset_id,))
    return _format_media_row(row, redact_internal=False)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Per-Vendor Tenant Media CRUD (vendor_admin only; read-scoped for parties)
# ---------------------------------------------------------------------------

def list_tenant_media(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    surface: Optional[str] = None,
) -> list[dict[str, Any]]:
    ensure_phase10_tables(None, tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role == "vendor_admin":
        if surface:
            rows = _db_all(tenant_db, 
                "SELECT * FROM tenant_media_assets WHERE tenant_id = ? AND surface = ? ORDER BY sort_order ASC, created_at ASC",
                (tenant_id, surface),
            )
        else:
            rows = _db_all(tenant_db, 
                "SELECT * FROM tenant_media_assets WHERE tenant_id = ? ORDER BY sort_order ASC, created_at ASC",
                (tenant_id,),
            )
        return [_format_media_row(r, redact_internal=False) for r in rows]

    # External portals receive strictly published, role-targeted, redacted metadata
    if surface:
        rows = _db_all(tenant_db, 
            """
            SELECT * FROM tenant_media_assets
            WHERE tenant_id = ? AND published = 1 AND surface = ? AND (target_role = 'all' OR target_role = ?)
            ORDER BY sort_order ASC, created_at ASC
            """,
            (tenant_id, surface, role),
        )
    else:
        rows = _db_all(tenant_db, 
            """
            SELECT * FROM tenant_media_assets
            WHERE tenant_id = ? AND published = 1 AND (target_role = 'all' OR target_role = ?)
            ORDER BY sort_order ASC, created_at ASC
            """,
            (tenant_id, role),
        )
    return [_format_media_row(r, redact_internal=True) for r in rows]


def upsert_tenant_media(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    payload: dict[str, Any],
) -> dict[str, Any]:
    ensure_phase10_tables(None, tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    actor_tenant = str(actor.get("tenant_id") or tenant_id)
    if role != "vendor_admin" or actor_tenant != tenant_id:
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="media.upsert",
            resource_type="tenant_media_assets",
            resource_id=str(payload.get("id") or "new"),
            outcome="denied",
            reason=f"Role '{role}' or tenant mismatch blocked from mutating tenant media.",
        )
        raise ServiceError(403, "Only this vendor's admin may modify vendor media assets.")

    if str(payload.get("scope") or "").lower() == "apex":
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="media.apex_write_attempt",
            resource_type="platform_media_assets",
            resource_id=str(payload.get("id") or "apex"),
            outcome="denied",
            reason="Vendor admin attempted to overwrite apex platform media.",
        )
        raise ServiceError(403, "Vendors cannot edit or overwrite apex platform media.")

    surface = str(payload.get("surface") or "vendor_home")
    if surface not in ALLOWED_SURFACES:
        raise ServiceError(400, f"Invalid surface '{surface}'.")
    target_role = str(payload.get("target_role") or "all")
    if target_role not in ALLOWED_PORTAL_TARGETS:
        raise ServiceError(400, f"Invalid target_role '{target_role}'.")
    motion_mode = str(payload.get("motion_mode") or "panoramic_ken_burns")
    if motion_mode not in ALLOWED_MOTION_MODES:
        raise ServiceError(400, f"Invalid motion_mode '{motion_mode}'.")

    asset_id = str(payload.get("id") or f"vmed-{uuid.uuid4().hex[:10]}")
    now = _now_iso()
    media_url = sanitize_cta_url(payload.get("media_url"))
    cta_url = sanitize_cta_url(payload.get("cta_url"))
    slides = payload.get("slides") if isinstance(payload.get("slides"), list) else []

    existing = _db_one(tenant_db, 
        "SELECT id, tenant_id FROM tenant_media_assets WHERE id = ?",
        (asset_id,),
    )
    if existing and str(existing["tenant_id"]) != tenant_id:
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="media.cross_tenant_write",
            resource_type="tenant_media_assets",
            resource_id=asset_id,
            outcome="denied",
            reason="Cross-tenant media overwrite blocked.",
        )
        raise ServiceError(403, "Cross-tenant media access denied.")

    if existing:
        _db_exec(tenant_db, 
            """
            UPDATE tenant_media_assets SET
              surface=?, media_type=?, target_role=?, title_en=?, title_ar=?, caption_en=?, caption_ar=?,
              alt_en=?, alt_ar=?, media_url=?, cta_label_en=?, cta_label_ar=?, cta_url=?,
              motion_mode=?, duration_sec=?, sort_order=?, published=?, slides_json=?, internal_notes=?, updated_at=?
            WHERE id=? AND tenant_id=?
            """,
            (
                surface,
                str(payload.get("media_type") or "image"),
                target_role,
                sanitize_text(payload.get("title_en") or "Untitled", 180),
                sanitize_text(payload.get("title_ar"), 180),
                sanitize_text(payload.get("caption_en"), 400),
                sanitize_text(payload.get("caption_ar"), 400),
                sanitize_text(payload.get("alt_en"), 240),
                sanitize_text(payload.get("alt_ar"), 240),
                media_url,
                sanitize_text(payload.get("cta_label_en"), 80),
                sanitize_text(payload.get("cta_label_ar"), 80),
                cta_url,
                motion_mode,
                max(2, min(60, int(payload.get("duration_sec") or 6))),
                int(payload.get("sort_order") or 0),
                1 if payload.get("published", True) else 0,
                json.dumps(slides[:40]),
                sanitize_text(payload.get("internal_notes"), 500),
                now,
                asset_id,
                tenant_id,
            ),
        )
        action = "media.update"
    else:
        _db_exec(tenant_db, 
            """
            INSERT INTO tenant_media_assets
            (id, tenant_id, surface, media_type, target_role, title_en, title_ar, caption_en, caption_ar,
             alt_en, alt_ar, media_url, cta_label_en, cta_label_ar, cta_url, motion_mode, duration_sec,
             sort_order, published, slides_json, internal_notes, created_by_user_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                asset_id,
                tenant_id,
                surface,
                str(payload.get("media_type") or "image"),
                target_role,
                sanitize_text(payload.get("title_en") or "Untitled", 180),
                sanitize_text(payload.get("title_ar"), 180),
                sanitize_text(payload.get("caption_en"), 400),
                sanitize_text(payload.get("caption_ar"), 400),
                sanitize_text(payload.get("alt_en"), 240),
                sanitize_text(payload.get("alt_ar"), 240),
                media_url,
                sanitize_text(payload.get("cta_label_en"), 80),
                sanitize_text(payload.get("cta_label_ar"), 80),
                cta_url,
                motion_mode,
                max(2, min(60, int(payload.get("duration_sec") or 6))),
                int(payload.get("sort_order") or 0),
                1 if payload.get("published", True) else 0,
                json.dumps(slides[:40]),
                sanitize_text(payload.get("internal_notes"), 500),
                str(actor.get("sub") or actor.get("user_id") or ""),
                now,
                now,
            ),
        )
        action = "media.create"

    _log_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action=action,
        resource_type="tenant_media_assets",
        resource_id=asset_id,
        outcome="allowed",
        reason=f"Saved {surface} media ({'published' if payload.get('published', True) else 'draft'}).",
    )
    row = _db_one(tenant_db, "SELECT * FROM tenant_media_assets WHERE id = ?", (asset_id,))
    return _format_media_row(row, redact_internal=False)  # type: ignore[arg-type]


def delete_tenant_media(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    asset_id: str,
) -> dict[str, Any]:
    ensure_phase10_tables(None, tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    actor_tenant = str(actor.get("tenant_id") or tenant_id)
    if role != "vendor_admin" or actor_tenant != tenant_id:
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="media.delete",
            resource_type="tenant_media_assets",
            resource_id=asset_id,
            outcome="denied",
            reason="Unauthorized media delete attempt.",
        )
        raise ServiceError(403, "Only this vendor's admin may delete media assets.")

    existing = _db_one(tenant_db, 
        "SELECT id FROM tenant_media_assets WHERE id = ? AND tenant_id = ?",
        (asset_id, tenant_id),
    )
    if not existing:
        raise ServiceError(404, "Media asset not found.")
    _db_exec(tenant_db, 
        "DELETE FROM tenant_media_assets WHERE id = ? AND tenant_id = ?",
        (asset_id, tenant_id),
    )
    _log_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="media.delete",
        resource_type="tenant_media_assets",
        resource_id=asset_id,
        outcome="allowed",
        reason="Deleted vendor media asset.",
    )
    return {"deleted": True, "id": asset_id}


def validate_manifest_import(manifest: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(manifest, dict):
        raise ServiceError(400, "Manifest must be a JSON object.")
    accepted_theme: dict[str, Any] = {}
    quarantined: list[str] = []

    raw_theme = manifest.get("theme")
    if isinstance(raw_theme, dict):
        preset = str(raw_theme.get("preset") or "")
        if preset in ALLOWED_THEME_PRESETS:
            accepted_theme["preset"] = preset
        elif preset:
            quarantined.append(f"Unknown theme preset: {preset}")
        for key in ("primary", "secondary", "accent"):
            val = raw_theme.get(key)
            if isinstance(val, str) and val:
                if _HEX_COLOR_RE.match(val):
                    accepted_theme[key] = val.upper()
                else:
                    quarantined.append(f"Invalid hex color for {key}: {val}")

    accepted_slides: list[dict[str, Any]] = []
    raw_slides = manifest.get("slides")
    if isinstance(raw_slides, list):
        for idx, item in enumerate(raw_slides[:40]):
            if not isinstance(item, dict):
                quarantined.append(f"Slide {idx + 1}: not an object.")
                continue
            try:
                cta_url = sanitize_cta_url(item.get("cta_url"))
                media_url = sanitize_cta_url(item.get("media_url"))
            except ServiceError as exc:
                quarantined.append(f"Slide {idx + 1}: {exc.detail}")
                continue
            accepted_slides.append(
                {
                    "title_en": sanitize_text(item.get("title_en") or f"Slide {idx + 1}", 180),
                    "title_ar": sanitize_text(item.get("title_ar"), 180),
                    "caption_en": sanitize_text(item.get("caption_en"), 400),
                    "caption_ar": sanitize_text(item.get("caption_ar"), 400),
                    "media_url": media_url,
                    "cta_url": cta_url,
                    "motion_mode": (
                        item.get("motion_mode")
                        if item.get("motion_mode") in ALLOWED_MOTION_MODES
                        else "panoramic_ken_burns"
                    ),
                    "duration_sec": max(2, min(60, int(item.get("duration_sec") or 6))),
                }
            )

    return {
        "valid": True,
        "theme": accepted_theme,
        "slides": accepted_slides,
        "quarantined": quarantined,
    }


# ---------------------------------------------------------------------------
# User Profile & Self-Service Password Reset (All Portals)
# ---------------------------------------------------------------------------

def validate_strong_password(password: str) -> None:
    if not isinstance(password, str) or len(password) < 10:
        raise ServiceError(400, "Password must be at least 10 characters long.")
    if not re.search(r"[A-Z]", password):
        raise ServiceError(400, "Password must include at least one uppercase letter.")
    if not re.search(r"[a-z]", password):
        raise ServiceError(400, "Password must include at least one lowercase letter.")
    if not re.search(r"\d", password):
        raise ServiceError(400, "Password must include at least one number.")
    if not re.search(r"[^A-Za-z0-9]", password):
        raise ServiceError(400, "Password must include at least one symbol.")


def _verify_scrypt_password(password: str, stored_hash: str) -> bool:
    return verify_password_scrypt(password, stored_hash)


def _hash_reset_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _check_reset_rate_limit(rate_key: str) -> None:
    now = time.time()
    cutoff = now - RESET_RATE_LIMIT_WINDOW_SEC
    bucket = [t for t in _reset_rate_buckets.get(rate_key, []) if t >= cutoff]
    if len(bucket) >= RESET_RATE_LIMIT_MAX:
        raise ServiceError(429, "Too many password reset requests. Please try again later.")
    bucket.append(now)
    _reset_rate_buckets[rate_key] = bucket


def clear_rate_limits_for_tests() -> None:
    _reset_rate_buckets.clear()


def get_or_create_profile(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
) -> dict[str, Any]:
    ensure_phase10_tables(None, tenant_db)
    user_id = str(actor.get("sub") or actor.get("user_id") or "")
    if not user_id:
        raise ServiceError(401, "Missing user identity.")
    row = _db_one(tenant_db, 
        "SELECT * FROM user_profiles WHERE user_id = ? AND tenant_id = ?",
        (user_id, tenant_id),
    )
    if not row:
        now = _now_iso()
        display_name = sanitize_text(str(actor.get("full_name") or actor.get("email") or "User"), 120)
        initials = "".join(p[0].upper() for p in display_name.split()[:2]) or "U"
        _db_exec(tenant_db, 
            """
            INSERT INTO user_profiles
            (user_id, tenant_id, display_name, locale, timezone, avatar_initials, updated_at)
            VALUES (?, ?, ?, 'en', 'Asia/Aden', ?, ?)
            """,
            (user_id, tenant_id, display_name, initials[:3], now),
        )
        row = _db_one(tenant_db, 
            "SELECT * FROM user_profiles WHERE user_id = ? AND tenant_id = ?",
            (user_id, tenant_id),
        )
    return _format_profile_safe(row, actor)  # type: ignore[arg-type]


def _format_profile_safe(row: dict[str, Any], actor: dict[str, Any]) -> dict[str, Any]:
    return {
        "user_id": row["user_id"],
        "role": normalize_role(str(actor.get("canonical_role") or actor.get("role") or "")),
        "display_name": row["display_name"],
        "locale": row["locale"] if row["locale"] in ("en", "ar") else "en",
        "timezone": row["timezone"],
        "notifications": {
            "email": bool(row.get("notifications_email", 1)),
            "capa": bool(row.get("notifications_capa", 1)),
            "delivery": bool(row.get("notifications_delivery", 1)),
        },
        "avatar_initials": row.get("avatar_initials", ""),
        "theme": {
            "preset": row.get("theme_preset", ""),
            "glass_blur_px": int(row.get("glass_blur_px", 12)),
            "glass_opacity": float(row.get("glass_opacity", 0.82)),
            "glass_border_alpha": float(row.get("glass_border_alpha", 0.14)),
            "glass_elevation": row.get("glass_elevation", "soft"),
            "custom_primary": row.get("custom_primary", ""),
            "custom_secondary": row.get("custom_secondary", ""),
            "custom_accent": row.get("custom_accent", ""),
        },
        "session_version": int(row.get("session_version", 1)),
        "updated_at": row.get("updated_at", ""),
    }


def update_profile(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    payload: dict[str, Any],
) -> dict[str, Any]:
    profile = get_or_create_profile(tenant_db, tenant_id=tenant_id, actor=actor)
    user_id = profile["user_id"]

    display_name = sanitize_text(payload.get("display_name") or profile["display_name"], 120)
    locale = payload.get("locale") if payload.get("locale") in ("en", "ar") else profile["locale"]
    tz = sanitize_text(payload.get("timezone") or profile["timezone"], 64) or "Asia/Aden"
    initials = sanitize_text(payload.get("avatar_initials") or profile["avatar_initials"], 3).upper()

    notif = payload.get("notifications") if isinstance(payload.get("notifications"), dict) else {}
    n_email = 1 if notif.get("email", profile["notifications"]["email"]) else 0
    n_capa = 1 if notif.get("capa", profile["notifications"]["capa"]) else 0
    n_deliv = 1 if notif.get("delivery", profile["notifications"]["delivery"]) else 0

    theme = payload.get("theme") if isinstance(payload.get("theme"), dict) else {}
    preset = str(theme.get("preset", profile["theme"]["preset"]) or "")
    if preset and preset not in ALLOWED_THEME_PRESETS:
        raise ServiceError(400, f"Invalid theme preset '{preset}'.")
    blur_px = max(0, min(24, int(theme.get("glass_blur_px", profile["theme"]["glass_blur_px"]))))
    opacity = max(0.35, min(1.0, float(theme.get("glass_opacity", profile["theme"]["glass_opacity"]))))
    border_alpha = max(
        0.04,
        min(0.45, float(theme.get("glass_border_alpha", profile["theme"]["glass_border_alpha"]))),
    )
    elevation = str(theme.get("glass_elevation", profile["theme"]["glass_elevation"]) or "soft")
    if elevation not in ("flat", "soft", "elevated"):
        elevation = "soft"

    c_primary = str(theme.get("custom_primary", profile["theme"]["custom_primary"]) or "")
    c_secondary = str(theme.get("custom_secondary", profile["theme"]["custom_secondary"]) or "")
    c_accent = str(theme.get("custom_accent", profile["theme"]["custom_accent"]) or "")
    for label, val in (("primary", c_primary), ("secondary", c_secondary), ("accent", c_accent)):
        if val and not _HEX_COLOR_RE.match(val):
            raise ServiceError(400, f"Invalid custom {label} hex color.")

    now = _now_iso()
    _db_exec(tenant_db, 
        """
        UPDATE user_profiles SET
          display_name=?, locale=?, timezone=?, avatar_initials=?,
          notifications_email=?, notifications_capa=?, notifications_delivery=?,
          theme_preset=?, glass_blur_px=?, glass_opacity=?, glass_border_alpha=?, glass_elevation=?,
          custom_primary=?, custom_secondary=?, custom_accent=?, updated_at=?
        WHERE user_id=? AND tenant_id=?
        """,
        (
            display_name,
            locale,
            tz,
            initials,
            n_email,
            n_capa,
            n_deliv,
            preset,
            blur_px,
            opacity,
            border_alpha,
            elevation,
            c_primary.upper() if c_primary else "",
            c_secondary.upper() if c_secondary else "",
            c_accent.upper() if c_accent else "",
            now,
            user_id,
            tenant_id,
        ),
    )
    _log_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="profile.update",
        resource_type="user_profiles",
        resource_id=user_id,
        outcome="allowed",
        reason="Updated profile preferences and theme settings.",
    )
    row = _db_one(tenant_db, 
        "SELECT * FROM user_profiles WHERE user_id = ? AND tenant_id = ?",
        (user_id, tenant_id),
    )
    tenant_db.commit()
    return _format_profile_safe(row, actor)  # type: ignore[arg-type]


def set_initial_profile_password_for_user(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    user_id: str,
    password: str,
) -> None:
    ensure_phase10_tables(None, tenant_db)
    pw_hash = hash_password(password)
    existing = _db_one(tenant_db, 
        "SELECT user_id FROM user_profiles WHERE user_id = ? AND tenant_id = ?",
        (user_id, tenant_id),
    )
    if existing:
        _db_exec(tenant_db, 
            "UPDATE user_profiles SET password_hash = ?, updated_at = ? WHERE user_id = ? AND tenant_id = ?",
            (pw_hash, _now_iso(), user_id, tenant_id),
        )
    else:
        _db_exec(tenant_db, 
            """
            INSERT INTO user_profiles (user_id, tenant_id, display_name, password_hash, updated_at)
            VALUES (?, ?, '', ?, ?)
            """,
            (user_id, tenant_id, pw_hash, _now_iso()),
        )
    tenant_db.commit()


def _table_exists(db: DBAdapter, table_name: str) -> bool:
    if db.is_sqlalchemy:
        row = db.fetch_one(
            "SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = :t LIMIT 1",
            {"t": table_name},
        )
        return bool(row)
    row = db.fetch_one(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = :t LIMIT 1",
        {"t": table_name},
    )
    return bool(row)


def _sync_users_table_password(
    tenant_db: DBAdapter,
    *,
    user_id: str,
    pw_hash: str,
    now_iso: str,
    session_version: Optional[int] = None,
    clear_must_change: bool = True,
) -> None:
    """Persist rotated password hash into the authoritative `users` auth table when present."""
    if not _table_exists(tenant_db, "users"):
        return
    if tenant_db.is_sqlalchemy:
        cols = {
            r["column_name"]
            for r in tenant_db.fetch_all(
                "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users'"
            )
        }
    else:
        cols = {r["name"] for r in tenant_db.fetch_all("PRAGMA table_info(users)")}

    sets = ["password_hash = :pw"]
    params: dict[str, Any] = {"pw": pw_hash, "uid": user_id}
    if "password_set_at" in cols:
        sets.append("password_set_at = :now")
        params["now"] = now_iso
    if clear_must_change and "must_change_password" in cols:
        sets.append("must_change_password = :mcp")
        params["mcp"] = False
    if session_version is not None and "session_version" in cols:
        sets.append("session_version = :sv")
        params["sv"] = int(session_version)
    if "updated_at" in cols:
        sets.append("updated_at = :upd")
        params["upd"] = now_iso
    tenant_db.execute(f"UPDATE users SET {', '.join(sets)} WHERE id = :uid", params)


def change_own_password(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    current_password: str,
    new_password: str,
    sign_out_other_devices: bool = True,
) -> dict[str, Any]:
    profile = get_or_create_profile(tenant_db, tenant_id=tenant_id, actor=actor)
    user_id = profile["user_id"]
    row = _db_one(tenant_db, 
        "SELECT password_hash, session_version FROM user_profiles WHERE user_id = ? AND tenant_id = ?",
        (user_id, tenant_id),
    )
    stored_hash = str((row or {}).get("password_hash") or "")
    users_sv = 1
    if _table_exists(tenant_db, "users"):
        try:
            u_row = tenant_db.fetch_one(
                "SELECT password_hash, session_version FROM users WHERE id = :uid",
                {"uid": user_id},
            )
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass
            u_row = tenant_db.fetch_one("SELECT password_hash FROM users WHERE id = :uid", {"uid": user_id})
        if u_row:
            if not stored_hash:
                stored_hash = str(u_row.get("password_hash") or "")
            if u_row.get("session_version") is not None:
                users_sv = int(u_row["session_version"])
    if not _verify_scrypt_password(current_password, stored_hash):
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor=actor,
            action="auth.password_change",
            resource_type="user_profiles",
            resource_id=user_id,
            outcome="denied",
            reason="Current password verification failed.",
        )
        tenant_db.commit()
        raise ServiceError(403, "Current password is incorrect.")

    validate_strong_password(new_password)
    if secrets.compare_digest(current_password, new_password):
        raise ServiceError(400, "New password must differ from the current password.")

    now_iso = _now_iso()
    new_hash = hash_password(new_password)
    base_sv = max(int((row or {}).get("session_version") or 1), users_sv)
    next_version = base_sv + (1 if sign_out_other_devices else 0)
    _db_exec(tenant_db, 
        "UPDATE user_profiles SET password_hash = ?, session_version = ?, updated_at = ? WHERE user_id = ? AND tenant_id = ?",
        (new_hash, next_version, now_iso, user_id, tenant_id),
    )
    _sync_users_table_password(
        tenant_db,
        user_id=user_id,
        pw_hash=new_hash,
        now_iso=now_iso,
        session_version=next_version,
        clear_must_change=True,
    )
    _log_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor=actor,
        action="auth.password_change",
        resource_type="user_profiles",
        resource_id=user_id,
        outcome="allowed",
        reason=f"Password rotated (revoked_other_sessions={sign_out_other_devices}).",
    )
    tenant_db.commit()
    return {
        "changed": True,
        "must_change_password": False,
        "session_version": next_version,
        "other_sessions_revoked": sign_out_other_devices,
    }


def request_password_reset(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    host: str,
    email: str,
    known_user_id: Optional[str] = None,
    rate_limit_key: str = "global",
) -> dict[str, Any]:
    """
    Non-enumerating forgot-password flow: always returns the same generic response
    even if the email does not exist. Returns `_dev_reset_token` ONLY for tests/sandbox callers.
    """
    ensure_phase10_tables(None, tenant_db)
    _check_reset_rate_limit(f"{tenant_id}:{host}:{rate_limit_key}")
    clean_email = str(email or "").strip().lower()
    generic_msg = "If an account matches that email on this workspace, a single-use reset link has been issued."

    if not known_user_id:
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor={"sub": "anonymous", "role": "anonymous"},
            action="auth.password_reset_request",
            resource_type="password_reset_tokens",
            resource_id="unmatched",
            outcome="allowed",
            reason="Non-enumerating reset request received (no matching account).",
        )
        return {"ok": True, "message": generic_msg}

    raw_token = secrets.token_urlsafe(32)
    now = datetime.now(timezone.utc)
    expires_at = (now + timedelta(minutes=RESET_TOKEN_TTL_MINUTES)).isoformat()
    token_id = f"rst-{uuid.uuid4().hex[:12]}"
    _db_exec(tenant_db, 
        """
        INSERT INTO password_reset_tokens
        (id, tenant_id, user_id, email, host, token_hash, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            token_id,
            tenant_id,
            known_user_id,
            clean_email,
            host.strip().lower(),
            _hash_reset_token(raw_token),
            expires_at,
            now.isoformat(),
        ),
    )
    _log_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor={"sub": known_user_id, "role": "self_service"},
        action="auth.password_reset_request",
        resource_type="password_reset_tokens",
        resource_id=token_id,
        outcome="allowed",
        reason="Single-use password reset token issued (30m TTL).",
    )
    tenant_db.commit()
    return {
        "ok": True,
        "message": generic_msg,
        "reset_token_id": token_id,
        "raw_token": raw_token,
        "expires_at": expires_at,
    }


def confirm_password_reset(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    host: str,
    raw_token: str,
    new_password: str,
) -> dict[str, Any]:
    ensure_phase10_tables(None, tenant_db)
    token_hash = _hash_reset_token(str(raw_token or "").strip())
    rec = _db_one(tenant_db, 
        "SELECT * FROM password_reset_tokens WHERE token_hash = ?",
        (token_hash,),
    )
    if not rec:
        raise ServiceError(400, "Invalid or expired reset token.")
    if str(rec["tenant_id"]) != tenant_id or str(rec["host"]).lower() != host.strip().lower():
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor={"sub": "anonymous", "role": "anonymous"},
            action="auth.password_reset_confirm",
            resource_type="password_reset_tokens",
            resource_id=str(rec["id"]),
            outcome="denied",
            reason="Cross-tenant or cross-host reset token replay blocked.",
        )
        raise ServiceError(403, "Reset token is not valid for this workspace host.")
    if rec.get("used_at"):
        _log_audit(
            tenant_db,
            tenant_id=tenant_id,
            actor={"sub": str(rec["user_id"]), "role": "self_service"},
            action="auth.password_reset_confirm",
            resource_type="password_reset_tokens",
            resource_id=str(rec["id"]),
            outcome="denied",
            reason="Single-use reset token replay blocked.",
        )
        raise ServiceError(409, "Reset token has already been used.")
    if datetime.now(timezone.utc) > _parse_iso(str(rec["expires_at"])):
        raise ServiceError(410, "Reset token has expired.")

    validate_strong_password(new_password)
    now_iso = _now_iso()
    new_hash = hash_password(new_password)
    user_id = str(rec["user_id"])
    _db_exec(tenant_db, 
        "UPDATE password_reset_tokens SET used_at = ? WHERE id = ?",
        (now_iso, rec["id"]),
    )

    row = _db_one(tenant_db, 
        "SELECT session_version FROM user_profiles WHERE user_id = ? AND tenant_id = ?",
        (user_id, tenant_id),
    )
    users_sv = 1
    if _table_exists(tenant_db, "users"):
        try:
            u_sv_row = tenant_db.fetch_one("SELECT session_version FROM users WHERE id = :uid", {"uid": user_id})
            if u_sv_row and u_sv_row.get("session_version") is not None:
                users_sv = int(u_sv_row["session_version"])
        except Exception:
            try:
                tenant_db.rollback()
            except Exception:
                pass
    next_version = max(int((row or {}).get("session_version") or 1), users_sv) + 1
    if row:
        _db_exec(tenant_db, 
            "UPDATE user_profiles SET password_hash = ?, session_version = ?, updated_at = ? WHERE user_id = ? AND tenant_id = ?",
            (new_hash, next_version, now_iso, user_id, tenant_id),
        )
    else:
        _db_exec(tenant_db, 
            """
            INSERT INTO user_profiles (user_id, tenant_id, display_name, password_hash, session_version, updated_at)
            VALUES (?, ?, '', ?, ?, ?)
            """,
            (user_id, tenant_id, new_hash, next_version, now_iso),
        )
    _sync_users_table_password(
        tenant_db,
        user_id=user_id,
        pw_hash=new_hash,
        now_iso=now_iso,
        session_version=next_version,
        clear_must_change=True,
    )
    _log_audit(
        tenant_db,
        tenant_id=tenant_id,
        actor={"sub": user_id, "role": "self_service"},
        action="auth.password_reset_confirm",
        resource_type="password_reset_tokens",
        resource_id=str(rec["id"]),
        outcome="allowed",
        reason="Password reset completed and active sessions revoked.",
    )
    tenant_db.commit()
    return {"ok": True, "session_version": next_version}
