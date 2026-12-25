import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  FileEdit,
  History,
  Lock,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { createIdempotencyKey, formatApiError } from '../../hooks/useAsyncLock';
import { useProcessingFeedback } from '../../context/ProcessingFeedbackContext';
import { notifyWorkspaceMutated } from '../../utils/workspaceSync';

export type WorkbookEntityType =
  | 'facility'
  | 'budget_line'
  | 'subcontractor_rate_line'
  | 'lta_rate'
  | 'waybill'
  | 'daily_delivery'
  | 'document';

export interface AmendFieldSpec {
  key: string;
  label: string;
  type: 'text' | 'number';
  value: string | number;
  readOnly?: boolean;
  step?: number;
  min?: number;
}

export interface RowAmendModalProps {
  open: boolean;
  entityType: WorkbookEntityType;
  entityId: number;
  entityTitle: string;
  version?: number;
  fields: AmendFieldSpec[];
  onClose: () => void;
  onSuccess: (updatedPatch: Record<string, string | number>) => void;
}

export const RowAmendModal: React.FC<RowAmendModalProps> = ({
  open,
  entityType,
  entityId,
  entityTitle,
  version,
  fields,
  onClose,
  onSuccess,
}) => {
  const { t, dir } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [authorizedPeriodOverride, setAuthorizedPeriodOverride] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const init: Record<string, string> = {};
    for (const f of fields) {
      init[f.key] = String(f.value ?? '');
    }
    setDraft(init);
    setReason('');
    setAuthorizedPeriodOverride(false);
    setError(null);
  }, [open, fields]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && !submitting) {
        e.preventDefault();
        const form = document.querySelector<HTMLFormElement>('form[data-row-amend-form="true"]');
        form?.requestSubmit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const changedFields = fields.filter(
    (f) => !f.readOnly && String(draft[f.key] ?? '') !== String(f.value ?? ''),
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (reason.trim().length < 3) {
      setError('A formal amendment reason (at least 3 characters) is required');
      return;
    }
    const patch: Record<string, string | number> = {};
    for (const f of changedFields) {
      patch[f.key] = f.type === 'number' ? Number(draft[f.key]) : draft[f.key];
    }
    if (Object.keys(patch).length === 0) {
      setError('Modify at least one field before submitting an amendment');
      return;
    }

    setSubmitting(true);
    try {
      await runWithFeedback(
        async () => {
          const url = `/api/workbooks/entities/${entityType}/${entityId}/amend`;
          const res = await fetch(url, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Idempotency-Key': createIdempotencyKey(url),
            },
            body: JSON.stringify({
              reason: reason.trim(),
              expected_version: version,
              authorized_period_override: authorizedPeriodOverride,
              patch,
            }),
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
          label: t('feedback.amending'),
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Amended ${entityTitle}`,
        },
      );
      notifyWorkspaceMutated(['all'], 'RowAmendModal');
      onSuccess(patch);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Amendment failed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      dir={dir}
      role="dialog"
      aria-modal="true"
      aria-labelledby="row-amend-title"
      className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4"
    >
      <form
        data-row-amend-form="true"
        onSubmit={handleSubmit}
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-[#0F172A] p-5 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <FileEdit className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
            <div>
              <h3 id="row-amend-title" className="text-sm font-semibold text-slate-100">
                {t('rowActions.amend')} — {entityTitle}
              </h3>
              <p className="text-[11px] text-slate-400">
                {entityType} #{entityId} {version ? `· v${version}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('common.close')}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          {fields.map((f) => (
            <label key={f.key} className="space-y-1">
              <span className="text-slate-400 flex items-center gap-1">
                {f.label}
                {f.readOnly && <Lock className="w-3 h-3 text-amber-400" />}
              </span>
              <input
                type={f.type}
                dir={f.type === 'number' ? 'ltr' : undefined}
                step={f.step}
                min={f.min}
                disabled={f.readOnly || submitting}
                value={draft[f.key] ?? ''}
                onChange={(e) => setDraft((prev) => ({ ...prev, [f.key]: e.target.value }))}
                className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono disabled:opacity-50"
              />
            </label>
          ))}
        </div>

        {/* Live Before -> After Diff Preview */}
        {changedFields.length > 0 && (
          <div className="rounded-md border border-sky-800/60 bg-sky-950/25 p-3 space-y-1.5 text-[11px]">
            <div className="font-semibold text-sky-200">{t('rowActions.beforeAfterDiff')}</div>
            {changedFields.map((f) => (
              <div key={f.key} dir="ltr" className="flex items-center justify-between gap-2 font-mono">
                <span className="text-slate-300">{f.label}</span>
                <span>
                  <span className="text-red-300 line-through">{String(f.value)}</span>
                  <span className="text-slate-500 mx-1.5">→</span>
                  <span className="text-emerald-300 font-semibold">{draft[f.key]}</span>
                </span>
              </div>
            ))}
          </div>
        )}

        <label className="block space-y-1 text-xs">
          <span className="text-slate-300 font-medium">{t('rowActions.reasonLabel')} *</span>
          <textarea
            required
            rows={2}
            disabled={submitting}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('rowActions.reasonPlaceholder')}
            className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
          />
        </label>

        {(entityType === 'daily_delivery' || entityType === 'waybill') && (
          <label className="flex items-center gap-2 text-xs text-amber-200 rounded border border-amber-800/50 bg-amber-950/25 px-3 py-2 cursor-pointer">
            <input
              type="checkbox"
              disabled={submitting}
              checked={authorizedPeriodOverride}
              onChange={(e) => setAuthorizedPeriodOverride(e.target.checked)}
              className="rounded border-amber-700 bg-[#0B1120]"
            />
            <span>{t('ops.periodLocks.overrideLabel')}</span>
          </label>
        )}

        {error && (
          <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-xs text-red-200">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium text-slate-300 border border-slate-700 hover:bg-slate-800 rounded-md disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting || changedFields.length === 0}
            className="px-4 py-1.5 text-xs font-semibold text-white rounded-md disabled:opacity-50"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            {t('rowActions.amend')}
          </button>
        </div>
      </form>
    </div>
  );
};

export interface RowSoftDeleteModalProps {
  open: boolean;
  entityType: WorkbookEntityType;
  entityId: number;
  entityTitle: string;
  onClose: () => void;
  onSuccess: () => void;
}

export const RowSoftDeleteModal: React.FC<RowSoftDeleteModalProps> = ({
  open,
  entityType,
  entityId,
  entityTitle,
  onClose,
  onSuccess,
}) => {
  const { t, dir } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setReason('');
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && !submitting) {
        e.preventDefault();
        const form = document.querySelector<HTMLFormElement>('form[data-row-amend-form="true"]');
        form?.requestSubmit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  async function handleConfirm() {
    setError(null);
    setSubmitting(true);
    try {
      await runWithFeedback(
        async () => {
          const res = await fetch(`/api/workbooks/entities/${entityType}/${entityId}/soft-delete`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
            },
            body: JSON.stringify({ reason: reason.trim() }),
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
          successMessage: `Soft-deleted ${entityTitle}`,
        },
      );
      notifyWorkspaceMutated(['all'], 'RowSoftDeleteModal');
      onSuccess();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Soft-delete failed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      dir={dir}
      role="dialog"
      aria-modal="true"
      aria-labelledby="row-delete-title"
      className="fixed inset-0 z-[75] bg-black/75 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-red-800/70 bg-[#0F172A] p-5 space-y-4 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2 text-red-300">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <h3 id="row-delete-title" className="text-sm font-semibold">
              {t('rowActions.confirmDeleteTitle')}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('common.close')}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-slate-300 leading-relaxed">
          {t('rowActions.confirmDeleteBody', { name: entityTitle })}
        </p>

        <label className="block space-y-1 text-xs">
          <span className="text-slate-400">{t('rowActions.reasonLabel')}</span>
          <input
            type="text"
            disabled={submitting}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('rowActions.reasonPlaceholder')}
            className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
          />
        </label>

        {error && (
          <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-xs text-red-200">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium text-slate-300 border border-slate-700 hover:bg-slate-800 rounded-md disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {t('rowActions.softDelete')}
          </button>
        </div>
      </div>
    </div>
  );
};

interface HistoryRecord {
  id: string;
  version_before: number;
  version_after: number;
  reason: string;
  diff: Record<string, { before: unknown; after: unknown }>;
  actor_email: string;
  actor_role: string;
  created_at: string;
}

export interface RowHistoryModalProps {
  open: boolean;
  entityType: WorkbookEntityType;
  entityId: number | string;
  entityTitle: string;
  onClose: () => void;
}

/**
 * Slide-over Immutable Before/After Audit Diff Drawer covering amended rows,
 * chart points/matrix cells, and Evidence Vault documents.
 */
export const RowHistoryModal: React.FC<RowHistoryModalProps> = ({
  open,
  entityType,
  entityId,
  entityTitle,
  onClose,
}) => {
  const { t, dir } = useI18n();
  const [loading, setLoading] = useState(false);
  const [locked, setLocked] = useState(false);
  const [contractRef, setContractRef] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryRecord[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError(null);
    const endpoint =
      entityType === 'document'
        ? `/api/documents/${encodeURIComponent(String(entityId))}/history`
        : `/api/workbooks/entities/${entityType}/${entityId}/history`;
    fetch(endpoint, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        if (!res.ok) {
          const b = (await res.json().catch(() => ({}))) as { detail?: string };
          throw new Error(b.detail || `HTTP ${res.status}`);
        }
        return res.json();
      })
      .then((data) => {
        if (!active) return;
        setLocked(Boolean(data.locked));
        setContractRef(data.contract_ref ?? null);
        setHistory(Array.isArray(data.history) ? data.history : []);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load history');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, entityType, entityId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      dir={dir}
      role="dialog"
      aria-modal="true"
      aria-labelledby="row-history-title"
      className="fixed inset-0 z-[75] bg-black/70 flex justify-end"
    >
      <div className="w-full max-w-xl h-full border-s border-slate-700 bg-[#0F172A] p-5 flex flex-col gap-4 shadow-2xl overflow-y-auto">
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-md bg-sky-950/80 border border-sky-800/70 flex items-center justify-center text-sky-300 shrink-0">
              <History className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 text-start">
              <div className="text-[10px] uppercase tracking-wider text-sky-400 font-semibold">
                {t('ops.auditDrawer.title')}
              </div>
              <h3 id="row-history-title" className="text-sm font-semibold text-slate-100 truncate">
                {entityTitle}
              </h3>
              <p className="text-[11px] text-slate-400 font-mono dir-ltr text-start truncate">
                {entityType} #{String(entityId)} {contractRef ? `· ${contractRef}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-[11px] text-slate-400 text-start">
          {t('ops.auditDrawer.subtitle')}
        </p>

        {locked && (
          <div className="rounded border border-amber-700/60 bg-amber-950/35 px-3 py-2 text-xs text-amber-200 flex items-center gap-2">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span>{t('rowActions.lockedLtaHint')}</span>
          </div>
        )}

        <div className="flex-1 space-y-3 overflow-y-auto">
          {loading ? (
            <div className="py-10 text-center text-xs text-slate-400">Loading immutable audit trail...</div>
          ) : error ? (
            <div role="alert" className="rounded border border-red-800/70 bg-red-950/40 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          ) : history.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">{t('rowActions.noHistory')}</div>
          ) : (
            history.map((h) => {
              const isClosedPeriodOverride = h.reason.includes('[CLOSED-PERIOD AMENDMENT]');
              return (
                <div key={h.id} className="rounded-lg border border-slate-800 bg-[#0B1120] p-3.5 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span dir="ltr" className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-sky-950/70 border border-sky-800/60 text-sky-300">
                        v{h.version_before} → v{h.version_after}
                      </span>
                      {isClosedPeriodOverride && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/70 text-[10px] font-medium text-amber-300">
                          {t('ops.auditDrawer.closedPeriodTag')}
                        </span>
                      )}
                    </div>
                    <span dir="ltr" className="text-[10px] font-mono text-slate-400">
                      {h.actor_email} ({h.actor_role}) · {h.created_at.slice(0, 19).replace('T', ' ')}
                    </span>
                  </div>
                  <div className="text-slate-200 text-start">{h.reason}</div>
                  {Object.keys(h.diff).length > 0 && (
                    <div className="pt-2 border-t border-slate-800/70 space-y-1 font-mono text-[11px]">
                      {Object.entries(h.diff).map(([k, v]) => (
                        <div key={k} dir="ltr" className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-900/70 px-2 py-1">
                          <span className="text-slate-400">{k}</span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="text-red-300 line-through">{String(v.before ?? '—')}</span>
                            <span className="text-slate-500">→</span>
                            <span className="text-emerald-300 font-semibold">{String(v.after ?? '—')}</span>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="flex justify-end pt-3 border-t border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 text-xs font-medium text-slate-200 border border-slate-700 hover:bg-slate-800 rounded-md"
          >
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  );
};

export const AuditDiffDrawer = RowHistoryModal;

export async function restoreWorkbookEntityRequest(
  entityType: WorkbookEntityType,
  entityId: number,
): Promise<void> {
  const res = await fetch(`/api/workbooks/entities/${entityType}/${entityId}/restore`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
  });
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as { detail?: string; request_id?: string };
    const reqId = res.headers.get('x-request-id') || b.request_id || undefined;
    throw new Error(formatApiError(res.status, b.detail, reqId));
  }
  notifyWorkspaceMutated(['all'], 'restoreWorkbookEntityRequest');
}

export const RestoreRowButton: React.FC<{ onClick: () => void; label: string }> = ({
  onClick,
  label,
}) => (
  <button
    type="button"
    onClick={onClick}
    className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded bg-emerald-950/70 border border-emerald-700/60 text-emerald-200 hover:bg-emerald-900/60"
  >
    <RotateCcw className="w-3 h-3" />
    {label}
  </button>
);
