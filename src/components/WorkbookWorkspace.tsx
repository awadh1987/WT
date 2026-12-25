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
  Edit3,
  Eraser,
  Eye,
  EyeOff,
  FileSpreadsheet,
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
  ShieldAlert,
  Sigma,
  Sun,
  Trash2,
  Undo2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { EntityActionBar } from './ui/EntityActionBar';
import { GuidedEmptyState } from './ui/GuidedEmptyState';
import {
  buildClientBudgetWorkbookXlsx,
  buildSubcontractorWorkbookXlsx,
} from '../utils/excelWorkbook';
import {
  DailyDelivery,
  HealthFacility,
  SubcontractorRate,
  TenantWorkspaceData,
  WaterSource,
  WtsPortalRole,
} from '../types/erp';
import { build365DayCalendar } from '../utils/erpLogic';
import { computeV1SubRateLine, computeV9BudgetLine } from '../utils/workbookFormulas';
import { createIdempotencyKey } from '../hooks/useAsyncLock';
import {
  EditableBudgetField,
  EditableRateCardField,
  EditableSheetKind,
  EditableWaterSourceField,
  EditableWaybillField,
  EntityDeleteKind,
  PendingRowAdd,
  SearchableSheetCell,
  SheetEditPermissions,
  UniversalCellTarget,
  WorkbookCellLock,
  WorkbookLockScope,
  applyClearCellsToDraft,
  applyFillDownColumnToDraft,
  applyFillDownToDraft,
  applyReplaceMatchesToDraft,
  applySetCellValueToDraft,
  applyTsvPasteToDailyLog,
  applyTsvPasteToDraft,
  applyTsvPasteToRateCard,
  applyTsvPasteToWaterSources,
  applyTsvPasteToWaybills,
  computeSelectionStats,
  countDirtyDraftOperations,
  createInitialHistory,
  executeWithAbortTimeout,
  findMatchingCells,
  findWorkbookLock,
  isTargetLocked,
  normalizeColKeyForLocks,
  parseTsvToNewRows,
  pushSpreadsheetDraft,
  redoSpreadsheetHistory,
  resetSpreadsheetHistory,
  resolveLiveCellNumericOrString,
  serializeSelectionToTsv,
  undoSpreadsheetHistory,
} from '../utils/spreadsheetEngine';
import { notifyWorkspaceMutated, subscribeWorkspaceSync } from '../utils/workspaceSync';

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

const READ_ONLY_SHEETS = new Set<WorkbookSheetId>(['exec', 'periodic', 'calendar', 'lta']);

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
  editable: boolean;
  target?: UniversalCellTarget;
  rowIdx?: number;
  dateIdx?: number;
}

interface SelectedCellEntry {
  key: string;
  address: string;
  value: string | number;
  rowIdx: number;
  colIdx: number;
  target?: UniversalCellTarget;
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
  rowId: string;
  rowIndex: number;
  rowName: string;
  entityType: EntityDeleteKind;
  isDeleted: boolean;
  target?: UniversalCellTarget;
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
  onOpenImport?: (entityHint?: string) => void;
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
  // Mirrors backend WORKBOOK_SHEET_KEY_ALIASES (single canonical normalization map)
  if (sheet === 'budget') return 'budget_breakdown';
  if (sheet === 'rate_card') return 'subcontractor_rate_card';
  if (sheet === 'beneficiaries') return 'beneficiaries_hf';
  if (sheet === 'sources') return 'water_sources';
  if (sheet === 'waybills') return 'waybill_trip_log';
  if (sheet === 'daily_log') return 'daily_delivery_log';
  if (sheet === 'lta') return 'unicef_lta_rates';
  return sheet;
}

// The grids are hydrated from legacy/mirror tables; map UI row kinds to the backend entity that owns the row id
function toBackendEntityType(kind: string): string {
  if (kind === 'subcontractor_rate_line') return 'subcontractor_rate';
  if (kind === 'waybill_trip_log') return 'daily_delivery';
  return kind;
}

function sheetToDeleteKind(sheet: WorkbookSheetId): EntityDeleteKind {
  if (sheet === 'rate_card') return 'subcontractor_rate_line';
  if (sheet === 'waybills') return 'waybill_trip_log';
  if (sheet === 'beneficiaries') return 'beneficiary_hf';
  if (sheet === 'sources') return 'water_source';
  return 'facility';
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
  onOpenImport,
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

  const handleDownloadTemplate = useCallback(async () => {
    const scope: 'client' | 'subcontractor' | 'full' =
      activeRole === 'subcontractor_portal'
        ? 'subcontractor'
        : activeRole === 'client_portal'
          ? 'client'
          : 'full';
    const triggerDownload = (filename: string, bytes: Uint8Array) => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    };
    try {
      const qs = new URLSearchParams({
        scope,
        year: '2026',
        include_extended: 'true',
      });
      if (selectedClientId && selectedClientId !== 'all') qs.set('client_id', selectedClientId);
      if (selectedSubcontractorId && selectedSubcontractorId !== 'all') {
        qs.set('subcontractor_id', selectedSubcontractorId);
      }
      const res = await fetch(`/api/workbook/export?${qs.toString()}`, {
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const m = (res.headers.get('content-disposition') ?? '').match(/filename="([^"]+)"/);
        const fn = m?.[1] ?? `WTS_${scope}_template_2026.xlsx`;
        triggerDownload(fn, bytes);
        return;
      }
    } catch {
      // Offline fallback below
    }
    const legacyRole =
      activeRole === 'vendor_admin'
        ? 'wac_admin'
        : activeRole === 'client_portal'
          ? 'client_who'
          : 'subcontractor';
    const built =
      scope === 'subcontractor'
        ? buildSubcontractorWorkbookXlsx(workspace, legacyRole, { year: 2026 })
        : buildClientBudgetWorkbookXlsx(workspace, legacyRole, { year: 2026 });
    triggerDownload(built.filename, built.bytes);
  }, [activeRole, selectedClientId, selectedSubcontractorId, workspace]);
  const [findMatchIdx, setFindMatchIdx] = useState<number>(0);

  // Resizable primary columns to prevent clipping of Health Facility & Hub/Destination
  const [colWidths, setColWidths] = useState<{ facility: number; hub: number }>({
    facility: 270,
    hub: 210,
  });

  const [year, setYear] = useState<number>(2026);
  const [monthFilter, setMonthFilter] = useState<string>('12');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<'default' | 'name' | 'total_desc' | 'util_desc'>('default');
  const [selectedRowKeys, setSelectedRowKeys] = useState<string[]>([]);
  const [selectedCells, setSelectedCells] = useState<SelectedCellEntry[]>([]);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveErrorRequestId, setSaveErrorRequestId] = useState<string | null>(null);
  const [errorJumpCell, setErrorJumpCell] = useState<{ sheet?: WorkbookSheetId; label?: string } | null>(null);
  const [lastSnapshotId, setLastSnapshotId] = useState<string | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>(() =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  );
  const [internalClipboard, setInternalClipboard] = useState<string>('');

  // Safe Clean Sheet confirmation modal state (Vendor Admin only)
  const [cleanModalOpen, setCleanModalOpen] = useState(false);
  const [cleanLoading, setCleanLoading] = useState(false);
  const [cleanPreview, setCleanPreview] = useState<{
    sheet_key: string;
    archivable_count: number;
    protected_count: number;
    protected_reasons: string[];
    reason_code?: string;
  } | null>(null);
  const [cleanPreviewError, setCleanPreviewError] = useState<string | null>(null);
  const [cleanReason, setCleanReason] = useState('');

  // 1-Click Cell Health Audit drawer state (Vendor Admin)
  const [healthAuditOpen, setHealthAuditOpen] = useState(false);
  const [healthAuditLoading, setHealthAuditLoading] = useState(false);
  const [healthAuditData, setHealthAuditData] = useState<{
    summary: {
      duplicate_cell_count: number;
      duplicate_extra_rows: number;
      zero_rate_count: number;
      locked_cell_count: number;
      total_anomalies: number;
    };
    duplicate_pending_cells: Array<{
      facility_id: number;
      facility_name: string;
      delivery_date: string;
      row_count: number;
      extra_rows: number;
      combined_liters: number;
    }>;
    zero_rate_deliveries: Array<{
      facility_id: number;
      facility_name: string;
      delivered_liters: number;
      unit_rate_usd_m3: number;
    }>;
    locked_verified_cells: Array<{
      facility_id: number;
      facility_name: string;
      delivery_date: string;
      locked_liters: number;
      reason: string;
    }>;
  } | null>(null);

  // localStorage Draft Rescue (protects unsaved edits across reload/crash)
  const draftRescueKey = `wts_wb_draft_rescue_${workspace.info.slug ?? 'tenant'}_${activeRole}`;
  const [hasRescuedDraft, setHasRescuedDraft] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(draftRescueKey);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { present?: unknown };
      return Boolean(parsed?.present);
    } catch {
      return false;
    }
  });

  // Multi-step Undo/Redo Spreadsheet Command History
  const [history, setHistory] = useState(() => createInitialHistory());
  const draft = history.present;

  // Live UNICEF LTA Rates (Ref) state — strictly locked by default; Vendor Admin can unlock inline!
  interface LiveLtaRateRow {
    id: number | string;
    hubFo: string;
    destination: string;
    lookupKey: string;
    waterCostM3: number;
    asphaltKmRate: number;
    nonAsphaltKmRate: number;
    pumpyKmRate: number;
    isNew?: boolean;
  }
  const [liveLtaRates, setLiveLtaRates] = useState<LiveLtaRateRow[]>([]);
  const [ltaUnlocked, setLtaUnlocked] = useState<boolean>(activeRole === 'vendor_admin');
  const [ltaRateDrafts, setLtaRateDrafts] = useState<Record<string, Partial<LiveLtaRateRow>>>({});
  const [addedLtaRows, setAddedLtaRows] = useState<LiveLtaRateRow[]>([]);
  const [ltaSoftDeleteIds, setLtaSoftDeleteIds] = useState<number[]>([]);

  const ltaDirtyCount =
    Object.keys(ltaRateDrafts).length + addedLtaRows.length + ltaSoftDeleteIds.length;
  const dirtyCount = countDirtyDraftOperations(draft) + ltaDirtyCount;

  const [deletedFacilitiesOverlay, setDeletedFacilitiesOverlay] = useState<HealthFacility[]>([]);
  const [deletedSubRatesOverlay, setDeletedSubRatesOverlay] = useState<Array<SubcontractorRate & { deletedAt?: string | null }>>([]);
  const [deletedDeliveriesOverlay, setDeletedDeliveriesOverlay] = useState<DailyDelivery[]>([]);

  // Fetch soft-deleted rows from PostgreSQL whenever Vendor Admin toggles "Show Deleted"
  useEffect(() => {
    if (!showDeleted || activeRole !== 'vendor_admin') {
      setDeletedFacilitiesOverlay([]);
      setDeletedSubRatesOverlay([]);
      setDeletedDeliveriesOverlay([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const [rFacs, rRates, rDels] = await Promise.all([
          fetch('/api/admin/facilities?include_deleted=true', {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          }).catch(() => null),
          fetch('/api/admin/subcontractor-rates?include_deleted=true', {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          }).catch(() => null),
          fetch('/api/admin/deliveries?include_deleted=true', {
            credentials: 'include',
            headers: { Accept: 'application/json' },
          }).catch(() => null),
        ]);
        if (!cancelled && rFacs?.ok) {
          const fRows = (await rFacs.json()) as Array<Record<string, unknown>>;
          if (Array.isArray(fRows)) {
            setDeletedFacilitiesOverlay(
              fRows
                .filter((f) => Boolean(f.deleted_at) || f.is_active === false)
                .map((f) => ({
                  id: Number(f.id),
                  clientId: f.client_id ? String(f.client_id) : undefined,
                  facilityCode: f.facility_code ? String(f.facility_code) : undefined,
                  name: String(f.name ?? ''),
                  hubFo: String(f.hub_fo ?? 'Aden FO'),
                  destination: String(f.destination ?? 'Aden'),
                  ltaRateId: Number(f.lta_rate_id ?? 1),
                  monthlyLiters: Number(f.monthly_liters ?? 100000),
                  durationMonths: Number(f.duration_months ?? 3),
                  kmAsphalt: Number(f.km_asphalt ?? 0),
                  kmNonAsphalt: Number(f.km_non_asphalt ?? 0),
                  kmPumpy: Number(f.km_pumpy ?? 0),
                  isActive: Boolean(f.is_active ?? false),
                  deletedAt: f.deleted_at ? String(f.deleted_at) : null,
                })),
            );
          }
        }
        if (!cancelled && rRates?.ok) {
          const rows = (await rRates.json()) as Array<Record<string, unknown>>;
          if (Array.isArray(rows)) {
            setDeletedSubRatesOverlay(
              rows
                .filter((r) => Boolean(r.deleted_at))
                .map((r) => ({
                  id: Number(r.id),
                  subcontractorId: String(r.subcontractor_id ?? ''),
                  subcontractorName: String(r.subcontractor_name ?? r.vendor_name ?? ''),
                  vendorCode: r.vendor_code ? String(r.vendor_code) : undefined,
                  vendorName: r.vendor_name ? String(r.vendor_name) : undefined,
                  governorate: r.governorate ? String(r.governorate) : undefined,
                  facilityId: Number(r.facility_id ?? 0),
                  costRateUsd: Number(r.cost_rate_usd ?? 0),
                  rateType: (String(r.rate_type ?? 'per_m3') as SubcontractorRate['rateType']),
                  waterCostM3: Number(r.water_cost_m3 ?? 0),
                  asphaltKmRate: Number(r.asphalt_km_rate ?? 0),
                  nonAsphaltKmRate: Number(r.non_asphalt_km_rate ?? 0),
                  pumpyKmRate: Number(r.pumpy_km_rate ?? 0),
                  deletedAt: r.deleted_at ? String(r.deleted_at) : null,
                })),
            );
          }
        }
        if (!cancelled && rDels?.ok) {
          const raw = await rDels.json();
          const list = Array.isArray(raw) ? raw : Array.isArray((raw as { items?: unknown[] }).items) ? (raw as { items: Record<string, unknown>[] }).items : [];
          setDeletedDeliveriesOverlay(
            list
              .filter((d: Record<string, unknown>) => Boolean(d.deleted_at))
              .map((d: Record<string, unknown>) => ({
                id: Number(d.id),
                clientId: d.client_id ? String(d.client_id) : undefined,
                facilityId: Number(d.facility_id ?? 0),
                subcontractorId: d.subcontractor_id ? String(d.subcontractor_id) : undefined,
                deliveryDate: String(d.delivery_date ?? '').slice(0, 10),
                plannedM3: Number(d.planned_m3 ?? 0),
                deliveredM3: Number(d.delivered_m3 ?? 0),
                qtyLiters: Number(d.qty_liters ?? 0),
                tripCount: Number(d.trip_count ?? 1),
                waybillNo: String(d.waybill_no ?? ''),
                truckPlate: String(d.truck_plate ?? ''),
                driverName: String(d.driver_name ?? ''),
                frcChlorinePpm: Number(d.frc_chlorine_ppm ?? 0.35),
                frcMgL: Number(d.frc_chlorine_ppm ?? 0.35),
                tankerClean: Boolean(d.tanker_clean ?? true),
                podSigned: Boolean(d.pod_signed ?? false),
                status: (String(d.status ?? 'Pending') as DailyDelivery['status']),
                deletedAt: d.deleted_at ? String(d.deleted_at) : null,
              })),
          );
        }
      } catch { /* non-fatal */ }
    })();
    return () => {
      cancelled = true;
    };
  }, [showDeleted, activeRole, workspace.subcontractorRates.length, workspace.deliveries.length]);

  const refreshLiveLtaRates = useCallback(async () => {
    if (activeRole !== 'vendor_admin' && activeRole !== 'client_portal') return;
    try {
      const qs = showDeleted && activeRole === 'vendor_admin' ? '?include_deleted=true' : '';
      const res = await fetch(`/api/workbooks/v9/lta-rates${qs}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const rows = (await res.json()) as Array<Record<string, unknown>>;
      if (Array.isArray(rows)) {
        setLiveLtaRates(
          rows.map((r) => ({
            id: Number(r.id),
            hubFo: String(r.hub_fo ?? ''),
            destination: String(r.destination ?? ''),
            lookupKey: String(r.lookup_key ?? `${r.hub_fo ?? ''} | ${r.destination ?? ''}`),
            waterCostM3: Number(r.water_cost_m3 ?? 0),
            asphaltKmRate: Number(r.asphalt_km_rate ?? 0),
            nonAsphaltKmRate: Number(r.non_asphalt_km_rate ?? 0),
            pumpyKmRate: Number(r.pumpy_km_rate ?? 0),
          })),
        );
      }
    } catch { /* offline fallback keeps empty user-driven list */ }
  }, [activeRole, showDeleted]);

  useEffect(() => {
    void refreshLiveLtaRates();
    const unsub = subscribeWorkspaceSync(() => {
      void refreshLiveLtaRates();
    });
    return unsub;
  }, [refreshLiveLtaRates]);

  const effectiveLtaRates: LiveLtaRateRow[] = useMemo(() => {
    return [
      ...liveLtaRates.filter((r) => !ltaSoftDeleteIds.includes(Number(r.id))),
      ...addedLtaRows,
    ];
  }, [liveLtaRates, ltaSoftDeleteIds, addedLtaRows]);

  // Auto-save unsaved drafts into localStorage rescue slot
  useEffect(() => {
    try {
      if (dirtyCount > 0) {
        localStorage.setItem(draftRescueKey, JSON.stringify({ present: draft, savedAt: new Date().toISOString() }));
      } else {
        localStorage.removeItem(draftRescueKey);
      }
    } catch { /* ignore storage quota */ }
  }, [draftRescueKey, dirtyCount, draft]);

  // Abort any in-flight save on unmount so isSaving never leaks
  useEffect(() => {
    return () => {
      saveAbortRef.current?.abort();
    };
  }, []);

  // Editable fx Formula Bar state + Escape snapshot
  const [activeCell, setActiveCell] = useState<ActiveCellInfo>({
    address: 'A1',
    owner: 'auto',
    formula: `=SUM('Budget Breakdown'!V7:V25)`,
    displayValue: workspace.branding.displayName,
    editable: false,
  });
  const [fxInputValue, setFxInputValue] = useState<string>('');
  const fxSnapshotRef = useRef<typeof history | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  // Sheet tab bar horizontal scroll ref
  const tabScrollRef = useRef<HTMLDivElement | null>(null);

  // Custom columns (JSONB custom_fields persisted on backend)
  const [customCols, setCustomCols] = useState<CustomColumnDef[]>([]);
  const [baseCustomFieldValues] = useState<Record<string, Record<string, string>>>({});
  const [showColManager, setShowColManager] = useState(false);
  const [newColLabel, setNewColLabel] = useState('');
  const [newColType, setNewColType] = useState<'text' | 'number' | 'date'>('text');

  // Row Audit History Drawer
  const [historyRow, setHistoryRow] = useState<{ id: string; entityType: string; name: string } | null>(null);
  const [historyItems, setHistoryItems] = useState<AuditHistoryEntry[]>([]);

  // Granular Cell / Row / Column / Sheet Locks (workbook_cell_locks)
  const [workbookLocks, setWorkbookLocks] = useState<WorkbookCellLock[]>([]);
  const [lockBusy, setLockBusy] = useState(false);
  const [lockMenuOpen, setLockMenuOpen] = useState(false);

  // Split Add Data Popover + Custom Add Row Modal + Paste as New Rows Modal
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [customAddOpen, setCustomAddOpen] = useState(false);
  const [customAddAnchor, setCustomAddAnchor] = useState<{ rowId?: string; position: 'above' | 'below' | 'end' }>({ position: 'end' });
  const [customAddFields, setCustomAddFields] = useState<Record<string, string>>({});
  const [customAddAllowDup, setCustomAddAllowDup] = useState(false);
  const [pasteRowsOpen, setPasteRowsOpen] = useState(false);
  const [pasteRowsText, setPasteRowsText] = useState('');

  const loadWorkbookLocks = useCallback(async () => {
    try {
      const res = await fetch('/api/workbook/locks', {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const data = (await res.json()) as { locks?: WorkbookCellLock[] };
        if (Array.isArray(data.locks)) setWorkbookLocks(data.locks);
      }
    } catch { /* offline / test env */ }
  }, []);

  useEffect(() => {
    void loadWorkbookLocks();
  }, [loadWorkbookLocks]);

  const effectiveSheet: WorkbookSheetId = allowedSheets.some((s) => s.id === activeSheet)
    ? activeSheet
    : (allowedSheets[0]?.id ?? 'exec');

  const isAdmin = activeRole === 'vendor_admin';
  const isClient = activeRole === 'client_portal';
  const isSub = activeRole === 'subcontractor_portal';
  const isWaterSourcePortal = activeRole === 'water_source_portal';

  const activeSheetLock = useMemo(
    () =>
      workbookLocks.find(
        (l) =>
          l.lock_scope === 'sheet' &&
          l.sheet_key === sheetToBackendKey(effectiveSheet),
      ) ?? null,
    [workbookLocks, effectiveSheet],
  );

  const getCellLockInfo = useCallback(
    (sheet: EditableSheetKind, rowId: string, colKey: string): WorkbookCellLock | null =>
      findWorkbookLock(workbookLocks, { sheet, rowId, colKey }),
    [workbookLocks],
  );

  const formatLockTooltip = useCallback(
    (lck: WorkbookCellLock) =>
      t('wb.lock.tooltip', {
        by: lck.locked_by || 'Admin',
        date: (lck.locked_at || '').slice(0, 10),
        reason: lck.reason || t('wb.lock.defaultReason'),
      }),
    [t],
  );

  const reportLockedBlock = useCallback(
    (lck: WorkbookCellLock) => {
      setSaveError(
        t('wb.lock.blockedToast', {
          by: lck.locked_by || 'Admin',
          reason: lck.reason || t('wb.lock.defaultReason'),
        }),
      );
    },
    [t],
  );

  const handleLockTargets = useCallback(
    async (
      targets: Array<{ sheet_key: string; lock_scope: WorkbookLockScope; row_id?: string; col_key?: string; reason?: string }>,
    ) => {
      if (!isAdmin || isWriteBlocked || targets.length === 0) return;
      setLockBusy(true);
      setSaveError(null);
      try {
        const res = await fetch('/api/workbook/locks', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'Idempotency-Key': createIdempotencyKey('/api/workbook/locks'),
          },
          body: JSON.stringify({ locks: targets }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(String((err as { detail?: string }).detail || `HTTP ${res.status}`));
        }
        const data = (await res.json()) as { locks?: WorkbookCellLock[] };
        if (Array.isArray(data.locks)) setWorkbookLocks(data.locks);
        setSaveNotice(t('wb.lock.lockedOk', { count: String(targets.length) }));
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('feedback.error'));
      } finally {
        setLockBusy(false);
        setLockMenuOpen(false);
      }
    },
    [isAdmin, isWriteBlocked, t],
  );

  const handleUnlockTargets = useCallback(
    async (
      payload: {
        lock_ids?: string[];
        locks?: Array<{ sheet_key: string; lock_scope: WorkbookLockScope; row_id?: string; col_key?: string }>;
      },
    ) => {
      if (!isAdmin || isWriteBlocked) return;
      setLockBusy(true);
      setSaveError(null);
      try {
        const res = await fetch('/api/workbook/locks', {
          method: 'DELETE',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'Idempotency-Key': createIdempotencyKey('/api/workbook/locks:delete'),
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(String((err as { detail?: string }).detail || `HTTP ${res.status}`));
        }
        const data = (await res.json()) as { locks?: WorkbookCellLock[] };
        if (Array.isArray(data.locks)) setWorkbookLocks(data.locks);
        setSaveNotice(t('wb.lock.unlockedOk'));
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('feedback.error'));
      } finally {
        setLockBusy(false);
        setLockMenuOpen(false);
      }
    },
    [isAdmin, isWriteBlocked, t],
  );

  const canEditClientCells = !isWriteBlocked && (isAdmin || isClient);
  const canEditVendorCells = !isWriteBlocked && isAdmin;
  const canEditDailyCells = !isWriteBlocked && (isAdmin || isSub);
  const canEditWaybillCells = !isWriteBlocked && (isAdmin || isSub);
  const canEditSourceCells = !isWriteBlocked && (isAdmin || isWaterSourcePortal);

  const editPerms: SheetEditPermissions = useMemo(
    () => ({
      canEditClient: canEditClientCells,
      canEditVendor: canEditVendorCells,
      canEditDaily: canEditDailyCells,
      canEditWaybill: canEditWaybillCells,
      canEditSource: canEditSourceCells,
    }),
    [canEditClientCells, canEditVendorCells, canEditDailyCells, canEditWaybillCells, canEditSourceCells],
  );

  const isReadOnlySheet = READ_ONLY_SHEETS.has(effectiveSheet);
  const canEditActiveSheet =
    !isReadOnlySheet &&
    ((effectiveSheet === 'budget' && canEditClientCells) ||
      (effectiveSheet === 'beneficiaries' && canEditClientCells) ||
      (effectiveSheet === 'rate_card' && canEditVendorCells) ||
      (effectiveSheet === 'daily_log' && canEditDailyCells) ||
      (effectiveSheet === 'waybills' && canEditWaybillCells) ||
      (effectiveSheet === 'sources' && canEditSourceCells));

  const canAddRowsOnActiveSheet =
    !isReadOnlySheet &&
    ((effectiveSheet === 'budget' && canEditClientCells) ||
      (effectiveSheet === 'beneficiaries' && canEditClientCells) ||
      (effectiveSheet === 'rate_card' && canEditVendorCells) ||
      (effectiveSheet === 'waybills' && canEditWaybillCells) ||
      (effectiveSheet === 'sources' && canEditVendorCells));

  const canDeleteRowsOnActiveSheet =
    !isReadOnlySheet &&
    ((effectiveSheet === 'budget' && canEditVendorCells) ||
      (effectiveSheet === 'beneficiaries' && canEditVendorCells) ||
      (effectiveSheet === 'rate_card' && canEditVendorCells) ||
      (effectiveSheet === 'waybills' && canEditWaybillCells) ||
      (effectiveSheet === 'sources' && canEditVendorCells));

  // Persist user preferences
  useEffect(() => {
    try {
      localStorage.setItem(
        prefsStorageKey,
        JSON.stringify({ activeSheet: effectiveSheet, crispLight, hiddenColKeys }),
      );
    } catch { /* ignore */ }
  }, [prefsStorageKey, effectiveSheet, crispLight, hiddenColKeys]);

  // Dismiss context menu on click outside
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
      .catch(() => { });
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

  const getCustomFieldValue = useCallback(
    (sheetKey: string, rowId: string, colKey: string): string => {
      const rk = `${sheetKey}:${rowId}`;
      if (draft.customFieldDrafts[rk]?.[colKey] !== undefined) {
        return draft.customFieldDrafts[rk][colKey];
      }
      return baseCustomFieldValues[rk]?.[colKey] ?? '';
    },
    [draft.customFieldDrafts, baseCustomFieldValues],
  );

  // Helpers to check entity soft-delete/restore state
  const isEntityDeleted = useCallback(
    (entityType: EntityDeleteKind, entityId: string, baseActive: boolean): boolean => {
      if (entityType === 'facility' || entityType === 'beneficiary_hf') {
        const numId = Number(entityId);
        const pendingDel =
          draft.pendingSoftDeletes.includes(numId) ||
          draft.pendingEntityDeletes.some((d) => d.entityType === entityType && d.entityId === entityId);
        const pendingRes =
          draft.pendingRestores.includes(numId) ||
          draft.pendingEntityRestores.some((r) => r.entityType === entityType && r.entityId === entityId);
        return (pendingDel || !baseActive) && !pendingRes;
      }
      const pendingDel = draft.pendingEntityDeletes.some(
        (d) => d.entityType === entityType && d.entityId === entityId,
      );
      const pendingRes = draft.pendingEntityRestores.some(
        (r) => r.entityType === entityType && r.entityId === entityId,
      );
      return (pendingDel || !baseActive) && !pendingRes;
    },
    [draft.pendingSoftDeletes, draft.pendingRestores, draft.pendingEntityDeletes, draft.pendingEntityRestores],
  );

  // Scoped facilities with live drafts + staged pendingAdds + pendingSoftDeletes/Restores + Show Deleted
  const scopedFacilities = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const existingFacIds = new Set(workspace.facilities.map((f) => f.id));
    const mergedFacilities = [
      ...workspace.facilities,
      ...(showDeleted ? deletedFacilitiesOverlay.filter((d) => !existingFacIds.has(d.id)) : []),
    ];
    const baseList = mergedFacilities
      .filter((f) => {
        const effectivelyDeleted = isEntityDeleted('facility', String(f.id), f.isActive && !f.deletedAt);
        if (effectivelyDeleted && !showDeleted) return false;
        if (selectedClientId && selectedClientId !== 'all' && f.clientId && f.clientId !== selectedClientId) {
          return false;
        }
        if (q) {
          const merged = draft.facDrafts[f.id] ? { ...f, ...draft.facDrafts[f.id] } : f;
          const hay = `${merged.name} ${merged.facilityCode ?? ''} ${merged.hubFo} ${merged.destination}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((f) => {
        const merged = draft.facDrafts[f.id] ? { ...f, ...draft.facDrafts[f.id] } : f;
        const effectivelyDeleted = isEntityDeleted('facility', String(f.id), f.isActive && !f.deletedAt);
        return {
          ...merged,
          rowKey: String(f.id),
          isStagedNew: false,
          isDeleted: effectivelyDeleted,
        };
      });

    // Inject staged new budget / beneficiary rows at their requested position (above / below / end)
    const stagedAdds = draft.pendingAdds.filter(
      (a) => a.sheet === 'budget' || a.sheet === 'beneficiaries',
    );
    const combined = [...baseList];
    stagedAdds.forEach((add, idx) => {
      const d = add.data;
      const ltaId = Number(d.ltaRateId ?? effectiveLtaRates[0]?.id ?? 0);
      const lta = effectiveLtaRates.find((l) => l.id === ltaId) ?? effectiveLtaRates[0] ?? {
        id: 0,
        hubFo: String(d.hubFo ?? ''),
        destination: String(d.destination ?? ''),
        lookupKey: `${String(d.hubFo ?? '')} | ${String(d.destination ?? '')}`,
        waterCostM3: 0,
        asphaltKmRate: 0,
        nonAsphaltKmRate: 0,
        pumpyKmRate: 0,
      };
      const item = {
        id: -(idx + 1),
        rowKey: add.tempId,
        clientId: String(d.clientId ?? (selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId ?? '')),
        facilityCode: String(d.facilityCode ?? `HF-NEW-${idx + 1}`),
        name: String(d.name ?? ''),
        hubFo: String(d.hubFo ?? lta.hubFo),
        destination: String(d.destination ?? lta.destination),
        ltaRateId: Number(lta.id) || 0,
        monthlyLiters: Number(d.monthlyLiters ?? 100000),
        durationMonths: Number(d.durationMonths ?? 3),
        kmAsphalt: Number(d.kmAsphalt ?? 0),
        kmNonAsphalt: Number(d.kmNonAsphalt ?? 0),
        kmPumpy: Number(d.kmPumpy ?? 0),
        isActive: true,
        isStagedNew: true,
        isDeleted: false,
      };
      if (add.anchorRowId && add.position && add.position !== 'end') {
        const aIdx = combined.findIndex((x) => x.rowKey === add.anchorRowId);
        if (aIdx >= 0) {
          combined.splice(add.position === 'above' ? aIdx : aIdx + 1, 0, item);
          return;
        }
      }
      combined.push(item);
    });
    return combined;
  }, [workspace.facilities, workspace.clients, selectedClientId, draft.facDrafts, draft.pendingAdds, isEntityDeleted, showDeleted, deletedFacilitiesOverlay, searchQuery]);

  // Fast map of deliveries keyed by `${facilityId}|${isoDate}` incorporating live cellDrafts & waybillDrafts
  const { deliveryMap, verifiedDeliveryMap } = useMemo(() => {
    const map = new Map<string, number>();
    const vMap = new Map<string, number>();
    for (const d of workspace.deliveries) {
      if (d.deletedAt || d.status === 'Rejected') continue;
      if (isEntityDeleted('waybill_trip_log', String(d.id), !d.deletedAt)) continue;
      const wbPatch = draft.waybillDrafts[String(d.id)];
      const dt = (wbPatch?.deliveryDate ?? d.deliveryDate).slice(0, 10);
      const qty = wbPatch?.qtyLiters ?? d.qtyLiters;
      const key = `${d.facilityId}|${dt}`;
      map.set(key, (map.get(key) ?? 0) + qty);
      if (d.status === 'Verified') {
        vMap.set(key, (vMap.get(key) ?? 0) + qty);
      }
    }
    for (const add of draft.pendingAdds) {
      if (add.sheet !== 'waybills') continue;
      const fid = Number(add.data.facilityId ?? 0);
      const dt = String(add.data.deliveryDate ?? '').slice(0, 10);
      const qty = Number(add.data.qtyLiters ?? 0);
      if (fid && dt) {
        const key = `${fid}|${dt}`;
        map.set(key, (map.get(key) ?? 0) + qty);
      }
    }
    for (const [k, qty] of Object.entries(draft.cellDrafts)) {
      map.set(k, qty);
    }
    return { deliveryMap: map, verifiedDeliveryMap: vMap };
  }, [workspace.deliveries, draft.cellDrafts, draft.waybillDrafts, draft.pendingAdds, isEntityDeleted]);

  const calendar = useMemo(() => build365DayCalendar(year), [year]);
  const visibleDays = useMemo(() => {
    if (monthFilter === 'all') return calendar.days;
    const mIdx = Number(monthFilter) - 1;
    return calendar.days.filter((d) => d.monthIndex === mIdx);
  }, [calendar.days, monthFilter]);

  // Fetch Cell Health Audit summary when admin mounts or opens drawer
  const loadHealthAudit = useCallback(async () => {
    if (!isAdmin) return;
    setHealthAuditLoading(true);
    try {
      await executeWithAbortTimeout(async (signal) => {
        const res = await fetch('/api/workbook/health-audit', {
          credentials: 'include',
          signal,
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          setHealthAuditData(await res.json());
        }
      }, { timeoutMs: 15000 });
    } catch { /* non-fatal */ } finally {
      setHealthAuditLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isAdmin) void loadHealthAudit();
  }, [isAdmin, loadHealthAudit, workspace.deliveries.length]);

  // Budget Breakdown rows with live v9/v1 rate matching by facility_id (fixes Earned USD = 0!)
  const budgetRows = useMemo(() => {
    const subRateByFacId = new Map<number, SubcontractorRate>();
    for (const sr of workspace.subcontractorRates) {
      const merged = draft.subRateDrafts[sr.id] ? { ...sr, ...draft.subRateDrafts[sr.id] } : sr;
      if (!subRateByFacId.has(merged.facilityId)) {
        subRateByFacId.set(merged.facilityId, merged);
      }
    }

    const raw = scopedFacilities.map((fac, idx) => {
      const lta: LiveLtaRateRow =
        effectiveLtaRates.find((r) => r.id === fac.ltaRateId) ??
        effectiveLtaRates.find(
          (r) =>
            r.hubFo.toLowerCase() === fac.hubFo.toLowerCase() &&
            r.destination.toLowerCase() === fac.destination.toLowerCase(),
        ) ?? {
          id: fac.ltaRateId || 0,
          hubFo: fac.hubFo || '',
          destination: fac.destination || '',
          lookupKey: fac.hubFo && fac.destination ? `${fac.hubFo} | ${fac.destination}` : fac.destination || fac.hubFo || '',
          waterCostM3: 0,
          asphaltKmRate: 0,
          nonAsphaltKmRate: 0,
          pumpyKmRate: 0,
        };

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

      // Resolve exact active unit rate per m³ by facility_id (for both Subcontractor & Admin/Client views)
      let effectiveUnitRateUsdM3 =
        calc.totalUnitRateUsdM3 > 0 ? calc.totalUnitRateUsdM3 : (fac.unitRateUsdM3 ?? 0);
      if (isSub) {
        const matchedSr = subRateByFacId.get(fac.id);
        if (matchedSr) {
          const srCalc = computeV1SubRateLine({
            assignedMonthlyLiters: fac.monthlyLiters,
            durationMonths: fac.durationMonths,
            waterRateUsdM3: matchedSr.waterCostM3,
            asphaltRateUsdKm: matchedSr.asphaltKmRate,
            nonAsphaltRateUsdKm: matchedSr.nonAsphaltKmRate,
            pumpyRateUsdKm: matchedSr.pumpyKmRate,
            kmAsphalt: fac.kmAsphalt,
            kmNonAsphalt: fac.kmNonAsphalt,
            kmPumpy: fac.kmPumpy,
          });
          if (srCalc.totalRateUsdM3 > 0) {
            effectiveUnitRateUsdM3 = srCalc.totalRateUsdM3;
          } else if (typeof matchedSr.costRateUsd === 'number' && matchedSr.costRateUsd > 0) {
            effectiveUnitRateUsdM3 = matchedSr.costRateUsd;
          }
        } else if (fac.unitRateUsdM3 && fac.unitRateUsdM3 > 0) {
          effectiveUnitRateUsdM3 = fac.unitRateUsdM3;
        }
      }

      let deliveredLiters = 0;
      let verifiedLiters = 0;
      let activeDays = 0;
      if (!fac.isStagedNew) {
        for (const [k, qty] of deliveryMap.entries()) {
          if (k.startsWith(`${fac.id}|`) && qty > 0) {
            deliveredLiters += qty;
            activeDays += 1;
          }
        }
        for (const [k, qty] of verifiedDeliveryMap.entries()) {
          if (k.startsWith(`${fac.id}|`) && qty > 0) {
            verifiedLiters += qty;
          }
        }
      }
      const deliveredM3 = deliveredLiters / 1000;
      const verifiedM3 = verifiedLiters / 1000;
      const deliveredUsd = verifiedM3 * effectiveUnitRateUsdM3;
      const remainingLiters = Math.max(0, calc.totalLiters - deliveredLiters);
      const pct = calc.totalLiters > 0 ? (deliveredLiters / calc.totalLiters) * 100 : 0;
      const clientObj =
        workspace.clients.find((c) => c.clientId === fac.clientId) ?? workspace.clients[0];

      return {
        rowNum: idx + 1,
        excelRow: idx + 7,
        fac,
        isDeleted: fac.isDeleted,
        lta,
        calc,
        effectiveUnitRateUsdM3,
        clientLabel: clientObj
          ? `${clientObj.clientCode} — ${clientObj.clientName}`
          : workspace.branding.displayName,
        deliveredLiters,
        deliveredM3,
        deliveredUsd,
        remainingLiters,
        pct,
        activeDays,
        highUtilization: pct >= 90,
      };
    });

    if (sortBy === 'name') {
      return [...raw].sort((a, b) => a.fac.name.localeCompare(b.fac.name));
    }
    if (sortBy === 'total_desc') {
      return [...raw].sort((a, b) => b.calc.totalPeriodCostUsd - a.calc.totalPeriodCostUsd);
    }
    if (sortBy === 'util_desc') {
      return [...raw].sort((a, b) => b.pct - a.pct);
    }
    return raw;
  }, [scopedFacilities, deliveryMap, verifiedDeliveryMap, workspace.clients, workspace.subcontractorRates, draft.subRateDrafts, workspace.branding.displayName, isSub, sortBy]);

  const activeBudgetRows = useMemo(() => budgetRows.filter((r) => !r.isDeleted), [budgetRows]);

  // Subcontractor Rate Card rows (v1 formulas + staged adds + soft-delete/restore + search/sort)
  const subRateRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const existingIds = new Set(workspace.subcontractorRates.map((sr) => sr.id));
    const mergedSource: Array<SubcontractorRate & { deletedAt?: string | null }> = [
      ...workspace.subcontractorRates,
      ...(showDeleted ? deletedSubRatesOverlay.filter((d) => !existingIds.has(d.id)) : []),
    ];
    const scoped = mergedSource
      .filter((sr) => {
        const deleted = isEntityDeleted('subcontractor_rate_line', String(sr.id), !sr.deletedAt);
        if (deleted && !showDeleted) return false;
        if (selectedSubcontractorId && selectedSubcontractorId !== 'all' && sr.subcontractorId !== selectedSubcontractorId) {
          return false;
        }
        return true;
      })
      .map((sr) => {
        const patch = draft.subRateDrafts[sr.id];
        const merged = patch ? { ...sr, ...patch } : sr;
        const fac = workspace.facilities.find((f) => f.id === merged.facilityId);
        const subObj = workspace.subcontractors.find((s) => s.subcontractorId === merged.subcontractorId);
        const displayFacilityName = patch?.facilityName ?? fac?.name ?? `HF #${merged.facilityId}`;
        return {
          rowKey: String(sr.id),
          isStagedNew: false,
          isDeleted: isEntityDeleted('subcontractor_rate_line', String(sr.id), !sr.deletedAt),
          sr: merged,
          fac,
          displayFacilityName,
          draftMonthlyLiters: patch?.assignedMonthlyLiters,
          draftDurationMonths: patch?.durationMonths,
          subLabel: subObj?.vendorName ?? merged.subcontractorName ?? workspace.branding.displayName,
        };
      });

    const stagedAdds = draft.pendingAdds.filter((a) => a.sheet === 'rate_card');
    const combined = [...scoped];
    stagedAdds.forEach((add, idx) => {
      const d = add.data;
      const facId = d.facilityId ? Number(d.facilityId) : 0;
      const fac = facId ? workspace.facilities.find((f) => f.id === facId) : undefined;
      const subId = String(d.subcontractorId ?? (selectedSubcontractorId !== 'all' ? selectedSubcontractorId : workspace.subcontractors[0]?.subcontractorId ?? ''));
      const subObj = workspace.subcontractors.find((s) => s.subcontractorId === subId);
      const srObj: SubcontractorRate = {
        id: -(idx + 1),
        subcontractorId: subId,
        subcontractorName: subObj?.vendorName ?? workspace.branding.displayName,
        facilityId: facId,
        costRateUsd: 0,
        rateType: 'per_m3',
        waterCostM3: Number(d.waterCostM3 ?? 0.75),
        asphaltKmRate: Number(d.asphaltKmRate ?? 0.5),
        nonAsphaltKmRate: Number(d.nonAsphaltKmRate ?? 0.6),
        pumpyKmRate: Number(d.pumpyKmRate ?? 0.75),
      };
      const entry = {
        rowKey: add.tempId,
        isStagedNew: true,
        isDeleted: false,
        sr: srObj,
        fac,
        displayFacilityName: String(d.facilityName ?? fac?.name ?? ''),
        draftMonthlyLiters: d.assignedMonthlyLiters !== undefined ? Number(d.assignedMonthlyLiters) : undefined,
        draftDurationMonths: d.durationMonths !== undefined ? Number(d.durationMonths) : undefined,
        subLabel: subObj?.vendorName ?? workspace.branding.displayName,
      };
      if (add.anchorRowId && add.position && add.position !== 'end') {
        const aIdx = combined.findIndex((x) => x.rowKey === add.anchorRowId);
        if (aIdx >= 0) {
          combined.splice(add.position === 'above' ? aIdx : aIdx + 1, 0, entry);
          return;
        }
      }
      combined.push(entry);
    });

    const enriched = combined
      .filter((item) => {
        if (!q) return true;
        const hay = `${item.subLabel} ${item.displayFacilityName}`.toLowerCase();
        return hay.includes(q);
      })
      .map((item, idx) => {
        const assignedMonthlyLiters = item.draftMonthlyLiters ?? item.fac?.monthlyLiters ?? 100000;
        const durationMonths = item.draftDurationMonths ?? item.fac?.durationMonths ?? 3;
        const calc = computeV1SubRateLine({
          assignedMonthlyLiters,
          durationMonths,
          waterRateUsdM3: item.sr.waterCostM3,
          asphaltRateUsdKm: item.sr.asphaltKmRate,
          nonAsphaltRateUsdKm: item.sr.nonAsphaltKmRate,
          pumpyRateUsdKm: item.sr.pumpyKmRate,
          kmAsphalt: item.fac?.kmAsphalt ?? 0,
          kmNonAsphalt: item.fac?.kmNonAsphalt ?? 0,
          kmPumpy: item.fac?.kmPumpy ?? 0,
        });
        return {
          ...item,
          rowNum: idx + 1,
          excelRow: idx + 7,
          assignedMonthlyLiters,
          durationMonths,
          calc,
          zeroRateAnomaly: calc.totalRateUsdM3 <= 0,
        };
      });

    if (sortBy === 'name') {
      return [...enriched].sort((a, b) => (a.fac?.name ?? '').localeCompare(b.fac?.name ?? ''));
    }
    if (sortBy === 'total_desc') {
      return [...enriched].sort((a, b) => b.calc.contractedPayableUsd - a.calc.contractedPayableUsd);
    }
    return enriched;
  }, [
    workspace.subcontractorRates,
    workspace.facilities,
    workspace.subcontractors,
    workspace.branding.displayName,
    selectedSubcontractorId,
    draft.subRateDrafts,
    draft.pendingAdds,
    isEntityDeleted,
    showDeleted,
    searchQuery,
    sortBy,
    deletedSubRatesOverlay,
  ]);

  // Waybill & Trip Log rows (editable + staged adds + soft-delete/restore + search/sort)
  const waybillRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const existingDelIds = new Set(workspace.deliveries.map((d) => d.id));
    const mergedDeliveries: DailyDelivery[] = [
      ...workspace.deliveries,
      ...(showDeleted ? deletedDeliveriesOverlay.filter((d) => !existingDelIds.has(d.id)) : []),
    ];
    const base = mergedDeliveries
      .filter((d) => {
        const deleted = isEntityDeleted('waybill_trip_log', String(d.id), !d.deletedAt);
        if (deleted && !showDeleted) return false;
        return true;
      })
      .slice(0, 80)
      .map((d) => {
        const patch = draft.waybillDrafts[String(d.id)] ?? {};
        const merged = {
          ...d,
          deliveryDate: patch.deliveryDate ?? d.deliveryDate,
          waybillNo: patch.waybillNo ?? d.waybillNo,
          facilityId: patch.facilityId ?? d.facilityId,
          truckPlate: patch.truckPlate ?? d.truckPlate,
          driverName: patch.driverName ?? d.driverName,
          qtyLiters: patch.qtyLiters ?? d.qtyLiters,
          frcMgL: patch.frcMgL ?? d.frcChlorinePpm ?? d.frcMgL ?? 0.35,
          tankerClean: patch.tankerClean ?? d.tankerClean ?? true,
        };
        const fac = workspace.facilities.find((f) => f.id === merged.facilityId);
        return {
          rowKey: String(d.id),
          isStagedNew: false,
          isDeleted: isEntityDeleted('waybill_trip_log', String(d.id), !d.deletedAt),
          row: merged,
          facilityName: fac?.name ?? `HF #${merged.facilityId}`,
          isSignedLocked: Boolean(merged.podSigned),
        };
      });

    const stagedAdds = draft.pendingAdds.filter((a) => a.sheet === 'waybills');
    const combined = [...base];
    stagedAdds.forEach((add, idx) => {
      const d = add.data;
      const facId = Number(d.facilityId ?? workspace.facilities[0]?.id ?? 0);
      const fac = workspace.facilities.find((f) => f.id === facId);
      const entry = {
        rowKey: add.tempId,
        isStagedNew: true,
        isDeleted: false,
        row: {
          id: -(idx + 1),
          facilityId: facId,
          deliveryDate: String(d.deliveryDate ?? `${year}-12-01`),
          qtyLiters: Number(d.qtyLiters ?? 10000),
          waybillNo: String(d.waybillNo ?? `WB-${year}-${String(idx + 1).padStart(3, '0')}`),
          truckPlate: String(d.truckPlate ?? ''),
          driverName: String(d.driverName ?? ''),
          frcMgL: Number(d.frcMgL ?? 0.35),
          tankerClean: Boolean(d.tankerClean ?? true),
          podSigned: false,
          status: 'Pending' as const,
        },
        facilityName: fac?.name ?? `HF #${facId}`,
        isSignedLocked: false,
      };
      if (add.anchorRowId && add.position && add.position !== 'end') {
        const aIdx = combined.findIndex((x) => x.rowKey === add.anchorRowId);
        if (aIdx >= 0) {
          combined.splice(add.position === 'above' ? aIdx : aIdx + 1, 0, entry);
          return;
        }
      }
      combined.unshift(entry);
    });

    const filtered = combined.filter((item) => {
      if (!q) return true;
      const hay = `${item.row.waybillNo} ${item.facilityName} ${item.row.truckPlate} ${item.row.driverName} ${item.row.deliveryDate}`.toLowerCase();
      return hay.includes(q);
    });

    if (sortBy === 'name') {
      return [...filtered].sort((a, b) => a.facilityName.localeCompare(b.facilityName));
    }
    if (sortBy === 'total_desc') {
      return [...filtered].sort((a, b) => b.row.qtyLiters - a.row.qtyLiters);
    }
    return filtered;
  }, [workspace.deliveries, workspace.facilities, draft.waybillDrafts, draft.pendingAdds, isEntityDeleted, showDeleted, deletedDeliveriesOverlay, searchQuery, sortBy, year]);

  // Water Sources rows (editable + staged adds + soft-delete/restore + search/sort)
  const waterSourceRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const base = (workspace.waterSources ?? [])
      .filter((ws) => {
        const deleted = isEntityDeleted('water_source', ws.id, ws.approvalStatus !== 'suspended');
        if (deleted && !showDeleted) return false;
        return true;
      })
      .map((ws) => {
        const patch = draft.waterSourceDrafts[ws.id] ?? {};
        const merged: WaterSource = {
          ...ws,
          code: patch.code ?? ws.code,
          name: patch.name ?? ws.name,
          governorate: patch.governorate ?? ws.governorate,
          district: patch.district ?? ws.district,
          authorityApprovalNo: patch.authorityApprovalNo ?? ws.authorityApprovalNo,
          dailyCapacityM3: patch.dailyCapacityM3 ?? ws.dailyCapacityM3,
          costPerM3Usd: patch.costPerM3Usd ?? ws.costPerM3Usd,
        };
        return {
          rowKey: ws.id,
          isStagedNew: false,
          isDeleted: isEntityDeleted('water_source', ws.id, ws.approvalStatus !== 'suspended'),
          ws: merged,
        };
      });

    const stagedAdds = draft.pendingAdds.filter((a) => a.sheet === 'sources');
    const combined = [...base];
    stagedAdds.forEach((add, idx) => {
      const d = add.data;
      const entry = {
        rowKey: add.tempId,
        isStagedNew: true,
        isDeleted: false,
        ws: {
          id: add.tempId,
          tenantId: workspace.info.tenantId ?? workspace.info.slug ?? '',
          vendorId: workspace.info.tenantId ?? workspace.info.slug ?? '',
          code: String(d.code ?? `WS-NEW-${idx + 1}`),
          name: String(d.name ?? `${t('vcp.sources.name')} ${idx + 1}`),
          governorate: String(d.governorate ?? 'Aden'),
          authorityApprovalNo: String(d.authorityApprovalNo ?? ''),
          dailyCapacityM3: Number(d.dailyCapacityM3 ?? 250),
          costPerM3Usd: Number(d.costPerM3Usd ?? 0.85),
          approvalStatus: 'pending_test' as const,
          isBackup: false,
          createdAt: new Date().toISOString(),
        },
      };
      if (add.anchorRowId && add.position && add.position !== 'end') {
        const aIdx = combined.findIndex((x) => x.rowKey === add.anchorRowId);
        if (aIdx >= 0) {
          combined.splice(add.position === 'above' ? aIdx : aIdx + 1, 0, entry);
          return;
        }
      }
      combined.push(entry);
    });

    const filtered = combined.filter((item) => {
      if (!q) return true;
      const hay = `${item.ws.code} ${item.ws.name} ${item.ws.governorate} ${item.ws.authorityApprovalNo ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
    if (sortBy === 'name') {
      return [...filtered].sort((a, b) => a.ws.name.localeCompare(b.ws.name));
    }
    if (sortBy === 'total_desc') {
      return [...filtered].sort((a, b) => b.ws.dailyCapacityM3 - a.ws.dailyCapacityM3);
    }
    return filtered;
  }, [workspace.waterSources, workspace.info, draft.waterSourceDrafts, draft.pendingAdds, isEntityDeleted, showDeleted, searchQuery, sortBy, t]);

  // Executive KPIs (auto-synced live from activeBudgetRows & subRateRows)
  const execKpis = useMemo(() => {
    const contractedUsd = isSub
      ? subRateRows.filter((r) => !r.isDeleted).reduce((s, r) => s + r.calc.contractedPayableUsd, 0)
      : activeBudgetRows.reduce((s, r) => s + r.calc.totalPeriodCostUsd, 0);
    const contractedL = isSub
      ? subRateRows.filter((r) => !r.isDeleted).reduce((s, r) => s + r.calc.totalAssignedLiters, 0)
      : activeBudgetRows.reduce((s, r) => s + r.calc.totalLiters, 0);
    const deliveredL = activeBudgetRows.reduce((s, r) => s + r.deliveredLiters, 0);
    const deliveredUsd = activeBudgetRows.reduce((s, r) => s + r.deliveredUsd, 0);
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
  }, [activeBudgetRows, subRateRows, isSub]);

  // Periodic monthly rollups
  const monthlyRollups = useMemo(() => {
    const names = locale === 'ar' ? MONTH_NAMES_AR : MONTH_NAMES_EN;
    const facRateMap = new Map<number, number>();
    for (const r of activeBudgetRows) {
      facRateMap.set(r.fac.id, r.calc.totalUnitRateUsdM3);
    }
    const targetMonthlyL = activeBudgetRows.reduce((s, r) => s + r.fac.monthlyLiters, 0);
    const byMonth = Array.from({ length: 12 }, (_, mIdx) => ({
      monthIndex: mIdx,
      label: `${names[mIdx]} ${year}`,
      activeDates: new Set<string>(),
      liters: 0,
      usd: 0,
    }));
    for (const [k, qty] of deliveryMap.entries()) {
      if (qty <= 0) continue;
      const [fidStr, iso] = k.split('|');
      if (!iso || !iso.startsWith(`${year}-`)) continue;
      const mIdx = Number(iso.slice(5, 7)) - 1;
      if (mIdx < 0 || mIdx > 11) continue;
      byMonth[mIdx].activeDates.add(iso);
      byMonth[mIdx].liters += qty;
      byMonth[mIdx].usd += (qty / 1000) * (facRateMap.get(Number(fidStr)) ?? 0);
    }
    const annualL = byMonth.reduce((s, m) => s + m.liters, 0);
    return byMonth.map((m) => ({
      monthIndex: m.monthIndex,
      label: m.label,
      activeDays: m.activeDates.size,
      liters: m.liters,
      m3: m.liters / 1000,
      usd: m.usd,
      share: annualL > 0 ? (m.liters / annualL) * 100 : 0,
      targetMonthlyL,
    }));
  }, [activeBudgetRows, deliveryMap, year, locale]);

  // Active-sheet row count & live selection stats (Bottom Status Bar across ALL 10 sheets!)
  const activeSheetRowCount = useMemo(() => {
    if (effectiveSheet === 'rate_card') return subRateRows.filter((r) => !r.isDeleted).length;
    if (effectiveSheet === 'waybills') return waybillRows.filter((r) => !r.isDeleted).length;
    if (effectiveSheet === 'sources') return waterSourceRows.filter((r) => !r.isDeleted).length;
    if (effectiveSheet === 'periodic') return monthlyRollups.length;
    if (effectiveSheet === 'lta') return effectiveLtaRates.length;
    if (effectiveSheet === 'calendar') return 12;
    return activeBudgetRows.length;
  }, [effectiveSheet, subRateRows, waybillRows, waterSourceRows, monthlyRollups.length, activeBudgetRows.length]);

  const selectionStats = useMemo(() => {
    if (selectedCells.length > 0) {
      const liveValues = selectedCells.map((c) =>
        resolveLiveCellNumericOrString(c.target, c.value, draft, deliveryMap),
      );
      return computeSelectionStats(liveValues);
    }
    if (selectedRowKeys.length > 0) {
      if (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries' || effectiveSheet === 'exec') {
        const vals = budgetRows
          .filter((r) => selectedRowKeys.includes(r.fac.rowKey))
          .map((r) => r.calc.totalPeriodCostUsd);
        return computeSelectionStats(vals);
      }
      if (effectiveSheet === 'rate_card') {
        const vals = subRateRows
          .filter((r) => selectedRowKeys.includes(r.rowKey))
          .map((r) => r.calc.contractedPayableUsd);
        return computeSelectionStats(vals);
      }
      if (effectiveSheet === 'waybills') {
        const vals = waybillRows
          .filter((r) => selectedRowKeys.includes(r.rowKey))
          .map((r) => r.row.qtyLiters);
        return computeSelectionStats(vals);
      }
      if (effectiveSheet === 'sources') {
        const vals = waterSourceRows
          .filter((r) => selectedRowKeys.includes(r.rowKey))
          .map((r) => r.ws.dailyCapacityM3);
        return computeSelectionStats(vals);
      }
    }
    const liveActive = resolveLiveCellNumericOrString(
      activeCell.target,
      activeCell.displayValue,
      draft,
      deliveryMap,
    );
    return computeSelectionStats(liveActive !== '' ? [liveActive] : []);
  }, [
    selectedCells,
    selectedRowKeys,
    effectiveSheet,
    budgetRows,
    subRateRows,
    waybillRows,
    waterSourceRows,
    activeCell.target,
    activeCell.displayValue,
    draft,
    deliveryMap,
  ]);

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

  // Multi-cell click/Shift+Click/Ctrl+Click selection helper (works across ALL 10 sheets!)
  const selectCell = useCallback(
    (
      info: ActiveCellInfo,
      cellMeta: { key: string; value: string | number; rowIdx: number; colIdx: number },
      e?: ReactMouseEvent,
    ) => {
      setActiveCell(info);
      setFxInputValue(info.editable ? info.displayValue : info.formula);
      fxSnapshotRef.current = null;

      const entry: SelectedCellEntry = {
        key: cellMeta.key,
        address: info.address,
        value: cellMeta.value,
        rowIdx: cellMeta.rowIdx,
        colIdx: cellMeta.colIdx,
        target: info.target,
      };
      if (e && (e.ctrlKey || e.metaKey)) {
        setSelectedCells((prev) =>
          prev.some((c) => c.key === entry.key)
            ? prev.filter((c) => c.key !== entry.key)
            : [...prev, entry],
        );
      } else if (e && e.shiftKey) {
        setSelectedCells((prev) =>
          prev.some((c) => c.key === entry.key) ? prev : [...prev, entry],
        );
      } else {
        setSelectedCells([entry]);
      }
    },
    [],
  );

  // Universal cell edit helper (enforces workbookLocks + updates history IMMEDIATELY onChange -> dirtyCount > 0 + syncs fx bar!)
  const updateUniversalCell = useCallback(
    (target: UniversalCellTarget, rawValue: string) => {
      const hitLock = isTargetLocked(workbookLocks, target);
      if (hitLock) {
        reportLockedBlock(hitLock);
        return;
      }
      setSaveNotice(null);
      setSaveError(null);
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) =>
          applySetCellValueToDraft(cur, target, rawValue, editPerms, workbookLocks),
        ),
      );
      setActiveCell((prev) =>
        prev.target?.rowId === target.rowId && prev.target?.field === target.field
          ? { ...prev, displayValue: rawValue, formula: rawValue }
          : prev,
      );
      setFxInputValue(rawValue);
    },
    [editPerms, workbookLocks, reportLockedBlock],
  );

  const setRowFacilityEditMode = useCallback(
    (rowKey: string, mode: 'rename_global' | 'reassign_row') => {
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) => ({
          ...cur,
          facilityEditModes: { ...(cur.facilityEditModes ?? {}), [rowKey]: mode },
        })),
      );
    },
    [],
  );

  const patchFacilityDraft = useCallback(
    (facId: number, patch: Partial<HealthFacility>) => {
      for (const colKey of Object.keys(patch)) {
        const hitLock = findWorkbookLock(workbookLocks, { sheet: 'budget', rowId: String(facId), colKey });
        if (hitLock) {
          reportLockedBlock(hitLock);
          return;
        }
      }
      setSaveNotice(null);
      setSaveError(null);
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) => ({
          ...cur,
          facDrafts: { ...cur.facDrafts, [facId]: { ...(cur.facDrafts[facId] ?? {}), ...patch } },
        })),
      );
    },
    [workbookLocks, reportLockedBlock],
  );

  // Stage Soft-Delete on ANY editable row-based sheet (Undoable + Dirty-tracked!)
  const stageSoftDeleteRows = useCallback(
    (rowKeys: string[], entityTypeOverride?: EntityDeleteKind) => {
      if (!canDeleteRowsOnActiveSheet || rowKeys.length === 0) return;
      const et = entityTypeOverride ?? sheetToDeleteKind(effectiveSheet);
      setSaveNotice(null);
      setSaveError(null);
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) => {
          // Staged unsaved new rows are simply removed from pendingAdds
          const nextAdds = cur.pendingAdds.filter((a) => !rowKeys.includes(a.tempId));
          const persistedKeys = rowKeys.filter((k) => !k.startsWith('new-'));
          if (et === 'facility' || et === 'beneficiary_hf') {
            const numIds = persistedKeys.map(Number).filter(Number.isFinite);
            return {
              ...cur,
              pendingAdds: nextAdds,
              pendingSoftDeletes: [...new Set([...cur.pendingSoftDeletes, ...numIds])],
              pendingRestores: cur.pendingRestores.filter((id) => !numIds.includes(id)),
            };
          }
          const existingKeys = new Set(cur.pendingEntityDeletes.map((d) => `${d.entityType}:${d.entityId}`));
          const addedDeletes = persistedKeys
            .filter((k) => !existingKeys.has(`${et}:${k}`))
            .map((k) => ({ entityType: et, entityId: k }));
          return {
            ...cur,
            pendingAdds: nextAdds,
            pendingEntityDeletes: [...cur.pendingEntityDeletes, ...addedDeletes],
            pendingEntityRestores: cur.pendingEntityRestores.filter(
              (r) => !(r.entityType === et && persistedKeys.includes(r.entityId)),
            ),
          };
        }),
      );
      setSelectedRowKeys([]);
    },
    [canDeleteRowsOnActiveSheet, effectiveSheet],
  );

  // Stage Restore on ANY editable row-based sheet (Undoable + Dirty-tracked!)
  const stageRestoreRow = useCallback(
    (rowKey: string, entityTypeOverride?: EntityDeleteKind) => {
      if (!canDeleteRowsOnActiveSheet) return;
      const et = entityTypeOverride ?? sheetToDeleteKind(effectiveSheet);
      setSaveNotice(null);
      setSaveError(null);
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) => {
          if (et === 'facility' || et === 'beneficiary_hf') {
            const id = Number(rowKey);
            return {
              ...cur,
              pendingSoftDeletes: cur.pendingSoftDeletes.filter((x) => x !== id),
              pendingRestores: [...new Set([...cur.pendingRestores, id])],
            };
          }
          return {
            ...cur,
            pendingEntityDeletes: cur.pendingEntityDeletes.filter(
              (d) => !(d.entityType === et && d.entityId === rowKey),
            ),
            pendingEntityRestores: cur.pendingEntityRestores.some(
              (r) => r.entityType === et && r.entityId === rowKey,
            )
              ? cur.pendingEntityRestores
              : [...cur.pendingEntityRestores, { entityType: et, entityId: rowKey }],
          };
        }),
      );
    },
    [canDeleteRowsOnActiveSheet, effectiveSheet],
  );

  // Open Customized Add Row Modal (NEVER blindly clones the first existing HF/Subcontractor!)
  const openCustomAddModal = useCallback(
    (anchorRowId?: string, position: 'above' | 'below' | 'end' = 'end') => {
      if (!canAddRowsOnActiveSheet) return;
      if (activeSheetLock) {
        reportLockedBlock(activeSheetLock);
        return;
      }
      setAddMenuOpen(false);
      setCustomAddAnchor({ rowId: anchorRowId, position });
      setCustomAddAllowDup(false);
      const todayIso = `${year}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;
      const defaultLta = effectiveLtaRates[0];
      setCustomAddFields({
        clientId: selectedClientId !== 'all' ? selectedClientId : (workspace.clients[0]?.clientId ?? ''),
        subcontractorId: selectedSubcontractorId !== 'all' ? selectedSubcontractorId : (workspace.subcontractors[0]?.subcontractorId ?? ''),
        facilityCode: `HF-${String(scopedFacilities.length + 1).padStart(3, '0')}`,
        facilityName: '',
        ltaRateId: defaultLta ? String(defaultLta.id) : '0',
        governorateArea: defaultLta?.destination || '',
        monthlyLiters: '100000',
        durationMonths: '3',
        kmAsphalt: '0',
        kmNonAsphalt: '0',
        kmPumpy: '0',
        waterCostM3: '1.00',
        asphaltKmRate: '0.55',
        nonAsphaltKmRate: '0.65',
        pumpyKmRate: '0.80',
        deliveryDate: todayIso,
        waybillNo: `WB-${todayIso.replace(/-/g, '')}-${String(waybillRows.length + 1).padStart(3, '0')}`,
        truckPlate: '',
        driverName: '',
        qtyLiters: '15000',
        frcMgL: '0.35',
        sourceCode: `WS-${String(waterSourceRows.length + 1).padStart(3, '0')}`,
        sourceName: '',
        permitNo: '',
        dailyCapacityM3: '250',
        costPerM3Usd: '0.85',
      });
      setCustomAddOpen(true);
    },
    [
      canAddRowsOnActiveSheet,
      activeSheetLock,
      reportLockedBlock,
      year,
      selectedClientId,
      selectedSubcontractorId,
      workspace.clients,
      workspace.subcontractors,
      scopedFacilities.length,
      waybillRows.length,
      waterSourceRows.length,
    ],
  );

  // Live duplicate-pair detection for Custom Add Row Modal
  const customAddDuplicateWarning = useMemo(() => {
    const fn = (customAddFields.facilityName || '').trim().toLowerCase();
    if (!fn) return null;
    if (effectiveSheet === 'budget') {
      const cid = customAddFields.clientId || '';
      const hit = budgetRows.find(
        (r) => !r.isDeleted && r.fac.name.trim().toLowerCase() === fn && (!cid || r.fac.clientId === cid),
      );
      if (hit) return t('wb.addModal.dupBudgetWarn', { name: hit.fac.name });
    } else if (effectiveSheet === 'rate_card') {
      const sid = customAddFields.subcontractorId || '';
      const hit = subRateRows.find(
        (r) =>
          !r.isDeleted &&
          r.displayFacilityName.trim().toLowerCase() === fn &&
          (!sid || r.sr.subcontractorId === sid),
      );
      if (hit) return t('wb.addModal.dupRateWarn', { name: hit.displayFacilityName });
    }
    return null;
  }, [customAddFields.facilityName, customAddFields.clientId, customAddFields.subcontractorId, effectiveSheet, budgetRows, subRateRows, t]);

  const handleSubmitCustomAdd = useCallback(() => {
    if (!canAddRowsOnActiveSheet) return;
    if (customAddDuplicateWarning && !customAddAllowDup) return;
    const tempId = `new-${effectiveSheet}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    let addPayload: PendingRowAdd | null = null;
    const f = customAddFields;

    if (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') {
      const cleanName = (f.facilityName || '').trim();
      if (!cleanName) return;
      const lta = effectiveLtaRates.find((x) => x.id === Number(f.ltaRateId)) ?? effectiveLtaRates[0];
      addPayload = {
        tempId,
        sheet: effectiveSheet,
        anchorRowId: customAddAnchor.rowId,
        position: customAddAnchor.position,
        data: {
          clientId: f.clientId || workspace.clients[0]?.clientId,
          facilityCode: (f.facilityCode || '').trim() || `HF-${scopedFacilities.length + 1}`,
          name: cleanName,
          hubFo: lta?.hubFo || (f.governorateArea || '').trim() || 'Default Hub',
          destination: lta?.destination || (f.governorateArea || '').trim() || cleanName,
          ltaRateId: lta?.id ?? 0,
          monthlyLiters: Math.max(1000, Math.round(Number(f.monthlyLiters) || 100000)),
          durationMonths: Math.max(1, Math.round(Number(f.durationMonths) || 3)),
          kmAsphalt: Math.max(0, Number(f.kmAsphalt) || 0),
          kmNonAsphalt: Math.max(0, Number(f.kmNonAsphalt) || 0),
          kmPumpy: Math.max(0, Number(f.kmPumpy) || 0),
          allowDuplicate: customAddAllowDup,
        },
      };
    } else if (effectiveSheet === 'rate_card') {
      const cleanName = (f.facilityName || '').trim();
      if (!cleanName) return;
      const matchedFac = workspace.facilities.find((x) => x.name.trim().toLowerCase() === cleanName.toLowerCase());
      addPayload = {
        tempId,
        sheet: 'rate_card',
        anchorRowId: customAddAnchor.rowId,
        position: customAddAnchor.position,
        data: {
          subcontractorId: f.subcontractorId || workspace.subcontractors[0]?.subcontractorId,
          facilityId: matchedFac?.id,
          facilityName: cleanName,
          governorateArea: (f.governorateArea || 'Aden').trim(),
          assignedMonthlyLiters: Math.max(1000, Math.round(Number(f.monthlyLiters) || 100000)),
          durationMonths: Math.max(1, Math.round(Number(f.durationMonths) || 3)),
          waterCostM3: Math.max(0, Number(f.waterCostM3) || 0),
          asphaltKmRate: Math.max(0, Number(f.asphaltKmRate) || 0),
          nonAsphaltKmRate: Math.max(0, Number(f.nonAsphaltKmRate) || 0),
          pumpyKmRate: Math.max(0, Number(f.pumpyKmRate) || 0),
          kmAsphalt: Math.max(0, Number(f.kmAsphalt) || 0),
          kmNonAsphalt: Math.max(0, Number(f.kmNonAsphalt) || 0),
          kmPumpy: Math.max(0, Number(f.kmPumpy) || 0),
          allowDuplicate: customAddAllowDup,
        },
      };
    } else if (effectiveSheet === 'waybills') {
      const cleanName = (f.facilityName || '').trim();
      const matchedFac = workspace.facilities.find((x) => x.name.trim().toLowerCase() === cleanName.toLowerCase());
      addPayload = {
        tempId,
        sheet: 'waybills',
        anchorRowId: customAddAnchor.rowId,
        position: customAddAnchor.position,
        data: {
          deliveryDate: f.deliveryDate || `${year}-01-01`,
          waybillNo: (f.waybillNo || '').trim() || `WB-${Date.now().toString().slice(-6)}`,
          facilityId: matchedFac?.id ?? workspace.facilities[0]?.id ?? 1,
          facilityName: cleanName || matchedFac?.name || '',
          subcontractorId: f.subcontractorId || workspace.subcontractors[0]?.subcontractorId,
          truckPlate: (f.truckPlate || '').trim(),
          driverName: (f.driverName || '').trim(),
          qtyLiters: Math.max(1000, Math.round(Number(f.qtyLiters) || 15000)),
          frcMgL: Math.min(5, Math.max(0, Number(f.frcMgL) || 0.35)),
          tankerClean: true,
        },
      };
    } else if (effectiveSheet === 'sources') {
      const cleanName = (f.sourceName || '').trim();
      if (!cleanName) return;
      addPayload = {
        tempId,
        sheet: 'sources',
        anchorRowId: customAddAnchor.rowId,
        position: customAddAnchor.position,
        data: {
          code: (f.sourceCode || `WS-${waterSourceRows.length + 1}`).trim().toUpperCase(),
          name: cleanName,
          governorate: (f.governorateArea || 'Aden').trim(),
          authorityApprovalNo: (f.permitNo || '').trim(),
          dailyCapacityM3: Math.max(0, Number(f.dailyCapacityM3) || 250),
          costPerM3Usd: Math.max(0, Number(f.costPerM3Usd) || 0.85),
        },
      };
    }

    if (!addPayload) return;
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        pendingAdds: [...cur.pendingAdds, addPayload!],
      })),
    );
    setCustomAddOpen(false);
    setSaveNotice(t('wb.rowAddedOk'));
  }, [
    canAddRowsOnActiveSheet,
    customAddDuplicateWarning,
    customAddAllowDup,
    effectiveSheet,
    customAddFields,
    customAddAnchor,
    workspace.clients,
    workspace.facilities,
    workspace.subcontractors,
    scopedFacilities.length,
    waterSourceRows.length,
    year,
    t,
  ]);

  const handleCommitPasteNewRows = useCallback(() => {
    if (!canAddRowsOnActiveSheet || !pasteRowsText.trim()) return;
    if (
      effectiveSheet !== 'budget' &&
      effectiveSheet !== 'rate_card' &&
      effectiveSheet !== 'waybills' &&
      effectiveSheet !== 'beneficiaries' &&
      effectiveSheet !== 'sources'
    ) {
      return;
    }
    const parsed = parseTsvToNewRows(effectiveSheet, pasteRowsText, {
      clientId: selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId,
      subcontractorId: selectedSubcontractorId !== 'all' ? selectedSubcontractorId : workspace.subcontractors[0]?.subcontractorId,
      defaultLtaRateId: Number(effectiveLtaRates[0]?.id ?? 0) || 0,
      defaultHubDest: effectiveLtaRates[0]
        ? `${effectiveLtaRates[0].hubFo} | ${effectiveLtaRates[0].destination}`
        : '',
      defaultFacilityId: workspace.facilities[0]?.id,
    });
    if (parsed.length === 0) return;
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => ({
        ...cur,
        pendingAdds: [...cur.pendingAdds, ...parsed],
      })),
    );
    setPasteRowsText('');
    setPasteRowsOpen(false);
    setSaveNotice(t('wb.pasteRowsOk', { count: String(parsed.length) }));
  }, [
    canAddRowsOnActiveSheet,
    pasteRowsText,
    effectiveSheet,
    selectedClientId,
    selectedSubcontractorId,
    workspace.clients,
    workspace.subcontractors,
    workspace.facilities,
    t,
  ]);

  const handleStageAddRow = useCallback(
    (anchorRowId?: string, position: 'above' | 'below' | 'end' = 'end') => {
      openCustomAddModal(anchorRowId, position);
    },
    [openCustomAddModal],
  );

  // Stage Duplicate Row(s) across ALL 5 row-based editable sheets (Undoable + Dirty-tracked!)
  const handleDuplicateRows = useCallback(
    (rowKeys: string[]) => {
      if (!canAddRowsOnActiveSheet || rowKeys.length === 0) return;
      const newAdds: PendingRowAdd[] = [];

      if (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') {
        for (const r of budgetRows.filter((x) => rowKeys.includes(x.fac.rowKey))) {
          newAdds.push({
            tempId: `new-${effectiveSheet}-dup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            sheet: effectiveSheet,
            anchorRowId: r.fac.rowKey,
            position: 'below',
            data: {
              clientId: r.fac.clientId,
              facilityCode: `${r.fac.facilityCode ?? `HF-${r.fac.id}`}-CPY`,
              name: `${r.fac.name} (${t('wb.copyTag')})`,
              hubFo: r.fac.hubFo,
              destination: r.fac.destination,
              ltaRateId: r.fac.ltaRateId,
              monthlyLiters: r.fac.monthlyLiters,
              durationMonths: r.fac.durationMonths,
              kmAsphalt: r.fac.kmAsphalt,
              kmNonAsphalt: r.fac.kmNonAsphalt,
              kmPumpy: r.fac.kmPumpy,
            },
          });
        }
      } else if (effectiveSheet === 'rate_card') {
        for (const r of subRateRows.filter((x) => rowKeys.includes(x.rowKey))) {
          newAdds.push({
            tempId: `new-rate_card-dup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            sheet: 'rate_card',
            anchorRowId: r.rowKey,
            position: 'below',
            data: {
              subcontractorId: r.sr.subcontractorId,
              facilityId: r.sr.facilityId,
              facilityName: `${r.fac?.name ?? `HF #${r.sr.facilityId}`} (${t('wb.copyTag')})`,
              governorateArea: r.fac?.destination ?? 'Aden',
              assignedMonthlyLiters: r.assignedMonthlyLiters,
              durationMonths: r.durationMonths,
              waterCostM3: r.sr.waterCostM3,
              asphaltKmRate: r.sr.asphaltKmRate,
              nonAsphaltKmRate: r.sr.nonAsphaltKmRate,
              pumpyKmRate: r.sr.pumpyKmRate,
              kmAsphalt: r.fac?.kmAsphalt ?? 0,
              kmNonAsphalt: r.fac?.kmNonAsphalt ?? 0,
              kmPumpy: r.fac?.kmPumpy ?? 0,
            },
          });
        }
      } else if (effectiveSheet === 'waybills') {
        for (const r of waybillRows.filter((x) => rowKeys.includes(x.rowKey))) {
          newAdds.push({
            tempId: `new-waybills-dup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            sheet: 'waybills',
            anchorRowId: r.rowKey,
            position: 'below',
            data: {
              deliveryDate: r.row.deliveryDate,
              waybillNo: `${r.row.waybillNo}-CPY`,
              facilityId: r.row.facilityId,
              facilityName: r.facilityName,
              truckPlate: r.row.truckPlate,
              driverName: r.row.driverName,
              qtyLiters: r.row.qtyLiters,
              frcMgL: r.row.frcMgL ?? 0.35,
              tankerClean: r.row.tankerClean ?? true,
            },
          });
        }
      } else if (effectiveSheet === 'sources') {
        for (const r of waterSourceRows.filter((x) => rowKeys.includes(x.rowKey))) {
          newAdds.push({
            tempId: `new-sources-dup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
            sheet: 'sources',
            anchorRowId: r.rowKey,
            position: 'below',
            data: {
              code: `${r.ws.code}-CPY`,
              name: `${r.ws.name} (${t('wb.copyTag')})`,
              governorate: r.ws.governorate,
              authorityApprovalNo: r.ws.authorityApprovalNo ?? '',
              dailyCapacityM3: r.ws.dailyCapacityM3,
              costPerM3Usd: r.ws.costPerM3Usd,
            },
          });
        }
      }

      if (newAdds.length === 0) return;
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) => ({
          ...cur,
          pendingAdds: [...cur.pendingAdds, ...newAdds],
        })),
      );
      setSelectedRowKeys([]);
      setSaveNotice(t('wb.rowsDuplicatedOk', { count: String(newAdds.length) }));
    },
    [canAddRowsOnActiveSheet, effectiveSheet, budgetRows, subRateRows, waybillRows, waterSourceRows, t],
  );

  // Atomic Save (Ctrl+S): flushes focus, persists ALL 6 editable sheets + custom fields + deletes/restores to PostgreSQL
  const handleSaveAll = useCallback(async () => {
    if (dirtyCount === 0 || isWriteBlocked || isSaving) return;
    // Flush any focused input before reading draft state
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setIsSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      const budgetUpdates: Array<Record<string, unknown>> = [];
      const beneficiaryUpdates: Array<Record<string, unknown>> = [];
      const rateUpdates: Array<Record<string, unknown>> = [];
      const waybillUpdates: Array<Record<string, unknown>> = [];
      const waterSourceUpdates: Array<Record<string, unknown>> = [];

      // Existing Budget / Facility edits
      for (const [idStr, patch] of Object.entries(draft.facDrafts)) {
        const orig = workspace.facilities.find((f) => f.id === Number(idStr));
        const merged = { ...(orig ?? {}), ...patch } as HealthFacility;
        const editMode = draft.facilityEditModes?.[idStr] ?? 'rename_global';
        budgetUpdates.push({
          facility_id: Number(idStr),
          client_id: canEditVendorCells ? merged.clientId : undefined,
          facility_name: merged.name,
          facility_edit_mode: editMode,
          hub_destination: `${merged.hubFo} | ${merged.destination}`,
          lta_rate_id: merged.ltaRateId,
          monthly_liters: merged.monthlyLiters,
          duration_months: merged.durationMonths,
          ...(canEditVendorCells
            ? {
              km_asphalt: merged.kmAsphalt,
              km_non_asphalt: merged.kmNonAsphalt,
              km_pumpy: merged.kmPumpy,
            }
            : {}),
        });
        if (patch.facilityCode !== undefined || patch.name !== undefined) {
          beneficiaryUpdates.push({
            facility_id: Number(idStr),
            hf_code: merged.facilityCode,
            hf_name: merged.name,
            facility_edit_mode: editMode,
            hub_destination: `${merged.hubFo} | ${merged.destination}`,
            target_monthly_liters: merged.monthlyLiters,
            duration_months: merged.durationMonths,
          });
        }
      }

      // Existing Rate Card edits (including inline Subcontractor, HF, Liters, Months, KM, Rates!)
      for (const [idStr, patch] of Object.entries(draft.subRateDrafts)) {
        const orig = workspace.subcontractorRates.find((r) => r.id === Number(idStr));
        const origFac = orig ? workspace.facilities.find((f) => f.id === orig.facilityId) : undefined;
        const editMode = draft.facilityEditModes?.[`rc:${idStr}`] ?? 'rename_global';
        rateUpdates.push({
          id: Number(idStr),
          legacy_rate_id: Number(idStr),
          subcontractor_id: patch.subcontractorId ?? orig?.subcontractorId,
          facility_id: orig?.facilityId,
          facility_name: patch.facilityName ?? origFac?.name,
          facility_edit_mode: editMode,
          governorate_area: patch.governorateArea ?? orig?.governorate,
          assigned_monthly_liters: patch.assignedMonthlyLiters,
          duration_months: patch.durationMonths,
          water_rate_usd_m3: patch.waterCostM3,
          asphalt_rate_usd_km: patch.asphaltKmRate,
          non_asphalt_rate_usd_km: patch.nonAsphaltKmRate,
          pumpy_rate_usd_km: patch.pumpyKmRate,
          km_asphalt: patch.kmAsphalt,
          km_non_asphalt: patch.kmNonAsphalt,
          km_pumpy: patch.kmPumpy,
        });
      }

      // Daily Delivery Log 365 cell edits (including explicit 0 / clear!)
      const deliveryUpdates = Object.entries(draft.cellDrafts).map(([key, qty]) => {
        const [fidStr, isoDate] = key.split('|');
        return {
          facility_id: Number(fidStr),
          delivery_date: isoDate,
          qty_liters: qty,
          subcontractor_id: selectedSubcontractorId !== 'all' ? selectedSubcontractorId : undefined,
        };
      });

      // Existing Waybill edits
      for (const [wbKey, patch] of Object.entries(draft.waybillDrafts)) {
        if (wbKey.startsWith('new-')) continue;
        const orig = workspace.deliveries.find((d) => String(d.id) === wbKey);
        waybillUpdates.push({
          id: Number(wbKey),
          delivery_date: patch.deliveryDate ?? orig?.deliveryDate,
          waybill_dn_no: patch.waybillNo ?? orig?.waybillNo,
          facility_id: patch.facilityId ?? orig?.facilityId,
          facility_name: patch.facilityName,
          truck_plate: patch.truckPlate ?? orig?.truckPlate,
          driver_name_phone: patch.driverName ?? orig?.driverName,
          qty_delivered_liters: patch.qtyLiters ?? orig?.qtyLiters,
          frc_chlorine_mg_l: patch.frcMgL ?? orig?.frcMgL ?? orig?.frcChlorinePpm,
          tanker_clean: patch.tankerClean ?? orig?.tankerClean ?? true,
        });
      }

      // Existing Water Source edits
      for (const [wsId, patch] of Object.entries(draft.waterSourceDrafts)) {
        if (wsId.startsWith('new-')) continue;
        const orig = (workspace.waterSources ?? []).find((w) => w.id === wsId);
        waterSourceUpdates.push({
          id: wsId,
          code: patch.code ?? orig?.code,
          name: patch.name ?? orig?.name,
          governorate: patch.governorate ?? orig?.governorate,
          authority_approval_no: patch.authorityApprovalNo ?? orig?.authorityApprovalNo,
          daily_capacity_m3: patch.dailyCapacityM3 ?? orig?.dailyCapacityM3,
          ...(canEditVendorCells ? { cost_per_m3_usd: patch.costPerM3Usd ?? orig?.costPerM3Usd } : {}),
        });
      }

      // Staged New Rows across ALL 5 row-based editable sheets
      for (const add of draft.pendingAdds) {
        const d = add.data;
        if (add.sheet === 'budget') {
          budgetUpdates.push({
            client_id: d.clientId,
            facility_name: d.name,
            hub_destination: `${d.hubFo ?? 'Aden FO'} | ${d.destination ?? 'Aden'}`,
            lta_rate_id: d.ltaRateId,
            monthly_liters: d.monthlyLiters,
            duration_months: d.durationMonths,
            allow_duplicate: Boolean(d.allowDuplicate),
            ...(canEditVendorCells
              ? {
                km_asphalt: d.kmAsphalt ?? 0,
                km_non_asphalt: d.kmNonAsphalt ?? 0,
                km_pumpy: d.kmPumpy ?? 0,
              }
              : {}),
          });
        } else if (add.sheet === 'beneficiaries') {
          beneficiaryUpdates.push({
            client_id: d.clientId,
            hf_code: d.facilityCode,
            hf_name: d.name,
            governorate: d.destination ?? 'Aden',
            hub_destination: `${d.hubFo ?? 'Aden FO'} | ${d.destination ?? 'Aden'}`,
            target_monthly_liters: d.monthlyLiters,
            duration_months: d.durationMonths,
          });
        } else if (add.sheet === 'rate_card') {
          rateUpdates.push({
            subcontractor_id: d.subcontractorId,
            facility_id: d.facilityId,
            facility_name: d.facilityName,
            governorate_area: d.governorateArea ?? 'Aden',
            assigned_monthly_liters: d.assignedMonthlyLiters ?? 100000,
            duration_months: d.durationMonths ?? 3,
            water_rate_usd_m3: d.waterCostM3 ?? 0.75,
            asphalt_rate_usd_km: d.asphaltKmRate ?? 0.5,
            non_asphalt_rate_usd_km: d.nonAsphaltKmRate ?? 0.6,
            pumpy_rate_usd_km: d.pumpyKmRate ?? 0.75,
            km_asphalt: d.kmAsphalt ?? 0,
            km_non_asphalt: d.kmNonAsphalt ?? 0,
            km_pumpy: d.kmPumpy ?? 0,
            allow_duplicate: Boolean(d.allowDuplicate),
          });
        } else if (add.sheet === 'waybills') {
          waybillUpdates.push({
            delivery_date: d.deliveryDate,
            waybill_dn_no: d.waybillNo,
            facility_id: d.facilityId,
            facility_name: d.facilityName,
            subcontractor_id: d.subcontractorId,
            truck_plate: d.truckPlate ?? '',
            driver_name_phone: d.driverName ?? '',
            qty_delivered_liters: d.qtyLiters ?? 10000,
            frc_chlorine_mg_l: d.frcMgL ?? 0.35,
            tanker_clean: d.tankerClean ?? true,
          });
        } else if (add.sheet === 'sources') {
          waterSourceUpdates.push({
            code: d.code,
            name: d.name,
            governorate: d.governorate ?? 'Aden',
            authority_approval_no: d.authorityApprovalNo ?? '',
            daily_capacity_m3: d.dailyCapacityM3 ?? 0,
            cost_per_m3_usd: d.costPerM3Usd ?? 0,
          });
        }
      }

      // Custom JSONB field updates (for persisted rows)
      const customFieldUpdates = Object.entries(draft.customFieldDrafts)
        .filter(([rk]) => !rk.includes(':new-'))
        .map(([rk, values]) => {
          const [sheet_key, row_id] = rk.split(':');
          return { sheet_key, row_id, values };
        });

      // Soft-deletes & Restores across ALL entity types
      const softDeletes = [
        ...draft.pendingSoftDeletes.map((id) => ({
          entity_type: 'facility',
          entity_id: String(id),
          reason: 'Soft-deleted from Workbook Control Panel',
        })),
        ...draft.pendingEntityDeletes.map((d) => ({
          entity_type: toBackendEntityType(d.entityType),
          entity_id: d.entityId,
          reason: 'Soft-deleted from Workbook Control Panel',
        })),
      ];

      const ltaRateUpdates = [
        ...Object.entries(ltaRateDrafts).map(([idKey, patch]) => {
          const base = effectiveLtaRates.find((r) => String(r.id) === idKey);
          const hubFo = String(patch.hubFo ?? base?.hubFo ?? '').trim();
          const destination = String(patch.destination ?? base?.destination ?? '').trim();
          return {
            id: Number.isFinite(Number(idKey)) ? Number(idKey) : undefined,
            hub_fo: hubFo,
            destination,
            lookup_key: `${hubFo} | ${destination}`,
            water_cost_m3: Number(patch.waterCostM3 ?? base?.waterCostM3 ?? 1),
            asphalt_km_rate: Number(patch.asphaltKmRate ?? base?.asphaltKmRate ?? 0),
            non_asphalt_km_rate: Number(patch.nonAsphaltKmRate ?? base?.nonAsphaltKmRate ?? 0),
            pumpy_km_rate: Number(patch.pumpyKmRate ?? base?.pumpyKmRate ?? 0),
          };
        }),
        ...addedLtaRows
          .filter((r) => r.hubFo.trim() && r.destination.trim())
          .map((r) => ({
            hub_fo: r.hubFo.trim(),
            destination: r.destination.trim(),
            lookup_key: `${r.hubFo.trim()} | ${r.destination.trim()}`,
            water_cost_m3: Number(r.waterCostM3 || 0),
            asphalt_km_rate: Number(r.asphaltKmRate || 0),
            non_asphalt_km_rate: Number(r.nonAsphaltKmRate || 0),
            pumpy_km_rate: Number(r.pumpyKmRate || 0),
          })),
      ];

      for (const delId of ltaSoftDeleteIds) {
        softDeletes.push({
          entity_type: 'lta_rate',
          entity_id: String(delId),
          reason: 'Soft-deleted unlocked LTA reference rate',
        });
      }

      const restores = [
        ...draft.pendingRestores.map((id) => ({
          entity_type: 'facility',
          entity_id: String(id),
        })),
        ...draft.pendingEntityRestores.map((r) => ({
          entity_type: toBackendEntityType(r.entityType),
          entity_id: r.entityId,
        })),
      ];

      // Persist atomically to backend PostgreSQL with strict 20s AbortController timeout & guaranteed finally reset!
      const controller = new AbortController();
      saveAbortRef.current = controller;
      setSaveErrorRequestId(null);
      setErrorJumpCell(null);

      await executeWithAbortTimeout(
        async (signal) => {
          const res = await fetch('/api/workbook/batch-save', {
            method: 'POST',
            credentials: 'include',
            signal,
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey('/api/workbook/batch-save'),
            },
            body: JSON.stringify({
              unlock_reference_rates: Boolean(
                isAdmin && ltaUnlocked && (ltaRateUpdates.length > 0 || ltaSoftDeleteIds.length > 0),
              ),
              lta_rate_updates: ltaRateUpdates,
              budget_updates: budgetUpdates,
              rate_updates: rateUpdates,
              delivery_updates: deliveryUpdates,
              waybill_updates: waybillUpdates,
              beneficiary_updates: beneficiaryUpdates,
              water_source_updates: waterSourceUpdates,
              custom_field_updates: customFieldUpdates,
              soft_deletes: softDeletes,
              restores,
            }),
          });
          if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            const reqId = res.headers.get('x-request-id') || (errJson as { request_id?: string }).request_id || null;
            if (reqId) setSaveErrorRequestId(reqId);
            const detail = String((errJson as { detail?: string }).detail || `HTTP ${res.status}`);
            if (detail.toLowerCase().includes('period') || detail.toLowerCase().includes('delivery')) {
              setErrorJumpCell({ sheet: 'daily_log', label: detail });
            } else if (detail.toLowerCase().includes('waybill')) {
              setErrorJumpCell({ sheet: 'waybills', label: detail });
            }
            if (res.status !== 401) {
              throw new Error(detail);
            }
          }
        },
        {
          timeoutMs: 20000,
          externalController: controller,
        },
      );

      // Apply immediate local state updates so UI reflects changes before next hydration completes
      for (const [idStr, patch] of Object.entries(draft.facDrafts)) {
        onUpdateFacility(Number(idStr), patch);
      }
      for (const id of draft.pendingSoftDeletes) {
        onUpdateFacility(id, { isActive: false });
      }
      for (const id of draft.pendingRestores) {
        onUpdateFacility(id, { isActive: true });
      }
      if (onAddFacility) {
        for (const add of draft.pendingAdds) {
          if (add.sheet === 'budget' || add.sheet === 'beneficiaries') {
            const d = add.data;
            onAddFacility({
              clientId: String(d.clientId ?? workspace.clients[0]?.clientId ?? ''),
              facilityCode: String(d.facilityCode ?? ''),
              name: String(d.name ?? ''),
              hubFo: String(d.hubFo ?? effectiveLtaRates[0]?.hubFo ?? ''),
              destination: String(d.destination ?? effectiveLtaRates[0]?.destination ?? ''),
              ltaRateId: Number(d.ltaRateId ?? effectiveLtaRates[0]?.id ?? 0),
              monthlyLiters: Number(d.monthlyLiters ?? 100000),
              durationMonths: Number(d.durationMonths ?? 3),
              kmAsphalt: Number(d.kmAsphalt ?? 0),
              kmNonAsphalt: Number(d.kmNonAsphalt ?? 0),
              kmPumpy: Number(d.kmPumpy ?? 0),
              isActive: true,
            });
          }
        }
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
      setLtaRateDrafts({});
      setAddedLtaRows([]);
      setLtaSoftDeleteIds([]);
      setHasRescuedDraft(false);
      try { localStorage.removeItem(draftRescueKey); } catch { /* ignore */ }
      setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      setSaveNotice(t('wb.savedOk'));
      notifyWorkspaceMutated(
        ['all', 'facilities', 'budget_lines', 'rate_lines', 'deliveries', 'waybills', 'beneficiaries', 'water_sources'],
        'WorkbookWorkspace',
      );
      void refreshLiveLtaRates();
      onRefreshWorkspace?.();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : t('feedback.error'));
    } finally {
      saveAbortRef.current = null;
      setIsSaving(false);
    }
  }, [
    dirtyCount,
    isWriteBlocked,
    isSaving,
    draft,
    draftRescueKey,
    workspace.facilities,
    workspace.clients,
    workspace.subcontractors,
    workspace.subcontractorRates,
    workspace.deliveries,
    workspace.waterSources,
    canEditVendorCells,
    selectedSubcontractorId,
    isAdmin,
    ltaUnlocked,
    ltaRateDrafts,
    addedLtaRows,
    ltaSoftDeleteIds,
    effectiveLtaRates,
    refreshLiveLtaRates,
    onAddFacility,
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

  // Universal Fill Down: works across selected rows OR all visible rows below active row on ALL 6 editable sheets!
  function handleFillDownSelected() {
    if (!canEditActiveSheet) return;
    // If active cell has a target, fill down that exact column across selected rows or all rows below
    if (activeCell.target && activeCell.editable) {
      let orderedKeys: string[] = [];
      if (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') {
        orderedKeys = budgetRows.filter((r) => !r.isDeleted).map((r) => r.fac.rowKey);
      } else if (effectiveSheet === 'rate_card') {
        orderedKeys = subRateRows.filter((r) => !r.isDeleted).map((r) => r.rowKey);
      } else if (effectiveSheet === 'daily_log') {
        orderedKeys = activeBudgetRows.map((r) => r.fac.rowKey);
      } else if (effectiveSheet === 'waybills') {
        orderedKeys = waybillRows.filter((r) => !r.isDeleted && !r.isSignedLocked).map((r) => r.rowKey);
      } else if (effectiveSheet === 'sources') {
        orderedKeys = waterSourceRows.filter((r) => !r.isDeleted).map((r) => r.rowKey);
      }
      const srcIdx = orderedKeys.indexOf(activeCell.target.rowId);
      const targetRowIds =
        selectedRowKeys.length >= 2
          ? orderedKeys.filter((k) => selectedRowKeys.includes(k) && k !== activeCell.target!.rowId)
          : srcIdx >= 0
            ? orderedKeys.slice(srcIdx + 1)
            : [];
      if (targetRowIds.length > 0) {
        const lockedHit = targetRowIds
          .map((rid) => isTargetLocked(workbookLocks, { ...activeCell.target!, rowId: rid }))
          .find(Boolean);
        if (lockedHit) {
          reportLockedBlock(lockedHit);
          return;
        }
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applyFillDownColumnToDraft(cur, activeCell.target!, activeCell.displayValue, targetRowIds, editPerms, workbookLocks),
          ),
        );
        setSaveNotice(t('wb.fillDownOk', { count: String(targetRowIds.length) }));
        return;
      }
    }
    // Fallback multi-row facility Fill Down on Budget Breakdown
    if ((effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') && selectedRowKeys.length >= 2) {
      const orderedFacs = budgetRows.map((r) => r.fac);
      const numIds = selectedRowKeys.map(Number).filter(Number.isFinite);
      setHistory((prev) =>
        pushSpreadsheetDraft(prev, (cur) =>
          applyFillDownToDraft(cur, orderedFacs, numIds, canEditVendorCells),
        ),
      );
      setSaveNotice(t('wb.fillDownOk', { count: String(numIds.length - 1) }));
    }
  }

  // Copy (Ctrl+C): Copies active cell OR multi-cell selection as Excel/Sheets-compatible TSV across ALL 10 sheets!
  const handleCopyActive = useCallback(() => {
    let text = activeCell.displayValue || '';
    if (selectedCells.length > 1) {
      const byRow = new Map<number, SelectedCellEntry[]>();
      for (const c of selectedCells) {
        const list = byRow.get(c.rowIdx) ?? [];
        list.push(c);
        byRow.set(c.rowIdx, list);
      }
      const sortedRows = Array.from(byRow.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, cells]) =>
          cells.sort((a, b) => a.colIdx - b.colIdx).map((c) => String(c.value ?? '')),
        );
      text = serializeSelectionToTsv(sortedRows);
    }
    setInternalClipboard(text);
    navigator.clipboard?.writeText(text).catch(() => { });
  }, [activeCell.displayValue, selectedCells]);

  // Clear / Clean: Clears active editable cell(s) across ALL 6 editable sheets + custom columns (never clears locked/formula cells)
  const handleClearActive = useCallback(() => {
    if (!canEditActiveSheet) return;
    const targets: UniversalCellTarget[] = [];
    for (const c of selectedCells) {
      if (c.target && !c.target.readOnly) targets.push(c.target);
    }
    if (targets.length === 0 && activeCell.target && activeCell.editable) {
      targets.push(activeCell.target);
    }
    if (targets.length === 0) return;
    const lockedHit = targets.map((tgt) => isTargetLocked(workbookLocks, tgt)).find(Boolean);
    if (lockedHit) {
      reportLockedBlock(lockedHit);
      return;
    }
    setSaveNotice(null);
    setSaveError(null);
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => applyClearCellsToDraft(cur, targets, editPerms, workbookLocks)),
    );
    const clearedDisplay =
      targets[0].sheet === 'daily_log' ? '0' : targets[0].field === 'durationMonths' ? '1' : '';
    setFxInputValue(clearedDisplay);
  }, [canEditActiveSheet, selectedCells, activeCell, editPerms, workbookLocks, reportLockedBlock]);

  // Cut (Ctrl+X): Copies + clears editable source cell(s) in 1 Undo step!
  const handleCutActive = useCallback(() => {
    handleCopyActive();
    handleClearActive();
  }, [handleCopyActive, handleClearActive]);

  // Universal Paste helper (supports single cell AND multi-row × multi-column TSV across ALL 6 editable sheets!)
  const applyPastedText = useCallback(
    (txt: string, override?: { sheet: EditableSheetKind; rowIdx: number; field: string; dateIdx?: number; target?: UniversalCellTarget }) => {
      if (!txt || !canEditActiveSheet) return;
      const sheet = override?.sheet ?? (activeCell.target?.sheet as EditableSheetKind | undefined);
      const rowIdx = override?.rowIdx ?? activeCell.rowIdx ?? 0;
      const field = override?.field ?? activeCell.target?.field ?? '';
      const target = override?.target ?? activeCell.target;
      if (!sheet) return;

      setSaveNotice(null);
      setSaveError(null);

      // Single-cell custom field or non-tabular single value paste
      if (target?.isCustom || (!txt.includes('\t') && !txt.includes('\n') && target)) {
        if (!target) return;
        const hitLock = isTargetLocked(workbookLocks, target);
        if (hitLock) {
          reportLockedBlock(hitLock);
          return;
        }
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applySetCellValueToDraft(cur, target, txt.trim(), editPerms, workbookLocks),
          ),
        );
        return;
      }

      if (activeSheetLock) {
        reportLockedBlock(activeSheetLock);
        return;
      }

      if (sheet === 'budget' || sheet === 'beneficiaries') {
        const orderedFacs = budgetRows.map((r) => r.fac);
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applyTsvPasteToDraft(cur, orderedFacs, rowIdx, field as EditableBudgetField, txt, {
              canEditClient: canEditClientCells,
              canEditVendor: canEditVendorCells,
              locks: workbookLocks,
            }),
          ),
        );
      } else if (sheet === 'daily_log') {
        const orderedFacIds = activeBudgetRows.map((r) => r.fac.id);
        const visibleIsoDates = visibleDays.map((d) => d.isoDate);
        const dIdx = override?.dateIdx ?? activeCell.dateIdx ?? 0;
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applyTsvPasteToDailyLog(cur, orderedFacIds, visibleIsoDates, rowIdx, dIdx, txt, canEditDailyCells, workbookLocks),
          ),
        );
      } else if (sheet === 'rate_card') {
        const orderedRates = subRateRows.map((r) => ({ id: r.sr.id }));
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applyTsvPasteToRateCard(cur, orderedRates, rowIdx, field as EditableRateCardField, txt, canEditVendorCells, workbookLocks),
          ),
        );
      } else if (sheet === 'waybills') {
        const orderedWb = waybillRows.map((r) => ({
          id: r.row.id,
          podSigned: r.isSignedLocked,
          rowKey: r.rowKey,
        }));
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applyTsvPasteToWaybills(cur, orderedWb, rowIdx, field as EditableWaybillField, txt, canEditWaybillCells),
          ),
        );
      } else if (sheet === 'sources') {
        const orderedSrc = waterSourceRows.map((r) => ({ id: r.ws.id }));
        setHistory((prev) =>
          pushSpreadsheetDraft(prev, (cur) =>
            applyTsvPasteToWaterSources(cur, orderedSrc, rowIdx, field as EditableWaterSourceField, txt, {
              canEditSource: canEditSourceCells,
              canEditVendor: canEditVendorCells,
            }),
          ),
        );
      }
    },
    [
      canEditActiveSheet,
      activeCell,
      editPerms,
      budgetRows,
      activeBudgetRows,
      visibleDays,
      subRateRows,
      waybillRows,
      waterSourceRows,
      canEditClientCells,
      canEditVendorCells,
      canEditDailyCells,
      canEditWaybillCells,
      canEditSourceCells,
    ],
  );

  async function handlePasteButton() {
    if (!canEditActiveSheet) return;
    let txt = internalClipboard;
    try {
      const clip = await navigator.clipboard?.readText();
      if (clip) txt = clip;
    } catch { /* fallback to internalClipboard */ }
    applyPastedText(txt);
  }

  function handleMultiCellPaste(
    e: ClipboardEvent<HTMLInputElement>,
    startRowIdx: number,
    startField: EditableBudgetField,
  ) {
    const raw = e.clipboardData.getData('text/plain');
    if (!raw || (!raw.includes('\t') && !raw.includes('\n'))) return;
    e.preventDefault();
    applyPastedText(raw, {
      sheet: effectiveSheet === 'beneficiaries' ? 'beneficiaries' : 'budget',
      rowIdx: startRowIdx,
      field: startField,
    });
  }

  // Searchable editable cells across the ACTIVE sheet (powers Find Next, Replace, Replace All on ALL 6 editable sheets!)
  const searchableSheetCells = useMemo<SearchableSheetCell[]>(() => {
    const cells: SearchableSheetCell[] = [];
    const sk = sheetToBackendKey(effectiveSheet);
    if (effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') {
      for (const r of budgetRows) {
        if (r.isDeleted) continue;
        cells.push({
          address: `B${r.excelRow}`,
          value: r.fac.name,
          target: { sheet: effectiveSheet, rowId: r.fac.rowKey, field: 'name' },
        });
        if (r.fac.facilityCode) {
          cells.push({
            address: `A${r.excelRow}`,
            value: r.fac.facilityCode,
            target: { sheet: effectiveSheet, rowId: r.fac.rowKey, field: 'facilityCode' },
          });
        }
        for (const c of activeSheetCustomCols) {
          cells.push({
            address: `${c.label}@R${r.excelRow}`,
            value: getCustomFieldValue(sk, r.fac.rowKey, c.column_key),
            target: { sheet: effectiveSheet, rowId: r.fac.rowKey, field: c.column_key, isCustom: true, sheetKey: sk },
          });
        }
      }
    } else if (effectiveSheet === 'rate_card') {
      for (const r of subRateRows) {
        if (r.isDeleted) continue;
        for (const fld of ['waterCostM3', 'asphaltKmRate', 'nonAsphaltKmRate', 'pumpyKmRate'] as const) {
          cells.push({
            address: `${fld}@R${r.excelRow}`,
            value: String(r.sr[fld]),
            target: { sheet: 'rate_card', rowId: r.rowKey, field: fld },
          });
        }
        for (const c of activeSheetCustomCols) {
          cells.push({
            address: `${c.label}@R${r.excelRow}`,
            value: getCustomFieldValue(sk, r.rowKey, c.column_key),
            target: { sheet: 'rate_card', rowId: r.rowKey, field: c.column_key, isCustom: true, sheetKey: sk },
          });
        }
      }
    } else if (effectiveSheet === 'daily_log') {
      for (const r of activeBudgetRows) {
        for (const d of visibleDays) {
          const val = deliveryMap.get(`${r.fac.id}|${d.isoDate}`) ?? 0;
          if (val > 0) {
            cells.push({
              address: `${d.isoDate}@R${r.excelRow}`,
              value: String(val),
              target: { sheet: 'daily_log', rowId: r.fac.rowKey, field: d.isoDate, isoDate: d.isoDate },
            });
          }
        }
      }
    } else if (effectiveSheet === 'waybills') {
      for (const r of waybillRows) {
        if (r.isDeleted || r.isSignedLocked) continue;
        for (const fld of ['waybillNo', 'truckPlate', 'driverName'] as const) {
          cells.push({
            address: `${fld}@${r.rowKey}`,
            value: String(r.row[fld] ?? ''),
            target: { sheet: 'waybills', rowId: r.rowKey, field: fld },
          });
        }
      }
    } else if (effectiveSheet === 'sources') {
      for (const r of waterSourceRows) {
        if (r.isDeleted) continue;
        for (const fld of ['code', 'name', 'governorate', 'authorityApprovalNo'] as EditableWaterSourceField[]) {
          cells.push({
            address: `${fld}@${r.ws.code}`,
            value: String(r.ws[fld] ?? ''),
            target: { sheet: 'sources', rowId: r.rowKey, field: fld },
          });
        }
      }
    }
    return cells;
  }, [effectiveSheet, budgetRows, subRateRows, activeBudgetRows, visibleDays, deliveryMap, waybillRows, waterSourceRows, activeSheetCustomCols, getCustomFieldValue]);

  const findMatches = useMemo(
    () => findMatchingCells(searchableSheetCells, findText),
    [searchableSheetCells, findText],
  );

  function handleFindNext() {
    if (findMatches.length === 0) return;
    const nextIdx = (findMatchIdx + 1) % findMatches.length;
    setFindMatchIdx(nextIdx);
    const m = findMatches[nextIdx];
    setActiveCell({
      address: m.address,
      owner: 'client',
      formula: m.value,
      displayValue: m.value,
      editable: true,
      target: m.target,
    });
    setFxInputValue(m.value);
  }

  function handleReplaceOne() {
    if (!canEditActiveSheet || findMatches.length === 0) return;
    const safeIdx = findMatchIdx % findMatches.length;
    const hitLock = isTargetLocked(workbookLocks, findMatches[safeIdx].target);
    if (hitLock) {
      reportLockedBlock(hitLock);
      return;
    }
    let countReplaced = 0;
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => {
        const res = applyReplaceMatchesToDraft(cur, findMatches, findText, replaceText, editPerms, safeIdx, workbookLocks);
        countReplaced = res.replacements;
        return res.draft;
      }),
    );
    setSaveNotice(t('wb.ribbon.replacedOk', { count: String(countReplaced) }));
  }

  function handleReplaceAll() {
    if (!canEditActiveSheet || !findText.trim()) return;
    if (activeSheetLock) {
      reportLockedBlock(activeSheetLock);
      return;
    }
    let countReplaced = 0;
    setHistory((prev) =>
      pushSpreadsheetDraft(prev, (cur) => {
        const res = applyReplaceMatchesToDraft(cur, findMatches, findText, replaceText, editPerms, undefined, workbookLocks);
        countReplaced = res.replacements;
        return res.draft;
      }),
    );
    setSaveNotice(t('wb.ribbon.replacedOk', { count: String(countReplaced) }));
  }

  // Global spreadsheet keyboard shortcuts: Ctrl+S, Ctrl+Z, Ctrl+Y, Ctrl+X, Ctrl+C, Ctrl+V, Ctrl+D, Ctrl+H, Delete, Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const targetEl = e.target as HTMLElement | null;
      const inInput = targetEl?.tagName === 'INPUT' || targetEl?.tagName === 'TEXTAREA' || targetEl?.tagName === 'SELECT';

      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSaveAll();
      } else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (!inInput) {
          e.preventDefault();
          setHistory((prev) => undoSpreadsheetHistory(prev));
        }
      } else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        if (!inInput) {
          e.preventDefault();
          setHistory((prev) => redoSpreadsheetHistory(prev));
        }
      } else if (mod && e.key.toLowerCase() === 'x' && !inInput) {
        e.preventDefault();
        handleCutActive();
      } else if (mod && e.key.toLowerCase() === 'c' && !inInput) {
        e.preventDefault();
        handleCopyActive();
      } else if (mod && e.key.toLowerCase() === 'd' && selectedRowKeys.length > 0 && canAddRowsOnActiveSheet) {
        e.preventDefault();
        handleDuplicateRows(selectedRowKeys);
      } else if (mod && e.key.toLowerCase() === 'h' && canEditActiveSheet) {
        e.preventDefault();
        setShowFindReplace((v) => !v);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && !inInput && canEditActiveSheet) {
        e.preventDefault();
        handleClearActive();
      } else if (e.key === 'Escape') {
        setContextMenu(null);
        setShowFindReplace(false);
        if (isFullscreen) setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleSaveAll,
    handleCutActive,
    handleCopyActive,
    handleClearActive,
    handleDuplicateRows,
    selectedRowKeys,
    canAddRowsOnActiveSheet,
    canEditActiveSheet,
    isFullscreen,
  ]);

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

  async function handleRenameCustomColumn(col: CustomColumnDef) {
    const nextLabel = window.prompt(t('wb.ribbon.renameCol'), col.label)?.trim();
    if (!nextLabel || nextLabel === col.label) return;
    setCustomCols((prev) => prev.map((c) => (c.id === col.id ? { ...c, label: nextLabel } : c)));
    if (!col.id.startsWith('local-')) {
      try {
        await fetch(`/api/workbook/custom-columns/${encodeURIComponent(col.id)}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          body: JSON.stringify({ label: nextLabel }),
        });
      } catch { /* keep local update */ }
    }
  }

  async function openRowHistory(id: string, name: string, entityType = 'budget_line') {
    setHistoryRow({ id, entityType, name });
    setHistoryItems([]);
    if (!id.startsWith('new-')) {
      try {
        const res = await fetch(`/api/workbooks/entities/${encodeURIComponent(entityType)}/${encodeURIComponent(id)}/history`, {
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
    }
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

  function toggleSelectRow(rowKey: string) {
    setSelectedRowKeys((prev) =>
      prev.includes(rowKey) ? prev.filter((x) => x !== rowKey) : [...prev, rowKey],
    );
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
    ? 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed'
    : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed';

  const ownerBadgeLabel =
    activeCell.owner === 'client'
      ? t('wb.legendWho')
      : activeCell.owner === 'vendor'
        ? t('wb.legendWac')
        : activeCell.owner === 'locked'
          ? t('wb.legendLocked')
          : t('wb.legendAuto');

  const isCellSelected = (key: string) => selectedCells.some((c) => c.key === key);
  const readOnlyTooltip = t('wb.ribbon.readOnlySheet');

  return (
    <div
      dir={dir}
      className={`${isFullscreen ? 'fixed inset-0 z-50 rounded-none overflow-y-auto' : 'rounded-xl overflow-hidden'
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
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded font-semibold text-xs transition-colors ${dirtyCount > 0
              ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm'
              : crispLight
                ? 'bg-slate-200 text-slate-500 cursor-default'
                : 'bg-slate-800 text-slate-400 cursor-default'
              }`}
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSaving ? t('wb.ribbon.saving') : t('wb.saveAll')}</span>
          </button>

          {/* Live Persistence Status Badge + Cancel In-Flight Save */}
          <span
            className={`px-2 py-1 rounded text-[11px] font-semibold whitespace-nowrap ${isSaving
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

          {isSaving && (
            <button
              type="button"
              onClick={() => {
                saveAbortRef.current?.abort();
                setIsSaving(false);
              }}
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded border border-red-400 bg-red-50 text-red-700 hover:bg-red-100 text-xs font-medium"
            >
              <X className="w-3.5 h-3.5" />
              {t('common.cancel')}
            </button>
          )}

          {dirtyCount > 0 && !isSaving && (
            <button
              type="button"
              onClick={() => {
                setHistory(resetSpreadsheetHistory());
                setLtaRateDrafts({});
                setAddedLtaRows([]);
                setLtaSoftDeleteIds([]);
                setSaveError(null);
                setSaveErrorRequestId(null);
                setSaveNotice(null);
                try { localStorage.removeItem(draftRescueKey); } catch { /* ignore */ }
              }}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border text-xs ${ribbonBtn}`}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {t('wb.discard')}
            </button>
          )}

          {effectiveSheet === 'lta' && isAdmin && !isWriteBlocked && (
            <>
              <button
                type="button"
                onClick={() => {
                  setLtaUnlocked((v) => {
                    const next = !v;
                    if (!next) {
                      setLtaRateDrafts({});
                      setAddedLtaRows([]);
                      setLtaSoftDeleteIds([]);
                    }
                    return next;
                  });
                }}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border text-xs font-semibold transition-colors ${
                  ltaUnlocked
                    ? 'border-amber-500 bg-amber-500 text-white hover:bg-amber-600'
                    : 'border-amber-400 bg-amber-50 text-amber-900 hover:bg-amber-100'
                }`}
              >
                {ltaUnlocked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                <span>{ltaUnlocked ? t('wb.lta.lockBtn') : t('wb.lta.unlockBtn')}</span>
              </button>
              {ltaUnlocked && (
                <button
                  type="button"
                  onClick={() =>
                    setAddedLtaRows((prev) => [
                      ...prev,
                      {
                        id: `new-lta-${Date.now()}-${prev.length}`,
                        hubFo: 'Aden FO',
                        destination: '',
                        lookupKey: '',
                        waterCostM3: 1.0,
                        asphaltKmRate: 0.7,
                        nonAsphaltKmRate: 0.8,
                        pumpyKmRate: 0.95,
                        isNew: true,
                      },
                    ])
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('wb.lta.addDestination')}</span>
                </button>
              )}
            </>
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
              saveAbortRef.current?.abort();
              setIsSaving(false);
              setSaveError(null);
              setSaveErrorRequestId(null);
              setHistory(resetSpreadsheetHistory());
              setLtaRateDrafts({});
              setAddedLtaRows([]);
              setLtaSoftDeleteIds([]);
              try { localStorage.removeItem(draftRescueKey); } catch { /* ignore */ }
              void refreshLiveLtaRates();
              onRefreshWorkspace?.();
              setLastSyncedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
              setSaveNotice(t('wb.ribbon.forceResyncOk'));
            }}
            title={t('wb.ribbon.forceResync')}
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

        {/* Group 3: Clipboard (Cut, Copy, Paste, Clear) */}
        <div className={`flex items-center gap-1 pe-2 border-e ${gridBorder}`}>
          <button
            type="button"
            disabled={!canEditActiveSheet}
            onClick={handleCutActive}
            title={canEditActiveSheet ? `${t('wb.ribbon.cut')} (Ctrl+X)` : readOnlyTooltip}
            className={`p-1.5 rounded border ${ribbonBtn}`}
          >
            <Scissors className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopyActive}
            title={`${t('wb.ribbon.copy')} (Ctrl+C)`}
            className={`p-1.5 rounded border ${ribbonBtn}`}
          >
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={!canEditActiveSheet}
            onClick={() => void handlePasteButton()}
            title={canEditActiveSheet ? `${t('wb.ribbon.paste')} (Ctrl+V)` : readOnlyTooltip}
            className={`p-1.5 rounded border ${ribbonBtn}`}
          >
            <ClipboardPaste className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={!canEditActiveSheet}
            onClick={handleClearActive}
            title={canEditActiveSheet ? `${t('wb.ribbon.clear')} (Delete)` : readOnlyTooltip}
            className={`p-1.5 rounded border ${ribbonBtn}`}
          >
            <Eraser className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Group 4: Rows, Add Data (Custom Row / Import / Paste Rows), Locks & Columns */}
        <div className={`flex flex-wrap items-center gap-1 pe-2 border-e ${gridBorder}`}>
          <div className="relative">
            <div className="inline-flex rounded overflow-hidden">
              <button
                type="button"
                disabled={!canAddRowsOnActiveSheet || Boolean(activeSheetLock)}
                onClick={() => openCustomAddModal()}
                title={canAddRowsOnActiveSheet ? t('wb.addModal.customRowBtn') : readOnlyTooltip}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#1B54B2] hover:bg-[#174899] text-white font-medium disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Plus className="w-3.5 h-3.5" />
                {t('wb.tool.addRow')}
              </button>
              <button
                type="button"
                disabled={!canAddRowsOnActiveSheet}
                aria-expanded={addMenuOpen}
                aria-label={t('wb.addModal.menuLabel')}
                onClick={() => setAddMenuOpen((v) => !v)}
                className="px-1.5 py-1.5 bg-[#154492] hover:bg-[#103777] text-white border-s border-white/20 disabled:opacity-40"
              >
                ▾
              </button>
            </div>
            {addMenuOpen && (
              <div
                role="menu"
                className="absolute start-0 mt-1 z-50 w-60 rounded-lg border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl p-1.5 space-y-1 text-xs text-start"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => openCustomAddModal()}
                  className="w-full px-2.5 py-2 rounded hover:bg-slate-800 flex items-center gap-2 font-medium"
                >
                  <Plus className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span>{t('wb.addModal.customRowBtn')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddMenuOpen(false);
                    const sheetMeta = WORKBOOK_SHEETS.find((s) => s.id === effectiveSheet);
                    const label = sheetMeta ? t(sheetMeta.labelKey) : effectiveSheet;
                    if (onOpenImport) onOpenImport(label);
                    else onOpenSyncHub?.();
                  }}
                  className="w-full px-2.5 py-2 rounded hover:bg-emerald-950/60 text-emerald-300 flex items-center gap-2 font-medium"
                >
                  <Upload className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('actionBar.importCsvXlsx')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddMenuOpen(false);
                    setPasteRowsOpen(true);
                  }}
                  className="w-full px-2.5 py-2 rounded hover:bg-slate-800 text-slate-200 flex items-center gap-2"
                >
                  <ClipboardPaste className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span>{t('wb.addModal.pasteNewRowsBtn')}</span>
                </button>
              </div>
            )}
          </div>
          {isAdmin && !isReadOnlySheet && !isWriteBlocked && (
            <div className="relative">
              <button
                type="button"
                disabled={lockBusy}
                aria-expanded={lockMenuOpen}
                onClick={() => setLockMenuOpen((v) => !v)}
                title={t('wb.lock.menuTitle')}
                className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border font-medium ${
                  activeSheetLock
                    ? 'border-amber-500 bg-amber-100 text-amber-900'
                    : workbookLocks.some((l) => l.sheet_key === sheetToBackendKey(effectiveSheet))
                      ? 'border-amber-400/80 bg-amber-50 text-amber-900'
                      : ribbonBtn
                }`}
              >
                {activeSheetLock ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                <span className="hidden xl:inline">{t('wb.lock.btn')}</span>
                {workbookLocks.filter((l) => l.sheet_key === sheetToBackendKey(effectiveSheet)).length > 0 && (
                  <span className="px-1 rounded bg-amber-500/20 text-[10px] font-bold tabular-nums">
                    {workbookLocks.filter((l) => l.sheet_key === sheetToBackendKey(effectiveSheet)).length}
                  </span>
                )}
              </button>
              {lockMenuOpen && (
                <div
                  role="menu"
                  className="absolute start-0 mt-1 z-50 w-64 rounded-lg border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl p-1.5 space-y-1 text-xs text-start"
                >
                  <div className="px-2.5 py-1 border-b border-slate-800 text-[11px] font-semibold text-slate-300 flex items-center justify-between">
                    <span>{t('wb.lock.menuTitle')}</span>
                    <button type="button" onClick={() => setLockMenuOpen(false)} className="text-slate-400 hover:text-white">
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={!activeCell.target}
                    onClick={() => {
                      const targets = selectedCells.filter((c) => c.target).map((c) => c.target!);
                      if (targets.length === 0 && activeCell.target) targets.push(activeCell.target);
                      const sk = sheetToBackendKey(effectiveSheet);
                      const lockedIds = targets
                        .map((tgt) => isTargetLocked(workbookLocks, tgt))
                        .filter((x): x is WorkbookCellLock => x !== null && x.lock_scope === 'cell')
                        .map((x) => x.id);
                      if (lockedIds.length > 0) {
                        void handleUnlockTargets({ lock_ids: lockedIds });
                      } else {
                        void handleLockTargets(
                          targets.map((tgt) => ({
                            sheet_key: sk,
                            lock_scope: 'cell',
                            row_id: tgt.rowId,
                            col_key: normalizeColKeyForLocks(tgt.isoDate || tgt.field),
                            reason: t('wb.lock.defaultReason'),
                          })),
                        );
                      }
                    }}
                    className="w-full px-2.5 py-1.5 rounded hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2"
                  >
                    <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span>{t('wb.lock.toggleCell')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={selectedRowKeys.length === 0 && !activeCell.target?.rowId}
                    onClick={() => {
                      const sk = sheetToBackendKey(effectiveSheet);
                      const rowIds = selectedRowKeys.length > 0 ? selectedRowKeys : activeCell.target?.rowId ? [activeCell.target.rowId] : [];
                      const existingRowLocks = workbookLocks.filter(
                        (l) => l.sheet_key === sk && l.lock_scope === 'row' && rowIds.includes(l.row_id),
                      );
                      if (existingRowLocks.length > 0) {
                        void handleUnlockTargets({ lock_ids: existingRowLocks.map((l) => l.id) });
                      } else {
                        void handleLockTargets(
                          rowIds.map((rid) => ({
                            sheet_key: sk,
                            lock_scope: 'row',
                            row_id: rid,
                            reason: t('wb.lock.defaultReason'),
                          })),
                        );
                      }
                    }}
                    className="w-full px-2.5 py-1.5 rounded hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2"
                  >
                    <Lock className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                    <span>{t('wb.lock.toggleRow')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!activeCell.target?.field}
                    onClick={() => {
                      const sk = sheetToBackendKey(effectiveSheet);
                      const colKey = normalizeColKeyForLocks(activeCell.target?.isoDate || activeCell.target?.field || '');
                      const existingColLock = workbookLocks.find(
                        (l) => l.sheet_key === sk && l.lock_scope === 'column' && l.col_key === colKey,
                      );
                      if (existingColLock) {
                        void handleUnlockTargets({ lock_ids: [existingColLock.id] });
                      } else {
                        void handleLockTargets([
                          { sheet_key: sk, lock_scope: 'column', col_key: colKey, reason: t('wb.lock.defaultReason') },
                        ]);
                      }
                    }}
                    className="w-full px-2.5 py-1.5 rounded hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2"
                  >
                    <Lock className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                    <span>{t('wb.lock.toggleColumn')}</span>
                  </button>
                  <div className="border-t border-slate-800 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        const sk = sheetToBackendKey(effectiveSheet);
                        if (activeSheetLock) {
                          void handleUnlockTargets({ lock_ids: [activeSheetLock.id] });
                        } else {
                          void handleLockTargets([
                            { sheet_key: sk, lock_scope: 'sheet', reason: t('wb.lock.sheetProtectedReason') },
                          ]);
                        }
                      }}
                      className={`w-full px-2.5 py-1.5 rounded font-semibold flex items-center gap-2 ${
                        activeSheetLock
                          ? 'bg-emerald-950/60 text-emerald-300 hover:bg-emerald-900/60'
                          : 'bg-amber-950/60 text-amber-300 hover:bg-amber-900/60'
                      }`}
                    >
                      {activeSheetLock ? <Unlock className="w-3.5 h-3.5 shrink-0" /> : <ShieldAlert className="w-3.5 h-3.5 shrink-0" />}
                      <span>{activeSheetLock ? t('wb.lock.unprotectSheet') : t('wb.lock.protectSheet')}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {selectedRowKeys.length > 0 && canAddRowsOnActiveSheet && (
            <button
              type="button"
              onClick={() => handleDuplicateRows(selectedRowKeys)}
              title="Ctrl+D"
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
            >
              <Copy className="w-3.5 h-3.5" />
              {t('wb.tool.duplicate')} ({selectedRowKeys.length})
            </button>
          )}
          <button
            type="button"
            disabled={!canEditActiveSheet}
            onClick={handleFillDownSelected}
            title={canEditActiveSheet ? t('wb.tool.fillDown') : readOnlyTooltip}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
          >
            <ArrowDownToLine className="w-3.5 h-3.5" />
            <span className="hidden lg:inline">{t('wb.tool.fillDown')}</span>
          </button>
          {selectedRowKeys.length > 0 && canDeleteRowsOnActiveSheet && (
            <button
              type="button"
              onClick={() => stageSoftDeleteRows(selectedRowKeys)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-red-400 bg-red-50 text-red-700 hover:bg-red-100 font-medium"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {t('wb.tool.deleteRows')} ({selectedRowKeys.length})
            </button>
          )}
          {(effectiveSheet === 'budget' || effectiveSheet === 'rate_card' || effectiveSheet === 'waybills' || effectiveSheet === 'beneficiaries' || effectiveSheet === 'sources') && (
            <button
              type="button"
              onClick={() => setShowColManager((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${ribbonBtn}`}
            >
              <Columns3 className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">{t('wb.tool.customColumns')}</span> ({allActiveSheetCustomCols.length})
            </button>
          )}
          {!isReadOnlySheet && effectiveSheet !== 'daily_log' && (
            <button
              type="button"
              onClick={() => setShowDeleted((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${showDeleted ? 'border-amber-500 bg-amber-100 text-amber-900 font-semibold' : ribbonBtn
                }`}
            >
              {showDeleted ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              <span>{t('wb.ribbon.showDeleted')}</span>
            </button>
          )}
          {isAdmin && !isReadOnlySheet && !isWriteBlocked && (
            <button
              type="button"
              onClick={async () => {
                const backendKey = sheetToBackendKey(effectiveSheet);
                setCleanModalOpen(true);
                setCleanLoading(true);
                setCleanPreview(null);
                setCleanPreviewError(null);
                setCleanReason('');
                try {
                  await executeWithAbortTimeout(async (signal) => {
                    const res = await fetch(`/api/workbook/clean-sheet/preview?sheet_key=${encodeURIComponent(backendKey)}`, {
                      credentials: 'include',
                      signal,
                      headers: { Accept: 'application/json' },
                    });
                    if (!res.ok) {
                      const err = await res.json().catch(() => ({}));
                      throw new Error(String((err as { detail?: string }).detail || `HTTP ${res.status}`));
                    }
                    setCleanPreview(await res.json());
                  }, { timeoutMs: 15000 });
                } catch (err) {
                  // Never fabricate counts: surface the exact server error instead
                  setCleanPreviewError(err instanceof Error ? err.message : t('feedback.error'));
                } finally {
                  setCleanLoading(false);
                }
              }}
              title={t('wb.cleanSheet.tooltip')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-amber-500/80 bg-amber-50 text-amber-900 hover:bg-amber-100 font-medium"
            >
              <Eraser className="w-3.5 h-3.5" />
              <span>{t('wb.cleanSheet.btn')}</span>
            </button>
          )}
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
            disabled={!canEditActiveSheet}
            onClick={() => setShowFindReplace((v) => !v)}
            title={canEditActiveSheet ? `${t('wb.ribbon.findReplace')} (Ctrl+H)` : readOnlyTooltip}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${showFindReplace ? 'border-sky-500 bg-sky-100 text-sky-900 font-semibold' : ribbonBtn
              }`}
          >
            <Replace className="w-3.5 h-3.5" />
            <span className="hidden 2xl:inline">{t('wb.ribbon.findReplace')}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowFormulas((v) => !v)}
            title={t('wb.ribbon.showFormulas')}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${showFormulas ? 'border-emerald-500 bg-emerald-100 text-emerald-900 font-semibold' : ribbonBtn
              }`}
          >
            <Sigma className="w-3.5 h-3.5" />
            <span className="hidden xl:inline">{t('wb.ribbon.showFormulas')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setHighlightAnomalies((v) => !v);
              if (isAdmin) {
                setHealthAuditOpen(true);
                void loadHealthAudit();
              }
            }}
            title={isAdmin ? t('wb.audit.title') : t('wb.ribbon.anomalies')}
            className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border ${(healthAuditData?.summary.total_anomalies ?? 0) > 0
              ? 'border-red-500 bg-red-100 text-red-900 font-semibold'
              : highlightAnomalies
                ? 'border-amber-500 bg-amber-100 text-amber-900 font-semibold'
                : ribbonBtn
              }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            {isAdmin && (healthAuditData?.summary.total_anomalies ?? 0) > 0 && (
              <span className="text-[10px] font-bold tabular-nums">{healthAuditData!.summary.total_anomalies}</span>
            )}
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

      {/* Protected Sheet Lock Banner */}
      {activeSheetLock && (
        <div className="px-4 py-2 bg-amber-50 border-b border-amber-300 text-amber-950 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 text-amber-600 shrink-0" />
            <span className="font-semibold">{t('wb.lock.sheetBannerTitle')}</span>
            <span className="text-amber-800">{formatLockTooltip(activeSheetLock)}</span>
          </div>
          {isAdmin && !isWriteBlocked && (
            <button
              type="button"
              disabled={lockBusy}
              onClick={() => void handleUnlockTargets({ lock_ids: [activeSheetLock.id] })}
              className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold inline-flex items-center gap-1"
            >
              <Unlock className="w-3.5 h-3.5" />
              {t('wb.lock.unprotectSheet')}
            </button>
          )}
        </div>
      )}

      {/* Shared Health Facility Autocomplete Datalist */}
      <datalist id="wb-hf-datalist">
        {workspace.facilities.map((f) => (
          <option key={f.id} value={f.name} />
        ))}
      </datalist>

      {/* Rescued Draft Recovery Banner */}
      {hasRescuedDraft && dirtyCount === 0 && (
        <div className="px-4 py-2 bg-sky-50 border-b border-sky-300 text-sky-900 text-xs flex flex-wrap items-center justify-between gap-2">
          <span>{t('wb.rescue.banner')}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                try {
                  const raw = localStorage.getItem(draftRescueKey);
                  if (raw) {
                    const parsed = JSON.parse(raw) as { present?: typeof draft };
                    if (parsed.present) setHistory(createInitialHistory(parsed.present));
                  }
                } catch { /* ignore */ }
                setHasRescuedDraft(false);
              }}
              className="px-2.5 py-1 rounded bg-sky-600 text-white font-semibold hover:bg-sky-500"
            >
              {t('wb.rescue.restore')}
            </button>
            <button
              type="button"
              onClick={() => {
                try { localStorage.removeItem(draftRescueKey); } catch { /* ignore */ }
                setHasRescuedDraft(false);
              }}
              className="px-2 py-1 rounded border border-sky-400 text-sky-800 hover:bg-sky-100"
            >
              {t('wb.discard')}
            </button>
          </div>
        </div>
      )}

      {/* Last Snapshot 1-Click Undo Banner (after Clean Sheet) */}
      {lastSnapshotId && isAdmin && (
        <div className="px-4 py-2 bg-emerald-50 border-b border-emerald-300 text-emerald-900 text-xs flex flex-wrap items-center justify-between gap-2">
          <span>{t('wb.snapshot.createdBanner', { id: lastSnapshotId })}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={async () => {
                setSaveError(null);
                try {
                  await executeWithAbortTimeout(async (signal) => {
                    const res = await fetch(`/api/workbook/snapshots/${encodeURIComponent(lastSnapshotId)}/restore`, {
                      method: 'POST',
                      credentials: 'include',
                      signal,
                      headers: {
                        'X-Requested-With': 'XMLHttpRequest',
                        'Idempotency-Key': createIdempotencyKey(`/api/workbook/snapshots/${lastSnapshotId}/restore`),
                      },
                    });
                    if (!res.ok) {
                      const err = await res.json().catch(() => ({}));
                      throw new Error(String((err as { detail?: string }).detail || `HTTP ${res.status}`));
                    }
                  }, { timeoutMs: 20000 });
                  setLastSnapshotId(null);
                  setSaveNotice(t('wb.snapshot.restoredOk'));
                  notifyWorkspaceMutated(['all'], 'WorkbookWorkspace.restoreSnapshot');
                  onRefreshWorkspace?.();
                } catch (err) {
                  setSaveError(err instanceof Error ? err.message : t('feedback.error'));
                }
              }}
              className="px-2.5 py-1 rounded bg-emerald-700 text-white font-semibold hover:bg-emerald-600"
            >
              {t('wb.snapshot.restoreNow')}
            </button>
            <button type="button" onClick={() => setLastSnapshotId(null)} className="text-emerald-700 hover:text-emerald-900">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Save Error Banner (with Retry + Clickable Cell Jump + Copyable X-Request-ID) */}
      {saveError && (
        <div role="alert" className="px-4 py-2 bg-red-50 border-b border-red-300 text-red-800 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{saveError}</span>
            {errorJumpCell?.sheet && (
              <button
                type="button"
                onClick={() => setActiveSheet(errorJumpCell.sheet!)}
                className="underline font-semibold text-red-900 hover:text-red-700"
              >
                {t('wb.ribbon.jumpToError')}
              </button>
            )}
            {saveErrorRequestId && (
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(saveErrorRequestId).catch(() => { })}
                title="Copy X-Request-ID"
                className="px-1.5 py-0.5 rounded bg-red-100 border border-red-300 font-mono text-[10px] dir-ltr hover:bg-red-200"
              >
                ID: {saveErrorRequestId}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {dirtyCount > 0 && !isSaving && (
              <button
                type="button"
                onClick={() => void handleSaveAll()}
                className="px-2.5 py-1 rounded bg-red-700 text-white font-semibold hover:bg-red-600"
              >
                {t('wb.ribbon.retrySave')}
              </button>
            )}
            <button type="button" onClick={() => { setSaveError(null); setSaveErrorRequestId(null); }} className="text-red-700 hover:text-red-900">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Find & Replace Strip (Ctrl+H) — Find Next / Replace / Replace All across ALL editable sheets */}
      {showFindReplace && (
        <div className={`px-4 py-2 border-b flex flex-wrap items-center gap-2 text-xs ${ribbonBg}`}>
          <input
            value={findText}
            onChange={(e) => {
              setFindText(e.target.value);
              setFindMatchIdx(0);
            }}
            placeholder={t('wb.ribbon.findPlaceholder')}
            className={`px-2.5 py-1 rounded border w-44 ${gridBorder} ${cellBase}`}
          />
          <input
            value={replaceText}
            onChange={(e) => setReplaceText(e.target.value)}
            placeholder={t('wb.ribbon.replacePlaceholder')}
            className={`px-2.5 py-1 rounded border w-44 ${gridBorder} ${cellBase}`}
          />
          <span className="text-[11px] font-mono opacity-80">
            {t('wb.ribbon.matchCount', {
              current: String(findMatches.length > 0 ? (findMatchIdx % findMatches.length) + 1 : 0),
              total: String(findMatches.length),
            })}
          </span>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={handleFindNext}
            className={`px-2.5 py-1 rounded border ${ribbonBtn}`}
          >
            {t('wb.ribbon.findNext')}
          </button>
          <button
            type="button"
            disabled={!canEditActiveSheet || findMatches.length === 0}
            onClick={handleReplaceOne}
            className={`px-2.5 py-1 rounded border ${ribbonBtn}`}
          >
            {t('wb.ribbon.replaceOne')}
          </button>
          <button
            type="button"
            disabled={!canEditActiveSheet || findMatches.length === 0}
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

      {/* Custom Columns Manager Popover Strip (Add, Rename, Hide/Show) */}
      {showColManager && (
        <div
          className={`px-4 py-3 border-b text-xs space-y-2.5 text-start ${crispLight ? 'bg-sky-50/70 border-sky-200' : 'bg-slate-900 border-slate-800'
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
                  <div key={c.id} className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] ${gridBorder} ${cellBase}`}>
                    <button
                      type="button"
                      onClick={() =>
                        setHiddenColKeys((prev) =>
                          isHidden ? prev.filter((k) => k !== c.column_key) : [...prev, c.column_key],
                        )
                      }
                      className={`inline-flex items-center gap-1 ${isHidden ? 'opacity-50 line-through' : ''}`}
                    >
                      {isHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3 text-emerald-600" />}
                      <span>{c.label}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRenameCustomColumn(c)}
                      title={t('wb.ribbon.renameCol')}
                      className="p-0.5 text-slate-400 hover:text-sky-600"
                    >
                      <Edit3 className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* LIVE EDITABLE fx FORMULA BAR */}
      <div
        className={`px-4 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${crispLight ? 'bg-white border-slate-300' : 'bg-[#0B1120] border-slate-800'
          }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className={`px-2 py-0.5 rounded border font-mono font-bold text-[11px] dir-ltr shrink-0 ${gridBorder} ${stickyBg}`}>
            {activeCell.address}
          </span>
          <span className="font-serif italic font-bold text-sky-600 px-1 shrink-0">fx</span>
          {activeCell.editable && activeCell.target ? (
            <input
              aria-label="Formula bar input"
              value={fxInputValue}
              placeholder={t('wb.ribbon.fxEditPlaceholder')}
              onFocus={() => {
                if (!fxSnapshotRef.current) fxSnapshotRef.current = history;
              }}
              onChange={(e) => {
                const nextVal = e.target.value;
                setFxInputValue(nextVal);
                updateUniversalCell(activeCell.target!, nextVal);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  fxSnapshotRef.current = null;
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  if (fxSnapshotRef.current) {
                    setHistory(fxSnapshotRef.current);
                    fxSnapshotRef.current = null;
                  }
                  setFxInputValue(activeCell.displayValue);
                  e.currentTarget.blur();
                }
              }}
              className={`font-mono text-[11px] px-2 py-0.5 rounded border flex-1 min-w-[180px] outline-none focus:ring-1 focus:ring-sky-500 dir-ltr text-start ${gridBorder} ${cellBase}`}
            />
          ) : (
            <code className="font-mono text-[11px] truncate dir-ltr flex-1 text-start opacity-90">
              {activeCell.formula}
            </code>
          )}
          <span
            className={`px-2 py-0.5 rounded text-[10px] font-medium whitespace-nowrap ${activeCell.owner === 'client'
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

      {/* Sleek Excel Sheet Tab Bar with Scroll Arrows (Zero Native Scrollbar) */}
      <div
        className={`flex items-center border-b ${crispLight ? 'bg-slate-200/80 border-slate-300' : 'bg-[#0B1120] border-slate-800'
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
                  setSelectedRowKeys([]);
                  setSelectedCells([]);
                  setFindMatchIdx(0);
                }}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-t-md border-t border-x whitespace-nowrap shrink-0 transition-colors ${isActive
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
        {/* SHEET 1: Executive Dashboard (Read-Only Derived + Show Formulas + Multi-Cell Stats) */}
        {effectiveSheet === 'exec' && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[
                { addr: 'A5', num: execKpis.contractedUsd, label: t('wb.kpi.contractedBudget'), val: `$${execKpis.contractedUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1B54B2', formula: isSub ? "=SUM('Subcontractor Rate Card'!Q7:Q25)" : "=SUM('Budget Breakdown'!V7:V25)" },
                { addr: 'D5', num: execKpis.deliveredUsd, label: t('wb.kpi.deliveredUsd'), val: `$${execKpis.deliveredUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!G8:G26)" },
                { addr: 'G5', num: execKpis.remainingUsd, label: t('wb.kpi.remainingUsd'), val: `$${execKpis.remainingUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, hdr: '#B88B00', formula: '=A5-D5' },
                { addr: 'J5', num: execKpis.utilPct, label: t('wb.kpi.utilization'), val: `${execKpis.utilPct.toFixed(1)}%`, hdr: highlightAnomalies && execKpis.utilPct >= 90 ? '#B91C1C' : '#17698F', formula: '=IF(A5=0,0,D5/A5)' },
                { addr: 'A9', num: execKpis.contractedL, label: t('wb.kpi.contractedVol'), val: execKpis.contractedL.toLocaleString(), hdr: '#1E6C9E', formula: isSub ? "=SUM('Subcontractor Rate Card'!F7:F25)" : "=SUM('Budget Breakdown'!G7:G25)" },
                { addr: 'D9', num: execKpis.deliveredL, label: t('wb.kpi.deliveredVol'), val: execKpis.deliveredL.toLocaleString(), hdr: '#1E8FBC', formula: "=SUM('Daily Delivery Log'!E8:E26)" },
                { addr: 'G9', num: execKpis.remainingL, label: t('wb.kpi.remainingVol'), val: execKpis.remainingL.toLocaleString(), hdr: '#B88B00', formula: '=A9-D9' },
                { addr: 'J9', num: execKpis.fulfillPct, label: t('wb.kpi.fulfillment'), val: `${execKpis.fulfillPct.toFixed(1)}%`, hdr: '#1B54B2', formula: '=IF(A9=0,0,D9/A9)' },
              ].map((kpi, kIdx) => (
                <button
                  key={kpi.label}
                  type="button"
                  onClick={(e) =>
                    selectCell(
                      { address: kpi.addr, owner: 'auto', formula: kpi.formula, displayValue: kpi.val, editable: false },
                      { key: `exec-kpi-${kpi.addr}`, value: kpi.num, rowIdx: Math.floor(kIdx / 4), colIdx: kIdx % 4 },
                      e,
                    )
                  }
                  title={`${t('wb.formulaPrefix')}: ${kpi.formula}`}
                  className={`rounded-md border overflow-hidden text-start ${gridBorder} ${isCellSelected(`exec-kpi-${kpi.addr}`) ? 'ring-2 ring-sky-500' : ''}`}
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
                      <td colSpan={10} className="p-6">
                        <GuidedEmptyState
                          icon={FileSpreadsheet}
                          title={t('empty.workbookTitle')}
                          description={t('empty.workbookDesc')}
                          theme={crispLight ? 'light' : 'dark'}
                          compact
                          primaryAction={
                            canEditClientCells || canEditVendorCells
                              ? {
                                  label: t('empty.addRow'),
                                  onClick: () => {
                                    setActiveSheet(isSub ? 'rate_card' : 'budget');
                                    openCustomAddModal();
                                  },
                                  icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                                }
                              : undefined
                          }
                          secondaryAction={
                            onOpenImport || onOpenSyncHub
                              ? {
                                  label: t('empty.importExcel'),
                                  onClick: () => {
                                    if (onOpenImport) onOpenImport(t('wb.sheet.budget'));
                                    else onOpenSyncHub?.();
                                  },
                                  icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                                }
                              : undefined
                          }
                          tertiaryAction={{
                            label: t('empty.downloadTemplate'),
                            onClick: () => void handleDownloadTemplate(),
                            icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                          }}
                        />
                      </td>
                    </tr>
                  ) : (
                    activeBudgetRows.map((r, rIdx) => (
                      <tr key={r.fac.rowKey} className={`border-b ${gridBorder}`}>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} font-mono`}>{r.rowNum}</td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`} title={r.fac.name}>{r.fac.name}</td>
                        {!isSub && <td className={`${cellPadY} px-3 border-e ${gridBorder} text-sky-700 font-medium`}>{r.clientLabel}</td>}
                        <td className={`${cellPadY} px-3 border-e ${gridBorder}`} title={`${r.lta.hubFo} | ${r.lta.destination}`}>{r.lta.hubFo} | {r.lta.destination}</td>
                        <td
                          onClick={(e) => selectCell({ address: `D${r.excelRow + 7}`, owner: 'auto', formula: `='Budget Breakdown'!G${r.excelRow}`, displayValue: String(r.calc.totalLiters), editable: false }, { key: `ex-tl-${r.fac.rowKey}`, value: r.calc.totalLiters, rowIdx: rIdx, colIdx: 4 }, e)}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${isCellSelected(`ex-tl-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                        >
                          {showFormulas ? `='Budget Breakdown'!G${r.excelRow}` : r.calc.totalLiters.toLocaleString()}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `E${r.excelRow + 7}`, owner: 'auto', formula: `='Daily Delivery Log'!E${r.excelRow + 1}`, displayValue: String(r.deliveredLiters), editable: false }, { key: `ex-dl-${r.fac.rowKey}`, value: r.deliveredLiters, rowIdx: rIdx, colIdx: 5 }, e)}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold cursor-pointer ${isCellSelected(`ex-dl-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                        >
                          {showFormulas ? `='Daily Delivery Log'!E${r.excelRow + 1}` : r.deliveredLiters.toLocaleString()}
                        </td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{showFormulas ? `=D${r.excelRow + 7}-E${r.excelRow + 7}` : r.remainingLiters.toLocaleString()}</td>
                        <td
                          title={r.highUtilization ? 'Utilization >= 90%' : undefined}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold ${highlightAnomalies && r.highUtilization ? 'bg-red-100 text-red-800' : autoCell}`}
                        >
                          {highlightAnomalies && r.highUtilization && <AlertTriangle className="w-3 h-3 inline me-1" />}
                          {showFormulas ? `=IF(D${r.excelRow + 7}=0,0,E${r.excelRow + 7}/D${r.excelRow + 7})` : `${r.pct.toFixed(1)}%`}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `H${r.excelRow + 7}`, owner: 'auto', formula: `='Budget Breakdown'!V${r.excelRow}`, displayValue: r.calc.totalPeriodCostUsd.toFixed(2), editable: false }, { key: `ex-cu-${r.fac.rowKey}`, value: r.calc.totalPeriodCostUsd, rowIdx: rIdx, colIdx: 8 }, e)}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr cursor-pointer ${isCellSelected(`ex-cu-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                        >
                          {showFormulas ? `='Budget Breakdown'!V${r.excelRow}` : `$${r.calc.totalPeriodCostUsd.toFixed(2)}`}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `I${r.excelRow + 7}`, owner: 'auto', formula: `='Daily Delivery Log'!G${r.excelRow + 1}`, displayValue: r.deliveredUsd.toFixed(2), editable: false }, { key: `ex-du-${r.fac.rowKey}`, value: r.deliveredUsd, rowIdx: rIdx, colIdx: 9 }, e)}
                          className={`${cellPadY} px-3 text-end tabular-nums dir-ltr font-semibold cursor-pointer ${autoCell} ${isCellSelected(`ex-du-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                        >
                          {showFormulas ? `='Daily Delivery Log'!G${r.excelRow + 1}` : `$${r.deliveredUsd.toFixed(2)}`}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* SHEET 2: Budget Breakdown */}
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
                    <span onMouseDown={(e) => startResizeColumn('facility', e)} title="Drag to resize" className="absolute top-0 end-0 w-1.5 h-full cursor-col-resize hover:bg-sky-300/60" />
                  </th>
                  <th className="py-2 px-2.5 border border-white/20 text-start min-w-[150px]">{t('wb.col.client')}</th>
                  <th
                    style={{ minWidth: `${colWidths.hub}px`, width: `${colWidths.hub}px` }}
                    className="py-2 px-2.5 border border-white/20 bg-[#1E6C9E] text-start relative select-none"
                  >
                    <span>{t('wb.col.hubDest')}</span>
                    <span onMouseDown={(e) => startResizeColumn('hub', e)} title="Drag to resize" className="absolute top-0 end-0 w-1.5 h-full cursor-col-resize hover:bg-sky-300/60" />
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
                    <th key={c.id} className="py-2 px-2 border border-white/20 bg-indigo-700 text-start whitespace-nowrap">{c.label}</th>
                  ))}
                  <th className="py-2 px-2 border border-white/20 text-center w-24">{t('wb.tool.history')}</th>
                </tr>
              </thead>
              <tbody>
                {budgetRows.length === 0 ? (
                  <tr>
                    <td colSpan={15 + activeSheetCustomCols.length} className="p-6">
                      <GuidedEmptyState
                        icon={FileSpreadsheet}
                        title={t('empty.workbookTitle')}
                        description={t('empty.workbookDesc')}
                        theme={crispLight ? 'light' : 'dark'}
                        compact
                        primaryAction={
                          canAddRowsOnActiveSheet
                            ? {
                                label: t('empty.addRow'),
                                onClick: () => openCustomAddModal(),
                                icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        secondaryAction={
                          onOpenImport || onOpenSyncHub
                            ? {
                                label: t('empty.importExcel'),
                                onClick: () => {
                                  if (onOpenImport) onOpenImport(t('wb.sheet.budget'));
                                  else onOpenSyncHub?.();
                                },
                                icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        tertiaryAction={{
                          label: t('empty.downloadTemplate'),
                          onClick: () => void handleDownloadTemplate(),
                          icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                        }}
                      />
                    </td>
                  </tr>
                ) : (
                  budgetRows.map((r, rIdx) => {
                    const isSel = selectedRowKeys.includes(r.fac.rowKey);
                    const rowDeletedCls = r.isDeleted ? 'opacity-60 line-through bg-red-50/40' : '';
                    return (
                      <tr
                        key={r.fac.rowKey}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            rowId: r.fac.rowKey,
                            rowIndex: rIdx,
                            rowName: r.fac.name,
                            entityType: 'facility',
                            isDeleted: r.isDeleted,
                            target: activeCell.target?.rowId === r.fac.rowKey ? activeCell.target : { sheet: 'budget', rowId: r.fac.rowKey, field: 'monthlyLiters' },
                          });
                        }}
                        className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''} ${rowDeletedCls}`}
                      >
                        <td className={`${cellPadY} px-2 border-e ${gridBorder} sticky start-0 ${stickyBg} text-center`}>
                          <input type="checkbox" checked={isSel} onChange={() => toggleSelectRow(r.fac.rowKey)} />
                        </td>
                        <td
                          style={{ minWidth: `${colWidths.facility}px`, width: `${colWidths.facility}px` }}
                          className={`py-0.5 px-2.5 border-e ${gridBorder} sticky start-8 ${
                            getCellLockInfo('budget', r.fac.rowKey, 'name') ? 'bg-amber-50/90 ring-1 ring-inset ring-amber-400/70' : clientCell
                          }`}
                          title={getCellLockInfo('budget', r.fac.rowKey, 'name') ? formatLockTooltip(getCellLockInfo('budget', r.fac.rowKey, 'name')!) : r.fac.name}
                        >
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              {getCellLockInfo('budget', r.fac.rowKey, 'name') && (
                                <Lock className="w-3 h-3 text-amber-600 shrink-0" aria-hidden="true" />
                              )}
                              <input
                                list="wb-hf-datalist"
                                disabled={!canEditClientCells || r.isDeleted || Boolean(getCellLockInfo('budget', r.fac.rowKey, 'name'))}
                                value={r.fac.name}
                                title={r.fac.name}
                                onClick={(e) => selectCell({ address: `B${r.excelRow}`, owner: 'client', formula: r.fac.name, displayValue: r.fac.name, editable: canEditClientCells && !r.isDeleted && !getCellLockInfo('budget', r.fac.rowKey, 'name'), target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'name' }, rowIdx: rIdx }, { key: `b-name-${r.fac.rowKey}`, value: r.fac.name, rowIdx: rIdx, colIdx: 1 }, e)}
                                onFocus={() => selectCell({ address: `B${r.excelRow}`, owner: 'client', formula: r.fac.name, displayValue: r.fac.name, editable: canEditClientCells && !r.isDeleted && !getCellLockInfo('budget', r.fac.rowKey, 'name'), target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'name' }, rowIdx: rIdx }, { key: `b-name-${r.fac.rowKey}`, value: r.fac.name, rowIdx: rIdx, colIdx: 1 })}
                                onPaste={(e) => handleMultiCellPaste(e, rIdx, 'name')}
                                onKeyDown={handleGridKeyDown}
                                onChange={(e) => updateUniversalCell({ sheet: 'budget', rowId: r.fac.rowKey, field: 'name' }, e.target.value)}
                                className="w-full bg-transparent outline-none font-medium"
                              />
                              {r.isDeleted && (
                                <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[9px] font-bold no-underline shrink-0">
                                  {t('wb.ribbon.deletedBadge')}
                                </span>
                              )}
                            </div>
                            {!r.fac.isStagedNew && draft.facDrafts[r.fac.id]?.name !== undefined && (
                              <div className="flex items-center gap-1 text-[10px]">
                                <button
                                  type="button"
                                  onClick={() => setRowFacilityEditMode(String(r.fac.id), 'rename_global')}
                                  className={`px-1.5 py-0.5 rounded font-medium ${
                                    (draft.facilityEditModes?.[String(r.fac.id)] ?? 'rename_global') === 'rename_global'
                                      ? 'bg-sky-600 text-white'
                                      : 'bg-slate-200 text-slate-700 hover:bg-slate-300'
                                  }`}
                                >
                                  {t('wb.hfEdit.renameEverywhere')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRowFacilityEditMode(String(r.fac.id), 'reassign_row')}
                                  className={`px-1.5 py-0.5 rounded font-medium ${
                                    draft.facilityEditModes?.[String(r.fac.id)] === 'reassign_row'
                                      ? 'bg-amber-600 text-white'
                                      : 'bg-slate-200 text-slate-700 hover:bg-slate-300'
                                  }`}
                                >
                                  {t('wb.hfEdit.thisRowOnly')}
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                        <td
                          className={`py-0.5 px-2 border-e ${gridBorder} whitespace-nowrap text-[11px] ${
                            getCellLockInfo('budget', r.fac.rowKey, 'clientId') ? 'bg-amber-50/90 ring-1 ring-inset ring-amber-400/70' : canEditVendorCells ? vendorCell : ''
                          }`}
                          title={getCellLockInfo('budget', r.fac.rowKey, 'clientId') ? formatLockTooltip(getCellLockInfo('budget', r.fac.rowKey, 'clientId')!) : r.clientLabel}
                        >
                          {canEditVendorCells && !r.isDeleted && workspace.clients.length > 0 ? (
                            <select
                              disabled={Boolean(getCellLockInfo('budget', r.fac.rowKey, 'clientId'))}
                              value={r.fac.clientId ?? workspace.clients[0]?.clientId ?? ''}
                              onFocus={() => selectCell({ address: `CL${r.excelRow}`, owner: 'vendor', formula: r.clientLabel, displayValue: r.clientLabel, editable: true, target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'clientId' }, rowIdx: rIdx }, { key: `b-cl-${r.fac.rowKey}`, value: r.clientLabel, rowIdx: rIdx, colIdx: 2 })}
                              onChange={(e) => updateUniversalCell({ sheet: 'budget', rowId: r.fac.rowKey, field: 'clientId' }, e.target.value)}
                              className="w-full bg-transparent outline-none text-[11px] font-medium"
                            >
                              {workspace.clients.map((cl) => (
                                <option key={cl.clientId} value={cl.clientId} className="text-slate-900">
                                  {cl.clientName}
                                </option>
                              ))}
                            </select>
                          ) : (
                            r.clientLabel
                          )}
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
                            onFocus={() => selectCell({ address: `C${r.excelRow}`, owner: 'client', formula: `${r.lta.hubFo} | ${r.lta.destination}`, displayValue: `${r.lta.hubFo} | ${r.lta.destination}`, editable: false, rowIdx: rIdx }, { key: `b-hub-${r.fac.rowKey}`, value: `${r.lta.hubFo} | ${r.lta.destination}`, rowIdx: rIdx, colIdx: 3 })}
                            onChange={(e) => {
                              const nextLta = effectiveLtaRates.find((x) => x.id === Number(e.target.value));
                              if (nextLta) {
                                if (r.fac.isStagedNew) {
                                  setHistory((prev) =>
                                    pushSpreadsheetDraft(prev, (cur) => ({
                                      ...cur,
                                      pendingAdds: cur.pendingAdds.map((a) =>
                                        a.tempId === r.fac.rowKey
                                          ? { ...a, data: { ...a.data, ltaRateId: nextLta.id, hubFo: nextLta.hubFo, destination: nextLta.destination } }
                                          : a,
                                      ),
                                    })),
                                  );
                                } else {
                                  patchFacilityDraft(r.fac.id, { ltaRateId: Number(nextLta.id) || 0, hubFo: nextLta.hubFo, destination: nextLta.destination });
                                }
                              }
                            }}
                            className="w-full bg-transparent outline-none text-xs"
                          >
                            {effectiveLtaRates.length === 0 ? (
                              <option value={r.fac.ltaRateId || 0} className="text-slate-900">
                                {r.lta.hubFo && r.lta.destination ? `${r.lta.hubFo} | ${r.lta.destination}` : t('lta.noRatesDropdown')}
                              </option>
                            ) : (
                              effectiveLtaRates.map((l) => (
                                <option key={l.id} value={l.id} className="text-slate-900">{l.hubFo} | {l.destination}</option>
                              ))
                            )}
                          </select>
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${clientCell} ${isCellSelected(`b-ml-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            disabled={!canEditClientCells || r.isDeleted}
                            value={r.fac.monthlyLiters}
                            onClick={(e) => selectCell({ address: `D${r.excelRow}`, owner: 'client', formula: String(r.fac.monthlyLiters), displayValue: String(r.fac.monthlyLiters), editable: canEditClientCells && !r.isDeleted, target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'monthlyLiters' }, rowIdx: rIdx }, { key: `b-ml-${r.fac.rowKey}`, value: r.fac.monthlyLiters, rowIdx: rIdx, colIdx: 4 }, e)}
                            onFocus={() => selectCell({ address: `D${r.excelRow}`, owner: 'client', formula: String(r.fac.monthlyLiters), displayValue: String(r.fac.monthlyLiters), editable: canEditClientCells && !r.isDeleted, target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'monthlyLiters' }, rowIdx: rIdx }, { key: `b-ml-${r.fac.rowKey}`, value: r.fac.monthlyLiters, rowIdx: rIdx, colIdx: 4 })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'monthlyLiters')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => updateUniversalCell({ sheet: 'budget', rowId: r.fac.rowKey, field: 'monthlyLiters' }, e.target.value)}
                            className="w-24 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `E${r.excelRow}`, owner: 'auto', formula: `=D${r.excelRow}/1000`, displayValue: r.calc.monthlyM3.toFixed(1), editable: false }, { key: `b-m3-${r.fac.rowKey}`, value: r.calc.monthlyM3, rowIdx: rIdx, colIdx: 5 }, e)}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${autoCell} ${isCellSelected(`b-m3-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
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
                            onClick={(e) => selectCell({ address: `F${r.excelRow}`, owner: 'client', formula: String(r.fac.durationMonths), displayValue: String(r.fac.durationMonths), editable: canEditClientCells && !r.isDeleted, target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'durationMonths' }, rowIdx: rIdx }, { key: `b-mo-${r.fac.rowKey}`, value: r.fac.durationMonths, rowIdx: rIdx, colIdx: 6 }, e)}
                            onFocus={() => selectCell({ address: `F${r.excelRow}`, owner: 'client', formula: String(r.fac.durationMonths), displayValue: String(r.fac.durationMonths), editable: canEditClientCells && !r.isDeleted, target: { sheet: 'budget', rowId: r.fac.rowKey, field: 'durationMonths' }, rowIdx: rIdx }, { key: `b-mo-${r.fac.rowKey}`, value: r.fac.durationMonths, rowIdx: rIdx, colIdx: 6 })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'durationMonths')}
                            onKeyDown={handleGridKeyDown}
                            onChange={(e) => updateUniversalCell({ sheet: 'budget', rowId: r.fac.rowKey, field: 'durationMonths' }, e.target.value)}
                            className="w-14 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `G${r.excelRow}`, owner: 'auto', formula: `=D${r.excelRow}*F${r.excelRow}`, displayValue: r.calc.totalLiters.toLocaleString(), editable: false }, { key: `b-tl-${r.fac.rowKey}`, value: r.calc.totalLiters, rowIdx: rIdx, colIdx: 7 }, e)}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=D${r.excelRow}*F${r.excelRow}` : r.calc.totalLiters.toLocaleString()}
                        </td>
                        {(['kmAsphalt', 'kmNonAsphalt', 'kmPumpy'] as const).map((kmField, kIdx) => {
                          const colLetter = ['I', 'L', 'O'][kIdx];
                          const val = r.fac[kmField];
                          return (
                            <td key={kmField} className={`py-0.5 px-2 border-e ${gridBorder} ${vendorCell}`}>
                              <input
                                type="number"
                                min="0"
                                step="0.5"
                                disabled={!canEditVendorCells || r.isDeleted}
                                value={val}
                                onClick={(e) => selectCell({ address: `${colLetter}${r.excelRow}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditVendorCells && !r.isDeleted, target: { sheet: 'budget', rowId: r.fac.rowKey, field: kmField }, rowIdx: rIdx }, { key: `b-${kmField}-${r.fac.rowKey}`, value: val, rowIdx: rIdx, colIdx: 8 + kIdx }, e)}
                                onFocus={() => selectCell({ address: `${colLetter}${r.excelRow}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditVendorCells && !r.isDeleted, target: { sheet: 'budget', rowId: r.fac.rowKey, field: kmField }, rowIdx: rIdx }, { key: `b-${kmField}-${r.fac.rowKey}`, value: val, rowIdx: rIdx, colIdx: 8 + kIdx })}
                                onPaste={(e) => handleMultiCellPaste(e, rIdx, kmField)}
                                onKeyDown={handleGridKeyDown}
                                onChange={(e) => updateUniversalCell({ sheet: 'budget', rowId: r.fac.rowKey, field: kmField }, e.target.value)}
                                className="w-16 bg-transparent outline-none text-end tabular-nums"
                              />
                            </td>
                          );
                        })}
                        <td
                          onClick={(e) => selectCell({ address: `S${r.excelRow}`, owner: 'auto', formula: `=R${r.excelRow}+K${r.excelRow}+N${r.excelRow}+Q${r.excelRow}`, displayValue: `$${r.calc.totalUnitRateUsdM3.toFixed(2)}`, editable: false }, { key: `b-rt-${r.fac.rowKey}`, value: r.calc.totalUnitRateUsdM3, rowIdx: rIdx, colIdx: 11 }, e)}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${highlightAnomalies && r.calc.totalUnitRateUsdM3 <= 0 ? 'bg-red-100 text-red-800' : autoCell}`}
                        >
                          {showFormulas ? `=R${r.excelRow}+K${r.excelRow}+N${r.excelRow}+Q${r.excelRow}` : `$${r.calc.totalUnitRateUsdM3.toFixed(2)}`}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `U${r.excelRow}`, owner: 'auto', formula: `=E${r.excelRow}*S${r.excelRow}`, displayValue: `$${r.calc.monthlyCostUsd.toFixed(2)}`, editable: false }, { key: `b-mc-${r.fac.rowKey}`, value: r.calc.monthlyCostUsd, rowIdx: rIdx, colIdx: 12 }, e)}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=E${r.excelRow}*S${r.excelRow}` : `$${r.calc.monthlyCostUsd.toFixed(2)}`}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `V${r.excelRow}`, owner: 'auto', formula: `=U${r.excelRow}*F${r.excelRow}`, displayValue: `$${r.calc.totalPeriodCostUsd.toFixed(2)}`, editable: false }, { key: `b-tc-${r.fac.rowKey}`, value: r.calc.totalPeriodCostUsd, rowIdx: rIdx, colIdx: 13 }, e)}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell} ${isCellSelected(`b-tc-${r.fac.rowKey}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                        >
                          {showFormulas ? `=U${r.excelRow}*F${r.excelRow}` : `$${r.calc.totalPeriodCostUsd.toFixed(2)}`}
                        </td>
                        {activeSheetCustomCols.map((c, cIdx) => {
                          const val = getCustomFieldValue('budget_breakdown', r.fac.rowKey, c.column_key);
                          const target: UniversalCellTarget = { sheet: 'budget', rowId: r.fac.rowKey, field: c.column_key, isCustom: true, sheetKey: 'budget_breakdown' };
                          return (
                            <td key={c.id} className={`py-0.5 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!canEditClientCells || r.isDeleted}
                                value={val}
                                onFocus={() => selectCell({ address: `${c.label}@R${r.excelRow}`, owner: 'client', formula: val, displayValue: val, editable: canEditClientCells && !r.isDeleted, target, rowIdx: rIdx }, { key: `b-cf-${c.column_key}-${r.fac.rowKey}`, value: val, rowIdx: rIdx, colIdx: 14 + cIdx })}
                                onChange={(e) => updateUniversalCell(target, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                        <td className="py-1 px-2 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {r.isDeleted && canEditVendorCells && (
                              <button type="button" onClick={() => stageRestoreRow(r.fac.rowKey, 'facility')} className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline">
                                {t('wb.ribbon.restoreRow')}
                              </button>
                            )}
                            <button type="button" onClick={() => void openRowHistory(r.fac.rowKey, r.fac.name, 'budget_line')} title={t('wb.tool.history')} className="p-1 rounded hover:bg-slate-200/60 text-slate-500">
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

        {/* SHEET 3: Subcontractor Rate Card (Full CRUD, TSV Paste, Fill Down, Custom Cols, Show Formulas, Show Deleted) */}
        {effectiveSheet === 'rate_card' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1220px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20 w-8 text-center">✓</th>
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
                  {activeSheetCustomCols.map((c) => (
                    <th key={c.id} className="py-2 px-2 border border-white/20 bg-indigo-700 text-start whitespace-nowrap">{c.label}</th>
                  ))}
                  <th className="py-2 px-2 border border-white/20 text-center w-20">{t('wb.tool.history')}</th>
                </tr>
              </thead>
              <tbody>
                {subRateRows.length === 0 ? (
                  <tr>
                    <td colSpan={13 + activeSheetCustomCols.length} className="p-6">
                      <GuidedEmptyState
                        icon={FileSpreadsheet}
                        title={t('empty.subRatesTitle')}
                        description={t('empty.workbookDesc')}
                        prerequisiteHint={
                          activeBudgetRows.length === 0 ? t('empty.subRatesPrereq') : undefined
                        }
                        theme={crispLight ? 'light' : 'dark'}
                        compact
                        primaryAction={
                          canAddRowsOnActiveSheet
                            ? {
                                label: t('empty.addRow'),
                                onClick: () => openCustomAddModal(),
                                icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        secondaryAction={
                          onOpenImport || onOpenSyncHub
                            ? {
                                label: t('empty.importExcel'),
                                onClick: () => {
                                  if (onOpenImport) onOpenImport(t('wb.sheet.rateCard'));
                                  else onOpenSyncHub?.();
                                },
                                icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        tertiaryAction={{
                          label: t('empty.downloadTemplate'),
                          onClick: () => void handleDownloadTemplate(),
                          icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                        }}
                      />
                    </td>
                  </tr>
                ) : (
                  subRateRows.map((r, rIdx) => {
                    const isSel = selectedRowKeys.includes(r.rowKey);
                    const rateFields: Array<{ key: 'waterCostM3' | 'asphaltKmRate' | 'nonAsphaltKmRate' | 'pumpyKmRate'; col: string }> = [
                      { key: 'waterCostM3', col: 'H' },
                      { key: 'asphaltKmRate', col: 'I' },
                      { key: 'nonAsphaltKmRate', col: 'J' },
                      { key: 'pumpyKmRate', col: 'K' },
                    ];
                    return (
                      <tr
                        key={r.rowKey}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            rowId: r.rowKey,
                            rowIndex: rIdx,
                            rowName: r.fac?.name ?? `Rate #${r.rowKey}`,
                            entityType: 'subcontractor_rate_line',
                            isDeleted: r.isDeleted,
                            target: { sheet: 'rate_card', rowId: r.rowKey, field: 'waterCostM3' },
                          });
                        }}
                        className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''} ${r.isDeleted ? 'opacity-60 line-through bg-red-50/40' : ''}`}
                      >
                        <td className={`${cellPadY} px-2 border-e ${gridBorder} text-center`}>
                          <input type="checkbox" checked={isSel} onChange={() => toggleSelectRow(r.rowKey)} />
                        </td>
                        <td
                          className={`py-0.5 px-2 border-e ${gridBorder} font-medium ${
                            getCellLockInfo('rate_card', r.rowKey, 'subcontractorId') ? 'bg-amber-50/90 ring-1 ring-inset ring-amber-400/70' : canEditVendorCells ? vendorCell : ''
                          }`}
                          title={getCellLockInfo('rate_card', r.rowKey, 'subcontractorId') ? formatLockTooltip(getCellLockInfo('rate_card', r.rowKey, 'subcontractorId')!) : r.subLabel}
                        >
                          {canEditVendorCells && !r.isDeleted && workspace.subcontractors.length > 0 ? (
                            <select
                              disabled={Boolean(getCellLockInfo('rate_card', r.rowKey, 'subcontractorId'))}
                              value={r.sr.subcontractorId}
                              onFocus={() => selectCell({ address: `A${r.excelRow}`, owner: 'vendor', formula: r.subLabel, displayValue: r.subLabel, editable: true, target: { sheet: 'rate_card', rowId: r.rowKey, field: 'subcontractorId' }, rowIdx: rIdx }, { key: `rc-sub-${r.rowKey}`, value: r.subLabel, rowIdx: rIdx, colIdx: 1 })}
                              onChange={(e) => updateUniversalCell({ sheet: 'rate_card', rowId: r.rowKey, field: 'subcontractorId' }, e.target.value)}
                              className="w-full bg-transparent outline-none text-xs font-medium"
                            >
                              {workspace.subcontractors.map((sub) => (
                                <option key={sub.subcontractorId} value={sub.subcontractorId} className="text-slate-900">
                                  {sub.vendorName}
                                </option>
                              ))}
                            </select>
                          ) : (
                            r.subLabel
                          )}
                        </td>
                        <td
                          className={`py-0.5 px-2.5 border-e ${gridBorder} ${
                            getCellLockInfo('rate_card', r.rowKey, 'facilityName') ? 'bg-amber-50/90 ring-1 ring-inset ring-amber-400/70' : canEditVendorCells ? clientCell : ''
                          }`}
                          title={getCellLockInfo('rate_card', r.rowKey, 'facilityName') ? formatLockTooltip(getCellLockInfo('rate_card', r.rowKey, 'facilityName')!) : r.displayFacilityName}
                        >
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-1">
                              {getCellLockInfo('rate_card', r.rowKey, 'facilityName') && (
                                <Lock className="w-3 h-3 text-amber-600 shrink-0" aria-hidden="true" />
                              )}
                              <input
                                list="wb-hf-datalist"
                                disabled={!canEditVendorCells || r.isDeleted || Boolean(getCellLockInfo('rate_card', r.rowKey, 'facilityName'))}
                                value={r.displayFacilityName}
                                onFocus={() => selectCell({ address: `B${r.excelRow}`, owner: 'vendor', formula: r.displayFacilityName, displayValue: r.displayFacilityName, editable: canEditVendorCells && !r.isDeleted, target: { sheet: 'rate_card', rowId: r.rowKey, field: 'facilityName' }, rowIdx: rIdx }, { key: `rc-fn-${r.rowKey}`, value: r.displayFacilityName, rowIdx: rIdx, colIdx: 2 })}
                                onChange={(e) => updateUniversalCell({ sheet: 'rate_card', rowId: r.rowKey, field: 'facilityName' }, e.target.value)}
                                className="w-full bg-transparent outline-none text-xs font-medium"
                              />
                            </div>
                            {!r.isStagedNew && draft.subRateDrafts[r.sr.id]?.facilityName !== undefined && (
                              <div className="flex items-center gap-1 text-[10px]">
                                <button
                                  type="button"
                                  onClick={() => setRowFacilityEditMode(`rc:${r.rowKey}`, 'rename_global')}
                                  className={`px-1.5 py-0.5 rounded font-medium ${
                                    (draft.facilityEditModes?.[`rc:${r.rowKey}`] ?? 'rename_global') === 'rename_global'
                                      ? 'bg-sky-600 text-white'
                                      : 'bg-slate-200 text-slate-700 hover:bg-slate-300'
                                  }`}
                                >
                                  {t('wb.hfEdit.renameEverywhere')}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRowFacilityEditMode(`rc:${r.rowKey}`, 'reassign_row')}
                                  className={`px-1.5 py-0.5 rounded font-medium ${
                                    draft.facilityEditModes?.[`rc:${r.rowKey}`] === 'reassign_row'
                                      ? 'bg-amber-600 text-white'
                                      : 'bg-slate-200 text-slate-700 hover:bg-slate-300'
                                  }`}
                                >
                                  {t('wb.hfEdit.thisRowOnly')}
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${canEditVendorCells ? clientCell : ''}`}>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            disabled={!canEditVendorCells || r.isDeleted || Boolean(getCellLockInfo('rate_card', r.rowKey, 'assignedMonthlyLiters'))}
                            value={r.assignedMonthlyLiters}
                            onFocus={() => selectCell({ address: `D${r.excelRow}`, owner: 'vendor', formula: String(r.assignedMonthlyLiters), displayValue: String(r.assignedMonthlyLiters), editable: canEditVendorCells && !r.isDeleted, target: { sheet: 'rate_card', rowId: r.rowKey, field: 'assignedMonthlyLiters' }, rowIdx: rIdx }, { key: `rc-ml-${r.rowKey}`, value: r.assignedMonthlyLiters, rowIdx: rIdx, colIdx: 3 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'rate_card', rowId: r.rowKey, field: 'assignedMonthlyLiters' }, e.target.value)}
                            className="w-24 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${canEditVendorCells ? clientCell : ''}`}>
                          <input
                            type="number"
                            min="1"
                            max="36"
                            disabled={!canEditVendorCells || r.isDeleted || Boolean(getCellLockInfo('rate_card', r.rowKey, 'durationMonths'))}
                            value={r.durationMonths}
                            onFocus={() => selectCell({ address: `G${r.excelRow}`, owner: 'vendor', formula: String(r.durationMonths), displayValue: String(r.durationMonths), editable: canEditVendorCells && !r.isDeleted, target: { sheet: 'rate_card', rowId: r.rowKey, field: 'durationMonths' }, rowIdx: rIdx }, { key: `rc-dm-${r.rowKey}`, value: r.durationMonths, rowIdx: rIdx, colIdx: 4 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'rate_card', rowId: r.rowKey, field: 'durationMonths' }, e.target.value)}
                            className="w-12 bg-transparent outline-none text-end tabular-nums"
                          />
                        </td>
                        {rateFields.map((rf, fIdx) => {
                          const val = r.sr[rf.key];
                          const target: UniversalCellTarget = { sheet: 'rate_card', rowId: r.rowKey, field: rf.key };
                          const cellLock = getCellLockInfo('rate_card', r.rowKey, rf.key);
                          return (
                            <td
                              key={rf.key}
                              title={cellLock ? formatLockTooltip(cellLock) : undefined}
                              className={`py-0.5 px-2 border-e ${gridBorder} ${cellLock ? 'bg-amber-50/90 ring-1 ring-inset ring-amber-400/70' : vendorCell}`}
                            >
                              <div className="flex items-center justify-end gap-1">
                                {cellLock && <Lock className="w-3 h-3 text-amber-600 shrink-0" aria-hidden="true" />}
                                <input
                                  type="number"
                                  min="0"
                                  step="0.05"
                                  disabled={!canEditVendorCells || r.isDeleted || Boolean(cellLock)}
                                  value={val}
                                  onClick={(e) => selectCell({ address: `${rf.col}${r.excelRow}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditVendorCells && !r.isDeleted && !cellLock, target, rowIdx: rIdx }, { key: `rc-${rf.key}-${r.rowKey}`, value: val, rowIdx: rIdx, colIdx: 5 + fIdx }, e)}
                                  onFocus={() => selectCell({ address: `${rf.col}${r.excelRow}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditVendorCells && !r.isDeleted && !cellLock, target, rowIdx: rIdx }, { key: `rc-${rf.key}-${r.rowKey}`, value: val, rowIdx: rIdx, colIdx: 5 + fIdx })}
                                  onPaste={(e) => {
                                    const raw = e.clipboardData.getData('text/plain');
                                    if (raw && (raw.includes('\t') || raw.includes('\n'))) {
                                      e.preventDefault();
                                      applyPastedText(raw, { sheet: 'rate_card', rowIdx: rIdx, field: rf.key });
                                    }
                                  }}
                                  onKeyDown={handleGridKeyDown}
                                  onChange={(e) => updateUniversalCell(target, e.target.value)}
                                  className="w-16 bg-transparent outline-none text-end tabular-nums"
                                />
                              </div>
                            </td>
                          );
                        })}
                        <td
                          title={r.zeroRateAnomaly ? 'Agreed rate is $0.00' : undefined}
                          onClick={(e) => selectCell({ address: `N${r.excelRow}`, owner: 'auto', formula: `=H${r.excelRow}+(L${r.excelRow}*I${r.excelRow})+(M${r.excelRow}*J${r.excelRow})`, displayValue: `$${r.calc.totalRateUsdM3.toFixed(2)}`, editable: false }, { key: `rc-tr-${r.rowKey}`, value: r.calc.totalRateUsdM3, rowIdx: rIdx, colIdx: 9 }, e)}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${highlightAnomalies && r.zeroRateAnomaly ? 'bg-amber-100 text-amber-900' : autoCell}`}
                        >
                          {showFormulas ? `=H${r.excelRow}+(L${r.excelRow}*I${r.excelRow})` : `$${r.calc.totalRateUsdM3.toFixed(2)}`}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `P${r.excelRow}`, owner: 'auto', formula: `=E${r.excelRow}*N${r.excelRow}`, displayValue: `$${r.calc.monthlyPayableUsd.toFixed(2)}`, editable: false }, { key: `rc-mp-${r.rowKey}`, value: r.calc.monthlyPayableUsd, rowIdx: rIdx, colIdx: 10 }, e)}
                          className={`${cellPadY} px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=E${r.excelRow}*N${r.excelRow}` : `$${r.calc.monthlyPayableUsd.toFixed(2)}`}
                        </td>
                        <td
                          onClick={(e) => selectCell({ address: `Q${r.excelRow}`, owner: 'auto', formula: `=P${r.excelRow}*G${r.excelRow}`, displayValue: `$${r.calc.contractedPayableUsd.toFixed(2)}`, editable: false }, { key: `rc-tp-${r.rowKey}`, value: r.calc.contractedPayableUsd, rowIdx: rIdx, colIdx: 11 }, e)}
                          className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-bold dir-ltr cursor-pointer ${autoCell}`}
                        >
                          {showFormulas ? `=P${r.excelRow}*G${r.excelRow}` : `$${r.calc.contractedPayableUsd.toFixed(2)}`}
                        </td>
                        {activeSheetCustomCols.map((c, cIdx) => {
                          const val = getCustomFieldValue('subcontractor_rate_card', r.rowKey, c.column_key);
                          const target: UniversalCellTarget = { sheet: 'rate_card', rowId: r.rowKey, field: c.column_key, isCustom: true, sheetKey: 'subcontractor_rate_card' };
                          return (
                            <td key={c.id} className={`py-0.5 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!canEditVendorCells || r.isDeleted}
                                value={val}
                                onFocus={() => selectCell({ address: `${c.label}@R${r.excelRow}`, owner: 'vendor', formula: val, displayValue: val, editable: canEditVendorCells && !r.isDeleted, target, rowIdx: rIdx }, { key: `rc-cf-${c.column_key}-${r.rowKey}`, value: val, rowIdx: rIdx, colIdx: 12 + cIdx })}
                                onChange={(e) => updateUniversalCell(target, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                        <td className="py-1 px-2 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {r.isDeleted && canEditVendorCells && (
                              <button type="button" onClick={() => stageRestoreRow(r.rowKey, 'subcontractor_rate_line')} className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline">
                                {t('wb.ribbon.restoreRow')}
                              </button>
                            )}
                            <button type="button" onClick={() => void openRowHistory(r.rowKey, r.fac?.name ?? `Rate #${r.rowKey}`, 'subcontractor_rate_line')} title={t('wb.tool.history')} className="p-1 rounded hover:bg-slate-200/60 text-slate-500">
                              <History className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 4: Daily Delivery Log 365 (Sticky Facility + Total L + Total m3 + Active Days + Earned USD + TSV Paste + Cut/Clear/FillDown!) */}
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
                    <option key={mName} value={String(idx + 1)}>{mName} {year}</option>
                  ))}
                </select>
              </div>
            </div>
            {activeBudgetRows.length === 0 ? (
              <GuidedEmptyState
                icon={CalendarIcon}
                title={t('empty.matrixTitle')}
                description={t('empty.workbookDesc')}
                prerequisiteHint={t('empty.workbookDailyPrereq')}
                theme={crispLight ? 'light' : 'dark'}
                primaryAction={
                  canEditClientCells || canEditVendorCells
                    ? {
                        label: t('empty.addRow'),
                        onClick: () => {
                          setActiveSheet('budget');
                          openCustomAddModal();
                        },
                        icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                      }
                    : undefined
                }
                secondaryAction={
                  onOpenImport || onOpenSyncHub
                    ? {
                        label: t('empty.importExcel'),
                        onClick: () => {
                          if (onOpenImport) onOpenImport(t('wb.sheet.dailyLog'));
                          else onOpenSyncHub?.();
                        },
                        icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                      }
                    : undefined
                }
                tertiaryAction={{
                  label: t('empty.downloadTemplate'),
                  onClick: () => void handleDownloadTemplate(),
                  icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                }}
              />
            ) : (
            <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
              <table
                style={{ width: `${624 + visibleDays.length * 72}px` }}
                className="text-xs table-fixed border-separate border-spacing-0 text-start"
              >
                <colgroup>
                  <col style={{ width: '230px' }} />
                  <col style={{ width: '108px' }} />
                  <col style={{ width: '88px' }} />
                  <col style={{ width: '88px' }} />
                  <col style={{ width: '110px' }} />
                  {visibleDays.map((d) => (
                    <col key={`col-${d.isoDate}`} style={{ width: '72px' }} />
                  ))}
                </colgroup>
                <thead>
                  <tr className="bg-[#1B54B2] text-white">
                    <th
                      style={{ insetInlineStart: '0px', width: '230px' }}
                      className="box-border py-2 px-3 border-b border-e border-white/25 sticky bg-[#1B54B2] z-30 text-start overflow-hidden text-ellipsis whitespace-nowrap"
                    >
                      {t('wb.col.facility')}
                    </th>
                    <th
                      style={{ insetInlineStart: '230px', width: '108px' }}
                      className="box-border py-2 px-2 border-b border-e border-white/25 sticky bg-[#174899] z-30 text-end overflow-hidden text-ellipsis whitespace-nowrap"
                    >
                      {t('wb.col.totalLiters')}
                    </th>
                    <th
                      style={{ insetInlineStart: '338px', width: '88px' }}
                      className="box-border py-2 px-2 border-b border-e border-white/25 sticky bg-[#174899] z-30 text-end overflow-hidden text-ellipsis whitespace-nowrap"
                    >
                      {t('wb.col.totalM3')}
                    </th>
                    <th
                      style={{ insetInlineStart: '426px', width: '88px' }}
                      className="box-border py-2 px-2 border-b border-e border-white/25 sticky bg-[#174899] z-30 text-end overflow-hidden text-ellipsis whitespace-nowrap"
                    >
                      {t('wb.col.activeDays')}
                    </th>
                    <th
                      style={{ insetInlineStart: '514px', width: '110px' }}
                      className="box-border py-2 px-2 border-b border-e-2 border-white/40 sticky bg-[#174899] z-30 text-end overflow-hidden text-ellipsis whitespace-nowrap shadow-sm"
                    >
                      {t('wb.col.earnedUsd')}
                    </th>
                    {visibleDays.map((d) => (
                      <th
                        key={d.isoDate}
                        className={`box-border py-1 px-1 border-b border-e border-white/20 text-center z-0 ${d.isYemenWeekend ? 'bg-[#B88B00] text-white' : 'bg-[#1E6C9E] text-white'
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
                  {activeBudgetRows.map((r, rIdx) => {
                    const opaqueStickyFac = crispLight ? 'bg-slate-50 text-slate-900' : 'bg-[#0F172A] text-slate-100';
                    const opaqueStickyAuto = crispLight ? 'bg-[#EEF7F3] text-slate-900' : 'bg-[#0F241D] text-emerald-100';
                    return (
                      <tr key={r.fac.rowKey}>
                        <td
                          style={{ insetInlineStart: '0px', width: '230px' }}
                          className={`box-border ${cellPadY} px-3 border-b border-e ${gridBorder} sticky z-20 font-medium overflow-hidden text-ellipsis whitespace-nowrap ${opaqueStickyFac}`}
                          title={r.fac.name}
                        >
                          {r.fac.name}
                        </td>
                        <td
                          style={{ insetInlineStart: '230px', width: '108px' }}
                          onClick={(e) => selectCell({ address: `E${r.excelRow + 1}`, owner: 'auto', formula: `=SUM(I${r.excelRow + 1}:NI${r.excelRow + 1})`, displayValue: r.deliveredLiters.toLocaleString(), editable: false }, { key: `dl-tl-${r.fac.rowKey}`, value: r.deliveredLiters, rowIdx: rIdx, colIdx: 1 }, e)}
                          className={`box-border ${cellPadY} px-2 border-b border-e ${gridBorder} sticky z-20 text-end tabular-nums font-bold cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap ${opaqueStickyAuto}`}
                        >
                          {showFormulas ? `=SUM(I${r.excelRow + 1}:NI${r.excelRow + 1})` : r.deliveredLiters.toLocaleString()}
                        </td>
                        <td
                          style={{ insetInlineStart: '338px', width: '88px' }}
                          onClick={(e) => selectCell({ address: `F${r.excelRow + 1}`, owner: 'auto', formula: `=E${r.excelRow + 1}/1000`, displayValue: r.deliveredM3.toFixed(1), editable: false }, { key: `dl-m3-${r.fac.rowKey}`, value: r.deliveredM3, rowIdx: rIdx, colIdx: 2 }, e)}
                          className={`box-border ${cellPadY} px-2 border-b border-e ${gridBorder} sticky z-20 text-end tabular-nums cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap ${opaqueStickyAuto}`}
                        >
                          {showFormulas ? `=E${r.excelRow + 1}/1000` : r.deliveredM3.toFixed(1)}
                        </td>
                        <td
                          style={{ insetInlineStart: '426px', width: '88px' }}
                          onClick={(e) => selectCell({ address: `H${r.excelRow + 1}`, owner: 'auto', formula: `=COUNTIF(I${r.excelRow + 1}:NI${r.excelRow + 1},">0")`, displayValue: String(r.activeDays), editable: false }, { key: `dl-ad-${r.fac.rowKey}`, value: r.activeDays, rowIdx: rIdx, colIdx: 3 }, e)}
                          className={`box-border ${cellPadY} px-2 border-b border-e ${gridBorder} sticky z-20 text-end tabular-nums cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap ${opaqueStickyAuto}`}
                        >
                          {showFormulas ? `=COUNTIF(>0)` : r.activeDays}
                        </td>
                        <td
                          style={{ insetInlineStart: '514px', width: '110px' }}
                          onClick={(e) => selectCell({ address: `G${r.excelRow + 1}`, owner: 'auto', formula: `=F${r.excelRow + 1}*${r.effectiveUnitRateUsdM3.toFixed(2)}`, displayValue: `$${r.deliveredUsd.toFixed(2)}`, editable: false }, { key: `dl-usd-${r.fac.rowKey}`, value: r.deliveredUsd, rowIdx: rIdx, colIdx: 4 }, e)}
                          className={`box-border ${cellPadY} px-2 border-b border-e-2 ${crispLight ? 'border-e-slate-400' : 'border-e-slate-600'} ${gridBorder} sticky z-20 text-end tabular-nums font-bold dir-ltr cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap ${opaqueStickyAuto}`}
                        >
                          {showFormulas ? `=F${r.excelRow + 1}*D${r.excelRow + 1}` : `$${r.deliveredUsd.toFixed(2)}`}
                        </td>
                        {visibleDays.map((d, dIdx) => {
                          const key = `${r.fac.id}|${d.isoDate}`;
                          const val = deliveryMap.get(key) ?? 0;
                          const target: UniversalCellTarget = {
                            sheet: 'daily_log',
                            rowId: r.fac.rowKey,
                            field: d.isoDate,
                            isoDate: d.isoDate,
                          };
                          const cellSelKey = `dl-cell-${r.fac.rowKey}-${d.isoDate}`;
                          return (
                            <td
                              key={d.isoDate}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                selectCell(
                                  { address: `${d.isoDate}@R${r.excelRow + 1}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditDailyCells, target, rowIdx: rIdx, dateIdx: dIdx },
                                  { key: cellSelKey, value: val, rowIdx: rIdx, colIdx: 5 + dIdx },
                                );
                                setContextMenu({
                                  x: e.clientX,
                                  y: e.clientY,
                                  rowId: r.fac.rowKey,
                                  rowIndex: rIdx,
                                  rowName: `${r.fac.name} (${d.isoDate})`,
                                  entityType: 'facility',
                                  isDeleted: false,
                                  target,
                                });
                              }}
                              className={`relative z-0 box-border p-0.5 border-b border-e ${gridBorder} ${isCellSelected(cellSelKey) ? 'ring-2 ring-inset ring-sky-500' : ''
                                } ${d.isYemenWeekend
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
                                onClick={(e) =>
                                  selectCell(
                                    { address: `${d.isoDate}@R${r.excelRow + 1}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditDailyCells, target, rowIdx: rIdx, dateIdx: dIdx },
                                    { key: cellSelKey, value: val, rowIdx: rIdx, colIdx: 5 + dIdx },
                                    e,
                                  )
                                }
                                onFocus={() =>
                                  selectCell(
                                    { address: `${d.isoDate}@R${r.excelRow + 1}`, owner: 'vendor', formula: String(val), displayValue: String(val), editable: canEditDailyCells, target, rowIdx: rIdx, dateIdx: dIdx },
                                    { key: cellSelKey, value: val, rowIdx: rIdx, colIdx: 5 + dIdx },
                                  )
                                }
                                onPaste={(e) => {
                                  const raw = e.clipboardData.getData('text/plain');
                                  if (raw && (raw.includes('\t') || raw.includes('\n'))) {
                                    e.preventDefault();
                                    applyPastedText(raw, { sheet: 'daily_log', rowIdx: rIdx, field: d.isoDate, dateIdx: dIdx });
                                  }
                                }}
                                onKeyDown={handleGridKeyDown}
                                onChange={(e) => updateUniversalCell(target, e.target.value)}
                                className="w-full px-1 py-1 bg-transparent outline-none text-end tabular-nums text-[11px]"
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            )}
          </div>
        )}

        {/* SHEET 5: Waybill & Trip Log (Inline Editable + Add/Duplicate/Delete/Restore + TSV Paste + Anomalies) */}
        {effectiveSheet === 'waybills' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1100px]">
              <thead>
                <tr className="bg-[#1B54B2] text-white">
                  <th className="py-2 px-2 border border-white/20 w-8 text-center">✓</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.date')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.waybill')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[200px]">{t('wb.col.facility')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.plate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.driver')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.deliveredL')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.frc')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.clean')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.sign')}</th>
                  {activeSheetCustomCols.map((c) => (
                    <th key={c.id} className="py-2 px-2 border border-white/20 bg-indigo-700 text-start whitespace-nowrap">{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {waybillRows.length === 0 ? (
                  <tr>
                    <td colSpan={10 + activeSheetCustomCols.length} className="p-6">
                      <GuidedEmptyState
                        icon={FileSpreadsheet}
                        title={t('empty.deliveriesLogTitle')}
                        description={t('empty.workbookDesc')}
                        theme={crispLight ? 'light' : 'dark'}
                        compact
                        primaryAction={
                          canAddRowsOnActiveSheet
                            ? {
                                label: t('empty.addRow'),
                                onClick: () => openCustomAddModal(),
                                icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        secondaryAction={
                          onOpenImport || onOpenSyncHub
                            ? {
                                label: t('empty.importExcel'),
                                onClick: () => {
                                  if (onOpenImport) onOpenImport(t('wb.sheet.waybill'));
                                  else onOpenSyncHub?.();
                                },
                                icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        tertiaryAction={{
                          label: t('empty.downloadTemplate'),
                          onClick: () => void handleDownloadTemplate(),
                          icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                        }}
                      />
                    </td>
                  </tr>
                ) : (
                  waybillRows.map((item, rIdx) => {
                    const d = item.row;
                    const frcVal = Number(d.frcMgL ?? 0);
                    const frcOk = frcVal >= 0.2 && frcVal <= 0.5;
                    const rowEditable = canEditWaybillCells && !item.isSignedLocked && !item.isDeleted;
                    const isSel = selectedRowKeys.includes(item.rowKey);
                    return (
                      <tr
                        key={item.rowKey}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            rowId: item.rowKey,
                            rowIndex: rIdx,
                            rowName: d.waybillNo || item.facilityName,
                            entityType: 'waybill_trip_log',
                            isDeleted: item.isDeleted,
                            target: { sheet: 'waybills', rowId: item.rowKey, field: 'qtyLiters', readOnly: !rowEditable },
                          });
                        }}
                        className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''} ${item.isDeleted ? 'opacity-60 line-through bg-red-50/40' : highlightAnomalies && !frcOk ? 'bg-red-50/60' : ''}`}
                      >
                        <td className={`${cellPadY} px-2 border-e ${gridBorder} text-center`}>
                          <input type="checkbox" checked={isSel} onChange={() => toggleSelectRow(item.rowKey)} />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-mono dir-ltr ${rowEditable ? vendorCell : ''}`}>
                          <input
                            type="date"
                            disabled={!rowEditable}
                            value={d.deliveryDate}
                            onFocus={() => selectCell({ address: `WB-DT@${rIdx + 1}`, owner: 'vendor', formula: d.deliveryDate, displayValue: d.deliveryDate, editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'deliveryDate' }, rowIdx: rIdx }, { key: `wb-dt-${item.rowKey}`, value: d.deliveryDate, rowIdx: rIdx, colIdx: 1 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'deliveryDate' }, e.target.value)}
                            className="bg-transparent outline-none text-xs w-28"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-mono dir-ltr ${rowEditable ? vendorCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={d.waybillNo}
                            onFocus={() => selectCell({ address: `WB-NO@${rIdx + 1}`, owner: 'vendor', formula: d.waybillNo, displayValue: d.waybillNo, editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'waybillNo' }, rowIdx: rIdx }, { key: `wb-no-${item.rowKey}`, value: d.waybillNo, rowIdx: rIdx, colIdx: 2 })}
                            onPaste={(e) => {
                              const raw = e.clipboardData.getData('text/plain');
                              if (raw && (raw.includes('\t') || raw.includes('\n'))) {
                                e.preventDefault();
                                applyPastedText(raw, { sheet: 'waybills', rowIdx: rIdx, field: 'waybillNo' });
                              }
                            }}
                            onChange={(e) => updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'waybillNo' }, e.target.value)}
                            className="bg-transparent outline-none text-xs w-32"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-medium ${rowEditable ? vendorCell : ''}`}>
                          {rowEditable && workspace.facilities.length > 0 ? (
                            <select
                              value={d.facilityId}
                              onFocus={() => selectCell({ address: `WB-HF@${rIdx + 1}`, owner: 'vendor', formula: item.facilityName, displayValue: item.facilityName, editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'facilityId' }, rowIdx: rIdx }, { key: `wb-hf-${item.rowKey}`, value: item.facilityName, rowIdx: rIdx, colIdx: 3 })}
                              onChange={(e) => {
                                const nextId = Number(e.target.value);
                                const nextFac = workspace.facilities.find((f) => f.id === nextId);
                                updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'facilityId' }, String(nextId));
                                if (nextFac) {
                                  updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'facilityName' }, nextFac.name);
                                }
                              }}
                              className="w-full bg-transparent outline-none text-xs font-medium"
                            >
                              {workspace.facilities.map((fac) => (
                                <option key={fac.id} value={fac.id} className="text-slate-900">
                                  {fac.name}
                                </option>
                              ))}
                            </select>
                          ) : (
                            item.facilityName
                          )}
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-mono ${rowEditable ? vendorCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={d.truckPlate}
                            onFocus={() => selectCell({ address: `WB-PL@${rIdx + 1}`, owner: 'vendor', formula: d.truckPlate, displayValue: d.truckPlate, editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'truckPlate' }, rowIdx: rIdx }, { key: `wb-pl-${item.rowKey}`, value: d.truckPlate, rowIdx: rIdx, colIdx: 4 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'truckPlate' }, e.target.value)}
                            className="bg-transparent outline-none text-xs w-24"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${rowEditable ? vendorCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={d.driverName}
                            onFocus={() => selectCell({ address: `WB-DR@${rIdx + 1}`, owner: 'vendor', formula: d.driverName, displayValue: d.driverName, editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'driverName' }, rowIdx: rIdx }, { key: `wb-dr-${item.rowKey}`, value: d.driverName, rowIdx: rIdx, colIdx: 5 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'driverName' }, e.target.value)}
                            className="bg-transparent outline-none text-xs w-28"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${rowEditable ? vendorCell : ''}`}>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            disabled={!rowEditable}
                            value={d.qtyLiters}
                            onClick={(e) => selectCell({ address: `WB-QTY@${rIdx + 1}`, owner: 'vendor', formula: String(d.qtyLiters), displayValue: String(d.qtyLiters), editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'qtyLiters' }, rowIdx: rIdx }, { key: `wb-qty-${item.rowKey}`, value: d.qtyLiters, rowIdx: rIdx, colIdx: 6 }, e)}
                            onFocus={() => selectCell({ address: `WB-QTY@${rIdx + 1}`, owner: 'vendor', formula: String(d.qtyLiters), displayValue: String(d.qtyLiters), editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'qtyLiters' }, rowIdx: rIdx }, { key: `wb-qty-${item.rowKey}`, value: d.qtyLiters, rowIdx: rIdx, colIdx: 6 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'qtyLiters' }, e.target.value)}
                            className="bg-transparent outline-none text-end tabular-nums text-xs w-20 font-semibold"
                          />
                        </td>
                        <td
                          title={!frcOk ? t('wb.frcOutOfRange') : undefined}
                          className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${frcOk ? 'text-emerald-700 font-semibold' : highlightAnomalies ? 'bg-red-100 text-red-700 font-bold' : ''}`}
                        >
                          <input
                            type="number"
                            min="0"
                            max="5"
                            step="0.05"
                            disabled={!rowEditable}
                            value={frcVal}
                            onFocus={() => selectCell({ address: `WB-FRC@${rIdx + 1}`, owner: 'vendor', formula: String(frcVal), displayValue: String(frcVal), editable: rowEditable, target: { sheet: 'waybills', rowId: item.rowKey, field: 'frcMgL' }, rowIdx: rIdx }, { key: `wb-frc-${item.rowKey}`, value: frcVal, rowIdx: rIdx, colIdx: 7 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'waybills', rowId: item.rowKey, field: 'frcMgL' }, e.target.value)}
                            className="bg-transparent outline-none text-end tabular-nums text-xs w-14"
                          />
                        </td>
                        <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{d.tankerClean ? '✓' : '✕'}</td>
                        <td className={`${cellPadY} px-3 font-medium ${!d.podSigned && highlightAnomalies ? 'text-amber-700 bg-amber-50/70' : 'text-emerald-700'}`}>
                          {item.isDeleted && canDeleteRowsOnActiveSheet ? (
                            <button type="button" onClick={() => stageRestoreRow(item.rowKey, 'waybill_trip_log')} className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline">
                              {t('wb.ribbon.restoreRow')}
                            </button>
                          ) : d.podSigned ? (
                            <span className="inline-flex items-center gap-1"><Lock className="w-3 h-3" /> {t('wb.podSigned')}</span>
                          ) : (
                            t('wb.anomalyUnsignedPod')
                          )}
                        </td>
                        {activeSheetCustomCols.map((c, cIdx) => {
                          const val = getCustomFieldValue('waybill_trip_log', item.rowKey, c.column_key);
                          const target: UniversalCellTarget = { sheet: 'waybills', rowId: item.rowKey, field: c.column_key, isCustom: true, sheetKey: 'waybill_trip_log' };
                          return (
                            <td key={c.id} className={`py-0.5 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!rowEditable}
                                value={val}
                                onFocus={() => selectCell({ address: `${c.label}@WB${rIdx + 1}`, owner: 'vendor', formula: val, displayValue: val, editable: rowEditable, target, rowIdx: rIdx }, { key: `wb-cf-${c.column_key}-${item.rowKey}`, value: val, rowIdx: rIdx, colIdx: 10 + cIdx })}
                                onChange={(e) => updateUniversalCell(target, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 6: Periodic Reports (Read-Only Derived + Show Formulas + Multi-Cell Stats) */}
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
                {monthlyRollups.map((m, mIdx) => {
                  const rowNum = mIdx + 6;
                  return (
                    <tr key={m.monthIndex} className={`border-b ${gridBorder}`}>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} font-medium`}>{m.label}</td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{m.activeDays}</td>
                      <td
                        onClick={(e) => selectCell({ address: `C${rowNum}`, owner: 'auto', formula: `=SUMIFS('Daily Delivery Log'!$I$27:$NI$27,Month=${mIdx + 1})`, displayValue: String(m.liters), editable: false }, { key: `pr-l-${mIdx}`, value: m.liters, rowIdx: mIdx, colIdx: 2 }, e)}
                        className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums font-semibold cursor-pointer ${isCellSelected(`pr-l-${mIdx}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                      >
                        {showFormulas ? `=SUMIFS(DailyLog,M${mIdx + 1})` : m.liters.toLocaleString()}
                      </td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{showFormulas ? `=C${rowNum}/1000` : m.m3.toFixed(1)}</td>
                      <td
                        onClick={(e) => selectCell({ address: `E${rowNum}`, owner: 'auto', formula: `=D${rowNum}*AvgRate`, displayValue: m.usd.toFixed(2), editable: false }, { key: `pr-u-${mIdx}`, value: m.usd, rowIdx: mIdx, colIdx: 4 }, e)}
                        className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums dir-ltr font-semibold cursor-pointer ${autoCell} ${isCellSelected(`pr-u-${mIdx}`) ? 'ring-2 ring-inset ring-sky-500' : ''}`}
                      >
                        {showFormulas ? `=D${rowNum}*AvgRate` : `$${m.usd.toFixed(2)}`}
                      </td>
                      <td className={`${cellPadY} px-3 border-e ${gridBorder} text-end tabular-nums`}>{showFormulas ? `=IF($C$18=0,0,C${rowNum}/$C$18)` : `${m.share.toFixed(1)}%`}</td>
                      <td className={`${cellPadY} px-3 text-end tabular-nums`}>{m.targetMonthlyL.toLocaleString()}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className={`font-bold border-t-2 ${crispLight ? 'bg-sky-100/80 border-[#1B54B2] text-[#1B54B2]' : 'bg-slate-900 border-sky-700 text-sky-200'}`}>
                  <td className="py-2 px-3">{t('wb.annualTotal')}</td>
                  <td className="py-2 px-3 text-end tabular-nums">{monthlyRollups.reduce((s, m) => s + m.activeDays, 0)}</td>
                  <td className="py-2 px-3 text-end tabular-nums">{showFormulas ? '=SUM(C6:C17)' : monthlyRollups.reduce((s, m) => s + m.liters, 0).toLocaleString()}</td>
                  <td className="py-2 px-3 text-end tabular-nums">{showFormulas ? '=SUM(D6:D17)' : monthlyRollups.reduce((s, m) => s + m.m3, 0).toFixed(1)}</td>
                  <td className="py-2 px-3 text-end tabular-nums dir-ltr">{showFormulas ? '=SUM(E6:E17)' : `$${monthlyRollups.reduce((s, m) => s + m.usd, 0).toFixed(2)}`}</td>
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
                      <div key={wd} className={`py-1 ${wi >= 5 ? 'bg-[#B88B00] text-white' : 'bg-[#1E8FBC] text-white'}`}>{wd}</div>
                    ))}
                    {Array.from({ length: firstWeekday }).map((_, pad) => (
                      <div key={`pad-${pad}`} className={`py-1.5 ${cellBase}`} />
                    ))}
                    {monthDays.map((d) => {
                      const hasDel = activeDatesSet.has(d.isoDate);
                      return (
                        <div
                          key={d.isoDate}
                          className={`py-1.5 border-t border-e ${gridBorder} tabular-nums ${hasDel ? 'bg-emerald-500 text-white font-bold' : d.isYemenWeekend ? weekendCell : cellBase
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

        {/* SHEET 8: Reference Rates (Protected by default; Vendor Admin Unlock / Inline Edit / Add / Soft-Delete) */}
        {effectiveSheet === 'lta' && (
          <div className="space-y-2.5">
            <div
              className={`rounded-md border px-3.5 py-2 text-xs flex flex-wrap items-center justify-between gap-2 text-start ${
                ltaUnlocked && isAdmin
                  ? 'border-amber-400 bg-amber-50 text-amber-900'
                  : crispLight
                    ? 'border-slate-300 bg-slate-50 text-slate-700'
                    : 'border-slate-700 bg-slate-900/60 text-slate-300'
              }`}
            >
              <div className="flex items-center gap-2">
                {ltaUnlocked && isAdmin ? (
                  <Unlock className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
                ) : (
                  <Lock className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
                )}
                <span>{ltaUnlocked && isAdmin ? t('wb.lta.unlockedBanner') : t('wb.lta.lockedBanner')}</span>
              </div>
              <span className="font-mono text-[11px] opacity-75 dir-ltr">{t('lta.destinationCount', { count: String(effectiveLtaRates.length) })}</span>
            </div>

            {effectiveLtaRates.length === 0 ? (
              <GuidedEmptyState
                icon={FileSpreadsheet}
                title={t('lta.emptyTitle')}
                description={t('lta.emptyDesc')}
                theme={crispLight ? 'light' : 'dark'}
                compact
                primaryAction={
                  isAdmin && !isWriteBlocked
                    ? {
                        label: t('lta.addRateRow'),
                        onClick: () => {
                          setLtaUnlocked(true);
                          setAddedLtaRows((prev) => [
                            ...prev,
                            {
                              id: -(Date.now() % 1000000),
                              hubFo: '',
                              destination: '',
                              lookupKey: '',
                              waterCostM3: 0,
                              asphaltKmRate: 0,
                              nonAsphaltKmRate: 0,
                              pumpyKmRate: 0,
                              isNew: true,
                            },
                          ]);
                        },
                        icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                      }
                    : undefined
                }
                secondaryAction={
                  onOpenImport || onOpenSyncHub
                    ? {
                        label: t('empty.importExcel'),
                        onClick: () => {
                          if (onOpenImport) onOpenImport(t('wb.sheet.lta'));
                          else onOpenSyncHub?.();
                        },
                        icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                      }
                    : undefined
                }
                tertiaryAction={{
                  label: t('empty.downloadTemplate'),
                  onClick: () => void handleDownloadTemplate(),
                  icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                }}
              />
            ) : (
            <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
              <table className="w-full text-xs border-collapse text-start">
                <thead>
                  <tr className="bg-[#1B54B2] text-white">
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.lta.hubFo')}</th>
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.lta.destination')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.waterRate')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.asphaltRate')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.nonAsphaltRate')}</th>
                    <th className="py-2 px-3 border border-white/20 text-end">{t('wb.col.pumpyRate')}</th>
                    <th className="py-2 px-3 border border-white/20 text-start">{t('wb.lta.lookupKey')}</th>
                    {ltaUnlocked && isAdmin && !isWriteBlocked && (
                      <th className="py-2 px-2 border border-white/20 text-center w-12">{t('rowActions.actions')}</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {effectiveLtaRates
                    .filter((r) => {
                      const q = searchQuery.trim().toLowerCase();
                      return !q || `${r.hubFo} ${r.destination} ${r.lookupKey}`.toLowerCase().includes(q);
                    })
                    .map((r, rIdx) => {
                      const idKey = String(r.id);
                      const patch = ltaRateDrafts[idKey] ?? {};
                      const curHub = patch.hubFo ?? r.hubFo;
                      const curDest = patch.destination ?? r.destination;
                      const curWater = patch.waterCostM3 ?? r.waterCostM3;
                      const curAsp = patch.asphaltKmRate ?? r.asphaltKmRate;
                      const curNonAsp = patch.nonAsphaltKmRate ?? r.nonAsphaltKmRate;
                      const curPumpy = patch.pumpyKmRate ?? r.pumpyKmRate;
                      const curLookup = curHub && curDest ? `${curHub} | ${curDest}` : r.lookupKey;
                      const editable = isAdmin && ltaUnlocked && !isWriteBlocked;

                      const updateLtaCell = (field: keyof LiveLtaRateRow, rawVal: string) => {
                        const val =
                          field === 'hubFo' || field === 'destination' || field === 'lookupKey'
                            ? rawVal
                            : Math.max(0, Number(rawVal) || 0);
                        if (r.isNew) {
                          setAddedLtaRows((prev) =>
                            prev.map((row) => (String(row.id) === idKey ? { ...row, [field]: val } : row)),
                          );
                        } else {
                          setLtaRateDrafts((prev) => ({
                            ...prev,
                            [idKey]: { ...(prev[idKey] ?? {}), [field]: val },
                          }));
                        }
                      };

                      return (
                        <tr
                          key={idKey}
                          onClick={(e) =>
                            selectCell(
                              {
                                address: `REF#${rIdx + 1}`,
                                owner: editable ? 'vendor' : 'locked',
                                formula: editable ? 'Contract Rate Card (Editable — Vendor Admin)' : 'Contract Rate Card (Read-Only)',
                                displayValue: curLookup,
                                editable,
                              },
                              { key: `lta-${idKey}`, value: curAsp, rowIdx: rIdx, colIdx: 3 },
                              e,
                            )
                          }
                          className={`border-b ${gridBorder} ${
                            r.isNew ? 'bg-emerald-50/40' : Object.keys(patch).length > 0 ? 'bg-amber-50/50' : ''
                          } ${isCellSelected(`lta-${idKey}`) ? 'ring-1 ring-inset ring-sky-400' : ''}`}
                        >
                          <td className={`${cellPadY} px-2.5 border-e ${gridBorder} font-medium`}>
                            {editable ? (
                              <input
                                type="text"
                                value={curHub}
                                onChange={(e) => updateLtaCell('hubFo', e.target.value)}
                                className="w-full min-w-[110px] px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50/60 text-slate-900 text-xs"
                              />
                            ) : (
                              curHub
                            )}
                          </td>
                          <td className={`${cellPadY} px-2.5 border-e ${gridBorder} font-medium`}>
                            {editable ? (
                              <input
                                type="text"
                                value={curDest}
                                onChange={(e) => updateLtaCell('destination', e.target.value)}
                                placeholder={t('wb.lta.destination')}
                                className="w-full min-w-[120px] px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50/60 text-slate-900 text-xs"
                              />
                            ) : (
                              curDest
                            )}
                          </td>
                          {([
                            ['waterCostM3', curWater],
                            ['asphaltKmRate', curAsp],
                            ['nonAsphaltKmRate', curNonAsp],
                            ['pumpyKmRate', curPumpy],
                          ] as const).map(([fld, numVal]) => (
                            <td key={fld} className={`${cellPadY} px-2.5 border-e ${gridBorder} text-end tabular-nums dir-ltr`}>
                              {editable ? (
                                <input
                                  type="number"
                                  step="0.05"
                                  min="0"
                                  value={numVal}
                                  onChange={(e) => updateLtaCell(fld, e.target.value)}
                                  className="w-20 px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50/60 text-slate-900 text-end tabular-nums text-xs"
                                />
                              ) : (
                                `$${numVal.toFixed(2)}`
                              )}
                            </td>
                          ))}
                          <td className={`${cellPadY} px-2.5 border-e ${gridBorder} text-slate-500 font-mono text-[11px]`}>
                            {curLookup}
                          </td>
                          {editable && (
                            <td className={`${cellPadY} px-2 text-center`}>
                              <button
                                type="button"
                                title={t('rowActions.softDelete')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (r.isNew) {
                                    setAddedLtaRows((prev) => prev.filter((row) => String(row.id) !== idKey));
                                  } else {
                                    setLtaSoftDeleteIds((prev) => [...prev, Number(r.id)]);
                                    setLtaRateDrafts((prev) => {
                                      const next = { ...prev };
                                      delete next[idKey];
                                      return next;
                                    });
                                  }
                                }}
                                className="p-1 rounded text-red-600 hover:bg-red-100"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
            )}
          </div>
        )}

        {/* SHEET 9: Beneficiaries & HFs (Inline Editable + Add/Duplicate/Delete/Restore + Custom Cols) */}
        {effectiveSheet === 'beneficiaries' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[1000px]">
              <thead>
                <tr className="bg-[#1E6C9E] text-white">
                  <th className="py-2 px-2 border border-white/20 w-8 text-center">✓</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.beneficiaries.hfCode')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[240px]">{t('vcp.beneficiaries.hfName')}</th>
                  {!isSub && <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.client')}</th>}
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[190px]">{t('vcp.beneficiaries.hubDest')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.beneficiaries.monthlyLiters')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.beneficiaries.durationMonths')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.status')}</th>
                  {activeSheetCustomCols.map((c) => (
                    <th key={c.id} className="py-2 px-2 border border-white/20 bg-indigo-700 text-start whitespace-nowrap">{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {budgetRows.length === 0 ? (
                  <tr>
                    <td colSpan={8 + activeSheetCustomCols.length} className="p-6">
                      <GuidedEmptyState
                        icon={FileSpreadsheet}
                        title={t('empty.workbookTitle')}
                        description={t('empty.workbookDesc')}
                        theme={crispLight ? 'light' : 'dark'}
                        compact
                        primaryAction={
                          canAddRowsOnActiveSheet
                            ? {
                                label: t('empty.addRow'),
                                onClick: () => openCustomAddModal(),
                                icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        secondaryAction={
                          onOpenImport || onOpenSyncHub
                            ? {
                                label: t('empty.importExcel'),
                                onClick: () => {
                                  if (onOpenImport) onOpenImport(t('wb.sheet.beneficiaries'));
                                  else onOpenSyncHub?.();
                                },
                                icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        tertiaryAction={{
                          label: t('empty.downloadTemplate'),
                          onClick: () => void handleDownloadTemplate(),
                          icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                        }}
                      />
                    </td>
                  </tr>
                ) : (
                  budgetRows.map((r, rIdx) => {
                    const isSel = selectedRowKeys.includes(r.fac.rowKey);
                    const rowEditable = canEditClientCells && !r.isDeleted;
                    return (
                      <tr
                        key={r.fac.rowKey}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            rowId: r.fac.rowKey,
                            rowIndex: rIdx,
                            rowName: r.fac.name,
                            entityType: 'beneficiary_hf',
                            isDeleted: r.isDeleted,
                            target: { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'name' },
                          });
                        }}
                        className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''} ${r.isDeleted ? 'opacity-60 line-through bg-red-50/40' : ''}`}
                      >
                        <td className={`${cellPadY} px-2 border-e ${gridBorder} text-center`}>
                          <input type="checkbox" checked={isSel} onChange={() => toggleSelectRow(r.fac.rowKey)} />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-mono dir-ltr ${rowEditable ? clientCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={r.fac.facilityCode ?? `HF-${r.fac.id}`}
                            onFocus={() => selectCell({ address: `HF-CD@${rIdx + 1}`, owner: 'client', formula: r.fac.facilityCode ?? `HF-${r.fac.id}`, displayValue: r.fac.facilityCode ?? `HF-${r.fac.id}`, editable: rowEditable, target: { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'facilityCode' }, rowIdx: rIdx }, { key: `ben-cd-${r.fac.rowKey}`, value: r.fac.facilityCode ?? `HF-${r.fac.id}`, rowIdx: rIdx, colIdx: 1 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'facilityCode' }, e.target.value)}
                            className="bg-transparent outline-none w-24 text-xs"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-medium ${rowEditable ? clientCell : ''}`} title={r.fac.name}>
                          <input
                            disabled={!rowEditable}
                            value={r.fac.name}
                            onFocus={() => selectCell({ address: `HF-NM@${rIdx + 1}`, owner: 'client', formula: r.fac.name, displayValue: r.fac.name, editable: rowEditable, target: { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'name' }, rowIdx: rIdx }, { key: `ben-nm-${r.fac.rowKey}`, value: r.fac.name, rowIdx: rIdx, colIdx: 2 })}
                            onPaste={(e) => handleMultiCellPaste(e, rIdx, 'name')}
                            onChange={(e) => updateUniversalCell({ sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'name' }, e.target.value)}
                            className="bg-transparent outline-none w-full text-xs font-medium"
                          />
                        </td>
                        {!isSub && <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{r.clientLabel}</td>}
                        <td className={`${cellPadY} px-3 border-e ${gridBorder}`}>{r.fac.hubFo} | {r.fac.destination}</td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${rowEditable ? clientCell : ''}`}>
                          <input
                            type="number"
                            min="0"
                            step="1000"
                            disabled={!rowEditable}
                            value={r.fac.monthlyLiters}
                            onClick={(e) => selectCell({ address: `HF-ML@${rIdx + 1}`, owner: 'client', formula: String(r.fac.monthlyLiters), displayValue: String(r.fac.monthlyLiters), editable: rowEditable, target: { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'monthlyLiters' }, rowIdx: rIdx }, { key: `ben-ml-${r.fac.rowKey}`, value: r.fac.monthlyLiters, rowIdx: rIdx, colIdx: 5 }, e)}
                            onFocus={() => selectCell({ address: `HF-ML@${rIdx + 1}`, owner: 'client', formula: String(r.fac.monthlyLiters), displayValue: String(r.fac.monthlyLiters), editable: rowEditable, target: { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'monthlyLiters' }, rowIdx: rIdx }, { key: `ben-ml-${r.fac.rowKey}`, value: r.fac.monthlyLiters, rowIdx: rIdx, colIdx: 5 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'monthlyLiters' }, e.target.value)}
                            className="bg-transparent outline-none text-end tabular-nums w-24 text-xs"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${rowEditable ? clientCell : ''}`}>
                          <input
                            type="number"
                            min="1"
                            max="36"
                            disabled={!rowEditable}
                            value={r.fac.durationMonths}
                            onFocus={() => selectCell({ address: `HF-MO@${rIdx + 1}`, owner: 'client', formula: String(r.fac.durationMonths), displayValue: String(r.fac.durationMonths), editable: rowEditable, target: { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'durationMonths' }, rowIdx: rIdx }, { key: `ben-mo-${r.fac.rowKey}`, value: r.fac.durationMonths, rowIdx: rIdx, colIdx: 6 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'beneficiaries', rowId: r.fac.rowKey, field: 'durationMonths' }, e.target.value)}
                            className="bg-transparent outline-none text-end tabular-nums w-14 text-xs"
                          />
                        </td>
                        <td className={`${cellPadY} px-3`}>
                          {r.isDeleted && canEditVendorCells ? (
                            <button type="button" onClick={() => stageRestoreRow(r.fac.rowKey, 'beneficiary_hf')} className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline">
                              {t('wb.ribbon.restoreRow')}
                            </button>
                          ) : (
                            r.fac.isActive ? t('vcp.common.active') : t('vcp.common.inactive')
                          )}
                        </td>
                        {activeSheetCustomCols.map((c, cIdx) => {
                          const val = getCustomFieldValue('beneficiaries_hf', r.fac.rowKey, c.column_key);
                          const target: UniversalCellTarget = { sheet: 'beneficiaries', rowId: r.fac.rowKey, field: c.column_key, isCustom: true, sheetKey: 'beneficiaries_hf' };
                          return (
                            <td key={c.id} className={`py-0.5 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!rowEditable}
                                value={val}
                                onFocus={() => selectCell({ address: `${c.label}@HF${rIdx + 1}`, owner: 'client', formula: val, displayValue: val, editable: rowEditable, target, rowIdx: rIdx }, { key: `ben-cf-${c.column_key}-${r.fac.rowKey}`, value: val, rowIdx: rIdx, colIdx: 8 + cIdx })}
                                onChange={(e) => updateUniversalCell(target, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* SHEET 10: Water Sources (Inline Editable + Add/Duplicate/Delete/Restore + TSV Paste + Custom Cols + Client-Approval Gate Intact) */}
        {effectiveSheet === 'sources' && (
          <div className={`rounded-md border overflow-x-auto ${gridBorder}`}>
            <table className="w-full text-xs border-collapse text-start min-w-[960px]">
              <thead>
                <tr className="bg-[#17698F] text-white">
                  <th className="py-2 px-2 border border-white/20 w-8 text-center">✓</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.code')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start min-w-[200px]">{t('vcp.sources.name')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.governorate')}</th>
                  <th className="py-2 px-3 border border-white/20 text-start">{t('vcp.sources.permit')}</th>
                  <th className="py-2 px-3 border border-white/20 text-end">{t('vcp.sources.capacity')}</th>
                  {isAdmin && <th className="py-2 px-3 border border-white/20 bg-[#B88B00] text-end">{t('vcp.sources.cost')}</th>}
                  <th className="py-2 px-3 border border-white/20 text-start">{t('wb.col.status')}</th>
                  {activeSheetCustomCols.map((c) => (
                    <th key={c.id} className="py-2 px-2 border border-white/20 bg-indigo-700 text-start whitespace-nowrap">{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {waterSourceRows.length === 0 ? (
                  <tr>
                    <td colSpan={8 + activeSheetCustomCols.length} className="p-6">
                      <GuidedEmptyState
                        icon={Droplets}
                        title={t('empty.workbookTitle')}
                        description={t('empty.workbookDesc')}
                        theme={crispLight ? 'light' : 'dark'}
                        compact
                        primaryAction={
                          canAddRowsOnActiveSheet
                            ? {
                                label: t('empty.addRow'),
                                onClick: () => openCustomAddModal(),
                                icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        secondaryAction={
                          onOpenImport || onOpenSyncHub
                            ? {
                                label: t('empty.importExcel'),
                                onClick: () => {
                                  if (onOpenImport) onOpenImport(t('wb.sheet.waterSources'));
                                  else onOpenSyncHub?.();
                                },
                                icon: <Upload className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        tertiaryAction={{
                          label: t('empty.downloadTemplate'),
                          onClick: () => void handleDownloadTemplate(),
                          icon: <Download className="w-3.5 h-3.5" aria-hidden="true" />,
                        }}
                      />
                    </td>
                  </tr>
                ) : (
                  waterSourceRows.map((item, rIdx) => {
                    const ws = item.ws;
                    const isSel = selectedRowKeys.includes(item.rowKey);
                    const rowEditable = canEditSourceCells && !item.isDeleted;
                    return (
                      <tr
                        key={item.rowKey}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenu({
                            x: e.clientX,
                            y: e.clientY,
                            rowId: item.rowKey,
                            rowIndex: rIdx,
                            rowName: ws.name,
                            entityType: 'water_source',
                            isDeleted: item.isDeleted,
                            target: { sheet: 'sources', rowId: item.rowKey, field: 'dailyCapacityM3', readOnly: !rowEditable },
                          });
                        }}
                        className={`border-b ${gridBorder} ${isSel ? 'ring-1 ring-inset ring-sky-500' : ''} ${item.isDeleted ? 'opacity-60 line-through bg-red-50/40' : ''}`}
                      >
                        <td className={`${cellPadY} px-2 border-e ${gridBorder} text-center`}>
                          <input type="checkbox" checked={isSel} onChange={() => toggleSelectRow(item.rowKey)} />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-mono dir-ltr ${rowEditable ? vendorCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={ws.code}
                            onFocus={() => selectCell({ address: `WS-CD@${rIdx + 1}`, owner: 'vendor', formula: ws.code, displayValue: ws.code, editable: rowEditable, target: { sheet: 'sources', rowId: item.rowKey, field: 'code' }, rowIdx: rIdx }, { key: `ws-cd-${item.rowKey}`, value: ws.code, rowIdx: rIdx, colIdx: 1 })}
                            onPaste={(e) => {
                              const raw = e.clipboardData.getData('text/plain');
                              if (raw && (raw.includes('\t') || raw.includes('\n'))) {
                                e.preventDefault();
                                applyPastedText(raw, { sheet: 'sources', rowIdx: rIdx, field: 'code' });
                              }
                            }}
                            onChange={(e) => updateUniversalCell({ sheet: 'sources', rowId: item.rowKey, field: 'code' }, e.target.value)}
                            className="bg-transparent outline-none w-24 text-xs"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-medium ${rowEditable ? vendorCell : ''}`}>
                          <div className="flex items-center gap-1.5">
                            <Droplets className="w-3.5 h-3.5 text-sky-500 shrink-0" aria-hidden="true" />
                            <input
                              disabled={!rowEditable}
                              value={ws.name}
                              onFocus={() => selectCell({ address: `WS-NM@${rIdx + 1}`, owner: 'vendor', formula: ws.name, displayValue: ws.name, editable: rowEditable, target: { sheet: 'sources', rowId: item.rowKey, field: 'name' }, rowIdx: rIdx }, { key: `ws-nm-${item.rowKey}`, value: ws.name, rowIdx: rIdx, colIdx: 2 })}
                              onChange={(e) => updateUniversalCell({ sheet: 'sources', rowId: item.rowKey, field: 'name' }, e.target.value)}
                              className="bg-transparent outline-none w-full text-xs font-medium"
                            />
                          </div>
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} ${rowEditable ? vendorCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={ws.governorate}
                            onFocus={() => selectCell({ address: `WS-GV@${rIdx + 1}`, owner: 'vendor', formula: ws.governorate, displayValue: ws.governorate, editable: rowEditable, target: { sheet: 'sources', rowId: item.rowKey, field: 'governorate' }, rowIdx: rIdx }, { key: `ws-gv-${item.rowKey}`, value: ws.governorate, rowIdx: rIdx, colIdx: 3 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'sources', rowId: item.rowKey, field: 'governorate' }, e.target.value)}
                            className="bg-transparent outline-none w-28 text-xs"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} font-mono dir-ltr ${rowEditable ? vendorCell : ''}`}>
                          <input
                            disabled={!rowEditable}
                            value={ws.authorityApprovalNo ?? ''}
                            onFocus={() => selectCell({ address: `WS-PR@${rIdx + 1}`, owner: 'vendor', formula: ws.authorityApprovalNo ?? '', displayValue: ws.authorityApprovalNo ?? '', editable: rowEditable, target: { sheet: 'sources', rowId: item.rowKey, field: 'authorityApprovalNo' }, rowIdx: rIdx }, { key: `ws-pr-${item.rowKey}`, value: ws.authorityApprovalNo ?? '', rowIdx: rIdx, colIdx: 4 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'sources', rowId: item.rowKey, field: 'authorityApprovalNo' }, e.target.value)}
                            className="bg-transparent outline-none w-28 text-xs"
                          />
                        </td>
                        <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums ${rowEditable ? vendorCell : ''}`}>
                          <input
                            type="number"
                            min="0"
                            step="10"
                            disabled={!rowEditable}
                            value={ws.dailyCapacityM3}
                            onClick={(e) => selectCell({ address: `WS-CP@${rIdx + 1}`, owner: 'vendor', formula: String(ws.dailyCapacityM3), displayValue: String(ws.dailyCapacityM3), editable: rowEditable, target: { sheet: 'sources', rowId: item.rowKey, field: 'dailyCapacityM3' }, rowIdx: rIdx }, { key: `ws-cp-${item.rowKey}`, value: ws.dailyCapacityM3, rowIdx: rIdx, colIdx: 5 }, e)}
                            onFocus={() => selectCell({ address: `WS-CP@${rIdx + 1}`, owner: 'vendor', formula: String(ws.dailyCapacityM3), displayValue: String(ws.dailyCapacityM3), editable: rowEditable, target: { sheet: 'sources', rowId: item.rowKey, field: 'dailyCapacityM3' }, rowIdx: rIdx }, { key: `ws-cp-${item.rowKey}`, value: ws.dailyCapacityM3, rowIdx: rIdx, colIdx: 5 })}
                            onChange={(e) => updateUniversalCell({ sheet: 'sources', rowId: item.rowKey, field: 'dailyCapacityM3' }, e.target.value)}
                            className="bg-transparent outline-none text-end tabular-nums w-20 text-xs"
                          />
                        </td>
                        {isAdmin && (
                          <td className={`py-0.5 px-2 border-e ${gridBorder} text-end tabular-nums dir-ltr ${rowEditable ? vendorCell : ''}`}>
                            <input
                              type="number"
                              min="0"
                              step="0.05"
                              disabled={!canEditVendorCells || item.isDeleted}
                              value={ws.costPerM3Usd}
                              onClick={(e) => selectCell({ address: `WS-CS@${rIdx + 1}`, owner: 'vendor', formula: String(ws.costPerM3Usd), displayValue: String(ws.costPerM3Usd), editable: canEditVendorCells && !item.isDeleted, target: { sheet: 'sources', rowId: item.rowKey, field: 'costPerM3Usd' }, rowIdx: rIdx }, { key: `ws-cs-${item.rowKey}`, value: ws.costPerM3Usd, rowIdx: rIdx, colIdx: 6 }, e)}
                              onFocus={() => selectCell({ address: `WS-CS@${rIdx + 1}`, owner: 'vendor', formula: String(ws.costPerM3Usd), displayValue: String(ws.costPerM3Usd), editable: canEditVendorCells && !item.isDeleted, target: { sheet: 'sources', rowId: item.rowKey, field: 'costPerM3Usd' }, rowIdx: rIdx }, { key: `ws-cs-${item.rowKey}`, value: ws.costPerM3Usd, rowIdx: rIdx, colIdx: 6 })}
                              onChange={(e) => updateUniversalCell({ sheet: 'sources', rowId: item.rowKey, field: 'costPerM3Usd' }, e.target.value)}
                              className="bg-transparent outline-none text-end tabular-nums w-16 text-xs"
                            />
                          </td>
                        )}
                        <td className={`${cellPadY} px-3 font-semibold`}>
                          {item.isDeleted && canEditVendorCells ? (
                            <button type="button" onClick={() => stageRestoreRow(item.rowKey, 'water_source')} className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold no-underline">
                              {t('wb.ribbon.restoreRow')}
                            </button>
                          ) : ws.approvalStatus === 'approved' ? (
                            t('vcp.common.approved')
                          ) : ws.approvalStatus === 'suspended' ? (
                            t('vcp.common.suspended')
                          ) : (
                            t('vcp.common.pendingTest')
                          )}
                        </td>
                        {activeSheetCustomCols.map((c, cIdx) => {
                          const val = getCustomFieldValue('water_sources', item.rowKey, c.column_key);
                          const target: UniversalCellTarget = { sheet: 'sources', rowId: item.rowKey, field: c.column_key, isCustom: true, sheetKey: 'water_sources' };
                          return (
                            <td key={c.id} className={`py-0.5 px-2 border-e ${gridBorder}`}>
                              <input
                                type={c.data_type === 'number' ? 'number' : c.data_type === 'date' ? 'date' : 'text'}
                                disabled={!rowEditable}
                                value={val}
                                onFocus={() => selectCell({ address: `${c.label}@WS${rIdx + 1}`, owner: 'vendor', formula: val, displayValue: val, editable: rowEditable, target, rowIdx: rIdx }, { key: `ws-cf-${c.column_key}-${item.rowKey}`, value: val, rowIdx: rIdx, colIdx: 8 + cIdx })}
                                onChange={(e) => updateUniversalCell(target, e.target.value)}
                                className="w-28 bg-transparent outline-none text-xs"
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* EXCEL-STYLE BOTTOM STATUS BAR (Selected Count, SUM, AVG, MIN, MAX, COUNT, Active Rows, Synced) */}
      <div className={`px-4 py-1.5 border-t flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono ${ribbonBg}`}>
        <div className="flex flex-wrap items-center gap-3">
          <span>{t('wb.status.rows', { count: String(activeSheetRowCount) })}</span>
          <span>{t('wb.status.selected', { count: String(selectedCells.length || selectedRowKeys.length || 1) })}</span>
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

      {/* RIGHT-CLICK CONTEXT MENU (RTL/LTR Aware — Works Across ALL Editable Sheets!) */}
      {contextMenu && (
        <div
          dir={dir}
          style={{ top: Math.min(contextMenu.y, window.innerHeight - 330), left: Math.min(contextMenu.x, window.innerWidth - 220) }}
          className="fixed z-50 w-52 rounded-lg border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl py-1 text-xs text-start"
        >
          <button type="button" disabled={!canEditActiveSheet} onClick={() => { handleCutActive(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2">
            <Scissors className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.cut')}
          </button>
          <button type="button" onClick={() => { handleCopyActive(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <Copy className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.copy')}
          </button>
          <button type="button" disabled={!canEditActiveSheet} onClick={() => { void handlePasteButton(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2">
            <ClipboardPaste className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.paste')}
          </button>
          <div className="my-1 border-t border-slate-800" />
          {canAddRowsOnActiveSheet && (
            <>
              <button type="button" onClick={() => { handleStageAddRow(contextMenu.rowId, 'above'); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
                <Plus className="w-3.5 h-3.5 text-sky-400" /> {t('wb.ribbon.insertAbove')}
              </button>
              <button type="button" onClick={() => { handleStageAddRow(contextMenu.rowId, 'below'); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
                <Plus className="w-3.5 h-3.5 text-sky-400" /> {t('wb.ribbon.insertBelow')}
              </button>
              <button type="button" onClick={() => { handleDuplicateRows([contextMenu.rowId]); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
                <Copy className="w-3.5 h-3.5 text-sky-400" /> {t('wb.tool.duplicate')}
              </button>
            </>
          )}
          <button type="button" disabled={!canEditActiveSheet} onClick={() => { handleFillDownSelected(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2">
            <ArrowDownToLine className="w-3.5 h-3.5 text-slate-400" /> {t('wb.tool.fillDown')}
          </button>
          <button type="button" disabled={!canEditActiveSheet} onClick={() => { handleClearActive(); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 disabled:opacity-40 flex items-center gap-2">
            <Eraser className="w-3.5 h-3.5 text-slate-400" /> {t('wb.ribbon.clear')}
          </button>
          <button type="button" onClick={() => { void openRowHistory(contextMenu.rowId, contextMenu.rowName, contextMenu.entityType); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-slate-800 flex items-center gap-2">
            <History className="w-3.5 h-3.5 text-slate-400" /> {t('wb.historyDrawerTitle')}
          </button>
          {isAdmin && !isReadOnlySheet && !isWriteBlocked && (
            <>
              <div className="my-1 border-t border-slate-800" />
              <button
                type="button"
                onClick={() => {
                  const sk = sheetToBackendKey(effectiveSheet);
                  const colKey = normalizeColKeyForLocks(contextMenu.target?.isoDate || contextMenu.target?.field || 'name');
                  const existing = workbookLocks.find(
                    (l) => l.sheet_key === sk && l.lock_scope === 'cell' && l.row_id === contextMenu.rowId && l.col_key === colKey,
                  );
                  if (existing) void handleUnlockTargets({ lock_ids: [existing.id] });
                  else void handleLockTargets([{ sheet_key: sk, lock_scope: 'cell', row_id: contextMenu.rowId, col_key: colKey, reason: t('wb.lock.defaultReason') }]);
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 hover:bg-slate-800 text-amber-300 flex items-center gap-2"
              >
                <Lock className="w-3.5 h-3.5" /> {t('wb.lock.toggleCell')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const sk = sheetToBackendKey(effectiveSheet);
                  const existing = workbookLocks.find(
                    (l) => l.sheet_key === sk && l.lock_scope === 'row' && l.row_id === contextMenu.rowId,
                  );
                  if (existing) void handleUnlockTargets({ lock_ids: [existing.id] });
                  else void handleLockTargets([{ sheet_key: sk, lock_scope: 'row', row_id: contextMenu.rowId, reason: t('wb.lock.defaultReason') }]);
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 hover:bg-slate-800 text-sky-300 flex items-center gap-2"
              >
                <Lock className="w-3.5 h-3.5" /> {t('wb.lock.toggleRow')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const sk = sheetToBackendKey(effectiveSheet);
                  const colKey = normalizeColKeyForLocks(contextMenu.target?.isoDate || contextMenu.target?.field || 'name');
                  const existing = workbookLocks.find(
                    (l) => l.sheet_key === sk && l.lock_scope === 'column' && l.col_key === colKey,
                  );
                  if (existing) void handleUnlockTargets({ lock_ids: [existing.id] });
                  else void handleLockTargets([{ sheet_key: sk, lock_scope: 'column', col_key: colKey, reason: t('wb.lock.defaultReason') }]);
                  setContextMenu(null);
                }}
                className="w-full px-3 py-1.5 hover:bg-slate-800 text-violet-300 flex items-center gap-2"
              >
                <Lock className="w-3.5 h-3.5" /> {t('wb.lock.toggleColumn')}
              </button>
            </>
          )}
          <div className="my-1 border-t border-slate-800" />
          {canDeleteRowsOnActiveSheet && (
            contextMenu.isDeleted ? (
              <button type="button" onClick={() => { stageRestoreRow(contextMenu.rowId, contextMenu.entityType); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-emerald-950/60 text-emerald-300 flex items-center gap-2">
                <RotateCcw className="w-3.5 h-3.5" /> {t('wb.ribbon.restoreRow')}
              </button>
            ) : (
              <button type="button" onClick={() => { stageSoftDeleteRows([contextMenu.rowId], contextMenu.entityType); setContextMenu(null); }} className="w-full px-3 py-1.5 hover:bg-red-950/60 text-red-300 flex items-center gap-2">
                <Trash2 className="w-3.5 h-3.5" /> {t('wb.tool.deleteRows')}
              </button>
            )
          )}
        </div>
      )}

      {/* Safe Clean Sheet Confirmation Modal (Vendor Admin only) */}
      {cleanModalOpen && (
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4"
          onClick={() => !cleanLoading && setCleanModalOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] text-slate-100 p-5 space-y-4 shadow-2xl text-start"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Eraser className="w-4 h-4 text-amber-400" />
                <h3 className="text-sm font-bold">{t('wb.cleanSheet.modalTitle')}</h3>
              </div>
              <button type="button" disabled={cleanLoading} onClick={() => setCleanModalOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            {cleanLoading && !cleanPreview ? (
              <div className="py-6 text-center text-xs text-slate-400">{t('wb.ribbon.saving')}</div>
            ) : cleanPreviewError ? (
              <div className="rounded-lg border border-red-800/70 bg-red-950/40 px-3 py-3 text-xs text-red-200 text-start">
                {t('wb.cleanSheet.previewFailed', { error: cleanPreviewError })}
              </div>
            ) : cleanPreview ? (
              <div className="space-y-3 text-xs">
                {cleanPreview.archivable_count === 0 && (
                  <div className="rounded-lg border border-amber-700/70 bg-amber-950/40 px-3 py-2 text-amber-200 text-start">
                    {cleanPreview.reason_code === 'all_protected'
                      ? t('wb.cleanSheet.allProtected')
                      : t('wb.cleanSheet.noActiveRows')}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-3">
                    <div className="text-[10px] uppercase text-amber-300">{t('wb.cleanSheet.toArchive')}</div>
                    <div className="text-xl font-bold text-amber-200 tabular-nums mt-1">{cleanPreview.archivable_count}</div>
                  </div>
                  <div className="rounded-lg border border-emerald-700/60 bg-emerald-950/30 p-3">
                    <div className="text-[10px] uppercase text-emerald-300">{t('wb.cleanSheet.protected')}</div>
                    <div className="text-xl font-bold text-emerald-200 tabular-nums mt-1">{cleanPreview.protected_count}</div>
                  </div>
                </div>
                <div className="rounded-lg border border-sky-800/70 bg-sky-950/30 px-3 py-2 text-sky-200">
                  {t('wb.cleanSheet.snapshotNotice')}
                </div>
                {cleanPreview.protected_reasons.length > 0 && (
                  <div className="rounded-lg border border-slate-700 bg-slate-900 p-2.5 max-h-32 overflow-y-auto space-y-1">
                    {cleanPreview.protected_reasons.map((r, i) => (
                      <div key={i} className="text-[11px] text-emerald-300">• {r}</div>
                    ))}
                  </div>
                )}
                <input
                  value={cleanReason}
                  onChange={(e) => setCleanReason(e.target.value)}
                  placeholder={t('wb.cleanSheet.reasonPlaceholder')}
                  className="w-full px-3 py-2 rounded border border-slate-700 bg-slate-900 text-slate-100 text-xs"
                />
                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    disabled={cleanLoading}
                    onClick={() => setCleanModalOpen(false)}
                    className="px-3 py-1.5 rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={cleanLoading || cleanPreview.archivable_count === 0}
                    onClick={async () => {
                      setCleanLoading(true);
                      setSaveError(null);
                      try {
                        const result = await executeWithAbortTimeout(async (signal) => {
                          const res = await fetch('/api/workbook/clean-sheet', {
                            method: 'POST',
                            credentials: 'include',
                            signal,
                            headers: {
                              'Content-Type': 'application/json',
                              'X-Requested-With': 'XMLHttpRequest',
                              'Idempotency-Key': createIdempotencyKey('/api/workbook/clean-sheet'),
                            },
                            body: JSON.stringify({
                              sheet_key: cleanPreview.sheet_key,
                              reason: cleanReason.trim() || 'Clean Sheet from Workbook Control Panel',
                            }),
                          });
                          if (!res.ok) {
                            const err = await res.json().catch(() => ({}));
                            throw new Error(String((err as { detail?: string }).detail || `HTTP ${res.status}`));
                          }
                          return (await res.json()) as { archived_count: number; protected_count: number; snapshot_id?: string };
                        }, { timeoutMs: 20000 });
                        setCleanModalOpen(false);
                        setHistory(resetSpreadsheetHistory());
                        if (result.snapshot_id) setLastSnapshotId(result.snapshot_id);
                        setSaveNotice(
                          t('wb.cleanSheet.done', {
                            archived: String(result.archived_count),
                            protected: String(result.protected_count),
                          }),
                        );
                        notifyWorkspaceMutated(['all'], 'WorkbookWorkspace.cleanSheet');
                        onRefreshWorkspace?.();
                      } catch (err) {
                        setSaveError(err instanceof Error ? err.message : t('feedback.error'));
                        setCleanModalOpen(false);
                      } finally {
                        setCleanLoading(false);
                      }
                    }}
                    className="px-4 py-1.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-semibold disabled:opacity-40"
                  >
                    {cleanLoading ? t('wb.ribbon.saving') : t('wb.cleanSheet.confirmBtn')}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* 1-Click Cell Health Audit & Deduplication Drawer (Vendor Admin) */}
      {healthAuditOpen && isAdmin && (
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/60 flex justify-end"
          onClick={() => setHealthAuditOpen(false)}
        >
          <div
            className="w-full max-w-lg bg-[#0F172A] text-slate-100 h-full p-5 overflow-y-auto space-y-4 border-s border-slate-700 text-start"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                <h3 className="text-sm font-bold">{t('wb.audit.title')}</h3>
              </div>
              <button type="button" onClick={() => setHealthAuditOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            {healthAuditLoading && !healthAuditData ? (
              <div className="py-6 text-center text-xs text-slate-400">{t('wb.ribbon.saving')}</div>
            ) : healthAuditData ? (
              <div className="space-y-4 text-xs">
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-3">
                    <div className="text-[10px] text-amber-300">{t('wb.audit.duplicates')}</div>
                    <div className="text-lg font-bold text-amber-100 tabular-nums mt-1">{healthAuditData.summary.duplicate_cell_count}</div>
                  </div>
                  <div className="rounded-lg border border-red-700/60 bg-red-950/30 p-3">
                    <div className="text-[10px] text-red-300">{t('wb.audit.zeroRate')}</div>
                    <div className="text-lg font-bold text-red-100 tabular-nums mt-1">{healthAuditData.summary.zero_rate_count}</div>
                  </div>
                  <div className="rounded-lg border border-emerald-700/60 bg-emerald-950/30 p-3">
                    <div className="text-[10px] text-emerald-300">{t('wb.audit.lockedCells')}</div>
                    <div className="text-lg font-bold text-emerald-100 tabular-nums mt-1">{healthAuditData.summary.locked_cell_count}</div>
                  </div>
                </div>

                {healthAuditData.summary.duplicate_cell_count > 0 && (
                  <button
                    type="button"
                    disabled={healthAuditLoading}
                    onClick={async () => {
                      setHealthAuditLoading(true);
                      setSaveError(null);
                      try {
                        const res = await executeWithAbortTimeout(async (signal) => {
                          const r = await fetch('/api/workbook/health-audit/deduplicate', {
                            method: 'POST',
                            credentials: 'include',
                            signal,
                            headers: {
                              'X-Requested-With': 'XMLHttpRequest',
                              'Idempotency-Key': createIdempotencyKey('/api/workbook/health-audit/deduplicate'),
                            },
                          });
                          if (!r.ok) {
                            const err = await r.json().catch(() => ({}));
                            throw new Error(String((err as { detail?: string }).detail || `HTTP ${r.status}`));
                          }
                          return (await r.json()) as { cells_collapsed: number; rows_archived: number; snapshot_id?: string };
                        }, { timeoutMs: 20000 });
                        if (res.snapshot_id) setLastSnapshotId(res.snapshot_id);
                        setSaveNotice(t('wb.audit.dedupDone', { cells: String(res.cells_collapsed), rows: String(res.rows_archived) }));
                        notifyWorkspaceMutated(['all'], 'WorkbookWorkspace.deduplicate');
                        onRefreshWorkspace?.();
                        await loadHealthAudit();
                      } catch (err) {
                        setSaveError(err instanceof Error ? err.message : t('feedback.error'));
                      } finally {
                        setHealthAuditLoading(false);
                      }
                    }}
                    className="w-full py-2 px-3 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold disabled:opacity-40"
                  >
                    {t('wb.audit.dedupBtn')} ({healthAuditData.summary.duplicate_extra_rows})
                  </button>
                )}

                {healthAuditData.summary.total_anomalies === 0 && (
                  <div className="rounded-lg border border-emerald-800/70 bg-emerald-950/30 p-3 text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{t('wb.audit.healthy')}</span>
                  </div>
                )}

                {healthAuditData.duplicate_pending_cells.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="font-semibold text-amber-300">{t('wb.audit.duplicates')}</div>
                    {healthAuditData.duplicate_pending_cells.map((c) => (
                      <div key={`${c.facility_id}-${c.delivery_date}`} className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900 p-2">
                        <div>
                          <div className="font-medium text-slate-100">{c.facility_name}</div>
                          <div className="text-[11px] text-slate-400 font-mono dir-ltr">
                            {c.delivery_date} · {c.row_count} rows · {c.combined_liters.toLocaleString()} L
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveSheet('daily_log');
                            setMonthFilter(String(Number(c.delivery_date.slice(5, 7))));
                            setHealthAuditOpen(false);
                          }}
                          className="px-2 py-1 rounded bg-sky-700 hover:bg-sky-600 text-white text-[11px]"
                        >
                          {t('wb.audit.jump')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {healthAuditData.zero_rate_deliveries.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="font-semibold text-red-300">{t('wb.audit.zeroRate')}</div>
                    {healthAuditData.zero_rate_deliveries.map((z) => (
                      <div key={z.facility_id} className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900 p-2">
                        <div>
                          <div className="font-medium text-slate-100">{z.facility_name}</div>
                          <div className="text-[11px] text-slate-400 font-mono dir-ltr">
                            {z.delivered_liters.toLocaleString()} L · Rate: ${z.unit_rate_usd_m3.toFixed(2)}/m³
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveSheet('budget');
                            setHealthAuditOpen(false);
                          }}
                          className="px-2 py-1 rounded bg-sky-700 hover:bg-sky-600 text-white text-[11px]"
                        >
                          {t('wb.audit.jump')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {healthAuditData.locked_verified_cells.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="font-semibold text-emerald-300">{t('wb.audit.lockedCells')}</div>
                    {healthAuditData.locked_verified_cells.slice(0, 15).map((lk) => (
                      <div key={`${lk.facility_id}-${lk.delivery_date}`} className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-slate-900 p-2">
                        <div>
                          <div className="font-medium text-slate-100">{lk.facility_name}</div>
                          <div className="text-[11px] text-slate-400 font-mono dir-ltr">
                            {lk.delivery_date} · Floor: {lk.locked_liters.toLocaleString()} L ({lk.reason})
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Customized Add Row Modal (Never clones random first HF/Subcontractor) */}
      {customAddOpen && (
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4"
          onClick={() => setCustomAddOpen(false)}
        >
          <div
            className="w-full max-w-xl rounded-xl border border-slate-700 bg-[#0F172A] text-slate-100 p-5 space-y-4 shadow-2xl text-start"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-50">{t('wb.addModal.title')}</h3>
                <p className="text-[11px] text-slate-400">{t('wb.addModal.subtitle')}</p>
              </div>
              <button type="button" onClick={() => setCustomAddOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            {customAddDuplicateWarning && (
              <div className="rounded-lg border border-amber-600/70 bg-amber-950/40 px-3 py-2.5 text-xs text-amber-200 space-y-2">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                  <span>{customAddDuplicateWarning}</span>
                </div>
                <label className="inline-flex items-center gap-2 cursor-pointer text-[11px]">
                  <input
                    type="checkbox"
                    checked={customAddAllowDup}
                    onChange={(e) => setCustomAddAllowDup(e.target.checked)}
                  />
                  <span>{t('wb.addModal.allowDuplicateOverride')}</span>
                </label>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              {(effectiveSheet === 'budget' || effectiveSheet === 'beneficiaries') && (
                <>
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-slate-300 font-medium">{t('wb.col.facility')} *</span>
                    <input
                      list="wb-hf-datalist"
                      autoFocus
                      placeholder={t('wb.addModal.hfPlaceholder')}
                      value={customAddFields.facilityName ?? ''}
                      onChange={(e) => setCustomAddFields((p) => ({ ...p, facilityName: e.target.value }))}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    />
                  </label>
                  {isAdmin && workspace.clients.length > 0 && (
                    <label className="space-y-1">
                      <span className="text-slate-300">{t('wb.col.client')}</span>
                      <select
                        value={customAddFields.clientId ?? ''}
                        onChange={(e) => setCustomAddFields((p) => ({ ...p, clientId: e.target.value }))}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      >
                        {workspace.clients.map((cl) => (
                          <option key={cl.clientId} value={cl.clientId}>{cl.clientName}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.hubDest')}</span>
                    <select
                      value={customAddFields.ltaRateId ?? String(effectiveLtaRates[0]?.id ?? 0)}
                      onChange={(e) => setCustomAddFields((p) => ({ ...p, ltaRateId: e.target.value }))}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    >
                      {effectiveLtaRates.length === 0 ? (
                        <option value="0">{t('lta.noRatesDropdown')}</option>
                      ) : (
                        effectiveLtaRates.map((l) => (
                          <option key={l.id} value={String(l.id)}>{l.hubFo} | {l.destination}</option>
                        ))
                      )}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.litersMo')}</span>
                    <input
                      type="number"
                      min="1000"
                      step="1000"
                      dir="ltr"
                      value={customAddFields.monthlyLiters ?? '100000'}
                      onChange={(e) => setCustomAddFields((p) => ({ ...p, monthlyLiters: e.target.value }))}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.months')}</span>
                    <input
                      type="number"
                      min="1"
                      max="36"
                      dir="ltr"
                      value={customAddFields.durationMonths ?? '3'}
                      onChange={(e) => setCustomAddFields((p) => ({ ...p, durationMonths: e.target.value }))}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                    />
                  </label>
                  {canEditVendorCells && (
                    <div className="sm:col-span-2 grid grid-cols-3 gap-2">
                      <label className="space-y-1">
                        <span className="text-slate-300">{t('wb.col.kmAsphalt')}</span>
                        <input type="number" min="0" step="0.5" dir="ltr" value={customAddFields.kmAsphalt ?? '0'} onChange={(e) => setCustomAddFields((p) => ({ ...p, kmAsphalt: e.target.value }))} className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                      </label>
                      <label className="space-y-1">
                        <span className="text-slate-300">{t('wb.col.kmNonAsphalt')}</span>
                        <input type="number" min="0" step="0.5" dir="ltr" value={customAddFields.kmNonAsphalt ?? '0'} onChange={(e) => setCustomAddFields((p) => ({ ...p, kmNonAsphalt: e.target.value }))} className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                      </label>
                      <label className="space-y-1">
                        <span className="text-slate-300">{t('wb.col.kmPumpy')}</span>
                        <input type="number" min="0" step="0.5" dir="ltr" value={customAddFields.kmPumpy ?? '0'} onChange={(e) => setCustomAddFields((p) => ({ ...p, kmPumpy: e.target.value }))} className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                      </label>
                    </div>
                  )}
                </>
              )}

              {effectiveSheet === 'rate_card' && (
                <>
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-slate-300 font-medium">{t('wb.col.facility')} *</span>
                    <input
                      list="wb-hf-datalist"
                      autoFocus
                      placeholder={t('wb.addModal.hfPlaceholder')}
                      value={customAddFields.facilityName ?? ''}
                      onChange={(e) => setCustomAddFields((p) => ({ ...p, facilityName: e.target.value }))}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.subcontractor')}</span>
                    <select
                      value={customAddFields.subcontractorId ?? ''}
                      onChange={(e) => setCustomAddFields((p) => ({ ...p, subcontractorId: e.target.value }))}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    >
                      {workspace.subcontractors.map((s) => (
                        <option key={s.subcontractorId} value={s.subcontractorId}>{s.vendorName}</option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.litersMo')}</span>
                    <input type="number" min="1000" step="1000" dir="ltr" value={customAddFields.monthlyLiters ?? '100000'} onChange={(e) => setCustomAddFields((p) => ({ ...p, monthlyLiters: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.waterRate')}</span>
                    <input type="number" min="0" step="0.05" dir="ltr" value={customAddFields.waterCostM3 ?? '1.00'} onChange={(e) => setCustomAddFields((p) => ({ ...p, waterCostM3: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.asphaltRate')}</span>
                    <input type="number" min="0" step="0.05" dir="ltr" value={customAddFields.asphaltKmRate ?? '0.55'} onChange={(e) => setCustomAddFields((p) => ({ ...p, asphaltKmRate: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.nonAsphaltRate')}</span>
                    <input type="number" min="0" step="0.05" dir="ltr" value={customAddFields.nonAsphaltKmRate ?? '0.65'} onChange={(e) => setCustomAddFields((p) => ({ ...p, nonAsphaltKmRate: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('wb.col.pumpyRate')}</span>
                    <input type="number" min="0" step="0.05" dir="ltr" value={customAddFields.pumpyKmRate ?? '0.80'} onChange={(e) => setCustomAddFields((p) => ({ ...p, pumpyKmRate: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                </>
              )}

              {effectiveSheet === 'waybills' && (
                <>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.month')}</span>
                    <input type="date" dir="ltr" value={customAddFields.deliveryDate ?? ''} onChange={(e) => setCustomAddFields((p) => ({ ...p, deliveryDate: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.waybillRef')}</span>
                    <input dir="ltr" value={customAddFields.waybillNo ?? ''} onChange={(e) => setCustomAddFields((p) => ({ ...p, waybillNo: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1 sm:col-span-2">
                    <span className="text-slate-300">{t('wb.col.facility')} *</span>
                    <input list="wb-hf-datalist" placeholder={t('wb.addModal.hfPlaceholder')} value={customAddFields.facilityName ?? ''} onChange={(e) => setCustomAddFields((p) => ({ ...p, facilityName: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.volumeL')}</span>
                    <input type="number" min="1000" step="1000" dir="ltr" value={customAddFields.qtyLiters ?? '15000'} onChange={(e) => setCustomAddFields((p) => ({ ...p, qtyLiters: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.frcTurb')}</span>
                    <input type="number" min="0" max="5" step="0.05" dir="ltr" value={customAddFields.frcMgL ?? '0.35'} onChange={(e) => setCustomAddFields((p) => ({ ...p, frcMgL: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                </>
              )}

              {effectiveSheet === 'sources' && (
                <>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.sourceCode')} *</span>
                    <input dir="ltr" value={customAddFields.sourceCode ?? ''} onChange={(e) => setCustomAddFields((p) => ({ ...p, sourceCode: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.sourceName')} *</span>
                    <input autoFocus value={customAddFields.sourceName ?? ''} onChange={(e) => setCustomAddFields((p) => ({ ...p, sourceName: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.governorate')}</span>
                    <input value={customAddFields.governorateArea ?? 'Aden'} onChange={(e) => setCustomAddFields((p) => ({ ...p, governorateArea: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100" />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-300">{t('forms.col.dailyCap')}</span>
                    <input type="number" min="0" dir="ltr" value={customAddFields.dailyCapacityM3 ?? '250'} onChange={(e) => setCustomAddFields((p) => ({ ...p, dailyCapacityM3: e.target.value }))} className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                  </label>
                </>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setCustomAddOpen(false);
                  const sheetMeta = WORKBOOK_SHEETS.find((s) => s.id === effectiveSheet);
                  const label = sheetMeta ? t(sheetMeta.labelKey) : effectiveSheet;
                  if (onOpenImport) onOpenImport(label);
                  else onOpenSyncHub?.();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-emerald-700/70 bg-emerald-950/30 text-emerald-200 hover:bg-emerald-900/40 text-xs font-medium"
              >
                <Upload className="w-3.5 h-3.5" />
                {t('actionBar.importCsvXlsx')}
              </button>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setCustomAddOpen(false)} className="px-3 py-1.5 rounded bg-slate-800 text-slate-200 text-xs">
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={Boolean(customAddDuplicateWarning && !customAddAllowDup)}
                  onClick={handleSubmitCustomAdd}
                  className="px-4 py-1.5 rounded bg-[#1B54B2] hover:bg-[#174899] text-white text-xs font-semibold disabled:opacity-40"
                >
                  {t('wb.addModal.confirmAdd')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Paste Multiple Rows as New Rows Modal */}
      {pasteRowsOpen && (
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4"
          onClick={() => setPasteRowsOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] text-slate-100 p-5 space-y-4 shadow-2xl text-start"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-50">{t('wb.addModal.pasteNewRowsTitle')}</h3>
                <p className="text-[11px] text-slate-400">{t('wb.addModal.pasteNewRowsHint')}</p>
              </div>
              <button type="button" onClick={() => setPasteRowsOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              rows={6}
              value={pasteRowsText}
              onChange={(e) => setPasteRowsText(e.target.value)}
              placeholder={t('wb.addModal.pastePlaceholder')}
              className="w-full p-3 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono text-xs"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setPasteRowsOpen(false)} className="px-3 py-1.5 rounded bg-slate-800 text-slate-200 text-xs">
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={!pasteRowsText.trim()}
                onClick={handleCommitPasteNewRows}
                className="px-4 py-1.5 rounded bg-[#1B54B2] hover:bg-[#174899] text-white text-xs font-semibold disabled:opacity-40"
              >
                {t('wb.addModal.pasteConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Row Audit History Drawer */}
      {historyRow && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/60 flex justify-end"
          onClick={() => setHistoryRow(null)}
        >
          <div
            className="w-full max-w-md bg-[#0F172A] text-slate-100 h-full p-5 overflow-y-auto space-y-4 border-s border-slate-700 text-start"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold">{t('wb.historyDrawerTitle')}</h3>
                <p className="text-xs text-slate-400">{historyRow.name}</p>
              </div>
              <button type="button" onClick={() => setHistoryRow(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            {historyItems.length === 0 ? (
              <p className="text-xs text-slate-400">{t('wb.historyEmpty')}</p>
            ) : (
              <div className="space-y-2.5">
                {historyItems.map((it) => (
                  <div key={it.id} className="rounded-lg border border-slate-800 bg-slate-900/70 p-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sky-300">{it.action}</span>
                      <span className="text-[10px] text-slate-400 font-mono dir-ltr">{it.timestamp}</span>
                    </div>
                    <div className="text-[11px] text-slate-300">{it.actor}</div>
                    {it.detail && <div className="text-[11px] text-slate-400">{it.detail}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
