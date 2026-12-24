import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isStrictAuthRequired } from './authService';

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
});
