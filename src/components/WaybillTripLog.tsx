import { useMemo, useState } from 'react';
import { CheckCircle2, ClipboardList, Download, Search, ShieldAlert, XCircle } from 'lucide-react';
import { TenantWorkspaceData } from '../types/erp';
import { ToolScope, buildWaybillTripLog } from '../utils/operationalTools';
import { useI18n } from '../i18n/I18nContext';

interface WaybillTripLogProps {
  workspace: TenantWorkspaceData;
  scope: ToolScope;
  onLogExport?: (resourceId: string) => void;
}

export function WaybillTripLog({ workspace, scope, onLogExport }: WaybillTripLogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'verified' | 'pending' | 'rejected' | 'frc_alert'>('all');

  const allRows = useMemo(() => buildWaybillTripLog(workspace, scope), [workspace, scope]);

  const showClientCol = scope.role === 'vendor_admin' || scope.role === 'client_portal';
  const showTruckCol = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const showVendorCol = scope.role === 'vendor_admin';
  const showSourceCol =
    scope.role === 'vendor_admin' ||
    scope.role === 'subcontractor_portal' ||
    scope.role === 'water_source_portal';
  const showSealIds =
    scope.role === 'vendor_admin' ||
    scope.role === 'subcontractor_portal' ||
    scope.role === 'water_source_portal' ||
    scope.role === 'beneficiary_portal';

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRows.filter((r) => {
      if (statusFilter === 'verified' && r.status !== 'verified' && r.status !== 'confirmed') {
        return false;
      }
      if (
        statusFilter === 'pending' &&
        (r.status === 'verified' || r.status === 'confirmed' || r.status === 'rejected')
      ) {
        return false;
      }
      if (statusFilter === 'rejected' && r.status !== 'rejected') return false;
      if (statusFilter === 'frc_alert' && r.frcInSpec !== false) return false;
      if (!q) return true;
      return (
        r.waybillRef.toLowerCase().includes(q) ||
        r.siteLabel.toLowerCase().includes(q) ||
        (r.plateNo ?? '').toLowerCase().includes(q) ||
        (r.sourceCode ?? '').toLowerCase().includes(q) ||
        (r.clientCode ?? '').toLowerCase().includes(q) ||
        (r.subcontractorCode ?? '').toLowerCase().includes(q) ||
        r.date.includes(q)
      );
    });
  }, [allRows, query, statusFilter]);

  const counts = useMemo(
    () => ({
      total: allRows.length,
      signed: allRows.filter((r) => r.podSigned).length,
      frcAlerts: allRows.filter((r) => r.frcInSpec === false).length,
      sealIssues: allRows.filter((r) => r.sealsIntact === false).length,
    }),
    [allRows],
  );

  function handleExportCsv() {
    const headers = [
      'Date',
      'Waybill_Ref',
      ...(showClientCol ? ['Client'] : []),
      'Site',
      ...(showVendorCol ? ['Subcontractor'] : []),
      ...(showSourceCol ? ['Source_Code'] : []),
      ...(showTruckCol ? ['Plate_No'] : []),
      'Volume_m3',
      'FRC_mg_L',
      'Turbidity_NTU',
      ...(showSealIds ? ['Top_Hatch_Seal', 'Valve_Seal'] : []),
      'PoD_Signed',
      'Status',
    ];
    const lines = filtered.map((r) => [
      r.date,
      `"${r.waybillRef}"`,
      ...(showClientCol ? [`"${r.clientCode ?? ''}"`] : []),
      `"${r.siteLabel}"`,
      ...(showVendorCol ? [`"${r.subcontractorCode ?? ''}"`] : []),
      ...(showSourceCol ? [`"${r.sourceCode ?? ''}"`] : []),
      ...(showTruckCol ? [`"${r.plateNo ?? ''}"`] : []),
      r.deliveredM3.toFixed(2),
      r.frcMgL !== undefined ? r.frcMgL.toFixed(2) : '',
      r.turbidityNtu !== undefined ? r.turbidityNtu.toFixed(2) : '',
      ...(showSealIds ? [`"${r.topHatchSealId ?? ''}"`, `"${r.dischargeValveSealId ?? ''}"`] : []),
      r.podSigned ? 'YES' : 'NO',
      r.status,
    ]);
    const csv = [headers.join(','), ...lines.map((l) => l.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `waybill-trip-log-${scope.role}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onLogExport?.(`waybill_trip_log:${scope.role}`);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1 text-start">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <ClipboardList className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
            <span className="dir-ltr">{scope.role}</span>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {t('tool.waybill.title')}
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl">{t('tool.waybill.subtitle')}</p>
        </div>

        <button
          type="button"
          onClick={handleExportCsv}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-md whitespace-nowrap print:hidden"
          style={{ backgroundColor: 'var(--brand-primary)' }}
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          Export CSV
        </button>
      </div>

      {/* Summary Strip */}
      <section
        aria-label="Waybill compliance counts"
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <div className="p-4">
          <div className="text-xs text-slate-400">Records in Scope</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {counts.total}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Signed / Confirmed PoD</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums">
            {counts.signed}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">FRC Out-of-Spec Alerts</div>
          <div
            className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${
              counts.frcAlerts > 0 ? 'text-amber-400' : 'text-emerald-400'
            }`}
          >
            {counts.frcAlerts}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Seal Integrity Issues</div>
          <div
            className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${
              counts.sealIssues > 0 ? 'text-red-400' : 'text-emerald-400'
            }`}
          >
            {counts.sealIssues}
          </div>
        </div>
      </section>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative w-full sm:w-80">
          <Search
            className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            aria-label="Search waybill log"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search waybill, site, date, seal..."
            className="w-full pl-9 pr-3 py-2 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg">
          {(
            [
              { key: 'all', label: 'All' },
              { key: 'verified', label: 'Signed / Verified' },
              { key: 'pending', label: 'Pending' },
              { key: 'frc_alert', label: 'FRC Alert' },
              { key: 'rejected', label: 'Rejected' },
            ] as const
          ).map((f) => (
            <button
              key={f.key}
              type="button"
              aria-pressed={statusFilter === f.key}
              onClick={() => setStatusFilter(f.key)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap ${
                statusFilter === f.key ? 'text-white' : 'text-slate-300 hover:text-white'
              }`}
              style={
                statusFilter === f.key ? { backgroundColor: 'var(--brand-primary)' } : undefined
              }
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Log Table */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-3">Date</th>
                <th className="py-2.5 px-3">Waybill / Ref</th>
                {showClientCol && <th className="py-2.5 px-2.5">Client</th>}
                <th className="py-2.5 px-3">Site / Destination</th>
                {showVendorCol && <th className="py-2.5 px-2.5">Vendor</th>}
                {showSourceCol && <th className="py-2.5 px-2.5">Source</th>}
                {showTruckCol && <th className="py-2.5 px-2.5">Tanker</th>}
                <th className="py-2.5 px-2.5 text-right">m³</th>
                <th className="py-2.5 px-2.5 text-right">FRC</th>
                {showSealIds && <th className="py-2.5 px-2.5">Seals</th>}
                <th className="py-2.5 px-2.5 text-center">PoD</th>
                <th className="py-2.5 px-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={12} className="py-8 text-center text-slate-400">
                    No waybill records match the current filter within your portal scope.
                  </td>
                </tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.rowId} className="hover:bg-slate-800/40">
                    <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                      {row.date}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-medium text-slate-100 whitespace-nowrap">
                      {row.waybillRef}
                    </td>
                    {showClientCol && (
                      <td className="py-2.5 px-2.5 text-slate-300 whitespace-nowrap">
                        {row.clientCode ?? '—'}
                      </td>
                    )}
                    <td className="py-2.5 px-3 text-slate-200 max-w-[200px] truncate">
                      {row.siteLabel}
                      {row.carrierLabel && (
                        <span className="ml-1.5 text-[10px] text-slate-400">
                          ({row.carrierLabel})
                        </span>
                      )}
                    </td>
                    {showVendorCol && (
                      <td className="py-2.5 px-2.5 text-slate-300 whitespace-nowrap">
                        {row.subcontractorCode ?? '—'}
                      </td>
                    )}
                    {showSourceCol && (
                      <td className="py-2.5 px-2.5 font-mono text-slate-300 whitespace-nowrap">
                        {row.sourceCode ?? '—'}
                      </td>
                    )}
                    {showTruckCol && (
                      <td className="py-2.5 px-2.5 font-mono text-slate-300 whitespace-nowrap">
                        {row.plateNo ?? '—'}
                      </td>
                    )}
                    <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-100 whitespace-nowrap">
                      {row.deliveredM3.toFixed(1)}
                    </td>
                    <td className="py-2.5 px-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                      {row.frcMgL !== undefined ? (
                        <span
                          className={`inline-flex items-center gap-1 ${
                            row.frcInSpec === false ? 'text-amber-400 font-semibold' : 'text-emerald-400'
                          }`}
                        >
                          {row.frcInSpec === false && (
                            <ShieldAlert className="w-3 h-3" aria-hidden="true" />
                          )}
                          {row.frcMgL.toFixed(2)}
                        </span>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    {showSealIds && (
                      <td className="py-2.5 px-2.5 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                        {row.topHatchSealId || row.dischargeValveSealId ? (
                          <span className={row.sealsIntact === false ? 'text-red-400' : ''}>
                            {row.topHatchSealId ?? '—'} / {row.dischargeValveSealId ?? '—'}
                          </span>
                        ) : (
                          <span className="text-slate-500">—</span>
                        )}
                      </td>
                    )}
                    <td className="py-2.5 px-2.5 text-center">
                      {row.podSigned ? (
                        <CheckCircle2
                          className="w-4 h-4 text-emerald-400 inline"
                          aria-label="PoD Signed"
                        />
                      ) : (
                        <XCircle
                          className="w-4 h-4 text-slate-500 inline"
                          aria-label="PoD Unsigned"
                        />
                      )}
                    </td>
                    <td className="py-2.5 px-3 capitalize whitespace-nowrap">
                      <span
                        className={
                          row.status === 'verified' || row.status === 'confirmed'
                            ? 'text-emerald-400'
                            : row.status === 'rejected'
                              ? 'text-red-400'
                              : 'text-amber-300'
                        }
                      >
                        {row.status.replace(/_/g, ' ')}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
