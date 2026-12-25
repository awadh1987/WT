import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  Download,
  Edit3,
  ExternalLink,
  FileEdit,
  History,
  ImageDown,
  Lock,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { EntityActionBar } from './EntityActionBar';
import {
  ChartMetricUnit,
  ChartTypeOption,
  sanitizeBidiText,
} from '../../utils/chartActionState';

export interface ChartActionShellProps {
  id?: string;
  title: string;
  subtitle?: string;
  badge?: string;
  /** Whether the active role is permitted to edit points/cells on this visualization. */
  canEdit?: boolean;
  /** Whether the active role is permitted to formally amend points/cells. */
  canAmend?: boolean;
  /** Whether the active role is permitted to soft-delete / restore points/cells. */
  canDelete?: boolean;
  /** Active edit toggle state (controlled or optional). */
  isEditing?: boolean;
  onToggleEdit?: () => void;
  /** Number of unsaved draft edits on this chart/matrix. */
  dirtyCount?: number;
  /** True while an async save/amend/delete mutation is actively in-flight (locks Escape/Dismiss). */
  isMutating?: boolean;
  /** Save draft edits (wired to Ctrl+S / Cmd+S when dirtyCount > 0). */
  onSave?: () => void | Promise<void>;
  /** Cancel/revert unsaved draft edits on this chart/matrix. */
  onCancel?: () => void;
  /** Chart type switcher (Bar / Line / Area). */
  chartType?: ChartTypeOption;
  supportedChartTypes?: ChartTypeOption[];
  onChangeChartType?: (next: ChartTypeOption) => void;
  /** Metric unit switcher (m3 / L / USD). */
  metricUnit?: ChartMetricUnit;
  supportedUnits?: ChartMetricUnit[];
  onChangeMetricUnit?: (next: ChartMetricUnit) => void;
  /** Optional scope/filter reset inside Change menu (guarded when dirtyCount > 0). */
  onResetScope?: () => void;
  /** Extra custom controls rendered inside the Change popover (e.g. year/granularity/filter selectors). */
  changeMenuExtras?: React.ReactNode;
  /** Selected point / cell / day actions. */
  selectedLabel?: string | null;
  hasSelection?: boolean;
  onAmendSelected?: () => void;
  onDeleteSelected?: () => void;
  onHistorySelected?: () => void;
  /** Soft-deleted toggle & count for Restore workflow. */
  showDeleted?: boolean;
  deletedCount?: number;
  onToggleShowDeleted?: () => void;
  /** Optional banner message (auto-sanitized for RTL/bidi period artifacts) + dismiss callback. */
  bannerText?: string | null;
  bannerTone?: 'info' | 'warning' | 'error';
  onDismissBanner?: () => void;
  /** Inspector drawer state & contents (rendered cleanly below the chart when open). */
  inspectorOpen?: boolean;
  onDismissInspector?: () => void;
  inspectorContent?: React.ReactNode;
  /** Optional extra toolbar nodes on the right (e.g. CSV export / Print). */
  extraActions?: React.ReactNode;
  /** Optional CSV export callback for this chart's underlying series. */
  onExportCsv?: () => void;
  /** Enable one-click PNG export of the rendered SVG chart (defaults to true). */
  enablePngDownload?: boolean;
  /** Optional click-to-drill-down handler opening the matching Workbook sheet. */
  onOpenWorkbook?: () => void;
  /** Optional quick +Add & Import CSV/.xlsx shortcuts for the chart's data. */
  onAddData?: () => void;
  onImportData?: () => void;
  addDataLabel?: string;
  className?: string;
  children: React.ReactNode;
}

export const ChartActionShell: React.FC<ChartActionShellProps> = ({
  id,
  title,
  subtitle,
  badge,
  canEdit = false,
  canAmend = false,
  canDelete = false,
  isEditing = false,
  onToggleEdit,
  dirtyCount = 0,
  isMutating = false,
  onSave,
  onCancel,
  chartType = 'bar',
  supportedChartTypes,
  onChangeChartType,
  metricUnit = 'm3',
  supportedUnits,
  onChangeMetricUnit,
  onResetScope,
  changeMenuExtras,
  selectedLabel,
  hasSelection = false,
  onAmendSelected,
  onDeleteSelected,
  onHistorySelected,
  showDeleted = false,
  deletedCount = 0,
  onToggleShowDeleted,
  bannerText,
  bannerTone = 'info',
  onDismissBanner,
  inspectorOpen = false,
  onDismissInspector,
  inspectorContent,
  extraActions,
  onExportCsv,
  enablePngDownload = true,
  onOpenWorkbook,
  onAddData,
  onImportData,
  addDataLabel,
  className = '',
  children,
}) => {
  const { t, dir } = useI18n();
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const [changeOpen, setChangeOpen] = useState(false);

  function handleDownloadPng() {
    const container = chartContainerRef.current;
    if (!container) return;
    const svg = container.querySelector('svg');
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const width = Math.max(640, Math.round(rect.width || 800));
    const height = Math.max(320, Math.round(rect.height || 360));
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(width));
    clone.setAttribute('height', String(height));
    const svgText = new XMLSerializer().serializeToString(clone);
    const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement('canvas');
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.scale(scale, scale);
        ctx.fillStyle = '#0F172A';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const pngUrl = canvas.toDataURL('image/png');
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = `${(id || 'chart').replace(/[^a-zA-Z0-9_-]+/g, '_')}.png`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
  }
  const [localGuardMsg, setLocalGuardMsg] = useState<string | null>(null);
  const [localBannerDismissed, setLocalBannerDismissed] = useState(false);

  // Reset local banner dismissal whenever incoming bannerText changes
  useEffect(() => {
    setLocalBannerDismissed(false);
  }, [bannerText]);

  // Clear scope-guard notice once dirty edits are saved or cancelled
  useEffect(() => {
    if (dirtyCount === 0) {
      setLocalGuardMsg(null);
    }
  }, [dirtyCount]);

  // Global Ctrl+S / Cmd+S (when dirty) and Escape (locked while mutating)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (dirtyCount > 0 && onSave && !isMutating) {
          e.preventDefault();
          void onSave();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (isMutating) return;
        if (changeOpen) {
          e.preventDefault();
          setChangeOpen(false);
          return;
        }
        if (inspectorOpen && onDismissInspector) {
          e.preventDefault();
          onDismissInspector();
          return;
        }
        if (localGuardMsg) {
          e.preventDefault();
          setLocalGuardMsg(null);
          return;
        }
        if (bannerText && !localBannerDismissed) {
          e.preventDefault();
          setLocalBannerDismissed(true);
          onDismissBanner?.();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    dirtyCount,
    onSave,
    isMutating,
    changeOpen,
    inspectorOpen,
    onDismissInspector,
    localGuardMsg,
    bannerText,
    localBannerDismissed,
    onDismissBanner,
  ]);

  const hasChangeControls = Boolean(
    (supportedChartTypes && supportedChartTypes.length > 1 && onChangeChartType) ||
      (supportedUnits && supportedUnits.length > 1 && onChangeMetricUnit) ||
      onResetScope ||
      changeMenuExtras,
  );

  const effectiveBanner = localGuardMsg
    ? { text: sanitizeBidiText(localGuardMsg), tone: 'warning' as const }
    : bannerText && !localBannerDismissed
      ? { text: sanitizeBidiText(bannerText), tone: bannerTone }
      : null;

  const canDismissAnything = Boolean(
    changeOpen || inspectorOpen || effectiveBanner,
  );

  function handleScopeResetClick() {
    if (!onResetScope) return;
    if (dirtyCount > 0) {
      setLocalGuardMsg(t('chart.unsavedGuard'));
      setChangeOpen(false);
      return;
    }
    setChangeOpen(false);
    onResetScope();
  }

  function handleDismissClick() {
    if (isMutating) return;
    setChangeOpen(false);
    setLocalGuardMsg(null);
    if (bannerText && !localBannerDismissed) {
      setLocalBannerDismissed(true);
      onDismissBanner?.();
    }
    if (inspectorOpen) {
      onDismissInspector?.();
    }
  }

  return (
    <div
      id={id}
      dir={dir}
      className={`border border-slate-800 rounded-lg bg-[#0F172A] overflow-visible ${className}`}
    >
      {/* Header & Chart Control Bar */}
      <div className="px-4 py-3.5 border-b border-slate-800 flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5 text-start min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm sm:text-base font-semibold text-slate-100">
              {sanitizeBidiText(title)}
            </h3>
            {badge && (
              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                {sanitizeBidiText(badge)}
              </span>
            )}
            {dirtyCount > 0 && (
              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-950/70 border border-amber-700/70 text-amber-200 tabular-nums">
                {dirtyCount === 1
                  ? t('saveBar.unsavedSingle')
                  : t('saveBar.unsavedPlural', { count: dirtyCount })}
              </span>
            )}
          </div>
          {subtitle && (
            <p className="text-xs text-slate-400">{sanitizeBidiText(subtitle)}</p>
          )}
        </div>

        {/* Action Buttons: Edit / Change / Amend / Delete / History / Save / Cancel / Dismiss */}
        <div className="relative flex flex-wrap items-center gap-1.5 print:hidden">
          {onToggleEdit && (
            <button
              type="button"
              disabled={!canEdit || isMutating}
              aria-pressed={isEditing}
              title={!canEdit ? t('chart.readOnlyHint') : t('chart.edit')}
              onClick={onToggleEdit}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed ${
                isEditing
                  ? 'bg-sky-900/70 border-sky-500/80 text-sky-100'
                  : 'bg-[#0B1120] border-slate-700 text-slate-200 hover:bg-slate-800'
              }`}
            >
              {!canEdit ? (
                <Lock className="w-3 h-3 text-amber-400" aria-hidden="true" />
              ) : (
                <Edit3 className="w-3 h-3" aria-hidden="true" />
              )}
              {isEditing ? t('chart.editing') : t('chart.edit')}
            </button>
          )}

          {hasChangeControls && (
            <div className="relative">
              <button
                type="button"
                disabled={isMutating}
                aria-expanded={changeOpen}
                onClick={() => setChangeOpen((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-45 ${
                  changeOpen
                    ? 'bg-slate-800 border-sky-500/70 text-white'
                    : 'bg-[#0B1120] border-slate-700 text-slate-200 hover:bg-slate-800'
                }`}
              >
                <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
                {t('chart.change')}
              </button>

              {changeOpen && (
                <div
                  role="dialog"
                  aria-label={t('chart.change')}
                  className="absolute end-0 mt-1.5 z-40 w-64 rounded-lg border border-slate-700 bg-[#0B1120] p-3 shadow-2xl space-y-3 text-xs"
                >
                  <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                    <span className="font-semibold text-slate-200">{t('chart.change')}</span>
                    <button
                      type="button"
                      onClick={() => setChangeOpen(false)}
                      aria-label={t('chart.dismiss')}
                      className="text-slate-400 hover:text-white p-0.5"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {supportedChartTypes && supportedChartTypes.length > 1 && onChangeChartType && (
                    <div className="space-y-1">
                      <div className="text-[11px] text-slate-400">{t('chart.chartType')}</div>
                      <div className="grid grid-cols-3 gap-1">
                        {supportedChartTypes.map((ct) => (
                          <button
                            key={ct}
                            type="button"
                            aria-pressed={chartType === ct}
                            onClick={() => {
                              onChangeChartType(ct);
                              setChangeOpen(false);
                            }}
                            className={`px-2 py-1 rounded border text-[11px] font-medium ${
                              chartType === ct
                                ? 'bg-sky-700 border-sky-500 text-white'
                                : 'bg-[#0F172A] border-slate-700 text-slate-300 hover:text-white'
                            }`}
                          >
                            {ct === 'bar'
                              ? t('chart.bar')
                              : ct === 'line'
                                ? t('chart.line')
                                : t('chart.area')}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {supportedUnits && supportedUnits.length > 1 && onChangeMetricUnit && (
                    <div className="space-y-1">
                      <div className="text-[11px] text-slate-400">{t('chart.metricUnit')}</div>
                      <div className="grid grid-cols-3 gap-1">
                        {supportedUnits.map((u) => (
                          <button
                            key={u}
                            type="button"
                            aria-pressed={metricUnit === u}
                            onClick={() => {
                              onChangeMetricUnit(u);
                              setChangeOpen(false);
                            }}
                            className={`px-2 py-1 rounded border text-[11px] font-medium ${
                              metricUnit === u
                                ? 'bg-sky-700 border-sky-500 text-white'
                                : 'bg-[#0F172A] border-slate-700 text-slate-300 hover:text-white'
                            }`}
                          >
                            {u === 'm3'
                              ? t('chart.unitM3')
                              : u === 'L'
                                ? t('chart.unitLiters')
                                : t('chart.unitUsd')}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {changeMenuExtras}

                  {onResetScope && (
                    <div className="pt-1 border-t border-slate-800">
                      <button
                        type="button"
                        onClick={handleScopeResetClick}
                        className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200 text-[11px] font-medium"
                      >
                        <RotateCcw className="w-3 h-3" aria-hidden="true" />
                        {t('chart.resetScope')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {onAmendSelected && (
            <button
              type="button"
              disabled={!canAmend || !hasSelection || isMutating}
              title={
                !canAmend
                  ? t('chart.readOnlyHint')
                  : !hasSelection
                    ? t('chart.clickPointHint')
                    : t('chart.amend')
              }
              onClick={onAmendSelected}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-sky-800/80 bg-sky-950/50 hover:bg-sky-900/60 text-sky-200 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <FileEdit className="w-3 h-3" aria-hidden="true" />
              {t('chart.amend')}
            </button>
          )}

          {onDeleteSelected && (
            <button
              type="button"
              disabled={!canDelete || !hasSelection || isMutating}
              title={
                !canDelete
                  ? t('chart.readOnlyHint')
                  : !hasSelection
                    ? t('chart.clickPointHint')
                    : t('chart.delete')
              }
              onClick={onDeleteSelected}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-red-800/70 bg-red-950/40 hover:bg-red-900/50 text-red-200 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-3 h-3" aria-hidden="true" />
              {t('chart.delete')}
            </button>
          )}

          {onHistorySelected && (
            <button
              type="button"
              disabled={!hasSelection || isMutating}
              title={!hasSelection ? t('chart.clickPointHint') : t('chart.history')}
              onClick={onHistorySelected}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-slate-700 bg-[#0B1120] hover:bg-slate-800 text-slate-300 whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <History className="w-3 h-3" aria-hidden="true" />
              {t('chart.history')}
            </button>
          )}

          {onToggleShowDeleted && (
            <button
              type="button"
              disabled={isMutating}
              aria-pressed={showDeleted}
              onClick={onToggleShowDeleted}
              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border whitespace-nowrap disabled:opacity-45 ${
                showDeleted
                  ? 'bg-amber-950/70 border-amber-600/80 text-amber-200'
                  : 'bg-[#0B1120] border-slate-700 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <ArchiveRestore className="w-3 h-3" aria-hidden="true" />
              {t('chart.showDeleted')}
              {deletedCount > 0 ? ` (${deletedCount})` : ''}
            </button>
          )}

          {onSave && (dirtyCount > 0 || isEditing) && (
            <button
              type="button"
              disabled={dirtyCount === 0 || isMutating}
              onClick={() => void onSave()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold rounded-md text-white whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <Save className="w-3 h-3" aria-hidden="true" />
              {t('chart.save')}
            </button>
          )}

          {onCancel && (dirtyCount > 0 || isEditing) && (
            <button
              type="button"
              disabled={isMutating}
              onClick={onCancel}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-slate-700 bg-[#0B1120] hover:bg-slate-800 text-slate-200 whitespace-nowrap disabled:opacity-45"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              {t('chart.cancel')}
            </button>
          )}

          {canDismissAnything && (
            <button
              type="button"
              disabled={isMutating}
              onClick={handleDismissClick}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300 whitespace-nowrap disabled:opacity-45"
            >
              <X className="w-3 h-3" aria-hidden="true" />
              {t('chart.dismiss')}
            </button>
          )}

          {onExportCsv && (
            <button
              type="button"
              disabled={isMutating}
              onClick={onExportCsv}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-emerald-700/70 bg-emerald-950/30 hover:bg-emerald-900/40 text-emerald-200 whitespace-nowrap disabled:opacity-45"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              {t('chart.exportCsv')}
            </button>
          )}

          {enablePngDownload && (
            <button
              type="button"
              disabled={isMutating}
              onClick={handleDownloadPng}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-slate-700 bg-[#0B1120] hover:bg-slate-800 text-slate-200 whitespace-nowrap disabled:opacity-45"
            >
              <ImageDown className="w-3 h-3" aria-hidden="true" />
              {t('chart.downloadPng')}
            </button>
          )}

          {onOpenWorkbook && (
            <button
              type="button"
              disabled={isMutating}
              onClick={onOpenWorkbook}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-sky-700/70 bg-sky-950/30 hover:bg-sky-900/50 text-sky-200 whitespace-nowrap disabled:opacity-45"
            >
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
              {t('chart.openWorkbook')}
            </button>
          )}

          {(onAddData || onImportData) && (
            <EntityActionBar
              size="sm"
              addLabel={addDataLabel}
              onAdd={onAddData}
              onImport={onImportData}
              canAdd={Boolean(onAddData)}
              canImport={Boolean(onImportData)}
              disabled={isMutating}
            />
          )}

          {extraActions}
        </div>
      </div>

      {/* Bidi-Safe Banner / Guard Notice */}
      {effectiveBanner && (
        <div
          role={effectiveBanner.tone === 'error' ? 'alert' : 'status'}
          className={`px-4 py-2.5 border-b flex items-center justify-between gap-3 text-xs ${
            effectiveBanner.tone === 'error'
              ? 'border-red-900/70 bg-red-950/35 text-red-200'
              : effectiveBanner.tone === 'warning'
                ? 'border-amber-800/60 bg-amber-950/30 text-amber-200'
                : 'border-sky-900/60 bg-sky-950/25 text-sky-200'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{effectiveBanner.text}</span>
          </div>
          <button
            type="button"
            disabled={isMutating}
            onClick={() => {
              setLocalGuardMsg(null);
              setLocalBannerDismissed(true);
              onDismissBanner?.();
            }}
            aria-label={t('chart.dismiss')}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-current/30 text-[11px] hover:bg-white/10 shrink-0 disabled:opacity-45"
          >
            <X className="w-3 h-3" aria-hidden="true" />
            {t('chart.dismiss')}
          </button>
        </div>
      )}

      {/* Main Chart / Matrix Content */}
      <div ref={chartContainerRef} className="p-4 sm:p-5">{children}</div>

      {/* Point / Date / Month Inspector Drawer */}
      {inspectorOpen && inspectorContent && (
        <div
          role="region"
          aria-label={selectedLabel ? `${t('chart.selectedPoint')}: ${selectedLabel}` : t('chart.selectedPoint')}
          className="border-t border-sky-800/60 bg-[#0B1120]/95 px-4 py-3.5 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-sky-200 flex items-center gap-2">
              <span>{t('chart.selectedPoint')}</span>
              {selectedLabel && (
                <span className="font-mono text-slate-100 bg-slate-900 border border-slate-700 px-2 py-0.5 rounded">
                  {sanitizeBidiText(selectedLabel)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {onCancel && dirtyCount > 0 && (
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={onCancel}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-700 text-slate-300 hover:text-white"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  {t('chart.cancel')}
                </button>
              )}
              {onDismissInspector && (
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={onDismissInspector}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-700 text-slate-300 hover:text-white"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                  {t('chart.dismiss')}
                </button>
              )}
            </div>
          </div>
          {inspectorContent}
        </div>
      )}
    </div>
  );
};
