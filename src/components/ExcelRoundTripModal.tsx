import { ChangeEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  History,
  RotateCcw,
  ShieldCheck,
  Table2,
  Upload,
  X,
} from 'lucide-react';
import {
  DailyDelivery,
  MonthlyPlan,
  PortalRole,
  TenantWorkspaceData,
  WaterQualityTest,
  WtsPortalRole,
} from '../types/erp';
import {
  ParsedBeneficiaryReceipt,
  WorkbookAdapterProfile,
} from '../utils/excelAdapters';
import {
  ParsedBudgetLineRow,
  buildClientBudgetWorkbookXlsx,
  buildSubcontractorWorkbookXlsx,
} from '../utils/excelWorkbook';
import { normalizeWtsRole } from '../utils/wtsFivePortal';
import { createIdempotencyKey } from '../hooks/useAsyncLock';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { notifyWorkspaceMutated } from '../utils/workspaceSync';

export function cleanBidiBannerText(text: string): string {
  return text.trim().replace(/^\.+\s*|\s*\.+$/g, '');
}

interface MatchedColumnSpec {
  col_index: number;
  source_header: string;
  target_field: string;
  confidence: number;
  overridden?: boolean;
}

interface MatchedSheetSpec {
  sheet_name: string;
  target_entity: string;
  header_row_index: number;
  row_count: number;
  writable: boolean;
  default_selected: boolean;
  matched_columns: MatchedColumnSpec[];
  ignored_columns: string[];
  available_target_fields: string[];
  sample_rows: Record<string, unknown>[];
  warnings: string[];
}

interface IgnoredSheetSpec {
  sheet_name: string;
  row_count: number;
  reason: string;
}

interface UniversalPreviewResponse {
  filename: string;
  format: 'xlsx' | 'csv';
  encoding: string;
  delimiter: string | null;
  sheet_count: number;
  matched_sheets: MatchedSheetSpec[];
  ignored_sheets: IgnoredSheetSpec[];
  lta_tamper_warnings: string[];
}

interface CommitSheetReport {
  sheet_name: string;
  target_entity: string;
  imported: number;
  updated: number;
  ignored_columns: string[];
  variance_flags?: string[];
  status: string;
}

interface ExcelRoundTripModalProps {
  workspace: TenantWorkspaceData;
  role: PortalRole;
  portalRole?: WtsPortalRole;
  initialProfile?: WorkbookAdapterProfile;
  entityHint?: string;
  selectedClientId?: string;
  selectedSubcontractorId?: string;
  selectedSourceId?: string;
  selectedBeneficiaryId?: number;
  isWriteBlocked: boolean;
  onImportDeliveries: (deliveries: Omit<DailyDelivery, 'id'>[]) => void;
  onImportBudgetLines?: (lines: ParsedBudgetLineRow[]) => void | Promise<void>;
  onImportMonthlyPlans?: (plans: MonthlyPlan[]) => void;
  onImportWaterQualityTests?: (tests: WaterQualityTest[]) => void;
  onImportBeneficiaryReceipts?: (receipts: ParsedBeneficiaryReceipt[]) => void;
  onGlobalSyncRefresh?: () => void | Promise<void>;
  onAuditEvent?: (event: {
    action: string;
    dataset: string;
    outcome: 'allowed' | 'denied';
    reason: string;
  }) => void;
  onClose: () => void;
}

function triggerBrowserDownload(filename: string, bytes: Uint8Array, mime: string): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const EXPORT_SHEETS_BY_ROLE: Record<WtsPortalRole, Array<{ id: string; labelKey: string }>> = {
  vendor_admin: [
    { id: 'executive_dashboard', labelKey: 'wb.sheet.exec' },
    { id: 'budget_breakdown', labelKey: 'wb.sheet.budget' },
    { id: 'subcontractor_rate_card', labelKey: 'wb.sheet.rateCard' },
    { id: 'daily_delivery_log', labelKey: 'wb.sheet.dailyLog' },
    { id: 'waybill_trip_log', labelKey: 'wb.sheet.waybills' },
    { id: 'periodic_reports', labelKey: 'wb.sheet.periodic' },
    { id: 'beneficiaries_hf', labelKey: 'wb.sheet.beneficiaries' },
    { id: 'water_sources', labelKey: 'wb.sheet.sources' },
  ],
  client_portal: [
    { id: 'executive_dashboard', labelKey: 'wb.sheet.exec' },
    { id: 'budget_breakdown', labelKey: 'wb.sheet.budget' },
    { id: 'daily_delivery_log', labelKey: 'wb.sheet.dailyLog' },
    { id: 'periodic_reports', labelKey: 'wb.sheet.periodic' },
    { id: 'beneficiaries_hf', labelKey: 'wb.sheet.beneficiaries' },
    { id: 'water_sources', labelKey: 'wb.sheet.sources' },
  ],
  subcontractor_portal: [
    { id: 'executive_dashboard', labelKey: 'wb.sheet.exec' },
    { id: 'subcontractor_rate_card', labelKey: 'wb.sheet.rateCard' },
    { id: 'daily_delivery_log', labelKey: 'wb.sheet.dailyLog' },
    { id: 'waybill_trip_log', labelKey: 'wb.sheet.waybills' },
    { id: 'periodic_reports', labelKey: 'wb.sheet.periodic' },
    { id: 'beneficiaries_hf', labelKey: 'wb.sheet.beneficiaries' },
    { id: 'water_sources', labelKey: 'wb.sheet.sources' },
  ],
  beneficiary_portal: [
    { id: 'waybill_trip_log', labelKey: 'wb.sheet.waybills' },
    { id: 'beneficiaries_hf', labelKey: 'wb.sheet.beneficiaries' },
  ],
  water_source_portal: [{ id: 'water_sources', labelKey: 'wb.sheet.sources' }],
};

export function ExcelRoundTripModal({
  workspace,
  role,
  portalRole,
  entityHint,
  selectedClientId = 'all',
  selectedSubcontractorId = 'all',
  isWriteBlocked,
  onGlobalSyncRefresh,
  onAuditEvent,
  onClose,
}: ExcelRoundTripModalProps) {
  const { t, dir, locale } = useI18n();
  const { runWithFeedback, setProgress } = useProcessingFeedback();
  const effectiveRole: WtsPortalRole = portalRole ?? normalizeWtsRole(role) ?? 'vendor_admin';

  const [activeTab, setActiveTab] = useState<'import' | 'export'>('import');
  const [year, setYear] = useState<number>(2026);
  const [clientId, setClientId] = useState<string>(selectedClientId);
  const [subcontractorId, setSubcontractorId] = useState<string>(selectedSubcontractorId);
  const allowedExportSheets = useMemo(
    () => EXPORT_SHEETS_BY_ROLE[effectiveRole] ?? EXPORT_SHEETS_BY_ROLE.vendor_admin,
    [effectiveRole],
  );
  const [exportSheet, setExportSheet] = useState<string>(() => allowedExportSheets[0]?.id ?? 'executive_dashboard');

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<UniversalPreviewResponse | null>(null);
  const [selectedSheetNames, setSelectedSheetNames] = useState<string[]>([]);
  const [columnOverrides, setColumnOverrides] = useState<Record<string, Record<string, string>>>({});
  const [importMode, setImportMode] = useState<'merge_update' | 'append_only' | 'clean_replace'>('merge_update');
  const [commitReport, setCommitReport] = useState<CommitSheetReport[]>([]);
  const [lastSnapshotId, setLastSnapshotId] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<Array<{
    id: string;
    trigger_action: string;
    target_sheets: string[];
    summary: Record<string, number>;
    created_by?: string;
    created_at: string;
    restored_at?: string | null;
  }>>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorReqId, setErrorReqId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [warningMsg, setWarningMsg] = useState<string | null>(null);

  const loadSnapshots = async () => {
    if (effectiveRole !== 'vendor_admin') return;
    try {
      const res = await fetch('/api/workbook/snapshots?limit=8', {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (res.ok) {
        const data = (await res.json()) as { snapshots?: typeof snapshots };
        if (Array.isArray(data.snapshots)) setSnapshots(data.snapshots);
      }
    } catch { /* ignore */ }
  };

  useEffect(() => {
    void loadSnapshots();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveRole]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isBusy, onClose]);

  async function runUniversalPreview(file: File, overrides: Record<string, Record<string, string>>) {
    setError(null);
    setWarningMsg(null);
    setStatusMsg(null);
    setCommitReport([]);
    setIsBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const qs = new URLSearchParams();
      if (Object.keys(overrides).length > 0) {
        qs.set('column_overrides', JSON.stringify(overrides));
      }
      const res = await fetch(`/api/workbook/universal-preview?${qs.toString()}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: form,
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(String((errJson as { detail?: string }).detail || `HTTP ${res.status}`));
      }
      const data = (await res.json()) as UniversalPreviewResponse;
      setPreview(data);
      setSelectedSheetNames(
        data.matched_sheets.filter((s) => s.default_selected).map((s) => s.sheet_name),
      );
      if (data.lta_tamper_warnings.length > 0) {
        setWarningMsg(data.lta_tamper_warnings.join(' · '));
      }
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : t('feedback.error')));
    } finally {
      setIsBusy(false);
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    setSelectedFile(f);
    setColumnOverrides({});
    await runUniversalPreview(f, {});
  }

  async function handleOverrideColumn(sheetName: string, sourceHeader: string, nextTarget: string) {
    const nextOverrides: Record<string, Record<string, string>> = {
      ...columnOverrides,
      [sheetName]: {
        ...(columnOverrides[sheetName] ?? {}),
        [sourceHeader]: nextTarget,
      },
    };
    setColumnOverrides(nextOverrides);
    if (selectedFile) {
      await runUniversalPreview(selectedFile, nextOverrides);
    }
  }

  function toggleSheet(sheetName: string) {
    setSelectedSheetNames((prev) =>
      prev.includes(sheetName) ? prev.filter((s) => s !== sheetName) : [...prev, sheetName],
    );
  }

  async function handleCommitImport() {
    if (!selectedFile || !preview || selectedSheetNames.length === 0 || isWriteBlocked) return;
    setError(null);
    setErrorReqId(null);
    setWarningMsg(null);
    setStatusMsg(null);
    setIsBusy(true);
    try {
      await runWithFeedback(
        async () => {
          setProgress(t('hub.progressImporting'), 35);
          const form = new FormData();
          form.append('file', selectedFile);
          const qs = new URLSearchParams();
          qs.set('selected_sheets', selectedSheetNames.join(','));
          qs.set('import_mode', importMode);
          if (Object.keys(columnOverrides).length > 0) {
            qs.set('column_overrides', JSON.stringify(columnOverrides));
          }
          if (clientId && clientId !== 'all') qs.set('client_id', clientId);
          if (subcontractorId && subcontractorId !== 'all') qs.set('subcontractor_id', subcontractorId);

          const res = await fetch(`/api/workbook/universal-import?${qs.toString()}`, {
            method: 'POST',
            credentials: 'include',
            signal: AbortSignal.timeout(30000),
            headers: {
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey('/api/workbook/universal-import'),
            },
            body: form,
          });
          if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            const reqId = res.headers.get('x-request-id') || (errJson as { request_id?: string }).request_id || null;
            if (reqId) setErrorReqId(reqId);
            throw new Error(String((errJson as { detail?: string }).detail || `HTTP ${res.status}`));
          }
          const payload = (await res.json()) as {
            per_sheet?: CommitSheetReport[];
            lta_tamper_warnings?: string[];
            snapshot_id?: string | null;
          };
          if (payload.snapshot_id) setLastSnapshotId(payload.snapshot_id);
          if (Array.isArray(payload.per_sheet)) {
            setCommitReport(payload.per_sheet);
            const allFlags = payload.per_sheet.flatMap((p) => p.variance_flags ?? []);
            if (allFlags.length > 0 || (payload.lta_tamper_warnings ?? []).length > 0) {
              setWarningMsg([...(payload.lta_tamper_warnings ?? []), ...allFlags].join(' · '));
            }
          }
          setProgress(t('hub.progressRefreshing'), 80);
          if (onGlobalSyncRefresh) {
            await Promise.resolve(onGlobalSyncRefresh());
          }
          await loadSnapshots();
          notifyWorkspaceMutated(['all'], 'ExcelRoundTripModal');
          setProgress(t('hub.progressDone'), 100);
        },
        {
          label: t('feedback.syncingExcel'),
          mode: 'blocking',
          delayShowMs: 0,
        },
      );
      setStatusMsg(t('hub.importSuccess', { count: String(selectedSheetNames.length) }));
      onAuditEvent?.({
        action: `workbook.universal_import.${importMode}`,
        dataset: preview.format,
        outcome: 'allowed',
        reason: `Imported (${importMode}) ${selectedSheetNames.join(', ')} from ${preview.filename}`,
      });
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : t('feedback.error')));
    } finally {
      setIsBusy(false);
    }
  }

  async function handleRestoreSnapshot(snapshotId: string) {
    if (effectiveRole !== 'vendor_admin' || isBusy) return;
    setError(null);
    setErrorReqId(null);
    setStatusMsg(null);
    setIsBusy(true);
    try {
      const res = await fetch(`/api/workbook/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.timeout(25000),
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          'Idempotency-Key': createIdempotencyKey(`/api/workbook/snapshots/${snapshotId}/restore`),
        },
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const reqId = res.headers.get('x-request-id') || (errJson as { request_id?: string }).request_id || null;
        if (reqId) setErrorReqId(reqId);
        throw new Error(String((errJson as { detail?: string }).detail || `HTTP ${res.status}`));
      }
      if (onGlobalSyncRefresh) {
        await Promise.resolve(onGlobalSyncRefresh());
      }
      await loadSnapshots();
      notifyWorkspaceMutated(['all'], 'ExcelRoundTripModal.restoreSnapshot');
      setStatusMsg(t('wb.snapshot.restoredOk'));
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : t('feedback.error')));
    } finally {
      setIsBusy(false);
    }
  }

  async function handleExportXlsx(scope: 'client' | 'subcontractor' | 'full') {
    setError(null);
    setStatusMsg(null);
    const qs = new URLSearchParams({
      scope,
      year: String(year),
      include_extended: 'true',
    });
    if (clientId && clientId !== 'all') qs.set('client_id', clientId);
    if (subcontractorId && subcontractorId !== 'all') qs.set('subcontractor_id', subcontractorId);
    try {
      const res = await fetch(`/api/workbook/export?${qs.toString()}`, {
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const m = (res.headers.get('content-disposition') ?? '').match(/filename="([^"]+)"/);
        const fn = m?.[1] ?? `WTS_${scope}_${year}.xlsx`;
        triggerBrowserDownload(fn, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        setStatusMsg(`${t('excel.canonicalExportDone')}: ${fn}`);
        return;
      }
      if (res.status === 403) throw new Error(t('auth.err.403'));
    } catch (err) {
      if (err instanceof Error && err.message === t('auth.err.403')) {
        setError(err.message);
        return;
      }
    }
    // Offline fallback
    const built =
      scope === 'subcontractor'
        ? buildSubcontractorWorkbookXlsx(workspace, role, { year })
        : buildClientBudgetWorkbookXlsx(workspace, role, { year });
    triggerBrowserDownload(built.filename, built.bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    setStatusMsg(`${t('excel.canonicalExportDone')}: ${built.filename}`);
  }

  async function handleExportCsv() {
    setError(null);
    setStatusMsg(null);
    const qs = new URLSearchParams({ sheet: exportSheet, year: String(year) });
    if (clientId && clientId !== 'all') qs.set('client_id', clientId);
    if (subcontractorId && subcontractorId !== 'all') qs.set('subcontractor_id', subcontractorId);
    try {
      const res = await fetch(`/api/workbook/export-csv?${qs.toString()}`, {
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(String((errJson as { detail?: string }).detail || `HTTP ${res.status}`));
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const m = (res.headers.get('content-disposition') ?? '').match(/filename="([^"]+)"/);
      const fn = m?.[1] ?? `${exportSheet}_${year}.csv`;
      triggerBrowserDownload(fn, bytes, 'text/csv; charset=utf-8');
      setStatusMsg(`${t('hub.exportReady')}: ${fn}`);
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : t('feedback.error')));
    }
  }

  async function handleExportPdf() {
    setError(null);
    setStatusMsg(null);
    const qs = new URLSearchParams({
      sheet: exportSheet,
      lang: locale,
      year: String(year),
    });
    if (clientId && clientId !== 'all') qs.set('client_id', clientId);
    if (subcontractorId && subcontractorId !== 'all') qs.set('subcontractor_id', subcontractorId);
    try {
      const res = await fetch(`/api/workbook/export-pdf?${qs.toString()}`, {
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(String((errJson as { detail?: string }).detail || `HTTP ${res.status}`));
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const m = (res.headers.get('content-disposition') ?? '').match(/filename="([^"]+)"/);
      const fn = m?.[1] ?? `${exportSheet}_${year}.pdf`;
      triggerBrowserDownload(fn, bytes, 'application/pdf');
      setStatusMsg(`${t('hub.exportReady')}: ${fn}`);
    } catch (err) {
      setError(cleanBidiBannerText(err instanceof Error ? err.message : t('feedback.error')));
    }
  }

  return (
    <div
      dir={dir}
      role="dialog"
      aria-modal="true"
      aria-labelledby="universal-data-hub-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4"
    >
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-xl border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-start">
            <div
              className="w-9 h-9 rounded-lg flex items-center justify-center text-white shrink-0"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <FileSpreadsheet className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h3 id="universal-data-hub-title" className="text-base font-semibold text-slate-50">
                {t('hub.title')}
              </h3>
              <p className="text-xs text-slate-400">{t('hub.subtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={isBusy}
            aria-label={t('common.close')}
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Clean 2-Tab Bar: Import (.xlsx / .csv) | Export (.xlsx / .csv / .pdf) */}
        <div role="tablist" className="px-5 pt-3 border-b border-slate-800 flex items-center gap-2 bg-[#0B1120]">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'import'}
            onClick={() => setActiveTab('import')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-t-md border-t border-x transition-colors ${activeTab === 'import'
                ? 'bg-[#0F172A] text-sky-300 border-slate-700 -mb-px'
                : 'text-slate-400 border-transparent hover:text-slate-200'
              }`}
          >
            <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            {t('hub.tabImport')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'export'}
            onClick={() => setActiveTab('export')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-t-md border-t border-x transition-colors ${activeTab === 'export'
                ? 'bg-[#0F172A] text-emerald-300 border-slate-700 -mb-px'
                : 'text-slate-400 border-transparent hover:text-slate-200'
              }`}
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            {t('hub.tabExport')}
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border border-red-800/80 bg-red-950/40 px-4 py-3 text-red-200 flex flex-wrap items-center justify-between gap-2 text-start">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{error}</span>
              </div>
              {errorReqId && (
                <button
                  type="button"
                  onClick={() => navigator.clipboard?.writeText(errorReqId).catch(() => {})}
                  className="px-2 py-0.5 rounded bg-red-900/60 border border-red-700 font-mono text-[10px] dir-ltr hover:bg-red-900"
                >
                  ID: {errorReqId}
                </button>
              )}
            </div>
          )}
          {warningMsg && (
            <div className="rounded-lg border border-amber-700/70 bg-amber-950/40 px-4 py-3 text-amber-200 flex items-start gap-2 text-start">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{warningMsg}</span>
            </div>
          )}
          {statusMsg && (
            <div className="rounded-lg border border-emerald-700/70 bg-emerald-950/40 px-4 py-3 text-emerald-200 flex items-start gap-2 text-start">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{statusMsg}</span>
            </div>
          )}

          {/* TAB 1: UNIVERSAL IMPORT (.xlsx / .csv) */}
          {activeTab === 'import' && (
            <div className="space-y-4">
              {entityHint && (
                <div className="rounded-lg border border-sky-700/60 bg-sky-950/40 px-3.5 py-2 text-xs text-sky-200 flex items-center justify-between gap-2 text-start">
                  <span>{t('hub.entityHint', { entity: entityHint })}</span>
                  <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-sky-900/70 border border-sky-700/60">
                    .xlsx / .csv
                  </span>
                </div>
              )}
              <div className="rounded-lg border border-dashed border-slate-700 bg-[#0B1120] p-5 text-center space-y-3">
                <div className="text-sm font-medium text-slate-100">{t('hub.dropTitle')}</div>
                <p className="text-xs text-slate-400 max-w-xl mx-auto">{t('hub.dropSubtitle')}</p>
                <div className="flex flex-wrap items-center justify-center gap-3">
                  <label className="inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-medium text-white cursor-pointer" style={{ backgroundColor: 'var(--brand-primary)' }}>
                    <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{selectedFile ? selectedFile.name : t('hub.chooseFile')}</span>
                    <input
                      type="file"
                      accept=".xlsx,.csv,.tsv"
                      disabled={isBusy || isWriteBlocked}
                      onChange={handleFileSelect}
                      className="hidden"
                    />
                  </label>
                  {effectiveRole === 'vendor_admin' && workspace.clients.length > 0 && (
                    <select
                      aria-label={t('wb.col.client')}
                      value={clientId}
                      onChange={(e) => setClientId(e.target.value)}
                      className="px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-200 text-xs"
                    >
                      <option value="all">{t('hub.autoBindClient')}</option>
                      {workspace.clients.map((c) => (
                        <option key={c.clientId} value={c.clientId}>
                          {c.clientCode} — {c.clientName}
                        </option>
                      ))}
                    </select>
                  )}
                  {effectiveRole === 'vendor_admin' && workspace.subcontractors.length > 0 && (
                    <select
                      aria-label={t('wb.col.subcontractor')}
                      value={subcontractorId}
                      onChange={(e) => setSubcontractorId(e.target.value)}
                      className="px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-200 text-xs"
                    >
                      <option value="all">{t('hub.autoBindSub')}</option>
                      {workspace.subcontractors.map((s) => (
                        <option key={s.subcontractorId} value={s.subcontractorId}>
                          {s.vendorCode} — {s.vendorName}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              {/* Multi-Sheet Routing Manifest & Column Mapping Overrides */}
              {preview && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-start">
                    <div className="font-semibold text-slate-100">
                      Multi-Sheet Routing Manifest · {t('hub.matchedHeading')} ({preview.matched_sheets.length})
                    </div>
                    <div className="font-mono text-[11px] text-slate-400 dir-ltr">
                      {preview.format.toUpperCase()} · {preview.encoding}
                      {preview.delimiter ? ` · delim="${preview.delimiter}"` : ''}
                    </div>
                  </div>

                  {preview.matched_sheets.length === 0 ? (
                    <div className="rounded-lg border border-amber-800/70 bg-amber-950/30 p-4 text-amber-200 text-start">
                      {t('hub.noMatchedSheets')}
                    </div>
                  ) : (
                    preview.matched_sheets.map((ms) => {
                      const checked = selectedSheetNames.includes(ms.sheet_name);
                      return (
                        <div
                          key={ms.sheet_name}
                          className="rounded-lg border border-slate-700 bg-[#0B1120] p-4 space-y-3 text-start"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="inline-flex items-center gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!ms.writable}
                                onChange={() => toggleSheet(ms.sheet_name)}
                                className="rounded border-slate-600 bg-slate-900"
                              />
                              <span className="font-semibold text-slate-100">{ms.sheet_name}</span>
                              <span className="px-2 py-0.5 rounded bg-sky-950/70 text-sky-300 border border-sky-800/70 font-mono text-[10px]">
                                {ms.target_entity}
                              </span>
                            </label>
                            <span className="text-[11px] text-emerald-300 font-medium">
                              {t('hub.rowsDetected', { count: String(ms.row_count) })}
                            </span>
                          </div>

                          {/* Interactive Column Mapping Overrides */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                            {ms.matched_columns.map((mc) => (
                              <div
                                key={`${ms.sheet_name}-${mc.col_index}`}
                                className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#0F172A] px-2.5 py-1.5"
                              >
                                <span className="truncate text-slate-300" title={mc.source_header}>
                                  {mc.source_header}
                                </span>
                                <select
                                  value={mc.target_field}
                                  onChange={(e) => void handleOverrideColumn(ms.sheet_name, mc.source_header, e.target.value)}
                                  className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-sky-300 font-mono text-[10px]"
                                >
                                  <option value="__ignore__">{t('hub.skipColumn')}</option>
                                  {ms.available_target_fields.map((f) => (
                                    <option key={f} value={f}>{f}</option>
                                  ))}
                                </select>
                              </div>
                            ))}
                          </div>

                          {ms.ignored_columns.length > 0 && (
                            <div className="text-[11px] text-slate-400">
                              <span className="font-medium text-slate-300">{t('hub.ignoredColumnsLabel')}: </span>
                              {ms.ignored_columns.join(', ')}
                            </div>
                          )}

                          {ms.warnings.length > 0 && (
                            <div className="text-[11px] text-amber-300">{ms.warnings.join(' · ')}</div>
                          )}
                        </div>
                      );
                    })
                  )}

                  {/* Safely Ignored Sheets */}
                  {preview.ignored_sheets.length > 0 && (
                    <div className="rounded-lg border border-slate-800 bg-slate-900/50 p-3.5 space-y-1.5 text-start">
                      <div className="font-semibold text-slate-300">
                        {t('hub.ignoredSheetsHeading')} ({preview.ignored_sheets.length})
                      </div>
                      {preview.ignored_sheets.map((ig) => (
                        <div key={ig.sheet_name} className="text-[11px] text-slate-400 flex items-center justify-between gap-2">
                          <span className="font-mono text-slate-300">{ig.sheet_name}</span>
                          <span>{ig.reason}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 3 Explicit Import Modes (Auto-Snapshot Captured Before Commit) */}
                  <div className="rounded-lg border border-slate-700 bg-[#0B1120] p-3.5 space-y-2.5 text-start">
                    <div className="font-semibold text-slate-200">{t('hub.modeTitle')}</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {([
                        { id: 'merge_update' as const, title: t('hub.modeMerge'), desc: t('hub.modeMergeDesc'), disabled: false },
                        { id: 'append_only' as const, title: t('hub.modeAppend'), desc: t('hub.modeAppendDesc'), disabled: false },
                        { id: 'clean_replace' as const, title: t('hub.modeCleanReplace'), desc: t('hub.modeCleanReplaceDesc'), disabled: effectiveRole !== 'vendor_admin' },
                      ]).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          disabled={m.disabled}
                          onClick={() => setImportMode(m.id)}
                          className={`rounded-lg border p-2.5 text-start transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                            importMode === m.id
                              ? m.id === 'clean_replace'
                                ? 'border-amber-500 bg-amber-950/40 text-amber-100'
                                : 'border-sky-500 bg-sky-950/40 text-sky-100'
                              : 'border-slate-800 bg-[#0F172A] text-slate-300 hover:border-slate-600'
                          }`}
                        >
                          <div className="font-semibold text-xs">{m.title}</div>
                          <div className="text-[11px] opacity-80 mt-0.5">{m.desc}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Commit Action */}
                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      disabled={isBusy || isWriteBlocked || selectedSheetNames.length === 0}
                      onClick={() => void handleCommitImport()}
                      className={`inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold text-white disabled:opacity-50 ${
                        importMode === 'clean_replace' ? 'bg-amber-600 hover:bg-amber-500' : 'bg-emerald-600 hover:bg-emerald-500'
                      }`}
                    >
                      <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                      {t('hub.commitBtn', { count: String(selectedSheetNames.length) })}
                    </button>
                  </div>
                </div>
              )}

              {/* Post-Commit Summary + 1-Click Rollback */}
              {commitReport.length > 0 && (
                <div className="rounded-lg border border-emerald-800/70 bg-emerald-950/30 p-3.5 space-y-2 text-start">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-emerald-200">{t('hub.commitSummaryTitle')}</div>
                    {lastSnapshotId && effectiveRole === 'vendor_admin' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRestoreSnapshot(lastSnapshotId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 text-[11px] font-medium"
                      >
                        <RotateCcw className="w-3 h-3" />
                        {t('wb.snapshot.restoreNow')} ({lastSnapshotId})
                      </button>
                    )}
                  </div>
                  {commitReport.map((r) => (
                    <div key={r.sheet_name} className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-200">
                      <span className="font-medium">{r.sheet_name} → {r.target_entity}</span>
                      <span className="font-mono text-emerald-300">
                        +{r.imported} / ~{r.updated} ({r.status})
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Workspace Restore Snapshots (1-Click Rollback History for Vendor Admin) */}
              {effectiveRole === 'vendor_admin' && snapshots.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-3.5 space-y-2 text-start">
                  <div className="flex items-center gap-2 font-semibold text-slate-200">
                    <History className="w-3.5 h-3.5 text-sky-400" />
                    <span>{t('wb.snapshot.historyTitle')}</span>
                  </div>
                  <div className="space-y-1.5 max-h-40 overflow-y-auto">
                    {snapshots.map((sn) => (
                      <div key={sn.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#0F172A] px-2.5 py-1.5 text-[11px]">
                        <div>
                          <span className="font-mono text-sky-300">{sn.id}</span>
                          <span className="mx-1.5 text-slate-500">·</span>
                          <span className="text-slate-200">{sn.trigger_action}</span>
                          <span className="mx-1.5 text-slate-500">·</span>
                          <span className="text-slate-400 dir-ltr">{sn.created_at.slice(0, 19).replace('T', ' ')}</span>
                        </div>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleRestoreSnapshot(sn.id)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-700 hover:bg-emerald-600 text-white font-medium disabled:opacity-40"
                        >
                          <RotateCcw className="w-3 h-3" />
                          {t('wb.snapshot.restoreNow')}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* TAB 2: MULTI-FORMAT EXPORT (.xlsx / .csv / .pdf) */}
          {activeTab === 'export' && (
            <div className="space-y-4 text-start">
              {/* Shared Year & Scope Controls */}
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-800 bg-[#0B1120] p-3.5">
                <label className="flex items-center gap-2">
                  <span className="text-slate-400">{t('hub.exportYear')}:</span>
                  <select
                    value={year}
                    onChange={(e) => setYear(Number(e.target.value))}
                    className="px-2.5 py-1.5 rounded bg-[#0F172A] border border-slate-700 text-slate-100 font-mono"
                  >
                    <option value={2025}>2025</option>
                    <option value={2026}>2026</option>
                    <option value={2027}>2027</option>
                  </select>
                </label>
                <label className="flex items-center gap-2">
                  <span className="text-slate-400">{t('hub.exportSheet')}:</span>
                  <select
                    value={exportSheet}
                    onChange={(e) => setExportSheet(e.target.value)}
                    className="px-2.5 py-1.5 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
                  >
                    {allowedExportSheets.map((s) => (
                      <option key={s.id} value={s.id}>
                        {t(s.labelKey)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {/* 1. Formula-Live .xlsx Canonical Export */}
              {(effectiveRole === 'vendor_admin' ||
                effectiveRole === 'client_portal' ||
                effectiveRole === 'subcontractor_portal') && (
                  <div className="rounded-lg border border-sky-800/60 bg-sky-950/25 p-4 space-y-3">
                    <div className="flex items-center gap-2 text-sky-200 font-semibold">
                      <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />
                      <span>{t('excel.canonicalExportTitle')}</span>
                    </div>
                    <p className="text-[11px] text-slate-400">{t('excel.canonicalExportDesc')}</p>
                    <div className="flex flex-wrap gap-2">
                      {(effectiveRole === 'vendor_admin' || effectiveRole === 'client_portal') && (
                        <button
                          type="button"
                          onClick={() => void handleExportXlsx('client')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium text-white bg-[#1B54B2] hover:bg-[#174899]"
                        >
                          <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          {t('excel.exportClientCanonical')} (.xlsx)
                        </button>
                      )}
                      {(effectiveRole === 'vendor_admin' || effectiveRole === 'subcontractor_portal') && (
                        <button
                          type="button"
                          onClick={() => void handleExportXlsx('subcontractor')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium text-white bg-amber-700 hover:bg-amber-600"
                        >
                          <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          {t('excel.exportSubCanonical')} (.xlsx)
                        </button>
                      )}
                      {effectiveRole === 'vendor_admin' && (
                        <button
                          type="button"
                          onClick={() => void handleExportXlsx('full')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-600"
                        >
                          <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          {t('excel.exportFullCanonical')} (.xlsx)
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {/* 2. Arabic-Safe UTF-8 BOM CSV & Branded Print-Ready PDF */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-lg border border-slate-700 bg-[#0B1120] p-4 space-y-3">
                  <div className="flex items-center gap-2 text-slate-100 font-semibold">
                    <Table2 className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                    <span>{t('hub.csvTitle')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">{t('hub.csvDesc')}</p>
                  <button
                    type="button"
                    onClick={() => void handleExportCsv()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-600"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    {t('hub.downloadCsv')}
                  </button>
                </div>

                <div className="rounded-lg border border-slate-700 bg-[#0B1120] p-4 space-y-3">
                  <div className="flex items-center gap-2 text-slate-100 font-semibold">
                    <FileText className="w-4 h-4 text-rose-400" aria-hidden="true" />
                    <span>{t('hub.pdfTitle')}</span>
                  </div>
                  <p className="text-[11px] text-slate-400">{t('hub.pdfDesc')}</p>
                  <button
                    type="button"
                    onClick={() => void handleExportPdf()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium text-white bg-rose-700 hover:bg-rose-600"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    {t('hub.downloadPdf')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
