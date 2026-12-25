import json
import sqlite3
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import comms_chat_webhooks_service as svc
from db_adapter import DBAdapter, ServiceError


def make_memory_db() -> DBAdapter:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    return DBAdapter(conn)


class TestPhase11ChatCommsWebhooks(unittest.TestCase):
    def setUp(self):
        self.db = make_memory_db()
        svc.ensure_phase11_tables(self.db)
        self.tenant_id = "tenant_alpha"
        self.vendor = {"sub": "u-vendor", "role": "vendor_admin", "tenant_id": self.tenant_id, "full_name": "Vendor Ops"}
        self.client = {"sub": "u-client", "role": "client_portal", "tenant_id": self.tenant_id, "party_id": "cli-1"}
        self.sub = {"sub": "u-sub", "role": "subcontractor_portal", "tenant_id": self.tenant_id, "party_id": "sub-1"}
        self.source = {"sub": "u-src", "role": "water_source_portal", "tenant_id": self.tenant_id, "party_id": "src-1"}
        self.ben = {"sub": "u-ben", "role": "beneficiary_portal", "tenant_id": self.tenant_id, "party_id": "ben-1"}
        self.other_tenant = {"sub": "u-other", "role": "vendor_admin", "tenant_id": "tenant_beta"}

    def test_chat_edge_firewall_and_audit(self):
        # Allowed edges
        self.assertTrue(svc.is_chat_edge_allowed("vendor_admin", "client_portal"))
        self.assertTrue(svc.is_chat_edge_allowed("vendor_admin", "subcontractor_portal"))
        self.assertTrue(svc.is_chat_edge_allowed("vendor_admin", "water_source_portal"))
        self.assertTrue(svc.is_chat_edge_allowed("vendor_admin", "beneficiary_portal"))
        self.assertTrue(
            svc.is_chat_edge_allowed(
                "client_portal", "beneficiary_portal", allow_client_beneficiary=True, same_client_scope=True
            )
        )

        # Forbidden edges
        self.assertFalse(svc.is_chat_edge_allowed("client_portal", "subcontractor_portal"))
        self.assertFalse(svc.is_chat_edge_allowed("client_portal", "water_source_portal"))
        self.assertFalse(svc.is_chat_edge_allowed("subcontractor_portal", "beneficiary_portal"))
        self.assertFalse(
            svc.is_chat_edge_allowed(
                "client_portal", "beneficiary_portal", allow_client_beneficiary=False, same_client_scope=True
            )
        )

        # Attempt forbidden thread creation -> 403 + audit entry
        with self.assertRaises(ServiceError) as ctx:
            svc.create_chat_thread(
                self.db,
                tenant_id=self.tenant_id,
                actor=self.client,
                target_role="subcontractor_portal",
                title_en="Blocked direct chat",
            )
        self.assertEqual(ctx.exception.status_code, 403)
        denied_logs = self.db.fetch_all(
            "SELECT * FROM access_audit_logs WHERE outcome = 'denied' AND action = 'chat.thread_create'"
        )
        self.assertGreaterEqual(len(denied_logs), 1)

    def test_cross_tenant_thread_isolation_and_redaction(self):
        thr = svc.create_chat_thread(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            target_role="client_portal",
            target_party_id="cli-1",
            title_en="Waybill WB-100",
            link_type="waybill_no",
            link_id="WB-100",
        )
        # Subcontractor cannot read client thread
        with self.assertRaises(ServiceError) as ctx:
            svc.list_thread_messages(self.db, tenant_id=self.tenant_id, actor=self.sub, thread_id=thr["id"])
        self.assertEqual(ctx.exception.status_code, 403)

        # Sibling client (cli-2) cannot read cli-1's thread (cross-party isolation)
        sibling_client = {"sub": "u-client-2", "role": "client_portal", "tenant_id": self.tenant_id, "client_id": "cli-2"}
        with self.assertRaises(ServiceError) as sib_ctx:
            svc.list_thread_messages(self.db, tenant_id=self.tenant_id, actor=sibling_client, thread_id=thr["id"])
        self.assertEqual(sib_ctx.exception.status_code, 403)
        self.assertEqual(len(svc.list_authorized_threads(self.db, tenant_id=self.tenant_id, actor=sibling_client)), 0)

        # Cross-tenant actor gets 404
        with self.assertRaises(ServiceError) as ctx2:
            svc.list_thread_messages(self.db, tenant_id="tenant_beta", actor=self.other_tenant, thread_id=thr["id"])
        self.assertEqual(ctx2.exception.status_code, 404)

        # Client sees thread with vendor party redacted
        client_threads = svc.list_authorized_threads(self.db, tenant_id=self.tenant_id, actor=self.client)
        self.assertEqual(len(client_threads), 1)
        self.assertEqual(client_threads[0]["party_a_id"], "redacted")

    def test_immutable_message_revisions(self):
        thr = svc.create_chat_thread(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, target_role="client_portal", title_en="Seal Check"
        )
        msg = svc.post_chat_message(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, thread_id=thr["id"], body="Initial FRC 0.30"
        )
        updated = svc.edit_chat_message_immutable(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, message_id=msg["id"], new_body="Corrected FRC 0.35"
        )
        self.assertEqual(updated["body"], "Corrected FRC 0.35")
        self.assertEqual(updated["edit_count"], 1)
        revs = self.db.fetch_all(
            "SELECT * FROM chat_message_revisions WHERE message_id = :mid", {"mid": msg["id"]}
        )
        self.assertEqual(len(revs), 1)
        self.assertEqual(revs[0]["previous_body"], "Initial FRC 0.30")

    def test_attachment_validation_malware_and_signed_url(self):
        thr = svc.create_chat_thread(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, target_role="subcontractor_portal", title_en="Fleet"
        )
        msg = svc.post_chat_message(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, thread_id=thr["id"], body="Upload seal"
        )
        # Blocked extension
        with self.assertRaises(ServiceError):
            svc.validate_chat_attachment("payload.exe", "application/octet-stream", b"abc")
        # Blocked EICAR signature
        with self.assertRaises(ServiceError):
            svc.validate_chat_attachment("report.pdf", "application/pdf", b"X5O!EICAR-STANDARD-ANTIVIRUS-TEST-FILE")
        # Valid image upload + signed URL
        att = svc.record_chat_attachment(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            thread_id=thr["id"],
            message_id=msg["id"],
            filename="seal.jpg",
            mime_type="image/jpeg",
            content=b"\xff\xd8\xff\xe0" + b"0" * 100,
            exif_scrubbed=True,
            watermark_tag="WAC UTC",
        )
        signed = att["signed_download"]
        self.assertTrue(
            svc.verify_attachment_signature(
                tenant_id=self.tenant_id,
                thread_id=thr["id"],
                attachment_id=att["id"],
                actor_role="vendor_admin",
                exp=signed["expires_at_epoch"],
                sig=signed["signature"],
            )
        )
        # Tampered role fails verification
        self.assertFalse(
            svc.verify_attachment_signature(
                tenant_id=self.tenant_id,
                thread_id=thr["id"],
                attachment_id=att["id"],
                actor_role="client_portal",
                exp=signed["expires_at_epoch"],
                sig=signed["signature"],
            )
        )
        link = svc.link_evidence_to_form(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            attachment_id=att["id"],
            form_code="F-06",
            record_id="WB-2026-0142",
        )
        self.assertEqual(link["form_code"], "F-06")

    def test_provider_encryption_and_template_redaction(self):
        # External role cannot write provider secrets
        with self.assertRaises(ServiceError) as ctx:
            svc.save_comms_provider_config(
                self.db,
                tenant_id=self.tenant_id,
                actor=self.client,
                channel="email",
                provider_name="smtp",
                sender_identity="ops@example.org",
                api_secret="super-secret-token-1234",
                enabled=True,
            )
        self.assertEqual(ctx.exception.status_code, 403)

        saved = svc.save_comms_provider_config(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            channel="email",
            provider_name="sendgrid",
            sender_identity="ops@example.org",
            api_secret="SG.secret_value_9988",
            enabled=True,
        )
        self.assertNotIn("secret_value", saved["secret_masked"])
        self.assertTrue(saved["secret_masked"].endswith("9988"))

        # Redacted template drops forbidden counterparty details
        rendered_ben = svc.render_redacted_template(
            template_key="dispatch_alert",
            recipient_role="beneficiary_portal",
            locale="ar",
            context={"ref": "WB-9", "volume_l": 10000, "subcontractor_name": "SecretFleet", "haulage_rate": 99},
        )
        self.assertNotIn("SecretFleet", rendered_ben["body"])
        self.assertIn("WB-9", rendered_ben["subject"])

        # Quiet hours defers non-urgent but sends urgent CAPA
        deferred = svc.queue_notification_dispatch(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            channel="email",
            template_key="dispatch_alert",
            recipient_role="client_portal",
            recipient_address="client@example.org",
            context={"ref": "WB-10", "volume_l": 5000},
            is_urgent_safety=False,
            quiet_hours_active=True,
        )
        self.assertEqual(deferred["status"], "deferred_digest")

        urgent = svc.queue_notification_dispatch(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            channel="whatsapp",
            template_key="capa_escalation",
            recipient_role="client_portal",
            recipient_address="+967700000000",
            context={"ref": "CAPA-1", "frc_ppm": 0.05},
            is_urgent_safety=True,
            quiet_hours_active=True,
        )
        self.assertEqual(urgent["status"], "sent")

    def test_share_link_passcode_view_limit_and_revocation(self):
        lnk = svc.create_external_share_link(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            artifact_type="F-06",
            artifact_id="WB-55",
            ttl_hours=2,
            passcode="secret99",
            max_views=1,
        )
        # Wrong passcode -> 403
        with self.assertRaises(ServiceError) as bad_ctx:
            svc.access_external_share_link(
                self.db, tenant_id=self.tenant_id, raw_token=lnk["raw_token"], passcode="wrong"
            )
        self.assertEqual(bad_ctx.exception.status_code, 403)

        # Valid access succeeds once
        res = svc.access_external_share_link(
            self.db, tenant_id=self.tenant_id, raw_token=lnk["raw_token"], passcode="secret99"
        )
        self.assertEqual(res["view_count"], 1)

        # Second access hits max_views -> 429
        with self.assertRaises(ServiceError) as lim_ctx:
            svc.access_external_share_link(
                self.db, tenant_id=self.tenant_id, raw_token=lnk["raw_token"], passcode="secret99"
            )
        self.assertEqual(lim_ctx.exception.status_code, 429)

        # Revocation returns 410
        svc.revoke_external_share_link(self.db, tenant_id=self.tenant_id, actor=self.vendor, link_id=lnk["id"])
        with self.assertRaises(ServiceError) as rev_ctx:
            svc.access_external_share_link(
                self.db, tenant_id=self.tenant_id, raw_token=lnk["raw_token"], passcode="secret99"
            )
        self.assertEqual(rev_ctx.exception.status_code, 410)

    def test_webhook_ssrf_hmac_retry_and_dlq(self):
        for bad_url in [
            "http://example.com/hook",
            "https://localhost/hook",
            "https://127.0.0.1/hook",
            "https://169.254.169.254/latest/meta-data",
            "https://10.0.0.5/internal",
        ]:
            with self.assertRaises(ServiceError):
                svc.validate_webhook_url_ssrf_safe(bad_url)

        sub = svc.create_webhook_subscription(
            self.db,
            tenant_id=self.tenant_id,
            actor=self.vendor,
            name="Partner ERP",
            target_url="https://hooks.partner-example.invalid/wts",
            events=["dispatch.created", "capa.opened"],
            signing_secret="whsec_unit_test_secret",
        )
        payload = {"ref": "WB-2026-1"}
        ok_del = svc.enqueue_webhook_delivery(
            self.db,
            tenant_id=self.tenant_id,
            subscription_id=sub["id"],
            event_type="dispatch.created",
            payload=payload,
        )
        self.assertEqual(ok_del["status"], "delivered")
        self.assertTrue(
            svc.verify_webhook_signature(
                "whsec_unit_test_secret",
                ok_del["signature_header"],
                json.dumps(payload, sort_keys=True).encode("utf-8"),
            )
        )

        # Retry -> DLQ progression
        retry_del = svc.enqueue_webhook_delivery(
            self.db,
            tenant_id=self.tenant_id,
            subscription_id=sub["id"],
            event_type="capa.opened",
            payload=payload,
            simulate_failure=True,
            prior_attempts=0,
        )
        self.assertEqual(retry_del["status"], "retrying")

        dlq_del = svc.enqueue_webhook_delivery(
            self.db,
            tenant_id=self.tenant_id,
            subscription_id=sub["id"],
            event_type="capa.opened",
            payload=payload,
            simulate_failure=True,
            prior_attempts=3,
        )
        self.assertEqual(dlq_del["status"], "dlq")

    def test_compliance_bundle_export_scoped(self):
        t_cli = svc.create_chat_thread(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, target_role="client_portal", title_en="Client"
        )
        svc.post_chat_message(self.db, tenant_id=self.tenant_id, actor=self.vendor, thread_id=t_cli["id"], body="C1")
        t_sub = svc.create_chat_thread(
            self.db, tenant_id=self.tenant_id, actor=self.vendor, target_role="subcontractor_portal", title_en="Sub"
        )
        svc.post_chat_message(self.db, tenant_id=self.tenant_id, actor=self.vendor, thread_id=t_sub["id"], body="S1")

        bundle_cli = svc.export_compliance_bundle_manifest(self.db, tenant_id=self.tenant_id, actor=self.client)
        self.assertEqual(bundle_cli["thread_count"], 1)
        self.assertEqual(bundle_cli["messages"][0]["body"], "C1")


if __name__ == "__main__":
    unittest.main()
