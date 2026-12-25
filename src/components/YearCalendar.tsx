import { useMemo, useState } from 'react';
import { CalendarDays, FileEdit, History, Plus, RotateCcw, ShieldAlert, Trash2 } from 'lucide-react';
import { DailyDelivery, TenantWorkspaceData } from '../types/erp';
import {
  SUPPORTED_CALENDAR_YEARS,
  SupportedCalendarYear,
  ToolScope,
  YemenCalendarDayCell,
  buildYemenYearCalendar,
} from '../utils/operationalTools';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { ChartMetricUnit, sanitizeBidiText } from '../utils/chartActionState';
import { ChartActionShell } from './ui/ChartActionShell';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';
import {
  AmendFieldSpec,
  RowAmendModal,
  RowHistoryModal,
  RowSoftDeleteModal,
  restoreWorkbookEntityRequest,
} from './ui/RowAuditActionModals';

interface YearCalendarProps {
  workspace: TenantWorkspaceData;
  scope: ToolScope;
  onUpsertDelivery?: (payload: Omit<DailyDelivery, 'id'>) => void;
  onAmendDelivery?: (deliveryId: number, patch: Record<string, string | number | boolean>) => void;
  onSoftDeleteDelivery?: (deliveryId: number, reason: string) => void;
  onRestoreDelivery?: (deliveryId: number) => void;
}

const WEEKDAY_HEADERS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function YearCalendar({
  workspace,
  scope,
  onUpsertDelivery,
  onAmendDelivery,
  onSoftDeleteDelivery,
  onRestoreDelivery,
}: YearCalendarProps) {
  const { t } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const [year, setYear] = useState<SupportedCalendarYear>(2026);
  const [metricUnit, setMetricUnit] = useState<ChartMetricUnit>('m3');
  const [selectedDay, setSelectedDay] = useState<YemenCalendarDayCell | null>(null);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<number | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);
  const [draftLiters, setDraftLiters] = useState<Record<number, number>>({});
  const [newEntryFacilityId, setNewEntryFacilityId] = useState<number>(
    workspace.facilities[0]?.id ?? 1,
  );
  const [newEntryLiters, setNewEntryLiters] = useState<string>('');
  const [bannerText, setBannerText] = useState<string | null>(null);
  const [bannerTone, setBannerTone] = useState<'info' | 'warning' | 'error'>('info');

  const [amendTarget, setAmendTarget] = useState<DailyDelivery | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DailyDelivery | null>(null);
  const [historyTarget, setHistoryTarget] = useState<DailyDelivery | null>(null);

  const canEdit = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const canAmend =
    scope.role === 'vendor_admin' ||
    scope.role === 'client_portal' ||
    scope.role === 'subcontractor_portal';
  const canDelete = scope.role === 'vendor_admin';

  const cal = useMemo(
    () => buildYemenYearCalendar(year, workspace, scope),
    [year, workspace, scope],
  );

  const dayDeliveries = useMemo(() => {
    if (!selectedDay) return [];
    const facMap = new Map(workspace.facilities.map((f) => [f.id, f]));
    return workspace.deliveries.filter((d) => {
      if (d.deliveryDate !== selectedDay.isoDate) return false;
      if (!showDeleted && d.deletedAt) return false;
      const fac = facMap.get(d.facilityId);
      if (scope.clientId && (d.clientId ?? fac?.clientId) !== scope.clientId) return false;
      if (scope.subcontractorId && d.subcontractorId !== scope.subcontractorId) return false;
      return true;
    });
  }, [selectedDay, workspace.deliveries, workspace.facilities, scope.clientId, scope.subcontractorId, showDeleted]);

  const deletedCount = useMemo(
    () => workspace.deliveries.filter((d) => Boolean(d.deletedAt) && d.deliveryDate.startsWith(`${year}-`)).length,
    [workspace.deliveries, year],
  );

  const activeDelivery = useMemo(
    () =>
      dayDeliveries.find((d) => d.id === selectedDeliveryId) ?? dayDeliveries[0] ?? null,
    [dayDeliveries, selectedDeliveryId],
  );

  const hasNewDraft = Boolean(selectedDay && newEntryLiters.trim() && Number(newEntryLiters) > 0);
  const dirtyCount = Object.keys(draftLiters).length + (hasNewDraft ? 1 : 0);

  async function handleSaveDrafts() {
    if (dirtyCount === 0 || !onUpsertDelivery) return;
    setIsMutating(true);
    try {
      await runWithFeedback(
        async () => {
          for (const [idStr, qty] of Object.entries(draftLiters)) {
            const target = workspace.deliveries.find((d) => d.id === Number(idStr));
            if (!target) continue;
            const { id: _ignoreId, ...rest } = target;
            onUpsertDelivery({
              ...rest,
              qtyLiters: qty,
              deliveredM3: Math.round((qty / 1000) * 1000) / 1000,
            });
          }
          if (hasNewDraft && selectedDay) {
            const fac = workspace.facilities.find((f) => f.id === newEntryFacilityId) ?? workspace.facilities[0];
            const liters = Math.max(0, Math.round(Number(newEntryLiters)));
            if (fac && liters > 0) {
              onUpsertDelivery({
                clientId: fac.clientId,
                contractId: fac.contractId,
                facilityId: fac.id,
                subcontractorId: scope.subcontractorId ?? workspace.subcontractors[0]?.subcontractorId,
                deliveryDate: selectedDay.isoDate,
                qtyLiters: liters,
                deliveredM3: Math.round((liters / 1000) * 1000) / 1000,
                waybillNo: `WB-${selectedDay.isoDate.replace(/-/g, '').slice(2)}-${fac.id}`,
                truckPlate: 'TBD',
                driverName: 'Assigned Driver',
                frcMgL: 0.4,
                tankerClean: true,
                podSigned: false,
                status: 'Pending',
              });
            }
          }
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Saved ${dirtyCount} calendar change(s)`,
        },
      );
      setDraftLiters({});
      setNewEntryLiters('');
      setIsEditing(false);
      setBannerTone('info');
      setBannerText(`Saved ${dirtyCount} calendar delivery change(s)`);
    } catch (err) {
      setBannerTone('error');
      setBannerText(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setIsMutating(false);
    }
  }

  function handleCancelDrafts() {
    setDraftLiters({});
    setNewEntryLiters('');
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

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1 text-start">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <CalendarDays className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
            <span className="dir-ltr">{scope.role}</span>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {t('tool.calendar.title')} — {year}
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl">
            {sanitizeBidiText(t('tool.calendar.subtitle'))}
          </p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <WorkbookFieldBadge kind="auto_calculated" extra={`· ${cal.totalTrips} Trip(s) Logged in ${year}`} />
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-emerald-700/60 bg-emerald-950/45 text-emerald-300 text-[10px] font-medium">
              Delivery Logged (Auto)
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-700/60 bg-amber-950/45 text-amber-300 text-[10px] font-medium">
              Weekend (Fri–Sat)
            </span>
          </div>
        </div>

        <div
          role="group"
          aria-label="Select calendar year"
          className="flex items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg"
        >
          {SUPPORTED_CALENDAR_YEARS.map((y) => (
            <button
              key={y}
              type="button"
              aria-pressed={year === y}
              onClick={() => {
                if (dirtyCount > 0) {
                  setBannerTone('warning');
                  setBannerText(t('chart.unsavedGuard'));
                  return;
                }
                setYear(y);
                setSelectedDay(null);
                setSelectedDeliveryId(null);
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                year === y ? 'text-white' : 'text-slate-300 hover:text-white'
              }`}
              style={year === y ? { backgroundColor: 'var(--brand-primary)' } : undefined}
            >
              {y}
            </button>
          ))}
        </div>
      </div>

      {/* Year Summary Strip */}
      <section
        aria-label="Year calendar totals"
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <div className="p-4">
          <div className="text-xs text-slate-400">Calendar Days</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
            {cal.totalDays}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {year === 2028 ? 'Leap year (Feb 29)' : 'Standard 365-day year'}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Workdays (Sun–Thu)</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
            {cal.totalWorkDays}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Yemen Weekends (Fri–Sat)</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-amber-300 tabular-nums" dir="ltr">
            {cal.totalWeekends}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Logged Volume ({year})</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums" dir="ltr">
            <FormulaTooltip
              workbook="Client v9"
              cellRef="Year Calendar!Q4"
              formula='=COUNTIF(&#39;Daily Delivery Log&#39;!I27:NI27,">0")&" Trip(s) Logged in "&$B$4'
              inputsSummary={`${cal.totalTrips} active log(s) · ${Math.round(cal.totalM3 * 1000).toLocaleString('en-US')} L (${cal.totalM3.toFixed(1)} m³) in ${year}`}
            >
              <span>
                {metricUnit === 'L'
                  ? `${Math.round(cal.totalM3 * 1000).toLocaleString('en-US')} L`
                  : `${cal.totalM3.toFixed(1)} m³`}
              </span>
            </FormulaTooltip>
          </div>
          <div className="mt-1 text-[11px] text-slate-500">{cal.totalTrips} trip/delivery log(s)</div>
        </div>
      </section>

      {/* 12-Month Calendar Matrix wrapped in ChartActionShell */}
      <ChartActionShell
        id="year-calendar-matrix"
        title={`${t('tool.calendar.title')} (${year})`}
        subtitle={t('chart.clickPointHint')}
        badge={`${cal.totalTrips} trips`}
        canEdit={canEdit}
        canAmend={canAmend}
        canDelete={canDelete}
        isEditing={isEditing}
        onToggleEdit={() => setIsEditing((v) => !v)}
        dirtyCount={dirtyCount}
        isMutating={isMutating}
        onSave={handleSaveDrafts}
        onCancel={handleCancelDrafts}
        metricUnit={metricUnit}
        supportedUnits={['m3', 'L']}
        onChangeMetricUnit={setMetricUnit}
        onResetScope={() => {
          setYear(2026);
          setMetricUnit('m3');
          setSelectedDay(null);
          setSelectedDeliveryId(null);
        }}
        selectedLabel={
          selectedDay
            ? `${selectedDay.isoDate} (${selectedDay.weekdayShort}) · W${selectedDay.isoWeek}`
            : null
        }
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
        inspectorOpen={Boolean(selectedDay)}
        onDismissInspector={() => {
          setSelectedDay(null);
          setSelectedDeliveryId(null);
          setNewEntryLiters('');
        }}
        inspectorContent={
          selectedDay && (
            <div className="space-y-3 text-xs">
              <div className="text-slate-400">
                {selectedDay.isYemenWeekend ? 'Yemen Weekend (Fri–Sat) · ' : 'Workday · '}
                {selectedDay.holidayLabel ? `${selectedDay.holidayLabel} · ` : ''}
                {dayDeliveries.length} record(s)
              </div>

              {dayDeliveries.length > 0 ? (
                <div className="divide-y divide-slate-800">
                  {dayDeliveries.map((del) => {
                    const fac = workspace.facilities.find((f) => f.id === del.facilityId);
                    const isDel = Boolean(del.deletedAt);
                    const isSelected = activeDelivery?.id === del.id;
                    const draftVal = draftLiters[del.id] ?? del.qtyLiters;
                    return (
                      <div
                        key={del.id}
                        onClick={() => setSelectedDeliveryId(del.id)}
                        className={`py-2 px-2 rounded flex flex-wrap items-center justify-between gap-2 cursor-pointer ${
                          isSelected ? 'bg-sky-950/40 border border-sky-800/60' : 'hover:bg-slate-800/40'
                        } ${isDel ? 'opacity-60 line-through' : ''}`}
                      >
                        <div>
                          <span className="font-mono font-medium text-slate-100">{del.waybillNo || `DL-${del.id}`}</span>
                          <span className="mx-2 text-slate-400">{fac?.name ?? `Facility #${del.facilityId}`}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          {isEditing && canEdit && !isDel ? (
                            <input
                              type="number"
                              min={0}
                              step={500}
                              dir="ltr"
                              aria-label={`Edit liters for ${del.waybillNo || del.deliveryDate}`}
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
                            <span className="font-mono tabular-nums text-slate-200" dir="ltr">
                              {metricUnit === 'L'
                                ? `${del.qtyLiters.toLocaleString('en-US')} L`
                                : `${(del.qtyLiters / 1000).toFixed(1)} m³`}
                            </span>
                          )}
                          <span className="text-[11px] text-slate-400">{del.status}</span>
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
              ) : (
                <div className="text-slate-400">{sanitizeBidiText(t('chart.noMatchingDeliveries'))}</div>
              )}

              {/* Quick Add Delivery on Selected Day when Edit Mode is active */}
              {isEditing && canEdit && workspace.facilities.length > 0 && (
                <div className="pt-2 border-t border-slate-800 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 text-slate-300 font-medium">
                    <Plus className="w-3.5 h-3.5 text-sky-400" />
                    Log on {selectedDay.isoDate}:
                  </span>
                  <select
                    aria-label="Facility for new delivery"
                    value={newEntryFacilityId}
                    onChange={(e) => setNewEntryFacilityId(Number(e.target.value))}
                    className="px-2 py-1 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
                  >
                    {workspace.facilities.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    dir="ltr"
                    placeholder="Liters (e.g. 20000)"
                    value={newEntryLiters}
                    onChange={(e) => setNewEntryLiters(e.target.value)}
                    className="w-36 px-2 py-1 rounded bg-[#0F172A] border border-slate-700 text-slate-100 font-mono"
                  />
                </div>
              )}
            </div>
          )
        }
      >
        <div className="space-y-4">
          {/* Legend */}
          <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-300">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-amber-950/70 border border-amber-700/60" />
              Yemen Weekend (Fri–Sat)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-sky-900/70 border border-sky-500/70" />
              Delivery Logged
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-emerald-900/60 border border-emerald-500/70" />
              National Observance
            </span>
            <span className="inline-flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
              FRC Alert on Date
            </span>
          </div>

          {/* 12-Month Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {cal.months.map((month) => (
              <div
                key={`${year}-${month.monthIndex}`}
                className="border border-slate-800 rounded-lg bg-[#0B1120] p-3.5 space-y-2.5"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <h4 className="text-sm font-semibold text-slate-100">{month.monthName}</h4>
                  <span className="text-[11px] font-mono text-slate-400" dir="ltr">
                    {month.totalTrips > 0
                      ? metricUnit === 'L'
                        ? `${month.totalTrips} · ${Math.round(month.totalM3 * 1000).toLocaleString('en-US')} L`
                        : `${month.totalTrips} · ${month.totalM3.toFixed(1)} m³`
                      : `${month.workDaysCount} work`}
                  </span>
                </div>

                <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-medium">
                  {WEEKDAY_HEADERS.map((wd, idx) => (
                    <div
                      key={wd}
                      className={idx === 5 || idx === 6 ? 'text-amber-400/90' : 'text-slate-400'}
                    >
                      {wd}
                    </div>
                  ))}
                </div>

                <div className="grid grid-cols-7 gap-1">
                  {Array.from({ length: month.leadingEmptySlots }).map((_, idx) => (
                    <div key={`empty-${idx}`} className="h-7" />
                  ))}
                  {month.days.map((day) => {
                    const isSelected = selectedDay?.isoDate === day.isoDate;
                    let cellStyle =
                      'bg-[#0F172A] text-slate-300 border-slate-800/80 hover:border-slate-600';
                    if (day.isYemenWeekend) {
                      cellStyle =
                        'bg-amber-950/55 text-amber-200 border-amber-800/50 hover:border-amber-500';
                    }
                    if (day.holidayLabel) {
                      cellStyle =
                        'bg-emerald-950/60 text-emerald-200 border-emerald-700/60 hover:border-emerald-400';
                    }
                    if (day.tripCount > 0) {
                      cellStyle =
                        'bg-sky-900/75 text-white border-sky-500/80 hover:border-sky-300 font-semibold';
                    }
                    return (
                      <button
                        key={day.isoDate}
                        type="button"
                        aria-label={`${day.isoDate}${day.isYemenWeekend ? ' Yemen weekend' : ''}${
                          day.tripCount > 0 ? ` ${day.tripCount} deliveries` : ''
                        }`}
                        title={
                          [
                            day.isoDate,
                            day.isYemenWeekend ? 'Yemen Weekend' : 'Workday',
                            day.holidayLabel,
                            day.tripCount > 0 ? `${day.tripCount} trips (${day.deliveredM3.toFixed(1)} m³)` : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        }
                        onClick={() => {
                          setSelectedDay(day);
                          setSelectedDeliveryId(null);
                        }}
                        className={`relative h-7 text-[11px] font-mono rounded border transition-colors ${cellStyle} ${
                          isSelected ? 'ring-2 ring-[#1E8FBC]' : ''
                        }`}
                      >
                        {day.dayOfMonth}
                        {day.hasFrcAlert && (
                          <span
                            className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-amber-400"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </ChartActionShell>

      {/* Audited Modals */}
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
            onSoftDeleteDelivery?.(deleteTarget.id, 'Soft-deleted from Year Calendar');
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
