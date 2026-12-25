import React, { useEffect } from 'react';
import { RotateCcw, Save } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { useUnsavedChangesGuard } from '../../hooks/useAsyncLock';
import { ActionButton } from '../ActionButton';

interface StickySaveBarProps {
  dirtyCount: number;
  saving?: boolean;
  disabled?: boolean;
  saveLabel?: string;
  onSave: () => void | Promise<void>;
  onDiscard: () => void;
}

/**
 * Sticky bottom Save Changes toolbar with:
 * - Unsaved-changes counter badge
 * - Ctrl+S / Cmd+S keyboard shortcut when dirty
 * - beforeunload navigation protection
 * - Explicit Discard/Reset and Save Changes ActionButton
 */
export const StickySaveBar: React.FC<StickySaveBarProps> = ({
  dirtyCount,
  saving = false,
  disabled = false,
  saveLabel,
  onSave,
  onDiscard,
}) => {
  const { t, dir } = useI18n();
  const isDirty = dirtyCount > 0;

  useUnsavedChangesGuard(isDirty);

  useEffect(() => {
    if (!isDirty || saving || disabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void onSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDirty, saving, disabled, onSave]);

  if (!isDirty) return null;

  const badgeText =
    dirtyCount === 1
      ? t('saveBar.unsavedSingle')
      : t('saveBar.unsavedPlural', { count: dirtyCount });

  return (
    <div
      role="region"
      aria-label={t('saveBar.saveChanges')}
      dir={dir}
      className="sticky bottom-3 z-40 mt-4 rounded-xl border border-sky-700/70 bg-[#0F172A]/95 px-4 py-3 shadow-2xl backdrop-blur-md flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex items-center gap-2.5 text-xs">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/20 border border-amber-400/40 px-2.5 py-0.5 font-semibold text-amber-200 tabular-nums">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden="true" />
          {badgeText}
        </span>
        <span dir="ltr" className="hidden sm:inline-block rounded border border-slate-700 bg-slate-900/80 px-2 py-0.5 font-mono text-[10px] text-slate-400">
          {t('saveBar.shortcutHint')}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={onDiscard}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white disabled:opacity-50"
        >
          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
          {t('saveBar.discard')}
        </button>
        <ActionButton
          type="button"
          loading={saving}
          disabled={disabled}
          onClick={() => void onSave()}
          loadingLabel={t('feedback.saving')}
          className="px-4 py-1.5 text-xs font-semibold text-white rounded-md shadow-sm"
          style={{ backgroundColor: 'var(--brand-primary)' }}
        >
          <Save className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{saveLabel || t('saveBar.saveChanges')}</span>
        </ActionButton>
      </div>
    </div>
  );
};
