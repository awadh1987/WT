import { FormEvent, useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { LTA_RATES_28 } from '../data/phase1Schema';
import { HealthFacility, PortalRole, TenantWorkspaceData } from '../types/erp';
import {
  HUB_OPTIONS,
  ROAD_TYPE_OPTIONS,
  calculateFacilityContractBudgetUsd,
  calculateUnitRateM3,
  detectNegativeMargin,
  formatUsd,
  getEffectiveClientUnitRate,
  getFacilitySubUnitRate,
} from '../utils/erpLogic';
import { LtaRateTable } from './LtaRateTable';
import { useI18n } from '../i18n/I18nContext';

interface FacilitiesAndRatesProps {
  role: PortalRole;
  workspace: TenantWorkspaceData;
  selectedClientId: string;
  selectedSubcontractorId: string;
  initialSubTab?: 'facilities' | 'lta' | 'sub-rates';
  onAddFacility: (facility: Omit<HealthFacility, 'id' | 'isActive'>) => void;
}

export function FacilitiesAndRates({
  role,
  workspace,
  selectedClientId,
  selectedSubcontractorId,
  initialSubTab = 'facilities',
  onAddFacility,
}: FacilitiesAndRatesProps) {
  const { t } = useI18n();
  const [subTab, setSubTab] = useState<'facilities' | 'lta' | 'sub-rates'>(initialSubTab);
  const [showAddForm, setShowAddForm] = useState(false);

  const clientFilter = selectedClientId !== 'all' ? selectedClientId : undefined;
  const subFilter = selectedSubcontractorId !== 'all' ? selectedSubcontractorId : undefined;

  const activeClient = clientFilter
    ? workspace.clients.find((c) => c.clientId === clientFilter)
    : undefined;
  const activeContract = clientFilter
    ? workspace.contracts.find((c) => c.clientId === clientFilter)
    : undefined;

  const [name, setName] = useState('');
  const [formClientId, setFormClientId] = useState<string>(
    activeClient?.clientId ?? workspace.clients[0]?.clientId ?? '',
  );
  const [hubFo, setHubFo] = useState('Aden FO');
  const [hubFoOther, setHubFoOther] = useState('');
  const [ltaRateId, setLtaRateId] = useState<number>(1);
  const [roadType, setRoadType] = useState('Asphalt');
  const [roadTypeOther, setRoadTypeOther] = useState('');
  const [monthlyLiters, setMonthlyLiters] = useState('250000');
  const [durationMonths, setDurationMonths] = useState('12');
  const [kmAsphalt, setKmAsphalt] = useState('8');
  const [kmNonAsphalt, setKmNonAsphalt] = useState('2');
  const [kmPumpy, setKmPumpy] = useState('0');
  const [error, setError] = useState<string | null>(null);

  const filteredFacilities = useMemo(() => {
    return workspace.facilities.filter((f) => {
      const matchesClient = !clientFilter || f.clientId === clientFilter;
      const matchesSub =
        !subFilter ||
        workspace.subcontractorRates.some(
          (r) => r.facilityId === f.id && r.subcontractorId === subFilter,
        );
      return matchesClient && matchesSub;
    });
  }, [workspace.facilities, workspace.subcontractorRates, clientFilter, subFilter]);

  const filteredSubRates = useMemo(() => {
    return workspace.subcontractorRates.filter((sr) => {
      const matchesClient = !clientFilter || !sr.clientId || sr.clientId === clientFilter;
      const matchesSub = !subFilter || sr.subcontractorId === subFilter;
      return matchesClient && matchesSub;
    });
  }, [workspace.subcontractorRates, clientFilter, subFilter]);

  function handleAddSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Facility name is required.');
      return;
    }
    if (hubFo === 'Other' && !hubFoOther.trim()) {
      setError('Specify custom Field Office / Hub when "Other" is selected.');
      return;
    }
    if (roadType === 'Other' && !roadTypeOther.trim()) {
      setError('Specify custom Road Type when "Other" is selected.');
      return;
    }

    const selectedLta = LTA_RATES_28.find((r) => r.id === ltaRateId) ?? LTA_RATES_28[0];
    const targetClientId = formClientId || workspace.clients[0]?.clientId;
    const matchedContract = workspace.contracts.find((c) => c.clientId === targetClientId);
    try {
      onAddFacility({
        name: name.trim(),
        clientId: targetClientId,
        contractId: matchedContract?.contractId,
        hubFo: hubFo === 'Other' ? 'Other' : selectedLta.hubFo,
        hubFoOther: hubFo === 'Other' ? hubFoOther.trim() : undefined,
        destination: selectedLta.destination,
        ltaRateId: selectedLta.id,
        monthlyLiters: Math.max(1000, Number(monthlyLiters) || 100000),
        durationMonths: Math.max(1, Number(durationMonths) || 12),
        kmAsphalt: Math.max(0, Number(kmAsphalt) || 0),
        kmNonAsphalt: Math.max(0, Number(kmNonAsphalt) || 0),
        kmPumpy: Math.max(0, Number(kmPumpy) || 0),
        roadTypeOther: roadType === 'Other' ? roadTypeOther.trim() : undefined,
      });
      setName('');
      setHubFoOther('');
      setRoadTypeOther('');
      setShowAddForm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to add facility.');
    }
  }

  // Strict RBAC tab list
  const tabs: { key: 'facilities' | 'lta' | 'sub-rates'; label: string }[] = [
    { key: 'facilities', label: 'Facilities & Margins' },
    // Subcontractor MUST NOT see Client Contract / LTA Rates (HTTP 403)
    ...(role !== 'subcontractor'
      ? [{ key: 'lta' as const, label: `Contract Rate Card (${activeClient ? activeClient.clientCode : 'All'})` }]
      : []),
    // Client MUST NOT see Subcontractor Rates (HTTP 403)
    ...(role !== 'client_who'
      ? [{ key: 'sub-rates' as const, label: 'Subcontractor Rate Card' }]
      : []),
  ];

  return (
    <div className="space-y-6">
      <div className="text-start border-b border-slate-800 pb-4">
        <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
          {t('tool.rateCard.title')}
        </h2>
        <p className="text-xs text-slate-400 mt-1">{t('tool.rateCard.subtitle')}</p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="flex items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={subTab === t.key}
              onClick={() => setSubTab(t.key)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                subTab === t.key ? 'text-white' : 'text-slate-300 hover:text-white'
              }`}
              style={subTab === t.key ? { backgroundColor: 'var(--brand-primary)' } : undefined}
            >
              {t.label}
            </button>
          ))}
        </div>

        {role === 'wac_admin' && subTab === 'facilities' && (
          <button
            type="button"
            onClick={() => setShowAddForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            Add Facility
          </button>
        )}
      </div>

      {subTab === 'facilities' && (
        <div className="space-y-6">
          {showAddForm && role === 'wac_admin' && (
            <form
              onSubmit={handleAddSubmit}
              className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4"
            >
              <h3 className="text-sm font-semibold text-slate-100">Register Contracted Facility</h3>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <div className="space-y-1">
                  <label htmlFor="fac-client" className="block text-xs text-slate-400">
                    Client
                  </label>
                  <select
                    id="fac-client"
                    value={formClientId}
                    onChange={(e) => setFormClientId(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  >
                    {workspace.clients.map((cl) => (
                      <option key={cl.clientId} value={cl.clientId}>
                        {cl.clientCode} — {cl.clientName}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="fac-name" className="block text-xs text-slate-400">
                    Facility Name
                  </label>
                  <input
                    id="fac-name"
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Regional Maternal Clinic"
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="fac-hub" className="block text-xs text-slate-400">
                    Field Office / Hub
                  </label>
                  <select
                    id="fac-hub"
                    value={hubFo}
                    onChange={(e) => setHubFo(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  >
                    {HUB_OPTIONS.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="fac-lta" className="block text-xs text-slate-400">
                    Contract Rate Band
                  </label>
                  <select
                    id="fac-lta"
                    value={ltaRateId}
                    onChange={(e) => setLtaRateId(Number(e.target.value))}
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  >
                    {LTA_RATES_28.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.lookupKey}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {hubFo === 'Other' && (
                <div className="space-y-1">
                  <label htmlFor="fac-hub-other" className="block text-xs text-slate-400">
                    Specify Custom Field Office / Hub
                  </label>
                  <input
                    id="fac-hub-other"
                    type="text"
                    value={hubFoOther}
                    onChange={(e) => setHubFoOther(e.target.value)}
                    placeholder="e.g. Socotra Sub-Office"
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
                <div className="space-y-1">
                  <label htmlFor="fac-road" className="block text-xs text-slate-400">
                    Road Profile
                  </label>
                  <select
                    id="fac-road"
                    value={roadType}
                    onChange={(e) => setRoadType(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  >
                    {ROAD_TYPE_OPTIONS.map((rt) => (
                      <option key={rt} value={rt}>
                        {rt}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-liters" className="block text-xs text-slate-400">
                    Monthly Liters
                  </label>
                  <input
                    id="fac-liters"
                    type="number"
                    value={monthlyLiters}
                    onChange={(e) => setMonthlyLiters(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-months" className="block text-xs text-slate-400">
                    Months
                  </label>
                  <input
                    id="fac-months"
                    type="number"
                    value={durationMonths}
                    onChange={(e) => setDurationMonths(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-km-a" className="block text-xs text-slate-400">
                    Asphalt km
                  </label>
                  <input
                    id="fac-km-a"
                    type="number"
                    step="0.5"
                    value={kmAsphalt}
                    onChange={(e) => setKmAsphalt(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-km-n" className="block text-xs text-slate-400">
                    Non-Asph km
                  </label>
                  <input
                    id="fac-km-n"
                    type="number"
                    step="0.5"
                    value={kmNonAsphalt}
                    onChange={(e) => setKmNonAsphalt(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-km-p" className="block text-xs text-slate-400">
                    Pumpy km
                  </label>
                  <input
                    id="fac-km-p"
                    type="number"
                    step="0.5"
                    value={kmPumpy}
                    onChange={(e) => setKmPumpy(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              </div>

              {roadType === 'Other' && (
                <div className="space-y-1">
                  <label htmlFor="fac-road-other" className="block text-xs text-slate-400">
                    Specify Custom Road Type
                  </label>
                  <input
                    id="fac-road-other"
                    type="text"
                    value={roadTypeOther}
                    onChange={(e) => setRoadTypeOther(e.target.value)}
                    placeholder="e.g. Wadi seasonal crossing"
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              )}

              {error && (
                <p role="alert" className="text-xs text-red-400">
                  {error}
                </p>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddForm(false)}
                  className="px-3 py-1.5 text-xs text-slate-300 bg-slate-800 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 text-xs font-medium text-white rounded-md"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  Save Facility
                </button>
              </div>
            </form>
          )}

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Facility</th>
                    <th className="py-2.5 px-4">Client</th>
                    <th className="py-2.5 px-4">Hub / Destination</th>
                    <th className="py-2.5 px-4 text-right">Monthly (L)</th>
                    <th className="py-2.5 px-4 text-right">Route km (A/N/P)</th>
                    {role !== 'subcontractor' && (
                      <th className="py-2.5 px-4 text-right">Client Unit Rate (USD/m³)</th>
                    )}
                    {role !== 'client_who' && (
                      <th className="py-2.5 px-4 text-right">Subcontractor Cost Rate</th>
                    )}
                    {role === 'wac_admin' && (
                      <th className="py-2.5 px-4 text-right">Margin %</th>
                    )}
                    {role !== 'subcontractor' && (
                      <th className="py-2.5 px-4 text-right">Contract Budget</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredFacilities.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-8 px-4 text-center text-slate-400">
                        No facilities match the active client and subcontractor filters.
                      </td>
                    </tr>
                  ) : (
                    filteredFacilities.map((fac) => {
                      const cl = workspace.clients.find((c) => c.clientId === fac.clientId);
                      const clientRate = getEffectiveClientUnitRate(fac);
                      const rateEntry = workspace.subcontractorRates.find(
                        (r) =>
                          r.facilityId === fac.id &&
                          (!subFilter || r.subcontractorId === subFilter),
                      );
                      const rawSubCost = getFacilitySubUnitRate(
                        fac,
                        workspace.subcontractorRates,
                        subFilter,
                      );
                      const rateType = rateEntry?.rateType ?? 'per_m3';
                      const approxTripM3 = rateEntry?.truckCapacityM3 ?? 20;
                      const marginCheck = detectNegativeMargin({
                        clientUnitRateUsd: clientRate,
                        costRateUsd: rawSubCost,
                        rateType,
                        verifiedM3: rateType === 'per_trip' ? approxTripM3 : 1,
                        tripCount: 1,
                      });
                      const marginPct =
                        clientRate > 0 ? (marginCheck.spreadPerM3 / clientRate) * 100 : 0;
                      const isNeg = role === 'wac_admin' && rateEntry && marginCheck.negativeMargin;

                      return (
                        <tr
                          key={fac.id}
                          className={
                            isNeg
                              ? 'bg-red-950/30 hover:bg-red-950/45'
                              : 'hover:bg-slate-800/30'
                          }
                        >
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-100">{fac.name}</div>
                            {fac.facilityCode && (
                              <div className="text-[11px] font-mono text-slate-500">
                                {fac.facilityCode}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 font-mono text-slate-300">
                            {cl ? cl.clientCode : '—'}
                          </td>
                          <td className="py-3 px-4 text-slate-300">
                            {fac.hubFo === 'Other' && fac.hubFoOther ? fac.hubFoOther : fac.hubFo} ·{' '}
                            {fac.destination}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                            {fac.monthlyLiters.toLocaleString('en-US')}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-400">
                            {fac.kmAsphalt}/{fac.kmNonAsphalt}/{fac.kmPumpy}
                          </td>
                          {role !== 'subcontractor' && (
                            <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-100">
                              ${clientRate.toFixed(2)}
                            </td>
                          )}
                          {role !== 'client_who' && (
                            <td className="py-3 px-4 text-right font-mono tabular-nums">
                              {rateEntry ? (
                                <div className={isNeg ? 'text-red-300 font-semibold' : 'text-emerald-300'}>
                                  ${rawSubCost.toFixed(2)}{' '}
                                  <span className="text-[10px] text-slate-400">
                                    /{rateType === 'per_trip' ? 'trip' : 'm³'}
                                  </span>
                                  {rateEntry.vendorCode && (
                                    <div className="text-[10px] text-slate-500">
                                      {rateEntry.vendorCode}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-slate-500">Unassigned</span>
                              )}
                            </td>
                          )}
                          {role === 'wac_admin' && (
                            <td className="py-3 px-4 text-right font-mono tabular-nums">
                              {rateEntry ? (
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
                                <span className="text-slate-500">—</span>
                              )}
                            </td>
                          )}
                          {role !== 'subcontractor' && (
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
                              {formatUsd(calculateFacilityContractBudgetUsd(fac))}
                            </td>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subTab === 'lta' && role !== 'subcontractor' && (
        <LtaRateTable
          role={role}
          clientName={activeClient?.clientName}
          clientCode={activeClient?.clientCode}
          contractRef={activeContract?.contractRef}
          validUntil={activeContract?.validUntil}
          facilities={filteredFacilities}
          subcontractorRates={workspace.subcontractorRates}
          selectedSubcontractorId={subFilter}
        />
      )}

      {subTab === 'sub-rates' && role !== 'client_who' && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-slate-100">
              Agreed Subcontractor Haulage Rate Card
            </h3>
            <span className="text-xs font-mono text-slate-400">
              Strictly blocked (HTTP 403) from Client Portal
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Subcontractor</th>
                  <th className="py-2.5 px-4">Assigned Facility</th>
                  <th className="py-2.5 px-4">Rate Type</th>
                  {role === 'wac_admin' && (
                    <th className="py-2.5 px-4 text-right">Client Unit Rate (USD/m³)</th>
                  )}
                  <th className="py-2.5 px-4 text-right">Subcontractor Cost Rate</th>
                  {role === 'wac_admin' && (
                    <th className="py-2.5 px-4 text-right">Margin %</th>
                  )}
                  <th className="py-2.5 px-4 text-right">Water ($/m³)</th>
                  <th className="py-2.5 px-4 text-right">Asphalt ($/km)</th>
                  <th className="py-2.5 px-4 text-right">Non-Asph ($/km)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredSubRates.map((sr) => {
                  const fac = workspace.facilities.find((f) => f.id === sr.facilityId);
                  const clientRate = fac ? getEffectiveClientUnitRate(fac) : 0;
                  const costRate =
                    sr.costRateUsd && sr.costRateUsd > 0
                      ? sr.costRateUsd
                      : fac
                        ? calculateUnitRateM3(sr, fac)
                        : 0;
                  const rateType = sr.rateType ?? 'per_m3';
                  const negCheck = detectNegativeMargin({
                    clientUnitRateUsd: clientRate,
                    costRateUsd: costRate,
                    rateType,
                    verifiedM3: rateType === 'per_trip' ? sr.truckCapacityM3 ?? 20 : 1,
                    tripCount: 1,
                  });
                  const marginPct =
                    clientRate > 0 ? (negCheck.spreadPerM3 / clientRate) * 100 : 0;
                  const isNeg = role === 'wac_admin' && negCheck.negativeMargin;

                  return (
                    <tr
                      key={sr.id}
                      className={
                        isNeg
                          ? 'bg-red-950/30 hover:bg-red-950/45'
                          : 'hover:bg-slate-800/30'
                      }
                    >
                      <td className="py-3 px-4 text-slate-200">
                        <div className="font-medium">{sr.vendorName ?? sr.subcontractorName}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {sr.vendorCode ?? sr.subcontractorId}
                          {sr.truckPlate ? ` · ${sr.truckPlate}` : ''}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-medium text-slate-100">
                        {fac?.name ?? `Facility #${sr.facilityId}`}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-300">
                        {rateType}
                      </td>
                      {role === 'wac_admin' && (
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-100">
                          ${clientRate.toFixed(2)}
                        </td>
                      )}
                      <td
                        className={`py-3 px-4 text-right font-mono tabular-nums font-medium ${
                          isNeg ? 'text-red-300' : 'text-emerald-300'
                        }`}
                      >
                        ${costRate.toFixed(2)}/{rateType === 'per_trip' ? 'trip' : 'm³'}
                      </td>
                      {role === 'wac_admin' && (
                        <td className="py-3 px-4 text-right font-mono tabular-nums">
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
                        </td>
                      )}
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.waterCostM3.toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.asphaltKmRate.toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.nonAsphaltKmRate.toFixed(2)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
