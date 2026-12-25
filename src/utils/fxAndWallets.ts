import type { CurrencyCode, FxRegime, PaymentMethodCode, PaymentMethodOption } from '../types/erp';

export const YEMENI_PAYMENT_METHODS: PaymentMethodOption[] = [
  {
    code: 'AL_KURAIMI_MKURAIMI',
    label: 'Al-Kuraimi / mKuraimi',
    labelAr: 'بنك الكريمي / إم كريمي',
    category: 'wallet',
    requiresWalletFields: true,
    walletProviderDefault: 'Al-Kuraimi / mKuraimi',
  },
  {
    code: 'JAWALI',
    label: 'Jawali Wallet',
    labelAr: 'محفظة جوالي',
    category: 'wallet',
    requiresWalletFields: true,
    walletProviderDefault: 'Jawali',
  },
  {
    code: 'FLOOSAK',
    label: 'Floosak Wallet',
    labelAr: 'محفظة فلوسك',
    category: 'wallet',
    requiresWalletFields: true,
    walletProviderDefault: 'Floosak',
  },
  {
    code: 'ONECASH',
    label: 'ONE Cash Wallet',
    labelAr: 'محفظة ون كاش',
    category: 'wallet',
    requiresWalletFields: true,
    walletProviderDefault: 'ONE Cash',
  },
  {
    code: 'EXCHANGE_HOUSE',
    label: 'Exchange House (Al-Amqi / Al-Najm / Imtiaz)',
    labelAr: 'حوالة صرافة (العمقي / النجم / الامتياز)',
    category: 'exchange',
    requiresExchangeOffice: true,
  },
  {
    code: 'BANK_TRANSFER',
    label: 'Local Bank Transfer',
    labelAr: 'تحويل بنكي محلي',
    category: 'bank',
  },
  {
    code: 'USD_BANK_WIRE',
    label: 'USD International Wire (SWIFT)',
    labelAr: 'تحويل بنكي دولي بالدولار (سويفت)',
    category: 'bank',
  },
  {
    code: 'CASH_OFFICE',
    label: 'Cash Office Voucher',
    labelAr: 'دفع نقدي عبر المكتب / الخزينة',
    category: 'cash',
  },
  {
    code: 'other',
    label: 'Other (Specify)',
    labelAr: 'طريقة أخرى (حدد)',
    category: 'other',
  },
];

export const DEFAULT_FX_RATES_MAP: Record<string, number> = {
  'USD:STANDARD': 1,
  'USD:SANAA': 1,
  'USD:ADEN': 1,
  'YER:SANAA': 535,
  'YER:ADEN': 2050,
  'YER:STANDARD': 535,
  'SAR:STANDARD': 3.75,
  'SAR:SANAA': 3.75,
  'SAR:ADEN': 3.75,
};

export const FX_REGIME_LABELS: Record<FxRegime, { en: string; ar: string }> = {
  SANAA: { en: "Sana'a Regime", ar: 'سعر صرف صنعاء' },
  ADEN: { en: 'Aden Regime', ar: 'سعر صرف عدن' },
  STANDARD: { en: 'Standard Rate', ar: 'سعر الصرف القياسي' },
};

export const ALLOWED_RECEIPT_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export const MAX_RECEIPT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export function resolveFxRate(
  currency: CurrencyCode | string,
  regime: FxRegime = 'SANAA',
  rateMap?: Record<string, number>,
): number {
  const cur = String(currency || 'USD').trim().toUpperCase();
  if (cur === 'USD') return 1;
  const reg = String(regime || (cur === 'YER' ? 'SANAA' : 'STANDARD')).trim().toUpperCase();
  const source = { ...DEFAULT_FX_RATES_MAP, ...(rateMap || {}) };
  const exact = source[`${cur}:${reg}`];
  if (typeof exact === 'number' && Number.isFinite(exact) && exact > 0) return exact;
  const std = source[`${cur}:STANDARD`];
  if (typeof std === 'number' && Number.isFinite(std) && std > 0) return std;
  return 1;
}

export function convertUsdToCurrency(
  amountUsd: number,
  currency: CurrencyCode | string,
  regime: FxRegime = 'SANAA',
  rateMap?: Record<string, number>,
): number {
  const rate = resolveFxRate(currency, regime, rateMap);
  return Math.round((amountUsd * rate + Number.EPSILON) * 100) / 100;
}

export function convertCurrencyToUsd(
  amountOriginal: number,
  currency: CurrencyCode | string,
  regime: FxRegime = 'SANAA',
  rateMap?: Record<string, number>,
): number {
  const rate = resolveFxRate(currency, regime, rateMap);
  if (rate <= 0) return 0;
  return Math.round((amountOriginal / rate + Number.EPSILON) * 100) / 100;
}

export function formatCurrencyAmount(
  amount: number,
  currency: CurrencyCode | string = 'USD',
  options?: { decimals?: number },
): string {
  const cur = String(currency || 'USD').trim().toUpperCase();
  const decimals = options?.decimals ?? (cur === 'YER' ? 0 : 2);
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(Number.isFinite(amount) ? amount : 0);
  if (cur === 'USD') return `$${formatted}`;
  return `${formatted} ${cur}`;
}

export function isLocalWalletMethod(code: PaymentMethodCode | string): boolean {
  return ['AL_KURAIMI_MKURAIMI', 'JAWALI', 'FLOOSAK', 'ONECASH'].includes(String(code));
}

export function isExchangeHouseMethod(code: PaymentMethodCode | string): boolean {
  return String(code) === 'EXCHANGE_HOUSE';
}

export function getPaymentMethodDisplayLabel(
  code: PaymentMethodCode | string,
  locale: 'en' | 'ar' = 'en',
  otherLabel?: string | null,
): string {
  if (code === 'other' && otherLabel) {
    return locale === 'ar' ? `أخرى: ${otherLabel}` : `Other: ${otherLabel}`;
  }
  const found = YEMENI_PAYMENT_METHODS.find((m) => m.code === code);
  if (found) return locale === 'ar' && found.labelAr ? found.labelAr : found.label;
  const legacyMap: Record<string, { en: string; ar: string }> = {
    kuraimi: { en: 'Al-Kuraimi Bank', ar: 'بنك الكريمي' },
    bank_transfer: { en: 'Bank Transfer', ar: 'تحويل بنكي' },
    wire_usd: { en: 'USD Wire', ar: 'تحويل دولي بالدولار' },
    cash: { en: 'Cash', ar: 'نقدي' },
    cheque: { en: 'Cheque', ar: 'شيك بنكي' },
  };
  const legacy = legacyMap[String(code).toLowerCase()];
  if (legacy) return legacy[locale];
  return String(code);
}

export interface LocalWalletPaymentInput {
  amountOriginal: number;
  currency: CurrencyCode | string;
  fxRegime: FxRegime;
  paymentMethod: PaymentMethodCode;
  paymentMethodOther?: string;
  walletProvider?: string;
  senderName?: string;
  senderPhoneOrWalletId?: string;
  transferRef?: string;
  exchangeOffice?: string;
}

export function validateLocalWalletPayment(
  input: LocalWalletPaymentInput,
  locale: 'en' | 'ar' = 'en',
): string[] {
  const errors: string[] = [];
  if (!Number.isFinite(input.amountOriginal) || input.amountOriginal <= 0) {
    errors.push(
      locale === 'ar' ? 'يجب أن يكون المبلغ أكبر من صفر.' : 'Amount must be greater than zero.',
    );
  }
  if (input.paymentMethod === 'other' && !input.paymentMethodOther?.trim()) {
    errors.push(
      locale === 'ar'
        ? 'يرجى تحديد طريقة الدفع المخصصة.'
        : 'Specify a custom payment method when "Other" is selected.',
    );
  }
  if (isLocalWalletMethod(input.paymentMethod)) {
    if (!input.senderName?.trim()) {
      errors.push(
        locale === 'ar'
          ? 'اسم المرسل مطلوب لمدفوعات المحافظ المحلية.'
          : 'Sender name is required for local wallet payments.',
      );
    }
    if (!input.senderPhoneOrWalletId?.trim()) {
      errors.push(
        locale === 'ar'
          ? 'رقم هاتف المرسل أو رقم المحفظة مطلوب.'
          : 'Sender phone number or wallet ID is required.',
      );
    }
    if (!input.transferRef?.trim()) {
      errors.push(
        locale === 'ar'
          ? 'رقم الحوالة / المرجع مطلوب للتحقق.'
          : 'Transfer reference number is required for verification.',
      );
    }
  }
  if (isExchangeHouseMethod(input.paymentMethod)) {
    if (!input.exchangeOffice?.trim()) {
      errors.push(
        locale === 'ar'
          ? 'اسم شركة الصرافة (مثل العمقي أو النجم) مطلوب.'
          : 'Exchange office name (e.g. Al-Amqi) is required.',
      );
    }
    if (!input.transferRef?.trim()) {
      errors.push(
        locale === 'ar'
          ? 'رقم الحوالة / السند مطلوب.'
          : 'Exchange transfer reference number is required.',
      );
    }
  }
  return errors;
}

export function validateReceiptFile(file: { name: string; type: string; size: number }): string | null {
  if (!ALLOWED_RECEIPT_MIME_TYPES.includes(file.type as (typeof ALLOWED_RECEIPT_MIME_TYPES)[number])) {
    return 'Unsupported receipt file format. Allowed: PDF, PNG, JPEG, WEBP.';
  }
  if (file.size <= 0) {
    return 'Selected receipt file is empty.';
  }
  if (file.size > MAX_RECEIPT_FILE_BYTES) {
    return 'Receipt file exceeds the 5 MB limit.';
  }
  return null;
}

export function hasDuplicateTransferRef(
  transferRef: string | undefined,
  existingRefs: Array<string | null | undefined>,
): boolean {
  const clean = (transferRef || '').trim().toLowerCase();
  if (!clean) return false;
  return existingRefs.some((r) => (r || '').trim().toLowerCase() === clean);
}

export function buildPrintableReceiptHtml(params: {
  orgName: string;
  brandColor?: string;
  title: string;
  receiptRef: string;
  status: string;
  counterparty: string;
  paymentMethodLabel: string;
  currency: string;
  amountOriginal: number;
  amountUsdEquivalent: number;
  fxRegime: string;
  fxRateToUsd: number;
  transferRef?: string;
  walletProvider?: string;
  senderName?: string;
  senderPhoneOrWalletId?: string;
  exchangeOffice?: string;
  postedAt?: string;
  notes?: string;
}): string {
  const esc = (v: unknown) =>
    String(v ?? '—')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const color = /^#[0-9A-Fa-f]{6}$/.test(params.brandColor || '') ? params.brandColor! : '#1B54B2';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${esc(params.title)} — ${esc(params.receiptRef)}</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:24px}
.sheet{max-width:740px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:10px;overflow:hidden}
.hdr{background:${color};color:#fff;padding:22px 26px;display:flex;justify-content:space-between;align-items:flex-start}
.body{padding:26px}
.num{font-variant-numeric:tabular-nums;direction:ltr;unicode-bidi:embed;font-family:ui-monospace,Menlo,monospace}
.box{border:2px solid ${color};border-radius:8px;padding:16px;display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;font-size:13px}
.card{background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:12px}
.lbl{font-size:11px;color:#64748b;text-transform:uppercase;margin-bottom:4px}
.val{font-weight:600}
@media print{body{background:#fff;padding:0}.no-print{display:none}}
</style>
</head>
<body>
<div class="sheet">
  <div class="hdr">
    <div><h1 style="margin:0;font-size:19px">${esc(params.orgName)}</h1><div style="font-size:13px;opacity:.9;margin-top:4px">${esc(params.title)}</div></div>
    <div style="text-align:right"><div style="font-size:11px;font-weight:700;text-transform:uppercase">${esc(params.status)}</div><div class="num" style="margin-top:6px;font-weight:700">${esc(params.receiptRef)}</div></div>
  </div>
  <div class="body">
    <div class="box">
      <div><div class="lbl">Posted Amount</div><div class="num" style="font-size:22px;font-weight:700;color:${color}">${esc(formatCurrencyAmount(params.amountOriginal, params.currency))}</div></div>
      <div style="text-align:right"><div class="lbl">USD Equivalent Snapshot</div><div class="num" style="font-size:17px;font-weight:700">$${params.amountUsdEquivalent.toFixed(2)} USD</div><div class="num" style="font-size:11px;color:#475569">1 USD = ${params.fxRateToUsd.toFixed(4)} ${esc(params.currency)} (${esc(params.fxRegime)})</div></div>
    </div>
    <div class="grid">
      <div class="card"><div class="lbl">Counterparty</div><div class="val">${esc(params.counterparty)}</div></div>
      <div class="card"><div class="lbl">Payment Method</div><div class="val">${esc(params.paymentMethodLabel)}</div></div>
      <div class="card"><div class="lbl">Transfer Ref</div><div class="val num">${esc(params.transferRef)}</div></div>
      <div class="card"><div class="lbl">Wallet / Exchange Office</div><div class="val">${esc(params.walletProvider || params.exchangeOffice || '—')}</div></div>
      <div class="card"><div class="lbl">Sender Name</div><div class="val">${esc(params.senderName || '—')}</div></div>
      <div class="card"><div class="lbl">Sender Phone / Wallet ID</div><div class="val num">${esc(params.senderPhoneOrWalletId || '—')}</div></div>
      <div class="card"><div class="lbl">Posted At</div><div class="val num">${esc(params.postedAt || new Date().toISOString())}</div></div>
      <div class="card"><div class="lbl">Notes</div><div class="val">${esc(params.notes || '—')}</div></div>
    </div>
    <div class="no-print" style="margin-top:18px;text-align:right">
      <button onclick="window.print()" style="background:${color};color:#fff;border:none;border-radius:6px;padding:9px 16px;font-weight:600;cursor:pointer">Print / Save PDF</button>
    </div>
  </div>
</div>
</body>
</html>`;
}
