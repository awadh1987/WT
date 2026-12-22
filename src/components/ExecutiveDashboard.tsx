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
  buildMonthlyVolumeChartData,
  calculateExecutiveKpis,
  formatUsd,
} from '../utils/erpLogic';

interface ExecutiveDashboardProps {
  workspace: TenantWorkspaceData;
  role: PortalRole;
  onNavigate: (tab: string) => void;
}

export function ExecutiveDashboard({ workspace, role, onNavigate }: ExecutiveDashboardProps) {
  const kpis = calculateExecutiveKpis({
    facilities: workspace.facilities,
    deliveries: workspace.deliveries,
    subcontractorRates: workspace.subcontractorRates,
    clientInvoices: workspace.clientInvoices,
  });

  const facilityChart = buildFacilityFinancialChartData({
    facilities: workspace.facilities,
    deliveries: workspace.deliveries,
    clientInvoices: workspace.clientInvoices,
  });

  const monthlyChart = buildMonthlyVolumeChartData(workspace.deliveries);

  // Subcontractor-only view: zero LTA prices, zero client invoices, zero gross margins
  if (role === 'subcontractor') {
    const totalSubInvoiced = workspace.subcontractorInvoices.reduce((s, i) => s + i.totalUsd, 0);
    const totalSubPaid = workspace.subcontractorInvoices.reduce((s, i) => s + i.paidUsd, 0);
    const totalSubOutstanding = Math.max(0, totalSubInvoiced - totalSubPaid);
    const totalDeliveredM3 =
      workspace.deliveries
        .filter((d) => d.status !== 'Rejected')
        .reduce((s, d) => s + d.qtyLiters, 0) / 1000;

    return (
      <div className="space-y-8">
        <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
              Subcontractor Fleet Overview
            </h2>
            <p className="text-sm text-slate-400 mt-1">
              Assigned facilities, logged delivery volume, submitted invoices, and confirmed payouts.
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
              {workspace.facilities.length}
            </div>
            <div className="mt-1 text-xs text-slate-500">Active route assignments</div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Delivered Volume</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
              {totalDeliveredM3.toLocaleString('en-US', { maximumFractionDigits: 1 })} m³
            </div>
            <div className="mt-1 text-xs text-slate-500">Excluding rejected trips</div>
          </div>
          <div className="p-5">
            <div className="text-xs text-slate-400">Submitted Payables</div>
            <div className="mt-1.5 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
              {formatUsd(totalSubInvoiced)}
            </div>
            <div className="mt-1 text-xs text-slate-500">
              {workspace.subcontractorInvoices.length} invoices submitted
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
            <span className="text-xs font-mono text-slate-400">Verified vs Pending WHO sign-off</span>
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

  // Admin & Client Executive Dashboard (Margin KPI strictly visible to wac_admin ONLY)
  const kpiCards = [
    {
      label: 'Contracted Budget',
      value: formatUsd(kpis.contractedBudgetUsd),
      sub: `${workspace.facilities.length} active facilities`,
    },
    {
      label: 'Delivered (Verified)',
      value: formatUsd(kpis.deliveredUsd),
      sub: `${kpis.verifiedM3.toLocaleString('en-US')} m³ verified`,
    },
    {
      label: 'Invoiced (Client)',
      value: formatUsd(kpis.invoicedUsd),
      sub: `${workspace.clientInvoices.length} client invoices`,
    },
    {
      label: 'Paid to Date',
      value: formatUsd(kpis.paidUsd),
      sub: 'Confirmed receipts',
    },
    {
      label: 'Outstanding Balance',
      value: formatUsd(kpis.outstandingUsd),
      sub: 'Unpaid client receivables',
    },
    ...(role === 'wac_admin'
      ? [
          {
            label: 'Gross Margin (Admin)',
            value: formatUsd(kpis.grossMarginUsd),
            sub: `${kpis.marginPct.toFixed(1)}% vs fleet cost ${formatUsd(kpis.subcontractorCostUsd)}`,
            highlight: true,
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {role === 'wac_admin' ? 'Executive Operations Dashboard' : 'Client LTA Operations Dashboard'}
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            {role === 'wac_admin'
              ? 'Real-time budget utilization, verified deliveries, client receivables, and gross margin across isolated tenant records.'
              : 'Contracted WHO Yemen health facilities, verified water trucking volume, and client invoice payment status.'}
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

      {/* KPI Strip */}
      <section
        aria-label="Executive financial KPIs"
        className={`grid grid-cols-2 ${
          role === 'wac_admin' ? 'lg:grid-cols-3 xl:grid-cols-6' : 'lg:grid-cols-5'
        } border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800`}
      >
        {kpiCards.map((card) => (
          <div key={card.label} className="p-4">
            <div className="text-xs text-slate-400">{card.label}</div>
            <div
              className={`mt-1.5 text-xl font-semibold font-mono tabular-nums ${
                card.highlight ? 'text-emerald-400' : 'text-slate-50'
              }`}
            >
              {card.value}
            </div>
            <div className="mt-1 text-xs text-slate-500">{card.sub}</div>
          </div>
        ))}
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
              <BarChart data={facilityChart} margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                <XAxis dataKey="facility" interval={0} stroke="#94A3B8" fontSize={11} tickLine={false} />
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
                <Bar dataKey="pendingM3" name="Pending WHO Review (m³)" fill="var(--brand-accent)" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
}
