import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileEdit,
  History,
  Paperclip,
  RotateCcw,
  ShieldCheck,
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
  evaluateEvidenceCompleteness,
  formatFileSize,
} from '../utils/evidenceVaultState';
import { AuditDiffDrawer } from './ui/RowAuditActionModals';

export interface AttachmentChipBarProps {
  entityType: DocumentEntityType;
  entityId: string;
  role: WtsPortalRole;
  defaultDocType?: DocumentDocType;
  requirePod?: boolean;
  requireFrc?: boolean;
  frcOutOfSpecCount?: number;
  missingPodRecordCount?: number;
  ownerClientId?: string;
  ownerSubcontractorId?: string;
  ownerSourceId?: string;
  ownerBeneficiaryId?: string;
  compact?: boolean;
  onDocumentsChanged?: (docs: VaultDocument[]) => void;
}

export const AttachmentChipBar: React.FC<AttachmentChipBarProps> = ({
  entityType,
  entityId,
  role,
  defaultDocType,
  requirePod = false,
  requireFrc = false,
  frcOutOfSpecCount = 0,
  missingPodRecordCount = 0,
  ownerClientId,
  ownerSubcontractorId,
  ownerSourceId,
  ownerBeneficiaryId,
  compact = false,
  onDocumentsChanged,
}) => {
  const { t, locale, dir } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const [docs, setDocs] = useState<VaultDocument[]>([]);
  const [loading, setLoading] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  // Modal state
  const [uploadOpen, setUploadOpen] = useState(false);
  const [selectedDoc, setSelectedDoc] = useState<VaultDocument | null>(null);
  const [replaceTarget, setReplaceTarget] = useState<VaultDocument | null>(null);
  const [rejectTarget, setRejectTarget] = useState<VaultDocument | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultDocument | null>(null);
  const [historyDoc, setHistoryDoc] = useState<VaultDocument | null>(null);

  const allowedDocTypes = ROLE_UPLOADABLE_DOC_TYPES[role] ?? ['other'];
  const initialDocType: DocumentDocType =
    defaultDocType && allowedDocTypes.includes(defaultDocType)
      ? defaultDocType
      : allowedDocTypes[0];

  // Form states
  const [docType, setDocType] = useState<DocumentDocType>(initialDocType);
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [reason, setReason] = useState('');
  const [adminOverride, setAdminOverride] = useState(false);

  const canVerify =
    role === 'vendor_admin' || role === 'client_portal' || role === 'beneficiary_portal';
  const isAdmin = role === 'vendor_admin';

  const fetchDocs = useCallback(async () => {
    if (!entityId) return;
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        entity_type: entityType,
        entity_id: String(entityId),
        include_deleted: showDeleted && isAdmin ? 'true' : 'false',
      });
      const res = await fetch(`/api/documents?${qs.toString()}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const body = (await res.json()) as { documents?: VaultDocument[] };
      const list = body.documents ?? [];
      setDocs(list);
      onDocumentsChanged?.(list);
    } catch {
      // Offline/local preview degrades cleanly without blocking parent row
    } finally {
      setLoading(false);
    }
  }, [entityType, entityId, showDeleted, isAdmin, onDocumentsChanged]);

  useEffect(() => {
    void fetchDocs();
  }, [fetchDocs]);

  // Escape dismisses open modal/drawer when no mutation is actively in-flight
  useEffect(() => {
    const hasOpen = Boolean(uploadOpen || selectedDoc || replaceTarget || rejectTarget || deleteTarget);
    if (!hasOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isMutating) {
        e.preventDefault();
        setUploadOpen(false);
        setSelectedDoc(null);
        setReplaceTarget(null);
        setRejectTarget(null);
        setDeleteTarget(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [uploadOpen, selectedDoc, replaceTarget, rejectTarget, deleteTarget, isMutating]);

  const completeness = useMemo(
    () =>
      evaluateEvidenceCompleteness(docs, {
        requirePod,
        requireFrc,
        frcOutOfSpecCount,
        missingPodRecordCount,
      }),
    [docs, requirePod, requireFrc, frcOutOfSpecCount, missingPodRecordCount],
  );

  async function handleUploadSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) {
      setErrorNotice('Select a PDF, image, CSV, or XLSX file to attach');
      return;
    }
    setErrorNotice(null);
    setStatusNotice(null);
    setIsMutating(true);
    try {
      const fd = new FormData();
      fd.append('entity_type', entityType);
      fd.append('entity_id', String(entityId));
      fd.append('doc_type', docType);
      fd.append('title', title.trim() || file.name);
      if (ownerClientId) fd.append('owner_client_id', ownerClientId);
      if (ownerSubcontractorId) fd.append('owner_subcontractor_id', ownerSubcontractorId);
      if (ownerSourceId) fd.append('owner_source_id', ownerSourceId);
      if (ownerBeneficiaryId) fd.append('owner_beneficiary_id', ownerBeneficiaryId);
      fd.append('file', file);

      const data = await runWithFeedback(
        async () => {
          const url = '/api/documents/upload';
          const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey(`${url}:${entityType}:${entityId}`),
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
          return (await res.json()) as { deduplicated?: boolean; document?: VaultDocument };
        },
        {
          label: t('vault.uploading'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('feedback.success'),
        },
      );
      setUploadOpen(false);
      setTitle('');
      setFile(null);
      if (data.deduplicated) {
        setStatusNotice(sanitizeBidiText(t('vault.dedupNotice')));
      }
      await fetchDocs();
    } catch (err) {
      setErrorNotice(sanitizeBidiText(err instanceof Error ? err.message : 'Upload failed'));
    } finally {
      setIsMutating(false);
    }
  }

  async function handleVerify(doc: VaultDocument, status: 'verified' | 'rejected', rejReason?: string) {
    setErrorNotice(null);
    setIsMutating(true);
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
            body: JSON.stringify({ status, rejection_reason: rejReason }),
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
      setRejectTarget(null);
      setReason('');
      setSelectedDoc(null);
      await fetchDocs();
    } catch (err) {
      setErrorNotice(sanitizeBidiText(err instanceof Error ? err.message : 'Verification failed'));
    } finally {
      setIsMutating(false);
    }
  }

  async function handleReplaceSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!replaceTarget || !file) {
      setErrorNotice('Select a replacement file');
      return;
    }
    if (reason.trim().length < 3) {
      setErrorNotice('Enter an amendment/replacement reason (min 3 characters)');
      return;
    }
    setErrorNotice(null);
    setIsMutating(true);
    try {
      const fd = new FormData();
      fd.append('reason', reason.trim());
      if (title.trim()) fd.append('title', title.trim());
      fd.append('file', file);
      await runWithFeedback(
        async () => {
          const url = `/api/documents/${replaceTarget.id}/replace`;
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
      setReplaceTarget(null);
      setSelectedDoc(null);
      setFile(null);
      setReason('');
      setTitle('');
      await fetchDocs();
    } catch (err) {
      setErrorNotice(sanitizeBidiText(err instanceof Error ? err.message : 'Replacement failed'));
    } finally {
      setIsMutating(false);
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget) return;
    setErrorNotice(null);
    setIsMutating(true);
    try {
      await runWithFeedback(
        async () => {
          const res = await fetch(`/api/documents/${deleteTarget.id}/delete`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({ reason: reason.trim(), admin_override: adminOverride }),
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
      setDeleteTarget(null);
      setSelectedDoc(null);
      setReason('');
      setAdminOverride(false);
      await fetchDocs();
    } catch (err) {
      setErrorNotice(sanitizeBidiText(err instanceof Error ? err.message : 'Soft-delete failed'));
    } finally {
      setIsMutating(false);
    }
  }

  async function handleRestore(doc: VaultDocument) {
    setErrorNotice(null);
    setIsMutating(true);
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
            const errBody = (await res.json().catch(() => ({}))) as {
              detail?: string;
              request_id?: string;
            };
            const reqId = res.headers.get('x-request-id') || errBody.request_id || undefined;
            throw new Error(formatApiError(res.status, errBody.detail, reqId));
          }
        },
        {
          label: t('feedback.restoring'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: t('vault.restore'),
        },
      );
      setSelectedDoc(null);
      await fetchDocs();
    } catch (err) {
      setErrorNotice(sanitizeBidiText(err instanceof Error ? err.message : 'Restore failed'));
    } finally {
      setIsMutating(false);
    }
  }

  const warningBadges = completeness.warningCodes.map((code) => {
    if (code === 'missing_pod') return sanitizeBidiText(t('vault.missingPod'));
    if (code === 'pending_pod') return sanitizeBidiText(t('vault.pendingPod'));
    if (code === 'missing_frc') return sanitizeBidiText(t('vault.missingFrc'));
    return sanitizeBidiText(t('vault.frcOutOfSpec'));
  });

  return (
    <div dir={dir} className={`flex flex-wrap items-center gap-1.5 ${compact ? 'text-[11px]' : 'text-xs'}`}>
      {/* Completeness Warning Badges */}
      {(requirePod || requireFrc || frcOutOfSpecCount > 0) &&
        (warningBadges.length > 0 ? (
          warningBadges.map((label) => (
            <span
              key={label}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-700/70 bg-amber-950/45 text-amber-200 font-medium"
            >
              <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
              {label}
            </span>
          ))
        ) : (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-emerald-800/70 bg-emerald-950/45 text-emerald-300 font-medium">
            <ShieldCheck className="w-3 h-3 shrink-0" aria-hidden="true" />
            {sanitizeBidiText(t('vault.complete'))}
          </span>
        ))}

      {/* Existing Document Chips */}
      {docs.map((doc) => {
        const isDel = Boolean(doc.deleted_at);
        const statusCls =
          doc.verification_status === 'verified'
            ? 'border-emerald-700/70 bg-emerald-950/40 text-emerald-200'
            : doc.verification_status === 'rejected'
              ? 'border-red-800/70 bg-red-950/40 text-red-200'
              : 'border-slate-700 bg-slate-900 text-slate-200';
        return (
          <button
            key={doc.id}
            type="button"
            onClick={() => {
              setErrorNotice(null);
              setSelectedDoc(doc);
            }}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border hover:border-sky-500/80 transition-colors ${statusCls} ${
              isDel ? 'opacity-55 line-through' : ''
            }`}
            title={`${doc.title} · v${doc.version} · ${doc.verification_status}`}
          >
            <Paperclip className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="max-w-[120px] truncate">{doc.title}</span>
            <span className="font-mono text-[10px] opacity-80" dir="ltr">
              v{doc.version}
            </span>
          </button>
        );
      })}

      {/* Attach Button */}
      <button
        type="button"
        onClick={() => {
          setErrorNotice(null);
          setDocType(initialDocType);
          setTitle('');
          setFile(null);
          setUploadOpen(true);
        }}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-sky-800/70 bg-sky-950/50 hover:bg-sky-900/60 text-sky-200 font-medium"
      >
        <Upload className="w-3 h-3" aria-hidden="true" />
        {t('vault.upload')}
        {loading ? '…' : ''}
      </button>

      {isAdmin && (
        <button
          type="button"
          onClick={() => setShowDeleted((v) => !v)}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] ${
            showDeleted
              ? 'border-amber-700/70 bg-amber-950/50 text-amber-200'
              : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
          }`}
        >
          {t('vault.showDeleted')}
        </button>
      )}

      {statusNotice && (
        <span className="inline-flex items-center gap-1 text-[11px] text-sky-300">
          {statusNotice}
          <button type="button" onClick={() => setStatusNotice(null)} aria-label={t('vault.dismiss')}>
            <X className="w-3 h-3" />
          </button>
        </span>
      )}

      {/* Upload Modal */}
      {uploadOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('vault.upload')}
          className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleUploadSubmit}
            className="w-full max-w-md rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 shadow-2xl text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-slate-100">{t('vault.upload')}</h3>
              <button
                type="button"
                disabled={isMutating}
                onClick={() => setUploadOpen(false)}
                aria-label={t('vault.dismiss')}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="text-slate-400">Document Type</span>
                <select
                  value={docType}
                  disabled={isMutating}
                  onChange={(e) => setDocType(e.target.value as DocumentDocType)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  {allowedDocTypes.map((dt) => (
                    <option key={dt} value={dt}>
                      {locale === 'ar' ? DOC_TYPE_LABELS[dt].ar : DOC_TYPE_LABELS[dt].en}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-slate-400">Title</span>
                <input
                  type="text"
                  disabled={isMutating}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Signed POD Waybill WB-26-0214"
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-400">File (PDF, PNG, JPEG, WEBP, CSV, XLSX · max 15 MB)</span>
                <input
                  type="file"
                  disabled={isMutating}
                  accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.txt"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-200 file:me-3 file:px-2.5 file:py-1 file:rounded file:border-0 file:bg-slate-800 file:text-slate-100"
                />
              </label>
            </div>

            {errorNotice && (
              <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-red-200">
                {errorNotice}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={isMutating}
                onClick={() => setUploadOpen(false)}
                className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
              >
                {t('vault.cancel')}
              </button>
              <button
                type="submit"
                disabled={isMutating || !file}
                className="px-4 py-1.5 rounded font-semibold text-white disabled:opacity-50"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {t('vault.save')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Selected Document Preview & Action Drawer */}
      {selectedDoc && !replaceTarget && !rejectTarget && !deleteTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={selectedDoc.title}
          className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-2xl rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto text-xs">
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="space-y-0.5">
                <h3 className="text-sm font-semibold text-slate-100">{selectedDoc.title}</h3>
                <div className="text-slate-400 font-mono" dir="ltr">
                  {selectedDoc.file_name} · v{selectedDoc.version} · {formatFileSize(selectedDoc.file_size_bytes)} · SHA256 {selectedDoc.sha256_hash.slice(0, 12)}
                </div>
              </div>
              <button
                type="button"
                disabled={isMutating}
                onClick={() => setSelectedDoc(null)}
                aria-label={t('vault.dismiss')}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Inline Preview for Images & PDFs */}
            {selectedDoc.mime_type.startsWith('image/') && (
              <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-2 flex justify-center">
                <img
                  src={`/api/documents/${selectedDoc.id}/download?inline=true`}
                  alt={selectedDoc.title}
                  className="max-h-72 object-contain rounded"
                />
              </div>
            )}
            {selectedDoc.mime_type === 'application/pdf' && (
              <iframe
                title={selectedDoc.title}
                src={`/api/documents/${selectedDoc.id}/download?inline=true`}
                className="w-full h-72 rounded-lg border border-slate-800 bg-[#0B1120]"
              />
            )}

            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                Status: {selectedDoc.verification_status}
              </span>
              {selectedDoc.verified_by && (
                <span className="text-slate-400">By: {selectedDoc.verified_by}</span>
              )}
              {selectedDoc.rejection_reason && (
                <span className="text-red-300">Reason: {sanitizeBidiText(selectedDoc.rejection_reason)}</span>
              )}
              {selectedDoc.deleted_at && (
                <span className="text-amber-300">
                  Archived: {sanitizeBidiText(selectedDoc.delete_reason || 'Soft-deleted')}
                </span>
              )}
            </div>

            {errorNotice && (
              <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-red-200">
                {errorNotice}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-800">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setHistoryDoc(selectedDoc)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200"
                >
                  <History className="w-3.5 h-3.5" />
                  {t('rowActions.history')}
                </button>
                <a
                  href={`/api/documents/${selectedDoc.id}/download`}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t('vault.download')}
                </a>
                {!selectedDoc.deleted_at && (
                  <>
                    {canVerify && selectedDoc.verification_status !== 'verified' && (
                      <button
                        type="button"
                        disabled={isMutating}
                        onClick={() => void handleVerify(selectedDoc, 'verified')}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-700/70 bg-emerald-950/50 text-emerald-200 hover:bg-emerald-900/50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {t('vault.verify')}
                      </button>
                    )}
                    {canVerify && selectedDoc.verification_status !== 'rejected' && (
                      <button
                        type="button"
                        disabled={isMutating}
                        onClick={() => {
                          setReason('');
                          setRejectTarget(selectedDoc);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-amber-700/70 bg-amber-950/50 text-amber-200 hover:bg-amber-900/50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        {t('vault.reject')}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => {
                        setReason('');
                        setTitle(selectedDoc.title);
                        setFile(null);
                        setReplaceTarget(selectedDoc);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-sky-800/70 bg-sky-950/50 text-sky-200 hover:bg-sky-900/60"
                    >
                      <FileEdit className="w-3.5 h-3.5" />
                      {t('vault.replace')}
                    </button>
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => {
                        setReason('');
                        setAdminOverride(false);
                        setDeleteTarget(selectedDoc);
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-red-800/70 bg-red-950/40 text-red-200 hover:bg-red-900/50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {t('vault.delete')}
                    </button>
                  </>
                )}
                {selectedDoc.deleted_at && isAdmin && (
                  <button
                    type="button"
                    disabled={isMutating}
                    onClick={() => void handleRestore(selectedDoc)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-700/70 bg-emerald-950/50 text-emerald-200"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {t('vault.restore')}
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={isMutating}
                onClick={() => setSelectedDoc(null)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-slate-700 text-slate-300 hover:bg-slate-800"
              >
                <Eye className="w-3.5 h-3.5" />
                {t('vault.dismiss')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Versioned Replace Modal */}
      {replaceTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[76] bg-black/75 flex items-center justify-center p-4">
          <form onSubmit={handleReplaceSubmit} className="w-full max-w-md rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-slate-100">
                {t('vault.replace')} (v{replaceTarget.version} → v{replaceTarget.version + 1})
              </h3>
              <button type="button" disabled={isMutating} onClick={() => setReplaceTarget(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{t('vault.reasonLabel')} *</span>
              <input
                type="text"
                required
                disabled={isMutating}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-slate-400">Replacement File *</span>
              <input
                type="file"
                required
                disabled={isMutating}
                accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.txt"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-200"
              />
            </label>
            {errorNotice && (
              <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-red-200">
                {errorNotice}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={isMutating} onClick={() => setReplaceTarget(null)} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button type="submit" disabled={isMutating || !file} className="px-4 py-1.5 rounded font-semibold text-white" style={{ backgroundColor: 'var(--brand-primary)' }}>
                {t('vault.replace')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Reject Reason Modal */}
      {rejectTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[76] bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-800/70 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-amber-200">{t('vault.reject')} — {rejectTarget.title}</h3>
              <button type="button" disabled={isMutating} onClick={() => setRejectTarget(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{t('vault.reasonLabel')} *</span>
              <input
                type="text"
                disabled={isMutating}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            {errorNotice && (
              <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-red-200">
                {errorNotice}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={isMutating} onClick={() => setRejectTarget(null)} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button
                type="button"
                disabled={isMutating || reason.trim().length < 3}
                onClick={() => void handleVerify(rejectTarget, 'rejected', reason.trim())}
                className="px-4 py-1.5 rounded font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50"
              >
                {t('vault.reject')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Soft Delete Modal (supports Admin Override for 409 locked certificates) */}
      {deleteTarget && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-[76] bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-red-800/70 bg-[#0F172A] p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h3 className="text-sm font-semibold text-red-200">{t('vault.delete')} — {deleteTarget.title}</h3>
              <button type="button" disabled={isMutating} onClick={() => setDeleteTarget(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">{t('vault.reasonLabel')}</span>
              <input
                type="text"
                disabled={isMutating}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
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
            {errorNotice && (
              <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-red-200">
                {errorNotice}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" disabled={isMutating} onClick={() => setDeleteTarget(null)} className="px-3.5 py-1.5 rounded border border-slate-700 text-slate-300">
                {t('vault.cancel')}
              </button>
              <button
                type="button"
                disabled={isMutating}
                onClick={() => void handleDeleteConfirm()}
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
