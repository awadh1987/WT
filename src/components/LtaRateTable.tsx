import { useMemo, useState } from 'react';
import { History, Lock, Search } from 'lucide-react';
import { LTA_RATES_28 } from '../data/phase1Schema';
import { HealthFacility, PortalRole, SubcontractorRate } from '../types/erp';
import {
  detectNegativeMargin,
  getEffectiveClientUnitRate,
  getFacilitySubUnitRate,
} from '../utils/erpLogic';
import { useI18n } from '../i18n/I18nContext';
import { RowHistoryModal } from './ui/RowAuditActionModals';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';

const HUBS = ['All Hubs', 'Aden FO', 'Mukalla FO', "Sana'a FO", 'Ibb FO', 'Hodeidah FO', "Sa'ada FO"];

interface LtaRateTableProps {
  role?: PortalRole;
  clientName?: string;
  clientCode?: string;
  contractRef?: string;
  validUntil?: string;
  facilities?: HealthFacility[];
  subcontractorRates?: SubcontractorRate[];
  selectedSubcontractorId?: string;
}

export function LtaRateTable({
  role = 'client_who',
  clientName,
  clientCode,
  contractRef,
  validUntil,
  facilities = [],
  subcontractorRates = [],
  selectedSubcontractorId,
}: LtaRateTableProps) {
  const { t } = useI18n();
  const [selectedHub, setSelectedHub] = useState<string>('All Hubs');
  const [query, setQuery] = useState<string>('');
  const [historyTarget, setHistoryTarget] = useState<{ id: number; title: string } | null>(null);

  const showVendorMargin = role === 'wac_admin';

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

  const titleLabel = clientName
    ? `${clientName} (${clientCode ?? 'Client'}) Rate Card`
    : 'Client Contract Rate Card (All Clients)';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 border-b border-slate-800 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {titleLabel}
          </h2>
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-400 tabular-nums">
            <WorkbookFieldBadge kind="lta_locked" extra={`· ${contractRef ?? 'LRPS-9176019'}`} />
            <span aria-hidden="true">·</span>
            <span>Valid until {validUntil ?? '2028-06-20'}</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 text-[#D9A726]">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              Protected / Read-Only ({LTA_RATES_28.length} destinations)
            </span>
          </div>
        </div>
        <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">
          Data-driven client contract rates seeded into each isolated tenant database.
          {showVendorMargin
            ? ' Displays Client Unit Rate (USD/m³) alongside linked Subcontractor Cost Rate and Margin %.'
            : ' Locked for client billing and strictly restricted from Subcontractor portals.'}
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
            <p className="text-sm text-slate-300">No rate destinations matched your filter.</p>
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
                  {showVendorMargin && (
                    <>
                      <th className="py-2.5 px-4 text-right">Client Unit Rate (USD/m³)</th>
                      <th className="py-2.5 px-4 text-right">Subcontractor Cost Rate</th>
                      <th className="py-2.5 px-4 text-right">Margin %</th>
                    </>
                  )}
                  <th className="py-2.5 px-4 text-right">Valid Until</th>
                  <th className="py-2.5 px-4 text-right">{t('rowActions.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-sm">
                {filteredRates.map((row) => {
                  const linkedFac = facilities.find((f) => f.ltaRateId === row.id);
                  const linkedSubRate = linkedFac
                    ? subcontractorRates.find(
                        (sr) =>
                          sr.facilityId === linkedFac.id &&
                          (!selectedSubcontractorId || sr.subcontractorId === selectedSubcontractorId),
                      )
                    : undefined;
                  const clientUnitRate = linkedFac ? getEffectiveClientUnitRate(linkedFac) : 0;
                  const subCostRate = linkedFac
                    ? getFacilitySubUnitRate(linkedFac, subcontractorRates, selectedSubcontractorId)
                    : 0;
                  const rateType = linkedSubRate?.rateType ?? 'per_m3';
                  const negCheck = linkedFac && linkedSubRate
                    ? detectNegativeMargin({
                        clientUnitRateUsd: clientUnitRate,
                        costRateUsd: subCostRate,
                        rateType,
                        verifiedM3: rateType === 'per_trip' ? linkedSubRate.truckCapacityM3 ?? 20 : 1,
                        tripCount: 1,
                      })
                    : null;
                  const marginPct =
                    negCheck && clientUnitRate > 0
                      ? (negCheck.spreadPerM3 / clientUnitRate) * 100
                      : 0;
                  const isNeg = showVendorMargin && Boolean(negCheck?.negativeMargin);

                  return (
                    <tr
                      key={row.id}
                      className={
                        isNeg
                          ? 'bg-red-950/30 hover:bg-red-950/45 transition-colors'
                          : 'hover:bg-slate-800/35 transition-colors'
                      }
                    >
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
                        <FormulaTooltip
                          workbook="Client v9"
                          badgeKind="lta_locked"
                          cellRef={`UNICEF LTA Rates (Ref)!H${row.id + 4}`}
                          formula={`=A${row.id + 4}&" | "&C${row.id + 4}`}
                          inputsSummary={`Lookup Key '${row.lookupKey}' → Water $${row.waterCostM3.toFixed(2)}/m³, Asphalt $${row.asphaltKmRate.toFixed(2)}/km, Non-Asp $${row.nonAsphaltKmRate.toFixed(2)}/km, Pumpy $${row.pumpyKmRate.toFixed(2)}/km`}
                        >
                          <span>{row.lookupKey}</span>
                        </FormulaTooltip>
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
                      {showVendorMargin && (
                        <>
                          <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-100 tabular-nums">
                            {linkedFac ? `$${clientUnitRate.toFixed(2)}` : '—'}
                          </td>
                          <td
                            className={`py-2.5 px-4 text-right font-mono text-xs tabular-nums ${
                              isNeg ? 'text-red-300 font-semibold' : 'text-emerald-300'
                            }`}
                          >
                            {linkedSubRate
                              ? `$${subCostRate.toFixed(2)}/${rateType === 'per_trip' ? 'trip' : 'm³'}`
                              : '—'}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono text-xs tabular-nums">
                            {linkedSubRate && linkedFac ? (
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${
                                  isNeg
                                    ? 'bg-red-950 text-red-300 border border-red-700/80'
                                    : marginPct < 15
                                      ? 'bg-amber-950/70 text-amber-300 border border-amber-700/60'
                                      : 'bg-emerald-950/70 text-emerald-300 border border-emerald-700/60'
                                }`}
                              >
                                {marginPct.toFixed(1)}%
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                        </>
                      )}
                      <td className="py-2.5 px-4 text-right font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap">
                        {row.validUntil}
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <span
                            title={t('rowActions.lockedLtaHint')}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-950/60 border border-amber-700/50 text-[10px] font-medium text-amber-300"
                          >
                            <Lock className="w-3 h-3" aria-hidden="true" />
                            Locked
                          </span>
                          <button
                            type="button"
                            onClick={() => setHistoryTarget({ id: row.id, title: row.lookupKey })}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-[10px] font-medium text-slate-200"
                          >
                            <History className="w-3 h-3 text-sky-400" aria-hidden="true" />
                            {t('rowActions.history')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {historyTarget && (
        <RowHistoryModal
          open={true}
          entityType="lta_rate"
          entityId={historyTarget.id}
          entityTitle={historyTarget.title}
          onClose={() => setHistoryTarget(null)}
        />
      )}
    </div>
  );
}
