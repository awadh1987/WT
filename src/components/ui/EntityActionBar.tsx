import React from 'react';
import { Plus, Upload } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';

export interface EntityActionBarProps {
  /** Label for the + Add One-by-One button (defaults to localized "+ Add Record"). */
  addLabel?: string;
  /** Label for the Import CSV / .xlsx button (defaults to localized "Import CSV / .xlsx"). */
  importLabel?: string;
  /** Entity / sheet hint passed when opening Universal Import Hub. */
  entityHint?: string;
  /** Handler for "+ Add One-by-One". If omitted, only Import renders (or vice-versa). */
  onAdd?: () => void;
  /** Handler for "Import CSV / .xlsx". */
  onImport?: (entityHint?: string) => void;
  /** Permission / billing-gate flags. */
  canAdd?: boolean;
  canImport?: boolean;
  disabled?: boolean;
  /** Visual presentation: compact toolbar or centered empty-state CTA. */
  variant?: 'toolbar' | 'empty-state';
  size?: 'sm' | 'md';
  className?: string;
}

export const EntityActionBar: React.FC<EntityActionBarProps> = ({
  addLabel,
  importLabel,
  entityHint,
  onAdd,
  onImport,
  canAdd = true,
  canImport = true,
  disabled = false,
  variant = 'toolbar',
  size = 'sm',
  className = '',
}) => {
  const { t, dir } = useI18n();
  const showAdd = Boolean(onAdd && canAdd);
  const showImport = Boolean(onImport && canImport);
  if (!showAdd && !showImport) return null;

  const padCls = size === 'md' ? 'px-4 py-2 text-xs' : 'px-3 py-1.5 text-xs';
  const wrapCls =
    variant === 'empty-state'
      ? 'flex flex-wrap items-center justify-center gap-2.5'
      : 'inline-flex flex-wrap items-center gap-2';

  return (
    <div dir={dir} className={`${wrapCls} ${className}`}>
      {showAdd && (
        <button
          type="button"
          disabled={disabled}
          onClick={onAdd}
          className={`inline-flex items-center gap-1.5 ${padCls} rounded-md font-semibold text-white shadow-sm transition-opacity hover:opacity-95 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap`}
          style={{ backgroundColor: 'var(--brand-primary, #1B54B2)' }}
        >
          <Plus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{addLabel || t('actionBar.addOneByOne')}</span>
        </button>
      )}
      {showImport && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onImport?.(entityHint)}
          className={`inline-flex items-center gap-1.5 ${padCls} rounded-md font-medium border border-sky-500/50 bg-sky-950/40 text-sky-200 hover:bg-sky-900/50 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap`}
        >
          <Upload className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{importLabel || t('actionBar.importCsvXlsx')}</span>
        </button>
      )}
    </div>
  );
};
