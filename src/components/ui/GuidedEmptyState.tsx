import { ReactNode } from 'react';
import { Info, LucideIcon } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';

export interface GuidedEmptyStateAction {
  label: string;
  onClick: () => void;
  icon?: ReactNode;
}

export interface GuidedEmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  prerequisiteHint?: string;
  primaryAction?: GuidedEmptyStateAction;
  secondaryAction?: GuidedEmptyStateAction;
  tertiaryAction?: GuidedEmptyStateAction;
  theme?: 'dark' | 'light';
  compact?: boolean;
  className?: string;
}

export function GuidedEmptyState({
  icon: Icon,
  title,
  description,
  prerequisiteHint,
  primaryAction,
  secondaryAction,
  tertiaryAction,
  theme = 'dark',
  compact = false,
  className = '',
}: GuidedEmptyStateProps) {
  const { t, dir } = useI18n();
  const isLight = theme === 'light';

  const containerCls = isLight
    ? 'border-slate-200 bg-slate-50/90 text-slate-800'
    : 'border-slate-800 bg-[#0F172A]/95 text-slate-100';

  const iconWrapCls = isLight
    ? 'bg-sky-100 text-sky-700 border-sky-200'
    : 'bg-sky-950/60 text-sky-400 border-sky-800/60';

  const descCls = isLight ? 'text-slate-600' : 'text-slate-400';

  const prereqCls = isLight
    ? 'border-amber-300 bg-amber-50 text-amber-900'
    : 'border-amber-700/60 bg-amber-950/30 text-amber-200';

  const secondaryBtnCls = isLight
    ? 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
    : 'border-slate-700 bg-[#0B1120] text-slate-200 hover:bg-slate-800 hover:text-white';

  return (
    <div
      dir={dir}
      className={`rounded-xl border ${containerCls} ${
        compact ? 'px-5 py-6' : 'px-6 py-10'
      } text-center ${className}`}
    >
      <div className="max-w-xl mx-auto flex flex-col items-center gap-3">
        <div
          className={`w-11 h-11 rounded-xl border flex items-center justify-center ${iconWrapCls}`}
          aria-hidden="true"
        >
          <Icon className="w-5 h-5" />
        </div>

        <div className="space-y-1">
          <h3 className={`font-semibold ${compact ? 'text-sm' : 'text-base'}`}>{title}</h3>
          <p className={`text-xs leading-relaxed ${descCls}`}>{description}</p>
        </div>

        {prerequisiteHint && (
          <div
            className={`inline-flex items-start gap-2 rounded-lg border px-3 py-1.5 text-[11px] text-start ${prereqCls}`}
          >
            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              <strong className="font-semibold">{t('empty.prereqLabel')}: </strong>
              {prerequisiteHint}
            </span>
          </div>
        )}

        {(primaryAction || secondaryAction || tertiaryAction) && (
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1.5">
            {primaryAction && (
              <button
                type="button"
                onClick={primaryAction.onClick}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white rounded-lg shadow-sm hover:opacity-95 transition-opacity whitespace-nowrap"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {primaryAction.icon}
                {primaryAction.label}
              </button>
            )}
            {secondaryAction && (
              <button
                type="button"
                onClick={secondaryAction.onClick}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${secondaryBtnCls}`}
              >
                {secondaryAction.icon}
                {secondaryAction.label}
              </button>
            )}
            {tertiaryAction && (
              <button
                type="button"
                onClick={tertiaryAction.onClick}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${secondaryBtnCls}`}
              >
                {tertiaryAction.icon}
                {tertiaryAction.label}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
