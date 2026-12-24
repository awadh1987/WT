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

  it('hides Billing Gate toggles, Tenant Provisioner, and Schema Explorer from tenant vendor_admin in production', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const billingSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AdminBrandingAndBilling.tsx'),
      'utf8',
    );
    assert.match(appSrc, /ALLOW_TENANT_PLATFORM_DEV_TOOLS = !INITIAL_STRICT_AUTH && SHOW_WALKTHROUGH/);
    assert.match(appSrc, /id: 'provisioner'[\s\S]*?platformOnly: true/);
    assert.match(appSrc, /id: 'schema'[\s\S]*?platformOnly: true/);
    assert.match(appSrc, /allowBillingGateSimulation=\{ALLOW_TENANT_PLATFORM_DEV_TOOLS\}/);
    assert.match(billingSrc, /allowBillingGateSimulation = false/);
    assert.match(billingSrc, /Platform-Managed Status/);
  });
});
