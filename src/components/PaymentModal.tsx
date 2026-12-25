import { FormEvent, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Upload, Wallet, X } from 'lucide-react';
import { CurrencyCode, FxRegime, PaymentMethodCode } from '../types/erp';
import { formatUsd } from '../utils/erpLogic';
import {
  DEFAULT_FX_RATES_MAP,
  FX_REGIME_LABELS,
  YEMENI_PAYMENT_METHODS,
  convertCurrencyToUsd,
  convertUsdToCurrency,
  formatCurrencyAmount,
  hasDuplicateTransferRef,
  isExchangeHouseMethod,
  isLocalWalletMethod,
  resolveFxRate,
  validateLocalWalletPayment,
  validateReceiptFile,
} from '../utils/fxAndWallets';
import { clearFormDraft, loadFormDraft, saveFormDraft } from '../utils/draftQueue';
import { useAsyncLock, useUnsavedChangesGuard } from '../hooks/useAsyncLock';
import { useI18n } from '../i18n/I18nContext';
import { useProcessingFeedback } from '../context/ProcessingFeedbackContext';
import { ActionButton } from './ActionButton';
import { RequestIdErrorBanner } from './OfflineQueueBanner';

interface NetPayableBreakdown {
  grossAmountUsd: number;
  retentionUsd: number;
  penaltiesUsd: number;
  advancesUsd: number;
  netPayableUsd: number;
}

export interface PaymentSubmitPayload {
  amountUsd: number;
  currency: CurrencyCode;
  fxRegime: FxRegime;
  fxRateToUsd: number;
  amountOriginal: number;
  amountUsdEquivalent: number;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
  walletProvider?: string;
  senderName?: string;
  senderPhoneOrWalletId?: string;
  transferRef?: string;
  exchangeOffice?: string;
  referenceNo: string;
  receiptName?: string;
  receiptAttachmentRef?: string;
  receiptMime?: string;
  receiptSizeBytes?: number;
  confirmDuplicateRef?: boolean;
  notes?: string;
  autoConfirm: boolean;
}

interface PaymentModalProps {
  title: string;
  subtitle: string;
  defaultAmountUsd: number;
  tenantSlug?: string;
  draftKey?: string;
  existingTransferRefs?: Array<string | null | undefined>;
  counterpartyLabel?: string;
  counterpartyName?: string;
  netPayableBreakdown?: NetPayableBreakdown;
  allowAutoConfirm?: boolean;
  onClose: () => void;
  onSubmit: (data: PaymentSubmitPayload) => void | Promise<void>;
}

export function PaymentModal({
  title,
  subtitle,
  defaultAmountUsd,
  tenantSlug = 'default',
  draftKey = 'payment-modal',
  existingTransferRefs = [],
  counterpartyLabel,
  counterpartyName,
  netPayableBreakdown,
  allowAutoConfirm = false,
  onClose,
  onSubmit,
}: PaymentModalProps) {
  const { locale, t } = useI18n();
  const isAr = locale === 'ar';
  const { isLocked, runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();

  const [fxRateMap, setFxRateMap] = useState<Record<string, number>>(DEFAULT_FX_RATES_MAP);
  const [currency, setCurrency] = useState<CurrencyCode>('USD');
  const [fxRegime, setFxRegime] = useState<FxRegime>('SANAA');
  const [amountInput, setAmountInput] = useState(
    defaultAmountUsd > 0 ? defaultAmountUsd.toFixed(2) : '',
  );
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethodCode>('AL_KURAIMI_MKURAIMI');
  const [paymentMethodOther, setPaymentMethodOther] = useState('');
  const [walletProvider, setWalletProvider] = useState('Al-Kuraimi / mKuraimi');
  const [senderName, setSenderName] = useState('');
  const [senderPhoneOrWalletId, setSenderPhoneOrWalletId] = useState('');
  const [transferRef, setTransferRef] = useState('');
  const [exchangeOffice, setExchangeOffice] = useState('');
  const [confirmDuplicateRef, setConfirmDuplicateRef] = useState(false);
  const [receiptName, setReceiptName] = useState('');
  const [receiptAttachmentRef, setReceiptAttachmentRef] = useState<string | undefined>(undefined);
  const [receiptMime, setReceiptMime] = useState<string | undefined>(undefined);
  const [receiptSizeBytes, setReceiptSizeBytes] = useState<number | undefined>(undefined);
  const [uploadingReceipt, setUploadingReceipt] = useState(false);
  const [notes, setNotes] = useState('');
  const [autoConfirm, setAutoConfirm] = useState(allowAutoConfirm);
  const [error, setError] = useState<string | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);

  // Hydrate live FX rates from backend when available
  useEffect(() => {
    let active = true;
    fetch('/api/fx-rates/current', { credentials: 'include', headers: { Accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { rate_map?: Record<string, number>; default_fx_regime?: FxRegime } | null) => {
        if (!active || !data) return;
        if (data.rate_map) setFxRateMap((prev) => ({ ...prev, ...data.rate_map }));
        if (data.default_fx_regime) setFxRegime(data.default_fx_regime);
      })
      .catch(() => {
        // use safe fallback FX rates
      });
    return () => {
      active = false;
    };
  }, []);

  // Restore saved unsent draft on mount
  useEffect(() => {
    const saved = loadFormDraft<Record<string, unknown>>(tenantSlug, draftKey);
    if (!saved?.payload) return;
    const p = saved.payload;
    if (typeof p.currency === 'string') setCurrency(p.currency as CurrencyCode);
    if (typeof p.fxRegime === 'string') setFxRegime(p.fxRegime as FxRegime);
    if (typeof p.amountInput === 'string' && p.amountInput) setAmountInput(p.amountInput);
    if (typeof p.paymentMethod === 'string') setPaymentMethod(p.paymentMethod as PaymentMethodCode);
    if (typeof p.senderName === 'string') setSenderName(p.senderName);
    if (typeof p.senderPhoneOrWalletId === 'string') setSenderPhoneOrWalletId(p.senderPhoneOrWalletId);
    if (typeof p.transferRef === 'string') setTransferRef(p.transferRef);
    if (typeof p.exchangeOffice === 'string') setExchangeOffice(p.exchangeOffice);
    if (typeof p.notes === 'string') setNotes(p.notes);
    setDraftRestored(true);
  }, [tenantSlug, draftKey]);

  const isDirty = Boolean(
    transferRef.trim() || senderName.trim() || senderPhoneOrWalletId.trim() || exchangeOffice.trim() || notes.trim(),
  );
  useUnsavedChangesGuard(isDirty);

  // Persist unsent draft locally whenever dirty
  useEffect(() => {
    if (!isDirty) return;
    saveFormDraft({
      tenantSlug,
      formKey: draftKey,
      label: title,
      payload: {
        currency,
        fxRegime,
        amountInput,
        paymentMethod,
        senderName,
        senderPhoneOrWalletId,
        transferRef,
        exchangeOffice,
        notes,
      },
    });
  }, [
    isDirty,
    tenantSlug,
    draftKey,
    title,
    currency,
    fxRegime,
    amountInput,
    paymentMethod,
    senderName,
    senderPhoneOrWalletId,
    transferRef,
    exchangeOffice,
    notes,
  ]);

  const activeRegime: FxRegime = currency === 'YER' ? fxRegime : 'STANDARD';
  const activeFxRate = resolveFxRate(currency, activeRegime, fxRateMap);
  const parsedAmount = Number(amountInput) || 0;
  const usdEquivalent = useMemo(
    () => convertCurrencyToUsd(parsedAmount, currency, activeRegime, fxRateMap),
    [parsedAmount, currency, activeRegime, fxRateMap],
  );
  const yerPreviewSanaa = useMemo(
    () => convertUsdToCurrency(usdEquivalent, 'YER', 'SANAA', fxRateMap),
    [usdEquivalent, fxRateMap],
  );
  const yerPreviewAden = useMemo(
    () => convertUsdToCurrency(usdEquivalent, 'YER', 'ADEN', fxRateMap),
    [usdEquivalent, fxRateMap],
  );

  const isWallet = isLocalWalletMethod(paymentMethod);
  const isExchange = isExchangeHouseMethod(paymentMethod);
  const isDuplicateRef = useMemo(
    () => hasDuplicateTransferRef(transferRef, existingTransferRefs),
    [transferRef, existingTransferRefs],
  );

  function handleCurrencySwitch(nextCur: CurrencyCode) {
    const prevUsd = convertCurrencyToUsd(parsedAmount || defaultAmountUsd, currency, activeRegime, fxRateMap);
    const nextReg: FxRegime = nextCur === 'YER' ? fxRegime : 'STANDARD';
    const converted = convertUsdToCurrency(prevUsd, nextCur, nextReg, fxRateMap);
    setCurrency(nextCur);
    setAmountInput(converted > 0 ? (nextCur === 'YER' ? String(Math.round(converted)) : converted.toFixed(2)) : '');
  }

  function handleMethodChange(nextMethod: PaymentMethodCode) {
    setPaymentMethod(nextMethod);
    const meta = YEMENI_PAYMENT_METHODS.find((m) => m.code === nextMethod);
    if (meta?.walletProviderDefault) {
      setWalletProvider(meta.walletProviderDefault);
    } else {
      setWalletProvider('');
    }
  }

  async function handleReceiptFileChange(file: File | null) {
    if (!file) {
      setReceiptName('');
      setReceiptAttachmentRef(undefined);
      setReceiptMime(undefined);
      setReceiptSizeBytes(undefined);
      return;
    }
    const validationErr = validateReceiptFile(file);
    if (validationErr) {
      setError(validationErr);
      return;
    }
    setError(null);
    setReceiptName(file.name);
    setReceiptMime(file.type);
    setReceiptSizeBytes(file.size);

    // Upload to backend receipt endpoint when online
    try {
      setUploadingReceipt(true);
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/payments/receipts/upload', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
        body: fd,
      });
      if (res.ok) {
        const uploaded = (await res.json()) as {
          receipt_attachment_ref?: string;
          receipt_mime?: string;
          receipt_size_bytes?: number;
        };
        setReceiptAttachmentRef(uploaded.receipt_attachment_ref);
        setReceiptMime(uploaded.receipt_mime || file.type);
        setReceiptSizeBytes(uploaded.receipt_size_bytes || file.size);
      }
    } catch {
      // Keep local metadata if offline
    } finally {
      setUploadingReceipt(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('record-payment', async () => {
      setError(null);
      const errs = validateLocalWalletPayment(
        {
          amountOriginal: parsedAmount,
          currency,
          fxRegime: activeRegime,
          paymentMethod,
          paymentMethodOther,
          walletProvider,
          senderName,
          senderPhoneOrWalletId,
          transferRef,
          exchangeOffice,
        },
        locale,
      );
      if (errs.length > 0) {
        setError(errs.join(' '));
        return;
      }
      if (isDuplicateRef && !confirmDuplicateRef) {
        setError(
          isAr
            ? 'رقم الحوالة مكرر ومستخدم مسبقاً. يرجى التحقق أو تأكيد التكرار للمتابعة.'
            : 'Duplicate transfer reference detected. Verify the voucher or check the confirmation box to proceed.',
        );
        return;
      }

      const finalRef = transferRef.trim() || `REF-${Date.now().toString().slice(-6)}`;
      try {
        await runWithFeedback(
          async () => {
            await onSubmit({
              amountUsd: usdEquivalent,
              currency,
              fxRegime: activeRegime,
              fxRateToUsd: activeFxRate,
              amountOriginal: parsedAmount,
              amountUsdEquivalent: usdEquivalent,
              paymentMethod,
              paymentMethodOther: paymentMethod === 'other' ? paymentMethodOther.trim() : undefined,
              walletProvider: walletProvider.trim() || undefined,
              senderName: senderName.trim() || undefined,
              senderPhoneOrWalletId: senderPhoneOrWalletId.trim() || undefined,
              transferRef: finalRef,
              exchangeOffice: exchangeOffice.trim() || undefined,
              referenceNo: finalRef,
              receiptName: receiptName || undefined,
              receiptAttachmentRef,
              receiptMime,
              receiptSizeBytes,
              confirmDuplicateRef,
              notes: notes.trim() || undefined,
              autoConfirm,
            });
          },
          {
            label: t('feedback.submittingPayment'),
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: isAr ? 'تم تسجيل الدفعة بنجاح' : 'Payment recorded successfully',
          },
        );
        clearFormDraft(tenantSlug, draftKey);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to record payment.');
      }
    });
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="payment-modal-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 overflow-y-auto"
    >
      <div className="w-full max-w-lg border border-slate-700 rounded-lg bg-[#0F172A] p-6 space-y-4 my-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 id="payment-modal-title" className="text-base font-semibold text-slate-50 flex items-center gap-2">
              <Wallet className="w-4 h-4 text-sky-400" aria-hidden="true" />
              <span>{title}</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>
          </div>
          <button
            type="button"
            aria-label="Close payment modal"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {draftRestored && (
          <div className="rounded-md border border-amber-600/50 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200 flex items-center justify-between gap-2">
            <span>
              {isAr
                ? 'تم استعادة مسودة دفع محفوظة محلياً.'
                : 'Restored unsent local payment draft.'}
            </span>
            <button
              type="button"
              onClick={() => {
                clearFormDraft(tenantSlug, draftKey);
                setDraftRestored(false);
              }}
              className="underline text-amber-100"
            >
              {isAr ? 'مسح' : 'Discard'}
            </button>
          </div>
        )}

        {(counterpartyName || netPayableBreakdown) && (
          <div className="rounded-md border border-slate-800 bg-[#0B1120] p-3 text-xs space-y-1.5">
            {counterpartyName && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">{counterpartyLabel ?? (isAr ? 'الطرف المقابل' : 'Counterparty')}</span>
                <span className="font-medium text-slate-100 text-end">{counterpartyName}</span>
              </div>
            )}
            {netPayableBreakdown && (
              <dl className="pt-1.5 mt-1.5 border-t border-slate-800/80 space-y-1 font-mono tabular-nums">
                <div className="flex justify-between text-slate-400">
                  <dt className="font-sans">{isAr ? 'الإجمالي' : 'Gross Cost'}</dt>
                  <dd dir="ltr">{formatUsd(netPayableBreakdown.grossAmountUsd)}</dd>
                </div>
                <div className="flex justify-between text-amber-300/90">
                  <dt className="font-sans">{isAr ? 'الاستبقاء' : 'Retention'}</dt>
                  <dd dir="ltr">- {formatUsd(netPayableBreakdown.retentionUsd)}</dd>
                </div>
                <div className="flex justify-between text-amber-300/90">
                  <dt className="font-sans">{isAr ? 'الغرامات' : 'Penalties'}</dt>
                  <dd dir="ltr">- {formatUsd(netPayableBreakdown.penaltiesUsd)}</dd>
                </div>
                <div className="flex justify-between text-amber-300/90">
                  <dt className="font-sans">{isAr ? 'السلف' : 'Advances'}</dt>
                  <dd dir="ltr">- {formatUsd(netPayableBreakdown.advancesUsd)}</dd>
                </div>
                <div className="flex justify-between text-emerald-300 font-semibold border-t border-slate-800 pt-1">
                  <dt className="font-sans">{isAr ? 'صافي المستحق' : 'Net Payable'}</dt>
                  <dd dir="ltr">{formatUsd(netPayableBreakdown.netPayableUsd)}</dd>
                </div>
              </dl>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-3.5">
          {/* Currency Switcher + FX Regime */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-300">
                {isAr ? 'العملة' : 'Currency'}
              </label>
              <div className="grid grid-cols-3 gap-1 rounded-md bg-[#0B1120] p-1 border border-slate-700">
                {(['USD', 'YER', 'SAR'] as CurrencyCode[]).map((cur) => (
                  <button
                    key={cur}
                    type="button"
                    onClick={() => handleCurrencySwitch(cur)}
                    className={`py-1.5 text-xs font-mono font-semibold rounded transition-colors ${
                      currency === cur
                        ? 'bg-sky-600 text-white'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    {cur}
                  </button>
                ))}
              </div>
            </div>

            {currency === 'YER' ? (
              <div className="space-y-1.5">
                <label htmlFor="pay-fx-regime" className="block text-xs font-medium text-slate-300">
                  {isAr ? 'نطاق سعر الصرف (اليمن)' : 'Yemen FX Regime'}
                </label>
                <select
                  id="pay-fx-regime"
                  value={fxRegime}
                  onChange={(e) => setFxRegime(e.target.value as FxRegime)}
                  className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                >
                  {(['SANAA', 'ADEN', 'STANDARD'] as FxRegime[]).map((reg) => (
                    <option key={reg} value={reg}>
                      {isAr ? FX_REGIME_LABELS[reg].ar : FX_REGIME_LABELS[reg].en} ({resolveFxRate('YER', reg, fxRateMap)} YER/$)
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="space-y-1.5">
                <label htmlFor="pay-amount" className="block text-xs font-medium text-slate-300">
                  {isAr ? `المبلغ (${currency})` : `Amount (${currency})`}
                </label>
                <input
                  id="pay-amount"
                  type="number"
                  dir="ltr"
                  step="0.01"
                  min="0.01"
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder={defaultAmountUsd.toFixed(2)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
                />
              </div>
            )}
          </div>

          {currency === 'YER' && (
            <div className="space-y-1.5">
              <label htmlFor="pay-amount" className="block text-xs font-medium text-slate-300">
                {isAr ? 'المبلغ بالريال اليمني (YER)' : 'Amount in Yemeni Rial (YER)'}
              </label>
              <input
                id="pay-amount"
                type="number"
                dir="ltr"
                step="1"
                min="1"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
              />
            </div>
          )}

          {/* Live FX Snapshot Preview */}
          <div className="rounded-md border border-sky-900/50 bg-sky-950/20 px-3 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2">
            <span className="text-slate-300">
              {isAr ? 'لقطة سعر الصرف المجمّدة:' : 'FX Snapshot (frozen at posting):'}
            </span>
            <div dir="ltr" className="font-mono tabular-nums text-sky-200 font-semibold">
              {formatCurrencyAmount(parsedAmount, currency)} = ${usdEquivalent.toFixed(2)} USD
              {currency !== 'USD' && (
                <span className="text-slate-400 font-normal ms-1.5">
                  (@ {activeFxRate} {currency}/$ · {activeRegime})
                </span>
              )}
            </div>
            {currency === 'USD' && (
              <div dir="ltr" className="w-full text-[10px] font-mono tabular-nums text-slate-400">
                YER Ref: {formatCurrencyAmount(yerPreviewSanaa, 'YER')} (SANAA) · {formatCurrencyAmount(yerPreviewAden, 'YER')} (ADEN)
              </div>
            )}
          </div>

          {/* Payment Method */}
          <div className="space-y-1.5">
            <label htmlFor="pay-method" className="block text-xs font-medium text-slate-300">
              {isAr ? 'طريقة الدفع / المحفظة المحلية' : 'Payment Method / Local Wallet'}
            </label>
            <select
              id="pay-method"
              value={paymentMethod}
              onChange={(e) => handleMethodChange(e.target.value as PaymentMethodCode)}
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
            >
              {YEMENI_PAYMENT_METHODS.map((m) => (
                <option key={m.code} value={m.code}>
                  {isAr && m.labelAr ? m.labelAr : m.label}
                </option>
              ))}
            </select>
          </div>

          {paymentMethod === 'other' && (
            <div className="space-y-1.5">
              <label htmlFor="pay-method-other" className="block text-xs font-medium text-slate-300">
                {isAr ? 'حدد طريقة الدفع' : 'Specify Custom Payment Method'}
              </label>
              <input
                id="pay-method-other"
                type="text"
                value={paymentMethodOther}
                onChange={(e) => setPaymentMethodOther(e.target.value)}
                placeholder={isAr ? 'مثال: حوالة مصرفية إقليمية' : 'e.g. Regional Bank Escrow Transfer'}
                className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500"
              />
            </div>
          )}

          {/* Contextual Local Wallet Fields */}
          {isWallet && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-md border border-slate-800 bg-[#0B1120]/70 p-3">
              <div className="space-y-1">
                <label htmlFor="pay-sender-name" className="block text-[11px] font-medium text-slate-300">
                  {isAr ? 'اسم المرسل *' : 'Sender Full Name *'}
                </label>
                <input
                  id="pay-sender-name"
                  type="text"
                  value={senderName}
                  onChange={(e) => setSenderName(e.target.value)}
                  placeholder={isAr ? 'الاسم كما يظهر في الإشعار' : 'Name on wallet transfer'}
                  className="w-full px-2.5 py-1.5 text-xs bg-[#0B1120] border border-slate-700 rounded text-slate-100"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="pay-sender-phone" className="block text-[11px] font-medium text-slate-300">
                  {isAr ? 'رقم الهاتف / رقم المحفظة *' : 'Sender Phone / Wallet ID *'}
                </label>
                <input
                  id="pay-sender-phone"
                  type="text"
                  dir="ltr"
                  value={senderPhoneOrWalletId}
                  onChange={(e) => setSenderPhoneOrWalletId(e.target.value)}
                  placeholder="77XXXXXXX or mKuraimi ID"
                  className="w-full px-2.5 py-1.5 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100"
                />
              </div>
            </div>
          )}

          {/* Contextual Exchange House Field */}
          {isExchange && (
            <div className="space-y-1.5">
              <label htmlFor="pay-exchange-office" className="block text-xs font-medium text-slate-300">
                {isAr ? 'اسم شركة / مكتب الصرافة *' : 'Exchange House / Office Name *'}
              </label>
              <input
                id="pay-exchange-office"
                type="text"
                value={exchangeOffice}
                onChange={(e) => setExchangeOffice(e.target.value)}
                placeholder={isAr ? 'مثال: العمقي للصرافة، النجم، الامتياز' : 'e.g. Al-Amqi Exchange, Al-Najm, Imtiaz'}
                className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
              />
            </div>
          )}

          {/* Transfer Reference */}
          <div className="space-y-1.5">
            <label htmlFor="pay-ref" className="block text-xs font-medium text-slate-300">
              {isAr ? 'رقم الحوالة / المرجع / السند' : 'Transfer Reference / Voucher No.'}
              {(isWallet || isExchange) ? ' *' : ''}
            </label>
            <input
              id="pay-ref"
              type="text"
              dir="ltr"
              value={transferRef}
              onChange={(e) => {
                setTransferRef(e.target.value);
                setConfirmDuplicateRef(false);
              }}
              placeholder="e.g. KRM-88912, JWL-44210, AMQ-9021"
              className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500"
            />
            {isDuplicateRef && (
              <div className="rounded-md border border-amber-700/70 bg-amber-950/40 p-2.5 text-[11px] text-amber-200 space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span>
                    {isAr
                      ? 'تنبيه: رقم الحوالة هذا مسجل مسبقاً في سجل المدفوعات.'
                      : 'Warning: this transfer reference already exists in the payment ledger.'}
                  </span>
                </div>
                <label className="flex items-center gap-2 text-amber-100 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmDuplicateRef}
                    onChange={(e) => setConfirmDuplicateRef(e.target.checked)}
                  />
                  <span>
                    {isAr ? 'أؤكد أن هذه دفعة مستقلة وأرغب بالمتابعة' : 'Confirm this is a valid separate payment and override duplicate warning'}
                  </span>
                </label>
              </div>
            )}
          </div>

          {/* Receipt Attachment */}
          <div className="space-y-1.5">
            <label htmlFor="pay-receipt" className="block text-xs font-medium text-slate-300">
              {isAr ? 'إيصال الدفع / صورة الحوالة (PDF/PNG/JPG حتى 5MB)' : 'Payment Receipt / Transfer Slip (PDF/PNG/JPG/WEBP, max 5MB)'}
            </label>
            <label
              htmlFor="pay-receipt"
              className="flex items-center justify-between gap-2 px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-300 hover:border-slate-500 cursor-pointer"
            >
              <span className="truncate font-mono">
                {uploadingReceipt
                  ? isAr ? 'جاري رفع الإيصال...' : 'Uploading receipt...'
                  : receiptName || (isAr ? 'إرفاق صورة أو ملف الإيصال (اختياري)...' : 'Attach receipt file (optional)...')}
              </span>
              <Upload className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
              <input
                id="pay-receipt"
                type="file"
                accept=".pdf,.png,.jpg,.jpeg,.webp"
                onChange={(e) => void handleReceiptFileChange(e.target.files?.[0] ?? null)}
                className="sr-only"
              />
            </label>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pay-notes" className="block text-xs font-medium text-slate-300">
              {isAr ? 'ملاحظات' : 'Notes'}
            </label>
            <input
              id="pay-notes"
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={isAr ? 'ملاحظة تحويل اختيارية' : 'Optional remittance note'}
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500"
            />
          </div>

          {allowAutoConfirm && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={autoConfirm}
                onChange={(e) => setAutoConfirm(e.target.checked)}
              />
              {isAr
                ? 'تأكيد الدفعة فوراً وتحديث رصيد الفاتورة'
                : 'Mark payment as Confirmed immediately and update invoice balance'}
            </label>
          )}

          <RequestIdErrorBanner error={error} />

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-300 hover:text-white bg-slate-800 rounded-md"
            >
              {isAr ? 'إلغاء' : 'Cancel'}
            </button>
            <ActionButton
              type="submit"
              loading={isLocked('record-payment') || uploadingReceipt}
              loadingLabel={isAr ? 'جاري الإرسال...' : 'Submitting...'}
              className="px-4 py-2 text-xs font-medium text-white rounded-md"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              {isAr ? 'تسجيل الدفعة' : 'Record Payment'}
            </ActionButton>
          </div>
        </form>
      </div>
    </div>
  );
}
