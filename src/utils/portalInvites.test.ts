import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  acceptPortalInvite,
  buildPortalSubdomain,
  createPortalInvite,
  isPreviewModeAllowed,
  isWalkthroughEnabled,
  listVisibleInvites,
  parseInviteRouteFromLocation,
  parseWtsHost,
  redeemPortalInvite,
  resendPortalInvite,
  resolvePortalSelectionRoute,
  revokePortalInvite,
} from './portalInvites';

describe('Phase 7: Domain Hierarchy, Home Lock & Hidden Portal Invites', () => {
  it('keeps walkthrough switcher disabled by default and in production', () => {
    assert.equal(isWalkthroughEnabled({ DEV: false, VITE_ENABLE_PORTAL_WALKTHROUGH: 'true' }), false);
    assert.equal(isWalkthroughEnabled({ DEV: true, VITE_ENABLE_PORTAL_WALKTHROUGH: 'false' }), false);
    assert.equal(isWalkthroughEnabled({ DEV: true, VITE_ENABLE_PORTAL_WALKTHROUGH: undefined }), false);
    assert.equal(isWalkthroughEnabled({ DEV: true, VITE_ENABLE_PORTAL_WALKTHROUGH: 'true' }), true);
  });

  it('parses wts-ye.online hierarchy and rejects unapproved hosts fail-closed', () => {
    assert.equal(parseWtsHost('wts-ye.online').isRoot, true);
    assert.equal(parseWtsHost('www.wts-ye.online').isRoot, true);

    const vendor = parseWtsHost('wac.vendor.wts-ye.online');
    assert.equal(vendor.valid, true);
    assert.equal(vendor.tenantSlug, 'wac');
    assert.equal(vendor.requiredRole, 'vendor_admin');
    assert.equal(vendor.hostPolicy, 'wts_hierarchy');

    const client = parseWtsHost('c-wac.wts-ye.online');
    assert.equal(client.valid, true);
    assert.equal(client.tenantSlug, 'wac');
    assert.equal(client.requiredRole, 'client_portal');

    const sub = parseWtsHost('s-wac.wts-ye.online');
    assert.equal(sub.requiredRole, 'subcontractor_portal');

    const src = parseWtsHost('src-wac.wts-ye.online');
    assert.equal(src.requiredRole, 'water_source_portal');

    const ben = parseWtsHost('b-wac.wts-ye.online');
    assert.equal(ben.requiredRole, 'beneficiary_portal');

    assert.equal(parseWtsHost('evil.example.com').valid, false);
    assert.equal(parseWtsHost('wac.unapproved-legacy.example').valid, false);
    assert.equal(parseWtsHost('attacker.run.app', 'wts-ye.online', { allowPreviewHosts: true }).valid, false);
    assert.equal(buildPortalSubdomain('wac', 'client_portal'), 'c-wac.wts-ye.online');
    assert.equal(buildPortalSubdomain('wac', 'vendor_admin'), 'wac.vendor.wts-ye.online');
  });

  it('allows AI Studio sandbox preview hosts only outside strict production mode', () => {
    const devPreviewHost = 'ais-dev-mtvverk4smjsc4saumgkts-925737662787.europe-west2.run.app';
    const sharedPreviewHost = 'ais-pre-mtvverk4smjsc4saumgkts-925737662787.europe-west2.run.app';

    // Allowed in dev / preview mode
    assert.equal(isPreviewModeAllowed({ DEV: true, hostname: devPreviewHost }), true);
    assert.equal(isPreviewModeAllowed({ DEV: false, hostname: sharedPreviewHost }), true);

    const allowedDev = parseWtsHost(devPreviewHost, 'wts-ye.online', { allowPreviewHosts: true });
    assert.equal(allowedDev.valid, true);
    assert.equal(allowedDev.isPreviewHost, true);
    assert.equal(allowedDev.hostPolicy, 'preview_allowlist');

    const allowedShared = parseWtsHost(sharedPreviewHost, 'wts-ye.online', { allowPreviewHosts: true });
    assert.equal(allowedShared.valid, true);
    assert.equal(allowedShared.isPreviewHost, true);

    // Rejected in strict production mode (even for AI Studio pattern & loopback)
    assert.equal(isPreviewModeAllowed({ DEV: false, VITE_APP_ENV: 'production', hostname: devPreviewHost }), false);
    assert.equal(parseWtsHost(devPreviewHost, 'wts-ye.online', { appEnv: 'production' }).valid, false);
    assert.equal(parseWtsHost('localhost', 'wts-ye.online', { appEnv: 'production' }).valid, false);
    assert.equal(parseWtsHost('wac.wts-ye.online', 'wts-ye.online', { appEnv: 'production' }).valid, true);

    // Explicit env allowlist supports custom preview suffixes, still blocks unrelated hosts
    const explicitAllowed = parseWtsHost('staging.my-preview.dev', 'wts-ye.online', {
      allowedPreviewHosts: ['.my-preview.dev'],
    });
    assert.equal(explicitAllowed.valid, true);
    assert.equal(explicitAllowed.isPreviewHost, true);
    assert.equal(
      parseWtsHost('evil.other-domain.dev', 'wts-ye.online', { allowedPreviewHosts: ['.my-preview.dev'] }).valid,
      false,
    );
  });

  it('supports full hidden invite lifecycle with expiry, revoke, single-use replay & audit logs', () => {
    const baseMs = Date.UTC(2026, 11, 24, 12, 0, 0);

    const created = createPortalInvite({
      tenantId: 't-1',
      tenantSlug: 'wac',
      actorRole: 'vendor_admin',
      portalRole: 'client_portal',
      clientId: 'cl-1',
      label: 'Client Focal Point',
      ttlHours: 2,
      singleUse: true,
      nowMs: baseMs,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.invite.targetHost, 'c-wac.wts-ye.online');
    assert.equal(created.audit.action, 'invite.created');

    // Mismatched host rejected
    const wrongHost = redeemPortalInvite({
      invites: [created.invite],
      tenantId: 't-1',
      incomingHost: 's-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: created.invite.rawToken!,
      nowMs: baseMs + 1000,
    });
    assert.equal(wrongHost.ok, false);
    assert.equal(wrongHost.audit.action, 'invite.rejected');

    // Valid redemption succeeds
    const redeemed = redeemPortalInvite({
      invites: [created.invite],
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: created.invite.rawToken!,
      nowMs: baseMs + 2000,
    });
    assert.equal(redeemed.ok, true);
    assert.equal(redeemed.audit.action, 'invite.redeemed');

    // Single-use replay fails
    const replay = redeemPortalInvite({
      invites: redeemed.invites,
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: created.invite.rawToken!,
      nowMs: baseMs + 3000,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.audit.action, 'invite.rejected');

    // Expiry check
    const expired = redeemPortalInvite({
      invites: [created.invite],
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: created.invite.rawToken!,
      nowMs: baseMs + 3 * 3600 * 1000,
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.audit.action, 'invite.rejected');

    // Revocation check
    const revoked = revokePortalInvite({
      invites: [created.invite],
      inviteId: created.invite.id,
      tenantId: 't-1',
      actorRole: 'vendor_admin',
      nowMs: baseMs + 5000,
    });
    assert.equal(revoked.ok, true);
    if (!revoked.ok) return;
    assert.equal(revoked.audit.action, 'invite.revoked');

    const afterRevoke = redeemPortalInvite({
      invites: revoked.invites,
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: created.invite.rawToken!,
      nowMs: baseMs + 6000,
    });
    assert.equal(afterRevoke.ok, false);
  });

  it('enforces client_portal invite scoping to own beneficiary facilities only', () => {
    const benOk = createPortalInvite({
      tenantId: 't-1',
      tenantSlug: 'wac',
      actorRole: 'client_portal',
      actorClientId: 'cl-1',
      portalRole: 'beneficiary_portal',
      clientId: 'cl-1',
      beneficiaryId: 101,
      label: 'Site Receipt',
    });
    assert.equal(benOk.ok, true);

    const subDenied = createPortalInvite({
      tenantId: 't-1',
      tenantSlug: 'wac',
      actorRole: 'client_portal',
      actorClientId: 'cl-1',
      portalRole: 'subcontractor_portal',
      subcontractorId: 'sub-1',
      label: 'Denied',
    });
    assert.equal(subDenied.ok, false);

    if (benOk.ok) {
      assert.equal(listVisibleInvites([benOk.invite], 'client_portal', 'cl-1').length, 1);
      assert.equal(listVisibleInvites([benOk.invite], 'client_portal', 'cl-2').length, 0);
      assert.equal(listVisibleInvites([benOk.invite], 'subcontractor_portal').length, 0);
    }
  });

  it('parses path, dual-param query, and compact ?invite=<token> routes', () => {
    const fromPath = parseInviteRouteFromLocation('/invite/beneficiary_portal/abc123', '');
    assert.deepEqual(fromPath, { portalRole: 'beneficiary_portal', token: 'abc123' });

    const fromQuery = parseInviteRouteFromLocation('/', '?invite=client_portal&token=xyz789');
    assert.deepEqual(fromQuery, { portalRole: 'client_portal', token: 'xyz789' });

    // Compact ?invite=<signed-jwt> auto-detects portal_role from JWT payload when present
    const payloadB64 = Buffer.from(JSON.stringify({ portal_role: 'subcontractor_portal' })).toString('base64url');
    const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${payloadB64}.sig123`;
    const fromCompact = parseInviteRouteFromLocation('/', `?invite=${fakeJwt}`);
    assert.deepEqual(fromCompact, { portalRole: 'subcontractor_portal', token: fakeJwt });

    assert.equal(parseInviteRouteFromLocation('/invite/vendor_admin/nope', ''), null);
    assert.equal(parseInviteRouteFromLocation('/', '?invite=vendor_admin'), null);
  });

  it('restores the 5-card portal selector in LandingPage.tsx without unauthenticated bypass', () => {
    const src = readFileSync('src/components/LandingPage.tsx', 'utf8');
    // All 5 portal cards present with host-bound session indicator and invite acceptance tab
    assert.equal(src.includes("role: 'vendor_admin'"), true);
    assert.equal(src.includes("role: 'water_source_portal'"), true);
    assert.equal(src.includes("role: 'subcontractor_portal'"), true);
    assert.equal(src.includes("role: 'client_portal'"), true);
    assert.equal(src.includes("role: 'beneficiary_portal'"), true);
    assert.equal(src.includes('data-portal-card='), true);
    assert.equal(src.includes('onAcceptInvite'), true);
    assert.equal(src.includes('portalSelector.hostBoundBadge'), true);
    // Auth gate preserved: never directly calls unauthenticated external portal entry
    assert.equal(src.includes("onEnterPortal('client_portal')"), false);
    assert.equal(src.includes("onEnterPortal('subcontractor_portal')"), false);
    assert.equal(src.includes("onEnterPortal('water_source_portal')"), false);
    assert.equal(src.includes("onEnterPortal('beneficiary_portal')"), false);
    assert.equal(src.includes('allowDemoBypass && !strictAuth'), true);
  });

  it('routes 5-portal selection with host-bound and cross-tenant guards', () => {
    const vendorOk = resolvePortalSelectionRoute({
      selectedPortal: 'vendor_admin',
      tenantSlug: 'wac',
      incomingHost: 'wac.wts-ye.online',
    });
    assert.equal(vendorOk.allowed, true);
    assert.equal(vendorOk.mode, 'standard_login');
    assert.equal(vendorOk.expectedHost, 'wac.vendor.wts-ye.online');

    const clientOk = resolvePortalSelectionRoute({
      selectedPortal: 'client_portal',
      tenantSlug: 'wac',
      incomingHost: 'wac.wts-ye.online',
    });
    assert.equal(clientOk.allowed, true);
    assert.equal(clientOk.mode, 'invite_or_login');
    assert.equal(clientOk.expectedHost, 'c-wac.wts-ye.online');

    const hostMismatch = resolvePortalSelectionRoute({
      selectedPortal: 'subcontractor_portal',
      tenantSlug: 'wac',
      incomingHost: 'c-wac.wts-ye.online',
    });
    assert.equal(hostMismatch.allowed, false);
    assert.equal(hostMismatch.mode, 'blocked_host_mismatch');

    const crossTenant = resolvePortalSelectionRoute({
      selectedPortal: 'vendor_admin',
      tenantSlug: 'wac',
      incomingHost: 'other.wts-ye.online',
    });
    assert.equal(crossTenant.allowed, false);
    assert.equal(crossTenant.mode, 'blocked_host_mismatch');
  });

  it('handles resend token rotation, domain binding, and first-login password + MFA acceptance', () => {
    const baseMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const created = createPortalInvite({
      tenantId: 't-1',
      tenantSlug: 'wac',
      actorRole: 'vendor_admin',
      portalRole: 'client_portal',
      clientId: 'cl-1',
      label: 'WHO Focal Point',
      emailDomain: 'who.int',
      requireMfa: true,
      ttlHours: 12,
      singleUse: true,
      nowMs: baseMs,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const originalToken = created.invite.rawToken!;

    // Resend rotates token & invalidates old token
    const resent = resendPortalInvite({
      invites: [created.invite],
      inviteId: created.invite.id,
      tenantId: 't-1',
      actorRole: 'vendor_admin',
      ttlHours: 48,
      nowMs: baseMs + 60_000,
    });
    assert.equal(resent.ok, true);
    if (!resent.ok) return;
    assert.equal(resent.invite.resendCount, 1);
    assert.notEqual(resent.invite.rawToken, originalToken);

    // Wrong domain rejected
    const wrongDomain = acceptPortalInvite({
      invites: resent.invites,
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: resent.invite.rawToken!,
      fullName: 'External User',
      email: 'user@gmail.com',
      password: 'StrongPassword!2026',
      enableMfa: true,
      mfaCode: '123456',
      nowMs: baseMs + 120_000,
    });
    assert.equal(wrongDomain.ok, false);

    // Missing MFA when requireMfa=true rejected
    const missingMfa = acceptPortalInvite({
      invites: resent.invites,
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: resent.invite.rawToken!,
      fullName: 'WHO Focal',
      email: 'wash@who.int',
      password: 'StrongPassword!2026',
      enableMfa: false,
      nowMs: baseMs + 120_000,
    });
    assert.equal(missingMfa.ok, false);

    // Valid accept succeeds and transitions invite to redeemed
    const accepted = acceptPortalInvite({
      invites: resent.invites,
      tenantId: 't-1',
      incomingHost: 'c-wac.wts-ye.online',
      portalRole: 'client_portal',
      rawToken: resent.invite.rawToken!,
      fullName: 'WHO Focal',
      email: 'wash@who.int',
      password: 'StrongPassword!2026',
      enableMfa: true,
      mfaCode: '654321',
      nowMs: baseMs + 120_000,
    });
    assert.equal(accepted.ok, true);
    if (!accepted.ok) return;
    assert.equal(accepted.matched.status, 'redeemed');
    assert.equal(accepted.registeredUser.mfaEnabled, true);
    assert.equal(accepted.audit.action, 'invite.accepted');

    // Resend on already-redeemed invite fails
    const resendRedeemed = resendPortalInvite({
      invites: accepted.invites,
      inviteId: created.invite.id,
      tenantId: 't-1',
      actorRole: 'vendor_admin',
      nowMs: baseMs + 180_000,
    });
    assert.equal(resendRedeemed.ok, false);
  });
});
