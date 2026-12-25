import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import {
  FileEdit,
  FileSpreadsheet,
  History,
  Lock,
  Plus,
  Search,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { HealthFacility, LtaRateRow, PortalRole, SubcontractorRate } from '../types/erp';
import {
  detectNegativeMargin,
  getEffectiveClientUnitRate,
  getFacilitySubUnitRate,
} from '../utils/erpLogic';
import { useI18n } from '../i18n/I18nContext';
import { createIdempotencyKey } from '../hooks/useAsyncLock';
import { notifyWorkspaceMutated, subscribeWorkspaceSync } from '../utils/workspaceSync';
import { RowHistoryModal } from './ui/RowAuditActionModals';
import { FormulaTooltip } from './ui/FormulaTooltip';
import { GuidedEmptyState } from './ui/GuidedEmptyState';

interface WorkbookLockEntry {
  id: string;
  sheet_key: string;
  lock_scope: 'sheet' | 'row' | 'column' | 'cell';
  row_id?: string | null;
  col_key?: string | null;
}

interface LtaRateTableProps {
  role?: PortalRole;
  clientName?: string;
  clientCode?: string;
  contractRef?: string;
  validUntil?: string;
  facilities?: HealthFacility[];
  subcontractorRates?: SubcontractorRate[];
  selectedSubcontractorId?: string;
  onOpenImport?: (entityHint?: string) => void;
  onRatesChanged?: (rates: LtaRateRow[]) => void;
}

function mapServerLtaRow(raw: Record<string, unknown>): LtaRateRow {
  const hubFo = String(raw.hub_fo ?? '');
  const destination = String(raw.destination ?? '');
  const water = Number(raw.water_cost_m3 ?? 0);
  return {
    id: Number(raw.id),
    rateCode: raw.rate_code ? String(raw.rate_code) : undefined,
    hubFo,
    governorate: raw.governorate ? String(raw.governorate) : undefined,
    destination,
    distanceBandKm: raw.distance_band_km ? String(raw.distance_band_km) : undefined,
    truckCapacityM3: raw.truck_capacity_m3 != null ? Number(raw.truck_capacity_m3) : undefined,
    lookupKey: String(raw.lookup_key ?? (hubFo && destination ? `${hubFo} | ${destination}` : '')),
    clientUnitRateUsd: raw.client_unit_rate_usd != null ? Number(raw.client_unit_rate_usd) : water,
    waterCostM3: water,
    asphaltKmRate: Number(raw.asphalt_km_rate ?? 0),
    nonAsphaltKmRate: Number(raw.non_asphalt_km_rate ?? 0),
    pumpyKmRate: Number(raw.pumpy_km_rate ?? 0),
    ltaRef: String(raw.lta_ref ?? ''),
    effectiveDate: raw.effective_date ? String(raw.effective_date).slice(0, 10) : undefined,
    validUntil: raw.valid_until ? String(raw.valid_until).slice(0, 10) : '',
    isLocked: Boolean(raw.is_locked ?? false),
  };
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
  onOpenImport,
  onRatesChanged,
}: LtaRateTableProps) {
  const { t, dir } = useI18n();
  const [rates, setRates] = useState<LtaRateRow[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [locks, setLocks] = useState<WorkbookLockEntry[]>([]);
  const [selectedHub, setSelectedHub] = useState<string>('__ALL__');
  const [query, setQuery] = useState<string>('');
  const [historyTarget, setHistoryTarget] = useState<{ id: number; title: string } | null>(null);
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  // Add / Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingRow, setEditingRow] = useState<LtaRateRow | null>(null);
  const [formHub, setFormHub] = useState('');
  const [formDest, setFormDest] = useState('');
  const [formWater, setFormWater] = useState('0');
  const [formAsphalt, setFormAsphalt] = useState('0');
  const [formNonAsphalt, setFormNonAsphalt] = useState('0');
  const [formPumpy, setFormPumpy] = useState('0');
  const [formContractRef, setFormContractRef] = useState('');
  const [formValidUntil, setFormValidUntil] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const isAdmin = role === 'wac_admin';
  const showVendorMargin = isAdmin;

  const loadRatesAndLocks = useCallback(async () => {
    try {
      const endpoint = isAdmin ? '/api/admin/lta-rates' : '/api/client/lta-rates';
      const [rateRes, lockRes] = await Promise.all([
        fetch(endpoint, { credentials: 'include', headers: { Accept: 'application/json' } }),
        isAdmin
          ? fetch('/api/workbook/locks?sheet_key=unicef_lta_rates', {
              credentials: 'include',
              headers: { Accept: 'application/json' },
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (rateRes.ok) {
        const rawRows = (await rateRes.json()) as Array<Record<string, unknown>>;
        const mapped = Array.isArray(rawRows) ? rawRows.map(mapServerLtaRow) : [];
        setRates(mapped);
        onRatesChanged?.(mapped);
      }
      if (lockRes && lockRes.ok) {
        const lockBody = (await lockRes.json()) as { locks?: WorkbookLockEntry[] };
        setLocks(Array.isArray(lockBody.locks) ? lockBody.locks : []);
      }
    } catch {
      // Offline / unauthenticated fallback keeps empty user-driven list
    } finally {
      setLoading(false);
    }
  }, [isAdmin, onRatesChanged]);

  useEffect(() => {
    void loadRatesAndLocks();
    const unsub = subscribeWorkspaceSync(() => {
      void loadRatesAndLocks();
    });
    return unsub;
  }, [loadRatesAndLocks]);

  // Escape-to-dismiss modal
  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        e.preventDefault();
        setModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, saving]);

  // Dynamically derived hubs from actual tenant rows (zero hardcoded hubs!)
  const dynamicHubs = useMemo(() => {
    const set = new Set<string>();
    for (const r of rates) {
      if (r.hubFo.trim()) set.add(r.hubFo.trim());
    }
    return Array.from(set);
  }, [rates]);

  // Reset selectedHub if that hub no longer exists after delete/import
  useEffect(() => {
    if (selectedHub !== '__ALL__' && !dynamicHubs.includes(selectedHub)) {
      setSelectedHub('__ALL__');
    }
  }, [dynamicHubs, selectedHub]);

  // Dynamically derived contract ref & validity date from user data (zero hardcoded LRPS/2028 defaults!)
  const derivedContractRef = useMemo(() => {
    if (contractRef?.trim()) return contractRef.trim();
    const refs = Array.from(new Set(rates.map((r) => r.ltaRef?.trim()).filter(Boolean)));
    return refs.length > 0 ? refs.join(', ') : '';
  }, [contractRef, rates]);

  const derivedValidUntil = useMemo(() => {
    if (validUntil?.trim()) return validUntil.trim();
    const dates = Array.from(new Set(rates.map((r) => r.validUntil?.trim()).filter(Boolean))).sort();
    return dates.length > 0 ? dates[dates.length - 1] : '';
  }, [validUntil, rates]);

  const lockedRowMap = useMemo(() => {
    const map = new Map<string, WorkbookLockEntry>();
    for (const l of locks) {
      if (l.lock_scope === 'row' && l.row_id) map.set(String(l.row_id), l);
    }
    return map;
  }, [locks]);

  const sheetLock = useMemo(
    () => locks.find((l) => l.lock_scope === 'sheet'),
    [locks],
  );

  const filteredRates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rates.filter((row) => {
      const matchesHub = selectedHub === '__ALL__' || row.hubFo === selectedHub;
      const matchesQuery =
        !q ||
        row.destination.toLowerCase().includes(q) ||
        row.hubFo.toLowerCase().includes(q) ||
        row.lookupKey.toLowerCase().includes(q) ||
        (row.ltaRef || '').toLowerCase().includes(q);
      return matchesHub && matchesQuery;
    });
  }, [rates, selectedHub, query]);

  function openAddModal() {
    setEditingRow(null);
    setFormHub(selectedHub !== '__ALL__' ? selectedHub : '');
    setFormDest('');
    setFormWater('0');
    setFormAsphalt('0');
    setFormNonAsphalt('0');
    setFormPumpy('0');
    setFormContractRef(derivedContractRef);
    setFormValidUntil(derivedValidUntil);
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(row: LtaRateRow) {
    setEditingRow(row);
    setFormHub(row.hubFo);
    setFormDest(row.destination);
    setFormWater(String(row.waterCostM3));
    setFormAsphalt(String(row.asphaltKmRate));
    setFormNonAsphalt(String(row.nonAsphaltKmRate));
    setFormPumpy(String(row.pumpyKmRate));
    setFormContractRef(row.ltaRef || '');
    setFormValidUntil(row.validUntil || '');
    setFormError(null);
    setModalOpen(true);
  }

  async function handleSaveModal(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    const hub = formHub.trim();
    const dest = formDest.trim();
    if (!hub || !dest) {
      setFormError(t('lta.errorRequired'));
      return;
    }
    setSaving(true);
    try {
      const url = editingRow ? `/api/admin/lta-rates/${editingRow.id}` : '/api/admin/lta-rates';
      const method = editingRow ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          'Idempotency-Key': createIdempotencyKey(url),
        },
        body: JSON.stringify({
          hub_fo: hub,
          destination: dest,
          lookup_key: `${hub} | ${dest}`,
          water_cost_m3: Math.max(0, Number(formWater) || 0),
          asphalt_km_rate: Math.max(0, Number(formAsphalt) || 0),
          non_asphalt_km_rate: Math.max(0, Number(formNonAsphalt) || 0),
          pumpy_km_rate: Math.max(0, Number(formPumpy) || 0),
          lta_ref: formContractRef.trim(),
          valid_until: formValidUntil.trim() || null,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { detail?: string | { message?: string } };
        const msg =
          typeof errBody.detail === 'string'
            ? errBody.detail
            : errBody.detail?.message || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      setModalOpen(false);
      setBanner({ kind: 'success', text: t('lta.savedMsg') });
      await loadRatesAndLocks();
      notifyWorkspaceMutated(['lta_rates', 'facilities', 'budget_lines'], 'LtaRateTable');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save contract rate row.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteRow(row: LtaRateRow) {
    if (!window.confirm(t('lta.deleteConfirm', { name: row.lookupKey || row.destination }))) {
      return;
    }
    setBanner(null);
    try {
      const url = `/api/admin/lta-rates/${row.id}`;
      const res = await fetch(url, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { detail?: string | { message?: string } };
        const msg =
          typeof errBody.detail === 'string'
            ? errBody.detail
            : errBody.detail?.message || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      setBanner({ kind: 'success', text: t('lta.deletedMsg') });
      await loadRatesAndLocks();
      notifyWorkspaceMutated(['lta_rates', 'facilities', 'budget_lines'], 'LtaRateTable');
    } catch (err) {
      setBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to delete contract rate row.',
      });
    }
  }

  async function handleToggleRowLock(row: LtaRateRow) {
    if (!isAdmin) return;
    setBanner(null);
    const existingLock = lockedRowMap.get(String(row.id));
    try {
      if (existingLock) {
        const res = await fetch('/api/workbook/locks', {
          method: 'DELETE',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'Idempotency-Key': createIdempotencyKey('/api/workbook/locks:delete'),
          },
          body: JSON.stringify({ lock_ids: [existingLock.id] }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        const res = await fetch('/api/workbook/locks', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'Idempotency-Key': createIdempotencyKey('/api/workbook/locks'),
          },
          body: JSON.stringify({
            locks: [
              {
                sheet_key: 'unicef_lta_rates',
                lock_scope: 'row',
                row_id: String(row.id),
                reason: `Locked rate row ${row.lookupKey}`,
              },
            ],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      await loadRatesAndLocks();
    } catch (err) {
      setBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to update row lock.',
      });
    }
  }

  const titleLabel = clientName
    ? t('lta.titleClient', { client: clientName, code: clientCode ?? '' })
    : t('lta.titleAll');

  return (
    <div dir={dir} className="space-y-6">
      <div className="flex flex-col gap-3 border-b border-slate-800 pb-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1 text-start">
            <h2 className="text-2xl font-semibold tracking-tight text-slate-50">{titleLabel}</h2>
            <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-400 tabular-nums">
              <span>{t('lta.destinationCount', { count: String(rates.length) })}</span>
              {derivedContractRef && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="px-2 py-0.5 rounded border border-slate-700 bg-slate-900 text-slate-200">
                    {derivedContractRef}
                  </span>
                </>
              )}
              {derivedValidUntil && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t('lta.validUntil', { date: derivedValidUntil })}</span>
                </>
              )}
            </div>
          </div>

          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={openAddModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white rounded-lg shadow-sm hover:opacity-95 whitespace-nowrap"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                {t('lta.addRateRow')}
              </button>
              {onOpenImport && (
                <button
                  type="button"
                  onClick={() => onOpenImport(t('wb.sheet.lta'))}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#0F172A] border border-slate-700 hover:bg-slate-800 hover:text-white rounded-lg whitespace-nowrap"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
                  {t('lta.importExcelCsv')}
                </button>
              )}
            </div>
          )}
        </div>

        <p className="text-sm text-slate-400 max-w-3xl leading-relaxed text-start">
          {showVendorMargin ? t('lta.subtitleAdmin') : t('lta.subtitleClient')}
        </p>
      </div>

      {banner && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-2.5 text-xs flex items-center justify-between gap-3 ${
            banner.kind === 'error'
              ? 'border-red-800/70 bg-red-950/40 text-red-200'
              : 'border-emerald-800/70 bg-emerald-950/35 text-emerald-200'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label={t('common.close')}
            className="text-current opacity-70 hover:opacity-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {!loading && rates.length === 0 ? (
        <GuidedEmptyState
          icon={FileSpreadsheet}
          title={t('lta.emptyTitle')}
          description={t('lta.emptyDesc')}
          primaryAction={
            isAdmin
              ? {
                  label: t('lta.addRateRow'),
                  onClick: openAddModal,
                  icon: <Plus className="w-3.5 h-3.5" aria-hidden="true" />,
                }
              : undefined
          }
          secondaryAction={
            isAdmin && onOpenImport
              ? {
                  label: t('lta.importExcelCsv'),
                  onClick: () => onOpenImport(t('wb.sheet.lta')),
                  icon: <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />,
                }
              : undefined
          }
        />
      ) : (
        <>
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div
              role="group"
              aria-label={t('lta.col.hub')}
              className="flex flex-wrap items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg"
            >
              <button
                type="button"
                aria-pressed={selectedHub === '__ALL__'}
                onClick={() => setSelectedHub('__ALL__')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC] ${
                  selectedHub === '__ALL__'
                    ? 'text-white'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
                }`}
                style={selectedHub === '__ALL__' ? { backgroundColor: 'var(--brand-primary)' } : undefined}
              >
                {t('lta.allHubs')}
              </button>
              {dynamicHubs.map((hub) => {
                const active = selectedHub === hub;
                return (
                  <button
                    key={hub}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedHub(hub)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC] ${
                      active
                        ? 'text-white'
                        : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
                    }`}
                    style={active ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                  >
                    {hub}
                  </button>
                );
              })}
            </div>

            <div className="relative w-full lg:w-72">
              <label htmlFor="lta-search" className="sr-only">
                {t('lta.searchPlaceholder')}
              </label>
              <Search
                className="w-4 h-4 text-slate-400 absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="lta-search"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('lta.searchPlaceholder')}
                className="w-full ps-9 pe-3 py-2 text-sm bg-[#0F172A] border border-slate-800 rounded-lg text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
              />
            </div>
          </div>

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-3 border-b border-slate-800 flex items-center justify-between text-xs text-slate-400">
              <span>
                {t('lta.showingCount', {
                  shown: String(filteredRates.length),
                  total: String(rates.length),
                })}
              </span>
              <span className="font-mono">{t('lta.currencyUsd')}</span>
            </div>

            {filteredRates.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <p className="text-sm text-slate-300">{t('lta.noFilterMatch')}</p>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedHub('__ALL__');
                    setQuery('');
                  }}
                  className="px-4 py-2 text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 rounded-md transition-colors"
                >
                  {t('lta.resetFilters')}
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-start border-collapse">
                  <thead>
                    <tr className="border-b border-slate-800 text-xs font-medium text-slate-400 bg-slate-900/50">
                      <th className="py-2.5 px-4 w-12 text-end">#</th>
                      <th className="py-2.5 px-4 text-start">{t('lta.col.hub')}</th>
                      <th className="py-2.5 px-4 text-start">{t('lta.col.destination')}</th>
                      <th className="py-2.5 px-4 text-start">{t('lta.col.lookupKey')}</th>
                      <th className="py-2.5 px-4 text-end">{t('lta.col.water')}</th>
                      <th className="py-2.5 px-4 text-end">{t('lta.col.asphalt')}</th>
                      <th className="py-2.5 px-4 text-end">{t('lta.col.nonAsphalt')}</th>
                      <th className="py-2.5 px-4 text-end">{t('lta.col.pumpy')}</th>
                      {showVendorMargin && (
                        <>
                          <th className="py-2.5 px-4 text-end">{t('lta.col.clientUnitRate')}</th>
                          <th className="py-2.5 px-4 text-end">{t('lta.col.subCostRate')}</th>
                          <th className="py-2.5 px-4 text-end">{t('lta.col.marginPct')}</th>
                        </>
                      )}
                      <th className="py-2.5 px-4 text-end">{t('lta.col.validUntil')}</th>
                      <th className="py-2.5 px-4 text-end">{t('rowActions.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-sm">
                    {filteredRates.map((row, idx) => {
                      const linkedFac = facilities.find((f) => f.ltaRateId === row.id);
                      const linkedSubRate = linkedFac
                        ? subcontractorRates.find(
                            (sr) =>
                              sr.facilityId === linkedFac.id &&
                              (!selectedSubcontractorId ||
                                sr.subcontractorId === selectedSubcontractorId),
                          )
                        : undefined;
                      const clientUnitRate = linkedFac ? getEffectiveClientUnitRate(linkedFac) : 0;
                      const subCostRate = linkedFac
                        ? getFacilitySubUnitRate(
                            linkedFac,
                            subcontractorRates,
                            selectedSubcontractorId,
                          )
                        : 0;
                      const rateType = linkedSubRate?.rateType ?? 'per_m3';
                      const negCheck =
                        linkedFac && linkedSubRate
                          ? detectNegativeMargin({
                              clientUnitRateUsd: clientUnitRate,
                              costRateUsd: subCostRate,
                              rateType,
                              verifiedM3:
                                rateType === 'per_trip' ? linkedSubRate.truckCapacityM3 ?? 20 : 1,
                              tripCount: 1,
                            })
                          : null;
                      const marginPct =
                        negCheck && clientUnitRate > 0
                          ? (negCheck.spreadPerM3 / clientUnitRate) * 100
                          : 0;
                      const isNeg = showVendorMargin && Boolean(negCheck?.negativeMargin);
                      const isRowLocked = Boolean(sheetLock || lockedRowMap.has(String(row.id)));

                      return (
                        <tr
                          key={row.id}
                          className={
                            isNeg
                              ? 'bg-red-950/30 hover:bg-red-950/45 transition-colors'
                              : 'hover:bg-slate-800/35 transition-colors'
                          }
                        >
                          <td className="py-2.5 px-4 text-end font-mono text-xs text-slate-500 tabular-nums">
                            {idx + 1}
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
                              badgeKind="wac_input"
                              cellRef={`Contract Rate Card!#${idx + 1}`}
                              formula={`=A${idx + 5}&" | "&B${idx + 5}`}
                              inputsSummary={`${row.lookupKey} → Water $${row.waterCostM3.toFixed(2)}/m³, Asphalt $${row.asphaltKmRate.toFixed(2)}/km, Non-Asp $${row.nonAsphaltKmRate.toFixed(2)}/km, Pumpy $${row.pumpyKmRate.toFixed(2)}/km`}
                            >
                              <span>{row.lookupKey}</span>
                            </FormulaTooltip>
                          </td>
                          <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs text-slate-100 tabular-nums">
                            ${row.waterCostM3.toFixed(2)}
                          </td>
                          <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs text-slate-200 tabular-nums">
                            ${row.asphaltKmRate.toFixed(2)}
                          </td>
                          <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs text-slate-200 tabular-nums">
                            ${row.nonAsphaltKmRate.toFixed(2)}
                          </td>
                          <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs text-slate-200 tabular-nums">
                            ${row.pumpyKmRate.toFixed(2)}
                          </td>
                          {showVendorMargin && (
                            <>
                              <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs text-slate-100 tabular-nums">
                                {linkedFac ? `$${clientUnitRate.toFixed(2)}` : '—'}
                              </td>
                              <td
                                dir="ltr"
                                className={`py-2.5 px-4 text-end font-mono text-xs tabular-nums ${
                                  isNeg ? 'text-red-300 font-semibold' : 'text-emerald-300'
                                }`}
                              >
                                {linkedSubRate
                                  ? `$${subCostRate.toFixed(2)}/${rateType === 'per_trip' ? 'trip' : 'm³'}`
                                  : '—'}
                              </td>
                              <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs tabular-nums">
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
                          <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap">
                            {row.validUntil || '—'}
                          </td>
                          <td className="py-2.5 px-4 text-end whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {isAdmin && (
                                <>
                                  <button
                                    type="button"
                                    disabled={isRowLocked}
                                    onClick={() => openEditModal(row)}
                                    title={isRowLocked ? t('rowActions.lockedLtaHint') : t('lta.action.edit')}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-700/60 bg-sky-950/60 hover:bg-sky-900/60 text-[10px] font-medium text-sky-200 disabled:opacity-45 disabled:cursor-not-allowed"
                                  >
                                    <FileEdit className="w-3 h-3" aria-hidden="true" />
                                    {t('lta.action.edit')}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isRowLocked}
                                    onClick={() => void handleDeleteRow(row)}
                                    title={isRowLocked ? t('rowActions.lockedLtaHint') : t('lta.action.delete')}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-800/60 bg-red-950/50 hover:bg-red-900/60 text-[10px] font-medium text-red-200 disabled:opacity-45 disabled:cursor-not-allowed"
                                  >
                                    <Trash2 className="w-3 h-3" aria-hidden="true" />
                                    {t('lta.action.delete')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleToggleRowLock(row)}
                                    title={
                                      lockedRowMap.has(String(row.id))
                                        ? t('lta.action.unlock')
                                        : t('lta.action.lock')
                                    }
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium ${
                                      lockedRowMap.has(String(row.id))
                                        ? 'border-amber-700/70 bg-amber-950/60 text-amber-300 hover:bg-amber-900/60'
                                        : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800 hover:text-white'
                                    }`}
                                  >
                                    {lockedRowMap.has(String(row.id)) ? (
                                      <>
                                        <Lock className="w-3 h-3" aria-hidden="true" />
                                        {t('lta.action.unlock')}
                                      </>
                                    ) : (
                                      <>
                                        <Unlock className="w-3 h-3" aria-hidden="true" />
                                        {t('lta.action.lock')}
                                      </>
                                    )}
                                  </button>
                                </>
                              )}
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
        </>
      )}

      {/* Add / Edit Contract Rate Row Modal */}
      {modalOpen && isAdmin && (
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          aria-labelledby="lta-rate-modal-title"
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 id="lta-rate-modal-title" className="text-base font-semibold text-slate-100">
                {editingRow ? t('lta.modal.editTitle') : t('lta.modal.addTitle')}
              </h3>
              <button
                type="button"
                disabled={saving}
                onClick={() => setModalOpen(false)}
                aria-label={t('common.close')}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveModal} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.hub')} *</span>
                  <input
                    type="text"
                    required
                    value={formHub}
                    onChange={(e) => setFormHub(e.target.value)}
                    placeholder={t('lta.modal.hubPlaceholder')}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.destination')} *</span>
                  <input
                    type="text"
                    required
                    value={formDest}
                    onChange={(e) => setFormDest(e.target.value)}
                    placeholder={t('lta.modal.destPlaceholder')}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.water')}</span>
                  <input
                    type="number"
                    dir="ltr"
                    min={0}
                    step="0.01"
                    value={formWater}
                    onChange={(e) => setFormWater(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.asphalt')}</span>
                  <input
                    type="number"
                    dir="ltr"
                    min={0}
                    step="0.01"
                    value={formAsphalt}
                    onChange={(e) => setFormAsphalt(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.nonAsphalt')}</span>
                  <input
                    type="number"
                    dir="ltr"
                    min={0}
                    step="0.01"
                    value={formNonAsphalt}
                    onChange={(e) => setFormNonAsphalt(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.pumpy')}</span>
                  <input
                    type="number"
                    dir="ltr"
                    min={0}
                    step="0.01"
                    value={formPumpy}
                    onChange={(e) => setFormPumpy(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.contractRef')}</span>
                  <input
                    type="text"
                    value={formContractRef}
                    onChange={(e) => setFormContractRef(e.target.value)}
                    placeholder={t('lta.modal.contractRefPlaceholder')}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1.5 block">
                  <span className="text-slate-300 font-medium">{t('lta.col.validUntil')}</span>
                  <input
                    type="date"
                    dir="ltr"
                    value={formValidUntil}
                    onChange={(e) => setFormValidUntil(e.target.value)}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
              </div>

              {formError && (
                <p role="alert" className="text-xs text-red-300 bg-red-950/40 border border-red-800/70 rounded px-3 py-2">
                  {formError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 rounded-md bg-slate-800 text-slate-300 hover:text-white"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 rounded-md font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  {saving ? t('lta.modal.saving') : t('lta.modal.save')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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
