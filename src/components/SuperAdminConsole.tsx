import { FormEvent, useEffect, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  Database,
  Lock,
  LogOut,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { CONTROL_PLANE_TABLES, DATA_PLANE_TABLES } from '../data/phase1Schema';
import { applyWhiteLabelTheme } from '../services/tenantTheme';
import { SchemaExplorer } from './SchemaExplorer';

interface SuperAdminUser {
  id?: string;
  sub?: string;
  email: string;
  full_name: string;
  role: string;
  canonical_role?: string;
}

interface PlatformTenantRow {
  id: string;
  slug: string;
  subdomain: string;
  db_name: string;
  org_name: string;
  plan_tier: string;
  subscription_status: 'trial' | 'active' | 'past_due' | 'suspended';
  is_active: boolean;
}

interface OnboardingRequestRow {
  id: string;
  slug: string;
  org_name: string;
  tax_id: string;
  admin_email: string;
  plan_code: string;
  status: string;
  created_at: string;
}

function getApiBase(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const raw = env?.VITE_API_BASE_URL ?? '';
  return raw ? raw.replace(/\/$/, '') : '';
}

export function SuperAdminConsole({ rootDomain }: { rootDomain: string }) {
  const [checking, setChecking] = useState(true);
  const [user, setUser] = useState<SuperAdminUser | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [tab, setTab] = useState<'tenants' | 'onboarding' | 'schema'>('tenants');
  const [schemaPlane, setSchemaPlane] = useState<'control' | 'data'>('control');
  const [tenants, setTenants] = useState<PlatformTenantRow[]>([]);
  const [requests, setRequests] = useState<OnboardingRequestRow[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function loadControlPlaneData() {
    setLoadingData(true);
    setActionError(null);
    try {
      const [tRes, rRes] = await Promise.all([
        fetch(`${getApiBase()}/api/platform/tenants`, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
        }),
        fetch(`${getApiBase()}/api/platform/onboarding/requests`, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
        }),
      ]);
      if (tRes.ok) {
        const td = (await tRes.json()) as { tenants?: PlatformTenantRow[] };
        setTenants(td.tenants ?? []);
      }
      if (rRes.ok) {
        const rd = (await rRes.json()) as { requests?: OnboardingRequestRow[] };
        setRequests(rd.requests ?? []);
      }
    } catch {
      setActionError('Unable to fetch control-plane records.');
    } finally {
      setLoadingData(false);
    }
  }

  useEffect(() => {
    applyWhiteLabelTheme({
      orgName: 'WTS ERP',
      primaryColor: '#1B54B2',
      secondaryColor: '#1E8FBC',
      accentColor: '#14B8A6',
      faviconUrl: '/assets/wts_favicon.png',
      isPlatformRoot: true,
      customTitle: 'WTS ERP — Platform Super Admin',
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(`${getApiBase()}/api/platform/auth/me`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        if (cancelled) return;
        if (res.ok) {
          const data = (await res.json()) as { user?: SuperAdminUser };
          if (data.user && (data.user.canonical_role === 'super_admin' || data.user.role === 'super_admin')) {
            setUser(data.user);
            void loadControlPlaneData();
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setAuthError(null);
    if (!email.trim() || !password) {
      setAuthError('Email and password are required.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`${getApiBase()}/api/platform/auth/login`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
      });
      const data = (await res.json().catch(() => ({}))) as { detail?: string; user?: SuperAdminUser };
      if (!res.ok || !data.user) {
        setAuthError(data.detail || 'Invalid super_admin credentials.');
        return;
      }
      setPassword('');
      setUser(data.user);
      void loadControlPlaneData();
    } catch {
      setAuthError('Unable to reach authentication service.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    await fetch(`${getApiBase()}/api/platform/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }).catch(() => {});
    setUser(null);
    setTenants([]);
    setRequests([]);
  }

  async function handleChangeTenantStatus(
    slug: string,
    nextStatus: 'trial' | 'active' | 'past_due' | 'suspended',
  ) {
    setActionNotice(null);
    setActionError(null);
    try {
      const res = await fetch(
        `${getApiBase()}/api/platform/tenants/${encodeURIComponent(slug)}/subscription-status`,
        {
          method: 'PATCH',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({ subscription_status: nextStatus }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { detail?: string };
      if (!res.ok) {
        setActionError(data.detail || 'Failed to update subscription status.');
        return;
      }
      setActionNotice(`Updated ${slug}.${rootDomain} subscription status to '${nextStatus}'.`);
      await loadControlPlaneData();
    } catch {
      setActionError('Network error while updating tenant subscription status.');
    }
  }

  async function handleReviewRequest(requestId: string, decision: 'approve' | 'reject' | 'suspend') {
    setActionNotice(null);
    setActionError(null);
    try {
      const res = await fetch(
        `${getApiBase()}/api/platform/onboarding/requests/${encodeURIComponent(requestId)}/review`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({ decision, dry_run: true }),
        },
      );
      const data = (await res.json().catch(() => ({}))) as { detail?: string };
      if (!res.ok) {
        setActionError(data.detail || 'Failed to review onboarding request.');
        return;
      }
      setActionNotice(`Onboarding request ${requestId} updated (${decision}).`);
      await loadControlPlaneData();
    } catch {
      setActionError('Network error while reviewing onboarding request.');
    }
  }

  if (checking) {
    return (
      <div className="min-h-screen bg-[#0B1120] text-slate-100 flex items-center justify-center p-6">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] px-6 py-5 text-sm text-slate-300">
          Verifying super_admin session...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-[#0B1120] text-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#0F172A] p-6 sm:p-7 space-y-5">
          <div className="flex items-center gap-3">
            <img
              src="/assets/wts_logo.svg"
              alt="WTS ERP"
              className="w-10 h-10 rounded-md object-contain shrink-0"
            />
            <div>
              <h1 className="text-lg font-semibold text-slate-50">Super Admin Sign In</h1>
              <p className="text-xs font-mono text-slate-400">{rootDomain} · Control Plane</p>
            </div>
          </div>

          <form onSubmit={handleLogin} noValidate className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="sa-email" className="block text-xs font-medium text-slate-300">
                Super Admin Email
              </label>
              <input
                id="sa-email"
                type="email"
                dir="ltr"
                required
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={`superadmin@${rootDomain}`}
                className="w-full px-3 py-2.5 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sa-password" className="block text-xs font-medium text-slate-300">
                Password
              </label>
              <input
                id="sa-password"
                type="password"
                dir="ltr"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2.5 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400"
              />
            </div>

            {authError && (
              <p role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3 py-2">
                {authError}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-sky-700 hover:bg-sky-600 rounded-md disabled:opacity-60"
            >
              <Lock className="w-4 h-4" aria-hidden="true" />
              <span>{submitting ? 'Signing in...' : 'Sign In to Control Plane'}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
      <header className="border-b border-slate-800 bg-[#0F172A] px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <img
            src="/assets/wts_logo.svg"
            alt="WTS ERP"
            className="w-9 h-9 rounded-md object-contain shrink-0"
          />
          <div>
            <h1 className="text-base font-semibold text-slate-50">WTS Control Plane (Super Admin)</h1>
            <p className="text-xs font-mono text-slate-400">
              {user.email} · {rootDomain}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadControlPlaneData()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign Out
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 space-y-6">
        <div className="flex flex-wrap gap-2">
          {[
            { id: 'tenants' as const, label: `Tenants & Billing Gates (${tenants.length})`, icon: Building2 },
            { id: 'onboarding' as const, label: `Onboarding Queue (${requests.length})`, icon: CheckCircle2 },
            { id: 'schema' as const, label: 'Schema Explorer', icon: Database },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-md ${
                  tab === item.id
                    ? 'bg-sky-700 text-white'
                    : 'bg-[#0F172A] border border-slate-800 text-slate-300 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4" />
                {item.label}
              </button>
            );
          })}
        </div>

        {actionNotice && (
          <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-4 py-2.5">
            {actionNotice}
          </p>
        )}
        {actionError && (
          <p role="alert" className="text-xs text-red-300 bg-red-950/40 border border-red-900/70 rounded-md px-4 py-2.5">
            {actionError}
          </p>
        )}

        {tab === 'tenants' && (
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                    <th className="py-3 px-4">Tenant</th>
                    <th className="py-3 px-4">Database</th>
                    <th className="py-3 px-4">Plan</th>
                    <th className="py-3 px-4">Billing Gate Status</th>
                    <th className="py-3 px-4">Set Status (Super Admin)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {tenants.map((t) => (
                    <tr key={t.id}>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-100">{t.org_name}</div>
                        <div className="font-mono text-[11px] text-slate-400">{t.subdomain}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-300">{t.db_name}</td>
                      <td className="py-3 px-4 uppercase font-mono text-slate-300">{t.plan_tier}</td>
                      <td className="py-3 px-4 font-mono uppercase">
                        <span
                          className={
                            t.subscription_status === 'suspended'
                              ? 'text-red-400'
                              : t.subscription_status === 'past_due'
                                ? 'text-amber-400'
                                : 'text-emerald-400'
                          }
                        >
                          {t.subscription_status}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex flex-wrap gap-1.5">
                          {(['active', 'past_due', 'suspended'] as const).map((st) => (
                            <button
                              key={st}
                              type="button"
                              onClick={() => void handleChangeTenantStatus(t.slug, st)}
                              className={`px-2.5 py-1 rounded font-mono text-[11px] ${
                                t.subscription_status === st
                                  ? 'bg-sky-700 text-white'
                                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                              }`}
                            >
                              {st}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {tenants.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-500">
                        No tenants registered yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'onboarding' && (
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                    <th className="py-3 px-4">Applicant</th>
                    <th className="py-3 px-4">Slug</th>
                    <th className="py-3 px-4">Admin Email</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Review</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {requests.map((r) => (
                    <tr key={r.id}>
                      <td className="py-3 px-4 text-slate-100 font-medium">{r.org_name}</td>
                      <td className="py-3 px-4 font-mono text-sky-300">{r.slug}.{rootDomain}</td>
                      <td className="py-3 px-4 font-mono text-slate-300">{r.admin_email}</td>
                      <td className="py-3 px-4 font-mono text-amber-300">{r.status}</td>
                      <td className="py-3 px-4">
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleReviewRequest(r.id, 'approve')}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white"
                          >
                            <CheckCircle2 className="w-3 h-3" /> Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleReviewRequest(r.id, 'reject')}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-red-800 hover:bg-red-700 text-white"
                          >
                            <XCircle className="w-3 h-3" /> Reject
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {requests.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-500">
                        No onboarding requests in queue.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'schema' && (
          <div className="space-y-4">
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setSchemaPlane('control')}
                className={`px-3 py-1.5 text-xs rounded-md ${
                  schemaPlane === 'control' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
                }`}
              >
                Control Plane Schema
              </button>
              <button
                type="button"
                onClick={() => setSchemaPlane('data')}
                className={`px-3 py-1.5 text-xs rounded-md ${
                  schemaPlane === 'data' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
                }`}
              >
                Tenant Data Plane Schema
              </button>
            </div>
            {schemaPlane === 'control' ? (
              <SchemaExplorer
                title="Platform Control Plane Schema"
                databaseName="wac_platform_master"
                schemaFile="backend/master_schema.sql"
                description="Root SaaS registry managing tenant subdomains, super_admins, subscription statuses, HTTP 402 billing gates, and billing plans."
                tables={CONTROL_PLANE_TABLES}
                showBillingPlans
              />
            ) : (
              <SchemaExplorer
                title="Tenant Data Plane Schema"
                databaseName="tenant_<slug>"
                schemaFile="backend/tenant_schema.sql"
                description="Per-tenant isolated PostgreSQL schema storing facilities, contracts, deliveries, water sources, tankers, trips, CAPAs, invoices, and access audit logs."
                tables={DATA_PLANE_TABLES}
              />
            )}
          </div>
        )}
      </main>
    </div>
  );
}
