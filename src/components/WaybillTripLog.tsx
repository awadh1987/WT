import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ClipboardList,
  Download,
  Droplets,
  FileEdit,
  History,
  Lock,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { DailyDelivery, TenantWorkspaceData } from '../types/erp';
import { ToolScope, WaybillLogRow, buildWaybillTripLog } from '../utils/operationalTools';
import { useI18n } from '../i18n/I18nContext';
import { createIdempotencyKey, useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import {
  AmendFieldSpec,
  RestoreRowButton,
  RowAmendModal,
  RowHistoryModal,
  RowSoftDeleteModal,
  restoreWorkbookEntityRequest,
} from './ui/RowAuditActionModals';
import { AttachmentChipBar } from './AttachmentChipBar';
import { EntityActionBar } from './ui/EntityActionBar';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';

interface NativeWaybillRecord {
  id: number;
  delivery_date: string;
  waybill_dn_no: string;
  facility_id: number;
  facility_name: string;
  subcontractor_id?: string | null;
  truck_plate?: string;
  driver_name_phone?: string;
  qty_delivered_liters: number;
  frc_chlorine_mg_l?: number | null;
  tanker_clean?: boolean | number;
  receiver_sign_status: 'Pending' | 'Signed' | 'Rejected';
  receiver_signed_by?: string | null;
  receiver_signed_at?: string | null;
  receiver_locked?: boolean | number;
  source_confirmed_liters?: number | null;
  source_frc_mg_l?: number | null;
  source_confirmed_by?: string | null;
  remarks?: string | null;
  version?: number;
  deleted_at?: string | null;
}

interface WaybillTripLogProps {
  workspace: TenantWorkspaceData;
  scope: ToolScope;
  onLogExport?: (resourceId: string) => void;
  onUpsertDelivery?: (payload: Omit<DailyDelivery, 'id'>) => void;
  onOpenImport?: (entityHint?: string) => void;
}

export function WaybillTripLog({
  workspace,
  scope,
  onLogExport,
  onUpsertDelivery,
  onOpenImport,
}: WaybillTripLogProps) {
  const { t } = useI18n();
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'verified' | 'pending' | 'rejected' | 'frc_alert'
  >('all');
  const [nativeRows, setNativeRows] = useState<NativeWaybillRecord[]>([]);
  const [showAddForm, setShowAddForm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  // Add Waybill form fields matching WAC_Subcontractor_Water_Trucking_Template-v1 Sheet 5
  const [wbDate, setWbDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [wbNo, setWbNo] = useState(() => `DN-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-01`);
  const [wbFacilityId, setWbFacilityId] = useState<number>(workspace.facilities[0]?.id ?? 0);
  const [wbPlate, setWbPlate] = useState('');
  const [wbDriver, setWbDriver] = useState('');
  const [wbQtyLiters, setWbQtyLiters] = useState('20000');
  const [wbFrc, setWbFrc] = useState('0.40');
  const [wbClean, setWbClean] = useState(true);
  const [wbRemarks, setWbRemarks] = useState('');

  // Water source fill confirmation inline state
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [sourceLiters, setSourceLiters] = useState('20000');
  const [sourceFrc, setSourceFrc] = useState('0.45');
  const [showDeletedWaybills, setShowDeletedWaybills] = useState(false);
  const [amendWb, setAmendWb] = useState<{
    id: number;
    title: string;
    version?: number;
    fields: AmendFieldSpec[];
  } | null>(null);
  const [deleteWb, setDeleteWb] = useState<{ id: number; title: string } | null>(null);
  const [historyWb, setHistoryWb] = useState<{ id: number; title: string } | null>(null);

  const canCreateWaybill =
    scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const canSignReceipt =
    scope.role === 'beneficiary_portal' ||
    scope.role === 'client_portal' ||
    scope.role === 'vendor_admin';
  const canConfirmSource =
    scope.role === 'water_source_portal' || scope.role === 'vendor_admin';

  const loadNativeWaybills = useCallback(async () => {
    try {
      const res = await fetch('/api/workbooks/v1/waybills', {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as NativeWaybillRecord[];
      if (Array.isArray(data)) {
        setNativeRows(data);
      }
    } catch {
      // Offline/preview fallback silently uses projected workspace rows
    }
  }, []);

  useEffect(() => {
    void loadNativeWaybills();
  }, [loadNativeWaybills]);

  useEffect(() => {
    if (!wbFacilityId && workspace.facilities.length > 0) {
      setWbFacilityId(workspace.facilities[0].id);
    }
  }, [wbFacilityId, workspace.facilities]);

  const workspaceRows = useMemo(() => buildWaybillTripLog(workspace, scope), [workspace, scope]);

  type EnrichedRow = WaybillLogRow & {
    nativeId?: number;
    version?: number;
    deletedAt?: string | null;
    driverNamePhone?: string;
    tankerClean?: boolean;
    receiverLocked?: boolean;
    sourceConfirmedLiters?: number | null;
    sourceFrcMgL?: number | null;
  };

  const allRows: EnrichedRow[] = useMemo(() => {
    const merged: EnrichedRow[] = [];
    const seenKeys = new Set<string>();

    for (const nr of nativeRows) {
      if (!showDeletedWaybills && nr.deleted_at) continue;
      const dateStr = String(nr.delivery_date || '').slice(0, 10);
      const key = `${nr.waybill_dn_no}|${dateStr}`;
      seenKeys.add(key);
      const frc =
        nr.frc_chlorine_mg_l !== null && nr.frc_chlorine_mg_l !== undefined
          ? Number(nr.frc_chlorine_mg_l)
          : undefined;
      const signStatus = nr.receiver_sign_status || 'Pending';
      merged.push({
        rowId: `native-wb-${nr.id}`,
        nativeId: nr.id,
        version: nr.version,
        deletedAt: nr.deleted_at ?? null,
        recordKind: 'delivery',
        date: dateStr,
        waybillRef: nr.waybill_dn_no,
        siteLabel: nr.facility_name || `Facility #${nr.facility_id}`,
        plateNo: nr.truck_plate || undefined,
        driverNamePhone: nr.driver_name_phone || undefined,
        volumeReceivedL: Number(nr.qty_delivered_liters || 0),
        deliveredM3: Number(nr.qty_delivered_liters || 0) / 1000,
        frcMgL: frc,
        frcInSpec: frc !== undefined ? frc >= 0.2 && frc <= 0.5 : undefined,
        tankerClean: Boolean(nr.tanker_clean ?? true),
        podSigned: signStatus === 'Signed',
        receiverLocked: Boolean(nr.receiver_locked) || signStatus !== 'Pending',
        sourceConfirmedLiters: nr.source_confirmed_liters ?? null,
        sourceFrcMgL: nr.source_frc_mg_l ?? null,
        status:
          signStatus === 'Signed'
            ? 'verified'
            : signStatus === 'Rejected'
              ? 'rejected'
              : 'pending',
        remarks: nr.remarks || undefined,
      });
    }

    for (const wr of workspaceRows) {
      const key = `${wr.waybillRef}|${wr.date}`;
      if (!seenKeys.has(key)) {
        merged.push(wr);
      }
    }
    return merged.sort((a, b) => b.date.localeCompare(a.date));
  }, [nativeRows, workspaceRows, showDeletedWaybills]);

  const showClientCol = scope.role === 'vendor_admin' || scope.role === 'client_portal';
  const showTruckCol = scope.role === 'vendor_admin' || scope.role === 'subcontractor_portal';
  const showVendorCol = scope.role === 'vendor_admin';
  const showSourceCol =
    scope.role === 'vendor_admin' ||
    scope.role === 'subcontractor_portal' ||
    scope.role === 'water_source_portal';
  const showSealIds =
    scope.role === 'vendor_admin' ||
    scope.role === 'subcontractor_portal' ||
    scope.role === 'water_source_portal' ||
    scope.role === 'beneficiary_portal';

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRows.filter((r) => {
      if (statusFilter === 'verified' && r.status !== 'verified' && r.status !== 'confirmed') {
        return false;
      }
      if (
        statusFilter === 'pending' &&
        (r.status === 'verified' || r.status === 'confirmed' || r.status === 'rejected')
      ) {
        return false;
      }
      if (statusFilter === 'rejected' && r.status !== 'rejected') return false;
      if (statusFilter === 'frc_alert' && r.frcInSpec !== false) return false;
      if (!q) return true;
      return (
        r.waybillRef.toLowerCase().includes(q) ||
        r.siteLabel.toLowerCase().includes(q) ||
        (r.plateNo ?? '').toLowerCase().includes(q) ||
        (r.driverNamePhone ?? '').toLowerCase().includes(q) ||
        (r.sourceCode ?? '').toLowerCase().includes(q) ||
        (r.clientCode ?? '').toLowerCase().includes(q) ||
        (r.subcontractorCode ?? '').toLowerCase().includes(q) ||
        r.date.includes(q)
      );
    });
  }, [allRows, query, statusFilter]);

  const counts = useMemo(
    () => ({
      total: allRows.length,
      signed: allRows.filter((r) => r.podSigned).length,
      frcAlerts: allRows.filter((r) => r.frcInSpec === false).length,
      sealIssues: allRows.filter((r) => r.sealsIntact === false).length,
    }),
    [allRows],
  );

  async function handleCreateWaybill(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setActionMsg(null);
    const qty = Math.round(Number(wbQtyLiters) || 0);
    const frc = wbFrc.trim() ? Number(wbFrc) : null;
    if (!wbFacilityId) {
      setFormError('Select a health facility first.');
      return;
    }
    if (!wbNo.trim()) {
      setFormError('Waybill / DN Number is required.');
      return;
    }
    if (qty <= 0) {
      setFormError('Qty Delivered (Liters) must be greater than 0.');
      return;
    }
    if (frc !== null && (!Number.isFinite(frc) || frc < 0 || frc > 5)) {
      setFormError('Chlorine (FRC mg/L) must be between 0.0 and 5.0.');
      return;
    }
    const fac = workspace.facilities.find((f) => f.id === wbFacilityId);

    await runLocked('create-waybill', async () => {
      await runWithFeedback(
        async () => {
          const payload = {
            delivery_date: wbDate,
            waybill_dn_no: wbNo.trim(),
            facility_id: wbFacilityId,
            facility_name: fac?.name ?? `Facility #${wbFacilityId}`,
            subcontractor_id: scope.subcontractorId || undefined,
            truck_plate: wbPlate.trim(),
            driver_name_phone: wbDriver.trim(),
            qty_delivered_liters: qty,
            frc_chlorine_mg_l: frc,
            tanker_clean: wbClean,
            remarks: wbRemarks.trim() || undefined,
          };
          const res = await fetch('/api/workbooks/v1/waybills', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey('/api/workbooks/v1/waybills'),
            },
            body: JSON.stringify(payload),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { detail?: string };
            throw new Error(err.detail || `HTTP ${res.status} creating waybill.`);
          }
          const created = (await res.json()) as NativeWaybillRecord;
          setNativeRows((prev) => [created, ...prev]);
          // Sync immediately into local 365-day Daily Delivery Log matrix
          onUpsertDelivery?.({
            clientId: fac?.clientId,
            contractId: fac?.contractId,
            facilityId: wbFacilityId,
            subcontractorId: scope.subcontractorId,
            deliveryDate: wbDate,
            qtyLiters: qty,
            deliveredM3: qty / 1000,
            waybillNo: wbNo.trim(),
            truckPlate: wbPlate.trim() || 'TBD',
            driverName: wbDriver.trim() || 'TBD',
            frcChlorinePpm: frc,
            frcMgL: frc,
            tankerClean: wbClean,
            podSigned: false,
            status: 'Pending',
            remarks: wbRemarks.trim() || undefined,
          });
          setShowAddForm(false);
          setWbRemarks('');
          setActionMsg(`Logged Waybill ${wbNo.trim()} and synced to 365-day Daily Delivery Log.`);
          notifyWorkspaceMutated(['waybills', 'deliveries'], 'WaybillTripLog');
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Waybill ${wbNo.trim()} logged & synced`,
        },
      ).catch((err) => {
        setFormError(err instanceof Error ? err.message : 'Failed to log waybill.');
      });
    });
  }

  async function handleSignWaybill(waybillId: number, decision: 'Signed' | 'Rejected') {
    setActionMsg(null);
    setFormError(null);
    await runLocked(`sign-wb-${waybillId}`, async () => {
      await runWithFeedback(
        async () => {
          const res = await fetch(`/api/workbooks/v1/waybills/${waybillId}/sign`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({ decision }),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { detail?: string };
            throw new Error(err.detail || `HTTP ${res.status} signing waybill.`);
          }
          const updated = (await res.json()) as NativeWaybillRecord;
          setNativeRows((prev) => prev.map((r) => (r.id === waybillId ? updated : r)));
          setActionMsg(`Waybill ${updated.waybill_dn_no} marked ${decision} (locked).`);
          notifyWorkspaceMutated(['waybills', 'deliveries'], 'WaybillTripLog');
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Receipt ${decision.toLowerCase()}`,
        },
      ).catch((err) => {
        setFormError(err instanceof Error ? err.message : 'Unable to sign waybill.');
      });
    });
  }

  async function handleConfirmSourceFill(waybillId: number) {
    setActionMsg(null);
    setFormError(null);
    const liters = Math.round(Number(sourceLiters) || 0);
    const frc = sourceFrc.trim() ? Number(sourceFrc) : null;
    if (liters <= 0) {
      setFormError('Confirmed fill liters must be greater than 0.');
      return;
    }
    await runLocked(`src-wb-${waybillId}`, async () => {
      await runWithFeedback(
        async () => {
          const res = await fetch(`/api/workbooks/v1/waybills/${waybillId}/source-confirm`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({
              source_confirmed_liters: liters,
              source_frc_mg_l: frc,
            }),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { detail?: string };
            throw new Error(err.detail || `HTTP ${res.status} confirming source fill.`);
          }
          const updated = (await res.json()) as NativeWaybillRecord;
          setNativeRows((prev) => prev.map((r) => (r.id === waybillId ? updated : r)));
          setConfirmingId(null);
          setActionMsg(`Confirmed water source fill (${liters.toLocaleString()} L) on ${updated.waybill_dn_no}.`);
          notifyWorkspaceMutated(['waybills', 'water_sources', 'deliveries'], 'WaybillTripLog');
        },
        {
          label: t('feedback.saving'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: 'Source fill confirmed',
        },
      ).catch((err) => {
        setFormError(err instanceof Error ? err.message : 'Unable to confirm source fill.');
      });
    });
  }

  function handleExportCsv() {
    const headers = [
      'Date',
      'Waybill_DN_No',
      ...(showClientCol ? ['Client'] : []),
      'Health_Facility',
      ...(showVendorCol ? ['Subcontractor'] : []),
      ...(showSourceCol ? ['Source_Code'] : []),
      ...(showTruckCol ? ['Truck_Plate', 'Driver_Name_Phone'] : []),
      'Qty_Delivered_Liters',
      'Volume_m3',
      'FRC_mg_L',
      'Tanker_Clean',
      ...(showSealIds ? ['Top_Hatch_Seal', 'Valve_Seal'] : []),
      'Receiver_Sign_Status',
      'Remarks',
    ];
    const lines = filtered.map((r) => [
      r.date,
      `"${r.waybillRef}"`,
      ...(showClientCol ? [`"${r.clientCode ?? ''}"`] : []),
      `"${r.siteLabel}"`,
      ...(showVendorCol ? [`"${r.subcontractorCode ?? ''}"`] : []),
      ...(showSourceCol ? [`"${r.sourceCode ?? ''}"`] : []),
      ...(showTruckCol ? [`"${r.plateNo ?? ''}"`, `"${r.driverNamePhone ?? ''}"`] : []),
      Math.round(r.volumeReceivedL),
      r.deliveredM3.toFixed(2),
      r.frcMgL !== undefined ? r.frcMgL.toFixed(2) : '',
      r.tankerClean === false ? 'NO' : 'YES',
      ...(showSealIds ? [`"${r.topHatchSealId ?? ''}"`, `"${r.dischargeValveSealId ?? ''}"`] : []),
      r.podSigned ? 'Signed' : r.status,
      `"${(r.remarks ?? '').replace(/"/g, '""')}"`,
    ]);
    const csv = [headers.join(','), ...lines.map((l) => l.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `waybill-trip-log-${scope.role}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    onLogExport?.(`waybill_trip_log:${scope.role}`);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1 text-start">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <ClipboardList className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
            <span className="dir-ltr">{scope.role}</span>
            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-sky-300">
              v1 Sheet 5 · Synced to 365-Day Matrix
            </span>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {t('tool.waybill.title')}
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl">{t('tool.waybill.subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          {canCreateWaybill && (
            <EntityActionBar
              size="sm"
              addLabel={t('waybill.addEntry')}
              onAdd={() => {
                setShowAddForm((v) => !v);
                setFormError(null);
              }}
              onImport={onOpenImport ? () => onOpenImport(t('wb.sheet.waybills')) : undefined}
              canAdd={canCreateWaybill}
              canImport={Boolean(onOpenImport)}
            />
          )}
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            {t('forms.exportCsv')}
          </button>
        </div>
      </div>

      {formError && (
        <div className="rounded-md border border-red-700/70 bg-red-950/50 px-3.5 py-2.5 text-xs text-red-200">
          {formError}
        </div>
      )}
      {actionMsg && (
        <div className="rounded-md border border-emerald-700/60 bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-200">
          {actionMsg}
        </div>
      )}

      {/* Native v1 Sheet 5 Waybill & Trip Entry Form */}
      {showAddForm && canCreateWaybill && (
        <form
          onSubmit={handleCreateWaybill}
          className="rounded-lg border border-sky-800/60 bg-[#0F172A] p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-100">
              New Waybill &amp; Trip Log Entry (Auto-syncs to 365-Day Matrix &amp; Periodic Reports)
            </h3>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="text-slate-400 hover:text-white"
              aria-label="Close form"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-400">Delivery Date *</span>
              <input
                type="date"
                required
                value={wbDate}
                onChange={(e) => setWbDate(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Waybill / DN Number *</span>
              <input
                type="text"
                required
                value={wbNo}
                onChange={(e) => setWbNo(e.target.value)}
                placeholder="DN-260301-01"
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Health Facility *</span>
              <select
                required
                value={wbFacilityId}
                onChange={(e) => setWbFacilityId(Number(e.target.value))}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {workspace.facilities.length === 0 ? (
                  <option value={0}>No facilities registered</option>
                ) : (
                  workspace.facilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.destination})
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Qty Delivered (Liters) *</span>
              <input
                type="number"
                dir="ltr"
                min={500}
                step={500}
                required
                value={wbQtyLiters}
                onChange={(e) => setWbQtyLiters(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Truck Plate Number</span>
              <input
                type="text"
                value={wbPlate}
                onChange={(e) => setWbPlate(e.target.value)}
                placeholder="ADN-4421"
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Driver Name &amp; Phone</span>
              <input
                type="text"
                value={wbDriver}
                onChange={(e) => setWbDriver(e.target.value)}
                placeholder="Saleh Naji · +967 77..."
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Chlorine (FRC mg/L)</span>
              <input
                type="number"
                dir="ltr"
                min={0}
                max={5}
                step={0.05}
                value={wbFrc}
                onChange={(e) => setWbFrc(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono tabular-nums"
              />
            </label>
            <label className="flex items-center gap-2 text-slate-200 self-end pb-2">
              <input
                type="checkbox"
                checked={wbClean}
                onChange={(e) => setWbClean(e.target.checked)}
              />
              Tanker Clean? (Yes/No)
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <input
              type="text"
              value={wbRemarks}
              onChange={(e) => setWbRemarks(e.target.value)}
              placeholder="Remarks / field notes (optional)"
              className="flex-1 min-w-[220px] px-3 py-2 text-xs rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            />
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="px-3 py-2 text-xs font-medium text-slate-300 border border-slate-700 hover:bg-slate-800 rounded-md"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={isLocked('create-waybill')}
              className="px-4 py-2 text-xs font-medium text-white rounded-md disabled:opacity-50"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              Save Waybill &amp; Sync Matrix
            </button>
          </div>
        </form>
      )}

      {/* Summary Strip */}
      <section
        aria-label="Waybill compliance counts"
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800"
      >
        <div className="p-4">
          <div className="text-xs text-slate-400">Records in Scope</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
            {counts.total}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Signed / Confirmed PoD</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums">
            {counts.signed}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">FRC Out-of-Spec Alerts</div>
          <div
            className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${counts.frcAlerts > 0 ? 'text-amber-400' : 'text-emerald-400'
              }`}
          >
            {counts.frcAlerts}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Seal Integrity Issues</div>
          <div
            className={`mt-1 text-2xl font-semibold font-mono tabular-nums ${counts.sealIssues > 0 ? 'text-red-400' : 'text-emerald-400'
              }`}
          >
            {counts.sealIssues}
          </div>
        </div>
      </section>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative w-full sm:w-80">
          <Search
            className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            aria-label="Search waybill log"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search waybill, site, date, driver, plate..."
            className="w-full pl-9 pr-3 py-2 text-xs bg-[#0F172A] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {scope.role === 'vendor_admin' && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showDeletedWaybills}
                onChange={(e) => setShowDeletedWaybills(e.target.checked)}
              />
              <span>{t('rowActions.showDeleted')}</span>
            </label>
          )}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0F172A] border border-slate-800 rounded-lg">
            {(
              [
                { key: 'all', label: 'All' },
                { key: 'verified', label: 'Signed / Verified' },
                { key: 'pending', label: 'Pending' },
                { key: 'frc_alert', label: 'FRC Alert' },
                { key: 'rejected', label: 'Rejected' },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                aria-pressed={statusFilter === f.key}
                onClick={() => setStatusFilter(f.key)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap ${statusFilter === f.key ? 'text-white' : 'text-slate-300 hover:text-white'
                  }`}
                style={
                  statusFilter === f.key ? { backgroundColor: 'var(--brand-primary)' } : undefined
                }
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Log Table */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-3">Date</th>
                <th className="py-2.5 px-3">Waybill / DN No.</th>
                {showClientCol && <th className="py-2.5 px-2.5">Client</th>}
                <th className="py-2.5 px-3">Health Facility</th>
                {showVendorCol && <th className="py-2.5 px-2.5">Vendor</th>}
                {showSourceCol && <th className="py-2.5 px-2.5">Source / Fill</th>}
                {showTruckCol && <th className="py-2.5 px-2.5">Truck &amp; Driver</th>}
                <th className="py-2.5 px-2.5 text-right">Qty (L / m³)</th>
                <th className="py-2.5 px-2.5 text-right">FRC</th>
                {showSealIds && <th className="py-2.5 px-2.5">Clean / Seals</th>}
                <th className="py-2.5 px-2.5 text-center">PoD</th>
                <th className="py-2.5 px-3">Status &amp; Sign-Off</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={12} className="py-8 text-center text-slate-400">
                    {t('chart.noMatchingWaybills')}
                  </td>
                </tr>
              ) : (
                filtered.map((row) => (
                  <tr key={row.rowId} className="hover:bg-slate-800/40">
                    <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap">
                      {row.date}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-medium text-slate-100 whitespace-nowrap">
                      {row.waybillRef}
                    </td>
                    {showClientCol && (
                      <td className="py-2.5 px-2.5 text-slate-300 whitespace-nowrap">
                        {row.clientCode ?? '—'}
                      </td>
                    )}
                    <td className="py-2.5 px-3 text-slate-200 max-w-[200px] truncate">
                      {row.siteLabel}
                      {row.carrierLabel && (
                        <span className="ml-1.5 text-[10px] text-slate-400">
                          ({row.carrierLabel})
                        </span>
                      )}
                    </td>
                    {showVendorCol && (
                      <td className="py-2.5 px-2.5 text-slate-300 whitespace-nowrap">
                        {row.subcontractorCode ?? '—'}
                      </td>
                    )}
                    {showSourceCol && (
                      <td className="py-2.5 px-2.5 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                        {row.sourceConfirmedLiters ? (
                          <span className="text-sky-300">
                            {row.sourceConfirmedLiters.toLocaleString()} L
                            {row.sourceFrcMgL !== null && row.sourceFrcMgL !== undefined
                              ? ` · ${Number(row.sourceFrcMgL).toFixed(2)}`
                              : ''}
                          </span>
                        ) : (
                          row.sourceCode ?? '—'
                        )}
                      </td>
                    )}
                    {showTruckCol && (
                      <td className="py-2.5 px-2.5 text-slate-300 whitespace-nowrap">
                        <div className="font-mono">{row.plateNo ?? '—'}</div>
                        {row.driverNamePhone && (
                          <div className="text-[10px] text-slate-400">{row.driverNamePhone}</div>
                        )}
                      </td>
                    )}
                    <td
                      dir="ltr"
                      className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-100 whitespace-nowrap"
                    >
                      <div>{Math.round(row.volumeReceivedL).toLocaleString('en-US')} L</div>
                      <div className="text-[10px] text-slate-400">{row.deliveredM3.toFixed(1)} m³</div>
                    </td>
                    <td
                      dir="ltr"
                      className="py-2.5 px-2.5 text-right font-mono tabular-nums whitespace-nowrap"
                    >
                      {row.frcMgL !== undefined ? (
                        <span
                          className={`inline-flex items-center gap-1 ${row.frcInSpec === false
                            ? 'text-amber-400 font-semibold'
                            : 'text-emerald-400'
                            }`}
                        >
                          {row.frcInSpec === false && (
                            <ShieldAlert className="w-3 h-3" aria-hidden="true" />
                          )}
                          {row.frcMgL.toFixed(2)}
                        </span>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    {showSealIds && (
                      <td className="py-2.5 px-2.5 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                        {row.topHatchSealId || row.dischargeValveSealId ? (
                          <span className={row.sealsIntact === false ? 'text-red-400' : ''}>
                            {row.topHatchSealId ?? '—'} / {row.dischargeValveSealId ?? '—'}
                          </span>
                        ) : (
                          <span className={row.tankerClean === false ? 'text-red-400' : 'text-emerald-300'}>
                            {row.tankerClean === false ? 'Dirty' : 'Clean'}
                          </span>
                        )}
                      </td>
                    )}
                    <td className="py-2.5 px-2.5 text-center">
                      {row.podSigned ? (
                        <CheckCircle2
                          className="w-4 h-4 text-emerald-400 inline"
                          aria-label="PoD Signed"
                        />
                      ) : (
                        <XCircle
                          className="w-4 h-4 text-slate-500 inline"
                          aria-label="PoD Unsigned"
                        />
                      )}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`capitalize ${row.status === 'verified' || row.status === 'confirmed'
                            ? 'text-emerald-400'
                            : row.status === 'rejected'
                              ? 'text-red-400'
                              : 'text-amber-300'
                            }`}
                        >
                          {row.status.replace(/_/g, ' ')}
                        </span>
                        {row.receiverLocked && (
                          <span
                            title="Single-verification lock active"
                            className="inline-flex items-center gap-0.5 text-[10px] text-slate-400"
                          >
                            <Lock className="w-3 h-3" />
                          </span>
                        )}
                        {row.nativeId && canSignReceipt && !row.receiverLocked && (
                          <>
                            <button
                              type="button"
                              disabled={isLocked(`sign-wb-${row.nativeId}`)}
                              onClick={() => void handleSignWaybill(row.nativeId!, 'Signed')}
                              className="px-2 py-0.5 text-[10px] font-medium rounded bg-emerald-950/70 border border-emerald-700/70 text-emerald-200 hover:bg-emerald-900/70"
                            >
                              Sign
                            </button>
                            <button
                              type="button"
                              disabled={isLocked(`sign-wb-${row.nativeId}`)}
                              onClick={() => void handleSignWaybill(row.nativeId!, 'Rejected')}
                              className="px-2 py-0.5 text-[10px] font-medium rounded bg-red-950/60 border border-red-800/60 text-red-200 hover:bg-red-900/70"
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {row.nativeId && canConfirmSource && !row.sourceConfirmedLiters && (
                          confirmingId === row.nativeId ? (
                            <div className="inline-flex items-center gap-1">
                              <input
                                type="number"
                                dir="ltr"
                                value={sourceLiters}
                                onChange={(e) => setSourceLiters(e.target.value)}
                                className="w-16 px-1 py-0.5 text-[10px] bg-[#0B1120] border border-slate-700 rounded text-slate-100 font-mono"
                                aria-label="Fill liters"
                              />
                              <input
                                type="number"
                                dir="ltr"
                                step={0.05}
                                value={sourceFrc}
                                onChange={(e) => setSourceFrc(e.target.value)}
                                className="w-12 px-1 py-0.5 text-[10px] bg-[#0B1120] border border-slate-700 rounded text-slate-100 font-mono"
                                aria-label="Source FRC"
                              />
                              <button
                                type="button"
                                onClick={() => void handleConfirmSourceFill(row.nativeId!)}
                                className="px-1.5 py-0.5 text-[10px] rounded bg-sky-700 text-white"
                              >
                                OK
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmingId(row.nativeId!);
                                setSourceLiters(String(Math.round(row.volumeReceivedL) || 20000));
                              }}
                              className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded bg-sky-950/70 border border-sky-700/60 text-sky-200 hover:bg-sky-900/60"
                            >
                              <Droplets className="w-3 h-3" />
                              Confirm Fill
                            </button>
                          )
                        )}
                        {row.nativeId && canCreateWaybill && !row.deletedAt && (
                          <button
                            type="button"
                            onClick={() =>
                              setAmendWb({
                                id: row.nativeId!,
                                title: row.waybillRef,
                                version: row.version,
                                fields: [
                                  { key: 'qty_delivered_liters', label: 'Qty Delivered (L)', type: 'number', value: Math.round(row.volumeReceivedL), min: 500, step: 500 },
                                  { key: 'frc_chlorine_mg_l', label: 'FRC (mg/L)', type: 'number', value: row.frcMgL ?? 0.4, min: 0, step: 0.05 },
                                  { key: 'truck_plate', label: 'Truck Plate', type: 'text', value: row.plateNo ?? '' },
                                  { key: 'driver_name_phone', label: 'Driver Name & Phone', type: 'text', value: row.driverNamePhone ?? '' },
                                  { key: 'remarks', label: 'Remarks', type: 'text', value: row.remarks ?? '' },
                                ],
                              })
                            }
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-sky-700/60 bg-sky-950/50 text-sky-200 hover:bg-sky-900/60"
                          >
                            <FileEdit className="w-3 h-3" />
                            {t('rowActions.amend')}
                          </button>
                        )}
                        {row.nativeId && scope.role === 'vendor_admin' &&
                          (row.deletedAt ? (
                            <RestoreRowButton
                              label={t('rowActions.restore')}
                              onClick={() => {
                                void runWithFeedback(
                                  async () => {
                                    await restoreWorkbookEntityRequest('waybill', row.nativeId!);
                                    await loadNativeWaybills();
                                  },
                                  { label: t('feedback.saving'), mode: 'blocking', delayShowMs: 0, successMessage: `Restored ${row.waybillRef}` },
                                );
                              }}
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => setDeleteWb({ id: row.nativeId!, title: row.waybillRef })}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-red-800/60 bg-red-950/50 text-red-200 hover:bg-red-900/60"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          ))}
                        {row.nativeId && (
                          <button
                            type="button"
                            onClick={() => setHistoryWb({ id: row.nativeId!, title: row.waybillRef })}
                            aria-label={t('rowActions.history')}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] rounded border border-slate-700 bg-slate-900 text-slate-300 hover:text-white"
                          >
                            <History className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      <div className="mt-1">
                        <AttachmentChipBar
                          entityType="waybill"
                          entityId={String(row.nativeId ?? row.waybillRef)}
                          role={scope.role}
                          defaultDocType="pod"
                          requirePod
                          requireFrc
                          missingPodRecordCount={row.podSigned ? 0 : 1}
                          frcOutOfSpecCount={row.frcInSpec === false ? 1 : 0}
                          ownerClientId={scope.clientId}
                          ownerSubcontractorId={scope.subcontractorId}
                          ownerSourceId={scope.sourceId}
                          ownerBeneficiaryId={scope.beneficiaryId ? String(scope.beneficiaryId) : undefined}
                          compact
                        />
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {amendWb && (
        <RowAmendModal
          open={true}
          entityType="waybill"
          entityId={amendWb.id}
          entityTitle={amendWb.title}
          version={amendWb.version}
          fields={amendWb.fields}
          onClose={() => setAmendWb(null)}
          onSuccess={() => {
            void loadNativeWaybills();
          }}
        />
      )}
      {deleteWb && (
        <RowSoftDeleteModal
          open={true}
          entityType="waybill"
          entityId={deleteWb.id}
          entityTitle={deleteWb.title}
          onClose={() => setDeleteWb(null)}
          onSuccess={() => {
            void loadNativeWaybills();
          }}
        />
      )}
      {historyWb && (
        <RowHistoryModal
          open={true}
          entityType="waybill"
          entityId={historyWb.id}
          entityTitle={historyWb.title}
          onClose={() => setHistoryWb(null)}
        />
      )}
    </div>
  );
}
