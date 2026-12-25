import { FormEvent, useMemo, useState } from 'react';
import { FileSpreadsheet, Lock, Plus } from 'lucide-react';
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
import { useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { StickySaveBar } from './ui/StickySaveBar';

interface FacilitiesAndRatesProps {
  role: PortalRole;
  workspace: TenantWorkspaceData;
  selectedClientId: string;
  selectedSubcontractorId: string;
  initialSubTab?: 'facilities' | 'lta' | 'sub-rates';
  onAddFacility: (facility: Omit<HealthFacility, 'id' | 'isActive'>) => void;
  onUpdateFacility?: (facilityId: number, patch: Partial<HealthFacility>) => void | Promise<void>;
  onOpenExcelModal?: () => void;
}

export function FacilitiesAndRates({
  role,
  workspace,
  selectedClientId,
  selectedSubcontractorId,
  initialSubTab = 'facilities',
  onAddFacility,
  onUpdateFacility,
  onOpenExcelModal,
}: FacilitiesAndRatesProps) {
  const { t } = useI18n();
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const [subTab, setSubTab] = useState<'facilities' | 'lta' | 'sub-rates'>(initialSubTab);
  const [showAddForm, setShowAddForm] = useState(false);
  const [pendingEdits, setPendingEdits] = useState<Record<number, Partial<HealthFacility>>>({});

  const canEditWhoFields = role === 'wac_admin' || role === 'client_who';
  const canEditWacFields = role === 'wac_admin';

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

        {canEditWhoFields && subTab === 'facilities' && (
          <div className="flex flex-wrap items-center gap-2">
            {onOpenExcelModal && (
              <button
                type="button"
                onClick={onOpenExcelModal}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md whitespace-nowrap"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                {t('empty.importV9Workbook')}
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowAddForm((v) => !v)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              Add Facility
            </button>
          </div>
        )}
      </div>

      {subTab === 'facilities' && (
        <div className="space-y-6">
          {/* v9 Party Field Legend Banner */}
          <div className="flex flex-wrap items-center gap-2 text-[11px] rounded-lg border border-slate-800 bg-[#0F172A]/80 px-3.5 py-2">
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-950/80 border border-sky-700/60 text-sky-200 font-medium">
              {t('rbac.whoInput')}: Facility, Hub/Destination, Monthly L, Months
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-950/80 border border-emerald-700/60 text-emerald-200 font-medium">
              {t('rbac.wacInput')}: KM Asphalt / Non-Asphalt / Pumpy
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-amber-200 font-medium">
              <Lock className="w-3 h-3" /> {t('rbac.ltaLocked')}: LRPS-9176019 &amp; {t('rbac.autoCalc')}
            </span>
          </div>

          {showAddForm && canEditWhoFields && (
            <form
              onSubmit={handleAddSubmit}
              className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4"
            >
              <h3 className="text-sm font-semibold text-slate-100">
                Register Contracted Facility{' '}
                <span className="ms-2 text-[11px] font-normal text-sky-300">
                  ({role === 'client_who' ? t('rbac.whoInput') : `${t('rbac.whoInput')} + ${t('rbac.wacInput')}`})
                </span>
              </h3>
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
                    Asphalt km {!canEditWacFields && '(WAC Locked)'}
                  </label>
                  <input
                    id="fac-km-a"
                    type="number"
                    step="0.5"
                    disabled={!canEditWacFields}
                    value={canEditWacFields ? kmAsphalt : '0'}
                    onChange={(e) => setKmAsphalt(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-45 disabled:cursor-not-allowed"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-km-n" className="block text-xs text-slate-400">
                    Non-Asph km {!canEditWacFields && '(WAC Locked)'}
                  </label>
                  <input
                    id="fac-km-n"
                    type="number"
                    step="0.5"
                    disabled={!canEditWacFields}
                    value={canEditWacFields ? kmNonAsphalt : '0'}
                    onChange={(e) => setKmNonAsphalt(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-45 disabled:cursor-not-allowed"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="fac-km-p" className="block text-xs text-slate-400">
                    Pumpy km {!canEditWacFields && '(WAC Locked)'}
                  </label>
                  <input
                    id="fac-km-p"
                    type="number"
                    step="0.5"
                    disabled={!canEditWacFields}
                    value={canEditWacFields ? kmPumpy : '0'}
                    onChange={(e) => setKmPumpy(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-45 disabled:cursor-not-allowed"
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
                    <th className="py-2.5 px-4">
                      <div>Facility</div>
                      <span className="text-[9px] text-sky-400 font-normal">{t('rbac.whoInput')}</span>
                    </th>
                    <th className="py-2.5 px-4">Client</th>
                    <th className="py-2.5 px-4">
                      <div>Hub / Destination</div>
                      <span className="text-[9px] text-sky-400 font-normal">{t('rbac.whoInput')}</span>
                    </th>
                    <th className="py-2.5 px-4 text-right">
                      <div>Monthly (L) / Mo</div>
                      <span className="text-[9px] text-sky-400 font-normal">{t('rbac.whoInput')}</span>
                    </th>
                    <th className="py-2.5 px-4 text-right">
                      <div>Route km (A/N/P)</div>
                      <span className="text-[9px] text-emerald-400 font-normal">{t('rbac.wacInput')}</span>
                    </th>
                    {role !== 'subcontractor' && (
                      <th className="py-2.5 px-4 text-right">
                        <div>Client Unit Rate (USD/m³)</div>
                        <span className="text-[9px] text-amber-400 font-normal">{t('rbac.ltaLocked')}</span>
                      </th>
                    )}
                    {role !== 'client_who' && (
                      <th className="py-2.5 px-4 text-right">Subcontractor Cost Rate</th>
                    )}
                    {role === 'wac_admin' && (
                      <th className="py-2.5 px-4 text-right">Margin %</th>
                    )}
                    {role !== 'subcontractor' && (
                      <th className="py-2.5 px-4 text-right">
                        <div>Contract Budget</div>
                        <span className="text-[9px] text-amber-400 font-normal">{t('rbac.autoCalc')}</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredFacilities.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-12 px-4 text-center">
                        <div className="max-w-md mx-auto space-y-3">
                          <div className="text-sm font-semibold text-slate-100">{t('empty.facilitiesTitle')}</div>
                          <p className="text-xs text-slate-400">{t('empty.facilitiesBody')}</p>
                          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                            {canEditWhoFields && (
                              <button
                                type="button"
                                onClick={() => setShowAddForm(true)}
                                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md"
                                style={{ backgroundColor: 'var(--brand-primary)' }}
                              >
                                <Plus className="w-3.5 h-3.5" />
                                {t('empty.addFirstFacility')}
                              </button>
                            )}
                            {onOpenExcelModal && (
                              <button
                                type="button"
                                onClick={onOpenExcelModal}
                                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md"
                              >
                                <FileSpreadsheet className="w-3.5 h-3.5 text-sky-400" />
                                {t('empty.importV9Workbook')}
                              </button>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    filteredFacilities.map((origFac) => {
                      const draftPatch = pendingEdits[origFac.id];
                      const fac: HealthFacility = draftPatch ? { ...origFac, ...draftPatch } : origFac;
                      const isRowDirty = Boolean(draftPatch && Object.keys(draftPatch).length > 0);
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

                      const stageEdit = (patch: Partial<HealthFacility>) => {
                        setPendingEdits((prev) => ({
                          ...prev,
                          [origFac.id]: { ...(prev[origFac.id] || {}), ...patch },
                        }));
                      };

                      return (
                        <tr
                          key={fac.id}
                          className={
                            isRowDirty
                              ? 'bg-sky-950/25'
                              : isNeg
                                ? 'bg-red-950/30 hover:bg-red-950/45'
                                : 'hover:bg-slate-800/30'
                          }
                        >
                          <td className="py-3 px-4">
                            {canEditWhoFields && onUpdateFacility ? (
                              <input
                                type="text"
                                aria-label={`Facility name for ${origFac.name}`}
                                value={fac.name}
                                onChange={(e) => stageEdit({ name: e.target.value })}
                                className="w-full min-w-[160px] px-2 py-1 text-xs font-medium bg-[#0B1120] border border-slate-700/80 focus:border-sky-500 rounded text-slate-100"
                              />
                            ) : (
                              <div className="font-medium text-slate-100">{fac.name}</div>
                            )}
                            {fac.facilityCode && (
                              <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                                {fac.facilityCode}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 font-mono text-slate-300">
                            {cl ? cl.clientCode : '—'}
                          </td>
                          <td className="py-3 px-4 text-slate-300">
                            {canEditWhoFields && onUpdateFacility ? (
                              <select
                                aria-label={`Destination for ${origFac.name}`}
                                value={fac.ltaRateId}
                                onChange={(e) => {
                                  const rate = LTA_RATES_28.find((r) => r.id === Number(e.target.value));
                                  if (rate) {
                                    stageEdit({
                                      ltaRateId: rate.id,
                                      hubFo: rate.hubFo,
                                      destination: rate.destination,
                                    });
                                  }
                                }}
                                className="px-2 py-1 text-xs bg-[#0B1120] border border-slate-700/80 rounded text-slate-200 max-w-[190px]"
                              >
                                {LTA_RATES_28.map((r) => (
                                  <option key={r.id} value={r.id}>
                                    {r.lookupKey}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <>
                                {fac.hubFo === 'Other' && fac.hubFoOther ? fac.hubFoOther : fac.hubFo} ·{' '}
                                {fac.destination}
                              </>
                            )}
                          </td>
                          <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                            {canEditWhoFields && onUpdateFacility ? (
                              <div className="flex items-center justify-end gap-1">
                                <input
                                  type="number"
                                  min={1000}
                                  step={1000}
                                  aria-label={`Monthly liters for ${origFac.name}`}
                                  value={fac.monthlyLiters}
                                  onChange={(e) =>
                                    stageEdit({ monthlyLiters: Math.max(1000, Number(e.target.value) || 0) })
                                  }
                                  className="w-24 px-1.5 py-1 text-right text-xs font-mono bg-[#0B1120] border border-slate-700/80 rounded text-slate-100"
                                />
                                <input
                                  type="number"
                                  min={1}
                                  max={60}
                                  aria-label={`Duration months for ${origFac.name}`}
                                  value={fac.durationMonths}
                                  onChange={(e) =>
                                    stageEdit({ durationMonths: Math.max(1, Number(e.target.value) || 1) })
                                  }
                                  className="w-12 px-1 py-1 text-right text-xs font-mono bg-[#0B1120] border border-slate-700/80 rounded text-slate-300"
                                  title="Duration (Months)"
                                />
                              </div>
                            ) : (
                              `${fac.monthlyLiters.toLocaleString('en-US')} (${fac.durationMonths}m)`
                            )}
                          </td>
                          <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums text-slate-400">
                            {canEditWacFields && onUpdateFacility ? (
                              <div className="flex items-center justify-end gap-1">
                                <input
                                  type="number"
                                  min={0}
                                  step={0.5}
                                  aria-label={`Asphalt KM for ${origFac.name}`}
                                  value={fac.kmAsphalt}
                                  onChange={(e) => stageEdit({ kmAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                                  className="w-12 px-1 py-1 text-right text-xs font-mono bg-[#0B1120] border border-emerald-800/70 rounded text-slate-100"
                                  title="Asphalt KM (WAC Input)"
                                />
                                <input
                                  type="number"
                                  min={0}
                                  step={0.5}
                                  aria-label={`Non-Asphalt KM for ${origFac.name}`}
                                  value={fac.kmNonAsphalt}
                                  onChange={(e) => stageEdit({ kmNonAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                                  className="w-12 px-1 py-1 text-right text-xs font-mono bg-[#0B1120] border border-emerald-800/70 rounded text-slate-100"
                                  title="Non-Asphalt KM (WAC Input)"
                                />
                                <input
                                  type="number"
                                  min={0}
                                  step={0.5}
                                  aria-label={`Pumpy KM for ${origFac.name}`}
                                  value={fac.kmPumpy}
                                  onChange={(e) => stageEdit({ kmPumpy: Math.max(0, Number(e.target.value) || 0) })}
                                  className="w-12 px-1 py-1 text-right text-xs font-mono bg-[#0B1120] border border-emerald-800/70 rounded text-slate-100"
                                  title="Pumpy KM (WAC Input)"
                                />
                              </div>
                            ) : (
                              <span title={t('rbac.readOnlyRole')} className="inline-flex items-center gap-1 text-slate-400">
                                <Lock className="w-3 h-3 text-slate-500" />
                                {fac.kmAsphalt}/{fac.kmNonAsphalt}/{fac.kmPumpy}
                              </span>
                            )}
                          </td>
                          {role !== 'subcontractor' && (
                            <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums text-amber-200/90" title={t('rbac.ltaLocked')}>
                              ${clientRate.toFixed(2)}
                            </td>
                          )}
                          {role !== 'client_who' && (
                            <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums">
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
                            <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums">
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
                            <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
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

          <StickySaveBar
            dirtyCount={Object.keys(pendingEdits).length}
            saving={isLocked('save-facilities-batch')}
            onDiscard={() => setPendingEdits({})}
            onSave={async () => {
              if (!onUpdateFacility) return;
              const entries = Object.entries(pendingEdits);
              if (entries.length === 0) return;
              await runLocked('save-facilities-batch', async () => {
                await runWithFeedback(
                  async () => {
                    for (const [idStr, patch] of entries) {
                      await Promise.resolve(onUpdateFacility(Number(idStr), patch));
                    }
                  },
                  {
                    label: t('feedback.saving'),
                    mode: 'blocking',
                    delayShowMs: 0,
                    successMessage: `Saved ${entries.length} facility update(s)`,
                  },
                );
                setPendingEdits({});
              });
            }}
          />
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
