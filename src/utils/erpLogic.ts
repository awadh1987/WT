import { LTA_RATES_28, LtaRateRow } from '../data/phase1Schema';
import {
  ClientInvoice,
  DailyDelivery,
  HealthFacility,
  InvoiceLine,
  InvoicePayment,
  PaymentMethodCode,
  PaymentMethodOption,
  SubcontractorInvoice,
  SubcontractorRate,
  SubscriptionStatus,
} from '../types/erp';

export const PAYMENT_METHODS: PaymentMethodOption[] = [
  { code: 'bank_transfer', label: 'Bank Transfer' },
  { code: 'kuraimi', label: 'Al-Kuraimi Islamic Microfinance Bank' },
  { code: 'wire_usd', label: 'International Wire (USD)' },
  { code: 'cheque', label: 'Cheque' },
  { code: 'cash', label: 'Cash' },
  { code: 'other', label: 'Other (Specify)' },
];

export const HUB_OPTIONS = [
  'Aden FO',
  'Mukalla FO',
  "Sana'a FO",
  'Ibb FO',
  'Hodeidah FO',
  "Sa'ada FO",
  'Other',
];

export const ROAD_TYPE_OPTIONS = [
  'Asphalt',
  'Non-Asphalt',
  'Pumpy / Mountainous',
  'Mixed Surface',
  'Other',
];

export const BANK_OPTIONS = [
  'Al-Kuraimi Islamic Microfinance Bank',
  'CAC Bank Yemen',
  'Tadhamon International Islamic Bank',
  'Saba Islamic Bank',
  'International Correspondent Wire (USD)',
  'Other',
];

export interface CalendarDay {
  dayIndex: number; // 1..365
  isoDate: string; // YYYY-MM-DD
  monthIndex: number; // 0..11
  monthShort: string;
  isoWeek: string; // W1..W53
  dayOfMonth: number;
  weekdayShort: string;
  isYemenWeekend: boolean; // Friday (5) or Saturday (6)
}

export interface MonthSpan {
  monthIndex: number;
  label: string;
  count: number;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function getIsoWeekNumber(date: Date): number {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

/**
 * Generates a 365-day operational calendar starting Jan 1 of `year` with ISO weeks (W1-W53)
 * and Yemen weekend shading (Friday & Saturday).
 */
export function build365DayCalendar(year: number): { days: CalendarDay[]; months: MonthSpan[] } {
  const days: CalendarDay[] = [];
  const monthCounts = new Map<number, number>();
  const startUtc = Date.UTC(year, 0, 1);

  for (let i = 0; i < 365; i++) {
    const dt = new Date(startUtc + i * 86400000);
    const m = dt.getUTCMonth();
    const d = dt.getUTCDate();
    const dow = dt.getUTCDay();
    const isoDate = `${dt.getUTCFullYear()}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const weekNum = Math.min(53, Math.max(1, getIsoWeekNumber(dt)));

    days.push({
      dayIndex: i + 1,
      isoDate,
      monthIndex: m,
      monthShort: MONTH_NAMES[m],
      isoWeek: `W${weekNum}`,
      dayOfMonth: d,
      weekdayShort: WEEKDAY_NAMES[dow],
      isYemenWeekend: dow === 5 || dow === 6,
    });
    monthCounts.set(m, (monthCounts.get(m) ?? 0) + 1);
  }

  const months: MonthSpan[] = Array.from(monthCounts.entries()).map(([monthIndex, count]) => ({
    monthIndex,
    label: `${MONTH_NAMES[monthIndex]} ${year}`,
    count,
  }));

  return { days, months };
}

export function roundMoney(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export function roundRate(val: number): number {
  return Math.round((val + Number.EPSILON) * 10000) / 10000;
}

export function findLtaRate(ltaRateId: number): LtaRateRow | undefined {
  return LTA_RATES_28.find((r) => r.id === ltaRateId);
}

export function calculateUnitRateM3(
  rates: {
    waterCostM3: number;
    asphaltKmRate: number;
    nonAsphaltKmRate: number;
    pumpyKmRate: number;
  },
  facility: Pick<HealthFacility, 'kmAsphalt' | 'kmNonAsphalt' | 'kmPumpy'>,
): number {
  return roundRate(
    rates.waterCostM3 +
      facility.kmAsphalt * rates.asphaltKmRate +
      facility.kmNonAsphalt * rates.nonAsphaltKmRate +
      facility.kmPumpy * rates.pumpyKmRate,
  );
}

export function getFacilityLtaUnitRate(facility: HealthFacility): number {
  const rate = findLtaRate(facility.ltaRateId);
  if (!rate) return 0;
  return calculateUnitRateM3(rate, facility);
}

export function getFacilitySubUnitRate(
  facility: HealthFacility,
  subRates: SubcontractorRate[],
): number {
  const match = subRates.find((r) => r.facilityId === facility.id);
  if (!match) return 0;
  return calculateUnitRateM3(match, facility);
}

export function calculateFacilityContractBudgetUsd(facility: HealthFacility): number {
  const totalM3 = (facility.monthlyLiters * facility.durationMonths) / 1000;
  return roundMoney(totalM3 * getFacilityLtaUnitRate(facility));
}

export interface ExecutiveKpis {
  contractedBudgetUsd: number;
  deliveredUsd: number;
  verifiedM3: number;
  invoicedUsd: number;
  paidUsd: number;
  outstandingUsd: number;
  subcontractorCostUsd: number;
  grossMarginUsd: number;
  marginPct: number;
}

export function calculateExecutiveKpis(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  subcontractorRates: SubcontractorRate[];
  clientInvoices: ClientInvoice[];
}): ExecutiveKpis {
  const facilityMap = new Map(params.facilities.map((f) => [f.id, f]));
  const contractedBudgetUsd = roundMoney(
    params.facilities.reduce((sum, f) => sum + calculateFacilityContractBudgetUsd(f), 0),
  );

  let verifiedLiters = 0;
  let deliveredUsd = 0;
  let subcontractorCostUsd = 0;

  for (const d of params.deliveries) {
    if (d.status !== 'Verified') continue;
    const fac = facilityMap.get(d.facilityId);
    if (!fac) continue;
    const m3 = d.qtyLiters / 1000;
    verifiedLiters += d.qtyLiters;
    deliveredUsd += m3 * getFacilityLtaUnitRate(fac);
    subcontractorCostUsd += m3 * getFacilitySubUnitRate(fac, params.subcontractorRates);
  }

  const activeInvoices = params.clientInvoices.filter((inv) => inv.status !== 'void');
  const invoicedUsd = roundMoney(activeInvoices.reduce((sum, inv) => sum + inv.totalUsd, 0));
  const paidUsd = roundMoney(activeInvoices.reduce((sum, inv) => sum + inv.paidUsd, 0));
  const outstandingUsd = roundMoney(Math.max(0, invoicedUsd - paidUsd));
  const deliveredRounded = roundMoney(deliveredUsd);
  const subCostRounded = roundMoney(subcontractorCostUsd);
  const grossMarginUsd = roundMoney(deliveredRounded - subCostRounded);
  const marginPct = deliveredRounded > 0 ? roundMoney((grossMarginUsd / deliveredRounded) * 100) : 0;

  return {
    contractedBudgetUsd,
    deliveredUsd: deliveredRounded,
    verifiedM3: Math.round((verifiedLiters / 1000) * 1000) / 1000,
    invoicedUsd,
    paidUsd,
    outstandingUsd,
    subcontractorCostUsd: subCostRounded,
    grossMarginUsd,
    marginPct,
  };
}

export function buildFacilityFinancialChartData(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  clientInvoices: ClientInvoice[];
}) {
  return params.facilities.map((fac) => {
    const unitRate = getFacilityLtaUnitRate(fac);
    const verifiedM3 = params.deliveries
      .filter((d) => d.facilityId === fac.id && d.status === 'Verified')
      .reduce((acc, d) => acc + d.qtyLiters / 1000, 0);
    const invoicedUsd = params.clientInvoices
      .filter((inv) => inv.status !== 'void')
      .flatMap((inv) => inv.lines)
      .filter((line) => line.facilityId === fac.id)
      .reduce((acc, line) => acc + line.lineTotalUsd, 0);

    const words = fac.name.split(/\s+/);
    const shortName =
      words[0] === 'Ibn' || words[0].startsWith('Al-')
        ? words.slice(0, 2).join(' ').slice(0, 14)
        : words[0].slice(0, 14);
    return {
      facility: shortName,
      fullName: fac.name,
      budgetMonthlyUsd: roundMoney((fac.monthlyLiters / 1000) * unitRate),
      deliveredUsd: roundMoney(verifiedM3 * unitRate),
      invoicedUsd: roundMoney(invoicedUsd),
    };
  });
}

export function buildMonthlyVolumeChartData(deliveries: DailyDelivery[]) {
  const buckets = new Map<string, { month: string; verifiedM3: number; pendingM3: number }>();
  for (let m = 0; m < 6; m++) {
    const key = `2026-${String(m + 1).padStart(2, '0')}`;
    buckets.set(key, { month: `${MONTH_NAMES[m]} 2026`, verifiedM3: 0, pendingM3: 0 });
  }
  for (const d of deliveries) {
    const key = d.deliveryDate.slice(0, 7);
    const monthIdx = Number(d.deliveryDate.slice(5, 7)) - 1;
    if (!buckets.has(key) && monthIdx >= 0 && monthIdx < 12) {
      buckets.set(key, {
        month: `${MONTH_NAMES[monthIdx]} ${d.deliveryDate.slice(0, 4)}`,
        verifiedM3: 0,
        pendingM3: 0,
      });
    }
    const bucket = buckets.get(key);
    if (!bucket) continue;
    if (d.status === 'Verified') {
      bucket.verifiedM3 = Math.round((bucket.verifiedM3 + d.qtyLiters / 1000) * 10) / 10;
    } else if (d.status === 'Pending') {
      bucket.pendingM3 = Math.round((bucket.pendingM3 + d.qtyLiters / 1000) * 10) / 10;
    }
  }
  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => v);
}

export class BillingGateBlockedError extends Error {
  statusCode = 402;
  constructor(message: string) {
    super(message);
    this.name = 'BillingGateBlockedError';
  }
}

export function isWriteBlockedByBillingGate(
  status: SubscriptionStatus,
  gracePeriodEndsAt?: string,
  now: Date = new Date(),
): boolean {
  if (status === 'suspended') return true;
  if (status === 'past_due') {
    if (!gracePeriodEndsAt) return true;
    return now.getTime() > new Date(gracePeriodEndsAt).getTime();
  }
  return false;
}

export function assertWriteAllowed(
  status: SubscriptionStatus,
  gracePeriodEndsAt?: string,
  now: Date = new Date(),
): void {
  if (isWriteBlockedByBillingGate(status, gracePeriodEndsAt, now)) {
    throw new BillingGateBlockedError(
      'HTTP 402 Payment Required: Subscription is suspended. Settle your invoice in Admin → Billing & Subscription to resume write operations.',
    );
  }
}

export function generateClientInvoiceFromDeliveries(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  existingInvoices: ClientInvoice[];
  periodStart: string;
  periodEnd: string;
  clientName: string;
  invoicePrefix: string;
  taxUsd?: number;
  isCreditAdjustment?: boolean;
  adjustmentReason?: string;
}): ClientInvoice {
  if (!params.periodStart || !params.periodEnd || params.periodEnd < params.periodStart) {
    throw new Error('Select a valid start and end date range.');
  }
  if (params.isCreditAdjustment && !params.adjustmentReason?.trim()) {
    throw new Error('Provide an explicit adjustment reason for a credit/adjustment invoice.');
  }

  const facilityMap = new Map(params.facilities.map((f) => [f.id, f]));
  const groupedLiters = new Map<number, number>();

  for (const d of params.deliveries) {
    if (d.status !== 'Verified') continue;
    if (d.deliveryDate < params.periodStart || d.deliveryDate > params.periodEnd) continue;
    if (d.qtyLiters <= 0) continue;
    groupedLiters.set(d.facilityId, (groupedLiters.get(d.facilityId) ?? 0) + d.qtyLiters);
  }

  if (groupedLiters.size === 0) {
    throw new Error('No Verified deliveries found in the selected date range.');
  }

  if (!params.isCreditAdjustment) {
    for (const inv of params.existingInvoices) {
      if (inv.status === 'void') continue;
      const overlaps = inv.periodStart <= params.periodEnd && inv.periodEnd >= params.periodStart;
      if (!overlaps) continue;
      for (const line of inv.lines) {
        if (groupedLiters.has(line.facilityId)) {
          throw new Error(
            `HTTP 409 Conflict: ${line.facilityName} is already billed on ${inv.invoiceNo} (${inv.periodStart} to ${inv.periodEnd}). Enable Credit/Adjustment with a reason to override.`,
          );
        }
      }
    }
  }

  const lines: InvoiceLine[] = [];
  let totalLiters = 0;
  let subtotalUsd = 0;

  for (const [facilityId, liters] of groupedLiters.entries()) {
    const fac = facilityMap.get(facilityId);
    if (!fac) continue;
    const qtyM3 = Math.round((liters / 1000) * 1000) / 1000;
    const unitRateM3 = getFacilityLtaUnitRate(fac);
    const lineTotalUsd = roundMoney(qtyM3 * unitRateM3);
    totalLiters += liters;
    subtotalUsd += lineTotalUsd;
    lines.push({
      facilityId,
      facilityName: fac.name,
      description: `${fac.name} — Verified Water Trucking (${params.periodStart} to ${params.periodEnd})`,
      qtyM3,
      unitRateM3,
      lineTotalUsd,
    });
  }

  const taxUsd = roundMoney(params.taxUsd ?? 0);
  const totalUsd = roundMoney(subtotalUsd + taxUsd);
  const seq = String(params.existingInvoices.length + 1).padStart(3, '0');
  const prefix = params.isCreditAdjustment
    ? `${params.invoicePrefix}ADJ-`
    : params.invoicePrefix;
  const dueDateObj = new Date(`${params.periodEnd}T00:00:00Z`);
  dueDateObj.setUTCDate(dueDateObj.getUTCDate() + 30);

  return {
    id: `cl-inv-${Date.now()}-${seq}`,
    invoiceNo: `${prefix}${params.periodStart.slice(0, 7).replace('-', '')}-${seq}`,
    clientName: params.clientName || 'WHO Yemen',
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    totalLiters,
    totalM3: Math.round((totalLiters / 1000) * 1000) / 1000,
    subtotalUsd: roundMoney(subtotalUsd),
    taxUsd,
    totalUsd,
    paidUsd: 0,
    dueDate: dueDateObj.toISOString().slice(0, 10),
    status: 'draft',
    notes: params.isCreditAdjustment ? `Credit/Adjustment: ${params.adjustmentReason}` : undefined,
    lines,
  };
}

export function generateSubcontractorInvoiceFromDeliveries(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  subcontractorRates: SubcontractorRate[];
  existingInvoices: SubcontractorInvoice[];
  subcontractorId: string;
  subcontractorName: string;
  periodStart: string;
  periodEnd: string;
  invoicePrefix: string;
  waybillBundleRef?: string;
}): SubcontractorInvoice {
  if (!params.periodStart || !params.periodEnd || params.periodEnd < params.periodStart) {
    throw new Error('Select a valid start and end date range.');
  }

  const facilityMap = new Map(params.facilities.map((f) => [f.id, f]));
  const subRateMap = new Map(
    params.subcontractorRates
      .filter((r) => r.subcontractorId === params.subcontractorId)
      .map((r) => [r.facilityId, r]),
  );

  const groupedLiters = new Map<number, number>();
  for (const d of params.deliveries) {
    if (d.status === 'Rejected') continue;
    if (d.deliveryDate < params.periodStart || d.deliveryDate > params.periodEnd) continue;
    if (d.qtyLiters <= 0 || !subRateMap.has(d.facilityId)) continue;
    groupedLiters.set(d.facilityId, (groupedLiters.get(d.facilityId) ?? 0) + d.qtyLiters);
  }

  if (groupedLiters.size === 0) {
    throw new Error('No eligible deliveries found for your assigned facilities in this period.');
  }

  const lines: InvoiceLine[] = [];
  let totalLiters = 0;
  let totalUsd = 0;

  for (const [facilityId, liters] of groupedLiters.entries()) {
    const fac = facilityMap.get(facilityId);
    const rate = subRateMap.get(facilityId);
    if (!fac || !rate) continue;
    const qtyM3 = Math.round((liters / 1000) * 1000) / 1000;
    const unitRateM3 = calculateUnitRateM3(rate, fac);
    const lineTotalUsd = roundMoney(qtyM3 * unitRateM3);
    totalLiters += liters;
    totalUsd += lineTotalUsd;
    lines.push({
      facilityId,
      facilityName: fac.name,
      description: `Haulage: ${fac.name} (${params.periodStart} to ${params.periodEnd})`,
      qtyM3,
      unitRateM3,
      lineTotalUsd,
    });
  }

  const seq = String(params.existingInvoices.length + 1).padStart(3, '0');
  const dueDateObj = new Date(`${params.periodEnd}T00:00:00Z`);
  dueDateObj.setUTCDate(dueDateObj.getUTCDate() + 21);

  return {
    id: `sub-inv-${Date.now()}-${seq}`,
    invoiceNo: `${params.invoicePrefix}${params.periodStart.slice(0, 7).replace('-', '')}-${seq}`,
    subcontractorId: params.subcontractorId,
    subcontractorName: params.subcontractorName,
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    totalLiters,
    totalM3: Math.round((totalLiters / 1000) * 1000) / 1000,
    totalUsd: roundMoney(totalUsd),
    paidUsd: 0,
    dueDate: dueDateObj.toISOString().slice(0, 10),
    status: 'submitted',
    waybillBundleRef: params.waybillBundleRef || undefined,
    lines,
  };
}

export function validatePaymentInput(params: {
  amountUsd: number;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
}): void {
  if (!Number.isFinite(params.amountUsd) || params.amountUsd <= 0) {
    throw new Error('Payment amount must be greater than $0.00.');
  }
  if (params.paymentMethod === 'other' && !params.paymentMethodOther?.trim()) {
    throw new Error('Specify a custom payment method when "Other" is selected.');
  }
}

export function applyConfirmedPaymentToClientInvoice(
  invoice: ClientInvoice,
  paymentAmountUsd: number,
): ClientInvoice {
  const newPaid = roundMoney(invoice.paidUsd + paymentAmountUsd);
  const newStatus =
    newPaid >= invoice.totalUsd ? 'paid' : newPaid > 0 ? 'partially_paid' : invoice.status;
  return { ...invoice, paidUsd: newPaid, status: newStatus };
}

export function applyConfirmedPaymentToSubInvoice(
  invoice: SubcontractorInvoice,
  paymentAmountUsd: number,
): SubcontractorInvoice {
  const newPaid = roundMoney(invoice.paidUsd + paymentAmountUsd);
  const newStatus =
    newPaid >= invoice.totalUsd ? 'paid' : newPaid > 0 ? 'partially_paid' : invoice.status;
  return { ...invoice, paidUsd: newPaid, status: newStatus };
}

export function formatPaymentMethodLabel(payment: Pick<InvoicePayment, 'paymentMethod' | 'paymentMethodOther'>): string {
  if (payment.paymentMethod === 'other' && payment.paymentMethodOther) {
    return `Other: ${payment.paymentMethodOther}`;
  }
  return PAYMENT_METHODS.find((m) => m.code === payment.paymentMethod)?.label ?? payment.paymentMethod;
}

export function formatUsd(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}
