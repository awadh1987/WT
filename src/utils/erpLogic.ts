import { LTA_RATES_28, LtaRateRow } from '../data/phase1Schema';
import {
  Client,
  ClientInvoice,
  Contract,
  DailyDelivery,
  HealthFacility,
  InvoiceLine,
  InvoicePayment,
  PaymentMethodCode,
  PaymentMethodOption,
  RateType,
  SubcontractorInvoice,
  SubcontractorRate,
  SubscriptionStatus,
} from '../types/erp';

export const DEFAULT_FRC_MIN_PPM = 0.2;
export const DEFAULT_FRC_MAX_PPM = 0.5;
export const BUDGET_WARNING_PCT = 85;
export const BUDGET_HARD_CAP_PCT = 100;

export const PAYMENT_METHODS: PaymentMethodOption[] = [
  { code: 'AL_KURAIMI_MKURAIMI', label: 'Al-Kuraimi / mKuraimi', labelAr: 'بنك الكريمي / إم كريمي', category: 'wallet', requiresWalletFields: true, walletProviderDefault: 'Al-Kuraimi / mKuraimi' },
  { code: 'JAWALI', label: 'Jawali Wallet', labelAr: 'محفظة جوالي', category: 'wallet', requiresWalletFields: true, walletProviderDefault: 'Jawali' },
  { code: 'FLOOSAK', label: 'Floosak Wallet', labelAr: 'محفظة فلوسك', category: 'wallet', requiresWalletFields: true, walletProviderDefault: 'Floosak' },
  { code: 'ONECASH', label: 'ONE Cash Wallet', labelAr: 'محفظة ون كاش', category: 'wallet', requiresWalletFields: true, walletProviderDefault: 'ONE Cash' },
  { code: 'EXCHANGE_HOUSE', label: 'Exchange House (Al-Amqi / Al-Najm)', labelAr: 'حوالة صرافة (العمقي / النجم)', category: 'exchange', requiresExchangeOffice: true },
  { code: 'BANK_TRANSFER', label: 'Local Bank Transfer', labelAr: 'تحويل بنكي محلي', category: 'bank' },
  { code: 'USD_BANK_WIRE', label: 'USD International Wire (SWIFT)', labelAr: 'تحويل بنكي دولي بالدولار (سويفت)', category: 'bank' },
  { code: 'CASH_OFFICE', label: 'Cash Office Voucher', labelAr: 'دفع نقدي عبر المكتب / الخزينة', category: 'cash' },
  { code: 'bank_transfer', label: 'Bank Transfer', labelAr: 'تحويل بنكي', category: 'bank' },
  { code: 'kuraimi', label: 'Al-Kuraimi Islamic Microfinance Bank', labelAr: 'بنك الكريمي للتمويل الأصغر الإسلامي', category: 'wallet' },
  { code: 'wire_usd', label: 'International Wire (USD)', labelAr: 'تحويل دولي بالدولار', category: 'bank' },
  { code: 'cheque', label: 'Cheque', labelAr: 'شيك بنكي', category: 'bank' },
  { code: 'cash', label: 'Cash', labelAr: 'نقدي', category: 'cash' },
  { code: 'other', label: 'Other (Specify)', labelAr: 'طريقة أخرى (حدد)', category: 'other' },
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

export function getEffectiveClientUnitRate(facility: HealthFacility): number {
  const computed = getFacilityLtaUnitRate(facility);
  if (computed > 0) return computed;
  const rateRow = findLtaRate(facility.ltaRateId);
  return rateRow?.clientUnitRateUsd ?? 0;
}

export function getFacilitySubUnitRate(
  facility: HealthFacility,
  subRates: SubcontractorRate[],
  subcontractorId?: string,
): number {
  const match = subRates.find(
    (r) =>
      r.facilityId === facility.id &&
      (!subcontractorId || r.subcontractorId === subcontractorId),
  );
  if (!match) return 0;
  if (match.costRateUsd !== undefined && match.costRateUsd > 0) {
    return roundRate(match.costRateUsd);
  }
  return calculateUnitRateM3(match, facility);
}

export function calculateFacilityContractBudgetUsd(facility: HealthFacility): number {
  const totalM3 = (facility.monthlyLiters * facility.durationMonths) / 1000;
  return roundMoney(totalM3 * getEffectiveClientUnitRate(facility));
}

export function calculateClientRevenue(deliveredM3: number, clientUnitRateUsd: number): number {
  return roundMoney(Math.max(0, deliveredM3) * Math.max(0, clientUnitRateUsd));
}

export interface MonthlyVarianceResult {
  plannedM3: number;
  actualM3: number;
  volumeVarianceM3: number;
  monthlyBudgetUsd: number;
  actualBilledUsd: number;
  costVarianceUsd: number;
  costVariancePct: number;
}

export function calculateMonthlyVariance(params: {
  plannedM3: number;
  actualM3: number;
  monthlyBudgetUsd: number;
  actualBilledUsd: number;
}): MonthlyVarianceResult {
  const volumeVarianceM3 = Math.round((params.actualM3 - params.plannedM3) * 1000) / 1000;
  const costVarianceUsd = roundMoney(params.actualBilledUsd - params.monthlyBudgetUsd);
  const costVariancePct =
    params.monthlyBudgetUsd > 0
      ? roundMoney((costVarianceUsd / params.monthlyBudgetUsd) * 100)
      : 0;
  return {
    plannedM3: Math.round(params.plannedM3 * 1000) / 1000,
    actualM3: Math.round(params.actualM3 * 1000) / 1000,
    volumeVarianceM3,
    monthlyBudgetUsd: roundMoney(params.monthlyBudgetUsd),
    actualBilledUsd: roundMoney(params.actualBilledUsd),
    costVarianceUsd,
    costVariancePct,
  };
}

export type BudgetCapStatus = 'ok' | 'warning' | 'blocked';

export interface BudgetCapAlert {
  utilizedUsd: number;
  budgetCapUsd: number | null;
  utilizationPct: number;
  status: BudgetCapStatus;
  warningThresholdPct: number;
  hardCapPct: number;
  message: string;
}

export function evaluateBudgetCapAlert(
  utilizedUsd: number,
  budgetCapUsd?: number | null,
): BudgetCapAlert {
  if (budgetCapUsd === undefined || budgetCapUsd === null || budgetCapUsd <= 0) {
    return {
      utilizedUsd: roundMoney(utilizedUsd),
      budgetCapUsd: null,
      utilizationPct: 0,
      status: 'ok',
      warningThresholdPct: BUDGET_WARNING_PCT,
      hardCapPct: BUDGET_HARD_CAP_PCT,
      message: 'No annual contract budget cap configured.',
    };
  }
  const utilizationPct = roundMoney((utilizedUsd / budgetCapUsd) * 100);
  if (utilizationPct >= BUDGET_HARD_CAP_PCT) {
    return {
      utilizedUsd: roundMoney(utilizedUsd),
      budgetCapUsd: roundMoney(budgetCapUsd),
      utilizationPct,
      status: 'blocked',
      warningThresholdPct: BUDGET_WARNING_PCT,
      hardCapPct: BUDGET_HARD_CAP_PCT,
      message: `Budget hard cap reached (${utilizationPct}% >= 100%). Variation Order required.`,
    };
  }
  if (utilizationPct >= BUDGET_WARNING_PCT) {
    return {
      utilizedUsd: roundMoney(utilizedUsd),
      budgetCapUsd: roundMoney(budgetCapUsd),
      utilizationPct,
      status: 'warning',
      warningThresholdPct: BUDGET_WARNING_PCT,
      hardCapPct: BUDGET_HARD_CAP_PCT,
      message: `Budget utilization warning (${utilizationPct}% >= 85%).`,
    };
  }
  return {
    utilizedUsd: roundMoney(utilizedUsd),
    budgetCapUsd: roundMoney(budgetCapUsd),
    utilizationPct,
    status: 'ok',
    warningThresholdPct: BUDGET_WARNING_PCT,
    hardCapPct: BUDGET_HARD_CAP_PCT,
    message: `Budget utilization within normal range (${utilizationPct}%).`,
  };
}

export function calculateSubcontractorGrossCost(params: {
  rateType?: RateType;
  costRateUsd: number;
  verifiedM3: number;
  tripCount?: number;
}): number {
  const rateType = params.rateType ?? 'per_m3';
  const rate = Math.max(0, params.costRateUsd);
  if (rateType === 'per_trip') {
    return roundMoney(Math.max(0, params.tripCount ?? 1) * rate);
  }
  return roundMoney(Math.max(0, params.verifiedM3) * rate);
}

export function calculateSubcontractorNetPayable(params: {
  grossAmountUsd: number;
  retentionUsd?: number;
  penaltiesUsd?: number;
  advancesUsd?: number;
}): number {
  const net =
    params.grossAmountUsd -
    Math.max(0, params.retentionUsd ?? 0) -
    Math.max(0, params.penaltiesUsd ?? 0) -
    Math.max(0, params.advancesUsd ?? 0);
  return roundMoney(Math.max(0, net));
}

export interface NegativeMarginCheck {
  negativeMargin: boolean;
  effectiveCostPerM3: number;
  clientUnitRateUsd: number;
  spreadPerM3: number;
}

export function detectNegativeMargin(params: {
  clientUnitRateUsd: number;
  costRateUsd: number;
  rateType?: RateType;
  verifiedM3?: number;
  tripCount?: number;
}): NegativeMarginCheck {
  const rateType = params.rateType ?? 'per_m3';
  let effectiveCostPerM3 = params.costRateUsd;
  if (
    rateType === 'per_trip' &&
    params.verifiedM3 &&
    params.verifiedM3 > 0 &&
    params.tripCount &&
    params.tripCount > 0
  ) {
    effectiveCostPerM3 = (params.tripCount * params.costRateUsd) / params.verifiedM3;
  }
  effectiveCostPerM3 = roundRate(effectiveCostPerM3);
  const clientRate = roundRate(params.clientUnitRateUsd);
  return {
    negativeMargin: clientRate > 0 && effectiveCostPerM3 > clientRate,
    effectiveCostPerM3,
    clientUnitRateUsd: clientRate,
    spreadPerM3: roundRate(clientRate - effectiveCostPerM3),
  };
}

export interface FrcComplianceResult {
  valuePpm: number | null;
  minPpm: number;
  maxPpm: number;
  compliant: boolean;
  status: 'compliant' | 'low' | 'high' | 'missing';
}

export function isFrcWithinClientSpec(
  delivery: Pick<DailyDelivery, 'frcMgL' | 'frcChlorinePpm'>,
  client?: Pick<Client, 'defaultFrcMinPpm' | 'defaultFrcMaxPpm'>,
): FrcComplianceResult {
  const minPpm = client?.defaultFrcMinPpm ?? DEFAULT_FRC_MIN_PPM;
  const maxPpm = client?.defaultFrcMaxPpm ?? DEFAULT_FRC_MAX_PPM;
  const valuePpm = delivery.frcChlorinePpm ?? delivery.frcMgL ?? null;
  if (valuePpm === null || !Number.isFinite(valuePpm)) {
    return { valuePpm: null, minPpm, maxPpm, compliant: false, status: 'missing' };
  }
  if (valuePpm < minPpm) {
    return { valuePpm, minPpm, maxPpm, compliant: false, status: 'low' };
  }
  if (valuePpm > maxPpm) {
    return { valuePpm, minPpm, maxPpm, compliant: false, status: 'high' };
  }
  return { valuePpm, minPpm, maxPpm, compliant: true, status: 'compliant' };
}

export function isPodCompliant(
  delivery: Pick<DailyDelivery, 'waybillNo' | 'podSigned'>,
  options?: { strictBoolean?: boolean },
): boolean {
  const hasWaybill = Boolean(delivery.waybillNo && delivery.waybillNo.trim().length > 0);
  if (!hasWaybill) return false;
  if (options?.strictBoolean) return delivery.podSigned === true;
  return delivery.podSigned !== false;
}

export function partitionDeliveriesByPodGate(
  deliveries: DailyDelivery[],
  options?: { strictBoolean?: boolean },
): {
  eligible: DailyDelivery[];
  quarantined: { deliveryId: number; facilityId: number; waybillNo: string; reason: string }[];
} {
  const eligible: DailyDelivery[] = [];
  const quarantined: { deliveryId: number; facilityId: number; waybillNo: string; reason: string }[] = [];
  for (const d of deliveries) {
    const reasons: string[] = [];
    if (!d.waybillNo || !d.waybillNo.trim()) {
      reasons.push('Missing waybill_no');
    }
    if (options?.strictBoolean ? d.podSigned !== true : d.podSigned === false) {
      reasons.push('Unsigned PoD (podSigned is false)');
    }
    if (reasons.length > 0) {
      quarantined.push({
        deliveryId: d.id,
        facilityId: d.facilityId,
        waybillNo: d.waybillNo,
        reason: reasons.join('; '),
      });
    } else {
      eligible.push(d);
    }
  }
  return { eligible, quarantined };
}

export interface FacilityMarginRow {
  facilityId: number;
  facilityName: string;
  clientId?: string;
  contractId?: string;
  subcontractorId?: string;
  vendorCode?: string;
  vendorName?: string;
  rateType: RateType;
  verifiedM3: number;
  verifiedTrips: number;
  clientUnitRateUsd: number;
  costRateUsd: number;
  effectiveCostPerM3: number;
  revenueUsd: number;
  subcontractorCostUsd: number;
  grossMarginUsd: number;
  marginPct: number;
  negativeMargin: boolean;
  spreadPerM3: number;
  variance: MonthlyVarianceResult;
}

export function buildMarginReconciliation(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  subcontractorRates: SubcontractorRate[];
  contracts?: Contract[];
  clientId?: string;
  contractId?: string;
  subcontractorId?: string;
}): {
  totalVerifiedM3: number;
  totalRevenueUsd: number;
  totalSubcontractorCostUsd: number;
  grossMarginUsd: number;
  marginPct: number;
  negativeMarginCount: number;
  negativeMarginAlerts: FacilityMarginRow[];
  budgetCapAlert: BudgetCapAlert;
  rows: FacilityMarginRow[];
} {
  const filteredFacilities = params.facilities.filter(
    (f) =>
      !f.deletedAt &&
      f.isActive !== false &&
      (!params.clientId || f.clientId === params.clientId) &&
      (!params.contractId || f.contractId === params.contractId),
  );
  const rows: FacilityMarginRow[] = [];
  let totalVerifiedM3 = 0;
  let totalRevenueUsd = 0;
  let totalSubcontractorCostUsd = 0;

  for (const fac of filteredFacilities) {
    const rateEntry = params.subcontractorRates.find(
      (r) =>
        r.facilityId === fac.id &&
        (!params.subcontractorId || r.subcontractorId === params.subcontractorId),
    );
    if (params.subcontractorId && !rateEntry) continue;

    const facDeliveries = params.deliveries.filter(
      (d) =>
        !d.deletedAt &&
        d.facilityId === fac.id &&
        d.status === 'Verified' &&
        (!params.clientId || !d.clientId || d.clientId === params.clientId) &&
        (!params.contractId || !d.contractId || d.contractId === params.contractId) &&
        (!params.subcontractorId || !d.subcontractorId || d.subcontractorId === params.subcontractorId),
    );

    const verifiedM3 = facDeliveries.reduce(
      (sum, d) => sum + (d.deliveredM3 ?? d.qtyLiters / 1000),
      0,
    );
    const verifiedTrips = facDeliveries.reduce((sum, d) => sum + (d.tripCount ?? 1), 0);
    const plannedM3 = facDeliveries.reduce((sum, d) => sum + (d.plannedM3 ?? 0), 0);

    const clientUnitRateUsd = getEffectiveClientUnitRate(fac);
    const rateType: RateType = rateEntry?.rateType ?? 'per_m3';
    const costRateUsd = rateEntry
      ? rateEntry.costRateUsd && rateEntry.costRateUsd > 0
        ? roundRate(rateEntry.costRateUsd)
        : calculateUnitRateM3(rateEntry, fac)
      : 0;

    const revenueUsd = calculateClientRevenue(verifiedM3, clientUnitRateUsd);
    const subcontractorCostUsd = rateEntry
      ? calculateSubcontractorGrossCost({
          rateType,
          costRateUsd,
          verifiedM3,
          tripCount: verifiedTrips,
        })
      : 0;
    const grossMarginUsd = roundMoney(revenueUsd - subcontractorCostUsd);
    const marginPct = revenueUsd > 0 ? roundMoney((grossMarginUsd / revenueUsd) * 100) : 0;
    const negCheck = detectNegativeMargin({
      clientUnitRateUsd,
      costRateUsd,
      rateType,
      verifiedM3,
      tripCount: verifiedTrips,
    });
    const monthlyBudgetUsd = roundMoney((fac.monthlyLiters / 1000) * clientUnitRateUsd);
    const variance = calculateMonthlyVariance({
      plannedM3,
      actualM3: verifiedM3,
      monthlyBudgetUsd,
      actualBilledUsd: revenueUsd,
    });

    totalVerifiedM3 += verifiedM3;
    totalRevenueUsd += revenueUsd;
    totalSubcontractorCostUsd += subcontractorCostUsd;

    rows.push({
      facilityId: fac.id,
      facilityName: fac.name,
      clientId: fac.clientId,
      contractId: fac.contractId,
      subcontractorId: rateEntry?.subcontractorId,
      vendorCode: rateEntry?.vendorCode,
      vendorName: rateEntry?.vendorName ?? rateEntry?.subcontractorName,
      rateType,
      verifiedM3: Math.round(verifiedM3 * 1000) / 1000,
      verifiedTrips,
      clientUnitRateUsd,
      costRateUsd,
      effectiveCostPerM3: negCheck.effectiveCostPerM3,
      revenueUsd,
      subcontractorCostUsd,
      grossMarginUsd,
      marginPct,
      negativeMargin: negCheck.negativeMargin,
      spreadPerM3: negCheck.spreadPerM3,
      variance,
    });
  }

  const revenueRounded = roundMoney(totalRevenueUsd);
  const costRounded = roundMoney(totalSubcontractorCostUsd);
  const grossMarginUsd = roundMoney(revenueRounded - costRounded);
  const marginPct = revenueRounded > 0 ? roundMoney((grossMarginUsd / revenueRounded) * 100) : 0;
  const negativeMarginAlerts = rows.filter((r) => r.negativeMargin);

  let budgetCapUsd: number | null = null;
  if (params.contracts && params.contracts.length > 0) {
    const matchedContracts = params.contracts.filter(
      (c) =>
        c.status === 'active' &&
        (!params.clientId || c.clientId === params.clientId) &&
        (!params.contractId || c.contractId === params.contractId),
    );
    const sumCap = matchedContracts.reduce((sum, c) => sum + (c.annualBudgetCapUsd ?? 0), 0);
    if (sumCap > 0) budgetCapUsd = sumCap;
  }

  return {
    totalVerifiedM3: Math.round(totalVerifiedM3 * 1000) / 1000,
    totalRevenueUsd: revenueRounded,
    totalSubcontractorCostUsd: costRounded,
    grossMarginUsd,
    marginPct,
    negativeMarginCount: negativeMarginAlerts.length,
    negativeMarginAlerts,
    budgetCapAlert: evaluateBudgetCapAlert(revenueRounded, budgetCapUsd),
    rows,
  };
}

export interface ExecutiveKpis {
  activeFacilityCount?: number;
  contractedLiters?: number;
  contractedM3?: number;
  contractedBudgetUsd: number;
  deliveredUsd: number;
  verifiedRevenueUsd?: number;
  verifiedLiters?: number;
  verifiedM3: number;
  pendingLiters?: number;
  pendingM3?: number;
  pendingRevenueUsd?: number;
  totalDeliveredLiters?: number;
  totalDeliveredM3?: number;
  remainingBudgetUsd?: number;
  remainingLiters?: number;
  remainingVerifiedLiters?: number;
  volumeFulfillmentPct?: number;
  verifiedVolumeFulfillmentPct?: number;
  invoicedUsd: number;
  paidUsd: number;
  outstandingUsd: number;
  subcontractorCostUsd: number;
  accruedSubcontractorCostUsd?: number;
  certifiedPayableUsd?: number;
  paidSubcontractorUsd?: number;
  grossMarginUsd: number;
  netGrossMarginUsd?: number;
  marginPct: number;
  budgetUtilizationPct?: number;
  budgetAlertStatus?: BudgetCapStatus;
  configuredAnnualBudgetCapUsd?: number | null;
  effectiveBudgetCapUsd?: number | null;
  budgetCapSource?: 'contract' | 'workspace_settings' | 'contracts' | 'contracted_budget_fallback' | 'none';
  negativeMarginCount?: number;
}

export function calculateExecutiveKpis(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  subcontractorRates: SubcontractorRate[];
  clientInvoices: ClientInvoice[];
  subcontractorInvoices?: SubcontractorInvoice[];
  contracts?: Contract[];
  annualBudgetCapUsd?: number | null;
  clientId?: string;
  contractId?: string;
  subcontractorId?: string;
}): ExecutiveKpis {
  const scopedFacilities = params.facilities.filter(
    (f) =>
      !f.deletedAt &&
      f.isActive !== false &&
      (!params.clientId || f.clientId === params.clientId) &&
      (!params.contractId || f.contractId === params.contractId) &&
      (!params.subcontractorId ||
        params.subcontractorRates.some(
          (r) => r.facilityId === f.id && r.subcontractorId === params.subcontractorId,
        )),
  );
  const facilityMap = new Map(scopedFacilities.map((f) => [f.id, f]));
  const contractedLiters = scopedFacilities.reduce(
    (sum, f) => sum + Math.round((f.monthlyLiters || 0) * (f.durationMonths || 1)),
    0,
  );
  const contractedM3 = Math.round((contractedLiters / 1000) * 1000) / 1000;
  const contractedBudgetUsd = roundMoney(
    scopedFacilities.reduce((sum, f) => sum + calculateFacilityContractBudgetUsd(f), 0),
  );

  let verifiedLitersTotal = 0;
  let pendingLitersTotal = 0;
  let verifiedM3Total = 0;
  let pendingM3Total = 0;
  let deliveredUsd = 0;
  let pendingRevenueUsd = 0;
  let subcontractorCostUsd = 0;
  let negativeMarginCount = 0;
  const flaggedFacs = new Set<number>();

  for (const d of params.deliveries) {
    if (d.deletedAt) continue;
    if (params.clientId && d.clientId && d.clientId !== params.clientId) continue;
    if (params.contractId && d.contractId && d.contractId !== params.contractId) continue;
    if (params.subcontractorId && d.subcontractorId && d.subcontractorId !== params.subcontractorId) continue;
    const fac = facilityMap.get(d.facilityId);
    if (!fac) continue;
    const liters = Math.round(d.qtyLiters ?? (d.deliveredM3 ?? 0) * 1000);
    const m3 = d.deliveredM3 ?? liters / 1000;
    const clientRate = getEffectiveClientUnitRate(fac);
    if (d.status === 'Pending') {
      pendingLitersTotal += liters;
      pendingM3Total += m3;
      pendingRevenueUsd += calculateClientRevenue(m3, clientRate);
      continue;
    }
    if (d.status !== 'Verified') continue;
    const trips = d.tripCount ?? 1;
    const subEntry = params.subcontractorRates.find(
      (r) =>
        r.facilityId === fac.id &&
        (!params.subcontractorId || r.subcontractorId === params.subcontractorId),
    );
    const rateType: RateType = subEntry?.rateType ?? 'per_m3';
    const subRate = subEntry
      ? subEntry.costRateUsd && subEntry.costRateUsd > 0
        ? roundRate(subEntry.costRateUsd)
        : calculateUnitRateM3(subEntry, fac)
      : 0;
    verifiedLitersTotal += liters;
    verifiedM3Total += m3;
    deliveredUsd += calculateClientRevenue(m3, clientRate);
    if (subEntry) {
      subcontractorCostUsd += calculateSubcontractorGrossCost({
        rateType,
        costRateUsd: subRate,
        verifiedM3: m3,
        tripCount: trips,
      });
      if (
        !flaggedFacs.has(fac.id) &&
        detectNegativeMargin({
          clientUnitRateUsd: clientRate,
          costRateUsd: subRate,
          rateType,
          verifiedM3: m3,
          tripCount: trips,
        }).negativeMargin
      ) {
        flaggedFacs.add(fac.id);
        negativeMarginCount += 1;
      }
    }
  }

  const activeInvoices = params.clientInvoices.filter(
    (inv) =>
      inv.status !== 'void' &&
      (!params.clientId || inv.clientId === params.clientId) &&
      (!params.contractId || inv.contractId === params.contractId),
  );
  const invoicedUsd = roundMoney(activeInvoices.reduce((sum, inv) => sum + inv.totalUsd, 0));
  const paidUsd = roundMoney(activeInvoices.reduce((sum, inv) => sum + inv.paidUsd, 0));
  const outstandingUsd = roundMoney(Math.max(0, invoicedUsd - paidUsd));

  const activeSubCerts = (params.subcontractorInvoices ?? []).filter(
    (inv) =>
      String(inv.status) !== 'void' &&
      inv.status !== 'rejected' &&
      (!params.subcontractorId || inv.subcontractorId === params.subcontractorId) &&
      (!params.clientId || !inv.clientId || inv.clientId === params.clientId) &&
      (!params.contractId || !inv.contractId || inv.contractId === params.contractId),
  );
  const certifiedPayableUsd = roundMoney(
    activeSubCerts.reduce((sum, inv) => sum + (inv.netPayableUsd ?? inv.totalUsd), 0),
  );
  const paidSubcontractorUsd = roundMoney(
    activeSubCerts.reduce((sum, inv) => sum + (inv.paidUsd ?? 0), 0),
  );

  const deliveredRounded = roundMoney(deliveredUsd);
  const pendingRevRounded = roundMoney(pendingRevenueUsd);
  const subCostRounded = roundMoney(subcontractorCostUsd);
  const grossMarginUsd = roundMoney(deliveredRounded - subCostRounded);
  const marginPct = deliveredRounded > 0 ? roundMoney((grossMarginUsd / deliveredRounded) * 100) : 0;
  const totalDeliveredLiters = verifiedLitersTotal + pendingLitersTotal;
  const totalDeliveredM3 = Math.round((totalDeliveredLiters / 1000) * 1000) / 1000;
  const remainingBudgetUsd = roundMoney(Math.max(0, contractedBudgetUsd - deliveredRounded));
  const remainingLiters = Math.max(0, contractedLiters - totalDeliveredLiters);
  const remainingVerifiedLiters = Math.max(0, contractedLiters - verifiedLitersTotal);
  const budgetUtilizationPct =
    contractedBudgetUsd > 0 ? roundMoney((deliveredRounded / contractedBudgetUsd) * 100) : 0;
  const volumeFulfillmentPct =
    contractedLiters > 0 ? roundMoney((totalDeliveredLiters / contractedLiters) * 100) : 0;
  const verifiedVolumeFulfillmentPct =
    contractedLiters > 0 ? roundMoney((verifiedLitersTotal / contractedLiters) * 100) : 0;

  let configuredCap: number | null = null;
  let budgetCapSource: ExecutiveKpis['budgetCapSource'] = 'none';
  if (params.annualBudgetCapUsd && params.annualBudgetCapUsd > 0) {
    configuredCap = roundMoney(params.annualBudgetCapUsd);
    budgetCapSource = 'workspace_settings';
  }
  if (configuredCap === null && params.contracts && params.contracts.length > 0) {
    const matched = params.contracts.filter(
      (c) =>
        c.status === 'active' &&
        (!params.clientId || c.clientId === params.clientId) &&
        (!params.contractId || c.contractId === params.contractId),
    );
    const sumCap = matched.reduce((sum, c) => sum + (c.annualBudgetCapUsd ?? 0), 0);
    if (sumCap > 0) {
      configuredCap = roundMoney(sumCap);
      budgetCapSource = params.contractId ? 'contract' : 'contracts';
    }
  }
  let effectiveCap = configuredCap;
  if (effectiveCap === null && contractedBudgetUsd > 0) {
    effectiveCap = contractedBudgetUsd;
    budgetCapSource = 'contracted_budget_fallback';
  }
  const capAlert = evaluateBudgetCapAlert(deliveredRounded, effectiveCap);

  return {
    activeFacilityCount: scopedFacilities.length,
    contractedLiters,
    contractedM3,
    contractedBudgetUsd,
    deliveredUsd: deliveredRounded,
    verifiedRevenueUsd: deliveredRounded,
    verifiedLiters: verifiedLitersTotal,
    verifiedM3: Math.round(verifiedM3Total * 1000) / 1000,
    pendingLiters: pendingLitersTotal,
    pendingM3: Math.round(pendingM3Total * 1000) / 1000,
    pendingRevenueUsd: pendingRevRounded,
    totalDeliveredLiters,
    totalDeliveredM3,
    remainingBudgetUsd,
    remainingLiters,
    remainingVerifiedLiters,
    volumeFulfillmentPct,
    verifiedVolumeFulfillmentPct,
    invoicedUsd,
    paidUsd,
    outstandingUsd,
    subcontractorCostUsd: subCostRounded,
    accruedSubcontractorCostUsd: subCostRounded,
    certifiedPayableUsd,
    paidSubcontractorUsd,
    grossMarginUsd,
    netGrossMarginUsd: grossMarginUsd,
    marginPct,
    budgetUtilizationPct,
    budgetAlertStatus: capAlert.status,
    configuredAnnualBudgetCapUsd: configuredCap,
    effectiveBudgetCapUsd: effectiveCap,
    budgetCapSource,
    negativeMarginCount,
  };
}

export function buildFacilityFinancialChartData(params: {
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  clientInvoices: ClientInvoice[];
}) {
  return params.facilities
    .filter((fac) => !fac.deletedAt && fac.isActive !== false)
    .map((fac) => {
    const unitRate = getFacilityLtaUnitRate(fac);
    const verifiedM3 = params.deliveries
      .filter((d) => !d.deletedAt && d.facilityId === fac.id && d.status === 'Verified')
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
      facilityId: fac.id,
      facility: shortName,
      fullName: fac.name,
      budgetMonthlyUsd: roundMoney((fac.monthlyLiters / 1000) * unitRate),
      deliveredUsd: roundMoney(verifiedM3 * unitRate),
      invoicedUsd: roundMoney(invoicedUsd),
    };
  });
}

export function buildMonthlyVolumeChartData(deliveries: DailyDelivery[]) {
  const buckets = new Map<
    string,
    { monthKey: string; month: string; verifiedM3: number; pendingM3: number; verifiedL: number; pendingL: number }
  >();
  for (let m = 0; m < 6; m++) {
    const key = `2026-${String(m + 1).padStart(2, '0')}`;
    buckets.set(key, {
      monthKey: key,
      month: `${MONTH_NAMES[m]} 2026`,
      verifiedM3: 0,
      pendingM3: 0,
      verifiedL: 0,
      pendingL: 0,
    });
  }
  for (const d of deliveries) {
    if (d.deletedAt) continue;
    const key = d.deliveryDate.slice(0, 7);
    const monthIdx = Number(d.deliveryDate.slice(5, 7)) - 1;
    if (!buckets.has(key) && monthIdx >= 0 && monthIdx < 12) {
      buckets.set(key, {
        monthKey: key,
        month: `${MONTH_NAMES[monthIdx]} ${d.deliveryDate.slice(0, 4)}`,
        verifiedM3: 0,
        pendingM3: 0,
        verifiedL: 0,
        pendingL: 0,
      });
    }
    const bucket = buckets.get(key);
    if (!bucket) continue;
    if (d.status === 'Verified') {
      bucket.verifiedM3 = Math.round((bucket.verifiedM3 + d.qtyLiters / 1000) * 10) / 10;
      bucket.verifiedL += d.qtyLiters;
    } else if (d.status === 'Pending') {
      bucket.pendingM3 = Math.round((bucket.pendingM3 + d.qtyLiters / 1000) * 10) / 10;
      bucket.pendingL += d.qtyLiters;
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
  clientId?: string;
  contractId?: string;
  currency?: string;
  vatOrFeeUsd?: number;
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

  const facilityMap = new Map(
    params.facilities
      .filter(
        (f) =>
          (!params.clientId || f.clientId === params.clientId) &&
          (!params.contractId || f.contractId === params.contractId),
      )
      .map((f) => [f.id, f]),
  );
  const groupedLiters = new Map<number, number>();

  for (const d of params.deliveries) {
    if (d.status !== 'Verified') continue;
    if (d.deliveryDate < params.periodStart || d.deliveryDate > params.periodEnd) continue;
    if (d.qtyLiters <= 0 || !facilityMap.has(d.facilityId)) continue;
    if (params.clientId && d.clientId && d.clientId !== params.clientId) continue;
    if (params.contractId && d.contractId && d.contractId !== params.contractId) continue;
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
    const unitRateM3 = getEffectiveClientUnitRate(fac);
    const lineTotalUsd = calculateClientRevenue(qtyM3, unitRateM3);
    totalLiters += liters;
    subtotalUsd += lineTotalUsd;
    lines.push({
      facilityId,
      clientId: fac.clientId ?? params.clientId,
      contractId: fac.contractId ?? params.contractId,
      rateCode: fac.assignedRateCode,
      facilityName: fac.name,
      description: `${fac.name} — Verified Water Trucking (${params.periodStart} to ${params.periodEnd})`,
      qtyM3,
      clientUnitRateUsd: unitRateM3,
      unitRateM3,
      lineTotalUsd,
    });
  }

  const taxUsd = roundMoney(params.taxUsd ?? 0);
  const vatOrFeeUsd = roundMoney(params.vatOrFeeUsd ?? 0);
  const totalUsd = roundMoney(subtotalUsd + taxUsd + vatOrFeeUsd);
  const seq = String(params.existingInvoices.length + 1).padStart(3, '0');
  const prefix = params.isCreditAdjustment
    ? `${params.invoicePrefix}ADJ-`
    : params.invoicePrefix;
  const dueDateObj = new Date(`${params.periodEnd}T00:00:00Z`);
  dueDateObj.setUTCDate(dueDateObj.getUTCDate() + 30);

  return {
    id: `cl-inv-${Date.now()}-${seq}`,
    invoiceNo: `${prefix}${params.periodStart.slice(0, 7).replace('-', '')}-${seq}`,
    clientId: params.clientId,
    contractId: params.contractId,
    clientName: params.clientName.trim() || 'Client',
    currency: params.currency ?? 'USD',
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    totalLiters,
    totalM3: Math.round((totalLiters / 1000) * 1000) / 1000,
    subtotalUsd: roundMoney(subtotalUsd),
    vatOrFeeUsd,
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
  clientId?: string;
  contractId?: string;
  vendorCode?: string;
  vendorName?: string;
  certNo?: string;
  billingPeriod?: string;
  retentionUsd?: number;
  penaltiesUsd?: number;
  advancesUsd?: number;
  strictPodSigned?: boolean;
  waybillBundleRef?: string;
}): SubcontractorInvoice {
  if (!params.periodStart || !params.periodEnd || params.periodEnd < params.periodStart) {
    throw new Error('Select a valid start and end date range.');
  }

  const facilityMap = new Map(params.facilities.map((f) => [f.id, f]));
  const subRateMap = new Map(
    params.subcontractorRates
      .filter(
        (r) =>
          r.subcontractorId === params.subcontractorId &&
          (!params.clientId || !r.clientId || r.clientId === params.clientId) &&
          (!params.contractId || !r.contractId || r.contractId === params.contractId),
      )
      .map((r) => [r.facilityId, r]),
  );

  const periodCandidates = params.deliveries.filter(
    (d) =>
      d.status !== 'Rejected' &&
      d.deliveryDate >= params.periodStart &&
      d.deliveryDate <= params.periodEnd &&
      d.qtyLiters > 0 &&
      subRateMap.has(d.facilityId) &&
      (!params.clientId || !d.clientId || d.clientId === params.clientId) &&
      (!params.contractId || !d.contractId || d.contractId === params.contractId),
  );

  if (periodCandidates.length === 0) {
    throw new Error('No eligible deliveries found for your assigned facilities in this period.');
  }

  // Enforce PoD Gate: block unsigned deliveries or missing waybill numbers
  const { eligible, quarantined } = partitionDeliveriesByPodGate(periodCandidates, {
    strictBoolean: params.strictPodSigned,
  });

  if (eligible.length === 0) {
    throw new Error(
      `PoD Gate blocked all ${quarantined.length} delivery row(s): signed PoD and waybill number are required for payment certificates.`,
    );
  }

  const grouped = new Map<number, { liters: number; trips: number }>();
  for (const d of eligible) {
    const prev = grouped.get(d.facilityId) ?? { liters: 0, trips: 0 };
    grouped.set(d.facilityId, {
      liters: prev.liters + d.qtyLiters,
      trips: prev.trips + (d.tripCount ?? 1),
    });
  }

  const lines: InvoiceLine[] = [];
  let totalLiters = 0;
  let grossAmountUsd = 0;

  for (const [facilityId, agg] of grouped.entries()) {
    const fac = facilityMap.get(facilityId);
    const rate = subRateMap.get(facilityId);
    if (!fac || !rate) continue;
    const qtyM3 = Math.round((agg.liters / 1000) * 1000) / 1000;
    const rateType: RateType = rate.rateType ?? 'per_m3';
    const costRateUsd =
      rate.costRateUsd && rate.costRateUsd > 0
        ? roundRate(rate.costRateUsd)
        : calculateUnitRateM3(rate, fac);
    const lineTotalUsd = calculateSubcontractorGrossCost({
      rateType,
      costRateUsd,
      verifiedM3: qtyM3,
      tripCount: agg.trips,
    });
    const effectiveUnitM3 = qtyM3 > 0 ? roundRate(lineTotalUsd / qtyM3) : costRateUsd;
    totalLiters += agg.liters;
    grossAmountUsd += lineTotalUsd;
    lines.push({
      facilityId,
      clientId: fac.clientId ?? params.clientId,
      contractId: fac.contractId ?? params.contractId,
      subcontractorId: params.subcontractorId,
      facilityName: fac.name,
      description: `Haulage: ${fac.name} (${params.periodStart} to ${params.periodEnd})`,
      qtyM3,
      tripCount: agg.trips,
      rateType,
      costRateUsd,
      unitRateM3: effectiveUnitM3,
      podSigned: true,
      lineTotalUsd,
    });
  }

  const grossRounded = roundMoney(grossAmountUsd);
  const retentionUsd = roundMoney(Math.max(0, params.retentionUsd ?? 0));
  const penaltiesUsd = roundMoney(Math.max(0, params.penaltiesUsd ?? 0));
  const advancesUsd = roundMoney(Math.max(0, params.advancesUsd ?? 0));
  const netPayableUsd = calculateSubcontractorNetPayable({
    grossAmountUsd: grossRounded,
    retentionUsd,
    penaltiesUsd,
    advancesUsd,
  });

  const seq = String(params.existingInvoices.length + 1).padStart(3, '0');
  const dueDateObj = new Date(`${params.periodEnd}T00:00:00Z`);
  dueDateObj.setUTCDate(dueDateObj.getUTCDate() + 21);

  return {
    id: `sub-inv-${Date.now()}-${seq}`,
    invoiceNo: `${params.invoicePrefix}${params.periodStart.slice(0, 7).replace('-', '')}-${seq}`,
    certNo: params.certNo ?? `CERT-${params.periodStart.slice(0, 7).replace('-', '')}-${seq}`,
    subcontractorId: params.subcontractorId,
    subcontractorName: params.subcontractorName,
    vendorCode: params.vendorCode,
    vendorName: params.vendorName ?? params.subcontractorName,
    clientId: params.clientId,
    contractId: params.contractId,
    billingPeriod: params.billingPeriod ?? params.periodStart.slice(0, 7),
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    totalLiters,
    totalM3: Math.round((totalLiters / 1000) * 1000) / 1000,
    grossAmountUsd: grossRounded,
    retentionUsd,
    penaltiesUsd,
    advancesUsd,
    netPayableUsd,
    totalUsd: netPayableUsd,
    paidUsd: 0,
    dueDate: dueDateObj.toISOString().slice(0, 10),
    status: 'submitted',
    waybillBundleRef: params.waybillBundleRef || undefined,
    notes:
      quarantined.length > 0
        ? `PoD Gate excluded ${quarantined.length} unsigned/missing-waybill row(s).`
        : undefined,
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
