import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BillingGateBlockedError,
  applyConfirmedPaymentToClientInvoice,
  assertWriteAllowed,
  build365DayCalendar,
  buildMarginReconciliation,
  calculateClientRevenue,
  calculateExecutiveKpis,
  calculateMonthlyVariance,
  calculateSubcontractorGrossCost,
  calculateSubcontractorNetPayable,
  calculateUnitRateM3,
  detectNegativeMargin,
  evaluateBudgetCapAlert,
  generateClientInvoiceFromDeliveries,
  generateSubcontractorInvoiceFromDeliveries,
  isFrcWithinClientSpec,
  partitionDeliveriesByPodGate,
  validatePaymentInput,
} from './erpLogic';
import { ClientInvoice, Contract, DailyDelivery, HealthFacility, SubcontractorRate } from '../types/erp';

const SAMPLE_FACILITY: HealthFacility = {
  id: 1,
  name: 'Zinjibar Rural Hospital',
  hubFo: 'Aden FO',
  destination: 'Abyan',
  ltaRateId: 2, // Aden FO | Abyan: water 1.00, asphalt 0.85, non-asphalt 0.95, pumpy 1.20
  monthlyLiters: 200000,
  durationMonths: 12,
  kmAsphalt: 10,
  kmNonAsphalt: 2,
  kmPumpy: 0,
  isActive: true,
};

const SAMPLE_SUB_RATE: SubcontractorRate = {
  id: 1,
  subcontractorId: 'sub-1',
  subcontractorName: 'Al-Amal Fleet',
  facilityId: 1,
  waterCostM3: 0.7,
  asphaltKmRate: 0.6,
  nonAsphaltKmRate: 0.7,
  pumpyKmRate: 0.9,
};

test('build365DayCalendar generates 365 days with W1-W53 and Fri-Sat Yemen weekends', () => {
  const { days, months } = build365DayCalendar(2026);
  assert.equal(days.length, 365);
  assert.equal(months.length, 12);
  assert.equal(days[0].isoDate, '2026-01-01');
  assert.equal(days[0].weekdayShort, 'Thu');
  assert.equal(days[0].isYemenWeekend, false);
  // Jan 2, 2026 is Friday; Jan 3, 2026 is Saturday
  assert.equal(days[1].weekdayShort, 'Fri');
  assert.equal(days[1].isYemenWeekend, true);
  assert.equal(days[2].weekdayShort, 'Sat');
  assert.equal(days[2].isYemenWeekend, true);
  assert.equal(days[3].weekdayShort, 'Sun');
  assert.equal(days[3].isYemenWeekend, false);
  assert.match(days[364].isoWeek, /^W(52|53)$/);
});

test('LTA & Subcontractor unit rate math and gross margin KPI calculation', () => {
  const ltaRate = calculateUnitRateM3(
    { waterCostM3: 1.0, asphaltKmRate: 0.85, nonAsphaltKmRate: 0.95, pumpyKmRate: 1.2 },
    SAMPLE_FACILITY,
  );
  assert.equal(ltaRate, 11.4);

  const deliveries: DailyDelivery[] = [
    {
      id: 1,
      facilityId: 1,
      deliveryDate: '2026-05-02',
      qtyLiters: 20000,
      waybillNo: 'WB-1',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.5,
      tankerClean: true,
      status: 'Verified',
    },
    {
      id: 2,
      facilityId: 1,
      deliveryDate: '2026-05-03',
      qtyLiters: 10000,
      waybillNo: 'WB-2',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.4,
      tankerClean: true,
      status: 'Pending',
    },
  ];

  const kpis = calculateExecutiveKpis({
    facilities: [SAMPLE_FACILITY],
    deliveries,
    subcontractorRates: [SAMPLE_SUB_RATE],
    clientInvoices: [],
  });
  assert.equal(kpis.verifiedM3, 20);
  assert.equal(kpis.deliveredUsd, 228);
  assert.equal(kpis.subcontractorCostUsd, 162);
  assert.equal(kpis.grossMarginUsd, 66);
});

test('generateClientInvoiceFromDeliveries includes only Verified rows and blocks overlapping duplicates', () => {
  const deliveries: DailyDelivery[] = [
    {
      id: 1,
      facilityId: 1,
      deliveryDate: '2026-05-02',
      qtyLiters: 20000,
      waybillNo: 'WB-1',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.5,
      tankerClean: true,
      status: 'Verified',
    },
    {
      id: 2,
      facilityId: 1,
      deliveryDate: '2026-05-03',
      qtyLiters: 15000,
      waybillNo: 'WB-2',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.4,
      tankerClean: true,
      status: 'Pending',
    },
  ];

  const inv = generateClientInvoiceFromDeliveries({
    facilities: [SAMPLE_FACILITY],
    deliveries,
    existingInvoices: [],
    periodStart: '2026-05-01',
    periodEnd: '2026-05-31',
    clientName: 'WHO Yemen',
    invoicePrefix: 'INV-CL-',
  });
  assert.equal(inv.totalM3, 20);
  assert.equal(inv.totalUsd, 228);
  assert.equal(inv.status, 'draft');

  // Overlapping duplicate must throw 409 Conflict
  assert.throws(
    () =>
      generateClientInvoiceFromDeliveries({
        facilities: [SAMPLE_FACILITY],
        deliveries,
        existingInvoices: [inv],
        periodStart: '2026-05-01',
        periodEnd: '2026-06-15',
        clientName: 'WHO Yemen',
        invoicePrefix: 'INV-CL-',
      }),
    /409 Conflict/,
  );

  // Explicit credit adjustment succeeds
  const adj = generateClientInvoiceFromDeliveries({
    facilities: [SAMPLE_FACILITY],
    deliveries,
    existingInvoices: [inv],
    periodStart: '2026-05-01',
    periodEnd: '2026-05-31',
    clientName: 'WHO Yemen',
    invoicePrefix: 'INV-CL-',
    isCreditAdjustment: true,
    adjustmentReason: 'Waybill audit correction',
  });
  assert.match(adj.invoiceNo, /^INV-CL-ADJ-/);
});

test('subcontractor invoicing, Other payment validation, status transitions, and 402 billing gate', () => {
  const deliveries: DailyDelivery[] = [
    {
      id: 1,
      facilityId: 1,
      deliveryDate: '2026-05-02',
      qtyLiters: 20000,
      waybillNo: 'WB-1',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.5,
      tankerClean: true,
      status: 'Verified',
    },
  ];
  const subInv = generateSubcontractorInvoiceFromDeliveries({
    facilities: [SAMPLE_FACILITY],
    deliveries,
    subcontractorRates: [SAMPLE_SUB_RATE],
    existingInvoices: [],
    subcontractorId: 'sub-1',
    subcontractorName: 'Al-Amal Fleet',
    periodStart: '2026-05-01',
    periodEnd: '2026-05-31',
    invoicePrefix: 'INV-SUB-',
  });
  assert.equal(subInv.totalUsd, 162);
  assert.equal(subInv.status, 'submitted');

  assert.throws(() => validatePaymentInput({ amountUsd: 100, paymentMethod: 'other', paymentMethodOther: '' }));
  validatePaymentInput({ amountUsd: 100, paymentMethod: 'other', paymentMethodOther: 'CAC Bank Aden' });

  const baseInv: ClientInvoice = {
    id: '1',
    invoiceNo: 'INV-CL-1',
    clientName: 'WHO Yemen',
    periodStart: '2026-05-01',
    periodEnd: '2026-05-31',
    totalLiters: 20000,
    totalM3: 20,
    subtotalUsd: 228,
    taxUsd: 0,
    totalUsd: 228,
    paidUsd: 0,
    dueDate: '2026-06-30',
    status: 'issued',
    lines: [],
  };
  const partial = applyConfirmedPaymentToClientInvoice(baseInv, 100);
  assert.equal(partial.status, 'partially_paid');
  const full = applyConfirmedPaymentToClientInvoice(partial, 128);
  assert.equal(full.status, 'paid');

  assert.throws(() => assertWriteAllowed('suspended'), BillingGateBlockedError);
  assert.doesNotThrow(() => assertWriteAllowed('active'));
});

test('Phase 2 client/vendor-agnostic formulas: revenue, variance, budget caps, per_trip/per_m3 cost, and net payable', () => {
  assert.equal(calculateClientRevenue(25, 11.4), 285);

  const variance = calculateMonthlyVariance({
    plannedM3: 100,
    actualM3: 85,
    monthlyBudgetUsd: 1000,
    actualBilledUsd: 900,
  });
  assert.equal(variance.volumeVarianceM3, -15);
  assert.equal(variance.costVarianceUsd, -100);
  assert.equal(variance.costVariancePct, -10);

  assert.equal(evaluateBudgetCapAlert(800, 1000).status, 'ok');
  assert.equal(evaluateBudgetCapAlert(850, 1000).status, 'warning');
  assert.equal(evaluateBudgetCapAlert(1000, 1000).status, 'blocked');

  assert.equal(
    calculateSubcontractorGrossCost({ rateType: 'per_m3', costRateUsd: 8.1, verifiedM3: 20 }),
    162,
  );
  assert.equal(
    calculateSubcontractorGrossCost({ rateType: 'per_trip', costRateUsd: 95, verifiedM3: 20, tripCount: 3 }),
    285,
  );
  assert.equal(
    calculateSubcontractorNetPayable({
      grossAmountUsd: 1000,
      retentionUsd: 100,
      penaltiesUsd: 50,
      advancesUsd: 25,
    }),
    825,
  );
  // Clamps at 0 so deductions never produce negative payout
  assert.equal(
    calculateSubcontractorNetPayable({
      grossAmountUsd: 100,
      retentionUsd: 200,
    }),
    0,
  );
});

test('Phase 2 negative margin detection, multi-client FRC compliance, PoD Gate, and scoped margin reconciliation', () => {
  const negM3 = detectNegativeMargin({
    clientUnitRateUsd: 10,
    costRateUsd: 12,
    rateType: 'per_m3',
  });
  assert.equal(negM3.negativeMargin, true);
  assert.equal(negM3.spreadPerM3, -2);

  const negTrip = detectNegativeMargin({
    clientUnitRateUsd: 10,
    costRateUsd: 250,
    rateType: 'per_trip',
    verifiedM3: 20,
    tripCount: 1,
  });
  assert.equal(negTrip.negativeMargin, true);
  assert.equal(negTrip.effectiveCostPerM3, 12.5);

  const posCheck = detectNegativeMargin({
    clientUnitRateUsd: 11.4,
    costRateUsd: 8.1,
    rateType: 'per_m3',
  });
  assert.equal(posCheck.negativeMargin, false);

  assert.equal(
    isFrcWithinClientSpec({ frcMgL: 0.25 }, { defaultFrcMinPpm: 0.3, defaultFrcMaxPpm: 0.6 }).status,
    'low',
  );
  assert.equal(
    isFrcWithinClientSpec({ frcMgL: 0.45 }, { defaultFrcMinPpm: 0.3, defaultFrcMaxPpm: 0.6 }).compliant,
    true,
  );
  assert.equal(
    isFrcWithinClientSpec({ frcMgL: 0.7 }, { defaultFrcMinPpm: 0.3, defaultFrcMaxPpm: 0.6 }).status,
    'high',
  );

  const unicefFac: HealthFacility = {
    ...SAMPLE_FACILITY,
    id: 10,
    clientId: 'client-unicef',
    contractId: 'contract-unicef-1',
  };
  const lossRate: SubcontractorRate = {
    ...SAMPLE_SUB_RATE,
    id: 10,
    facilityId: 10,
    subcontractorId: 'vendor-sahar',
    vendorCode: 'SAHAR',
    vendorName: 'Sahar Fleet',
    rateType: 'per_m3',
    costRateUsd: 14,
  };
  const deliveries: DailyDelivery[] = [
    {
      id: 101,
      facilityId: 10,
      clientId: 'client-unicef',
      contractId: 'contract-unicef-1',
      subcontractorId: 'vendor-sahar',
      deliveryDate: '2026-06-02',
      qtyLiters: 20000,
      deliveredM3: 20,
      tripCount: 2,
      waybillNo: 'WB-SIGNED',
      truckPlate: 'ADN-9',
      driverName: 'Omar',
      frcMgL: 0.45,
      tankerClean: true,
      podSigned: true,
      status: 'Verified',
    },
    {
      id: 102,
      facilityId: 10,
      clientId: 'client-unicef',
      contractId: 'contract-unicef-1',
      subcontractorId: 'vendor-sahar',
      deliveryDate: '2026-06-03',
      qtyLiters: 10000,
      deliveredM3: 10,
      tripCount: 1,
      waybillNo: 'WB-UNSIGNED',
      truckPlate: 'ADN-9',
      driverName: 'Omar',
      frcMgL: 0.45,
      tankerClean: true,
      podSigned: false,
      status: 'Verified',
    },
    {
      id: 103,
      facilityId: 10,
      clientId: 'client-unicef',
      contractId: 'contract-unicef-1',
      subcontractorId: 'vendor-sahar',
      deliveryDate: '2026-06-04',
      qtyLiters: 5000,
      deliveredM3: 5,
      tripCount: 1,
      waybillNo: '',
      truckPlate: 'ADN-9',
      driverName: 'Omar',
      frcMgL: 0.45,
      tankerClean: true,
      podSigned: true,
      status: 'Verified',
    },
  ];

  const partitioned = partitionDeliveriesByPodGate(deliveries, { strictBoolean: true });
  assert.equal(partitioned.eligible.length, 1);
  assert.equal(partitioned.quarantined.length, 2);

  // Payment certificate excludes unsigned and missing-waybill deliveries and applies deductions
  const cert = generateSubcontractorInvoiceFromDeliveries({
    facilities: [unicefFac],
    deliveries,
    subcontractorRates: [lossRate],
    existingInvoices: [],
    subcontractorId: 'vendor-sahar',
    subcontractorName: 'Sahar Fleet',
    periodStart: '2026-06-01',
    periodEnd: '2026-06-30',
    invoicePrefix: 'CERT-',
    retentionUsd: 30,
    penaltiesUsd: 10,
    advancesUsd: 40,
    strictPodSigned: true,
  });
  assert.equal(cert.grossAmountUsd, 280); // 20 m3 * $14
  assert.equal(cert.netPayableUsd, 200); // 280 - 30 - 10 - 40
  assert.equal(cert.totalUsd, 200);

  const contracts: Contract[] = [
    {
      contractId: 'contract-unicef-1',
      tenantId: 'wac',
      clientId: 'client-unicef',
      contractRef: 'UNICEF-2026',
      contractName: 'UNICEF Yemen Water Trucking LTA',
      startDate: '2026-01-01',
      validUntil: '2026-12-31',
      isLocked: true,
      annualBudgetCapUsd: 460,
      currency: 'USD',
      status: 'active',
    },
  ];
  const reconc = buildMarginReconciliation({
    facilities: [SAMPLE_FACILITY, unicefFac],
    deliveries,
    subcontractorRates: [SAMPLE_SUB_RATE, lossRate],
    contracts,
    clientId: 'client-unicef',
    subcontractorId: 'vendor-sahar',
  });
  assert.equal(reconc.rows.length, 1);
  assert.equal(reconc.totalVerifiedM3, 35);
  assert.equal(reconc.totalRevenueUsd, 399); // 35 m3 * $11.40/m3
  assert.equal(reconc.totalSubcontractorCostUsd, 490); // 35 m3 * $14.00/m3
  assert.equal(reconc.grossMarginUsd, -91); // 399 - 490
  assert.equal(reconc.negativeMarginCount, 1);
  assert.equal(reconc.budgetCapAlert.status, 'warning'); // 399 / 460 = 86.74% >= 85%
});

test('Canonical KPI engine excludes soft-deleted/inactive facilities & deliveries and separates verified vs pending', () => {
  const deletedFac: HealthFacility = {
    ...SAMPLE_FACILITY,
    id: 99,
    name: 'Soft-Deleted Clinic',
    isActive: false,
    deletedAt: '2026-06-01T00:00:00Z',
  };
  const deliveries: DailyDelivery[] = [
    {
      id: 1,
      facilityId: 1,
      deliveryDate: '2026-06-01',
      qtyLiters: 60000,
      waybillNo: 'WB-ACT-V',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.4,
      tankerClean: true,
      podSigned: true,
      status: 'Verified',
    },
    {
      id: 2,
      facilityId: 1,
      deliveryDate: '2026-06-02',
      qtyLiters: 25000,
      waybillNo: 'WB-ACT-P',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.4,
      tankerClean: true,
      podSigned: false,
      status: 'Pending',
    },
    {
      id: 3,
      facilityId: 99,
      deliveryDate: '2026-06-03',
      qtyLiters: 100000,
      waybillNo: 'WB-DEL-FAC',
      truckPlate: 'ADN-2',
      driverName: 'Omar',
      frcMgL: 0.4,
      tankerClean: true,
      podSigned: true,
      status: 'Verified',
    },
    {
      id: 4,
      facilityId: 1,
      deliveryDate: '2026-06-04',
      qtyLiters: 10000,
      waybillNo: 'WB-SOFT-DEL',
      truckPlate: 'ADN-1',
      driverName: 'Ali',
      frcMgL: 0.4,
      tankerClean: true,
      podSigned: true,
      status: 'Verified',
      deletedAt: '2026-06-05T00:00:00Z',
    },
  ];

  const kpis = calculateExecutiveKpis({
    facilities: [SAMPLE_FACILITY, deletedFac],
    deliveries,
    subcontractorRates: [SAMPLE_SUB_RATE],
    clientInvoices: [],
    annualBudgetCapUsd: 1000,
  });

  assert.equal(kpis.activeFacilityCount, 1);
  assert.equal(kpis.contractedLiters, 2400000);
  assert.equal(kpis.verifiedLiters, 60000);
  assert.equal(kpis.pendingLiters, 25000);
  assert.equal(kpis.totalDeliveredLiters, 85000);
  assert.equal(kpis.verifiedM3, 60);
  assert.equal(kpis.pendingM3, 25);
  assert.equal(kpis.deliveredUsd, 684); // 60 m3 * $11.40
  assert.equal(kpis.accruedSubcontractorCostUsd, 486); // 60 m3 * $8.10
  assert.equal(kpis.netGrossMarginUsd, 198); // 684 - 486
  assert.equal(kpis.configuredAnnualBudgetCapUsd, 1000);
  assert.equal(kpis.budgetCapSource, 'workspace_settings');
});
