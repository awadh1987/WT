import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TRANSLATIONS, translate } from '../i18n/translations';
import {
  buildReportExportUrl,
  buildStatementExportUrl,
  computeRunningBalances,
  formatPct,
  formatUsd,
  summarizeAgingBuckets,
  validateManualJournalBalance,
} from './accountingFormat';

describe('AccountingHub & Sub-Ledger formatting, aging, DR=CR validation & EN/AR i18n', () => {
  it('formats USD and percentages safely across positive, negative, and null inputs', () => {
    assert.equal(formatUsd(1234.5, 'en'), '$1,234.50');
    assert.equal(formatUsd(-85.2, 'ar'), '-$85.20');
    assert.equal(formatUsd(null), '$0.00');
    assert.equal(formatPct(24.56), '24.6%');
    assert.equal(formatPct(undefined), '0.0%');
  });

  it('computes exact Client AR (debit-normal) and Subcontractor/Water Source AP (credit-normal) running balances', () => {
    const arRun = computeRunningBalances(
      [
        { debit_usd: 1000.0, credit_usd: 0 },
        { debit_usd: 0, credit_usd: 250.5 },
        { debit_usd: 0, credit_usd: 49.5 },
      ],
      100.0,
      'debit',
    );
    assert.deepEqual(arRun, [1100, 849.5, 800]);

    const apRun = computeRunningBalances(
      [
        { debit_usd: 0, credit_usd: 600.0 },
        { debit_usd: 150.0, credit_usd: 0 },
        { debit_usd: 450.0, credit_usd: 0 },
      ],
      0,
      'credit',
    );
    assert.deepEqual(apRun, [600, 450, 0]);
  });

  it('summarizes FIFO aging buckets with overdue totals and severity', () => {
    const healthy = summarizeAgingBuckets({ current: 500, '1_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0 });
    assert.equal(healthy.overdueTotal, 0);
    assert.equal(healthy.totalOpen, 500);
    assert.equal(healthy.severity, 'healthy');

    const warn = summarizeAgingBuckets({ current: 800, '1_30': 200, '31_60': 0, '61_90': 0, '90_plus': 0 });
    assert.equal(warn.overdueTotal, 200);
    assert.equal(warn.overdueRatioPct, 20);
    assert.equal(warn.severity, 'warning');

    const crit = summarizeAgingBuckets({ current: 100, '1_30': 0, '31_60': 0, '61_90': 0, '90_plus': 150 });
    assert.equal(crit.overdueTotal, 150);
    assert.equal(crit.totalOpen, 250);
    assert.equal(crit.severity, 'critical');
  });

  it('validates manual journal DR == CR using exact integer cents (immune to 0.1 + 0.2 float drift)', () => {
    const balanced = validateManualJournalBalance([
      { account_code: '1100', debit_usd: '0.10', credit_usd: '' },
      { account_code: '1200', debit_usd: '0.20', credit_usd: '' },
      { account_code: '4100', debit_usd: '', credit_usd: '0.30' },
    ]);
    assert.equal(balanced.balanced, true);
    assert.equal(balanced.totalDebit, 0.3);
    assert.equal(balanced.totalCredit, 0.3);
    assert.equal(balanced.difference, 0);

    const unbalanced = validateManualJournalBalance([
      { account_code: '1100', debit_usd: '100.00', credit_usd: '' },
      { account_code: '4100', debit_usd: '', credit_usd: '99.50' },
    ]);
    assert.equal(unbalanced.balanced, false);
    assert.equal(unbalanced.difference, 0.5);
  });

  it('builds localized PDF/CSV export URLs for statements and IFRS financial reports', () => {
    assert.equal(
      buildStatementExportUrl('client', 'cl-1', 'pdf', 'ar', '2026-01-01', '2026-03-31'),
      '/api/accounting/subledgers/client/cl-1/statement/export-pdf?lang=ar&date_from=2026-01-01&date_to=2026-03-31',
    );
    assert.equal(
      buildReportExportUrl('income-statement', 'csv', 'en', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }),
      '/api/accounting/reports/income-statement/export-csv?lang=en&period_start=2026-01-01&period_end=2026-12-31',
    );
  });

  it('includes complete EN & AR accounting translation keys with variable interpolation', () => {
    const enMap = TRANSLATIONS.en as Record<string, string>;
    const arMap = TRANSLATIONS.ar as Record<string, string>;
    const acctKeys = Object.keys(enMap).filter((k) => k.startsWith('acct.'));
    assert.ok(acctKeys.length >= 60, `Expected >= 60 acct.* keys, found ${acctKeys.length}`);
    for (const key of acctKeys) {
      assert.ok(enMap[key] && enMap[key].trim().length > 0, `Empty EN key: ${key}`);
      assert.ok(arMap[key] && arMap[key].trim().length > 0, `Empty AR key: ${key}`);
    }
    assert.equal(translate('en', 'acct.journal.unbalanced', { diff: '$5.00' }), 'Out of Balance (Δ $5.00)');
    assert.equal(translate('ar', 'acct.journal.unbalanced', { diff: '$5.00' }), 'غير متوازن (الفرق $5.00)');
  });
});
