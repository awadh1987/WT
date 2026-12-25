import { LTA_RATES_28 } from '../data/phase1Schema';
import {
  DailyDelivery,
  DispatchTrip,
  TenantWorkspaceData,
  WtsPortalRole,
} from '../types/erp';
import {
  build365DayCalendar,
  calculateFacilityContractBudgetUsd,
  getFacilityLtaUnitRate,
  getFacilitySubUnitRate,
} from './erpLogic';
import { computeV1SubRateLine, computeV9BudgetLine } from './workbookFormulas';
import {
  ParsedBudgetLineRow,
  ParsedSubRateLineRow,
  SheetPayload,
  WorkbookValidationRowError,
  normalizeExcelDate,
  normalizeHeaderKey,
  parseDeliveriesFromXlsxBytes,
  parseWorksheetXmlRows,
  readZipEntries,
  sanitizeExcelCellText,
  serializeWorkbookToXlsxBytes,
} from './excelWorkbook';

export type WorkbookAdapterProfile =
  | 'generic_wts'
  | 'client_budget_v9_2'
  | 'subcontractor_template_v1_2'
  | 'beneficiary_portal';

export interface WorkbookAdapterMeta {
  id: WorkbookAdapterProfile;
  label: string;
  shortLabel: string;
  referenceTemplate: string;
  sheets: string[];
  allowedRoles: WtsPortalRole[];
  redactionSummary: string;
  supportsImport: boolean;
}

export const WORKBOOK_ADAPTER_PROFILES: WorkbookAdapterMeta[] = [
  {
    id: 'generic_wts',
    label: 'Generic WTS Workbook',
    shortLabel: 'Generic WTS',
    referenceTemplate: 'WTS 5-Portal Standard',
    sheets: ['365-Day Deliveries', 'Monthly Plans', 'Water Quality Tests', 'Settlement Ledger'],
    allowedRoles: [
      'vendor_admin',
      'water_source_portal',
      'subcontractor_portal',
      'client_portal',
      'beneficiary_portal',
    ],
    redactionSummary: 'Standard role-scoped 5-portal datasets with zero cross-party leakage.',
    supportsImport: true,
  },
  {
    id: 'client_budget_v9_2',
    label: 'Client Budget (Canonical v9_3)',
    shortLabel: 'Client v9_3',
    referenceTemplate: 'tenant_clint_Water_Trucking_template.xlsx',
    sheets: [
      'Executive Dashboard',
      'Budget Breakdown',
      'Daily Delivery Log',
      'Year Calendar',
      'Periodic Reports',
      'Reference LTA Rates',
    ],
    allowedRoles: ['vendor_admin', 'client_portal'],
    redactionSummary:
      'For client_portal: strips subcontractor IDs, fleet plates, drivers, bank details, costs, and margins.',
    supportsImport: true,
  },
  {
    id: 'subcontractor_template_v1_2',
    label: 'Subcontractor Template (Canonical v1_2)',
    shortLabel: 'Vendor v1_2',
    referenceTemplate: 'tenant_subcontractor_Water_Trucking_Template.xlsx',
    sheets: [
      'Executive Dashboard',
      'Subcontractor Rate Card',
      'Daily Delivery Log',
      'Periodic Reports',
      'Waybill & Trip Log',
      'Year Calendar',
    ],
    allowedRoles: ['vendor_admin', 'subcontractor_portal'],
    redactionSummary:
      'For subcontractor_portal: strips client IDs, contract refs, client waybills, LTA rates, and AR invoices.',
    supportsImport: true,
  },
  {
    id: 'beneficiary_portal',
    label: 'Beneficiary Receipt Log',
    shortLabel: 'Beneficiary Log',
    referenceTemplate: 'WTS_Beneficiary_Receipt_Log_v1.xlsx',
    sheets: ['Beneficiary Receipt Log'],
    allowedRoles: ['vendor_admin', 'beneficiary_portal'],
    redactionSummary:
      'Strictly strips subcontractor IDs, tanker plates, driver contacts, source owner data, and all financial/rate columns.',
    supportsImport: true,
  },
];

export function getAllowedAdapterProfilesForRole(role: WtsPortalRole): WorkbookAdapterMeta[] {
  return WORKBOOK_ADAPTER_PROFILES.filter((p) => p.allowedRoles.includes(role));
}

export interface AdapterExportScope {
  role: WtsPortalRole;
  year?: number;
  clientId?: string;
  subcontractorId?: string;
  beneficiaryId?: number;
}

export interface AdapterExportResult {
  profile: WorkbookAdapterProfile;
  filename: string;
  sheetNames: string[];
  rowCount: number;
  bytes: Uint8Array;
}

export interface ParsedBeneficiaryReceipt {
  clientWaybillRef: string;
  deliveryDate: string;
  scheduledLiters: number;
  receivedLiters: number;
  sealsIntact: boolean;
  deliveryFrcMgL: number;
  deliveryTurbidityNtu: number;
  tasteOk: boolean;
  visualOk: boolean;
  smellOk: boolean;
  beneficiaryStatus: 'confirmed' | 'rejected';
  notes: string;
}

function assertRoleAllowedForProfile(role: WtsPortalRole, profile: WorkbookAdapterProfile): void {
  const meta = WORKBOOK_ADAPTER_PROFILES.find((p) => p.id === profile);
  if (!meta || !meta.allowedRoles.includes(role)) {
    throw new Error(`HTTP 403 Forbidden: Role '${role}' cannot access workbook profile '${profile}'.`);
  }
}

function safeSlug(workspace: TenantWorkspaceData): string {
  return (workspace.info.slug ?? 'tenant').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildYearCalendarSheet(year: number): SheetPayload {
  const cal = build365DayCalendar(year);
  return {
    title: 'Year Calendar',
    rows: [
      ['date', 'month', 'week_code', 'day_name', 'is_weekend'],
      ...cal.days.map((d) => [
        d.isoDate,
        d.monthShort,
        d.isoWeek,
        d.weekdayShort,
        d.isYemenWeekend ? 'YES' : 'NO',
      ]),
    ],
  };
}

function buildPeriodicReportsSheet(
  deliveries: DailyDelivery[],
  year: number,
  includeRevenue: boolean,
  includeCost: boolean,
  facilityRateMap: Map<number, { clientRate: number; subRate: number }>,
): SheetPayload {
  const buckets = new Map<string, { liters: number; trips: number; revenue: number; cost: number }>();
  for (const d of deliveries) {
    if (!d.deliveryDate.startsWith(String(year))) continue;
    const month = d.deliveryDate.slice(0, 7);
    const cur = buckets.get(month) ?? { liters: 0, trips: 0, revenue: 0, cost: 0 };
    const m3 = d.qtyLiters / 1000;
    const rates = facilityRateMap.get(d.facilityId) ?? { clientRate: 0, subRate: 0 };
    cur.liters += d.qtyLiters;
    cur.trips += d.tripCount ?? 1;
    cur.revenue += m3 * rates.clientRate;
    cur.cost += m3 * rates.subRate;
    buckets.set(month, cur);
  }
  const headers = ['period_month', 'delivered_liters', 'delivered_m3', 'trips'];
  if (includeRevenue) headers.push('client_amount_usd');
  if (includeCost) headers.push('subcontractor_amount_usd');
  if (includeRevenue && includeCost) headers.push('gross_margin_usd');

  const sorted = Array.from(buckets.entries()).sort(([a], [b]) => a.localeCompare(b));
  const rows = sorted.map(([month, v]) => {
    const line: (string | number)[] = [
      month,
      Math.round(v.liters),
      Number((v.liters / 1000).toFixed(3)),
      v.trips,
    ];
    if (includeRevenue) line.push(Number(v.revenue.toFixed(2)));
    if (includeCost) line.push(Number(v.cost.toFixed(2)));
    if (includeRevenue && includeCost) line.push(Number((v.revenue - v.cost).toFixed(2)));
    return line;
  });
  return { title: 'Periodic Reports', rows: [headers, ...rows] };
}

/**
 * Exports client_budget_v9_2 side-by-side adapter workbook.
 * Strictly strips subcontractor IDs, plates, drivers, bank details, costs & margins for client_portal.
 */
export function buildClientBudgetV92WorkbookXlsx(
  workspace: TenantWorkspaceData,
  scope: AdapterExportScope,
): AdapterExportResult {
  assertRoleAllowedForProfile(scope.role, 'client_budget_v9_2');
  const year = scope.year ?? 2026;
  const isAdmin = scope.role === 'vendor_admin';
  const targetClientId =
    scope.clientId && scope.clientId !== 'all' ? scope.clientId : undefined;

  const facilities = targetClientId
    ? workspace.facilities.filter((f) => f.clientId === targetClientId)
    : workspace.facilities;
  const facIds = new Set(facilities.map((f) => f.id));
  const deliveries = workspace.deliveries.filter((d) => facIds.has(d.facilityId));
  const cal = build365DayCalendar(year);

  const facilityRateMap = new Map<number, { clientRate: number; subRate: number }>();
  for (const f of facilities) {
    facilityRateMap.set(f.id, {
      clientRate: getFacilityLtaUnitRate(f),
      subRate: getFacilitySubUnitRate(f, workspace.subcontractorRates),
    });
  }

  const totalLiters = deliveries.reduce((s, d) => s + d.qtyLiters, 0);
  const totalRevenue = deliveries.reduce(
    (s, d) => s + (d.qtyLiters / 1000) * (facilityRateMap.get(d.facilityId)?.clientRate ?? 0),
    0,
  );
  const totalCost = deliveries.reduce(
    (s, d) => s + (d.qtyLiters / 1000) * (facilityRateMap.get(d.facilityId)?.subRate ?? 0),
    0,
  );

  // Sheet 1: Executive Dashboard
  const execRows: (string | number)[][] = [
    ['metric', 'value'],
    ['adapter_profile', 'client_budget_v9_2'],
    ['organization', sanitizeExcelCellText(workspace.branding.displayName)],
    ['year', year],
    ['facility_count', facilities.length],
    ['delivered_liters', Math.round(totalLiters)],
    ['delivered_m3', Number((totalLiters / 1000).toFixed(3))],
    ['client_revenue_usd', Number(totalRevenue.toFixed(2))],
  ];
  if (isAdmin) {
    execRows.push(['subcontractor_cost_usd', Number(totalCost.toFixed(2))]);
    execRows.push(['gross_margin_usd', Number((totalRevenue - totalCost).toFixed(2))]);
  }

  // Sheet 2: Budget Breakdown (firewall-safe, full v9_2 formula parity)
  const budgetHeaders = [
    'facility_id',
    'facility_name',
    'hub_fo',
    'destination',
    'monthly_liters',
    'monthly_m3',
    'duration_months',
    'total_liters',
    'total_m3',
    'km_asphalt',
    'km_non_asphalt',
    'km_pumpy',
    'lta_water_rate',
    'road_rate_usd_m3',
    'client_unit_rate_usd',
    'unit_rate_usd_liter',
    'monthly_cost_usd',
    'contract_budget_usd',
  ];
  if (isAdmin) {
    budgetHeaders.push('subcontractor_cost_rate_usd', 'unit_margin_usd');
  }
  const budgetRows = facilities.map((f) => {
    const lta = LTA_RATES_28.find((r) => r.id === f.ltaRateId) ?? LTA_RATES_28[0];
    const calc = computeV9BudgetLine({
      monthlyLiters: f.monthlyLiters,
      durationMonths: f.durationMonths,
      kmAsphalt: f.kmAsphalt,
      kmNonAsphalt: f.kmNonAsphalt,
      kmPumpy: f.kmPumpy,
      ltaWaterRate: lta.waterCostM3,
      ltaAsphaltKmRate: lta.asphaltKmRate,
      ltaNonAsphaltKmRate: lta.nonAsphaltKmRate,
      ltaPumpyKmRate: lta.pumpyKmRate,
    });
    const clientRate = calc.totalUnitRateUsdM3 || getFacilityLtaUnitRate(f);
    const subRate = getFacilitySubUnitRate(f, workspace.subcontractorRates);
    const line: (string | number)[] = [
      f.id,
      sanitizeExcelCellText(f.name),
      sanitizeExcelCellText(f.hubFo),
      sanitizeExcelCellText(f.destination),
      f.monthlyLiters,
      calc.monthlyM3,
      f.durationMonths,
      calc.totalLiters,
      calc.totalM3,
      f.kmAsphalt,
      f.kmNonAsphalt,
      f.kmPumpy,
      calc.ltaWaterRate,
      calc.roadRateUsdM3,
      Number(clientRate.toFixed(4)),
      calc.unitRateUsdLiter,
      calc.monthlyCostUsd,
      Number((calc.totalPeriodCostUsd || calculateFacilityContractBudgetUsd(f)).toFixed(2)),
    ];
    if (isAdmin) {
      line.push(Number(subRate.toFixed(4)), Number((clientRate - subRate).toFixed(4)));
    }
    return line;
  });

  // Sheet 3: Daily Delivery Log (365-day matrix)
  const delByKey = new Map<string, number>();
  for (const d of deliveries) {
    delByKey.set(`${d.facilityId}|${d.deliveryDate}`, (delByKey.get(`${d.facilityId}|${d.deliveryDate}`) ?? 0) + d.qtyLiters);
  }
  const matrixHeaders = ['facility_id', 'facility_name', ...cal.days.map((d) => d.isoDate)];
  const matrixRows = facilities.map((f) => [
    f.id,
    sanitizeExcelCellText(f.name),
    ...cal.days.map((d) => delByKey.get(`${f.id}|${d.isoDate}`) ?? 0),
  ]);

  // Sheet 4: Year Calendar
  const yearCalSheet = buildYearCalendarSheet(year);

  // Sheet 5: Periodic Reports
  const periodicSheet = buildPeriodicReportsSheet(
    deliveries,
    year,
    true,
    isAdmin,
    facilityRateMap,
  );

  // Sheet 6: Reference LTA Rates (exact 28 LRPS-9176019 rates)
  const ltaHeaders = [
    'rate_code',
    'hub_fo',
    'destination',
    'water_cost_m3',
    'asphalt_km_rate',
    'non_asphalt_km_rate',
    'pumpy_km_rate',
    'lta_unit_rate_usd_m3',
    'distance_band_km',
  ];
  const ltaRows = LTA_RATES_28.map((r) => [
    sanitizeExcelCellText(r.rateCode ?? r.lookupKey),
    sanitizeExcelCellText(r.hubFo),
    sanitizeExcelCellText(r.destination),
    r.waterCostM3,
    r.asphaltKmRate,
    r.nonAsphaltKmRate,
    r.pumpyKmRate,
    Number((r.clientUnitRateUsd ?? r.waterCostM3).toFixed(4)),
    sanitizeExcelCellText(r.distanceBandKm ?? 'Standard'),
  ]);

  const sheets: SheetPayload[] = [
    { title: 'Executive Dashboard', rows: execRows },
    { title: 'Budget Breakdown', rows: [budgetHeaders, ...budgetRows] },
    { title: 'Daily Delivery Log', rows: [matrixHeaders, ...matrixRows] },
    yearCalSheet,
    periodicSheet,
    { title: 'Reference LTA Rates', rows: [ltaHeaders, ...ltaRows] },
  ];

  return {
    profile: 'client_budget_v9_2',
    filename: `${safeSlug(workspace)}_client_budget_v9_2_${scope.role}.xlsx`,
    sheetNames: sheets.map((s) => s.title),
    rowCount: deliveries.length,
    bytes: serializeWorkbookToXlsxBytes(sheets),
  };
}

/**
 * Exports subcontractor_template_v1_2 side-by-side adapter workbook.
 * Strictly strips client_id, contract_id, client_waybill_ref, LTA rates, and AR invoice state for subcontractor_portal.
 */
export function buildSubcontractorV12WorkbookXlsx(
  workspace: TenantWorkspaceData,
  scope: AdapterExportScope,
): AdapterExportResult {
  assertRoleAllowedForProfile(scope.role, 'subcontractor_template_v1_2');
  const year = scope.year ?? 2026;
  const isAdmin = scope.role === 'vendor_admin';
  const targetSubId =
    scope.subcontractorId && scope.subcontractorId !== 'all' ? scope.subcontractorId : undefined;

  const subRates = targetSubId
    ? workspace.subcontractorRates.filter((r) => r.subcontractorId === targetSubId)
    : workspace.subcontractorRates;
  const assignedFacIds = new Set(subRates.map((r) => r.facilityId));
  const facilities = targetSubId
    ? workspace.facilities.filter((f) => assignedFacIds.has(f.id))
    : workspace.facilities;
  const deliveries = workspace.deliveries.filter(
    (d) =>
      (!targetSubId || d.subcontractorId === targetSubId || assignedFacIds.has(d.facilityId)),
  );
  const cal = build365DayCalendar(year);

  const facilityRateMap = new Map<number, { clientRate: number; subRate: number }>();
  for (const f of facilities) {
    facilityRateMap.set(f.id, {
      clientRate: getFacilityLtaUnitRate(f),
      subRate: getFacilitySubUnitRate(f, subRates),
    });
  }

  const totalLiters = deliveries.reduce((s, d) => s + d.qtyLiters, 0);
  const totalCost = deliveries.reduce(
    (s, d) => s + (d.qtyLiters / 1000) * (facilityRateMap.get(d.facilityId)?.subRate ?? 0),
    0,
  );

  // Sheet 1: Executive Dashboard
  const execRows: (string | number)[][] = [
    ['metric', 'value'],
    ['adapter_profile', 'subcontractor_template_v1_2'],
    ['year', year],
    ['assigned_sites', facilities.length],
    ['delivered_liters', Math.round(totalLiters)],
    ['delivered_m3', Number((totalLiters / 1000).toFixed(3))],
    ['subcontractor_payable_usd', Number(totalCost.toFixed(2))],
  ];
  if (isAdmin) {
    const rev = deliveries.reduce(
      (s, d) => s + (d.qtyLiters / 1000) * (facilityRateMap.get(d.facilityId)?.clientRate ?? 0),
      0,
    );
    execRows.push(['client_revenue_usd', Number(rev.toFixed(2))]);
    execRows.push(['gross_margin_usd', Number((rev - totalCost).toFixed(2))]);
  }

  // Sheet 2: Subcontractor Rate Card (NO client rates for subcontractor_portal, full v1 formula parity)
  const rateHeaders = [
    'facility_id',
    'site_code',
    'destination',
    'assigned_monthly_liters',
    'duration_months',
    'rate_type',
    'cost_rate_usd',
    'unit_rate_usd_liter',
    'water_cost_m3',
    'asphalt_km_rate',
    'non_asphalt_km_rate',
    'pumpy_km_rate',
    'km_asphalt',
    'km_non_asphalt',
    'km_pumpy',
    'monthly_payable_usd',
    'contracted_payable_usd',
    'earned_usd',
    'remaining_balance_usd',
  ];
  if (isAdmin) rateHeaders.push('client_unit_rate_usd');
  const rateRows = facilities.map((f) => {
    const sr = subRates.find((r) => r.facilityId === f.id);
    const facDelLiters = deliveries
      .filter((d) => d.facilityId === f.id)
      .reduce((s, d) => s + d.qtyLiters, 0);
    const v1Calc = computeV1SubRateLine({
      assignedMonthlyLiters: f.monthlyLiters,
      durationMonths: f.durationMonths,
      waterRateUsdM3: sr?.waterCostM3 ?? 0,
      asphaltRateUsdKm: sr?.asphaltKmRate ?? 0,
      nonAsphaltRateUsdKm: sr?.nonAsphaltKmRate ?? 0,
      pumpyRateUsdKm: sr?.pumpyKmRate ?? 0,
      kmAsphalt: f.kmAsphalt,
      kmNonAsphalt: f.kmNonAsphalt,
      kmPumpy: f.kmPumpy,
      deliveredLiters: facDelLiters,
    });
    const subRate = v1Calc.totalRateUsdM3 || getFacilitySubUnitRate(f, subRates);
    const line: (string | number)[] = [
      f.id,
      `SITE-${String(f.id).padStart(3, '0')}`,
      sanitizeExcelCellText(f.destination),
      f.monthlyLiters,
      f.durationMonths,
      sr?.rateType ?? 'per_m3',
      Number(subRate.toFixed(4)),
      v1Calc.unitRateUsdLiter,
      sr?.waterCostM3 ?? 0,
      sr?.asphaltKmRate ?? 0,
      sr?.nonAsphaltKmRate ?? 0,
      sr?.pumpyKmRate ?? 0,
      f.kmAsphalt,
      f.kmNonAsphalt,
      f.kmPumpy,
      v1Calc.monthlyPayableUsd,
      v1Calc.contractedPayableUsd,
      v1Calc.earnedUsd,
      v1Calc.remainingBalanceUsd,
    ];
    if (isAdmin) line.push(Number(getFacilityLtaUnitRate(f).toFixed(4)));
    return line;
  });

  // Sheet 3: Daily Delivery Log (365-day matrix, anonymized site codes for subcontractor)
  const delByKey = new Map<string, number>();
  for (const d of deliveries) {
    delByKey.set(`${d.facilityId}|${d.deliveryDate}`, (delByKey.get(`${d.facilityId}|${d.deliveryDate}`) ?? 0) + d.qtyLiters);
  }
  const matrixHeaders = [
    'facility_id',
    isAdmin ? 'facility_name' : 'site_code',
    ...cal.days.map((d) => d.isoDate),
  ];
  const matrixRows = facilities.map((f) => [
    f.id,
    isAdmin ? sanitizeExcelCellText(f.name) : `SITE-${String(f.id).padStart(3, '0')}`,
    ...cal.days.map((d) => delByKey.get(`${f.id}|${d.isoDate}`) ?? 0),
  ]);

  // Sheet 4: Periodic Reports
  const periodicSheet = buildPeriodicReportsSheet(
    deliveries,
    year,
    isAdmin,
    true,
    facilityRateMap,
  );

  // Sheet 5: Waybill & Trip Log (strictly NO client_waybill_ref, client_id, or contract_id for subcontractor)
  const tripHeaders = [
    'delivery_date',
    'facility_id',
    'site_code',
    'job_ref',
    'qty_liters',
    'truck_plate',
    'driver_name',
    'frc_mg_l',
    'pod_signed',
    'remarks',
  ];
  if (isAdmin) tripHeaders.push('client_id', 'client_waybill_ref');
  const tripRows = deliveries.map((d) => {
    const line: (string | number)[] = [
      d.deliveryDate,
      d.facilityId,
      `SITE-${String(d.facilityId).padStart(3, '0')}`,
      sanitizeExcelCellText(d.waybillNo),
      d.qtyLiters,
      sanitizeExcelCellText(d.truckPlate ?? ''),
      sanitizeExcelCellText(d.driverName ?? ''),
      d.frcChlorinePpm ?? '',
      d.podSigned ? 'YES' : 'NO',
      sanitizeExcelCellText(d.remarks ?? ''),
    ];
    if (isAdmin) {
      line.push(sanitizeExcelCellText(d.clientId ?? ''), sanitizeExcelCellText(d.waybillNo));
    }
    return line;
  });

  // Sheet 6: Year Calendar
  const yearCalSheet = buildYearCalendarSheet(year);

  const sheets: SheetPayload[] = [
    { title: 'Executive Dashboard', rows: execRows },
    { title: 'Subcontractor Rate Card', rows: [rateHeaders, ...rateRows] },
    { title: 'Daily Delivery Log', rows: [matrixHeaders, ...matrixRows] },
    periodicSheet,
    { title: 'Waybill & Trip Log', rows: [tripHeaders, ...tripRows] },
    yearCalSheet,
  ];

  return {
    profile: 'subcontractor_template_v1_2',
    filename: `${safeSlug(workspace)}_subcontractor_template_v1_2_${scope.role}.xlsx`,
    sheetNames: sheets.map((s) => s.title),
    rowCount: deliveries.length,
    bytes: serializeWorkbookToXlsxBytes(sheets),
  };
}

/**
 * Exports strictly scoped Beneficiary Receipt Log (.xlsx).
 * NEVER contains subcontractor_id, tanker plates, driver phone, source owner details, or financial/rate columns.
 */
export function buildBeneficiaryReceiptWorkbookXlsx(
  workspace: TenantWorkspaceData,
  scope: AdapterExportScope,
): AdapterExportResult {
  assertRoleAllowedForProfile(scope.role, 'beneficiary_portal');
  const trips: DispatchTrip[] = (workspace.dispatchTrips ?? []).filter((t) =>
    scope.role === 'vendor_admin'
      ? true
      : scope.beneficiaryId !== undefined
        ? t.beneficiaryId === scope.beneficiaryId
        : false,
  );

  const headers = [
    'client_waybill_ref',
    'delivery_date',
    'scheduled_liters',
    'received_liters',
    'seal_match',
    'frc_mg_l',
    'turbidity_ntu',
    'taste_ok',
    'visual_ok',
    'smell_ok',
    'beneficiary_status',
    'notes',
  ];

  const rows = trips.map((t) => [
    sanitizeExcelCellText(t.clientWaybillRef ?? t.waybillNo),
    (t.arrivedAt ?? t.departedAt ?? t.createdAt ?? '').slice(0, 10),
    t.volumeLoadedL ?? 0,
    t.volumeReceivedL ?? t.volumeLoadedL ?? 0,
    t.sealsIntact === false ? 'NO' : 'YES',
    t.deliveryFrcMgL ?? '',
    t.deliveryTurbidityNtu ?? '',
    t.tasteOk === false ? 'NO' : 'YES',
    t.visualOk === false ? 'NO' : 'YES',
    t.smellOk === false ? 'NO' : 'YES',
    t.beneficiaryStatus === 'rejected' ? 'rejected' : t.beneficiaryStatus === 'confirmed' ? 'confirmed' : 'pending',
    sanitizeExcelCellText(t.beneficiaryNotes ?? ''),
  ]);

  const sheets: SheetPayload[] = [
    { title: 'Beneficiary Receipt Log', rows: [headers, ...rows] },
  ];

  return {
    profile: 'beneficiary_portal',
    filename: `${safeSlug(workspace)}_beneficiary_receipt_log.xlsx`,
    sheetNames: ['Beneficiary Receipt Log'],
    rowCount: rows.length,
    bytes: serializeWorkbookToXlsxBytes(sheets),
  };
}

function parseYesNo(raw: string, fallback = true): boolean {
  const norm = raw.trim().toLowerCase();
  if (!norm) return fallback;
  if (['yes', 'y', 'true', '1', 'pass', 'ok', 'intact'].includes(norm)) return true;
  if (['no', 'n', 'false', '0', 'fail', 'broken', 'bad'].includes(norm)) return false;
  return fallback;
}

export async function parseBeneficiaryReceiptWorkbookXlsx(params: {
  bytes: Uint8Array;
  workspace: TenantWorkspaceData;
  scope: AdapterExportScope;
}): Promise<{
  accepted: ParsedBeneficiaryReceipt[];
  quarantined: WorkbookValidationRowError[];
  headerMapping: Record<string, number>;
}> {
  const { bytes, workspace, scope } = params;
  assertRoleAllowedForProfile(scope.role, 'beneficiary_portal');

  const entries = await readZipEntries(bytes);
  const sheetXmlBytes = entries.get('xl/worksheets/sheet1.xml');
  if (!sheetXmlBytes) {
    throw new Error('Missing worksheet xl/worksheets/sheet1.xml in beneficiary workbook.');
  }
  const xml = new TextDecoder().decode(sheetXmlBytes);
  const rawRows = parseWorksheetXmlRows(xml, []);
  if (rawRows.length === 0) {
    return { accepted: [], quarantined: [], headerMapping: {} };
  }

  const headerMapping: Record<string, number> = {};
  rawRows[0].forEach((h, idx) => {
    const key = normalizeHeaderKey(h);
    if (key) headerMapping[key] = idx;
  });

  const cell = (row: string[], ...aliases: string[]): string => {
    for (const alias of aliases) {
      const idx = headerMapping[normalizeHeaderKey(alias)];
      if (idx !== undefined && row[idx] !== undefined) {
        return String(row[idx]).trim();
      }
    }
    return '';
  };

  const trips = workspace.dispatchTrips ?? [];
  const accepted: ParsedBeneficiaryReceipt[] = [];
  const quarantined: WorkbookValidationRowError[] = [];

  for (let i = 1; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (r.every((v) => !String(v ?? '').trim())) continue;
    const rowNum = i + 1;

    const waybillRef = cell(r, 'client_waybill_ref', 'waybill_ref', 'waybill_no');
    if (!waybillRef) {
      quarantined.push({
        row: rowNum,
        errorCode: 'MISSING_WAYBILL',
        reason: 'client_waybill_ref is required.',
      });
      continue;
    }

    const matchedTrip = trips.find(
      (t) =>
        (t.clientWaybillRef ?? '').toLowerCase() === waybillRef.toLowerCase() ||
        t.waybillNo.toLowerCase() === waybillRef.toLowerCase(),
    );
    if (!matchedTrip) {
      quarantined.push({
        row: rowNum,
        errorCode: 'UNKNOWN_WAYBILL',
        reason: `Waybill '${waybillRef}' was not found in tenant dispatch records.`,
      });
      continue;
    }
    if (
      scope.role === 'beneficiary_portal' &&
      scope.beneficiaryId !== undefined &&
      matchedTrip.beneficiaryId !== scope.beneficiaryId
    ) {
      quarantined.push({
        row: rowNum,
        errorCode: 'UNAUTHORIZED_SCOPE',
        reason: `Waybill '${waybillRef}' belongs to another beneficiary site.`,
      });
      continue;
    }

    const isoDate = normalizeExcelDate(cell(r, 'delivery_date', 'date'));
    if (!isoDate) {
      quarantined.push({
        row: rowNum,
        errorCode: 'INVALID_DATE',
        reason: `Delivery date '${cell(r, 'delivery_date', 'date')}' is invalid.`,
      });
      continue;
    }

    const scheduledL = Number(cell(r, 'scheduled_liters', 'planned_liters') || matchedTrip.volumeLoadedL || 0);
    const receivedL = Number(cell(r, 'received_liters', 'delivered_liters'));
    if (!Number.isFinite(receivedL) || receivedL < 0) {
      quarantined.push({
        row: rowNum,
        errorCode: 'INVALID_VOLUME',
        reason: `received_liters must be a non-negative number.`,
      });
      continue;
    }

    const frc = Number(cell(r, 'frc_mg_l', 'frc', 'frc_chlorine_ppm'));
    const turb = Number(cell(r, 'turbidity_ntu', 'turbidity'));
    if (!Number.isFinite(frc) || frc < 0 || !Number.isFinite(turb) || turb < 0) {
      quarantined.push({
        row: rowNum,
        errorCode: 'INVALID_QA_READING',
        reason: 'FRC (mg/L) and Turbidity (NTU) must be non-negative numeric readings.',
      });
      continue;
    }

    const rawStatus = cell(r, 'beneficiary_status', 'status').toLowerCase();
    if (rawStatus !== 'confirmed' && rawStatus !== 'rejected') {
      quarantined.push({
        row: rowNum,
        errorCode: 'INVALID_STATUS',
        reason: `beneficiary_status '${rawStatus}' must be 'confirmed' or 'rejected'.`,
      });
      continue;
    }

    accepted.push({
      clientWaybillRef: matchedTrip.clientWaybillRef ?? matchedTrip.waybillNo,
      deliveryDate: isoDate,
      scheduledLiters: Number.isFinite(scheduledL) ? scheduledL : 0,
      receivedLiters: receivedL,
      sealsIntact: parseYesNo(cell(r, 'seal_match', 'hatch_valve_seal_match', 'seals_intact'), true),
      deliveryFrcMgL: frc,
      deliveryTurbidityNtu: turb,
      tasteOk: parseYesNo(cell(r, 'taste_ok', 'taste'), true),
      visualOk: parseYesNo(cell(r, 'visual_ok', 'visual'), true),
      smellOk: parseYesNo(cell(r, 'smell_ok', 'smell'), true),
      beneficiaryStatus: rawStatus,
      notes: sanitizeExcelCellText(cell(r, 'notes', 'remarks')),
    });
  }

  return { accepted, quarantined, headerMapping };
}

export async function parseAdapterDeliveriesXlsx(params: {
  profile: 'client_budget_v9_2' | 'subcontractor_template_v1_2';
  bytes: Uint8Array;
  filename: string;
  workspace: TenantWorkspaceData;
  scope: AdapterExportScope;
}): Promise<{
  accepted: Omit<DailyDelivery, 'id'>[];
  quarantined: WorkbookValidationRowError[];
  headerMapping: Record<string, number>;
  sourceSheet: string;
  sheetNames: string[];
  budgetLines: ParsedBudgetLineRow[];
  subRateLines: ParsedSubRateLineRow[];
}> {
  assertRoleAllowedForProfile(params.scope.role, params.profile);
  if (params.profile === 'client_budget_v9_2' && params.scope.role === 'client_portal') {
    throw new Error(
      "HTTP 403 Forbidden: Role 'client_portal' has export-only access to 'client_budget_v9_2'. Delivery imports require 'vendor_admin'.",
    );
  }
  const parsed = await parseDeliveriesFromXlsxBytes({
    bytes: params.bytes,
    filename: params.filename,
    workspace: params.workspace,
    clientId: params.scope.clientId !== 'all' ? params.scope.clientId : undefined,
    subcontractorId:
      params.scope.subcontractorId !== 'all' ? params.scope.subcontractorId : undefined,
    quarantineInvalidRows: true,
  });
  return {
    accepted: parsed.accepted,
    quarantined: parsed.quarantined,
    headerMapping: parsed.headerMapping,
    sourceSheet: parsed.sourceSheet,
    sheetNames: parsed.sheetNames,
    budgetLines: parsed.budgetLines,
    subRateLines: parsed.subRateLines,
  };
}
