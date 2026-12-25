import { FormEvent, useEffect, useState } from 'react';
import {
  ArrowRight,
  Building2,
  Database,
  Droplets,
  Globe,
  KeyRound,
  Lock,
  Search,
  Shield,
  ShieldCheck,
  Truck,
  Users,
} from 'lucide-react';
import { ROOT_DOMAIN } from '../data/phase1Schema';
import { useI18n } from '../i18n/I18nContext';
import { InvitePortalRole, TenantWorkspaceData, WtsPortalRole } from '../types/erp';
import { APEX_SEED_MEDIA, MediaAsset, createVendorSeedMedia } from '../utils/mediaAndSlides';
import { buildPortalSubdomain } from '../utils/portalInvites';
import { LanguageSwitcher } from './LanguageSwitcher';
import { MotionSlideDeck } from './MotionSlideDeck';

export type HostPreviewKey = string;

export interface AcceptInviteFormSubmission {
  portalRole: InvitePortalRole;
  token: string;
  fullName: string;
  email: string;
  password: string;
  enableMfa: boolean;
  mfaSecret?: string;
  mfaCode?: string;
}

interface LandingPageProps {
  hostKey: HostPreviewKey;
  rootDomain?: string;
  onChangeHostKey: (key: HostPreviewKey) => void;
  activeTenant: TenantWorkspaceData | null;
  onEnterPortal: (role: WtsPortalRole) => void;
  onVendorLogin?: (
    email: string,
    password: string,
    options?: { mfaCode?: string; selectedPortal?: WtsPortalRole },
  ) => Promise<{ ok: boolean; error?: string }>;
  onAcceptInvite?: (
    payload: AcceptInviteFormSubmission,
  ) => Promise<{ ok: boolean; error?: string }>;
  onInspectInvite?: (params: {
    portalRole?: InvitePortalRole;
    token: string;
  }) => Promise<{
    ok: boolean;
    error?: string;
    portalRole?: InvitePortalRole;
    partyLabel?: string;
    expiresAt?: string;
    inviteEmail?: string;
    emailDomain?: string;
    requireMfa?: boolean;
    label?: string;
    suggestedMfaSecret?: string;
    suggestedOtpauthUri?: string;
  }>;
  onForgotPassword?: (email: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  onResetPassword?: (params: { token: string; newPassword: string }) => Promise<{ ok: boolean; error?: string }>;
  pendingInvite?: { portalRole?: InvitePortalRole; token: string } | null;
  pendingResetToken?: string | null;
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
  onAcceptInvite,
  onInspectInvite,
  onForgotPassword,
  onResetPassword,
  pendingInvite,
  pendingResetToken,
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
  const [selectedPortal, setSelectedPortal] = useState<WtsPortalRole>(
    pendingInvite?.portalRole ?? 'vendor_admin',
  );
  const [authTab, setAuthTab] = useState<'login' | 'invite' | 'forgot'>(
    pendingInvite ? 'invite' : pendingResetToken ? 'forgot' : 'login',
  );
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginMfaCode, setLoginMfaCode] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Forgot & Reset Password State
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotSubmitting, setForgotSubmitting] = useState(false);
  const [forgotMessage, setForgotMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [resetToken, setResetToken] = useState(pendingResetToken ?? '');
  const [resetNewPw, setResetNewPw] = useState('');
  const [resetConfirmPw, setResetConfirmPw] = useState('');
  const [resetSubmitting, setResetSubmitting] = useState(false);
  const [resetMessage, setResetMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Vendor-Issued Invite Acceptance + First-Login Password / MFA Setup State
  const [inviteToken, setInviteToken] = useState(pendingInvite?.token ?? '');
  const [inviteFullName, setInviteFullName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [invitePassword, setInvitePassword] = useState('');
  const [inviteEnableMfa, setInviteEnableMfa] = useState(false);
  const [inviteRequireMfa, setInviteRequireMfa] = useState(false);
  const [inviteMfaSecret, setInviteMfaSecret] = useState('');
  const [inviteOtpauthUri, setInviteOtpauthUri] = useState('');
  const [inviteMfaCode, setInviteMfaCode] = useState('');
  const [inviteBoundDomain, setInviteBoundDomain] = useState<string | undefined>(undefined);
  const [inviteBoundEmail, setInviteBoundEmail] = useState<string | undefined>(undefined);
  const [invitePreview, setInvitePreview] = useState<{
    portalRole: InvitePortalRole;
    label?: string;
    partyLabel?: string;
    expiresAt?: string;
    requireMfa?: boolean;
  } | null>(null);
  const [inviteInspecting, setInviteInspecting] = useState(false);
  const [inviteSubmitting, setInviteSubmitting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  async function runInspectInvite(tokenVal: string, portalRoleHint?: InvitePortalRole) {
    if (!onInspectInvite || !tokenVal.trim()) return;
    setInviteInspecting(true);
    setInviteError(null);
    try {
      const res = await onInspectInvite({ portalRole: portalRoleHint, token: tokenVal.trim() });
      if (res.ok) {
        const resolvedRole = res.portalRole ?? portalRoleHint;
        if (resolvedRole) {
          setSelectedPortal(resolvedRole);
        }
        if (res.inviteEmail) {
          setInviteEmail(res.inviteEmail);
          setInviteBoundEmail(res.inviteEmail);
        }
        if (res.emailDomain) setInviteBoundDomain(res.emailDomain);
        if (res.requireMfa) {
          setInviteRequireMfa(true);
          setInviteEnableMfa(true);
        }
        if (res.suggestedMfaSecret) setInviteMfaSecret(res.suggestedMfaSecret);
        if (res.suggestedOtpauthUri) setInviteOtpauthUri(res.suggestedOtpauthUri);
        if (resolvedRole) {
          setInvitePreview({
            portalRole: resolvedRole,
            label: res.label,
            partyLabel: res.partyLabel,
            expiresAt: res.expiresAt,
            requireMfa: res.requireMfa,
          });
        }
      } else if (res.error) {
        setInvitePreview(null);
        setInviteError(res.error);
      }
    } finally {
      setInviteInspecting(false);
    }
  }

  useEffect(() => {
    if (!pendingInvite) return;
    if (pendingInvite.portalRole) {
      setSelectedPortal(pendingInvite.portalRole);
    }
    setAuthTab('invite');
    setInviteToken(pendingInvite.token);
    void runInspectInvite(pendingInvite.token, pendingInvite.portalRole);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingInvite]);

  useEffect(() => {
    if (!pendingResetToken) return;
    setAuthTab('forgot');
    setResetToken(pendingResetToken);
  }, [pendingResetToken]);

  async function handleForgotRequestSubmit(e: FormEvent) {
    e.preventDefault();
    setForgotMessage(null);
    const clean = forgotEmail.trim().toLowerCase();
    if (!clean || !clean.includes('@')) {
      setForgotMessage({ kind: 'err', text: t('vendorLogin.errorRequired') });
      return;
    }
    if (!onForgotPassword) return;
    setForgotSubmitting(true);
    try {
      const res = await onForgotPassword(clean);
      if (res.ok) {
        setForgotMessage({
          kind: 'ok',
          text: res.message || t('auth.forgotSubtitle'),
        });
      } else {
        setForgotMessage({ kind: 'err', text: res.error ?? t('feedback.error') });
      }
    } finally {
      setForgotSubmitting(false);
    }
  }

  async function handleConfirmResetSubmit(e: FormEvent) {
    e.preventDefault();
    setResetMessage(null);
    if (!resetToken.trim() || !resetNewPw) {
      setResetMessage({ kind: 'err', text: t('vendorLogin.errorRequired') });
      return;
    }
    if (resetNewPw !== resetConfirmPw) {
      setResetMessage({
        kind: 'err',
        text: dir === 'rtl' ? 'تأكيد كلمة المرور غير متطابق.' : 'Password confirmation does not match.',
      });
      return;
    }
    if (!onResetPassword) return;
    setResetSubmitting(true);
    try {
      const res = await onResetPassword({ token: resetToken.trim(), newPassword: resetNewPw });
      if (res.ok) {
        setResetToken('');
        setResetNewPw('');
        setResetConfirmPw('');
        setResetMessage({ kind: 'ok', text: t('auth.resetSuccess') });
      } else {
        setResetMessage({ kind: 'err', text: res.error ?? t('feedback.error') });
      }
    } finally {
      setResetSubmitting(false);
    }
  }

  function focusVendorLoginForm(portal?: WtsPortalRole) {
    if (portal) {
      setSelectedPortal(portal);
      if (portal === 'vendor_admin') {
        setAuthTab('login');
      }
      setLoginError(null);
      setInviteError(null);
    }
    const targetId =
      portal && portal !== 'vendor_admin' && authTab === 'invite'
        ? 'invite-accept-token'
        : 'vendor-login-email';
    const el = document.getElementById(targetId) as HTMLInputElement | null;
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
      const res = await onVendorLogin(trimmedEmail, loginPassword, {
        mfaCode: loginMfaCode.trim() || undefined,
        selectedPortal,
      });
      if (!res.ok) {
        setLoginError(res.error ?? 'Sign-in failed.');
      } else {
        setLoginPassword('');
        setLoginMfaCode('');
      }
    } finally {
      setLoginSubmitting(false);
    }
  }

  async function handleAcceptInviteSubmit(e: FormEvent) {
    e.preventDefault();
    setInviteError(null);
    if (selectedPortal === 'vendor_admin') {
      setInviteError('Select an external partner portal to accept a vendor-issued invite.');
      return;
    }
    if (!inviteToken.trim() || !inviteFullName.trim() || !inviteEmail.trim() || !invitePassword) {
      setInviteError('Complete your invite token, full name, email, and strong password.');
      return;
    }
    if (!onAcceptInvite) {
      setInviteError('Invitation acceptance service is unavailable.');
      return;
    }
    setInviteSubmitting(true);
    try {
      const res = await onAcceptInvite({
        portalRole: selectedPortal,
        token: inviteToken.trim(),
        fullName: inviteFullName.trim(),
        email: inviteEmail.trim(),
        password: invitePassword,
        enableMfa: inviteEnableMfa || inviteRequireMfa,
        mfaSecret: inviteMfaSecret.trim() || undefined,
        mfaCode: inviteMfaCode.trim() || undefined,
      });
      if (!res.ok) {
        setInviteError(res.error ?? 'Could not accept invitation.');
      } else {
        setInvitePassword('');
        setInviteMfaCode('');
      }
    } finally {
      setInviteSubmitting(false);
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
              <img
                src="/assets/wts_logo.svg"
                alt={t('brand.name')}
                className="w-9 h-9 rounded-md object-contain shrink-0"
              />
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
              onClick={() => focusVendorLoginForm()}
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

        <div className="space-y-3 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5 rounded border border-emerald-900/70 bg-emerald-950/40 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
              <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
              {t('portalSelector.hostBoundBadge')}
            </span>
            <span className="font-mono dir-ltr text-slate-300">{tenantSubdomain}</span>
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
            {branding.displayName}
            <span className="block text-slate-200 mt-1">{t('portalSelector.subtitle')}</span>
          </h1>
          <p className="text-sm text-slate-400 leading-relaxed">
            {t('portalSelector.lead')}{' '}
            <code className="font-mono text-slate-200 dir-ltr inline-block">{tenantSubdomain}</code>
          </p>
        </div>

        {/* 5-Card Isolated Portal Selector (Host- & Auth-Bound) */}
        <section
          aria-label={t('portalSelector.subtitle')}
          className="grid grid-cols-1 md:grid-cols-3 gap-4"
        >
          {(
            [
              {
                role: 'vendor_admin' as WtsPortalRole,
                title: t('portalSelector.vendor.title'),
                desc: t('portalSelector.vendor.desc'),
                cta: t('portalSelector.vendor.cta'),
                icon: Shield,
                iconBg: 'bg-blue-600/90 text-white',
                span: '',
              },
              {
                role: 'water_source_portal' as WtsPortalRole,
                title: t('portalSelector.source.title'),
                desc: t('portalSelector.source.desc'),
                cta: t('portalSelector.source.cta'),
                icon: Droplets,
                iconBg: 'bg-sky-600/90 text-white',
                span: '',
              },
              {
                role: 'subcontractor_portal' as WtsPortalRole,
                title: t('portalSelector.subcontractor.title'),
                desc: t('portalSelector.subcontractor.desc'),
                cta: t('portalSelector.subcontractor.cta'),
                icon: Truck,
                iconBg: 'bg-amber-600/90 text-white',
                span: '',
              },
              {
                role: 'client_portal' as WtsPortalRole,
                title: t('portalSelector.client.title'),
                desc: t('portalSelector.client.desc'),
                cta: t('portalSelector.client.cta'),
                icon: Building2,
                iconBg: 'bg-cyan-600/90 text-white',
                span: '',
              },
              {
                role: 'beneficiary_portal' as WtsPortalRole,
                title: t('portalSelector.beneficiary.title'),
                desc: t('portalSelector.beneficiary.desc'),
                cta: t('portalSelector.beneficiary.cta'),
                icon: ShieldCheck,
                iconBg: 'bg-emerald-600/90 text-white',
                span: 'md:col-span-2',
              },
            ] as const
          ).map((card) => {
            const Icon = card.icon;
            const isSelected = selectedPortal === card.role;
            const expectedPortalHost = buildPortalSubdomain(tenantSlug, card.role, rootDomain);
            return (
              <button
                key={card.role}
                type="button"
                data-portal-card={card.role}
                aria-pressed={isSelected}
                onClick={() => focusVendorLoginForm(card.role)}
                className={`group text-start rounded-xl border p-5 flex flex-col justify-between gap-5 transition-all ${card.span} ${
                  isSelected
                    ? 'border-sky-400/90 bg-[#111D35] ring-1 ring-sky-400/40'
                    : 'border-slate-800 bg-[#0F172A] hover:border-slate-600 hover:bg-[#131E36]'
                }`}
              >
                <div className="space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div
                      className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${card.iconBg}`}
                    >
                      <Icon className="w-5 h-5" aria-hidden="true" />
                    </div>
                    <span className="text-[10px] font-mono text-slate-400 dir-ltr truncate max-w-[190px]">
                      {expectedPortalHost}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    <h2 className="text-base font-semibold text-slate-50">{card.title}</h2>
                    <p className="text-xs text-slate-400 leading-relaxed">{card.desc}</p>
                  </div>
                </div>
                <div className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-200 group-hover:text-sky-300">
                  <span>{card.cta}</span>
                  <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
                </div>
              </button>
            );
          })}
        </section>

        {/* Authenticated Portal Entry: Standard Sign-In + Vendor-Issued Invitation Acceptance */}
        <section
          aria-label={t('vendorHome.signInBtn')}
          className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch"
        >
          <div className="lg:col-span-7 text-start border border-slate-700 rounded-lg bg-[#0F172A] p-6 sm:p-7 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-10 h-10 rounded-md flex items-center justify-center text-white shrink-0"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    {authTab === 'invite' ? (
                      <KeyRound className="w-5 h-5" aria-hidden="true" />
                    ) : (
                      <Shield className="w-5 h-5" aria-hidden="true" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-[11px] uppercase tracking-wider text-sky-400 font-medium">
                      {t('portalSelector.selectedPortalHint')}: {t(`role.${selectedPortal}`)}
                    </div>
                    <h2 className="text-lg font-semibold text-slate-50 truncate">
                      {authTab === 'invite'
                        ? t('portalSelector.tabAcceptInvite')
                        : t('vendorHome.cardTitle')}
                    </h2>
                  </div>
                </div>

                {selectedPortal !== 'vendor_admin' && (
                  <div
                    className="inline-flex rounded-md border border-slate-700 bg-[#0B1120] p-0.5 text-xs"
                    role="tablist"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={authTab === 'login'}
                      onClick={() => setAuthTab('login')}
                      className={`px-2.5 py-1 rounded transition-colors ${
                        authTab === 'login' ? 'bg-slate-800 text-white font-medium' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t('portalSelector.tabSignIn')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={authTab === 'invite'}
                      onClick={() => setAuthTab('invite')}
                      className={`px-2.5 py-1 rounded transition-colors ${
                        authTab === 'invite' ? 'bg-slate-800 text-white font-medium' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {t('portalSelector.tabAcceptInvite')}
                    </button>
                  </div>
                )}
              </div>

              <p className="text-xs text-slate-400">
                {t('vendorLogin.securityNotice', { host: tenantSubdomain })}
              </p>

              {authTab === 'forgot' ? (
                <div className="space-y-4 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-100">{t('auth.forgotTitle')}</h3>
                    <button
                      type="button"
                      onClick={() => setAuthTab('login')}
                      className="text-xs text-sky-400 hover:text-sky-300 underline underline-offset-4"
                    >
                      {t('auth.backToSignIn')}
                    </button>
                  </div>
                  <p className="text-xs text-slate-400">{t('auth.forgotSubtitle')}</p>
                  <form onSubmit={handleForgotRequestSubmit} noValidate className="space-y-3">
                    <input
                      id="forgot-password-email"
                      type="email"
                      dir="ltr"
                      required
                      value={forgotEmail}
                      onChange={(e) => setForgotEmail(e.target.value)}
                      placeholder={t('vendorLogin.emailPlaceholder', { host: tenantSubdomain })}
                      className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 text-start"
                    />
                    {forgotMessage && (
                      <p
                        role={forgotMessage.kind === 'err' ? 'alert' : 'status'}
                        className={`text-xs rounded-md px-3 py-2 border ${
                          forgotMessage.kind === 'ok'
                            ? 'bg-emerald-950/50 border-emerald-800/70 text-emerald-200'
                            : 'bg-red-950/50 border-red-900/70 text-red-300'
                        }`}
                      >
                        {forgotMessage.text}
                      </p>
                    )}
                    <button
                      type="submit"
                      disabled={forgotSubmitting}
                      className="px-4 py-2 text-xs font-medium text-white rounded-md disabled:opacity-60"
                      style={{ backgroundColor: 'var(--brand-primary)' }}
                    >
                      {t('auth.forgotSubmit')}
                    </button>
                  </form>

                  <form
                    onSubmit={handleConfirmResetSubmit}
                    noValidate
                    className="space-y-3 border-t border-slate-800 pt-4"
                  >
                    <h4 className="text-xs font-semibold text-slate-200">{t('auth.forgotConfirmTitle')}</h4>
                    <input
                      id="reset-password-token"
                      type="text"
                      dir="ltr"
                      required
                      value={resetToken}
                      onChange={(e) => setResetToken(e.target.value)}
                      placeholder={t('auth.resetTokenPlaceholder')}
                      className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 text-start"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <input
                        id="reset-password-new"
                        type="password"
                        dir="ltr"
                        required
                        value={resetNewPw}
                        onChange={(e) => setResetNewPw(e.target.value)}
                        placeholder={t('auth.newPasswordLabel')}
                        className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 text-start"
                      />
                      <input
                        id="reset-password-confirm"
                        type="password"
                        dir="ltr"
                        required
                        value={resetConfirmPw}
                        onChange={(e) => setResetConfirmPw(e.target.value)}
                        placeholder={t('auth.confirmPasswordLabel')}
                        className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 text-start"
                      />
                    </div>
                    {resetMessage && (
                      <p
                        role={resetMessage.kind === 'err' ? 'alert' : 'status'}
                        className={`text-xs rounded-md px-3 py-2 border ${
                          resetMessage.kind === 'ok'
                            ? 'bg-emerald-950/50 border-emerald-800/70 text-emerald-200'
                            : 'bg-red-950/50 border-red-900/70 text-red-300'
                        }`}
                      >
                        {resetMessage.text}
                      </p>
                    )}
                    <button
                      type="submit"
                      disabled={resetSubmitting}
                      className="px-4 py-2 text-xs font-medium text-white bg-slate-800 hover:bg-slate-700 border border-slate-600 rounded-md disabled:opacity-60"
                    >
                      {t('auth.resetSubmit')}
                    </button>
                  </form>
                </div>
              ) : authTab === 'login' || (selectedPortal === 'vendor_admin' && !invitePreview) ? (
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

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                    <div className="sm:col-span-7 space-y-1.5">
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
                    <div className="sm:col-span-5 space-y-1.5">
                      <label
                        htmlFor="vendor-login-mfa"
                        className="block text-xs font-medium text-slate-300"
                      >
                        {t('portalSelector.mfaCodeLabel')}
                      </label>
                      <input
                        id="vendor-login-mfa"
                        name="mfa_code"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        dir="ltr"
                        value={loginMfaCode}
                        onChange={(e) => setLoginMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder={t('portalSelector.mfaCodePlaceholder')}
                        className="w-full px-3 py-2.5 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start tabular-nums"
                      />
                    </div>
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

                    <div className="flex items-center gap-3">
                      {onForgotPassword && (
                        <button
                          type="button"
                          onClick={() => {
                            setForgotEmail(loginEmail);
                            setAuthTab('forgot');
                          }}
                          className="text-xs text-sky-400 hover:text-sky-300 underline underline-offset-4"
                        >
                          {t('auth.forgotLink')}
                        </button>
                      )}
                      {allowDemoBypass && !strictAuth && (
                        <button
                          type="button"
                          onClick={() => onEnterPortal(selectedPortal)}
                          className="text-xs text-slate-400 hover:text-slate-200 underline underline-offset-4"
                        >
                          {t('vendorLogin.devPreviewBypass')}
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              ) : (
                <form onSubmit={handleAcceptInviteSubmit} noValidate className="space-y-3.5 pt-1">
                  {invitePreview && (
                    <div className="rounded-md border border-emerald-800/70 bg-emerald-950/35 p-3 space-y-1 text-xs">
                      <div className="font-semibold text-emerald-200">{t('auth.invitePreviewTitle')}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 text-[11px] text-slate-200">
                        <div>
                          <span className="text-slate-400">{t('auth.invitePreviewPortal')}: </span>
                          <span className="font-medium">{t(`role.${invitePreview.portalRole}`)}</span>
                        </div>
                        {invitePreview.partyLabel && (
                          <div>
                            <span className="text-slate-400">{t('auth.invitePreviewParty')}: </span>
                            <span className="font-medium">{invitePreview.partyLabel}</span>
                          </div>
                        )}
                        {invitePreview.expiresAt && (
                          <div className="dir-ltr text-start">
                            <span className="text-slate-400">{t('auth.invitePreviewExpires')}: </span>
                            <span className="font-mono">{invitePreview.expiresAt.slice(0, 16).replace('T', ' ')} UTC</span>
                          </div>
                        )}
                      </div>
                      {invitePreview.requireMfa && (
                        <div className="text-[11px] text-amber-300 pt-0.5">
                          {t('auth.invitePreviewMfaRequired')}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="space-y-1">
                    <label htmlFor="invite-accept-token" className="block text-xs font-medium text-slate-300">
                      {t('portalSelector.inviteTokenLabel')}
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="invite-accept-token"
                        type="text"
                        dir="ltr"
                        required
                        value={inviteToken}
                        onChange={(e) => setInviteToken(e.target.value)}
                        placeholder={t('portalSelector.inviteTokenPlaceholder')}
                        className="flex-1 px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                      />
                      {onInspectInvite && (
                        <button
                          type="button"
                          disabled={inviteInspecting || !inviteToken.trim()}
                          onClick={() =>
                            void runInspectInvite(
                              inviteToken,
                              selectedPortal === 'vendor_admin' ? undefined : selectedPortal,
                            )
                          }
                          className="px-3 py-2 rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 whitespace-nowrap disabled:opacity-50"
                        >
                          {inviteInspecting ? t('auth.inviteInspecting') : t('auth.inviteInspectBtn')}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label htmlFor="invite-accept-name" className="block text-xs font-medium text-slate-300">
                        {t('portalSelector.fullNameLabel')}
                      </label>
                      <input
                        id="invite-accept-name"
                        type="text"
                        required
                        value={inviteFullName}
                        onChange={(e) => setInviteFullName(e.target.value)}
                        placeholder={t('portalSelector.fullNamePlaceholder')}
                        className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="invite-accept-email" className="block text-xs font-medium text-slate-300">
                        {t('vendorLogin.emailLabel')}
                        {inviteBoundDomain && (
                          <span className="ms-1 text-[10px] font-mono text-sky-400 dir-ltr">
                            (@{inviteBoundDomain})
                          </span>
                        )}
                      </label>
                      <input
                        id="invite-accept-email"
                        type="email"
                        dir="ltr"
                        required
                        readOnly={Boolean(inviteBoundEmail)}
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                        placeholder={inviteBoundDomain ? `name@${inviteBoundDomain}` : 'partner@org.org'}
                        className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="invite-accept-password" className="block text-xs font-medium text-slate-300">
                      {t('portalSelector.newPasswordLabel')}
                    </label>
                    <input
                      id="invite-accept-password"
                      type="password"
                      dir="ltr"
                      required
                      autoComplete="new-password"
                      value={invitePassword}
                      onChange={(e) => setInvitePassword(e.target.value)}
                      placeholder={t('portalSelector.newPasswordPlaceholder')}
                      className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                    />
                  </div>

                  <div className="rounded-md border border-slate-800 bg-[#0B1120] p-3 space-y-2.5">
                    <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={inviteEnableMfa || inviteRequireMfa}
                        disabled={inviteRequireMfa}
                        onChange={(e) => setInviteEnableMfa(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-900"
                      />
                      <span>{t('portalSelector.enableMfaLabel')}</span>
                    </label>

                    {(inviteEnableMfa || inviteRequireMfa) && (
                      <div className="space-y-2 pt-1">
                        {inviteOtpauthUri && (
                          <div className="rounded bg-slate-900/90 border border-slate-700 p-2 text-[11px] space-y-1">
                            <div className="text-slate-400">{t('auth.mfaScanHint')}</div>
                            <code className="block font-mono text-[10px] text-sky-300 break-all dir-ltr">
                              {inviteOtpauthUri}
                            </code>
                          </div>
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div className="space-y-1">
                            <label htmlFor="invite-mfa-secret" className="block text-[11px] text-slate-400">
                              {t('portalSelector.mfaSecretLabel')}
                            </label>
                            <input
                              id="invite-mfa-secret"
                              type="text"
                              dir="ltr"
                              value={inviteMfaSecret}
                              onChange={(e) => setInviteMfaSecret(e.target.value.toUpperCase())}
                              placeholder="BASE32SECRET..."
                              className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-900 border border-slate-700 rounded text-sky-300"
                            />
                          </div>
                          <div className="space-y-1">
                            <label htmlFor="invite-mfa-code" className="block text-[11px] text-slate-400">
                              {t('portalSelector.mfaCodeLabel')}
                            </label>
                            <input
                              id="invite-mfa-code"
                              type="text"
                              inputMode="numeric"
                              maxLength={6}
                              dir="ltr"
                              value={inviteMfaCode}
                              onChange={(e) => setInviteMfaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                              placeholder={t('portalSelector.mfaCodePlaceholder')}
                              className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-900 border border-slate-700 rounded text-slate-100 tabular-nums"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {inviteError && (
                    <p
                      role="alert"
                      className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3 py-2 text-start"
                    >
                      {inviteError}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={inviteSubmitting}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-white rounded-md transition-opacity disabled:opacity-60"
                    style={{ backgroundColor: 'var(--brand-primary)' }}
                  >
                    <KeyRound className="w-4 h-4" aria-hidden="true" />
                    <span>
                      {inviteSubmitting
                        ? t('portalSelector.acceptingInvite')
                        : t('portalSelector.acceptInviteBtn')}
                    </span>
                    <ArrowRight className="w-4 h-4 rtl:rotate-180" aria-hidden="true" />
                  </button>
                </form>
              )}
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
