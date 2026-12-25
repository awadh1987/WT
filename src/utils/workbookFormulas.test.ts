import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeV1SubRateLine,
  computeV9BudgetLine,
  resolveScopedFacilities,
} from './workbookFormulas';
import { HealthFacility } from '../types/erp';

test('computeV9BudgetLine matches WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2 exact formulas', () => {
  // Aden FO | Aden: 100,000 L/mo, 3 months, 12 km asphalt
  const res = computeV9BudgetLine({
    monthlyLiters: 100000,
    durationMonths: 3,
    kmAsphalt: 12,
    kmNonAsphalt: 0,
    kmPumpy: 0,
    ltaWaterRate: 1.0,
    ltaAsphaltKmRate: 0.7,
    ltaNonAsphaltKmRate: 0.75,
    ltaPumpyKmRate: 0.85,
  });
  assert.equal(res.monthlyM3, 100);
  assert.equal(res.totalLiters, 300000);
  assert.equal(res.totalM3, 300);
  assert.equal(res.roadRateUsdM3, 8.4);
  assert.equal(res.totalUnitRateUsdM3, 9.4);
  assert.equal(res.unitRateUsdLiter, 0.0094);
  assert.equal(res.monthlyCostUsd, 940);
  assert.equal(res.totalPeriodCostUsd, 2820);
});

test('computeV1SubRateLine matches WAC_Subcontractor_Water_Trucking_Template-v1 exact formulas', () => {
  const res = computeV1SubRateLine({
    assignedMonthlyLiters: 100000,
    durationMonths: 3,
    waterRateUsdM3: 0.75,
    asphaltRateUsdKm: 0.5,
    nonAsphaltRateUsdKm: 0.6,
    pumpyRateUsdKm: 0.75,
    kmAsphalt: 10,
    kmNonAsphalt: 2,
    kmPumpy: 0,
    deliveredLiters: 60000,
  });
  assert.equal(res.assignedMonthlyM3, 100);
  assert.equal(res.totalRateUsdM3, 6.95);
  assert.equal(res.unitRateUsdLiter, 0.00695);
  assert.equal(res.monthlyPayableUsd, 695);
  assert.equal(res.contractedPayableUsd, 2085);
  assert.equal(res.earnedUsd, 417);
  assert.equal(res.remainingBalanceUsd, 1668);
});

test('resolveScopedFacilities cleanly distinguishes empty workspace vs filtered-out rows and supports all-scope default', () => {
  const emptyRes = resolveScopedFacilities({
    facilities: [],
    deliveries: [],
    subcontractorRates: [],
    selectedClientId: 'all',
    selectedSubcontractorId: 'all',
    role: 'wac_admin',
  });
  assert.equal(emptyRes.isWorkspaceEmpty, true);
  assert.equal(emptyRes.hasActiveFilter, false);
  assert.equal(emptyRes.filteredOutCount, 0);

  const sampleFac: HealthFacility = {
    id: 1,
    name: 'Al-Sadaqa Hospital',
    clientId: 'cli-who',
    hubFo: 'Aden FO',
    destination: 'Aden',
    ltaRateId: 1,
    monthlyLiters: 100000,
    durationMonths: 3,
    kmAsphalt: 12,
    kmNonAsphalt: 0,
    kmPumpy: 0,
    isActive: true,
  };

  const allRes = resolveScopedFacilities({
    facilities: [sampleFac],
    deliveries: [],
    subcontractorRates: [],
    selectedClientId: 'all',
    selectedSubcontractorId: 'all',
    role: 'wac_admin',
  });
  assert.equal(allRes.scopedFacilities.length, 1);
  assert.equal(allRes.filteredOutCount, 0);

  const filteredRes = resolveScopedFacilities({
    facilities: [sampleFac],
    deliveries: [],
    subcontractorRates: [],
    selectedClientId: 'cli-other',
    selectedSubcontractorId: 'all',
    role: 'wac_admin',
  });
  assert.equal(filteredRes.isWorkspaceEmpty, false);
  assert.equal(filteredRes.hasActiveFilter, true);
  assert.equal(filteredRes.scopedFacilities.length, 0);
  assert.equal(filteredRes.filteredOutCount, 1);
});
