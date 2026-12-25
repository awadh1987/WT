"""
Party-Scoped Evidence & Document Vault Service:
- Tenant-isolated storage under `tenants/<tenant_slug>/<entity_type>/<doc_id>_v<version>.<ext>`
- Strict path-traversal prevention, MIME/extension allowlist, magic-byte check, size cap
- SHA-256 deduplication per (entity_type, entity_id)
- Versioned replacement (`supersedes_doc_id`, `version + 1`)
- Verification / rejection workflow with audit reasons
- Soft-delete / restore with `409 Conflict` locked-certificate guard (+ authorized admin override)
- Party visibility firewalls across all 5 portals (Vendor, Client, Subcontractor, Beneficiary, Water Source)
- Audit ZIP bundle export with `manifest.json` and SHA-256 checksums
- Completeness checker for invoices / payment certificates (missing POD or FRC slips)
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional

from auth import normalize_role
from db_adapter import DBAdapter, ServiceError
from idempotency import get_current_request_id

MAX_DOCUMENT_BYTES = 15 * 1024 * 1024  # 15 MB

DOCUMENT_VAULT_ROOT = Path(
    os.getenv(
        "WTS_DOCUMENT_VAULT_DIR",
        str(Path(__file__).resolve().parent / "uploads" / "vault"),
    )
).resolve()

ALLOWED_ENTITY_TYPES = {
    "waybill",
    "daily_delivery",
    "client_invoice",
    "subcontractor_invoice",
    "facility",
    "budget_line",
    "subcontractor_rate_line",
    "water_source",
    "beneficiary_receipt",
    "payment",
    "general",
}

ALLOWED_DOC_TYPES = {
    "pod",
    "waybill",
    "client_invoice",
    "vendor_bill",
    "payment_certificate",
    "frc_slip",
    "lab_report",
    "tanker_hygiene",
    "receipt",
    "contract",
    "amendment_support",
    "other",
}

ALLOWED_MIME_TO_EXT = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "text/csv": "csv",
    "text/plain": "txt",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
}

ALLOWED_EXTENSIONS = {"pdf", "png", "jpg", "jpeg", "webp", "csv", "txt", "xlsx"}

# Party visibility firewalls (entity_types & doc_types permitted per canonical role)
ROLE_ALLOWED_ENTITY_TYPES: dict[str, set[str]] = {
    "vendor_admin": set(ALLOWED_ENTITY_TYPES),
    "client_portal": {
        "waybill",
        "daily_delivery",
        "client_invoice",
        "facility",
        "budget_line",
        "beneficiary_receipt",
        "general",
    },
    "subcontractor_portal": {
        "waybill",
        "daily_delivery",
        "subcontractor_invoice",
        "subcontractor_rate_line",
        "general",
    },
    "beneficiary_portal": {
        "beneficiary_receipt",
        "waybill",
        "daily_delivery",
        "general",
    },
    "water_source_portal": {
        "water_source",
        "waybill",
        "daily_delivery",
        "general",
    },
}

ROLE_ALLOWED_DOC_TYPES: dict[str, set[str]] = {
    "vendor_admin": set(ALLOWED_DOC_TYPES),
    "client_portal": {
        "pod",
        "waybill",
        "client_invoice",
        "frc_slip",
        "lab_report",
        "tanker_hygiene",
        "receipt",
        "contract",
        "amendment_support",
        "other",
    },
    "subcontractor_portal": {
        "pod",
        "waybill",
        "vendor_bill",
        "payment_certificate",
        "frc_slip",
        "tanker_hygiene",
        "receipt",
        "other",
    },
    "beneficiary_portal": {
        "pod",
        "waybill",
        "frc_slip",
        "receipt",
        "other",
    },
    "water_source_portal": {
        "frc_slip",
        "lab_report",
        "tanker_hygiene",
        "waybill",
        "other",
    },
}

_SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
_SAFE_UUID_RE = re.compile(r"^[a-fA-F0-9-]{8,64}$")
_SAFE_FILENAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# 1. Idempotent Schema Migration (PostgreSQL & SQLite)
# ---------------------------------------------------------------------------


def ensure_document_vault_schema(tenant_db: DBAdapter) -> None:
    if tenant_db.is_sqlalchemy:
        statements = [
            """
            CREATE TABLE IF NOT EXISTS document_attachments (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                entity_type VARCHAR(64) NOT NULL,
                entity_id VARCHAR(128) NOT NULL,
                doc_type VARCHAR(64) NOT NULL,
                title VARCHAR(255) NOT NULL,
                file_name VARCHAR(255) NOT NULL,
                mime_type VARCHAR(120) NOT NULL,
                file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
                sha256_hash VARCHAR(64) NOT NULL,
                storage_key VARCHAR(512) NOT NULL,
                version INT NOT NULL DEFAULT 1 CHECK (version >= 1),
                supersedes_doc_id UUID REFERENCES document_attachments(id) ON DELETE SET NULL,
                verification_status VARCHAR(24) NOT NULL DEFAULT 'pending'
                    CHECK (verification_status IN ('pending', 'verified', 'rejected')),
                verified_by VARCHAR(255),
                verified_at TIMESTAMPTZ,
                rejection_reason TEXT,
                uploaded_by_role VARCHAR(64) NOT NULL,
                uploaded_by VARCHAR(255) NOT NULL,
                owner_client_id VARCHAR(128),
                owner_subcontractor_id VARCHAR(128),
                owner_source_id VARCHAR(128),
                owner_beneficiary_id VARCHAR(128),
                deleted_at TIMESTAMPTZ,
                deleted_by VARCHAR(255),
                delete_reason TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS document_access_audit (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                document_id UUID,
                action VARCHAR(48) NOT NULL,
                actor_role VARCHAR(64) NOT NULL,
                actor_email VARCHAR(255) NOT NULL,
                outcome VARCHAR(24) NOT NULL DEFAULT 'allowed',
                detail TEXT,
                request_id VARCHAR(64),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """,
            "CREATE INDEX IF NOT EXISTS idx_doc_attach_entity ON document_attachments(entity_type, entity_id, deleted_at)",
            "CREATE INDEX IF NOT EXISTS idx_doc_attach_sha ON document_attachments(entity_type, entity_id, sha256_hash)",
            "CREATE INDEX IF NOT EXISTS idx_doc_attach_status ON document_attachments(verification_status, doc_type)",
            "CREATE INDEX IF NOT EXISTS idx_doc_audit_doc ON document_access_audit(document_id, created_at DESC)",
        ]
    else:
        statements = [
            """
            CREATE TABLE IF NOT EXISTS document_attachments (
                id TEXT PRIMARY KEY,
                entity_type TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                doc_type TEXT NOT NULL,
                title TEXT NOT NULL,
                file_name TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0),
                sha256_hash TEXT NOT NULL,
                storage_key TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
                supersedes_doc_id TEXT,
                verification_status TEXT NOT NULL DEFAULT 'pending',
                verified_by TEXT,
                verified_at TEXT,
                rejection_reason TEXT,
                uploaded_by_role TEXT NOT NULL,
                uploaded_by TEXT NOT NULL,
                owner_client_id TEXT,
                owner_subcontractor_id TEXT,
                owner_source_id TEXT,
                owner_beneficiary_id TEXT,
                deleted_at TEXT,
                deleted_by TEXT,
                delete_reason TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS document_access_audit (
                id TEXT PRIMARY KEY,
                document_id TEXT,
                action TEXT NOT NULL,
                actor_role TEXT NOT NULL,
                actor_email TEXT NOT NULL,
                outcome TEXT NOT NULL DEFAULT 'allowed',
                detail TEXT,
                request_id TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
            """,
        ]

    for sql in statements:
        tenant_db.execute(sql)
    tenant_db.commit()


# ---------------------------------------------------------------------------
# 2. Safe Storage Key & Path Traversal Protection
# ---------------------------------------------------------------------------


def sanitize_filename(raw_name: str, fallback_ext: str) -> str:
    base = Path(str(raw_name or "document")).name
    cleaned = _SAFE_FILENAME_RE.sub("_", base).strip("._")
    if not cleaned:
        cleaned = f"document.{fallback_ext}"
    if "." not in cleaned:
        cleaned = f"{cleaned}.{fallback_ext}"
    return cleaned[:180]


def build_safe_storage_key(
    *,
    tenant_slug: str,
    entity_type: str,
    doc_id: str,
    version: int,
    ext: str,
) -> str:
    slug = str(tenant_slug or "").strip().lower()
    if not _SAFE_SLUG_RE.match(slug) or ".." in slug or "/" in slug or "\\" in slug:
        raise ServiceError(400, "Invalid tenant_slug for document storage path.")
    if entity_type not in ALLOWED_ENTITY_TYPES:
        raise ServiceError(400, f"Unsupported entity_type '{entity_type}'.")
    if not _SAFE_UUID_RE.match(str(doc_id)):
        raise ServiceError(400, "Invalid document identifier.")
    if int(version) < 1:
        raise ServiceError(400, "Document version must be >= 1.")
    clean_ext = str(ext or "").strip().lower().lstrip(".")
    if clean_ext not in ALLOWED_EXTENSIONS:
        raise ServiceError(400, f"Unsupported file extension '.{clean_ext}'.")
    return f"tenants/{slug}/{entity_type}/{doc_id}_v{int(version)}.{clean_ext}"


def resolve_safe_storage_path(
    storage_key: str,
    *,
    expected_tenant_slug: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> Path:
    raw = str(storage_key or "").strip()
    if (
        not raw
        or "\x00" in raw
        or "\\" in raw
        or raw.startswith("/")
        or ".." in raw.split("/")
    ):
        raise ServiceError(400, "Unsafe document storage key rejected (path traversal protection).")

    parts = raw.split("/")
    if len(parts) != 4 or parts[0] != "tenants":
        raise ServiceError(400, "Malformed document storage key.")
    slug, entity_type, fname = parts[1], parts[2], parts[3]
    if not _SAFE_SLUG_RE.match(slug) or entity_type not in ALLOWED_ENTITY_TYPES:
        raise ServiceError(400, "Malformed tenant/entity segment in storage key.")
    if expected_tenant_slug and slug != str(expected_tenant_slug).strip().lower():
        raise ServiceError(403, "Cross-tenant document storage access blocked.")
    if "/" in fname or "\\" in fname or ".." in fname:
        raise ServiceError(400, "Unsafe filename in storage key.")

    root = (base_dir or DOCUMENT_VAULT_ROOT).resolve()
    candidate = (root / raw).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise ServiceError(400, "Document storage path escapes vault root.") from exc
    return candidate


def _validate_upload_payload(
    *,
    file_name: str,
    mime_type: str,
    content: bytes,
) -> tuple[str, str, str]:
    if not content:
        raise ServiceError(400, "Uploaded file is empty.")
    if len(content) > MAX_DOCUMENT_BYTES:
        raise ServiceError(
            413,
            f"File exceeds maximum allowed size of {MAX_DOCUMENT_BYTES // (1024 * 1024)} MB.",
        )

    clean_mime = str(mime_type or "").split(";")[0].strip().lower()
    if clean_mime == "image/jpg":
        clean_mime = "image/jpeg"
    if clean_mime not in ALLOWED_MIME_TO_EXT:
        raise ServiceError(
            400,
            f"Unsupported MIME type '{clean_mime}'. Allowed: PDF, PNG, JPEG, WEBP, CSV, XLSX, TXT.",
        )

    # Lightweight magic-byte sanity checks against spoofed binaries/scripts
    if clean_mime == "application/pdf" and not content.lstrip().startswith(b"%PDF"):
        raise ServiceError(400, "File content does not match PDF header signature.")
    if clean_mime == "image/png" and not content.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ServiceError(400, "File content does not match PNG header signature.")
    if clean_mime == "image/jpeg" and not content.startswith(b"\xff\xd8\xff"):
        raise ServiceError(400, "File content does not match JPEG header signature.")
    if clean_mime == "image/webp" and not (content[:4] == b"RIFF" and content[8:12] == b"WEBP"):
        raise ServiceError(400, "File content does not match WEBP header signature.")
    if clean_mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" and not content.startswith(b"PK"):
        raise ServiceError(400, "File content does not match XLSX archive signature.")

    ext = ALLOWED_MIME_TO_EXT[clean_mime]
    safe_name = sanitize_filename(file_name, ext)
    return clean_mime, ext, safe_name


# ---------------------------------------------------------------------------
# 3. Party Visibility Firewall & Audit Helpers
# ---------------------------------------------------------------------------


def _actor_meta(actor: Mapping[str, Any]) -> tuple[str, str]:
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    email = str(actor.get("email") or actor.get("sub") or role)
    return role, email


def _audit(
    tenant_db: DBAdapter,
    *,
    document_id: Optional[str],
    action: str,
    actor: Mapping[str, Any],
    outcome: str = "allowed",
    detail: str = "",
) -> None:
    role, email = _actor_meta(actor)
    req_id = get_current_request_id()
    try:
        tenant_db.execute(
            """
            INSERT INTO document_access_audit (
                id, document_id, action, actor_role, actor_email, outcome, detail, request_id, created_at
            ) VALUES (
                :id, :doc_id, :action, :role, :email, :outcome, :detail, :req_id, :ts
            )
            """,
            {
                "id": str(uuid.uuid4()),
                "doc_id": document_id,
                "action": action,
                "role": role,
                "email": email,
                "outcome": outcome,
                "detail": detail[:500],
                "req_id": req_id,
                "ts": _now_iso(),
            },
        )
    except Exception:
        pass


def _assert_party_can_access_doc(
    actor: Mapping[str, Any],
    *,
    entity_type: str,
    doc_type: str,
    owner_client_id: Optional[str] = None,
    owner_subcontractor_id: Optional[str] = None,
    owner_source_id: Optional[str] = None,
    owner_beneficiary_id: Optional[str] = None,
) -> str:
    role, _ = _actor_meta(actor)
    allowed_entities = ROLE_ALLOWED_ENTITY_TYPES.get(role)
    allowed_docs = ROLE_ALLOWED_DOC_TYPES.get(role)
    if not allowed_entities or not allowed_docs:
        raise ServiceError(403, f"Role '{role}' is not authorized to access the Document Vault.")
    if entity_type not in allowed_entities:
        raise ServiceError(
            403,
            f"Role '{role}' is isolated from entity_type '{entity_type}' documents.",
        )
    if doc_type not in allowed_docs:
        raise ServiceError(
            403,
            f"Role '{role}' is isolated from document type '{doc_type}'.",
        )
    if role == "vendor_admin":
        return role

    if role == "client_portal":
        bound_client = str(actor.get("client_id") or "").strip()
        if not bound_client or not owner_client_id or str(owner_client_id) != bound_client:
            raise ServiceError(403, "Cross-client or unattributed document access is forbidden.")
    elif role == "subcontractor_portal":
        bound_sub = str(actor.get("subcontractor_id") or "").strip()
        if not bound_sub or not owner_subcontractor_id or str(owner_subcontractor_id) != bound_sub:
            raise ServiceError(403, "Cross-subcontractor or unattributed document access is forbidden.")
    elif role == "water_source_portal":
        bound_src = str(actor.get("source_id") or "").strip()
        if not bound_src or not owner_source_id or str(owner_source_id) != bound_src:
            raise ServiceError(403, "Cross-source or unattributed document access is forbidden.")
    elif role == "beneficiary_portal":
        bound_ben = str(actor.get("beneficiary_id") or actor.get("facility_id") or "").strip()
        if not bound_ben or not owner_beneficiary_id or str(owner_beneficiary_id) != bound_ben:
            raise ServiceError(403, "Cross-beneficiary or unattributed document access is forbidden.")

    return role


def _project_doc_for_role(row: Mapping[str, Any], role: str) -> dict[str, Any]:
    """Applies party visibility firewall so forbidden counterparty IDs never leak."""
    out: dict[str, Any] = {
        "id": str(row["id"]),
        "entity_type": str(row["entity_type"]),
        "entity_id": str(row["entity_id"]),
        "doc_type": str(row["doc_type"]),
        "title": str(row["title"]),
        "file_name": str(row["file_name"]),
        "mime_type": str(row["mime_type"]),
        "file_size_bytes": int(row["file_size_bytes"]),
        "sha256_hash": str(row["sha256_hash"]),
        "version": int(row.get("version") or 1),
        "supersedes_doc_id": str(row["supersedes_doc_id"]) if row.get("supersedes_doc_id") else None,
        "verification_status": str(row.get("verification_status") or "pending"),
        "verified_by": row.get("verified_by"),
        "verified_at": str(row["verified_at"]) if row.get("verified_at") else None,
        "rejection_reason": row.get("rejection_reason"),
        "uploaded_by_role": str(row.get("uploaded_by_role") or ""),
        "uploaded_by": str(row.get("uploaded_by") or "") if role == "vendor_admin" else str(row.get("uploaded_by_role") or ""),
        "deleted_at": str(row["deleted_at"]) if row.get("deleted_at") else None,
        "deleted_by": row.get("deleted_by") if role == "vendor_admin" else None,
        "delete_reason": row.get("delete_reason"),
        "created_at": str(row.get("created_at") or ""),
    }
    if role == "vendor_admin":
        out["storage_key"] = str(row["storage_key"])
        out["owner_client_id"] = row.get("owner_client_id")
        out["owner_subcontractor_id"] = row.get("owner_subcontractor_id")
        out["owner_source_id"] = row.get("owner_source_id")
        out["owner_beneficiary_id"] = row.get("owner_beneficiary_id")
    return out


def _is_doc_locked_by_settled_record(
    tenant_db: DBAdapter,
    doc: Mapping[str, Any],
) -> tuple[bool, str]:
    """
    Returns (True, reason) if the document is attached to a posted/settled invoice,
    approved/paid subcontractor payment certificate, or verified/signed receipt.
    """
    et = str(doc["entity_type"])
    eid = str(doc["entity_id"])
    if et == "client_invoice":
        try:
            inv = tenant_db.fetch_one(
                "SELECT status, invoice_no FROM client_invoices WHERE CAST(id AS TEXT) = :eid OR invoice_no = :eid",
                {"eid": eid},
            )
            if inv and str(inv.get("status") or "").lower() in ("issued", "partially_paid", "paid"):
                return True, f"Locked by posted/settled client invoice {inv.get('invoice_no') or eid} ({inv.get('status')})"
        except Exception:
            pass
    elif et == "subcontractor_invoice":
        try:
            inv = tenant_db.fetch_one(
                "SELECT status, invoice_no FROM subcontractor_invoices WHERE CAST(id AS TEXT) = :eid OR invoice_no = :eid",
                {"eid": eid},
            )
            if inv and str(inv.get("status") or "").lower() in ("approved", "partially_paid", "paid"):
                return True, f"Locked by approved/settled payment certificate {inv.get('invoice_no') or eid} ({inv.get('status')})"
        except Exception:
            pass
    elif et == "waybill":
        try:
            wb = tenant_db.fetch_one(
                "SELECT receiver_sign_status, waybill_dn_no FROM waybill_trip_logs WHERE CAST(id AS TEXT) = :eid OR waybill_dn_no = :eid",
                {"eid": eid},
            )
            if wb and str(wb.get("receiver_sign_status") or "") == "Signed":
                return True, f"Locked by Signed waybill {wb.get('waybill_dn_no') or eid}"
        except Exception:
            pass
    elif et == "daily_delivery":
        try:
            dl = tenant_db.fetch_one(
                "SELECT status, pod_signed FROM daily_deliveries WHERE CAST(id AS TEXT) = :eid",
                {"eid": eid},
            )
            if dl and (str(dl.get("status") or "") == "Verified" or bool(dl.get("pod_signed"))):
                return True, f"Locked by Verified/PoD-signed delivery #{eid}"
        except Exception:
            pass

    if str(doc.get("verification_status") or "") == "verified" and str(doc.get("doc_type") or "") in (
        "pod",
        "client_invoice",
        "payment_certificate",
        "vendor_bill",
    ):
        return True, f"Locked because verified {doc.get('doc_type')} is part of the audit trail"

    return False, ""


# ---------------------------------------------------------------------------
# 4. Core Operations: Upload, List, Download, Verify, Replace, Delete/Restore, Bundle
# ---------------------------------------------------------------------------


def upload_document(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    tenant_slug: str,
    entity_type: str,
    entity_id: str,
    doc_type: str,
    title: str,
    file_name: str,
    mime_type: str,
    content: bytes,
    owner_client_id: Optional[str] = None,
    owner_subcontractor_id: Optional[str] = None,
    owner_source_id: Optional[str] = None,
    owner_beneficiary_id: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> dict[str, Any]:
    ensure_document_vault_schema(tenant_db)
    et = str(entity_type or "").strip().lower()
    eid = str(entity_id or "").strip()
    dt = str(doc_type or "").strip().lower()
    clean_title = str(title or "").strip()
    if et not in ALLOWED_ENTITY_TYPES:
        raise ServiceError(400, f"Invalid entity_type '{et}'.")
    if not eid:
        raise ServiceError(400, "entity_id is required.")
    if dt not in ALLOWED_DOC_TYPES:
        raise ServiceError(400, f"Invalid doc_type '{dt}'.")

    role, email = _actor_meta(actor)
    eff_client = owner_client_id or (str(actor["client_id"]) if role == "client_portal" and actor.get("client_id") else None)
    eff_sub = owner_subcontractor_id or (str(actor["subcontractor_id"]) if role == "subcontractor_portal" and actor.get("subcontractor_id") else None)
    eff_src = owner_source_id or (str(actor["source_id"]) if role == "water_source_portal" and actor.get("source_id") else None)
    eff_ben = owner_beneficiary_id or (str(actor.get("beneficiary_id") or actor.get("facility_id") or "") if role == "beneficiary_portal" else None) or None

    _assert_party_can_access_doc(
        actor,
        entity_type=et,
        doc_type=dt,
        owner_client_id=eff_client,
        owner_subcontractor_id=eff_sub,
        owner_source_id=eff_src,
        owner_beneficiary_id=eff_ben,
    )

    clean_mime, ext, safe_name = _validate_upload_payload(
        file_name=file_name, mime_type=mime_type, content=content
    )
    if not clean_title:
        clean_title = safe_name

    sha256_hex = hashlib.sha256(content).hexdigest()

    # SHA-256 deduplication check per (entity_type, entity_id) among non-deleted docs
    existing_dup = tenant_db.fetch_one(
        """
        SELECT * FROM document_attachments
        WHERE entity_type = :et AND entity_id = :eid AND sha256_hash = :sha AND deleted_at IS NULL
        ORDER BY version DESC, created_at DESC LIMIT 1
        """,
        {"et": et, "eid": eid, "sha": sha256_hex},
    )
    if existing_dup:
        _audit(
            tenant_db,
            document_id=str(existing_dup["id"]),
            action="dedup_hit",
            actor=actor,
            detail=f"Duplicate SHA-256 {sha256_hex[:12]} matched existing doc v{existing_dup['version']}",
        )
        tenant_db.commit()
        return {
            "deduplicated": True,
            "document": _project_doc_for_role(existing_dup, role),
        }

    doc_id = str(uuid.uuid4())
    storage_key = build_safe_storage_key(
        tenant_slug=tenant_slug,
        entity_type=et,
        doc_id=doc_id,
        version=1,
        ext=ext,
    )
    dest_path = resolve_safe_storage_path(
        storage_key, expected_tenant_slug=tenant_slug, base_dir=base_dir
    )
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dest_path.write_bytes(content)

    now_ts = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO document_attachments (
            id, entity_type, entity_id, doc_type, title, file_name, mime_type,
            file_size_bytes, sha256_hash, storage_key, version, supersedes_doc_id,
            verification_status, uploaded_by_role, uploaded_by,
            owner_client_id, owner_subcontractor_id, owner_source_id, owner_beneficiary_id,
            created_at
        ) VALUES (
            :id, :et, :eid, :dt, :title, :fname, :mime,
            :size, :sha, :skey, 1, NULL,
            'pending', :u_role, :u_by,
            :oc, :osub, :osrc, :oben,
            :ts
        )
        """,
        {
            "id": doc_id,
            "et": et,
            "eid": eid,
            "dt": dt,
            "title": clean_title,
            "fname": safe_name,
            "mime": clean_mime,
            "size": len(content),
            "sha": sha256_hex,
            "skey": storage_key,
            "u_role": role,
            "u_by": email,
            "oc": eff_client,
            "osub": eff_sub,
            "osrc": eff_src,
            "oben": eff_ben,
            "ts": now_ts,
        },
    )
    _audit(
        tenant_db,
        document_id=doc_id,
        action="upload",
        actor=actor,
        detail=f"Uploaded {dt} '{safe_name}' ({len(content)} bytes) for {et}:{eid}",
    )
    tenant_db.commit()
    created = tenant_db.fetch_one("SELECT * FROM document_attachments WHERE id = :id", {"id": doc_id})
    return {
        "deduplicated": False,
        "document": _project_doc_for_role(created or {}, role),
    }


def list_documents(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    entity_type: Optional[str] = None,
    entity_id: Optional[str] = None,
    doc_type: Optional[str] = None,
    verification_status: Optional[str] = None,
    include_deleted: bool = False,
) -> dict[str, Any]:
    ensure_document_vault_schema(tenant_db)
    role, _ = _actor_meta(actor)
    allowed_entities = ROLE_ALLOWED_ENTITY_TYPES.get(role)
    allowed_docs = ROLE_ALLOWED_DOC_TYPES.get(role)
    if not allowed_entities or not allowed_docs:
        raise ServiceError(403, f"Role '{role}' cannot list vault documents.")

    if entity_type and entity_type not in allowed_entities:
        raise ServiceError(403, f"Role '{role}' cannot view '{entity_type}' documents.")
    if doc_type and doc_type not in allowed_docs:
        raise ServiceError(403, f"Role '{role}' cannot view '{doc_type}' documents.")

    clauses = ["1=1"]
    params: dict[str, Any] = {}
    if not include_deleted or role != "vendor_admin":
        clauses.append("deleted_at IS NULL")
    if entity_type:
        clauses.append("entity_type = :et")
        params["et"] = entity_type
    if entity_id:
        clauses.append("entity_id = :eid")
        params["eid"] = str(entity_id)
    if doc_type:
        clauses.append("doc_type = :dt")
        params["dt"] = doc_type
    if verification_status:
        clauses.append("verification_status = :vs")
        params["vs"] = verification_status

    rows = tenant_db.fetch_all(
        f"SELECT * FROM document_attachments WHERE {' AND '.join(clauses)} ORDER BY created_at DESC, version DESC",
        params,
    )

    visible: list[dict[str, Any]] = []
    for r in rows:
        if str(r["entity_type"]) not in allowed_entities or str(r["doc_type"]) not in allowed_docs:
            continue
        if role == "client_portal":
            bc = str(actor.get("client_id") or "").strip()
            if not bc or not r.get("owner_client_id") or str(r["owner_client_id"]) != bc:
                continue
        elif role == "subcontractor_portal":
            bs = str(actor.get("subcontractor_id") or "").strip()
            if not bs or not r.get("owner_subcontractor_id") or str(r["owner_subcontractor_id"]) != bs:
                continue
        elif role == "water_source_portal":
            bsrc = str(actor.get("source_id") or "").strip()
            if not bsrc or not r.get("owner_source_id") or str(r["owner_source_id"]) != bsrc:
                continue
        elif role == "beneficiary_portal":
            bben = str(actor.get("beneficiary_id") or actor.get("facility_id") or "").strip()
            if not bben or not r.get("owner_beneficiary_id") or str(r["owner_beneficiary_id"]) != bben:
                continue
        visible.append(_project_doc_for_role(r, role))

    active_docs = [d for d in visible if not d["deleted_at"]]
    active_doc_types = {d["doc_type"] for d in active_docs}
    verified_doc_types = {d["doc_type"] for d in active_docs if d["verification_status"] == "verified"}
    warnings: list[str] = []
    if entity_type in ("client_invoice", "subcontractor_invoice", "waybill", "daily_delivery"):
        if "pod" not in active_doc_types:
            warnings.append("Missing required Proof of Delivery (POD) attachment")
        elif "pod" not in verified_doc_types:
            warnings.append("POD attachment is still pending verification")
        if "frc_slip" not in active_doc_types:
            warnings.append("Missing required FRC chlorine slip attachment")

    return {
        "documents": visible,
        "count": len(visible),
        "completeness": {
            "has_pod": "pod" in active_doc_types,
            "has_verified_pod": "pod" in verified_doc_types,
            "has_frc_slip": "frc_slip" in active_doc_types,
            "warnings": warnings,
        },
    }


def _fetch_and_authorize_doc(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    doc_id: str,
) -> tuple[dict[str, Any], str]:
    ensure_document_vault_schema(tenant_db)
    row = tenant_db.fetch_one("SELECT * FROM document_attachments WHERE id = :id", {"id": str(doc_id)})
    if not row:
        raise ServiceError(404, f"Document '{doc_id}' not found.")
    try:
        role = _assert_party_can_access_doc(
            actor,
            entity_type=str(row["entity_type"]),
            doc_type=str(row["doc_type"]),
            owner_client_id=row.get("owner_client_id"),
            owner_subcontractor_id=row.get("owner_subcontractor_id"),
            owner_source_id=row.get("owner_source_id"),
            owner_beneficiary_id=row.get("owner_beneficiary_id"),
        )
    except ServiceError:
        _audit(
            tenant_db,
            document_id=str(doc_id),
            action="denied",
            actor=actor,
            outcome="denied",
            detail=f"Firewall blocked access to {row['entity_type']}/{row['doc_type']}",
        )
        tenant_db.commit()
        raise
    return dict(row), role


def download_document(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    tenant_slug: str,
    doc_id: str,
    base_dir: Optional[Path] = None,
) -> tuple[bytes, dict[str, Any]]:
    row, role = _fetch_and_authorize_doc(tenant_db, actor, doc_id)
    if row.get("deleted_at") and role != "vendor_admin":
        raise ServiceError(404, f"Document '{doc_id}' is archived.")
    file_path = resolve_safe_storage_path(
        str(row["storage_key"]), expected_tenant_slug=tenant_slug, base_dir=base_dir
    )
    if not file_path.exists():
        raise ServiceError(404, "Stored document binary is missing on disk.")
    data = file_path.read_bytes()
    _audit(
        tenant_db,
        document_id=str(row["id"]),
        action="download",
        actor=actor,
        detail=f"Downloaded v{row['version']} '{row['file_name']}'",
    )
    tenant_db.commit()
    return data, _project_doc_for_role(row, role)


def verify_document(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    doc_id: str,
    status: str,
    rejection_reason: Optional[str] = None,
) -> dict[str, Any]:
    row, role = _fetch_and_authorize_doc(tenant_db, actor, doc_id)
    if role not in ("vendor_admin", "client_portal", "beneficiary_portal"):
        raise ServiceError(403, f"Role '{role}' cannot verify or reject documents.")
    if role == "beneficiary_portal" and str(row["doc_type"]) not in ("pod", "receipt"):
        raise ServiceError(403, "Beneficiary role may only verify POD or delivery receipt documents.")
    if row.get("deleted_at"):
        raise ServiceError(409, "Cannot verify a soft-deleted document. Restore it first.")

    clean_status = str(status or "").strip().lower()
    if clean_status not in ("verified", "rejected"):
        raise ServiceError(400, "status must be 'verified' or 'rejected'.")
    clean_reason = str(rejection_reason or "").strip()
    if clean_status == "rejected" and len(clean_reason) < 3:
        raise ServiceError(400, "A rejection reason (at least 3 characters) is required when rejecting a document.")

    _, email = _actor_meta(actor)
    now_ts = _now_iso()
    tenant_db.execute(
        """
        UPDATE document_attachments
        SET verification_status = :st,
            verified_by = :by,
            verified_at = :ts,
            rejection_reason = :reason
        WHERE id = :id
        """,
        {
            "id": str(doc_id),
            "st": clean_status,
            "by": email,
            "ts": now_ts,
            "reason": clean_reason if clean_status == "rejected" else None,
        },
    )
    _audit(
        tenant_db,
        document_id=str(doc_id),
        action="verify" if clean_status == "verified" else "reject",
        actor=actor,
        detail=clean_reason if clean_status == "rejected" else f"Verified {row['doc_type']}",
    )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM document_attachments WHERE id = :id", {"id": str(doc_id)})
    return {"document": _project_doc_for_role(updated or row, role)}


def replace_document(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    tenant_slug: str,
    doc_id: str,
    reason: str,
    title: Optional[str],
    file_name: str,
    mime_type: str,
    content: bytes,
    base_dir: Optional[Path] = None,
) -> dict[str, Any]:
    prev, role = _fetch_and_authorize_doc(tenant_db, actor, doc_id)
    if prev.get("deleted_at"):
        raise ServiceError(409, "Cannot replace a soft-deleted document.")
    clean_reason = str(reason or "").strip()
    if len(clean_reason) < 3:
        raise ServiceError(400, "An amendment/replacement reason (at least 3 characters) is required.")

    locked, lock_msg = _is_doc_locked_by_settled_record(tenant_db, prev)
    if locked and role != "vendor_admin":
        raise ServiceError(
            409,
            f"{lock_msg}. Only Vendor Admin can issue a versioned replacement on locked records.",
        )

    clean_mime, ext, safe_name = _validate_upload_payload(
        file_name=file_name, mime_type=mime_type, content=content
    )
    new_doc_id = str(uuid.uuid4())
    next_version = int(prev.get("version") or 1) + 1
    sha256_hex = hashlib.sha256(content).hexdigest()
    storage_key = build_safe_storage_key(
        tenant_slug=tenant_slug,
        entity_type=str(prev["entity_type"]),
        doc_id=new_doc_id,
        version=next_version,
        ext=ext,
    )
    dest_path = resolve_safe_storage_path(
        storage_key, expected_tenant_slug=tenant_slug, base_dir=base_dir
    )
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    dest_path.write_bytes(content)

    _, email = _actor_meta(actor)
    now_ts = _now_iso()
    new_title = str(title or "").strip() or str(prev["title"])
    tenant_db.execute(
        """
        INSERT INTO document_attachments (
            id, entity_type, entity_id, doc_type, title, file_name, mime_type,
            file_size_bytes, sha256_hash, storage_key, version, supersedes_doc_id,
            verification_status, uploaded_by_role, uploaded_by,
            owner_client_id, owner_subcontractor_id, owner_source_id, owner_beneficiary_id,
            created_at
        ) VALUES (
            :id, :et, :eid, :dt, :title, :fname, :mime,
            :size, :sha, :skey, :ver, :sup,
            'pending', :u_role, :u_by,
            :oc, :osub, :osrc, :oben,
            :ts
        )
        """,
        {
            "id": new_doc_id,
            "et": prev["entity_type"],
            "eid": prev["entity_id"],
            "dt": prev["doc_type"],
            "title": new_title,
            "fname": safe_name,
            "mime": clean_mime,
            "size": len(content),
            "sha": sha256_hex,
            "skey": storage_key,
            "ver": next_version,
            "sup": str(prev["id"]),
            "u_role": role,
            "u_by": email,
            "oc": prev.get("owner_client_id"),
            "osub": prev.get("owner_subcontractor_id"),
            "osrc": prev.get("owner_source_id"),
            "oben": prev.get("owner_beneficiary_id"),
            "ts": now_ts,
        },
    )
    _audit(
        tenant_db,
        document_id=new_doc_id,
        action="replace",
        actor=actor,
        detail=f"Replaced v{prev['version']} ({prev['id']}) -> v{next_version}: {clean_reason}",
    )
    tenant_db.commit()
    created = tenant_db.fetch_one("SELECT * FROM document_attachments WHERE id = :id", {"id": new_doc_id})
    return {
        "document": _project_doc_for_role(created or {}, role),
        "supersedes_doc_id": str(prev["id"]),
        "reason": clean_reason,
    }


def soft_delete_document(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    doc_id: str,
    reason: str = "",
    admin_override: bool = False,
) -> dict[str, Any]:
    row, role = _fetch_and_authorize_doc(tenant_db, actor, doc_id)
    _, email = _actor_meta(actor)
    if role != "vendor_admin" and str(row.get("uploaded_by") or "") != email:
        raise ServiceError(403, "Only Vendor Admin or the original uploader can soft-delete this document.")

    locked, lock_msg = _is_doc_locked_by_settled_record(tenant_db, row)
    clean_reason = str(reason or "").strip()
    if locked:
        if not (role == "vendor_admin" and admin_override and len(clean_reason) >= 5):
            raise ServiceError(
                409,
                f"{lock_msg}. Deletion is blocked unless an authorized Vendor Admin provides admin_override with an audit reason (min 5 characters).",
            )
        clean_reason = f"[ADMIN-OVERRIDE] {clean_reason}"

    if not clean_reason:
        clean_reason = "Soft-deleted by operator"

    now_ts = _now_iso()
    tenant_db.execute(
        """
        UPDATE document_attachments
        SET deleted_at = :ts, deleted_by = :by, delete_reason = :reason
        WHERE id = :id
        """,
        {"id": str(doc_id), "ts": now_ts, "by": email, "reason": clean_reason},
    )
    _audit(
        tenant_db,
        document_id=str(doc_id),
        action="soft_delete",
        actor=actor,
        detail=clean_reason,
    )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM document_attachments WHERE id = :id", {"id": str(doc_id)})
    return {"document": _project_doc_for_role(updated or row, role)}


def restore_document(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    doc_id: str,
) -> dict[str, Any]:
    row, role = _fetch_and_authorize_doc(tenant_db, actor, doc_id)
    if role != "vendor_admin":
        raise ServiceError(403, "Only Vendor Admin can restore soft-deleted documents.")
    tenant_db.execute(
        """
        UPDATE document_attachments
        SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
        WHERE id = :id
        """,
        {"id": str(doc_id)},
    )
    _audit(
        tenant_db,
        document_id=str(doc_id),
        action="restore",
        actor=actor,
        detail=f"Restored v{row['version']} '{row['file_name']}'",
    )
    tenant_db.commit()
    updated = tenant_db.fetch_one("SELECT * FROM document_attachments WHERE id = :id", {"id": str(doc_id)})
    return {"document": _project_doc_for_role(updated or row, role)}


def build_documents_bundle_zip(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    tenant_slug: str,
    entity_type: Optional[str] = None,
    entity_id: Optional[str] = None,
    doc_type: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> tuple[bytes, dict[str, Any]]:
    listing = list_documents(
        tenant_db,
        actor,
        entity_type=entity_type,
        entity_id=entity_id,
        doc_type=doc_type,
        include_deleted=False,
    )
    role, email = _actor_meta(actor)
    docs = listing["documents"]

    buf = io.BytesIO()
    manifest_entries: list[dict[str, Any]] = []
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for d in docs:
            row = tenant_db.fetch_one("SELECT storage_key FROM document_attachments WHERE id = :id", {"id": d["id"]})
            if not row:
                continue
            path = resolve_safe_storage_path(
                str(row["storage_key"]), expected_tenant_slug=tenant_slug, base_dir=base_dir
            )
            arc_name = f"files/{d['entity_type']}/{d['entity_id']}/v{d['version']}_{d['file_name']}"
            included = False
            if path.exists():
                zf.writestr(arc_name, path.read_bytes())
                included = True
            manifest_entries.append(
                {
                    "id": d["id"],
                    "entity_type": d["entity_type"],
                    "entity_id": d["entity_id"],
                    "doc_type": d["doc_type"],
                    "title": d["title"],
                    "file_name": d["file_name"],
                    "archive_path": arc_name if included else None,
                    "version": d["version"],
                    "supersedes_doc_id": d["supersedes_doc_id"],
                    "sha256_hash": d["sha256_hash"],
                    "verification_status": d["verification_status"],
                    "created_at": d["created_at"],
                }
            )

        manifest = {
            "tenant_slug": tenant_slug,
            "exported_at": _now_iso(),
            "exported_by_role": role,
            "exported_by": email if role == "vendor_admin" else role,
            "filters": {
                "entity_type": entity_type,
                "entity_id": entity_id,
                "doc_type": doc_type,
            },
            "document_count": len(manifest_entries),
            "completeness": listing["completeness"],
            "documents": manifest_entries,
        }
        zf.writestr("manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False))

    _audit(
        tenant_db,
        document_id=None,
        action="bundle_export",
        actor=actor,
        detail=f"Exported audit ZIP bundle ({len(manifest_entries)} docs, filter={entity_type or 'all'}:{entity_id or 'all'})",
    )
    tenant_db.commit()
    return buf.getvalue(), manifest


def get_document_audit_history(
    tenant_db: DBAdapter,
    actor: Mapping[str, Any],
    *,
    doc_id: str,
) -> dict[str, Any]:
    """
    Returns an immutable before/after audit diff timeline for a vault document,
    walking its full version replacement chain (`v1 -> v2 -> ...`) and access/verification audit trail.
    """
    ensure_document_vault_schema(tenant_db)
    role, _ = _actor_meta(actor)
    current = tenant_db.fetch_one(
        "SELECT * FROM document_attachments WHERE id = :id",
        {"id": str(doc_id)},
    )
    if not current:
        raise ServiceError(404, f"Document '{doc_id}' not found.")
    try:
        _assert_party_can_access_doc(
            actor,
            entity_type=str(current.get("entity_type") or ""),
            doc_type=str(current.get("doc_type") or ""),
            owner_client_id=current.get("owner_client_id"),
            owner_subcontractor_id=current.get("owner_subcontractor_id"),
            owner_source_id=current.get("owner_source_id"),
            owner_beneficiary_id=current.get("owner_beneficiary_id"),
        )
    except ServiceError:
        _audit(
            tenant_db,
            document_id=str(doc_id),
            action="history",
            actor=actor,
            outcome="denied",
            detail=f"Cross-party audit history access denied for {role}",
        )
        tenant_db.commit()
        raise

    # Walk backward along supersedes_doc_id to assemble the version chain oldest -> newest
    chain: list[dict[str, Any]] = [dict(current)]
    seen = {str(current["id"])}
    cursor = current
    while cursor.get("supersedes_doc_id"):
        prev_id = str(cursor["supersedes_doc_id"])
        if prev_id in seen:
            break
        prev_row = tenant_db.fetch_one(
            "SELECT * FROM document_attachments WHERE id = :id",
            {"id": prev_id},
        )
        if not prev_row:
            break
        chain.append(dict(prev_row))
        seen.add(prev_id)
        cursor = prev_row
    chain.reverse()

    history: list[dict[str, Any]] = []
    # Version replacement diffs
    for idx, ver_doc in enumerate(chain):
        prev_doc = chain[idx - 1] if idx > 0 else None
        diff: dict[str, dict[str, Any]] = {}
        if prev_doc:
            for field in ("file_name", "title", "sha256_hash", "file_size_bytes", "verification_status"):
                if prev_doc.get(field) != ver_doc.get(field):
                    diff[field] = {"before": prev_doc.get(field), "after": ver_doc.get(field)}
        else:
            diff["file_name"] = {"before": None, "after": ver_doc.get("file_name")}
            diff["sha256_hash"] = {"before": None, "after": str(ver_doc.get("sha256_hash") or "")[:16]}
            diff["verification_status"] = {"before": None, "after": ver_doc.get("verification_status")}
        history.append({
            "id": f"ver-{ver_doc['id']}",
            "version_before": int(prev_doc["version"]) if prev_doc else 0,
            "version_after": int(ver_doc["version"]),
            "reason": f"Uploaded version v{ver_doc['version']} ({ver_doc['file_name']})"
            if not prev_doc
            else f"Replaced v{prev_doc['version']} with v{ver_doc['version']} ({ver_doc['file_name']})",
            "diff": diff,
            "actor_email": str(ver_doc.get("uploaded_by") or "system"),
            "actor_role": str(ver_doc.get("uploaded_by_role") or "unknown"),
            "created_at": str(ver_doc.get("created_at") or ""),
        })

    # Audit log events across all versions in chain
    for ver_doc in chain:
        audits = tenant_db.fetch_all(
            """
            SELECT id, action, actor_role, actor_email, outcome, detail, created_at
            FROM document_access_audit
            WHERE document_id = :did
            ORDER BY created_at DESC
            """,
            {"did": str(ver_doc["id"])},
        )
        for a in audits:
            act = str(a.get("action") or "")
            if act in ("upload", "replace", "download", "history"):
                continue
            ev_diff: dict[str, dict[str, Any]] = {}
            if act == "verify":
                ev_diff["verification_status"] = {"before": "pending", "after": "verified"}
            elif act == "reject":
                ev_diff["verification_status"] = {"before": "pending", "after": "rejected"}
                if a.get("detail"):
                    ev_diff["rejection_reason"] = {"before": None, "after": a["detail"]}
            elif act == "delete":
                ev_diff["deleted_at"] = {"before": None, "after": str(a.get("created_at") or "")}
            elif act == "restore":
                ev_diff["deleted_at"] = {"before": "deleted", "after": None}
            history.append({
                "id": str(a["id"]),
                "version_before": int(ver_doc["version"]),
                "version_after": int(ver_doc["version"]),
                "reason": str(a.get("detail") or act.upper()),
                "diff": ev_diff,
                "actor_email": str(a.get("actor_email") or ""),
                "actor_role": str(a.get("actor_role") or ""),
                "created_at": str(a.get("created_at") or ""),
            })

    history.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {
        "entity_type": "document",
        "entity_id": str(doc_id),
        "locked": False,
        "contract_ref": None,
        "history": history,
    }
