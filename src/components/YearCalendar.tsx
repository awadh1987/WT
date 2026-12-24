import { useMemo, useState } from 'react';
import { CalendarDays, ShieldAlert } from 'lucide-react';
import { TenantWorkspaceData } from '../types/erp';
import {
  SUPPORTED_CALENDAR_YEARS,
  SupportedCalendarYear,
  ToolScope,
  YemenCalendarDayCell,
  buildYemenYearCalendar,
} from '../utils/operationalTools';
import { useI18n } from '../i18n/I18nContext';

interface YearCalendarProps {
  workspace: TenantWorkspaceData;
  scope: ToolScope;
}

const WEEKDAY_HEADERS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function YearCalendar({ workspace, scope }: YearCalendarProps) {
  const { t } = useI18n();
  const [year, setYear] = useState<SupportedCalendarYear>(2026);
  const [selectedDay, setSelectedDay] = useState<YemenCalendarDayCell | null>(null);

  const cal = useMemo(
    () => buildYemenYearCalendar(year, workspace, scope),
    [year, workspace, scope],
  );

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
          <p className="text-xs text-slate-400 max-w-3xl">{t('tool.calendar.subtitle')}</p>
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
                setYear(y);
                setSelectedDay(null);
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
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {cal.totalDays}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {year === 2028 ? 'Leap year (Feb 29)' : 'Standard 365-day year'}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Workdays (Sun–Thu)</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {cal.totalWorkDays}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Yemen Weekends (Fri–Sat)</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-amber-300 tabular-nums">
            {cal.totalWeekends}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Logged Volume ({year})</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums">
            {cal.totalM3.toFixed(1)} m³
          </div>
          <div className="mt-1 text-[11px] text-slate-500">{cal.totalTrips} trip/delivery log(s)</div>
        </div>
      </section>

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

      {/* Selected Day Inspector */}
      {selectedDay && (
        <div className="border border-sky-800/70 rounded-lg bg-[#0F172A] p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                {selectedDay.isoDate} ({selectedDay.weekdayShort}) — W{selectedDay.isoWeek}
                {selectedDay.isYemenWeekend ? ' · Yemen Weekend' : ''}
                {selectedDay.holidayLabel ? ` · ${selectedDay.holidayLabel}` : ''}
              </h3>
              <p className="text-xs text-slate-400">
                {selectedDay.tripCount} record(s) · {selectedDay.deliveredM3.toFixed(1)} m³ logged
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSelectedDay(null)}
              className="px-2.5 py-1 text-xs text-slate-300 hover:text-white border border-slate-700 rounded"
            >
              Close
            </button>
          </div>
          {selectedDay.entries.length > 0 && (
            <div className="divide-y divide-slate-800 text-xs">
              {selectedDay.entries.map((e) => (
                <div key={e.rowId} className="py-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono font-medium text-slate-100">{e.waybillRef}</span>
                    <span className="ml-2 text-slate-400">{e.siteLabel}</span>
                  </div>
                  <div className="flex items-center gap-3 font-mono">
                    <span className="text-slate-200">{e.deliveredM3.toFixed(1)} m³</span>
                    {e.frcMgL !== undefined && (
                      <span className={e.frcInSpec === false ? 'text-amber-400' : 'text-emerald-400'}>
                        FRC {e.frcMgL.toFixed(2)}
                      </span>
                    )}
                    <span className="capitalize text-slate-400">{e.status.replace(/_/g, ' ')}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 12-Month Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {cal.months.map((month) => (
          <div
            key={`${year}-${month.monthIndex}`}
            className="border border-slate-800 rounded-lg bg-[#0F172A] p-3.5 space-y-2.5"
          >
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">{month.monthName}</h3>
              <span className="text-[11px] font-mono text-slate-400">
                {month.totalTrips > 0 ? `${month.totalTrips} · ${month.totalM3.toFixed(1)}m³` : `${month.workDaysCount} work`}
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
                  'bg-[#0B1120] text-slate-300 border-slate-800/80 hover:border-slate-600';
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
                    onClick={() => setSelectedDay(day)}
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
  );
}
