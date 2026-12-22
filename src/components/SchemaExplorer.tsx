import { useState } from 'react';
import { BILLING_PLANS, SchemaTable } from '../data/phase1Schema';

interface SchemaExplorerProps {
  title: string;
  databaseName: string;
  schemaFile: string;
  description: string;
  tables: SchemaTable[];
  showBillingPlans?: boolean;
}

export function SchemaExplorer({
  title,
  databaseName,
  schemaFile,
  description,
  tables,
  showBillingPlans = false,
}: SchemaExplorerProps) {
  const [selectedTableName, setSelectedTableName] = useState<string>(tables[0]?.name ?? '');
  const activeTable = tables.find((t) => t.name === selectedTableName) ?? tables[0];

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-2 border-b border-slate-800 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">{title}</h2>
          <div className="flex items-center gap-3 text-xs text-slate-400 font-mono tabular-nums">
            <span>DB: {databaseName}</span>
            <span aria-hidden="true">·</span>
            <span>{schemaFile}</span>
            <span aria-hidden="true">·</span>
            <span>{tables.length} tables</span>
          </div>
        </div>
        <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">{description}</p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-4 border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <span className="text-xs font-medium text-slate-300">Schema Tables</span>
            <span className="text-xs font-mono text-slate-500 tabular-nums">{tables.length}</span>
          </div>
          <div className="divide-y divide-slate-800/80">
            {tables.map((table) => {
              const isSelected = table.name === activeTable?.name;
              return (
                <button
                  key={table.name}
                  type="button"
                  onClick={() => setSelectedTableName(table.name)}
                  className={`w-full text-left px-4 py-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC] ${
                    isSelected
                      ? 'bg-[#1B54B2]/20 text-slate-50'
                      : 'text-slate-300 hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-sm font-medium truncate">{table.name}</span>
                    <span className="text-xs font-mono text-slate-500 tabular-nums shrink-0">
                      {table.columns.length} cols
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-1 line-clamp-2">{table.purpose}</p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-8 border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          {activeTable && (
            <>
              <div className="px-5 py-4 border-b border-slate-800">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="font-mono text-base font-semibold text-slate-100">
                    {activeTable.name}
                  </h3>
                  <span className="text-xs text-slate-400 font-mono">PostgreSQL 16</span>
                </div>
                <p className="text-sm text-slate-400 mt-1">{activeTable.purpose}</p>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800 text-xs font-medium text-slate-400 bg-slate-900/50">
                      <th className="py-2.5 px-5">Column</th>
                      <th className="py-2.5 px-4">Type</th>
                      <th className="py-2.5 px-5">Constraints &amp; Rules</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-sm">
                    {activeTable.columns.map((col) => (
                      <tr key={col.name} className="hover:bg-slate-800/30 transition-colors">
                        <td className="py-3 px-5 font-mono text-xs text-slate-100">{col.name}</td>
                        <td className="py-3 px-4 font-mono text-xs text-[#1E8FBC] whitespace-nowrap">
                          {col.type}
                        </td>
                        <td className="py-3 px-5 text-xs text-slate-300">{col.constraints}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>

      {showBillingPlans && (
        <section aria-labelledby="billing-plans-heading" className="space-y-4">
          <div className="flex items-baseline justify-between">
            <h3 id="billing-plans-heading" className="text-base font-semibold text-slate-100">
              Seeded Platform Billing Plans
            </h3>
            <span className="text-xs text-slate-400 font-mono">table: billing_plans</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {BILLING_PLANS.map((plan) => (
              <div
                key={plan.code}
                className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 flex flex-col justify-between gap-4"
              >
                <div>
                  <div className="flex items-baseline justify-between gap-2">
                    <h4 className="text-base font-semibold text-slate-100">{plan.name}</h4>
                    <span className="font-mono text-xs text-slate-400">{plan.code}</span>
                  </div>
                  <p className="text-xs text-slate-400 mt-1">{plan.audience}</p>
                  <div className="mt-4 flex items-baseline gap-1">
                    <span className="text-2xl font-semibold text-slate-50 font-mono tabular-nums">
                      ${plan.monthlyPriceUsd.toFixed(2)}
                    </span>
                    <span className="text-xs text-slate-400">/ month USD</span>
                  </div>
                </div>
                <dl className="border-t border-slate-800 pt-3 space-y-2 text-xs">
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Max health facilities</dt>
                    <dd className="font-mono text-slate-200 tabular-nums">{plan.maxFacilities}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Max subcontractors</dt>
                    <dd className="font-mono text-slate-200 tabular-nums">{plan.maxSubcontractors}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Custom domain</dt>
                    <dd className="text-slate-200">{plan.customDomain ? 'Included' : 'Subdomain only'}</dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
