import React, { useEffect, useState } from 'react';
import { AlertCircle, Check, CloudOff, Copy, RefreshCw, Trash2, Wifi } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { loadOfflineQueue, saveOfflineQueue } from '../utils/userProfileAndAuth';
import {
  DRAFTS_UPDATED_EVENT,
  PendingFormDraft,
  clearAllFormDrafts,
  clearFormDraft,
  extractRequestId,
  listPendingFormDrafts,
} from '../utils/draftQueue';
import type { WtsPortalRole } from '../types/erp';

interface RequestIdErrorBannerProps {
  error: string | null | undefined;
  className?: string;
}

export const RequestIdErrorBanner: React.FC<RequestIdErrorBannerProps> = ({ error, className = '' }) => {
  const { locale } = useI18n();
  const [copied, setCopied] = useState(false);
  if (!error) return null;
  const reqId = extractRequestId(error);

  const handleCopy = async () => {
    if (!reqId) return;
    try {
      await navigator.clipboard.writeText(reqId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard blocked
    }
  };

  return (
    <div
      role="alert"
      className={`flex flex-wrap items-start justify-between gap-2 rounded-md border border-red-900/70 bg-red-950/50 px-3.5 py-2.5 text-xs text-red-200 ${className}`}
    >
      <div className="flex items-start gap-2 min-w-0">
        <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
        <span className="break-words">{error}</span>
      </div>
      {reqId && (
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded border border-red-700/70 bg-red-900/40 px-2 py-1 text-[11px] font-mono text-red-100 hover:bg-red-800/50 shrink-0"
          title="Copy X-Request-ID"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-300" /> : <Copy className="w-3 h-3" />}
          <span dir="ltr">{copied ? (locale === 'ar' ? 'تم النسخ' : 'Copied') : `ID: ${reqId.slice(0, 12)}`}</span>
        </button>
      )}
    </div>
  );
};

interface OfflineQueueBannerProps {
  tenantSlug: string;
  role: WtsPortalRole;
}

export const OfflineQueueBanner: React.FC<OfflineQueueBannerProps> = ({ tenantSlug, role }) => {
  const { locale } = useI18n();
  const [online, setOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [legacyQueueCount, setLegacyQueueCount] = useState(0);
  const [drafts, setDrafts] = useState<PendingFormDraft[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const refreshCounts = () => {
    setLegacyQueueCount(loadOfflineQueue(tenantSlug, role).length);
    setDrafts(listPendingFormDrafts(tenantSlug));
  };

  useEffect(() => {
    refreshCounts();
    const goOn = () => setOnline(true);
    const goOff = () => setOnline(false);
    const onDrafts = () => refreshCounts();
    window.addEventListener('online', goOn);
    window.addEventListener('offline', goOff);
    window.addEventListener(DRAFTS_UPDATED_EVENT, onDrafts);
    return () => {
      window.removeEventListener('online', goOn);
      window.removeEventListener('offline', goOff);
      window.removeEventListener(DRAFTS_UPDATED_EVENT, onDrafts);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantSlug, role]);

  const totalPending = legacyQueueCount + drafts.length;
  if (online && totalPending === 0) return null;

  const handleRetrySync = () => {
    // Re-read drafts/queue without silently wiping unsubmitted entries;
    // users must review and explicitly resubmit or discard each draft.
    setSyncing(true);
    setDrafts(listPendingFormDrafts(tenantSlug));
    setLegacyQueueCount(loadOfflineQueue(tenantSlug, role).length);
    setExpanded(true);
    setSyncing(false);
  };

  return (
    <div
      className={`mb-3 rounded-xl border px-4 py-2.5 text-xs ${
        online
          ? 'border-sky-500/35 bg-sky-500/10 text-sky-100'
          : 'border-amber-500/40 bg-amber-500/10 text-amber-100'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {online ? <Wifi className="h-4 w-4 text-sky-300" /> : <CloudOff className="h-4 w-4 text-amber-300" />}
          <span className="inline-flex items-center rounded-full bg-amber-500/20 border border-amber-400/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-200">
            {locale === 'ar' ? 'بانتظار المزامنة' : 'Pending Sync'} · <span dir="ltr" className="ms-1 font-mono tabular-nums">{totalPending}</span>
          </span>
          <span>
            {online
              ? locale === 'ar'
                ? `الاتصال متاح · لديك ${totalPending} مسودة محلية غير مرسلة (تُمسح تلقائياً عند الإرسال أو تسجيل الخروج)`
                : `Connection online · ${totalPending} unsent local draft(s) saved (cleared automatically on submit or logout)`
              : locale === 'ar'
                ? `وضع عدم الاتصال · تُحفظ المسودات محلياً بأمان (${totalPending} بانتظار المزامنة)`
                : `Offline / flaky network mode · unsent drafts saved locally (${totalPending} pending sync)`}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {drafts.length > 0 && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="rounded-md border border-slate-600 bg-slate-900/60 px-2.5 py-1 text-[11px] text-slate-200 hover:text-white"
            >
              {expanded
                ? locale === 'ar' ? 'إخفاء المسودات' : 'Hide Drafts'
                : locale === 'ar' ? 'عرض المسودات' : 'View Drafts'}
            </button>
          )}
          {online && legacyQueueCount > 0 && (
            <button
              type="button"
              onClick={handleRetrySync}
              disabled={syncing}
              className="inline-flex items-center gap-1 rounded-md border border-sky-400/40 bg-sky-500/20 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500/30"
            >
              <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
              {locale === 'ar' ? 'مزامنة الآن' : 'Retry Sync'}
            </button>
          )}
        </div>
      </div>

      {expanded && drafts.length > 0 && (
        <div className="mt-2.5 border-t border-slate-700/60 pt-2.5 space-y-1.5">
          {drafts.map((d) => (
            <div
              key={d.key}
              className="flex items-center justify-between gap-2 rounded-md bg-slate-900/70 px-3 py-1.5 text-[11px]"
            >
              <div className="min-w-0">
                <span className="font-medium text-slate-100">{d.label}</span>
                <span dir="ltr" className="ms-2 font-mono text-slate-400">
                  {d.savedAt.replace('T', ' ').slice(0, 19)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => clearFormDraft(d.tenantSlug, d.formKey)}
                className="inline-flex items-center gap-1 text-red-300 hover:text-red-200"
              >
                <Trash2 className="h-3 w-3" />
                {locale === 'ar' ? 'حذف' : 'Discard'}
              </button>
            </div>
          ))}
          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={() => clearAllFormDrafts(tenantSlug)}
              className="text-[11px] text-slate-400 hover:text-red-300 underline"
            >
              {locale === 'ar' ? 'مسح جميع المسودات المحلية' : 'Clear all local drafts'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
