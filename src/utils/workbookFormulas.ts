/**
 * Pure Formula Engine & Filter Scope Helpers for Native Workbook Modules:
 * - WHO_Yemen_Water_Trucking_Budget_Breakdown-v9_2.xlsx
 * - WAC_Subcontractor_Water_Trucking_Template-v1.xlsx
 *
 * Kept in exact mathematical parity with `backend/workbooks_service.py`.
 */

import { DailyDelivery, HealthFacility, PortalRole, SubcontractorRate } from '../types/erp';

export interface V9BudgetComputationInput {
  monthlyLiters: number;
  durationMonths: number;
  kmAsphalt: number;
  kmNonAsphalt: number;
  kmPumpy: number;
  ltaWaterRate: number;
  ltaAsphaltKmRate: number;
  ltaNonAsphaltKmRate: number;
  ltaPumpyKmRate: number;
}

export interface V9BudgetComputationOutput {
  monthlyM3: number;
  totalLiters: number;
  totalM3: number;
  ltaWaterRate: number;
  roadRateUsdM3: number;
  totalUnitRateUsdM3: number;
  unitRateUsdLiter: number;
  monthlyCostUsd: number;
  totalPeriodCostUsd: number;
}

export function computeV9BudgetLine(input: V9BudgetComputationInput): V9BudgetComputationOutput {
  const monthlyLiters = Math.max(0, Math.round(input.monthlyLiters || 0));
  const durationMonths = Math.max(1, Math.round(input.durationMonths || 1));
  const kmA = Math.max(0, Number(input.kmAsphalt) || 0);
  const kmNA = Math.max(0, Number(input.kmNonAsphalt) || 0);
  const kmP = Math.max(0, Number(input.kmPumpy) || 0);

  const monthlyM3 = Number((monthlyLiters / 1000).toFixed(4));
  const totalLiters = monthlyLiters * durationMonths;
  const totalM3 = Number((monthlyM3 * durationMonths).toFixed(4));
  const roadRateUsdM3 = Number(
    (kmA * input.ltaAsphaltKmRate + kmNA * input.ltaNonAsphaltKmRate + kmP * input.ltaPumpyKmRate).toFixed(4),
  );
  const ltaWaterRate = Number((input.ltaWaterRate || 0).toFixed(4));
  const totalUnitRateUsdM3 = Number((ltaWaterRate + roadRateUsdM3).toFixed(4));
  const unitRateUsdLiter = Number((totalUnitRateUsdM3 / 1000).toFixed(6));
  const monthlyCostUsd = Number((monthlyM3 * totalUnitRateUsdM3).toFixed(2));
  const totalPeriodCostUsd = Number((monthlyCostUsd * durationMonths).toFixed(2));

  return {
    monthlyM3,
    totalLiters,
    totalM3,
    ltaWaterRate,
    roadRateUsdM3,
    totalUnitRateUsdM3,
    unitRateUsdLiter,
    monthlyCostUsd,
    totalPeriodCostUsd,
  };
}

export interface V1SubRateComputationInput {
  assignedMonthlyLiters: number;
  durationMonths: number;
  waterRateUsdM3: number;
  asphaltRateUsdKm: number;
  nonAsphaltRateUsdKm: number;
  pumpyRateUsdKm: number;
  kmAsphalt: number;
  kmNonAsphalt: number;
  kmPumpy: number;
  deliveredLiters?: number;
}

export interface V1SubRateComputationOutput {
  assignedMonthlyM3: number;
  totalAssignedLiters: number;
  totalRateUsdM3: number;
  unitRateUsdLiter: number;
  monthlyPayableUsd: number;
  contractedPayableUsd: number;
  deliveredLiters: number;
  earnedUsd: number;
  remainingBalanceUsd: number;
}

export function computeV1SubRateLine(input: V1SubRateComputationInput): V1SubRateComputationOutput {
  const assignedMonthlyLiters = Math.max(0, Math.round(input.assignedMonthlyLiters || 0));
  const durationMonths = Math.max(1, Math.round(input.durationMonths || 1));
  const water = Math.max(0, Number(input.waterRateUsdM3) || 0);
  const asph = Math.max(0, Number(input.asphaltRateUsdKm) || 0);
  const nonAsph = Math.max(0, Number(input.nonAsphaltRateUsdKm) || 0);
  const pumpy = Math.max(0, Number(input.pumpyRateUsdKm) || 0);
  const kmA = Math.max(0, Number(input.kmAsphalt) || 0);
  const kmNA = Math.max(0, Number(input.kmNonAsphalt) || 0);
  const kmP = Math.max(0, Number(input.kmPumpy) || 0);
  const deliveredLiters = Math.max(0, Math.round(input.deliveredLiters || 0));

  const assignedMonthlyM3 = Number((assignedMonthlyLiters / 1000).toFixed(4));
  const totalAssignedLiters = assignedMonthlyLiters * durationMonths;
  const totalRateUsdM3 = Number((water + kmA * asph + kmNA * nonAsph + kmP * pumpy).toFixed(4));
  const unitRateUsdLiter = Number((totalRateUsdM3 / 1000).toFixed(6));
  const monthlyPayableUsd = Number((assignedMonthlyM3 * totalRateUsdM3).toFixed(2));
  const contractedPayableUsd = Number((monthlyPayableUsd * durationMonths).toFixed(2));
  const earnedUsd = Number(((deliveredLiters / 1000) * totalRateUsdM3).toFixed(2));
  const remainingBalanceUsd = Number((contractedPayableUsd - earnedUsd).toFixed(2));

  return {
    assignedMonthlyM3,
    totalAssignedLiters,
    totalRateUsdM3,
    unitRateUsdLiter,
    monthlyPayableUsd,
    contractedPayableUsd,
    deliveredLiters,
    earnedUsd,
    remainingBalanceUsd,
  };
}

export interface FacilityScopeResult {
  scopedFacilities: HealthFacility[];
  hasActiveFilter: boolean;
  isWorkspaceEmpty: boolean;
  filteredOutCount: number;
}

/**
 * Resolves visible facilities for `DeliveryMatrix365` & `FacilitiesAndRates` cleanly:
 * - Never falsely treats a stale/empty filter as an active block when `'all'` is selected.
 * - Clearly distinguishes an empty workspace (`isWorkspaceEmpty`) from an active filter
 *   hiding existing rows (`filteredOutCount > 0`), enabling a one-click Reset Filters CTA.
 */
export function resolveScopedFacilities(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  subcontractorRates: SubcontractorRate[];
  selectedClientId: string;
  selectedSubcontractorId: string;
  role: PortalRole;
}): FacilityScopeResult {
  const { facilities, deliveries, subcontractorRates, selectedClientId, selectedSubcontractorId, role } = params;
  const clientFilterActive = Boolean(selectedClientId && selectedClientId !== 'all');
  const subFilterActive = Boolean(
    selectedSubcontractorId && selectedSubcontractorId !== 'all' && role !== 'client_who',
  );

  let list = facilities;
  if (clientFilterActive) {
    list = list.filter((f) => f.clientId === selectedClientId);
  }
  if (subFilterActive) {
    const assignedIds = new Set(
      subcontractorRates
        .filter((r) => r.subcontractorId === selectedSubcontractorId)
        .map((r) => r.facilityId),
    );
    const deliveredIds = new Set(
      deliveries
        .filter((d) => d.subcontractorId === selectedSubcontractorId)
        .map((d) => d.facilityId),
    );
    list = list.filter((f) => assignedIds.has(f.id) || deliveredIds.has(f.id));
  }

  return {
    scopedFacilities: list,
    hasActiveFilter: clientFilterActive || subFilterActive,
    isWorkspaceEmpty: facilities.length === 0,
    filteredOutCount: Math.max(0, facilities.length - list.length),
  };
}
