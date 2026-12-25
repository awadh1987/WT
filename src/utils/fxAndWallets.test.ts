import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrintableReceiptHtml,
  convertCurrencyToUsd,
  convertUsdToCurrency,
  formatCurrencyAmount,
  hasDuplicateTransferRef,
  validateLocalWalletPayment,
  validateReceiptFile,
} from './fxAndWallets';
import {
  clearAllFormDrafts,
  clearFormDraft,
  extractRequestId,
  listPendingFormDrafts,
  loadFormDraft,
  saveFormDraft,
} from './draftQueue';

describe('FX & Yemeni Local Wallets', () => {
  it('converts YER under distinct SANAA and ADEN FX regimes accurately', () => {
    const rateMap = { 'YER:SANAA': 535, 'YER:ADEN': 2050, 'SAR:STANDARD': 3.75 };
    assert.equal(convertCurrencyToUsd(53500, 'YER', 'SANAA', rateMap), 100);
    assert.equal(convertCurrencyToUsd(205000, 'YER', 'ADEN', rateMap), 100);
    assert.equal(convertUsdToCurrency(299, 'YER', 'SANAA', rateMap), 159965);
    assert.equal(convertUsdToCurrency(100, 'SAR', 'STANDARD', rateMap), 375);
    assert.equal(formatCurrencyAmount(159965, 'YER'), '159,965 YER');
    assert.equal(formatCurrencyAmount(299, 'USD'), '$299.00');
  });

  it('validates required Yemeni wallet and exchange house metadata in EN and AR', () => {
    const walletErrsEn = validateLocalWalletPayment(
      {
        amountOriginal: 100000,
        currency: 'YER',
        fxRegime: 'SANAA',
        paymentMethod: 'JAWALI',
      },
      'en',
    );
    assert.equal(walletErrsEn.length, 3);

    const walletErrsAr = validateLocalWalletPayment(
      {
        amountOriginal: 100000,
        currency: 'YER',
        fxRegime: 'SANAA',
        paymentMethod: 'ONECASH',
      },
      'ar',
    );
    assert.equal(walletErrsAr.length, 3);

    const exchangeErrs = validateLocalWalletPayment({
      amountOriginal: 500,
      currency: 'USD',
      fxRegime: 'STANDARD',
      paymentMethod: 'EXCHANGE_HOUSE',
      exchangeOffice: 'Al-Amqi Exchange',
      transferRef: 'AMQ-8821',
    });
    assert.equal(exchangeErrs.length, 0);
  });

  it('detects duplicate transfer references and enforces receipt MIME/size rules', () => {
    assert.equal(hasDuplicateTransferRef('krm-1001', ['KRM-1001', 'JWL-22']), true);
    assert.equal(hasDuplicateTransferRef('JWL-999', ['KRM-1001']), false);

    assert.equal(validateReceiptFile({ name: 'slip.png', type: 'image/png', size: 1024 }), null);
    assert.notEqual(
      validateReceiptFile({ name: 'xss.svg', type: 'image/svg+xml', size: 512 }),
      null,
    );
    assert.notEqual(
      validateReceiptFile({ name: 'huge.pdf', type: 'application/pdf', size: 10 * 1024 * 1024 }),
      null,
    );
  });

  it('escapes HTML safely when building printable branded receipts', () => {
    const html = buildPrintableReceiptHtml({
      orgName: 'WAC <script>alert(1)</script>',
      title: 'Payment Receipt',
      receiptRef: 'RCP-2026-01',
      status: 'verified',
      counterparty: 'WHO Yemen',
      paymentMethodLabel: 'Jawali Wallet',
      currency: 'YER',
      amountOriginal: 160500,
      amountUsdEquivalent: 300,
      fxRegime: 'SANAA',
      fxRateToUsd: 535,
      transferRef: 'JWL-100',
    });
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('160,500 YER'));
    assert.ok(html.includes('tabular-nums'));
  });
});

describe('Offline Draft Queue & Request-ID Extraction', () => {
  it('extracts X-Request-ID from formatted API error strings', () => {
    assert.equal(extractRequestId('Conflict (409): stale [Ref: req-abc-12345]'), 'req-abc-12345');
    assert.equal(extractRequestId('Plain error without ref'), null);
  });

  it('saves, loads, lists, and clears local drafts cleanly with mock localStorage', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    const origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      localStorage: mockStorage,
      dispatchEvent: () => true,
    };

    try {
      saveFormDraft({
        tenantSlug: 'wac',
        formKey: 'payment-modal',
        label: 'Jawali Renewal',
        payload: { transferRef: 'JWL-55' },
      });
      const loaded = loadFormDraft<{ transferRef: string }>('wac', 'payment-modal');
      assert.equal(loaded?.payload.transferRef, 'JWL-55');
      assert.equal(listPendingFormDrafts('wac').length, 1);

      clearFormDraft('wac', 'payment-modal');
      assert.equal(loadFormDraft('wac', 'payment-modal'), null);

      saveFormDraft({
        tenantSlug: 'wac',
        formKey: 'item-create',
        label: 'Item Draft',
        payload: { code: 'LTA-1' },
      });
      clearAllFormDrafts();
      assert.equal(listPendingFormDrafts().length, 0);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWindow;
      }
    }
  });
});
