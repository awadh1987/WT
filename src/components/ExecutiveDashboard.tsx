import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Building2, FileEdit, FileSpreadsheet, History, Plus, RotateCcw, Sliders, Sparkles, Table2, Trash2, X } from 'lucide-react';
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
import {
  DailyDelivery,
  HealthFacility,
  PortalRole,
  TenantWorkspaceData,
} from '../types/erp';
import {
  BudgetCapStatus,
  buildFacilityFinancialChartData,
  buildMarginReconciliation,
  buildMonthlyVolumeChartData,
  calculateExecutiveKpis,
  evaluateBudgetCapAlert,
  formatUsd,
  isPodCompliant,
} from '../utils/erpLogic';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { createIdempotencyKey, formatApiError } from '../hooks/useAsyncLock';
import {
  ChartMetricUnit,
  ChartTypeOption,
  sanitizeBidiText,
} from '../utils/chartActionState';
import { notifyWorkspaceMutated, subscribeWorkspaceSync } from '../utils/workspaceSync';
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

interface CanonicalServerKpis {
  active_facility_count?: number;
  contracted_liters?: number;
  contracted_m3?: number;
  contracted_budget_usd?: number;
  verified_liters?: number;
  verified_m3?: number;
  pending_liters?: number;
  pending_m3?: number;
  total_delivered_liters?: number;
  total_delivered_m3?: number;
  verified_revenue_usd?: number;
  pending_revenue_usd?: number;
  remaining_budget_usd?: number;
  remaining_liters?: number;
  remaining_verified_liters?: number;
  budget_utilization_pct?: number;
  volume_fulfillment_pct?: number;
  verified_volume_fulfillment_pct?: number;
  accrued_subcontractor_cost_usd?: number;
  certified_payable_usd?: number;
  payment_certificate_count?: number;
  paid_subcontractor_usd?: number;
  client_invoiced_usd?: number;
  client_paid_usd?: number;
  client_outstanding_usd?: number;
  net_gross_margin_usd?: number;
  net_gross_margin_pct?: number;
  negative_margin_count?: number;
  annual_budget_cap_usd?: number | null;
  effective_budget_cap_usd?: number | null;
  budget_cap_source?: string;
  budget_cap_status?: {
    utilized_usd?: number;
    budget_cap_usd?: number | null;
    utilization_pct?: number;
    status?: BudgetCapStatus;
    message?: string;
  };
}

interface ExecutiveDashboardProps {
  workspace: TenantWorkspaceData;
  role: PortalRole;
  selectedClientId: string;
  selectedSubcontractorId: string;
  onChangeClientId?: (clientId: string) => void;
  onChangeSubcontractorId?: (subcontractorId: string) => void;
  onUpsertDelivery?: (payload: Omit<DailyDelivery, 'id'>) => void;
  onAmendDelivery?: (deliveryId: number, patch: Record<string, string | number | boolean>) => void;
  onSoftDeleteDelivery?: (deliveryId: number, reason: string) => void;
  onRestoreDelivery?: (deliveryId: number) => void;
  onUpdateFacility?: (id: number, patch: Partial<HealthFacility>) => void;
  onResetFilters?: () => void;
  onOpenImport?: (entityHint?: string) => void;
  onNavigate: (tab: string) => void;
}

export function ExecutiveDashboard({
  workspace,
  role,
  selectedClientId,
  selectedSubcontractorId,
  onChangeClientId,
  onChangeSubcontractorId,
  onUpsertDelivery,
  onAmendDelivery,
  onSoftDeleteDelivery,
  onRestoreDelivery,
  onUpdateFacility,
  onResetFilters,
  onOpenImport,
  onNavigate,
}: ExecutiveDashboardProps) {
  const { t, dir } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();

  // Live canonical backend KPIs (synced via workspaceSync)
  const [serverKpis, setServerKpis] = useState<CanonicalServerKpis | null>(null);
  const [configuredCapUsd, setConfiguredCapUsd] = useState<number | null>(null);

  // Budget cap configuration modal
  const [capModalOpen, setCapModalOpen] = useState(false);
  const [capInputVal, setCapInputVal] = useState('');
  const [capError, setCapError] = useState<string | null>(null);
  const [capSaving, setCapSaving] = useState(false);

  // Chart 1 (Facility Financials) controls
  const [facChartType, setFacChartType] = useState<ChartTypeOption>('bar');
  const [facEditing, setFacEditing] = useState(false);
  const [selectedFacilityId, setSelectedFacilityId] = useState<number | null>(null);
  const [facDraftLiters, setFacDraftLiters] = useState<Record<number, number>>({});
  const [facBanner, setFacBanner] = useState<string | null>(null);

  // Chart 2 (Monthly Delivery Volume) controls
  const [volChartType, setVolChartType] = useState<ChartTypeOption>('bar');
  const [volUnit, setVolUnit] = useState<ChartMetricUnit>('m3');
  const [volEditing, setVolEditing] = useState(false);
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<number | null>(null);
  const [volDraftLiters, setVolDraftLiters] = useState<Record<number, number>>({});
  const [showDeletedDeliveries, setShowDeletedDeliveries] = useState(false);
  const [volBanner, setVolBanner] = useState<string | null>(null);
  const [alertDismissed, setAlertDismissed] = useState(false);
  const [isMutating, setIsMutating] = useState(false);

  // Audited modal targets (facility or daily_delivery)
  const [amendFacility, setAmendFacility] = useState<HealthFacility | null>(null);
  const [deleteFacility, setDeleteFacility] = useState<HealthFacility | null>(null);
  const [historyFacility, setHistoryFacility] = useState<HealthFacility | null>(null);

  const [amendDelivery, setAmendDelivery] = useState<DailyDelivery | null>(null);
  const [deleteDelivery, setDeleteDelivery] = useState<DailyDelivery | null>(null);
  const [historyDelivery, setHistoryDelivery] = useState<DailyDelivery | null>(null);

  const clientFilter = selectedClientId !== 'all' ? selectedClientId : undefined;
  const subFilter = selectedSubcontractorId !== 'all' ? selectedSubcontractorId : undefined;

  const fetchCanonicalKpis = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (clientFilter) qs.set('client_id', clientFilter);
      if (subFilter) qs.set('subcontractor_id', subFilter);
      const url = `/api/workbooks/v9/executive-dashboard${qs.toString() ? `?${qs.toString()}` : ''}`;
      const res = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as CanonicalServerKpis;
      setServerKpis(data);
      if (data.annual_budget_cap_usd !== undefined) {
        setConfiguredCapUsd(data.annual_budget_cap_usd ?? null);
      }
    } catch {
      // Offline/test fallback uses client-side canonical calculation
    }
  }, [clientFilter, subFilter]);

  useEffect(() => {
    void fetchCanonicalKpis();
    const unsub = subscribeWorkspaceSync(() => {
      void fetchCanonicalKpis();
    });
    return unsub;
  }, [fetchCanonicalKpis]);

  const activeClient = clientFilter
    ? workspace.clients.find((c) => c.clientId === clientFilter)
    : undefined;
  const activeVendor = subFilter
    ? workspace.subcontractors.find((s) => s.subcontractorId === subFilter)
    : undefined;

  const vendorLabel = activeVendor
    ? `${activeVendor.vendorCode} (${activeVendor.vendorName})`
    : t('exec.allVendors');

  // Strict active facility filter (mirrors backend `hf.deleted_at IS NULL AND hf.is_active = TRUE`)
  const scopedFacilities = useMemo(
    () =>
      workspace.facilities.filter(
        (f) =>
          !f.deletedAt &&
          f.isActive !== false &&
          (!clientFilter || f.clientId === clientFilter) &&
          (!subFilter ||
            workspace.subcontractorRates.some(
              (r) => r.facilityId === f.id && r.subcontractorId === subFilter,
            )),
      ),
    [workspace.facilities, workspace.subcontractorRates, clientFilter, subFilter],
  );
  const scopedFacilityIds = useMemo(
    () => new Set(scopedFacilities.map((f) => f.id)),
    [scopedFacilities],
  );

  const allScopedDeliveries = useMemo(
    () =>
      workspace.deliveries.filter(
        (d) =>
          scopedFacilityIds.has(d.facilityId) &&
          (!clientFilter || !d.clientId || d.clientId === clientFilter) &&
          (!subFilter || !d.subcontractorId || d.subcontractorId === subFilter),
      ),
    [workspace.deliveries, scopedFacilityIds, clientFilter, subFilter],
  );

  const scopedDeliveries = useMemo(
    () => allScopedDeliveries.filter((d) => !d.deletedAt),
    [allScopedDeliveries],
  );

  const deletedDeliveriesCount = useMemo(
    () => allScopedDeliveries.filter((d) => Boolean(d.deletedAt)).length,
    [allScopedDeliveries],
  );

  const scopedClientInvoices = workspace.clientInvoices.filter(
    (inv) => !clientFilter || inv.clientId === clientFilter,
  );
  const scopedSubInvoices = workspace.subcontractorInvoices.filter(
    (inv) =>
      String(inv.status) !== 'void' &&
      inv.status !== 'rejected' &&
      (!subFilter || inv.subcontractorId === subFilter) &&
      (!clientFilter || !inv.clientId || inv.clientId === clientFilter),
  );

  const monthlyChartRaw = useMemo(
    () => buildMonthlyVolumeChartData(scopedDeliveries),
    [scopedDeliveries],
  );

  const monthlyChart = useMemo(
    () =>
      monthlyChartRaw.map((m) => ({
        ...m,
        verifiedVal: volUnit === 'L' ? m.verifiedL : m.verifiedM3,
        pendingVal: volUnit === 'L' ? m.pendingL : m.pendingM3,
      })),
    [monthlyChartRaw, volUnit],
  );

  const selectedFacility = useMemo(
    () => scopedFacilities.find((f) => f.id === selectedFacilityId) ?? null,
    [scopedFacilities, selectedFacilityId],
  );

  const monthDeliveries = useMemo(() => {
    if (!selectedMonthKey) return [];
    return allScopedDeliveries.filter(
      (d) =>
        d.deliveryDate.slice(0, 7) === selectedMonthKey &&
        (showDeletedDeliveries || !d.deletedAt),
    );
  }, [allScopedDeliveries, selectedMonthKey, showDeletedDeliveries]);

  const activeMonthDelivery = useMemo(
    () =>
      monthDeliveries.find((d) => d.id === selectedDeliveryId) ?? monthDeliveries[0] ?? null,
    [monthDeliveries, selectedDeliveryId],
  );

  const canEditDeliveries = role === 'wac_admin' || role === 'subcontractor';
  const canAmendDeliveries = role === 'wac_admin' || role === 'client_who' || role === 'subcontractor';
  const canDeleteDeliveries = role === 'wac_admin';
  const canEditFacilities = role === 'wac_admin' || role === 'client_who';
  const canDeleteFacilities = role === 'wac_admin';

  const facDirtyCount = Object.keys(facDraftLiters).length;
  const volDirtyCount = Object.keys(volDraftLiters).length;

  function translateDeliveryStatus(status: string): string {
    if (status === 'Verified') return t('exec.statusVerified');
    if (status === 'Pending') return t('exec.statusPending');
    if (status === 'Rejected') return t('exec.statusRejected');
    return status;
  }

  async function handleSaveBudgetCap(e: React.FormEvent) {
    e.preventDefault();
    setCapError(null);
    const trimmed = capInputVal.trim();
    const parsed = trimmed === '' ? null : Number(trimmed);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) {
      setCapError(t('exec.capModalDesc'));
      return;
    }
    setCapSaving(true);
    try {
      await runWithFeedback(
        async () => {
          const url = '/api/admin/erp-settings';
          const res = await fetch(url, {
            method: 'PATCH',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey(url),
            },
            body: JSON.stringify({
              annual_budget_cap_usd: parsed && parsed > 0 ? parsed : null,
            }),
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as {
              detail?: string;
              request_id?: string;
            };
            const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
            throw new Error(formatApiError(res.status, errBody.detail, reqId));
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('exec.capSaved'),
        },
      );
      setConfiguredCapUsd(parsed && parsed > 0 ? parsed : null);
      setCapModalOpen(false);
      notifyWorkspaceMutated(['all'], 'ExecutiveDashboard.BudgetCapModal');
    } catch (err) {
      setCapError(err instanceof Error ? err.message : 'Unable to save budget cap');
    } finally {
      setCapSaving(false);
    }
  }

  async function handleSaveFacilityDrafts() {
    if (facDirtyCount === 0 || !onUpdateFacility) return;
    setIsMutating(true);
    try {
      await runWithFeedback(
        async () => {
          for (const [idStr, ml] of Object.entries(facDraftLiters)) {
            await onUpdateFacility(Number(idStr), { monthlyLiters: ml });
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('exec.savedFacilities', { count: facDirtyCount }),
        },
      );
      setFacDraftLiters({});
      setFacEditing(false);
      setFacBanner(t('exec.savedFacilities', { count: facDirtyCount }));
      notifyWorkspaceMutated(['facilities', 'budget_lines'], 'ExecutiveDashboard.handleSaveFacilityDrafts');
    } finally {
      setIsMutating(false);
    }
  }

  async function handleSaveVolumeDrafts() {
    if (volDirtyCount === 0 || !onUpsertDelivery) return;
    setIsMutating(true);
    try {
      await runWithFeedback(
        async () => {
          for (const [idStr, qty] of Object.entries(volDraftLiters)) {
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
          successMessage: t('exec.savedDeliveries', { count: volDirtyCount }),
        },
      );
      setVolDraftLiters({});
      setVolEditing(false);
      setVolBanner(t('exec.savedDeliveries', { count: volDirtyCount }));
      notifyWorkspaceMutated(['deliveries'], 'ExecutiveDashboard.handleSaveVolumeDrafts');
    } finally {
      setIsMutating(false);
    }
  }

  async function handleRestoreDelivery(del: DailyDelivery) {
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
          successMessage: t('exec.restoredDelivery', { ref: del.waybillNo || del.deliveryDate }),
        },
      );
      onRestoreDelivery?.(del.id);
      notifyWorkspaceMutated(['deliveries'], 'ExecutiveDashboard.handleRestoreDelivery');
    } catch (err) {
      setVolBanner(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setIsMutating(false);
    }
  }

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

  function buildFacilityAmendFields(fac: HealthFacility): AmendFieldSpec[] {
    const clientOnly = role === 'client_who';
    return [
      { key: 'name', label: t('exec.amend.facilityName'), type: 'text', value: fac.name },
      {
        key: 'monthly_liters',
        label: t('exec.amend.monthlyLiters'),
        type: 'number',
        value: fac.monthlyLiters,
        min: 1000,
        step: 5000,
      },
      {
        key: 'duration_months',
        label: t('exec.amend.durationMonths'),
        type: 'number',
        value: fac.durationMonths,
        min: 1,
        step: 1,
      },
      {
        key: 'km_asphalt',
        label: t('exec.amend.kmAsphalt'),
        type: 'number',
        value: fac.kmAsphalt,
        min: 0,
        step: 0.5,
        readOnly: clientOnly,
      },
      {
        key: 'km_non_asphalt',
        label: t('exec.amend.kmNonAsphalt'),
        type: 'number',
        value: fac.kmNonAsphalt,
        min: 0,
        step: 0.5,
        readOnly: clientOnly,
      },
      {
        key: 'km_pumpy',
        label: t('exec.amend.kmPumpy'),
        type: 'number',
        value: fac.kmPumpy,
        min: 0,
        step: 0.5,
        readOnly: clientOnly,
      },
    ];
  }

  function handleMonthChartClick(state: { activeLabel?: string | number } | null) {
    if (!state?.activeLabel) return;
    const matched = monthlyChartRaw.find((m) => m.month === String(state.activeLabel));
    if (matched) {
      setSelectedMonthKey(matched.monthKey);
      setSelectedDeliveryId(null);
    }
  }

  function renderMonthlyVolumeInspector() {
    if (!selectedMonthKey) return null;
    return (
      <div className="space-y-2.5 text-xs">
        {monthDeliveries.length === 0 ? (
          <div className="text-slate-400">{sanitizeBidiText(t('chart.noMatchingDeliveries'))}</div>
        ) : (
          <div className="divide-y divide-slate-800">
            {monthDeliveries.map((del) => {
              const fac = workspace.facilities.find((f) => f.id === del.facilityId);
              const isDel = Boolean(del.deletedAt);
              const isSel = activeMonthDelivery?.id === del.id;
              const draftVal = volDraftLiters[del.id] ?? del.qtyLiters;
              return (
                <div
                  key={del.id}
                  onClick={() => setSelectedDeliveryId(del.id)}
                  className={`py-2 px-2 rounded flex flex-wrap items-center justify-between gap-2 cursor-pointer ${
                    isSel ? 'bg-sky-950/40 border border-sky-800/60' : 'hover:bg-slate-800/40'
                  } ${isDel ? 'opacity-60 line-through' : ''}`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span dir="ltr" className="font-mono text-slate-200 [unicode-bidi:isolate]">
                      {del.deliveryDate}
                    </span>
                    <span className="text-slate-500">·</span>
                    <span className="text-slate-100 font-medium">{fac?.name ?? `#${del.facilityId}`}</span>
                    {del.waybillNo && (
                      <span dir="ltr" className="font-mono text-slate-400 [unicode-bidi:isolate]">
                        {del.waybillNo}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {volEditing && canEditDeliveries && !isDel ? (
                      <input
                        type="number"
                        min={0}
                        step={500}
                        dir="ltr"
                        aria-label={`${t('exec.amend.qtyLiters')} ${del.deliveryDate}`}
                        value={draftVal}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) =>
                          setVolDraftLiters((prev) => ({
                            ...prev,
                            [del.id]: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        className="w-24 px-2 py-1 rounded bg-[#0F172A] border border-sky-500 text-slate-100 font-mono text-right"
                      />
                    ) : (
                      <span className="font-mono tabular-nums text-slate-100 [unicode-bidi:isolate]" dir="ltr">
                        {volUnit === 'L'
                          ? `${del.qtyLiters.toLocaleString('en-US')} L`
                          : `${(del.qtyLiters / 1000).toFixed(1)} m³`}
                      </span>
                    )}
                    <span className="text-[11px] text-slate-400">{translateDeliveryStatus(del.status)}</span>
                    {!isDel ? (
                      <>
                        {canAmendDeliveries && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setAmendDelivery(del);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 text-[11px]"
                          >
                            <FileEdit className="w-3 h-3" />
                            {t('chart.amend')}
                          </button>
                        )}
                        {canDeleteDeliveries && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteDelivery(del);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-800/70 bg-red-950/40 text-red-200 text-[11px]"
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
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRestoreDelivery(del);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-emerald-700/70 bg-emerald-950/60 text-emerald-200 text-[11px]"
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
                        setHistoryDelivery(del);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700 bg-slate-900 text-slate-300 text-[11px]"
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
    );
  }

  function downloadSeriesCsv(filename: string, headers: string[], dataRows: Array<Array<string | number>>) {
    const bom = '\ufeff';
    const csv =
      bom +
      [headers.join(','), ...dataRows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))].join(
        '\n',
      );
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function renderMonthlyVolumeChartCard(title: string, verifiedColor: string, pendingLabel: string) {
    const unitSuffix = volUnit === 'L' ? 'L' : 'm³';
    const verifiedSeriesLabel = `${t('exec.verifiedSeries')} (${unitSuffix})`;
    const pendingSeriesLabel = `${pendingLabel} (${unitSuffix})`;
    return (
      <ChartActionShell
        id="exec-monthly-volume-chart"
        title={`${title} (${unitSuffix})`}
        subtitle={t('chart.clickPointHint')}
        badge={`${monthlyChart.length} ${t('exec.monthsUnit')}`}
        canEdit={canEditDeliveries}
        canAmend={canAmendDeliveries}
        canDelete={canDeleteDeliveries}
        isEditing={volEditing}
        onExportCsv={() =>
          downloadSeriesCsv(
            'monthly_delivery_volume.csv',
            [t('wb.col.month'), verifiedSeriesLabel, pendingSeriesLabel],
            monthlyChart.map((m) => [m.month, m.verifiedVal, m.pendingVal]),
          )
        }
        enablePngDownload
        onOpenWorkbook={() => onNavigate('workbook')}
        onAddData={canEditDeliveries ? () => onNavigate('matrix') : undefined}
        onImportData={onOpenImport ? () => onOpenImport(t('wb.sheet.dailyLog')) : undefined}
        addDataLabel={t('actionBar.addDelivery')}
        onToggleEdit={() => {
          setVolEditing((prev) => !prev);
          if (!selectedMonthKey && monthlyChartRaw.length > 0) {
            const firstWithData =
              monthlyChartRaw.find((m) => m.verifiedL > 0 || m.pendingL > 0) ?? monthlyChartRaw[0];
            setSelectedMonthKey(firstWithData.monthKey);
          }
        }}
        dirtyCount={volDirtyCount}
        isMutating={isMutating}
        onSave={handleSaveVolumeDrafts}
        onCancel={() => {
          setVolDraftLiters({});
          setVolEditing(false);
          setVolBanner(null);
        }}
        chartType={volChartType}
        supportedChartTypes={['bar', 'line', 'area']}
        onChangeChartType={setVolChartType}
        metricUnit={volUnit}
        supportedUnits={['m3', 'L']}
        onChangeMetricUnit={setVolUnit}
        onResetScope={() => {
          setVolChartType('bar');
          setVolUnit('m3');
          setSelectedMonthKey(null);
          setSelectedDeliveryId(null);
          onResetFilters?.();
        }}
        selectedLabel={
          monthlyChartRaw.find((m) => m.monthKey === selectedMonthKey)?.month ?? null
        }
        hasSelection={Boolean(activeMonthDelivery)}
        onAmendSelected={() => {
          if (activeMonthDelivery) setAmendDelivery(activeMonthDelivery);
        }}
        onDeleteSelected={() => {
          if (activeMonthDelivery) setDeleteDelivery(activeMonthDelivery);
        }}
        onHistorySelected={() => {
          if (activeMonthDelivery) setHistoryDelivery(activeMonthDelivery);
        }}
        showDeleted={showDeletedDeliveries}
        deletedCount={deletedDeliveriesCount}
        onToggleShowDeleted={() => setShowDeletedDeliveries((v) => !v)}
        bannerText={volBanner}
        onDismissBanner={() => setVolBanner(null)}
        inspectorOpen={Boolean(selectedMonthKey)}
        onDismissInspector={() => {
          setSelectedMonthKey(null);
          setSelectedDeliveryId(null);
        }}
        inspectorContent={renderMonthlyVolumeInspector()}
      >
        <div className="h-72 w-full" dir="ltr">
          <ResponsiveContainer width="100%" height="100%">
            {volChartType === 'line' ? (
              <LineChart data={monthlyChart} onClick={handleMonthChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="month" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                <Tooltip
                  formatter={(v) => `${Number(v).toLocaleString('en-US')} ${unitSuffix}`}
                  contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Line type="monotone" dataKey="verifiedVal" name={verifiedSeriesLabel} stroke={verifiedColor} strokeWidth={2.2} dot={{ r: 3 }} />
                <Line type="monotone" dataKey="pendingVal" name={pendingSeriesLabel} stroke="var(--brand-accent)" strokeWidth={2.2} dot={{ r: 3 }} />
              </LineChart>
            ) : volChartType === 'area' ? (
              <AreaChart data={monthlyChart} onClick={handleMonthChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="month" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                <Tooltip
                  formatter={(v) => `${Number(v).toLocaleString('en-US')} ${unitSuffix}`}
                  contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Area type="monotone" dataKey="verifiedVal" name={verifiedSeriesLabel} stroke={verifiedColor} fill={verifiedColor} fillOpacity={0.22} />
                <Area type="monotone" dataKey="pendingVal" name={pendingSeriesLabel} stroke="var(--brand-accent)" fill="var(--brand-accent)" fillOpacity={0.2} />
              </AreaChart>
            ) : (
              <BarChart data={monthlyChart} onClick={handleMonthChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="month" stroke="#94A3B8" fontSize={11} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                <Tooltip
                  formatter={(v) => `${Number(v).toLocaleString('en-US')} ${unitSuffix}`}
                  contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Bar dataKey="verifiedVal" name={verifiedSeriesLabel} fill={verifiedColor} radius={[3, 3, 0, 0]} />
                <Bar dataKey="pendingVal" name={pendingSeriesLabel} fill="var(--brand-accent)" radius={[3, 3, 0, 0]} />
              </BarChart>
            )}
          </ResponsiveContainer>
        </div>
      </ChartActionShell>
    );
  }

  function renderModals() {
    return (
      <>
        {capModalOpen && (
          <div
            dir={dir}
            role="dialog"
            aria-modal="true"
            aria-labelledby="budget-cap-modal-title"
            className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4"
          >
            <form
              onSubmit={handleSaveBudgetCap}
              className="w-full max-w-md rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <Sliders className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
                  <h3 id="budget-cap-modal-title" className="text-sm font-semibold text-slate-100">
                    {t('exec.capModalTitle')}
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={capSaving}
                  onClick={() => setCapModalOpen(false)}
                  aria-label={t('common.close')}
                  className="text-slate-400 hover:text-white p-1"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <p className="text-xs text-slate-400">{t('exec.capModalDesc')}</p>

              <label className="block space-y-1.5 text-xs">
                <span className="text-slate-300 font-medium">{t('exec.capModalInputLabel')}</span>
                <input
                  type="number"
                  dir="ltr"
                  min={0}
                  step={1000}
                  disabled={capSaving}
                  value={capInputVal}
                  onChange={(e) => setCapInputVal(e.target.value)}
                  placeholder="e.g. 250000"
                  className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                />
              </label>

              {capError && (
                <div className="text-xs text-red-300 bg-red-950/40 border border-red-800/70 rounded px-3 py-2">
                  {capError}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setCapModalOpen(false);
                    onNavigate('settings');
                  }}
                  className="text-xs text-sky-400 hover:text-sky-300 underline"
                >
                  {t('exec.capModalOpenSettings')}
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={capSaving}
                    onClick={() => setCapModalOpen(false)}
                    className="px-3 py-1.5 text-xs rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="submit"
                    disabled={capSaving}
                    className="px-3.5 py-1.5 text-xs font-medium text-white rounded"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    {t('exec.capModalSave')}
                  </button>
                </div>
              </div>
            </form>
          </div>
        )}

        {amendFacility && (
          <RowAmendModal
            open={Boolean(amendFacility)}
            entityType="facility"
            entityId={amendFacility.id}
            entityTitle={amendFacility.name}
            fields={buildFacilityAmendFields(amendFacility)}
            onClose={() => setAmendFacility(null)}
            onSuccess={(patch) => {
              onUpdateFacility?.(amendFacility.id, {
                ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
                ...(patch.monthly_liters !== undefined ? { monthlyLiters: Number(patch.monthly_liters) } : {}),
                ...(patch.duration_months !== undefined ? { durationMonths: Number(patch.duration_months) } : {}),
                ...(patch.km_asphalt !== undefined ? { kmAsphalt: Number(patch.km_asphalt) } : {}),
                ...(patch.km_non_asphalt !== undefined ? { kmNonAsphalt: Number(patch.km_non_asphalt) } : {}),
                ...(patch.km_pumpy !== undefined ? { kmPumpy: Number(patch.km_pumpy) } : {}),
              });
              notifyWorkspaceMutated(['facilities', 'budget_lines'], 'ExecutiveDashboard.RowAmendModal');
            }}
          />
        )}
        {deleteFacility && (
          <RowSoftDeleteModal
            open={Boolean(deleteFacility)}
            entityType="facility"
            entityId={deleteFacility.id}
            entityTitle={deleteFacility.name}
            onClose={() => setDeleteFacility(null)}
            onSuccess={() => {
              setSelectedFacilityId(null);
              setFacBanner(t('exec.softDeletedFacility', { name: deleteFacility.name }));
              notifyWorkspaceMutated(['facilities', 'budget_lines', 'deliveries'], 'ExecutiveDashboard.RowSoftDeleteModal');
            }}
          />
        )}
        {historyFacility && (
          <RowHistoryModal
            open={Boolean(historyFacility)}
            entityType="facility"
            entityId={historyFacility.id}
            entityTitle={historyFacility.name}
            onClose={() => setHistoryFacility(null)}
          />
        )}
        {amendDelivery && (
          <RowAmendModal
            open={Boolean(amendDelivery)}
            entityType="daily_delivery"
            entityId={amendDelivery.id}
            entityTitle={`${amendDelivery.deliveryDate} · ${amendDelivery.waybillNo || `DL-${amendDelivery.id}`}`}
            version={amendDelivery.version}
            fields={buildDeliveryAmendFields(amendDelivery)}
            onClose={() => setAmendDelivery(null)}
            onSuccess={(patch) => {
              onAmendDelivery?.(amendDelivery.id, patch);
              notifyWorkspaceMutated(['deliveries'], 'ExecutiveDashboard.RowAmendModal');
            }}
          />
        )}
        {deleteDelivery && (
          <RowSoftDeleteModal
            open={Boolean(deleteDelivery)}
            entityType="daily_delivery"
            entityId={deleteDelivery.id}
            entityTitle={`${deleteDelivery.deliveryDate} · ${deleteDelivery.waybillNo || `DL-${deleteDelivery.id}`}`}
            onClose={() => setDeleteDelivery(null)}
            onSuccess={() => {
              onSoftDeleteDelivery?.(deleteDelivery.id, 'Soft-deleted from Executive Dashboard');
              notifyWorkspaceMutated(['deliveries'], 'ExecutiveDashboard.RowSoftDeleteModal');
            }}
          />
        )}
        {historyDelivery && (
          <RowHistoryModal
            open={Boolean(historyDelivery)}
            entityType="daily_delivery"
            entityId={historyDelivery.id}
            entityTitle={`${historyDelivery.deliveryDate} · ${historyDelivery.waybillNo || `DL-${historyDelivery.id}`}`}
            onClose={() => setHistoryDelivery(null)}
          />
        )}
      </>
    );
  }

  // Subcontractor-only view: zero LTA prices, zero client invoices, zero gross margins
  if (role === 'subcontractor') {
    const totalGross = scopedSubInvoices.reduce((s, i) => s + (i.grossAmountUsd ?? i.totalUsd), 0);
    const totalNetPayable =
      serverKpis?.certified_payable_usd ??
      scopedSubInvoices.reduce((s, i) => s + (i.netPayableUsd ?? i.totalUsd), 0);
    const totalSubPaid =
      serverKpis?.paid_subcontractor_usd ??
      scopedSubInvoices.reduce((s, i) => s + i.paidUsd, 0);
    const totalSubOutstanding = Math.max(0, totalNetPayable - totalSubPaid);
    const totalDeliveredM3 =
      serverKpis?.total_delivered_m3 ??
      scopedDeliveries
        .filter((d) => d.status !== 'Rejected')
        .reduce((s, d) => s + (d.deliveredM3 ?? d.qtyLiters / 1000), 0);
    const podSignedCount = scopedDeliveries.filter((d) =>
      isPodCompliant(d, { strictBoolean: true }),
    ).length;
    const podUnsignedCount = scopedDeliveries.length - podSignedCount;
    const certCount = serverKpis?.payment_certificate_count ?? scopedSubInvoices.length;

    return (
      <div className="space-y-8">
        <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
          <div className="text-start">
            <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
              {activeVendor
                ? `${activeVendor.vendorName} (${activeVendor.vendorCode})`
                : t('tool.dashboard.title')}
            </h2>
            <p className="text-sm text-slate-400 mt-1">
              {sanitizeBidiText(t('tool.dashboard.subtitle'))}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('matrix')}
            className="px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap shrink-0"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            {t('exec.logDailyDelivery')}
          </button>
        </div>

        {(serverKpis?.active_facility_count ?? scopedFacilities.length) === 0 &&
          workspace.facilities.filter((f) => !f.deletedAt && f.isActive !== false).length === 0 && (
            <GuidedEmptyState
              icon={Sparkles}
              title={t('empty.dashboardTitle')}
              description={t('empty.dashboardSubDesc')}
              primaryAction={{
                label: t('empty.openDailyLog'),
                onClick: () => onNavigate('matrix'),
                icon: <Table2 className="w-3.5 h-3.5" aria-hidden="true" />,
              }}
              secondaryAction={{
                label: t('empty.openWorkbook'),
                onClick: () => onNavigate('workbook'),
                icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
              }}
              compact
            />
          )}

        <section
          aria-label={t('tool.dashboard.title')}
          className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
        >
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.assignedFacilities')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {serverKpis?.active_facility_count ?? scopedFacilities.length}
            </div>
            <div className="mt-1 text-xs text-slate-500">{t('exec.activeRouteAssignments')}</div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.deliveredVolume')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {volUnit === 'L'
                ? `${Math.round(totalDeliveredM3 * 1000).toLocaleString('en-US')} L`
                : `${totalDeliveredM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³`}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{podSignedCount}</span>
              <span>{t('exec.signedPod')}</span>
              <span>·</span>
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{podUnsignedCount}</span>
              <span>{t('exec.unsignedPod')}</span>
            </div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.netCertifiedPayables')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {formatUsd(totalNetPayable)}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span>{t('exec.grossLabel')}</span>
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{formatUsd(totalGross)}</span>
              <span>·</span>
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{certCount}</span>
              <span>{t('exec.certsShort')}</span>
            </div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.payoutsReceived')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-emerald-400 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {formatUsd(totalSubPaid)}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span>{t('exec.outstanding')}:</span>
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{formatUsd(totalSubOutstanding)}</span>
            </div>
          </div>
        </section>

        {renderMonthlyVolumeChartCard(
          t('exec.monthlyDeliveredVolume'),
          'var(--brand-primary)',
          t('exec.pendingSeries'),
        )}
        {renderModals()}
      </div>
    );
  }

  // Admin & Client KPIs (strictly scoped by active Client & Vendor, synced with canonical backend engine)
  const localKpis = calculateExecutiveKpis({
    facilities: scopedFacilities,
    deliveries: scopedDeliveries,
    subcontractorRates: workspace.subcontractorRates,
    clientInvoices: workspace.clientInvoices,
    subcontractorInvoices: workspace.subcontractorInvoices,
    contracts: workspace.contracts,
    annualBudgetCapUsd: configuredCapUsd,
    clientId: clientFilter,
    subcontractorId: subFilter,
  });

  const reconciliation = buildMarginReconciliation({
    facilities: scopedFacilities,
    deliveries: scopedDeliveries,
    subcontractorRates: workspace.subcontractorRates,
    contracts: workspace.contracts,
    clientId: clientFilter,
    subcontractorId: subFilter,
  });

  // Canonical merged metrics (server canonical KPIs take precedence when available, with exact local parity)
  const activeFacCount = serverKpis?.active_facility_count ?? scopedFacilities.length;
  const contractedBudgetUsd = serverKpis?.contracted_budget_usd ?? localKpis.contractedBudgetUsd;
  const verifiedRevenueUsd = serverKpis?.verified_revenue_usd ?? localKpis.deliveredUsd;
  const remainingBudgetUsd =
    serverKpis?.remaining_budget_usd ?? Math.max(0, contractedBudgetUsd - verifiedRevenueUsd);
  const budgetUtilizationPct =
    serverKpis?.budget_utilization_pct ??
    (contractedBudgetUsd > 0 ? (verifiedRevenueUsd / contractedBudgetUsd) * 100 : 0);

  const contractedLiters = serverKpis?.contracted_liters ?? localKpis.contractedLiters ?? 0;
  const verifiedLiters = serverKpis?.verified_liters ?? localKpis.verifiedLiters ?? 0;
  const pendingLiters = serverKpis?.pending_liters ?? localKpis.pendingLiters ?? 0;
  const totalDeliveredLiters =
    serverKpis?.total_delivered_liters ?? (verifiedLiters + pendingLiters);
  const verifiedM3 = serverKpis?.verified_m3 ?? localKpis.verifiedM3;
  const pendingM3 = serverKpis?.pending_m3 ?? localKpis.pendingM3 ?? 0;
  const remainingLiters =
    serverKpis?.remaining_liters ?? Math.max(0, contractedLiters - totalDeliveredLiters);
  const volumeFulfillmentPct =
    serverKpis?.volume_fulfillment_pct ??
    (contractedLiters > 0 ? (totalDeliveredLiters / contractedLiters) * 100 : 0);

  const invoicedUsd = serverKpis?.client_invoiced_usd ?? localKpis.invoicedUsd;
  const paidUsd = serverKpis?.client_paid_usd ?? localKpis.paidUsd;
  const outstandingUsd = serverKpis?.client_outstanding_usd ?? localKpis.outstandingUsd;

  const accruedSubCostUsd =
    serverKpis?.accrued_subcontractor_cost_usd ?? localKpis.subcontractorCostUsd;
  const certifiedPayableUsd =
    serverKpis?.certified_payable_usd ?? localKpis.certifiedPayableUsd ?? 0;
  const paidSubUsd =
    serverKpis?.paid_subcontractor_usd ?? localKpis.paidSubcontractorUsd ?? 0;
  const paymentCertCount = serverKpis?.payment_certificate_count ?? scopedSubInvoices.length;
  const netGrossMarginUsd = serverKpis?.net_gross_margin_usd ?? localKpis.grossMarginUsd;
  const netGrossMarginPct = serverKpis?.net_gross_margin_pct ?? localKpis.marginPct;
  const negativeMarginCount =
    serverKpis?.negative_margin_count ?? reconciliation.negativeMarginCount;

  const effectiveCapUsd =
    serverKpis?.effective_budget_cap_usd ??
    localKpis.effectiveBudgetCapUsd ??
    reconciliation.budgetCapAlert.budgetCapUsd;
  const budgetCapSource = serverKpis?.budget_cap_source ?? localKpis.budgetCapSource ?? 'none';
  const budgetAlert = serverKpis?.budget_cap_status
    ? {
        utilizedUsd: serverKpis.budget_cap_status.utilized_usd ?? verifiedRevenueUsd,
        budgetCapUsd: serverKpis.budget_cap_status.budget_cap_usd ?? effectiveCapUsd ?? null,
        utilizationPct: serverKpis.budget_cap_status.utilization_pct ?? 0,
        status: (serverKpis.budget_cap_status.status ?? 'ok') as BudgetCapStatus,
        message: serverKpis.budget_cap_status.message ?? '',
      }
    : evaluateBudgetCapAlert(verifiedRevenueUsd, effectiveCapUsd);

  const facilityChart = buildFacilityFinancialChartData({
    facilities: scopedFacilities,
    deliveries: scopedDeliveries,
    clientInvoices: scopedClientInvoices,
  });

  const isMarginNegative = netGrossMarginUsd < 0;

  const clientBreakdowns =
    role === 'wac_admin'
      ? workspace.clients.map((cl) => {
          const rec = buildMarginReconciliation({
            facilities: scopedFacilities,
            deliveries: scopedDeliveries,
            subcontractorRates: workspace.subcontractorRates,
            contracts: workspace.contracts,
            clientId: cl.clientId,
            subcontractorId: subFilter,
          });
          return { client: cl, rec };
        })
      : [];

  const vendorBreakdowns =
    role === 'wac_admin'
      ? workspace.subcontractors.map((sub) => {
          const rec = buildMarginReconciliation({
            facilities: scopedFacilities,
            deliveries: scopedDeliveries,
            subcontractorRates: workspace.subcontractorRates,
            contracts: workspace.contracts,
            clientId: clientFilter,
            subcontractorId: sub.subcontractorId,
          });
          return { subcontractor: sub, rec };
        })
      : [];

  function handleFacilityChartClick(state: { activeLabel?: string | number } | null) {
    if (!state?.activeLabel) return;
    const matched = facilityChart.find((f) => f.facility === String(state.activeLabel));
    if (matched) {
      setSelectedFacilityId(matched.facilityId);
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="text-start">
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {role === 'wac_admin'
              ? t('tool.dashboard.title')
              : `${activeClient ? `${activeClient.clientCode} — ` : ''}${t('tool.dashboard.title')}`}
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            {sanitizeBidiText(t('tool.dashboard.subtitle'))}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('client-invoices')}
          className="px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap shrink-0"
          style={{ backgroundColor: 'var(--brand-primary)' }}
        >
          {role === 'wac_admin' ? t('exec.generateClientInvoice') : t('exec.viewClientInvoices')}
        </button>
      </div>

      {/* Welcome Quick-Start Banner when tenant has 0 active facilities */}
      {activeFacCount === 0 &&
        workspace.facilities.filter((f) => !f.deletedAt && f.isActive !== false).length === 0 && (
          <GuidedEmptyState
            icon={Building2}
            title={t('empty.dashboardTitle')}
            description={t('empty.dashboardDesc')}
            primaryAction={{
              label: t('empty.addFirstFacility'),
              onClick: () => onNavigate('facilities'),
              icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
            }}
            secondaryAction={
              onOpenImport
                ? {
                    label: t('empty.importClientExcel'),
                    onClick: () => onOpenImport(t('wb.sheet.budget')),
                    icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
                  }
                : undefined
            }
            tertiaryAction={{
              label: t('empty.openWorkbook'),
              onClick: () => onNavigate('workbook'),
              icon: <Table2 className="w-3.5 h-3.5" aria-hidden="true" />,
            }}
          />
        )}

      {/* Dismissible Budget Cap & Negative Margin Alert Banner */}
      {!alertDismissed &&
        (budgetAlert.status !== 'ok' || (role === 'wac_admin' && negativeMarginCount > 0)) && (
          <div
            role="alert"
            className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs ${
              budgetAlert.status === 'blocked' || (role === 'wac_admin' && negativeMarginCount > 0)
                ? 'border-red-800/80 bg-red-950/35 text-red-200'
                : 'border-amber-700/70 bg-amber-950/30 text-amber-200'
            }`}
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                {sanitizeBidiText(
                  [
                    budgetAlert.status === 'blocked'
                      ? t('exec.capHardReached')
                      : budgetAlert.status === 'warning'
                        ? t('exec.capWarningReached')
                        : '',
                    role === 'wac_admin' && negativeMarginCount > 0
                      ? t('exec.negMarginAlert', { count: negativeMarginCount })
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · '),
                )}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {role === 'wac_admin' && negativeMarginCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate('sub-rate-card')}
                  className="px-2.5 py-1 text-[11px] font-medium bg-red-900/60 hover:bg-red-800/70 rounded border border-red-700/70 whitespace-nowrap"
                >
                  {t('exec.inspectRateCards')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setAlertDismissed(true)}
                aria-label={t('chart.dismiss')}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-current/30 hover:bg-white/10"
              >
                <X className="w-3 h-3" />
                {t('chart.dismiss')}
              </button>
            </div>
          </div>
        )}

      {/* Workbook-Exact Client v9 Dual KPI Ribbons (Financial + Volume Fulfillment with Formula Tooltips) */}
      <section aria-label={t('tool.dashboard.title')} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <WorkbookFieldBadge kind="auto_calculated" extra={t('exec.whoRef')} />
            <WorkbookFieldBadge kind="lta_locked" extra={t('exec.destinations28')} />
          </div>
          <div className="text-slate-400 flex flex-wrap items-center gap-1.5">
            <span dir="ltr" className="font-mono text-slate-200 [unicode-bidi:isolate]">
              {activeFacCount}
            </span>
            <span>{t('exec.activeFacilities')}</span>
            <span>·</span>
            <span dir="ltr" className="font-mono text-emerald-300 [unicode-bidi:isolate]">
              {verifiedM3.toLocaleString('en-US', { maximumFractionDigits: 3 })} m³
            </span>
            <span>{t('exec.verified')}</span>
            {pendingM3 > 0 && (
              <>
                <span>·</span>
                <span dir="ltr" className="font-mono text-amber-300 [unicode-bidi:isolate]">
                  {pendingM3.toLocaleString('en-US', { maximumFractionDigits: 3 })} m³
                </span>
                <span>{t('exec.pending')}</span>
              </>
            )}
          </div>
        </div>

        {/* Row 1: Financial Ribbon */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-blue-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1B54B2] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.contractedBudget')}
            </div>
            <div className="p-4">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!A5"
                formula="=SUM('Budget Breakdown'!V7:V25)"
                inputsSummary={`${activeFacCount} ${t('exec.activeFacilities')} = ${formatUsd(contractedBudgetUsd)}`}
              >
                <span className="text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {formatUsd(contractedBudgetUsd)}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-cyan-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1E8FBC] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.deliveredUsd')}
            </div>
            <div className="p-4">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!D5"
                formula="=SUM('Daily Delivery Log'!G8:G26)"
                inputsSummary={`${verifiedM3.toLocaleString('en-US')} m³ ${t('exec.verified')} = ${formatUsd(verifiedRevenueUsd)}`}
              >
                <span className="text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {formatUsd(verifiedRevenueUsd)}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-amber-700/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#B88B00] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.remainingBudget')}
            </div>
            <div className="p-4">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!G5"
                formula="=A5-D5"
                inputsSummary={`${formatUsd(contractedBudgetUsd)} − ${formatUsd(verifiedRevenueUsd)} = ${formatUsd(remainingBudgetUsd)}`}
              >
                <span className="text-2xl font-semibold font-mono text-amber-200 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {formatUsd(remainingBudgetUsd)}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-sky-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#17698F] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.budgetUtilization')}
            </div>
            <div className="p-4">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!J5"
                formula="=IF(A5=0,0,D5/A5)"
                inputsSummary={`${formatUsd(verifiedRevenueUsd)} ÷ ${formatUsd(contractedBudgetUsd)} = ${budgetUtilizationPct.toFixed(1)}%`}
              >
                <span className="text-2xl font-semibold font-mono text-sky-300 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {budgetUtilizationPct.toFixed(1)}%
                </span>
              </FormulaTooltip>
            </div>
          </div>
        </div>

        {/* Row 2: Volume Ribbon (Explicit Verified + Pending Reconciliation) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1E6C9E] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.contractedVolume')}
            </div>
            <div className="p-3.5">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!A9"
                formula="=SUM('Budget Breakdown'!G7:G25)"
                inputsSummary={`${activeFacCount} ${t('exec.activeFacilities')} = ${contractedLiters.toLocaleString('en-US')} L (${(contractedLiters / 1000).toFixed(1)} m³)`}
              >
                <span className="text-xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {contractedLiters.toLocaleString('en-US')} L
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1E8FBC] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.deliveredVolume')}
            </div>
            <div className="p-3.5 space-y-1">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!D9"
                formula="=SUM('Daily Delivery Log'!E8:E26)"
                inputsSummary={`${t('exec.verified')}: ${verifiedLiters.toLocaleString('en-US')} L (${verifiedM3.toFixed(1)} m³) · ${t('exec.pending')}: ${pendingLiters.toLocaleString('en-US')} L (${pendingM3.toFixed(1)} m³)`}
              >
                <span className="text-xl font-semibold font-mono text-emerald-300 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {totalDeliveredLiters.toLocaleString('en-US')} L
                </span>
              </FormulaTooltip>
              <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-1">
                <span>{t('exec.verified')}:</span>
                <span dir="ltr" className="font-mono text-emerald-300/90 [unicode-bidi:isolate]">
                  {verifiedLiters.toLocaleString('en-US')} L
                </span>
                <span>·</span>
                <span>{t('exec.pending')}:</span>
                <span dir="ltr" className="font-mono text-amber-300/90 [unicode-bidi:isolate]">
                  {pendingLiters.toLocaleString('en-US')} L
                </span>
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#B88B00] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.remainingVolume')}
            </div>
            <div className="p-3.5">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!G9"
                formula="=A9-D9"
                inputsSummary={`${contractedLiters.toLocaleString('en-US')} L − ${totalDeliveredLiters.toLocaleString('en-US')} L = ${remainingLiters.toLocaleString('en-US')} L`}
              >
                <span className="text-xl font-semibold font-mono text-amber-200 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {remainingLiters.toLocaleString('en-US')} L
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1B54B2] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.volumeFulfillment')}
            </div>
            <div className="p-3.5 space-y-1">
              <FormulaTooltip
                workbook="Client v9"
                cellRef="Executive Dashboard!J9"
                formula="=IF(A9=0,0,D9/A9)"
                inputsSummary={`${totalDeliveredLiters.toLocaleString('en-US')} L ÷ ${contractedLiters.toLocaleString('en-US')} L = ${volumeFulfillmentPct.toFixed(1)}%`}
              >
                <span className="text-xl font-semibold font-mono text-sky-300 tabular-nums [unicode-bidi:isolate]" dir="ltr">
                  {volumeFulfillmentPct.toFixed(1)}%
                </span>
              </FormulaTooltip>
              <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-1">
                <span>{t('exec.verified')}:</span>
                <span dir="ltr" className="font-mono text-slate-200 [unicode-bidi:isolate]">
                  {(contractedLiters > 0 ? (verifiedLiters / contractedLiters) * 100 : 0).toFixed(1)}%
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* KPI Strip */}
      <section
        aria-label={t('tool.dashboard.title')}
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <div className="p-5">
          <div className="text-xs text-slate-400">{t('exec.totalClientRevenue')}</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
            {formatUsd(verifiedRevenueUsd)}
          </div>
          <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
            <span dir="ltr" className="font-mono [unicode-bidi:isolate]">
              {verifiedM3.toLocaleString('en-US', { maximumFractionDigits: 3 })} m³
            </span>
            <span>{t('exec.verified')}</span>
            <span>·</span>
            <span>{t('exec.invoiced')}</span>
            <span dir="ltr" className="font-mono [unicode-bidi:isolate]">
              {formatUsd(invoicedUsd)}
            </span>
          </div>
        </div>

        {role === 'wac_admin' ? (
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.totalSubcontractorCost')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-100 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {formatUsd(accruedSubCostUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{paymentCertCount}</span>
              <span>{t('exec.paymentCerts')}</span>
              <span>·</span>
              <span>{vendorLabel}</span>
            </div>
            {(certifiedPayableUsd > 0 || paidSubUsd > 0) && (
              <div className="mt-0.5 text-[11px] text-slate-500 flex flex-wrap items-center gap-1">
                <span>{t('exec.certified')}:</span>
                <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{formatUsd(certifiedPayableUsd)}</span>
                <span>·</span>
                <span>{t('exec.paid')}:</span>
                <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{formatUsd(paidSubUsd)}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('wb.kpi.contractedBudget')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {formatUsd(contractedBudgetUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{activeFacCount}</span>
              <span>{t('exec.activeFacilities')}</span>
            </div>
          </div>
        )}

        {role === 'wac_admin' ? (
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.netGrossMargin')}</div>
            <div
              dir="ltr"
              className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums whitespace-nowrap [unicode-bidi:isolate] ${
                isMarginNegative ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {formatUsd(netGrossMarginUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">
                {netGrossMarginPct.toFixed(1)}%
              </span>
              <span>{t('exec.marginLabel')}</span>
              <span>·</span>
              <span>{t('exec.paid')}</span>
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">
                {formatUsd(paidUsd)}
              </span>
            </div>
          </div>
        ) : (
          <div className="p-5">
            <div className="text-xs text-slate-400">{t('exec.paidOutstanding')}</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-emerald-400 tabular-nums [unicode-bidi:isolate]" dir="ltr">
              {formatUsd(paidUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500 flex flex-wrap items-center gap-1">
              <span>{t('exec.outstanding')}:</span>
              <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{formatUsd(outstandingUsd)}</span>
            </div>
          </div>
        )}

        <div className="p-5">
          <div className="text-xs text-slate-400">{t('exec.budgetCapAlerts')}</div>
          <div
            dir="ltr"
            className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums [unicode-bidi:isolate] ${
              budgetAlert.status === 'blocked'
                ? 'text-red-400'
                : budgetAlert.status === 'warning'
                  ? 'text-amber-400'
                  : 'text-emerald-400'
            }`}
          >
            {budgetAlert.budgetCapUsd ? `${budgetAlert.utilizationPct.toFixed(1)}%` : t('exec.noCap')}
          </div>
          <div className="mt-1 text-xs text-slate-500 space-y-1">
            <div className="flex flex-wrap items-center gap-1">
              {budgetAlert.status === 'blocked' ? (
                <span>{t('exec.capHardReached')}</span>
              ) : budgetAlert.status === 'warning' ? (
                <span>{t('exec.capWarningReached')}</span>
              ) : budgetAlert.budgetCapUsd ? (
                <>
                  <span>{t('exec.capLabel')}:</span>
                  <span dir="ltr" className="font-mono [unicode-bidi:isolate]">
                    {formatUsd(budgetAlert.budgetCapUsd)}
                  </span>
                  {budgetCapSource === 'contracted_budget_fallback' && (
                    <span className="text-[10px] text-slate-400">({t('exec.capFallbackContracted')})</span>
                  )}
                </>
              ) : null}
              {role === 'wac_admin' && negativeMarginCount > 0 && (
                <>
                  <span>·</span>
                  <span dir="ltr" className="font-mono text-red-400 [unicode-bidi:isolate]">
                    {negativeMarginCount}
                  </span>
                  <span className="text-red-400">{t('exec.negMarginShort')}</span>
                </>
              )}
            </div>
            {role === 'wac_admin' && (
              <button
                type="button"
                onClick={() => {
                  setCapInputVal(
                    configuredCapUsd && configuredCapUsd > 0 ? String(configuredCapUsd) : '',
                  );
                  setCapError(null);
                  setCapModalOpen(true);
                }}
                className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 underline"
              >
                <Sliders className="w-3 h-3" aria-hidden="true" />
                {t('exec.configureAnnualCap')}
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Interactive Recharts Panels wrapped with ChartActionShell */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <ChartActionShell
          id="exec-facility-budget-chart"
          title={t('exec.monthlyBudgetVsDelivered')}
          subtitle={t('chart.clickPointHint')}
          badge={`${facilityChart.length} ${t('exec.facilitiesUnit')}`}
          canEdit={canEditFacilities}
          canAmend={canEditFacilities}
          canDelete={canDeleteFacilities}
          isEditing={facEditing}
          onExportCsv={() =>
            downloadSeriesCsv(
              'facility_budget_vs_delivered.csv',
              [
                t('exec.amend.facilityName'),
                t('exec.monthlyBudgetSeries'),
                t('exec.deliveredVerifiedSeries'),
                t('exec.invoicedSeries'),
              ],
              facilityChart.map((f) => [
                f.facility,
                Number(f.budgetMonthlyUsd).toFixed(2),
                Number(f.deliveredUsd).toFixed(2),
                Number(f.invoicedUsd).toFixed(2),
              ]),
            )
          }
          enablePngDownload
          onOpenWorkbook={() => onNavigate('workbook')}
          onAddData={canEditFacilities ? () => onNavigate('facilities') : undefined}
          onImportData={onOpenImport ? () => onOpenImport(t('wb.sheet.budget')) : undefined}
          addDataLabel={t('actionBar.addFacility')}
          onToggleEdit={() => {
            setFacEditing((prev) => !prev);
            if (!selectedFacilityId && scopedFacilities.length > 0) {
              setSelectedFacilityId(scopedFacilities[0].id);
            }
          }}
          dirtyCount={facDirtyCount}
          isMutating={isMutating}
          onSave={handleSaveFacilityDrafts}
          onCancel={() => {
            setFacDraftLiters({});
            setFacEditing(false);
            setFacBanner(null);
          }}
          chartType={facChartType}
          supportedChartTypes={['bar', 'line', 'area']}
          onChangeChartType={setFacChartType}
          onResetScope={() => {
            setFacChartType('bar');
            setSelectedFacilityId(null);
            onResetFilters?.();
          }}
          selectedLabel={selectedFacility?.name ?? null}
          hasSelection={Boolean(selectedFacility)}
          onAmendSelected={() => {
            if (selectedFacility) setAmendFacility(selectedFacility);
          }}
          onDeleteSelected={() => {
            if (selectedFacility) setDeleteFacility(selectedFacility);
          }}
          onHistorySelected={() => {
            if (selectedFacility) setHistoryFacility(selectedFacility);
          }}
          bannerText={facBanner}
          onDismissBanner={() => setFacBanner(null)}
          inspectorOpen={Boolean(selectedFacility)}
          onDismissInspector={() => setSelectedFacilityId(null)}
          inspectorContent={
            selectedFacility && (
              <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="space-y-0.5">
                  <div className="font-semibold text-slate-100">{selectedFacility.name}</div>
                  <div className="text-slate-400 flex flex-wrap items-center gap-1">
                    <span>{selectedFacility.hubFo} — {selectedFacility.destination}</span>
                    <span>·</span>
                    <span dir="ltr" className="font-mono [unicode-bidi:isolate]">{selectedFacility.durationMonths}</span>
                    <span>{t('exec.monthsShort')}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {facEditing && canEditFacilities ? (
                    <label className="inline-flex items-center gap-1.5 text-slate-300">
                      <span>{t('exec.monthlyLitersLabel')}</span>
                      <input
                        type="number"
                        min={1000}
                        step={5000}
                        dir="ltr"
                        aria-label={`${t('exec.amend.monthlyLiters')} ${selectedFacility.name}`}
                        value={facDraftLiters[selectedFacility.id] ?? selectedFacility.monthlyLiters}
                        onChange={(e) =>
                          setFacDraftLiters((prev) => ({
                            ...prev,
                            [selectedFacility.id]: Math.max(1000, Number(e.target.value) || 1000),
                          }))
                        }
                        className="w-28 px-2 py-1 rounded bg-[#0F172A] border border-sky-500 text-slate-100 font-mono text-right"
                      />
                    </label>
                  ) : (
                    <span className="font-mono text-slate-200 [unicode-bidi:isolate]" dir="ltr">
                      {selectedFacility.monthlyLiters.toLocaleString('en-US')} {t('exec.litersPerMonth')}
                    </span>
                  )}
                  {canEditFacilities && (
                    <button
                      type="button"
                      onClick={() => setAmendFacility(selectedFacility)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 text-[11px]"
                    >
                      <FileEdit className="w-3 h-3" />
                      {t('chart.amend')}
                    </button>
                  )}
                  {canDeleteFacilities && (
                    <button
                      type="button"
                      onClick={() => setDeleteFacility(selectedFacility)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-800/70 bg-red-950/40 text-red-200 text-[11px]"
                    >
                      <Trash2 className="w-3 h-3" />
                      {t('chart.delete')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setHistoryFacility(selectedFacility)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-900 text-slate-300 text-[11px]"
                  >
                    <History className="w-3 h-3" />
                    {t('chart.history')}
                  </button>
                </div>
              </div>
            )
          }
        >
          <div className="h-72 w-full" dir="ltr">
            <ResponsiveContainer width="100%" height="100%">
              {facChartType === 'line' ? (
                <LineChart data={facilityChart} onClick={handleFacilityChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 26 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                  <XAxis dataKey="facility" interval={0} stroke="#94A3B8" fontSize={10} tickLine={false} angle={-22} textAnchor="end" height={44} tickFormatter={(v: string) => (v.length > 12 ? `${v.slice(0, 11)}…` : v)} />
                  <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                  <Tooltip formatter={(value) => formatUsd(Number(value))} contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }} />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Line type="monotone" dataKey="budgetMonthlyUsd" name={t('exec.monthlyBudgetSeries')} stroke="#64748B" strokeWidth={2} />
                  <Line type="monotone" dataKey="deliveredUsd" name={t('exec.deliveredVerifiedSeries')} stroke="var(--brand-primary)" strokeWidth={2.2} />
                  <Line type="monotone" dataKey="invoicedUsd" name={t('exec.invoicedSeries')} stroke="var(--brand-secondary)" strokeWidth={2} />
                </LineChart>
              ) : facChartType === 'area' ? (
                <AreaChart data={facilityChart} onClick={handleFacilityChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 26 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                  <XAxis dataKey="facility" interval={0} stroke="#94A3B8" fontSize={10} tickLine={false} angle={-22} textAnchor="end" height={44} tickFormatter={(v: string) => (v.length > 12 ? `${v.slice(0, 11)}…` : v)} />
                  <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                  <Tooltip formatter={(value) => formatUsd(Number(value))} contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }} />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Area type="monotone" dataKey="budgetMonthlyUsd" name={t('exec.monthlyBudgetSeries')} stroke="#64748B" fill="#334155" fillOpacity={0.25} />
                  <Area type="monotone" dataKey="deliveredUsd" name={t('exec.deliveredVerifiedSeries')} stroke="var(--brand-primary)" fill="var(--brand-primary)" fillOpacity={0.25} />
                  <Area type="monotone" dataKey="invoicedUsd" name={t('exec.invoicedSeries')} stroke="var(--brand-secondary)" fill="var(--brand-secondary)" fillOpacity={0.2} />
                </AreaChart>
              ) : (
                <BarChart data={facilityChart} onClick={handleFacilityChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 26 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                  <XAxis
                    dataKey="facility"
                    interval={0}
                    stroke="#94A3B8"
                    fontSize={10}
                    tickLine={false}
                    angle={-22}
                    textAnchor="end"
                    height={44}
                    tickFormatter={(v: string) => (v.length > 12 ? `${v.slice(0, 11)}…` : v)}
                  />
                  <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                  <Tooltip
                    formatter={(value) => formatUsd(Number(value))}
                    contentStyle={{
                      backgroundColor: '#0F172A',
                      borderColor: '#334155',
                      borderRadius: '6px',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Bar dataKey="budgetMonthlyUsd" name={t('exec.monthlyBudgetSeries')} fill="#334155" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="deliveredUsd" name={t('exec.deliveredVerifiedSeries')} fill="var(--brand-primary)" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="invoicedUsd" name={t('exec.invoicedSeries')} fill="var(--brand-secondary)" radius={[3, 3, 0, 0]} />
                </BarChart>
              )}
            </ResponsiveContainer>
          </div>
        </ChartActionShell>

        {renderMonthlyVolumeChartCard(
          t('exec.monthlyDeliveryVolume'),
          '#16A34A',
          t('exec.pendingReviewSeries', {
            client: activeClient ? activeClient.clientCode : t('exec.clientFallback'),
          }),
        )}
      </div>

      {/* Admin-only Breakdown by Client & by Subcontractor */}
      {role === 'wac_admin' && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">{t('exec.breakdownByClient')}</h3>
              <span className="text-xs font-mono text-slate-400 flex items-center gap-1">
                <span dir="ltr" className="[unicode-bidi:isolate]">{workspace.clients.length}</span>
                <span>{t('exec.clientsUnit')}</span>
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-start border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                    <th className="py-2.5 px-3 text-start">{t('exec.col.client')}</th>
                    <th className="py-2.5 px-2.5 text-end">{t('exec.col.revenue')}</th>
                    <th className="py-2.5 px-2.5 text-end">{t('exec.col.cost')}</th>
                    <th className="py-2.5 px-2.5 text-end">{t('exec.col.margin')}</th>
                    <th className="py-2.5 px-3 text-end">{t('exec.col.cap')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {clientBreakdowns.map(({ client, rec }) => {
                    const selected = selectedClientId === client.clientId;
                    return (
                      <tr
                        key={client.clientId}
                        className={`hover:bg-slate-800/40 ${selected ? 'bg-slate-800/50' : ''}`}
                      >
                        <td className="py-2.5 px-3 text-start">
                          <button
                            type="button"
                            onClick={() =>
                              onChangeClientId?.(selected ? 'all' : client.clientId)
                            }
                            className="text-start group"
                          >
                            <div className="font-semibold text-slate-100 group-hover:underline">
                              {client.clientCode}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate max-w-[115px]">
                              {client.clientName}
                            </div>
                          </button>
                        </td>
                        <td className="py-2.5 px-2.5 text-end font-mono tabular-nums text-slate-200 whitespace-nowrap [unicode-bidi:isolate]" dir="ltr">
                          {formatUsd(rec.totalRevenueUsd)}
                        </td>
                        <td className="py-2.5 px-2.5 text-end font-mono tabular-nums text-slate-300 whitespace-nowrap [unicode-bidi:isolate]" dir="ltr">
                          {formatUsd(rec.totalSubcontractorCostUsd)}
                        </td>
                        <td
                          dir="ltr"
                          className={`py-2.5 px-2.5 text-end font-mono tabular-nums font-medium whitespace-nowrap [unicode-bidi:isolate] ${
                            rec.grossMarginUsd < 0 ? 'text-red-400' : 'text-emerald-400'
                          }`}
                        >
                          <div>{formatUsd(rec.grossMarginUsd)}</div>
                          <div className="text-[10px] opacity-80">{rec.marginPct.toFixed(1)}%</div>
                        </td>
                        <td className="py-2.5 px-3 text-end font-mono tabular-nums whitespace-nowrap [unicode-bidi:isolate]" dir="ltr">
                          <span
                            className={
                              rec.budgetCapAlert.status === 'blocked'
                                ? 'text-red-400 font-semibold'
                                : rec.budgetCapAlert.status === 'warning'
                                  ? 'text-amber-400 font-semibold'
                                  : 'text-slate-400'
                            }
                          >
                            {rec.budgetCapAlert.budgetCapUsd
                              ? `${rec.budgetCapAlert.utilizationPct.toFixed(1)}%`
                              : '—'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">{t('exec.breakdownBySubcontractor')}</h3>
              <span className="text-xs font-mono text-slate-400 flex items-center gap-1">
                <span dir="ltr" className="[unicode-bidi:isolate]">{workspace.subcontractors.length}</span>
                <span>{t('exec.vendorsUnit')}</span>
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-start border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                    <th className="py-2.5 px-3 text-start">{t('exec.col.vendor')}</th>
                    <th className="py-2.5 px-2 text-end">m³</th>
                    <th className="py-2.5 px-2.5 text-end">{t('exec.col.revenue')}</th>
                    <th className="py-2.5 px-2.5 text-end">{t('exec.col.cost')}</th>
                    <th className="py-2.5 px-3 text-end">{t('exec.col.margin')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {vendorBreakdowns.map(({ subcontractor, rec }) => {
                    const selected = selectedSubcontractorId === subcontractor.subcontractorId;
                    return (
                      <tr
                        key={subcontractor.subcontractorId}
                        className={`hover:bg-slate-800/40 ${selected ? 'bg-slate-800/50' : ''}`}
                      >
                        <td className="py-2.5 px-3 text-start">
                          <button
                            type="button"
                            onClick={() =>
                              onChangeSubcontractorId?.(
                                selected ? 'all' : subcontractor.subcontractorId,
                              )
                            }
                            className="text-start group"
                          >
                            <div className="font-semibold text-slate-100 group-hover:underline">
                              {subcontractor.vendorCode}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate max-w-[115px]">
                              {subcontractor.vendorName}
                            </div>
                          </button>
                        </td>
                        <td className="py-2.5 px-2 text-end font-mono tabular-nums text-slate-300 whitespace-nowrap [unicode-bidi:isolate]" dir="ltr">
                          {rec.totalVerifiedM3.toFixed(1)}
                        </td>
                        <td className="py-2.5 px-2.5 text-end font-mono tabular-nums text-slate-200 whitespace-nowrap [unicode-bidi:isolate]" dir="ltr">
                          {formatUsd(rec.totalRevenueUsd)}
                        </td>
                        <td className="py-2.5 px-2.5 text-end font-mono tabular-nums text-slate-300 whitespace-nowrap [unicode-bidi:isolate]" dir="ltr">
                          {formatUsd(rec.totalSubcontractorCostUsd)}
                        </td>
                        <td
                          dir="ltr"
                          className={`py-2.5 px-3 text-end font-mono tabular-nums font-medium whitespace-nowrap [unicode-bidi:isolate] ${
                            rec.grossMarginUsd < 0 ? 'text-red-400' : 'text-emerald-400'
                          }`}
                        >
                          <div>{formatUsd(rec.grossMarginUsd)}</div>
                          <div className="text-[10px] opacity-80">{rec.marginPct.toFixed(1)}%</div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {renderModals()}
    </div>
  );
}
