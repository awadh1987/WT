import { FormEvent, useState } from 'react';
import { ArrowRight, Building2, Check, Shield, Truck, Users } from 'lucide-react';
import { BILLING_PLANS, validateTenantSlug } from '../data/phase1Schema';
import { PortalRole, TenantWorkspaceData } from '../types/erp';
import { HUB_OPTIONS } from '../utils/erpLogic';

export type HostPreviewKey = 'root' | 'wac-ye' | 'demo';

interface LandingPageProps {
  hostKey: HostPreviewKey;
  onChangeHostKey: (key: HostPreviewKey) => void;
  activeTenant: TenantWorkspaceData | null;
  onEnterPortal: (role: PortalRole) => void;
}

export function LandingPage({
  hostKey,
  onChangeHostKey,
  activeTenant,
  onEnterPortal,
}: LandingPageProps) {
  const [logoError, setLogoError] = useState(false);

  // Root-host onboarding form state (with mandatory "Other" custom options)
  const [onboardOrg, setOnboardOrg] = useState('');
  const [onboardSlug, setOnboardSlug] = useState('');
  const [onboardEmail, setOnboardEmail] = useState('');
  const [onboardPlan, setOnboardPlan] = useState('pro');
  const [onboardCycle, setOnboardCycle] = useState('monthly');
  const [onboardCycleOther, setOnboardCycleOther] = useState('');
  const [onboardHub, setOnboardHub] = useState('Aden FO');
  const [onboardHubOther, setOnboardHubOther] = useState('');
  const [onboardError, setOnboardError] = useState<string | null>(null);
  const [onboardSuccess, setOnboardSuccess] = useState<string | null>(null);

  function handleOnboardingSubmit(e: FormEvent) {
    e.preventDefault();
    setOnboardError(null);
    setOnboardSuccess(null);

    if (!onboardOrg.trim() || !onboardEmail.trim()) {
      setOnboardError('Organization name and administrator email are required.');
      return;
    }
    const slugCheck = validateTenantSlug(onboardSlug);
    if (!slugCheck.valid) {
      setOnboardError(slugCheck.error ?? 'Enter a valid subdomain slug.');
      return;
    }
    if (onboardCycle === 'other' && !onboardCycleOther.trim()) {
      setOnboardError('Specify your custom billing cycle when "Other" is selected.');
      return;
    }
    if (onboardHub === 'Other' && !onboardHubOther.trim()) {
      setOnboardError('Specify your primary Field Office / Hub when "Other" is selected.');
      return;
    }

    const dbName = `tenant_${slugCheck.normalized.replace(/-/g, '_')}`;
    setOnboardSuccess(
      `Provisioning request queued for ${slugCheck.normalized}.water-erp.online (isolated DB: ${dbName}).`,
    );
    setOnboardOrg('');
    setOnboardSlug('');
    setOnboardEmail('');
    setOnboardCycleOther('');
    setOnboardHubOther('');
  }

  // -------------------------------------------------------------------------
  // A. ROOT HOST (water-erp.online): SaaS Marketing, Pricing & Onboarding
  // -------------------------------------------------------------------------
  if (hostKey === 'root' || !activeTenant) {
    return (
      <div className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
        <header className="border-b border-slate-800 bg-[#0B1120]/95 sticky top-0 z-20">
          <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between gap-8">
            <a
              href="#top"
              className="text-base font-semibold tracking-tight text-slate-50 whitespace-nowrap shrink-0"
            >
              Water Trucking ERP
            </a>

            <nav aria-label="Platform navigation" className="hidden md:flex items-center gap-6 text-sm text-slate-300">
              <a href="#isolation" className="hover:text-white transition-colors whitespace-nowrap shrink-0">
                Isolation
              </a>
              <a href="#pricing" className="hover:text-white transition-colors whitespace-nowrap shrink-0">
                Pricing
              </a>
              <a href="#onboarding" className="hover:text-white transition-colors whitespace-nowrap shrink-0">
                Onboarding
              </a>
              <button
                type="button"
                onClick={() => onChangeHostKey('wac-ye')}
                className="hover:text-white transition-colors whitespace-nowrap shrink-0"
              >
                WAC Tenant Demo
              </button>
            </nav>

            <button
              type="button"
              onClick={() => onChangeHostKey('wac-ye')}
              className="px-4 py-2 text-xs font-medium text-white rounded-md transition-colors whitespace-nowrap shrink-0"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              Launch Tenant Portal
            </button>
          </div>
        </header>

        <main id="top" className="flex-1 max-w-6xl w-full mx-auto px-6 py-14 space-y-20">
          {/* Hero */}
          <section className="max-w-3xl space-y-6">
            <p className="text-xs font-mono text-[#1E8FBC]">
              water-erp.online · Multi-Tenant Water Trucking SaaS
            </p>
            <h1 className="text-4xl lg:text-5xl font-semibold tracking-tight text-slate-50 leading-tight [text-wrap:balance]">
              White-labeled water trucking ERP with dedicated PostgreSQL isolation per operator.
            </h1>
            <p className="text-base text-slate-400 leading-relaxed max-w-2xl">
              Manage 365-day health facility deliveries, locked UNICEF/WHO LTA rate cards,
              Waybill and FRC chlorine compliance, dual Client and Subcontractor invoicing, and
              automated HTTP 402 subscription billing gates from your own branded subdomain.
            </p>
            <div className="flex flex-wrap items-center gap-4 pt-2">
              <a
                href="#onboarding"
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white rounded-md transition-colors"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                Provision Dedicated Tenant
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </a>
              <button
                type="button"
                onClick={() => onChangeHostKey('wac-ye')}
                className="px-5 py-2.5 text-sm font-medium text-slate-200 border border-slate-700 hover:bg-slate-800/70 rounded-md transition-colors"
              >
                Preview wac-ye.water-erp.online
              </button>
            </div>
          </section>

          {/* Isolation Architecture */}
          <section id="isolation" className="space-y-6 border-t border-slate-800 pt-14">
            <div className="max-w-2xl space-y-2">
              <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
                Strict database-per-tenant isolation
              </h2>
              <p className="text-sm text-slate-400">
                Every operator receives an isolated PostgreSQL database (
                <code className="font-mono text-slate-200">tenant_&lt;slug&gt;</code>), host-bound
                sessions, and separate portals for Admins, Humanitarian Clients, and Fleet
                Subcontractors.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-2">
                <h3 className="text-base font-semibold text-slate-100">01. Zero Shared Business Tables</h3>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Deliveries, LTA rates, subcontractor margins, and invoices live exclusively inside
                  each tenant&apos;s dedicated PostgreSQL instance.
                </p>
              </div>
              <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-2">
                <h3 className="text-base font-semibold text-slate-100">02. Strict Portal RBAC</h3>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Clients verify deliveries and pay invoices without seeing subcontractor rates or
                  margins. Subcontractors log waybills without seeing LTA pricing.
                </p>
              </div>
              <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-2">
                <h3 className="text-base font-semibold text-slate-100">03. Subdomain White-Labeling</h3>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Logo, favicon, color palette, invoice prefixes, tax ID, and bank remittance blocks
                  load dynamically for each{' '}
                  <code className="font-mono text-slate-200">&lt;slug&gt;.water-erp.online</code>{' '}
                  host.
                </p>
              </div>
            </div>
          </section>

          {/* Pricing Plans */}
          <section id="pricing" className="space-y-6 border-t border-slate-800 pt-14">
            <div className="space-y-2">
              <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
                Transparent multi-tenant plans
              </h2>
              <p className="text-sm text-slate-400">
                All tiers include dedicated PostgreSQL provisioning, white-label branding, and
                automated billing gate management.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {BILLING_PLANS.map((plan) => (
                <div
                  key={plan.code}
                  className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 flex flex-col justify-between gap-6"
                >
                  <div>
                    <div className="flex items-baseline justify-between">
                      <h3 className="text-lg font-semibold text-slate-50">{plan.name}</h3>
                      <span className="text-xs font-mono text-slate-400">{plan.code}</span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{plan.audience}</p>
                    <div className="mt-5 flex items-baseline gap-1.5">
                      <span className="text-3xl font-semibold font-mono text-slate-50 tabular-nums">
                        ${plan.monthlyPriceUsd}
                      </span>
                      <span className="text-xs text-slate-400">USD / month</span>
                    </div>
                  </div>
                  <dl className="border-t border-slate-800 pt-4 space-y-2.5 text-sm">
                    <div className="flex justify-between">
                      <dt className="text-slate-400">Health facilities</dt>
                      <dd className="font-mono text-slate-100 tabular-nums">Up to {plan.maxFacilities}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">Subcontractors</dt>
                      <dd className="font-mono text-slate-100 tabular-nums">Up to {plan.maxSubcontractors}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">Custom domain</dt>
                      <dd className="text-slate-200">{plan.customDomain ? 'Included' : 'Subdomain only'}</dd>
                    </div>
                  </dl>
                  <a
                    href="#onboarding"
                    onClick={() => setOnboardPlan(plan.code)}
                    className="w-full text-center px-4 py-2 text-xs font-medium text-white rounded-md transition-colors"
                    style={{
                      backgroundColor:
                        plan.code === 'enterprise' ? 'var(--brand-primary)' : '#1E293B',
                    }}
                  >
                    Select {plan.name}
                  </a>
                </div>
              ))}
            </div>
          </section>

          {/* Tenant Onboarding Form */}
          <section id="onboarding" className="border-t border-slate-800 pt-14 grid grid-cols-1 lg:grid-cols-12 gap-8">
            <div className="lg:col-span-5 space-y-3">
              <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
                Onboard a new tenant workspace
              </h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                Reserve your organization&apos;s subdomain and provision an isolated PostgreSQL
                database pre-loaded with all 28 locked Yemen LTA destinations (
                <code className="font-mono text-slate-200">LRPS-9176019</code>).
              </p>
              <div className="pt-4 space-y-2 text-xs text-slate-400">
                <p className="font-medium text-slate-200">Active Tenant Subdomain Previews</p>
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => onChangeHostKey('wac-ye')}
                    className="text-[#1E8FBC] hover:underline font-mono"
                  >
                    wac-ye.water-erp.online
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={() => onChangeHostKey('demo')}
                    className="text-[#1E8FBC] hover:underline font-mono"
                  >
                    demo.water-erp.online
                  </button>
                </div>
              </div>
            </div>

            <form
              onSubmit={handleOnboardingSubmit}
              noValidate
              className="lg:col-span-7 border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-4"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="ob-org" className="block text-xs font-medium text-slate-300">
                    Organization Name
                  </label>
                  <input
                    id="ob-org"
                    type="text"
                    value={onboardOrg}
                    onChange={(e) => setOnboardOrg(e.target.value)}
                    placeholder="e.g. Red Sea Water Logistics Ltd"
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="ob-slug" className="block text-xs font-medium text-slate-300">
                    Subdomain Slug
                  </label>
                  <input
                    id="ob-slug"
                    type="text"
                    value={onboardSlug}
                    onChange={(e) => setOnboardSlug(e.target.value)}
                    placeholder="e.g. redsea-ye"
                    className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="ob-email" className="block text-xs font-medium text-slate-300">
                    Admin Email
                  </label>
                  <input
                    id="ob-email"
                    type="email"
                    value={onboardEmail}
                    onChange={(e) => setOnboardEmail(e.target.value)}
                    placeholder="admin@company.com"
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="ob-plan" className="block text-xs font-medium text-slate-300">
                    Plan Tier
                  </label>
                  <select
                    id="ob-plan"
                    value={onboardPlan}
                    onChange={(e) => setOnboardPlan(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
                  >
                    {BILLING_PLANS.map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name} (${p.monthlyPriceUsd}/mo)
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="ob-hub" className="block text-xs font-medium text-slate-300">
                    Primary Field Office / Hub
                  </label>
                  <select
                    id="ob-hub"
                    value={onboardHub}
                    onChange={(e) => setOnboardHub(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
                  >
                    {HUB_OPTIONS.map((hub) => (
                      <option key={hub} value={hub}>
                        {hub}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="ob-cycle" className="block text-xs font-medium text-slate-300">
                    Billing Cycle
                  </label>
                  <select
                    id="ob-cycle"
                    value={onboardCycle}
                    onChange={(e) => setOnboardCycle(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
                  >
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                    <option value="other">Other (Specify)</option>
                  </select>
                </div>
              </div>

              {onboardHub === 'Other' && (
                <div className="space-y-1.5">
                  <label htmlFor="ob-hub-other" className="block text-xs font-medium text-slate-300">
                    Specify Primary Field Office / Hub
                  </label>
                  <input
                    id="ob-hub-other"
                    type="text"
                    value={onboardHubOther}
                    onChange={(e) => setOnboardHubOther(e.target.value)}
                    placeholder="e.g. Marib East Operations Hub"
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
                  />
                </div>
              )}

              {onboardCycle === 'other' && (
                <div className="space-y-1.5">
                  <label htmlFor="ob-cycle-other" className="block text-xs font-medium text-slate-300">
                    Specify Custom Billing Cycle
                  </label>
                  <input
                    id="ob-cycle-other"
                    type="text"
                    value={onboardCycleOther}
                    onChange={(e) => setOnboardCycleOther(e.target.value)}
                    placeholder="e.g. Bi-Annual LTA Milestone"
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
                  />
                </div>
              )}

              {onboardError && (
                <p role="alert" className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
                  {onboardError}
                </p>
              )}
              {onboardSuccess && (
                <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2 inline-flex items-center gap-2 w-full">
                  <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{onboardSuccess}</span>
                </p>
              )}

              <button
                type="submit"
                className="w-full px-4 py-2.5 text-sm font-medium text-white rounded-md transition-colors"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                Request Tenant Provisioning
              </button>
            </form>
          </section>
        </main>

        <footer className="border-t border-slate-800 py-5 px-6">
          <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs text-slate-400">
            <span>Water Trucking Multi-Tenant SaaS ERP · Root Host (water-erp.online)</span>
            <HostPreviewSwitcher hostKey={hostKey} onChangeHostKey={onChangeHostKey} />
          </div>
        </footer>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // B. SUBDOMAIN-ISOLATED TENANT HOME LANDING PAGE (<slug>.water-erp.online)
  // Strictly isolated to activeTenant's white-label branding & 3 portal entries.
  // -------------------------------------------------------------------------
  const { branding, info } = activeTenant;

  return (
    <div className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
      <header className="border-b border-slate-800 bg-[#0B1120]">
        <div className="max-w-5xl mx-auto px-6 py-4 flex items-center justify-between gap-8">
          <div className="flex items-center gap-3 min-w-0">
            {!logoError ? (
              <img
                src={branding.logoUrl}
                alt={branding.displayName}
                referrerPolicy="no-referrer"
                onError={() => setLogoError(true)}
                className="h-9 w-auto object-contain shrink-0"
              />
            ) : (
              <div
                className="h-9 w-9 rounded flex items-center justify-center text-xs font-bold text-white shrink-0"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                {info.slug?.slice(0, 3).toUpperCase()}
              </div>
            )}
            <span className="text-base font-semibold text-slate-50 truncate">
              {branding.displayName}
            </span>
          </div>

          <div className="flex items-center gap-4 text-xs text-slate-400 font-mono shrink-0">
            <span className="hidden sm:inline">{info.subdomain}</span>
            <button
              type="button"
              onClick={() => onEnterPortal('wac_admin')}
              className="px-4 py-2 text-xs font-sans font-medium text-white rounded-md transition-colors whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              Admin Sign In
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-6 py-16 flex flex-col justify-center space-y-12">
        <div className="space-y-4 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-slate-400">
            <span>{info.subdomain}</span>
            <span aria-hidden="true">·</span>
            <span>Dedicated Workspace</span>
            <span aria-hidden="true">·</span>
            <span>Tax ID: {branding.taxId}</span>
          </div>
          <h1 className="text-3xl lg:text-4xl font-semibold tracking-tight text-slate-50 leading-tight [text-wrap:balance]">
            {branding.displayName} Water Trucking Operations Portal
          </h1>
          <p className="text-sm text-slate-400 leading-relaxed">
            Select your authorized portal below to access isolated delivery schedules, waybill
            verification, and invoicing. Sessions are host-bound to{' '}
            <code className="text-slate-200">{info.subdomain}</code>.
          </p>
        </div>

        {/* 3 Role-Isolated Portal Entry Cards */}
        <section
          aria-label="Portal selection"
          className="grid grid-cols-1 md:grid-cols-3 gap-6"
        >
          <button
            type="button"
            onClick={() => onEnterPortal('wac_admin')}
            className="text-left border border-slate-800 hover:border-slate-600 rounded-lg bg-[#0F172A] p-6 flex flex-col justify-between gap-6 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC]"
          >
            <div className="space-y-3">
              <div
                className="w-10 h-10 rounded-md flex items-center justify-center text-white"
                style={{ backgroundColor: 'var(--brand-primary)' }}
              >
                <Shield className="w-5 h-5" aria-hidden="true" />
              </div>
              <h2 className="text-lg font-semibold text-slate-50">Admin Portal</h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                Executive KPIs, facilities, locked LTA rates, subcontractor margins, Client &amp;
                Subcontractor invoicing, white-label branding, and subscription billing.
              </p>
            </div>
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-100">
              Enter Admin Portal
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            onClick={() => onEnterPortal('client_who')}
            className="text-left border border-slate-800 hover:border-slate-600 rounded-lg bg-[#0F172A] p-6 flex flex-col justify-between gap-6 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC]"
          >
            <div className="space-y-3">
              <div
                className="w-10 h-10 rounded-md flex items-center justify-center text-white"
                style={{ backgroundColor: 'var(--brand-secondary)' }}
              >
                <Building2 className="w-5 h-5" aria-hidden="true" />
              </div>
              <h2 className="text-lg font-semibold text-slate-50">Client Portal</h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                Contracted health facilities, daily delivery &amp; FRC chlorine verification,
                downloadable Client Invoices, and payment receipt submission.
              </p>
            </div>
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-100">
              Enter Client Portal
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            onClick={() => onEnterPortal('subcontractor')}
            className="text-left border border-slate-800 hover:border-slate-600 rounded-lg bg-[#0F172A] p-6 flex flex-col justify-between gap-6 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC]"
          >
            <div className="space-y-3">
              <div
                className="w-10 h-10 rounded-md flex items-center justify-center text-white"
                style={{ backgroundColor: 'var(--brand-accent)' }}
              >
                <Truck className="w-5 h-5" aria-hidden="true" />
              </div>
              <h2 className="text-lg font-semibold text-slate-50">Subcontractor Portal</h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                365-day delivery matrix entry, Waybill/DN &amp; tanker hygiene compliance logs,
                Subcontractor Invoice submission, and payout tracking.
              </p>
            </div>
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-100">
              Enter Subcontractor Portal
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </span>
          </button>
        </section>

        <div className="border-t border-slate-800 pt-6 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-400">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-slate-500" aria-hidden="true" />
            <span>
              Support: <span className="text-slate-300">{branding.supportEmail}</span> ·{' '}
              <span className="font-mono text-slate-300">{branding.supportPhone}</span>
            </span>
          </div>
          <span className="text-slate-500 max-w-md truncate">{branding.footerText}</span>
        </div>
      </main>

      <footer className="border-t border-slate-800 py-4 px-6">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <span>{branding.displayName} · Isolated Tenant Host</span>
          <HostPreviewSwitcher hostKey={hostKey} onChangeHostKey={onChangeHostKey} />
        </div>
      </footer>
    </div>
  );
}

function HostPreviewSwitcher({
  hostKey,
  onChangeHostKey,
}: {
  hostKey: HostPreviewKey;
  onChangeHostKey: (k: HostPreviewKey) => void;
}) {
  return (
    <div className="flex items-center gap-2" role="group" aria-label="Switch host subdomain preview">
      <span className="text-slate-500">Host preview:</span>
      {(
        [
          { key: 'root', label: 'water-erp.online' },
          { key: 'wac-ye', label: 'wac-ye.water-erp.online' },
          { key: 'demo', label: 'demo.water-erp.online' },
        ] as const
      ).map((item) => (
        <button
          key={item.key}
          type="button"
          aria-pressed={hostKey === item.key}
          onClick={() => onChangeHostKey(item.key)}
          className={`px-2 py-1 rounded font-mono text-xs transition-colors ${
            hostKey === item.key
              ? 'bg-slate-800 text-slate-100'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
