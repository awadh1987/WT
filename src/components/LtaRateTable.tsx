import { useMemo, useState } from 'react';
import { Lock, Search } from 'lucide-react';
import { LTA_RATES_28 } from '../data/phase1Schema';

const HUBS = ['All Hubs', 'Aden FO', 'Mukalla FO', "Sana'a FO", 'Ibb FO', 'Hodeidah FO', "Sa'ada FO"];

export function LtaRateTable() {
  const [selectedHub, setSelectedHub] = useState<string>('All Hubs');
  const [query, setQuery] = useState<string>('');

  const filteredRates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return LTA_RATES_28.filter((row) => {
      const matchesHub = selectedHub === 'All Hubs' || row.hubFo === selectedHub;
      const matchesQuery =
        !q ||
        row.destination.toLowerCase().includes(q) ||
        row.hubFo.toLowerCase().includes(q) ||
        row.lookupKey.toLowerCase().includes(q);
      return matchesHub && matchesQuery;
    });
  }, [selectedHub, query]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 border-b border-slate-800 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            UNICEF / WHO Yemen LTA Rate Card
          </h2>
          <div className="flex items-center gap-3 text-xs font-mono text-slate-400 tabular-nums">
            <span>Ref: LRPS-9176019</span>
            <span aria-hidden="true">·</span>
            <span>Valid until 2028-06-20</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 text-[#D9A726]">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              Locked ({LTA_RATES_28.length} destinations)
            </span>
          </div>
        </div>
        <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">
          Seeded automatically into every isolated tenant database via{' '}
          <code className="text-slate-200">backend/tenant_schema.sql</code>. Water and road-surface
          km rates are locked for Client LTA billing and restricted from Subcontractor portals.
        </p>
      </div>

      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div
          role="group"
          aria-label="Filter by Field Office hub"
          className="flex flex-wrap items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg"
        >
          {HUBS.map((hub) => {
            const active = selectedHub === hub;
            return (
              <button
                key={hub}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedHub(hub)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC] ${
                  active
                    ? 'bg-[#1B54B2] text-white'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
                }`}
              >
                {hub}
              </button>
            );
          })}
        </div>

        <div className="relative w-full lg:w-72">
          <label htmlFor="lta-search" className="sr-only">
            Search destination or lookup key
          </label>
          <Search
            className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            id="lta-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search destination or hub..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-[#0F172A] border border-slate-800 rounded-lg text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
          />
        </div>
      </div>

      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-800 flex items-center justify-between text-xs text-slate-400">
          <span>
            Showing <strong className="text-slate-100 font-mono tabular-nums">{filteredRates.length}</strong> of{' '}
            <span className="font-mono tabular-nums">{LTA_RATES_28.length}</span> destinations
          </span>
          <span className="font-mono">Currency: USD</span>
        </div>

        {filteredRates.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-slate-300">No LTA destinations matched your filter.</p>
            <button
              type="button"
              onClick={() => {
                setSelectedHub('All Hubs');
                setQuery('');
              }}
              className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 rounded-md transition-colors"
            >
              Reset filters
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-xs font-medium text-slate-400 bg-slate-900/50">
                  <th className="py-2.5 px-4 w-12 text-right">#</th>
                  <th className="py-2.5 px-4">Hub / Field Office</th>
                  <th className="py-2.5 px-4">Destination</th>
                  <th className="py-2.5 px-4">Lookup Key</th>
                  <th className="py-2.5 px-4 text-right">Water ($/m³)</th>
                  <th className="py-2.5 px-4 text-right">Asphalt ($/km)</th>
                  <th className="py-2.5 px-4 text-right">Non-Asphalt ($/km)</th>
                  <th className="py-2.5 px-4 text-right">Pumpy ($/km)</th>
                  <th className="py-2.5 px-4 text-right">Valid Until</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-sm">
                {filteredRates.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-800/35 transition-colors">
                    <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-500 tabular-nums">
                      {row.id}
                    </td>
                    <td className="py-2.5 px-4 text-xs text-slate-300 whitespace-nowrap">
                      {row.hubFo}
                    </td>
                    <td className="py-2.5 px-4 text-sm font-medium text-slate-100 whitespace-nowrap">
                      {row.destination}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-400 whitespace-nowrap">
                      {row.lookupKey}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-100 tabular-nums">
                      ${row.waterCostM3.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-200 tabular-nums">
                      ${row.asphaltKmRate.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-200 tabular-nums">
                      ${row.nonAsphaltKmRate.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-200 tabular-nums">
                      ${row.pumpyKmRate.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap">
                      {row.validUntil}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
