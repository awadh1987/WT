import { FormEvent, useState } from 'react';
import { Check, CreditCard, Printer } from 'lucide-react';
import { BILLING_PLANS } from '../data/phase1Schema';
import {
  TenantBranding,
  TenantWorkspaceData,
} from '../types/erp';
import { BANK_OPTIONS, formatPaymentMethodLabel, formatUsd } from '../utils/erpLogic';
import { buildPrintableReceiptHtml, formatCurrencyAmount, getPaymentMethodDisplayLabel } from '../utils/fxAndWallets';
import { useAsyncLock, useUnsavedChangesGuard } from '../hooks/useAsyncLock';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { ActionButton } from './ActionButton';
import { PaymentModal, PaymentSubmitPayload } from './PaymentModal';
import { RequestIdErrorBanner } from './OfflineQueueBanner';
import { StickySaveBar } from './ui/StickySaveBar';

interface AdminBrandingProps {
  branding: TenantBranding;
  subdomain: string;
  onSaveBranding: (updated: TenantBranding) => void | Promise<void>;
}

export function AdminBrandingSettings({
  branding,
  subdomain,
  onSaveBranding,
}: AdminBrandingProps) {
  const [displayName, setDisplayName] = useState(branding.displayName);
  const [logoUrl, setLogoUrl] = useState(branding.logoUrl);
  const [faviconUrl, setFaviconUrl] = useState(branding.faviconUrl);
  const [primaryColor, setPrimaryColor] = useState(branding.primaryColor);
  const [secondaryColor, setSecondaryColor] = useState(branding.secondaryColor);
  const [accentColor, setAccentColor] = useState(branding.accentColor);
  const [prefixClient, setPrefixClient] = useState(branding.invoicePrefixClient);
  const [prefixSub, setPrefixSub] = useState(branding.invoicePrefixSub);
  const [taxId, setTaxId] = useState(branding.taxId);

  const isPresetBank = BANK_OPTIONS.includes(branding.bankDetails.bankName);
  const [bankSelect, setBankSelect] = useState(isPresetBank ? branding.bankDetails.bankName : 'Other');
  const [bankOther, setBankOther] = useState(isPresetBank ? '' : branding.bankDetails.bankName);
  const [accountNumber, setAccountNumber] = useState(branding.bankDetails.accountNumber);
  const [ibanOrSwift, setIbanOrSwift] = useState(branding.bankDetails.ibanOrSwift);
  const [footerText, setFooterText] = useState(branding.footerText);
  const [supportEmail, setSupportEmail] = useState(branding.supportEmail);
  const [supportPhone, setSupportPhone] = useState(branding.supportPhone);
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const brandingDirtyCount = [
    displayName !== branding.displayName,
    logoUrl !== branding.logoUrl,
    faviconUrl !== branding.faviconUrl,
    primaryColor !== branding.primaryColor,
    secondaryColor !== branding.secondaryColor,
    accentColor !== branding.accentColor,
    prefixClient !== branding.invoicePrefixClient,
    prefixSub !== branding.invoicePrefixSub,
    taxId !== branding.taxId,
    accountNumber !== branding.bankDetails.accountNumber,
    ibanOrSwift !== branding.bankDetails.ibanOrSwift,
    footerText !== branding.footerText,
    supportEmail !== branding.supportEmail,
    supportPhone !== branding.supportPhone,
  ].filter(Boolean).length;
  useUnsavedChangesGuard(brandingDirtyCount > 0);

  function handleResetBranding() {
    setDisplayName(branding.displayName);
    setLogoUrl(branding.logoUrl);
    setFaviconUrl(branding.faviconUrl);
    setPrimaryColor(branding.primaryColor);
    setSecondaryColor(branding.secondaryColor);
    setAccentColor(branding.accentColor);
    setPrefixClient(branding.invoicePrefixClient);
    setPrefixSub(branding.invoicePrefixSub);
    setTaxId(branding.taxId);
    setAccountNumber(branding.bankDetails.accountNumber);
    setIbanOrSwift(branding.bankDetails.ibanOrSwift);
    setFooterText(branding.footerText);
    setSupportEmail(branding.supportEmail);
    setSupportPhone(branding.supportPhone);
    setError(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('save-branding', async () => {
      setError(null);
      setSavedMsg(null);
      if (!displayName.trim()) {
        setError('Display name is required.');
        return;
      }
      if (bankSelect === 'Other' && !bankOther.trim()) {
        setError('Specify a custom bank name when "Other" is selected.');
        return;
      }
      try {
        await runWithFeedback(
          async () => {
            await Promise.resolve(
              onSaveBranding({
                ...branding,
                displayName: displayName.trim(),
                logoUrl: logoUrl.trim(),
                faviconUrl: faviconUrl.trim() || logoUrl.trim(),
                primaryColor,
                secondaryColor,
                accentColor,
                invoicePrefixClient: prefixClient.trim() || 'INV-CL-',
                invoicePrefixSub: prefixSub.trim() || 'INV-SUB-',
                taxId: taxId.trim(),
                bankDetails: {
                  ...branding.bankDetails,
                  bankName: bankSelect === 'Other' ? bankOther.trim() : bankSelect,
                  accountName: displayName.trim(),
                  accountNumber: accountNumber.trim(),
                  ibanOrSwift: ibanOrSwift.trim(),
                },
                footerText: footerText.trim(),
                supportEmail: supportEmail.trim(),
                supportPhone: supportPhone.trim(),
              }),
            );
          },
          {
            label: t('feedback.saving'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Saved white-label branding for ${subdomain}`,
          },
        );
        setSavedMsg(
          `Saved white-label branding for ${subdomain}, updated CSS theme tokens, document title, favicon, and synced Control Plane metadata.`,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save branding.');
      }
    });
  }

  return (
    <div className="space-y-8">
      <div className="border-b border-slate-800 pb-5">
        <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
          White-Label Branding Settings
        </h2>
        <p className="text-sm text-slate-400 mt-1">
          Changes apply dynamically to <code className="text-slate-200">{subdomain}</code>, browser
          tab title &amp; favicon, sidebar, and Client/Subcontractor PDF invoices.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="border border-slate-800 rounded-lg bg-[#0F172A] p-6 space-y-6 max-w-4xl"
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="br-name" className="block text-xs font-medium text-slate-300">
              Organization Display Name
            </label>
            <input
              id="br-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-tax" className="block text-xs font-medium text-slate-300">
              Tax Registration ID
            </label>
            <input
              id="br-tax"
              type="text"
              value={taxId}
              onChange={(e) => setTaxId(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="br-logo" className="block text-xs font-medium text-slate-300">
              Logo URL
            </label>
            <input
              id="br-logo"
              type="text"
              value={logoUrl}
              onChange={(e) => setLogoUrl(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-fav" className="block text-xs font-medium text-slate-300">
              Favicon URL
            </label>
            <input
              id="br-fav"
              type="text"
              value={faviconUrl}
              onChange={(e) => setFaviconUrl(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="br-c1" className="block text-xs font-medium text-slate-300">
              Primary Color (--brand-primary)
            </label>
            <div className="flex items-center gap-2 px-3 py-1.5 bg-[#0B1120] border border-slate-700 rounded-md">
              <input id="br-c1" type="color" value={primaryColor} onChange={(e) => setPrimaryColor(e.target.value)} className="w-6 h-6 bg-transparent border-0 cursor-pointer" />
              <span className="font-mono text-xs text-slate-200">{primaryColor}</span>
            </div>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-c2" className="block text-xs font-medium text-slate-300">
              Secondary Color (--brand-secondary)
            </label>
            <div className="flex items-center gap-2 px-3 py-1.5 bg-[#0B1120] border border-slate-700 rounded-md">
              <input id="br-c2" type="color" value={secondaryColor} onChange={(e) => setSecondaryColor(e.target.value)} className="w-6 h-6 bg-transparent border-0 cursor-pointer" />
              <span className="font-mono text-xs text-slate-200">{secondaryColor}</span>
            </div>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-c3" className="block text-xs font-medium text-slate-300">
              Accent Color (--brand-accent)
            </label>
            <div className="flex items-center gap-2 px-3 py-1.5 bg-[#0B1120] border border-slate-700 rounded-md">
              <input id="br-c3" type="color" value={accentColor} onChange={(e) => setAccentColor(e.target.value)} className="w-6 h-6 bg-transparent border-0 cursor-pointer" />
              <span className="font-mono text-xs text-slate-200">{accentColor}</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="br-p-cl" className="block text-xs font-medium text-slate-300">
              Client Invoice Prefix
            </label>
            <input
              id="br-p-cl"
              type="text"
              value={prefixClient}
              onChange={(e) => setPrefixClient(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-p-sub" className="block text-xs font-medium text-slate-300">
              Subcontractor Invoice Prefix
            </label>
            <input
              id="br-p-sub"
              type="text"
              value={prefixSub}
              onChange={(e) => setPrefixSub(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t border-slate-800 pt-5">
          <div className="space-y-1.5">
            <label htmlFor="br-bank" className="block text-xs font-medium text-slate-300">
              Remittance Bank Name
            </label>
            <select
              id="br-bank"
              value={bankSelect}
              onChange={(e) => setBankSelect(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            >
              {BANK_OPTIONS.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-acct" className="block text-xs font-medium text-slate-300">
              Account Number
            </label>
            <input
              id="br-acct"
              type="text"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-swift" className="block text-xs font-medium text-slate-300">
              IBAN / SWIFT
            </label>
            <input
              id="br-swift"
              type="text"
              value={ibanOrSwift}
              onChange={(e) => setIbanOrSwift(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
        </div>

        {bankSelect === 'Other' && (
          <div className="space-y-1.5">
            <label htmlFor="br-bank-other" className="block text-xs font-medium text-slate-300">
              Specify Custom Bank Name
            </label>
            <input
              id="br-bank-other"
              type="text"
              value={bankOther}
              onChange={(e) => setBankOther(e.target.value)}
              placeholder="e.g. National Bank of Yemen (Aden Main)"
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="br-email" className="block text-xs font-medium text-slate-300">
              Support / Billing Email
            </label>
            <input
              id="br-email"
              type="email"
              value={supportEmail}
              onChange={(e) => setSupportEmail(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="br-phone" className="block text-xs font-medium text-slate-300">
              Support Phone
            </label>
            <input
              id="br-phone"
              type="text"
              value={supportPhone}
              onChange={(e) => setSupportPhone(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="br-footer" className="block text-xs font-medium text-slate-300">
            Invoice &amp; Email Footer Text
          </label>
          <textarea
            id="br-footer"
            rows={2}
            value={footerText}
            onChange={(e) => setFooterText(e.target.value)}
            className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
          />
        </div>

        {error && (
          <p role="alert" className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
            {error}
          </p>
        )}
        {savedMsg && (
          <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2 inline-flex items-center gap-2 w-full">
            <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{savedMsg}</span>
          </p>
        )}

        <ActionButton
          type="submit"
          loading={isLocked('save-branding')}
          loadingLabel="Saving..."
          className="px-5 py-2.5 text-xs font-medium text-white rounded-md"
          style={{ backgroundColor: 'var(--brand-primary)' }}
        >
          Save White-Label Branding
        </ActionButton>
      </form>

      <StickySaveBar
        dirtyCount={brandingDirtyCount}
        saving={isLocked('save-branding')}
        onDiscard={handleResetBranding}
        onSave={() => void handleSubmit({ preventDefault() {} } as FormEvent)}
      />
    </div>
  );
}

interface AdminBillingPageProps {
  workspace: TenantWorkspaceData;
  onSubmitPlatformPayment: (data: PaymentSubmitPayload) => void | Promise<void>;
}

export function AdminBillingPage({
  workspace,
  onSubmitPlatformPayment,
}: AdminBillingPageProps) {
  const { locale } = useI18n();
  const [showPayModal, setShowPayModal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  function openReceiptWindow(pp: TenantWorkspaceData['platformPayments'][number]) {
    if (pp.id && !pp.id.startsWith('pp-')) {
      window.open(`/api/billing/payments/${encodeURIComponent(pp.id)}/receipt`, '_blank', 'noopener,noreferrer');
      return;
    }
    const html = buildPrintableReceiptHtml({
      orgName: 'WTS ERP Platform Billing',
      brandColor: workspace.branding.primaryColor,
      title: 'SaaS Subscription Payment Receipt',
      receiptRef: pp.receiptRef || `RCP-${pp.id.slice(0, 8).toUpperCase()}`,
      status: pp.status,
      counterparty: workspace.branding.displayName,
      paymentMethodLabel: getPaymentMethodDisplayLabel(pp.paymentMethod, locale, pp.paymentMethodOther),
      currency: pp.currency || 'USD',
      amountOriginal: pp.amountOriginal ?? pp.amountUsd,
      amountUsdEquivalent: pp.amountUsdEquivalent ?? pp.amountUsd,
      fxRegime: pp.fxRegime || 'STANDARD',
      fxRateToUsd: pp.fxRateToUsd ?? 1,
      transferRef: pp.transferRef || pp.paymentRef,
      walletProvider: pp.walletProvider,
      senderName: pp.senderName,
      senderPhoneOrWalletId: pp.senderPhoneOrWalletId,
      exchangeOffice: pp.exchangeOffice,
      postedAt: pp.createdAt,
    });
    const w = window.open('', '_blank', 'noopener,noreferrer');
    if (w) {
      w.document.write(html);
      w.document.close();
    }
  }

  const activePlan =
    BILLING_PLANS.find((p) => p.code === workspace.info.planCode) ?? BILLING_PLANS[2];
  const usedFacilities = workspace.facilities.length;
  const maxFacilities = Math.max(1, activePlan.maxFacilities);
  const facilityPct = Math.min(100, Math.round((usedFacilities / maxFacilities) * 100));
  const renewalDate = workspace.info.gracePeriodEndsAt
    ? workspace.info.gracePeriodEndsAt.slice(0, 10)
    : null;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            Subscription &amp; Billing
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Inspect your active subscription plan, facility quota, renewal window, and submit
            subscription payments via Al-Kuraimi, Wire, Bank Transfer, or Other.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowPayModal(true)}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
          style={{ backgroundColor: 'var(--brand-primary)' }}
        >
          <CreditCard className="w-4 h-4" aria-hidden="true" />
          Submit Subscription Payment
        </button>
      </div>

      {/* Current Subscription & Usage Limits */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-slate-400">Active Plan Tier</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                workspace.info.subscriptionStatus === 'suspended'
                  ? 'bg-red-950/70 text-red-300 border border-red-800/70'
                  : workspace.info.subscriptionStatus === 'past_due'
                    ? 'bg-amber-950/70 text-amber-300 border border-amber-800/70'
                    : 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/70'
              }`}
            >
              {workspace.info.subscriptionStatus.replace('_', ' ')}
            </span>
          </div>
          <div className="text-xl font-semibold text-slate-50">
            {activePlan.name} ·{' '}
            <span dir="ltr" className="inline-block font-mono tabular-nums">
              ${activePlan.monthlyPriceUsd}/mo
            </span>
          </div>
          <div className="text-xs text-slate-400">
            Workspace:{' '}
            <span dir="ltr" className="inline-block font-mono text-slate-300">
              {workspace.info.subdomain}
            </span>
          </div>
        </div>

        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-2.5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Health Facility Quota</span>
            <span dir="ltr" className="font-mono text-slate-300 tabular-nums">
              {facilityPct}%
            </span>
          </div>
          <div
            dir="ltr"
            className="text-xl font-semibold font-mono text-slate-50 tabular-nums text-start"
          >
            {usedFacilities} / {activePlan.maxFacilities}
          </div>
          <div
            className="w-full h-2 rounded-full bg-slate-800 overflow-hidden"
            role="progressbar"
            aria-valuenow={usedFacilities}
            aria-valuemin={0}
            aria-valuemax={activePlan.maxFacilities}
            aria-label="Health facility quota usage"
          >
            <div
              className={`h-full rounded-full transition-all ${
                facilityPct >= 90
                  ? 'bg-red-500'
                  : facilityPct >= 75
                    ? 'bg-amber-500'
                    : 'bg-sky-500'
              }`}
              style={{ width: `${Math.max(2, facilityPct)}%` }}
            />
          </div>
          <div className="text-xs text-slate-400">
            Active facilities allocated to this workspace
          </div>
        </div>

        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-2.5">
          <div className="text-xs text-slate-400">Renewal &amp; Billing Window</div>
          <div dir="ltr" className="text-lg font-semibold font-mono text-slate-100 text-start">
            {renewalDate ?? 'Active Subscription'}
          </div>
          <div className="text-xs text-slate-400 leading-relaxed">
            Subscription billing status is managed by the platform billing team. Submit a payment
            receipt above to extend or reactivate your workspace.
          </div>
        </div>
      </div>

      <RequestIdErrorBanner error={submitError} />
      {notice && (
        <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-4 py-3">
          {notice}
        </p>
      )}

      {/* Plan Comparison */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {BILLING_PLANS.map((plan) => (
          <div
            key={plan.code}
            className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 flex flex-col justify-between gap-4"
          >
            <div>
              <div className="flex items-baseline justify-between">
                <h3 className="text-base font-semibold text-slate-100">{plan.name}</h3>
                {plan.code === activePlan.code && (
                  <span className="text-xs font-mono text-emerald-400">Current</span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-1">{plan.audience}</p>
              <div className="mt-4 text-2xl font-semibold font-mono text-slate-50 tabular-nums">
                ${plan.monthlyPriceUsd}
                <span className="text-xs font-sans font-normal text-slate-400"> / mo</span>
              </div>
            </div>
            <dl className="border-t border-slate-800 pt-3 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <dt className="text-slate-400">Max facilities</dt>
                <dd className="font-mono text-slate-200 tabular-nums">{plan.maxFacilities}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-400">Max subcontractors</dt>
                <dd className="font-mono text-slate-200 tabular-nums">{plan.maxSubcontractors}</dd>
              </div>
            </dl>
          </div>
        ))}
      </div>

      {/* Platform Payments History */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">Platform Subscription Payments</h3>
          <span className="text-xs font-mono text-slate-400">Read-only settlement ledger</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-4">Date</th>
                <th className="py-2.5 px-4">Payment Method / Wallet</th>
                <th className="py-2.5 px-4">Reference &amp; Sender</th>
                <th className="py-2.5 px-4 text-right">Amount / FX Snapshot</th>
                <th className="py-2.5 px-4">Verification</th>
                <th className="py-2.5 px-4 text-right">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {workspace.platformPayments.map((pp) => (
                <tr key={pp.id}>
                  <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-400">{pp.createdAt}</td>
                  <td className="py-2.5 px-4 text-slate-200">
                    <div>
                      {formatPaymentMethodLabel({
                        paymentMethod: pp.paymentMethod,
                        paymentMethodOther: pp.paymentMethodOther,
                      })}
                    </div>
                    {(pp.walletProvider || pp.exchangeOffice) && (
                      <div className="text-[11px] text-slate-400">{pp.walletProvider || pp.exchangeOffice}</div>
                    )}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-slate-400">
                    <div dir="ltr">{pp.transferRef || pp.paymentRef}</div>
                    {(pp.senderName || pp.senderPhoneOrWalletId) && (
                      <div className="text-[11px] font-sans text-slate-500">
                        {[pp.senderName, pp.senderPhoneOrWalletId].filter(Boolean).join(' · ')}
                      </div>
                    )}
                    {pp.receiptName ? <div className="text-[11px] text-slate-500">{pp.receiptName}</div> : null}
                  </td>
                  <td dir="ltr" className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-100">
                    <div>{formatUsd(pp.amountUsd)}</div>
                    {pp.currency && pp.currency !== 'USD' && pp.amountOriginal && (
                      <div className="text-[10px] text-sky-300">
                        {formatCurrencyAmount(pp.amountOriginal, pp.currency)} ({pp.fxRegime || 'SANAA'})
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-4 capitalize font-medium text-emerald-400">
                    {pp.status}
                  </td>
                  <td className="py-2.5 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => openReceiptWindow(pp)}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-700 bg-slate-900 text-slate-200 hover:text-white"
                    >
                      <Printer className="w-3 h-3" /> Receipt
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showPayModal && (
        <PaymentModal
          title={locale === 'ar' ? 'إرسال دفعة اشتراك المنصة' : 'Submit Platform Subscription Payment'}
          subtitle={`${activePlan.name} Plan (${formatUsd(activePlan.monthlyPriceUsd)}/mo)`}
          defaultAmountUsd={activePlan.monthlyPriceUsd}
          tenantSlug={workspace.info.slug || 'default'}
          draftKey="platform-subscription-payment"
          existingTransferRefs={workspace.platformPayments.map((p) => p.transferRef || p.paymentRef)}
          onClose={() => setShowPayModal(false)}
          onSubmit={async (data) => {
            setSubmitError(null);
            try {
              await onSubmitPlatformPayment(data);
              setShowPayModal(false);
              setNotice(
                `Submitted ${formatCurrencyAmount(data.amountOriginal, data.currency)} (${formatUsd(data.amountUsd)} USD eq.) subscription settlement (${data.referenceNo}). Verification pending.`,
              );
            } catch (err) {
              setSubmitError(err instanceof Error ? err.message : 'Unable to submit payment.');
            }
          }}
        />
      )}
    </div>
  );
}
