import { FormEvent, useState } from 'react';
import { Check, Copy, Database, Plus } from 'lucide-react';
import {
  BILLING_PLANS,
  ProvisionedTenant,
  ROOT_DOMAIN,
  buildProvisionerCliCommand,
  deriveTenantDbName,
  validateTenantSlug,
} from '../data/phase1Schema';

interface ProvisionerConsoleProps {
  tenants: ProvisionedTenant[];
  onProvisionTenant: (tenant: ProvisionedTenant) => void;
}

export function ProvisionerConsole({ tenants, onProvisionTenant }: ProvisionerConsoleProps) {
  const [slug, setSlug] = useState('demo-water');
  const [orgName, setOrgName] = useState('Aden Coastal Logistics Ltd');
  const [planCode, setPlanCode] = useState('pro');
  const [billingCycle, setBillingCycle] = useState('monthly');
  const [billingCycleOther, setBillingCycleOther] = useState('');
  const [brandPrimary, setBrandPrimary] = useState('#1B54B2');
  const [brandSecondary, setBrandSecondary] = useState('#1E8FBC');
  const [brandAccent, setBrandAccent] = useState('#B88B00');
  const [formError, setFormError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastProvisionedCli, setLastProvisionedCli] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const slugCheck = validateTenantSlug(slug);
  const previewSubdomain = slugCheck.valid ? `${slugCheck.normalized}.${ROOT_DOMAIN}` : `<slug>.${ROOT_DOMAIN}`;
  const previewDbName = slugCheck.valid ? deriveTenantDbName(slugCheck.normalized) : 'tenant_<slug>';

  const liveCliCommand = buildProvisionerCliCommand({
    slug: slugCheck.valid ? slugCheck.normalized : 'wac-ye',
    orgName: orgName.trim() || 'Alwehda Alarabia Oil Services Co Ltd',
    subdomain: slugCheck.valid ? `${slugCheck.normalized}.${ROOT_DOMAIN}` : `wac-ye.${ROOT_DOMAIN}`,
    planCode,
    billingCycle,
    billingCycleOther,
  });

  const cliCommand = !slug.trim() && lastProvisionedCli ? lastProvisionedCli : liveCliCommand;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFeedback(null);

    const check = validateTenantSlug(slug);
    if (!check.valid) {
      setFormError(check.error ?? 'Invalid tenant slug.');
      return;
    }
    if (!orgName.trim()) {
      setFormError('Organization display name is required.');
      return;
    }
    if (billingCycle === 'other' && !billingCycleOther.trim()) {
      setFormError('Specify a custom billing cycle when "Other" is selected.');
      return;
    }
    if (tenants.some((t) => t.slug === check.normalized)) {
      setFormError(`Tenant "${check.normalized}" is already registered in wac_platform_master.`);
      return;
    }

    const dbName = deriveTenantDbName(check.normalized);
    const subdomain = `${check.normalized}.${ROOT_DOMAIN}`;
    const provisionedCli = buildProvisionerCliCommand({
      slug: check.normalized,
      orgName: orgName.trim(),
      subdomain,
      planCode,
      billingCycle,
      billingCycleOther,
    });
    setLastProvisionedCli(provisionedCli);

    onProvisionTenant({
      slug: check.normalized,
      orgName: orgName.trim(),
      subdomain,
      dbName,
      planCode,
      billingCycle: billingCycle === 'other' ? billingCycleOther.trim() : billingCycle,
      subscriptionStatus: 'active',
      brandPrimary,
      brandSecondary,
      brandAccent,
      adminEmail: `admin@${subdomain}`,
      ltaRatesSeeded: 28,
    });

    setFeedback(`Provisioned isolated database ${dbName} and registered ${subdomain} in wac_platform_master.`);
    setSlug('');
    setOrgName('');
    setBillingCycleOther('');
  }

  function handleCopyCli() {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(cliCommand).catch(() => {});
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-2 border-b border-slate-800 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            Tenant Database Provisioner
          </h2>
          <span className="text-xs font-mono text-slate-400">
            backend/tenant_provisioner.py
          </span>
        </div>
        <p className="text-sm text-slate-400 max-w-3xl leading-relaxed">
          Validates the tenant slug against strict SQL identifier rules, creates an isolated{' '}
          <code className="text-slate-200">tenant_&lt;slug&gt;</code> PostgreSQL database, applies{' '}
          <code className="text-slate-200">tenant_schema.sql</code> with all 28 locked LTA rates,
          and seeds white-label branding plus a salted <code className="text-slate-200">scrypt</code>{' '}
          Tenant Admin account.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <form
          onSubmit={handleSubmit}
          noValidate
          className="lg:col-span-6 border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-5"
        >
          <h3 className="text-base font-semibold text-slate-100">Provision Isolated Tenant</h3>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="tenant-slug" className="block text-xs font-medium text-slate-300">
                Tenant Slug
              </label>
              <input
                id="tenant-slug"
                type="text"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="e.g. wac-ye"
                className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="tenant-plan" className="block text-xs font-medium text-slate-300">
                Billing Plan
              </label>
              <select
                id="tenant-plan"
                value={planCode}
                onChange={(e) => setPlanCode(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
              >
                {BILLING_PLANS.map((plan) => (
                  <option key={plan.code} value={plan.code}>
                    {plan.name} (${plan.monthlyPriceUsd}/mo)
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="tenant-org" className="block text-xs font-medium text-slate-300">
              Organization Name
            </label>
            <input
              id="tenant-org"
              type="text"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              placeholder="e.g. Alwehda Alarabia Oil Services Co Ltd"
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="billing-cycle" className="block text-xs font-medium text-slate-300">
                Billing Cycle
              </label>
              <select
                id="billing-cycle"
                value={billingCycle}
                onChange={(e) => setBillingCycle(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
              >
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="annual">Annual</option>
                <option value="other">Other (Specify)</option>
              </select>
            </div>

            {billingCycle === 'other' && (
              <div className="space-y-1.5">
                <label
                  htmlFor="billing-cycle-other"
                  className="block text-xs font-medium text-slate-300"
                >
                  Custom Billing Cycle
                </label>
                <input
                  id="billing-cycle-other"
                  type="text"
                  value={billingCycleOther}
                  onChange={(e) => setBillingCycleOther(e.target.value)}
                  placeholder="e.g. Bi-Annual Milestone"
                  className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-3 gap-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="color-primary" className="block text-xs font-medium text-slate-300">
                Primary
              </label>
              <div className="flex items-center gap-2 bg-[#0B1120] border border-slate-700 rounded-md px-2 py-1.5">
                <input
                  id="color-primary"
                  type="color"
                  value={brandPrimary}
                  onChange={(e) => setBrandPrimary(e.target.value)}
                  className="w-6 h-6 bg-transparent border-0 cursor-pointer"
                />
                <span className="font-mono text-xs text-slate-300">{brandPrimary}</span>
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="color-secondary" className="block text-xs font-medium text-slate-300">
                Secondary
              </label>
              <div className="flex items-center gap-2 bg-[#0B1120] border border-slate-700 rounded-md px-2 py-1.5">
                <input
                  id="color-secondary"
                  type="color"
                  value={brandSecondary}
                  onChange={(e) => setBrandSecondary(e.target.value)}
                  className="w-6 h-6 bg-transparent border-0 cursor-pointer"
                />
                <span className="font-mono text-xs text-slate-300">{brandSecondary}</span>
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="color-accent" className="block text-xs font-medium text-slate-300">
                Accent
              </label>
              <div className="flex items-center gap-2 bg-[#0B1120] border border-slate-700 rounded-md px-2 py-1.5">
                <input
                  id="color-accent"
                  type="color"
                  value={brandAccent}
                  onChange={(e) => setBrandAccent(e.target.value)}
                  className="w-6 h-6 bg-transparent border-0 cursor-pointer"
                />
                <span className="font-mono text-xs text-slate-300">{brandAccent}</span>
              </div>
            </div>
          </div>

          <div className="border-t border-slate-800 pt-4 space-y-2 text-xs font-mono text-slate-400">
            <div className="flex justify-between gap-4">
              <span>Isolated PostgreSQL DB:</span>
              <span className="text-slate-100">{previewDbName}</span>
            </div>
            <div className="flex justify-between gap-4">
              <span>Subdomain Host:</span>
              <span className="text-[#1E8FBC]">{previewSubdomain}</span>
            </div>
          </div>

          {formError && (
            <p role="alert" className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
              {formError}
            </p>
          )}

          {feedback && (
            <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2">
              {feedback}
            </p>
          )}

          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#1B54B2] hover:bg-[#174696] rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E8FBC]"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            Provision Isolated Tenant (Dry-Run)
          </button>
        </form>

        <div className="lg:col-span-6 space-y-6">
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-100">Generated Provisioning Command</h3>
              <button
                type="button"
                onClick={handleCopyCli}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded transition-colors"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="p-3.5 rounded-md bg-[#0B1120] border border-slate-800 text-xs font-mono text-slate-200 overflow-x-auto whitespace-pre-wrap break-all">
              {cliCommand}
            </pre>
            <p className="text-xs text-slate-400">
              Run after <code className="text-slate-300">docker compose up -d</code> with{' '}
              <code className="text-slate-300">POSTGRES_PASSWORD</code> and{' '}
              <code className="text-slate-300">DEFAULT_TENANT_ADMIN_PASSWORD</code> set in{' '}
              <code className="text-slate-300">.env</code>.
            </p>
          </div>

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Database className="w-4 h-4 text-[#1E8FBC]" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-slate-100">
                  Isolated Tenant Databases ({tenants.length})
                </h3>
              </div>
              <span className="text-xs font-mono text-slate-400">0 shared business tables</span>
            </div>
            <div className="divide-y divide-slate-800/80">
              {tenants.map((tenant) => (
                <div key={tenant.slug} className="px-5 py-4 space-y-1.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-100">{tenant.orgName}</span>
                    <span className="text-xs font-mono text-emerald-400">
                      {tenant.subscriptionStatus}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-400">
                    <span>DB: {tenant.dbName}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#1E8FBC]">{tenant.subdomain}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{tenant.ltaRatesSeeded} LTA rates</span>
                  </div>
                  <div className="text-xs text-slate-400">
                    Admin: <span className="font-mono text-slate-300">{tenant.adminEmail}</span> · Plan:{' '}
                    <span className="capitalize text-slate-200">{tenant.planCode}</span> ({tenant.billingCycle})
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
