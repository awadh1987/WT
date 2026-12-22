import { FormEvent, useState } from 'react';
import { Plus } from 'lucide-react';
import { LTA_RATES_28 } from '../data/phase1Schema';
import { HealthFacility, PortalRole, TenantWorkspaceData } from '../types/erp';
import {
  HUB_OPTIONS,
  ROAD_TYPE_OPTIONS,
  calculateFacilityContractBudgetUsd,
  formatUsd,
  getFacilityLtaUnitRate,
  getFacilitySubUnitRate,
} from '../utils/erpLogic';
import { LtaRateTable } from './LtaRateTable';

interface FacilitiesAndRatesProps {
  role: PortalRole;
  workspace: TenantWorkspaceData;
  onAddFacility: (facility: Omit<HealthFacility, 'id' | 'isActive'>) => void;
}

export function FacilitiesAndRates({ role, workspace, onAddFacility }: FacilitiesAndRatesProps) {
  const [subTab, setSubTab] = useState<'facilities' | 'lta' | 'sub-rates'>('facilities');
  const [showAddForm, setShowAddForm] = useState(false);

  const [name, setName] = useState('');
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
    try {
      onAddFacility({
        name: name.trim(),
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
    { key: 'facilities', label: 'Health Facilities' },
    // Subcontractor MUST NOT see UNICEF/WHO LTA Rates (HTTP 403)
    ...(role !== 'subcontractor'
      ? [{ key: 'lta' as const, label: 'Locked LTA Rates (28)' }]
      : []),
    // Client MUST NOT see Subcontractor Rates (HTTP 403)
    ...(role !== 'client_who'
      ? [{ key: 'sub-rates' as const, label: 'Subcontractor Rate Card' }]
      : []),
  ];

  return (
    <div className="space-y-6">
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
            Add Health Facility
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
              <h3 className="text-sm font-semibold text-slate-100">Register Contracted Health Facility</h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="space-y-1">
                  <label htmlFor="fac-name" className="block text-xs text-slate-400">
                    Facility Name
                  </label>
                  <input
                    id="fac-name"
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Al-Wahda Maternal Clinic"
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
                    LTA Destination (LRPS-9176019)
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
                    <th className="py-2.5 px-4">Hub / Destination</th>
                    <th className="py-2.5 px-4 text-right">Monthly (L)</th>
                    <th className="py-2.5 px-4 text-right">Route km (A/N/P)</th>
                    {role !== 'subcontractor' && (
                      <th className="py-2.5 px-4 text-right">LTA Rate ($/m³)</th>
                    )}
                    {role !== 'client_who' && (
                      <th className="py-2.5 px-4 text-right">Fleet Rate ($/m³)</th>
                    )}
                    {role !== 'subcontractor' && (
                      <th className="py-2.5 px-4 text-right">Contract Budget</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {workspace.facilities.map((fac) => (
                    <tr key={fac.id} className="hover:bg-slate-800/30">
                      <td className="py-3 px-4 font-medium text-slate-100">{fac.name}</td>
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
                          ${getFacilityLtaUnitRate(fac).toFixed(2)}
                        </td>
                      )}
                      {role !== 'client_who' && (
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-300">
                          ${getFacilitySubUnitRate(fac, workspace.subcontractorRates).toFixed(2)}
                        </td>
                      )}
                      {role !== 'subcontractor' && (
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
                          {formatUsd(calculateFacilityContractBudgetUsd(fac))}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subTab === 'lta' && role !== 'subcontractor' && <LtaRateTable />}

      {subTab === 'sub-rates' && role !== 'client_who' && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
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
                  <th className="py-2.5 px-4 text-right">Water ($/m³)</th>
                  <th className="py-2.5 px-4 text-right">Asphalt ($/km)</th>
                  <th className="py-2.5 px-4 text-right">Non-Asphalt ($/km)</th>
                  <th className="py-2.5 px-4 text-right">Pumpy ($/km)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {workspace.subcontractorRates.map((sr) => {
                  const fac = workspace.facilities.find((f) => f.id === sr.facilityId);
                  return (
                    <tr key={sr.id} className="hover:bg-slate-800/30">
                      <td className="py-3 px-4 text-slate-200">{sr.subcontractorName}</td>
                      <td className="py-3 px-4 font-medium text-slate-100">
                        {fac?.name ?? `Facility #${sr.facilityId}`}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.waterCostM3.toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.asphaltKmRate.toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.nonAsphaltKmRate.toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                        ${sr.pumpyKmRate.toFixed(2)}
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
