import { useMemo, useState } from 'react';
import { AlertTriangle, FileEdit, History, RotateCcw, Trash2, X } from 'lucide-react';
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
  buildFacilityFinancialChartData,
  buildMarginReconciliation,
  buildMonthlyVolumeChartData,
  calculateExecutiveKpis,
  formatUsd,
  isPodCompliant,
} from '../utils/erpLogic';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import {
  ChartMetricUnit,
  ChartTypeOption,
  sanitizeBidiText,
} from '../utils/chartActionState';
import { ChartActionShell } from './ui/ChartActionShell';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';
import {
  AmendFieldSpec,
  RowAmendModal,
  RowHistoryModal,
  RowSoftDeleteModal,
  restoreWorkbookEntityRequest,
} from './ui/RowAuditActionModals';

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
  const { t } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();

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

  const activeClient = clientFilter
    ? workspace.clients.find((c) => c.clientId === clientFilter)
    : undefined;
  const activeVendor = subFilter
    ? workspace.subcontractors.find((s) => s.subcontractorId === subFilter)
    : undefined;

  const vendorLabel = activeVendor
    ? `${activeVendor.vendorCode} (${activeVendor.vendorName})`
    : 'All Vendors';

  const scopedFacilities = useMemo(
    () =>
      workspace.facilities.filter(
        (f) =>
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

  async function handleSaveFacilityDrafts() {
    if (facDirtyCount === 0 || !onUpdateFacility) return;
    setIsMutating(true);
    try {
      await runWithFeedback(
        async () => {
          for (const [idStr, ml] of Object.entries(facDraftLiters)) {
            onUpdateFacility(Number(idStr), { monthlyLiters: ml });
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Saved ${facDirtyCount} facility budget update(s)`,
        },
      );
      setFacDraftLiters({});
      setFacEditing(false);
      setFacBanner(`Saved ${facDirtyCount} facility budget update(s)`);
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
          successMessage: `Saved ${volDirtyCount} monthly delivery edit(s)`,
        },
      );
      setVolDraftLiters({});
      setVolEditing(false);
      setVolBanner(`Saved ${volDirtyCount} monthly delivery edit(s)`);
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
          successMessage: `Restored ${del.waybillNo || del.deliveryDate}`,
        },
      );
      onRestoreDelivery?.(del.id);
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

  function buildFacilityAmendFields(fac: HealthFacility): AmendFieldSpec[] {
    const clientOnly = role === 'client_who';
    return [
      { key: 'name', label: 'Health Facility Name', type: 'text', value: fac.name },
      {
        key: 'monthly_liters',
        label: 'Monthly Quantity (L)',
        type: 'number',
        value: fac.monthlyLiters,
        min: 1000,
        step: 5000,
      },
      {
        key: 'duration_months',
        label: 'Duration (Months)',
        type: 'number',
        value: fac.durationMonths,
        min: 1,
        step: 1,
      },
      {
        key: 'km_asphalt',
        label: 'KM Asphalt',
        type: 'number',
        value: fac.kmAsphalt,
        min: 0,
        step: 0.5,
        readOnly: clientOnly,
      },
      {
        key: 'km_non_asphalt',
        label: 'KM Non-Asphalt',
        type: 'number',
        value: fac.kmNonAsphalt,
        min: 0,
        step: 0.5,
        readOnly: clientOnly,
      },
      {
        key: 'km_pumpy',
        label: 'KM Pumpy',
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
                  className={`py-2 px-2 rounded flex flex-wrap items-center justify-between gap-2 cursor-pointer ${isSel ? 'bg-sky-950/40 border border-sky-800/60' : 'hover:bg-slate-800/40'
                    } ${isDel ? 'opacity-60 line-through' : ''}`}
                >
                  <div>
                    <span className="font-mono text-slate-200">{del.deliveryDate}</span>
                    <span className="mx-2 text-slate-500">·</span>
                    <span className="text-slate-100 font-medium">{fac?.name ?? `Facility #${del.facilityId}`}</span>
                    <span className="mx-2 font-mono text-slate-400">{del.waybillNo}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {volEditing && canEditDeliveries && !isDel ? (
                      <input
                        type="number"
                        min={0}
                        step={500}
                        dir="ltr"
                        aria-label={`Edit liters for ${del.deliveryDate}`}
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
                      <span className="font-mono tabular-nums text-slate-100" dir="ltr">
                        {volUnit === 'L'
                          ? `${del.qtyLiters.toLocaleString('en-US')} L`
                          : `${(del.qtyLiters / 1000).toFixed(1)} m³`}
                      </span>
                    )}
                    <span className="text-[11px] text-slate-400">{del.status}</span>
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
    return (
      <ChartActionShell
        id="exec-monthly-volume-chart"
        title={`${title} (${unitSuffix})`}
        subtitle={t('chart.clickPointHint')}
        badge={`${monthlyChart.length} months`}
        canEdit={canEditDeliveries}
        canAmend={canAmendDeliveries}
        canDelete={canDeleteDeliveries}
        isEditing={volEditing}
        onExportCsv={() =>
          downloadSeriesCsv(
            'monthly_delivery_volume.csv',
            ['Month', `Verified (${unitSuffix})`, `${pendingLabel} (${unitSuffix})`],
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
        <div className="h-72 w-full">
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
                <Line type="monotone" dataKey="verifiedVal" name={`Verified (${unitSuffix})`} stroke={verifiedColor} strokeWidth={2.2} dot={{ r: 3 }} />
                <Line type="monotone" dataKey="pendingVal" name={`${pendingLabel} (${unitSuffix})`} stroke="var(--brand-accent)" strokeWidth={2.2} dot={{ r: 3 }} />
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
                <Area type="monotone" dataKey="verifiedVal" name={`Verified (${unitSuffix})`} stroke={verifiedColor} fill={verifiedColor} fillOpacity={0.22} />
                <Area type="monotone" dataKey="pendingVal" name={`${pendingLabel} (${unitSuffix})`} stroke="var(--brand-accent)" fill="var(--brand-accent)" fillOpacity={0.2} />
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
                <Bar dataKey="verifiedVal" name={`Verified (${unitSuffix})`} fill={verifiedColor} radius={[3, 3, 0, 0]} />
                <Bar dataKey="pendingVal" name={`${pendingLabel} (${unitSuffix})`} fill="var(--brand-accent)" radius={[3, 3, 0, 0]} />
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
              setFacBanner(`Soft-deleted ${deleteFacility.name}`);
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
    const totalNetPayable = scopedSubInvoices.reduce(
      (s, i) => s + (i.netPayableUsd ?? i.totalUsd),
      0,
    );
    const totalSubPaid = scopedSubInvoices.reduce((s, i) => s + i.paidUsd, 0);
    const totalSubOutstanding = Math.max(0, totalNetPayable - totalSubPaid);
    const totalDeliveredM3 = scopedDeliveries
      .filter((d) => d.status !== 'Rejected')
      .reduce((s, d) => s + (d.deliveredM3 ?? d.qtyLiters / 1000), 0);
    const podSignedCount = scopedDeliveries.filter((d) =>
      isPodCompliant(d, { strictBoolean: true }),
    ).length;
    const podUnsignedCount = scopedDeliveries.length - podSignedCount;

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
            Log Daily Delivery
          </button>
        </div>

        <section
          aria-label="Subcontractor KPIs"
          className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
        >
          <div className="p-5">
            <div className="text-xs text-slate-400">Assigned Facilities</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
              {scopedFacilities.length}
            </div>
            <div className="mt-1 text-xs text-slate-500">Active route assignments</div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Delivered Volume</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
              {volUnit === 'L'
                ? `${Math.round(totalDeliveredM3 * 1000).toLocaleString('en-US')} L`
                : `${totalDeliveredM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³`}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {podSignedCount} signed PoD · {podUnsignedCount} unsigned
            </div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Net Certified Payables</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
              {formatUsd(totalNetPayable)}
            </div>
            <div className="mt-1 text-xs text-slate-500" dir="ltr">
              Gross {formatUsd(totalGross)} ({scopedSubInvoices.length} certs)
            </div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Payouts Received</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-emerald-400 tabular-nums" dir="ltr">
              {formatUsd(totalSubPaid)}
            </div>
            <div className="mt-1 text-xs text-slate-500" dir="ltr">
              Outstanding: {formatUsd(totalSubOutstanding)}
            </div>
          </div>
        </section>

        {renderMonthlyVolumeChartCard('Monthly Delivered Volume', 'var(--brand-primary)', 'Pending')}
        {renderModals()}
      </div>
    );
  }

  // Admin & Client KPIs (strictly scoped by active Client & Vendor)
  const kpis = calculateExecutiveKpis({
    facilities: workspace.facilities,
    deliveries: scopedDeliveries,
    subcontractorRates: workspace.subcontractorRates,
    clientInvoices: workspace.clientInvoices,
    contracts: workspace.contracts,
    clientId: clientFilter,
    subcontractorId: subFilter,
  });

  const reconciliation = buildMarginReconciliation({
    facilities: workspace.facilities,
    deliveries: scopedDeliveries,
    subcontractorRates: workspace.subcontractorRates,
    contracts: workspace.contracts,
    clientId: clientFilter,
    subcontractorId: subFilter,
  });

  const facilityChart = buildFacilityFinancialChartData({
    facilities: scopedFacilities,
    deliveries: scopedDeliveries,
    clientInvoices: scopedClientInvoices,
  });

  const budgetAlert = reconciliation.budgetCapAlert;
  const isMarginNegative = kpis.grossMarginUsd < 0;

  const clientBreakdowns =
    role === 'wac_admin'
      ? workspace.clients.map((cl) => {
        const rec = buildMarginReconciliation({
          facilities: workspace.facilities,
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
          facilities: workspace.facilities,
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
          {role === 'wac_admin' ? 'Generate Client Invoice' : 'View Client Invoices'}
        </button>
      </div>

      {/* Dismissible Budget Cap & Negative Margin Alert Banner */}
      {!alertDismissed &&
        (budgetAlert.status !== 'ok' ||
          (role === 'wac_admin' && reconciliation.negativeMarginCount > 0)) && (
          <div
            role="alert"
            className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs ${budgetAlert.status === 'blocked' ||
              (role === 'wac_admin' && reconciliation.negativeMarginCount > 0)
              ? 'border-red-800/80 bg-red-950/35 text-red-200'
              : 'border-amber-700/70 bg-amber-950/30 text-amber-200'
              }`}
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                {sanitizeBidiText(
                  [
                    budgetAlert.status !== 'ok' ? budgetAlert.message : '',
                    role === 'wac_admin' && reconciliation.negativeMarginCount > 0
                      ? `${reconciliation.negativeMarginCount} route(s) flagged with negative gross margin (cost rate > client unit rate)`
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · '),
                )}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {role === 'wac_admin' && reconciliation.negativeMarginCount > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate('facilities')}
                  className="px-2.5 py-1 text-[11px] font-medium bg-red-900/60 hover:bg-red-800/70 rounded border border-red-700/70 whitespace-nowrap"
                >
                  Inspect Rate Cards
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

      {/* Workbook-Exact WHO v9 Dual KPI Ribbons (Financial + Volume Fulfillment with Formula Tooltips) */}
      <section aria-label="WHO v9 workbook KPI ribbons" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <WorkbookFieldBadge kind="auto_calculated" extra="WHO v9 / LRPS-9176019" />
            <WorkbookFieldBadge kind="lta_locked" extra="28 Destinations" />
          </div>
          <span className="text-slate-400">
            {scopedFacilities.length} active facilities · {kpis.verifiedM3.toLocaleString('en-US')} m³ verified
          </span>
        </div>

        {/* Row 1: Financial Ribbon */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-blue-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1B54B2] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.contractedBudget')}
            </div>
            <div className="p-4">
              <FormulaTooltip
                workbook="WHO v9"
                cellRef="Executive Dashboard!A5"
                formula="=SUM('Budget Breakdown'!V7:V25)"
                inputsSummary={`Sum of ${scopedFacilities.length} facility period budgets = ${formatUsd(kpis.contractedBudgetUsd)}`}
              >
                <span className="text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
                  {formatUsd(kpis.contractedBudgetUsd)}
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
                workbook="WHO v9"
                cellRef="Executive Dashboard!D5"
                formula="=SUM('Daily Delivery Log'!G8:G26)"
                inputsSummary={`${kpis.verifiedM3.toLocaleString('en-US')} m³ verified × locked LTA unit rates = ${formatUsd(kpis.deliveredUsd)}`}
              >
                <span className="text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
                  {formatUsd(kpis.deliveredUsd)}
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
                workbook="WHO v9"
                cellRef="Executive Dashboard!G5"
                formula="=A5-D5"
                inputsSummary={`${formatUsd(kpis.contractedBudgetUsd)} − ${formatUsd(kpis.deliveredUsd)} = ${formatUsd(Math.max(0, kpis.contractedBudgetUsd - kpis.deliveredUsd))}`}
              >
                <span className="text-2xl font-semibold font-mono text-amber-200 tabular-nums" dir="ltr">
                  {formatUsd(Math.max(0, kpis.contractedBudgetUsd - kpis.deliveredUsd))}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-sky-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#17698F] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.budgetUtilization')}
            </div>
            <div className="p-4">
              {(() => {
                const utilPct =
                  kpis.budgetUtilizationPct ??
                  (kpis.contractedBudgetUsd > 0
                    ? (kpis.deliveredUsd / kpis.contractedBudgetUsd) * 100
                    : 0);
                return (
                  <FormulaTooltip
                    workbook="WHO v9"
                    cellRef="Executive Dashboard!J5"
                    formula="=IF(A5=0,0,D5/A5)"
                    inputsSummary={`${formatUsd(kpis.deliveredUsd)} ÷ ${formatUsd(kpis.contractedBudgetUsd)} = ${utilPct.toFixed(1)}%`}
                  >
                    <span className="text-2xl font-semibold font-mono text-sky-300 tabular-nums" dir="ltr">
                      {utilPct.toFixed(1)}%
                    </span>
                  </FormulaTooltip>
                );
              })()}
            </div>
          </div>
        </div>

        {/* Row 2: Volume Ribbon */}
        {(() => {
          const contractedLiters = scopedFacilities.reduce(
            (sum, f) => sum + (f.monthlyLiters || 0) * (f.durationMonths || 1),
            0,
          );
          const deliveredLiters = Math.round(
            scopedDeliveries.reduce((s, d) => s + (d.qtyLiters || 0), 0),
          );
          const deliveredM3 = deliveredLiters / 1000;
          const remainingLiters = Math.max(0, contractedLiters - deliveredLiters);
          const volumeFulfillmentPct =
            contractedLiters > 0 ? (deliveredLiters / contractedLiters) * 100 : 0;
          return (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
                <div className="bg-[#1E6C9E] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
                  {t('wb.kpi.contractedVolume')}
                </div>
                <div className="p-3.5">
                  <FormulaTooltip
                    workbook="WHO v9"
                    cellRef="Executive Dashboard!A9"
                    formula="=SUM('Budget Breakdown'!G7:G25)"
                    inputsSummary={`Sum of Monthly Liters × Duration across ${scopedFacilities.length} facilities = ${contractedLiters.toLocaleString('en-US')} L`}
                  >
                    <span className="text-xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
                      {contractedLiters.toLocaleString('en-US')}
                    </span>
                  </FormulaTooltip>
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
                <div className="bg-[#1E8FBC] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
                  {t('wb.kpi.deliveredVolume')}
                </div>
                <div className="p-3.5">
                  <FormulaTooltip
                    workbook="WHO v9"
                    cellRef="Executive Dashboard!D9"
                    formula="=SUM('Daily Delivery Log'!E8:E26)"
                    inputsSummary={`Logged 365-day deliveries = ${deliveredLiters.toLocaleString('en-US')} L (${deliveredM3.toFixed(1)} m³)`}
                  >
                    <span className="text-xl font-semibold font-mono text-emerald-300 tabular-nums" dir="ltr">
                      {deliveredLiters.toLocaleString('en-US')}
                    </span>
                  </FormulaTooltip>
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
                <div className="bg-[#B88B00] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
                  {t('wb.kpi.remainingVolume')}
                </div>
                <div className="p-3.5">
                  <FormulaTooltip
                    workbook="WHO v9"
                    cellRef="Executive Dashboard!G9"
                    formula="=A9-D9"
                    inputsSummary={`${contractedLiters.toLocaleString('en-US')} L − ${deliveredLiters.toLocaleString('en-US')} L = ${remainingLiters.toLocaleString('en-US')} L`}
                  >
                    <span className="text-xl font-semibold font-mono text-amber-200 tabular-nums" dir="ltr">
                      {remainingLiters.toLocaleString('en-US')}
                    </span>
                  </FormulaTooltip>
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
                <div className="bg-[#1B54B2] px-3.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
                  {t('wb.kpi.volumeFulfillment')}
                </div>
                <div className="p-3.5">
                  <FormulaTooltip
                    workbook="WHO v9"
                    cellRef="Executive Dashboard!J9"
                    formula="=IF(A9=0,0,D9/A9)"
                    inputsSummary={`${deliveredLiters.toLocaleString('en-US')} L ÷ ${contractedLiters.toLocaleString('en-US')} L = ${volumeFulfillmentPct.toFixed(1)}%`}
                  >
                    <span className="text-xl font-semibold font-mono text-sky-300 tabular-nums" dir="ltr">
                      {volumeFulfillmentPct.toFixed(1)}%
                    </span>
                  </FormulaTooltip>
                </div>
              </div>
            </div>
          );
        })()}
      </section>

      {/* KPI Strip */}
      <section
        aria-label="Executive financial KPIs"
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <div className="p-5">
          <div className="text-xs text-slate-400">Total Client Revenue</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
            {formatUsd(kpis.deliveredUsd)}
          </div>
          <div className="mt-1 text-xs text-slate-500" dir="ltr">
            {kpis.verifiedM3.toLocaleString('en-US')} m³ verified · Invoiced {formatUsd(kpis.invoicedUsd)}
          </div>
        </div>

        {role === 'wac_admin' ? (
          <div className="p-5">
            <div className="text-xs text-slate-400">Total Subcontractor Cost</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-100 tabular-nums" dir="ltr">
              {formatUsd(kpis.subcontractorCostUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {scopedSubInvoices.length} payment cert(s) · {vendorLabel}
            </div>
          </div>
        ) : (
          <div className="p-5">
            <div className="text-xs text-slate-400">Contracted Budget</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
              {formatUsd(kpis.contractedBudgetUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {scopedFacilities.length} active facilities
            </div>
          </div>
        )}

        {role === 'wac_admin' ? (
          <div className="p-5">
            <div className="text-xs text-slate-400">Net Gross Margin</div>
            <div
              dir="ltr"
              className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums whitespace-nowrap ${isMarginNegative ? 'text-red-400' : 'text-emerald-400'
                }`}
            >
              {formatUsd(kpis.grossMarginUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500" dir="ltr">
              {kpis.marginPct.toFixed(1)}% margin · Paid {formatUsd(kpis.paidUsd)}
            </div>
          </div>
        ) : (
          <div className="p-5">
            <div className="text-xs text-slate-400">Paid / Outstanding</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-emerald-400 tabular-nums" dir="ltr">
              {formatUsd(kpis.paidUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500" dir="ltr">
              Outstanding: {formatUsd(kpis.outstandingUsd)}
            </div>
          </div>
        )}

        <div className="p-5">
          <div className="text-xs text-slate-400">Budget Cap Alerts</div>
          <div
            dir="ltr"
            className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums ${budgetAlert.status === 'blocked'
              ? 'text-red-400'
              : budgetAlert.status === 'warning'
                ? 'text-amber-400'
                : 'text-emerald-400'
              }`}
          >
            {budgetAlert.budgetCapUsd ? `${budgetAlert.utilizationPct.toFixed(1)}%` : 'No Cap'}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {budgetAlert.status === 'blocked'
              ? 'Hard cap reached (≥100%)'
              : budgetAlert.status === 'warning'
                ? 'Warning threshold (≥85%)'
                : budgetAlert.budgetCapUsd
                  ? `Cap: ${formatUsd(budgetAlert.budgetCapUsd)}`
                  : 'Configure annual contract cap'}
            {role === 'wac_admin' && reconciliation.negativeMarginCount > 0
              ? ` · ${reconciliation.negativeMarginCount} neg. margin`
              : ''}
          </div>
        </div>
      </section>

      {/* Interactive Recharts Panels wrapped with ChartActionShell */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <ChartActionShell
          id="exec-facility-budget-chart"
          title="Monthly Budget vs. Delivered & Invoiced (USD)"
          subtitle={t('chart.clickPointHint')}
          badge={`${facilityChart.length} facilities`}
          canEdit={canEditFacilities}
          canAmend={canEditFacilities}
          canDelete={canDeleteFacilities}
          isEditing={facEditing}
          onExportCsv={() =>
            downloadSeriesCsv(
              'facility_budget_vs_delivered.csv',
              ['Facility', 'Monthly Budget (USD)', 'Delivered Verified (USD)', 'Invoiced (USD)'],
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
                  <div className="text-slate-400">
                    {selectedFacility.hubFo} — {selectedFacility.destination} · {selectedFacility.durationMonths} mo
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {facEditing && canEditFacilities ? (
                    <label className="inline-flex items-center gap-1.5 text-slate-300">
                      <span>Monthly L:</span>
                      <input
                        type="number"
                        min={1000}
                        step={5000}
                        dir="ltr"
                        aria-label={`Monthly liters for ${selectedFacility.name}`}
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
                    <span className="font-mono text-slate-200" dir="ltr">
                      {selectedFacility.monthlyLiters.toLocaleString('en-US')} L/mo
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
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              {facChartType === 'line' ? (
                <LineChart data={facilityChart} onClick={handleFacilityChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 26 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                  <XAxis dataKey="facility" interval={0} stroke="#94A3B8" fontSize={10} tickLine={false} angle={-22} textAnchor="end" height={44} tickFormatter={(v: string) => (v.length > 12 ? `${v.slice(0, 11)}…` : v)} />
                  <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                  <Tooltip formatter={(value) => formatUsd(Number(value))} contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }} />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Line type="monotone" dataKey="budgetMonthlyUsd" name="Monthly Budget" stroke="#64748B" strokeWidth={2} />
                  <Line type="monotone" dataKey="deliveredUsd" name="Delivered (Verified)" stroke="var(--brand-primary)" strokeWidth={2.2} />
                  <Line type="monotone" dataKey="invoicedUsd" name="Invoiced" stroke="var(--brand-secondary)" strokeWidth={2} />
                </LineChart>
              ) : facChartType === 'area' ? (
                <AreaChart data={facilityChart} onClick={handleFacilityChartClick} margin={{ top: 8, right: 12, left: 0, bottom: 26 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                  <XAxis dataKey="facility" interval={0} stroke="#94A3B8" fontSize={10} tickLine={false} angle={-22} textAnchor="end" height={44} tickFormatter={(v: string) => (v.length > 12 ? `${v.slice(0, 11)}…` : v)} />
                  <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
                  <Tooltip formatter={(value) => formatUsd(Number(value))} contentStyle={{ backgroundColor: '#0F172A', borderColor: '#334155', borderRadius: '6px', fontSize: '12px' }} />
                  <Legend wrapperStyle={{ fontSize: '12px' }} />
                  <Area type="monotone" dataKey="budgetMonthlyUsd" name="Monthly Budget" stroke="#64748B" fill="#334155" fillOpacity={0.25} />
                  <Area type="monotone" dataKey="deliveredUsd" name="Delivered (Verified)" stroke="var(--brand-primary)" fill="var(--brand-primary)" fillOpacity={0.25} />
                  <Area type="monotone" dataKey="invoicedUsd" name="Invoiced" stroke="var(--brand-secondary)" fill="var(--brand-secondary)" fillOpacity={0.2} />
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
                  <Bar dataKey="budgetMonthlyUsd" name="Monthly Budget" fill="#334155" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="deliveredUsd" name="Delivered (Verified)" fill="var(--brand-primary)" radius={[3, 3, 0, 0]} />
                  <Bar dataKey="invoicedUsd" name="Invoiced" fill="var(--brand-secondary)" radius={[3, 3, 0, 0]} />
                </BarChart>
              )}
            </ResponsiveContainer>
          </div>
        </ChartActionShell>

        {renderMonthlyVolumeChartCard(
          'Monthly Delivery Volume',
          '#16A34A',
          `Pending ${activeClient ? activeClient.clientCode : 'Client'} Review`,
        )}
      </div>

      {/* Admin-only Breakdown by Client & by Subcontractor */}
      {role === 'wac_admin' && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-100">Breakdown by Client</h3>
              <span className="text-xs font-mono text-slate-400">
                {workspace.clients.length} client(s)
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                    <th className="py-2.5 px-3">Client</th>
                    <th className="py-2.5 px-2.5 text-right">Revenue</th>
                    <th className="py-2.5 px-2.5 text-right">Cost</th>
                    <th className="py-2.5 px-2.5 text-right">Margin</th>
                    <th className="py-2.5 px-3 text-right">Cap</th>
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
                        <td className="py-2.5 px-3">
                          <button
                            type="button"
                            onClick={() =>
                              onChangeClientId?.(selected ? 'all' : client.clientId)
                            }
                            className="text-left group"
                          >
                            <div className="font-semibold text-slate-100 group-hover:underline">
                              {client.clientCode}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate max-w-[115px]">
                              {client.clientName}
                            </div>
                          </button>
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap" dir="ltr">
                          {formatUsd(rec.totalRevenueUsd)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap" dir="ltr">
                          {formatUsd(rec.totalSubcontractorCostUsd)}
                        </td>
                        <td
                          dir="ltr"
                          className={`py-2.5 px-2.5 text-right font-mono tabular-nums font-medium whitespace-nowrap ${rec.grossMarginUsd < 0 ? 'text-red-400' : 'text-emerald-400'
                            }`}
                        >
                          <div>{formatUsd(rec.grossMarginUsd)}</div>
                          <div className="text-[10px] opacity-80">{rec.marginPct.toFixed(1)}%</div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap" dir="ltr">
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
              <h3 className="text-sm font-semibold text-slate-100">Breakdown by Subcontractor</h3>
              <span className="text-xs font-mono text-slate-400">
                {workspace.subcontractors.length} vendor(s)
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                    <th className="py-2.5 px-3">Vendor</th>
                    <th className="py-2.5 px-2 text-right">m³</th>
                    <th className="py-2.5 px-2.5 text-right">Revenue</th>
                    <th className="py-2.5 px-2.5 text-right">Cost</th>
                    <th className="py-2.5 px-3 text-right">Margin</th>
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
                        <td className="py-2.5 px-3">
                          <button
                            type="button"
                            onClick={() =>
                              onChangeSubcontractorId?.(
                                selected ? 'all' : subcontractor.subcontractorId,
                              )
                            }
                            className="text-left group"
                          >
                            <div className="font-semibold text-slate-100 group-hover:underline">
                              {subcontractor.vendorCode}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate max-w-[115px]">
                              {subcontractor.vendorName}
                            </div>
                          </button>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap" dir="ltr">
                          {rec.totalVerifiedM3.toFixed(1)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap" dir="ltr">
                          {formatUsd(rec.totalRevenueUsd)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap" dir="ltr">
                          {formatUsd(rec.totalSubcontractorCostUsd)}
                        </td>
                        <td
                          dir="ltr"
                          className={`py-2.5 px-3 text-right font-mono tabular-nums font-medium whitespace-nowrap ${rec.grossMarginUsd < 0 ? 'text-red-400' : 'text-emerald-400'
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
