import { useMemo, useState } from 'react';
import { BarChart3, Download, Printer } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { TenantWorkspaceData } from '../types/erp';
import { formatUsd } from '../utils/erpLogic';
import {
  ReportGranularity,
  SUPPORTED_CALENDAR_YEARS,
  SupportedCalendarYear,
  ToolScope,
  buildPeriodicReport,
} from '../utils/operationalTools';
import { useI18n } from '../i18n/I18nContext';

interface PeriodicReportsProps {
  workspace: TenantWorkspaceData;
  scope: ToolScope;
  onLogExport?: (resourceId: string) => void;
}

const GRANULARITY_OPTIONS: { key: ReportGranularity; label: string }[] = [
  { key: 'monthly', label: 'Monthly' },
  { key: 'quarterly', label: 'Quarterly' },
  { key: 'annual', label: 'Annual' },
];

export function PeriodicReports({ workspace, scope, onLogExport }: PeriodicReportsProps) {
  const { t } = useI18n();
  const [granularity, setGranularity] = useState<ReportGranularity>('monthly');
  const [year, setYear] = useState<SupportedCalendarYear>(2026);

  const rows = useMemo(
    () => buildPeriodicReport(workspace, scope, granularity, year),
    [workspace, scope, granularity, year],
  );

  const showClientRev = scope.role === 'vendor_admin' || scope.role === 'client_portal';
  const showSubCost = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const showMargin = scope.role === 'vendor_admin';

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

  const roleScopeNote =
    scope.role === 'vendor_admin'
      ? 'Full Prime Vendor rollup: volume, PoD, FRC, client revenue, subcontractor cost, and gross margin.'
      : scope.role === 'client_portal'
        ? 'Client-scoped rollup: subcontractor IDs, tanker plates, vendor costs, and internal margins are stripped.'
        : scope.role === 'subcontractor_portal'
          ? 'Subcontractor-scoped rollup: client IDs, LTA rates, and client AR invoices are stripped.'
          : scope.role === 'water_source_portal'
            ? 'Source-scoped filling & quality rollup: zero cross-party identifiers or financial figures.'
            : 'Beneficiary-scoped receipt rollup: zero subcontractor, source-owner, or financial figures.';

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
          <p className="text-xs text-slate-400 max-w-3xl">{t('tool.reports.subtitle')}</p>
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
                onClick={() => setGranularity(opt.key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                  granularity === opt.key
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
            onChange={(e) => setYear(Number(e.target.value) as SupportedCalendarYear)}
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
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {totals.tripCount}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {totals.deliveredM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³ total
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Verified / Confirmed Volume</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums">
            {totals.verifiedM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            PoD compliance: {totals.podPct.toFixed(1)}%
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">FRC Quality Pass Rate</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {totals.frcPct.toFixed(1)}%
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Target 0.2–0.5 mg/L</div>
        </div>
        {showMargin ? (
          <div className="p-4">
            <div className="text-xs text-slate-400">Gross Margin ({year})</div>
            <div
              className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${
                (totals.grossMarginUsd ?? 0) < 0 ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {formatUsd(totals.grossMarginUsd ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              Rev {formatUsd(totals.clientRevenueUsd ?? 0)} · Cost {formatUsd(totals.subcontractorCostUsd ?? 0)}
            </div>
          </div>
        ) : showClientRev ? (
          <div className="p-4">
            <div className="text-xs text-slate-400">Invoiced Total ({year})</div>
            <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
              {formatUsd(totals.clientRevenueUsd ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Client contract billing only</div>
          </div>
        ) : showSubCost ? (
          <div className="p-4">
            <div className="text-xs text-slate-400">Certified Payables ({year})</div>
            <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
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

      {/* Volume Chart */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-100">
            Delivered vs. Verified Volume (m³)
          </h3>
          <span className="text-[11px] font-mono text-slate-400">
            {rows.length} period bucket(s)
          </span>
        </div>
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={rows} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
              <XAxis dataKey="label" stroke="#94A3B8" fontSize={11} tickLine={false} />
              <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#0F172A',
                  borderColor: '#334155',
                  borderRadius: '6px',
                  fontSize: '12px',
                }}
              />
              <Legend wrapperStyle={{ fontSize: '12px' }} />
              <Bar dataKey="deliveredM3" name="Total Logged (m³)" fill="var(--brand-primary)" radius={[3, 3, 0, 0]} />
              <Bar dataKey="verifiedM3" name="Verified / Confirmed (m³)" fill="#16A34A" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Breakdown Table */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">Period Breakdown</h3>
          <span className="text-xs font-mono text-slate-400">{year} · {granularity}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-4">Period</th>
                <th className="py-2.5 px-3 text-right">Trips</th>
                <th className="py-2.5 px-3 text-right">Delivered (m³)</th>
                <th className="py-2.5 px-3 text-right">Verified (m³)</th>
                <th className="py-2.5 px-3 text-right">PoD %</th>
                <th className="py-2.5 px-3 text-right">FRC Pass %</th>
                {showClientRev && <th className="py-2.5 px-3 text-right">Client Revenue</th>}
                {showSubCost && <th className="py-2.5 px-3 text-right">Sub Cost</th>}
                {showMargin && <th className="py-2.5 px-4 text-right">Gross Margin</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {rows.map((r) => (
                <tr key={r.periodKey} className="hover:bg-slate-800/40">
                  <td className="py-2.5 px-4 font-medium text-slate-100 whitespace-nowrap">
                    {r.label}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {r.tripCount}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                    {r.deliveredM3.toFixed(1)}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-400">
                    {r.verifiedM3.toFixed(1)}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {r.tripCount > 0 ? `${r.podCompliancePct.toFixed(1)}%` : '—'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                    {r.frcMeasuredCount > 0 ? `${r.frcCompliancePct.toFixed(1)}%` : '—'}
                  </td>
                  {showClientRev && (
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                      {formatUsd(r.clientRevenueUsd ?? 0)}
                    </td>
                  )}
                  {showSubCost && (
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                      {formatUsd(r.subcontractorCostUsd ?? 0)}
                    </td>
                  )}
                  {showMargin && (
                    <td
                      className={`py-2.5 px-4 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
                        (r.grossMarginUsd ?? 0) < 0 ? 'text-red-400' : 'text-emerald-400'
                      }`}
                    >
                      {formatUsd(r.grossMarginUsd ?? 0)}
                      <span className="ml-1.5 text-[10px] opacity-80">
                        {(r.marginPct ?? 0).toFixed(1)}%
                      </span>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
