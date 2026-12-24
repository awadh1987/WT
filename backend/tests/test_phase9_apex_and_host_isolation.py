"""
Phase 9 (Revision) verification:
- Zero `platform_admin` classification, `admin.wts-ye.online` / `ops.wts-ye.online` special-case routes,
  or `super_admin` host role inference.
- Neutral apex (`wts-ye.online` / `www.wts-ye.online`) returns None slug.
- Approved vendor tenants (`wac.wts-ye.online`, `acme.wts-ye.online`) are handled generically via
  `<slug>.wts-ye.online`.
- Strict production mode rejects preview/loopback/unapproved hosts.
- Cross-tenant token replay fails closed with HTTP 403.
"""

from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import auth
from db_adapter import ServiceError
from tenant_manager import resolve_slug_from_host


class TestPhase9ApexAndHostIsolation(unittest.TestCase):
    def test_classify_host_surface_has_no_platform_admin_special_case(self) -> None:
        self.assertEqual(auth.classify_host_surface("wts-ye.online"), "apex")
        self.assertEqual(auth.classify_host_surface("www.wts-ye.online"), "apex")
        self.assertEqual(auth.classify_host_surface("wac.wts-ye.online"), "vendor_tenant")
        self.assertEqual(auth.classify_host_surface("acme.wts-ye.online"), "vendor_tenant")
        self.assertEqual(auth.classify_host_surface("wac.vendor.wts-ye.online"), "vendor_tenant")
        self.assertEqual(auth.classify_host_surface("admin.wts-ye.online"), "vendor_tenant")
        self.assertEqual(auth.classify_host_surface("ops.wts-ye.online"), "vendor_tenant")
        self.assertEqual(auth.classify_host_surface("c-who.wac.wts-ye.online"), "party_portal")
        self.assertEqual(auth.classify_host_surface("s-fleet1.acme.wts-ye.online"), "party_portal")
        self.assertEqual(auth.classify_host_surface("src-well9.acme.wts-ye.online"), "party_portal")
        self.assertEqual(auth.classify_host_surface("b-clinic2.acme.wts-ye.online"), "party_portal")
        self.assertEqual(auth.classify_host_surface("localhost", allow_preview_hosts=True), "preview")
        self.assertEqual(
            auth.classify_host_surface(
                "ais-dev-abc123.europe-west2.run.app",
                allow_preview_hosts=True,
            ),
            "preview",
        )
        self.assertEqual(auth.classify_host_surface("evil.example.com"), "rejected")

    def test_strict_production_rejects_preview_and_loopback_hosts(self) -> None:
        self.assertEqual(
            auth.classify_host_surface(
                "ais-dev-abc123.europe-west2.run.app",
                app_env="production",
                allow_preview_hosts=False,
            ),
            "rejected",
        )
        self.assertEqual(
            auth.classify_host_surface("localhost", app_env="production", allow_preview_hosts=False),
            "rejected",
        )
        self.assertEqual(
            auth.classify_host_surface("acme.wts-ye.online", app_env="production", allow_preview_hosts=False),
            "vendor_tenant",
        )

    def test_resolve_slug_returns_none_for_apex_and_generic_slug_for_tenants(self) -> None:
        self.assertIsNone(resolve_slug_from_host("wts-ye.online"))
        self.assertIsNone(resolve_slug_from_host("www.wts-ye.online"))
        self.assertEqual(resolve_slug_from_host("wac.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("acme.wts-ye.online"), "acme")
        self.assertEqual(resolve_slug_from_host("c-who.wac.wts-ye.online"), "wac")
        self.assertEqual(resolve_slug_from_host("b-site1.acme.wts-ye.online"), "acme")

    def test_infer_portal_role_never_maps_any_host_to_super_admin(self) -> None:
        self.assertIsNone(auth.infer_portal_role_from_host("admin.wts-ye.online"))
        self.assertIsNone(auth.infer_portal_role_from_host("ops.wts-ye.online"))
        self.assertIsNone(auth.infer_portal_role_from_host("admin.localhost"))
        self.assertIsNone(auth.infer_portal_role_from_host("wts-ye.online"))
        self.assertIsNone(auth.infer_portal_role_from_host("wac.wts-ye.online"))
        self.assertEqual(auth.infer_portal_role_from_host("c-who.wac.wts-ye.online"), "client_portal")

    def test_cross_tenant_token_replay_returns_403(self) -> None:
        vendor_token = auth.create_host_bound_token(
            user_id="usr-acme-1",
            email="admin@acme.wts-ye.online",
            full_name="Acme Admin",
            role="vendor_admin",
            tenant_id="tenant-acme",
            tenant_slug="acme",
            host="acme.wts-ye.online",
        )
        claims = auth.decode_host_bound_token(vendor_token)

        # Valid on issuing host & tenant
        auth.verify_host_and_tenant_binding(
            claims,
            incoming_host="acme.wts-ye.online",
            tenant_id="tenant-acme",
        )

        # Replay on sibling tenant host -> HTTP 403
        with self.assertRaises(ServiceError) as ctx_host:
            auth.verify_host_and_tenant_binding(
                claims,
                incoming_host="wac.wts-ye.online",
                tenant_id="tenant-wac",
            )
        self.assertEqual(ctx_host.exception.status_code, 403)

        # Same host but mismatched tenant_id -> HTTP 403
        with self.assertRaises(ServiceError) as ctx_tenant:
            auth.verify_host_and_tenant_binding(
                claims,
                incoming_host="acme.wts-ye.online",
                tenant_id="tenant-wac",
            )
        self.assertEqual(ctx_tenant.exception.status_code, 403)

        # Vendor token cannot impersonate partner subdomain -> HTTP 403
        with self.assertRaises(ServiceError) as ctx_role:
            auth.verify_host_and_tenant_binding(
                {**claims, "host": "c-who.acme.wts-ye.online"},
                incoming_host="c-who.acme.wts-ye.online",
                tenant_id="tenant-acme",
            )
        self.assertEqual(ctx_role.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
