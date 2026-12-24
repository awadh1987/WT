import { FormEvent, useState } from 'react';
import { ArrowRight, Building2, Database, Globe, Lock, Search, Shield, ShieldCheck, Users } from 'lucide-react';
import { ROOT_DOMAIN } from '../data/phase1Schema';
import { useI18n } from '../i18n/I18nContext';
import { TenantWorkspaceData, WtsPortalRole } from '../types/erp';
import { APEX_SEED_MEDIA, MediaAsset, createVendorSeedMedia } from '../utils/mediaAndSlides';
import { LanguageSwitcher } from './LanguageSwitcher';
import { MotionSlideDeck } from './MotionSlideDeck';

export type HostPreviewKey = string;

interface LandingPageProps {
  hostKey: HostPreviewKey;
  rootDomain?: string;
  onChangeHostKey: (key: HostPreviewKey) => void;
  activeTenant: TenantWorkspaceData | null;
  onEnterPortal: (role: WtsPortalRole) => void;
  onVendorLogin?: (
    email: string,
    password: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  allowDemoBypass?: boolean;
  strictAuth?: boolean;
  onOpenVendorRegistration?: (initialTab?: 'login' | 'register') => void;
  onLookupVendorWorkspace?: (rawSlugOrHost: string) => { ok: boolean; error?: string };
  showHostSwitcher?: boolean;
  availableHostKeys?: { key: string; label: string }[];
  vendorMedia?: MediaAsset[];
}

export function LandingPage({
  hostKey,
  rootDomain = ROOT_DOMAIN,
  onChangeHostKey,
  activeTenant,
  onEnterPortal,
  onVendorLogin,
  allowDemoBypass = false,
  strictAuth = true,
  onOpenVendorRegistration,
  onLookupVendorWorkspace,
  showHostSwitcher = false,
  availableHostKeys,
  vendorMedia,
}: LandingPageProps) {
  const { t, dir } = useI18n();
  const [logoError, setLogoError] = useState(false);
  const [lookupInput, setLookupInput] = useState('');
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  function focusVendorLoginForm() {
    const el = document.getElementById('vendor-login-email') as HTMLInputElement | null;
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.focus();
    }
  }

  async function handleVendorSignInSubmit(e: FormEvent) {
    e.preventDefault();
    setLoginError(null);
    const trimmedEmail = loginEmail.trim();
    if (!trimmedEmail || !loginPassword) {
      setLoginError(t('vendorLogin.errorRequired'));
      return;
    }
    if (!onVendorLogin) {
      setLoginError('Authentication service is unavailable.');
      return;
    }
    setLoginSubmitting(true);
    try {
      const res = await onVendorLogin(trimmedEmail, loginPassword);
      if (!res.ok) {
        setLoginError(res.error ?? 'Sign-in failed.');
      } else {
        setLoginPassword('');
      }
    } finally {
      setLoginSubmitting(false);
    }
  }

  function handleWorkspaceLookup(e: FormEvent) {
    e.preventDefault();
    setLookupError(null);
    const cleaned = lookupInput.trim().toLowerCase();
    if (!cleaned) {
      setLookupError(t('apex.lookupErrorEmpty', { domain: rootDomain }));
      return;
    }
    if (onLookupVendorWorkspace) {
      const res = onLookupVendorWorkspace(cleaned);
      if (!res.ok) {
        setLookupError(res.error ?? t('apex.lookupErrorInvalid', { domain: rootDomain }));
      }
      return;
    }
    const suffix = `.${rootDomain.toLowerCase()}`;
    const slug = cleaned.endsWith(suffix) ? cleaned.slice(0, -suffix.length) : cleaned;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(slug) || slug.includes('--')) {
      setLookupError(t('apex.lookupErrorInvalid', { domain: rootDomain }));
      return;
    }
    onChangeHostKey(slug);
  }

  // Explicit apex/root host guard so tenant homes can never expose registration actions.
  const isApexHost = hostKey === 'root' || !activeTenant;

  // -------------------------------------------------------------------------
  // A. APEX / ROOT HOST (wts-ye.online / www.wts-ye.online)
  // 100% platform-neutral WTS SaaS landing — NO operator login form,
  // NO tenant-specific links, NO external partner portal directories.
  // -------------------------------------------------------------------------
  if (isApexHost) {
    return (
      <div dir={dir} className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
        <header className="border-b border-slate-800 bg-[#0B1120]/95 sticky top-0 z-20">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-8 h-8 rounded-md bg-[#1B54B2] flex items-center justify-center text-white text-xs font-bold shrink-0">
                {t('brand.short')}
              </div>
              <div className="min-w-0 text-start">
                <div className="text-sm font-semibold tracking-tight text-slate-50 truncate">
                  {t('brand.name')}
                </div>
                <div className="text-[11px] font-mono text-slate-400 truncate dir-ltr text-start">
                  {rootDomain}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <LanguageSwitcher compact />
              {onOpenVendorRegistration && (
                <button
                  type="button"
                  onClick={() => onOpenVendorRegistration('login')}
                  className="px-3.5 py-2 text-xs font-medium text-white bg-[#1B54B2] hover:bg-[#1E62CC] rounded-md transition-colors whitespace-nowrap"
                >
                  {t('apex.registerCta')}
                </button>
              )}
            </div>
          </div>
        </header>

        <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-8 sm:py-12 space-y-10 sm:space-y-12">
          {/* Platform-Neutral Panoramic Motion Stage (Apex media only) */}
          <MotionSlideDeck
            assets={APEX_SEED_MEDIA}
            onCtaClick={(url) => {
              if (url === '#register-workspace' && onOpenVendorRegistration) {
                onOpenVendorRegistration('register');
              } else if (url === '#workspace-lookup') {
                document.getElementById('vendor-workspace-lookup')?.focus();
                document.getElementById('vendor-workspace-lookup')?.scrollIntoView({ behavior: 'smooth' });
              }
            }}
          />

          {/* Platform-Neutral Hero */}
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-start">
            <div className="lg:col-span-7 space-y-6 text-start">
              <p className="text-xs font-medium text-sky-400">
                {t('apex.kicker', { domain: rootDomain })}
              </p>
              <h1 className="text-3xl sm:text-4xl lg:text-5xl font-semibold tracking-tight text-slate-50 leading-tight [text-wrap:balance]">
                {t('apex.heroTitle')}
              </h1>
              <p className="text-sm sm:text-base text-slate-400 leading-relaxed max-w-2xl">
                {t('apex.heroSubtitle', { placeholder: `<slug>.${rootDomain}` })}
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                {onOpenVendorRegistration && (
                  <button
                    type="button"
                    onClick={() => onOpenVendorRegistration('register')}
                    className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-slate-100 bg-teal-700 hover:bg-teal-600 rounded-md transition-colors"
                  >
                    {t('authModal.tabRegister')}
                    <ArrowRight className="w-4 h-4 rtl:rotate-180" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            {/* External Redirect Only: Existing Vendor Workspace Lookup */}
            <aside className="lg:col-span-5 border border-slate-800 rounded-lg bg-[#0F172A] p-5 sm:p-6 space-y-5 text-start">
              <div className="space-y-2">
                <div className="w-10 h-10 rounded-md bg-slate-800 border border-slate-700 flex items-center justify-center text-sky-400">
                  <Building2 className="w-5 h-5" aria-hidden="true" />
                </div>
                <h2 className="text-lg font-semibold text-slate-50">
                  {t('apex.lookupTitle')}
                </h2>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {t('apex.lookupSubtitle')}
                </p>
              </div>

              <form onSubmit={handleWorkspaceLookup} noValidate className="space-y-3">
                <div className="space-y-1.5">
                  <label
                    htmlFor="vendor-workspace-lookup"
                    className="block text-xs font-medium text-slate-300 text-start"
                  >
                    {t('apex.lookupLabel')}
                  </label>
                  <div className="flex items-center rounded-md border border-slate-700 bg-[#0B1120] focus-within:border-sky-400">
                    <Search className="w-4 h-4 text-slate-500 ms-3 shrink-0" aria-hidden="true" />
                    <input
                      id="vendor-workspace-lookup"
                      type="text"
                      dir="ltr"
                      value={lookupInput}
                      onChange={(e) => {
                        setLookupInput(e.target.value);
                        if (lookupError) setLookupError(null);
                      }}
                      placeholder={t('apex.lookupPlaceholder', { domain: rootDomain })}
                      className="w-full min-w-0 px-3 py-2.5 text-sm font-mono bg-transparent text-slate-100 placeholder:text-slate-500 focus:outline-none text-start"
                    />
                  </div>
                </div>

                {lookupError && (
                  <p
                    role="alert"
                    className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3 py-2 text-start"
                  >
                    {lookupError}
                  </p>
                )}

                <button
                  type="submit"
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-md transition-colors"
                >
                  {t('apex.lookupButton')}
                  <ArrowRight className="w-4 h-4 rtl:rotate-180" aria-hidden="true" />
                </button>
              </form>

              <p className="text-[11px] text-slate-500 leading-relaxed">
                {t('apex.lookupNote')}
              </p>
            </aside>
          </section>

          {/* Compact Neutral Trust Strip */}
          <section
            aria-label="Platform capabilities"
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
          >
            {[
              { icon: ShieldCheck, label: t('apex.trust.zeroKnowledge') },
              { icon: Database, label: t('apex.trust.isolatedDb') },
              { icon: Lock, label: t('apex.trust.inviteOnly') },
              { icon: Globe, label: t('apex.trust.bilingual') },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.label}
                  className="flex items-center gap-2.5 rounded-lg border border-slate-800/90 bg-[#0F172A]/80 px-4 py-3 text-xs font-medium text-slate-200"
                >
                  <Icon className="w-4 h-4 text-teal-400 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </div>
              );
            })}
          </section>

          {/* Neutral Architecture Summary */}
          <section className="border-t border-slate-800 pt-10 sm:pt-12 grid grid-cols-1 md:grid-cols-3 gap-6 text-start">
            <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-2">
              <h2 className="text-base font-semibold text-slate-100">
                {t('apex.feature1Title')}
              </h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                {t('apex.feature1Body', { db: 'tenant_<slug>' })}
              </p>
            </div>
            <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-2">
              <h2 className="text-base font-semibold text-slate-100">
                {t('apex.feature2Title')}
              </h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                {t('apex.feature2Body')}
              </p>
            </div>
            <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-2">
              <h2 className="text-base font-semibold text-slate-100">
                {t('apex.feature3Title')}
              </h2>
              <p className="text-sm text-slate-400 leading-relaxed">
                {t('apex.feature3Body', { status: 'pending_review' })}
              </p>
            </div>
          </section>
        </main>

        <footer className="border-t border-slate-800 py-5 px-4 sm:px-6">
          <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs text-slate-400">
            <span>{t('apex.footer', { domain: rootDomain })}</span>
            {showHostSwitcher && availableHostKeys && (
              <HostPreviewSwitcher
                hostKey={hostKey}
                onChangeHostKey={onChangeHostKey}
                availableHostKeys={availableHostKeys}
              />
            )}
          </div>
        </footer>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // B. STANDALONE VENDOR SUBDOMAIN (<slug>.wts-ye.online)
  // Strictly isolated to activeTenant's branding & invite-only partner hosts.
  // -------------------------------------------------------------------------
  const { branding, info } = activeTenant;
  const tenantSlug = info.slug ?? hostKey;
  const tenantSubdomain = info.subdomain ?? `${tenantSlug}.${rootDomain}`;

  return (
    <div dir={dir} className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
      <header className="border-b border-slate-800 bg-[#0B1120]">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            {!logoError && branding.logoUrl ? (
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
                {tenantSlug.slice(0, 3).toUpperCase()}
              </div>
            )}
            <span className="text-base font-semibold text-slate-50 truncate">
              {branding.displayName}
            </span>
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-400 shrink-0">
            <span className="hidden sm:inline font-mono dir-ltr">{tenantSubdomain}</span>
            <LanguageSwitcher compact />
            <button
              type="button"
              onClick={focusVendorLoginForm}
              className="px-4 py-2 text-xs font-medium text-white rounded-md transition-colors whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {t('vendorHome.signInBtn')}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-8 sm:py-10 flex flex-col justify-center space-y-8 text-start">
        {/* Per-Vendor Scoped Panoramic Motion Stage */}
        <MotionSlideDeck
          assets={
            vendorMedia && vendorMedia.length > 0
              ? vendorMedia
              : createVendorSeedMedia(tenantSlug, branding.displayName, branding.primaryColor)
          }
          compact
          onCtaClick={(url) => {
            if (url === '#vendor-signin') {
              focusVendorLoginForm();
            }
          }}
        />

        <div className="space-y-4 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="dir-ltr">{tenantSubdomain}</span>
            <span aria-hidden="true">·</span>
            <span className="font-sans">{t('vendorHome.dedicatedWorkspace')}</span>
            {!strictAuth && branding.taxId && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{t('vendorHome.taxId', { taxId: branding.taxId })}</span>
              </>
            )}
          </div>
          <h1 className="text-2xl sm:text-3xl lg:text-4xl font-semibold tracking-tight text-slate-50 leading-tight [text-wrap:balance]">
            {t('vendorHome.title', { name: branding.displayName })}
          </h1>
          <p className="text-sm text-slate-400 leading-relaxed">
            {t('vendorHome.subtitle', { host: tenantSubdomain })}
          </p>
        </div>

        {/* Locked Home Entry: Authenticated Prime Vendor Sign-In Form */}
        <section
          aria-label={t('vendorHome.signInBtn')}
          className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch"
        >
          <div className="lg:col-span-7 text-start border border-slate-700 rounded-lg bg-[#0F172A] p-6 sm:p-7 flex flex-col justify-between gap-6">
            <div className="space-y-4">
              <div className="flex items-center gap-3">
                <div
                  className="w-11 h-11 rounded-md flex items-center justify-center text-white shrink-0"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  <Shield className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-xl font-semibold text-slate-50">
                    {t('vendorHome.cardTitle')}
                  </h2>
                  <p className="text-xs text-slate-400">
                    {t('vendorLogin.securityNotice', { host: tenantSubdomain })}
                  </p>
                </div>
              </div>

              <form onSubmit={handleVendorSignInSubmit} noValidate className="space-y-4 pt-1">
                <div className="space-y-1.5">
                  <label
                    htmlFor="vendor-login-email"
                    className="block text-xs font-medium text-slate-300"
                  >
                    {t('vendorLogin.emailLabel')}
                  </label>
                  <input
                    id="vendor-login-email"
                    name="email"
                    type="email"
                    dir="ltr"
                    required
                    autoComplete="username"
                    value={loginEmail}
                    onChange={(e) => {
                      setLoginEmail(e.target.value);
                      if (loginError) setLoginError(null);
                    }}
                    placeholder={t('vendorLogin.emailPlaceholder', { host: tenantSubdomain })}
                    className="w-full px-3 py-2.5 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="vendor-login-password"
                    className="block text-xs font-medium text-slate-300"
                  >
                    {t('vendorLogin.passwordLabel')}
                  </label>
                  <input
                    id="vendor-login-password"
                    name="password"
                    type="password"
                    dir="ltr"
                    required
                    autoComplete="current-password"
                    value={loginPassword}
                    onChange={(e) => {
                      setLoginPassword(e.target.value);
                      if (loginError) setLoginError(null);
                    }}
                    placeholder={t('vendorLogin.passwordPlaceholder')}
                    className="w-full px-3 py-2.5 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                  />
                </div>

                {loginError && (
                  <p
                    role="alert"
                    className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3 py-2 text-start"
                  >
                    {loginError}
                  </p>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <button
                    type="submit"
                    disabled={loginSubmitting}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-white rounded-md transition-opacity disabled:opacity-60"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    <Lock className="w-4 h-4" aria-hidden="true" />
                    <span>
                      {loginSubmitting ? t('vendorLogin.signingIn') : t('vendorLogin.submitBtn')}
                    </span>
                    <ArrowRight className="w-4 h-4 rtl:rotate-180" aria-hidden="true" />
                  </button>

                  {allowDemoBypass && !strictAuth && (
                    <button
                      type="button"
                      onClick={() => onEnterPortal('vendor_admin')}
                      className="text-xs text-slate-400 hover:text-slate-200 underline underline-offset-4"
                    >
                      {t('vendorLogin.devPreviewBypass')}
                    </button>
                  )}
                </div>
              </form>
            </div>
          </div>

          <div className="lg:col-span-5 rounded-lg border border-slate-800 bg-[#0F172A]/70 p-6 flex flex-col justify-between gap-5">
            <div className="space-y-3">
              <div className="w-10 h-10 rounded-md flex items-center justify-center bg-slate-800 text-slate-200">
                <Lock className="w-5 h-5" aria-hidden="true" />
              </div>
              <h2 className="text-base font-semibold text-slate-100">
                {t('vendorHome.inviteTitle')}
              </h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                {t('vendorHome.inviteBody', { name: branding.displayName })}
              </p>
              <dl className="space-y-1.5 text-[11px] text-slate-300 pt-1">
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-400">{t('vendorHome.inviteClients')}</dt>
                  <dd className="font-mono dir-ltr">c-&lt;party&gt;.{tenantSlug}.{rootDomain}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-400">{t('vendorHome.inviteSubs')}</dt>
                  <dd className="font-mono dir-ltr">s-&lt;party&gt;.{tenantSlug}.{rootDomain}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-400">{t('vendorHome.inviteSources')}</dt>
                  <dd className="font-mono dir-ltr">src-&lt;party&gt;.{tenantSlug}.{rootDomain}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-slate-400">{t('vendorHome.inviteBeneficiaries')}</dt>
                  <dd className="font-mono dir-ltr">b-&lt;party&gt;.{tenantSlug}.{rootDomain}</dd>
                </div>
              </dl>
            </div>
            <p className="text-[11px] text-slate-500">
              {t('vendorHome.inviteHelp')}
            </p>
          </div>
        </section>

        <div className="border-t border-slate-800 pt-6 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-400">
          <div className="flex items-center gap-2 min-w-0">
            <Users className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {t('vendorHome.support')}:{' '}
              <span className="text-slate-300 dir-ltr">{branding.supportEmail}</span> ·{' '}
              <span className="font-mono text-slate-300 dir-ltr tabular-nums">{branding.supportPhone}</span>
            </span>
          </div>
          <span className="text-slate-500 max-w-md truncate">{branding.footerText}</span>
        </div>
      </main>

      <footer className="border-t border-slate-800 py-4 px-4 sm:px-6">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <span>{t('vendorHome.footer', { name: branding.displayName, host: tenantSubdomain })}</span>
          {showHostSwitcher && availableHostKeys && (
            <HostPreviewSwitcher
              hostKey={hostKey}
              onChangeHostKey={onChangeHostKey}
              availableHostKeys={availableHostKeys}
            />
          )}
        </div>
      </footer>
    </div>
  );
}

function HostPreviewSwitcher({
  hostKey,
  onChangeHostKey,
  availableHostKeys,
}: {
  hostKey: HostPreviewKey;
  onChangeHostKey: (k: HostPreviewKey) => void;
  availableHostKeys: { key: string; label: string }[];
}) {
  return (
    <div className="flex items-center gap-2 flex-wrap" role="group" aria-label="Switch host subdomain preview">
      {availableHostKeys.map((item) => (
        <button
          key={item.key}
          type="button"
          aria-pressed={hostKey === item.key}
          onClick={() => onChangeHostKey(item.key)}
          className={`px-2 py-1 rounded font-mono text-xs dir-ltr transition-colors ${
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
