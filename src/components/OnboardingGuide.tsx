import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  FileSpreadsheet,
  Plus,
  Sparkles,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { TenantWorkspaceData, WtsPortalRole } from '../types/erp';
import { subscribeWorkspaceSync } from '../utils/workspaceSync';

export interface GuidanceQuickAction {
  id: string;
  labelKey: string;
  kind: 'primary' | 'secondary';
  onClick: () => void;
  icon: 'import' | 'add';
}

export interface GuidanceStepItem {
  id: string;
  labelKey: string;
  descKey: string;
  done: boolean;
  actionTab?: string;
  openSyncHub?: boolean;
  quickActions?: GuidanceQuickAction[];
}

export interface OnboardingGuideProps {
  workspace: TenantWorkspaceData;
  activeRole: WtsPortalRole;
  onNavigateTab: (tab: string) => void;
  onOpenSyncHub: () => void;
  onOpenImport?: (entityHint?: string) => void;
}

export function OnboardingGuide({
  workspace,
  activeRole,
  onNavigateTab,
  onOpenSyncHub,
  onOpenImport,
}: OnboardingGuideProps) {
  const { t, dir } = useI18n();
  const tenantSlug = workspace.info.slug ?? 'tenant';
  const storageKey = `wts_guide_collapsed_${tenantSlug}_${activeRole}`;

  // Track whether the user manually set Hide/Show in localStorage (`'1'` or `'0'`), or null for automatic behavior
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === '1') return true;
      if (saved === '0') return false;
      return null;
    } catch {
      return null;
    }
  });

  // Reset stored preference reader when tenant or role changes
  useEffect(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === '1') setManualCollapsed(true);
      else if (saved === '0') setManualCollapsed(false);
      else setManualCollapsed(null);
    } catch {
      setManualCollapsed(null);
    }
  }, [storageKey]);

  // Live PostgreSQL check for posted IFRS GL journal entries & v1 subcontractor rate lines (for Vendor Admin)
  const [hasPostedJournals, setHasPostedJournals] = useState(false);
  const [hasServerRateLines, setHasServerRateLines] = useState(false);

  const probeLiveBackendProgress = useCallback(async () => {
    if (activeRole !== 'vendor_admin') return;
    try {
      const [jRes, rRes] = await Promise.all([
        fetch('/api/accounting/journals?limit=1', {
          credentials: 'include',
          headers: { Accept: 'application/json' },
        }).catch(() => null),
        fetch('/api/workbooks/v1/rate-lines', {
          credentials: 'include',
          headers: { Accept: 'application/json' },
        }).catch(() => null),
      ]);
      if (jRes && jRes.ok) {
        const jData = (await jRes.json().catch(() => ({}))) as { journals?: Array<{ status?: string }> };
        const posted = (jData.journals ?? []).some((j) => j.status === 'posted' || !j.status);
        setHasPostedJournals(posted);
      }
      if (rRes && rRes.ok) {
        const rData = (await rRes.json().catch(() => ({}))) as { items?: Array<{ deleted_at?: string | null }> };
        const activeRates = (rData.items ?? []).some((r) => !r.deleted_at);
        setHasServerRateLines(activeRates);
      }
    } catch {
      // Offline / unauthenticated fallback uses workspace state directly
    }
  }, [activeRole]);

  useEffect(() => {
    void probeLiveBackendProgress();
    const unsub = subscribeWorkspaceSync(() => {
      void probeLiveBackendProgress();
    });
    return unsub;
  }, [probeLiveBackendProgress]);

  const triggerImport = useCallback(
    (hint: string) => {
      if (onOpenImport) onOpenImport(hint);
      else onOpenSyncHub();
    },
    [onOpenImport, onOpenSyncHub],
  );

  const steps = useMemo<GuidanceStepItem[]>(() => {
    const hasBranding = Boolean(
      (workspace.branding.displayName?.trim() || workspace.info.orgName?.trim()) &&
        (workspace.branding.logoUrl?.trim() || workspace.branding.primaryColor?.trim()),
    );
    const activeFacilities = workspace.facilities.filter((f) => !f.deletedAt && f.isActive !== false);
    const hasActiveFacility = activeFacilities.length > 0;
    const activeWaterSources = (workspace.waterSources ?? []).filter(
      (s) => s.approvalStatus !== 'suspended' && s.approvalStatus !== 'rejected',
    );
    const hasActiveSource = activeWaterSources.length > 0;
    const hasApprovedSource = (workspace.waterSources ?? []).some((s) => s.approvalStatus === 'approved');
    const activeDeliveries = workspace.deliveries.filter((d) => !d.deletedAt && d.qtyLiters > 0);
    const hasDeliveries = activeDeliveries.length > 0;
    const hasSubRates = workspace.subcontractorRates.length > 0 || hasServerRateLines;
    const hasVerifiedOrPodDeliveries = activeDeliveries.some(
      (d) => d.podSigned === true || d.status === 'Verified',
    );
    const hasInvoicesOrGl =
      (workspace.clientInvoices?.length ?? 0) > 0 ||
      hasPostedJournals ||
      (workspace.settlementLedger?.length ?? 0) > 0;

    if (activeRole === 'vendor_admin') {
      return [
        {
          id: 'branding',
          labelKey: 'guide.admin.branding',
          descKey: 'guide.admin.brandingDesc',
          done: hasBranding,
          actionTab: 'branding',
        },
        {
          id: 'entities',
          labelKey: 'guide.admin.entities',
          descKey: 'guide.admin.entitiesDesc',
          done: hasActiveFacility,
          actionTab: 'facilities',
          quickActions: [
            {
              id: 'import-client-excel',
              labelKey: 'guide.action.importClientExcel',
              kind: 'secondary',
              icon: 'import',
              onClick: () => triggerImport(t('wb.sheet.budget')),
            },
            {
              id: 'add-facility',
              labelKey: 'guide.action.addFacility',
              kind: 'primary',
              icon: 'add',
              onClick: () => onNavigateTab('facilities'),
            },
          ],
        },
        {
          id: 'sources',
          labelKey: 'guide.admin.sources',
          descKey: 'guide.admin.sourcesDesc',
          done: hasActiveSource,
          actionTab: 'control-plane',
        },
        {
          id: 'workbook',
          labelKey: 'guide.admin.subRateAndLog',
          descKey: 'guide.admin.subRateAndLogDesc',
          done: hasSubRates || hasDeliveries,
          actionTab: 'sub-rate-card',
          quickActions: [
            {
              id: 'import-sub-excel',
              labelKey: 'guide.action.importSubExcel',
              kind: 'secondary',
              icon: 'import',
              onClick: () => triggerImport(t('wb.sheet.rateCard')),
            },
          ],
        },
        {
          id: 'verify',
          labelKey: 'guide.admin.verify',
          descKey: 'guide.admin.verifyDesc',
          done: hasVerifiedOrPodDeliveries,
          actionTab: 'matrix',
        },
        {
          id: 'finance',
          labelKey: 'guide.admin.finance',
          descKey: 'guide.admin.financeDesc',
          done: hasInvoicesOrGl,
          actionTab: 'client-invoices',
        },
      ];
    }

    if (activeRole === 'client_portal') {
      return [
        {
          id: 'facilities',
          labelKey: 'guide.client.facilities',
          descKey: 'guide.client.facilitiesDesc',
          done: hasActiveFacility,
          actionTab: 'workbook',
        },
        {
          id: 'lab',
          labelKey: 'guide.client.lab',
          descKey: 'guide.client.labDesc',
          done: hasApprovedSource,
          actionTab: 'client-home',
        },
        {
          id: 'greenlight',
          labelKey: 'guide.client.greenlight',
          descKey: 'guide.client.greenlightDesc',
          done: hasVerifiedOrPodDeliveries,
          actionTab: 'matrix',
        },
      ];
    }

    if (activeRole === 'subcontractor_portal') {
      const hasTankers = (workspace.fleetTankers?.length ?? 0) > 0;
      return [
        {
          id: 'rates',
          labelKey: 'guide.sub.rates',
          descKey: 'guide.sub.ratesDesc',
          done: hasSubRates || hasTankers,
          actionTab: 'workbook',
        },
        {
          id: 'log',
          labelKey: 'guide.sub.log',
          descKey: 'guide.sub.logDesc',
          done: hasDeliveries,
          actionTab: 'matrix',
        },
        {
          id: 'payout',
          labelKey: 'guide.sub.payout',
          descKey: 'guide.sub.payoutDesc',
          done: hasVerifiedOrPodDeliveries,
          actionTab: 'subcontractor-home',
        },
      ];
    }

    if (activeRole === 'water_source_portal') {
      const hasLabTests = (workspace.waterQualityTests?.length ?? 0) > 0;
      return [
        {
          id: 'registry',
          labelKey: 'guide.source.registry',
          descKey: 'guide.source.registryDesc',
          done: hasActiveSource,
          actionTab: 'source-home',
        },
        {
          id: 'lab',
          labelKey: 'guide.source.lab',
          descKey: 'guide.source.labDesc',
          done: hasLabTests,
          actionTab: 'source-home',
        },
        {
          id: 'approved',
          labelKey: 'guide.source.approved',
          descKey: 'guide.source.approvedDesc',
          done: hasApprovedSource,
          actionTab: 'workbook',
        },
      ];
    }

    // beneficiary_portal
    return [
      {
        id: 'schedule',
        labelKey: 'guide.ben.schedule',
        descKey: 'guide.ben.scheduleDesc',
        done: hasActiveFacility,
        actionTab: 'beneficiary-home',
      },
      {
        id: 'inspect',
        labelKey: 'guide.ben.inspect',
        descKey: 'guide.ben.inspectDesc',
        done: hasDeliveries,
        actionTab: 'beneficiary-home',
      },
      {
        id: 'pod',
        labelKey: 'guide.ben.pod',
        descKey: 'guide.ben.podDesc',
        done: hasVerifiedOrPodDeliveries,
        actionTab: 'beneficiary-home',
      },
    ];
  }, [workspace, activeRole, hasPostedJournals, hasServerRateLines, onNavigateTab, triggerImport, t]);

  const completedCount = steps.filter((s) => s.done).length;
  const allComplete = steps.length > 0 && completedCount === steps.length;
  const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;
  const nextIncompleteStep = steps.find((s) => !s.done) ?? null;

  // Auto-collapse into compact progress pill once 100% complete unless the user manually expanded it
  const isCollapsed = manualCollapsed !== null ? manualCollapsed : allComplete;

  function toggleCollapsed() {
    const next = !isCollapsed;
    setManualCollapsed(next);
    try {
      localStorage.setItem(storageKey, next ? '1' : '0');
    } catch {
      /* ignore */
    }
  }

  function handleActivateStep(step: GuidanceStepItem) {
    if (step.openSyncHub) onOpenSyncHub();
    else if (step.actionTab) onNavigateTab(step.actionTab);
  }

  const portalSubtitleKey =
    activeRole === 'client_portal'
      ? 'guide.portal.clientSubtitle'
      : activeRole === 'subcontractor_portal'
        ? 'guide.portal.subSubtitle'
        : activeRole === 'water_source_portal'
          ? 'guide.portal.sourceSubtitle'
          : activeRole === 'beneficiary_portal'
            ? 'guide.portal.benSubtitle'
            : null;

  // Compact progress pill view when auto-collapsed (6/6 complete) or manually hidden
  if (isCollapsed) {
    return (
      <section
        dir={dir}
        aria-label={t('guide.title')}
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800/90 bg-[#0F172A]/90 px-3.5 py-2"
      >
        <div className="flex items-center gap-2.5 text-xs">
          {allComplete ? (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-950/70 border border-emerald-700/60 text-emerald-300 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {t('guide.completePill', { done: String(completedCount), total: String(steps.length) })}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-slate-300 font-medium">
              <Compass className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span>{t('guide.title')}</span>
              <span className="text-slate-400 font-normal">
                · {t('guide.progress', { done: String(completedCount), total: String(steps.length), pct: String(pct) })}
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {nextIncompleteStep && (
            <button
              type="button"
              onClick={() => handleActivateStep(nextIncompleteStep)}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold text-white whitespace-nowrap hover:opacity-95"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {t('guide.continueNext')}
            </button>
          )}
          <button
            type="button"
            onClick={toggleCollapsed}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-700 text-xs text-slate-300 hover:text-white hover:bg-slate-800 whitespace-nowrap"
          >
            {t('guide.expand')}
            <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      dir={dir}
      aria-label={t('guide.title')}
      className="rounded-xl border border-slate-800 bg-[#0F172A]/95 overflow-hidden shadow-sm"
    >
      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-start min-w-0">
          <div className="w-8 h-8 rounded-lg bg-sky-950/70 border border-sky-800/60 flex items-center justify-center shrink-0">
            {activeRole === 'vendor_admin' ? (
              <Compass className="w-4 h-4 text-sky-400" aria-hidden="true" />
            ) : (
              <Sparkles className="w-4 h-4 text-sky-400" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-slate-100">
                {activeRole === 'vendor_admin' ? t('guide.title') : t('guide.quickStartBadge')} ·{' '}
                {t(`role.${activeRole}`)}
              </span>
              {allComplete && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950/70 border border-emerald-700/60 text-emerald-300">
                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                  100%
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              {portalSubtitleKey
                ? `${t(portalSubtitleKey)} · ${t('guide.progress', { done: String(completedCount), total: String(steps.length), pct: String(pct) })}`
                : t('guide.progress', { done: String(completedCount), total: String(steps.length), pct: String(pct) })}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="w-28 h-2 rounded-full bg-slate-800 overflow-hidden hidden sm:block">
            <div
              className="h-full rounded-full transition-all duration-300"
              style={{ width: `${pct}%`, backgroundColor: pct === 100 ? '#10B981' : 'var(--brand-primary)' }}
            />
          </div>

          {nextIncompleteStep && (
            <button
              type="button"
              onClick={() => handleActivateStep(nextIncompleteStep)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold text-white shadow-sm hover:opacity-95 transition-opacity whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {t('guide.continueNext')}
            </button>
          )}

          <button
            type="button"
            onClick={toggleCollapsed}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-700 text-xs text-slate-300 hover:text-white hover:bg-slate-800 whitespace-nowrap"
          >
            {t('guide.collapse')}
            <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        className={`px-4 pb-4 pt-3 grid grid-cols-1 sm:grid-cols-2 ${
          steps.length <= 3 ? 'lg:grid-cols-3' : 'lg:grid-cols-3'
        } gap-2.5 border-t border-slate-800/80`}
      >
        {steps.map((step) => {
          const isNext = nextIncompleteStep?.id === step.id;
          return (
            <div
              key={step.id}
              className={`rounded-lg border p-3 text-start transition-colors flex flex-col justify-between gap-2.5 ${
                step.done
                  ? 'border-emerald-800/60 bg-emerald-950/20'
                  : isNext
                    ? 'border-sky-600/80 bg-sky-950/25 ring-1 ring-sky-500/30'
                    : 'border-slate-700/80 bg-[#0B1120] hover:border-slate-600'
              }`}
            >
              <button
                type="button"
                onClick={() => handleActivateStep(step)}
                className="w-full text-start flex items-start justify-between gap-2 group"
              >
                <div className="flex items-start gap-2 min-w-0">
                  {step.done ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                  ) : (
                    <Circle
                      className={`w-4 h-4 shrink-0 mt-0.5 ${isNext ? 'text-sky-400' : 'text-amber-400'}`}
                      aria-hidden="true"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`text-xs font-semibold ${
                          step.done ? 'text-emerald-200' : 'text-slate-100 group-hover:text-white'
                        }`}
                      >
                        {t(step.labelKey)}
                      </span>
                      {isNext && (
                        <span className="px-1.5 py-0.2 rounded text-[9px] font-semibold uppercase tracking-wide bg-sky-500/20 text-sky-300 border border-sky-500/40">
                          {t('guide.stepNext')}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5 leading-snug">{t(step.descKey)}</div>
                  </div>
                </div>
                <ArrowRight
                  className="w-3.5 h-3.5 text-slate-500 group-hover:text-slate-200 shrink-0 mt-1 rtl:rotate-180"
                  aria-hidden="true"
                />
              </button>

              {step.quickActions && step.quickActions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 ps-6 pt-0.5">
                  {step.quickActions.map((qa) => (
                    <button
                      key={qa.id}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        qa.onClick();
                      }}
                      className={
                        qa.kind === 'primary'
                          ? 'inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium text-white hover:opacity-95 whitespace-nowrap'
                          : 'inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium border border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 hover:text-white whitespace-nowrap'
                      }
                      style={qa.kind === 'primary' ? { backgroundColor: 'var(--brand-primary)' } : undefined}
                    >
                      {qa.icon === 'import' ? (
                        <FileSpreadsheet className="w-3 h-3 shrink-0" aria-hidden="true" />
                      ) : (
                        <Plus className="w-3 h-3 shrink-0" aria-hidden="true" />
                      )}
                      {t(qa.labelKey)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export { OnboardingGuide as PortalGuidanceBar };
