import { FormEvent, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  Copy,
  Database,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  Unlock,
  Users,
  X,
} from 'lucide-react';
import { useAsyncLock, useUnsavedChangesGuard } from '../../hooks/useAsyncLock';
import { useProcessingFeedback } from '../../context/ProcessingFeedbackContext';
import {
  DomainVerifyResult,
  PlatformBackupRow,
  PlatformBillingPlan,
  PlatformRole,
  PlatformTenantDetail,
  formatBytes,
  formatDateTime,
  formatShortDate,
  saFetch,
  statusBadgeClass,
} from './types';

const FEATURE_FLAG_META: Array<{ key: string; label: string; desc: string }> = [
  { key: 'excel_sync', label: 'Excel Round-Trip Sync', desc: 'Workbook export/import adapters' },
  { key: 'whatsapp_notifications', label: 'WhatsApp Notifications', desc: 'Outbound WA templates & dispatch alerts' },
  { key: 'partner_invites', label: 'Partner Portal Invites', desc: 'Hidden time-limited partner links' },
  { key: 'standard_forms', label: 'Standard Forms (F-01 to F-09)', desc: 'Printable operational compliance forms' },
  { key: 'capa_alerts', label: 'Automated CAPA Alerts', desc: '48h auto-CAPA & asset isolation triggers' },
  { key: 'custom_branding', label: 'White-Label Custom Branding', desc: 'Custom logo, favicon, and theme colors' },
];

export function ProvisionTenantModal({
  rootDomain,
  plans,
  onClose,
  onProvisioned,
}: {
  rootDomain: string;
  plans: PlatformBillingPlan[];
  onClose: () => void;
  onProvisioned: () => void;
}) {
  const { runLocked } = useAsyncLock();
  const { runWithFeedback, setProgress } = useProcessingFeedback();
  const [slug, setSlug] = useState('');
  const [orgName, setOrgName] = useState('');
  const [planCode, setPlanCode] = useState('pro');
  const [billingCycle, setBillingCycle] = useState('monthly');
  const [trialDays, setTrialDays] = useState(14);
  const [adminEmail, setAdminEmail] = useState('');
  const [adminName, setAdminName] = useState('Tenant Administrator');
  const [brandPrimary, setBrandPrimary] = useState('#0F766E');
  const [brandSecondary, setBrandSecondary] = useState('#0284C7');
  const [brandAccent, setBrandAccent] = useState('#D97706');
  const [dryRun, setDryRun] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    slug: string;
    subdomain: string;
    db_name: string;
    admin_email: string;
    dry_run: boolean;
    initial_admin_password: string | null;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  useUnsavedChangesGuard(Boolean((slug || orgName) && !result));

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('provision-tenant', async ({ idempotencyKey }) => {
      setError(null);
      setSubmitting(true);
      try {
        const data = await runWithFeedback(
          async () => {
            setProgress(dryRun ? 'Validating slug, DNS & schema plan...' : `Creating isolated database tenant_${slug.trim().toLowerCase()}...`, 40);
            const res = await saFetch<{
              slug: string;
              subdomain: string;
              db_name: string;
              admin_email: string;
              dry_run: boolean;
              initial_admin_password: string | null;
            }>('/api/platform/tenants', {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({
                slug: slug.trim().toLowerCase(),
                org_name: orgName.trim(),
                plan_code: planCode,
                billing_cycle: billingCycle,
                trial_days: Number(trialDays) || 0,
                admin_email: adminEmail.trim() || undefined,
                admin_full_name: adminName.trim() || 'Tenant Administrator',
                brand_primary: brandPrimary,
                brand_secondary: brandSecondary,
                brand_accent: brandAccent,
                dry_run: dryRun,
              }),
            });
            setProgress('Finalizing tenant registry & cache...', 90);
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: dryRun ? 'Running tenant provisioning dry-run...' : `Provisioning isolated tenant ${slug.trim().toLowerCase()}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: dryRun ? 'Dry-run validation passed' : `Provisioned tenant ${slug.trim().toLowerCase()}`,
          },
        );
        setResult(data);
        if (!data.dry_run) {
          onProvisioned();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Provisioning failed.');
      } finally {
        setSubmitting(false);
      }
    });
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-2xl rounded-xl border border-slate-700 bg-[#0F172A] shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-50">Provision Isolated Tenant</h2>
            <p className="text-xs text-slate-400">
              Creates a dedicated PostgreSQL database (<code className="font-mono text-sky-300">tenant_&lt;slug&gt;</code>) and initial <code className="font-mono">vendor_admin</code>.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-1.5 text-slate-400 hover:text-white rounded-md hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {result ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-emerald-800/70 bg-emerald-950/40 p-4 space-y-2 text-xs">
                <div className="font-semibold text-emerald-300 text-sm">
                  {result.dry_run ? 'Dry-Run Validation Passed' : 'Isolated Tenant Provisioned'}
                </div>
                <div className="grid grid-cols-2 gap-2 font-mono text-slate-200">
                  <div>Subdomain: {result.subdomain}</div>
                  <div>Database: {result.db_name}</div>
                  <div>Admin Email: {result.admin_email}</div>
                  <div>Mode: {result.dry_run ? 'DRY RUN' : 'LIVE'}</div>
                </div>
              </div>

              {result.initial_admin_password && (
                <div className="rounded-lg border border-amber-700/80 bg-amber-950/40 p-4 space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
                    <AlertTriangle className="w-4 h-4" />
                    One-Time Initial Admin Password (shown once — never stored in audit logs)
                  </div>
                  <div className="flex items-center gap-2">
                    <code
                      dir="ltr"
                      className="flex-1 px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-xs text-amber-200 select-all"
                    >
                      {result.initial_admin_password}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(result.initial_admin_password || '');
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 2000);
                      }}
                      className="inline-flex items-center gap-1 px-3 py-2 text-xs rounded bg-slate-800 hover:bg-slate-700 text-slate-100"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2">
                {result.dry_run && (
                  <button
                    type="button"
                    onClick={() => {
                      setResult(null);
                      setDryRun(false);
                    }}
                    className="px-4 py-2 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white"
                  >
                    Switch to Live Provisioning
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200"
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Tenant Slug</span>
                  <input
                    type="text"
                    dir="ltr"
                    required
                    value={slug}
                    onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                    placeholder="aden-logistics"
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                  />
                  <span className="text-[11px] font-mono text-slate-400">
                    https://{slug || '<slug>'}.{rootDomain}
                  </span>
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Organization Legal Name</span>
                  <input
                    type="text"
                    required
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    placeholder="Aden Coastal Water Logistics Ltd"
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Plan Tier</span>
                  <select
                    value={planCode}
                    onChange={(e) => setPlanCode(e.target.value)}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                  >
                    {(plans.length > 0
                      ? plans
                      : [
                          { code: 'starter', name: 'Starter', monthly_price_usd: 49 },
                          { code: 'pro', name: 'Professional', monthly_price_usd: 129 },
                          { code: 'enterprise', name: 'Enterprise', monthly_price_usd: 299 },
                        ]
                    ).map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name} (${p.monthly_price_usd}/mo)
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Billing Cycle</span>
                  <select
                    value={billingCycle}
                    onChange={(e) => setBillingCycle(e.target.value)}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                  >
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Trial Days (0 = Active)</span>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={trialDays}
                    onChange={(e) => setTrialDays(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Initial Admin Email</span>
                  <input
                    type="email"
                    dir="ltr"
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    placeholder={`admin@${slug || 'slug'}.${rootDomain}`}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300 font-medium">Initial Admin Full Name</span>
                  <input
                    type="text"
                    value={adminName}
                    onChange={(e) => setAdminName(e.target.value)}
                    className="w-full px-3 py-2 rounded-md bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </label>
              </div>

              <div className="grid grid-cols-3 gap-3">
                {[
                  { label: 'Primary', val: brandPrimary, set: setBrandPrimary },
                  { label: 'Secondary', val: brandSecondary, set: setBrandSecondary },
                  { label: 'Accent', val: brandAccent, set: setBrandAccent },
                ].map((c) => (
                  <label key={c.label} className="space-y-1 text-xs">
                    <span className="text-slate-400">{c.label}</span>
                    <div className="flex items-center gap-2 px-2 py-1.5 rounded bg-[#0B1120] border border-slate-700">
                      <input type="color" value={c.val} onChange={(e) => c.set(e.target.value)} className="w-5 h-5 bg-transparent border-0" />
                      <span dir="ltr" className="font-mono text-[11px] text-slate-200">{c.val}</span>
                    </div>
                  </label>
                ))}
              </div>

              <label className="flex items-center gap-2.5 p-3 rounded-lg bg-[#0B1120] border border-slate-800 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={dryRun}
                  onChange={(e) => setDryRun(e.target.checked)}
                  className="rounded border-slate-600"
                />
                <span>
                  <strong>Dry-Run Validation Only</strong> — validate slug and config without creating a PostgreSQL database yet
                </span>
              </label>

              {error && (
                <p role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3 py-2">
                  {error}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white disabled:opacity-60"
                >
                  {submitting
                    ? 'Provisioning...'
                    : dryRun
                      ? 'Validate Dry-Run'
                      : 'Provision Live Database'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

type DrawerTab = 'overview' | 'quotas' | 'flags' | 'branding' | 'users' | 'backups' | 'catalog' | 'archive';

export function TenantDetailDrawer({
  slug,
  platformRole,
  plans,
  onClose,
  onChanged,
}: {
  slug: string;
  platformRole: PlatformRole;
  plans: PlatformBillingPlan[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const canEditBilling = platformRole === 'owner' || platformRole === 'billing_ops';
  const isOwner = platformRole === 'owner';
  const { runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();

  const [tab, setTab] = useState<DrawerTab>('overview');
  const [detail, setDetail] = useState<PlatformTenantDetail | null>(null);
  const [backups, setBackups] = useState<PlatformBackupRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Status form
  const [nextStatus, setNextStatus] = useState<'trial' | 'active' | 'past_due' | 'suspended'>('active');
  const [statusReason, setStatusReason] = useState('');
  const [graceUntil, setGraceUntil] = useState('');

  // Quotas & Plan form
  const [planTier, setPlanTier] = useState('enterprise');
  const [billingCycle, setBillingCycle] = useState('monthly');
  const [periodEnd, setPeriodEnd] = useState('');
  const [maxFacOvr, setMaxFacOvr] = useState('');
  const [maxSubOvr, setMaxSubOvr] = useState('');
  const [maxUsrOvr, setMaxUsrOvr] = useState('');
  const [maxStoOvr, setMaxStoOvr] = useState('');

  // Feature flags
  const [flags, setFlags] = useState<Record<string, boolean>>({});

  // Branding & Domain Check
  const [orgName, setOrgName] = useState('');
  const [logoUrl, setLogoUrl] = useState('');
  const [faviconUrl, setFaviconUrl] = useState('');
  const [brandPrimary, setBrandPrimary] = useState('#1B54B2');
  const [brandSecondary, setBrandSecondary] = useState('#1E8FBC');
  const [brandAccent, setBrandAccent] = useState('#B88B00');
  const [domainCheck, setDomainCheck] = useState<DomainVerifyResult | null>(null);

  // Users support
  const [supportReason, setSupportReason] = useState('');
  const [resetResult, setResetResult] = useState<{ email: string; tempPassword: string } | null>(null);

  // Archive
  const [confirmSlug, setConfirmSlug] = useState('');
  const [archiveReason, setArchiveReason] = useState('');

  // Audited read-only Catalog Inspector & Accounting Period Reopen
  const [catalogData, setCatalogData] = useState<{
    items: Array<{ id: string; code: string; item_type: string; name: string; qty: number; unit: string; unit_price: number; currency: string; fx_regime: string; amount_usd_equivalent: number; status: string; version: number; deleted_at: string | null }>;
    accounting_periods: Array<{ period_yyyy_mm: string; status: string; closed_by: string | null; close_reason: string | null; reopened_by: string | null; reopen_reason: string | null }>;
    recent_amendments: Array<{ id: string; entity_id: string; reason: string; delta_usd_equivalent: number; actor_email: string; approval_status: string; created_at: string }>;
  } | null>(null);
  const [reopenReason, setReopenReason] = useState('');

  async function loadCatalogInspector() {
    const res = await saFetch<NonNullable<typeof catalogData>>(
      `/api/platform/tenants/${encodeURIComponent(slug)}/catalog?include_deleted=true`,
    );
    if (res.ok) setCatalogData(res.data);
  }

  async function handleReopenPeriod(periodYyyyMm: string) {
    if (reopenReason.trim().length < 5) {
      setError('Enter a detailed reopen reason (>= 5 characters) before reopening a closed period.');
      return;
    }
    await runLocked(`reopen-period:${slug}:${periodYyyyMm}`, async ({ idempotencyKey }) => {
      setError(null);
      setNotice(null);
      setBusy(true);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(
              `/api/platform/tenants/${encodeURIComponent(slug)}/accounting-periods/${encodeURIComponent(periodYyyyMm)}/reopen`,
              {
                method: 'POST',
                idempotencyKey,
                body: JSON.stringify({ reason: reopenReason.trim() }),
              },
            );
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: `Reopening accounting period ${periodYyyyMm} for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Reopened period ${periodYyyyMm}`,
          },
        );
        setReopenReason('');
        setNotice(`Reopened accounting period ${periodYyyyMm} for ${slug} (audited in platform & tenant logs).`);
        await loadCatalogInspector();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to reopen period.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function loadDetail() {
    setLoading(true);
    setError(null);
    const [dRes, bRes] = await Promise.all([
      saFetch<PlatformTenantDetail>(`/api/platform/tenants/${encodeURIComponent(slug)}`),
      saFetch<{ backups: PlatformBackupRow[] }>(`/api/platform/backups?tenant_slug=${encodeURIComponent(slug)}`),
    ]);
    setLoading(false);
    if (!dRes.ok) {
      setError(dRes.error);
      return;
    }
    const d = dRes.data;
    setDetail(d);
    setBackups(bRes.ok ? bRes.data.backups : []);
    const t = d.tenant;
    if (t.subscription_status !== 'archived') {
      setNextStatus(t.subscription_status);
    }
    setPlanTier(t.plan_tier);
    setBillingCycle(t.billing_cycle);
    setPeriodEnd(t.current_period_end ? t.current_period_end.slice(0, 10) : '');
    setMaxFacOvr(t.max_facilities_override ? String(t.max_facilities_override) : '');
    setMaxSubOvr(t.max_subcontractors_override ? String(t.max_subcontractors_override) : '');
    setMaxUsrOvr(t.max_users_override ? String(t.max_users_override) : '');
    setMaxStoOvr(t.max_storage_mb_override ? String(t.max_storage_mb_override) : '');
    setFlags(t.feature_flags);
    setOrgName(t.org_name);
    setLogoUrl(t.logo_url);
    setFaviconUrl(t.favicon_url);
    setBrandPrimary(t.brand_primary);
    setBrandSecondary(t.brand_secondary);
    setBrandAccent(t.brand_accent);
  }

  useEffect(() => {
    void loadDetail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  async function handleStatusSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked(`status:${slug}`, async () => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(`/api/platform/tenants/${encodeURIComponent(slug)}/subscription-status`, {
              method: 'PATCH',
              body: JSON.stringify({
                status: nextStatus,
                reason: statusReason.trim(),
                grace_until: graceUntil ? `${graceUntil}T23:59:59Z` : undefined,
              }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: `Updating subscription status for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Subscription status updated to ${nextStatus}`,
          },
        );
        setStatusReason('');
        setNotice(`Subscription status updated to '${nextStatus}' and audit logged.`);
        await loadDetail();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to update subscription status.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function handleSaveQuotas(e: FormEvent) {
    e.preventDefault();
    await runLocked(`quotas:${slug}`, async () => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(`/api/platform/tenants/${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              body: JSON.stringify({
                plan_tier: planTier,
                billing_cycle: billingCycle,
                current_period_end: periodEnd ? `${periodEnd}T23:59:59Z` : undefined,
                max_facilities_override: maxFacOvr ? Number(maxFacOvr) : null,
                max_subcontractors_override: maxSubOvr ? Number(maxSubOvr) : null,
                max_users_override: maxUsrOvr ? Number(maxUsrOvr) : null,
                max_storage_mb_override: maxStoOvr ? Number(maxStoOvr) : null,
                reason: 'Updated plan & custom quotas via Super Admin',
              }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: `Saving plan tier & quotas for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: 'Saved plan tier and quota overrides',
          },
        );
        setNotice('Saved plan tier and quota overrides.');
        await loadDetail();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save quotas.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function handleSaveFlags() {
    await runLocked(`flags:${slug}`, async () => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(`/api/platform/tenants/${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              body: JSON.stringify({
                feature_flags: flags,
                reason: 'Updated tenant feature flags',
              }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: `Updating feature flags for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: 'Feature flags updated',
          },
        );
        setNotice('Feature flags updated and cache invalidated.');
        await loadDetail();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to update feature flags.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function handleSaveBranding(e: FormEvent) {
    e.preventDefault();
    await runLocked(`branding:${slug}`, async () => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(`/api/platform/tenants/${encodeURIComponent(slug)}`, {
              method: 'PATCH',
              body: JSON.stringify({
                org_name: orgName.trim(),
                logo_url: logoUrl.trim(),
                favicon_url: faviconUrl.trim(),
                brand_primary: brandPrimary,
                brand_secondary: brandSecondary,
                brand_accent: brandAccent,
                reason: 'Updated tenant branding via Super Admin',
              }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: `Saving tenant branding for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: 'Tenant branding updated',
          },
        );
        setNotice('Tenant branding updated.');
        await loadDetail();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save branding.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function handleVerifyDomain() {
    await runLocked(`verify-domain:${slug}`, async () => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        const data = await runWithFeedback(
          async () => {
            const res = await saFetch<DomainVerifyResult>(
              `/api/platform/tenants/${encodeURIComponent(slug)}/verify-domain`,
              { method: 'POST' },
            );
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: `Verifying DNS, TLS & subdomain health for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Verified domain health for ${slug}`,
          },
        );
        setDomainCheck(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Domain verification failed.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function handleResetUserPassword(userId: string) {
    if (!supportReason.trim()) {
      setError('Enter a support ticket / reason before performing user support actions.');
      return;
    }
    await runLocked(`reset-pw:${userId}`, async ({ idempotencyKey }) => {
      setNotice(null);
      setError(null);
      setBusy(true);
      const res = await saFetch<{ email: string; temporary_password: string }>(
        `/api/platform/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}/reset-password`,
        { method: 'POST', idempotencyKey, body: JSON.stringify({ reason: supportReason.trim() }) },
      );
      setBusy(false);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setResetResult({ email: res.data.email, tempPassword: res.data.temporary_password });
      setNotice(`Generated one-time temporary password for ${res.data.email} and revoked existing sessions.`);
    });
  }

  async function handleToggleUserStatus(userId: string, nextActive: boolean) {
    if (!supportReason.trim()) {
      setError('Enter a support ticket / reason before locking or unlocking a user.');
      return;
    }
    await runLocked(`toggle-usr:${userId}`, async () => {
      setNotice(null);
      setError(null);
      setBusy(true);
      const res = await saFetch(
        `/api/platform/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}/status`,
        { method: 'PATCH', body: JSON.stringify({ is_active: nextActive, reason: supportReason.trim() }) },
      );
      setBusy(false);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setNotice(`User ${nextActive ? 'unlocked' : 'locked'} and logged.`);
      await loadDetail();
    });
  }

  async function handleRevokeUserSessions(userId: string) {
    await runLocked(`revoke-usr:${userId}`, async ({ idempotencyKey }) => {
      setNotice(null);
      setError(null);
      setBusy(true);
      const res = await saFetch(
        `/api/platform/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}/revoke-sessions`,
        { method: 'POST', idempotencyKey, body: JSON.stringify({ reason: supportReason.trim() || 'Admin session revocation' }) },
      );
      setBusy(false);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setNotice('All active sessions for user revoked.');
    });
  }

  async function handleCreateBackup() {
    await runLocked(`backup:${slug}`, async ({ idempotencyKey }) => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        const data = await runWithFeedback(
          async () => {
            const res = await saFetch<PlatformBackupRow>(
              `/api/platform/tenants/${encodeURIComponent(slug)}/backup`,
              { method: 'POST', idempotencyKey, body: JSON.stringify({ notes: 'Manual Super Admin backup' }) },
            );
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: `Creating PostgreSQL backup for ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Backup created for ${slug}`,
          },
        );
        setNotice(`Backup created (${formatBytes(data.file_size_bytes)}).`);
        await loadDetail();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Backup failed.');
      } finally {
        setBusy(false);
      }
    });
  }

  async function handleArchive(e: FormEvent) {
    e.preventDefault();
    await runLocked(`archive:${slug}`, async ({ idempotencyKey }) => {
      setNotice(null);
      setError(null);
      setBusy(true);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(`/api/platform/tenants/${encodeURIComponent(slug)}/archive`, {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({ confirm_slug: confirmSlug.trim(), reason: archiveReason.trim() }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: `Archiving tenant ${slug}...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Tenant ${slug} soft-archived`,
          },
        );
        setNotice(`Tenant '${slug}' soft-archived (database preserved, logins blocked).`);
        await loadDetail();
        onChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Archive failed.');
      } finally {
        setBusy(false);
      }
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-sm">
      <div className="w-full max-w-3xl bg-[#0F172A] border-s border-slate-800 h-full flex flex-col shadow-2xl">
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-slate-50 truncate">
                {detail?.tenant.org_name ?? slug}
              </h2>
              {detail && (
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${statusBadgeClass(detail.tenant.subscription_status)}`}>
                  {detail.tenant.subscription_status}
                </span>
              )}
            </div>
            <p dir="ltr" className="text-xs font-mono text-slate-400 truncate text-start">
              {detail ? `${detail.tenant.subdomain} · ${detail.tenant.db_name}` : slug}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close tenant drawer"
            className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Drawer Tabs */}
        <div className="px-4 py-2.5 border-b border-slate-800 flex flex-wrap gap-1.5 bg-[#0B1120]/60">
          {(
            [
              { id: 'overview', label: 'Overview & Status' },
              { id: 'quotas', label: 'Plan & Quotas' },
              { id: 'flags', label: 'Feature Flags' },
              { id: 'branding', label: 'Branding & Domain' },
              { id: 'users', label: `Users (${detail?.users.length ?? 0})` },
              { id: 'backups', label: 'Usage & Backups' },
              { id: 'catalog', label: 'Catalog & Periods' },
              ...(isOwner ? [{ id: 'archive' as const, label: 'Archive' }] : []),
            ] as Array<{ id: DrawerTab; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                setNotice(null);
                setError(null);
                if (t.id === 'catalog' && !catalogData) {
                  void loadCatalogInspector();
                }
              }}
              className={`px-3 py-1.5 text-xs rounded-md transition ${
                tab === t.id
                  ? 'bg-sky-700 text-white font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {notice && (
            <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-3.5 py-2.5">
              {notice}
            </p>
          )}
          {error && (
            <p role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3.5 py-2.5">
              {error}
            </p>
          )}

          {loading || !detail ? (
            <div className="py-12 text-center text-xs text-slate-400">Loading tenant telemetry...</div>
          ) : (
            <>
              {tab === 'overview' && (
                <div className="space-y-6">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {[
                      { label: 'Facilities', val: `${detail.usage_metrics.facilities} / ${detail.tenant.max_facilities}` },
                      { label: 'Subcontractors', val: `${detail.usage_metrics.subcontractors} / ${detail.tenant.max_subcontractors}` },
                      { label: 'Users', val: `${detail.usage_metrics.users} / ${detail.tenant.max_users}` },
                      { label: 'DB Size', val: formatBytes(detail.usage_metrics.db_size_bytes) },
                    ].map((card) => (
                      <div key={card.label} className="rounded-lg border border-slate-800 bg-[#0B1120] p-3">
                        <div className="text-[11px] text-slate-400">{card.label}</div>
                        <div dir="ltr" className="text-sm font-mono font-semibold text-slate-100 mt-1 text-start">
                          {card.val}
                        </div>
                      </div>
                    ))}
                  </div>

                  {canEditBilling && detail.tenant.subscription_status !== 'archived' && (
                    <form onSubmit={handleStatusSubmit} className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3">
                      <h3 className="text-xs font-semibold text-slate-100 uppercase tracking-wider">
                        Billing Gate &amp; Subscription Status
                      </h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label className="space-y-1 text-xs">
                          <span className="text-slate-400">New Status</span>
                          <select
                            value={nextStatus}
                            onChange={(e) => setNextStatus(e.target.value as typeof nextStatus)}
                            className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 font-mono"
                          >
                            <option value="active">active</option>
                            <option value="trial">trial</option>
                            <option value="past_due">past_due</option>
                            <option value="suspended">suspended (HTTP 402 writes locked)</option>
                          </select>
                        </label>
                        <label className="space-y-1 text-xs">
                          <span className="text-slate-400">Grace Period Until (Optional)</span>
                          <input
                            type="date"
                            dir="ltr"
                            value={graceUntil}
                            onChange={(e) => setGraceUntil(e.target.value)}
                            className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100 font-mono"
                          />
                        </label>
                      </div>
                      <label className="block space-y-1 text-xs">
                        <span className="text-slate-400">Audit Reason (Required)</span>
                        <input
                          type="text"
                          required
                          value={statusReason}
                          onChange={(e) => setStatusReason(e.target.value)}
                          placeholder="e.g., Invoice #2026-04 overdue by 14 days"
                          className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
                        />
                      </label>
                      <button
                        type="submit"
                        disabled={busy}
                        className="px-4 py-2 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white disabled:opacity-60"
                      >
                        Apply Status Change
                      </button>
                    </form>
                  )}

                  <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-2">
                    <h3 className="text-xs font-semibold text-slate-200">Recent Audit Activity</h3>
                    {detail.recent_audit_logs.length === 0 ? (
                      <p className="text-xs text-slate-500">No platform audit entries recorded for this tenant yet.</p>
                    ) : (
                      <div className="divide-y divide-slate-800 text-xs">
                        {detail.recent_audit_logs.slice(0, 8).map((a) => (
                          <div key={a.id} className="py-2 flex items-start justify-between gap-3">
                            <div>
                              <span className="font-mono text-sky-300">{a.action}</span>
                              <span className="text-slate-400"> · {a.actor_email}</span>
                              {a.reason && <div className="text-slate-400 text-[11px]">{a.reason}</div>}
                            </div>
                            <span dir="ltr" className="font-mono text-[11px] text-slate-500 shrink-0">
                              {formatDateTime(a.created_at)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'quotas' && (
                <form onSubmit={handleSaveQuotas} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <label className="space-y-1 text-xs">
                      <span className="text-slate-300">Plan Tier</span>
                      <select
                        disabled={!canEditBilling}
                        value={planTier}
                        onChange={(e) => setPlanTier(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      >
                        {(plans.length > 0 ? plans : [{ code: 'starter', name: 'Starter' }, { code: 'pro', name: 'Pro' }, { code: 'enterprise', name: 'Enterprise' }]).map((p) => (
                          <option key={p.code} value={p.code}>{p.name} ({p.code})</option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-slate-300">Billing Cycle</span>
                      <select
                        disabled={!canEditBilling}
                        value={billingCycle}
                        onChange={(e) => setBillingCycle(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      >
                        <option value="monthly">monthly</option>
                        <option value="quarterly">quarterly</option>
                        <option value="annual">annual</option>
                      </select>
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="text-slate-300">Current Period End</span>
                      <input
                        type="date"
                        dir="ltr"
                        disabled={!canEditBilling}
                        value={periodEnd}
                        onChange={(e) => setPeriodEnd(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                      />
                    </label>
                  </div>

                  <div className="border-t border-slate-800 pt-4">
                    <h4 className="text-xs font-semibold text-slate-200 mb-3">
                      Custom Quota Overrides (leave empty to inherit plan default)
                    </h4>
                    <div className="grid grid-cols-2 gap-4">
                      {[
                        { label: 'Max Facilities Override', val: maxFacOvr, set: setMaxFacOvr, cur: detail.tenant.max_facilities },
                        { label: 'Max Subcontractors Override', val: maxSubOvr, set: setMaxSubOvr, cur: detail.tenant.max_subcontractors },
                        { label: 'Max Users Override', val: maxUsrOvr, set: setMaxUsrOvr, cur: detail.tenant.max_users },
                        { label: 'Max Storage (MB) Override', val: maxStoOvr, set: setMaxStoOvr, cur: detail.tenant.max_storage_mb },
                      ].map((q) => (
                        <label key={q.label} className="space-y-1 text-xs">
                          <span className="text-slate-400">{q.label} (Effective: {q.cur})</span>
                          <input
                            type="number"
                            min={1}
                            disabled={!canEditBilling}
                            value={q.val}
                            onChange={(e) => q.set(e.target.value)}
                            placeholder="Plan default"
                            className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                          />
                        </label>
                      ))}
                    </div>
                  </div>

                  {canEditBilling && (
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white disabled:opacity-60"
                    >
                      Save Plan &amp; Quotas
                    </button>
                  )}
                </form>
              )}

              {tab === 'flags' && (
                <div className="space-y-4">
                  <div className="space-y-2.5">
                    {FEATURE_FLAG_META.map((ff) => (
                      <label
                        key={ff.key}
                        className="flex items-center justify-between gap-4 p-3.5 rounded-lg border border-slate-800 bg-[#0B1120] cursor-pointer"
                      >
                        <div>
                          <div className="text-xs font-semibold text-slate-100">{ff.label}</div>
                          <div className="text-[11px] text-slate-400">{ff.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          disabled={!canEditBilling}
                          checked={Boolean(flags[ff.key])}
                          onChange={(e) => setFlags((prev) => ({ ...prev, [ff.key]: e.target.checked }))}
                          className="h-4 w-4 rounded border-slate-600"
                        />
                      </label>
                    ))}
                  </div>
                  {canEditBilling && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSaveFlags()}
                      className="px-4 py-2 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white disabled:opacity-60"
                    >
                      Save Feature Flags
                    </button>
                  )}
                </div>
              )}

              {tab === 'branding' && (
                <div className="space-y-6">
                  <form onSubmit={handleSaveBranding} className="space-y-4 rounded-lg border border-slate-800 bg-[#0B1120] p-4">
                    <h3 className="text-xs font-semibold text-slate-200 uppercase">Tenant Branding Metadata</h3>
                    <label className="block space-y-1 text-xs">
                      <span className="text-slate-400">Organization Display Name</span>
                      <input
                        type="text"
                        disabled={!canEditBilling}
                        value={orgName}
                        onChange={(e) => setOrgName(e.target.value)}
                        className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
                      />
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="space-y-1 text-xs">
                        <span className="text-slate-400">Logo URL</span>
                        <input
                          type="text"
                          dir="ltr"
                          disabled={!canEditBilling}
                          value={logoUrl}
                          onChange={(e) => setLogoUrl(e.target.value)}
                          className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 font-mono text-slate-100"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="text-slate-400">Favicon URL</span>
                        <input
                          type="text"
                          dir="ltr"
                          disabled={!canEditBilling}
                          value={faviconUrl}
                          onChange={(e) => setFaviconUrl(e.target.value)}
                          className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 font-mono text-slate-100"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-3 gap-3">
                      {[
                        { label: 'Primary', val: brandPrimary, set: setBrandPrimary },
                        { label: 'Secondary', val: brandSecondary, set: setBrandSecondary },
                        { label: 'Accent', val: brandAccent, set: setBrandAccent },
                      ].map((c) => (
                        <label key={c.label} className="space-y-1 text-xs">
                          <span className="text-slate-400">{c.label}</span>
                          <div className="flex items-center gap-2 px-2 py-1.5 rounded bg-[#0F172A] border border-slate-700">
                            <input type="color" disabled={!canEditBilling} value={c.val} onChange={(e) => c.set(e.target.value)} className="w-5 h-5" />
                            <span dir="ltr" className="font-mono text-[11px] text-slate-200">{c.val}</span>
                          </div>
                        </label>
                      ))}
                    </div>
                    {canEditBilling && (
                      <button
                        type="submit"
                        disabled={busy}
                        className="px-4 py-2 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white disabled:opacity-60"
                      >
                        Save Branding
                      </button>
                    )}
                  </form>

                  <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold text-slate-100">Live Domain, HTTPS &amp; WhatsApp OG Verification</h3>
                        <p dir="ltr" className="text-[11px] font-mono text-slate-400 text-start">
                          https://{detail.tenant.subdomain}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleVerifyDomain()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-teal-700 hover:bg-teal-600 text-white disabled:opacity-60"
                      >
                        <Globe className="w-3.5 h-3.5" />
                        Run Live Check
                      </button>
                    </div>
                    {domainCheck && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs pt-2 border-t border-slate-800">
                        <div>DNS Resolved: <strong className={domainCheck.dns_resolved ? 'text-emerald-400' : 'text-red-400'}>{domainCheck.dns_resolved ? `YES (${domainCheck.resolved_ips.join(', ')})` : 'NO'}</strong></div>
                        <div>HTTPS Reachable: <strong className={domainCheck.https_reachable ? 'text-emerald-400' : 'text-red-400'}>{domainCheck.https_reachable ? `HTTP ${domainCheck.https_status}` : 'FAIL'}</strong></div>
                        <div>/api/public/tenant-info: <strong className={domainCheck.tenant_info_ok ? 'text-emerald-400' : 'text-red-400'}>{domainCheck.tenant_info_ok ? domainCheck.tenant_info_org : 'FAIL'}</strong></div>
                        <div>OG Title: <span className="text-slate-200">{domainCheck.og_title ?? '—'}</span></div>
                        <div className="sm:col-span-2 font-mono text-[11px] text-sky-300 break-all">
                          OG Image: {domainCheck.og_image ?? '—'}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'users' && (
                <div className="space-y-4">
                  {isOwner && (
                    <label className="block space-y-1 text-xs">
                      <span className="text-slate-300 font-medium">Support Ticket / Audit Reason (required for password resets or lock/unlock)</span>
                      <input
                        type="text"
                        value={supportReason}
                        onChange={(e) => setSupportReason(e.target.value)}
                        placeholder="e.g., Ticket #412 — vendor admin locked out"
                        className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                      />
                    </label>
                  )}

                  {resetResult && (
                    <div className="rounded-lg border border-amber-700/80 bg-amber-950/40 p-3.5 space-y-1.5 text-xs">
                      <div className="font-semibold text-amber-300">
                        One-Time Temporary Password for {resetResult.email} (shown once)
                      </div>
                      <code dir="ltr" className="block px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-amber-200 select-all">
                        {resetResult.tempPassword}
                      </code>
                    </div>
                  )}

                  <div className="rounded-lg border border-slate-800 bg-[#0B1120] overflow-hidden">
                    <table className="w-full text-start border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                          <th className="py-2.5 px-3 text-start">User</th>
                          <th className="py-2.5 px-3 text-start">Role</th>
                          <th className="py-2.5 px-3 text-start">Status</th>
                          {isOwner && <th className="py-2.5 px-3 text-start">Support Actions</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800">
                        {detail.users.map((u) => (
                          <tr key={u.id}>
                            <td className="py-2.5 px-3">
                              <div className="font-medium text-slate-100">{u.full_name}</div>
                              <div dir="ltr" className="font-mono text-[11px] text-slate-400 text-start">{u.email}</div>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-slate-300">{u.role}</td>
                            <td className="py-2.5 px-3">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono ${u.is_active ? 'bg-emerald-950/70 text-emerald-300' : 'bg-red-950/70 text-red-300'}`}>
                                {u.is_active ? 'active' : 'locked'}
                              </span>
                            </td>
                            {isOwner && (
                              <td className="py-2.5 px-3">
                                <div className="flex flex-wrap gap-1.5">
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleResetUserPassword(u.id)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-900/60 hover:bg-amber-800 text-amber-100 text-[11px]"
                                  >
                                    <KeyRound className="w-3 h-3" /> Reset PW
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleToggleUserStatus(u.id, !u.is_active)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px]"
                                  >
                                    {u.is_active ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                                    {u.is_active ? 'Lock' : 'Unlock'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleRevokeUserSessions(u.id)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px]"
                                  >
                                    <RefreshCw className="w-3 h-3" /> Revoke
                                  </button>
                                </div>
                              </td>
                            )}
                          </tr>
                        ))}
                        {detail.users.length === 0 && (
                          <tr>
                            <td colSpan={isOwner ? 4 : 3} className="py-6 text-center text-slate-500">
                              <Users className="w-4 h-4 mx-auto mb-1 opacity-60" />
                              No users found in isolated tenant database.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {tab === 'backups' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {[
                      { label: 'Facilities', val: detail.usage_metrics.facilities },
                      { label: 'Clients', val: detail.usage_metrics.clients },
                      { label: 'Subcontractors', val: detail.usage_metrics.subcontractors },
                      { label: 'Deliveries', val: detail.usage_metrics.deliveries },
                      { label: 'Dispatch Trips', val: detail.usage_metrics.dispatch_trips },
                      { label: 'Users', val: detail.usage_metrics.users },
                    ].map((m) => (
                      <div key={m.label} className="rounded-lg border border-slate-800 bg-[#0B1120] p-3">
                        <div className="text-[11px] text-slate-400">{m.label}</div>
                        <div className="text-lg font-mono font-semibold text-slate-100">{m.val}</div>
                      </div>
                    ))}
                  </div>

                  <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold text-slate-100">Tenant Database Backups</h3>
                        <p className="text-[11px] text-slate-400">Stored outside web root with 0600 permissions.</p>
                      </div>
                      {isOwner && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleCreateBackup()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white disabled:opacity-60"
                        >
                          <Database className="w-3.5 h-3.5" />
                          Create Backup Now
                        </button>
                      )}
                    </div>
                    {backups.length === 0 ? (
                      <p className="text-xs text-slate-500">No backups created for this tenant yet.</p>
                    ) : (
                      <div className="divide-y divide-slate-800 text-xs">
                        {backups.map((b) => (
                          <div key={b.id} className="py-2 flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div dir="ltr" className="font-mono text-slate-200 truncate text-start">
                                {b.file_path.split('/').pop()}
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {formatBytes(b.file_size_bytes)} · {b.created_by}
                              </div>
                            </div>
                            <span dir="ltr" className="font-mono text-[11px] text-slate-500 shrink-0">
                              {formatShortDate(b.created_at)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'catalog' && (
                <div className="space-y-6 text-xs">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-100">Read-Only Audited Catalog &amp; Period Locks</h3>
                      <p className="text-slate-400">
                        Inspect operational items &amp; amendments in <code className="font-mono">{detail.tenant.db_name}</code> (access is recorded in Platform Audit Logs).
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadCatalogInspector()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-slate-800 text-slate-200 hover:text-white"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> Refresh
                    </button>
                  </div>

                  {/* Accounting Period Locks with Super Admin Reopen */}
                  <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-4 space-y-3">
                    <div className="font-semibold text-slate-200 flex items-center gap-2">
                      <Lock className="w-3.5 h-3.5 text-amber-400" />
                      Accounting Period Locks ({catalogData?.accounting_periods.length ?? 0})
                    </div>
                    {canEditBilling && (
                      <input
                        type="text"
                        value={reopenReason}
                        onChange={(e) => setReopenReason(e.target.value)}
                        placeholder="Mandatory audit reason to reopen a closed month (>= 5 chars)..."
                        className="w-full px-3 py-2 rounded bg-[#0F172A] border border-slate-700 text-slate-100"
                      />
                    )}
                    <div className="space-y-1.5">
                      {(catalogData?.accounting_periods || []).map((p) => (
                        <div key={p.period_yyyy_mm} className="flex items-center justify-between rounded bg-[#0F172A] px-3 py-2 border border-slate-800">
                          <div>
                            <span dir="ltr" className="font-mono font-semibold text-slate-100">{p.period_yyyy_mm}</span>
                            <span className="ms-2 text-slate-400">{p.close_reason || p.reopen_reason || ''}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${p.status === 'closed' ? 'bg-red-950/70 text-red-300 border border-red-800' : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800'}`}>
                              {p.status}
                            </span>
                            {canEditBilling && p.status === 'closed' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleReopenPeriod(p.period_yyyy_mm)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-amber-700 hover:bg-amber-600 text-white"
                              >
                                <Unlock className="w-3 h-3" /> Reopen
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                      {(catalogData?.accounting_periods || []).length === 0 && (
                        <div className="text-slate-500">No accounting periods locked for this tenant.</div>
                      )}
                    </div>
                  </div>

                  {/* Operational Items Snapshot */}
                  <div className="rounded-lg border border-slate-800 bg-[#0B1120] overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-slate-800 font-semibold text-slate-200">
                      Operational Items ({catalogData?.items.length ?? 0})
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-start border-collapse text-[11px]">
                        <thead>
                          <tr className="border-b border-slate-800 text-slate-400">
                            <th className="py-2 px-3 text-start">Code</th>
                            <th className="py-2 px-3 text-start">Name</th>
                            <th className="py-2 px-3 text-end">Qty</th>
                            <th className="py-2 px-3 text-end">USD Eq.</th>
                            <th className="py-2 px-3 text-start">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/70">
                          {(catalogData?.items || []).map((it) => (
                            <tr key={it.id} className={it.deleted_at ? 'opacity-60' : ''}>
                              <td dir="ltr" className="py-2 px-3 font-mono text-slate-200 text-start">{it.code}</td>
                              <td className="py-2 px-3 text-slate-200">{it.name}</td>
                              <td dir="ltr" className="py-2 px-3 text-end font-mono tabular-nums text-slate-300">{it.qty} {it.unit}</td>
                              <td dir="ltr" className="py-2 px-3 text-end font-mono tabular-nums text-slate-100">${it.amount_usd_equivalent.toFixed(2)}</td>
                              <td className="py-2 px-3 font-mono">{it.deleted_at ? 'deleted' : it.status} (v{it.version})</td>
                            </tr>
                          ))}
                          {(catalogData?.items || []).length === 0 && (
                            <tr><td colSpan={5} className="py-6 text-center text-slate-500">No items in tenant catalog.</td></tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'archive' && isOwner && (
                <form onSubmit={handleArchive} className="rounded-lg border border-red-900/70 bg-red-950/25 p-5 space-y-4">
                  <div className="flex items-start gap-3">
                    <ShieldAlert className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs">
                      <h3 className="text-sm font-semibold text-red-200">Safe Soft-Archive Tenant</h3>
                      <p className="text-slate-300 leading-relaxed">
                        Archiving sets status to <code className="font-mono text-red-300">archived</code> and immediately blocks all logins and subdomain traffic.
                        The isolated PostgreSQL database (<code className="font-mono">{detail.tenant.db_name}</code>) is <strong>preserved</strong> — destructive <code>DROP DATABASE</code> is never executed from the web UI.
                      </p>
                    </div>
                  </div>
                  <label className="block space-y-1 text-xs">
                    <span className="text-slate-300">Type <code className="font-mono text-red-300">{slug}</code> to confirm</span>
                    <input
                      type="text"
                      dir="ltr"
                      required
                      value={confirmSlug}
                      onChange={(e) => setConfirmSlug(e.target.value)}
                      placeholder={slug}
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-red-900/60 font-mono text-slate-100"
                    />
                  </label>
                  <label className="block space-y-1 text-xs">
                    <span className="text-slate-300">Archival Reason (Required)</span>
                    <input
                      type="text"
                      required
                      value={archiveReason}
                      onChange={(e) => setArchiveReason(e.target.value)}
                      placeholder="Contract concluded / offboarded at client request"
                      className="w-full px-3 py-2 rounded bg-[#0B1120] border border-red-900/60 text-slate-100"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busy || confirmSlug.trim().toLowerCase() !== slug.toLowerCase()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-red-700 hover:bg-red-600 text-white disabled:opacity-50"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    Soft-Archive Workspace
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
