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
import { createInitialTenantDatasets } from './seedTenants';

test('validateTenantSlug accepts valid tenant slugs and rejects SQL injection attempts', () => {
  assert.deepEqual(validateTenantSlug('wac'), { valid: true, normalized: 'wac' });
  assert.deepEqual(validateTenantSlug('  Demo-Tenant-2 '), { valid: true, normalized: 'demo-tenant-2' });

  for (const invalid of ['', 'a', '-start', 'end-', 'wac; DROP TABLE', 'has_underscore', '../etc']) {
    assert.equal(validateTenantSlug(invalid).valid, false, `Expected invalid slug: ${invalid}`);
  }
});

test('deriveTenantDbName produces isolated PostgreSQL database identifiers', () => {
  assert.equal(deriveTenantDbName('wac'), 'tenant_wac');
  assert.equal(deriveTenantDbName('who-aden-2'), 'tenant_who_aden_2');
  assert.throws(() => deriveTenantDbName('bad slug!'));
});

test('Phase 1 schema catalog covers all 5 Control Plane and 14 generic Data Plane tables', () => {
  assert.equal(CONTROL_PLANE_TABLES.length, 5);
  assert.equal(DATA_PLANE_TABLES.length, 14);
  assert.equal(BILLING_PLANS.length, 3);

  const tableNames = new Set(DATA_PLANE_TABLES.map((t) => t.name));
  for (const required of ['clients', 'contracts', 'subcontractors', 'lta_rates', 'health_facilities', 'subcontractor_rates', 'daily_deliveries', 'client_invoices', 'subcontractor_invoices', 'invoice_payments']) {
    assert.ok(tableNames.has(required), `Missing required table: ${required}`);
  }
});

test('LTA_RATES_28 contains 28 locked destinations with generic rate fields', () => {
  assert.equal(LTA_RATES_28.length, 28);
  const keys = new Set(LTA_RATES_28.map((r) => r.lookupKey));
  assert.equal(keys.size, 28);

  const rateCodes = new Set(LTA_RATES_28.map((r) => r.rateCode));
  assert.equal(rateCodes.size, 28);

  for (const row of LTA_RATES_28) {
    assert.equal(row.ltaRef, 'LRPS-9176019');
    assert.equal(row.validUntil, '2028-06-20');
    assert.equal(row.isLocked, true);
    assert.ok(row.rateCode && row.distanceBandKm);
    assert.ok(typeof row.truckCapacityM3 === 'number' && row.truckCapacityM3 > 0);
    assert.equal(row.clientUnitRateUsd, row.waterCostM3);
  }

  const abyan = LTA_RATES_28.find((r) => r.lookupKey === 'Aden FO | Abyan');
  assert.ok(abyan);
  assert.equal(abyan.rateCode, 'ADN-02');
  assert.equal(abyan.waterCostM3, 1.0);
  assert.equal(abyan.asphaltKmRate, 0.85);
  assert.equal(abyan.nonAsphaltKmRate, 0.95);
  assert.equal(abyan.pumpyKmRate, 1.2);
});

test('buildProvisionerCliCommand includes custom billing cycle when Other is selected', () => {
  const cmd = buildProvisionerCliCommand({
    slug: 'demo-ye',
    orgName: 'Demo Water Co',
    subdomain: 'demo-ye.wts-ye.online',
    planCode: 'pro',
    billingCycle: 'other',
    billingCycleOther: 'Quarterly Client Milestone',
  });
  assert.match(cmd, /tenant_provisioner\.py demo-ye "Demo Water Co" demo-ye\.wts-ye\.online/);
  assert.match(cmd, /--billing-cycle other --billing-cycle-other "Quarterly Client Milestone"/);
});

test('seedTenants provides multi-client and multi-subcontractor data linked via generic IDs', () => {
  const datasets = createInitialTenantDatasets();
  const primary = datasets['wac'];
  const demo = datasets.demo;

  assert.ok(primary && demo);
  assert.ok(primary.clients.length >= 3);
  assert.deepEqual(
    primary.clients.map((c) => c.clientCode),
    ['WHO', 'UNICEF', 'WFP'],
  );
  assert.ok(primary.contracts.length >= 3);
  assert.ok(primary.subcontractors.length >= 3);
  assert.deepEqual(
    primary.subcontractors.map((s) => s.vendorCode),
    ['WAC', 'AMAL', 'SAHAR'],
  );

  // Verify every facility, delivery, and client invoice links to a valid client & contract inside the same tenant
  const clientIds = new Set(primary.clients.map((c) => c.clientId));
  const contractIds = new Set(primary.contracts.map((c) => c.contractId));
  const subIds = new Set(primary.subcontractors.map((s) => s.subcontractorId));

  for (const fac of primary.facilities) {
    assert.ok(fac.clientId && clientIds.has(fac.clientId));
    assert.ok(fac.contractId && contractIds.has(fac.contractId));
    assert.ok(typeof fac.dailyTargetM3 === 'number' && typeof fac.monthlyCapM3 === 'number');
  }

  for (const rate of primary.subcontractorRates) {
    assert.ok(subIds.has(rate.subcontractorId));
    assert.ok(rate.rateType === 'per_m3' || rate.rateType === 'per_trip');
    assert.ok(typeof rate.costRateUsd === 'number' && rate.costRateUsd > 0);
  }
  assert.ok(primary.subcontractorRates.some((r) => r.rateType === 'per_m3'));
  assert.ok(primary.subcontractorRates.some((r) => r.rateType === 'per_trip'));

  for (const del of primary.deliveries) {
    assert.ok(del.clientId && clientIds.has(del.clientId));
    assert.ok(del.subcontractorId && subIds.has(del.subcontractorId));
    assert.equal(typeof del.podSigned, 'boolean');
    assert.ok('frcChlorinePpm' in del);
  }
  // Includes unsigned PoD delivery to test PoD gate in Phase 2/3
  assert.ok(primary.deliveries.some((d) => d.podSigned === false));

  for (const cert of primary.subcontractorInvoices) {
    assert.ok(subIds.has(cert.subcontractorId));
    assert.ok(cert.clientId && clientIds.has(cert.clientId));
    const expectedNet = Number(
      ((cert.grossAmountUsd ?? 0) - (cert.retentionUsd ?? 0) - (cert.penaltiesUsd ?? 0) - (cert.advancesUsd ?? 0)).toFixed(2),
    );
    assert.equal(cert.netPayableUsd, expectedNet);
  }

  // Cross-tenant isolation check
  assert.ok(demo.clients.length >= 2);
  assert.ok(demo.subcontractors.length >= 2);
  assert.ok(demo.clients.every((c) => c.tenantId === demo.info.tenantId));
  assert.ok(demo.subcontractors.every((s) => s.tenantId === demo.info.tenantId));
});
