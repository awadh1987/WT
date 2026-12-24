import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  RESERVED_VENDOR_SLUGS,
  canVendorSignIn,
  createVendorOnboardingRequest,
  reviewVendorOnboardingRequest,
  validateVendorOnboardingSlug,
} from './vendorOnboarding';
import { parseWtsHost } from './portalInvites';

test('validateVendorOnboardingSlug blocks reserved names, bad syntax, and collisions', () => {
  for (const reserved of ['www', 'admin', 'api', 'vendor', 'wac', 'root']) {
    assert.ok(RESERVED_VENDOR_SLUGS.has(reserved));
    const check = validateVendorOnboardingSlug(reserved, []);
    assert.equal(check.valid, false, `Expected '${reserved}' to be blocked`);
  }

  for (const invalid of ['a', 'bad--slug', '-start', 'end-', 'has space', 'bad!char']) {
    const check = validateVendorOnboardingSlug(invalid, []);
    assert.equal(check.valid, false, `Expected '${invalid}' to be blocked`);
  }

  const collision = validateVendorOnboardingSlug('acme', ['acme']);
  assert.equal(collision.valid, false);

  const ok = validateVendorOnboardingSlug('acme', ['wac', 'demo']);
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized, 'acme');
});

test('createVendorOnboardingRequest queues pending_review and blocks unapproved sign-in', () => {
  const res = createVendorOnboardingRequest({
    orgName: 'Acme Water Logistics LLC',
    slug: 'acme',
    taxId: 'UNGM-842910',
    adminFullName: 'Tariq Mansoor',
    adminEmail: 'admin@acme.example.com',
    invitePreference: 'password',
    adminPassword: 'StrongPassword!2026',
    brandPrimary: '#0F766E',
    brandSecondary: '#0284C7',
    brandAccent: '#D97706',
    existingSlugs: ['wac', 'demo'],
    nowIso: '2026-12-24T00:00:00.000Z',
  });

  assert.equal(res.ok, true);
  assert.equal(res.request.status, 'pending_review');
  assert.equal(res.request.emailVerificationHook, 'queued');
  assert.equal(res.audit.action, 'onboarding.requested');
  assert.equal('adminPassword' in (res.request as unknown as Record<string, unknown>), false);

  // Unapproved vendor cannot sign in
  const blocked = canVendorSignIn('acme', [res.request], []);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason ?? '', /pending_review/);
});

test('approving acme provisions identical isolated 5-portal workspace with zero WAC/WHO bleed', () => {
  const created = createVendorOnboardingRequest({
    orgName: 'Acme Water Logistics LLC',
    slug: 'acme',
    taxId: 'UNGM-842910',
    adminFullName: 'Tariq Mansoor',
    adminEmail: 'admin@acme.example.com',
    invitePreference: 'invite_link',
    bankDetails: {
      bankName: 'Gulf Commercial Bank',
      accountNumber: '100200300',
      currency: 'USD',
    },
    existingSlugs: ['wac', 'demo'],
    nowIso: '2026-12-24T00:00:00.000Z',
  });
  assert.equal(created.ok, true);

  const reviewed = reviewVendorOnboardingRequest({
    request: created.request,
    decision: 'approve',
    reviewer: 'operator@wts-ye.online',
    nowIso: '2026-12-24T00:05:00.000Z',
  });

  assert.equal(reviewed.updated.status, 'provisioned');
  assert.ok(reviewed.provisioned);
  assert.deepEqual(
    reviewed.audits.map((a) => a.action),
    ['onboarding.approved', 'onboarding.provisioned'],
  );

  const { workspace, tenantRecord } = reviewed.provisioned;
  assert.equal(tenantRecord.dbName, 'tenant_acme');
  assert.equal(tenantRecord.subdomain, 'acme.wts-ye.online');
  assert.equal(workspace.clients.length, 0);
  assert.equal(workspace.subcontractors.length, 0);
  assert.equal(workspace.facilities.length, 0);
  assert.equal(workspace.waterSources?.length, 0);
  assert.equal(workspace.fleetTankers?.length, 0);
  assert.equal(workspace.dispatchTrips?.length, 0);
  assert.equal(workspace.portalInvites?.length, 0);
  assert.equal(workspace.users?.[0]?.role, 'vendor_admin');

  const serialized = JSON.stringify(workspace).toLowerCase();
  assert.equal(/\bwac\b/.test(serialized), false, 'Found leftover WAC reference in acme workspace');
  assert.equal(/\bwho\b/.test(serialized), false, 'Found leftover WHO reference in acme workspace');
  assert.equal(/unicef/.test(serialized), false, 'Found leftover UNICEF reference in acme workspace');

  // Now sign-in is allowed
  const allowed = canVendorSignIn('acme', [reviewed.updated], [tenantRecord]);
  assert.equal(allowed.allowed, true);

  // Suspend blocks sign-in again
  const suspended = reviewVendorOnboardingRequest({
    request: reviewed.updated,
    decision: 'suspend',
    reviewer: 'operator@wts-ye.online',
    reason: 'Audit hold',
  });
  const afterSuspend = canVendorSignIn('acme', [suspended.updated], [tenantRecord]);
  assert.equal(afterSuspend.allowed, false);
});

test('parseWtsHost supports both flat and nested party subdomains', () => {
  const flatClient = parseWtsHost('c-wac.wts-ye.online', 'wts-ye.online');
  assert.equal(flatClient.valid, true);
  assert.equal(flatClient.tenantSlug, 'wac');
  assert.equal(flatClient.requiredRole, 'client_portal');

  const nestedClient = parseWtsHost('c-unicef.acme.wts-ye.online', 'wts-ye.online');
  assert.equal(nestedClient.valid, true);
  assert.equal(nestedClient.tenantSlug, 'acme');
  assert.equal(nestedClient.requiredRole, 'client_portal');

  const nestedSub = parseWtsHost('s-fleet1.acme.wts-ye.online', 'wts-ye.online');
  assert.equal(nestedSub.valid, true);
  assert.equal(nestedSub.tenantSlug, 'acme');
  assert.equal(nestedSub.requiredRole, 'subcontractor_portal');

  const nestedSrc = parseWtsHost('src-well9.acme.wts-ye.online', 'wts-ye.online');
  assert.equal(nestedSrc.valid, true);
  assert.equal(nestedSrc.tenantSlug, 'acme');
  assert.equal(nestedSrc.requiredRole, 'water_source_portal');

  const nestedBen = parseWtsHost('b-clinic2.acme.wts-ye.online', 'wts-ye.online');
  assert.equal(nestedBen.valid, true);
  assert.equal(nestedBen.tenantSlug, 'acme');
  assert.equal(nestedBen.requiredRole, 'beneficiary_portal');
});

test('LandingPage stays locked with Register/login CTA, unified modal, trust strip, and no old copy', () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/LandingPage.tsx'),
    'utf8',
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/VendorRegistrationModal.tsx'),
    'utf8',
  );
  const provisionerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ProvisionerConsole.tsx'),
    'utf8',
  );
  const translationsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/i18n/translations.ts'),
    'utf8',
  );
  assert.match(src, /apex\.registerCta/);
  assert.match(translationsSrc, /'apex\.registerCta':\s*'Register\/login'/);
  assert.match(translationsSrc, /'apex\.registerCta':\s*'تسجيل \/ دخول'/);
  assert.equal(translationsSrc.includes('Register New Vendor Workspace'), false);
  assert.equal(translationsSrc.includes('تسجيل مساحة عمل مورد جديد'), false);
  assert.equal(src.includes('Register New Vendor Workspace'), false);
  assert.equal(provisionerSrc.includes('Register New Vendor Workspace'), false);
  // Deduplicated CTA: apex.registerCta appears once in header only
  const registerCtaMatches = src.match(/t\('apex\.registerCta'\)/g) ?? [];
  assert.equal(registerCtaMatches.length, 1);
  // Explicit apex guard: tenant branch never renders registration actions
  assert.match(src, /const isApexHost = hostKey === 'root' \|\| !activeTenant;/);
  const [, tenantBranch = ''] = src.split('// B. STANDALONE VENDOR SUBDOMAIN');
  assert.ok(tenantBranch.length > 0);
  assert.equal(tenantBranch.includes('onOpenVendorRegistration'), false);
  assert.equal(tenantBranch.includes('authModal.tabRegister'), false);
  assert.equal(tenantBranch.includes('apex.registerCta'), false);
  assert.equal(tenantBranch.includes('Register Workspace'), false);
  assert.equal(tenantBranch.includes('Register New Vendor Workspace'), false);
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /hostKey === 'root' && registrationModalOpen/);
  // Unified modal contains both Login (Workspace Redirect) and Register Workspace tabs
  assert.match(modalSrc, /authModal\.tabLogin/);
  assert.match(modalSrc, /authModal\.tabRegister/);
  assert.match(modalSrc, /onLookupVendorWorkspace/);
  // Neutral bilingual trust strip
  assert.match(src, /apex\.trust\.zeroKnowledge/);
  assert.match(src, /apex\.trust\.isolatedDb/);
  assert.match(src, /apex\.trust\.inviteOnly/);
  assert.match(src, /apex\.trust\.bilingual/);
  // No public external partner portal buttons
  assert.equal(src.includes("onEnterPortal('client_portal')"), false);
  assert.equal(src.includes("onEnterPortal('subcontractor_portal')"), false);
  assert.equal(src.includes("onEnterPortal('water_source_portal')"), false);
  assert.equal(src.includes("onEnterPortal('beneficiary_portal')"), false);
});
