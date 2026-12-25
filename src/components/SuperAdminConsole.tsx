import { FormEvent, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  CreditCard,
  Database,
  FileSearch,
  Globe,
  HardDrive,
  LayoutDashboard,
  Lock,
  LogOut,
  Megaphone,
  Menu,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  X,
  XCircle,
} from 'lucide-react';
import { applyWhiteLabelTheme } from '../services/tenantTheme';
import { SESSION_EXPIRED_EVENT, useAsyncLock } from '../hooks/useAsyncLock';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { BrandedSuspenseFallback } from './ui/BrandedProcessingOverlay';
import { ActionButton } from './ActionButton';
import {
  AnnouncementsPanel,
  AuditLogsPanel,
  BillingAndPlansPanel,
  DatabaseAndBackupsPanel,
  SecurityAndAccountPanel,
} from './super-admin/BillingAndOpsPanels';
import { ProvisionTenantModal, TenantDetailDrawer } from './super-admin/TenantDetailDrawer';
import {
  OnboardingRequestRow,
  PlatformBillingPlan,
  PlatformOverview,
  PlatformTenantSummary,
  SA_LABELS,
  SaLocale,
  SaSection,
  SuperAdminUser,
  formatBytes,
  formatShortDate,
  saFetch,
  statusBadgeClass,
} from './super-admin/types';

const SA_LOCALE_STORAGE_KEY = 'wts_super_admin_locale';

function readInitialSaLocale(): SaLocale {
  if (typeof window === 'undefined') return 'en';
  try {
    const raw = window.localStorage.getItem(SA_LOCALE_STORAGE_KEY);
    return raw === 'ar' ? 'ar' : 'en';
  } catch {
    return 'en';
  }
}

export function SuperAdminConsole({ rootDomain }: { rootDomain: string }) {
  const [saLocale, setSaLocale] = useState<SaLocale>(() => readInitialSaLocale());
  const saDir: 'ltr' | 'rtl' = saLocale === 'ar' ? 'rtl' : 'ltr';
  const L = SA_LABELS[saLocale];

  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback, setBrandContext } = useProcessingFeedback();
  const [checking, setChecking] = useState(true);
  const [user, setUser] = useState<SuperAdminUser | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [showTotpField, setShowTotpField] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [section, setSection] = useState<SaSection>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [loadingData, setLoadingData] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Live control-plane state
  const [overview, setOverview] = useState<PlatformOverview | null>(null);
  const [tenants, setTenants] = useState<PlatformTenantSummary[]>([]);
  const [tenantsTotal, setTenantsTotal] = useState(0);
  const [tenantSearch, setTenantSearch] = useState('');
  const [tenantStatusFilter, setTenantStatusFilter] = useState('all');
  const [tenantPlanFilter, setTenantPlanFilter] = useState('all');
  const [tenantPage, setTenantPage] = useState(1);

  const [requests, setRequests] = useState<OnboardingRequestRow[]>([]);
  const [onboardingNote, setOnboardingNote] = useState('');
  const [onboardingDryRun, setOnboardingDryRun] = useState(true);

  const [plans, setPlans] = useState<PlatformBillingPlan[]>([]);
  const [selectedTenantSlug, setSelectedTenantSlug] = useState<string | null>(null);
  const [provisionModalOpen, setProvisionModalOpen] = useState(false);

  // Sync Super Admin dedicated EN/AR dir strictly so tenant RTL never leaks onto /super-admin
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = saLocale;
      document.documentElement.dir = saDir;
    }
    try {
      window.localStorage.setItem(SA_LOCALE_STORAGE_KEY, saLocale);
    } catch {
      // ignore storage errors
    }
  }, [saLocale, saDir]);

  // Apply crisp WTS ERP branding (never wac_logo.png)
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
    setBrandContext({
      brandName: 'WTS ERP',
      logoUrl: '/assets/wts_logo.png',
      primaryColor: '#1B54B2',
      accentColor: '#14B8A6',
    });
  }, [setBrandContext]);

  async function loadControlPlaneData(opts?: { page?: number }) {
    setLoadingData(true);
    setActionError(null);
    const pg = opts?.page ?? tenantPage;
    const qs = new URLSearchParams({ page: String(pg), page_size: '25' });
    if (tenantSearch.trim()) qs.set('q', tenantSearch.trim());
    if (tenantStatusFilter !== 'all') qs.set('status', tenantStatusFilter);
    if (tenantPlanFilter !== 'all') qs.set('plan', tenantPlanFilter);

    await runWithFeedback(
      async () => {
        const [ovRes, tRes, rRes, pRes] = await Promise.all([
          saFetch<PlatformOverview>('/api/platform/overview'),
          saFetch<{ tenants: PlatformTenantSummary[]; total: number }>(`/api/platform/tenants?${qs.toString()}`),
          saFetch<{ requests: OnboardingRequestRow[] }>('/api/platform/onboarding/requests'),
          saFetch<{ plans: PlatformBillingPlan[] }>('/api/platform/plans'),
        ]);
        if (ovRes.ok) setOverview(ovRes.data);
        if (tRes.ok) {
          setTenants(tRes.data.tenants);
          setTenantsTotal(tRes.data.total);
        }
        if (rRes.ok) setRequests(rRes.data.requests);
        if (pRes.ok) setPlans(pRes.data.plans);
      },
      {
        label: saLocale === 'ar' ? 'جاري تحديث بيانات لوحة التحكم...' : 'Refreshing control plane telemetry...',
        mode: 'subtle',
        delayShowMs: 120,
        allowEscape: true,
      },
    ).catch(() => {
      // handled cleanly by state
    });
    setLoadingData(false);
  }

  useEffect(() => {
    let cancelled = false;
    saFetch<{ user: SuperAdminUser }>('/api/platform/auth/me')
      .then((res) => {
        if (cancelled) return;
        if (
          res.ok &&
          res.data.user &&
          (res.data.user.canonical_role === 'super_admin' || res.data.user.role === 'super_admin')
        ) {
          setUser(res.data.user);
          void loadControlPlaneData();
        }
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!user) return;
    void loadControlPlaneData({ page: 1 });
    setTenantPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantStatusFilter, tenantPlanFilter]);

  // Handle mid-session 401 cleanly without redirect loops
  useEffect(() => {
    const onExpired = (ev: Event) => {
      const detail = (ev as CustomEvent<{ scope?: string }>).detail;
      if (detail?.scope === 'platform') {
        setUser(null);
        setAuthError('Your Super Admin session expired or was revoked. Please sign in again.');
      }
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setAuthError(null);
    if (!email.trim() || !password) {
      setAuthError('Email and password are required.');
      return;
    }
    await runLocked('sa-login', async ({ idempotencyKey }) => {
      setSubmitting(true);
      try {
        const res = await runWithFeedback(
          () =>
            saFetch<{ user: SuperAdminUser }>('/api/platform/auth/login', {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({
                email: email.trim().toLowerCase(),
                password,
                totp_code: totpCode.trim() || undefined,
              }),
            }),
          {
            label: totpCode.trim()
              ? saLocale === 'ar' ? 'جاري التحقق من رمز المصادقة الثنائية...' : 'Verifying 2FA authentication code...'
              : saLocale === 'ar' ? 'جاري تسجيل الدخول إلى لوحة التحكم...' : 'Signing into platform control plane...',
            mode: 'blocking',
            delayShowMs: 0,
          },
        );
        if (!res.ok || !res.data?.user) {
          setAuthError(res.ok ? 'Invalid super_admin credentials.' : res.error);
          return;
        }
        setPassword('');
        setTotpCode('');
        setUser(res.data.user);
        void loadControlPlaneData();
      } finally {
        setSubmitting(false);
      }
    });
  }

  async function handleLogout() {
    await runLocked('sa-logout', async () => {
      await runWithFeedback(
        async () => {
          await saFetch('/api/platform/auth/logout', { method: 'POST' });
          setUser(null);
          setOverview(null);
          setTenants([]);
          setRequests([]);
          setPlans([]);
        },
        {
          label: saLocale === 'ar' ? 'جاري تأمين الجلسة وتسجيل الخروج...' : 'Securing session & signing out...',
          mode: 'blocking',
          delayShowMs: 0,
        },
      );
    });
  }

  async function handleReviewOnboarding(requestId: string, decision: 'approve' | 'reject') {
    await runLocked(`onboarding:${requestId}`, async ({ idempotencyKey }) => {
      setActionNotice(null);
      setActionError(null);
      try {
        await runWithFeedback(
          async () => {
            const res = await saFetch(`/api/platform/onboarding/requests/${encodeURIComponent(requestId)}/review`, {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({
                decision,
                reason: onboardingNote.trim() || undefined,
                dry_run: onboardingDryRun,
              }),
            });
            if (!res.ok) throw new Error(res.error);
          },
          {
            label: decision === 'approve'
              ? 'Provisioning & approving vendor onboarding...'
              : 'Recording onboarding rejection...',
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Onboarding request updated (${decision})`,
          },
        );
        setOnboardingNote('');
        setActionNotice(`Onboarding request ${requestId} updated (${decision}).`);
        await loadControlPlaneData();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to review onboarding request.');
      }
    });
  }

  const localeToggleBtn = (
    <button
      type="button"
      onClick={() => setSaLocale((prev) => (prev === 'en' ? 'ar' : 'en'))}
      aria-label="Toggle Control Plane language"
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-mono text-slate-300 hover:text-white border border-slate-700 hover:border-slate-500 rounded-md"
    >
      <Globe className="w-3.5 h-3.5 text-sky-400" />
      {saLocale === 'en' ? 'EN · العربية' : 'AR · English'}
    </button>
  );

  if (checking) {
    return (
      <BrandedSuspenseFallback
        brand={{
          brandName: 'WTS ERP',
          logoUrl: '/assets/wts_logo.png',
          primaryColor: '#1B54B2',
          accentColor: '#14B8A6',
        }}
        label={saLocale === 'ar' ? 'جاري التحقق من جلسة المشرف العام...' : 'Verifying super_admin session...'}
      />
    );
  }

  if (!user) {
    return (
      <div dir={saDir} className="min-h-screen bg-[#0B1120] text-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#0F172A] p-6 sm:p-7 space-y-5 shadow-2xl">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <img
                src="/assets/wts_logo.svg"
                alt="WTS ERP"
                className="w-10 h-10 rounded-md object-contain shrink-0"
              />
              <div>
                <h1 className="text-lg font-semibold text-slate-50">Super Admin Sign In</h1>
                <p dir="ltr" className="text-xs font-mono text-slate-400 text-start">
                  {rootDomain} · Control Plane
                </p>
              </div>
            </div>
            {localeToggleBtn}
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

            {showTotpField ? (
              <div className="space-y-1.5">
                <label htmlFor="sa-totp" className="block text-xs font-medium text-slate-300">
                  Authenticator 6-Digit Code (TOTP)
                </label>
                <input
                  id="sa-totp"
                  type="text"
                  dir="ltr"
                  inputMode="numeric"
                  maxLength={6}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                  placeholder="000000"
                  className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400"
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setShowTotpField(true)}
                className="text-[11px] text-sky-400 hover:text-sky-300"
              >
                Have 2FA enabled? Enter authenticator code
              </button>
            )}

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

  const isOwner = user.platform_role === 'owner';

  const navItems: Array<{
    id: SaSection;
    label: string;
    icon: typeof LayoutDashboard;
    badge?: number;
  }> = [
    { id: 'overview', label: L.navOverview, icon: LayoutDashboard },
    { id: 'tenants', label: L.navTenants, icon: Building2, badge: overview?.tenant_counts.total ?? tenantsTotal },
    { id: 'onboarding', label: L.navOnboarding, icon: ClipboardCheck, badge: overview?.pending_onboarding_count ?? 0 },
    { id: 'billing', label: L.navBilling, icon: CreditCard, badge: overview?.pending_payments_count ?? 0 },
    { id: 'announcements', label: L.navAnnouncements, icon: Megaphone },
    { id: 'database', label: L.navDatabase, icon: Database },
    { id: 'audit', label: L.navAudit, icon: FileSearch },
    { id: 'security', label: L.navSecurity, icon: ShieldCheck },
  ];

  const sidebarContent = (
    <div className="flex flex-col h-full">
      <div className="px-5 py-5 border-b border-slate-800 flex items-center gap-3">
        <img src="/assets/wts_logo.svg" alt="WTS ERP" className="w-9 h-9 rounded-md object-contain shrink-0" />
        <div className="min-w-0">
          <div className="text-sm font-semibold text-slate-50 truncate">{L.brandTitle}</div>
          <div dir="ltr" className="text-[11px] font-mono text-sky-400 truncate text-start">
            {rootDomain}
          </div>
        </div>
      </div>

      <nav aria-label="Platform control plane navigation" className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setSection(item.id);
                setMobileMenuOpen(false);
                setActionNotice(null);
                setActionError(null);
              }}
              className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 text-sm rounded-md transition ${
                active
                  ? 'bg-sky-700 text-white font-medium'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
              }`}
            >
              <span className="flex items-center gap-2.5 truncate">
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </span>
              {item.badge !== undefined && item.badge > 0 && (
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${active ? 'bg-sky-900 text-sky-100' : 'bg-slate-800 text-slate-300'}`}>
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="p-4 border-t border-slate-800 space-y-2.5 text-xs">
        <div className="space-y-0.5">
          <div className="font-medium text-slate-200 truncate">{user.full_name}</div>
          <div dir="ltr" className="font-mono text-[11px] text-slate-400 truncate text-start">
            {user.email}
          </div>
          <span className="inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-full bg-sky-950/70 border border-sky-800/70 text-[10px] font-mono text-sky-300 uppercase">
            <Shield className="w-2.5 h-2.5" /> {user.platform_role}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void handleLogout()}
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800"
        >
          <LogOut className="w-3.5 h-3.5" />
          {L.signOut}
        </button>
      </div>
    </div>
  );

  const sslDays = overview?.health.ssl_days_remaining ?? null;
  const sslAlertClass =
    sslDays !== null && sslDays < 14
      ? 'text-red-400'
      : sslDays !== null && sslDays < 30
        ? 'text-amber-400'
        : 'text-emerald-400';

  return (
    <div dir={saDir} className="min-h-screen bg-[#0B1120] text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 border-e border-slate-800 bg-[#0F172A]">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-black/70" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative w-64 max-w-[85vw] bg-[#0F172A] border-e border-slate-800 h-full z-10 flex flex-col">
            <div className="flex justify-end p-3">
              <button type="button" onClick={() => setMobileMenuOpen(false)} className="p-1 text-slate-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto">{sidebarContent}</div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 border-b border-slate-800 bg-[#0B1120]/95 backdrop-blur px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
              className="lg:hidden p-1.5 rounded-md border border-slate-800 text-slate-300"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div>
              <h1 className="text-sm font-semibold text-slate-50">
                {navItems.find((n) => n.id === section)?.label}
              </h1>
              <p className="text-[11px] text-slate-400">{L.brandSubtitle}</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isOwner && (
              <button
                type="button"
                onClick={() => setProvisionModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-sky-700 hover:bg-sky-600 text-white"
              >
                <Plus className="w-3.5 h-3.5" />
                {L.provisionTenant.replace(/^\+\s*/, '')}
              </button>
            )}
            {localeToggleBtn}
            <button
              type="button"
              onClick={() => void loadControlPlaneData()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{L.refresh}</span>
            </button>
          </div>
        </header>

        <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
          {actionNotice && (
            <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-4 py-2.5">
              {actionNotice}
            </p>
          )}
          {actionError && (
            <p role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-4 py-2.5">
              {actionError}
            </p>
          )}

          {/* 1. OVERVIEW */}
          {section === 'overview' && overview && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-1.5">
                  <div className="text-xs text-slate-400">Active / Total Tenants</div>
                  <div dir="ltr" className="text-2xl font-mono font-semibold text-slate-50 text-start">
                    {overview.tenant_counts.active} / {overview.tenant_counts.total}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Trial: {overview.tenant_counts.trial} · Past Due: {overview.tenant_counts.past_due} · Suspended: {overview.tenant_counts.suspended}
                  </div>
                </div>

                <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-1.5">
                  <div className="text-xs text-slate-400">Monthly / Annual Recurring Revenue</div>
                  <div dir="ltr" className="text-2xl font-mono font-semibold text-emerald-400 text-start">
                    ${overview.mrr_usd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </div>
                  <div dir="ltr" className="text-[11px] font-mono text-slate-400 text-start">
                    ARR: ${overview.arr_usd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </div>
                </div>

                <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-1.5">
                  <div className="text-xs text-slate-400">Pending Approvals</div>
                  <div className="text-2xl font-mono font-semibold text-amber-300">
                    {overview.pending_onboarding_count + overview.pending_payments_count}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Onboarding: {overview.pending_onboarding_count} · Payments: {overview.pending_payments_count}
                  </div>
                </div>

                <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-1.5">
                  <div className="text-xs text-slate-400">Aggregate Network Footprint</div>
                  <div className="text-2xl font-mono font-semibold text-sky-300">
                    {overview.aggregate_facilities}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Facilities · {overview.aggregate_subcontractors} Subcontractors across isolated DBs
                  </div>
                </div>
              </div>

              {/* System Health + SSL Alert */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                    <Activity className="w-4 h-4 text-emerald-400" />
                    Live Infrastructure Health
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div className="p-3 rounded bg-[#0B1120] border border-slate-800">
                      <div className="text-slate-400">API &amp; Master DB Latency</div>
                      <div dir="ltr" className="text-base font-mono font-semibold text-emerald-400 mt-1 text-start">
                        {overview.health.db_latency_ms} ms
                      </div>
                    </div>
                    <div className="p-3 rounded bg-[#0B1120] border border-slate-800">
                      <div className="text-slate-400">Wildcard SSL Cert Expiry</div>
                      <div dir="ltr" className={`text-base font-mono font-semibold mt-1 text-start ${sslAlertClass}`}>
                        {sslDays !== null ? `${sslDays} days left` : 'Not mounted'}
                      </div>
                      {overview.health.ssl_cert_expires_at && (
                        <div dir="ltr" className="text-[10px] font-mono text-slate-500 text-start">
                          {formatShortDate(overview.health.ssl_cert_expires_at)}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="space-y-1.5 text-xs">
                    <div className="flex items-center justify-between text-slate-300">
                      <span className="inline-flex items-center gap-1.5">
                        <HardDrive className="w-3.5 h-3.5 text-slate-400" /> Disk Storage
                      </span>
                      <span dir="ltr" className="font-mono">
                        {overview.health.disk_used_gb} / {overview.health.disk_total_gb} GB ({overview.health.disk_used_pct}%)
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${overview.health.disk_used_pct > 85 ? 'bg-red-500' : overview.health.disk_used_pct > 70 ? 'bg-amber-500' : 'bg-sky-500'}`}
                        style={{ width: `${Math.min(100, overview.health.disk_used_pct)}%` }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                      <span>
                        Latest Backup:{' '}
                        <span dir="ltr" className="font-mono text-slate-200">
                          {overview.health.latest_backup_at
                            ? `${formatShortDate(overview.health.latest_backup_at)} (${overview.health.latest_backup_age_hours ?? 0}h ago)`
                            : 'None recorded yet'}
                        </span>
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-mono ${
                          overview.health.backup_stale
                            ? 'bg-amber-950/70 text-amber-300 border border-amber-800/70'
                            : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/70'
                        }`}
                      >
                        {overview.health.backup_stale
                          ? 'BACKUP STALE (>24h)'
                          : `VERIFIED (${overview.health.backup_verified_count ?? 0})`}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                    Expiring Subscriptions (Next 30 Days)
                  </div>
                  {overview.expiring_subscriptions.length === 0 ? (
                    <p className="text-xs text-slate-500 py-6 text-center">
                      No active subscriptions expiring within the next 30 days.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-800 text-xs">
                      {overview.expiring_subscriptions.map((ex) => (
                        <div key={ex.slug} className="py-2.5 flex items-center justify-between gap-3">
                          <div>
                            <div className="font-medium text-slate-100">{ex.org_name}</div>
                            <div dir="ltr" className="font-mono text-[11px] text-slate-400 text-start">
                              {ex.slug} · {ex.plan_tier}
                            </div>
                          </div>
                          <div className="text-end">
                            <div className={`font-mono font-semibold ${ex.days_remaining <= 7 ? 'text-red-400' : 'text-amber-300'}`}>
                              {ex.days_remaining}d left
                            </div>
                            <div dir="ltr" className="font-mono text-[11px] text-slate-500">
                              {formatShortDate(ex.current_period_end)}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 2. TENANTS */}
          {section === 'tenants' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2.5 bg-[#0F172A] border border-slate-800 rounded-lg p-3.5 text-xs">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute start-3 top-2.5" />
                  <input
                    type="text"
                    value={tenantSearch}
                    onChange={(e) => setTenantSearch(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void loadControlPlaneData({ page: 1 })}
                    placeholder="Search slug, organization, or subdomain..."
                    className="w-full ps-8 pe-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </div>
                <select
                  value={tenantStatusFilter}
                  onChange={(e) => setTenantStatusFilter(e.target.value)}
                  className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  <option value="all">All Statuses</option>
                  <option value="active">Active</option>
                  <option value="trial">Trial</option>
                  <option value="past_due">Past Due</option>
                  <option value="suspended">Suspended</option>
                  <option value="archived">Archived</option>
                </select>
                <select
                  value={tenantPlanFilter}
                  onChange={(e) => setTenantPlanFilter(e.target.value)}
                  className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  <option value="all">All Plans</option>
                  <option value="starter">Starter</option>
                  <option value="pro">Professional</option>
                  <option value="enterprise">Enterprise</option>
                </select>
                <button
                  type="button"
                  onClick={() => void loadControlPlaneData({ page: 1 })}
                  className="px-3.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 font-medium"
                >
                  Search ({tenantsTotal})
                </button>
              </div>

              <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-start border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                        <th className="py-3 px-4 text-start">Tenant</th>
                        <th className="py-3 px-4 text-start">Database &amp; Size</th>
                        <th className="py-3 px-4 text-start">Plan &amp; Renewal</th>
                        <th className="py-3 px-4 text-start">Facility Usage</th>
                        <th className="py-3 px-4 text-start">Status</th>
                        <th className="py-3 px-4 text-start">Controls</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {tenants.map((t) => (
                        <tr key={t.id} className="hover:bg-slate-900/40">
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-100">{t.org_name}</div>
                            <div dir="ltr" className="font-mono text-[11px] text-sky-400 text-start">
                              {t.subdomain}
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <div dir="ltr" className="font-mono text-slate-200 text-start">{t.db_name}</div>
                            <div dir="ltr" className="text-[11px] font-mono text-slate-500 text-start">
                              {formatBytes(t.db_size_bytes)}
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <div className="uppercase font-mono text-slate-200">
                              {t.plan_tier} · {t.billing_cycle}
                            </div>
                            <div dir="ltr" className="text-[11px] font-mono text-slate-400 text-start">
                              Ends: {formatShortDate(t.current_period_end)}
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <div dir="ltr" className="font-mono text-slate-200 text-start">
                              {t.facility_count} / {t.max_facilities}
                            </div>
                            <div className="text-[11px] text-slate-500">{t.user_count} users</div>
                          </td>
                          <td className="py-3 px-4">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${statusBadgeClass(t.subscription_status)}`}>
                              {t.subscription_status}
                            </span>
                          </td>
                          <td className="py-3 px-4">
                            <button
                              type="button"
                              onClick={() => setSelectedTenantSlug(t.slug)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-800 hover:bg-sky-700 text-slate-100 font-medium transition"
                            >
                              <SlidersHorizontal className="w-3.5 h-3.5" />
                              Manage
                            </button>
                          </td>
                        </tr>
                      ))}
                      {tenants.length === 0 && (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-slate-500">
                            No tenants match the current filter.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 3. ONBOARDING QUEUE */}
          {section === 'onboarding' && (
            <div className="space-y-4">
              {isOwner && (
                <div className="flex flex-wrap items-center gap-3 bg-[#0F172A] border border-slate-800 rounded-lg p-3.5 text-xs">
                  <input
                    type="text"
                    value={onboardingNote}
                    onChange={(e) => setOnboardingNote(e.target.value)}
                    placeholder="Optional reviewer note (required when rejecting)..."
                    className="flex-1 min-w-[220px] px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                  <label className="inline-flex items-center gap-2 text-slate-300">
                    <input
                      type="checkbox"
                      checked={onboardingDryRun}
                      onChange={(e) => setOnboardingDryRun(e.target.checked)}
                    />
                    Dry-Run Approval
                  </label>
                </div>
              )}

              <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-start border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                        <th className="py-3 px-4 text-start">Applicant</th>
                        <th className="py-3 px-4 text-start">Subdomain</th>
                        <th className="py-3 px-4 text-start">Admin Email</th>
                        <th className="py-3 px-4 text-start">Plan</th>
                        <th className="py-3 px-4 text-start">Status</th>
                        {isOwner && <th className="py-3 px-4 text-start">Review</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {requests.map((r) => (
                        <tr key={r.id}>
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-100">{r.org_name}</div>
                            <div className="text-[11px] text-slate-500">Tax ID: {r.tax_id}</div>
                          </td>
                          <td dir="ltr" className="py-3 px-4 font-mono text-sky-300 text-start">
                            {r.slug}.{rootDomain}
                          </td>
                          <td dir="ltr" className="py-3 px-4 font-mono text-slate-300 text-start">
                            {r.admin_email}
                          </td>
                          <td className="py-3 px-4 uppercase font-mono text-slate-300">{r.plan_code}</td>
                          <td className="py-3 px-4">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${statusBadgeClass(r.status)}`}>
                              {r.status}
                            </span>
                          </td>
                          {isOwner && (
                            <td className="py-3 px-4">
                              {r.status === 'pending_review' ? (
                                <div className="flex gap-1.5">
                                  <ActionButton
                                    loading={isLocked(`onboarding:${r.id}`)}
                                    loadingLabel="Saving..."
                                    onClick={() => void handleReviewOnboarding(r.id, 'approve')}
                                    className="px-2.5 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white"
                                  >
                                    <CheckCircle2 className="w-3 h-3" /> Approve
                                  </ActionButton>
                                  <ActionButton
                                    loading={isLocked(`onboarding:${r.id}`)}
                                    loadingLabel="Saving..."
                                    onClick={() => void handleReviewOnboarding(r.id, 'reject')}
                                    className="px-2.5 py-1 rounded bg-red-800 hover:bg-red-700 text-white"
                                  >
                                    <XCircle className="w-3 h-3" /> Reject
                                  </ActionButton>
                                </div>
                              ) : (
                                <span className="text-slate-500">{r.rejection_reason || 'Reviewed'}</span>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                      {requests.length === 0 && (
                        <tr>
                          <td colSpan={isOwner ? 6 : 5} className="py-8 text-center text-slate-500">
                            No onboarding requests in queue.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 4. BILLING & PLANS */}
          {section === 'billing' && (
            <BillingAndPlansPanel
              platformRole={user.platform_role}
              plans={plans}
              onReloadGlobal={() => void loadControlPlaneData()}
            />
          )}

          {/* 5. ANNOUNCEMENTS */}
          {section === 'announcements' && (
            <AnnouncementsPanel platformRole={user.platform_role} tenants={tenants} />
          )}

          {/* 6. DATABASE & BACKUPS */}
          {section === 'database' && (
            <DatabaseAndBackupsPanel platformRole={user.platform_role} tenants={tenants} />
          )}

          {/* 7. AUDIT LOGS */}
          {section === 'audit' && <AuditLogsPanel />}

          {/* 8. SECURITY & ACCOUNT */}
          {section === 'security' && (
            <SecurityAndAccountPanel
              user={user}
              onUserUpdated={(next) => setUser(next)}
              onSignedOutAll={() => {
                setUser(null);
                setOverview(null);
                setTenants([]);
              }}
            />
          )}
        </main>
      </div>

      {/* Rich 7-Tab Tenant Detail Drawer */}
      {selectedTenantSlug && (
        <TenantDetailDrawer
          slug={selectedTenantSlug}
          platformRole={user.platform_role}
          plans={plans}
          onClose={() => setSelectedTenantSlug(null)}
          onChanged={() => void loadControlPlaneData()}
        />
      )}

      {/* Provision Tenant Wizard Modal */}
      {provisionModalOpen && (
        <ProvisionTenantModal
          rootDomain={rootDomain}
          plans={plans}
          onClose={() => setProvisionModalOpen(false)}
          onProvisioned={() => void loadControlPlaneData()}
        />
      )}
    </div>
  );
}
