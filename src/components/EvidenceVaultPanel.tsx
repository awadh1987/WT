import React, { useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Download,
  Eye,
  FileEdit,
  FolderLock,
  History,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { WtsPortalRole } from '../types/erp';
import { useI18n } from '../i18n/I18nContext';
import { createIdempotencyKey, formatApiError } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { sanitizeBidiText } from '../utils/chartActionState';
import {
  DOC_TYPE_LABELS,
  DocumentDocType,
  DocumentEntityType,
  ROLE_UPLOADABLE_DOC_TYPES,
  VaultDocument,
  createInitialVaultUiState,
  formatFileSize,
  reduceVaultUiState,
} from '../utils/evidenceVaultState';
import { AuditDiffDrawer } from './ui/RowAuditActionModals';

interface EvidenceVaultPanelProps {
  role: WtsPortalRole;
  tenantSlug: string;
  boundClientId?: string;
  boundSubcontractorId?: string;
  boundSourceId?: string;
  boundBeneficiaryId?: number;
}

const ENTITY_OPTIONS: Array<{ value: DocumentEntityType; label: string }> = [
  { value: 'waybill', label: 'Waybill / Trip Log' },
  { value: 'daily_delivery', label: 'Daily Delivery Log' },
  { value: 'client_invoice', label: 'Client Invoice' },
  { value: 'subcontractor_invoice', label: 'Payment Certificate / Vendor Bill' },
  { value: 'facility', label: 'Health Facility / Rate Card' },
  { value: 'water_source', label: 'Water Source Quality' },
  { value: 'beneficiary_receipt', label: 'Beneficiary Receipt' },
  { value: 'payment', label: 'Payment / Wallet Receipt' },
  { value: 'general', label: 'General Evidence' },
];

export const EvidenceVaultPanel: React.FC<EvidenceVaultPanelProps> = ({
  role,
  tenantSlug,
  boundClientId,
  boundSubcontractorId,
  boundSourceId,
  boundBeneficiaryId,
}) => {
  const { t, locale, dir } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const [ui, dispatch] = useReducer(reduceVaultUiState, undefined, () =>
    createInitialVaultUiState(),
  );
  const [docs, setDocs] = useState<VaultDocument[]>([]);
  const [loading, setLoading] = useState(false);
  const [historyDoc, setHistoryDoc] = useState<VaultDocument | null>(null);

  const allowedDocTypes = ROLE_UPLOADABLE_DOC_TYPES[role] ?? ['other'];
  const isAdmin = role === 'vendor_admin';
  const canVerify =
    role === 'vendor_admin' || role === 'client_portal' || role === 'beneficiary_portal';

  const allowedEntityOptions = useMemo(() => {
    if (role === 'vendor_admin') return ENTITY_OPTIONS;
    if (role === 'client_portal') {
      return ENTITY_OPTIONS.filter((o) =>
        ['waybill', 'daily_delivery', 'client_invoice', 'facility', 'beneficiary_receipt', 'general'].includes(o.value),
      );
    }
    if (role === 'subcontractor_portal') {
      return ENTITY_OPTIONS.filter((o) =>
        ['waybill', 'daily_delivery', 'subcontractor_invoice', 'general'].includes(o.value),
      );
    }
    if (role === 'beneficiary_portal') {
      return ENTITY_OPTIONS.filter((o) =>
        ['beneficiary_receipt', 'waybill', 'daily_delivery', 'general'].includes(o.value),
      );
    }
    return ENTITY_OPTIONS.filter((o) =>
      ['water_source', 'waybill', 'daily_delivery', 'general'].includes(o.value),
    );
  }, [role]);

  // Form inputs
  const [uploadEntityType, setUploadEntityType] = useState<DocumentEntityType>(
    allowedEntityOptions[0]?.value ?? 'general',
  );
  const [uploadEntityId, setUploadEntityId] = useState('general');
  const [uploadDocType, setUploadDocType] = useState<DocumentDocType>(allowedDocTypes[0]);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [adminOverride, setAdminOverride] = useState(false);

  const fetchVault = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (ui.entityFilter !== 'all') qs.set('entity_type', ui.entityFilter);
      if (ui.docTypeFilter !== 'all') qs.set('doc_type', ui.docTypeFilter);
      if (ui.statusFilter !== 'all') qs.set('verification_status', ui.statusFilter);
      if (ui.showDeleted && isAdmin) qs.set('include_deleted', 'true');
      const res = await fetch(`/api/documents?${qs.toString()}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { detail?: string };
        throw new Error(errBody.detail || `HTTP ${res.status}`);
      }
      const data = (await res.json()) as { documents?: VaultDocument[] };
      setDocs(data.documents ?? []);
    } catch (err) {
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Could not load documents',
        tone: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, [ui.entityFilter, ui.docTypeFilter, ui.statusFilter, ui.showDeleted, isAdmin]);

  useEffect(() => {
    void fetchVault();
  }, [fetchVault]);

  // Global Escape dismiss (strictly locked while a mutation is in-flight)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (ui.isMutating) return;
        if (ui.activeModal !== null || ui.bannerText !== null) {
          e.preventDefault();
          dispatch({ type: 'ESCAPE_PRESSED' });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [ui.isMutating, ui.activeModal, ui.bannerText]);

  const filteredDocs = useMemo(() => {
    const q = ui.searchQuery.trim().toLowerCase();
    if (!q) return docs;
    return docs.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.file_name.toLowerCase().includes(q) ||
        d.entity_id.toLowerCase().includes(q) ||
        d.doc_type.toLowerCase().includes(q) ||
        d.sha256_hash.toLowerCase().includes(q),
    );
  }, [docs, ui.searchQuery]);

  const stats = useMemo(() => {
    const active = docs.filter((d) => !d.deleted_at);
    return {
      total: active.length,
      verified: active.filter((d) => d.verification_status === 'verified').length,
      pending: active.filter((d) => d.verification_status === 'pending').length,
      rejected: active.filter((d) => d.verification_status === 'rejected').length,
    };
  }, [docs]);

  const activeDoc = useMemo(() => {
    const modal = ui.activeModal;
    if (!modal || modal.kind === 'upload') return null;
    return docs.find((d) => d.id === modal.docId) ?? null;
  }, [ui.activeModal, docs]);

  async function handleUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!uploadFile) return;
    dispatch({ type: 'SET_MUTATING', mutating: true });
    try {
      const fd = new FormData();
      fd.append('entity_type', uploadEntityType);
      fd.append('entity_id', uploadEntityId.trim() || 'general');
      fd.append('doc_type', uploadDocType);
      fd.append('title', uploadTitle.trim() || uploadFile.name);
      if (boundClientId) fd.append('owner_client_id', boundClientId);
      if (boundSubcontractorId) fd.append('owner_subcontractor_id', boundSubcontractorId);
      if (boundSourceId) fd.append('owner_source_id', boundSourceId);
      if (boundBeneficiaryId) fd.append('owner_beneficiary_id', String(boundBeneficiaryId));
      fd.append('file', uploadFile);

      const resData = await runWithFeedback(
        async () => {
          const url = '/api/documents/upload';
          const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey(`${url}:${uploadEntityType}:${uploadEntityId}`),
            },
            body: fd,
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as {
              detail?: string;
              request_id?: string;
            };
            const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
            throw new Error(formatApiError(res.status, errBody.detail, reqId));
          }
          return (await res.json()) as { deduplicated?: boolean };
        },
        {
          label: t('vault.uploading'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('feedback.success'),
        },
      );
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({ type: 'DISMISS_MODAL' });
      setUploadTitle('');
      setUploadFile(null);
      if (resData.deduplicated) {
        dispatch({ type: 'SET_BANNER', text: t('vault.dedupNotice'), tone: 'info' });
      }
      await fetchVault();
    } catch (err) {
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Upload failed',
        tone: 'error',
      });
    }
  }

  async function handleVerify(doc: VaultDocument, status: 'verified' | 'rejected', reason?: string) {
    dispatch({ type: 'SET_MUTATING', mutating: true });
    try {
      await runWithFeedback(
        async () => {
          const url = `/api/documents/${doc.id}/verify`;
          const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey(`${url}:${status}`),
            },
            body: JSON.stringify({ status, rejection_reason: reason }),
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as {
              detail?: string;
              request_id?: string;
            };
            const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
            throw new Error(formatApiError(res.status, errBody.detail, reqId));
          }
        },
        {
          label: t('vault.verifying'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: status === 'verified' ? t('vault.verify') : t('vault.reject'),
        },
      );
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({ type: 'DISMISS_MODAL' });
      setActionReason('');
      await fetchVault();
    } catch (err) {
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Verification failed',
        tone: 'error',
      });
    }
  }

  async function handleReplace(e: React.FormEvent) {
    e.preventDefault();
    if (!activeDoc || !uploadFile) return;
    dispatch({ type: 'SET_MUTATING', mutating: true });
    try {
      const fd = new FormData();
      fd.append('reason', actionReason.trim());
      if (uploadTitle.trim()) fd.append('title', uploadTitle.trim());
      fd.append('file', uploadFile);
      await runWithFeedback(
        async () => {
          const url = `/api/documents/${activeDoc.id}/replace`;
          const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey(url),
            },
            body: fd,
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as {
              detail?: string;
              request_id?: string;
            };
            const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
            throw new Error(formatApiError(res.status, errBody.detail, reqId));
          }
        },
        {
          label: t('vault.replacing'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('vault.replace'),
        },
      );
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({ type: 'DISMISS_MODAL' });
      setActionReason('');
      setUploadFile(null);
      await fetchVault();
    } catch (err) {
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Replacement failed',
        tone: 'error',
      });
    }
  }

  async function handleSoftDelete() {
    if (!activeDoc) return;
    dispatch({ type: 'SET_MUTATING', mutating: true });
    try {
      await runWithFeedback(
        async () => {
          const res = await fetch(`/api/documents/${activeDoc.id}/delete`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({ reason: actionReason.trim(), admin_override: adminOverride }),
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as {
              detail?: string;
              request_id?: string;
            };
            const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
            throw new Error(formatApiError(res.status, errBody.detail, reqId));
          }
        },
        {
          label: t('feedback.deleting'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('vault.delete'),
        },
      );
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({ type: 'DISMISS_MODAL' });
      setActionReason('');
      setAdminOverride(false);
      await fetchVault();
    } catch (err) {
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Soft-delete failed',
        tone: 'error',
      });
    }
  }

  async function handleRestore(doc: VaultDocument) {
    dispatch({ type: 'SET_MUTATING', mutating: true });
    try {
      await runWithFeedback(
        async () => {
          const res = await fetch(`/api/documents/${doc.id}/restore`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
          });
          if (!res.ok) {
            const errBody = (await res.json().catch(() => ({}))) as { detail?: string };
            throw new Error(formatApiError(res.status, errBody.detail));
          }
        },
        {
          label: t('feedback.restoring'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('vault.restore'),
        },
      );
      dispatch({ type: 'SET_MUTATING', mutating: false });
      await fetchVault();
    } catch (err) {
      dispatch({ type: 'SET_MUTATING', mutating: false });
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Restore failed',
        tone: 'error',
      });
    }
  }

  async function handleExportBundle() {
    dispatch({ type: 'SET_MUTATING', mutating: true });
    try {
      await runWithFeedback(
        async () => {
          const qs = new URLSearchParams();
          if (ui.entityFilter !== 'all') qs.set('entity_type', ui.entityFilter);
          if (ui.docTypeFilter !== 'all') qs.set('doc_type', ui.docTypeFilter);
          const res = await fetch(`/api/documents/bundle?${qs.toString()}`, {
            credentials: 'include',
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${tenantSlug || 'wts'}-evidence-bundle.zip`;
          a.click();
          URL.revokeObjectURL(url);
        },
        {
          label: t('vault.bundling'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('vault.bundleZip'),
        },
      );
    } catch (err) {
      dispatch({
        type: 'SET_BANNER',
        text: err instanceof Error ? err.message : 'Bundle export failed',
        tone: 'error',
      });
    } finally {
      dispatch({ type: 'SET_MUTATING', mutating: false });
    }
  }

  return (
    <div dir={dir} className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1 text-start">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <FolderLock className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
            <span className="dir-ltr">{role}</span>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {sanitizeBidiText(t('vault.title'))}
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl">
            {sanitizeBidiText(t('vault.subtitle'))}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchVault()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#0F172A] hover:bg-slate-800 border border-slate-700 rounded-md text-slate-200"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            disabled={ui.isMutating}
            onClick={() => void handleExportBundle()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#0F172A] hover:bg-slate-800 border border-slate-700 rounded-md text-slate-200"
          >
            <Archive className="w-3.5 h-3.5 text-sky-400" />
            {t('vault.bundleZip')}
          </button>
          <button
            type="button"
            disabled={ui.isMutating}
            onClick={() => {
              setUploadTitle('');
              setUploadFile(null);
              dispatch({ type: 'OPEN_MODAL', modal: { kind: 'upload' } });
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white rounded-md"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Upload className="w-3.5 h-3.5" />
            {t('vault.upload')}
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <section className="grid grid-cols-2 lg:grid-cols-4 border border-slate-800 rounded-lg bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-slate-800">
        <div className="p-4">
          <div className="text-xs text-slate-400">Active Documents</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
            {stats.total}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Verified Evidence</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-emerald-400 tabular-nums" dir="ltr">
            {stats.verified}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Pending Verification</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-amber-300 tabular-nums" dir="ltr">
            {stats.pending}
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-400">Rejected / Action Needed</div>
          <div className="mt-1 text-2xl font-semibold font-mono text-red-400 tabular-nums" dir="ltr">
            {stats.rejected}
          </div>
        </div>
      </section>

      {/* Banner */}
      {ui.bannerText && (
        <div
          role={ui.bannerTone === 'error' ? 'alert' : 'status'}
          className={`rounded-lg border px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${
            ui.bannerTone === 'error'
              ? 'border-red-800/70 bg-red-950/35 text-red-200'
              : 'border-sky-800/70 bg-sky-950/30 text-sky-200'
          }`}
        >
          <span>{sanitizeBidiText(ui.bannerText)}</span>
          <button
            type="button"
            onClick={() => dispatch({ type: 'SET_BANNER', text: null })}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-current/30 text-[11px]"
          >
            <X className="w-3 h-3" />
            {t('vault.dismiss')}
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute start-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={ui.searchQuery}
            onChange={(e) => dispatch({ type: 'SET_SEARCH', query: e.target.value })}
            placeholder="Search title, file name, entity ID, SHA-256..."
            className="w-full ps-8 pe-3 py-1.5 rounded-md bg-[#0F172A] border border-slate-700 text-slate-100"
          />
        </div>
        <select
          aria-label="Filter by entity type"
          value={ui.entityFilter}
          onChange={(e) => dispatch({ type: 'SET_ENTITY_FILTER', entityType: e.target.value })}
          className="px-2.5 py-1.5 rounded-md bg-[#0F172A] border border-slate-700 text-slate-200"
        >
          <option value="all">All Modules</option>
          {allowedEntityOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by document type"
          value={ui.docTypeFilter}
          onChange={(e) => dispatch({ type: 'SET_DOC_TYPE_FILTER', docType: e.target.value })}
          className="px-2.5 py-1.5 rounded-md bg-[#0F172A] border border-slate-700 text-slate-200"
        >
          <option value="all">All Doc Types</option>
          {allowedDocTypes.map((dt) => (
            <option key={dt} value={dt}>
              {locale === 'ar' ? DOC_TYPE_LABELS[dt].ar : DOC_TYPE_LABELS[dt].en}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by verification status"
          value={ui.statusFilter}
          onChange={(e) => dispatch({ type: 'SET_STATUS_FILTER', status: e.target.value })}
          className="px-2.5 py-1.5 rounded-md bg-[#0F172A] border border-slate-700 text-slate-200"
        >
          <option value="all">All Statuses</option>
          <option value="pending">Pending</option>
          <option value="verified">Verified</option>
          <option value="rejected">Rejected</option>
        </select>
        {isAdmin && (
          <button
            type="button"
            aria-pressed={ui.showDeleted}
            onClick={() => dispatch({ type: 'TOGGLE_SHOW_DELETED' })}
            className={`px-2.5 py-1.5 rounded-md border text-xs ${
              ui.showDeleted
                ? 'border-amber-600/80 bg-amber-950/60 text-amber-200'
                : 'border-slate-700 bg-[#0F172A] text-slate-300'
            }`}
          >
            {t('vault.showDeleted')}
          </button>
        )}
      </div>

      {/* Vault Table */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-3">Title / File</th>
                <th className="py-2.5 px-3">Doc Type</th>
                <th className="py-2.5 px-3">Linked Entity</th>
                <th className="py-2.5 px-3">Version &amp; SHA-256</th>
                <th className="py-2.5 px-3">Verification</th>
                <th className="py-2.5 px-3 text-right">{t('rowActions.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredDocs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 px-4 text-center text-slate-400">
                    {sanitizeBidiText(t('vault.empty'))}
                  </td>
                </tr>
              ) : (
                filteredDocs.map((doc) => {
                  const isDel = Boolean(doc.deleted_at);
                  return (
                    <tr key={doc.id} className={`hover:bg-slate-800/35 ${isDel ? 'opacity-60' : ''}`}>
                      <td className="py-2.5 px-3">
                        <div className={`font-medium text-slate-100 ${isDel ? 'line-through' : ''}`}>
                          {doc.title}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400" dir="ltr">
                          {doc.file_name} · {formatFileSize(doc.file_size_bytes)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-200 whitespace-nowrap">
                        {locale === 'ar' ? DOC_TYPE_LABELS[doc.doc_type]?.ar : DOC_TYPE_LABELS[doc.doc_type]?.en}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-300 whitespace-nowrap" dir="ltr">
                        {doc.entity_type} #{doc.entity_id}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-400 whitespace-nowrap" dir="ltr">
                        v{doc.version} · {doc.sha256_hash.slice(0, 10)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-medium ${
                            doc.verification_status === 'verified'
                              ? 'border-emerald-700/70 bg-emerald-950/50 text-emerald-300'
                              : doc.verification_status === 'rejected'
                                ? 'border-red-800/70 bg-red-950/40 text-red-300'
                                : 'border-amber-700/70 bg-amber-950/40 text-amber-200'
                          }`}
                        >
                          {doc.verification_status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              dispatch({ type: 'OPEN_MODAL', modal: { kind: 'preview', docId: doc.id } })
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 text-[11px]"
                          >
                            <Eye className="w-3 h-3" />
                            {t('vault.preview')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setHistoryDoc(doc)}
                            title={t('ops.auditDrawer.title')}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800 text-[11px]"
                          >
                            <History className="w-3 h-3" />
                            {t('rowActions.history')}
                          </button>
                          <a
                            href={`/api/documents/${doc.id}/download`}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 text-[11px]"
                          >
                            <Download className="w-3 h-3" />
                          </a>
                          {!isDel ? (
                            <>
                              {canVerify && doc.verification_status !== 'verified' && (
                                <button
                                  type="button"
                                  onClick={() => void handleVerify(doc, 'verified')}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-emerald-700/70 bg-emerald-950/50 text-emerald-200 text-[11px]"
                                >
                                  <CheckCircle2 className="w-3 h-3" />
                                  {t('vault.verify')}
                                </button>
                              )}
                              {canVerify && doc.verification_status !== 'rejected' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActionReason('');
                                    dispatch({
                                      type: 'OPEN_MODAL',
                                      modal: { kind: 'verify', docId: doc.id, mode: 'rejected' },
                                    });
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-700/70 bg-amber-950/50 text-amber-200 text-[11px]"
                                >
                                  <XCircle className="w-3 h-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setActionReason('');
                                  setUploadTitle(doc.title);
                                  setUploadFile(null);
                                  dispatch({ type: 'OPEN_MODAL', modal: { kind: 'replace', docId: doc.id } });
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 text-[11px]"
                              >
                                <FileEdit className="w-3 h-3" />
                                {t('vault.replace')}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setActionReason('');
                                  setAdminOverride(false);
                                  dispatch({ type: 'OPEN_MODAL', modal: { kind: 'delete', docId: doc.id } });
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-800/70 bg-red-950/40 text-red-200 text-[11px]"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </>
                          ) : (
                            isAdmin && (
                              <button
                                type="button"
                                onClick={() => void handleRestore(doc)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-emerald-700/70 bg-emerald-950/60 text-emerald-200 text-[11px]"
                              >
                                <RotateCcw className="w-3 h-3" />
                                {t('vault.restore')}
                              </button>
                            )
                          )}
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

      {/* Upload Modal */}
      {ui.activeModal?.kind === 'upload' && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={handleUpload} className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-slate-100">{t('vault.upload')}</h3>
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Module / Entity Type</span>
                <select
                  value={uploadEntityType}
                  onChange={(e) => setUploadEntityType(e.target.value as DocumentEntityType)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {allowedEntityOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Record / Reference ID</span>
                <input
                  type="text"
                  value={uploadEntityId}
                  onChange={(e) => setUploadEntityId(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Document Type</span>
                <select
                  value={uploadDocType}
                  onChange={(e) => setUploadDocType(e.target.value as DocumentDocType)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {allowedDocTypes.map((dt) => (
                    <option key={dt} value={dt}>
                      {locale === 'ar' ? DOC_TYPE_LABELS[dt].ar : DOC_TYPE_LABELS[dt].en}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Title</span>
                <input
                  type="text"
                  value={uploadTitle}
                  onChange={(e) => setUploadTitle(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">File (PDF, PNG, JPEG, WEBP, CSV, XLSX · max 15 MB)</span>
              <input
                type="file"
                required
                accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.txt"
                onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-200"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button type="submit" disabled={ui.isMutating || !uploadFile} className="px-4 py-1.5 rounded font-semibold text-white disabled:opacity-50" style={{ backgroundColor: 'var(--brand-primary)' }}>
                {t('vault.save')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Preview Modal */}
      {ui.activeModal?.kind === 'preview' && activeDoc && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 text-xs max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-2 border-b border-slate-800 pb-2.5">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">{activeDoc.title}</h3>
                <div className="font-mono text-slate-400" dir="ltr">
                  {activeDoc.file_name} · v{activeDoc.version} · SHA-256 {activeDoc.sha256_hash}
                </div>
              </div>
              <button type="button" onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            {activeDoc.mime_type.startsWith('image/') && (
              <img
                src={`/api/documents/${activeDoc.id}/download?inline=true`}
                alt={activeDoc.title}
                className="max-h-96 mx-auto rounded border border-slate-800"
              />
            )}
            {activeDoc.mime_type === 'application/pdf' && (
              <iframe
                title={activeDoc.title}
                src={`/api/documents/${activeDoc.id}/download?inline=true`}
                className="w-full h-96 rounded border border-slate-800 bg-[#0B1120]"
              />
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <a href={`/api/documents/${activeDoc.id}/download`} className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-slate-700 bg-slate-900 text-slate-200">
                <Download className="w-3.5 h-3.5" />
                {t('vault.download')}
              </a>
              <button type="button" onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.dismiss')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Replace Modal */}
      {ui.activeModal?.kind === 'replace' && activeDoc && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={handleReplace} className="w-full max-w-md rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-slate-100">
                {t('vault.replace')} (v{activeDoc.version} → v{activeDoc.version + 1})
              </h3>
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{t('vault.reasonLabel')} *</span>
              <input
                type="text"
                required
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-slate-400">Replacement File *</span>
              <input
                type="file"
                required
                accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.txt"
                onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-200"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button type="submit" disabled={ui.isMutating || !uploadFile || actionReason.trim().length < 3} className="px-4 py-1.5 rounded font-semibold text-white disabled:opacity-50" style={{ backgroundColor: 'var(--brand-primary)' }}>
                {t('vault.replace')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Reject Modal */}
      {ui.activeModal?.kind === 'verify' && activeDoc && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-800/70 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-amber-200">{t('vault.reject')} — {activeDoc.title}</h3>
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{t('vault.reasonLabel')} *</span>
              <input
                type="text"
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button
                type="button"
                disabled={ui.isMutating || actionReason.trim().length < 3}
                onClick={() => void handleVerify(activeDoc, 'rejected', actionReason.trim())}
                className="px-4 py-1.5 rounded font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50"
              >
                {t('vault.reject')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Soft Delete Modal */}
      {ui.activeModal?.kind === 'delete' && activeDoc && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-red-800/70 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-red-200">{t('vault.delete')} — {activeDoc.title}</h3>
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{t('vault.reasonLabel')}</span>
              <input
                type="text"
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            {isAdmin && (
              <label className="flex items-center gap-2 text-amber-200">
                <input
                  type="checkbox"
                  checked={adminOverride}
                  onChange={(e) => setAdminOverride(e.target.checked)}
                />
                {t('vault.adminOverride')}
              </label>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={ui.isMutating} onClick={() => dispatch({ type: 'DISMISS_MODAL' })} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button
                type="button"
                disabled={ui.isMutating}
                onClick={() => void handleSoftDelete()}
                className="px-4 py-1.5 rounded font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50"
              >
                {t('vault.delete')}
              </button>
            </div>
          </div>
        </div>
      )}
      {historyDoc && (
        <AuditDiffDrawer
          open={Boolean(historyDoc)}
          entityType="document"
          entityId={historyDoc.id}
          entityTitle={`${historyDoc.title} (v${historyDoc.version})`}
          onClose={() => setHistoryDoc(null)}
        />
      )}
    </div>
  );
};
