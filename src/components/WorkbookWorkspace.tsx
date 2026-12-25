import { ClipboardEvent, KeyboardEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpDown,
  Calendar as CalendarIcon,
  CheckCircle2,
  Columns3,
  Copy,
  Droplets,
  Eye,
  EyeOff,
  History,
  Lock,
  Moon,
  Plus,
  Save,
  Search,
  Settings2,
  Sun,
  Trash2,
  Undo2,
  X,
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

interface CustomColumnDef {
  id: string;
  sheet_key: string;
  column_key: string;
  label: string;
  data_type: 'text' | 'number' | 'date' | 'boolean';
  visible: boolean;
}

interface ActiveCellInfo {
  address: string;
  owner: 'client' | 'vendor' | 'auto' | 'locked';
  formula: string;
  displayValue: string;
}

interface AuditHistoryEntry {
  id: string;
  action: string;
  actor: string;
  timestamp: string;
  detail: string;
}

interface WorkbookWorkspaceProps {
  workspace: TenantWorkspaceData;
  activeRole: WtsPortalRole;
  selectedClientId?: string;
  selectedSubcontractorId?: string;
  isWriteBlocked: boolean;
  onAddFacility?: (fac: Omit<HealthFacility, 'id'>) => void;
  onUpdateFacility: (facilityId: number, patch: Partial<HealthFacility>) => void;
  onUpsertDelivery: (entry: Omit<DailyDelivery, 'id'>) => void;
  onUpdateSubRate?: (rateId: number, patch: Partial<SubcontractorRate>) => void;
  onOpenControlPanel?: () => void;
  onOpenSyncHub?: () => void;
}

const MONTH_NAMES_EN = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];

function sheetToBackendKey(sheet: WorkbookSheetId): string {
  if (sheet === 'budget') return 'budget_breakdown';
  if (sheet === 'rate_card') return 'subcontractor_rate_card';
  if (sheet === 'beneficiaries') return 'beneficiaries_hf';
  if (sheet === 'sources') return 'water_sources';
  if (sheet === 'waybills') return 'waybill_trip_log';
  return sheet;
}

export function WorkbookWorkspace({
  workspace,
  activeRole,
  selectedClientId = 'all',
  selectedSubcontractorId = 'all',
  isWriteBlocked,
  onAddFacility,
  onUpdateFacility,
  onUpsertDelivery,
  onUpdateSubRate,
  onOpenControlPanel,
  onOpenSyncHub,
}: WorkbookWorkspaceProps) {
  const { t, locale, dir } = useI18n();
  const allowedSheets = useMemo(() => getAllowedWorkbookSheetsForRole(activeRole), [activeRole]);
  const prefsStorageKey = `wts_wb_prefs_${workspace.info.slug ?? 'tenant'}_${activeRole}`;

  const [activeSheet, setActiveSheet] = useState<WorkbookSheetId>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(prefsStorageKey) || '{}') as { activeSheet?: WorkbookSheetId };
      if (saved.activeSheet && allowedSheets.some((s) => s.id === saved.activeSheet)) return saved.activeSheet;
    } catch { /* ignore */ }
    return allowedSheets[0]?.id ?? 'exec';
  });
  const [crispLight, setCrispLight] = useState<boolean>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(prefsStorageKey) || '{}') as { crispLight?: boolean };
      if (typeof saved.crispLight === 'boolean') return saved.crispLight;
    } catch { /* ignore */ }
    return true;
  });
  const [hiddenColKeys, setHiddenColKeys] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(prefsStorageKey) || '{}') as { hiddenColKeys?: string[] };
      if (Array.isArray(saved.hiddenColKeys)) return saved.hiddenColKeys;
    } catch { /* ignore */ }
    return [];
  });

  const [year, setYear] = useState<number>(2026);
  const [monthFilter, setMonthFilter] = useState<string>('12');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<'default' | 'name' | 'total_desc' | 'util_desc'>('default');
  const [selectedRowIds, setSelectedRowIds] = useState<number[]>([]);
  const [softDeletedIds, setSoftDeletedIds] = useState<number[]>([]);
  const [lastDeletedIds, setLastDeletedIds] = useState<number[]>([]);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  // fx Formula Bar state
  const [activeCell, setActiveCell] = useState<ActiveCellInfo>({
    address: 'A1',
    owner: 'auto',
    formula: `=SUM('Budget Breakdown'!V7:V25)`,
    displayValue: workspace.branding.displayName,
  });

  // Custom columns (JSONB custom_fields persisted on backend)
  const [customCols, setCustomCols] = useState<CustomColumnDef[]>([]);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, Record<string, string>>>({});
  const [showColManager, setShowColManager] = useState(false);
  const [newColLabel, setNewColLabel] = useState('');
  const [newColType, setNewColType] = useState<'text' | 'number' | 'date'>('text');

  // Row Audit History Drawer
  const [historyRow, setHistoryRow] = useState<{ id: number; name: string } | null>(null);
  const [historyItems, setHistoryItems] = useState<AuditHistoryEntry[]>([]);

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

  const canEditClientCells = !isWriteBlocked && (isAdmin || isClient);
  const canEditVendorCells = !isWriteBlocked && isAdmin;
  const canEditDailyCells = !isWriteBlocked && (isAdmin || isSub);

  // Persist user preferences (theme, active sheet, hidden columns)
  useEffect(() => {
    try {
      localStorage.setItem(
        prefsStorageKey,
        JSON.stringify({ activeSheet: effectiveSheet, crispLight, hiddenColKeys }),
      );
    } catch { /* ignore */ }
  }, [prefsStorageKey, effectiveSheet, crispLight, hiddenColKeys]);

  // Load persisted JSONB custom column definitions from backend
  useEffect(() => {
    let cancelled = false;
    fetch('/api/workbook/custom-columns', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { columns?: CustomColumnDef[] } | null) => {
        if (!cancelled && data && Array.isArray(data.columns)) {
          setCustomCols(data.columns);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const activeSheetCustomCols = useMemo(() => {
    const sk = sheetToBackendKey(effectiveSheet);
    return customCols.filter((c) => c.sheet_key === sk && c.visible && !hiddenColKeys.includes(c.column_key));
  }, [customCols, effectiveSheet, hiddenColKeys]);

  const allActiveSheetCustomCols = useMemo(() => {
    const sk = sheetToBackendKey(effectiveSheet);
    return customCols.filter((c) => c.sheet_key === sk);
  }, [customCols, effectiveSheet]);

  // Scoped facilities with live pending drafts + search + soft-delete filter applied
  const scopedFacilities = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return workspace.facilities
      .filter((f) => {
        if (softDeletedIds.includes(f.id)) return false;
        if (selectedClientId && selectedClientId !== 'all' && f.clientId && f.clientId !== selectedClientId) {
          return false;
        }
        if (q) {
          const hay = `${f.name} ${f.facilityCode ?? ''} ${f.hubFo} ${f.destination}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((f) => (facDrafts[f.id] ? { ...f, ...facDrafts[f.id] } : f));
  }, [workspace.facilities, selectedClientId, facDrafts, searchQuery, softDeletedIds]);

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

  // Delivery lookup map: (facilityId|isoDate) -> liters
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

  const budgetRows = useMemo(() => {
    const list = scopedFacilities.map((fac, idx) => {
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
        highUtilization: pct >= 90,
      };
    });

    if (sortBy === 'name') list.sort((a, b) => a.fac.name.localeCompare(b.fac.name));
    else if (sortBy === 'total_desc') list.sort((a, b) => b.calc.totalPeriodCostUsd - a.calc.totalPeriodCostUsd);
    else if (sortBy === 'util_desc') list.sort((a, b) => b.pct - a.pct);
    return list;
  }, [scopedFacilities, workspace.clients, deliveryMap, year, sortBy]);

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

  const calendar = useMemo(() => build365DayCalendar(year), [year]);
  const visibleDays = useMemo(() => {
    if (monthFilter === 'all') return calendar.days;
    const mNum = Number(monthFilter);
    return calendar.days.filter((d) => d.monthIndex + 1 === mNum);
  }, [calendar.days, monthFilter]);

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

  // Add Row directly in spreadsheet toolbar
  function handleQuickAddRow() {
    if (!canEditClientCells || !onAddFacility) return;
    const defaultLta = LTA_RATES_28[0];
    const nextIdx = workspace.facilities.length + 1;
    onAddFacility({
      clientId: selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId,
      facilityCode: `HF-${String(nextIdx).padStart(3, '0')}`,
      name: `${t('wb.newFacilityPrefix')} ${nextIdx}`,
      hubFo: defaultLta.hubFo,
      destination: defaultLta.destination,
      ltaRateId: defaultLta.id,
      monthlyLiters: 100000,
      durationMonths: 3,
      kmAsphalt: 0,
      kmNonAsphalt: 0,
      kmPumpy: 0,
      isActive: true,
    });
    setSaveNotice(t('wb.rowAddedOk'));
  }

  // Duplicate selected row(s)
  function handleDuplicateSelected() {
    if (!canEditClientCells || !onAddFacility || selectedRowIds.length === 0) return;
    const targets = scopedFacilities.filter((f) => selectedRowIds.includes(f.id));
    for (const src of targets) {
      onAddFacility({
        clientId: src.clientId,
        facilityCode: `${src.facilityCode ?? `HF-${src.id}`}-CPY`,
        name: `${src.name} (${t('wb.copyTag')})`,
        hubFo: src.hubFo,
        destination: src.destination,
        ltaRateId: src.ltaRateId,
        monthlyLiters: src.monthlyLiters,
        durationMonths: src.durationMonths,
        kmAsphalt: src.kmAsphalt,
        kmNonAsphalt: src.kmNonAsphalt,
        kmPumpy: src.kmPumpy,
        isActive: true,
      });
    }
    setSelectedRowIds([]);
    setSaveNotice(t('wb.rowsDuplicatedOk', { count: String(targets.length) }));
  }

  // Soft-Delete selected rows with instant Undo
  function handleSoftDeleteSelected() {
    if (!canEditVendorCells || selectedRowIds.length === 0) return;
    setLastDeletedIds(selectedRowIds);
    setSoftDeletedIds((prev) => [...new Set([...prev, ...selectedRowIds])]);
    for (const id of selectedRowIds) {
      onUpdateFacility(id, { isActive: false });
    }
    setSelectedRowIds([]);
  }

  function handleUndoDelete() {
    if (lastDeletedIds.length === 0) return;
    setSoftDeletedIds((prev) => prev.filter((id) => !lastDeletedIds.includes(id)));
    for (const id of lastDeletedIds) {
      onUpdateFacility(id, { isActive: true });
    }
    setLastDeletedIds([]);
  }

  // Fill Down: copies the first selected row's numeric parameters down to all other selected rows
  function handleFillDownSelected() {
    if (selectedRowIds.length < 2) return;
    const ordered = budgetRows.filter((r) => selectedRowIds.includes(r.fac.id));
    if (ordered.length < 2) return;
    const source = ordered[0].fac;
    for (const target of ordered.slice(1)) {
      patchFacilityDraft(target.fac.id, {
        monthlyLiters: source.monthlyLiters,
        durationMonths: source.durationMonths,
        ...(canEditVendorCells
          ? {
              kmAsphalt: source.kmAsphalt,
              kmNonAsphalt: source.kmNonAsphalt,
              kmPumpy: source.kmPumpy,
            }
          : {}),
      });
    }
    setSaveNotice(t('wb.fillDownOk', { count: String(ordered.length - 1) }));
  }

  // Direct Ctrl+V multi-cell paste from Excel / Google Sheets (TSV block)
  function handleMultiCellPaste(
    e: ClipboardEvent<HTMLInputElement>,
    startRowIdx: number,
    startField: 'monthlyLiters' | 'durationMonths' | 'kmAsphalt' | 'kmNonAsphalt' | 'kmPumpy',
  ) {
    const raw = e.clipboardData.getData('text/plain');
    if (!raw || (!raw.includes('\t') && !raw.includes('\n'))) return;
    e.preventDefault();
    const fieldOrder: Array<'monthlyLiters' | 'durationMonths' | 'kmAsphalt' | 'kmNonAsphalt' | 'kmPumpy'> = [
      'monthlyLiters',
      'durationMonths',
      'kmAsphalt',
      'kmNonAsphalt',
      'kmPumpy',
    ];
    const startColIdx = fieldOrder.indexOf(startField);
    const lines = raw.trim().split(/\r?\n/);
    lines.forEach((line, rOff) => {
      const targetRow = budgetRows[startRowIdx + rOff];
      if (!targetRow) return;
      const vals = line.split('\t');
      const patch: Partial<HealthFacility> = {};
      vals.forEach((valStr, cOff) => {
        const fld = fieldOrder[startColIdx + cOff];
        if (!fld) return;
        const parsed = Number(valStr.replace(/[,$\s]/g, ''));
        if (Number.isNaN(parsed) || parsed < 0) return;
        if ((fld === 'kmAsphalt' || fld === 'kmNonAsphalt' || fld === 'kmPumpy') && !canEditVendorCells) return;
        if ((fld === 'monthlyLiters' || fld === 'durationMonths') && !canEditClientCells) return;
        patch[fld] = fld === 'durationMonths' ? Math.max(1, Math.round(parsed)) : parsed;
      });
      if (Object.keys(patch).length > 0) {
        patchFacilityDraft(targetRow.fac.id, patch);
      }
    });
  }

  // Add / Toggle Custom Column (persisted in JSONB custom_fields)
  async function handleAddCustomColumn() {
    const label = newColLabel.trim();
    if (!label) return;
    const sk = sheetToBackendKey(effectiveSheet);
    const colKey = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `col_${Date.now()}`;
    try {
      const res = await fetch('/api/workbook/custom-columns', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ sheet_key: sk, label, column_key: colKey, data_type: newColType }),
      });
      if (res.ok) {
        const created = (await res.json()) as CustomColumnDef;
        setCustomCols((prev) => [...prev, created]);
        setNewColLabel('');
        return;
      }
    } catch { /* offline fallback below */ }
    setCustomCols((prev) => [
      ...prev,
      { id: `local-${Date.now()}`, sheet_key: sk, column_key: colKey, label, data_type: newColType, visible: true },
    ]);
    setNewColLabel('');
  }

  function handleCustomFieldChange(rowId: number, colKey: string, val: string) {
    const sk = sheetToBackendKey(effectiveSheet);
    const rk = `${sk}:${rowId}`;
    setCustomFieldValues((prev) => ({
      ...prev,
      [rk]: { ...(prev[rk] ?? {}), [colKey]: val },
    }));
    void fetch(`/api/workbook/rows/${encodeURIComponent(sk)}/${encodeURIComponent(String(rowId))}/custom-fields`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ values: { [colKey]: val } }),
    }).catch(() => {});
  }

  async function openRowHistory(id: number, name: string) {
    setHistoryRow({ id, name });
    setHistoryItems([]);
    try {
      const res = await fetch(`/api/workbooks/entities/budget_line/${id}/history`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const data = (await res.json()) as { amendments?: Array<Record<string, unknown>> };
        if (Array.isArray(data.amendments) && data.amendments.length > 0) {
          setHistoryItems(
            data.amendments.map((a, idx) => ({
              id: String(a.id ?? idx),
              action: `v${a.version_before ?? 1} → v${a.version_after ?? 2}`,
              actor: String(a.actor_email ?? 'system'),
              timestamp: String(a.created_at ?? '').slice(0, 19).replace('T', ' '),
              detail: String(a.reason ?? ''),
            })),
          );
          return;
        }
      }
    } catch { /* fallback to audit logs */ }
    const matching = (workspace.accessAuditLogs ?? [])
      .filter((l) => String(l.resourceId ?? '') === String(id))
      .slice(0, 10)
      .map((l) => ({
        id: l.id,
        action: l.action,
        actor: l.actorRole,
        timestamp: l.createdAt.slice(0, 19).replace('T', ' '),
        detail: l.reason ?? l.outcome,
      }));
    setHistoryItems(matching);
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

  function toggleSelectRow(id: number) {
    setSelectedRowIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  // Theme tokens
  const shellBg = crispLight ? 'bg-white text-slate-900 border-slate-300' : 'bg-[#0F172A] text-slate-100 border-slate-800';
  const gridBorder = crispLight ? 'border-slate-300' : 'border-slate-700';
  const cellBase = crispLight ? 'bg-white text-slate-900' : 'bg-[#0F172A] text-slate-100';
  const clientCell = crispLight ? 'bg-sky-50 text-sky-950 border-sky-300' : 'bg-sky-950/40 text-sky-100 border-sky-800';
  const vendorCell = crispLight ? 'bg-amber-50 text-amber-950 border-amber-300' : 'bg-amber-950/35 text-amber-100 border-amber-800';
  const autoCell = crispLight ? 'bg-emerald-50/60 text-slate-900' : 'bg-emerald-950/25 text-emerald-100';
  const weekendCell = crispLight ? 'bg-amber-100/75 text-amber-950' : 'bg-amber-950/45 text-amber-200';
  const stickyBg = crispLight ? 'bg-slate-50' : 'bg-slate-900';

  const ownerBadgeLabel =
    activeCell.owner === 'client'
      ? t('wb.legendWho')
      : activeCell.owner === 'vendor'
        ? t('wb.legendWac')
        : activeCell.owner === 'locked'
          ? t('wb.legendLocked')
          : t('wb.legendAuto');

  return (
    <div dir={dir} className={`rounded-xl border shadow-sm overflow-hidden ${shellBg}`}>
      {/* Branded Navy Header Banner */}
      <div
        className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 text-white"
        style={{ background: 'linear-gradient(90deg, #1B54B2 0%, #1E6C9E 60%, #1E8FBC 100%)' }}
      >
        <div className="flex items-center gap-3 text-start">
          {workspace.branding.logoUrl && (
            <img
              src={workspace.branding.logoUrl}
              alt={workspace.branding.displayName}
              className="h-9 w-9 rounded bg-white p-1 object-contain shrink-0"
            />
          )}
          <div>
            <h2 className="text-base font-bold tracking-tight leading-tight">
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
            aria-label={t('hub.exportYear')}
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

      {/* Standalone-Excel Control Toolbar (Add Row, Duplicate, Delete, Fill Down, Custom Columns, Search, Sort) */}
      <div
        className={`px-4 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${
          crispLight ? 'bg-slate-50 border-slate-300' : 'bg-slate-900/90 border-slate-800'
        }`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {canEditClientCells && onAddFacility && (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') && (
            <button
              type="button"
              onClick={handleQuickAddRow}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-[#1B54B2] hover:bg-[#174899] text-white font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              {t('wb.tool.addRow')}
            </button>
          )}
          {selectedRowIds.length > 0 && canEditClientCells && onAddFacility && (
            <button
              type="button"
              onClick={handleDuplicateSelected}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border ${gridBorder} hover:bg-sky-500/10`}
            >
              <Copy className="w-3.5 h-3.5" />
              {t('wb.tool.duplicate')} ({selectedRowIds.length})
            </button>
          )}
          {selectedRowIds.length >= 2 && canEditClientCells && (
            <button
              type="button"
              onClick={handleFillDownSelected}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border ${gridBorder} hover:bg-sky-500/10`}
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
              {t('wb.tool.fillDown')}
            </button>
          )}
          {selectedRowIds.length > 0 && canEditVendorCells && (
            <button
              type="button"
              onClick={handleSoftDeleteSelected}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-red-400 text-red-600 hover:bg-red-500/10"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {t('wb.tool.deleteRows')} ({selectedRowIds.length})
            </button>
          )}
          {lastDeletedIds.length > 0 && (
            <button
              type="button"
              onClick={handleUndoDelete}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-amber-500 text-amber-700 bg-amber-50 hover:bg-amber-100"
            >
              <Undo2 className="w-3.5 h-3.5" />
              {t('wb.tool.undoDelete')}
            </button>
          )}
          {(effectiveSheet === 'budget' || effectiveSheet === 'rate_card' || effectiveSheet === 'beneficiaries' || effectiveSheet === 'sources') && (
            <button
              type="button"
              onClick={() => setShowColManager((v) => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border ${gridBorder} hover:bg-sky-500/10`}
            >
              <Columns3 className="w-3.5 h-3.5" />
              {t('wb.tool.customColumns')} ({allActiveSheetCustomCols.length})
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute top-2 start-2.5 text-slate-400" aria-hidden="true" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('wb.tool.searchPlaceholder')}
              className={`ps-8 pe-3 py-1 rounded border text-xs w-44 ${gridBorder} ${cellBase}`}
            />
          </div>
          <label className="inline-flex items-center gap-1">
            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
            <select
              aria-label={t('wb.tool.sort')}
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              className={`px-2 py-1 rounded border text-xs ${gridBorder} ${cellBase}`}
            >
              <option value="default">{t('wb.tool.sortDefault')}</option>
              <option value="name">{t('wb.tool.sortName')}</option>
              <option value="total_desc">{t('wb.tool.sortCost')}</option>
              <option value="util_desc">{t('wb.tool.sortUtil')}</option>
            </select>
          </label>
        </div>
      </div>

      {/* Custom Columns Manager Popover Strip */}
      {showColManager && (
        <div
          className={`px-4 py-3 border-b text-xs space-y-2.5 text-start ${
            crispLight ? 'bg-sky-50/70 border-sky-200' : 'bg-slate-900 border-slate-800'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={newColLabel}
              onChange={(e) => setNewColLabel(e.target.value)}
              placeholder={t('wb.tool.newColPlaceholder')}
              className={`px-2.5 py-1.5 rounded border text-xs w-52 ${gridBorder} ${cellBase}`}
            />
            <select
              value={newColType}
              onChange={(e) => setNewColType(e.target.value as 'text' | 'number' | 'date')}
              className={`px-2 py-1.5 rounded border text-xs ${gridBorder} ${cellBase}`}
            >
              <option value="text">{t('wb.tool.colTypeText')}</option>
              <option value="number">{t('wb.tool.colTypeNumber')}</option>
              <option value="date">{t('wb.tool.colTypeDate')}</option>
            </select>
            <button
              type="button"
              onClick={() => void handleAddCustomColumn()}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              {t('wb.tool.addColBtn')}
            </button>
          </div>
          {allActiveSheetCustomCols.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {allActiveSheetCustomCols.map((c) => {
                const isHidden = hiddenColKeys.includes(c.column_key);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() =>
                      setHiddenColKeys((prev) =>
                        isHidden ? prev.filter((k) => k !== c.column_key) : [...prev, c.column_key],
                      )
                    }
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-[11px] ${
                      isHidden ? 'opacity-50 line-through' : ''
                    } ${gridBorder} ${cellBase}`}
                  >
                    {isHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3 text-emerald-600" />}
                    <span>{c.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Live fx Formula Bar */}
      <div
        className={`px-4 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${
          crispLight ? 'bg-white border-slate-300' : 'bg-[#0B1120] border-slate-800'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className={`px-2 py-0.5 rounded border font-mono font-bold text-[11px] dir-ltr ${gridBorder} ${stickyBg}`}>
            {activeCell.address}
          </span>
          <span className="font-serif italic font-bold text-sky-600 px-1">fx</span>
          <code className="font-mono text-[11px] truncate dir-ltr flex-1 text-start opacity-90">
            {activeCell.formula}
          </code>
          <span
            className={`px-2 py-0.5 rounded text-[10px] font-medium whitespace-nowrap ${
              activeCell.owner === 'client'
                ? 'bg-sky-100 text-sky-900'
                : activeCell.owner === 'vendor'
                  ? 'bg-amber-100 text-amber-900'
                  : activeCell.owner === 'locked'
                    ? 'bg-slate-200 text-slate-800'
                    : 'bg-emerald-100 text-emerald-900'
            }`}
          >
            {ownerBadgeLabel}
          </span>
        </div>

        {/* Unsaved Save/Discard Bar */}
        {dirtyCount > 0 ? (
          <div className="flex items-center gap-2">
            <span className="font-semibold text-amber-600">
              {t('wb.unsavedChanges', { count: String(dirtyCount) })}
            </span>
            <button
              type="button"
              onClick={handleDiscardAll}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs ${gridBorder}`}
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
        ) : saveNotice ? (
          <span className="inline-flex items-center gap-1 text-emerald-600 font-medium">
            <CheckCircle2 className="w-3.5 h-3.5" />
            {saveNotice}
          </span>
        ) : (
          <span className="text-[11px] text-slate-400 hidden lg:inline">{t('wb.pasteHint')}</span>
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
              onClick={() => {
                setActiveSheet(sheet.id);
                setSelectedRowIds([]);
              }}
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
                { addr: 'A5', label: t('wb.kpi.contractedBudget'), val: `$${execKpis.contractedUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1B54B2', formula: isSub ? "=SUM('Subcontractor Rate Card'!Q7:Q25)" : "=SUM('Budget Breakdown'!V7:V25)" },
                { addr: 'D5', label: t('wb.kpi.deliveredUsd'), val: `$${execKpis.deliveredUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!G8:G26)" },
                { addr: 'G5', label: t('wb.kpi.remainingUsd'), val: `$${execKpis.remainingUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#B88B00', formula: '=A5-D5' },
                { addr: 'J5', label: t('wb.kpi.utilization'), val: `${execKpis.utilPct.toFixed(1)}%`, hdr: execKpis.utilPct >= 90 ? '#B91C1C' : '#17698F', formula: '=IF(A5=0,0,D5/A5)' },
                { addr: 'A9', label: t('wb.kpi.contractedVol'), val: execKpis.contractedL.toLocaleString(), hdr: '#1E6C9E', formula: isSub ? "=SUM('Subcontractor Rate Card'!F7:F25)" : "=SUM('Budget Breakdown'!G7:G25)" },
                { addr: 'D9', label: t('wb.kpi.deliveredVol'), val: execKpis.deliveredL.toLocaleString(), hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!E8:E26)" },
                { addr: 'G9', label: t('wb.kpi.remainingVol'), val: execKpis.remainingL.toLocaleString(), hdr: '#B88B00', formula: '=A9-D9' },
                { addr: 'J9', label: t('wb.kpi.fulfillment'), val: `${execKpis.fulfillPct.toFixed(1)}%`, hdr: '#1B54B2', formula: '=IF(A9=0,0,D9/A9)' },
              ].map((kpi) => (
                <button
                  key={kpi.label}
                  type="button"
                  onClick={() => setActiveCell({ address: kpi.addr, owner: 'auto', formula: kpi.formula, displayValue: kpi.val })}
                  title={`${t('wb.formulaPrefix')}: ${kpi.formula}`}
                  className={`rounded-md border overflow-hidden text-start ${gridBorder}`}
                >
                  <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide text-white" style={{ backgroundColor: kpi.hdr }}>
                    {kpi.label}
                  </div>
                  <div className={`px-3 py-3 text-xl font-bold tabular-nums dir-ltr text-start ${cellBase}`}>
                    {kpi.val}
                  </div>
                </button>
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
                  </tr>
                </thead>
                <tbody>
                  {budgetRows.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="p-8 text-center space-y-3">
                        <div className="text-slate-500">{t('wb.emptySheet')}</div>
                        {onOpenSyncHub && (
                          <button
                            type="button"
                            onClick={onOpenSyncHub}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium text-white bg-[#1B54B2]"
                          >
                            {t('wb.syncWorkbook')}
                          </button>
                        )}
                      </td>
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
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums font-semibold ${r.highUtilization ? 'bg-red-100 text-red-800' : autoCell}`}>
                          {r.highUtilization && <AlertTriangle className="w-3 h-3 inline me-1" />}
                          {r.pct.toFixed(1)}%
                        </td>
                        <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.calc.totalPeriodCostUsd.toFixed(2)}</td>
                        <td className={`py-2 px-3 text-end tabular-nums dir-ltr font-semibold ${autoCell}`}>${r.deliveredUsd.toFixed(2)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SHEET 2: Budget Breakdown (Standalone Excel Control Grid) */}
        {effectiveSheet === 'budget' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1320px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20 sticky start-0 bg-[#1B54B2] z-10 w-8 text-center">✓</th>
                  <th className="py-2 px-3 border border-white/20 sticky start-8 bg-[#1B54B2] z-10 min-w-[200px] text-start">{t('wb.col.facility')}</th>
                  <th className="py-2 px-2 border border-white/20 text-start">{t('wb.col.client')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#1E6C9E] text-start">{t('wb.col.hubDest')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#1E6C9E] text-end">{t('wb.col.litersMo')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.m3Mo')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#1E6C9E] text-end">{t('wb.col.months')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.totalLiters')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.kmAsphalt')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.kmNonAsphalt')}</th>
                  <th className="py-2 px-2 border border-white/20 bg-[#B88B00] text-end">{t('wb.col.kmPumpy')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.totalRate')}</th>
                  <th className="py-2 px-2 border border-white/20 text-end">{t('wb.col.monthlyUsd')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalUsd')}</th>
                  {activeSheetCustomCols.map((c) => (
                    <th key={c.id} className="py-2 px-2 border border-white/20 bg-indigo-700 text-start whitespace-nowrap">
                      {c.label}
                    </th>
                  ))}
                  <th className="py-2 px-2 border border-white/20 text-center w-10">{t('wb.tool.history')}</th>
                </tr>
              </thead>
              <tbody>
                {budgetRows.length === 0 ? (
                  <tr>
                    <td colSpan={15 + activeSheetCustomCols.length} className="p-8 text-center text-slate-500">
                      {t('wb.emptySheet')}
                    </td>
                  </tr>
                ) : (
                  budgetRows.map((r, rIdx) => {
                    const isSel = selectedRowIds.includes(r.fac.id);
                    return (
                      <tr key={r.fac.id} className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''}`}>
                        <td className={`py-1.5 px-2 border-e ${gridBorder} sticky start-0 ${stickyBg} text-center`}>
                          <input
                            type="checkbox"
                            checked={isSel}
                            onChange={() => toggleSelectRow(r.fac.id)}
                          />
                        </td>
                        <td className={`py-1 px-2 border-e ${gridBorder} sticky start-8 ${clientCell}`}>
                          <input
                            disabled={!canEditClientCells}
                            value={r.fac.name}
                            onFocus={() => setActiveCell({ address: `B${r.excelRow}`, owner: 'client', formula: r.fac.name, displayValue: r.fac.name })}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { name: e.target.value })}
                            className="w-full bg-transparent outline-none font-medium"
                          />
                        </td>
                        <td className={`py-1.5 px-2 border-e ${gridBorder} whitespace-nowrap text-[11px]`}>{r.clientLabel}</td>
                        <td className={`py-1 px-1.5 border-e ${gridBorder} ${clientCell}`}>
                          <select
                            disabled={!canEditClientCells}
                            value={r.lta.id}
                            onFocus={() => setActiveCell({ address: `C${r.excelRow}`, owner: 'client', formula: `${r.lta.hubFo} | ${r.lta.destination}`, displayValue: `${r.lta.hubFo} | ${r.lta.destination}` })}
                            onChange={(e) => {
                              const nextLta = LTA_RATES_28.find((x) => x.id === Number(e.target.value));
                              if (nextLta) {
                                patchFacilityDraft(r.fac.id, { ltaRateId: nextLta.id, hubFo: nextLta.hubFo, destination: nextLta.destination });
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
                        <td className={`py-1 px-2 border-e ${gridBorder} ${clientCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            disabled={!canEditClientCells}
                            value={r.fac.monthlyLiters}
                            onFocus={() => setActiveCell({ address: `D${r.excelRow}`, owner: 'client', formula: String(r.fac.monthlyLiters), displayValue: String(r.fac.monthlyLiters) })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'monthlyLiters')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { monthlyLiters: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-24 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `E${r.excelRow}`, owner: 'auto', formula: `=D${r.excelRow}/1000`, displayValue: r.calc.monthlyM3.toFixed(1) })}
                          className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${autoCell}`}
                        >
                          {r.calc.monthlyM3.toFixed(1)}
                        </td>
                        <td className={`py-1 px-2 border-e ${gridBorder} ${clientCell}`}>
                          <input
                            type="number"
                            min="1"
                            max="36"
                            disabled={!canEditClientCells}
                            value={r.fac.durationMonths}
                            onFocus={() => setActiveCell({ address: `F${r.excelRow}`, owner: 'client', formula: String(r.fac.durationMonths), displayValue: String(r.fac.durationMonths) })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'durationMonths')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { durationMonths: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-14 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `G${r.excelRow}`, owner: 'auto', formula: `=D${r.excelRow}*F${r.excelRow}`, displayValue: r.calc.totalLiters.toLocaleString() })}
                          className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${autoCell}`}
                        >
                          {r.calc.totalLiters.toLocaleString()}
                        </td>
                        <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!canEditVendorCells}
                            value={r.fac.kmAsphalt}
                            onFocus={() => setActiveCell({ address: `I${r.excelRow}`, owner: 'vendor', formula: String(r.fac.kmAsphalt), displayValue: String(r.fac.kmAsphalt) })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'kmAsphalt')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { kmAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-16 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!canEditVendorCells}
                            value={r.fac.kmNonAsphalt}
                            onFocus={() => setActiveCell({ address: `L${r.excelRow}`, owner: 'vendor', formula: String(r.fac.kmNonAsphalt), displayValue: String(r.fac.kmNonAsphalt) })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'kmNonAsphalt')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { kmNonAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-16 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!canEditVendorCells}
                            value={r.fac.kmPumpy}
                            onFocus={() => setActiveCell({ address: `O${r.excelRow}`, owner: 'vendor', formula: String(r.fac.kmPumpy), displayValue: String(r.fac.kmPumpy) })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'kmPumpy')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { kmPumpy: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-16 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `S${r.excelRow}`, owner: 'auto', formula: `=R${r.excelRow}+K${r.excelRow}+N${r.excelRow}+Q${r.excelRow}`, displayValue: `$${r.calc.totalUnitRateUsdM3.toFixed(2)}` })}
                          className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
                        >
                          ${r.calc.totalUnitRateUsdM3.toFixed(2)}
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `U${r.excelRow}`, owner: 'auto', formula: `=E${r.excelRow}*S${r.excelRow}`, displayValue: `$${r.calc.monthlyCostUsd.toFixed(2)}` })}
                          className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr cursor-pointer ${autoCell}`}
                        >
                          ${r.calc.monthlyCostUsd.toFixed(2)}
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `V${r.excelRow}`, owner: 'auto', formula: `=U${r.excelRow}*F${r.excelRow}`, displayValue: `$${r.calc.totalPeriodCostUsd.toFixed(2)}` })}
                          className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
                        >
                          ${r.calc.totalPeriodCostUsd.toFixed(2)}
                        </td>
                        {activeSheetCustomCols.map((c) => {
                          const rk = `budget_breakdown:${r.fac.id}`;
                          const val = customFieldValues[rk]?.[c.column_key] ?? '';
                          return (
                            <td key={c.id} className={`py-1 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!canEditClientCells}
                                value={val}
                                onChange={(e) => handleCustomFieldChange(r.fac.id, c.column_key, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                        <td className="py-1 px-2 text-center">
                          <button
                            type="button"
                            onClick={() => void openRowHistory(r.fac.id, r.fac.name)}
                            title={t('wb.tool.history')}
                            className="p-1 rounded hover:bg-slate-200/60 text-slate-500"
                          >
                            <History className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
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
                    <td colSpan={4} />
                    <td className="py-2 px-2 text-end tabular-nums dir-ltr">${budgetRows.reduce((s, r) => s + r.calc.monthlyCostUsd, 0).toFixed(2)}</td>
                    <td className="py-2 px-3 text-end tabular-nums dir-ltr">${budgetRows.reduce((s, r) => s + r.calc.totalPeriodCostUsd, 0).toFixed(2)}</td>
                    <td colSpan={1 + activeSheetCustomCols.length} />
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
                      <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditVendorCells}
                          value={r.sr.waterCostM3}
                          onFocus={() => setActiveCell({ address: `H${r.excelRow}`, owner: 'vendor', formula: String(r.sr.waterCostM3), displayValue: String(r.sr.waterCostM3) })}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { waterCostM3: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditVendorCells}
                          value={r.sr.asphaltKmRate}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { asphaltKmRate: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditVendorCells}
                          value={r.sr.nonAsphaltKmRate}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { nonAsphaltKmRate: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td className={`py-1 px-2 border-e ${gridBorder} ${vendorCell}`}>
                        <input
                          type="number"
                          min="0"
                          step="0.05"
                          disabled={!canEditVendorCells}
                          value={r.sr.pumpyKmRate}
                          onKeyDown={handleGridKeyDown}
                          onChange={(e) => patchSubRateDraft(r.sr.id, { pumpyKmRate: Math.max(0, Number(e.target.value) || 0) })}
                          className="w-16 bg-transparent outline-none text-end tabular-nums"
                        />
                      </td>
                      <td
                        onClick={() => setActiveCell({ address: `N${r.excelRow}`, owner: 'auto', formula: `=H${r.excelRow}+(L${r.excelRow}*I${r.excelRow})+(M${r.excelRow}*J${r.excelRow})`, displayValue: `$${r.calc.totalRateUsdM3.toFixed(2)}` })}
                        className={`py-1.5 px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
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
                              onFocus={() => setActiveCell({ address: `${d.isoDate}@R${r.excelRow + 1}`, owner: 'vendor', formula: String(val), displayValue: `${val} L` })}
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

        {/* SHEET 5: Waybill & Trip Log (with FRC & Unsigned PoD Anomaly Highlights) */}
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
                      const unsignedPod = !d.podSigned;
                      return (
                        <tr key={d.id} className={`border-b ${gridBorder} ${!frcOk ? 'bg-red-50/70' : ''}`}>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{d.deliveryDate}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{d.waybillNo || '—'}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-medium`}>{fac?.name ?? `HF #${d.facilityId}`}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} font-mono`}>{d.truckPlate || '—'}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder}`}>{d.driverName || '—'}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{d.qtyLiters.toLocaleString()}</td>
                          <td className={`py-2 px-3 border-e ${gridBorder} text-end tabular-nums ${frcOk ? 'text-emerald-700 font-semibold' : 'bg-red-100 text-red-700 font-bold'}`}>
                            {!frcOk && <AlertTriangle className="w-3 h-3 inline me-1" />}
                            {frcVal.toFixed(2)}
                          </td>
                          <td className={`py-2 px-3 border-e ${gridBorder}`}>{d.tankerClean ? '✓' : '✕'}</td>
                          <td className={`py-2 px-3 font-medium ${unsignedPod ? 'text-amber-700 bg-amber-50/70' : 'text-emerald-700'}`}>
                            {unsignedPod ? t('wb.anomalyUnsignedPod') : t('wb.podSigned')}
                          </td>
                        </tr>
                      );
                    })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 6: Periodic Reports */}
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

        {/* SHEET 7: Year Calendar */}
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
                            hasDel ? 'bg-emerald-500 text-white font-bold' : d.isYemenWeekend ? weekendCell : cellBase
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

        {/* SHEET 8: Reference LTA Rates (Locked / Read-Only) */}
        {effectiveSheet === 'lta' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.hubDest')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.waterRate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.asphaltRate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.nonAsphaltRate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.pumpyRate')}</th>
                </tr>
              </thead>
              <tbody>
                {LTA_RATES_28.map((r) => (
                  <tr
                    key={r.id}
                    onClick={() => setActiveCell({ address: `LTA#${r.id}`, owner: 'locked', formula: 'LRPS-9176019 (Read-Only)', displayValue: `${r.hubFo} | ${r.destination}` })}
                    className={`border-b ${gridBorder} cursor-pointer`}
                  >
                    <td className={`py-1.5 px-3 border-e ${gridBorder} font-medium`}>{r.hubFo} | {r.destination}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.waterCostM3.toFixed(2)}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.asphaltKmRate.toFixed(2)}</td>
                    <td className={`py-1.5 px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.nonAsphaltKmRate.toFixed(2)}</td>
                    <td className="py-1.5 px-3 text-end tabular-nums dir-ltr">${r.pumpyKmRate.toFixed(2)}</td>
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

        {/* SHEET 10: Water Sources */}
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

      {/* Row Audit History Slide-Over Drawer */}
      {historyRow && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/60">
          <div className="w-full max-w-md bg-[#0F172A] text-slate-100 border-s border-slate-700 h-full flex flex-col text-start">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h4 className="text-sm font-semibold">{t('wb.historyDrawerTitle')}</h4>
                <p className="text-xs text-slate-400">{historyRow.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryRow(null)}
                aria-label={t('common.close')}
                className="p-1 text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-3 text-xs">
              {historyItems.length === 0 ? (
                <p className="text-slate-400">{t('wb.historyEmpty')}</p>
              ) : (
                historyItems.map((h) => (
                  <div key={h.id} className="rounded border border-slate-800 bg-[#0B1120] p-3 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sky-300">{h.action}</span>
                      <span className="font-mono text-[10px] text-slate-500 dir-ltr">{h.timestamp}</span>
                    </div>
                    <div className="text-slate-300">{h.actor}</div>
                    {h.detail && <div className="text-slate-400">{h.detail}</div>}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
