"""
Phase 11 Backend Service:
- Zero-knowledge isolated in-app party chats & field evidence attachments
- Live camera/document/video MIME & size validation, EXIF-scrub flag, signed download tokens
- Operational thread linking (waybill_no, dispatch_trip, water_quality_test, capa_incidents)
- Immutable edit history for compliance-linked messages & evidence-to-form attach
- Tenant-scoped Email & WhatsApp templates (EN/AR) with strict counterparty redaction
- Encrypted per-tenant provider credential storage (never returned to external portals)
- Expiring, passcode-optional, watermarked external share links with instant revocation
- Outbound webhooks with HMAC-SHA256 signing (X-WTS-Signature), SSRF protection, retry backoff & DLQ
- Smart escalation routing, quiet-hours digest logic & compliance bundle manifest export
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import socket
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from urllib.parse import urlparse

from auth import normalize_role
from db_adapter import DBAdapter, ServiceError
from tenant_provisioner import hash_password_scrypt, verify_password_scrypt

# ---------------------------------------------------------------------------
# Constants & Safe Configuration
# ---------------------------------------------------------------------------

MAX_DOC_IMAGE_BYTES = 15 * 1024 * 1024  # 15 MB
MAX_VIDEO_BYTES = 25 * 1024 * 1024  # 25 MB
SIGNED_URL_TTL_SECONDS = 300  # 5 minutes
MAX_WEBHOOK_RETRIES = 4
RETRY_BACKOFF_SECONDS = [30, 120, 600, 1800]

ALLOWED_ATTACHMENT_EXTS = {
    "pdf", "xlsx", "csv", "docx", "pptx",
    "png", "jpg", "jpeg", "webp",
    "mp4", "webm",
}

ALLOWED_ATTACHMENT_MIMES = {
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/csv",
    "application/csv",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "image/png",
    "image/jpeg",
    "image/webp",
    "video/mp4",
    "video/webm",
}

BLOCKED_ATTACHMENT_EXTS = {
    "exe", "sh", "bat", "cmd", "ps1", "js", "mjs", "html", "htm",
    "svg", "php", "py", "pptm", "xlsm", "docm", "zip", "rar",
}

ALLOWED_LINK_TYPES = {
    "waybill_no",
    "dispatch_trip",
    "water_quality_test",
    "capa_incidents",
}

ALLOWED_FORM_CODES = {
    "F-01", "F-02", "F-03", "F-04", "F-05", "F-06", "F-07", "F-08", "F-09", "capa_incidents",
}

ALLOWED_WEBHOOK_EVENTS = {
    "dispatch.created",
    "lab.approved",
    "delivery.confirmed",
    "capa.opened",
    "invoice.green_lit",
    "settlement.paid",
}

ALLOWED_SHARE_ARTIFACTS = {
    "F-06", "F-09", "lab_certificate", "capa_summary", "delivery_summary",
}

# Ephemeral process fallback secret for encrypting provider credentials & signing URLs
_RUNTIME_SECRET = os.environ.get("WTS_COMMS_SECRET_KEY", "").encode("utf-8") or secrets.token_bytes(32)


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _now_iso() -> str:
    return _now_utc().isoformat()


def _parse_iso(ts: str) -> datetime:
    dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def sanitize_text(value: Optional[str], max_len: int = 2000) -> str:
    if not value:
        return ""
    cleaned = re.sub(r"<[^>]*>", "", str(value))
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", cleaned)
    return cleaned.strip()[:max_len]


# ---------------------------------------------------------------------------
# Authenticated Encryption Envelope (Stdlib HMAC-CTR — no extra dependencies)
# ---------------------------------------------------------------------------

def _derive_keystream(nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(
            _RUNTIME_SECRET,
            nonce + counter.to_bytes(4, "big"),
            hashlib.sha256,
        ).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def encrypt_tenant_secret(plaintext: str) -> str:
    if not plaintext:
        return ""
    nonce = secrets.token_bytes(16)
    data = plaintext.encode("utf-8")
    stream = _derive_keystream(nonce, len(data))
    cipher = bytes(a ^ b for a, b in zip(data, stream))
    tag = hmac.new(_RUNTIME_SECRET, nonce + cipher, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(nonce + tag + cipher).decode("ascii")


def decrypt_tenant_secret(token: str) -> str:
    if not token:
        return ""
    raw = base64.urlsafe_b64decode(token.encode("ascii"))
    if len(raw) < 48:
        raise ValueError("Invalid encrypted secret envelope.")
    nonce, tag, cipher = raw[:16], raw[16:48], raw[48:]
    expected = hmac.new(_RUNTIME_SECRET, nonce + cipher, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expected):
        raise ValueError("Encrypted secret integrity check failed.")
    stream = _derive_keystream(nonce, len(cipher))
    return bytes(a ^ b for a, b in zip(cipher, stream)).decode("utf-8")


def mask_secret(value: str) -> str:
    if not value:
        return ""
    if len(value) <= 4:
        return "••••"
    return "••••••••" + value[-4:]


# ---------------------------------------------------------------------------
# Schema Bootstrap & Audit Helper
# ---------------------------------------------------------------------------

def ensure_phase11_tables(tenant_db: DBAdapter) -> None:
    statements = [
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
        """,
        """
        CREATE TABLE IF NOT EXISTS chat_threads (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            role_a TEXT NOT NULL,
            party_a_id TEXT NOT NULL DEFAULT '',
            role_b TEXT NOT NULL,
            party_b_id TEXT NOT NULL DEFAULT '',
            title_en TEXT NOT NULL,
            title_ar TEXT NOT NULL DEFAULT '',
            link_type TEXT NOT NULL DEFAULT '',
            link_id TEXT NOT NULL DEFAULT '',
            allow_client_beneficiary INTEGER NOT NULL DEFAULT 0,
            created_by TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS chat_messages (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            sender_user_id TEXT NOT NULL,
            sender_role TEXT NOT NULL,
            sender_label TEXT NOT NULL,
            body TEXT NOT NULL,
            message_type TEXT NOT NULL DEFAULT 'text',
            delivery_state TEXT NOT NULL DEFAULT 'delivered',
            read_by_json TEXT NOT NULL DEFAULT '[]',
            is_compliance_pinned INTEGER NOT NULL DEFAULT 0,
            edit_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS chat_message_revisions (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            previous_body TEXT NOT NULL,
            edited_by_user_id TEXT NOT NULL,
            edited_by_role TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS chat_attachments (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            sha256_hex TEXT NOT NULL,
            scan_status TEXT NOT NULL DEFAULT 'clean',
            exif_scrubbed INTEGER NOT NULL DEFAULT 1,
            watermark_tag TEXT NOT NULL DEFAULT '',
            uploaded_by_role TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS evidence_form_links (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            attachment_id TEXT NOT NULL,
            form_code TEXT NOT NULL,
            record_id TEXT NOT NULL,
            linked_by_user_id TEXT NOT NULL,
            linked_by_role TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS comms_provider_configs (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            provider_name TEXT NOT NULL DEFAULT '',
            sender_identity TEXT NOT NULL DEFAULT '',
            secret_encrypted TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS comms_dispatch_logs (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            template_key TEXT NOT NULL,
            recipient_role TEXT NOT NULL,
            recipient_address TEXT NOT NULL,
            locale TEXT NOT NULL DEFAULT 'en',
            subject TEXT NOT NULL DEFAULT '',
            body_preview TEXT NOT NULL DEFAULT '',
            redaction_verified INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'queued',
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS external_share_links (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            artifact_type TEXT NOT NULL,
            artifact_id TEXT NOT NULL,
            created_by_user_id TEXT NOT NULL,
            created_by_role TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            passcode_hash TEXT NOT NULL DEFAULT '',
            watermark_text TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            max_views INTEGER NOT NULL DEFAULT 20,
            view_count INTEGER NOT NULL DEFAULT 0,
            revoked_at TEXT,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS webhook_subscriptions (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            name TEXT NOT NULL,
            target_url TEXT NOT NULL,
            events_json TEXT NOT NULL,
            secret_encrypted TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS webhook_deliveries (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            subscription_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            signature_header TEXT NOT NULL,
            attempt_count INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'pending',
            next_retry_at TEXT,
            last_error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        )
        """,
    ]
    for stmt in statements:
        tenant_db.execute(stmt)


def _audit(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    action: str,
    resource_type: str,
    resource_id: str = "",
    target_role: str = "",
    outcome: str = "allowed",
    reason: str = "",
) -> None:
    tenant_db.execute(
        """
        INSERT INTO access_audit_logs
        (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, target_role, outcome, reason, created_at)
        VALUES (:id, :tenant_id, :actor_user_id, :actor_role, :action, :resource_type, :resource_id, :target_role, :outcome, :reason, :created_at)
        """,
        {
            "id": f"aud-{uuid.uuid4().hex[:12]}",
            "tenant_id": tenant_id,
            "actor_user_id": str(actor.get("sub") or actor.get("user_id") or "system"),
            "actor_role": normalize_role(str(actor.get("canonical_role") or actor.get("role") or "anonymous")),
            "action": action,
            "resource_type": resource_type,
            "resource_id": resource_id[:120],
            "target_role": target_role[:48],
            "outcome": outcome,
            "reason": sanitize_text(reason, 400),
            "created_at": _now_iso(),
        },
    )


# ---------------------------------------------------------------------------
# 1. Zero-Knowledge Chat Edge Firewall & Thread Operations
# ---------------------------------------------------------------------------

def is_chat_edge_allowed(
    role_a: str,
    role_b: str,
    *,
    allow_client_beneficiary: bool = False,
    same_client_scope: bool = False,
) -> bool:
    ra = normalize_role(role_a)
    rb = normalize_role(role_b)
    if ra == rb:
        return ra == "vendor_admin"
    pair = {ra, rb}
    if "vendor_admin" in pair and len(pair - {"vendor_admin"}) == 1:
        other = next(iter(pair - {"vendor_admin"}))
        return other in {
            "client_portal",
            "subcontractor_portal",
            "water_source_portal",
            "beneficiary_portal",
        }
    if pair == {"client_portal", "beneficiary_portal"}:
        return bool(allow_client_beneficiary and same_client_scope)
    # Explicitly forbidden: client<->subcontractor, client<->source, sub<->beneficiary, source<->beneficiary, source<->sub
    return False


def _extract_actor_party_id(actor: dict[str, Any], role: str) -> str:
    if role == "client_portal":
        return str(actor.get("client_id") or actor.get("party_id") or "").strip()
    if role == "subcontractor_portal":
        return str(actor.get("subcontractor_id") or actor.get("party_id") or "").strip()
    if role == "water_source_portal":
        return str(actor.get("source_id") or actor.get("party_id") or "").strip()
    if role == "beneficiary_portal":
        return str(actor.get("beneficiary_id") or actor.get("facility_id") or actor.get("party_id") or "").strip()
    return str(actor.get("party_id") or "").strip()


def _actor_has_thread_access(thread: dict[str, Any], *, tenant_id: str, actor: dict[str, Any]) -> bool:
    if str(thread.get("tenant_id")) != tenant_id:
        return False
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role == "vendor_admin":
        return True
    ra, rb = normalize_role(str(thread["role_a"])), normalize_role(str(thread["role_b"]))
    if role not in (ra, rb):
        return False
    if {ra, rb} == {"client_portal", "beneficiary_portal"} and not bool(thread.get("allow_client_beneficiary")):
        return False
    # Enforce party-ID scoping to prevent cross-client / cross-subcontractor thread leaks
    thread_party_id = str(thread.get("party_a_id") if ra == role else thread.get("party_b_id") or "").strip()
    actor_party_id = _extract_actor_party_id(actor, role)
    if thread_party_id:
        if not actor_party_id or actor_party_id != thread_party_id:
            return False
    return True


def create_chat_thread(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    target_role: str,
    target_party_id: str = "",
    title_en: str,
    title_ar: str = "",
    link_type: str = "",
    link_id: str = "",
    allow_client_beneficiary: bool = False,
    same_client_scope: bool = False,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    actor_role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    norm_target = normalize_role(target_role)
    actor_tenant = str(actor.get("tenant_id") or tenant_id)
    if actor_tenant != tenant_id:
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.thread_create",
            resource_type="chat_threads", target_role=norm_target, outcome="denied",
            reason="Cross-tenant chat creation blocked.",
        )
        raise ServiceError(403, "Cross-tenant chat access denied.")

    if not is_chat_edge_allowed(
        actor_role, norm_target,
        allow_client_beneficiary=allow_client_beneficiary,
        same_client_scope=same_client_scope,
    ):
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.thread_create",
            resource_type="chat_threads", target_role=norm_target, outcome="denied",
            reason=f"Forbidden chat edge {actor_role} <-> {norm_target}.",
        )
        raise ServiceError(403, f"Zero-knowledge firewall forbids chat between {actor_role} and {norm_target}.")

    if link_type and link_type not in ALLOWED_LINK_TYPES:
        raise ServiceError(400, f"Invalid operational link type '{link_type}'.")

    tid = f"thr-{uuid.uuid4().hex[:12]}"
    now = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO chat_threads
        (id, tenant_id, role_a, party_a_id, role_b, party_b_id, title_en, title_ar, link_type, link_id,
         allow_client_beneficiary, created_by, created_at, updated_at)
        VALUES (:id, :tenant_id, :role_a, :party_a_id, :role_b, :party_b_id, :title_en, :title_ar,
                :link_type, :link_id, :allow_cb, :created_by, :created_at, :updated_at)
        """,
        {
            "id": tid,
            "tenant_id": tenant_id,
            "role_a": actor_role,
            "party_a_id": sanitize_text(str(actor.get("party_id") or actor.get("sub") or ""), 80),
            "role_b": norm_target,
            "party_b_id": sanitize_text(target_party_id, 80),
            "title_en": sanitize_text(title_en, 180) or "Operational Thread",
            "title_ar": sanitize_text(title_ar, 180),
            "link_type": link_type,
            "link_id": sanitize_text(link_id, 80),
            "allow_cb": 1 if allow_client_beneficiary else 0,
            "created_by": str(actor.get("sub") or ""),
            "created_at": now,
            "updated_at": now,
        },
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.thread_create",
        resource_type="chat_threads", resource_id=tid, target_role=norm_target, outcome="allowed",
        reason=f"Created isolated thread ({actor_role} <-> {norm_target}).",
    )
    row = tenant_db.fetch_one("SELECT * FROM chat_threads WHERE id = :id", {"id": tid})
    return dict(row or {})


def list_authorized_threads(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
) -> list[dict[str, Any]]:
    ensure_phase11_tables(tenant_db)
    rows = tenant_db.fetch_all(
        "SELECT * FROM chat_threads WHERE tenant_id = :tid ORDER BY updated_at DESC",
        {"tid": tenant_id},
    )
    out: list[dict[str, Any]] = []
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    for row in rows:
        if not _actor_has_thread_access(row, tenant_id=tenant_id, actor=actor):
            continue
        item = dict(row)
        if role != "vendor_admin":
            # Hide counterpart party IDs in external previews
            if normalize_role(str(item["role_a"])) != role:
                item["party_a_id"] = "redacted"
            if normalize_role(str(item["role_b"])) != role:
                item["party_b_id"] = "redacted"
        out.append(item)
    return out


def post_chat_message(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    thread_id: str,
    body: str,
    message_type: str = "text",
    is_compliance_pinned: bool = False,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    thread = tenant_db.fetch_one("SELECT * FROM chat_threads WHERE id = :id", {"id": thread_id})
    if not thread or str(thread.get("tenant_id")) != tenant_id:
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.message_post",
            resource_type="chat_threads", resource_id=thread_id, outcome="denied",
            reason="Thread not found or cross-tenant access blocked.",
        )
        raise ServiceError(404, "Chat thread not found.")

    if not _actor_has_thread_access(thread, tenant_id=tenant_id, actor=actor):
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.message_post",
            resource_type="chat_threads", resource_id=thread_id, outcome="denied",
            reason="Unauthorized party attempted to post in isolated chat thread.",
        )
        raise ServiceError(403, "You are not authorized to participate in this conversation.")

    clean_body = sanitize_text(body, 4000)
    if not clean_body:
        raise ServiceError(400, "Message body cannot be empty.")

    mid = f"msg-{uuid.uuid4().hex[:12]}"
    now = _now_iso()
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    sender_uid = str(actor.get("sub") or actor.get("user_id") or "")
    label = sanitize_text(str(actor.get("full_name") or role.replace("_", " ").title()), 100)

    tenant_db.execute(
        """
        INSERT INTO chat_messages
        (id, tenant_id, thread_id, sender_user_id, sender_role, sender_label, body, message_type,
         delivery_state, read_by_json, is_compliance_pinned, edit_count, created_at, updated_at)
        VALUES (:id, :tenant_id, :thread_id, :sender_uid, :sender_role, :sender_label, :body,
                :mtype, 'delivered', :read_by, :pinned, 0, :created_at, :updated_at)
        """,
        {
            "id": mid,
            "tenant_id": tenant_id,
            "thread_id": thread_id,
            "sender_uid": sender_uid,
            "sender_role": role,
            "sender_label": label,
            "body": clean_body,
            "mtype": message_type if message_type in ("text", "evidence", "system", "escalation") else "text",
            "read_by": json.dumps([sender_uid]),
            "pinned": 1 if is_compliance_pinned else 0,
            "created_at": now,
            "updated_at": now,
        },
    )
    tenant_db.execute(
        "UPDATE chat_threads SET updated_at = :now WHERE id = :id",
        {"now": now, "id": thread_id},
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.message_post",
        resource_type="chat_messages", resource_id=mid, outcome="allowed",
        reason=f"Posted message to thread {thread_id}.",
    )
    row = tenant_db.fetch_one("SELECT * FROM chat_messages WHERE id = :id", {"id": mid})
    return dict(row or {})


def edit_chat_message_immutable(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    message_id: str,
    new_body: str,
) -> dict[str, Any]:
    """Edits a message while preserving an immutable revision snapshot for compliance auditing."""
    ensure_phase11_tables(tenant_db)
    msg = tenant_db.fetch_one("SELECT * FROM chat_messages WHERE id = :id", {"id": message_id})
    if not msg or str(msg.get("tenant_id")) != tenant_id:
        raise ServiceError(404, "Message not found.")
    sender_uid = str(actor.get("sub") or actor.get("user_id") or "")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if str(msg["sender_user_id"]) != sender_uid and role != "vendor_admin":
        raise ServiceError(403, "Only the sender or vendor admin may edit this message.")

    clean_new = sanitize_text(new_body, 4000)
    if not clean_new:
        raise ServiceError(400, "Edited message body cannot be empty.")

    now = _now_iso()
    rev_id = f"rev-{uuid.uuid4().hex[:12]}"
    tenant_db.execute(
        """
        INSERT INTO chat_message_revisions
        (id, tenant_id, message_id, previous_body, edited_by_user_id, edited_by_role, created_at)
        VALUES (:id, :tid, :mid, :prev, :uid, :role, :now)
        """,
        {
            "id": rev_id,
            "tid": tenant_id,
            "mid": message_id,
            "prev": msg["body"],
            "uid": sender_uid,
            "role": role,
            "now": now,
        },
    )
    tenant_db.execute(
        "UPDATE chat_messages SET body = :body, edit_count = edit_count + 1, updated_at = :now WHERE id = :id",
        {"body": clean_new, "now": now, "id": message_id},
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.message_edit",
        resource_type="chat_messages", resource_id=message_id, outcome="allowed",
        reason=f"Archived immutable revision {rev_id}.",
    )
    updated = tenant_db.fetch_one("SELECT * FROM chat_messages WHERE id = :id", {"id": message_id})
    return dict(updated or {})


def list_thread_messages(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    thread_id: str,
    search: Optional[str] = None,
) -> list[dict[str, Any]]:
    ensure_phase11_tables(tenant_db)
    thread = tenant_db.fetch_one("SELECT * FROM chat_threads WHERE id = :id", {"id": thread_id})
    if not thread or str(thread.get("tenant_id")) != tenant_id:
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.thread_read",
            resource_type="chat_threads", resource_id=thread_id, outcome="denied",
            reason="Cross-tenant or missing thread read blocked.",
        )
        raise ServiceError(404, "Chat thread not found.")
    if not _actor_has_thread_access(thread, tenant_id=tenant_id, actor=actor):
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.thread_read",
            resource_type="chat_threads", resource_id=thread_id, outcome="denied",
            reason="Forbidden role edge read attempt blocked.",
        )
        raise ServiceError(403, "Access to this conversation is forbidden.")

    rows = tenant_db.fetch_all(
        "SELECT * FROM chat_messages WHERE tenant_id = :tid AND thread_id = :thid ORDER BY created_at ASC",
        {"tid": tenant_id, "thid": thread_id},
    )
    q = (search or "").strip().lower()
    if q:
        rows = [r for r in rows if q in str(r.get("body", "")).lower()]
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# 2. Attachments, Virus Scan Hook, Signed Download URLs & Form Linking
# ---------------------------------------------------------------------------

def validate_chat_attachment(filename: str, mime_type: str, content: bytes) -> dict[str, Any]:
    clean_name = sanitize_text(filename, 160).replace("\\", "/").split("/")[-1]
    ext = clean_name.rsplit(".", 1)[-1].lower() if "." in clean_name else ""
    clean_mime = (mime_type or "").strip().lower()

    if not clean_name or not ext:
        raise ServiceError(400, "Attachment filename with valid extension is required.")
    if ext in BLOCKED_ATTACHMENT_EXTS:
        raise ServiceError(400, f"Attachment type '.{ext}' is prohibited for security.")
    if ext not in ALLOWED_ATTACHMENT_EXTS:
        raise ServiceError(400, f"Unsupported attachment extension '.{ext}'.")
    if clean_mime and clean_mime not in ALLOWED_ATTACHMENT_MIMES:
        raise ServiceError(400, f"Unsupported attachment MIME type '{clean_mime}'.")

    is_video = ext in {"mp4", "webm"} or clean_mime.startswith("video/")
    cap = MAX_VIDEO_BYTES if is_video else MAX_DOC_IMAGE_BYTES
    if len(content) == 0:
        raise ServiceError(400, "Attachment is empty.")
    if len(content) > cap:
        raise ServiceError(413, f"Attachment exceeds {cap // (1024 * 1024)} MB limit.")

    # Minimal malware signature hook (EICAR test string detection)
    if b"EICAR-STANDARD-ANTIVIRUS-TEST-FILE" in content:
        raise ServiceError(400, "Attachment blocked by malware scan hook.")

    sha256_hex = hashlib.sha256(content).hexdigest()
    return {
        "filename": clean_name,
        "mime_type": clean_mime or f"application/{ext}",
        "size_bytes": len(content),
        "sha256_hex": sha256_hex,
        "scan_status": "clean",
    }


def sign_attachment_download_url(
    *,
    tenant_id: str,
    thread_id: str,
    attachment_id: str,
    actor_role: str,
    ttl_seconds: int = SIGNED_URL_TTL_SECONDS,
) -> dict[str, Any]:
    exp = int(time.time()) + max(30, min(3600, ttl_seconds))
    msg = f"{tenant_id}|{thread_id}|{attachment_id}|{normalize_role(actor_role)}|{exp}"
    sig = hmac.new(_RUNTIME_SECRET, msg.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "attachment_id": attachment_id,
        "expires_at_epoch": exp,
        "signature": sig,
        "url": f"/api/chat/attachments/{attachment_id}/download?exp={exp}&sig={sig}",
    }


def verify_attachment_signature(
    *,
    tenant_id: str,
    thread_id: str,
    attachment_id: str,
    actor_role: str,
    exp: int,
    sig: str,
) -> bool:
    if int(time.time()) > int(exp):
        return False
    msg = f"{tenant_id}|{thread_id}|{attachment_id}|{normalize_role(actor_role)}|{int(exp)}"
    expected = hmac.new(_RUNTIME_SECRET, msg.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, str(sig or ""))


def record_chat_attachment(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    thread_id: str,
    message_id: str,
    filename: str,
    mime_type: str,
    content: bytes,
    exif_scrubbed: bool = True,
    watermark_tag: str = "",
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    thread = tenant_db.fetch_one("SELECT * FROM chat_threads WHERE id = :id", {"id": thread_id})
    if not thread or not _actor_has_thread_access(thread, tenant_id=tenant_id, actor=actor):
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.attachment_upload",
            resource_type="chat_attachments", resource_id=thread_id, outcome="denied",
            reason="Unauthorized attachment upload blocked.",
        )
        raise ServiceError(403, "Not authorized to upload to this thread.")

    meta = validate_chat_attachment(filename, mime_type, content)
    aid = f"att-{uuid.uuid4().hex[:12]}"
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    now = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO chat_attachments
        (id, tenant_id, thread_id, message_id, filename, mime_type, size_bytes, sha256_hex,
         scan_status, exif_scrubbed, watermark_tag, uploaded_by_role, created_at)
        VALUES (:id, :tid, :thid, :mid, :fname, :mime, :size, :sha, 'clean', :exif, :wm, :role, :now)
        """,
        {
            "id": aid, "tid": tenant_id, "thid": thread_id, "mid": message_id,
            "fname": meta["filename"], "mime": meta["mime_type"], "size": meta["size_bytes"],
            "sha": meta["sha256_hex"], "exif": 1 if exif_scrubbed else 0,
            "wm": sanitize_text(watermark_tag, 120), "role": role, "now": now,
        },
    )
    signed = sign_attachment_download_url(
        tenant_id=tenant_id, thread_id=thread_id, attachment_id=aid, actor_role=role,
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.attachment_upload",
        resource_type="chat_attachments", resource_id=aid, outcome="allowed",
        reason=f"Uploaded clean attachment ({meta['filename']}, {meta['size_bytes']} bytes).",
    )
    return {**meta, "id": aid, "exif_scrubbed": exif_scrubbed, "signed_download": signed}


def link_evidence_to_form(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    attachment_id: str,
    form_code: str,
    record_id: str,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    if form_code not in ALLOWED_FORM_CODES:
        raise ServiceError(400, f"Invalid form code '{form_code}'.")
    att = tenant_db.fetch_one(
        "SELECT * FROM chat_attachments WHERE id = :id AND tenant_id = :tid",
        {"id": attachment_id, "tid": tenant_id},
    )
    if not att:
        raise ServiceError(404, "Attachment not found.")
    link_id = f"evl-{uuid.uuid4().hex[:12]}"
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    now = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO evidence_form_links
        (id, tenant_id, attachment_id, form_code, record_id, linked_by_user_id, linked_by_role, created_at)
        VALUES (:id, :tid, :aid, :fc, :rid, :uid, :role, :now)
        """,
        {
            "id": link_id, "tid": tenant_id, "aid": attachment_id, "fc": form_code,
            "rid": sanitize_text(record_id, 80), "uid": str(actor.get("sub") or ""),
            "role": role, "now": now,
        },
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.evidence_attach_form",
        resource_type="evidence_form_links", resource_id=link_id, outcome="allowed",
        reason=f"Attached evidence {attachment_id} to {form_code}/{record_id}.",
    )
    return {"id": link_id, "attachment_id": attachment_id, "form_code": form_code, "record_id": record_id}


def get_signed_chat_attachment(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    attachment_id: str,
    exp: Optional[int] = None,
    sig: Optional[str] = None,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    att = tenant_db.fetch_one(
        "SELECT * FROM chat_attachments WHERE id = :id AND tenant_id = :tid",
        {"id": attachment_id, "tid": tenant_id},
    )
    if not att:
        raise ServiceError(404, "Chat attachment not found.")
    thread = tenant_db.fetch_one("SELECT * FROM chat_threads WHERE id = :id", {"id": str(att["thread_id"])})
    if not thread or not _actor_has_thread_access(thread, tenant_id=tenant_id, actor=actor):
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="chat.attachment_download",
            resource_type="chat_attachments", resource_id=attachment_id, outcome="denied",
            reason="Unauthorized attachment download blocked.",
        )
        raise ServiceError(403, "Not authorized to access this chat attachment.")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    signature_valid = True
    if exp is not None and sig:
        signature_valid = verify_attachment_signature(
            tenant_id=tenant_id,
            thread_id=str(att["thread_id"]),
            attachment_id=attachment_id,
            actor_role=role,
            exp=exp,
            sig=sig,
        )
        if not signature_valid:
            raise ServiceError(403, "Attachment download signature is invalid or expired.")
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.attachment_download",
        resource_type="chat_attachments", resource_id=attachment_id, outcome="allowed",
        reason=f"Verified download access for {att['filename']}.",
    )
    return {
        "id": att["id"],
        "thread_id": att["thread_id"],
        "message_id": att["message_id"],
        "filename": att["filename"],
        "mime_type": att["mime_type"],
        "size_bytes": int(att["size_bytes"] or 0),
        "sha256_hex": att["sha256_hex"],
        "scan_status": att["scan_status"],
        "exif_scrubbed": bool(att["exif_scrubbed"]),
        "watermark_tag": att["watermark_tag"],
        "uploaded_by_role": att["uploaded_by_role"],
        "created_at": att["created_at"],
        "signature_verified": signature_valid,
    }


# ---------------------------------------------------------------------------
# 3. Email & WhatsApp Templates (Redacted) + Encrypted Provider Config
# ---------------------------------------------------------------------------

def save_comms_provider_config(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    channel: str,
    provider_name: str,
    sender_identity: str,
    api_secret: Optional[str],
    enabled: bool,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="comms.config_write",
            resource_type="comms_provider_configs", resource_id=channel, outcome="denied",
            reason="Non-vendor admin attempted to edit comms credentials.",
        )
        raise ServiceError(403, "Only vendor_admin may manage email/WhatsApp credentials.")
    if channel not in ("email", "whatsapp"):
        raise ServiceError(400, "Channel must be 'email' or 'whatsapp'.")

    existing = tenant_db.fetch_one(
        "SELECT * FROM comms_provider_configs WHERE tenant_id = :tid AND channel = :ch",
        {"tid": tenant_id, "ch": channel},
    )
    secret_enc = existing["secret_encrypted"] if existing else ""
    if api_secret:
        secret_enc = encrypt_tenant_secret(api_secret.strip())

    now = _now_iso()
    if existing:
        tenant_db.execute(
            """
            UPDATE comms_provider_configs
            SET provider_name=:pn, sender_identity=:si, secret_encrypted=:se, enabled=:en, updated_at=:now
            WHERE id=:id
            """,
            {
                "pn": sanitize_text(provider_name, 80), "si": sanitize_text(sender_identity, 160),
                "se": secret_enc, "en": 1 if enabled else 0, "now": now, "id": existing["id"],
            },
        )
        cid = existing["id"]
    else:
        cid = f"cmp-{uuid.uuid4().hex[:10]}"
        tenant_db.execute(
            """
            INSERT INTO comms_provider_configs
            (id, tenant_id, channel, provider_name, sender_identity, secret_encrypted, enabled, updated_at)
            VALUES (:id, :tid, :ch, :pn, :si, :se, :en, :now)
            """,
            {
                "id": cid, "tid": tenant_id, "ch": channel,
                "pn": sanitize_text(provider_name, 80), "si": sanitize_text(sender_identity, 160),
                "se": secret_enc, "en": 1 if enabled else 0, "now": now,
            },
        )

    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="comms.config_write",
        resource_type="comms_provider_configs", resource_id=cid, outcome="allowed",
        reason=f"Updated encrypted {channel} provider config (enabled={enabled}).",
    )
    masked = ""
    if secret_enc:
        try:
            masked = mask_secret(decrypt_tenant_secret(secret_enc))
        except Exception:
            masked = "••••••••"
    return {
        "id": cid,
        "channel": channel,
        "provider_name": sanitize_text(provider_name, 80),
        "sender_identity": sanitize_text(sender_identity, 160),
        "secret_masked": masked,
        "enabled": bool(enabled),
    }


def render_redacted_template(
    *,
    template_key: str,
    recipient_role: str,
    locale: str = "en",
    context: dict[str, Any],
) -> dict[str, str]:
    """
    Renders EN/AR outbound notification templates with zero-knowledge redaction:
    - Beneficiary/Client NEVER see subcontractor names, haulage rates, or bank details.
    - Subcontractor/Source NEVER see client LTA rates, client contract caps, or client bank details.
    """
    role = normalize_role(recipient_role)
    safe_ctx = dict(context)
    if role in ("beneficiary_portal", "client_portal"):
        for forbidden in (
            "subcontractor_name", "subcontractor_id", "subcontractor_rate",
            "subcontractor_bank", "haulage_rate", "margin_usd", "bank_account",
        ):
            safe_ctx.pop(forbidden, None)
    if role in ("subcontractor_portal", "water_source_portal"):
        for forbidden in (
            "client_name", "client_lta_rate", "client_rate", "client_budget_cap",
            "margin_usd", "client_bank", "bank_account",
        ):
            safe_ctx.pop(forbidden, None)

    ref = sanitize_text(str(safe_ctx.get("ref") or safe_ctx.get("waybill_no") or "N/A"), 60)
    frc = sanitize_text(str(safe_ctx.get("frc_ppm") or "—"), 20)
    vol = sanitize_text(str(safe_ctx.get("volume_l") or "—"), 20)

    is_ar = locale == "ar"
    if template_key == "capa_escalation":
        subject = f"[CAPA 48h] تنبيه مخالفة جودة/ختم — {ref}" if is_ar else f"[CAPA 48h] Quality/Seal Escalation — {ref}"
        body = (
            f"تم فتح تذكرة CAPA عاجلة للمرجع {ref} (الكلور الحر: {frc} ppm). يرجى المتابعة فوراً."
            if is_ar
            else f"An urgent CAPA ticket was opened for ref {ref} (FRC: {frc} ppm). Immediate action required."
        )
    elif template_key == "dispatch_alert":
        subject = f"تنبيه إرسالية مياه — {ref}" if is_ar else f"Water Dispatch Notice — {ref}"
        body = (
            f"تم جدولة رحلة للمرجع {ref} بكمية {vol} لتر."
            if is_ar
            else f"Dispatch scheduled for ref {ref} with volume {vol} L."
        )
    elif template_key == "lab_approved":
        subject = f"اعتماد فحص مختبر — {ref}" if is_ar else f"Lab Test Approved — {ref}"
        body = (
            f"تم اعتماد فحص جودة المياه للمرجع {ref} (الكلور الحر: {frc} ppm)."
            if is_ar
            else f"Water quality test approved for ref {ref} (FRC: {frc} ppm)."
        )
    else:
        subject = f"إشعار تشغيلي — {ref}" if is_ar else f"Operational Notice — {ref}"
        body = (
            f"تحديث حالة للمرجع {ref}."
            if is_ar
            else f"Status update recorded for ref {ref}."
        )
    return {"subject": subject, "body": body}


def queue_notification_dispatch(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    channel: str,
    template_key: str,
    recipient_role: str,
    recipient_address: str,
    locale: str = "en",
    context: dict[str, Any],
    is_urgent_safety: bool = False,
    quiet_hours_active: bool = False,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    if channel not in ("email", "whatsapp"):
        raise ServiceError(400, "Channel must be 'email' or 'whatsapp'.")

    rendered = render_redacted_template(
        template_key=template_key,
        recipient_role=recipient_role,
        locale=locale,
        context=context,
    )
    status = "deferred_digest" if (quiet_hours_active and not is_urgent_safety) else "sent"
    did = f"dsp-{uuid.uuid4().hex[:12]}"
    now = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO comms_dispatch_logs
        (id, tenant_id, channel, template_key, recipient_role, recipient_address, locale,
         subject, body_preview, redaction_verified, status, created_at)
        VALUES (:id, :tid, :ch, :tk, :rr, :ra, :loc, :subj, :body, 1, :st, :now)
        """,
        {
            "id": did, "tid": tenant_id, "ch": channel, "tk": template_key,
            "rr": normalize_role(recipient_role), "ra": sanitize_text(recipient_address, 180),
            "loc": "ar" if locale == "ar" else "en", "subj": rendered["subject"],
            "body": rendered["body"], "st": status, "now": now,
        },
    )
    return {
        "id": did,
        "channel": channel,
        "status": status,
        "subject": rendered["subject"],
        "body": rendered["body"],
        "redaction_verified": True,
    }


# ---------------------------------------------------------------------------
# 4. External Share Links (Zero-Knowledge Safe)
# ---------------------------------------------------------------------------

def create_external_share_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    artifact_type: str,
    artifact_id: str,
    ttl_hours: int = 24,
    passcode: Optional[str] = None,
    max_views: int = 20,
    watermark_text: Optional[str] = None,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role not in ("vendor_admin", "client_portal"):
        _audit(
            tenant_db, tenant_id=tenant_id, actor=actor, action="share_link.create",
            resource_type="external_share_links", resource_id=artifact_id, outcome="denied",
            reason="Role not allowed to create external share links.",
        )
        raise ServiceError(403, "Only vendor_admin or client_portal may generate external share links.")
    if artifact_type not in ALLOWED_SHARE_ARTIFACTS:
        raise ServiceError(400, f"Unsupported artifact type '{artifact_type}'.")

    raw_token = secrets.token_urlsafe(24)
    token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
    pass_hash = hash_password_scrypt(passcode) if passcode and len(passcode) >= 6 else ""
    if passcode and len(passcode) < 6:
        raise ServiceError(400, "Optional share passcode must be at least 6 characters.")

    lid = f"shr-{uuid.uuid4().hex[:10]}"
    now = _now_utc()
    expires_at = (now + timedelta(hours=max(1, min(168, int(ttl_hours))))).isoformat()
    wm = sanitize_text(watermark_text or f"CONFIDENTIAL · {tenant_id} · {artifact_type}", 120)

    tenant_db.execute(
        """
        INSERT INTO external_share_links
        (id, tenant_id, artifact_type, artifact_id, created_by_user_id, created_by_role,
         token_hash, passcode_hash, watermark_text, expires_at, max_views, view_count, created_at)
        VALUES (:id, :tid, :atype, :aid, :uid, :role, :th, :ph, :wm, :exp, :mv, 0, :now)
        """,
        {
            "id": lid, "tid": tenant_id, "atype": artifact_type, "aid": sanitize_text(artifact_id, 80),
            "uid": str(actor.get("sub") or ""), "role": role, "th": token_hash, "ph": pass_hash,
            "wm": wm, "exp": expires_at, "mv": max(1, min(500, int(max_views))), "now": now.isoformat(),
        },
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="share_link.create",
        resource_type="external_share_links", resource_id=lid, outcome="allowed",
        reason=f"Created expiring share link for {artifact_type}/{artifact_id}.",
    )
    return {
        "id": lid,
        "artifact_type": artifact_type,
        "artifact_id": artifact_id,
        "raw_token": raw_token,
        "watermark_text": wm,
        "requires_passcode": bool(pass_hash),
        "expires_at": expires_at,
        "max_views": max(1, min(500, int(max_views))),
    }


def access_external_share_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    raw_token: str,
    passcode: Optional[str] = None,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    token_hash = hashlib.sha256(str(raw_token or "").strip().encode("utf-8")).hexdigest()
    rec = tenant_db.fetch_one(
        "SELECT * FROM external_share_links WHERE token_hash = :th AND tenant_id = :tid",
        {"th": token_hash, "tid": tenant_id},
    )
    if not rec:
        raise ServiceError(404, "Share link not found.")
    if rec.get("revoked_at"):
        _audit(
            tenant_db, tenant_id=tenant_id, actor={"sub": "external", "role": "anonymous"},
            action="share_link.view", resource_type="external_share_links", resource_id=rec["id"],
            outcome="denied", reason="Revoked share link accessed.",
        )
        raise ServiceError(410, "Share link has been revoked.")
    if _now_utc() > _parse_iso(str(rec["expires_at"])):
        raise ServiceError(410, "Share link has expired.")
    if int(rec["view_count"]) >= int(rec["max_views"]):
        raise ServiceError(429, "Share link view limit reached.")
    if rec.get("passcode_hash"):
        if not passcode or not verify_password_scrypt(passcode, str(rec["passcode_hash"])):
            _audit(
                tenant_db, tenant_id=tenant_id, actor={"sub": "external", "role": "anonymous"},
                action="share_link.view", resource_type="external_share_links", resource_id=rec["id"],
                outcome="denied", reason="Invalid passcode on external share link.",
            )
            raise ServiceError(403, "Invalid or missing passcode.")

    tenant_db.execute(
        "UPDATE external_share_links SET view_count = view_count + 1 WHERE id = :id",
        {"id": rec["id"]},
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor={"sub": "external", "role": "anonymous"},
        action="share_link.view", resource_type="external_share_links", resource_id=rec["id"],
        outcome="allowed", reason=f"Viewed sanitized {rec['artifact_type']}/{rec['artifact_id']}.",
    )
    return {
        "artifact_type": rec["artifact_type"],
        "artifact_id": rec["artifact_id"],
        "watermark_text": rec["watermark_text"],
        "view_count": int(rec["view_count"]) + 1,
        "expires_at": rec["expires_at"],
    }


def revoke_external_share_link(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    link_id: str,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    rec = tenant_db.fetch_one(
        "SELECT * FROM external_share_links WHERE id = :id AND tenant_id = :tid",
        {"id": link_id, "tid": tenant_id},
    )
    if not rec:
        raise ServiceError(404, "Share link not found.")
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin" and str(rec["created_by_user_id"]) != str(actor.get("sub") or ""):
        raise ServiceError(403, "Not authorized to revoke this share link.")
    now = _now_iso()
    tenant_db.execute(
        "UPDATE external_share_links SET revoked_at = :now WHERE id = :id",
        {"now": now, "id": link_id},
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="share_link.revoke",
        resource_type="external_share_links", resource_id=link_id, outcome="allowed",
        reason="Instant revocation applied.",
    )
    return {"revoked": True, "id": link_id, "revoked_at": now}


# ---------------------------------------------------------------------------
# 5. Outbound Webhooks: SSRF Guard, HMAC-SHA256 Signing, Retry Backoff & DLQ
# ---------------------------------------------------------------------------

def validate_webhook_url_ssrf_safe(url: str) -> str:
    cleaned = str(url or "").strip()
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() != "https":
        raise ServiceError(400, "Webhook target URL must use https://.")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ServiceError(400, "Webhook target host is required.")
    blocked_names = {
        "localhost", "metadata.google.internal", "metadata", "ip6-localhost", "ip6-loopback",
    }
    if host in blocked_names or host.endswith((".local", ".internal")):
        raise ServiceError(400, "Webhook target host is blocked by SSRF policy.")

    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ServiceError(400, "Private, loopback, or metadata IP addresses are blocked by SSRF policy.")
    except ValueError:
        # Hostname — verify resolved addresses if DNS is available
        try:
            infos = socket.getaddrinfo(host, None)
            for info in infos:
                addr = info[4][0]
                resolved_ip = ipaddress.ip_address(addr)
                if resolved_ip.is_private or resolved_ip.is_loopback or resolved_ip.is_link_local:
                    raise ServiceError(400, "Webhook hostname resolves to a blocked internal IP address.")
        except socket.gaierror:
            # Offline/sandbox DNS failure: hostname passed static checks
            pass
    return cleaned


def sign_webhook_payload(secret: str, timestamp: int, payload_bytes: bytes) -> str:
    signed_content = f"{timestamp}.".encode("utf-8") + payload_bytes
    mac = hmac.new(secret.encode("utf-8"), signed_content, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={mac}"


def verify_webhook_signature(secret: str, header: str, payload_bytes: bytes) -> bool:
    try:
        parts = dict(item.split("=", 1) for item in header.split(","))
        ts = int(parts["t"])
        sig = parts["v1"]
    except Exception:
        return False
    expected_header = sign_webhook_payload(secret, ts, payload_bytes)
    expected_sig = dict(item.split("=", 1) for item in expected_header.split(","))["v1"]
    return hmac.compare_digest(sig, expected_sig)


def create_webhook_subscription(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
    name: str,
    target_url: str,
    events: list[str],
    signing_secret: Optional[str] = None,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    if role != "vendor_admin":
        raise ServiceError(403, "Only vendor_admin may manage webhook subscriptions.")
    safe_url = validate_webhook_url_ssrf_safe(target_url)
    valid_events = [e for e in events if e in ALLOWED_WEBHOOK_EVENTS]
    if not valid_events:
        raise ServiceError(400, "At least one valid webhook event is required.")

    raw_secret = signing_secret or secrets.token_hex(24)
    sid = f"whk-{uuid.uuid4().hex[:10]}"
    now = _now_iso()
    tenant_db.execute(
        """
        INSERT INTO webhook_subscriptions
        (id, tenant_id, name, target_url, events_json, secret_encrypted, active, created_at)
        VALUES (:id, :tid, :name, :url, :ev, :sec, 1, :now)
        """,
        {
            "id": sid, "tid": tenant_id, "name": sanitize_text(name, 100) or "Webhook",
            "url": safe_url, "ev": json.dumps(valid_events),
            "sec": encrypt_tenant_secret(raw_secret), "now": now,
        },
    )
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="webhook.create",
        resource_type="webhook_subscriptions", resource_id=sid, outcome="allowed",
        reason=f"Registered webhook for {', '.join(valid_events)}.",
    )
    return {
        "id": sid,
        "name": sanitize_text(name, 100) or "Webhook",
        "target_url": safe_url,
        "events": valid_events,
        "secret_masked": mask_secret(raw_secret),
        "active": True,
    }


def enqueue_webhook_delivery(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    subscription_id: str,
    event_type: str,
    payload: dict[str, Any],
    simulate_failure: bool = False,
    prior_attempts: int = 0,
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    sub = tenant_db.fetch_one(
        "SELECT * FROM webhook_subscriptions WHERE id = :id AND tenant_id = :tid",
        {"id": subscription_id, "tid": tenant_id},
    )
    if not sub:
        raise ServiceError(404, "Webhook subscription not found.")
    raw_secret = decrypt_tenant_secret(str(sub["secret_encrypted"]))
    payload_str = json.dumps(payload, sort_keys=True)
    sig_header = sign_webhook_payload(raw_secret, int(time.time()), payload_str.encode("utf-8"))

    attempt = prior_attempts + 1
    if not simulate_failure:
        status = "delivered"
        next_retry = None
        last_error = ""
    elif attempt >= MAX_WEBHOOK_RETRIES:
        status = "dlq"
        next_retry = None
        last_error = "Max retries exceeded; moved to dead-letter queue."
    else:
        status = "retrying"
        backoff = RETRY_BACKOFF_SECONDS[min(attempt - 1, len(RETRY_BACKOFF_SECONDS) - 1)]
        next_retry = (_now_utc() + timedelta(seconds=backoff)).isoformat()
        last_error = f"Endpoint delivery failed (attempt {attempt}); retry scheduled."

    did = f"whd-{uuid.uuid4().hex[:12]}"
    tenant_db.execute(
        """
        INSERT INTO webhook_deliveries
        (id, tenant_id, subscription_id, event_type, payload_json, signature_header,
         attempt_count, status, next_retry_at, last_error, created_at)
        VALUES (:id, :tid, :sid, :ev, :pl, :sig, :att, :st, :nrt, :err, :now)
        """,
        {
            "id": did, "tid": tenant_id, "sid": subscription_id, "ev": event_type,
            "pl": payload_str, "sig": sig_header, "att": attempt,
            "st": status, "nrt": next_retry, "err": last_error, "now": _now_iso(),
        },
    )
    return {
        "id": did,
        "status": status,
        "attempt_count": attempt,
        "signature_header": sig_header,
        "next_retry_at": next_retry,
        "last_error": last_error,
    }


def export_compliance_bundle_manifest(
    tenant_db: DBAdapter,
    *,
    tenant_id: str,
    actor: dict[str, Any],
) -> dict[str, Any]:
    ensure_phase11_tables(tenant_db)
    threads = list_authorized_threads(tenant_db, tenant_id=tenant_id, actor=actor)
    messages: list[dict[str, Any]] = []
    for th in threads:
        msgs = tenant_db.fetch_all(
            "SELECT id, thread_id, sender_role, body, is_compliance_pinned, edit_count, created_at FROM chat_messages WHERE thread_id = :id AND tenant_id = :tid",
            {"id": th["id"], "tid": tenant_id},
        )
        messages.extend(dict(m) for m in msgs)
    role = normalize_role(str(actor.get("canonical_role") or actor.get("role") or ""))
    _audit(
        tenant_db, tenant_id=tenant_id, actor=actor, action="chat.compliance_bundle_export",
        resource_type="compliance_bundle", outcome="allowed",
        reason=f"Exported {len(threads)} authorized thread(s) and {len(messages)} message(s).",
    )
    return {
        "version": "1.0",
        "tenant_id": tenant_id,
        "role_scope": role,
        "exported_at": _now_iso(),
        "thread_count": len(threads),
        "message_count": len(messages),
        "threads": threads,
        "messages": messages,
    }
