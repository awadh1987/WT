"""
Backend tests for Party-Scoped Evidence & Document Vault:
- Tenant-isolated storage path scoping & path-traversal rejection
- Upload MIME/magic-byte validation & SHA-256 deduplication
- Versioned replacement (supersedes_doc_id, version bump)
- Verification / rejection workflow
- Soft-delete / restore + 409 locked-certificate guard & admin override
- Cross-party 403 visibility firewall across all 5 portals
- Audit ZIP bundle & manifest export
"""

from __future__ import annotations

import io
import json
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from db_adapter import DBAdapter, ServiceError
import document_vault_service as doc_svc

SAMPLE_PDF_V1 = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"
SAMPLE_PDF_V2 = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /V 2 >>\nendobj\n%%EOF\n"
SAMPLE_PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"


def _build_vault_db() -> DBAdapter:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE client_invoices (
            id TEXT PRIMARY KEY,
            invoice_no TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'draft'
        );
        CREATE TABLE subcontractor_invoices (
            id TEXT PRIMARY KEY,
            invoice_no TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'submitted'
        );
        CREATE TABLE waybill_trip_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            waybill_dn_no TEXT NOT NULL,
            receiver_sign_status TEXT NOT NULL DEFAULT 'Pending'
        );
        CREATE TABLE daily_deliveries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            status TEXT NOT NULL DEFAULT 'Pending',
            pod_signed INTEGER NOT NULL DEFAULT 0
        );
        """
    )
    db = DBAdapter(conn)
    doc_svc.ensure_document_vault_schema(db)
    db.execute("INSERT INTO client_invoices (id, invoice_no, status) VALUES ('inv-cl-1', 'INV-CL-001', 'issued')")
    db.execute("INSERT INTO subcontractor_invoices (id, invoice_no, status) VALUES ('inv-sub-1', 'INV-SUB-001', 'approved')")
    db.commit()
    return db


class TestDocumentVault(unittest.TestCase):
    def setUp(self):
        self.db = _build_vault_db()
        self.tmpdir = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmpdir.name)
        self.admin = {"sub": "adm-1", "email": "admin@wac.ye", "role": "wac_admin", "canonical_role": "vendor_admin"}
        self.client = {"sub": "cli-1", "email": "who@who.int", "role": "client_who", "canonical_role": "client_portal", "client_id": "cli-who"}
        self.sub1 = {"sub": "sub-1", "email": "sub1@fleet.ye", "role": "subcontractor", "canonical_role": "subcontractor_portal", "subcontractor_id": "sub-1"}
        self.sub2 = {"sub": "sub-2", "email": "sub2@fleet.ye", "role": "subcontractor", "canonical_role": "subcontractor_portal", "subcontractor_id": "sub-2"}
        self.beneficiary = {"sub": "ben-1", "email": "ben@hosp.ye", "role": "beneficiary_portal", "canonical_role": "beneficiary_portal", "beneficiary_id": "fac-1"}
        self.source = {"sub": "src-1", "email": "src@well.ye", "role": "water_source_portal", "canonical_role": "water_source_portal", "source_id": "src-1"}

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_storage_path_scoping_and_traversal_rejection(self):
        key = doc_svc.build_safe_storage_key(
            tenant_slug="wac",
            entity_type="waybill",
            doc_id="12345678-1234-1234-1234-1234567890ab",
            version=1,
            ext="pdf",
        )
        self.assertEqual(key, "tenants/wac/waybill/12345678-1234-1234-1234-1234567890ab_v1.pdf")

        # Reject path traversal and cross-tenant keys
        with self.assertRaises(ServiceError) as ctx:
            doc_svc.resolve_safe_storage_path("tenants/wac/../../etc/passwd", expected_tenant_slug="wac", base_dir=self.base_dir)
        self.assertEqual(ctx.exception.status_code, 400)

        with self.assertRaises(ServiceError) as ctx2:
            doc_svc.resolve_safe_storage_path(key, expected_tenant_slug="acme", base_dir=self.base_dir)
        self.assertEqual(ctx2.exception.status_code, 403)

    def test_upload_sha256_dedup_replace_and_verify(self):
        # Spoofed PDF rejected
        with self.assertRaises(ServiceError) as bad_ctx:
            doc_svc.upload_document(
                self.db,
                self.admin,
                tenant_slug="wac",
                entity_type="waybill",
                entity_id="wb-1",
                doc_type="pod",
                title="Fake PDF",
                file_name="evil.pdf",
                mime_type="application/pdf",
                content=b"<script>alert(1)</script>",
                base_dir=self.base_dir,
            )
        self.assertEqual(bad_ctx.exception.status_code, 400)

        # Valid upload (scoped to client cli-who & sub-1)
        first = doc_svc.upload_document(
            self.db,
            self.sub1,
            tenant_slug="wac",
            entity_type="waybill",
            entity_id="wb-1",
            doc_type="pod",
            title="Signed POD WB-1",
            file_name="pod_wb1.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_V1,
            owner_client_id="cli-who",
            base_dir=self.base_dir,
        )
        self.assertFalse(first["deduplicated"])
        doc_v1 = first["document"]
        self.assertEqual(doc_v1["version"], 1)

        # Identical upload triggers SHA-256 deduplication
        dup = doc_svc.upload_document(
            self.db,
            self.sub1,
            tenant_slug="wac",
            entity_type="waybill",
            entity_id="wb-1",
            doc_type="pod",
            title="Duplicate POD",
            file_name="pod_wb1_copy.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_V1,
            base_dir=self.base_dir,
        )
        self.assertTrue(dup["deduplicated"])
        self.assertEqual(dup["document"]["id"], doc_v1["id"])

        # Versioned replacement -> v2 superseding v1
        rep = doc_svc.replace_document(
            self.db,
            self.sub1,
            tenant_slug="wac",
            doc_id=doc_v1["id"],
            reason="Clearer scan with hospital stamp",
            title="Signed POD WB-1 (Stamped)",
            file_name="pod_wb1_v2.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_V2,
            base_dir=self.base_dir,
        )
        doc_v2 = rep["document"]
        self.assertEqual(doc_v2["version"], 2)
        self.assertEqual(doc_v2["supersedes_doc_id"], doc_v1["id"])
        self.assertEqual(doc_v2["verification_status"], "pending")

        # Client verifies v2, and rejecting without a reason fails with 400
        with self.assertRaises(ServiceError) as bad_rej:
            doc_svc.verify_document(
                self.db,
                self.client,
                doc_id=doc_v2["id"],
                status="rejected",
                rejection_reason="",
            )
        self.assertEqual(bad_rej.exception.status_code, 400)

        rej = doc_svc.verify_document(
            self.db,
            self.client,
            doc_id=doc_v2["id"],
            status="rejected",
            rejection_reason="Stamp unreadable on bottom corner",
        )
        self.assertEqual(rej["document"]["verification_status"], "rejected")
        self.assertEqual(rej["document"]["rejection_reason"], "Stamp unreadable on bottom corner")

        ver = doc_svc.verify_document(
            self.db,
            self.client,
            doc_id=doc_v2["id"],
            status="verified",
        )
        self.assertEqual(ver["document"]["verification_status"], "verified")

        # Download returns exact bytes
        raw, meta = doc_svc.download_document(
            self.db,
            self.client,
            tenant_slug="wac",
            doc_id=doc_v2["id"],
            base_dir=self.base_dir,
        )
        self.assertEqual(raw, SAMPLE_PDF_V2)
        self.assertEqual(meta["version"], 2)

    def test_locked_certificate_409_guard_and_admin_override_restore(self):
        # Attach payment certificate to approved subcontractor invoice `inv-sub-1`
        up = doc_svc.upload_document(
            self.db,
            self.admin,
            tenant_slug="wac",
            entity_type="subcontractor_invoice",
            entity_id="inv-sub-1",
            doc_type="payment_certificate",
            title="Approved Payment Cert #1",
            file_name="cert1.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_V1,
            owner_subcontractor_id="sub-1",
            base_dir=self.base_dir,
        )
        doc_id = up["document"]["id"]

        # Standard delete without admin_override -> 409 Conflict
        with self.assertRaises(ServiceError) as lock_ctx:
            doc_svc.soft_delete_document(
                self.db,
                self.admin,
                doc_id=doc_id,
                reason="Mistake",
                admin_override=False,
            )
        self.assertEqual(lock_ctx.exception.status_code, 409)

        # Admin override with valid audit reason succeeds
        deleted = doc_svc.soft_delete_document(
            self.db,
            self.admin,
            doc_id=doc_id,
            reason="Superseded by revised settlement certificate",
            admin_override=True,
        )
        self.assertIsNotNone(deleted["document"]["deleted_at"])
        self.assertIn("[ADMIN-OVERRIDE]", deleted["document"]["delete_reason"])

        # Restore clears deleted_at
        restored = doc_svc.restore_document(self.db, self.admin, doc_id=doc_id)
        self.assertIsNone(restored["document"]["deleted_at"])

    def test_cross_party_403_isolation_and_audit_bundle(self):
        # Admin uploads a client invoice doc & a subcontractor payment certificate doc
        cl_up = doc_svc.upload_document(
            self.db,
            self.admin,
            tenant_slug="wac",
            entity_type="client_invoice",
            entity_id="inv-cl-1",
            doc_type="client_invoice",
            title="WHO Invoice 001",
            file_name="who_inv1.pdf",
            mime_type="application/pdf",
            content=SAMPLE_PDF_V1,
            owner_client_id="cli-who",
            base_dir=self.base_dir,
        )
        sub_up = doc_svc.upload_document(
            self.db,
            self.admin,
            tenant_slug="wac",
            entity_type="subcontractor_invoice",
            entity_id="inv-sub-1",
            doc_type="payment_certificate",
            title="Sub1 Cert 001",
            file_name="sub1_cert.png",
            mime_type="image/png",
            content=SAMPLE_PNG,
            owner_subcontractor_id="sub-1",
            base_dir=self.base_dir,
        )

        # Subcontractor blocked from client_invoice (403)
        with self.assertRaises(ServiceError) as s_ctx:
            doc_svc.download_document(
                self.db, self.sub1, tenant_slug="wac", doc_id=cl_up["document"]["id"], base_dir=self.base_dir
            )
        self.assertEqual(s_ctx.exception.status_code, 403)

        # Sibling subcontractor sub2 blocked from sub1's certificate (403)
        with self.assertRaises(ServiceError) as s2_ctx:
            doc_svc.download_document(
                self.db, self.sub2, tenant_slug="wac", doc_id=sub_up["document"]["id"], base_dir=self.base_dir
            )
        self.assertEqual(s2_ctx.exception.status_code, 403)

        # Client blocked from subcontractor payment certificate (403)
        with self.assertRaises(ServiceError) as c_ctx:
            doc_svc.download_document(
                self.db, self.client, tenant_slug="wac", doc_id=sub_up["document"]["id"], base_dir=self.base_dir
            )
        self.assertEqual(c_ctx.exception.status_code, 403)

        # Beneficiary & Water Source blocked from commercial invoices (403)
        for isolated_actor in (self.beneficiary, self.source):
            with self.assertRaises(ServiceError) as iso_ctx:
                doc_svc.download_document(
                    self.db, isolated_actor, tenant_slug="wac", doc_id=cl_up["document"]["id"], base_dir=self.base_dir
                )
            self.assertEqual(iso_ctx.exception.status_code, 403)

        # Client audit ZIP bundle includes ONLY client-visible doc, never subcontractor cert
        zip_bytes, manifest = doc_svc.build_documents_bundle_zip(
            self.db, self.client, tenant_slug="wac", base_dir=self.base_dir
        )
        self.assertEqual(manifest["document_count"], 1)
        self.assertEqual(manifest["documents"][0]["id"], cl_up["document"]["id"])
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            names = zf.namelist()
            self.assertIn("manifest.json", names)
            parsed = json.loads(zf.read("manifest.json"))
            self.assertEqual(parsed["document_count"], 1)


if __name__ == "__main__":
    unittest.main()
