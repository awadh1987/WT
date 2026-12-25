import { FormEvent, useState } from 'react';
import { ArrowRight, Building2, CheckCircle2, Lock, LogIn, Search, X } from 'lucide-react';
import { BILLING_PLANS, ROOT_DOMAIN, deriveTenantDbName } from '../data/phase1Schema';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { useAsyncLock } from '../hooks/useAsyncLock';
import { ActionButton } from './ActionButton';
import {
  CreateOnboardingParams,
  VendorInvitePreference,
  VendorOnboardingRequest,
  validateVendorOnboardingSlug,
} from '../utils/vendorOnboarding';

interface VendorRegistrationModalProps {
  existingSlugs: string[];
  rootDomain?: string;
  initialTab?: 'login' | 'register';
  onLookupVendorWorkspace?: (rawSlugOrHost: string) => { ok: boolean; error?: string };
  onClose: () => void;
  onSubmit: (
    params: Omit<CreateOnboardingParams, 'existingSlugs'>,
  ) =>
    | { ok: true; request: VendorOnboardingRequest }
    | { ok: false; error: string }
    | Promise<{ ok: true; request: VendorOnboardingRequest } | { ok: false; error: string }>;
}

export function VendorRegistrationModal({
  existingSlugs,
  rootDomain = ROOT_DOMAIN,
  initialTab = 'login',
  onLookupVendorWorkspace,
  onClose,
  onSubmit,
}: VendorRegistrationModalProps) {
  const { t, dir } = useI18n();
  const { runWithFeedback } = useProcessingFeedback();
  const { isLocked, runLocked } = useAsyncLock();
  const [activeTab, setActiveTab] = useState<'login' | 'register'>(
    onLookupVendorWorkspace ? initialTab : 'register',
  );
  const [loginSlug, setLoginSlug] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [orgName, setOrgName] = useState('');
  const [slug, setSlug] = useState('');
  const [taxId, setTaxId] = useState('');
  const [adminFullName, setAdminFullName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [invitePreference, setInvitePreference] = useState<VendorInvitePreference>('password');
  const [adminPassword, setAdminPassword] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [ibanOrSwift, setIbanOrSwift] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [logoUrl, setLogoUrl] = useState('');
  const [brandPrimary, setBrandPrimary] = useState('#0F766E');
  const [brandSecondary, setBrandSecondary] = useState('#0284C7');
  const [brandAccent, setBrandAccent] = useState('#D97706');
  const [planCode, setPlanCode] = useState<'starter' | 'pro' | 'enterprise'>('pro');
  const [billingCycle, setBillingCycle] = useState('monthly');
  const [billingCycleOther, setBillingCycleOther] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submittedRequest, setSubmittedRequest] = useState<VendorOnboardingRequest | null>(null);

  const slugCheck = validateVendorOnboardingSlug(slug, existingSlugs);
  const previewHost = slugCheck.valid
    ? `${slugCheck.normalized}.${ROOT_DOMAIN}`
    : `<slug>.${ROOT_DOMAIN}`;
  const previewDb = slugCheck.valid ? deriveTenantDbName(slugCheck.normalized) : 'tenant_<slug>';

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    await runLocked('vendor-onboarding-submit', async () => {
      try {
        const result = await runWithFeedback(
          async () =>
            Promise.resolve(
              onSubmit({
                orgName,
                slug,
                taxId,
                adminFullName,
                adminEmail,
                invitePreference,
                adminPassword: invitePreference === 'password' ? adminPassword : undefined,
                bankDetails:
                  bankName.trim() || accountNumber.trim() || ibanOrSwift.trim()
                    ? {
                        bankName,
                        accountName: orgName,
                        accountNumber,
                        ibanOrSwift,
                        currency,
                      }
                    : undefined,
                logoUrl: logoUrl.trim() || undefined,
                brandPrimary,
                brandSecondary,
                brandAccent,
                planCode,
                billingCycle,
                billingCycleOther: billingCycle === 'other' ? billingCycleOther : undefined,
              }),
            ),
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
          },
        );

        if (!result.ok || !('request' in result)) {
          setError('error' in result ? result.error : 'Unable to submit onboarding request.');
          return;
        }
        setAdminPassword('');
        setSubmittedRequest(result.request);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to submit onboarding request.');
      }
    });
  }

  function handleLoginSubmit(e: FormEvent) {
    e.preventDefault();
    setLoginError(null);
    const cleaned = loginSlug.trim().toLowerCase();
    if (!cleaned) {
      setLoginError(t('apex.lookupErrorEmpty', { domain: rootDomain }));
      return;
    }
    const suffix = `.${rootDomain.toLowerCase()}`;
    const extracted = cleaned.endsWith(suffix) ? cleaned.slice(0, -suffix.length) : cleaned;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(extracted) || extracted.includes('--')) {
      setLoginError(t('apex.lookupErrorInvalid', { domain: rootDomain }));
      return;
    }
    if (onLookupVendorWorkspace) {
      const res = onLookupVendorWorkspace(cleaned);
      if (!res.ok) {
        setLoginError(res.error ?? t('apex.lookupErrorInvalid', { domain: rootDomain }));
        return;
      }
      onClose();
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="vendor-reg-title"
      dir={dir}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 overflow-y-auto"
    >
      <div className="w-full max-w-2xl rounded-xl border border-slate-700 bg-[#0F172A] shadow-2xl overflow-hidden my-auto text-start">
        <div className="px-5 sm:px-6 py-4 border-b border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-md bg-slate-800 flex items-center justify-center text-sky-400 shrink-0">
              {activeTab === 'login' ? (
                <LogIn className="w-5 h-5" aria-hidden="true" />
              ) : (
                <Building2 className="w-5 h-5" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <h2 id="vendor-reg-title" className="text-base font-semibold text-slate-50 truncate">
                {t('authModal.title')}
              </h2>
              <p className="text-xs text-slate-400 truncate">
                {t('authModal.subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-md hover:bg-slate-800 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Unified Tabs: Login (Workspace Redirect) / Register Workspace */}
        {!submittedRequest && (
          <div
            role="tablist"
            aria-label={t('authModal.title')}
            className="grid grid-cols-2 border-b border-slate-800 bg-[#0B1120]/60 px-4 pt-2 gap-2"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'login'}
              onClick={() => {
                setActiveTab('login');
                setLoginError(null);
              }}
              className={`px-3 py-2.5 text-xs font-medium rounded-t-md border-b-2 transition-colors ${
                activeTab === 'login'
                  ? 'border-sky-400 text-sky-300 bg-[#0F172A]'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('authModal.tabLogin')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'register'}
              onClick={() => {
                setActiveTab('register');
                setError(null);
              }}
              className={`px-3 py-2.5 text-xs font-medium rounded-t-md border-b-2 transition-colors ${
                activeTab === 'register'
                  ? 'border-teal-400 text-teal-300 bg-[#0F172A]'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('authModal.tabRegister')}
            </button>
          </div>
        )}

        {activeTab === 'login' && !submittedRequest ? (
          <form onSubmit={handleLoginSubmit} noValidate className="p-5 sm:p-6 space-y-5">
            <div className="flex items-start gap-2.5 rounded-md border border-slate-800 bg-[#0B1120] px-3.5 py-3 text-xs text-slate-300 leading-relaxed">
              <Lock className="w-4 h-4 mt-0.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span>{t('authModal.loginHint')}</span>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="auth-modal-slug" className="block text-xs font-medium text-slate-300">
                {t('apex.lookupLabel')}
              </label>
              <div className="flex items-center rounded-md border border-slate-700 bg-[#0B1120] focus-within:border-sky-400">
                <Search className="w-4 h-4 text-slate-500 ms-3 shrink-0" aria-hidden="true" />
                <input
                  id="auth-modal-slug"
                  type="text"
                  dir="ltr"
                  value={loginSlug}
                  onChange={(e) => {
                    setLoginSlug(e.target.value);
                    if (loginError) setLoginError(null);
                  }}
                  placeholder={t('authModal.loginPlaceholder', { domain: rootDomain })}
                  className="w-full min-w-0 px-3 py-2.5 text-sm font-mono bg-transparent text-slate-100 placeholder:text-slate-500 focus:outline-none text-start"
                />
              </div>
              <p className="text-[11px] text-slate-500">
                {t('apex.lookupNote')}
              </p>
            </div>

            {loginError && (
              <p
                role="alert"
                className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-3 py-2"
              >
                {loginError}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setActiveTab('register')}
                className="text-xs text-teal-300 hover:text-teal-200 underline underline-offset-4"
              >
                {t('authModal.tabRegister')}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md bg-[#1B54B2] hover:bg-[#1E62CC] transition-colors"
                >
                  {t('authModal.loginSubmit')}
                  <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" aria-hidden="true" />
                </button>
              </div>
            </div>
          </form>
        ) : submittedRequest ? (
          <div className="p-6 space-y-5">
            <div className="rounded-lg border border-emerald-800/70 bg-emerald-950/30 p-5 space-y-3">
              <div className="flex items-center gap-2 text-emerald-300 font-semibold text-sm">
                <CheckCircle2 className="w-5 h-5 shrink-0" aria-hidden="true" />
                <span>{t('reg.successTitle')}</span>
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                {t('reg.successBody', {
                  subdomain: `${submittedRequest.slug}.${ROOT_DOMAIN}`,
                  db: deriveTenantDbName(submittedRequest.slug),
                })}
              </p>
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 text-xs border-t border-emerald-900/60">
                <div>
                  <dt className="text-slate-400">{t('reg.slug')}</dt>
                  <dd className="font-mono text-sky-300 dir-ltr text-start">
                    {submittedRequest.slug}.{ROOT_DOMAIN}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">{t('common.dbPrefix')}</dt>
                  <dd className="font-mono text-slate-100 dir-ltr text-start">
                    {deriveTenantDbName(submittedRequest.slug)}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">{t('common.status')}</dt>
                  <dd className="font-mono text-amber-300 dir-ltr text-start">{submittedRequest.status}</dd>
                </div>
                <div>
                  <dt className="text-slate-400">{t('reg.adminEmail')}</dt>
                  <dd className="font-mono text-slate-200 dir-ltr text-start truncate">
                    {submittedRequest.adminEmail}
                  </dd>
                </div>
              </dl>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-white rounded-md bg-slate-700 hover:bg-slate-600"
              >
                {t('reg.done')}
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="p-5 sm:p-6 space-y-5 max-h-[80vh] overflow-y-auto">
            <div className="flex items-start gap-2.5 rounded-md border border-slate-800 bg-[#0B1120] px-3.5 py-2.5 text-[11px] text-slate-400">
              <Lock className="w-3.5 h-3.5 mt-0.5 text-amber-400 shrink-0" aria-hidden="true" />
              <span>{t('reg.subtitle')}</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="vr-org" className="block text-xs font-medium text-slate-300">
                  {t('reg.orgName')} *
                </label>
                <input
                  id="vr-org"
                  type="text"
                  required
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  placeholder={t('reg.orgNamePlaceholder')}
                  className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="vr-slug" className="block text-xs font-medium text-slate-300">
                  {t('reg.slug')} *
                </label>
                <input
                  id="vr-slug"
                  type="text"
                  dir="ltr"
                  required
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase())}
                  placeholder={t('reg.slugPlaceholder')}
                  className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                />
                {slug.trim() && (
                  <p className={`text-[11px] font-mono dir-ltr text-start ${slugCheck.valid ? 'text-emerald-400' : 'text-red-400'}`}>
                    {slugCheck.valid ? `${previewHost} · ${previewDb}` : slugCheck.error}
                  </p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="vr-tax" className="block text-xs font-medium text-slate-300">
                  {t('reg.taxId')} *
                </label>
                <input
                  id="vr-tax"
                  type="text"
                  dir="ltr"
                  required
                  value={taxId}
                  onChange={(e) => setTaxId(e.target.value)}
                  placeholder={t('reg.taxIdPlaceholder')}
                  className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="vr-plan" className="block text-xs font-medium text-slate-300">
                  {t('reg.plan')} / {t('reg.billingCycle')}
                </label>
                <div className="flex gap-2">
                  <select
                    id="vr-plan"
                    value={planCode}
                    onChange={(e) => setPlanCode(e.target.value as 'starter' | 'pro' | 'enterprise')}
                    className="flex-1 min-w-0 px-2.5 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400"
                  >
                    {BILLING_PLANS.map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={t('reg.billingCycle')}
                    value={billingCycle}
                    onChange={(e) => setBillingCycle(e.target.value)}
                    className="w-28 shrink-0 px-2.5 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400"
                  >
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                    <option value="other">{t('common.other')}</option>
                  </select>
                </div>
              </div>
            </div>

            {billingCycle === 'other' && (
              <div className="space-y-1.5">
                <label htmlFor="vr-cycle-other" className="block text-xs font-medium text-slate-300">
                  {t('common.other')} *
                </label>
                <input
                  id="vr-cycle-other"
                  type="text"
                  value={billingCycleOther}
                  onChange={(e) => setBillingCycleOther(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
                />
              </div>
            )}

            <div className="border-t border-slate-800 pt-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="vr-admin-name" className="block text-xs font-medium text-slate-300">
                    {t('reg.adminName')} *
                  </label>
                  <input
                    id="vr-admin-name"
                    type="text"
                    required
                    value={adminFullName}
                    onChange={(e) => setAdminFullName(e.target.value)}
                    placeholder={t('reg.adminNamePlaceholder')}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="vr-admin-email" className="block text-xs font-medium text-slate-300">
                    {t('reg.adminEmail')} *
                  </label>
                  <input
                    id="vr-admin-email"
                    type="email"
                    dir="ltr"
                    required
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    placeholder={t('reg.adminEmailPlaceholder')}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="vr-pref" className="block text-xs font-medium text-slate-300">
                    {t('reg.authPref')}
                  </label>
                  <select
                    id="vr-pref"
                    value={invitePreference}
                    onChange={(e) => setInvitePreference(e.target.value as VendorInvitePreference)}
                    className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400"
                  >
                    <option value="password">{t('reg.authPassword')}</option>
                    <option value="invite_link">{t('reg.authInvite')}</option>
                  </select>
                </div>

                {invitePreference === 'password' && (
                  <div className="space-y-1.5">
                    <label htmlFor="vr-pw" className="block text-xs font-medium text-slate-300">
                      {t('reg.password')} *
                    </label>
                    <input
                      id="vr-pw"
                      type="password"
                      dir="ltr"
                      autoComplete="new-password"
                      value={adminPassword}
                      onChange={(e) => setAdminPassword(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-sky-400 text-start"
                    />
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-slate-800 pt-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <input
                  type="text"
                  aria-label={t('reg.bankName')}
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  placeholder={t('reg.bankName')}
                  className="px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400"
                />
                <input
                  type="text"
                  dir="ltr"
                  aria-label={t('reg.accountNumber')}
                  value={accountNumber}
                  onChange={(e) => setAccountNumber(e.target.value)}
                  placeholder={t('reg.accountNumber')}
                  className="px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    dir="ltr"
                    aria-label={t('reg.iban')}
                    value={ibanOrSwift}
                    onChange={(e) => setIbanOrSwift(e.target.value)}
                    placeholder={t('reg.iban')}
                    className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                  />
                  <input
                    type="text"
                    dir="ltr"
                    aria-label="Currency"
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                    maxLength={4}
                    className="w-16 shrink-0 px-2 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 text-center focus:outline-none focus:border-sky-400"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
                <div className="space-y-1.5">
                  <label htmlFor="vr-logo" className="block text-xs font-medium text-slate-300">
                    {t('reg.logoUrl')}
                  </label>
                  <input
                    id="vr-logo"
                    type="text"
                    dir="ltr"
                    value={logoUrl}
                    onChange={(e) => setLogoUrl(e.target.value)}
                    placeholder="https://example.com/logo.png"
                    className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-400 text-start"
                  />
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'vr-c1', label: t('reg.primaryColor'), val: brandPrimary, set: setBrandPrimary },
                    { id: 'vr-c2', label: t('reg.secondaryColor'), val: brandSecondary, set: setBrandSecondary },
                    { id: 'vr-c3', label: t('reg.accentColor'), val: brandAccent, set: setBrandAccent },
                  ].map((c) => (
                    <label key={c.id} className="space-y-1 text-[10px] text-slate-400 block min-w-0">
                      <span className="truncate block">{c.label}</span>
                      <div className="flex items-center gap-1.5 bg-[#0B1120] border border-slate-700 rounded-md px-1.5 py-1">
                        <input
                          id={c.id}
                          type="color"
                          value={c.val}
                          onChange={(e) => c.set(e.target.value)}
                          className="w-5 h-5 bg-transparent border-0 cursor-pointer shrink-0"
                        />
                        <span className="font-mono text-[10px] text-slate-300 truncate dir-ltr">{c.val}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            </div>

            {error && (
              <p role="alert" className="text-xs text-red-300 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
                {error}
              </p>
            )}

            <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs text-slate-300 hover:text-white border border-slate-700 rounded-md"
              >
                {t('common.cancel')}
              </button>
              <ActionButton
                type="submit"
                loading={isLocked('vendor-onboarding-submit')}
                className="px-4 py-2 text-xs font-medium text-white rounded-md bg-teal-600 hover:bg-teal-500 transition-colors"
              >
                {t('reg.submit')}
              </ActionButton>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
