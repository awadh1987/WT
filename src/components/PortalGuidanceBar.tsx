import { useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { TenantWorkspaceData, WtsPortalRole } from '../types/erp';

export interface GuidanceStepItem {
  id: string;
  labelKey: string;
  descKey: string;
  done: boolean;
  actionTab?: string;
  openSyncHub?: boolean;
}

interface PortalGuidanceBarProps {
  workspace: TenantWorkspaceData;
  activeRole: WtsPortalRole;
  onNavigateTab: (tab: string) => void;
  onOpenSyncHub: () => void;
}

export function PortalGuidanceBar({
  workspace,
  activeRole,
  onNavigateTab,
  onOpenSyncHub,
}: PortalGuidanceBarProps) {
  const { t, dir } = useI18n();
  const storageKey = `wts_guide_collapsed_${workspace.info.slug ?? 'tenant'}_${activeRole}`;
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(storageKey) === '1';
    } catch {
      return false;
    }
  });

  const steps = useMemo<GuidanceStepItem[]>(() => {
    const hasBranding = Boolean(workspace.branding.displayName && workspace.branding.primaryColor);
    const hasClients = workspace.clients.length > 0;
    const hasSubs = workspace.subcontractors.length > 0;
    const hasFacilities = workspace.facilities.length > 0;
    const hasApprovedSource = (workspace.waterSources ?? []).some((s) => s.approvalStatus === 'approved');
    const hasDeliveries = workspace.deliveries.some((d) => !d.deletedAt && d.qtyLiters > 0);
    const hasVerifiedDeliveries = workspace.deliveries.some((d) => !d.deletedAt && (d.podSigned || d.status === 'Verified'));
    const hasInvoices = (workspace.clientInvoices?.length ?? 0) > 0 || (workspace.settlementLedger?.length ?? 0) > 0;

    if (activeRole === 'vendor_admin') {
      return [
        { id: 'branding', labelKey: 'guide.admin.branding', descKey: 'guide.admin.brandingDesc', done: hasBranding, actionTab: 'branding' },
        { id: 'entities', labelKey: 'guide.admin.entities', descKey: 'guide.admin.entitiesDesc', done: hasClients && hasSubs && hasFacilities, actionTab: 'control-plane' },
        { id: 'sources', labelKey: 'guide.admin.sources', descKey: 'guide.admin.sourcesDesc', done: hasApprovedSource, actionTab: 'control-plane' },
        { id: 'workbook', labelKey: 'guide.admin.workbook', descKey: 'guide.admin.workbookDesc', done: hasDeliveries, actionTab: 'workbook' },
        { id: 'verify', labelKey: 'guide.admin.verify', descKey: 'guide.admin.verifyDesc', done: hasVerifiedDeliveries, actionTab: 'waybill-log' },
        { id: 'finance', labelKey: 'guide.admin.finance', descKey: 'guide.admin.financeDesc', done: hasInvoices, actionTab: 'accounting-gl' },
      ];
    }

    if (activeRole === 'client_portal') {
      return [
        { id: 'facilities', labelKey: 'guide.client.facilities', descKey: 'guide.client.facilitiesDesc', done: hasFacilities, actionTab: 'workbook' },
        { id: 'lab', labelKey: 'guide.client.lab', descKey: 'guide.client.labDesc', done: hasApprovedSource, actionTab: 'client-home' },
        { id: 'deliveries', labelKey: 'guide.client.deliveries', descKey: 'guide.client.deliveriesDesc', done: hasDeliveries, actionTab: 'matrix' },
        { id: 'greenlight', labelKey: 'guide.client.greenlight', descKey: 'guide.client.greenlightDesc', done: hasVerifiedDeliveries, actionTab: 'client-home' },
      ];
    }

    if (activeRole === 'subcontractor_portal') {
      const hasTankers = (workspace.fleetTankers?.length ?? 0) > 0;
      return [
        { id: 'fleet', labelKey: 'guide.sub.fleet', descKey: 'guide.sub.fleetDesc', done: hasTankers, actionTab: 'subcontractor-home' },
        { id: 'rates', labelKey: 'guide.sub.rates', descKey: 'guide.sub.ratesDesc', done: workspace.subcontractorRates.length > 0, actionTab: 'workbook' },
        { id: 'log', labelKey: 'guide.sub.log', descKey: 'guide.sub.logDesc', done: hasDeliveries, actionTab: 'matrix' },
        { id: 'payout', labelKey: 'guide.sub.payout', descKey: 'guide.sub.payoutDesc', done: hasVerifiedDeliveries, actionTab: 'subcontractor-home' },
      ];
    }

    if (activeRole === 'water_source_portal') {
      const hasLabTests = (workspace.waterQualityTests?.length ?? 0) > 0;
      return [
        { id: 'registry', labelKey: 'guide.source.registry', descKey: 'guide.source.registryDesc', done: (workspace.waterSources?.length ?? 0) > 0, actionTab: 'source-home' },
        { id: 'lab', labelKey: 'guide.source.lab', descKey: 'guide.source.labDesc', done: hasLabTests, actionTab: 'source-home' },
        { id: 'approved', labelKey: 'guide.source.approved', descKey: 'guide.source.approvedDesc', done: hasApprovedSource, actionTab: 'workbook' },
      ];
    }

    // beneficiary_portal
    return [
      { id: 'schedule', labelKey: 'guide.ben.schedule', descKey: 'guide.ben.scheduleDesc', done: hasFacilities, actionTab: 'beneficiary-home' },
      { id: 'inspect', labelKey: 'guide.ben.inspect', descKey: 'guide.ben.inspectDesc', done: hasDeliveries, actionTab: 'beneficiary-home' },
      { id: 'pod', labelKey: 'guide.ben.pod', descKey: 'guide.ben.podDesc', done: hasVerifiedDeliveries, actionTab: 'beneficiary-home' },
    ];
  }, [workspace, activeRole]);

  const completedCount = steps.filter((s) => s.done).length;
  const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;

  function toggleCollapsed() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(storageKey, next ? '1' : '0');
      } catch { /* ignore */ }
      return next;
    });
  }

  return (
    <section
      dir={dir}
      aria-label={t('guide.title')}
      className="rounded-xl border border-slate-800 bg-[#0F172A]/95 overflow-hidden"
    >
      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-start">
          <Compass className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
          <div>
            <div className="text-xs font-semibold text-slate-100">
              {t('guide.title')} · {t(`role.${activeRole}`)}
            </div>
            <div className="text-[11px] text-slate-400">
              {t('guide.progress', { done: String(completedCount), total: String(steps.length), pct: String(pct) })}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="w-28 h-2 rounded-full bg-slate-800 overflow-hidden hidden sm:block">
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${pct}%`, backgroundColor: pct === 100 ? '#10B981' : 'var(--brand-primary)' }}
            />
          </div>
          <button
            type="button"
            onClick={toggleCollapsed}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-700 text-xs text-slate-300 hover:text-white hover:bg-slate-800"
          >
            {collapsed ? t('guide.expand') : t('guide.collapse')}
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="px-4 pb-4 pt-1 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 border-t border-slate-800/80">
          {steps.map((step) => (
            <button
              key={step.id}
              type="button"
              onClick={() => {
                if (step.openSyncHub) onOpenSyncHub();
                else if (step.actionTab) onNavigateTab(step.actionTab);
              }}
              className={`rounded-lg border p-3 text-start transition-colors flex items-start justify-between gap-2 ${
                step.done
                  ? 'border-emerald-800/60 bg-emerald-950/20 hover:bg-emerald-950/35'
                  : 'border-slate-700/80 bg-[#0B1120] hover:border-sky-600/70'
              }`}
            >
              <div className="flex items-start gap-2 min-w-0">
                {step.done ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <Circle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <div className={`text-xs font-semibold ${step.done ? 'text-emerald-200' : 'text-slate-100'}`}>
                    {t(step.labelKey)}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">{t(step.descKey)}</div>
                </div>
              </div>
              <ArrowRight className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-1 rtl:rotate-180" aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
