import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseWtsHost } from './portalInvites';

describe('Phase 9 (Revision): Neutral Apex Landing, Generic Vendor Isolation & Zero Operator UI', () => {
  it('classifies apex, vendor_tenant, party_portal, preview, and rejected hosts without platform_admin', () => {
    assert.equal(parseWtsHost('wts-ye.online').hostClass, 'apex');
    assert.equal(parseWtsHost('www.wts-ye.online').hostClass, 'apex');
    assert.equal(parseWtsHost('wac.wts-ye.online').hostClass, 'vendor_tenant');
    assert.equal(parseWtsHost('wac.wts-ye.online').tenantSlug, 'wac');
    assert.equal(parseWtsHost('acme.wts-ye.online').hostClass, 'vendor_tenant');
    assert.equal(parseWtsHost('acme.wts-ye.online').tenantSlug, 'acme');
    // admin. and ops. are NOT special platform_admin hosts anymore
    assert.equal(parseWtsHost('admin.wts-ye.online').hostClass, 'vendor_tenant');
    assert.equal(parseWtsHost('ops.wts-ye.online').hostClass, 'vendor_tenant');
    assert.equal(parseWtsHost('c-who.wac.wts-ye.online').hostClass, 'party_portal');
    assert.equal(parseWtsHost('s-fleet1.acme.wts-ye.online').hostClass, 'party_portal');
    assert.equal(
      parseWtsHost('localhost', 'wts-ye.online', { allowPreviewHosts: true }).hostClass,
      'preview',
    );
    assert.equal(
      parseWtsHost('ais-dev-abc123.europe-west2.run.app', 'wts-ye.online', {
        allowPreviewHosts: true,
      }).hostClass,
      'preview',
    );
    assert.equal(
      parseWtsHost('evil.example.com', 'wts-ye.online', { allowPreviewHosts: true }).hostClass,
      'rejected',
    );
    assert.equal(
      parseWtsHost('ais-dev-abc123.europe-west2.run.app', 'wts-ye.online', {
        appEnv: 'production',
      }).hostClass,
      'rejected',
    );
  });

  it('keeps LandingPage.tsx apex branch free of WAC, partner links, demo, LRPS, and operator sign-in', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/LandingPage.tsx'),
      'utf8',
    );
    const splitMarker = '// B. STANDALONE VENDOR SUBDOMAIN';
    const splitIdx = src.indexOf(splitMarker);
    assert.ok(splitIdx > 0, 'Expected standalone tenant branch marker in LandingPage.tsx');
    const apexBranch = src.slice(0, splitIdx);

    assert.equal(/\bwac\b/i.test(apexBranch), false, 'Found WAC reference in apex branch');
    assert.equal(/c-wac\./i.test(apexBranch), false, 'Found c-wac.* link in apex branch');
    assert.equal(/s-wac\./i.test(apexBranch), false, 'Found s-wac.* link in apex branch');
    assert.equal(/src-wac\./i.test(apexBranch), false, 'Found src-wac.* link in apex branch');
    assert.equal(/b-wac\./i.test(apexBranch), false, 'Found b-wac.* link in apex branch');
    assert.equal(/LRPS-9176019/i.test(apexBranch), false, 'Found LRPS-9176019 in apex branch');
    assert.equal(/demo\.wts-ye\.online/i.test(apexBranch), false, 'Found demo.wts-ye.online in apex branch');
    assert.equal(/Platform Operator/i.test(src), false, 'Found Platform Operator UI in LandingPage.tsx');
    assert.equal(/onOpenPlatformOperator/i.test(src), false, 'Found onOpenPlatformOperator prop');

    // Bilingual neutral apex keys present
    assert.match(apexBranch, /apex\.registerCta/);
    assert.match(apexBranch, /apex\.lookupButton/);
    assert.match(apexBranch, /LanguageSwitcher/);
  });

  it('removes admin.wts-ye.online, ops.wts-ye.online, and PlatformOperatorConsole from app source and nginx', () => {
    const filesToCheck = [
      'src/App.tsx',
      'src/utils/portalInvites.ts',
      'src/components/LandingPage.tsx',
      'backend/auth.py',
      'backend/tenant_manager.py',
      'deploy/nginx.conf',
      'DEPLOYMENT.md',
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(content.includes('admin.wts-ye.online'), false, `${rel} contains admin.wts-ye.online`);
      assert.equal(content.includes('ops.wts-ye.online'), false, `${rel} contains ops.wts-ye.online`);
      assert.equal(content.includes('PLATFORM_ADMIN_SUBDOMAINS'), false, `${rel} contains PLATFORM_ADMIN_SUBDOMAINS`);
      assert.equal(content.includes('PlatformOperatorConsole'), false, `${rel} contains PlatformOperatorConsole`);
      assert.equal(content.includes('Platform Operator'), false, `${rel} contains Platform Operator`);
    }
    assert.equal(
      fs.existsSync(path.resolve(process.cwd(), 'src/components/PlatformOperatorConsole.tsx')),
      false,
    );
  });

  it('removes hardcoded /assets/wac_logo.png fallback from tenantTheme.ts, index.html, and App.tsx', () => {
    for (const rel of ['src/services/tenantTheme.ts', 'index.html', 'src/App.tsx']) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(src.includes('/assets/wac_logo.png'), false, `${rel} still references /assets/wac_logo.png`);
    }
  });

  it('splits nginx.conf into apex and wildcard tenant server blocks without admin host', () => {
    const nginxSrc = fs.readFileSync(path.resolve(process.cwd(), 'deploy/nginx.conf'), 'utf8');
    assert.match(nginxSrc, /server_name\s+wts-ye\.online\s+www\.wts-ye\.online;/);
    assert.match(nginxSrc, /server_name\s+vendor\.wts-ye\.online\s+\*\.vendor\.wts-ye\.online\s+\*\.wts-ye\.online/);
    assert.equal(nginxSrc.includes('admin.wts-ye.online'), false);
    assert.equal(nginxSrc.includes('wac.wts-ye.online'), false);
  });
});
