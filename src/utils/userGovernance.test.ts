import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  applyUpdatedUserToList,
  canManageUserGovernance,
  resolveScopeOptionsForRole,
  resolveUserScopeLabel,
} from './userGovernance';
import type { TenantUser, TenantWorkspaceData } from '../types/erp';

const SAMPLE_WORKSPACE: Pick<
  TenantWorkspaceData,
  'clients' | 'subcontractors' | 'waterSources' | 'facilities'
> = {
  clients: [
    {
      clientId: 'cl-who',
      tenantId: 't-1',
      clientCode: 'WHO',
      clientName: 'WHO Yemen',
      currency: 'USD',
      defaultFrcMinPpm: 0.2,
      defaultFrcMaxPpm: 0.5,
      status: 'active',
    },
  ],
  subcontractors: [
    {
      subcontractorId: 'sub-1',
      tenantId: 't-1',
      vendorCode: 'SUB-01',
      vendorName: 'Al-Amal Tankers',
      contactPerson: 'Ali',
      phone: '777',
      bankDetails: { bankName: 'Kuraimi', accountName: 'Al-Amal', accountNumber: '123', ibanOrSwift: '', currency: 'USD' },
      taxId: 'TX1',
      status: 'active',
    },
  ],
  waterSources: [
    {
      id: 'ws-1',
      tenantId: 't-1',
      vendorId: 'v-1',
      code: 'WS-01',
      name: 'Bir Nasser',
      governorate: 'Aden',
      dailyCapacityM3: 250,
      costPerM3Usd: 0.75,
      approvalStatus: 'approved',
      isBackup: false,
      createdAt: '2026-01-01',
    },
  ],
  facilities: [
    {
      id: 501,
      facilityCode: 'HF-501',
      name: 'Al-Jumhuriya Hospital',
      hubFo: 'Aden FO',
      governorate: 'Aden',
      destination: 'Crater',
      clientId: 'cl-who',
      ltaRateId: 1,
      monthlyLiters: 120000,
      durationMonths: 12,
      kmAsphalt: 10,
      kmNonAsphalt: 0,
      kmPumpy: 0,
      isActive: true,
    },
  ],
};

describe('User Governance & Dynamic Scope Resolution (All 5 Portals)', () => {
  it('resolves labeled scope options dynamically for all 5 portal roles', () => {
    const vendor = resolveScopeOptionsForRole('vendor_admin', SAMPLE_WORKSPACE);
    assert.equal(vendor.required, false);
    assert.equal(vendor.emptyHintKey, null);

    const cl = resolveScopeOptionsForRole('client_portal', SAMPLE_WORKSPACE);
    assert.equal(cl.required, true);
    assert.equal(cl.options.length, 1);
    assert.equal(cl.options[0].label, 'WHO — WHO Yemen');

    const sub = resolveScopeOptionsForRole('subcontractor_portal', SAMPLE_WORKSPACE);
    assert.equal(sub.options[0].label, 'SUB-01 — Al-Amal Tankers');

    const src = resolveScopeOptionsForRole('water_source_portal', SAMPLE_WORKSPACE);
    assert.equal(src.options[0].label, 'WS-01 — Bir Nasser (Aden)');

    const ben = resolveScopeOptionsForRole('beneficiary_portal', SAMPLE_WORKSPACE);
    assert.equal(ben.options[0].id, '501');
    assert.equal(ben.options[0].clientId, 'cl-who');
    assert.match(ben.options[0].label, /Al-Jumhuriya Hospital/);
  });

  it('provides inline empty-state guidance keys when scope registries are empty', () => {
    const emptyWs = { clients: [], subcontractors: [], waterSources: [], facilities: [] };
    assert.equal(resolveScopeOptionsForRole('client_portal', emptyWs).emptyHintKey, 'users.scopeEmpty.client');
    assert.equal(resolveScopeOptionsForRole('subcontractor_portal', emptyWs).emptyHintKey, 'users.scopeEmpty.subcontractor');
    assert.equal(resolveScopeOptionsForRole('water_source_portal', emptyWs).emptyHintKey, 'users.scopeEmpty.source');
    assert.equal(resolveScopeOptionsForRole('beneficiary_portal', emptyWs).emptyHintKey, 'users.scopeEmpty.beneficiary');
  });

  it('enforces RBAC governance boundaries and updates user lists cleanly', () => {
    const benUser: TenantUser = {
      id: 'u-ben',
      email: 'ben@who.org',
      fullName: 'Ben Focal',
      role: 'beneficiary_portal',
      orgName: 'Hospital',
      clientId: 'cl-who',
      beneficiaryId: 501,
      isActive: true,
      status: 'active',
      createdAt: '2026-01-01',
    };
    const subUser: TenantUser = {
      id: 'u-sub',
      email: 'sub@alamal.ye',
      fullName: 'Sub Ops',
      role: 'subcontractor_portal',
      orgName: 'Al-Amal',
      subcontractorId: 'sub-1',
      isActive: true,
      status: 'active',
      createdAt: '2026-01-01',
    };

    assert.equal(canManageUserGovernance('vendor_admin', undefined, subUser), true);
    assert.equal(canManageUserGovernance('client_portal', 'cl-who', benUser), true);
    assert.equal(canManageUserGovernance('client_portal', 'cl-other', benUser), false);
    assert.equal(canManageUserGovernance('client_portal', 'cl-who', subUser), false);
    assert.equal(canManageUserGovernance('subcontractor_portal', undefined, subUser), false);

    assert.equal(resolveUserScopeLabel(benUser, SAMPLE_WORKSPACE), 'HF-501 — Al-Jumhuriya Hospital');
    const updated = applyUpdatedUserToList([benUser, subUser], { ...benUser, status: 'suspended', isActive: false });
    assert.equal(updated.find((u) => u.id === 'u-ben')?.status, 'suspended');
  });

  it('replaces hardcoded English user UI in VendorControlPlane.tsx with localized governance controls', () => {
    const vcpSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/VendorControlPlane.tsx'), 'utf8');
    assert.equal(vcpSrc.includes('>Scoped Portal Users<'), false);
    assert.equal(vcpSrc.includes('>Create Portal User<'), false);
    assert.equal(vcpSrc.includes('Provision Login'), false);
    assert.match(vcpSrc, /t\('users\.scopedTitle'\)/);
    assert.match(vcpSrc, /t\('users\.modeInvite'\)/);
    assert.match(vcpSrc, /t\('users\.modeDirect'\)/);
    assert.match(vcpSrc, /t\('users\.btn\.revokeSessions'\)/);
    assert.match(vcpSrc, /t\('users\.btn\.auditHistory'\)/);
  });
});
