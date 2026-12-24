import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTenantDatasets } from '../data/seedTenants';
import {
  calculateChlorinationDosage,
  canProvisionPortalRole,
  checkF05Gate,
  checkSourceApprovalGate,
  checkTankerReadinessGate,
  checkWaterQualityTestBounds,
  evaluateBeneficiaryReceipt,
  getBackupFleetStats,
  projectBankAccountForRole,
  projectQualityTestForRole,
  projectSettlementForRole,
  projectTripForBeneficiary,
  projectTripForClient,
  projectTripForSource,
  projectTripForSubcontractor,
  projectWaterSourceForRole,
} from './wtsFivePortal';

test('DTO firewall strips forbidden counterparty and financial fields for all isolated portals', () => {
  const ws = createInitialTenantDatasets()['wac'];
  const trip = ws.dispatchTrips![0];
  const src = ws.waterSources!.find((s) => s.id === trip.sourceId)!;
  const tnk = ws.fleetTankers!.find((t) => t.id === trip.tankerId)!;
  const fac = ws.facilities.find((f) => f.id === trip.beneficiaryId)!;
  const settlement = ws.settlementLedger![0];
  const labTest = ws.waterQualityTests![0];

  // Client projection
  const clTrip = projectTripForClient(trip, fac) as unknown as Record<string, unknown>;
  assert.equal(clTrip.carrierLabel, 'Vendor Fleet');
  for (const forbidden of [
    'subcontractorId',
    'subJobRef',
    'tankerId',
    'driverName',
    'driverPhone',
    'sourceId',
    'waybillNo',
    'subcontractorPayoutStatus',
  ]) {
    assert.equal(forbidden in clTrip, false, `Client trip leaked ${forbidden}`);
  }

  // Subcontractor projection
  const subTrip = projectTripForSubcontractor(trip, src, tnk, fac) as unknown as Record<string, unknown>;
  assert.equal(subTrip.dropPointCode, `SITE-${trip.beneficiaryId}`);
  for (const forbidden of [
    'clientId',
    'contractId',
    'clientWaybillRef',
    'waybillNo',
    'beneficiaryName',
    'clientInvoiceGreenLight',
  ]) {
    assert.equal(forbidden in subTrip, false, `Subcontractor trip leaked ${forbidden}`);
  }

  // Source projection
  const srcTrip = projectTripForSource(trip, src) as unknown as Record<string, unknown>;
  for (const forbidden of [
    'clientId',
    'contractId',
    'subcontractorId',
    'tankerId',
    'driverName',
    'beneficiaryId',
    'clientWaybillRef',
  ]) {
    assert.equal(forbidden in srcTrip, false, `Source trip leaked ${forbidden}`);
  }

  // Beneficiary projection
  const benTrip = projectTripForBeneficiary(trip, fac) as unknown as Record<string, unknown>;
  assert.equal(benTrip.carrierLabel, 'Vendor Fleet');
  for (const forbidden of [
    'subcontractorId',
    'subJobRef',
    'sourceId',
    'tankerId',
    'driverName',
    'driverPhone',
    'clientInvoiceGreenLight',
    'subcontractorPayoutStatus',
  ]) {
    assert.equal(forbidden in benTrip, false, `Beneficiary trip leaked ${forbidden}`);
  }

  // Source owner & cost masked from client and subcontractor
  const clSrc = projectWaterSourceForRole(src, 'client_portal') as Record<string, unknown>;
  assert.equal('ownerName' in clSrc, false);
  assert.equal('costPerM3Usd' in clSrc, false);
  const subSrc = projectWaterSourceForRole(src, 'subcontractor_portal') as Record<string, unknown>;
  assert.equal('ownerPhone' in subSrc, false);
  assert.equal('costPerM3Usd' in subSrc, false);

  // Quality test hides clientId from water_source_portal
  const srcTest = projectQualityTestForRole(labTest, 'water_source_portal') as Record<string, unknown>;
  assert.equal('clientId' in srcTest, false);
  assert.equal('contractId' in srcTest, false);

  // Settlement firewall strips margins and counterparty amounts
  const clSettle = projectSettlementForRole(settlement, 'client_portal') as Record<string, unknown>;
  assert.equal('subcontractorAmountUsd' in clSettle, false);
  assert.equal('grossMarginUsd' in clSettle, false);
  const subSettle = projectSettlementForRole(settlement, 'subcontractor_portal') as Record<string, unknown>;
  assert.equal('clientAmountUsd' in subSettle, false);
  assert.equal('grossMarginUsd' in subSettle, false);

  // Bank account firewall
  const vendorAcct = ws.bankAccounts!.find((b) => b.ownerType === 'vendor')!;
  const subAcct = ws.bankAccounts!.find((b) => b.ownerType === 'subcontractor')!;
  assert.ok(projectBankAccountForRole(vendorAcct, 'client_portal'));
  assert.equal(projectBankAccountForRole(subAcct, 'client_portal'), null);
  assert.equal(projectBankAccountForRole(vendorAcct, 'subcontractor_portal', subAcct.ownerId), null);
  assert.ok(projectBankAccountForRole(subAcct, 'subcontractor_portal', subAcct.ownerId));
  assert.equal(projectBankAccountForRole(subAcct, 'subcontractor_portal', 'other-sub'), null);
});

test('SOP-01 chlorination dosage calculator computes accurate dosing across 10/15/20 m3', () => {
  const powder65 = calculateChlorinationDosage(15, '65pct_calcium_hypochlorite', 1.0);
  assert.equal(powder65.minimumContactTimeMinutes, 30);
  assert.equal(powder65.calculation.requiredAmount, 23.08);
  assert.equal(powder65.calculation.unit, 'g');
  assert.deepEqual(
    powder65.referenceTable.map((r) => r.volumeM3),
    [10, 15, 20],
  );

  const tab33 = calculateChlorinationDosage(20, '33g_tablet', 1.0);
  assert.equal(tab33.calculation.unit, 'tablets');
  assert.equal(tab33.calculation.requiredAmount, 1.08);

  const sol1 = calculateChlorinationDosage(10, '1pct_owm_solution', 1.0);
  assert.equal(sol1.calculation.unit, 'mL');
  assert.equal(sol1.calculation.requiredAmount, 1000);
});

test('compliance gates enforce source approval, lab bounds, tanker F-01, and F-05 rules', () => {
  const ws = createInitialTenantDatasets()['wac'];
  const approvedSrc = ws.waterSources!.find((s) => s.id === 'src-adn-01')!;
  const suspendedSrc = ws.waterSources!.find((s) => s.id === 'src-lhj-03')!;

  assert.equal(
    checkSourceApprovalGate(approvedSrc, ws.waterQualityTests!, 'cl-who-ye', '2026-03-01').allowed,
    true,
  );
  assert.equal(
    checkSourceApprovalGate(suspendedSrc, ws.waterQualityTests!, 'cl-who-ye', '2026-03-01').allowed,
    false,
  );

  assert.equal(
    checkWaterQualityTestBounds({ ph: 7.4, turbidityNtu: 1.5, frcMgL: 0.35, fecalColiformCfu: 0 }).allowed,
    true,
  );
  assert.equal(
    checkWaterQualityTestBounds({ ph: 7.4, turbidityNtu: 5.0, frcMgL: 0.35, fecalColiformCfu: 0 }).allowed,
    false,
  );

  const readyTanker = ws.fleetTankers!.find((t) => t.id === 'tnk-01')!;
  const expiredTanker = ws.fleetTankers!.find((t) => t.id === 'tnk-04')!;
  assert.equal(checkTankerReadinessGate(readyTanker, '2026-03-01').allowed, true);
  assert.equal(checkTankerReadinessGate(expiredTanker, '2026-03-01').allowed, false);

  assert.equal(
    checkF05Gate({
      f04Ok: true,
      contactTimeMinutes: 25,
      sourceFrcMgL: 0.35,
      sourceTurbidityNtu: 1.5,
      topHatchSealId: 'S1',
      dischargeValveSealId: 'S2',
    }).allowed,
    false,
  );
  assert.equal(
    checkF05Gate({
      f04Ok: true,
      contactTimeMinutes: 30,
      sourceFrcMgL: 0.35,
      sourceTurbidityNtu: 1.5,
      topHatchSealId: 'S1',
      dischargeValveSealId: 'S2',
    }).allowed,
    true,
  );
});

test('beneficiary failure triggers 48h auto-CAPA and asset isolation', () => {
  const ws = createInitialTenantDatasets()['wac'];
  const trip = ws.dispatchTrips![1];

  const bad = evaluateBeneficiaryReceipt({
    trip,
    decision: 'confirmed',
    sealsIntact: false,
    deliveryFrcMgL: 0.05,
    deliveryTurbidityNtu: 6.2,
    tasteOk: true,
    visualOk: false,
    smellOk: true,
    volumeReceivedL: 16000,
  });
  assert.equal(bad.accepted, false);
  assert.equal(bad.triggersCapa, true);
  assert.equal(bad.isolateAssets, true);
  assert.equal(bad.generatedCapas.length, 3);
  assert.equal(bad.generatedCapas[0].slaHours, 48);

  const ok = evaluateBeneficiaryReceipt({
    trip,
    decision: 'confirmed',
    sealsIntact: true,
    deliveryFrcMgL: 0.35,
    deliveryTurbidityNtu: 1.4,
    tasteOk: true,
    visualOk: true,
    smellOk: true,
    volumeReceivedL: 20000,
  });
  assert.equal(ok.accepted, true);
  assert.equal(ok.triggersCapa, false);
  assert.equal(ok.isolateAssets, false);
});

test('hierarchical provisioning and 25% backup fleet metric work as specified', () => {
  assert.equal(canProvisionPortalRole('vendor_admin', undefined, 'water_source_portal', undefined), true);
  assert.equal(canProvisionPortalRole('client_portal', 'cl-1', 'beneficiary_portal', 'cl-1'), true);
  assert.equal(canProvisionPortalRole('client_portal', 'cl-1', 'beneficiary_portal', 'cl-2'), false);
  assert.equal(canProvisionPortalRole('client_portal', 'cl-1', 'subcontractor_portal', 'cl-1'), false);
  assert.equal(canProvisionPortalRole('subcontractor_portal', undefined, 'beneficiary_portal', 'cl-1'), false);

  const ws = createInitialTenantDatasets()['wac'];
  const stats = getBackupFleetStats(ws.fleetTankers!);
  assert.equal(stats.total, 4);
  assert.equal(stats.backup, 1);
  assert.equal(stats.backupRatioPct, 25);
  assert.equal(stats.meetsTarget, true);
});
