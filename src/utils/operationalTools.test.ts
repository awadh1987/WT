import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTenantDatasets } from '../data/seedTenants';
import {
  buildPeriodicReport,
  buildWaybillTripLog,
  buildYemenYearCalendar,
  getAllowedToolsForRole,
  isToolAllowedForRole,
  projectWorkspaceForScopedTools,
} from './operationalTools';

function getWorkspace() {
  const datasets = createInitialTenantDatasets();
  return datasets['wac'];
}

test('RBAC matrix exposes all 6 tools to vendor_admin and restricts Subcontractor Rate Card', () => {
  const adminTools = getAllowedToolsForRole('vendor_admin').map((t) => t.id);
  assert.deepEqual(adminTools, [
    'dashboard',
    'sub-rate-card',
    'matrix',
    'periodic-reports',
    'waybill-log',
    'year-calendar',
  ]);

  assert.equal(isToolAllowedForRole('sub-rate-card', 'vendor_admin'), true);
  assert.equal(isToolAllowedForRole('sub-rate-card', 'client_portal'), false);
  assert.equal(isToolAllowedForRole('sub-rate-card', 'subcontractor_portal'), false);
  assert.equal(isToolAllowedForRole('sub-rate-card', 'water_source_portal'), false);
  assert.equal(isToolAllowedForRole('sub-rate-card', 'beneficiary_portal'), false);

  for (const role of ['water_source_portal', 'beneficiary_portal'] as const) {
    assert.equal(isToolAllowedForRole('periodic-reports', role), true);
    assert.equal(isToolAllowedForRole('waybill-log', role), true);
    assert.equal(isToolAllowedForRole('year-calendar', role), true);
    assert.equal(isToolAllowedForRole('dashboard', role), false);
    assert.equal(isToolAllowedForRole('matrix', role), false);
  }
});

test('projectWorkspaceForScopedTools strips cross-party data for client and subcontractor portals', () => {
  const ws = getWorkspace();
  const clientId = ws.clients[0].clientId;
  const subId = ws.subcontractors[0].subcontractorId;

  const clientWs = projectWorkspaceForScopedTools(ws, { role: 'client_portal', clientId });
  assert.equal(clientWs.subcontractors.length, 0);
  assert.equal(clientWs.subcontractorRates.length, 0);
  assert.equal(clientWs.subcontractorInvoices.length, 0);
  assert.equal(clientWs.fleetTankers?.length, 0);
  for (const d of clientWs.deliveries) {
    assert.equal(d.subcontractorId, undefined);
    assert.equal(d.vendorCode, undefined);
    assert.equal(d.vendorName, undefined);
    assert.equal(d.truckPlate, '');
    assert.equal(d.driverName, '');
  }

  const subWs = projectWorkspaceForScopedTools(ws, {
    role: 'subcontractor_portal',
    subcontractorId: subId,
  });
  assert.equal(subWs.clients.length, 0);
  assert.equal(subWs.contracts.length, 0);
  assert.equal(subWs.clientInvoices.length, 0);
  for (const f of subWs.facilities) {
    assert.equal(f.clientId, undefined);
    assert.equal(f.contractId, undefined);
    assert.equal(f.name.startsWith('Drop Zone SITE-'), true);
  }
  for (const d of subWs.deliveries) {
    assert.equal(d.clientId, undefined);
    assert.equal(d.contractId, undefined);
    assert.equal(d.waybillNo, '');
  }
  for (const r of subWs.subcontractorRates) {
    assert.equal(r.clientId, undefined);
    assert.equal(r.contractId, undefined);
  }

  const srcWs = projectWorkspaceForScopedTools(ws, {
    role: 'water_source_portal',
    sourceId: ws.waterSources?.[0]?.id,
  });
  assert.equal(srcWs.clients.length, 0);
  assert.equal(srcWs.clientInvoices.length, 0);
  assert.equal(srcWs.subcontractorInvoices.length, 0);
  assert.equal(srcWs.bankAccounts?.length, 0);
});

test('buildPeriodicReport supports monthly, quarterly, annual and redacts financials by role', () => {
  const ws = getWorkspace();
  const clientId = ws.clients[0].clientId;
  const subId = ws.subcontractors[0].subcontractorId;

  const adminMonthly = buildPeriodicReport(ws, { role: 'vendor_admin' }, 'monthly', 2026);
  const adminQuarterly = buildPeriodicReport(ws, { role: 'vendor_admin' }, 'quarterly', 2026);
  const adminAnnual = buildPeriodicReport(ws, { role: 'vendor_admin' }, 'annual', 2026);

  assert.equal(adminMonthly.length, 12);
  assert.equal(adminQuarterly.length, 4);
  assert.equal(adminAnnual.length, 1);
  assert.equal('clientRevenueUsd' in adminAnnual[0], true);
  assert.equal('subcontractorCostUsd' in adminAnnual[0], true);
  assert.equal('grossMarginUsd' in adminAnnual[0], true);

  const clientRep = buildPeriodicReport(ws, { role: 'client_portal', clientId }, 'quarterly', 2026);
  assert.equal('clientRevenueUsd' in clientRep[0], true);
  assert.equal('subcontractorCostUsd' in clientRep[0], false);
  assert.equal('grossMarginUsd' in clientRep[0], false);
  assert.equal('marginPct' in clientRep[0], false);

  const subRep = buildPeriodicReport(
    ws,
    { role: 'subcontractor_portal', subcontractorId: subId },
    'quarterly',
    2026,
  );
  assert.equal('subcontractorCostUsd' in subRep[0], true);
  assert.equal('clientRevenueUsd' in subRep[0], false);
  assert.equal('grossMarginUsd' in subRep[0], false);

  for (const role of ['water_source_portal', 'beneficiary_portal'] as const) {
    const opsRep = buildPeriodicReport(ws, { role }, 'annual', 2026);
    assert.equal('clientRevenueUsd' in opsRep[0], false);
    assert.equal('subcontractorCostUsd' in opsRep[0], false);
    assert.equal('grossMarginUsd' in opsRep[0], false);
    assert.equal('marginPct' in opsRep[0], false);
  }
});

test('buildWaybillTripLog enforces zero-knowledge field redaction across all 5 roles', () => {
  const ws = getWorkspace();
  const clientId = ws.clients[0].clientId;
  const subId = ws.subcontractors[1]?.subcontractorId ?? ws.subcontractors[0].subcontractorId;
  const sourceId = ws.waterSources?.[0]?.id;
  const beneficiaryId = ws.facilities[0].id;

  const clientRows = buildWaybillTripLog(ws, { role: 'client_portal', clientId });
  assert.ok(clientRows.length > 0);
  for (const r of clientRows) {
    assert.equal(r.subcontractorCode, undefined);
    assert.equal(r.plateNo, undefined);
    assert.equal(r.driverName, undefined);
    assert.equal(r.subJobRef, undefined);
    assert.equal(r.carrierLabel, 'Vendor Fleet');
  }

  const subRows = buildWaybillTripLog(ws, {
    role: 'subcontractor_portal',
    subcontractorId: subId,
  });
  assert.ok(subRows.length > 0);
  for (const r of subRows) {
    assert.equal(r.clientCode, undefined);
    assert.equal(r.clientWaybillRef, undefined);
    assert.equal(r.siteLabel.startsWith('SITE-'), true);
  }

  const srcRows = buildWaybillTripLog(ws, { role: 'water_source_portal', sourceId });
  for (const r of srcRows) {
    assert.equal(r.clientCode, undefined);
    assert.equal(r.clientWaybillRef, undefined);
    assert.equal(r.subcontractorCode, undefined);
    assert.equal(r.plateNo, undefined);
    assert.equal(r.driverName, undefined);
  }

  const benRows = buildWaybillTripLog(ws, { role: 'beneficiary_portal', beneficiaryId });
  for (const r of benRows) {
    assert.equal(r.subcontractorCode, undefined);
    assert.equal(r.sourceCode, undefined);
    assert.equal(r.plateNo, undefined);
    assert.equal(r.driverName, undefined);
    assert.equal(r.carrierLabel, 'Vendor Fleet');
  }
});

test('buildYemenYearCalendar generates 2026-2028 with leap year and Fri-Sat weekend shading', () => {
  const ws = getWorkspace();
  const cal2026 = buildYemenYearCalendar(2026, ws, { role: 'vendor_admin' });
  const cal2027 = buildYemenYearCalendar(2027, ws, { role: 'vendor_admin' });
  const cal2028 = buildYemenYearCalendar(2028, ws, { role: 'vendor_admin' });

  assert.equal(cal2026.totalDays, 365);
  assert.equal(cal2027.totalDays, 365);
  assert.equal(cal2028.totalDays, 366);
  assert.equal(cal2028.months[1].days.length, 29);

  for (const month of cal2026.months) {
    for (const day of month.days) {
      const expectedWeekend = day.dayOfWeek === 5 || day.dayOfWeek === 6;
      assert.equal(day.isYemenWeekend, expectedWeekend, `${day.isoDate} weekend flag mismatch`);
    }
  }
  assert.equal(cal2026.totalWeekends + cal2026.totalWorkDays, 365);
});
