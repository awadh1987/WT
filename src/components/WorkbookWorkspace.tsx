import {
  ClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpDown,
  Calendar as CalendarIcon,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Columns3,
  Copy,
  Download,
  Droplets,
  Eraser,
  Eye,
  EyeOff,
  History,
  Lock,
  Maximize2,
  Minimize2,
  Moon,
  Plus,
  Redo2,
  RefreshCw,
  Replace,
  RotateCcw,
  Save,
  Scissors,
  Search,
  Settings2,
  Sigma,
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
import { createIdempotencyKey } from '../hooks/useAsyncLock';
import {
  EditableBudgetField,
  applyFillDownToDraft,
  applyFindAndReplaceToDraft,
  applyTsvPasteToDraft,
  computeSelectionStats,
  countDirtyDraftOperations,
  createInitialHistory,
  pushSpreadsheetDraft,
  redoSpreadsheetHistory,
  resetSpreadsheetHistory,
  undoSpreadsheetHistory,
} from '../utils/spreadsheetEngine';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';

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
  rowId?: number;
  field?: EditableBudgetField;
}

interface AuditHistoryEntry {
  id: string;
  action: string;
  actor: string;
  timestamp: string;
  detail: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  rowId: number;
  rowIndex: number;
  rowName: string;
  field?: EditableBudgetField;
  isDeleted: boolean;
}

type RowDensity = 'compact' | 'normal' | 'comfortable';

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
  onRefreshWorkspace?: () => void;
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
  onRefreshWorkspace,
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
  const [autoSave, setAutoSave] = useState<boolean>(false);
  const [density, setDensity] = useState<RowDensity>('normal');
  const [showDeleted, setShowDeleted] = useState<boolean>(false);
  const [showFormulas, setShowFormulas] = useState<boolean>(false);
  const [highlightAnomalies, setHighlightAnomalies] = useState<boolean>(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [showFindReplace, setShowFindReplace] = useState<boolean>(false);
  const [findText, setFindText] = useState<string>('');
  const [replaceText, setReplaceText] = useState<string>('');

  // Resizable primary columns to prevent clipping of Health Facility & Hub/Destination
  const [colWidths, setColWidths] = useState<{ facility: number; hub: number }>({
    facility: 270,
    hub: 210,
  });

  const [year, setYear] = useState<number>(2026);
  const [monthFilter, setMonthFilter] = useState<string>('12');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<'default' | 'name' | 'total_desc' | 'util_desc'>('default');
  const [selectedRowIds, setSelectedRowIds] = useState<number[]>([]);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>(() =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  );
  const [internalClipboard, setInternalClipboard] = useState<string>('');

  // Multi-step Undo/Redo Spreadsheet Command History
  const [history, setHistory] = useState(() => createInitialHistory());
  const draft = history.present;
  const dirtyCount = countDirtyDraftOperations(draft);

  // fx Formula Bar & Right-Click Context Menu
  const [activeCell, setActiveCell] = useState<ActiveCellInfo>({
    address: 'A1',
    owner: 'auto',
    formula: `=SUM('Budget Breakdown'!V7:V25)`,
    displayValue: workspace.branding.displayName,
  });
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  // Sheet tab bar horizontal scroll ref (replaces ugly native scrollbar)
  const tabScrollRef = useRef<HTMLDivElement | null>(null);

  // Custom columns (JSONB custom_fields persisted on backend)
  const [customCols, setCustomCols] = useState<CustomColumnDef[]>([]);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, Record<string, string>>>({});
  const [showColManager, setShowColManager] = useState(false);
  const [newColLabel, setNewColLabel] = useState('');
  const [newColType, setNewColType] = useState<'text' | 'number' | 'date'>('text');

  // Row Audit History Drawer
  const [historyRow, setHistoryRow] = useState<{ id: number; name: string } | null>(null);
  const [historyItems, setHistoryItems] = useState<AuditHistoryEntry[]>([]);

  const effectiveSheet: WorkbookSheetId = allowedSheets.some((s) => s.id === activeSheet)
    ? activeSheet
    : (allowedSheets[0]?.id ?? 'exec');

  const isAdmin = activeRole === 'vendor_admin';
  const isClient = activeRole === 'client_portal';
  const isSub = activeRole === 'subcontractor_portal';

  const canEditClientCells = !isWriteBlocked && (isAdmin || isClient);
  const canEditVendorCells = !isWriteBlocked && isAdmin;
  const canEditDailyCells = !isWriteBlocked && (isAdmin || isSub);

  // Persist user preferences
  useEffect(() => {
    try {
      localStorage.setItem(
        prefsStorageKey,
        JSON.stringify({ activeSheet: effectiveSheet, crispLight, hiddenColKeys }),
      );
    } catch { /* ignore */ }
  }, [prefsStorageKey, effectiveSheet, crispLight, hiddenColKeys]);

  // Dismiss context menu on click outside or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const dismiss = () => setContextMenu(null);
    window.addEventListener('click', dismiss);
    return () => window.removeEventListener('click', dismiss);
  }, [contextMenu]);

  // Load persisted JSONB custom column definitions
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

  // Scoped facilities with live drafts + pendingSoftDeletes/Restores + Show Deleted toggle
  const scopedFacilities = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return workspace.facilities
      .filter((f) => {
        const isPendingDeleted = draft.pendingSoftDeletes.includes(f.id);
        const isPendingRestored = draft.pendingRestores.includes(f.id);
        const effectivelyDeleted = (isPendingDeleted || !f.isActive) && !isPendingRestored;
        if (effectivelyDeleted && !showDeleted) return false;
        if (selectedClientId && selectedClientId !== 'all' && f.clientId && f.clientId !== selectedClientId) {
          return false;
        }
        if (q) {
          const hay = `${f.name} ${f.facilityCode ?? ''} ${f.hubFo} ${f.destination}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((f) => {
        const merged = draft.facDrafts[f.id] ? { ...f, ...draft.facDrafts[f.id] } : f;
        const isPendingDeleted = draft.pendingSoftDeletes.includes(f.id);
        const isPendingRestored = draft.pendingRestores.includes(f.id);
        return {
          ...merged,
          isActive: isPendingRestored ? true : isPendingDeleted ? false : merged.isActive,
        };
      });
  }, [workspace.facilities, selectedClientId, draft, searchQuery, showDeleted]);

  const scopedSubRates = useMemo(() => {
    return workspace.subcontractorRates
      .filter((r) => {
        if (selectedSubcontractorId && selectedSubcontractorId !== 'all' && r.subcontractorId !== selectedSubcontractorId) {
          return false;
        }
        return true;
      })
      .map((r) => (draft.subRateDrafts[r.id] ? { ...r, ...draft.subRateDrafts[r.id] } : r));
  }, [workspace.subcontractorRates, selectedSubcontractorId, draft.subRateDrafts]);

  // Delivery lookup map
  const deliveryMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const d of workspace.deliveries) {
      if (d.deletedAt) continue;
      if (selectedClientId && selectedClientId !== 'all' && d.clientId && d.clientId !== selectedClientId) continue;
      if (selectedSubcontractorId && selectedSubcontractorId !== 'all' && d.subcontractorId && d.subcontractorId !== selectedSubcontractorId) continue;
      const key = `${d.facilityId}|${d.deliveryDate.slice(0, 10)}`;
      map.set(key, (map.get(key) ?? 0) + (d.qtyLiters || 0));
    }
    for (const [k, v] of Object.entries(draft.cellDrafts)) {
      map.set(k, v);
    }
    return map;
  }, [workspace.deliveries, selectedClientId, selectedSubcontractorId, draft.cellDrafts]);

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
        isDeleted: !fac.isActive,
      };
    });

    if (sortBy === 'name') list.sort((a, b) => a.fac.name.localeCompare(b.fac.name));
    else if (sortBy === 'total_desc') list.sort((a, b) => b.calc.totalPeriodCostUsd - a.calc.totalPeriodCostUsd);
    else if (sortBy === 'util_desc') list.sort((a, b) => b.pct - a.pct);
    return list;
  }, [scopedFacilities, workspace.clients, deliveryMap, year, sortBy]);

  const activeBudgetRows = useMemo(() => budgetRows.filter((r) => !r.isDeleted), [budgetRows]);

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
    const contractedUsd = activeBudgetRows.reduce((s, r) => s + r.calc.totalPeriodCostUsd, 0);
    const deliveredUsd = activeBudgetRows.reduce((s, r) => s + r.deliveredUsd, 0);
    const contractedL = activeBudgetRows.reduce((s, r) => s + r.calc.totalLiters, 0);
    const deliveredL = activeBudgetRows.reduce((s, r) => s + r.deliveredLiters, 0);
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
  }, [isSub, activeBudgetRows, subRateRows]);

  // Live Excel Bottom Status Bar stats for selected rows (or active cell)
  const selectionStats = useMemo(() => {
    if (selectedRowIds.length > 0) {
      const selValues = budgetRows
        .filter((r) => selectedRowIds.includes(r.fac.id))
        .map((r) => r.calc.totalPeriodCostUsd);
      return computeSelectionStats(selValues);
    }
    return computeSelectionStats([activeCell.displayValue]);
  }, [selectedRowIds, budgetRows, activeCell.displayValue]);

  const calendar = useMemo(() => build365DayCalendar(year), [year]);
  const visibleDays = useMemo(() => {
    if (monthFilter === 'all') return calendar.days;
    const mNum = Number(monthFilter);
    return calendar.days.filter((d) => d.monthIndex + 1 === mNum);
  }, [calendar.days, monthFilter]);

  const monthlyRollups = useMemo(() => {
    const targetMonthlyL = activeBudgetRows.reduce((s, r) => s + r.fac.monthlyLiters, 0);
    const totalAnnualL = activeBudgetRows.reduce((s, r) => s + r.deliveredLiters, 0);
    const totalAnnualUsd = isSub
      ? subRateRows.reduce((s, r) => s + r.earnedUsd, 0)
      : activeBudgetRows.reduce((s, r) => s + r.deliveredUsd, 0);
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
  }, [activeBudgetRows, subRateRows, deliveryMap, year, isSub, locale]);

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

  // Draft mutation helpers backed by multi-step Undo/Redo stack
  const patchFacilityDraft = useCallback((facId: number, patch: Partial<HealthFacility>) => {
    setSaveNotice(null);
    setSaveError(null);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        facDrafts: { ...cur.facDrafts, [facId]: { ...(cur.facDrafts[facId] ?? {}), ...patch } },
      })),
    );
  }, []);

  const patchSubRateDraft = useCallback((rateId: number, patch: Partial<SubcontractorRate>) => {
    setSaveNotice(null);
    setSaveError(null);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        subRateDrafts: { ...cur.subRateDrafts, [rateId]: { ...(cur.subRateDrafts[rateId] ?? {}), ...patch } },
      })),
    );
  }, []);

  const patchCellDraft = useCallback((facId: number, isoDate: string, qty: number) => {
    setSaveNotice(null);
    setSaveError(null);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        cellDrafts: { ...cur.cellDrafts, [`${facId}|${isoDate}`]: Math.max(0, Math.round(qty)) },
      })),
    );
  }, []);

  // Stage Soft-Delete into dirty state so Save (Ctrl+S) persists atomically to PostgreSQL!
  const stageSoftDeleteIds = useCallback((ids: number[]) => {
    if (!canEditVendorCells || ids.length === 0) return;
    setSaveNotice(null);
    setSaveError(null);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        pendingSoftDeletes: [...new Set([...cur.pendingSoftDeletes, ...ids])],
        pendingRestores: cur.pendingRestores.filter((id) => !ids.includes(id)),
      })),
    );
    setSelectedRowIds([]);
  }, [canEditVendorCells]);

  // Stage Restore into dirty state so Save (Ctrl+S) persists atomically to PostgreSQL!
  const stageRestoreId = useCallback((id: number) => {
    if (!canEditVendorCells) return;
    setSaveNotice(null);
    setSaveError(null);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        pendingSoftDeletes: cur.pendingSoftDeletes.filter((x) => x !== id),
        pendingRestores: [...new Set([...cur.pendingRestores, id])],
      })),
    );
  }, [canEditVendorCells]);

  // Atomic Save (Ctrl+S): persists edits, deletes & restores via POST /api/workbook/batch-save + broadcasts workspaceSync
  const handleSaveAll = useCallback(async () => {
    if (dirtyCount === 0 || isWriteBlocked || isSaving) return;
    setIsSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      const budgetUpdates = Object.entries(draft.facDrafts).map(([idStr, patch]) => {
        const orig = workspace.facilities.find((f) => f.id === Number(idStr));
        const merged = { ...(orig ?? {}), ...patch } as HealthFacility;
        return {
          facility_id: Number(idStr),
          facility_name: merged.name,
          hub_destination: `${merged.hubFo} | ${merged.destination}`,
          monthly_liters: merged.monthlyLiters,
          duration_months: merged.durationMonths,
          ...(canEditVendorCells
            ? {
                km_asphalt: merged.kmAsphalt,
                km_non_asphalt: merged.kmNonAsphalt,
                km_pumpy: merged.kmPumpy,
              }
            : {}),
        };
      });

      const rateUpdates = Object.entries(draft.subRateDrafts).map(([idStr, patch]) => ({
        id: Number(idStr),
        water_rate_usd_m3: patch.waterCostM3,
        asphalt_rate_usd_km: patch.asphaltKmRate,
        non_asphalt_rate_usd_km: patch.nonAsphaltKmRate,
        pumpy_rate_usd_km: patch.pumpyKmRate,
      }));

      const deliveryUpdates = Object.entries(draft.cellDrafts).map(([key, qty]) => {
        const [fidStr, isoDate] = key.split('|');
        return {
          facility_id: Number(fidStr),
          delivery_date: isoDate,
          qty_liters: qty,
          subcontractor_id: selectedSubcontractorId !== 'all' ? selectedSubcontractorId : undefined,
        };
      });

      const softDeletes = draft.pendingSoftDeletes.map((id) => ({
        entity_type: 'facility',
        entity_id: id,
        reason: 'Soft-deleted from Workbook Control Panel',
      }));

      const restores = draft.pendingRestores.map((id) => ({
        entity_type: 'facility',
        entity_id: id,
      }));

      // Persist atomically to backend PostgreSQL when online
      try {
        const res = await fetch('/api/workbook/batch-save', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'Idempotency-Key': createIdempotencyKey('/api/workbook/batch-save'),
          },
          body: JSON.stringify({
            budget_updates: budgetUpdates,
            rate_updates: rateUpdates,
            delivery_updates: deliveryUpdates,
            soft_deletes: softDeletes,
            restores,
          }),
        });
        if (!res.ok && res.status !== 401 && res.status !== 404) {
          const errJson = await res.json().catch(() => ({}));
          throw new Error(String((errJson as { detail?: string }).detail || `HTTP ${res.status}`));
        }
      } catch (apiErr) {
        if (apiErr instanceof Error && !apiErr.message.includes('fetch')) {
          throw apiErr;
        }
      }

      // Apply immediately to local state slices
      for (const [idStr, patch] of Object.entries(draft.facDrafts)) {
        onUpdateFacility(Number(idStr), patch);
      }
      for (const id of draft.pendingSoftDeletes) {
        onUpdateFacility(id, { isActive: false });
      }
      for (const id of draft.pendingRestores) {
        onUpdateFacility(id, { isActive: true });
      }
      for (const [key, qty] of Object.entries(draft.cellDrafts)) {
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
        for (const [idStr, patch] of Object.entries(draft.subRateDrafts)) {
          onUpdateSubRate(Number(idStr), patch);
        }
      }

      setHistory(resetSpreadsheetHistory());
      setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      setSaveNotice(t('wb.savedOk'));
      notifyWorkspaceMutated(['facilities', 'budget_lines', 'rate_lines', 'deliveries', 'beneficiaries'], 'WorkbookWorkspace');
      onRefreshWorkspace?.();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('feedback.error'));
    } finally {
      setIsSaving(false);
    }
  }, [
    dirtyCount,
    isWriteBlocked,
    isSaving,
    draft,
    workspace.facilities,
    workspace.clients,
    workspace.subcontractors,
    canEditVendorCells,
    selectedSubcontractorId,
    onUpdateFacility,
    onUpsertDelivery,
    onUpdateSubRate,
    onRefreshWorkspace,
    t,
  ]);

  // Auto-Save debounce when enabled
  useEffect(() => {
    if (!autoSave || dirtyCount === 0 || isSaving || isWriteBlocked) return;
    const timer = window.setTimeout(() => {
      void handleSaveAll();
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [autoSave, dirtyCount, isSaving, isWriteBlocked, handleSaveAll]);

  function handleQuickAddRow(labelSuffix?: string) {
    if (!canEditClientCells || !onAddFacility) return;
    const defaultLta = LTA_RATES_28[0];
    const nextIdx = workspace.facilities.length + 1;
    onAddFacility({
      clientId: selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId,
      facilityCode: `HF-${String(nextIdx).padStart(3, '0')}`,
      name: labelSuffix ? `${t('wb.newFacilityPrefix')} ${nextIdx} (${labelSuffix})` : `${t('wb.newFacilityPrefix')} ${nextIdx}`,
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
    notifyWorkspaceMutated(['facilities', 'budget_lines', 'beneficiaries'], 'WorkbookWorkspace');
  }

  const handleDuplicateRows = useCallback((ids: number[]) => {
    if (!canEditClientCells || !onAddFacility || ids.length === 0) return;
    const targets = scopedFacilities.filter((f) => ids.includes(f.id));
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
    notifyWorkspaceMutated(['facilities', 'budget_lines', 'beneficiaries'], 'WorkbookWorkspace');
  }, [canEditClientCells, onAddFacility, scopedFacilities, t]);

  function handleFillDownSelected() {
    if (selectedRowIds.length < 2) return;
    const orderedFacs = budgetRows.map((r) => r.fac);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) =>
        applyFillDownToDraft(cur, orderedFacs, selectedRowIds, canEditVendorCells),
      ),
    );
    setSaveNotice(t('wb.fillDownOk', { count: String(selectedRowIds.length - 1) }));
  }

  function handleCopyActive() {
    const val = activeCell.displayValue || '';
    setInternalClipboard(val);
    navigator.clipboard?.writeText(val).catch(() => {});
  }

  function handleCutActive() {
    handleCopyActive();
    handleClearActive();
  }

  function handleClearActive() {
    if (!activeCell.rowId || !activeCell.field) return;
    if (activeCell.field === 'name' && canEditClientCells) {
      patchFacilityDraft(activeCell.rowId, { name: '' });
    } else if ((activeCell.field === 'monthlyLiters' || activeCell.field === 'durationMonths') && canEditClientCells) {
      patchFacilityDraft(activeCell.rowId, { [activeCell.field]: activeCell.field === 'durationMonths' ? 1 : 0 });
    } else if ((activeCell.field === 'kmAsphalt' || activeCell.field === 'kmNonAsphalt' || activeCell.field === 'kmPumpy') && canEditVendorCells) {
      patchFacilityDraft(activeCell.rowId, { [activeCell.field]: 0 });
    }
  }

  async function handlePasteButton() {
    let txt = internalClipboard;
    try {
      const clip = await navigator.clipboard?.readText();
      if (clip) txt = clip;
    } catch { /* fallback to internalClipboard */ }
    if (!txt || !activeCell.rowId || !activeCell.field) return;
    const rIdx = budgetRows.findIndex((r) => r.fac.id === activeCell.rowId);
    if (rIdx < 0) return;
    const orderedFacs = budgetRows.map((r) => r.fac);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) =>
        applyTsvPasteToDraft(cur, orderedFacs, rIdx, activeCell.field!, txt, {
          canEditClient: canEditClientCells,
          canEditVendor: canEditVendorCells,
        }),
      ),
    );
  }

  function handleMultiCellPaste(
    e: ClipboardEvent<HTMLInputElement>,
    startRowIdx: number,
    startField: EditableBudgetField,
  ) {
    const raw = e.clipboardData.getData('text/plain');
    if (!raw || (!raw.includes('\t') && !raw.includes('\n'))) return;
    e.preventDefault();
    const orderedFacs = budgetRows.map((r) => r.fac);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) =>
        applyTsvPasteToDraft(cur, orderedFacs, startRowIdx, startField, raw, {
          canEditClient: canEditClientCells,
          canEditVendor: canEditVendorCells,
        }),
      ),
    );
  }

  function handleReplaceAll() {
    if (!findText.trim() || !canEditClientCells) return;
    let countReplaced = 0;
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => {
        const res = applyFindAndReplaceToDraft(cur, scopedFacilities, findText, replaceText);
        countReplaced = res.replacements;
        return res.draft;
      }),
    );
    setSaveNotice(t('wb.ribbon.replacedOk', { count: String(countReplaced) }));
  }

  // Global spreadsheet keyboard shortcuts: Ctrl+S, Ctrl+Z, Ctrl+Y, Ctrl+D, Ctrl+H, Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSaveAll();
      } else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if ((e.target as HTMLElement)?.tagName !== 'INPUT') {
          e.preventDefault();
          setHistory((prev) => undoSpreadsheetHistory(prev));
        }
      } else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        if ((e.target as HTMLElement)?.tagName !== 'INPUT') {
          e.preventDefault();
          setHistory((prev) => redoSpreadsheetHistory(prev));
        }
      } else if (mod && e.key.toLowerCase() === 'd' && selectedRowIds.length > 0) {
        e.preventDefault();
        handleDuplicateRows(selectedRowIds);
      } else if (mod && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        setShowFindReplace((v) => !v);
      } else if (e.key === 'Escape') {
        setContextMenu(null);
        setShowFindReplace(false);
        if (isFullscreen) setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSaveAll, handleDuplicateRows, selectedRowIds, isFullscreen]);

  // Column drag-to-resize handler
  function startResizeColumn(col: 'facility' | 'hub', e: ReactMouseEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = colWidths[col];
    const sign = dir === 'rtl' ? -1 : 1;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(160, Math.min(520, startW + (ev.clientX - startX) * sign));
      setColWidths((prev) => ({ ...prev, [col]: next }));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function scrollTabsBy(delta: number) {
    tabScrollRef.current?.scrollBy({ left: dir === 'rtl' ? -delta : delta, behavior: 'smooth' });
  }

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
    } catch { /* fallback below */ }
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
    } catch { /* fallback */ }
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

  function handleGridKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      const cell = e.currentTarget.closest('td');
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

  // Row density padding classes
  const cellPadY = density === 'compact' ? 'py-0.5' : density === 'comfortable' ? 'py-2.5' : 'py-1.5';

  // Theme tokens
  const shellBg = crispLight ? 'bg-white text-slate-900 border-slate-300' : 'bg-[#0F172A] text-slate-100 border-slate-800';
  const gridBorder = crispLight ? 'border-slate-300' : 'border-slate-700';
  const cellBase = crispLight ? 'bg-white text-slate-900' : 'bg-[#0F172A] text-slate-100';
  const clientCell = crispLight ? 'bg-sky-50 text-sky-950 border-sky-300' : 'bg-sky-950/40 text-sky-100 border-sky-800';
  const vendorCell = crispLight ? 'bg-amber-50 text-amber-950 border-amber-300' : 'bg-amber-950/35 text-amber-100 border-amber-800';
  const autoCell = crispLight ? 'bg-emerald-50/60 text-slate-900' : 'bg-emerald-950/25 text-emerald-100';
  const weekendCell = crispLight ? 'bg-amber-100/75 text-amber-950' : 'bg-amber-950/45 text-amber-200';
  const stickyBg = crispLight ? 'bg-slate-50' : 'bg-slate-900';
  const ribbonBg = crispLight ? 'bg-slate-50 border-slate-300' : 'bg-slate-900/90 border-slate-800';
  const ribbonBtn = crispLight
    ? 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40'
    : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 disabled:opacity-40';

  const ownerBadgeLabel =
    activeCell.owner === 'client'
      ? t('wb.legendWho')
      : activeCell.owner === 'vendor'
        ? t('wb.legendWac')
        : activeCell.owner === 'locked'
          ? t('wb.legendLocked')
          : t('wb.legendAuto');

  return (
    <div
      dir={dir}
      className={`${
        isFullscreen ? 'fixed inset-0 z-50 rounded-none overflow-y-auto' : 'rounded-xl overflow-hidden'
      } border shadow-sm flex flex-col ${shellBg}`}
    >
      {/* Branded Navy Header Banner */}
      <div
        className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-white"
        style={{ background: 'linear-gradient(90deg, #1B54B2 0%, #1E6C9E 60%, #1E8FBC 100%)' }}
      >
        <div className="flex items-center gap-3 text-start">
          {workspace.branding.logoUrl && (
            <img
              src={workspace.branding.logoUrl}
              alt={workspace.branding.displayName}
              className="h-8 w-8 rounded bg-white p-1 object-contain shrink-0"
            />
          )}
          <div>
            <h2 className="text-sm sm:text-base font-bold tracking-tight leading-tight">
              {workspace.branding.displayName} — {t('wb.title')}
            </h2>
            <p className="text-[11px] text-sky-100/90">{t('wb.subtitle')}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && onOpenControlPanel && (
            <button
              type="button"
              onClick={onOpenControlPanel}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-white/15 hover:bg-white/25 text-white text-xs font-medium border border-white/25 whitespace-nowrap"
            >
              <Settings2 className="w-3.5 h-3.5" aria-hidden="true" />
              {t('wb.openControlPanel')}
            </button>
          )}
          <select
            aria-label={t('hub.exportYear')}
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="px-2 py-1.5 rounded-md bg-white/15 text-white border border-white/30 text-xs font-mono"
          >
            <option value={2025} className="text-slate-900">2025</option>
            <option value={2026} className="text-slate-900">2026</option>
            <option value={2027} className="text-slate-900">2027</option>
          </select>
          <button
            type="button"
            onClick={() => setCrispLight((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white/15 hover:bg-white/25 text-white text-xs border border-white/25 whitespace-nowrap"
          >
            {crispLight ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
            {crispLight ? t('wb.themeDark') : t('wb.themeLight')}
          </button>
          <button
            type="button"
            onClick={() => setIsFullscreen((v) => !v)}
            title={isFullscreen ? t('wb.ribbon.exitFullscreen') : t('wb.ribbon.fullscreen')}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white/15 hover:bg-white/25 text-white text-xs border border-white/25 whitespace-nowrap"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">
              {isFullscreen ? t('wb.ribbon.exitFullscreen') : t('wb.ribbon.fullscreen')}
            </span>
          </button>
        </div>
      </div>

      {/* EXCEL-GRADE 5-GROUP CONTROL RIBBON (Always-Visible Save + Live Persistence Badge) */}
      <div className={`px-3 py-2 border-b flex flex-wrap items-center gap-2 text-xs ${ribbonBg}`}>
        {/* Group 1: Save & Sync (ALWAYS VISIBLE!) */}
        <div className={`flex flex-wrap items-center gap-1.5 pe-2 border-e ${gridBorder}`}>
          <button
            type="button"
            disabled={isWriteBlocked || isSaving || dirtyCount === 0}
            onClick={() => void handleSaveAll()}
            title="Ctrl+S"
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded font-semibold text-xs transition-colors ${
              dirtyCount > 0
                ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm'
                : crispLight
                  ? 'bg-slate-200 text-slate-500 cursor-default'
                  : 'bg-slate-800 text-slate-400 cursor-default'
            }`}
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSaving ? t('wb.ribbon.saving') : t('wb.saveAll')}</span>
          </button>

          {/* Live Persistence Status Badge */}
          <span
            className={`px-2 py-1 rounded text-[11px] font-semibold whitespace-nowrap ${
              isSaving
                ? 'bg-sky-100 text-sky-800'
                : dirtyCount > 0
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-emerald-100 text-emerald-800'
            }`}
          >
            {isSaving
              ? t('wb.ribbon.saving')
              : dirtyCount > 0
                ? t('wb.unsavedChanges', { count: String(dirtyCount) })
                : t('wb.ribbon.savedSynced')}
          </span>

          {dirtyCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setHistory(resetSpreadsheetHistory());
                setSaveError(null);
              }}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border text-xs ${ribbonBtn}`}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {t('wb.discard')}
            </button>
          )}

          <label className="inline-flex items-center gap-1 px-2 py-1 rounded cursor-pointer select-none text-[11px]">
            <input
              type="checkbox"
              checked={autoSave}
              onChange={(e) => setAutoSave(e.target.checked)}
              className="rounded border-slate-400"
            />
            <span>{t('wb.ribbon.autoSave')}</span>
          </label>

          <button
            type="button"
            onClick={() => {
              onRefreshWorkspace?.();
              setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
            }}
            title={t('wb.ribbon.refresh')}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>

          {onOpenSyncHub && (
            <button
              type="button"
              onClick={onOpenSyncHub}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">{t('wb.ribbon.export')}</span>
            </button>
          )}
        </div>

        {/* Group 2: Multi-Step History (Undo / Redo) */}
        <div className={`flex items-center gap-1 pe-2 border-e ${gridBorder}`}>
          <button
            type="button"
            disabled={history.past.length === 0}
            onClick={() => setHistory((prev) => undoSpreadsheetHistory(prev))}
            title={`${t('wb.ribbon.undo')} (Ctrl+Z)`}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={history.future.length === 0}
            onClick={() => setHistory((prev) => redoSpreadsheetHistory(prev))}
            title={`${t('wb.ribbon.redo')} (Ctrl+Y)`}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Group 3: Clipboard (Cut, Copy, Paste, Duplicate, Clear) */}
        <div className={`flex items-center gap-1 pe-2 border-e ${gridBorder}`}>
          <button type="button" onClick={handleCutActive} title={`${t('wb.ribbon.cut')} (Ctrl+X)`} className={`p-1.5 rounded border ${ribbonBtn}`}>
            <Scissors className="w-3.5 h-3.5" />
          </button>
          <button type="button" onClick={handleCopyActive} title={`${t('wb.ribbon.copy')} (Ctrl+C)`} className={`p-1.5 rounded border ${ribbonBtn}`}>
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button type="button" onClick={() => void handlePasteButton()} title={`${t('wb.ribbon.paste')} (Ctrl+V)`} className={`p-1.5 rounded border ${ribbonBtn}`}>
            <ClipboardPaste className="w-3.5 h-3.5" />
          </button>
          <button type="button" onClick={handleClearActive} title={t('wb.ribbon.clear')} className={`p-1.5 rounded border ${ribbonBtn}`}>
            <Eraser className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Group 4: Rows & Columns */}
        <div className={`flex flex-wrap items-center gap-1 pe-2 border-e ${gridBorder}`}>
          {canEditClientCells && onAddFacility && (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') && (
            <button
              type="button"
              onClick={() => handleQuickAddRow()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-[#1B54B2] hover:bg-[#174899] text-white font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              {t('wb.tool.addRow')}
            </button>
          )}
          {selectedRowIds.length > 0 && canEditClientCells && onAddFacility && (
            <button
              type="button"
              onClick={() => handleDuplicateRows(selectedRowIds)}
              title="Ctrl+D"
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
            >
              <Copy className="w-3.5 h-3.5" />
              {t('wb.tool.duplicate')} ({selectedRowIds.length})
            </button>
          )}
          {selectedRowIds.length >= 2 && canEditClientCells && (
            <button
              type="button"
              onClick={handleFillDownSelected}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
              {t('wb.tool.fillDown')}
            </button>
          )}
          {selectedRowIds.length > 0 && canEditVendorCells && (
            <button
              type="button"
              onClick={() => stageSoftDeleteIds(selectedRowIds)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-red-400 bg-red-50 text-red-700 hover:bg-red-100 font-medium"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {t('wb.tool.deleteRows')} ({selectedRowIds.length})
            </button>
          )}
          {(effectiveSheet === 'budget' || effectiveSheet === 'rate_card' || effectiveSheet === 'beneficiaries' || effectiveSheet === 'sources') && (
            <button
              type="button"
              onClick={() => setShowColManager((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
            >
              <Columns3 className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">{t('wb.tool.customColumns')}</span> ({allActiveSheetCustomCols.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowDeleted((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${
              showDeleted ? 'border-amber-500 bg-amber-100 text-amber-900 font-semibold' : ribbonBtn
            }`}
          >
            {showDeleted ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            <span>{t('wb.ribbon.showDeleted')}</span>
          </button>
          <select
            aria-label="Row density"
            value={density}
            onChange={(e) => setDensity(e.target.value as RowDensity)}
            className={`px-2 py-1.5 rounded border text-xs ${ribbonBtn}`}
          >
            <option value="compact">{t('wb.ribbon.densityCompact')}</option>
            <option value="normal">{t('wb.ribbon.densityNormal')}</option>
            <option value="comfortable">{t('wb.ribbon.densityComfortable')}</option>
          </select>
        </div>

        {/* Group 5: Data Tools (Find & Replace, Search, Sort, Show Formulas, Anomalies) */}
        <div className="flex flex-wrap items-center gap-1.5 ms-auto">
          <button
            type="button"
            onClick={() => setShowFindReplace((v) => !v)}
            title="Ctrl+H"
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${
              showFindReplace ? 'border-sky-500 bg-sky-100 text-sky-900 font-semibold' : ribbonBtn
            }`}
          >
            <Replace className="w-3.5 h-3.5" />
            <span className="hidden 2xl:inline">{t('wb.ribbon.findReplace')}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowFormulas((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${
              showFormulas ? 'border-emerald-500 bg-emerald-100 text-emerald-900 font-semibold' : ribbonBtn
            }`}
          >
            <Sigma className="w-3.5 h-3.5" />
            <span className="hidden xl:inline">{t('wb.ribbon.showFormulas')}</span>
          </button>
          <button
            type="button"
            onClick={() => setHighlightAnomalies((v) => !v)}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${
              highlightAnomalies ? 'border-amber-500 bg-amber-100 text-amber-900 font-semibold' : ribbonBtn
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
          </button>
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute top-2 start-2 text-slate-400" aria-hidden="true" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('wb.tool.searchPlaceholder')}
              className={`ps-7 pe-2.5 py-1 rounded border text-xs w-36 ${gridBorder} ${cellBase}`}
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

      {/* Save Error / Confirmation Banner */}
      {saveError && (
        <div className="px-4 py-2 bg-red-50 border-b border-red-300 text-red-800 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{saveError}</span>
        </div>
      )}

      {/* Find & Replace Strip (Ctrl+H) */}
      {showFindReplace && (
        <div className={`px-4 py-2 border-b flex flex-wrap items-center gap-2 text-xs ${ribbonBg}`}>
          <input
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            placeholder={t('wb.ribbon.findPlaceholder')}
            className={`px-2.5 py-1 rounded border w-44 ${gridBorder} ${cellBase}`}
          />
          <input
            value={replaceText}
            onChange={(e) => setReplaceText(e.target.value)}
            placeholder={t('wb.ribbon.replacePlaceholder')}
            className={`px-2.5 py-1 rounded border w-44 ${gridBorder} ${cellBase}`}
          />
          <button
            type="button"
            disabled={!canEditClientCells || !findText.trim()}
            onClick={handleReplaceAll}
            className="px-3 py-1 rounded bg-[#1B54B2] text-white font-medium disabled:opacity-40"
          >
            {t('wb.ribbon.replaceAll')}
          </button>
          <button type="button" onClick={() => setShowFindReplace(false)} className="ms-auto text-slate-400 hover:text-slate-700">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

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
              className={`px-2.5 py-1.5 rounded border text-xs ${gridBorder} ${cellBase}`}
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
        {saveNotice && (
          <span className="inline-flex items-center gap-1 text-emerald-600 font-medium text-[11px]">
            <CheckCircle2 className="w-3.5 h-3.5" />
            {saveNotice}
          </span>
        )}
      </div>

      {/* Sleek Excel Sheet Tab Bar with Scroll Arrows (Zero Ugly Native Scrollbar!) */}
      <div
        className={`flex items-center border-b ${
          crispLight ? 'bg-slate-200/80 border-slate-300' : 'bg-[#0B1120] border-slate-800'
        }`}
      >
        <button
          type="button"
          onClick={() => scrollTabsBy(-180)}
          aria-label="Scroll tabs left"
          className="px-2 py-2 text-slate-500 hover:text-slate-900 shrink-0"
        >
          <ChevronLeft className="w-4 h-4 rtl:rotate-180" />
        </button>
        <div
          ref={tabScrollRef}
          role="tablist"
          aria-label="Workbook sheets"
          className="flex items-center gap-1 pt-2 overflow-x-auto flex-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-t-md border-t border-x whitespace-nowrap shrink-0 transition-colors ${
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
        <button
          type="button"
          onClick={() => scrollTabsBy(180)}
          aria-label="Scroll tabs right"
          className="px-2 py-2 text-slate-500 hover:text-slate-900 shrink-0"
        >
          <ChevronRight className="w-4 h-4 rtl:rotate-180" />
        </button>
      </div>

      {/* SHEET CANVAS */}
      <div className="p-4 sm:p-5 space-y-5 flex-1">
        {/* SHEET 1: Executive Dashboard */}
        {effectiveSheet === 'exec' && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[
                { addr: 'A5', label: t('wb.kpi.contractedBudget'), val: `$${execKpis.contractedUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1B54B2', formula: isSub ? "=SUM('Subcontractor Rate Card'!Q7:Q25)" : "=SUM('Budget Breakdown'!V7:V25)" },
                { addr: 'D5', label: t('wb.kpi.deliveredUsd'), val: `$${execKpis.deliveredUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!G8:G26)" },
                { addr: 'G5', label: t('wb.kpi.remainingUsd'), val: `$${execKpis.remainingUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#B88B00', formula: '=A5-D5' },
                { addr: 'J5', label: t('wb.kpi.utilization'), val: `${execKpis.utilPct.toFixed(1)}%`, hdr: highlightAnomalies && execKpis.utilPct >= 90 ? '#B91C1C' : '#17698F', formula: '=IF(A5=0,0,D5/A5)' },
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
                    {showFormulas ? <span className="text-xs font-mono text-sky-600">{kpi.formula}</span> : kpi.val}
                  </div>
                </button>
              ))}
            </div>

            <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
              <table className="w-full text-xs border-collapse text-start">
                <thead>
                  <tr className="bg-[#1E6C9E] text-white">
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.index')}</th>
                    <th className="py-2 px-3 border border-white/20 text-start min-w-[260px]">{t('wb.col.facility')}</th>
                    {!isSub && <th className="py-2 px-3 border border-white/20 text-start min-w-[160px]">{t('wb.col.client')}</th>}
                    <th className="py-2 px-3 border border-white/20 text-start min-w-[190px]">{t('wb.col.hubDest')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalLiters')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.deliveredL')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.remainingL')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.pct')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.totalUsd')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.kpi.deliveredUsd')}</th>
                  </tr>
                </thead>
                <tbody>
                  {activeBudgetRows.length === 0 ? (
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
                    activeBudgetRows.map((r) => (
                      <tr key={r.fac.id} className={`border-b ${gridBorder}`}>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono`}>{r.rowNum}</td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`} title={r.fac.name}>{r.fac.name}</td>
                        {!isSub && <td className={`${cellPadY} px-3 border-e ${gridBorder} text-sky-700 font-medium`}>{r.clientLabel}</td>}
                        <td className={`${cellPadY} px-3 border-e ${gridBorder}`} title={`${r.lta.hubFo} | ${r.lta.destination}`}>{r.lta.hubFo} | {r.lta.destination}</td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.calc.totalLiters.toLocaleString()}</td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{r.deliveredLiters.toLocaleString()}</td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.remainingLiters.toLocaleString()}</td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold ${highlightAnomalies && r.highUtilization ? 'bg-red-100 text-red-800' : autoCell}`}>
                          {highlightAnomalies && r.highUtilization && <AlertTriangle className="w-3 h-3 inline me-1" />}
                          {r.pct.toFixed(1)}%
                        </td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.calc.totalPeriodCostUsd.toFixed(2)}</td>
                        <td className={`${cellPadY} px-3 text-end tabular-nums dir-ltr font-semibold ${autoCell}`}>${r.deliveredUsd.toFixed(2)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SHEET 2: Budget Breakdown (Resizable Columns + Right-Click Menu + Show Deleted/Restore) */}
        {effectiveSheet === 'budget' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1440px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20 sticky start-0 bg-[#1B54B2] z-10 w-8 text-center">✓</th>
                  <th
                    style={{ minWidth: `${colWidths.facility}px`, width: `${colWidths.facility}px` }}
                    className="py-2 px-3 border border-white/20 sticky start-8 bg-[#1B54B2] z-10 text-start relative select-none"
                  >
                    <span>{t('wb.col.facility')}</span>
                    <span
                      onMouseDown={(e) => startResizeColumn('facility', e)}
                      title="Drag to resize"
                      className="absolute top-0 end-0 w-1.5 h-full cursor-col-resize hover:bg-sky-300/60"
                    />
                  </th>
                  <th className="py-2 px-2.5 border border-white/20 text-start min-w-[150px]">{t('wb.col.client')}</th>
                  <th
                    style={{ minWidth: `${colWidths.hub}px`, width: `${colWidths.hub}px` }}
                    className="py-2 px-2.5 border border-white/20 bg-[#1E6C9E] text-start relative select-none"
                  >
                    <span>{t('wb.col.hubDest')}</span>
                    <span
                      onMouseDown={(e) => startResizeColumn('hub', e)}
                      title="Drag to resize"
                      className="absolute top-0 end-0 w-1.5 h-full cursor-col-resize hover:bg-sky-300/60"
                    />
                  </th>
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
                  <th className="py-2 px-2 border border-white/20 text-center w-24">{t('wb.tool.history')}</th>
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
                    const rowDeletedCls = r.isDeleted ? 'opacity-60 line-through bg-red-50/40' : '';
                    return (
                      <tr
                        key={r.fac.id}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            rowId: r.fac.id,
                            rowIndex: rIdx,
                            rowName: r.fac.name,
                            field: activeCell.field ?? 'monthlyLiters',
                            isDeleted: r.isDeleted,
                          });
                        }}
                        className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''} ${rowDeletedCls}`}
                      >
                        <td className={`${cellPadY} px-2 border-e ${gridBorder} sticky start-0 ${stickyBg} text-center`}>
                          <input type="checkbox" checked={isSel} onChange={() => toggleSelectRow(r.fac.id)} />
                        </td>
                        <td
                          style={{ minWidth: `${colWidths.facility}px`, width: `${colWidths.facility}px` }}
                          className={`py-0.5 px-2.5 border-e ${gridBorder} sticky start-8 ${clientCell}`}
                          title={r.fac.name}
                        >
                          <div className="flex items-center gap-1.5">
                            <input
                              disabled={!canEditClientCells || r.isDeleted}
                              value={r.fac.name}
                              title={r.fac.name}
                              onFocus={() => setActiveCell({ address: `B${r.excelRow}`, owner: 'client', formula: r.fac.name, displayValue: r.fac.name, rowId: r.fac.id, field: 'name' })}
                              onKeyDown={handleGridKeyDown}
                              onChange={(e) => patchFacilityDraft(r.fac.id, { name: e.target.value })}
                              className="w-full bg-transparent outline-none font-medium"
                            />
                            {r.isDeleted && (
                              <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[9px] font-bold no-underline shrink-0">
                                {t('wb.ribbon.deletedBadge')}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className={`${cellPadY} px-2.5 border-e ${gridBorder} whitespace-nowrap text-[11px]`} title={r.clientLabel}>
                          {r.clientLabel}
                        </td>
                        <td
                          style={{ minWidth: `${colWidths.hub}px`, width: `${colWidths.hub}px` }}
                          className={`py-0.5 px-2 border-e ${gridBorder} ${clientCell}`}
                          title={`${r.lta.hubFo} | ${r.lta.destination}`}
                        >
                          <select
                            disabled={!canEditClientCells || r.isDeleted}
                            value={r.lta.id}
                            title={`${r.lta.hubFo} | ${r.lta.destination}`}
                            onFocus={() => setActiveCell({ address: `C${r.excelRow}`, owner: 'client', formula: `${r.lta.hubFo} | ${r.lta.destination}`, displayValue: `${r.lta.hubFo} | ${r.lta.destination}`, rowId: r.fac.id })}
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
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${clientCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            disabled={!canEditClientCells || r.isDeleted}
                            value={r.fac.monthlyLiters}
                            onFocus={() => setActiveCell({ address: `D${r.excelRow}`, owner: 'client', formula: String(r.fac.monthlyLiters), displayValue: String(r.fac.monthlyLiters), rowId: r.fac.id, field: 'monthlyLiters' })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'monthlyLiters')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { monthlyLiters: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-24 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `E${r.excelRow}`, owner: 'auto', formula: `=D${r.excelRow}/1000`, displayValue: r.calc.monthlyM3.toFixed(1), rowId: r.fac.id })}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=D${r.excelRow}/1000` : r.calc.monthlyM3.toFixed(1)}
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${clientCell}`}>
                          <input
                            type="number"
                            min="1"
                            max="36"
                            disabled={!canEditClientCells || r.isDeleted}
                            value={r.fac.durationMonths}
                            onFocus={() => setActiveCell({ address: `F${r.excelRow}`, owner: 'client', formula: String(r.fac.durationMonths), displayValue: String(r.fac.durationMonths), rowId: r.fac.id, field: 'durationMonths' })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'durationMonths')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { durationMonths: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-14 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `G${r.excelRow}`, owner: 'auto', formula: `=D${r.excelRow}*F${r.excelRow}`, displayValue: r.calc.totalLiters.toLocaleString(), rowId: r.fac.id })}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=D${r.excelRow}*F${r.excelRow}` : r.calc.totalLiters.toLocaleString()}
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!canEditVendorCells || r.isDeleted}
                            value={r.fac.kmAsphalt}
                            onFocus={() => setActiveCell({ address: `I${r.excelRow}`, owner: 'vendor', formula: String(r.fac.kmAsphalt), displayValue: String(r.fac.kmAsphalt), rowId: r.fac.id, field: 'kmAsphalt' })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'kmAsphalt')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { kmAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-16 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!canEditVendorCells || r.isDeleted}
                            value={r.fac.kmNonAsphalt}
                            onFocus={() => setActiveCell({ address: `L${r.excelRow}`, owner: 'vendor', formula: String(r.fac.kmNonAsphalt), displayValue: String(r.fac.kmNonAsphalt), rowId: r.fac.id, field: 'kmNonAsphalt' })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'kmNonAsphalt')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { kmNonAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-16 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            disabled={!canEditVendorCells || r.isDeleted}
                            value={r.fac.kmPumpy}
                            onFocus={() => setActiveCell({ address: `O${r.excelRow}`, owner: 'vendor', formula: String(r.fac.kmPumpy), displayValue: String(r.fac.kmPumpy), rowId: r.fac.id, field: 'kmPumpy' })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'kmPumpy')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => patchFacilityDraft(r.fac.id, { kmPumpy: Math.max(0, Number(e.target.value) || 0) })}
                            className="w-16 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `S${r.excelRow}`, owner: 'auto', formula: `=R${r.excelRow}+K${r.excelRow}+N${r.excelRow}+Q${r.excelRow}`, displayValue: `$${r.calc.totalUnitRateUsdM3.toFixed(2)}`, rowId: r.fac.id })}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=R${r.excelRow}+K${r.excelRow}` : `$${r.calc.totalUnitRateUsdM3.toFixed(2)}`}
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `U${r.excelRow}`, owner: 'auto', formula: `=E${r.excelRow}*S${r.excelRow}`, displayValue: `$${r.calc.monthlyCostUsd.toFixed(2)}`, rowId: r.fac.id })}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=E${r.excelRow}*S${r.excelRow}` : `$${r.calc.monthlyCostUsd.toFixed(2)}`}
                        </td>
                        <td
                          onClick={() => setActiveCell({ address: `V${r.excelRow}`, owner: 'auto', formula: `=U${r.excelRow}*F${r.excelRow}`, displayValue: `$${r.calc.totalPeriodCostUsd.toFixed(2)}`, rowId: r.fac.id })}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=U${r.excelRow}*F${r.excelRow}` : `$${r.calc.totalPeriodCostUsd.toFixed(2)}`}
                        </td>
                        {activeSheetCustomCols.map((c) => {
                          const rk = `budget_breakdown:${r.fac.id}`;
                          const val = customFieldValues[rk]?.[c.column_key] ?? '';
                          return (
                            <td key={c.id} className={`py-0.5 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!canEditClientCells || r.isDeleted}
                                value={val}
                                onChange={(e) => handleCustomFieldChange(r.fac.id, c.column_key, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                        <td className="py-1 px-2 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {r.isDeleted && canEditVendorCells && (
                              <button
                                type="button"
                                onClick={() => stageRestoreId(r.fac.id)}
                                className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline"
                              >
                                {t('wb.ribbon.restoreRow')}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void openRowHistory(r.fac.id, r.fac.name)}
                              title={t('wb.tool.history')}
                              className="p-1 rounded hover:bg-slate-200/60 text-slate-500"
                            >
                              <History className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {activeBudgetRows.length > 0 && (
                <tfoot>
                  <tr className={`font-bold border-t-2 ${crispLight ? 'bg-sky-100/80 border-[#1B54B2] text-[#1B54B2]' : 'bg-slate-900 border-sky-700 text-sky-200'}`}>
                    <td colSpan={4} className="py-2 px-3 text-start">{t('wb.totalRow')}</td>
                    <td className="py-2 px-2 text-end tabular-nums">{activeBudgetRows.reduce((s, r) => s + r.fac.monthlyLiters, 0).toLocaleString()}</td>
                    <td className="py-2 px-2 text-end tabular-nums">{activeBudgetRows.reduce((s, r) => s + r.calc.monthlyM3, 0).toFixed(1)}</td>
                    <td />
                    <td className="py-2 px-2 text-end tabular-nums">{activeBudgetRows.reduce((s, r) => s + r.calc.totalLiters, 0).toLocaleString()}</td>
                    <td colSpan={4} />
                    <td className="py-2 px-2 text-end tabular-nums dir-ltr">${activeBudgetRows.reduce((s, r) => s + r.calc.monthlyCostUsd, 0).toFixed(2)}</td>
                    <td className="py-2 px-3 text-end tabular-nums dir-ltr">${activeBudgetRows.reduce((s, r) => s + r.calc.totalPeriodCostUsd, 0).toFixed(2)}</td>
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
            <table className="w-full text-xs border-collapse text-start min-w-[1160px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20">{t('wb.col.index')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[180px]">{t('wb.col.subcontractor')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[240px]">{t('wb.col.facility')}</th>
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
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} font-mono`}>{r.rowNum}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`}>{r.subLabel}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder}`} title={r.fac?.name}>{r.fac?.name ?? `HF #${r.sr.facilityId}`}</td>
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums`}>{r.assignedMonthlyLiters.toLocaleString()}</td>
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums`}>{r.durationMonths}</td>
                      <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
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
                      <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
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
                      <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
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
                      <td className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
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
                        className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
                      >
                        ${r.calc.totalRateUsdM3.toFixed(2)}
                      </td>
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr ${autoCell}`}>
                        ${r.calc.monthlyPayableUsd.toFixed(2)}
                      </td>
                      <td className={`${cellPadY} px-3 text-end tabular-nums font-bold dir-ltr ${autoCell}`}>
                        ${r.calc.contractedPayableUsd.toFixed(2)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 4: Daily Delivery Log */}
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
                    <th className="py-2 px-3 border border-white/20 sticky start-0 bg-[#1B54B2] z-20 min-w-[250px] text-start">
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
                  {activeBudgetRows.map((r) => (
                    <tr key={r.fac.id} className={`border-b ${gridBorder}`}>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} sticky start-0 z-10 font-medium ${stickyBg}`} title={r.fac.name}>
                        {r.fac.name}
                      </td>
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums font-bold ${autoCell}`}>
                        {r.deliveredLiters.toLocaleString()}
                      </td>
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr ${autoCell}`}>
                        ${r.deliveredUsd.toFixed(2)}
                      </td>
                      <td className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums ${autoCell}`}>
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
                              onFocus={() => setActiveCell({ address: `${d.isoDate}@R${r.excelRow + 1}`, owner: 'vendor', formula: String(val), displayValue: String(val) })}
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
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[220px]">{t('wb.col.facility')}</th>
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
                        <tr key={d.id} className={`border-b ${gridBorder} ${highlightAnomalies && !frcOk ? 'bg-red-50/70' : ''}`}>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{d.deliveryDate}</td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{d.waybillNo || '—'}</td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`}>{fac?.name ?? `HF #${d.facilityId}`}</td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono`}>{d.truckPlate || '—'}</td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{d.driverName || '—'}</td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{d.qtyLiters.toLocaleString()}</td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums ${frcOk ? 'text-emerald-700 font-semibold' : highlightAnomalies ? 'bg-red-100 text-red-700 font-bold' : ''}`}>
                            {highlightAnomalies && !frcOk && <AlertTriangle className="w-3 h-3 inline me-1" />}
                            {frcVal.toFixed(2)}
                          </td>
                          <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{d.tankerClean ? '✓' : '✕'}</td>
                          <td className={`${cellPadY} px-3 font-medium ${unsignedPod && highlightAnomalies ? 'text-amber-700 bg-amber-50/70' : 'text-emerald-700'}`}>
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
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`}>{m.label}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.activeDays}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold`}>{m.liters.toLocaleString()}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.m3.toFixed(1)}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr font-semibold ${autoCell}`}>${m.usd.toFixed(2)}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.share.toFixed(1)}%</td>
                    <td className={`${cellPadY} px-3 text-end tabular-nums`}>{m.targetMonthlyL.toLocaleString()}</td>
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

        {/* SHEET 8: Reference Rates (Locked / Read-Only) */}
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
                    onClick={() => setActiveCell({ address: `REF#${r.id}`, owner: 'locked', formula: 'LRPS-9176019 (Read-Only)', displayValue: `${r.hubFo} | ${r.destination}` })}
                    className={`border-b ${gridBorder} cursor-pointer`}
                  >
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`}>{r.hubFo} | {r.destination}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.waterCostM3.toFixed(2)}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.asphaltKmRate.toFixed(2)}</td>
                    <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>${r.nonAsphaltKmRate.toFixed(2)}</td>
                    <td className={`${cellPadY} px-3 text-end tabular-nums dir-ltr`}>${r.pumpyKmRate.toFixed(2)}</td>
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
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[240px]">{t('vcp.beneficiaries.hfName')}</th>
                  {!isSub && <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.client')}</th>}
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[190px]">{t('vcp.beneficiaries.hubDest')}</th>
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
                    <tr key={r.fac.id} className={`border-b ${gridBorder} ${r.isDeleted ? 'opacity-60 line-through' : ''}`}>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{r.fac.facilityCode ?? `HF-${r.fac.id}`}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`} title={r.fac.name}>{r.fac.name}</td>
                      {!isSub && <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{r.clientLabel}</td>}
                      <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{r.fac.hubFo} | {r.fac.destination}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.fac.monthlyLiters.toLocaleString()}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{r.fac.durationMonths}</td>
                      <td className={`${cellPadY} px-3`}>
                        {r.isDeleted && canEditVendorCells ? (
                          <button
                            type="button"
                            onClick={() => stageRestoreId(r.fac.id)}
                            className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline"
                          >
                            {t('wb.ribbon.restoreRow')}
                          </button>
                        ) : (
                          r.fac.isActive ? t('vcp.common.active') : t('vcp.common.inactive')
                        )}
                      </td>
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
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[200px]">{t('vcp.sources.name')}</th>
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
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{ws.code}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium flex items-center gap-1.5`}>
                        <Droplets className="w-3.5 h-3.5 text-sky-500 shrink-0" aria-hidden="true" />
                        {ws.name}
                      </td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{ws.governorate}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono dir-ltr text-start`}>{ws.authorityApprovalNo ?? '—'}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{ws.dailyCapacityM3}</td>
                      {isAdmin && (
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>
                          ${ws.costPerM3Usd.toFixed(2)}
                        </td>
                      )}
                      <td className={`${cellPadY} px-3 font-semibold`}>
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

      {/* EXCEL-STYLE BOTTOM STATUS BAR (Selected Count, SUM, AVG, MIN, MAX, COUNT, Last Synced) */}
      <div
        className={`px-4 py-1.5 border-t flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono ${ribbonBg}`}
      >
        <div className="flex flex-wrap items-center gap-3">
          <span>{t('wb.status.rows', { count: String(activeBudgetRows.length) })}</span>
          <span>{t('wb.status.selected', { count: String(selectedRowIds.length || 1) })}</span>
          <span className="opacity-75">{t('wb.status.lastSynced', { time: lastSyncedAt })}</span>
        </div>
        {selectionStats.numericCount > 0 && (
          <div className="flex flex-wrap items-center gap-3 dir-ltr">
            <span><strong>{t('wb.status.sum')}:</strong> {selectionStats.sum.toLocaleString()}</span>
            <span><strong>{t('wb.status.avg')}:</strong> {selectionStats.avg.toLocaleString()}</span>
            <span><strong>{t('wb.status.min')}:</strong> {selectionStats.min.toLocaleString()}</span>
            <span><strong>{t('wb.status.max')}:</strong> {selectionStats.max.toLocaleString()}</span>
            <span><strong>{t('wb.status.count')}:</strong> {selectionStats.numericCount}</span>
          </div>
        )}
      </div>

      {/* RIGHT-CLICK CONTEXT MENU (RTL/LTR Aware) */}
      {contextMenu && (
        <div
          dir={dir}
          style={{ top: Math.min(contextMenu.y, window.innerHeight - 310), left: Math.min(contextMenu.x, window.innerWidth - 220) }}
          className="fixed z-50 w-52 rounded-lg border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl py-1 text-xs text-start"
        >
          <button type="button" onClick={() => { handleCutActive(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <Scissors className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.cut')}
          </button>
          <button type="button" onClick={() => { handleCopyActive(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <Copy className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.copy')}
          </button>
          <button type="button" onClick={() => { void handlePasteButton(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <ClipboardPaste className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.paste')}
          </button>
          <div className="my-1 border-t border-slate-800" />
          {canEditClientCells && onAddFacility && (
            <>
              <button type="button" onClick={() => { handleQuickAddRow(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
                <Plus className="w-3.5 h-3.5 text-sky-400" /> {t('wb.ribbon.insertAbove')}
              </button>
              <button type="button" onClick={() => { handleQuickAddRow(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
                <Plus className="w-3.5 h-3.5 text-sky-400" /> {t('wb.ribbon.insertBelow')}
              </button>
              <button type="button" onClick={() => { handleDuplicateRows([contextMenu.rowId]); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
                <Copy className="w-3.5 h-3.5 text-sky-400" /> {t('wb.tool.duplicate')}
              </button>
            </>
          )}
          <button type="button" onClick={() => { handleFillDownSelected(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <ArrowDownToLine className="w-3.5 h-3.5 text-slate-400" /> {t('wb.tool.fillDown')}
          </button>
          <button type="button" onClick={() => { handleClearActive(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <Eraser className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.clear')}
          </button>
          <button type="button" onClick={() => { void openRowHistory(contextMenu.rowId, contextMenu.rowName); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <History className="w-3.5 h-3.5 text-slate-400" /> {t('wb.historyDrawerTitle')}
          </button>
          <div className="my-1 border-t border-slate-800" />
          {canEditVendorCells && (
            contextMenu.isDeleted ? (
              <button type="button" onClick={() => { stageRestoreId(contextMenu.rowId); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-emerald-950/60 text-emerald-300 flex items-center gap-2">
                <RotateCcw className="w-3.5 h-3.5" /> {t('wb.ribbon.restoreRow')}
              </button>
            ) : (
              <button type="button" onClick={() => { stageSoftDeleteIds([contextMenu.rowId]); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-red-950/60 text-red-300 flex items-center gap-2">
                <Trash2 className="w-3.5 h-3.5" /> {t('wb.tool.deleteRows')}
              </button>
            )
          )}
        </div>
      )}

      {/* Row Audit History Slide-Over Drawer */}
      {historyRow && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/60">
          <div className="w-full max-w-md bg-[#0F172A] text-slate-100 border-s border-slate-700 h-full flex flex-col text-start">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h4 className="text-sm font-semibold">{t('wb.historyDrawerTitle')}</h4>
                <p className="text-xs text-slate-400">{historyRow.name}</p>
              </div>
              <button type="button" onClick={() => setHistoryRow(null)} aria-label={t('common.close')} className="p-1 text-slate-400 hover:text-white">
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
