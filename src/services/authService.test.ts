import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  getPortalAuthCardMeta,
  isStrictAuthRequired,
  localizeAuthError,
  mapBackendAuditLog,
  mapBackendInvite,
  mapBackendUser,
  resolveTabAfterPortalSwitch,
} from './authService';
import { TRANSLATIONS } from '../i18n/translations';

describe('Strict Frontend Authentication Gate', () => {
  it('enforces strict auth in production builds and on wts-ye.online subdomains', () => {
    assert.equal(isStrictAuthRequired({ DEV: false, hostname: 'wac.wts-ye.online' }), true);
    assert.equal(isStrictAuthRequired({ DEV: false, hostname: 'wts-ye.online' }), true);
    assert.equal(
      isStrictAuthRequired({ DEV: false, VITE_APP_ENV: 'production', hostname: 'localhost' }),
      true,
    );
    assert.equal(
      isStrictAuthRequired({ DEV: true, VITE_APP_ENV: 'production', hostname: 'wac.wts-ye.online' }),
      true,
    );
  });

  it('App.tsx gates tenant dashboards on authenticated backend session and disables production autostart', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /fetchCurrentSession/);
    assert.match(appSrc, /loginWithCredentials/);
    assert.match(appSrc, /logoutSession/);
    assert.match(appSrc, /INITIAL_STRICT_AUTH && !authSession/);
    assert.match(appSrc, /if \(INITIAL_STRICT_AUTH \|\| !SHOW_WALKTHROUGH\)\s*\{\s*return null;/);
  });

  it('LandingPage.tsx requires real email/password credentials on tenant login screen', () => {
    const landingSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/LandingPage.tsx'),
      'utf8',
    );
    assert.match(landingSrc, /id="vendor-login-email"/);
    assert.match(landingSrc, /id="vendor-login-password"/);
    assert.match(landingSrc, /onVendorLogin/);
    assert.match(landingSrc, /allowDemoBypass && !strictAuth/);
  });

  it('hard-removes Billing Gate toggles, Tenant Provisioner, Schema Explorer, and raw DB names from Tenant Admin', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const billingSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AdminBrandingAndBilling.tsx'),
      'utf8',
    );
    // SuperAdminConsole is code-split via React.lazy under the apex-only /super-admin route
    assert.match(appSrc, /const SuperAdminConsole = lazy\(/);
    // ProvisionerConsole and SchemaExplorer are completely absent from App.tsx
    assert.equal(appSrc.includes('ProvisionerConsole'), false);
    assert.equal(appSrc.includes('SchemaExplorer'), false);
    assert.equal(appSrc.includes("id: 'provisioner'"), false);
    assert.equal(appSrc.includes("id: 'schema'"), false);
    assert.equal(appSrc.includes('tenant_{activeTenant.info.slug'), false);
    // Billing page has no HTTP 402 simulation toggles and no raw DB/table identifiers
    assert.equal(billingSrc.includes('allowBillingGateSimulation'), false);
    assert.equal(billingSrc.includes('Test HTTP 402'), false);
    assert.equal(billingSrc.includes('wac_platform_master'), false);
    assert.equal(billingSrc.includes('Isolated inside tenant_'), false);
    assert.match(billingSrc, /dir="ltr"/);
    assert.match(billingSrc, /role="progressbar"/);
  });

  it('localizes 401/403/409/500, MFA, suspended, and portal mismatch auth errors in EN and AR', () => {
    assert.match(localizeAuthError(401, 'MFA verification code required.', 'en'), /6-digit MFA/i);
    assert.match(localizeAuthError(401, 'MFA verification code required.', 'ar'), /المصادقة الثنائية/);
    assert.match(localizeAuthError(403, 'Portal access denied', 'ar'), /دور هذا الحساب/);
    assert.match(localizeAuthError(403, 'Account is suspended.', 'ar'), /موقوف/);
    assert.match(localizeAuthError(409, 'User already exists', 'ar'), /مسبقاً/);
    assert.match(localizeAuthError(500, undefined, 'ar'), /خطأ مؤقت/);
  });

  it('maps backend snake_case user, invite, and audit payloads cleanly to frontend models', () => {
    const user = mapBackendUser({
      id: 'u-1',
      email: 'focal@who.int',
      full_name: 'Dr. WHO',
      role: 'client_portal',
      org_name: 'WHO',
      client_id: 'cl-1',
      is_active: true,
      status: 'active',
      must_change_password: true,
      require_mfa: true,
      mfa_enabled: false,
      session_version: 3,
      scope_label: 'WHO — WHO Yemen',
    });
    assert.equal(user.mustChangePassword, true);
    assert.equal(user.requireMfa, true);
    assert.equal(user.sessionVersion, 3);
    assert.equal(user.scopeLabel, 'WHO — WHO Yemen');

    const inv = mapBackendInvite(
      {
        id: 'inv-1',
        tenant_id: 't-1',
        portal_role: 'client_portal',
        label: 'WHO Invite',
        target_host: 'c-wac.wts-ye.online',
        invite_token: 'tok123',
        query_invite_url: 'https://wac.wts-ye.online/?invite=tok123',
        require_mfa: true,
        use_count: 0,
        max_uses: 1,
        status: 'active',
        expires_at: '2026-12-30T00:00:00Z',
      },
      'https://wac.wts-ye.online',
    );
    assert.equal(inv.portalRole, 'client_portal');
    assert.equal(inv.queryInviteUrl, 'https://wac.wts-ye.online/?invite=tok123');
    assert.equal(inv.requireMfa, true);

    const log = mapBackendAuditLog({
      id: 'l-1',
      tenant_id: 't-1',
      actor_role: 'vendor_admin',
      action: 'user.sessions_revoked',
      resource_type: 'user',
      resource_id: 'u-1',
      outcome: 'allowed',
      created_at: '2026-12-25T16:00:00Z',
    });
    assert.equal(log.action, 'user.sessions_revoked');
    assert.equal(log.outcome, 'allowed');
  });

  it('wires Forgot Password, ?invite= inspect preview, forced password change, and TOTP MFA', () => {
    const landingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/LandingPage.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const drawerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ProfileSecurityDrawer.tsx'), 'utf8');
    assert.match(landingSrc, /onForgotPassword/);
    assert.match(landingSrc, /onResetPassword/);
    assert.match(landingSrc, /auth\.invitePreviewTitle/);
    assert.match(appSrc, /authSession\?\.mustChangePassword/);
    assert.match(appSrc, /changePasswordOnBackend/);
    assert.match(drawerSrc, /\/api\/auth\/change-password/);
    assert.match(drawerSrc, /sign_out_other_devices/);
    assert.match(drawerSrc, /setupTotpMfaOnBackend/);
  });

  it('binds all 5 portal cards dynamically to distinct auth card titles/tabs and closes Vendor Admin to self-registration', () => {
    const vendorMeta = getPortalAuthCardMeta('vendor_admin');
    assert.equal(vendorMeta.allowSelfRegister, false);
    assert.deepEqual(vendorMeta.allowedTabs, ['login', 'invite']);
    assert.equal(resolveTabAfterPortalSwitch('vendor_admin', 'register'), 'login');
    assert.equal(resolveTabAfterPortalSwitch('vendor_admin', 'invite'), 'invite');

    const partnerRoles = [
      'water_source_portal',
      'subcontractor_portal',
      'client_portal',
      'beneficiary_portal',
    ] as const;
    const seenTitleKeys = new Set<string>([vendorMeta.signInTitleKey]);
    for (const role of partnerRoles) {
      const meta = getPortalAuthCardMeta(role);
      assert.equal(meta.allowSelfRegister, true);
      assert.deepEqual(meta.allowedTabs, ['login', 'register', 'invite']);
      assert.equal(resolveTabAfterPortalSwitch(role, 'register'), 'register');
      seenTitleKeys.add(meta.signInTitleKey);
    }
    assert.equal(seenTitleKeys.size, 5, 'All 5 portals must have distinct auth card title keys');

    const landingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/LandingPage.tsx'), 'utf8');
    assert.match(landingSrc, /getPortalAuthCardMeta\(selectedPortal\)/);
    assert.match(landingSrc, /portalAuth\.howItWorksTitle/);
    assert.match(landingSrc, /onPartnerRegister/);
    assert.equal(landingSrc.includes("t('vendorHome.inviteTitle')"), false);
  });

  it('mounts PortalAccountPanel in all 5 portals and maintains 100% EN/AR translation parity for auth/account keys', () => {
    const portalFiles = [
      'src/components/VendorControlPlane.tsx',
      'src/components/WaterSourcePortal.tsx',
      'src/components/SubcontractorPortal.tsx',
      'src/components/ClientPortal.tsx',
      'src/components/BeneficiaryPortal.tsx',
    ];
    for (const rel of portalFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.match(content, /PortalAccountPanel/, `${rel} must mount PortalAccountPanel`);
    }

    const enKeys = Object.keys(TRANSLATIONS.en);
    const arKeys = Object.keys(TRANSLATIONS.ar);
    assert.equal(enKeys.length, arKeys.length, 'EN and AR translation tables must have identical key counts');
    for (const key of enKeys) {
      const arVal = (TRANSLATIONS.ar as Record<string, string>)[key];
      assert.ok(arVal && arVal.trim().length > 0, `Missing Arabic translation for key: ${key}`);
    }
  });
});
