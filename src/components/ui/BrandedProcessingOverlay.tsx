import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  RefreshCw,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { extractRequestId } from '../../utils/draftQueue';

export interface BrandVisualIdentity {
  brandName: string;
  logoUrl?: string;
  primaryColor?: string;
  accentColor?: string;
}

export type ProcessingStatus = 'idle' | 'running' | 'success' | 'error' | 'timeout';
export type ProcessingMode = 'blocking' | 'subtle';

export interface ProcessingOverlayState {
  visible: boolean;
  mode: ProcessingMode;
  status: ProcessingStatus;
  title?: string;
  label: string;
  stepText?: string;
  percent?: number;
  startedAt?: number;
  errorMessage?: string;
  requestId?: string | null;
  allowEscape: boolean;
  canRetry: boolean;
}

export interface ToastItem {
  id: string;
  type: 'success' | 'error' | 'info';
  title?: string;
  message: string;
  requestId?: string | null;
  durationMs?: number;
}

const SEGMENTS = Array.from({ length: 12 }, (_, idx) => idx);

/**
 * 12-segment radial cycle spinner tinted with the active brand primary color.
 * Respects `@media (prefers-reduced-motion: reduce)` via `.wts-cycle-tick` CSS rules.
 */
export const TwelveSegmentSpinner: React.FC<{
  size?: number;
  color?: string;
  className?: string;
}> = ({ size = 56, color, className = '' }) => {
  const strokeColor = color || 'var(--brand-primary, #1B54B2)';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      {SEGMENTS.map((idx) => {
        const angle = idx * 30;
        const delaySec = -(1.08 - idx * (1.08 / 12));
        return (
          <g key={idx} transform={`rotate(${angle} 32 32)`}>
            <rect
              x="29.5"
              y="5"
              width="5"
              height="13.5"
              rx="2.5"
              fill={strokeColor}
              className="wts-cycle-tick"
              style={{ animationDelay: `${delaySec.toFixed(3)}s` }}
            />
          </g>
        );
      })}
    </svg>
  );
};

function computeMonogram(name: string): string {
  const words = (name || 'WTS').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return (words[0] || 'WTS').slice(0, 3).toUpperCase();
}

const BrandLogoBadge: React.FC<{ brand: BrandVisualIdentity; compact?: boolean }> = ({
  brand,
  compact = false,
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [brand.logoUrl]);

  const dim = compact ? 'h-5 w-5' : 'h-10 w-10';
  if (brand.logoUrl && !imgFailed) {
    return (
      <div
        className={`${compact ? 'h-6 w-6 p-0.5' : 'h-12 w-12 p-1.5'} rounded-xl bg-slate-900/90 border border-slate-700/80 flex items-center justify-center shrink-0 shadow-sm`}
      >
        <img
          src={brand.logoUrl}
          alt={brand.brandName}
          onError={() => setImgFailed(true)}
          className={`${dim} object-contain`}
        />
      </div>
    );
  }

  return (
    <div
      className={`${compact ? 'h-6 w-6 text-[10px]' : 'h-12 w-12 text-xs'} rounded-xl font-mono font-bold text-white flex items-center justify-center shrink-0 border border-white/15 shadow-sm`}
      style={{ backgroundColor: brand.primaryColor || 'var(--brand-primary, #1B54B2)' }}
      aria-label={brand.brandName}
    >
      {computeMonogram(brand.brandName)}
    </div>
  );
};

interface BrandedProcessingOverlayProps {
  state: ProcessingOverlayState;
  brand: BrandVisualIdentity;
  onDismiss: () => void;
  onRetry?: () => void;
}

export const BrandedProcessingOverlay: React.FC<BrandedProcessingOverlayProps> = ({
  state,
  brand,
  onDismiss,
  onRetry,
}) => {
  const { t, dir } = useI18n();
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copiedRef, setCopiedRef] = useState(false);

  useEffect(() => {
    if (!state.visible || state.status !== 'running' || !state.startedAt) {
      setElapsedSec(0);
      return;
    }
    const tick = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - (state.startedAt || Date.now())) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [state.visible, state.status, state.startedAt]);

  useEffect(() => {
    if (!state.visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (state.allowEscape || state.status === 'error' || state.status === 'timeout') {
        e.preventDefault();
        onDismiss();
      } else {
        // Block Escape during critical running mutations
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [state.visible, state.allowEscape, state.status, onDismiss]);

  if (!state.visible || state.status === 'idle') return null;

  const resolvedReqId = state.requestId || extractRequestId(state.errorMessage);
  const accent = brand.primaryColor || 'var(--brand-primary, #1B54B2)';

  const handleCopyReqId = async () => {
    if (!resolvedReqId) return;
    try {
      await navigator.clipboard.writeText(resolvedReqId);
      setCopiedRef(true);
      window.setTimeout(() => setCopiedRef(false), 1800);
    } catch {
      // ignore clipboard denial
    }
  };

  // Subtle non-blocking top-end pill for background refreshes & read transitions
  if (state.mode === 'subtle' && state.status === 'running') {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        dir={dir}
        className="fixed top-4 end-4 z-[70] flex items-center gap-2.5 rounded-full border border-slate-700/90 bg-[#0F172A]/95 px-3.5 py-2 text-xs text-slate-100 shadow-xl backdrop-blur-md"
      >
        <TwelveSegmentSpinner size={18} color={accent} />
        <BrandLogoBadge brand={brand} compact />
        <span className="font-medium truncate max-w-[220px]">{state.label}</span>
        {elapsedSec >= 3 && (
          <span dir="ltr" className="font-mono text-[10px] text-slate-400 tabular-nums">
            {elapsedSec}s
          </span>
        )}
      </div>
    );
  }

  const isError = state.status === 'error' || state.status === 'timeout';
  const isSuccess = state.status === 'success';
  const hasProgress = typeof state.percent === 'number' && Number.isFinite(state.percent);
  const clampedPercent = hasProgress ? Math.max(0, Math.min(100, Math.round(state.percent!))) : 0;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy={state.status === 'running'}
      dir={dir}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4"
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-slate-700/80 bg-[#0F172A]/95 p-6 shadow-2xl text-center space-y-4 relative"
        style={{ boxShadow: `0 22px 60px -15px rgba(2, 6, 23, 0.85), 0 0 0 1px rgba(148,163,184,0.12)` }}
      >
        {(state.allowEscape || isError) && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t('feedback.dismiss')}
            className="absolute top-3.5 end-3.5 rounded-md p-1 text-slate-400 hover:text-white hover:bg-slate-800/80"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {/* Active Brand Identity Header */}
        <div className="flex flex-col items-center gap-2">
          <BrandLogoBadge brand={brand} />
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            {brand.brandName}
          </div>
        </div>

        {/* 12-Segment Cycle Spinner <-> Status Morph */}
        <div className="flex items-center justify-center py-1 min-h-[68px]">
          {state.status === 'running' && (
            <TwelveSegmentSpinner size={60} color={accent} />
          )}
          {isSuccess && (
            <div className="wts-status-pop h-14 w-14 rounded-full bg-emerald-500/15 border border-emerald-400/40 flex items-center justify-center">
              <CheckCircle2 className="w-8 h-8 text-emerald-400" aria-hidden="true" />
            </div>
          )}
          {isError && (
            <div className="wts-status-pop h-14 w-14 rounded-full bg-red-500/15 border border-red-400/40 flex items-center justify-center">
              {state.status === 'timeout' ? (
                <AlertTriangle className="w-8 h-8 text-amber-400" aria-hidden="true" />
              ) : (
                <XCircle className="w-8 h-8 text-red-400" aria-hidden="true" />
              )}
            </div>
          )}
        </div>

        {/* Status Copy */}
        <div className="space-y-1">
          <h3 className="text-sm font-semibold text-slate-50">
            {isSuccess
              ? t('feedback.success')
              : isError
                ? t('feedback.error')
                : state.title || t('feedback.processingTitle')}
          </h3>
          <p className="text-xs text-slate-300 leading-relaxed">
            {isError ? state.errorMessage || state.label : state.label}
          </p>
          {state.stepText && state.status === 'running' && (
            <p className="text-[11px] text-sky-300 font-medium pt-0.5">{state.stepText}</p>
          )}
        </div>

        {/* Optional Determinate Progress Bar */}
        {state.status === 'running' && hasProgress && (
          <div className="space-y-1.5 text-start">
            <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${clampedPercent}%`, backgroundColor: accent }}
              />
            </div>
            <div dir="ltr" className="text-[10px] font-mono text-slate-400 tabular-nums text-end">
              {clampedPercent}%
            </div>
          </div>
        )}

        {/* Elapsed-Time Indicator (> 3s) */}
        {state.status === 'running' && elapsedSec >= 3 && (
          <div dir="ltr" className="text-[11px] font-mono text-slate-400 tabular-nums">
            {t('feedback.elapsed', { sec: elapsedSec })}
          </div>
        )}

        {/* Error / Timeout Recovery Actions + X-Request-ID Copy */}
        {isError && (
          <div className="pt-2 space-y-2.5">
            {resolvedReqId && (
              <div className="flex items-center justify-center">
                <button
                  type="button"
                  onClick={() => void handleCopyReqId()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900/80 px-2.5 py-1 text-[11px] font-mono text-slate-300 hover:text-white"
                >
                  {copiedRef ? (
                    <Check className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Copy className="w-3 h-3 text-slate-400" />
                  )}
                  <span dir="ltr">
                    {copiedRef ? t('feedback.copiedRef') : `${t('feedback.copyRef')}: ${resolvedReqId.slice(0, 14)}`}
                  </span>
                </button>
              </div>
            )}

            <div className="flex items-center justify-center gap-2">
              {state.canRetry && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-xs font-medium text-white"
                  style={{ backgroundColor: accent }}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t('feedback.retry')}
                </button>
              )}
              <button
                type="button"
                onClick={onDismiss}
                className="rounded-md bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-medium text-slate-200"
              >
                {t('feedback.dismiss')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * Branded React.Suspense fallback using the 12-segment cycle spinner.
 */
export const BrandedSuspenseFallback: React.FC<{
  brand?: BrandVisualIdentity;
  label?: string;
}> = ({
  brand = {
    brandName: 'WTS ERP',
    logoUrl: '/assets/wts_logo.png',
    primaryColor: '#1B54B2',
  },
  label,
}) => {
  const { t, dir } = useI18n();
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      dir={dir}
      className="min-h-screen bg-[#0B1120] text-slate-100 flex items-center justify-center p-6"
    >
      <div className="w-full max-w-xs rounded-2xl border border-slate-800 bg-[#0F172A] p-6 text-center space-y-4 shadow-xl">
        <div className="flex flex-col items-center gap-2">
          <BrandLogoBadge brand={brand} />
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            {brand.brandName}
          </div>
        </div>
        <div className="flex justify-center">
          <TwelveSegmentSpinner size={52} color={brand.primaryColor} />
        </div>
        <p className="text-xs text-slate-300">{label || t('feedback.loadingWindow')}</p>
      </div>
    </div>
  );
};

/**
 * Non-blocking branded toast queue (bottom-end corner, auto-dismiss 4s, pauses on hover).
 */
export const BrandedToastStack: React.FC<{
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  onPauseChange: (id: string, paused: boolean) => void;
}> = ({ toasts, onDismiss, onPauseChange }) => {
  const { dir, t } = useI18n();
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (toasts.length === 0) return null;

  return (
    <div
      dir={dir}
      aria-live="polite"
      className="fixed bottom-4 end-4 z-[75] flex flex-col gap-2 max-w-sm w-[calc(100vw-2rem)] pointer-events-none"
    >
      {toasts.map((toast) => {
        const reqId = toast.requestId || extractRequestId(toast.message);
        const borderClass =
          toast.type === 'success'
            ? 'border-emerald-700/70 bg-emerald-950/90 text-emerald-100'
            : toast.type === 'error'
              ? 'border-red-800/80 bg-red-950/92 text-red-100'
              : 'border-sky-800/70 bg-[#0F172A]/95 text-slate-100';
        return (
          <div
            key={toast.id}
            onMouseEnter={() => onPauseChange(toast.id, true)}
            onMouseLeave={() => onPauseChange(toast.id, false)}
            className={`pointer-events-auto rounded-xl border px-3.5 py-3 shadow-xl backdrop-blur-md text-xs flex items-start gap-2.5 ${borderClass}`}
          >
            {toast.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            ) : toast.type === 'error' ? (
              <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            ) : (
              <TwelveSegmentSpinner size={16} />
            )}
            <div className="flex-1 min-w-0 space-y-1">
              {toast.title && <div className="font-semibold">{toast.title}</div>}
              <div className="opacity-95 break-words">{toast.message}</div>
              {reqId && (
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(reqId).catch(() => {});
                    setCopiedId(toast.id);
                    window.setTimeout(() => setCopiedId(null), 1500);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-white/15 bg-black/25 px-2 py-0.5 text-[10px] font-mono hover:bg-black/40"
                >
                  {copiedId === toast.id ? <Check className="w-2.5 h-2.5 text-emerald-300" /> : <Copy className="w-2.5 h-2.5" />}
                  <span dir="ltr">{copiedId === toast.id ? t('feedback.copiedRef') : reqId.slice(0, 14)}</span>
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label={t('feedback.dismiss')}
              className="text-slate-400 hover:text-white p-0.5 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};

/**
 * Global network/offline & repeated-5xx recovery banner.
 */
export const GlobalNetworkBanner: React.FC<{
  offline: boolean;
  serverDegraded: boolean;
  onReconnect: () => void;
}> = ({ offline, serverDegraded, onReconnect }) => {
  const { t, dir } = useI18n();
  if (!offline && !serverDegraded) return null;

  return (
    <div
      role="alert"
      dir={dir}
      className="fixed top-0 inset-x-0 z-[90] border-b border-amber-600/60 bg-amber-950/95 text-amber-100 px-4 py-2 text-xs shadow-lg backdrop-blur-md"
    >
      <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <WifiOff className="w-4 h-4 text-amber-400 shrink-0" />
          <span className="font-semibold">{t('feedback.offlineTitle')}:</span>
          <span className="text-amber-200/90">{t('feedback.offlineSubtitle')}</span>
        </div>
        <button
          type="button"
          onClick={onReconnect}
          className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/60 bg-amber-800/60 hover:bg-amber-700/70 px-3 py-1 text-[11px] font-medium text-white"
        >
          <RefreshCw className="w-3 h-3" />
          {t('feedback.reconnect')}
        </button>
      </div>
    </div>
  );
};
