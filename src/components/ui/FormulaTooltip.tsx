import { ReactNode, useId, useState } from 'react';
import { Calculator, Lock, Sparkles } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';

export type WorkbookFieldBadgeKind = 'who_input' | 'wac_input' | 'auto_calculated' | 'lta_locked';

export interface FormulaTooltipProps {
  /** Workbook version badge: e.g. 'Client v9' or 'Subcontractor v1'. */
  workbook: 'Client v9' | 'Subcontractor v1';
  /** Exact Excel formula string verified against the workbook. */
  formula: string;
  /** Human-readable resolved numeric inputs & result breakdown. */
  inputsSummary: string;
  /** Optional field ownership/lock badge. */
  badgeKind?: WorkbookFieldBadgeKind;
  /** Optional cell/column reference label (e.g. 'Budget Breakdown!S7'). */
  cellRef?: string;
  /** Rendered cell value or KPI content. */
  children: ReactNode;
  className?: string;
}

const BADGE_STYLES: Record<
  WorkbookFieldBadgeKind,
  { key: string; classes: string; locked?: boolean }
> = {
  who_input: {
    key: 'wb.badge.whoInput',
    classes: 'bg-sky-950/80 border-sky-700/70 text-sky-200',
  },
  wac_input: {
    key: 'wb.badge.wacInput',
    classes: 'bg-amber-950/80 border-amber-700/70 text-amber-200',
  },
  auto_calculated: {
    key: 'wb.badge.autoCalculated',
    classes: 'bg-indigo-950/80 border-indigo-700/70 text-indigo-200',
  },
  lta_locked: {
    key: 'wb.badge.ltaLocked',
    classes: 'bg-amber-950/90 border-amber-600/80 text-amber-300',
    locked: true,
  },
};

export function WorkbookFieldBadge({
  kind,
  extra,
}: {
  kind: WorkbookFieldBadgeKind;
  extra?: string;
}) {
  const { t } = useI18n();
  const meta = BADGE_STYLES[kind];
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-medium whitespace-nowrap ${meta.classes}`}
    >
      {meta.locked ? (
        <Lock className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
      ) : kind === 'auto_calculated' ? (
        <Sparkles className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
      ) : null}
      <span>{t(meta.key)}</span>
      {extra && <span className="opacity-80 dir-ltr">{extra}</span>}
    </span>
  );
}

/**
 * Interactive server-verified formula-inspection tooltip for Client v9 / Subcontractor v1
 * KPI cards, budget breakdown cells, rate cards, matrix totals, and periodic rollups.
 */
export function FormulaTooltip({
  workbook,
  formula,
  inputsSummary,
  badgeKind = 'auto_calculated',
  cellRef,
  children,
  className = '',
}: FormulaTooltipProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const tooltipId = useId();

  return (
    <span
      className={`relative inline-flex items-center gap-1 group ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <span className="inline-flex items-center gap-1">{children}</span>
      <button
        type="button"
        aria-label={`${t('wb.formula.inspect')}: ${formula}`}
        aria-describedby={open ? tooltipId : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="inline-flex items-center justify-center w-4 h-4 rounded text-slate-400 hover:text-sky-300 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400 transition-colors shrink-0"
      >
        <Calculator className="w-3 h-3" aria-hidden="true" />
      </button>

      {open && (
        <div
          id={tooltipId}
          role="tooltip"
          className="absolute z-50 bottom-full start-0 mb-2 w-72 max-w-[85vw] rounded-lg border border-slate-700 bg-[#0B1120] p-3 shadow-2xl text-start space-y-2 pointer-events-none"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold text-sky-300 tracking-wide uppercase">
              {workbook === 'Subcontractor v1' ? t('wb.vendorV1') : t('wb.clientV9')} · {t('wb.formula.serverVerified')}
            </span>
            <WorkbookFieldBadge kind={badgeKind} />
          </div>
          {cellRef && (
            <div className="text-[10px] font-mono text-slate-400 dir-ltr text-start">
              {cellRef}
            </div>
          )}
          <div
            dir="ltr"
            className="rounded bg-slate-900/95 border border-slate-800 px-2 py-1.5 font-mono text-[11px] text-emerald-300 break-all text-left"
          >
            {formula}
          </div>
          <div className="space-y-0.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              {t('wb.formula.inputs')}
            </div>
            <div dir="ltr" className="text-[11px] font-mono text-slate-200 leading-snug text-left">
              {inputsSummary}
            </div>
          </div>
        </div>
      )}
    </span>
  );
}
