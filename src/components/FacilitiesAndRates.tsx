import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Building2, FileEdit, FileSpreadsheet, History, Lock, Plus, Receipt, RotateCcw, Trash2 } from 'lucide-react';
import { HealthFacility, LtaRateRow, PortalRole, TenantWorkspaceData } from '../types/erp';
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
import { computeV1SubRateLine, computeV9BudgetLine } from '../utils/workbookFormulas';
import { LtaRateTable } from './LtaRateTable';
import { useI18n } from '../i18n/I18nContext';
import { createIdempotencyKey, useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { StickySaveBar } from './ui/StickySaveBar';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';
import { EntityActionBar } from './ui/EntityActionBar';
import { GuidedEmptyState } from './ui/GuidedEmptyState';
import { AttachmentChipBar } from './AttachmentChipBar';
import { notifyWorkspaceMutated, subscribeWorkspaceSync } from '../utils/workspaceSync';
import {
  AmendFieldSpec,
  RestoreRowButton,
  RowAmendModal,
  RowHistoryModal,
  RowSoftDeleteModal,
  WorkbookEntityType,
  restoreWorkbookEntityRequest,
} from './ui/RowAuditActionModals';

interface NativeV1RateLine {
  id: number;
  subcontractor_id?: string | null;
  facility_id?: number | null;
  facility_name: string;
  governorate_area: string;
  assigned_monthly_liters: number;
  duration_months: number;
  water_rate_usd_m3: number;
  asphalt_rate_usd_km: number;
  non_asphalt_rate_usd_km: number;
  pumpy_rate_usd_km: number;
  km_asphalt: number;
  km_non_asphalt: number;
  km_pumpy: number;
  assigned_monthly_m3: number;
  total_assigned_liters: number;
  total_rate_usd_m3: number;
  unit_rate_usd_liter: number;
  monthly_payable_usd: number;
  contracted_payable_usd: number;
  delivered_liters: number;
  earned_usd: number;
  remaining_balance_usd: number;
  version?: number;
  deleted_at?: string | null;
}

interface FacilitiesAndRatesProps {
  role: PortalRole;
  workspace: TenantWorkspaceData;
  selectedClientId: string;
  selectedSubcontractorId: string;
  initialSubTab?: 'facilities' | 'lta' | 'sub-rates';
  onAddFacility: (facility: Omit<HealthFacility, 'id' | 'isActive'>) => void;
  onUpdateFacility?: (facilityId: number, patch: Partial<HealthFacility>) => void | Promise<void>;
  onOpenExcelModal?: () => void;
  onOpenImport?: (entityHint?: string) => void;
  onResetFilters?: () => void;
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
  onOpenImport,
  onResetFilters,
}: FacilitiesAndRatesProps) {
  const { t } = useI18n();
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const [subTab, setSubTab] = useState<'facilities' | 'lta' | 'sub-rates'>(initialSubTab);
  const [showAddForm, setShowAddForm] = useState(false);
  const [pendingEdits, setPendingEdits] = useState<Record<number, Partial<HealthFacility>>>({});
  const [showDeletedFacilities, setShowDeletedFacilities] = useState(false);
  const [showDeletedSubRates, setShowDeletedSubRates] = useState(false);
  const [deletedFacilityIds, setDeletedFacilityIds] = useState<Set<number>>(() => new Set());
  const [amendTarget, setAmendTarget] = useState<{
    entityType: WorkbookEntityType;
    entityId: number;
    entityTitle: string;
    version?: number;
    fields: AmendFieldSpec[];
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{
    entityType: WorkbookEntityType;
    entityId: number;
    entityTitle: string;
  } | null>(null);
  const [historyTarget, setHistoryTarget] = useState<{
    entityType: WorkbookEntityType;
    entityId: number;
    entityTitle: string;
  } | null>(null);

  // Native WAC Subcontractor v1 Rate Card state
  const [v1RateLines, setV1RateLines] = useState<NativeV1RateLine[]>([]);
  const [liveLtaRates, setLiveLtaRates] = useState<LtaRateRow[]>([]);
  const [showAddV1Form, setShowAddV1Form] = useState(false);
  const [v1Error, setV1Error] = useState<string | null>(null);
  const [v1SubId, setV1SubId] = useState<string>(workspace.subcontractors[0]?.subcontractorId ?? '');
  const [v1FacId, setV1FacId] = useState<number>(workspace.facilities[0]?.id ?? 0);
  const [v1FacName, setV1FacName] = useState('');
  const [v1GovArea, setV1GovArea] = useState('Aden');
  const [v1MonthlyL, setV1MonthlyL] = useState('100000');
  const [v1Months, setV1Months] = useState('3');
  const [v1WaterRate, setV1WaterRate] = useState('0.75');
  const [v1AsphRate, setV1AsphRate] = useState('0.50');
  const [v1NonAsphRate, setV1NonAsphRate] = useState('0.60');
  const [v1PumpyRate, setV1PumpyRate] = useState('0.75');
  const [v1KmAsph, setV1KmAsph] = useState('10');
  const [v1KmNonAsph, setV1KmNonAsph] = useState('0');
  const [v1KmPumpy, setV1KmPumpy] = useState('0');

  const loadV1RateLines = useCallback(async () => {
    if (role === 'client_who') return;
    try {
      const res = await fetch('/api/workbooks/v1/rate-lines', {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as { items?: NativeV1RateLine[] };
      if (Array.isArray(data.items)) {
        setV1RateLines(data.items);
      }
    } catch {
      // Offline fallback uses workspace.subcontractorRates
    }
  }, [role]);

  const loadLiveLtaRates = useCallback(async () => {
    if (role === 'subcontractor') return;
    try {
      const endpoint = role === 'wac_admin' ? '/api/admin/lta-rates' : '/api/client/lta-rates';
      const res = await fetch(endpoint, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const rows = (await res.json()) as Array<Record<string, unknown>>;
      if (Array.isArray(rows)) {
        setLiveLtaRates(
          rows.map((r) => ({
            id: Number(r.id),
            rateCode: r.rate_code ? String(r.rate_code) : undefined,
            hubFo: String(r.hub_fo ?? ''),
            governorate: r.governorate ? String(r.governorate) : undefined,
            destination: String(r.destination ?? ''),
            lookupKey: String(r.lookup_key ?? `${r.hub_fo ?? ''} | ${r.destination ?? ''}`),
            clientUnitRateUsd: r.client_unit_rate_usd != null ? Number(r.client_unit_rate_usd) : Number(r.water_cost_m3 ?? 0),
            waterCostM3: Number(r.water_cost_m3 ?? 0),
            asphaltKmRate: Number(r.asphalt_km_rate ?? 0),
            nonAsphaltKmRate: Number(r.non_asphalt_km_rate ?? 0),
            pumpyKmRate: Number(r.pumpy_km_rate ?? 0),
            ltaRef: String(r.lta_ref ?? ''),
            validUntil: r.valid_until ? String(r.valid_until).slice(0, 10) : '',
            isLocked: Boolean(r.is_locked ?? false),
          })),
        );
      }
    } catch {
      // Offline fallback keeps empty user-driven list
    }
  }, [role]);

  useEffect(() => {
    void loadV1RateLines();
    void loadLiveLtaRates();
    const unsub = subscribeWorkspaceSync(() => {
      void loadV1RateLines();
      void loadLiveLtaRates();
    });
    return unsub;
  }, [loadV1RateLines, loadLiveLtaRates]);

  const v1LivePreview = useMemo(
    () =>
      computeV1SubRateLine({
        assignedMonthlyLiters: Number(v1MonthlyL) || 0,
        durationMonths: Number(v1Months) || 1,
        waterRateUsdM3: Number(v1WaterRate) || 0,
        asphaltRateUsdKm: Number(v1AsphRate) || 0,
        nonAsphaltRateUsdKm: Number(v1NonAsphRate) || 0,
        pumpyRateUsdKm: Number(v1PumpyRate) || 0,
        kmAsphalt: Number(v1KmAsph) || 0,
        kmNonAsphalt: Number(v1KmNonAsph) || 0,
        kmPumpy: Number(v1KmPumpy) || 0,
      }),
    [v1MonthlyL, v1Months, v1WaterRate, v1AsphRate, v1NonAsphRate, v1PumpyRate, v1KmAsph, v1KmNonAsph, v1KmPumpy],
  );

  async function handleSaveV1RateLine(e: FormEvent) {
    e.preventDefault();
    setV1Error(null);
    const matchedFac = workspace.facilities.find((f) => f.id === v1FacId);
    const facName = v1FacName.trim() || matchedFac?.name || '';
    if (!facName) {
      setV1Error('Select a facility or enter a facility name.');
      return;
    }
    await runLocked('create-v1-rate-line', async () => {
      await runWithFeedback(
        async () => {
          const res = await fetch('/api/workbooks/v1/rate-lines', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey('/api/workbooks/v1/rate-lines'),
            },
            body: JSON.stringify({
              subcontractor_id: v1SubId || undefined,
              facility_id: v1FacId || undefined,
              facility_name: facName,
              governorate_area: v1GovArea.trim(),
              assigned_monthly_liters: Math.max(1000, Math.round(Number(v1MonthlyL) || 100000)),
              duration_months: Math.max(1, Math.round(Number(v1Months) || 1)),
              water_rate_usd_m3: Math.max(0, Number(v1WaterRate) || 0),
              asphalt_rate_usd_km: Math.max(0, Number(v1AsphRate) || 0),
              non_asphalt_rate_usd_km: Math.max(0, Number(v1NonAsphRate) || 0),
              pumpy_rate_usd_km: Math.max(0, Number(v1PumpyRate) || 0),
              km_asphalt: Math.max(0, Number(v1KmAsph) || 0),
              km_non_asphalt: Math.max(0, Number(v1KmNonAsph) || 0),
              km_pumpy: Math.max(0, Number(v1KmPumpy) || 0),
            }),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { detail?: string };
            throw new Error(err.detail || `HTTP ${res.status} saving subcontractor rate line.`);
          }
          const created = (await res.json()) as NativeV1RateLine;
          setV1RateLines((prev) => [...prev, created]);
          setV1FacName('');
          setShowAddV1Form(false);
          notifyWorkspaceMutated(['rate_lines', 'facilities'], 'FacilitiesAndRates');
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: 'Saved Subcontractor Rate Line (v1)',
        },
      ).catch((err) => {
        setV1Error(err instanceof Error ? err.message : 'Unable to save subcontractor rate line.');
      });
    });
  }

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

  const [deletedFacilitiesOverlay, setDeletedFacilitiesOverlay] = useState<HealthFacility[]>([]);

  useEffect(() => {
    if (!showDeletedFacilities || role !== 'wac_admin') {
      setDeletedFacilitiesOverlay([]);
      return;
    }
    let cancelled = false;
    fetch('/api/admin/facilities?include_deleted=true', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((rows: Array<Record<string, unknown>> | null) => {
        if (cancelled || !Array.isArray(rows)) return;
        setDeletedFacilitiesOverlay(
          rows
            .filter((f) => Boolean(f.deleted_at) || f.is_active === false)
            .map((f) => ({
              id: Number(f.id),
              clientId: f.client_id ? String(f.client_id) : undefined,
              facilityCode: f.facility_code ? String(f.facility_code) : undefined,
              name: String(f.name ?? ''),
              hubFo: String(f.hub_fo ?? 'Aden FO'),
              destination: String(f.destination ?? 'Aden'),
              ltaRateId: Number(f.lta_rate_id ?? 1),
              monthlyLiters: Number(f.monthly_liters ?? 100000),
              durationMonths: Number(f.duration_months ?? 3),
              kmAsphalt: Number(f.km_asphalt ?? 0),
              kmNonAsphalt: Number(f.km_non_asphalt ?? 0),
              kmPumpy: Number(f.km_pumpy ?? 0),
              isActive: Boolean(f.is_active ?? false),
              deletedAt: f.deleted_at ? String(f.deleted_at) : null,
            })),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showDeletedFacilities, role, workspace.facilities.length]);

  const filteredFacilities = useMemo(() => {
    const existingIds = new Set(workspace.facilities.map((f) => f.id));
    const combined = [
      ...workspace.facilities,
      ...(showDeletedFacilities ? deletedFacilitiesOverlay.filter((d) => !existingIds.has(d.id)) : []),
    ];
    return combined.filter((f) => {
      const isSoftDeleted = deletedFacilityIds.has(f.id) || f.isActive === false || Boolean(f.deletedAt);
      if (!showDeletedFacilities && isSoftDeleted) return false;
      const matchesClient = !clientFilter || f.clientId === clientFilter;
      const matchesSub =
        !subFilter ||
        workspace.subcontractorRates.some(
          (r) => r.facilityId === f.id && r.subcontractorId === subFilter,
        );
      return matchesClient && matchesSub;
    });
  }, [workspace.facilities, workspace.subcontractorRates, clientFilter, subFilter, showDeletedFacilities, deletedFacilityIds, deletedFacilitiesOverlay]);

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

    const selectedLta = liveLtaRates.find((r) => r.id === ltaRateId) ?? liveLtaRates[0];
    const targetClientId = formClientId || workspace.clients[0]?.clientId;
    const matchedContract = workspace.contracts.find((c) => c.clientId === targetClientId);
    try {
      onAddFacility({
        name: name.trim(),
        clientId: targetClientId,
        contractId: matchedContract?.contractId,
        hubFo: hubFo === 'Other' ? 'Other' : selectedLta?.hubFo || hubFo,
        hubFoOther: hubFo === 'Other' ? hubFoOther.trim() : undefined,
        destination: selectedLta?.destination || (hubFo === 'Other' ? hubFoOther.trim() : hubFo),
        ltaRateId: selectedLta?.id ?? 0,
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
          <EntityActionBar
            addLabel={t('empty.addFirstFacility')}
            onAdd={() => setShowAddForm((v) => !v)}
            onImport={onOpenImport ? () => onOpenImport(t('wb.sheet.budget')) : undefined}
            canAdd={canEditWhoFields}
            canImport={Boolean(onOpenImport)}
          />
        )}
      </div>

      {subTab === 'facilities' && (
        <div className="space-y-6">
          {/* v9 Party Field Legend Banner + Show Deleted Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] rounded-lg border border-slate-800 bg-[#0F172A]/80 px-3.5 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <WorkbookFieldBadge kind="who_input" extra="· Facility, Hub/Dest, Liters/Mo, Months" />
              <WorkbookFieldBadge kind="wac_input" extra="· KM Asphalt / Non-Asphalt / Pumpy" />
              <WorkbookFieldBadge kind="lta_locked" />
              <WorkbookFieldBadge kind="auto_calculated" extra="· Unit Rates & Totals" />
            </div>
            {role === 'wac_admin' && (
              <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showDeletedFacilities}
                  onChange={(e) => setShowDeletedFacilities(e.target.checked)}
                />
                <span>{t('rowActions.showDeleted')}</span>
              </label>
            )}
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
                    {liveLtaRates.length === 0 ? (
                      <option value={0}>{t('lta.noRatesDropdown')}</option>
                    ) : (
                      liveLtaRates.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.lookupKey}
                        </option>
                      ))
                    )}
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
                    Asphalt km {!canEditWacFields && t('fac.vendorLocked')}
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
                    Non-Asph km {!canEditWacFields && t('fac.vendorLocked')}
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
                    Pumpy km {!canEditWacFields && t('fac.vendorLocked')}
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
                        <div>LTA Rate ($/m³ · $/L)</div>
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
                        <div>Monthly / Period Cost</div>
                        <span className="text-[9px] text-amber-400 font-normal">{t('rbac.autoCalc')}</span>
                      </th>
                    )}
                    <th className="py-2.5 px-4 text-right">{t('rowActions.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredFacilities.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="p-6">
                        {workspace.facilities.length > 0 ? (
                          <div className="max-w-md mx-auto py-6 text-center space-y-3">
                            <div className="text-sm font-semibold text-slate-100">
                              {workspace.facilities.length} facility record(s) hidden by active filter
                            </div>
                            <p className="text-xs text-slate-400">
                              Clear the Client or Subcontractor filter to view all registered health facilities.
                            </p>
                            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                              {onResetFilters && (
                                <button
                                  type="button"
                                  onClick={onResetFilters}
                                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md"
                                  style={{ backgroundColor: 'var(--brand-primary)' }}
                                >
                                  <RotateCcw className="w-3.5 h-3.5" />
                                  {t('matrix.resetFilters')}
                                </button>
                              )}
                            </div>
                          </div>
                        ) : (
                          <GuidedEmptyState
                            icon={Building2}
                            title={t('empty.facilitiesTitle')}
                            description={t('empty.facilitiesBody')}
                            primaryAction={
                              canEditWhoFields
                                ? {
                                    label: t('empty.addFirstFacility'),
                                    onClick: () => setShowAddForm(true),
                                    icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                                  }
                                : undefined
                            }
                            secondaryAction={
                              onOpenImport
                                ? {
                                    label: t('empty.importClientExcel'),
                                    onClick: () => onOpenImport(t('wb.sheet.budget')),
                                    icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
                                  }
                                : undefined
                            }
                            compact
                          />
                        )}
                      </td>
                    </tr>
                  ) : (
                    filteredFacilities.map((origFac) => {
                      const draftPatch = pendingEdits[origFac.id];
                      const fac: HealthFacility = draftPatch ? { ...origFac, ...draftPatch } : origFac;
                      const isRowDirty = Boolean(draftPatch && Object.keys(draftPatch).length > 0);
                      const cl = workspace.clients.find((c) => c.clientId === fac.clientId);
                      const matchedLta =
                        liveLtaRates.find((r) => r.id === fac.ltaRateId) ??
                        liveLtaRates.find(
                          (r) => r.destination.toLowerCase() === (fac.destination || '').toLowerCase(),
                        );
                      const v9Calc = computeV9BudgetLine({
                        monthlyLiters: fac.monthlyLiters,
                        durationMonths: fac.durationMonths,
                        kmAsphalt: fac.kmAsphalt,
                        kmNonAsphalt: fac.kmNonAsphalt,
                        kmPumpy: fac.kmPumpy,
                        ltaWaterRate: matchedLta?.waterCostM3 ?? 0,
                        ltaAsphaltKmRate: matchedLta?.asphaltKmRate ?? 0,
                        ltaNonAsphaltKmRate: matchedLta?.nonAsphaltKmRate ?? 0,
                        ltaPumpyKmRate: matchedLta?.pumpyKmRate ?? 0,
                      });
                      const clientRate =
                        v9Calc.totalUnitRateUsdM3 > 0
                          ? v9Calc.totalUnitRateUsdM3
                          : getEffectiveClientUnitRate(fac);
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
                                  const rate = liveLtaRates.find((r) => r.id === Number(e.target.value));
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
                                {liveLtaRates.length === 0 ? (
                                  <option value={fac.ltaRateId || 0}>
                                    {fac.hubFo} | {fac.destination}
                                  </option>
                                ) : (
                                  liveLtaRates.map((r) => (
                                    <option key={r.id} value={r.id}>
                                      {r.lookupKey}
                                    </option>
                                  ))
                                )}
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
                                  title={t('wb.col.kmAsphalt')}
                                />
                                <input
                                  type="number"
                                  min={0}
                                  step={0.5}
                                  aria-label={`Non-Asphalt KM for ${origFac.name}`}
                                  value={fac.kmNonAsphalt}
                                  onChange={(e) => stageEdit({ kmNonAsphalt: Math.max(0, Number(e.target.value) || 0) })}
                                  className="w-12 px-1 py-1 text-right text-xs font-mono bg-[#0B1120] border border-emerald-800/70 rounded text-slate-100"
                                  title={t('wb.col.kmNonAsphalt')}
                                />
                                <input
                                  type="number"
                                  min={0}
                                  step={0.5}
                                  aria-label={`Pumpy KM for ${origFac.name}`}
                                  value={fac.kmPumpy}
                                  onChange={(e) => stageEdit({ kmPumpy: Math.max(0, Number(e.target.value) || 0) })}
                                  className="w-12 px-1 py-1 text-right text-xs font-mono bg-[#0B1120] border border-emerald-800/70 rounded text-slate-100"
                                  title={t('wb.col.kmPumpy')}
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
                            <td dir="ltr" className="py-3 px-4 text-right font-mono tabular-nums text-amber-200/90">
                              <FormulaTooltip
                                workbook="Client v9"
                                badgeKind="lta_locked"
                                cellRef="Budget Breakdown!S7"
                                formula='=IF(C7="","",R7+K7+N7+Q7)'
                                inputsSummary={`Water $${v9Calc.ltaWaterRate.toFixed(2)} + Road $${v9Calc.roadRateUsdM3.toFixed(2)} (${fac.kmAsphalt}A/${fac.kmNonAsphalt}NA/${fac.kmPumpy}P km) = $${clientRate.toFixed(2)}/m³ ($${v9Calc.unitRateUsdLiter.toFixed(5)}/L)`}
                              >
                                <div className="text-right">
                                  <div>${clientRate.toFixed(2)}/m³</div>
                                  <div className="text-[10px] text-slate-400">${v9Calc.unitRateUsdLiter.toFixed(5)}/L</div>
                                </div>
                              </FormulaTooltip>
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
                              <FormulaTooltip
                                workbook="Client v9"
                                badgeKind="auto_calculated"
                                cellRef="Budget Breakdown!V7"
                                formula='=IF(OR(U7="",F7=""),"",U7*F7)'
                                inputsSummary={`${v9Calc.monthlyM3.toFixed(1)} m³/mo × $${clientRate.toFixed(2)}/m³ = ${formatUsd(v9Calc.monthlyCostUsd)}/mo × ${fac.durationMonths} mo = ${formatUsd(v9Calc.totalPeriodCostUsd || calculateFacilityContractBudgetUsd(fac))}`}
                              >
                                <div className="text-right">
                                  <div>{formatUsd(v9Calc.totalPeriodCostUsd || calculateFacilityContractBudgetUsd(fac))}</div>
                                  <div className="text-[10px] text-slate-400">
                                    {formatUsd(v9Calc.monthlyCostUsd)}/mo · {v9Calc.totalM3.toLocaleString('en-US')} m³
                                  </div>
                                </div>
                              </FormulaTooltip>
                            </td>
                          )}
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {canEditWhoFields && !deletedFacilityIds.has(origFac.id) && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setAmendTarget({
                                      entityType: 'facility',
                                      entityId: origFac.id,
                                      entityTitle: origFac.name,
                                      fields: [
                                        { key: 'name', label: t('fac.amend.facilityName'), type: 'text', value: origFac.name },
                                        { key: 'monthly_liters', label: t('fac.amend.monthlyLiters'), type: 'number', value: origFac.monthlyLiters, min: 1000, step: 1000 },
                                        { key: 'duration_months', label: t('fac.amend.durationMonths'), type: 'number', value: origFac.durationMonths, min: 1, step: 1 },
                                        { key: 'km_asphalt', label: t('fac.amend.kmAsphalt'), type: 'number', value: origFac.kmAsphalt, min: 0, step: 0.5, readOnly: !canEditWacFields },
                                        { key: 'km_non_asphalt', label: t('fac.amend.kmNonAsphalt'), type: 'number', value: origFac.kmNonAsphalt, min: 0, step: 0.5, readOnly: !canEditWacFields },
                                        { key: 'km_pumpy', label: t('fac.amend.kmPumpy'), type: 'number', value: origFac.kmPumpy, min: 0, step: 0.5, readOnly: !canEditWacFields },
                                      ],
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-sky-700/60 bg-sky-950/60 text-sky-200 hover:bg-sky-900/60"
                                >
                                  <FileEdit className="w-3 h-3" aria-hidden="true" />
                                  {t('rowActions.amend')}
                                </button>
                              )}
                              {role === 'wac_admin' &&
                                (deletedFacilityIds.has(origFac.id) || origFac.isActive === false ? (
                                  <RestoreRowButton
                                    label={t('rowActions.restore')}
                                    onClick={() => {
                                      void runWithFeedback(
                                        async () => {
                                          await restoreWorkbookEntityRequest('facility', origFac.id).catch(() => undefined);
                                          setDeletedFacilityIds((prev) => {
                                            const next = new Set(prev);
                                            next.delete(origFac.id);
                                            return next;
                                          });
                                          await Promise.resolve(onUpdateFacility?.(origFac.id, { isActive: true }));
                                        },
                                        { label: t('feedback.saving'), mode: 'blocking', delayShowMs: 0, successMessage: `Restored ${origFac.name}` },
                                      );
                                    }}
                                  />
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setDeleteTarget({
                                        entityType: 'facility',
                                        entityId: origFac.id,
                                        entityTitle: origFac.name,
                                      })
                                    }
                                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-red-800/60 bg-red-950/50 text-red-200 hover:bg-red-900/60"
                                  >
                                    <Trash2 className="w-3 h-3" aria-hidden="true" />
                                    {t('rowActions.softDelete')}
                                  </button>
                                ))}
                              <button
                                type="button"
                                onClick={() =>
                                  setHistoryTarget({
                                    entityType: 'facility',
                                    entityId: origFac.id,
                                    entityTitle: origFac.name,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white"
                              >
                                <History className="w-3 h-3 text-slate-400" aria-hidden="true" />
                                {t('rowActions.history')}
                              </button>
                            </div>
                            <div className="mt-1 flex justify-end">
                              <AttachmentChipBar
                                entityType="facility"
                                entityId={String(origFac.id)}
                                role={role === 'wac_admin' ? 'vendor_admin' : 'client_portal'}
                                defaultDocType="contract"
                                ownerClientId={origFac.clientId}
                                compact
                              />
                            </div>
                          </td>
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
          onOpenImport={onOpenImport}
          onRatesChanged={setLiveLtaRates}
        />
      )}

      {subTab === 'sub-rates' && role !== 'client_who' && (
        <div className="space-y-4">
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div className="text-start">
                <h3 className="text-sm font-semibold text-slate-100">
                  {t('rates.subRateCardTitle')}
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {t('rates.subRateCardSubtitle')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {role === 'wac_admin' && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={showDeletedSubRates}
                      onChange={(e) => setShowDeletedSubRates(e.target.checked)}
                    />
                    <span>{t('rowActions.showDeleted')}</span>
                  </label>
                )}
                {role === 'wac_admin' && (
                  <EntityActionBar
                    size="sm"
                    addLabel={t('rates.addSubRateLine')}
                    onAdd={() => {
                      setShowAddV1Form((v) => !v);
                      setV1Error(null);
                    }}
                    onImport={onOpenImport ? () => onOpenImport(t('wb.sheet.rateCard')) : undefined}
                    canAdd={role === 'wac_admin'}
                    canImport={Boolean(onOpenImport)}
                  />
                )}
              </div>
            </div>

            {v1Error && (
              <div className="mx-5 mt-3 rounded border border-red-700/70 bg-red-950/50 px-3 py-2 text-xs text-red-200">
                {v1Error}
              </div>
            )}

            {showAddV1Form && role === 'wac_admin' && (
              <form
                onSubmit={handleSaveV1RateLine}
                className="p-5 border-b border-slate-800 bg-slate-950/60 space-y-4 text-xs"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <label className="space-y-1">
                    <span className="text-slate-400">Subcontractor</span>
                    <select
                      value={v1SubId}
                      onChange={(e) => setV1SubId(e.target.value)}
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    >
                      <option value="">Unassigned / General</option>
                      {workspace.subcontractors.map((s) => (
                        <option key={s.subcontractorId} value={s.subcontractorId}>
                          {s.vendorCode} — {s.vendorName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Facility</span>
                    <select
                      value={v1FacId}
                      onChange={(e) => {
                        const fid = Number(e.target.value);
                        setV1FacId(fid);
                        const f = workspace.facilities.find((x) => x.id === fid);
                        if (f) {
                          setV1FacName(f.name);
                          setV1GovArea(f.governorate || f.destination || 'Aden');
                          setV1KmAsph(String(f.kmAsphalt));
                          setV1KmNonAsph(String(f.kmNonAsphalt));
                          setV1KmPumpy(String(f.kmPumpy));
                        }
                      }}
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    >
                      <option value={0}>Custom Facility Name</option>
                      {workspace.facilities.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name} ({f.destination})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Facility Name *</span>
                    <input
                      type="text"
                      value={v1FacName}
                      onChange={(e) => setV1FacName(e.target.value)}
                      placeholder="e.g. Al-Sadaqa Hospital"
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Governorate / Area</span>
                    <input
                      type="text"
                      value={v1GovArea}
                      onChange={(e) => setV1GovArea(e.target.value)}
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Assigned Monthly (Liters)</span>
                    <input
                      type="number"
                      dir="ltr"
                      min={1000}
                      step={1000}
                      value={v1MonthlyL}
                      onChange={(e) => setV1MonthlyL(e.target.value)}
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Duration (Months)</span>
                    <input
                      type="number"
                      dir="ltr"
                      min={1}
                      value={v1Months}
                      onChange={(e) => setV1Months(e.target.value)}
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Water ($/m³)</span>
                    <input
                      type="number"
                      dir="ltr"
                      step={0.05}
                      min={0}
                      value={v1WaterRate}
                      onChange={(e) => setV1WaterRate(e.target.value)}
                      className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                    />
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    <label className="space-y-1">
                      <span className="text-slate-400 text-[10px]">Asph $/km</span>
                      <input type="number" dir="ltr" step={0.05} min={0} value={v1AsphRate} onChange={(e) => setV1AsphRate(e.target.value)} className="w-full px-1.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400 text-[10px]">Non-A $/km</span>
                      <input type="number" dir="ltr" step={0.05} min={0} value={v1NonAsphRate} onChange={(e) => setV1NonAsphRate(e.target.value)} className="w-full px-1.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400 text-[10px]">Pumpy $/km</span>
                      <input type="number" dir="ltr" step={0.05} min={0} value={v1PumpyRate} onChange={(e) => setV1PumpyRate(e.target.value)} className="w-full px-1.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                    </label>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 lg:col-span-2">
                    <label className="space-y-1">
                      <span className="text-slate-400 text-[10px]">KM Asphalt</span>
                      <input type="number" dir="ltr" step={0.5} min={0} value={v1KmAsph} onChange={(e) => setV1KmAsph(e.target.value)} className="w-full px-2 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400 text-[10px]">KM Non-Asphalt</span>
                      <input type="number" dir="ltr" step={0.5} min={0} value={v1KmNonAsph} onChange={(e) => setV1KmNonAsph(e.target.value)} className="w-full px-2 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400 text-[10px]">KM Pumpy</span>
                      <input type="number" dir="ltr" step={0.5} min={0} value={v1KmPumpy} onChange={(e) => setV1KmPumpy(e.target.value)} className="w-full px-2 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono" />
                    </label>
                  </div>
                  <div dir="ltr" className="lg:col-span-2 rounded border border-emerald-800/50 bg-emerald-950/25 px-3 py-2 flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                    <span className="text-emerald-300">Rate: ${v1LivePreview.totalRateUsdM3.toFixed(2)}/m³ (${v1LivePreview.unitRateUsdLiter.toFixed(5)}/L)</span>
                    <span className="text-slate-200">Monthly: {formatUsd(v1LivePreview.monthlyPayableUsd)}</span>
                    <span className="text-amber-300 font-semibold">Contract: {formatUsd(v1LivePreview.contractedPayableUsd)}</span>
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddV1Form(false)}
                    className="px-3 py-1.5 rounded bg-slate-800 text-slate-300"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isLocked('create-v1-rate-line')}
                    className="px-4 py-1.5 rounded font-medium text-white disabled:opacity-50"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    Save Rate Line (v1)
                  </button>
                </div>
              </form>
            )}

            {v1RateLines.length > 0 && (
              <div className="overflow-x-auto border-b border-slate-800">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-900/70 text-slate-400 font-medium">
                      <th className="py-2.5 px-4">Facility / Area</th>
                      <th className="py-2.5 px-3 text-right">Assigned (L/Mo · Mo)</th>
                      <th className="py-2.5 px-3 text-right">Water / Road KM</th>
                      <th className="py-2.5 px-3 text-right">Total Rate ($/m³ · $/L)</th>
                      <th className="py-2.5 px-3 text-right">Monthly Payable</th>
                      <th className="py-2.5 px-3 text-right">Contracted Payable</th>
                      <th className="py-2.5 px-3 text-right">Earned USD</th>
                      <th className="py-2.5 px-4 text-right">Remaining Balance</th>
                      <th className="py-2.5 px-4 text-right">{t('rowActions.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {v1RateLines
                      .filter((ln) => showDeletedSubRates || !ln.deleted_at)
                      .map((ln) => (
                      <tr key={ln.id} className={ln.deleted_at ? 'bg-red-950/20 opacity-70' : 'hover:bg-slate-800/30'}>
                        <td className="py-2.5 px-4 text-slate-100">
                          <div className="font-medium">{ln.facility_name}</div>
                          <div className="text-[10px] text-slate-400">{ln.governorate_area || '—'}</div>
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                          {Number(ln.assigned_monthly_liters).toLocaleString('en-US')} L · {ln.duration_months}m
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                          ${Number(ln.water_rate_usd_m3).toFixed(2)} · {ln.km_asphalt}/{ln.km_non_asphalt}/{ln.km_pumpy} km
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-300">
                          <div>${Number(ln.total_rate_usd_m3).toFixed(2)}/m³</div>
                          <div className="text-[10px] text-slate-400">${Number(ln.unit_rate_usd_liter).toFixed(5)}/L</div>
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                          {formatUsd(Number(ln.monthly_payable_usd))}
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-100 font-medium">
                          {formatUsd(Number(ln.contracted_payable_usd))}
                        </td>
                        <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-sky-300">
                          {formatUsd(Number(ln.earned_usd))}
                        </td>
                        <td dir="ltr" className="py-2.5 px-4 text-right font-mono tabular-nums text-amber-300 font-medium">
                          {formatUsd(Number(ln.remaining_balance_usd))}
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {role === 'wac_admin' && !ln.deleted_at && (
                              <button
                                type="button"
                                onClick={() =>
                                  setAmendTarget({
                                    entityType: 'subcontractor_rate_line',
                                    entityId: ln.id,
                                    entityTitle: ln.facility_name,
                                    version: ln.version,
                                    fields: [
                                      { key: 'assigned_monthly_liters', label: 'Assigned Monthly (L)', type: 'number', value: ln.assigned_monthly_liters, min: 1000, step: 1000 },
                                      { key: 'duration_months', label: 'Duration (Months)', type: 'number', value: ln.duration_months, min: 1, step: 1 },
                                      { key: 'water_rate_usd_m3', label: 'Water ($/m³)', type: 'number', value: ln.water_rate_usd_m3, min: 0, step: 0.05 },
                                      { key: 'asphalt_rate_usd_km', label: 'Asphalt ($/km)', type: 'number', value: ln.asphalt_rate_usd_km, min: 0, step: 0.05 },
                                      { key: 'km_asphalt', label: 'KM Asphalt', type: 'number', value: ln.km_asphalt, min: 0, step: 0.5 },
                                      { key: 'km_non_asphalt', label: 'KM Non-Asphalt', type: 'number', value: ln.km_non_asphalt, min: 0, step: 0.5 },
                                    ],
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-sky-700/60 bg-sky-950/60 text-sky-200 hover:bg-sky-900/60"
                              >
                                <FileEdit className="w-3 h-3" aria-hidden="true" />
                                {t('rowActions.amend')}
                              </button>
                            )}
                            {role === 'wac_admin' &&
                              (ln.deleted_at ? (
                                <RestoreRowButton
                                  label={t('rowActions.restore')}
                                  onClick={() => {
                                    void runWithFeedback(
                                      async () => {
                                        await restoreWorkbookEntityRequest('subcontractor_rate_line', ln.id);
                                        await loadV1RateLines();
                                      },
                                      { label: t('feedback.saving'), mode: 'blocking', delayShowMs: 0, successMessage: `Restored ${ln.facility_name}` },
                                    );
                                  }}
                                />
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setDeleteTarget({
                                      entityType: 'subcontractor_rate_line',
                                      entityId: ln.id,
                                      entityTitle: ln.facility_name,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-red-800/60 bg-red-950/50 text-red-200 hover:bg-red-900/60"
                                >
                                  <Trash2 className="w-3 h-3" aria-hidden="true" />
                                  {t('rowActions.softDelete')}
                                </button>
                              ))}
                            <button
                              type="button"
                              onClick={() =>
                                setHistoryTarget({
                                  entityType: 'subcontractor_rate_line',
                                  entityId: ln.id,
                                  entityTitle: ln.facility_name,
                                })
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white"
                            >
                              <History className="w-3 h-3 text-slate-400" aria-hidden="true" />
                              {t('rowActions.history')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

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
                {filteredSubRates.length === 0 &&
                v1RateLines.filter((ln) => showDeletedSubRates || !ln.deleted_at).length === 0 ? (
                  <tr>
                    <td colSpan={role === 'wac_admin' ? 9 : 7} className="p-6">
                      <GuidedEmptyState
                        icon={Receipt}
                        title={t('empty.subRatesTitle')}
                        description={t('empty.subRatesDesc')}
                        prerequisiteHint={
                          workspace.facilities.some((f) => !f.deletedAt && f.isActive !== false)
                            ? undefined
                            : t('empty.subRatesPrereq')
                        }
                        primaryAction={
                          role === 'wac_admin'
                            ? {
                                label: t('rates.addSubRateLine'),
                                onClick: () => {
                                  setShowAddV1Form(true);
                                  setV1Error(null);
                                },
                                icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        secondaryAction={
                          onOpenImport
                            ? {
                                label: t('empty.importSubExcel'),
                                onClick: () => onOpenImport(t('wb.sheet.rateCard')),
                                icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        compact
                      />
                    </td>
                  </tr>
                ) : (
                filteredSubRates.map((sr) => {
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
                })
                )}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}

      {amendTarget && (
        <RowAmendModal
          open={true}
          entityType={amendTarget.entityType}
          entityId={amendTarget.entityId}
          entityTitle={amendTarget.entityTitle}
          version={amendTarget.version}
          fields={amendTarget.fields}
          onClose={() => setAmendTarget(null)}
          onSuccess={(patch) => {
            if (amendTarget.entityType === 'facility' && onUpdateFacility) {
              const mapped: Partial<HealthFacility> = {};
              if (patch.name !== undefined) mapped.name = String(patch.name);
              if (patch.monthly_liters !== undefined) mapped.monthlyLiters = Number(patch.monthly_liters);
              if (patch.duration_months !== undefined) mapped.durationMonths = Number(patch.duration_months);
              if (patch.km_asphalt !== undefined) mapped.kmAsphalt = Number(patch.km_asphalt);
              if (patch.km_non_asphalt !== undefined) mapped.kmNonAsphalt = Number(patch.km_non_asphalt);
              if (patch.km_pumpy !== undefined) mapped.kmPumpy = Number(patch.km_pumpy);
              void onUpdateFacility(amendTarget.entityId, mapped);
            } else if (amendTarget.entityType === 'subcontractor_rate_line') {
              void loadV1RateLines();
            }
          }}
        />
      )}

      {deleteTarget && (
        <RowSoftDeleteModal
          open={true}
          entityType={deleteTarget.entityType}
          entityId={deleteTarget.entityId}
          entityTitle={deleteTarget.entityTitle}
          onClose={() => setDeleteTarget(null)}
          onSuccess={() => {
            if (deleteTarget.entityType === 'facility') {
              setDeletedFacilityIds((prev) => new Set([...prev, deleteTarget.entityId]));
            } else if (deleteTarget.entityType === 'subcontractor_rate_line') {
              void loadV1RateLines();
            }
          }}
        />
      )}

      {historyTarget && (
        <RowHistoryModal
          open={true}
          entityType={historyTarget.entityType}
          entityId={historyTarget.entityId}
          entityTitle={historyTarget.entityTitle}
          onClose={() => setHistoryTarget(null)}
        />
      )}
    </div>
  );
}
