import { FormEvent, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Building2, CalendarDays, Check, CheckSquare, Copy, FileEdit, FileSpreadsheet, History, Plus, RotateCcw, Square, Sparkles, Trash2, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import {
  Client,
  DailyDelivery,
  DeliveryStatus,
  HealthFacility,
  PortalRole,
  Subcontractor,
  TenantWorkspaceData,
  WtsPortalRole,
} from '../types/erp';
import { build365DayCalendar, isFrcWithinClientSpec } from '../utils/erpLogic';
import { resolveScopedFacilities } from '../utils/workbookFormulas';
import { ChartMetricUnit, sanitizeBidiText } from '../utils/chartActionState';
import { ExcelRoundTripModal } from './ExcelRoundTripModal';
import { AttachmentChipBar } from './AttachmentChipBar';
import { StickySaveBar } from './ui/StickySaveBar';
import { ChartActionShell } from './ui/ChartActionShell';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';
import { GuidedEmptyState } from './ui/GuidedEmptyState';
import {
  AmendFieldSpec,
  RowAmendModal,
  RowHistoryModal,
  RowSoftDeleteModal,
  restoreWorkbookEntityRequest,
} from './ui/RowAuditActionModals';

interface DeliveryMatrix365Props {
  workspace: TenantWorkspaceData;
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  role: PortalRole;
  portalRole?: WtsPortalRole;
  selectedClientId: string;
  selectedSubcontractorId: string;
  isWriteBlocked: boolean;
  onUpsertDelivery: (payload: Omit<DailyDelivery, 'id'>) => void;
  onImportDeliveries: (payloads: Omit<DailyDelivery, 'id'>[]) => void;
  onVerifyDelivery: (deliveryId: number, status: DeliveryStatus, remarks?: string) => void;
  onTogglePodSigned: (deliveryId: number, podSigned: boolean) => void;
  onAmendDelivery?: (deliveryId: number, patch: Record<string, string | number | boolean>) => void;
  onSoftDeleteDelivery?: (deliveryId: number, reason: string) => void;
  onRestoreDelivery?: (deliveryId: number) => void;
  onOpenExcelModal?: () => void;
  onOpenImport?: (entityHint?: string) => void;
  onResetFilters?: () => void;
  onNavigateToFacilities?: () => void;
}

const MONTH_FILTERS = [
  { key: 'all', labelKey: 'matrix.full365Days' },
  { key: '0', labelKey: 'matrix.month.0' },
  { key: '1', labelKey: 'matrix.month.1' },
  { key: '2', labelKey: 'matrix.month.2' },
  { key: '3', labelKey: 'matrix.month.3' },
  { key: '4', labelKey: 'matrix.month.4' },
  { key: '5', labelKey: 'matrix.month.5' },
  { key: '6', labelKey: 'matrix.month.6' },
  { key: '7', labelKey: 'matrix.month.7' },
  { key: '8', labelKey: 'matrix.month.8' },
  { key: '9', labelKey: 'matrix.month.9' },
  { key: '10', labelKey: 'matrix.month.10' },
  { key: '11', labelKey: 'matrix.month.11' },
] as const;

export function DeliveryMatrix365({
  workspace,
  facilities,
  deliveries,
  role,
  portalRole,
  selectedClientId,
  selectedSubcontractorId,
  isWriteBlocked,
  onUpsertDelivery,
  onImportDeliveries,
  onVerifyDelivery,
  onTogglePodSigned,
  onAmendDelivery,
  onSoftDeleteDelivery,
  onRestoreDelivery,
  onOpenExcelModal,
  onOpenImport,
  onResetFilters,
  onNavigateToFacilities,
}: DeliveryMatrix365Props) {
  const { t, dir } = useI18n();
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const calendar = useMemo(() => build365DayCalendar(2026), []);
  // Smart default: show month with deliveries (or full 365-day 'all' view when workspace is fresh)
  const initialMonthFilter = useMemo(() => {
    if (deliveries.length === 0) return 'all';
    const febHasData = deliveries.some((d) => d.deliveryDate.slice(5, 7) === '02');
    if (febHasData) return '1';
    const firstMonth = Number(deliveries[0].deliveryDate.slice(5, 7)) - 1;
    return Number.isFinite(firstMonth) && firstMonth >= 0 && firstMonth <= 11 ? String(firstMonth) : 'all';
  }, [deliveries]);
  const [monthFilter, setMonthFilter] = useState<string>(initialMonthFilter);
  const [editingCell, setEditingCell] = useState<{ facilityId: number; isoDate: string } | null>(
    null,
  );
  const [inlineLiters, setInlineLiters] = useState('');
  const [pendingCellEdits, setPendingCellEdits] = useState<Record<string, Omit<DailyDelivery, 'id'>>>({});
  const [quickFillLiters, setQuickFillLiters] = useState('20000');
  const [showLogModal, setShowLogModal] = useState(false);
  const [showExcelModal, setShowExcelModal] = useState(false);
  const [matrixEditMode, setMatrixEditMode] = useState(false);
  const [matrixUnit, setMatrixUnit] = useState<ChartMetricUnit>('m3');
  const [showDeleted, setShowDeleted] = useState(false);
  const [selectedCell, setSelectedCell] = useState<{ facilityId: number; isoDate: string } | null>(null);
  const [matrixBanner, setMatrixBanner] = useState<string | null>(null);
  const [amendTarget, setAmendTarget] = useState<DailyDelivery | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DailyDelivery | null>(null);
  const [historyTarget, setHistoryTarget] = useState<DailyDelivery | null>(null);

  useEffect(() => {
    if (!showLogModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowLogModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showLogModal]);

  const clientMap = useMemo(() => {
    const m = new Map<string, Client>();
    for (const c of workspace.clients) m.set(c.clientId, c);
    return m;
  }, [workspace.clients]);

  const subcontractorMap = useMemo(() => {
    const m = new Map<string, Subcontractor>();
    for (const s of workspace.subcontractors) m.set(s.subcontractorId, s);
    return m;
  }, [workspace.subcontractors]);

  const activeClient = selectedClientId !== 'all' ? clientMap.get(selectedClientId) : undefined;
  const activeSubcontractor =
    selectedSubcontractorId !== 'all' ? subcontractorMap.get(selectedSubcontractorId) : undefined;

  // Scope facilities and deliveries cleanly, excluding soft-deleted/inactive facilities unless Show Deleted is enabled
  const activeOrVisibleFacilities = useMemo(
    () =>
      showDeleted
        ? facilities
        : facilities.filter((f) => f.isActive !== false && !f.deletedAt),
    [facilities, showDeleted],
  );

  const facilityScope = useMemo(
    () =>
      resolveScopedFacilities({
        facilities: activeOrVisibleFacilities,
        deliveries,
        subcontractorRates: workspace.subcontractorRates,
        selectedClientId,
        selectedSubcontractorId,
        role,
      }),
    [activeOrVisibleFacilities, deliveries, workspace.subcontractorRates, selectedClientId, selectedSubcontractorId, role],
  );
  const scopedFacilities = facilityScope.scopedFacilities;

  const scopedDeliveries = useMemo(() => {
    return deliveries.filter((d) => {
      if (!showDeleted && d.deletedAt) return false;
      if (selectedClientId !== 'all') {
        const fac = facilities.find((f) => f.id === d.facilityId);
        const delClientId = d.clientId ?? fac?.clientId;
        if (delClientId !== selectedClientId) return false;
      }
      if (selectedSubcontractorId !== 'all' && role !== 'client_who') {
        if (d.subcontractorId !== selectedSubcontractorId) return false;
      }
      return true;
    });
  }, [deliveries, facilities, selectedClientId, selectedSubcontractorId, role, showDeleted]);

  const deletedDeliveriesCount = useMemo(
    () => deliveries.filter((d) => Boolean(d.deletedAt)).length,
    [deliveries],
  );

  const canEditDeliveries = role === 'wac_admin' || role === 'subcontractor';
  const canAmendDeliveries = role === 'wac_admin' || role === 'client_who' || role === 'subcontractor';
  const canDeleteDeliveries = role === 'wac_admin';
  const canVerifyDeliveries = role === 'wac_admin' || role === 'client_who';
  const showSubcontractorCol = role !== 'client_who';

  // Log Delivery & Waybill modal state
  const defaultLogClientId =
    selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId ?? '';
  const defaultLogSubId =
    selectedSubcontractorId !== 'all'
      ? selectedSubcontractorId
      : workspace.subcontractors[0]?.subcontractorId ?? '';

  const [logClientId, setLogClientId] = useState<string>(defaultLogClientId);
  const [logSubcontractorId, setLogSubcontractorId] = useState<string>(defaultLogSubId);
  const [logFacilityId, setLogFacilityId] = useState<number>(scopedFacilities[0]?.id ?? facilities[0]?.id ?? 1);
  const [logDate, setLogDate] = useState('2026-02-12');
  const [logLiters, setLogLiters] = useState('25000');
  const [logWaybill, setLogWaybill] = useState('WB-26-0212');
  const [logPlate, setLogPlate] = useState('ADN-4421');
  const [logDriver, setLogDriver] = useState('Saleh Naji');
  const [logFrc, setLogFrc] = useState('0.40');
  const [logClean, setLogClean] = useState(true);
  const [logPodSigned, setLogPodSigned] = useState(true);
  const [logError, setLogError] = useState<string | null>(null);

  const modalClient = clientMap.get(logClientId) ?? workspace.clients[0];
  const modalFacilities = useMemo(() => {
    const matched = facilities.filter((f) => !logClientId || f.clientId === logClientId);
    return matched.length > 0 ? matched : facilities;
  }, [facilities, logClientId]);

  const modalFrcCheck = useMemo(() => {
    const parsed = logFrc.trim() ? Number(logFrc) : null;
    return isFrcWithinClientSpec(
      { frcChlorinePpm: parsed, frcMgL: parsed },
      modalClient,
    );
  }, [logFrc, modalClient]);

  function openLogModal() {
    const nextClientId =
      selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId ?? '';
    const nextSubId =
      selectedSubcontractorId !== 'all'
        ? selectedSubcontractorId
        : workspace.subcontractors[0]?.subcontractorId ?? '';
    const candidateFacs = facilities.filter((f) => !nextClientId || f.clientId === nextClientId);
    setLogClientId(nextClientId);
    setLogSubcontractorId(nextSubId);
    setLogFacilityId((candidateFacs[0] ?? scopedFacilities[0] ?? facilities[0])?.id ?? 1);
    setLogError(null);
    setShowLogModal(true);
  }

  const visibleDays = useMemo(() => {
    if (monthFilter === 'all') return calendar.days;
    const mIdx = Number(monthFilter);
    return calendar.days.filter((d) => d.monthIndex === mIdx);
  }, [calendar.days, monthFilter]);

  const visibleMonths = useMemo(() => {
    if (monthFilter === 'all') return calendar.months;
    const mIdx = Number(monthFilter);
    return calendar.months.filter((m) => m.monthIndex === mIdx);
  }, [calendar.months, monthFilter]);

  const deliveryLookup = useMemo(() => {
    const map = new Map<string, DailyDelivery>();
    for (const d of scopedDeliveries) {
      map.set(`${d.facilityId}|${d.deliveryDate}`, d);
    }
    for (const [k, staged] of Object.entries(pendingCellEdits)) {
      const existing = map.get(k);
      map.set(k, { ...(existing || { id: -1 }), ...staged, id: existing?.id ?? -1 } as DailyDelivery);
    }
    return map;
  }, [scopedDeliveries, pendingCellEdits]);

  const frcAlertsCount = useMemo(() => {
    return scopedDeliveries.filter((d) => {
      const fac = facilities.find((f) => f.id === d.facilityId);
      const client = clientMap.get(d.clientId ?? fac?.clientId ?? '');
      return !isFrcWithinClientSpec(d, client).compliant;
    }).length;
  }, [scopedDeliveries, facilities, clientMap]);

  const unsignedPodCount = useMemo(
    () => scopedDeliveries.filter((d) => d.podSigned === false).length,
    [scopedDeliveries],
  );

  function startInlineEdit(facilityId: number, isoDate: string, existing?: DailyDelivery) {
    setSelectedCell({ facilityId, isoDate });
    if (!canEditDeliveries) return;
    if (matrixEditMode || !existing) {
      setEditingCell({ facilityId, isoDate });
      setInlineLiters(existing ? String(existing.qtyLiters) : '');
    }
  }

  const selectedCellEntry = useMemo(() => {
    if (!selectedCell) return undefined;
    return deliveryLookup.get(`${selectedCell.facilityId}|${selectedCell.isoDate}`);
  }, [selectedCell, deliveryLookup]);

  const selectedCellFacility = useMemo(() => {
    if (!selectedCell) return undefined;
    return facilities.find((f) => f.id === selectedCell.facilityId);
  }, [selectedCell, facilities]);

  function buildDeliveryAmendFields(del: DailyDelivery): AmendFieldSpec[] {
    const clientOnly = role === 'client_who';
    return [
      {
        key: 'qty_liters',
        label: t('exec.amend.qtyLiters'),
        type: 'number',
        value: del.qtyLiters,
        min: 0,
        step: 500,
        readOnly: clientOnly,
      },
      {
        key: 'frc_mg_l',
        label: t('exec.amend.frc'),
        type: 'number',
        value: del.frcMgL ?? 0.4,
        min: 0,
        step: 0.05,
        readOnly: clientOnly,
      },
      {
        key: 'waybill_no',
        label: t('exec.amend.waybillNo'),
        type: 'text',
        value: del.waybillNo,
        readOnly: clientOnly,
      },
      {
        key: 'remarks',
        label: t('exec.amend.remarks'),
        type: 'text',
        value: del.remarks ?? '',
      },
    ];
  }

  async function handleRestoreDelivery(del: DailyDelivery) {
    await runLocked(`restore-del-${del.id}`, async () => {
      await runWithFeedback(
        async () => {
          await restoreWorkbookEntityRequest('daily_delivery', del.id);
        },
        {
          label: t('feedback.restoring'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Restored ${del.waybillNo || del.deliveryDate}`,
        },
      );
      onRestoreDelivery?.(del.id);
    });
  }

  function commitInlineEdit(facilityId: number, isoDate: string, existing?: DailyDelivery) {
    setEditingCell(null);
    const parsed = Number(inlineLiters);
    if (!Number.isFinite(parsed) || parsed < 0 || inlineLiters.trim() === '') return;
    const fac = facilities.find((f) => f.id === facilityId);
    const rate = workspace.subcontractorRates.find(
      (r) =>
        r.facilityId === facilityId &&
        (selectedSubcontractorId === 'all' || r.subcontractorId === selectedSubcontractorId),
    );
    const subObj = subcontractorMap.get(
      existing?.subcontractorId ??
        (selectedSubcontractorId !== 'all' ? selectedSubcontractorId : rate?.subcontractorId ?? ''),
    );
    const liters = Math.round(parsed);
    const frcVal = existing?.frcChlorinePpm ?? existing?.frcMgL ?? 0.4;
    const payload: Omit<DailyDelivery, 'id'> = {
      clientId: existing?.clientId ?? fac?.clientId,
      contractId: existing?.contractId ?? fac?.contractId,
      facilityId,
      subcontractorId: subObj?.subcontractorId ?? existing?.subcontractorId,
      vendorCode: subObj?.vendorCode ?? existing?.vendorCode,
      vendorName: subObj?.vendorName ?? existing?.vendorName,
      deliveryDate: isoDate,
      qtyLiters: liters,
      deliveredM3: liters / 1000,
      waybillNo: existing?.waybillNo || `WB-${isoDate.replace(/-/g, '')}-${facilityId}`,
      truckPlate: existing?.truckPlate || rate?.truckPlate || 'ADN-4421',
      driverName: existing?.driverName || 'Assigned Driver',
      frcChlorinePpm: frcVal,
      frcMgL: frcVal,
      tankerClean: existing?.tankerClean ?? true,
      podSigned: existing?.podSigned ?? true,
      status: existing?.status ?? 'Pending',
      remarks: existing?.remarks,
    };
    setPendingCellEdits((prev) => ({ ...prev, [`${facilityId}|${isoDate}`]: payload }));
  }

  function handleCopyYesterday() {
    if (!canEditDeliveries || visibleDays.length < 2 || scopedFacilities.length === 0) return;
    const nextDrafts: Record<string, Omit<DailyDelivery, 'id'>> = { ...pendingCellEdits };
    for (const fac of scopedFacilities) {
      for (let i = 1; i < visibleDays.length; i += 1) {
        const prevDay = visibleDays[i - 1];
        const curDay = visibleDays[i];
        if (curDay.isYemenWeekend) continue;
        const prevDel = deliveryLookup.get(`${fac.id}|${prevDay.isoDate}`);
        const curDel = deliveryLookup.get(`${fac.id}|${curDay.isoDate}`);
        if (prevDel && prevDel.qtyLiters > 0 && (!curDel || curDel.qtyLiters === 0)) {
          nextDrafts[`${fac.id}|${curDay.isoDate}`] = {
            clientId: prevDel.clientId ?? fac.clientId,
            contractId: prevDel.contractId ?? fac.contractId,
            facilityId: fac.id,
            subcontractorId: prevDel.subcontractorId,
            vendorCode: prevDel.vendorCode,
            vendorName: prevDel.vendorName,
            deliveryDate: curDay.isoDate,
            qtyLiters: prevDel.qtyLiters,
            deliveredM3: prevDel.qtyLiters / 1000,
            waybillNo: `WB-${curDay.isoDate.replace(/-/g, '')}-${fac.id}`,
            truckPlate: prevDel.truckPlate || 'ADN-4421',
            driverName: prevDel.driverName || 'Assigned Driver',
            frcChlorinePpm: prevDel.frcChlorinePpm ?? 0.4,
            frcMgL: prevDel.frcMgL ?? 0.4,
            tankerClean: true,
            podSigned: true,
            status: 'Pending',
          };
          break;
        }
      }
    }
    setPendingCellEdits(nextDrafts);
  }

  function handleQuickFillWorkdays() {
    if (!canEditDeliveries || scopedFacilities.length === 0) return;
    const liters = Math.max(0, Math.round(Number(quickFillLiters) || 0));
    if (liters <= 0) return;
    const workdays = visibleDays.filter((d) => !d.isYemenWeekend).slice(0, 5);
    const nextDrafts: Record<string, Omit<DailyDelivery, 'id'>> = { ...pendingCellEdits };
    for (const fac of scopedFacilities) {
      for (const day of workdays) {
        const key = `${fac.id}|${day.isoDate}`;
        if (deliveryLookup.has(key)) continue;
        nextDrafts[key] = {
          clientId: fac.clientId,
          contractId: fac.contractId,
          facilityId: fac.id,
          deliveryDate: day.isoDate,
          qtyLiters: liters,
          deliveredM3: liters / 1000,
          waybillNo: `WB-${day.isoDate.replace(/-/g, '')}-${fac.id}`,
          truckPlate: 'ADN-4421',
          driverName: 'Assigned Driver',
          frcChlorinePpm: 0.4,
          frcMgL: 0.4,
          tankerClean: true,
          podSigned: true,
          status: 'Pending',
        };
      }
    }
    setPendingCellEdits(nextDrafts);
  }

  async function handleCommitPendingMatrix() {
    const entries = Object.values(pendingCellEdits);
    if (entries.length === 0) return;
    await runLocked('save-matrix-batch', async () => {
      await runWithFeedback(
        async () => {
          for (const item of entries) {
            onUpsertDelivery(item);
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Saved ${entries.length} daily delivery update(s)`,
        },
      );
      setPendingCellEdits({});
    });
  }

  function handleLogSubmit(e: FormEvent) {
    e.preventDefault();
    setLogError(null);
    const liters = Number(logLiters);
    const frc = logFrc.trim() ? Number(logFrc) : null;
    if (!Number.isFinite(liters) || liters <= 0) {
      setLogError('Delivered quantity (liters) must be greater than 0.');
      return;
    }
    if (frc !== null && (!Number.isFinite(frc) || frc < 0 || frc > 5)) {
      setLogError('FRC chlorine reading must be between 0.0 and 5.0 ppm.');
      return;
    }
    const fac = facilities.find((f) => f.id === logFacilityId);
    const resolvedClientId = logClientId || fac?.clientId || workspace.clients[0]?.clientId;
    const resolvedContract =
      workspace.contracts.find((c) => c.contractId === fac?.contractId) ??
      workspace.contracts.find((c) => c.clientId === resolvedClientId);
    const resolvedSub =
      subcontractorMap.get(logSubcontractorId) ?? workspace.subcontractors[0];

    onUpsertDelivery({
      clientId: resolvedClientId,
      contractId: resolvedContract?.contractId,
      facilityId: logFacilityId,
      subcontractorId: resolvedSub?.subcontractorId,
      vendorCode: resolvedSub?.vendorCode,
      vendorName: resolvedSub?.vendorName,
      deliveryDate: logDate,
      qtyLiters: Math.round(liters),
      deliveredM3: Math.round(liters) / 1000,
      waybillNo: logWaybill.trim() || `WB-${logDate}-${logFacilityId}`,
      truckPlate: logPlate.trim() || 'TBD',
      driverName: logDriver.trim() || 'TBD',
      frcChlorinePpm: frc,
      frcMgL: frc,
      tankerClean: logClean,
      podSigned: logPodSigned,
      status: 'Pending',
    });
    setShowLogModal(false);
  }

  const frcRangeLabel = activeClient
    ? t('matrix.targetFrcRange', {
        client: activeClient.clientCode,
        min: activeClient.defaultFrcMinPpm.toFixed(1),
        max: activeClient.defaultFrcMaxPpm.toFixed(1),
      })
    : t('matrix.clientSpecificFrc');

  const statusColumnLabel = activeClient
    ? t('matrix.col.namedClientStatus', { client: activeClient.clientCode })
    : t('matrix.col.clientStatus');

  function translateDeliveryStatus(status: DeliveryStatus): string {
    if (status === 'Verified') return t('exec.statusVerified');
    if (status === 'Rejected') return t('exec.statusRejected');
    return t('exec.statusPending');
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="text-start">
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {t('tool.matrix.title')}
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            {t('tool.matrix.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {canEditDeliveries && scopedFacilities.length > 0 && (
            <>
              <button
                type="button"
                onClick={handleCopyYesterday}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-sky-200 border border-sky-800/70 bg-sky-950/30 hover:bg-sky-900/40 rounded-md whitespace-nowrap"
                title="Copy previous active day's liters into next workday (skips Yemen Fri–Sat)"
              >
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                {t('matrix.copyYesterday')}
              </button>
              <div className="inline-flex items-center rounded-md border border-slate-700 bg-[#0F172A] overflow-hidden">
                <input
                  type="number"
                  dir="ltr"
                  min={1000}
                  step={1000}
                  aria-label="Quick fill liters"
                  value={quickFillLiters}
                  onChange={(e) => setQuickFillLiters(e.target.value)}
                  className="w-20 px-2 py-1.5 text-xs font-mono bg-transparent text-slate-100 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleQuickFillWorkdays}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-200 bg-emerald-950/50 hover:bg-emerald-900/60 border-s border-slate-700 whitespace-nowrap"
                >
                  <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('matrix.quickFill')}
                </button>
              </div>
            </>
          )}
          {canEditDeliveries && (
            <button
              type="button"
              onClick={openLogModal}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('matrix.logDeliveryBtn')}
            </button>
          )}
        </div>
      </div>

      {/* Month Scope Selector + Reset Filters + Legend */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Filter 365-day calendar by month"
            className="flex flex-nowrap overflow-x-auto items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg w-fit max-w-full"
          >
            {MONTH_FILTERS.map((m) => (
              <button
                key={m.key}
                type="button"
                aria-pressed={monthFilter === m.key}
                onClick={() => setMonthFilter(m.key)}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  monthFilter === m.key
                    ? 'text-white'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
                }`}
                style={monthFilter === m.key ? { backgroundColor: 'var(--brand-primary)' } : undefined}
              >
                {t(m.labelKey)}
              </button>
            ))}
          </div>

          {(facilityScope.hasActiveFilter || monthFilter !== 'all') && (
            <button
              type="button"
              onClick={() => {
                setMonthFilter('all');
                onResetFilters?.();
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-200 border border-amber-700/60 bg-amber-950/35 hover:bg-amber-900/45 rounded-md whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              {t('matrix.resetFilters')}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-emerald-900/90 border border-emerald-600/70 inline-block" />
            {t('matrix.legendDelivered')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-red-400 inline-block" />
            {t('matrix.legendFrcAlert', { count: String(frcAlertsCount) })}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-amber-400 inline-block" />
            {t('matrix.legendUnsignedPod', { count: String(unsignedPodCount) })}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-amber-950/60 border border-amber-700/50 inline-block" />
            {t('matrix.legendWeekend')}
          </span>
        </div>
      </div>

      {/* Horizontal Scrollable 365-Day Grid wrapped with ChartActionShell */}
      <ChartActionShell
        id="delivery-matrix-365-shell"
        title={t('matrix.title365')}
        subtitle={t('chart.clickPointHint')}
        badge={t('matrix.scopeBadge', { facilities: String(scopedFacilities.length), days: String(visibleDays.length) })}
        canEdit={canEditDeliveries}
        canAmend={canAmendDeliveries}
        canDelete={canDeleteDeliveries}
        isEditing={matrixEditMode}
        onToggleEdit={() => setMatrixEditMode((v) => !v)}
        dirtyCount={Object.keys(pendingCellEdits).length}
        isMutating={isLocked('save-matrix-batch')}
        onSave={handleCommitPendingMatrix}
        onCancel={() => {
          setPendingCellEdits({});
          setEditingCell(null);
          setMatrixEditMode(false);
          setMatrixBanner(null);
        }}
        metricUnit={matrixUnit}
        supportedUnits={['m3', 'L']}
        onChangeMetricUnit={setMatrixUnit}
        onResetScope={() => {
          setMonthFilter('all');
          setSelectedCell(null);
          setEditingCell(null);
          onResetFilters?.();
        }}
        selectedLabel={
          selectedCell
            ? `${selectedCellFacility?.name ?? `Facility #${selectedCell.facilityId}`} · ${selectedCell.isoDate}`
            : null
        }
        hasSelection={Boolean(selectedCellEntry && selectedCellEntry.id > 0)}
        onAmendSelected={() => {
          if (selectedCellEntry && selectedCellEntry.id > 0) setAmendTarget(selectedCellEntry);
        }}
        onDeleteSelected={() => {
          if (selectedCellEntry && selectedCellEntry.id > 0) setDeleteTarget(selectedCellEntry);
        }}
        onHistorySelected={() => {
          if (selectedCellEntry && selectedCellEntry.id > 0) setHistoryTarget(selectedCellEntry);
        }}
        showDeleted={showDeleted}
        deletedCount={deletedDeliveriesCount}
        onToggleShowDeleted={() => setShowDeleted((v) => !v)}
        bannerText={matrixBanner}
        onDismissBanner={() => setMatrixBanner(null)}
        inspectorOpen={Boolean(selectedCell)}
        onDismissInspector={() => {
          setSelectedCell(null);
          setEditingCell(null);
        }}
        inspectorContent={
          selectedCell && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="space-y-0.5">
                <div className="font-medium text-slate-100">
                  {selectedCellFacility?.name ?? `Facility #${selectedCell.facilityId}`} —{' '}
                  <span className="font-mono">{selectedCell.isoDate}</span>
                </div>
                {selectedCellEntry ? (
                  <div className="text-slate-400 font-mono" dir="ltr">
                    {selectedCellEntry.qtyLiters.toLocaleString('en-US')} L ({(selectedCellEntry.qtyLiters / 1000).toFixed(1)} m³) · {selectedCellEntry.waybillNo} · {selectedCellEntry.status}
                    {selectedCellEntry.deletedAt ? ' · SOFT-DELETED' : ''}
                  </div>
                ) : (
                  <div className="text-slate-400">{t('matrix.noDeliveryOnDate')}</div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {canEditDeliveries && !selectedCellEntry?.deletedAt && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingCell(selectedCell);
                      setInlineLiters(selectedCellEntry ? String(selectedCellEntry.qtyLiters) : '');
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-100 text-[11px]"
                  >
                    {t('chart.edit')}
                  </button>
                )}
                {selectedCellEntry && selectedCellEntry.id > 0 && !selectedCellEntry.deletedAt && canAmendDeliveries && (
                  <button
                    type="button"
                    onClick={() => setAmendTarget(selectedCellEntry)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 text-[11px]"
                  >
                    <FileEdit className="w-3 h-3" />
                    {t('chart.amend')}
                  </button>
                )}
                {selectedCellEntry && selectedCellEntry.id > 0 && !selectedCellEntry.deletedAt && canDeleteDeliveries && (
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(selectedCellEntry)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-red-800/70 bg-red-950/40 text-red-200 text-[11px]"
                  >
                    <Trash2 className="w-3 h-3" />
                    {t('chart.delete')}
                  </button>
                )}
                {selectedCellEntry && selectedCellEntry.id > 0 && selectedCellEntry.deletedAt && canDeleteDeliveries && (
                  <button
                    type="button"
                    onClick={() => void handleRestoreDelivery(selectedCellEntry)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-emerald-700/70 bg-emerald-950/60 text-emerald-200 text-[11px]"
                  >
                    <RotateCcw className="w-3 h-3" />
                    {t('chart.restore')}
                  </button>
                )}
                {selectedCellEntry && selectedCellEntry.id > 0 && (
                  <button
                    type="button"
                    onClick={() => setHistoryTarget(selectedCellEntry)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 bg-slate-900 text-slate-300 text-[11px]"
                  >
                    <History className="w-3 h-3" />
                    {t('chart.history')}
                  </button>
                )}
              </div>
              {selectedCellEntry && selectedCellEntry.id > 0 && (
                <div className="w-full pt-2 border-t border-slate-800/80">
                  <AttachmentChipBar
                    entityType="daily_delivery"
                    entityId={String(selectedCellEntry.id)}
                    role={
                      portalRole ??
                      (role === 'wac_admin'
                        ? 'vendor_admin'
                        : role === 'client_who'
                          ? 'client_portal'
                          : 'subcontractor_portal')
                    }
                    defaultDocType="pod"
                    requirePod
                    requireFrc
                    missingPodRecordCount={selectedCellEntry.podSigned === false ? 1 : 0}
                    frcOutOfSpecCount={
                      !isFrcWithinClientSpec(
                        selectedCellEntry,
                        clientMap.get(selectedCellEntry.clientId ?? ''),
                      ).compliant
                        ? 1
                        : 0
                    }
                    ownerClientId={selectedCellEntry.clientId}
                    ownerSubcontractorId={selectedCellEntry.subcontractorId}
                    compact
                  />
                </div>
              )}
            </div>
          )
        }
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <WorkbookFieldBadge kind="wac_input" extra={`· ${t('matrix.dailyQtyLiters')}`} />
            <WorkbookFieldBadge kind="auto_calculated" extra={`· ${t('matrix.totalsAndValue365')}`} />
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-700/60 bg-amber-950/45 text-amber-300 text-[10px] font-medium">
              {t('matrix.friSatYemenWeekend')}
            </span>
          </div>
        </div>
        {scopedFacilities.length === 0 && facilityScope.isWorkspaceEmpty ? (
          <GuidedEmptyState
            icon={Building2}
            title={t('empty.matrixTitle')}
            description={t('empty.matrixDesc')}
            prerequisiteHint={t('empty.matrixPrereq')}
            primaryAction={
              onNavigateToFacilities
                ? {
                    label: t('empty.addFirstFacility'),
                    onClick: onNavigateToFacilities,
                    icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                  }
                : undefined
            }
            secondaryAction={
              onOpenImport || onOpenExcelModal
                ? {
                    label: t('empty.importClientExcel'),
                    onClick: () => {
                      if (onOpenImport) onOpenImport(t('wb.sheet.budget'));
                      else onOpenExcelModal?.();
                    },
                    icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
                  }
                : undefined
            }
          />
        ) : (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="border-collapse text-xs w-max min-w-full">
              <thead>
                {/* Row 1: Grouped Month Headers */}
                <tr className="bg-slate-900/80 border-b border-slate-800 text-slate-300">
                  <th
                    rowSpan={4}
                    className="sticky start-0 z-10 bg-slate-900 px-4 py-2 text-start font-semibold border-e border-slate-800 min-w-[220px]"
                  >
                    {t('matrix.healthFacility')}
                  </th>
                  <th
                    rowSpan={4}
                    className="sticky start-[220px] z-10 bg-slate-900 px-3 py-2 text-end font-semibold border-e border-slate-800 min-w-[115px]"
                  >
                    {matrixUnit === 'L' ? t('matrix.visibleLiters') : t('matrix.visibleM3')}
                  </th>
                {visibleMonths.map((span) => (
                  <th
                    key={span.monthIndex}
                    colSpan={span.count}
                    className="px-3 py-1.5 text-start font-semibold border-e border-slate-800"
                  >
                    {t(`matrix.month.${span.monthIndex}`)} 2026
                  </th>
                ))}
              </tr>

              {/* Row 2: ISO Week (W1-W53) */}
              <tr className="bg-slate-900/60 border-b border-slate-800/80 text-slate-500 font-mono">
                {visibleDays.map((day) => (
                  <th
                    key={`wk-${day.isoDate}`}
                    className={`px-1 py-1 text-center font-normal border-e border-slate-800/60 min-w-[56px] ${
                      day.isYemenWeekend ? 'bg-amber-950/30' : ''
                    }`}
                  >
                    {day.isoWeek}
                  </th>
                ))}
              </tr>

              {/* Row 3: Day of Month */}
              <tr className="bg-slate-900/50 border-b border-slate-800/80 text-slate-300 font-mono tabular-nums">
                {visibleDays.map((day) => (
                  <th
                    key={`dom-${day.isoDate}`}
                    className={`px-1 py-1 text-center font-medium border-e border-slate-800/60 ${
                      day.isYemenWeekend ? 'bg-amber-950/35 text-amber-300' : ''
                    }`}
                  >
                    {day.dayOfMonth}
                  </th>
                ))}
              </tr>

              {/* Row 4: Weekday (Fri-Sat shaded) */}
              <tr className="bg-slate-900/40 border-b border-slate-800 text-slate-400">
                {visibleDays.map((day) => (
                  <th
                    key={`dow-${day.isoDate}`}
                    className={`px-1 py-1 text-center font-normal border-e border-slate-800/60 ${
                      day.isYemenWeekend ? 'bg-amber-950/45 text-amber-300 font-medium' : ''
                    }`}
                  >
                    {t(`matrix.dow.${day.weekdayShort.toLowerCase()}`)}
                  </th>
                ))}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-800/80">
              {scopedFacilities.length === 0 ? (
                <tr>
                  <td
                    colSpan={2 + visibleDays.length}
                    className="py-10 px-6 text-center text-xs text-slate-400"
                  >
                    <div className="max-w-md mx-auto space-y-3">
                      <p className="text-slate-200 font-medium">
                        {t('matrix.filteredOutNotice', { count: String(facilityScope.filteredOutCount) })}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setMonthFilter('all');
                          onResetFilters?.();
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white rounded-md"
                        style={{ backgroundColor: 'var(--brand-primary)' }}
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        {t('matrix.resetFilters')}
                      </button>
                    </div>
                  </td>
                </tr>
              ) : (
                scopedFacilities.map((fac) => {
                  const facClient = clientMap.get(fac.clientId ?? '');
                  const visibleSumLiters = visibleDays.reduce((acc, day) => {
                    const del = deliveryLookup.get(`${fac.id}|${day.isoDate}`);
                    return acc + (del ? del.qtyLiters : 0);
                  }, 0);

                  const activeDayCount = visibleDays.reduce((acc, day) => {
                    const del = deliveryLookup.get(`${fac.id}|${day.isoDate}`);
                    return acc + (del && del.qtyLiters > 0 ? 1 : 0);
                  }, 0);

                  return (
                    <tr key={fac.id} className="hover:bg-slate-800/25">
                      <td className="sticky start-0 z-10 bg-[#0F172A] px-4 py-2.5 border-e border-slate-800 font-medium text-slate-100 text-start">
                        <div className="truncate max-w-[205px]" title={fac.name}>
                          {fac.name}
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono flex items-center gap-1.5">
                          <span>{fac.destination}</span>
                          {facClient && (
                            <span className="text-slate-400">· {facClient.clientCode}</span>
                          )}
                        </div>
                      </td>

                      <td className="sticky start-[220px] z-10 bg-[#0F172A] px-3 py-2.5 text-end border-e border-slate-800 font-mono tabular-nums text-slate-200 font-semibold" dir="ltr">
                        <FormulaTooltip
                          workbook={role === 'subcontractor' ? 'Subcontractor v1' : 'Client v9'}
                          badgeKind="auto_calculated"
                          cellRef="Daily Delivery Log!E8:H8"
                          formula='=SUM(I8:NI8) | =E8/1000 | =COUNTIF(I8:NI8,">0")'
                          inputsSummary={`${visibleSumLiters.toLocaleString('en-US')} L = ${(visibleSumLiters / 1000).toFixed(1)} m³ across ${activeDayCount} active day(s)`}
                        >
                          <div className="text-end">
                            <div>
                              {matrixUnit === 'L'
                                ? visibleSumLiters.toLocaleString('en-US')
                                : (visibleSumLiters / 1000).toFixed(1)}
                            </div>
                            <div className="text-[10px] font-normal text-slate-400">
                              {t('matrix.daysActive', { count: String(activeDayCount) })}
                            </div>
                          </div>
                        </FormulaTooltip>
                      </td>

                      {visibleDays.map((day) => {
                        const entry = deliveryLookup.get(`${fac.id}|${day.isoDate}`);
                        const isEditing =
                          editingCell?.facilityId === fac.id &&
                          editingCell?.isoDate === day.isoDate;
                        const hasQty = Boolean(entry && entry.qtyLiters > 0);
                        const entryClient = entry
                          ? clientMap.get(entry.clientId ?? fac.clientId ?? '')
                          : facClient;
                        const frcCheck = entry
                          ? isFrcWithinClientSpec(entry, entryClient)
                          : null;
                        const isFrcFlagged = Boolean(frcCheck && !frcCheck.compliant);
                        const isUnsignedPod = Boolean(entry && entry.podSigned === false);

                        const tooltipParts: string[] = [];
                        if (entry) {
                          tooltipParts.push(
                            `${entry.qtyLiters.toLocaleString()} L`,
                            entry.waybillNo,
                            entryClient?.clientCode ?? 'Client',
                            entry.status,
                          );
                          if (frcCheck) {
                            tooltipParts.push(
                              `FRC ${frcCheck.valuePpm !== null ? `${frcCheck.valuePpm.toFixed(2)} ppm` : 'missing'} (${frcCheck.minPpm}–${frcCheck.maxPpm}${isFrcFlagged ? ' OUT OF SPEC' : ''})`,
                            );
                          }
                          tooltipParts.push(isUnsignedPod ? t('matrix.pod.unsigned') : t('matrix.pod.signed'));
                        } else {
                          tooltipParts.push(`Day ${day.dayIndex} (${day.isoDate})`);
                        }

                        return (
                          <td
                            key={`${fac.id}-${day.isoDate}`}
                            className={`p-0.5 text-center border-r border-slate-800/60 font-mono tabular-nums ${
                              hasQty
                                ? entry?.status === 'Rejected' || isFrcFlagged
                                  ? 'bg-red-950/55 text-red-300'
                                  : isUnsignedPod
                                    ? 'bg-amber-950/45 text-amber-200'
                                    : 'bg-emerald-950/75 text-emerald-300'
                                : day.isYemenWeekend
                                  ? 'bg-amber-950/25 text-slate-600'
                                  : 'text-slate-600'
                            }`}
                          >
                            {isEditing ? (
                              <input
                                type="number"
                                min={0}
                                step={1000}
                                autoFocus
                                aria-label={`Liters for ${fac.name} on ${day.isoDate}`}
                                value={inlineLiters}
                                onChange={(e) => setInlineLiters(e.target.value)}
                                onBlur={() => commitInlineEdit(fac.id, day.isoDate, entry)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter')
                                    commitInlineEdit(fac.id, day.isoDate, entry);
                                  if (e.key === 'Escape') setEditingCell(null);
                                }}
                                className="w-14 px-1 py-1 text-center text-xs bg-[#0B1120] border border-[#1E8FBC] rounded text-white focus:outline-none"
                              />
                            ) : (
                              <button
                                type="button"
                                title={tooltipParts.join(' · ')}
                                onClick={() => startInlineEdit(fac.id, day.isoDate, entry)}
                                className={`relative w-full py-1.5 px-1 rounded text-[11px] hover:bg-slate-700/40 cursor-pointer ${
                                  selectedCell?.facilityId === fac.id && selectedCell?.isoDate === day.isoDate
                                    ? 'ring-2 ring-sky-400'
                                    : ''
                                } ${entry?.deletedAt ? 'opacity-55 line-through' : ''}`}
                              >
                                {hasQty
                                  ? matrixUnit === 'L'
                                    ? `${(entry!.qtyLiters / 1000).toFixed(0)}k`
                                    : `${(entry!.qtyLiters / 1000).toFixed(1)}`
                                  : '—'}
                                {(isFrcFlagged || isUnsignedPod) && (
                                  <span
                                    aria-hidden="true"
                                    className="absolute top-0.5 right-0.5 flex gap-0.5"
                                  >
                                    {isFrcFlagged && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-red-400" />
                                    )}
                                    {isUnsignedPod && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                                    )}
                                  </span>
                                )}
                              </button>
                            )}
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
      </div>
        )}
      </ChartActionShell>
      {/* Waybill / FRC Compliance & Client Verification Ledger */}
      <section aria-labelledby="waybill-log-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 id="waybill-log-heading" className="text-base font-semibold text-slate-100">
            {t('matrix.waybillLogTitle')}
          </h3>
          <span className="text-xs font-mono text-slate-400">
            {t('matrix.recordedDeliveriesSummary', {
              count: String(scopedDeliveries.length),
              frcSpec: frcRangeLabel,
            })}
          </span>
        </div>

        <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-start border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.date')}</th>
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.client')}</th>
                  {showSubcontractorCol && <th className="py-2.5 px-3 text-start">{t('matrix.col.vendor')}</th>}
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.facility')}</th>
                  <th className="py-2.5 px-3 text-end">{t('matrix.col.volL')}</th>
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.waybillDn')}</th>
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.tankerDriver')}</th>
                  <th className="py-2.5 px-3 text-end">{t('matrix.col.frcPpm')}</th>
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.podSigned')}</th>
                  <th className="py-2.5 px-3 text-start">{t('matrix.col.hygiene')}</th>
                  <th className="py-2.5 px-3 text-start">{statusColumnLabel}</th>
                  {canVerifyDeliveries && <th className="py-2.5 px-3 text-end">{t('matrix.col.verification')}</th>}
                  <th className="py-2.5 px-3 text-end">{t('rowActions.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {scopedDeliveries.length === 0 ? (
                  <tr>
                    <td
                      colSpan={showSubcontractorCol ? 13 : 12}
                      className="p-6"
                    >
                      <GuidedEmptyState
                        icon={CalendarDays}
                        title={t('empty.deliveriesLogTitle')}
                        description={
                          facilityScope.isWorkspaceEmpty
                            ? t('empty.matrixDesc')
                            : t('empty.deliveriesLogDesc')
                        }
                        prerequisiteHint={
                          facilityScope.isWorkspaceEmpty ? t('empty.matrixPrereq') : undefined
                        }
                        primaryAction={
                          facilityScope.isWorkspaceEmpty
                            ? onNavigateToFacilities
                              ? {
                                  label: t('empty.addFirstFacility'),
                                  onClick: onNavigateToFacilities,
                                  icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                                }
                              : undefined
                            : canEditDeliveries
                              ? {
                                  label: t('matrix.logDeliveryBtn'),
                                  onClick: openLogModal,
                                  icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                                }
                              : undefined
                        }
                        secondaryAction={
                          onOpenImport || onOpenExcelModal
                            ? {
                                label: t('empty.importClientExcel'),
                                onClick: () => {
                                  if (onOpenImport) onOpenImport(t('wb.sheet.dailyLog'));
                                  else onOpenExcelModal?.();
                                },
                                icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        compact
                      />
                    </td>
                  </tr>
                ) : (
                  [...scopedDeliveries]
                    .sort((a, b) => b.deliveryDate.localeCompare(a.deliveryDate))
                    .map((del) => {
                      const fac = facilities.find((f) => f.id === del.facilityId);
                      const delClient = clientMap.get(del.clientId ?? fac?.clientId ?? '');
                      const delSub = subcontractorMap.get(del.subcontractorId ?? '');
                      const frcCheck = isFrcWithinClientSpec(del, delClient);
                      const isPodOk = del.podSigned !== false;
                      const rejectReason = `Rejected during ${delClient?.clientCode ?? 'client'} compliance audit`;

                      return (
                        <tr
                          key={del.id}
                          className={`hover:bg-slate-800/30 ${
                            !frcCheck.compliant
                              ? 'bg-red-950/15'
                              : !isPodOk
                                ? 'bg-amber-950/15'
                                : ''
                          }`}
                        >
                          <td className="py-2.5 px-3 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                            {del.deliveryDate}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-200 whitespace-nowrap">
                            {delClient?.clientCode ?? '—'}
                          </td>
                          {showSubcontractorCol && (
                            <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                              {del.vendorCode ?? delSub?.vendorCode ?? '—'}
                            </td>
                          )}
                          <td className="py-2.5 px-3 text-slate-100 font-medium max-w-[200px] truncate" title={fac?.name}>
                            {fac?.name ?? `Facility #${del.facilityId}`}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-100">
                            {del.qtyLiters.toLocaleString('en-US')}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                            {del.waybillNo}
                          </td>
                          <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                            {del.truckPlate} · {del.driverName}
                          </td>
                          <td
                            title={`Client threshold: ${frcCheck.minPpm.toFixed(1)}–${frcCheck.maxPpm.toFixed(1)} ppm (${frcCheck.status})`}
                            className={`py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
                              frcCheck.compliant
                                ? 'text-emerald-300'
                                : frcCheck.status === 'high'
                                  ? 'text-amber-300 font-semibold'
                                  : 'text-red-400 font-semibold'
                            }`}
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              {!frcCheck.compliant && (
                                <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                              )}
                              {frcCheck.valuePpm !== null ? frcCheck.valuePpm.toFixed(2) : '—'}
                            </span>
                            {!frcCheck.compliant && (
                              <span className="block text-[10px] font-sans font-normal text-slate-400">
                                {t('matrix.specLabel', {
                                  min: frcCheck.minPpm.toFixed(1),
                                  max: frcCheck.maxPpm.toFixed(1),
                                })}
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            {canEditDeliveries || canVerifyDeliveries ? (
                              <button
                                type="button"
                                onClick={() => onTogglePodSigned(del.id, !isPodOk)}
                                title={
                                  isPodOk
                                    ? 'PoD signed — eligible for payment certificates. Click to mark unsigned.'
                                    : 'Unsigned PoD — blocked from subcontractor payment certificates. Click to mark signed.'
                                }
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium ${
                                  isPodOk
                                    ? 'text-emerald-300 bg-emerald-950/50 border-emerald-800/70 hover:bg-emerald-900/50'
                                    : 'text-amber-300 bg-amber-950/50 border-amber-700/70 hover:bg-amber-900/50'
                                }`}
                              >
                                {isPodOk ? (
                                  <CheckSquare className="w-3 h-3" aria-hidden="true" />
                                ) : (
                                  <Square className="w-3 h-3" aria-hidden="true" />
                                )}
                                {isPodOk ? t('matrix.pod.signed') : t('matrix.pod.unsigned')}
                              </button>
                            ) : (
                              <span className={isPodOk ? 'text-emerald-300' : 'text-amber-300'}>
                                {isPodOk ? t('matrix.pod.signed') : t('matrix.pod.unsigned')}
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                            {del.tankerClean ? t('matrix.hygiene.clean') : t('matrix.hygiene.flagged')}
                          </td>
                          <td className="py-2.5 px-3 font-medium whitespace-nowrap">
                            <span
                              className={
                                del.status === 'Verified'
                                  ? 'text-emerald-400'
                                  : del.status === 'Rejected'
                                    ? 'text-red-400'
                                    : 'text-amber-400'
                              }
                            >
                              {translateDeliveryStatus(del.status)}
                            </span>
                          </td>
                          {canVerifyDeliveries && (
                            <td className="py-2.5 px-3 text-end whitespace-nowrap space-x-1.5 rtl:space-x-reverse">
                              {del.status !== 'Verified' && (
                                <button
                                  type="button"
                                  onClick={() => onVerifyDelivery(del.id, 'Verified')}
                                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900/60 border border-emerald-800/70 rounded"
                                >
                                  <Check className="w-3 h-3" aria-hidden="true" />
                                  {t('matrix.action.verify')}
                                </button>
                              )}
                              {del.status !== 'Rejected' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onVerifyDelivery(del.id, 'Rejected', rejectReason)
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-red-300 bg-red-950/50 hover:bg-red-900/50 border border-red-800/60 rounded"
                                >
                                  <X className="w-3 h-3" aria-hidden="true" />
                                  {t('matrix.action.reject')}
                                </button>
                              )}
                            </td>
                          )}
                          <td className="py-2.5 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {!del.deletedAt ? (
                                <>
                                  {canAmendDeliveries && (
                                    <button
                                      type="button"
                                      onClick={() => setAmendTarget(del)}
                                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 hover:bg-sky-900/60"
                                    >
                                      <FileEdit className="w-3 h-3" />
                                      {t('chart.amend')}
                                    </button>
                                  )}
                                  {canDeleteDeliveries && (
                                    <button
                                      type="button"
                                      onClick={() => setDeleteTarget(del)}
                                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-red-800/70 bg-red-950/40 text-red-200 hover:bg-red-900/50"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                      {t('chart.delete')}
                                    </button>
                                  )}
                                </>
                              ) : (
                                canDeleteDeliveries && (
                                  <button
                                    type="button"
                                    onClick={() => void handleRestoreDelivery(del)}
                                    className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-emerald-700/70 bg-emerald-950/60 text-emerald-200 hover:bg-emerald-900/60"
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    {t('chart.restore')}
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                onClick={() => setHistoryTarget(del)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white"
                              >
                                <History className="w-3 h-3" />
                                {t('chart.history')}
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
        </div>
      </section>

      {/* Log Delivery Modal */}
      {showLogModal && (
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          aria-labelledby="log-delivery-title"
          className="fixed inset-0 z-40 bg-black/70 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg border border-slate-700 rounded-lg bg-[#0F172A] p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h3 id="log-delivery-title" className="text-base font-semibold text-slate-50">
                {t('matrix.modal.title')}
              </h3>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setShowLogModal(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleLogSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dl-client" className="block text-xs font-medium text-slate-300">
                    {t('matrix.col.client')}
                  </label>
                  <select
                    id="dl-client"
                    value={logClientId}
                    onChange={(e) => {
                      const nextClientId = e.target.value;
                      setLogClientId(nextClientId);
                      const firstFac = facilities.find((f) => f.clientId === nextClientId);
                      if (firstFac) setLogFacilityId(firstFac.id);
                    }}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  >
                    {workspace.clients.map((c) => (
                      <option key={c.clientId} value={c.clientId}>
                        {c.clientCode} — {c.clientName}
                      </option>
                    ))}
                  </select>
                </div>

                {showSubcontractorCol && (
                  <div className="space-y-1.5">
                    <label htmlFor="dl-sub" className="block text-xs font-medium text-slate-300">
                      {t('matrix.modal.subcontractor')}
                    </label>
                    <select
                      id="dl-sub"
                      value={logSubcontractorId}
                      onChange={(e) => setLogSubcontractorId(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                    >
                      {workspace.subcontractors.map((s) => (
                        <option key={s.subcontractorId} value={s.subcontractorId}>
                          {s.vendorCode} — {s.vendorName}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="dl-fac" className="block text-xs font-medium text-slate-300">
                  {t('matrix.healthFacility')}
                </label>
                <select
                  id="dl-fac"
                  value={logFacilityId}
                  onChange={(e) => setLogFacilityId(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                >
                  {modalFacilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.destination})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dl-date" className="block text-xs font-medium text-slate-300">
                    {t('matrix.modal.deliveryDate')}
                  </label>
                  <input
                    id="dl-date"
                    type="date"
                    dir="ltr"
                    value={logDate}
                    onChange={(e) => setLogDate(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="dl-liters" className="block text-xs font-medium text-slate-300">
                    {t('matrix.modal.qtyLiters')}
                  </label>
                  <input
                    id="dl-liters"
                    type="number"
                    dir="ltr"
                    min={1000}
                    step={1000}
                    value={logLiters}
                    onChange={(e) => setLogLiters(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dl-wb" className="block text-xs font-medium text-slate-300">
                    {t('matrix.modal.waybillNo')}
                  </label>
                  <input
                    id="dl-wb"
                    type="text"
                    dir="ltr"
                    value={logWaybill}
                    onChange={(e) => setLogWaybill(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="dl-frc" className="block text-xs font-medium text-slate-300">
                    {t('matrix.col.frcPpm')}{' '}
                    {modalClient && (
                      <span className="text-slate-500 font-mono">
                        ({modalClient.defaultFrcMinPpm.toFixed(1)}–{modalClient.defaultFrcMaxPpm.toFixed(1)})
                      </span>
                    )}
                  </label>
                  <input
                    id="dl-frc"
                    type="number"
                    dir="ltr"
                    step="0.05"
                    min={0}
                    max={5}
                    value={logFrc}
                    onChange={(e) => setLogFrc(e.target.value)}
                    className={`w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border rounded-md text-slate-100 ${
                      !modalFrcCheck.compliant ? 'border-red-500/80' : 'border-slate-700'
                    }`}
                  />
                  {!modalFrcCheck.compliant && (
                    <p className="text-[11px] text-amber-300">
                      {t('matrix.modal.frcOutOfRange', {
                        client: modalClient?.clientCode ?? t('matrix.col.client'),
                        min: modalFrcCheck.minPpm.toFixed(1),
                        max: modalFrcCheck.maxPpm.toFixed(1),
                      })}
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dl-plate" className="block text-xs font-medium text-slate-300">
                    {t('matrix.modal.truckPlate')}
                  </label>
                  <input
                    id="dl-plate"
                    type="text"
                    dir="ltr"
                    value={logPlate}
                    onChange={(e) => setLogPlate(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="dl-driver" className="block text-xs font-medium text-slate-300">
                    {t('matrix.modal.driverName')}
                  </label>
                  <input
                    id="dl-driver"
                    type="text"
                    value={logDriver}
                    onChange={(e) => setLogDriver(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={logClean}
                    onChange={(e) => setLogClean(e.target.checked)}
                  />
                  {t('matrix.modal.tankerClean')}
                </label>
                <label className="flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={logPodSigned}
                    onChange={(e) => setLogPodSigned(e.target.checked)}
                  />
                  {t('matrix.modal.podSigned')}
                </label>
              </div>

              {isWriteBlocked && (
                <p role="alert" className="text-xs text-red-400">
                  Subscription is suspended (HTTP 402). Submitting will be blocked until settled.
                </p>
              )}
              {logError && (
                <p role="alert" className="text-xs text-red-400">
                  {logError}
                </p>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowLogModal(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-300 hover:text-white bg-slate-800 rounded-md"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-medium text-white rounded-md"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  {t('matrix.modal.saveDelivery')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <StickySaveBar
        dirtyCount={Object.keys(pendingCellEdits).length}
        saving={isLocked('save-matrix-batch')}
        onDiscard={() => setPendingCellEdits({})}
        onSave={handleCommitPendingMatrix}
      />

      {showExcelModal && (
        <ExcelRoundTripModal
          workspace={workspace}
          role={role}
          portalRole={portalRole}
          selectedClientId={selectedClientId}
          selectedSubcontractorId={selectedSubcontractorId}
          isWriteBlocked={isWriteBlocked}
          onImportDeliveries={onImportDeliveries}
          onClose={() => setShowExcelModal(false)}
        />
      )}

      {amendTarget && (
        <RowAmendModal
          open={Boolean(amendTarget)}
          entityType="daily_delivery"
          entityId={amendTarget.id}
          entityTitle={`${amendTarget.deliveryDate} · ${amendTarget.waybillNo || `DL-${amendTarget.id}`}`}
          version={amendTarget.version}
          fields={buildDeliveryAmendFields(amendTarget)}
          onClose={() => setAmendTarget(null)}
          onSuccess={(patch) => {
            onAmendDelivery?.(amendTarget.id, patch);
          }}
        />
      )}

      {deleteTarget && (
        <RowSoftDeleteModal
          open={Boolean(deleteTarget)}
          entityType="daily_delivery"
          entityId={deleteTarget.id}
          entityTitle={`${deleteTarget.deliveryDate} · ${deleteTarget.waybillNo || `DL-${deleteTarget.id}`}`}
          onClose={() => setDeleteTarget(null)}
          onSuccess={() => {
            onSoftDeleteDelivery?.(deleteTarget.id, 'Soft-deleted from Daily Delivery Matrix');
          }}
        />
      )}

      {historyTarget && (
        <RowHistoryModal
          open={Boolean(historyTarget)}
          entityType="daily_delivery"
          entityId={historyTarget.id}
          entityTitle={`${historyTarget.deliveryDate} · ${historyTarget.waybillNo || `DL-${historyTarget.id}`}`}
          onClose={() => setHistoryTarget(null)}
        />
      )}
    </div>
  );
}
