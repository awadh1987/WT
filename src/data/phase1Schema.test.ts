import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BILLING_PLANS,
  CONTROL_PLANE_TABLES,
  DATA_PLANE_TABLES,
  LTA_RATES_28,
  buildProvisionerCliCommand,
  deriveTenantDbName,
  validateTenantSlug,
} from './phase1Schema';

test('validateTenantSlug accepts valid tenant slugs and rejects SQL injection attempts', () => {
  assert.deepEqual(validateTenantSlug('wac-ye'), { valid: true, normalized: 'wac-ye' });
  assert.deepEqual(validateTenantSlug('  Demo-Tenant-2 '), { valid: true, normalized: 'demo-tenant-2' });

  for (const invalid of ['', 'a', '-start', 'end-', 'wac; DROP TABLE', 'has_underscore', '../etc']) {
    assert.equal(validateTenantSlug(invalid).valid, false, `Expected invalid slug: ${invalid}`);
  }
});

test('deriveTenantDbName produces isolated PostgreSQL database identifiers', () => {
  assert.equal(deriveTenantDbName('wac-ye'), 'tenant_wac_ye');
  assert.equal(deriveTenantDbName('who-aden-2'), 'tenant_who_aden_2');
  assert.throws(() => deriveTenantDbName('bad slug!'));
});

test('Phase 1 schema catalog covers all 5 Control Plane and 11 Data Plane tables', () => {
  assert.equal(CONTROL_PLANE_TABLES.length, 5);
  assert.equal(DATA_PLANE_TABLES.length, 11);
  assert.equal(BILLING_PLANS.length, 3);
});

test('LTA_RATES_28 contains exactly 28 unique locked LRPS-9176019 destinations valid until 2028-06-20', () => {
  assert.equal(LTA_RATES_28.length, 28);
  const keys = new Set(LTA_RATES_28.map((r) => r.lookupKey));
  assert.equal(keys.size, 28);

  for (const row of LTA_RATES_28) {
    assert.equal(row.ltaRef, 'LRPS-9176019');
    assert.equal(row.validUntil, '2028-06-20');
    assert.equal(row.isLocked, true);
  }

  const abyan = LTA_RATES_28.find((r) => r.lookupKey === 'Aden FO | Abyan');
  assert.ok(abyan);
  assert.equal(abyan.waterCostM3, 1.0);
  assert.equal(abyan.asphaltKmRate, 0.85);
  assert.equal(abyan.nonAsphaltKmRate, 0.95);
  assert.equal(abyan.pumpyKmRate, 1.2);
});

test('buildProvisionerCliCommand includes custom billing cycle when Other is selected', () => {
  const cmd = buildProvisionerCliCommand({
    slug: 'demo-ye',
    orgName: 'Demo Water Co',
    subdomain: 'demo-ye.water-erp.online',
    planCode: 'pro',
    billingCycle: 'other',
    billingCycleOther: 'Quarterly WHO Milestone',
  });
  assert.match(cmd, /tenant_provisioner\.py demo-ye "Demo Water Co" demo-ye\.water-erp\.online/);
  assert.match(cmd, /--billing-cycle other --billing-cycle-other "Quarterly WHO Milestone"/);
});
