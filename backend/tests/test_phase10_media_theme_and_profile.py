import io
import os
import sqlite3
import sys
import unittest
import zipfile
from datetime import datetime, timedelta, timezone

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import media_and_profile_service as media_svc
from db_adapter import DBAdapter, ServiceError


def make_in_memory_db() -> DBAdapter:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    return DBAdapter(conn)


def build_fake_pptx(*, include_macro: bool = False, include_xxe: bool = False) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        if include_macro:
            zf.writestr("ppt/vbaProject.bin", b"macro-payload")
        if include_xxe:
            xml = '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><p:sld><a:t>&xxe;</a:t></p:sld>'
        else:
            xml = (
                '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
                "<p:cSld><p:spTree><p:sp><p:txBody>"
                "<a:p><a:r><a:t>Safe Dispatch Deck</a:t></a:r></a:p>"
                "<a:p><a:r><a:t>FRC check verified</a:t></a:r></a:p>"
                "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
            )
        zf.writestr("ppt/slides/slide1.xml", xml)
        zf.writestr(
            "ppt/notesSlides/notesSlide1.xml",
            '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
            'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            "<a:t>Field briefing note</a:t></p:notes>",
        )
        zf.writestr("ppt/media/image1.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    return buf.getvalue()


class Phase10MediaThemeAndProfileTests(unittest.TestCase):
    def setUp(self) -> None:
        media_svc.clear_rate_limits_for_tests()
        self.master_db = make_in_memory_db()
        self.tenant_db = make_in_memory_db()
        media_svc.ensure_phase10_tables(self.master_db, self.tenant_db)
        self.super_admin = {"sub": "op-1", "email": "op@wts-ye.online", "canonical_role": "super_admin"}
        self.vendor_admin = {
            "sub": "va-1",
            "tenant_id": "t-wac",
            "email": "admin@wac.wts-ye.online",
            "canonical_role": "vendor_admin",
        }
        self.client_user = {
            "sub": "cl-1",
            "tenant_id": "t-wac",
            "email": "c@wac.wts-ye.online",
            "canonical_role": "client_portal",
        }

    def test_apex_media_requires_super_admin(self) -> None:
        with self.assertRaises(ServiceError) as ctx:
            media_svc.upsert_platform_media(
                self.master_db,
                actor=self.vendor_admin,
                payload={"title_en": "Hijack", "surface": "apex_hero"},
            )
        self.assertEqual(ctx.exception.status_code, 403)

        saved = media_svc.upsert_platform_media(
            self.master_db,
            actor=self.super_admin,
            payload={"title_en": "Neutral Platform Banner", "surface": "apex_hero"},
        )
        self.assertEqual(saved["title_en"], "Neutral Platform Banner")

    def test_vendor_cannot_overwrite_apex_or_other_tenant(self) -> None:
        with self.assertRaises(ServiceError) as ctx:
            media_svc.upsert_tenant_media(
                self.tenant_db,
                tenant_id="t-wac",
                actor=self.vendor_admin,
                payload={"scope": "apex", "title_en": "Attempt apex overwrite"},
            )
        self.assertEqual(ctx.exception.status_code, 403)

        with self.assertRaises(ServiceError) as ctx2:
            media_svc.upsert_tenant_media(
                self.tenant_db,
                tenant_id="t-wac",
                actor=self.client_user,
                payload={"title_en": "Client attempt"},
            )
        self.assertEqual(ctx2.exception.status_code, 403)

        # Ensure denied attempts are recorded in access_audit_logs
        logs = self.tenant_db.fetch_all("SELECT action, outcome FROM access_audit_logs")
        self.assertGreaterEqual(sum(1 for l in logs if l["outcome"] == "denied"), 2)

    def test_external_portal_receives_only_published_redacted_media(self) -> None:
        media_svc.upsert_tenant_media(
            self.tenant_db,
            tenant_id="t-wac",
            actor=self.vendor_admin,
            payload={
                "title_en": "Public Client Slide",
                "target_role": "client_portal",
                "published": True,
                "internal_notes": "SECRET MARGIN NOTE",
            },
        )
        media_svc.upsert_tenant_media(
            self.tenant_db,
            tenant_id="t-wac",
            actor=self.vendor_admin,
            payload={
                "title_en": "Draft Sub Slide",
                "target_role": "subcontractor_portal",
                "published": False,
                "internal_notes": "DRAFT INTERNAL",
            },
        )
        client_view = media_svc.list_tenant_media(
            self.tenant_db, tenant_id="t-wac", actor=self.client_user
        )
        self.assertEqual(len(client_view), 1)
        self.assertNotIn("internal_notes", client_view[0])

    def test_blocks_unsafe_svg_and_bad_cta_urls(self) -> None:
        with self.assertRaises(ServiceError):
            media_svc.validate_media_upload(
                "evil.svg", "image/svg+xml", b'<svg><script>alert(1)</script></svg>'
            )
        with self.assertRaises(ServiceError):
            media_svc.sanitize_cta_url("javascript:alert(1)")

    def test_safe_pptx_parser_and_macro_xxe_blocking(self) -> None:
        parsed = media_svc.parse_pptx_safely(build_fake_pptx())
        self.assertEqual(parsed["slide_count"], 1)
        self.assertEqual(parsed["media_count"], 1)
        self.assertEqual(parsed["slides"][0]["title"], "Safe Dispatch Deck")
        self.assertIn("Field briefing note", parsed["slides"][0]["speaker_notes"])

        with self.assertRaises(ServiceError):
            media_svc.parse_pptx_safely(build_fake_pptx(include_macro=True))
        with self.assertRaises(ServiceError):
            media_svc.parse_pptx_safely(build_fake_pptx(include_xxe=True))

    def test_manifest_quarantines_invalid_items(self) -> None:
        res = media_svc.validate_manifest_import(
            {
                "theme": {"preset": "maritime_glass", "primary": "#0EA5E9", "accent": "not-a-hex"},
                "slides": [
                    {"title_en": "Valid Slide", "cta_url": "https://wts-ye.online"},
                    {"title_en": "Bad Slide", "cta_url": "javascript:alert(1)"},
                ],
            }
        )
        self.assertEqual(res["theme"]["preset"], "maritime_glass")
        self.assertEqual(len(res["slides"]), 1)
        self.assertGreaterEqual(len(res["quarantined"]), 2)

    def test_profile_and_password_change_flow(self) -> None:
        media_svc.set_initial_profile_password_for_user(
            self.tenant_db,
            tenant_id="t-wac",
            user_id="cl-1",
            password="OldPassword!123",
        )
        prof = media_svc.update_profile(
            self.tenant_db,
            tenant_id="t-wac",
            actor=self.client_user,
            payload={
                "display_name": "Nadia Ali",
                "locale": "ar",
                "theme": {
                    "preset": "nordic_frosted_light",
                    "glass_blur_px": 14,
                    "custom_primary": "#0F766E",
                },
            },
        )
        self.assertEqual(prof["display_name"], "Nadia Ali")
        self.assertEqual(prof["locale"], "ar")
        self.assertEqual(prof["theme"]["preset"], "nordic_frosted_light")

        # Wrong current password rejected
        with self.assertRaises(ServiceError) as ctx:
            media_svc.change_own_password(
                self.tenant_db,
                tenant_id="t-wac",
                actor=self.client_user,
                current_password="WrongPassword!1",
                new_password="NewStrongPassword!9",
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Weak password rejected
        with self.assertRaises(ServiceError):
            media_svc.change_own_password(
                self.tenant_db,
                tenant_id="t-wac",
                actor=self.client_user,
                current_password="OldPassword!123",
                new_password="short",
            )

        # Valid change rotates session_version
        changed = media_svc.change_own_password(
            self.tenant_db,
            tenant_id="t-wac",
            actor=self.client_user,
            current_password="OldPassword!123",
            new_password="NewStrongPassword!9",
            sign_out_other_devices=True,
        )
        self.assertTrue(changed["changed"])
        self.assertEqual(changed["session_version"], 2)

    def test_password_reset_non_enumerating_single_use_and_rate_limit(self) -> None:
        media_svc.set_initial_profile_password_for_user(
            self.tenant_db, tenant_id="t-wac", user_id="cl-1", password="OldPassword!123"
        )
        unknown = media_svc.request_password_reset(
            self.tenant_db,
            tenant_id="t-wac",
            host="c-who.wac.wts-ye.online",
            email="nobody@wts-ye.online",
            known_user_id=None,
            rate_limit_key="k-unknown",
        )
        known = media_svc.request_password_reset(
            self.tenant_db,
            tenant_id="t-wac",
            host="c-who.wac.wts-ye.online",
            email="c@wac.wts-ye.online",
            known_user_id="cl-1",
            rate_limit_key="k-known",
        )
        self.assertEqual(unknown["message"], known["message"])
        self.assertNotIn("raw_token", unknown)

        # Cross-host rejected
        with self.assertRaises(ServiceError) as ctx_host:
            media_svc.confirm_password_reset(
                self.tenant_db,
                tenant_id="t-wac",
                host="other.wts-ye.online",
                raw_token=known["raw_token"],
                new_password="ResetStrong!999",
            )
        self.assertEqual(ctx_host.exception.status_code, 403)

        # Valid confirm works once
        ok = media_svc.confirm_password_reset(
            self.tenant_db,
            tenant_id="t-wac",
            host="c-who.wac.wts-ye.online",
            raw_token=known["raw_token"],
            new_password="ResetStrong!999",
        )
        self.assertTrue(ok["ok"])

        # Replay blocked with 409
        with self.assertRaises(ServiceError) as ctx_replay:
            media_svc.confirm_password_reset(
                self.tenant_db,
                tenant_id="t-wac",
                host="c-who.wac.wts-ye.online",
                raw_token=known["raw_token"],
                new_password="AnotherStrong!888",
            )
        self.assertEqual(ctx_replay.exception.status_code, 409)

        # Expired token blocked with 410
        exp_req = media_svc.request_password_reset(
            self.tenant_db,
            tenant_id="t-wac",
            host="c-who.wac.wts-ye.online",
            email="c@wac.wts-ye.online",
            known_user_id="cl-1",
            rate_limit_key="k-exp",
        )
        past = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
        self.tenant_db.execute(
            "UPDATE password_reset_tokens SET expires_at = :exp WHERE id = :tid",
            {"exp": past, "tid": exp_req["reset_token_id"]},
        )
        with self.assertRaises(ServiceError) as ctx_exp:
            media_svc.confirm_password_reset(
                self.tenant_db,
                tenant_id="t-wac",
                host="c-who.wac.wts-ye.online",
                raw_token=exp_req["raw_token"],
                new_password="ExpiredStrong!111",
            )
        self.assertEqual(ctx_exp.exception.status_code, 410)

        # Rate limit triggers 429 on 6th call
        for _ in range(media_svc.RESET_RATE_LIMIT_MAX):
            media_svc.request_password_reset(
                self.tenant_db,
                tenant_id="t-wac",
                host="c-who.wac.wts-ye.online",
                email="spam@wts-ye.online",
                known_user_id=None,
                rate_limit_key="k-spam",
            )
        with self.assertRaises(ServiceError) as ctx_rl:
            media_svc.request_password_reset(
                self.tenant_db,
                tenant_id="t-wac",
                host="c-who.wac.wts-ye.online",
                email="spam@wts-ye.online",
                known_user_id=None,
                rate_limit_key="k-spam",
            )
        self.assertEqual(ctx_rl.exception.status_code, 429)


if __name__ == "__main__":
    unittest.main()
