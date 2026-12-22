import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BillingGateBlockedError,
  applyConfirmedPaymentToClientInvoice,
  assertWriteAllowed,
  build365DayCalendar,
  calculateExecutiveKpis,
  calculateUnitRateM3,
  generateClientInvoiceFromDeliveries,
  generateSubcontractorInvoiceFromDeliveries,
  validatePaymentInput,
} from './erpLogic';
import { ClientInvoice, DailyDelivery, HealthFacility, SubcontractorRate } from '../types/erp';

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
