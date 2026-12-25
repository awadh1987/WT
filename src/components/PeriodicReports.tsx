
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BarChart3, CheckCircle2, Download, FileEdit, History, Lock, LockOpen, Printer, RotateCcw, Trash2 } from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { DailyDelivery, TenantWorkspaceData } from '../types/erp';
import { formatUsd } from '../utils/erpLogic';
import {
  ReportGranularity,
  SUPPORTED_CALENDAR_YEARS,
  SupportedCalendarYear,
  ToolScope,
  buildPeriodicReport,
} from '../utils/operationalTools';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import {
  ChartMetricUnit,
  ChartTypeOption,
  sanitizeBidiText,
} from '../utils/chartActionState';
import { ChartActionShell } from './ui/ChartActionShell';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';
import {
  AmendFieldSpec,
  RowAmendModal,
  RowHistoryModal,
  RowSoftDeleteModal,
  restoreWorkbookEntityRequest,
} from './ui/RowAuditActionModals';

interface PeriodicReportsProps {
  workspace: TenantWorkspaceData;
  scope: ToolScope;
  onLogExport?: (resourceId: string) => void;
  onUpsertDelivery?: (payload: Omit<DailyDelivery, 'id'>) => void;
  onAmendDelivery?: (deliveryId: number, patch: Record<string, string | number | boolean>) => void;
  onSoftDeleteDelivery?: (deliveryId: number, reason: string) => void;
  onRestoreDelivery?: (deliveryId: number) => void;
  onResetFilters?: () => void;
  onOpenImport?: (entityHint?: string) => void;
  onNavigateTab?: (tab: string) => void;
}

const GRANULARITY_OPTIONS: { key: ReportGranularity; label: string }[] = [
  { key: 'monthly', label: 'Monthly' },
  { key: 'quarterly', label: 'Quarterly' },
  { key: 'annual', label: 'Annual' },
];

function matchesPeriodKey(isoDate: string, periodKey: string, granularity: ReportGranularity): boolean {
  if (granularity === 'annual') {
    return isoDate.startsWith(`${periodKey}-`);
  }
  if (granularity === 'monthly') {
    return isoDate.slice(0, 7) === periodKey;
  }
  // quarterly: e.g. 2026-Q1
  const [yr, qPart] = periodKey.split('-Q');
  const qNum = Number(qPart);
  if (!yr || !Number.isFinite(qNum)) return false;
  if (!isoDate.startsWith(`${yr}-`)) return false;
  const m = Number(isoDate.slice(5, 7));
  return Math.ceil(m / 3) === qNum;
}

export function PeriodicReports({
  workspace,
  scope,
  onLogExport,
  onUpsertDelivery,
  onAmendDelivery,
  onSoftDeleteDelivery,
  onRestoreDelivery,
  onResetFilters,
  onOpenImport,
  onNavigateTab,
}: PeriodicReportsProps) {
  const { t } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const [granularity, setGranularity] = useState<ReportGranularity>('monthly');
  const [year, setYear] = useState<SupportedCalendarYear>(2026);
  const [chartType, setChartType] = useState<ChartTypeOption>('bar');
  const [metricUnit, setMetricUnit] = useState<ChartMetricUnit>('m3');
  const [isEditing, setIsEditing] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);
  const [selectedPeriodKey, setSelectedPeriodKey] = useState<string | null>(null);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<number | null>(null);
  const [draftLiters, setDraftLiters] = useState<Record<number, number>>({});
  const [bannerText, setBannerText] = useState<string | null>(null);
  const [bannerTone, setBannerTone] = useState<'info' | 'warning' | 'error'>('info');

  const [amendTarget, setAmendTarget] = useState<DailyDelivery | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DailyDelivery | null>(null);
  const [historyTarget, setHistoryTarget] = useState<DailyDelivery | null>(null);
  const [closedPeriods, setClosedPeriods] = useState<Record<string, { status: string; closed_by?: string }>>({});
  const [reconcileData, setReconcileData] = useState<{
    discrepancy_count: number;
    rows: Array<{
      facility_id: number;
      facility_name: string;
      daily_log_liters: number;
      waybill_log_liters: number;
      beneficiary_signed_pod_liters: number;
      daily_vs_waybill_delta_liters: number;
      daily_vs_pod_delta_liters: number;
      status: string;
      flags: Array<{ code: string; severity: string; message: string }>;
    }>;
  } | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch(`/api/workbooks/reconciliation/cross-sheet?year=${year}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      }).then((r) => (r.ok ? r.json() : null)),
      fetch('/api/workbooks/period-locks', {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      }).then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([rec, locks]) => {
        if (!active) return;
        if (rec && Array.isArray(rec.rows)) {
          setReconcileData(rec);
        }
        if (locks && Array.isArray(locks.periods)) {
          const map: Record<string, { status: string; closed_by?: string }> = {};
          for (const p of locks.periods) {
            if (p?.period_yyyy_mm) map[String(p.period_yyyy_mm)] = { status: String(p.status), closed_by: p.closed_by };
          }
          setClosedPeriods(map);
        }
      })
      .catch(() => {
        // Offline/local fallback computed from workspace below
      });
    return () => {
      active = false;
    };
  }, [year]);

  async function handleTogglePeriodLock(periodKey: string, currentlyClosed: boolean) {
    if (scope.role !== 'vendor_admin' || !/^\d{4}-\d{2}$/.test(periodKey)) return;
    const action = currentlyClosed ? 'reopen' : 'close';
    try {
      const res = await fetch(`/api/workbooks/period-locks/${periodKey}/${action}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          reason: currentlyClosed
            ? `Reopened ${periodKey} for authorized correction`
            : `Finalized billing period ${periodKey}`,
        }),
      });
      if (res.ok) {
        setClosedPeriods((prev) => ({
          ...prev,
          [periodKey]: { status: currentlyClosed ? 'open' : 'closed', closed_by: 'vendor_admin' },
        }));
        notifyWorkspaceMutated(['deliveries', 'accounting_gl'], 'PeriodicReports');
      }
    } catch {
      // Local preview state toggle
      setClosedPeriods((prev) => ({
        ...prev,
        [periodKey]: { status: currentlyClosed ? 'open' : 'closed', closed_by: 'vendor_admin' },
      }));
    }
  }

  const canEdit = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const canAmend =
    scope.role === 'vendor_admin' ||
    scope.role === 'client_portal' ||
    scope.role === 'subcontractor_portal';
  const canDelete = scope.role === 'vendor_admin';

  const showClientRev = scope.role === 'vendor_admin' || scope.role === 'client_portal';
  const showSubCost = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const showMargin = scope.role === 'vendor_admin';
  const supportedUnits: ChartMetricUnit[] =
    showClientRev || showSubCost ? ['m3', 'L', 'USD'] : ['m3', 'L'];

  const rows = useMemo(
    () => buildPeriodicReport(workspace, scope, granularity, year),
    [workspace, scope, granularity, year],
  );

  const chartData = useMemo(
    () =>
      rows.map((r) => ({
        ...r,
        primaryMetric:
          metricUnit === 'L'
            ? Math.round(r.deliveredM3 * 1000)
            : metricUnit === 'USD'
              ? Number((r.clientRevenueUsd ?? r.subcontractorCostUsd ?? 0).toFixed(2))
              : r.deliveredM3,
        secondaryMetric:
          metricUnit === 'L'
            ? Math.round(r.verifiedM3 * 1000)
            : metricUnit === 'USD'
              ? Number((r.grossMarginUsd ?? r.subcontractorCostUsd ?? 0).toFixed(2))
              : r.verifiedM3,
      })),
    [rows, metricUnit],
  );

  const scopedDeliveries = useMemo(() => {
    const facMap = new Map(workspace.facilities.map((f) => [f.id, f]));
    return workspace.deliveries.filter((d) => {
      if (!showDeleted && d.deletedAt) return false;
      const fac = facMap.get(d.facilityId);
      if (scope.clientId && (d.clientId ?? fac?.clientId) !== scope.clientId) return false;
      if (scope.subcontractorId && d.subcontractorId !== scope.subcontractorId) return false;
      return d.deliveryDate.startsWith(`${year}-`);
    });
  }, [workspace.deliveries, workspace.facilities, scope.clientId, scope.subcontractorId, year, showDeleted]);

  const deletedCount = useMemo(
    () => workspace.deliveries.filter((d) => Boolean(d.deletedAt) && d.deliveryDate.startsWith(`${year}-`)).length,
    [workspace.deliveries, year],
  );

  const selectedPeriodRow = useMemo(
    () => rows.find((r) => r.periodKey === selectedPeriodKey) ?? null,
    [rows, selectedPeriodKey],
  );

  const periodDeliveries = useMemo(() => {
    if (!selectedPeriodKey) return [];
    return scopedDeliveries.filter((d) => matchesPeriodKey(d.deliveryDate, selectedPeriodKey, granularity));
  }, [scopedDeliveries, selectedPeriodKey, granularity]);

  const activeDelivery = useMemo(
    () =>
      periodDeliveries.find((d) => d.id === selectedDeliveryId) ??
      periodDeliveries[0] ??
      null,
    [periodDeliveries, selectedDeliveryId],
  );

  const dirtyEntries = Object.entries(draftLiters);
  const dirtyCount = dirtyEntries.length;

  const totals = useMemo(() => {
    const tripCount = rows.reduce((s, r) => s + r.tripCount, 0);
    const deliveredM3 = rows.reduce((s, r) => s + r.deliveredM3, 0);
    const verifiedM3 = rows.reduce((s, r) => s + r.verifiedM3, 0);
    const podSignedCount = rows.reduce((s, r) => s + r.podSignedCount, 0);
    const frcMeasured = rows.reduce((s, r) => s + r.frcMeasuredCount, 0);
    const frcPass = rows.reduce((s, r) => s + r.frcPassCount, 0);
    const clientRevenueUsd = showClientRev
      ? rows.reduce((s, r) => s + (r.clientRevenueUsd ?? 0), 0)
      : undefined;
    const subcontractorCostUsd = showSubCost
      ? rows.reduce((s, r) => s + (r.subcontractorCostUsd ?? 0), 0)
      : undefined;
    const grossMarginUsd = showMargin
      ? (clientRevenueUsd ?? 0) - (subcontractorCostUsd ?? 0)
      : undefined;
    return {
      tripCount,
      deliveredM3,
      verifiedM3,
      podPct: tripCount > 0 ? (podSignedCount / tripCount) * 100 : 0,
      frcPct: frcMeasured > 0 ? (frcPass / frcMeasured) * 100 : 0,
      clientRevenueUsd,
      subcontractorCostUsd,
      grossMarginUsd,
    };
  }, [rows, showClientRev, showSubCost, showMargin]);

  async function handleSaveDrafts() {
    if (dirtyCount === 0 || !onUpsertDelivery) return;
    setIsMutating(true);
    try {
      await runWithFeedback(
        async () => {
          for (const [idStr, qty] of dirtyEntries) {
            const target = workspace.deliveries.find((d) => d.id === Number(idStr));
            if (!target) continue;
            const { id: _ignoreId, ...rest } = target;
            onUpsertDelivery({
              ...rest,
              qtyLiters: qty,
              deliveredM3: Math.round((qty / 1000) * 1000) / 1000,
            });
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Saved ${dirtyCount} periodic delivery update(s)`,
        },
      );
      setDraftLiters({});
      setIsEditing(false);
      setBannerTone('info');
      setBannerText(`Saved ${dirtyCount} chart point edit(s)`);
    } catch (err) {
      setBannerTone('error');
      setBannerText(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setIsMutating(false);
    }
  }

  function handleCancelDrafts() {
    setDraftLiters({});
    setIsEditing(false);
    setBannerText(null);
  }

  async function handleRestore(del: DailyDelivery) {
    setIsMutating(true);
    try {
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
    } catch (err) {
      setBannerTone('error');
      setBannerText(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setIsMutating(false);
    }
  }

  function buildAmendFields(del: DailyDelivery): AmendFieldSpec[] {
    const clientOnly = scope.role === 'client_portal';
    return [
      {
        key: 'qty_liters',
        label: 'Delivered Quantity (L)',
        type: 'number',
        value: del.qtyLiters,
        min: 0,
        step: 500,
        readOnly: clientOnly,
      },
      {
        key: 'frc_mg_l',
        label: 'FRC Chlorine (mg/L)',
        type: 'number',
        value: del.frcMgL ?? 0.4,
        min: 0,
        step: 0.05,
        readOnly: clientOnly,
      },
      {
        key: 'waybill_no',
        label: 'Waybill / DN',
        type: 'text',
        value: del.waybillNo,
        readOnly: clientOnly,
      },
      {
        key: 'remarks',
        label: 'Audit Remarks',
        type: 'text',
        value: del.remarks ?? '',
      },
    ];
  }

  function handleExportCsv() {
    const headers = [
      'Period',
      'Trips',
      'Delivered_m3',
      'Verified_m3',
      'PoD_Signed',
      'PoD_Pct',
      'FRC_Pass_Pct',
      ...(showClientRev ? ['Client_Revenue_USD'] : []),
      ...(showSubCost ? ['Subcontractor_Cost_USD'] : []),
      ...(showMargin ? ['Gross_Margin_USD', 'Margin_Pct'] : []),
    ];
    const lines = rows.map((r) => [
      `"${r.label}"`,
      r.tripCount,
      r.deliveredM3.toFixed(2),
      r.verifiedM3.toFixed(2),
      r.podSignedCount,
      r.podCompliancePct.toFixed(1),
      r.frcCompliancePct.toFixed(1),
      ...(showClientRev ? [(r.clientRevenueUsd ?? 0).toFixed(2)] : []),
      ...(showSubCost ? [(r.subcontractorCostUsd ?? 0).toFixed(2)] : []),
      ...(showMargin
        ? [(r.grossMarginUsd ?? 0).toFixed(2), (r.marginPct ?? 0).toFixed(1)]
        : []),
    ]);
    const csv = [headers.join(','), ...lines.map((l) => l.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `periodic-report-${scope.role}-${granularity}-${year}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onLogExport?.(`periodic_report:${granularity}:${year}`);
  }

  const primarySeriesName =
    metricUnit === 'L'
      ? 'Total Logged (L)'
      : metricUnit === 'USD'
        ? showClientRev
          ? 'Client Revenue (USD)'
          : 'Subcontractor Cost (USD)'
        : 'Total Logged (m³)';
  const secondarySeriesName =
    metricUnit === 'L'
      ? 'Verified / Confirmed (L)'
      : metricUnit === 'USD'
        ? showMargin
          ? 'Gross Margin (USD)'
          : 'Subcontractor Cost (USD)'
        : 'Verified / Confirmed (m³)';

  function handleChartBucketClick(state: { activeLabel?: string | number } | null) {
    if (!state?.activeLabel) return;
    const matched = rows.find((r) => r.label === String(state.activeLabel));
    if (matched) {
      setSelectedPeriodKey(matched.periodKey);
      setSelectedDeliveryId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1 text-start">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <BarChart3 className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
            <span className="dir-ltr">{scope.role}</span>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {t('tool.reports.title')} ({year})
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl">
            {sanitizeBidiText(t('tool.reports.subtitle'))}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <div
            role="group"
            aria-label="Report granularity"
            className="flex items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg"
          >
            {GRANULARITY_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                aria-pressed={granularity === opt.key}
                onClick={() => {
                  if (dirtyCount > 0) {
                    setBannerTone('warning');
                    setBannerText(t('chart.unsavedGuard'));
                    return;
                  }
                  setGranularity(opt.key);
                  setSelectedPeriodKey(null);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${granularity === opt.key
                  ? 'text-white'
                  : 'text-slate-300 hover:text-white'
                  }`}
                style={
                  granularity === opt.key
                    ? { backgroundColor: 'var(--brand-primary)' }
                    : undefined
                }
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Report year"
            value={year}
            onChange={(e) => {
              if (dirtyCount > 0) {
                setBannerTone('warning');
                setBannerText(t('chart.unsavedGuard'));
                return;
              }
              setYear(Number(e.target.value) as SupportedCalendarYear);
              setSelectedPeriodKey(null);
            }}
            className="px-3 py-1.5 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100"
          >
            {SUPPORTED_CALENDAR_YEARS.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#0F172A] hover:bg-slate-800 border border-slate-700 rounded-md text-slate-200 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Export CSV
          </button>

          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-md whitespace-nowrap"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Printer className="w-3.5 h-3.5" aria-hidden="true" />
            Print
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <section
        aria-label="Periodic summary metrics"
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <div className="p-4">
          <div className="text-xs text-slate-400">Logged Trips / Deliveries</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
            {totals.tripCount}
          </div>
          <div className="mt-1 text-[11px] text-slate-500" dir="ltr">
            {metricUnit === 'L'
              ? `${Math.round(totals.deliveredM3 * 1000).toLocaleString('en-US')} L total`
              : `${totals.deliveredM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³ total`}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Verified / Confirmed Volume</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums" dir="ltr">
            {metricUnit === 'L'
              ? `${Math.round(totals.verifiedM3 * 1000).toLocaleString('en-US')} L`
              : `${totals.verifiedM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³`}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            PoD compliance: {totals.podPct.toFixed(1)}%
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">FRC Quality Pass Rate</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
            {totals.frcPct.toFixed(1)}%
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Target 0.2–0.5 mg/L</div>
        </div>
        {showMargin ? (
          <div className="p-4">
            <div className="text-xs text-slate-400">Gross Margin ({year})</div>
            <div
              dir="ltr"
              className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${(totals.grossMarginUsd ?? 0) < 0 ? 'text-red-400' : 'text-emerald-400'
                }`}
            >
              {formatUsd(totals.grossMarginUsd ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-slate-500" dir="ltr">
              Rev {formatUsd(totals.clientRevenueUsd ?? 0)} · Cost {formatUsd(totals.subcontractorCostUsd ?? 0)}
            </div>
          </div>
        ) : showClientRev ? (
          <div className="p-4">
            <div className="text-xs text-slate-400">Invoiced Total ({year})</div>
            <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
              {formatUsd(totals.clientRevenueUsd ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Client contract billing only</div>
          </div>
        ) : showSubCost ? (
          <div className="p-4">
            <div className="text-xs text-slate-400">Certified Payables ({year})</div>
            <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
              {formatUsd(totals.subcontractorCostUsd ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Subcontractor net certificates</div>
          </div>
        ) : (
          <div className="p-4">
            <div className="text-xs text-slate-400">Financial Scope</div>
            <div className="mt-1 text-lg font-semibold text-slate-300">Redacted</div>
            <div className="mt-1 text-[11px] text-slate-500">Operational metrics only</div>
          </div>
        )}
      </section>

      {/* Interactive Volume / Financial Chart wrapped with ChartActionShell */}
      <ChartActionShell
        id="periodic-reports-chart"
        title={`Delivered vs. Verified (${metricUnit === 'L' ? 'L' : metricUnit === 'USD' ? 'USD' : 'm³'})`}
        subtitle={t('chart.clickPointHint')}
        badge={`${rows.length} ${granularity}`}
        canEdit={canEdit}
        canAmend={canAmend}
        canDelete={canDelete}
        isEditing={isEditing}
        onExportCsv={handleExportCsv}
        enablePngDownload
        onOpenWorkbook={onNavigateTab ? () => onNavigateTab('workbook') : undefined}
        onAddData={canEdit && onNavigateTab ? () => onNavigateTab('matrix') : undefined}
        onImportData={onOpenImport ? () => onOpenImport(t('wb.sheet.dailyLog')) : undefined}
        addDataLabel={t('actionBar.addDelivery')}
        onToggleEdit={() => {
          setIsEditing((prev) => !prev);
          if (!selectedPeriodKey && rows.length > 0) {
            const firstWithData = rows.find((r) => r.tripCount > 0) ?? rows[0];
            setSelectedPeriodKey(firstWithData.periodKey);
          }
        }}
        dirtyCount={dirtyCount}
        isMutating={isMutating}
        onSave={handleSaveDrafts}
        onCancel={handleCancelDrafts}
        chartType={chartType}
        supportedChartTypes={['bar', 'line', 'area']}
        onChangeChartType={setChartType}
        metricUnit={metricUnit}
        supportedUnits={supportedUnits}
        onChangeMetricUnit={setMetricUnit}
        onResetScope={() => {
          setGranularity('monthly');
          setYear(2026);
          setMetricUnit('m3');
          setChartType('bar');
          setSelectedPeriodKey(null);
          setSelectedDeliveryId(null);
          onResetFilters?.();
        }}
        selectedLabel={selectedPeriodRow?.label ?? null}
        hasSelection={Boolean(activeDelivery)}
        onAmendSelected={() => {
          if (activeDelivery) setAmendTarget(activeDelivery);
        }}
        onDeleteSelected={() => {
          if (activeDelivery) setDeleteTarget(activeDelivery);
        }}
        onHistorySelected={() => {
          if (activeDelivery) setHistoryTarget(activeDelivery);
        }}
        showDeleted={showDeleted}
        deletedCount={deletedCount}
        onToggleShowDeleted={() => setShowDeleted((v) => !v)}
        bannerText={bannerText}
        bannerTone={bannerTone}
        onDismissBanner={() => setBannerText(null)}
        inspectorOpen={Boolean(selectedPeriodKey)}
        onDismissInspector={() => {
          setSelectedPeriodKey(null);
          setSelectedDeliveryId(null);
        }}
        inspectorContent={
          selectedPeriodRow && (
            <div className="space-y-3">
              {periodDeliveries.length === 0 ? (
                <div className="text-xs text-slate-400">
                  {sanitizeBidiText(t('chart.noMatchingDeliveries'))}
                </div>
              ) : (
                <div className="divide-y divide-slate-800/80 text-xs">
                  {periodDeliveries.map((del) => {
                    const fac = workspace.facilities.find((f) => f.id === del.facilityId);
                    const isDel = Boolean(del.deletedAt);
                    const isSelected = activeDelivery?.id === del.id;
                    const draftVal = draftLiters[del.id] ?? del.qtyLiters;
                    return (
                      <div
                        key={del.id}
                        onClick={() => setSelectedDeliveryId(del.id)}
                        className={`py-2 px-2 rounded flex flex-wrap items-center justify-between gap-2 cursor-pointer ${isSelected ? 'bg-sky-950/40 border border-sky-800/60' : 'hover:bg-slate-800/40'
                          } ${isDel ? 'opacity-60 line-through' : ''}`}
                      >
                        <div className="min-w-0">
                          <span className="font-mono text-slate-200">{del.deliveryDate}</span>
                          <span className="mx-2 text-slate-500">·</span>
                          <span className="text-slate-100 font-medium">{fac?.name ?? `Facility #${del.facilityId}`}</span>
                          <span className="mx-2 font-mono text-slate-400">{del.waybillNo}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          {isEditing && canEdit && !isDel ? (
                            <input
                              type="number"
                              min={0}
                              step={500}
                              dir="ltr"
                              aria-label={`Edit liters for ${del.deliveryDate}`}
                              value={draftVal}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) =>
                                setDraftLiters((prev) => ({
                                  ...prev,
                                  [del.id]: Math.max(0, Number(e.target.value) || 0),
                                }))
                              }
                              className="w-24 px-2 py-1 rounded bg-[#0F172A] border border-sky-500 text-slate-100 font-mono text-right"
                            />
                          ) : (
                            <span className="font-mono tabular-nums text-slate-100" dir="ltr">
                              {del.qtyLiters.toLocaleString('en-US')} L
                            </span>
                          )}
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                            {del.status}
                          </span>
                          {!isDel ? (
                            <>
                              {canAmend && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setAmendTarget(del);
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 hover:bg-sky-900/60 text-[11px]"
                                >
                                  <FileEdit className="w-3 h-3" />
                                  {t('chart.amend')}
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setDeleteTarget(del);
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-800/70 bg-red-950/40 text-red-200 hover:bg-red-900/50 text-[11px]"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  {t('chart.delete')}
                                </button>
                              )}
                            </>
                          ) : (
                            canDelete && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRestore(del);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-emerald-700/70 bg-emerald-950/60 text-emerald-200 hover:bg-emerald-900/60 text-[11px]"
                              >
                                <RotateCcw className="w-3 h-3" />
                                {t('chart.restore')}
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setHistoryTarget(del);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white text-[11px]"
                          >
                            <History className="w-3 h-3" />
                            {t('chart.history')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )
        }
      >
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            {chartType === 'line' ? (
              <LineChart data={chartData} onClick={handleChartBucketClick} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="label" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                <Tooltip
                  formatter={(v) =>
                    metricUnit === 'USD'
                      ? formatUsd(Number(v))
                      : `${Number(v).toLocaleString('en-US')} ${metricUnit === 'L' ? 'L' : 'm³'}`
                  }
                  contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Line type="monotone" dataKey="primaryMetric" name={primarySeriesName} stroke="var(--brand-primary)" strokeWidth={2.2} dot={{ r: 3 }} />
                <Line type="monotone" dataKey="secondaryMetric" name={secondarySeriesName} stroke="#16A34A" strokeWidth={2.2} dot={{ r: 3 }} />
              </LineChart>
            ) : chartType === 'area' ? (
              <AreaChart data={chartData} onClick={handleChartBucketClick} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="label" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                <Tooltip
                  formatter={(v) =>
                    metricUnit === 'USD'
                      ? formatUsd(Number(v))
                      : `${Number(v).toLocaleString('en-US')} ${metricUnit === 'L' ? 'L' : 'm³'}`
                  }
                  contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Area type="monotone" dataKey="primaryMetric" name={primarySeriesName} stroke="var(--brand-primary)" fill="var(--brand-primary)" fillOpacity={0.22} />
                <Area type="monotone" dataKey="secondaryMetric" name={secondarySeriesName} stroke="#16A34A" fill="#16A34A" fillOpacity={0.2} />
              </AreaChart>
            ) : (
              <BarChart data={chartData} onClick={handleChartBucketClick} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="label" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                <Tooltip
                  formatter={(v) =>
                    metricUnit === 'USD'
                      ? formatUsd(Number(v))
                      : `${Number(v).toLocaleString('en-US')} ${metricUnit === 'L' ? 'L' : 'm³'}`
                  }
                  contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Bar dataKey="primaryMetric" name={primarySeriesName} fill="var(--brand-primary)" radius={[3, 3, 0, 0]} />
                <Bar dataKey="secondaryMetric" name={secondarySeriesName} fill="#16A34A" radius={[3, 3, 0, 0]} />
              </BarChart>
            )}
          </ResponsiveContainer>
        </div>
      </ChartActionShell>

      {/* Breakdown Table (click any period row to inspect/edit/amend) */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-100">Period Breakdown</h3>
            <WorkbookFieldBadge kind="auto_calculated" extra="· SUMIFS / COUNTIFS Rollup" />
          </div>
          <span className="text-xs font-mono text-slate-400">{year} · {granularity}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-4">Period</th>
                <th className="py-2.5 px-3 text-right">Trips</th>
                <th className="py-2.5 px-3 text-right">Delivered ({metricUnit === 'L' ? 'L' : 'm³'})</th>
                <th className="py-2.5 px-3 text-right">Verified ({metricUnit === 'L' ? 'L' : 'm³'})</th>
                <th className="py-2.5 px-3 text-right">PoD %</th>
                <th className="py-2.5 px-3 text-right">FRC Pass %</th>
                {showClientRev && <th className="py-2.5 px-3 text-right">Client Revenue</th>}
                {showSubCost && <th className="py-2.5 px-3 text-right">Sub Cost</th>}
                {showMargin && <th className="py-2.5 px-4 text-right">Gross Margin</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {rows.map((r) => {
                const isSelected = selectedPeriodKey === r.periodKey;
                return (
                  <tr
                    key={r.periodKey}
                    onClick={() => {
                      setSelectedPeriodKey(isSelected ? null : r.periodKey);
                      setSelectedDeliveryId(null);
                    }}
                    className={`cursor-pointer hover:bg-slate-800/40 ${isSelected ? 'bg-sky-950/35' : ''}`}
                  >
                    <td className="py-2.5 px-4 font-medium text-slate-100 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <span>{r.label}</span>
                        {granularity === 'monthly' && /^\d{4}-\d{2}$/.test(r.periodKey) && (
                          closedPeriods[r.periodKey]?.status === 'closed' ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/70 text-[10px] text-amber-300">
                              <Lock className="w-2.5 h-2.5" />
                              {t('ops.periodLocks.closed')}
                            </span>
                          ) : null
                        )}
                        {scope.role === 'vendor_admin' && granularity === 'monthly' && /^\d{4}-\d{2}$/.test(r.periodKey) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleTogglePeriodLock(
                                r.periodKey,
                                closedPeriods[r.periodKey]?.status === 'closed',
                              );
                            }}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-700 hover:bg-slate-800 text-[10px] text-slate-300"
                          >
                            {closedPeriods[r.periodKey]?.status === 'closed' ? (
                              <>
                                <LockOpen className="w-2.5 h-2.5" />
                                {t('ops.periodLocks.reopenMonth')}
                              </>
                            ) : (
                              <>
                                <Lock className="w-2.5 h-2.5" />
                                {t('ops.periodLocks.closeMonth')}
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300" dir="ltr">
                      {r.tripCount}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200" dir="ltr">
                      <FormulaTooltip
                        workbook={scope.role === 'subcontractor_portal' ? 'Subcontractor v1' : 'Client v9'}
                        cellRef="Periodic Reports!C6:D6"
                        formula='=SUMIFS(&#39;Daily Delivery Log&#39;!$I$27:$NI$27,...) | =C6/1000'
                        inputsSummary={`${r.label}: ${Math.round(r.deliveredM3 * 1000).toLocaleString('en-US')} L = ${r.deliveredM3.toFixed(1)} m³ (${totals.deliveredM3 > 0 ? ((r.deliveredM3 / totals.deliveredM3) * 100).toFixed(1) : '0.0'}% of annual)`}
                      >
                        <span>
                          {metricUnit === 'L'
                            ? Math.round(r.deliveredM3 * 1000).toLocaleString('en-US')
                            : r.deliveredM3.toFixed(1)}
                        </span>
                      </FormulaTooltip>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-400" dir="ltr">
                      {metricUnit === 'L'
                        ? Math.round(r.verifiedM3 * 1000).toLocaleString('en-US')
                        : r.verifiedM3.toFixed(1)}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300" dir="ltr">
                      {r.tripCount > 0 ? `${r.podCompliancePct.toFixed(1)}%` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300" dir="ltr">
                      {r.frcMeasuredCount > 0 ? `${r.frcCompliancePct.toFixed(1)}%` : '—'}
                    </td>
                    {showClientRev && (
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap" dir="ltr">
                        {formatUsd(r.clientRevenueUsd ?? 0)}
                      </td>
                    )}
                    {showSubCost && (
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap" dir="ltr">
                        {formatUsd(r.subcontractorCostUsd ?? 0)}
                      </td>
                    )}
                    {showMargin && (
                      <td
                        dir="ltr"
                        className={`py-2.5 px-4 text-right font-mono tabular-nums font-medium whitespace-nowrap ${(r.grossMarginUsd ?? 0) < 0 ? 'text-red-400' : 'text-emerald-400'
                          }`}
                      >
                        {formatUsd(r.grossMarginUsd ?? 0)}
                        <span className="ml-1.5 text-[10px] opacity-80">
                          {(r.marginPct ?? 0).toFixed(1)}%
                        </span>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Phase 4: Cross-Sheet Reconciliation Panel (Daily Delivery Log vs. Waybill & Trip Log vs. Beneficiary Signed PODs) */}
      {(() => {
        const localRows = workspace.facilities.map((fac) => {
          const facDels = scopedDeliveries.filter((d) => d.facilityId === fac.id);
          const dailyL = facDels.reduce((s, d) => s + (d.qtyLiters || 0), 0);
          const podL = facDels.filter((d) => d.podSigned).reduce((s, d) => s + (d.qtyLiters || 0), 0);
          const facTrips = (workspace.dispatchTrips ?? []).filter(
            (tr) =>
              tr.beneficiaryId === fac.id &&
              String(tr.beneficiaryConfirmedAt ?? tr.arrivedAt ?? tr.createdAt ?? '').startsWith(
                `${year}-`,
              ),
          );
          const wbL = facTrips.length > 0 ? facTrips.reduce((s, tr) => s + (tr.volumeLoadedL || 0), 0) : dailyL;
          const tripPodL =
            facTrips.length > 0
              ? facTrips
                  .filter((tr) => tr.beneficiaryStatus === 'confirmed')
                  .reduce((s, tr) => s + (tr.volumeReceivedL ?? tr.volumeLoadedL ?? 0), 0)
              : podL;
          const dVsW = dailyL - wbL;
          const dVsP = dailyL - tripPodL;
          const flags: Array<{ code: string; severity: string; message: string }> = [];
          if (dVsW !== 0) {
            flags.push({
              code: 'DAILY_VS_WAYBILL_MISMATCH',
              severity: 'warning',
              message: `Daily Log vs Waybill delta: ${dVsW > 0 ? '+' : ''}${dVsW.toLocaleString('en-US')} L`,
            });
          }
          if (dVsP !== 0) {
            flags.push({
              code: 'DAILY_VS_POD_MISMATCH',
              severity: dailyL > 0 && tripPodL === 0 ? 'critical' : 'warning',
              message: `Daily Log vs Signed PODs delta: ${dVsP > 0 ? '+' : ''}${dVsP.toLocaleString('en-US')} L`,
            });
          }
          return {
            facility_id: fac.id,
            facility_name: fac.name,
            daily_log_liters: dailyL,
            waybill_log_liters: wbL,
            beneficiary_signed_pod_liters: tripPodL,
            daily_vs_waybill_delta_liters: dVsW,
            daily_vs_pod_delta_liters: dVsP,
            status: flags.length > 0 ? 'discrepancy' : 'reconciled',
            flags,
          };
        });
        const activeRows = reconcileData?.rows ?? localRows;
        const discCount =
          reconcileData?.discrepancy_count ??
          localRows.filter((r) => r.status === 'discrepancy').length;
        return (
          <section
            aria-label={t('ops.reconcile.title')}
            className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div className="text-start">
                <h3 className="text-sm font-semibold text-slate-100">{t('ops.reconcile.title')}</h3>
                <p className="text-[11px] text-slate-400">{t('ops.reconcile.subtitle')}</p>
              </div>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-[11px] font-medium ${
                  discCount > 0
                    ? 'border-amber-700/70 bg-amber-950/50 text-amber-200'
                    : 'border-emerald-700/70 bg-emerald-950/50 text-emerald-300'
                }`}
              >
                {discCount > 0 ? (
                  <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                {discCount > 0
                  ? `${discCount} ${t('ops.reconcile.discrepancy')}`
                  : t('ops.reconcile.reconciled')}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Health Facility</th>
                    <th className="py-2.5 px-3 text-right">{t('ops.reconcile.dailyLog')}</th>
                    <th className="py-2.5 px-3 text-right">{t('ops.reconcile.waybillLog')}</th>
                    <th className="py-2.5 px-3 text-right">{t('ops.reconcile.signedPods')}</th>
                    <th className="py-2.5 px-4 text-right">Flags</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {activeRows.map((row) => (
                    <tr key={row.facility_id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-medium text-slate-100">{row.facility_name}</td>
                      <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                        {row.daily_log_liters.toLocaleString('en-US')}
                      </td>
                      <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                        {row.waybill_log_liters.toLocaleString('en-US')}
                      </td>
                      <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-300">
                        {row.beneficiary_signed_pod_liters.toLocaleString('en-US')}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        {row.flags.length === 0 ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-800/60 text-[10px] text-emerald-300">
                            {t('ops.reconcile.reconciled')}
                          </span>
                        ) : (
                          <div className="flex flex-wrap justify-end gap-1">
                            {row.flags.map((f, i) => (
                              <span
                                key={`${f.code}-${i}`}
                                title={f.message}
                                className={`px-2 py-0.5 rounded border text-[10px] font-mono ${
                                  f.severity === 'critical'
                                    ? 'bg-red-950/60 border-red-800/70 text-red-200'
                                    : 'bg-amber-950/60 border-amber-800/70 text-amber-200'
                                }`}
                              >
                                {f.code}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })()}

      {/* Audited Modals for Selected Period Delivery */}
      {amendTarget && (
        <RowAmendModal
          open={Boolean(amendTarget)}
          entityType="daily_delivery"
          entityId={amendTarget.id}
          entityTitle={`${amendTarget.deliveryDate} · ${amendTarget.waybillNo || `DL-${amendTarget.id}`}`}
          version={amendTarget.version}
          fields={buildAmendFields(amendTarget)}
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
            onSoftDeleteDelivery?.(deleteTarget.id, 'Soft-deleted from Periodic Reports');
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
