import { AlertTriangle } from 'lucide-react';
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
import { PortalRole, TenantWorkspaceData } from '../types/erp';
import {
  buildFacilityFinancialChartData,
  buildMarginReconciliation,
  buildMonthlyVolumeChartData,
  calculateExecutiveKpis,
  formatUsd,
  isPodCompliant,
} from '../utils/erpLogic';
import { useI18n } from '../i18n/I18nContext';

interface ExecutiveDashboardProps {
  workspace: TenantWorkspaceData;
  role: PortalRole;
  selectedClientId: string;
  selectedSubcontractorId: string;
  onChangeClientId?: (clientId: string) => void;
  onChangeSubcontractorId?: (subcontractorId: string) => void;
  onNavigate: (tab: string) => void;
}

export function ExecutiveDashboard({
  workspace,
  role,
  selectedClientId,
  selectedSubcontractorId,
  onChangeClientId,
  onChangeSubcontractorId,
  onNavigate,
}: ExecutiveDashboardProps) {
  const { t } = useI18n();
  const clientFilter = selectedClientId !== 'all' ? selectedClientId : undefined;
  const subFilter = selectedSubcontractorId !== 'all' ? selectedSubcontractorId : undefined;

  const activeClient = clientFilter
    ? workspace.clients.find((c) => c.clientId === clientFilter)
    : undefined;
  const activeVendor = subFilter
    ? workspace.subcontractors.find((s) => s.subcontractorId === subFilter)
    : undefined;

  const clientLabel = activeClient ? `${activeClient.clientCode} (${activeClient.clientName})` : 'All Clients';
  const vendorLabel = activeVendor ? `${activeVendor.vendorCode} (${activeVendor.vendorName})` : 'All Vendors';

  const scopedFacilities = workspace.facilities.filter(
    (f) => (!clientFilter || f.clientId === clientFilter) && (!subFilter || workspace.subcontractorRates.some((r) => r.facilityId === f.id && r.subcontractorId === subFilter)),
  );
  const scopedFacilityIds = new Set(scopedFacilities.map((f) => f.id));

  const scopedDeliveries = workspace.deliveries.filter(
    (d) =>
      scopedFacilityIds.has(d.facilityId) &&
      (!clientFilter || !d.clientId || d.clientId === clientFilter) &&
      (!subFilter || !d.subcontractorId || d.subcontractorId === subFilter),
  );
  const scopedClientInvoices = workspace.clientInvoices.filter(
    (inv) => !clientFilter || inv.clientId === clientFilter,
  );
  const scopedSubInvoices = workspace.subcontractorInvoices.filter(
    (inv) =>
      (!subFilter || inv.subcontractorId === subFilter) &&
      (!clientFilter || !inv.clientId || inv.clientId === clientFilter),
  );

  const monthlyChart = buildMonthlyVolumeChartData(scopedDeliveries);

  // Subcontractor-only view: zero LTA prices, zero client invoices, zero gross margins
  if (role === 'subcontractor') {
    const totalGross = scopedSubInvoices.reduce(
      (s, i) => s + (i.grossAmountUsd ?? i.totalUsd),
      0,
    );
    const totalNetPayable = scopedSubInvoices.reduce(
      (s, i) => s + (i.netPayableUsd ?? i.totalUsd),
      0,
    );
    const totalSubPaid = scopedSubInvoices.reduce((s, i) => s + i.paidUsd, 0);
    const totalSubOutstanding = Math.max(0, totalNetPayable - totalSubPaid);
    const totalDeliveredM3 =
      scopedDeliveries
        .filter((d) => d.status !== 'Rejected')
        .reduce((s, d) => s + (d.deliveredM3 ?? d.qtyLiters / 1000), 0);
    const podSignedCount = scopedDeliveries.filter((d) => isPodCompliant(d, { strictBoolean: true })).length;
    const podUnsignedCount = scopedDeliveries.length - podSignedCount;

    return (
      <div className="space-y-8">
        <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
          <div className="text-start">
            <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
              {activeVendor ? `${activeVendor.vendorName} (${activeVendor.vendorCode})` : t('tool.dashboard.title')}
            </h2>
            <p className="text-sm text-slate-400 mt-1">
              {t('tool.dashboard.subtitle')}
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
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
              {scopedFacilities.length}
            </div>
            <div className="mt-1 text-xs text-slate-500">Active route assignments</div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Delivered Volume</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
              {totalDeliveredM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {podSignedCount} signed PoD · {podUnsignedCount} unsigned
            </div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Net Certified Payables</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
              {formatUsd(totalNetPayable)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              Gross {formatUsd(totalGross)} ({scopedSubInvoices.length} certs)
            </div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Payouts Received</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-emerald-400 tabular-nums">
              {formatUsd(totalSubPaid)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              Outstanding: {formatUsd(totalSubOutstanding)}
            </div>
          </div>
        </section>

        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-4">
          <div className="flex items-baseline justify-between gap-4">
            <h3 className="text-base font-semibold text-slate-100">
              Monthly Delivered Volume (m³)
            </h3>
            <span className="text-xs font-mono text-slate-400">Verified vs Pending client sign-off</span>
          </div>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyChart} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="month" stroke="#94A3B8" fontSize={12} tickLine={false} />
                <YAxis stroke="#94A3B8" fontSize={12} tickLine={false} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0F172A',
                    borderColor: '#334155',
                    borderRadius: '6px',
                    fontSize: '12px',
                  }}
                />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Bar dataKey="verifiedM3" name="Verified (m³)" fill="var(--brand-primary)" radius={[4, 4, 0, 0]} />
                <Bar dataKey="pendingM3" name="Pending (m³)" fill="var(--brand-accent)" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    );
  }

  // Admin & Client KPIs (strictly scoped by active Client & Vendor)
  const kpis = calculateExecutiveKpis({
    facilities: workspace.facilities,
    deliveries: workspace.deliveries,
    subcontractorRates: workspace.subcontractorRates,
    clientInvoices: workspace.clientInvoices,
    contracts: workspace.contracts,
    clientId: clientFilter,
    subcontractorId: subFilter,
  });

  const reconciliation = buildMarginReconciliation({
    facilities: workspace.facilities,
    deliveries: workspace.deliveries,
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

  // Admin-only breakdowns by client and by subcontractor
  const clientBreakdowns =
    role === 'wac_admin'
      ? workspace.clients.map((cl) => {
          const rec = buildMarginReconciliation({
            facilities: workspace.facilities,
            deliveries: workspace.deliveries,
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
            deliveries: workspace.deliveries,
            subcontractorRates: workspace.subcontractorRates,
            contracts: workspace.contracts,
            clientId: clientFilter,
            subcontractorId: sub.subcontractorId,
          });
          return { subcontractor: sub, rec };
        })
      : [];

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
            {t('tool.dashboard.subtitle')}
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

      {/* Budget Cap & Negative Margin Alert Banner */}
      {(budgetAlert.status !== 'ok' || (role === 'wac_admin' && reconciliation.negativeMarginCount > 0)) && (
        <div
          role="alert"
          className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs ${
            budgetAlert.status === 'blocked' || (role === 'wac_admin' && reconciliation.negativeMarginCount > 0)
              ? 'border-red-800/80 bg-red-950/35 text-red-200'
              : 'border-amber-700/70 bg-amber-950/30 text-amber-200'
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>
              {budgetAlert.status !== 'ok' ? `${budgetAlert.message} ` : ''}
              {role === 'wac_admin' && reconciliation.negativeMarginCount > 0
                ? `${reconciliation.negativeMarginCount} route(s) flagged with negative gross margin (cost rate > client unit rate).`
                : ''}
            </span>
          </div>
          {role === 'wac_admin' && reconciliation.negativeMarginCount > 0 && (
            <button
              type="button"
              onClick={() => onNavigate('facilities')}
              className="px-2.5 py-1 text-[11px] font-medium bg-red-900/60 hover:bg-red-800/70 rounded border border-red-700/70 whitespace-nowrap"
            >
              Inspect Rate Cards
            </button>
          )}
        </div>
      )}

      {/* KPI Strip */}
      <section
        aria-label="Executive financial KPIs"
        className={`grid grid-cols-2 ${
          role === 'wac_admin' ? 'lg:grid-cols-4' : 'lg:grid-cols-4'
        } border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800`}
      >
        <div className="p-5">
          <div className="text-xs text-slate-400">Total Client Revenue</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {formatUsd(kpis.deliveredUsd)}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {kpis.verifiedM3.toLocaleString('en-US')} m³ verified · Invoiced {formatUsd(kpis.invoicedUsd)}
          </div>
        </div>

        {role === 'wac_admin' ? (
          <div className="p-5">
            <div className="text-xs text-slate-400">Total Subcontractor Cost</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-100 tabular-nums">
              {formatUsd(kpis.subcontractorCostUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {scopedSubInvoices.length} payment cert(s) · {vendorLabel}
            </div>
          </div>
        ) : (
          <div className="p-5">
            <div className="text-xs text-slate-400">Contracted Budget</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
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
              className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums whitespace-nowrap ${
                isMarginNegative ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {formatUsd(kpis.grossMarginUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {kpis.marginPct.toFixed(1)}% margin · Paid {formatUsd(kpis.paidUsd)}
            </div>
          </div>
        ) : (
          <div className="p-5">
            <div className="text-xs text-slate-400">Paid / Outstanding</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-emerald-400 tabular-nums">
              {formatUsd(kpis.paidUsd)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              Outstanding: {formatUsd(kpis.outstandingUsd)}
            </div>
          </div>
        )}

        <div className="p-5">
          <div className="text-xs text-slate-400">Budget Cap Alerts</div>
          <div
            className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums ${
              budgetAlert.status === 'blocked'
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

      {/* Recharts Bar Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-4">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-base font-semibold text-slate-100">
              Monthly Budget vs. Delivered &amp; Invoiced (USD)
            </h3>
            <span className="text-xs font-mono text-slate-400">By Facility</span>
          </div>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={facilityChart} margin={{ top: 8, right: 12, left: 0, bottom: 26 }}>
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
            </ResponsiveContainer>
          </div>
        </div>

        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-4">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-base font-semibold text-slate-100">
              Monthly Delivery Volume (m³)
            </h3>
            <span className="text-xs font-mono text-slate-400">Verified vs Pending</span>
          </div>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyChart} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="month" stroke="#94A3B8" fontSize={11} tickLine={false} />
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
                <Bar dataKey="verifiedM3" name="Verified (m³)" fill="#16A34A" radius={[3, 3, 0, 0]} />
                <Bar
                  dataKey="pendingM3"
                  name={`Pending ${activeClient ? activeClient.clientCode : 'Client'} Review (m³)`}
                  fill="var(--brand-accent)"
                  radius={[3, 3, 0, 0]}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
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
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                          {formatUsd(rec.totalRevenueUsd)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {formatUsd(rec.totalSubcontractorCostUsd)}
                        </td>
                        <td
                          className={`py-2.5 px-2.5 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
                            rec.grossMarginUsd < 0 ? 'text-red-400' : 'text-emerald-400'
                          }`}
                        >
                          <div>{formatUsd(rec.grossMarginUsd)}</div>
                          <div className="text-[10px] opacity-80">{rec.marginPct.toFixed(1)}%</div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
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
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {rec.totalVerifiedM3.toFixed(1)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                          {formatUsd(rec.totalRevenueUsd)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {formatUsd(rec.totalSubcontractorCostUsd)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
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
    </div>
  );
}
