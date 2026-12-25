import { KeyboardEvent, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  CheckCircle2,
  Droplets,
  Lock,
  Moon,
  Save,
  Settings2,
  Sun,
  Undo2,
} from 'lucide-react';
import { LTA_RATES_28 } from '../data/phase1Schema';
import { useI18n } from '../i18n/I18nContext';
import {
  DailyDelivery,
  HealthFacility,
  SubcontractorRate,
  TenantWorkspaceData,
  WtsPortalRole,
} from '../types/erp';
import { build365DayCalendar } from '../utils/erpLogic';
import { computeV1SubRateLine, computeV9BudgetLine } from '../utils/workbookFormulas';

export type WorkbookSheetId =
  | 'exec'
  | 'budget'
  | 'rate_card'
  | 'daily_log'
  | 'waybills'
  | 'periodic'
  | 'calendar'
  | 'lta'
  | 'beneficiaries'
  | 'sources';

export interface WorkbookSheetSpec {
  id: WorkbookSheetId;
  labelKey: string;
  roles: WtsPortalRole[];
  locked?: boolean;
}

export const WORKBOOK_SHEETS: WorkbookSheetSpec[] = [
  { id: 'exec', labelKey: 'wb.sheet.exec', roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'] },
  { id: 'budget', labelKey: 'wb.sheet.budget', roles: ['vendor_admin', 'client_portal'] },
  { id: 'rate_card', labelKey: 'wb.sheet.rateCard', roles: ['vendor_admin', 'subcontractor_portal'] },
  { id: 'daily_log', labelKey: 'wb.sheet.dailyLog', roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'] },
  { id: 'waybills', labelKey: 'wb.sheet.waybills', roles: ['vendor_admin', 'subcontractor_portal', 'beneficiary_portal'] },
  { id: 'periodic', labelKey: 'wb.sheet.periodic', roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'] },
  { id: 'calendar', labelKey: 'wb.sheet.calendar', roles: ['vendor_admin', 'client_portal', 'subcontractor_portal'] },
  { id: 'lta', labelKey: 'wb.sheet.lta', roles: ['vendor_admin', 'client_portal'], locked: true },
  { id: 'beneficiaries', labelKey: 'wb.sheet.beneficiaries', roles: ['vendor_admin', 'client_portal', 'subcontractor_portal', 'beneficiary_portal'] },
  { id: 'sources', labelKey: 'wb.sheet.sources', roles: ['vendor_admin', 'client_portal', 'water_source_portal', 'subcontractor_portal'] },
];

export function getAllowedWorkbookSheetsForRole(role: WtsPortalRole): WorkbookSheetSpec[] {
  return WORKBOOK_SHEETS.filter((s) => s.roles.includes(role));
}

interface WorkbookWorkspaceProps {
  workspace: TenantWorkspaceData;
  activeRole: WtsPortalRole;
  selectedClientId?: string;
  selectedSubcontractorId?: string;
  isWriteBlocked: boolean;
  onUpdateFacility: (facilityId: number, patch: Partial<HealthFacility>) => void;
  onUpsertDelivery: (entry: Omit<DailyDelivery, 'id'>) => void;
  onUpdateSubRate?: (rateId: number, patch: Partial<SubcontractorRate>) => void;
  onOpenControlPanel?: () => void;
}

const MONTH_NAMES_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];

export function WorkbookWorkspace({
  workspace,
  activeRole,
  selectedClientId = 'all',
  selectedSubcontractorId = 'all',
  isWriteBlocked,
  onUpdateFacility,
  onUpsertDelivery,
  onUpdateSubRate,
  onOpenControlPanel,
}: WorkbookWorkspaceProps) {
  const { t, locale, dir } = useI18n();
  const allowedSheets = useMemo(() => getAllowedWorkbookSheetsForRole(activeRole), [activeRole]);
  const [activeSheet, setActiveSheet] = useState<WorkbookSheetId>(() => allowedSheets[0]?.id ?? 'exec');
  const [crispLight, setCrispLight] = useState<boolean>(true);
  const [year, setYear] = useState<number>(2026);
  const [monthFilter, setMonthFilter] = useState<string>('12');
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  // Pending inline cell edits before saving
  const [facDrafts, setFacDrafts] = useState<Record<number, Partial<HealthFacility>>>({});
  const [cellDrafts, setCellDrafts] = useState<Record<string, number>>({});
  const [subRateDrafts, setSubRateDrafts] = useState<Record<number, Partial<SubcontractorRate>>>({});

  const effectiveSheet: WorkbookSheetId = allowedSheets.some((s) => s.id === activeSheet)
    ? activeSheet
    : (allowedSheets[0]?.id ?? 'exec');

  const isAdmin = activeRole === 'vendor_admin';
  const isClient = activeRole === 'client_portal';
  const isSub = activeRole === 'subcontractor_portal';

  const canEditWhoCells = !isWriteBlocked && (isAdmin || isClient);
  const canEditWacCells = !isWriteBlocked && isAdmin;
  const canEditDailyCells = !isWriteBlocked && (isAdmin || isSub);

  // Scoped facilities with live pending drafts applied
  const scopedFacilities = useMemo(() => {
    return workspace.facilities
      .filter((f) => {
        if (selectedClientId && selectedClientId !== 'all' && f.clientId && f.clientId !== selectedClientId) {
          return false;
        }
        return true;
      })
      .map((f) => (facDrafts[f.id] ? { ...f, ...facDrafts[f.id] } : f));
  }, [workspace.facilities, selectedClientId, facDrafts]);

  // Scoped subcontractor rate lines with live pending drafts applied
  const scopedSubRates = useMemo(() => {
    return workspace.subcontractorRates
      .filter((r) => {
        if (selectedSubcontractorId && selectedSubcontractorId !== 'all' && r.subcontractorId !== selectedSubcontractorId) {
          return false;
        }
        return true;
      })
      .map((r) => (subRateDrafts[r.id] ? { ...r, ...subRateDrafts[r.id] } : r));
  }, [workspace.subcontractorRates, selectedSubcontractorId, subRateDrafts]);

  // Delivery lookup map: (facilityId|isoDate) -> liters (with pending cellDrafts overlaid)
  const deliveryMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const d of workspace.deliveries) {
      if (d.deletedAt) continue;
      if (selectedClientId && selectedClientId !== 'all' && d.clientId && d.clientId !== selectedClientId) continue;
      if (selectedSubcontractorId && selectedSubcontractorId !== 'all' && d.subcontractorId && d.subcontractorId !== selectedSubcontractorId) continue;
      const key = `${d.facilityId}|${d.deliveryDate.slice(0, 10)}`;
      map.set(key, (map.get(key) ?? 0) + (d.qtyLiters || 0));
    }
    for (const [k, v] of Object.entries(cellDrafts)) {
      map.set(k, v);
    }
    return map;
  }, [workspace.deliveries, selectedClientId, selectedSubcontractorId, cellDrafts]);

  // Precomputed v9 budget lines per facility
  const budgetRows = useMemo(() => {
    return scopedFacilities.map((fac, idx) => {
      const lta =
        LTA_RATES_28.find((r) => r.id === fac.ltaRateId) ??
        LTA_RATES_28.find((r) => r.destination.toLowerCase() === (fac.destination || '').toLowerCase()) ??
        LTA_RATES_28[0];
      const calc = computeV9BudgetLine({
        monthlyLiters: fac.monthlyLiters,
        durationMonths: fac.durationMonths,
        kmAsphalt: fac.kmAsphalt,
        kmNonAsphalt: fac.kmNonAsphalt,
        kmPumpy: fac.kmPumpy,
        ltaWaterRate: lta.waterCostM3,
        ltaAsphaltKmRate: lta.asphaltKmRate,
        ltaNonAsphaltKmRate: lta.nonAsphaltKmRate,
        ltaPumpyKmRate: lta.pumpyKmRate,
      });
      const clientObj =
        workspace.clients.find((c) => c.clientId === fac.clientId) ?? workspace.clients[0];

      let deliveredLiters = 0;
      let activeDays = 0;
      for (const [k, qty] of deliveryMap.entries()) {
        if (k.startsWith(`${fac.id}|${year}-`) && qty > 0) {
          deliveredLiters += qty;
          activeDays += 1;
        }
      }
      const deliveredM3 = deliveredLiters / 1000;
      const deliveredUsd = Number((deliveredM3 * calc.totalUnitRateUsdM3).toFixed(2));
      const remainingLiters = Math.max(0, calc.totalLiters - deliveredLiters);
      const remainingUsd = Number(Math.max(0, calc.totalPeriodCostUsd - deliveredUsd).toFixed(2));
      const pct = calc.totalLiters > 0 ? (deliveredLiters / calc.totalLiters) * 100 : 0;

      return {
        rowNum: idx + 1,
        excelRow: idx + 7,
        fac,
        lta,
        clientLabel: clientObj ? `${clientObj.clientCode} — ${clientObj.clientName}` : '—',
        calc,
        deliveredLiters,
        deliveredM3,
        deliveredUsd,
        remainingLiters,
        remainingUsd,
        pct,
        activeDays,
      };
    });
  }, [scopedFacilities, workspace.clients, deliveryMap, year]);

  // Precomputed v1 subcontractor rate lines
  const subRateRows = useMemo(() => {
    return scopedSubRates.map((sr, idx) => {
      const fac = scopedFacilities.find((f) => f.id === sr.facilityId);
      const sub = workspace.subcontractors.find((s) => s.subcontractorId === sr.subcontractorId);
      const assignedMonthlyLiters = fac?.monthlyLiters ?? 100000;
      const durationMonths = fac?.durationMonths ?? 3;
      const calc = computeV1SubRateLine({
        assignedMonthlyLiters,
        durationMonths,
        waterRateUsdM3: sr.waterCostM3,
        asphaltRateUsdKm: sr.asphaltKmRate,
        nonAsphaltRateUsdKm: sr.nonAsphaltKmRate,
        pumpyRateUsdKm: sr.pumpyKmRate,
        kmAsphalt: fac?.kmAsphalt ?? 0,
        kmNonAsphalt: fac?.kmNonAsphalt ?? 0,
        kmPumpy: fac?.kmPumpy ?? 0,
      });
      let deliveredLiters = 0;
      for (const [k, qty] of deliveryMap.entries()) {
        if (k.startsWith(`${sr.facilityId}|${year}-`) && qty > 0) deliveredLiters += qty;
      }
      const earnedUsd = Number(((deliveredLiters / 1000) * calc.totalRateUsdM3).toFixed(2));
      return {
        rowNum: idx + 1,
        excelRow: idx + 7,
        sr,
        fac,
        subLabel: sub ? `${sub.vendorCode} — ${sub.vendorName}` : sr.subcontractorName,
        assignedMonthlyLiters,
        durationMonths,
        calc,
        deliveredLiters,
        earnedUsd,
      };
    });
  }, [scopedSubRates, scopedFacilities, workspace.subcontractors, deliveryMap, year]);

  // Executive KPIs (Client v9 vs Subcontractor v1)
  const execKpis = useMemo(() => {
    if (isSub) {
      const contractedUsd = subRateRows.reduce((s, r) => s + r.calc.contractedPayableUsd, 0);
      const deliveredUsd = subRateRows.reduce((s, r) => s + r.earnedUsd, 0);
      const contractedL = subRateRows.reduce((s, r) => s + r.calc.totalAssignedLiters, 0);
      const deliveredL = subRateRows.reduce((s, r) => s + r.deliveredLiters, 0);
      return {
        contractedUsd,
        deliveredUsd,
        remainingUsd: Math.max(0, contractedUsd - deliveredUsd),
        utilPct: contractedUsd > 0 ? (deliveredUsd / contractedUsd) * 100 : 0,
        contractedL,
        deliveredL,
        remainingL: Math.max(0, contractedL - deliveredL),
        fulfillPct: contractedL > 0 ? (deliveredL / contractedL) * 100 : 0,
      };
    }
    const contractedUsd = budgetRows.reduce((s, r) => s + r.calc.totalPeriodCostUsd, 0);
    const deliveredUsd = budgetRows.reduce((s, r) => s + r.deliveredUsd, 0);
    const contractedL = budgetRows.reduce((s, r) => s + r.calc.totalLiters, 0);
    const deliveredL = budgetRows.reduce((s, r) => s + r.deliveredLiters, 0);
    return {
      contractedUsd,
      deliveredUsd,
      remainingUsd: Math.max(0, contractedUsd - deliveredUsd),
      utilPct: contractedUsd > 0 ? (deliveredUsd / contractedUsd) * 100 : 0,
      contractedL,
      deliveredL,
      remainingL: Math.max(0, contractedL - deliveredL),
      fulfillPct: contractedL > 0 ? (deliveredL / contractedL) * 100 : 0,
    };
  }, [isSub, budgetRows, subRateRows]);

  // 365-Day Calendar & visible month slice
  const calendar = useMemo(() => build365DayCalendar(year), [year]);
  const visibleDays = useMemo(() => {
    if (monthFilter === 'all') return calendar.days;
    const mNum = Number(monthFilter);
    return calendar.days.filter((d) => d.monthIndex + 1 === mNum);
  }, [calendar.days, monthFilter]);

  // 12-Month Periodic Report Rollup (auto-linked from Daily Delivery Log)
  const monthlyRollups = useMemo(() => {
    const targetMonthlyL = budgetRows.reduce((s, r) => s + r.fac.monthlyLiters, 0);
    const totalAnnualL = budgetRows.reduce((s, r) => s + r.deliveredLiters, 0);
    const totalAnnualUsd = isSub
      ? subRateRows.reduce((s, r) => s + r.earnedUsd, 0)
      : budgetRows.reduce((s, r) => s + r.deliveredUsd, 0);
    const blendedRatePerM3 = totalAnnualL > 0 ? totalAnnualUsd / (totalAnnualL / 1000) : 0;

    return Array.from({ length: 12 }, (_, mIdx) => {
      const prefix = `${year}-${String(mIdx + 1).padStart(2, '0')}-`;
      const activeDaySet = new Set<string>();
      let liters = 0;
      for (const [k, qty] of deliveryMap.entries()) {
        if (qty > 0 && k.includes(`|${prefix}`)) {
          liters += qty;
          activeDaySet.add(k.split('|')[1]);
        }
      }
      const m3 = liters / 1000;
      const usd = Number((m3 * blendedRatePerM3).toFixed(2));
      const share = totalAnnualL > 0 ? (liters / totalAnnualL) * 100 : 0;
      return {
        monthIndex: mIdx,
        label: `${(locale === 'ar' ? MONTH_NAMES_AR : MONTH_NAMES_EN)[mIdx]} ${year}`,
        activeDays: activeDaySet.size,
        liters,
        m3,
        usd,
        share,
        targetMonthlyL,
      };
    });
  }, [budgetRows, subRateRows, deliveryMap, year, isSub, locale]);

  // Active delivery date set for Year Calendar green highlights
  const activeDatesSet = useMemo(() => {
    const s = new Set<string>();
    for (const [k, qty] of deliveryMap.entries()) {
      if (qty > 0) {
        const dt = k.split('|')[1];
        if (dt && dt.startsWith(`${year}-`)) s.add(dt);
      }
    }
    return s;
  }, [deliveryMap, year]);

  const dirtyCount =
    Object.keys(facDrafts).length + Object.keys(cellDrafts).length + Object.keys(subRateDrafts).length;

  function patchFacilityDraft(facId: number, patch: Partial<HealthFacility>) {
    setSaveNotice(null);
    setFacDrafts((prev) => ({
      ...prev,
      [facId]: { ...(prev[facId] ?? {}), ...patch },
    }));
  }

  function patchSubRateDraft(rateId: number, patch: Partial<SubcontractorRate>) {
    setSaveNotice(null);
    setSubRateDrafts((prev) => ({
      ...prev,
      [rateId]: { ...(prev[rateId] ?? {}), ...patch },
    }));
  }

  function patchCellDraft(facId: number, isoDate: string, qty: number) {
    setSaveNotice(null);
    setCellDrafts((prev) => ({
      ...prev,
      [`${facId}|${isoDate}`]: Math.max(0, Math.round(qty)),
    }));
  }

  function handleSaveAll() {
    for (const [idStr, patch] of Object.entries(facDrafts)) {
      onUpdateFacility(Number(idStr), patch);
    }
    for (const [key, qty] of Object.entries(cellDrafts)) {
      const [fidStr, isoDate] = key.split('|');
      const fac = workspace.facilities.find((f) => f.id === Number(fidStr));
      onUpsertDelivery({
        facilityId: Number(fidStr),
        clientId: fac?.clientId ?? workspace.clients[0]?.clientId,
        subcontractorId:
          selectedSubcontractorId !== 'all'
            ? selectedSubcontractorId
            : workspace.subcontractors[0]?.subcontractorId,
        deliveryDate: isoDate,
        qtyLiters: qty,
        tripCount: qty > 0 ? Math.max(1, Math.ceil(qty / 10000)) : 0,
        waybillNo: `WB-${isoDate.replace(/-/g, '')}-F${fidStr}`,
        truckPlate: '',
        driverName: '',
        frcChlorinePpm: 0.35,
        frcMgL: 0.35,
        tankerClean: true,
        podSigned: false,
        status: 'Pending',
      });
    }
    if (onUpdateSubRate) {
      for (const [idStr, patch] of Object.entries(subRateDrafts)) {
        onUpdateSubRate(Number(idStr), patch);
      }
    }
    setFacDrafts({});
    setCellDrafts({});
    setSubRateDrafts({});
    setSaveNotice(t('wb.savedOk'));
  }

  function handleDiscardAll() {
    setFacDrafts({});
    setCellDrafts({});
    setSubRateDrafts({});
    setSaveNotice(null);
  }

  // Excel-like Enter navigation to next row in same column
  function handleGridKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      const input = e.currentTarget;
      const cell = input.closest('td');
      const row = cell?.closest('tr');
      const nextRow = row?.nextElementSibling;
      if (cell && nextRow) {
        const colIndex = Array.from(row!.children).indexOf(cell);
        const nextInput = nextRow.children[colIndex]?.querySelector('input,select') as HTMLElement | null;
        nextInput?.focus();
      }
    }
  }

  // Theme tokens: Crisp Excel Light vs Dark Mode
  const shellBg = crispLight ? 'bg-white text-slate-900 border-slate-300' : 'bg-[#0F172A] text-slate-100 border-slate-800';
  const gridBorder = crispLight ? 'border-slate-300' : 'border-slate-700';
  const cellBase = crispLight ? 'bg-white text-slate-900' : 'bg-[#0F172A] text-slate-100';
  const whoCell = crispLight
    ? 'bg-sky-50 text-sky-950 border-sky-300'
    : 'bg-sky-950/40 text-sky-100 border-sky-800';
  const wacCell = crispLight
    ? 'bg-amber-50 text-amber-950 border-amber-300'
    : 'bg-amber-950/35 text-amber-100 border-amber-800';
  const autoCell = crispLight
    ? 'bg-emerald-50/60 text-slate-900'
    : 'bg-emerald-950/25 text-emerald-100';
  const weekendCell = crispLight ? 'bg-amber-100/75 text-amber-950' : 'bg-amber-950/45 text-amber-200';
  const stickyBg = crispLight ? 'bg-slate-50' : 'bg-slate-900';

  return (
    <div dir={dir} className={`rounded-xl border shadow-sm overflow-hidden ${shellBg}`}>
      {/* Excel-Native Navy Header Banner matching template Row 1-2 */}
      <div
        className="px-5 py-4 flex flex-wrap items-center justify-between gap-4 text-white"
        style={{ background: 'linear-gradient(90deg, #1B54B2 0%, #1E6C9E 60%, #1E8FBC 100%)' }}
      >
        <div className="flex items-center gap-3 text-start">
          {workspace.branding.logoUrl && (
            <img
              src={workspace.branding.logoUrl}
              alt={workspace.branding.displayName}
              className="h-10 w-10 rounded bg-white p-1 object-contain shrink-0"
            />
          )}
          <div>
            <h2 className="text-base sm:text-lg font-bold tracking-tight leading-tight">
              {workspace.branding.displayName} — {t('wb.title')}
            </h2>
            <p className="text-[11px] text-sky-100/90 mt-0.5">{t('wb.subtitle')}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && onOpenControlPanel && (
            <button
              type="button"
              onClick={onOpenControlPanel}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white/15 hover:bg-white/25 text-white text-xs font-medium border border-white/25 whitespace-nowrap"
            >
              <Settings2 className="w-3.5 h-3.5" aria-hidden="true" />
              {t('wb.openControlPanel')}
            </button>
          )}
          <select
            aria-label="Workbook year"
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="px-2.5 py-1.5 rounded-md bg-white/15 text-white border border-white/30 text-xs font-mono"
          >
            <option value={2025} className="text-slate-900">2025</option>
            <option value={2026} className="text-slate-900">2026</option>
            <option value={2027} className="text-slate-900">2027</option>
          </select>
          <button
            type="button"
            onClick={() => setCrispLight((v) => !v)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-white/15 hover:bg-white/25 text-white text-xs border border-white/25 whitespace-nowrap"
          >
            {crispLight ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
            {crispLight ? t('wb.themeDark') : t('wb.themeLight')}
          </button>
        </div>
      </div>

      {/* Ownership Legend Ribbon matching Row 3 of canonical templates */}
      <div
        className={`px-5 py-2 border-b text-[11px] flex flex-wrap items-center justify-between gap-2 ${
          crispLight ? 'bg-slate-100 border-slate-300 text-slate-700' : 'bg-slate-900/80 border-slate-800 text-slate-300'
        }`}
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-sky-200 border border-sky-500 inline-block" />
            {t('wb.legendWho')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-amber-200 border border-amber-500 inline-block" />
            {t('wb.legendWac')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-emerald-200 border border-emerald-500 inline-block" />
            {t('wb.legendAuto')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Lock className="w-3 h-3 text-amber-600" aria-hidden="true" />
            {t('wb.legendLocked')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-amber-300/80 border border-amber-600 inline-block" />
            {t('wb.legendWeekend')}
          </span>
        </div>

        {/* Inline Unsaved Changes Save Bar */}
        {dirtyCount > 0 && (
          <div className="flex items-center gap-2">
            <span className="font-semibold text-amber-600">
              {t('wb.unsavedChanges', { count: String(dirtyCount) })}
            </span>
            <button
              type="button"
              onClick={handleDiscardAll}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs ${
                crispLight ? 'border-slate-400 text-slate-700 hover:bg-slate-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Undo2 className="w-3 h-3" />
              {t('wb.discard')}
            </button>
            <button
              type="button"
              disabled={isWriteBlocked}
              onClick={handleSaveAll}
              className="inline-flex items-center gap-1 px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium"
            >
              <Save className="w-3 h-3" />
              {t('wb.saveAll')}
            </button>
          </div>
        )}
        {saveNotice && dirtyCount === 0 && (
          <span className="inline-flex items-center gap-1 text-emerald-600 font-medium">
            <CheckCircle2 className="w-3.5 h-3.5" />
            {saveNotice}
          </span>
        )}
      </div>

      {/* Excel-Style Sheet Tab Bar (Strictly RBAC-Scoped) */}
      <div
        role="tablist"
        aria-label="Workbook sheets"
        className={`flex items-center gap-1 px-4 pt-2 border-b overflow-x-auto ${
          crispLight ? 'bg-slate-200/80 border-slate-300' : 'bg-[#0B1120] border-slate-800'
        }`}
      >
        {allowedSheets.map((sheet) => {
          const isActive = effectiveSheet === sheet.id;
          return (
            <button
              key={sheet.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveSheet(sheet.id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-t-md border-t border-x whitespace-nowrap transition-colors ${
                isActive
                  ? crispLight
                    ? 'bg-white text-[#1B54B2] border-slate-300 -mb-px border-b-white'
                    : 'bg-[#0F172A] text-sky-300 border-slate-700 -mb-px'
                  : crispLight
                    ? 'bg-slate-100/70 text-slate-600 border-transparent hover:bg-white/70'
                    : 'bg-slate-900/40 text-slate-400 border-transparent hover:text-slate-200'
              }`}
            >
              {sheet.locked && <Lock className="w-3 h-3 text-amber-600" aria-hidden="true" />}
              <span>{t(sheet.labelKey)}</span>
            </button>
          );
        })}
      </div>

      {/* SHEET CANVAS */}
      <div className="p-4 sm:p-5 space-y-5">
        {/* SHEET 1: Executive Dashboard */}
        {effectiveSheet === 'exec' && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[
                { label: t('wb.kpi.contractedBudget'), val: `$${execKpis.contractedUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1B54B2', formula: isSub ? "=SUM('Subcontractor Rate Card'!Q7:Q25)" : "=SUM('Budget Breakdown'!V7:V25)" },
                { label: t('wb.kpi.deliveredUsd'), val: `$${execKpis.deliveredUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!G8:G26)" },
                { label: t('wb.kpi.remainingUsd'), val: `$${execKpis.remainingUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#B88B00', formula: '=A5-D5' },
                { label: t('wb.kpi.utilization'), val: `${execKpis.utilPct.toFixed(1)}%`, hdr: '#17698F', formula: '=IF(A5=0,0,D5/A5)' },
                { label: t('wb.kpi.contractedVol'), val: execKpis.contractedL.toLocaleString(), hdr: '#1E6C9E', formula: isSub ? "=SUM('Subcontractor Rate Card'!F7:F25)" : "=SUM('Budget Breakdown'!G7:G25)" },
                { label: t('wb.kpi.deliveredVol'), val: execKpis.deliveredL.toLocaleString(), hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!E8:E26)" },
                { label: t('wb.kpi.remainingVol'), val: execKpis.remainingL.toLocaleString(), hdr: '#B88B00', formula: '=A9-D9' },
                { label: t('wb.kpi.fulfillment'), val: `${execKpis.fulfillPct.toFixed(1)}%`, hdr: '#1B54B2', formula: '=IF(A9=0,0,D9/A9)' },
              ].map((kpi) => (
                <div
                  key={kpi.label}
                  title={`${t('wb.formulaPrefix')}: ${kpi.formula}`}
                  className={`rounded-md border overflow-hidden ${gridBorder}`}
                >
                  <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white" style={{ backgroundColor: kpi.hdr }}>
                    {kpi.label}
                  </div>
                  <div className={`px-3 py-3 text-xl font-bold tabular-nums dir-ltr text-start ${cellBase}`}>
                    {kpi.val}
                  </div>
                </div>
              ))}
            </div>

            <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
              <table className="w-full text-xs border-collapse text-start">
                <thead>
                  <tr className="bg-[#1E6C9E] text-white">
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.index')}</th>
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.facility')}</th>
                    {!isSub && <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.client')}</th>}
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.hubDest')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalLiters')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.deliveredL')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.remainingL')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.pct')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalUsd')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.kpi.deliveredUsd')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.kpi.remainingUsd')}</th>
                  </tr>
                </thead>
                <tbody>
                  {budgetRows.length === 0 ? (
                    <tr>
                      <td colSpan={11} className="p-6 text-center text-slate-500">{t('wb.emptySheet')}</td>
                    </tr>
                  ) : (
                    budgetRows.map((r) => (
                      <tr key={r.fac.id} className={`border-b ${gridBorder}`}>
                        <td className={`py-2 px-3 border-e ${gridBorder} font-mono`}>{r.rowNum}</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} font-medium`}>{r.fac.name}</td>
                        {!isSub && <td className={`py-2 px-3 border-e ${gridBorder} text-sky-700 font-medium`}>{r.clientLabel}</td>}
                        <td className={`py-2 px-3 border-e ${gridBorder}`}>{r.lta.hubFo} | {r.lta.destination}</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.calc.totalLiters.toLocaleString()}</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{r.deliveredLiters.toLocaleString()}</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.remainingLiters.toLocaleString()}</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums font-semibold ${autoCell}`}>{r.pct.toFixed(1)}%</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.calc.totalPeriodCostUsd.toFixed(2)}</td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr font-semibold ${autoCell}`}>${r.deliveredUsd.toFixed(2)}</td>
                        <td className={`py-2 px-3 text-end tabular-nums dir-ltr`}>${r.remainingUsd.toFixed(2)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SHEET 2: Budget Breakdown (WHO Input Sky Blue + WAC Input Amber + Auto Formulas) */}
        {effectiveSheet === 'budget' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1280px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20 sticky start-0 bg-[#1B54B2] z-10 w-10">{t('wb.col.index')}</th>
                  <th className="py-2 px-3 border border-white/20 sticky start-10 bg-[#1B54B2] z-10 min-w-[210px] text-start">{t('wb.col.facility')}</th>
                  <th className="py-2 px-2 border border-white/20 text-start">{t('wb.col.client')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#1E6C9E] text-start">{t('wb.col.hubDest')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#1E6C9E] text-end">{t('wb.col.litersMo')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.m3Mo')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#1E6C9E] text-end">{t('wb.col.months')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.totalLiters')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.kmAsphalt')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.kmNonAsphalt')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.kmPumpy')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.waterRate')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.totalRate')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.unitRateL')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.monthlyUsd')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalUsd')}</th>
                </tr>
              </thead>
              <tbody>
                {budgetRows.length === 0 ? (
                  <tr>
                    <td colSpan={16} className="p-6 text-center text-slate-500">{t('wb.emptySheet')}</td>
                  </tr>
                ) : (
                  budgetRows.map((r) => (
                    <tr key={r.fac.id} className={`border-b ${gridBorder}`}>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} sticky start-0 ${stickyBg} font-mono`}>{r.rowNum}</td>
                      <td className={`py-1 px-2 border-e ${gridBorder} sticky start-10 ${whoCell}`}>
                        <input
                          disabled={!canEditWhoCells}
                          value={r.fac.name}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchFacilityDraft(r.fac.id, { name: e.target.value })}
                          className="w-full bg-transparent outline-none font-medium"
                        />
                      </td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} whitespace-nowrap text-[11px]`}>{r.clientLabel}</td>
                      <td className={`py-1 px-1.5 border-e ${gridBorder} ${whoCell}`}>
                        <select
                          disabled={!canEditWhoCells}
                          value={r.lta.id}
                          onChange={(e) => {
                            const nextLta = LTA_RATES_28.find((x) => x.id === Number(e.target.value));
                            if (nextLta) {
                              patchFacilityDraft(r.fac.id, {
                                ltaRateId: nextLta.id,
                                hubFo: nextLta.hubFo,
                                destination: nextLta.destination,
                              });
                            }
                          }}
                          className="w-full bg-transparent outline-none text-xs"
                        >
                          {LTA_RATES_28.map((l) => (
                            <option key={l.id} value={l.id} className="text-slate-900">
                              {l.hubFo} | {l.destination}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${whoCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="1000"
                          disabled={!canEditWhoCells}
                          value={r.fac.monthlyLiters}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchFacilityDraft(r.fac.id, { monthlyLiters: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-24 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =D${r.excelRow}/1000`}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums ${autoCell}`}
                      >
                        {r.calc.monthlyM3.toFixed(1)}
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${whoCell}`}>
                        <input
                          type="number"
                          min="1"
                          max="36"
                          disabled={!canEditWhoCells}
                          value={r.fac.durationMonths}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchFacilityDraft(r.fac.id, { durationMonths: Math.max(1, Number(e.target.value) || 1) })}
                          className="w-14 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =D${r.excelRow}*F${r.excelRow}`}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums ${autoCell}`}
                      >
                        {r.calc.totalLiters.toLocaleString()}
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          disabled={!canEditWacCells}
                          value={r.fac.kmAsphalt}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchFacilityDraft(r.fac.id, { kmAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          disabled={!canEditWacCells}
                          value={r.fac.kmNonAsphalt}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchFacilityDraft(r.fac.id, { kmNonAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          disabled={!canEditWacCells}
                          value={r.fac.kmPumpy}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchFacilityDraft(r.fac.id, { kmPumpy: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td
                        title="LRPS-9176019 Locked"
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr`}
                      >
                        ${r.lta.waterCostM3.toFixed(2)}
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =R${r.excelRow}+K${r.excelRow}+N${r.excelRow}+Q${r.excelRow}`}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr ${autoCell}`}
                      >
                        ${r.calc.totalUnitRateUsdM3.toFixed(2)}
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =S${r.excelRow}/1000`}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr ${autoCell}`}
                      >
                        ${r.calc.unitRateUsdLiter.toFixed(4)}
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =E${r.excelRow}*S${r.excelRow}`}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr ${autoCell}`}
                      >
                        ${r.calc.monthlyCostUsd.toFixed(2)}
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =U${r.excelRow}*F${r.excelRow}`}
                        className={`py-1.5 px-3 text-end tabular-nums font-bold dir-ltr ${autoCell}`}
                      >
                        ${r.calc.totalPeriodCostUsd.toFixed(2)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {budgetRows.length > 0 && (
                <tfoot>
                  <tr className={`font-bold border-t-2 ${crispLight ? 'bg-sky-100/80 border-[#1B54B2] text-[#1B54B2]' : 'bg-slate-900 border-sky-700 text-sky-200'}`}>
                    <td colSpan={4} className="py-2 px-3 text-start">{t('wb.totalRow')}</td>
                    <td className="py-2 px-2 text-end tabular-nums">{budgetRows.reduce((s, r) => s + r.fac.monthlyLiters, 0).toLocaleString()}</td>
                    <td className="py-2 px-2 text-end tabular-nums">{budgetRows.reduce((s, r) => s + r.calc.monthlyM3, 0).toFixed(1)}</td>
                    <td />
                    <td className="py-2 px-2 text-end tabular-nums">{budgetRows.reduce((s, r) => s + r.calc.totalLiters, 0).toLocaleString()}</td>
                    <td colSpan={6} />
                    <td className="py-2 px-2 text-end tabular-nums dir-ltr">${budgetRows.reduce((s, r) => s + r.calc.monthlyCostUsd, 0).toFixed(2)}</td>
                    <td className="py-2 px-3 text-end tabular-nums dir-ltr">${budgetRows.reduce((s, r) => s + r.calc.totalPeriodCostUsd, 0).toFixed(2)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}

        {/* SHEET 3: Subcontractor Rate Card */}
        {effectiveSheet === 'rate_card' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1120px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20">{t('wb.col.index')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.subcontractor')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.facility')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.litersMo')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.months')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.waterRate')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.asphaltRate')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.nonAsphaltRate')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.pumpyRate')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.totalRate')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.payableMo')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.payableTotal')}</th>
                </tr>
              </thead>
              <tbody>
                {subRateRows.length === 0 ? (
                  <tr>
                    <td colSpan={12} className="p-6 text-center text-slate-500">{t('wb.emptySheet')}</td>
                  </tr>
                ) : (
                  subRateRows.map((r) => (
                    <tr key={r.sr.id} className={`border-b ${gridBorder}`}>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} font-mono`}>{r.rowNum}</td>
                      <td className={`py-1.5 px-3 border-e ${gridBorder} font-medium`}>{r.subLabel}</td>
                      <td className={`py-1.5 px-3 border-e ${gridBorder}`}>{r.fac?.name ?? `HF #${r.sr.facilityId}`}</td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums`}>{r.assignedMonthlyLiters.toLocaleString()}</td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums`}>{r.durationMonths}</td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditWacCells}
                          value={r.sr.waterCostM3}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { waterCostM3: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditWacCells}
                          value={r.sr.asphaltKmRate}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { asphaltKmRate: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditWacCells}
                          value={r.sr.nonAsphaltKmRate}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { nonAsphaltKmRate: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${wacCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditWacCells}
                          value={r.sr.pumpyKmRate}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { pumpyKmRate: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td
                        title={`${t('wb.formulaPrefix')}: =H${r.excelRow}+(L${r.excelRow}*I${r.excelRow})+(M${r.excelRow}*J${r.excelRow})`}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr ${autoCell}`}
                      >
                        ${r.calc.totalRateUsdM3.toFixed(2)}
                      </td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr ${autoCell}`}>
                        ${r.calc.monthlyPayableUsd.toFixed(2)}
                      </td>
                      <td className={`py-1.5 px-3 text-end tabular-nums font-bold dir-ltr ${autoCell}`}>
                        ${r.calc.contractedPayableUsd.toFixed(2)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 4: Daily Delivery Log (365-Day Matrix with Sticky Left Columns & Yemen Fri-Sat Shading) */}
        {effectiveSheet === 'daily_log' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <label className="font-semibold">{t('wb.monthFilter')}:</label>
                <select
                  value={monthFilter}
                  onChange={(e) => setMonthFilter(e.target.value)}
                  className={`px-2.5 py-1.5 rounded border text-xs ${gridBorder} ${cellBase}`}
                >
                  <option value="all">{t('wb.allMonths')}</option>
                  {(locale === 'ar' ? MONTH_NAMES_AR : MONTH_NAMES_EN).map((mName, idx) => (
                    <option key={mName} value={String(idx + 1)}>
                      {mName} {year}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
              <table className="text-xs border-collapse text-start">
                <thead>
                  <tr className="bg-[#1B54B2] text-white">
                    <th className="py-2 px-2 border border-white/20 sticky start-0 bg-[#1B54B2] z-20 min-w-[200px] text-start">
                      {t('wb.col.facility')}
                    </th>
                    <th className="py-2 px-2 border border-white/20 text-end min-w-[90px]">{t('wb.col.totalLiters')}</th>
                    <th className="py-2 px-2 border border-white/20 text-end min-w-[90px]">{t('wb.col.totalUsd')}</th>
                    <th className="py-2 px-2 border border-white/20 text-end min-w-[60px]">{t('wb.col.activeDays')}</th>
                    {visibleDays.map((d) => (
                      <th
                        key={d.isoDate}
                        className={`py-1 px-1.5 border border-white/20 text-center min-w-[68px] ${
                          d.isYemenWeekend ? 'bg-[#B88B00] text-white' : 'bg-[#1E6C9E] text-white'
                        }`}
                      >
                        <div className="text-[9px] opacity-80">{d.isoWeek}</div>
                        <div className="font-bold whitespace-nowrap">{d.dayOfMonth}-{d.monthShort}</div>
                        <div className="text-[9px]">{d.weekdayShort}</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {budgetRows.map((r) => (
                    <tr key={r.fac.id} className={`border-b ${gridBorder}`}>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} sticky start-0 z-10 font-medium ${stickyBg}`}>
                        {r.fac.name}
                      </td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums font-bold ${autoCell}`}>
                        {r.deliveredLiters.toLocaleString()}
                      </td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr ${autoCell}`}>
                        ${r.deliveredUsd.toFixed(2)}
                      </td>
                      <td className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums ${autoCell}`}>
                        {r.activeDays}
                      </td>
                      {visibleDays.map((d) => {
                        const key = `${r.fac.id}|${d.isoDate}`;
                        const val = deliveryMap.get(key) ?? 0;
                        return (
                          <td
                            key={d.isoDate}
                            className={`p-0.5 border-e ${gridBorder} ${
                              d.isYemenWeekend
                                ? weekendCell
                                : val > 0
                                  ? 'bg-emerald-100/80 text-emerald-950 font-semibold'
                                  : cellBase
                            }`}
                          >
                            <input
                              type="number"
                              min="0"
                              step="1000"
                              disabled={!canEditDailyCells}
                              value={val === 0 ? '' : val}
                              placeholder="0"
                              onKeyDown={handleGridKeyDown}
                              onChange={(e) => patchCellDraft(r.fac.id, d.isoDate, Number(e.target.value) || 0)}
                              className="w-16 px-1 py-1 bg-transparent outline-none text-end tabular-nums text-[11px]"
                            />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SHEET 5: Waybill & Trip Log */}
        {effectiveSheet === 'waybills' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.date')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.waybill')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.facility')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.plate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.driver')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.deliveredL')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.frc')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.clean')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.sign')}</th>
                </tr>
              </thead>
              <tbody>
                {workspace.deliveries.filter((d) => !d.deletedAt).length === 0 ? (
                  <tr>
                    <td colSpan={9} className="p-6 text-center text-slate-500">{t('wb.emptySheet')}</td>
                  </tr>
                ) : (
                  workspace.deliveries
                    .filter((d) => !d.deletedAt)
                    .slice(0, 60)
                    .map((d) => {
                      const fac = workspace.facilities.find((f) => f.id === d.facilityId);
                      const frcVal = Number(d.frcChlorinePpm ?? d.frcMgL ?? 0);
                      const frcOk = frcVal >= 0.2 && frcVal <= 0.5;
                      return (
                        <tr key={d.id} className={`border-b ${gridBorder}`}>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{d.deliveryDate}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{d.waybillNo || '—'}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-medium`}>{fac?.name ?? `HF #${d.facilityId}`}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-mono`}>{d.truckPlate || '—'}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder}`}>{d.driverName || '—'}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{d.qtyLiters.toLocaleString()}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums ${frcOk ? 'text-emerald-700 font-semibold' : 'text-red-600 font-bold'}`}>
                            {frcVal.toFixed(2)}
                          </td>
                          <td className={`py-2 px-3 border-e ${gridBorder}`}>{d.tankerClean ? '✓' : '✕'}</td>
                          <td className="py-2 px-3 font-medium">{d.podSigned ? 'Signed' : d.status}</td>
                        </tr>
                      );
                    })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 6: Periodic Reports (12-Month Auto Rollup) */}
        {effectiveSheet === 'periodic' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start">
              <thead>
                <tr className="bg-[#1E8FBC] text-white">
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.month')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.activeDays')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.deliveredL')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalM3')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.kpi.deliveredUsd')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.sharePct')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.targetMo')}</th>
                </tr>
              </thead>
              <tbody>
                {monthlyRollups.map((m) => (
                  <tr key={m.monthIndex} className={`border-b ${gridBorder}`}>
                    <td className={`py-2 px-3 border-e ${gridBorder} font-medium`}>{m.label}</td>
                    <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.activeDays}</td>
                    <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{m.liters.toLocaleString()}</td>
                    <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.m3.toFixed(1)}</td>
                    <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr font-semibold ${autoCell}`}>${m.usd.toFixed(2)}</td>
                    <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.share.toFixed(1)}%</td>
                    <td className="py-2 px-3 text-end tabular-nums">{m.targetMonthlyL.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className={`font-bold border-t-2 ${crispLight ? 'bg-sky-100/80 border-[#1B54B2] text-[#1B54B2]' : 'bg-slate-900 border-sky-700 text-sky-200'}`}>
                  <td className="py-2 px-3">{t('wb.annualTotal')}</td>
                  <td className="py-2 px-3 text-end tabular-nums">{monthlyRollups.reduce((s, m) => s + m.activeDays, 0)}</td>
                  <td className="py-2 px-3 text-end tabular-nums">{monthlyRollups.reduce((s, m) => s + m.liters, 0).toLocaleString()}</td>
                  <td className="py-2 px-3 text-end tabular-nums">{monthlyRollups.reduce((s, m) => s + m.m3, 0).toFixed(1)}</td>
                  <td className="py-2 px-3 text-end tabular-nums dir-ltr">${monthlyRollups.reduce((s, m) => s + m.usd, 0).toFixed(2)}</td>
                  <td className="py-2 px-3 text-end tabular-nums">100.0%</td>
                  <td className="py-2 px-3 text-end tabular-nums">{monthlyRollups.reduce((s, m) => s + m.targetMonthlyL, 0).toLocaleString()}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        {/* SHEET 7: Year Calendar (Yemen Fri-Sat Shading + Delivery Day Highlights) */}
        {effectiveSheet === 'calendar' && (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {Array.from({ length: 12 }, (_, mIdx) => {
              const monthDays = calendar.days.filter((d) => d.monthIndex === mIdx);
              const firstWeekday = new Date(Date.UTC(year, mIdx, 1)).getUTCDay();
              return (
                <div key={mIdx} className={`rounded-md border overflow-hidden ${gridBorder}`}>
                  <div className="px-3 py-1.5 bg-[#1B54B2] text-white text-xs font-bold flex items-center justify-between">
                    <span>{(locale === 'ar' ? MONTH_NAMES_AR : MONTH_NAMES_EN)[mIdx]} {year}</span>
                    <CalendarIcon className="w-3.5 h-3.5 opacity-80" aria-hidden="true" />
                  </div>
                  <div className="grid grid-cols-7 text-center text-[10px] font-bold">
                    {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((wd, wi) => (
                      <div key={wd} className={`py-1 ${wi >= 5 ? 'bg-[#B88B00] text-white' : 'bg-[#1E8FBC] text-white'}`}>
                        {wd}
                      </div>
                    ))}
                    {Array.from({ length: firstWeekday }).map((_, pad) => (
                      <div key={`pad-${pad}`} className={`py-1.5 ${cellBase}`} />
                    ))}
                    {monthDays.map((d) => {
                      const hasDel = activeDatesSet.has(d.isoDate);
                      return (
                        <div
                          key={d.isoDate}
                          className={`py-1.5 border-t border-e ${gridBorder} tabular-nums ${
                            hasDel
                              ? 'bg-emerald-500 text-white font-bold'
                              : d.isYemenWeekend
                                ? weekendCell
                                : cellBase
                          }`}
                        >
                          {d.dayOfMonth}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* SHEET 8: UNICEF LTA Rates (Ref) — Locked / Read-Only */}
        {effectiveSheet === 'lta' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-3 border border-white/20 text-start">Hub / FO</th>
                  <th className="py-2 px-3 border border-white/20 text-start">Destination</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.waterRate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.asphaltRate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.nonAsphaltRate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.pumpyRate')}</th>
                  <th className="py-2 px-3 border border-white/20 bg-[#B88B00] text-start">Lookup Key</th>
                </tr>
              </thead>
              <tbody>
                {LTA_RATES_28.map((r) => (
                  <tr key={r.id} className={`border-b ${gridBorder}`}>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} font-medium`}>{r.hubFo}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder}`}>{r.destination}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.waterCostM3.toFixed(2)}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.asphaltKmRate.toFixed(2)}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.nonAsphaltKmRate.toFixed(2)}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.pumpyKmRate.toFixed(2)}</td>
                    <td className="py-1.5 px-3 font-mono text-[11px]">{r.hubFo} | {r.destination}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 9: Beneficiaries & HFs */}
        {effectiveSheet === 'beneficiaries' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start">
              <thead>
                <tr className="bg-[#1E6C9E] text-white">
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.beneficiaries.hfCode')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.beneficiaries.hfName')}</th>
                  {!isSub && <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.client')}</th>}
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.beneficiaries.hubDest')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.beneficiaries.monthlyLiters')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.beneficiaries.durationMonths')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.status')}</th>
                </tr>
              </thead>
              <tbody>
                {budgetRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-6 text-center text-slate-500">{t('wb.emptySheet')}</td>
                  </tr>
                ) : (
                  budgetRows.map((r) => (
                    <tr key={r.fac.id} className={`border-b ${gridBorder}`}>
                      <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{r.fac.facilityCode ?? `HF-${r.fac.id}`}</td>
                      <td className={`py-2 px-3 border-e ${gridBorder} font-medium`}>{r.fac.name}</td>
                      {!isSub && <td className={`py-2 px-3 border-e ${gridBorder}`}>{r.clientLabel}</td>}
                      <td className={`py-2 px-3 border-e ${gridBorder}`}>{r.fac.hubFo} | {r.fac.destination}</td>
                      <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.fac.monthlyLiters.toLocaleString()}</td>
                      <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.fac.durationMonths}</td>
                      <td className="py-2 px-3">{r.fac.isActive ? t('vcp.common.active') : t('vcp.common.inactive')}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 10: Water Sources (Client Lab Approval Gated, RBAC-Redacted) */}
        {effectiveSheet === 'sources' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start">
              <thead>
                <tr className="bg-[#17698F] text-white">
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.code')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.name')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.governorate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.permit')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.sources.capacity')}</th>
                  {isAdmin && <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.sources.cost')}</th>}
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.status')}</th>
                </tr>
              </thead>
              <tbody>
                {(workspace.waterSources ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={7} className="p-6 text-center text-slate-500">{t('wb.emptySheet')}</td>
                  </tr>
                ) : (
                  (workspace.waterSources ?? []).map((ws) => (
                    <tr key={ws.id} className={`border-b ${gridBorder}`}>
                      <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{ws.code}</td>
                      <td className={`py-2 px-3 border-e ${gridBorder} font-medium flex items-center gap-1.5`}>
                        <Droplets className="w-3.5 h-3.5 text-sky-500 shrink-0" aria-hidden="true" />
                        {ws.name}
                      </td>
                      <td className={`py-2 px-3 border-e ${gridBorder}`}>{ws.governorate}</td>
                      <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{ws.authorityApprovalNo ?? '—'}</td>
                      <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums`}>{ws.dailyCapacityM3}</td>
                      {isAdmin && (
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>
                          ${ws.costPerM3Usd.toFixed(2)}
                        </td>
                      )}
                      <td className="py-2 px-3 font-semibold">
                        {ws.approvalStatus === 'approved'
                          ? t('vcp.common.approved')
                          : ws.approvalStatus === 'suspended'
                            ? t('vcp.common.suspended')
                            : t('vcp.common.pendingTest')}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
