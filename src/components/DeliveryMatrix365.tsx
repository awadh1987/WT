import { FormEvent, useMemo, useState } from 'react';
import { Check, FileSpreadsheet, Plus, X } from 'lucide-react';
import { DailyDelivery, DeliveryStatus, HealthFacility, PortalRole, TenantWorkspaceData } from '../types/erp';
import { build365DayCalendar } from '../utils/erpLogic';
import { ExcelRoundTripModal } from './ExcelRoundTripModal';

interface DeliveryMatrix365Props {
  workspace: TenantWorkspaceData;
  facilities: HealthFacility[];
  deliveries: DailyDelivery[];
  role: PortalRole;
  isWriteBlocked: boolean;
  onUpsertDelivery: (payload: Omit<DailyDelivery, 'id'>) => void;
  onImportDeliveries: (payloads: Omit<DailyDelivery, 'id'>[]) => void;
  onVerifyDelivery: (deliveryId: number, status: DeliveryStatus, remarks?: string) => void;
}

const MONTH_FILTERS = [
  { key: 'all', label: 'Full 365 Days' },
  { key: '0', label: 'Jan' },
  { key: '1', label: 'Feb' },
  { key: '2', label: 'Mar' },
  { key: '3', label: 'Apr' },
  { key: '4', label: 'May' },
  { key: '5', label: 'Jun' },
  { key: '6', label: 'Jul' },
  { key: '7', label: 'Aug' },
  { key: '8', label: 'Sep' },
  { key: '9', label: 'Oct' },
  { key: '10', label: 'Nov' },
  { key: '11', label: 'Dec' },
];

export function DeliveryMatrix365({
  workspace,
  facilities,
  deliveries,
  role,
  isWriteBlocked,
  onUpsertDelivery,
  onImportDeliveries,
  onVerifyDelivery,
}: DeliveryMatrix365Props) {
  const calendar = useMemo(() => build365DayCalendar(2026), []);
  // Default to Feb so seeded Verified/Pending/Rejected cells are immediately visible on first paint
  const [monthFilter, setMonthFilter] = useState<string>('1');
  const [editingCell, setEditingCell] = useState<{ facilityId: number; isoDate: string } | null>(null);
  const [inlineLiters, setInlineLiters] = useState('');
  const [showLogModal, setShowLogModal] = useState(false);
  const [showExcelModal, setShowExcelModal] = useState(false);

  // Waybill / FRC new entry form state
  const [logFacilityId, setLogFacilityId] = useState<number>(facilities[0]?.id ?? 1);
  const [logDate, setLogDate] = useState('2026-02-12');
  const [logLiters, setLogLiters] = useState('25000');
  const [logWaybill, setLogWaybill] = useState('WB-26-0212');
  const [logPlate, setLogPlate] = useState('ADN-4421');
  const [logDriver, setLogDriver] = useState('Saleh Naji');
  const [logFrc, setLogFrc] = useState('0.45');
  const [logClean, setLogClean] = useState(true);
  const [logError, setLogError] = useState<string | null>(null);

  const canEditDeliveries = role === 'wac_admin' || role === 'subcontractor';
  const canVerifyDeliveries = role === 'wac_admin' || role === 'client_who';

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
    for (const d of deliveries) {
      map.set(`${d.facilityId}|${d.deliveryDate}`, d);
    }
    return map;
  }, [deliveries]);

  function startInlineEdit(facilityId: number, isoDate: string, existing?: DailyDelivery) {
    if (!canEditDeliveries) return;
    setEditingCell({ facilityId, isoDate });
    setInlineLiters(existing ? String(existing.qtyLiters) : '');
  }

  function commitInlineEdit(facilityId: number, isoDate: string, existing?: DailyDelivery) {
    setEditingCell(null);
    const parsed = Number(inlineLiters);
    if (!Number.isFinite(parsed) || parsed < 0 || inlineLiters.trim() === '') return;
    onUpsertDelivery({
      facilityId,
      deliveryDate: isoDate,
      qtyLiters: Math.round(parsed),
      waybillNo: existing?.waybillNo || `WB-${isoDate.replace(/-/g, '')}-${facilityId}`,
      truckPlate: existing?.truckPlate || 'ADN-4421',
      driverName: existing?.driverName || 'Assigned Driver',
      frcMgL: existing?.frcMgL ?? 0.45,
      tankerClean: existing?.tankerClean ?? true,
      status: existing?.status ?? 'Pending',
      remarks: existing?.remarks,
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
    if (frc !== null && (frc < 0 || frc > 5)) {
      setLogError('FRC chlorine reading must be between 0.0 and 5.0 mg/L.');
      return;
    }
    onUpsertDelivery({
      facilityId: logFacilityId,
      deliveryDate: logDate,
      qtyLiters: Math.round(liters),
      waybillNo: logWaybill.trim() || `WB-${logDate}`,
      truckPlate: logPlate.trim() || 'TBD',
      driverName: logDriver.trim() || 'TBD',
      frcMgL: frc,
      tankerClean: logClean,
      status: 'Pending',
    });
    setShowLogModal(false);
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            365-Day Water Delivery Matrix &amp; Compliance Log
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Grouped Month, ISO Week (W1–W53), and Yemen weekend shading (Fri–Sat).{' '}
            {canEditDeliveries
              ? 'Click any day cell to edit delivered liters inline.'
              : 'Review daily deliveries and verify or reject Waybill/FRC entries below.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowExcelModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md whitespace-nowrap"
          >
            <FileSpreadsheet className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
            Excel (.xlsx)
          </button>
          {canEditDeliveries && (
            <button
              type="button"
              onClick={() => setShowLogModal(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              Log Delivery &amp; Waybill
            </button>
          )}
        </div>
      </div>

      {/* Month Scope Selector + Legend */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Filter 365-day calendar by month"
          className="flex flex-wrap items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg"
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
              {m.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-emerald-900/90 border border-emerald-600/70 inline-block" />
            Delivered (qty &gt; 0)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-amber-950/60 border border-amber-700/50 inline-block" />
            Fri–Sat Yemen Weekend
          </span>
        </div>
      </div>

      {/* Horizontal Scrollable 365-Day Grid */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="border-collapse text-xs w-max min-w-full">
            <thead>
              {/* Row 1: Grouped Month Headers */}
              <tr className="bg-slate-900/80 border-b border-slate-800 text-slate-300">
                <th
                  rowSpan={4}
                  className="sticky left-0 z-10 bg-slate-900 px-4 py-2 text-left font-semibold border-r border-slate-800 min-w-[210px]"
                >
                  Health Facility
                </th>
                <th
                  rowSpan={4}
                  className="px-3 py-2 text-right font-semibold border-r border-slate-800 min-w-[90px]"
                >
                  Visible m³
                </th>
                {visibleMonths.map((span) => (
                  <th
                    key={span.monthIndex}
                    colSpan={span.count}
                    className="px-2 py-1.5 text-center font-semibold border-r border-slate-800"
                  >
                    {span.label}
                  </th>
                ))}
              </tr>

              {/* Row 2: ISO Week (W1-W53) */}
              <tr className="bg-slate-900/60 border-b border-slate-800/80 text-slate-500 font-mono">
                {visibleDays.map((day) => (
                  <th
                    key={`wk-${day.isoDate}`}
                    className={`px-1 py-1 text-center font-normal border-r border-slate-800/60 min-w-[54px] ${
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
                    className={`px-1 py-1 text-center font-medium border-r border-slate-800/60 ${
                      day.isYemenWeekend ? 'bg-amber-950/35 text-amber-300' : ''
                    }`}
                  >
                    {day.dayOfMonth}
                  </th>
                ))}
              </tr>

              {/* Row 4: Weekday (Fri-Sat shaded as Yemen Weekend) */}
              <tr className="bg-slate-900/40 border-b border-slate-800 text-slate-400">
                {visibleDays.map((day) => (
                  <th
                    key={`dow-${day.isoDate}`}
                    className={`px-1 py-1 text-center font-normal border-r border-slate-800/60 ${
                      day.isYemenWeekend ? 'bg-amber-950/45 text-amber-300 font-medium' : ''
                    }`}
                  >
                    {day.weekdayShort}
                  </th>
                ))}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-800/80">
              {facilities.map((fac) => {
                const visibleSumLiters = visibleDays.reduce((acc, day) => {
                  const del = deliveryLookup.get(`${fac.id}|${day.isoDate}`);
                  return acc + (del ? del.qtyLiters : 0);
                }, 0);

                return (
                  <tr key={fac.id} className="hover:bg-slate-800/25">
                    <td className="sticky left-0 z-10 bg-[#0F172A] px-4 py-2.5 border-r border-slate-800 font-medium text-slate-100">
                      <div className="truncate max-w-[195px]" title={fac.name}>
                        {fac.name}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono">{fac.destination}</div>
                    </td>

                    <td className="px-3 py-2.5 text-right border-r border-slate-800 font-mono tabular-nums text-slate-200 font-semibold">
                      {(visibleSumLiters / 1000).toFixed(1)}
                    </td>

                    {visibleDays.map((day) => {
                      const entry = deliveryLookup.get(`${fac.id}|${day.isoDate}`);
                      const isEditing =
                        editingCell?.facilityId === fac.id && editingCell?.isoDate === day.isoDate;
                      const hasQty = Boolean(entry && entry.qtyLiters > 0);

                      return (
                        <td
                          key={`${fac.id}-${day.isoDate}`}
                          className={`p-0.5 text-center border-r border-slate-800/60 font-mono tabular-nums ${
                            hasQty
                              ? entry?.status === 'Rejected'
                                ? 'bg-red-950/55 text-red-300'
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
                                if (e.key === 'Enter') commitInlineEdit(fac.id, day.isoDate, entry);
                                if (e.key === 'Escape') setEditingCell(null);
                              }}
                              className="w-14 px-1 py-1 text-center text-xs bg-[#0B1120] border border-[#1E8FBC] rounded text-white focus:outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              disabled={!canEditDeliveries}
                              title={
                                entry
                                  ? `${entry.qtyLiters.toLocaleString()} L · ${entry.waybillNo} · ${entry.status}`
                                  : `Day ${day.dayIndex} (${day.isoDate})`
                              }
                              onClick={() => startInlineEdit(fac.id, day.isoDate, entry)}
                              className={`w-full py-1.5 px-1 rounded text-[11px] ${
                                canEditDeliveries ? 'hover:bg-slate-700/40 cursor-pointer' : 'cursor-default'
                              }`}
                            >
                              {hasQty ? `${(entry!.qtyLiters / 1000).toFixed(0)}k` : '—'}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Waybill / FRC Compliance & WHO Verification Ledger */}
      <section aria-labelledby="waybill-log-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 id="waybill-log-heading" className="text-base font-semibold text-slate-100">
            Waybill / DN &amp; FRC Chlorine Compliance Log
          </h3>
          <span className="text-xs font-mono text-slate-400">
            {deliveries.length} recorded deliveries · WHO target FRC: 0.2–0.5 mg/L
          </span>
        </div>

        <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Date</th>
                  <th className="py-2.5 px-4">Facility</th>
                  <th className="py-2.5 px-4 text-right">Volume (L)</th>
                  <th className="py-2.5 px-4">Waybill / DN</th>
                  <th className="py-2.5 px-4">Tanker &amp; Driver</th>
                  <th className="py-2.5 px-4 text-right">FRC (mg/L)</th>
                  <th className="py-2.5 px-4">Hygiene</th>
                  <th className="py-2.5 px-4">WHO Status</th>
                  {canVerifyDeliveries && <th className="py-2.5 px-4 text-right">Verification</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {[...deliveries]
                  .sort((a, b) => b.deliveryDate.localeCompare(a.deliveryDate))
                  .map((del) => {
                    const fac = facilities.find((f) => f.id === del.facilityId);
                    const lowFrc = del.frcMgL !== null && del.frcMgL < 0.2;
                    return (
                      <tr key={del.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {del.deliveryDate}
                        </td>
                        <td className="py-2.5 px-4 text-slate-100 font-medium">
                          {fac?.name ?? `Facility #${del.facilityId}`}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-100">
                          {del.qtyLiters.toLocaleString('en-US')}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-slate-300 whitespace-nowrap">
                          {del.waybillNo}
                        </td>
                        <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">
                          {del.truckPlate} · {del.driverName}
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right font-mono tabular-nums ${
                            lowFrc ? 'text-red-400 font-semibold' : 'text-slate-200'
                          }`}
                        >
                          {del.frcMgL !== null ? del.frcMgL.toFixed(2) : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-slate-300">
                          {del.tankerClean ? 'Clean' : 'Flagged'}
                        </td>
                        <td className="py-2.5 px-4 font-medium whitespace-nowrap">
                          <span
                            className={
                              del.status === 'Verified'
                                ? 'text-emerald-400'
                                : del.status === 'Rejected'
                                ? 'text-red-400'
                                : 'text-amber-400'
                            }
                          >
                            {del.status}
                          </span>
                        </td>
                        {canVerifyDeliveries && (
                          <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-2">
                            {del.status !== 'Verified' && (
                              <button
                                type="button"
                                onClick={() => onVerifyDelivery(del.id, 'Verified')}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900/60 border border-emerald-800/70 rounded"
                              >
                                <Check className="w-3 h-3" aria-hidden="true" />
                                Verify
                              </button>
                            )}
                            {del.status !== 'Rejected' && (
                              <button
                                type="button"
                                onClick={() =>
                                  onVerifyDelivery(del.id, 'Rejected', 'Rejected during WHO audit')
                                }
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-red-300 bg-red-950/50 hover:bg-red-900/50 border border-red-800/60 rounded"
                              >
                                <X className="w-3 h-3" aria-hidden="true" />
                                Reject
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Log Delivery Modal */}
      {showLogModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="log-delivery-title"
          className="fixed inset-0 z-40 bg-black/70 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg border border-slate-700 rounded-lg bg-[#0F172A] p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h3 id="log-delivery-title" className="text-base font-semibold text-slate-50">
                Log Daily Water Delivery &amp; Waybill
              </h3>
              <button
                type="button"
                aria-label="Close delivery modal"
                onClick={() => setShowLogModal(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleLogSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="dl-fac" className="block text-xs font-medium text-slate-300">
                  Health Facility
                </label>
                <select
                  id="dl-fac"
                  value={logFacilityId}
                  onChange={(e) => setLogFacilityId(Number(e.target.value))}
                  className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                >
                  {facilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.destination})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dl-date" className="block text-xs font-medium text-slate-300">
                    Delivery Date
                  </label>
                  <input
                    id="dl-date"
                    type="date"
                    value={logDate}
                    onChange={(e) => setLogDate(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="dl-liters" className="block text-xs font-medium text-slate-300">
                    Quantity (Liters)
                  </label>
                  <input
                    id="dl-liters"
                    type="number"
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
                    Waybill / DN No.
                  </label>
                  <input
                    id="dl-wb"
                    type="text"
                    value={logWaybill}
                    onChange={(e) => setLogWaybill(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="dl-frc" className="block text-xs font-medium text-slate-300">
                    FRC Chlorine (mg/L)
                  </label>
                  <input
                    id="dl-frc"
                    type="number"
                    step="0.05"
                    min={0}
                    max={5}
                    value={logFrc}
                    onChange={(e) => setLogFrc(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="dl-plate" className="block text-xs font-medium text-slate-300">
                    Truck Plate
                  </label>
                  <input
                    id="dl-plate"
                    type="text"
                    value={logPlate}
                    onChange={(e) => setLogPlate(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="dl-driver" className="block text-xs font-medium text-slate-300">
                    Driver Name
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

              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={logClean}
                  onChange={(e) => setLogClean(e.target.checked)}
                />
                Tanker passed WASH cleanliness inspection
              </label>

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
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-medium text-white rounded-md"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  Save Delivery
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {showExcelModal && (
        <ExcelRoundTripModal
          workspace={workspace}
          role={role}
          isWriteBlocked={isWriteBlocked}
          onImportDeliveries={onImportDeliveries}
          onClose={() => setShowExcelModal(false)}
        />
      )}
    </div>
  );
}
