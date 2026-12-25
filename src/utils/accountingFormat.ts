/**
 * Pure accounting formatting, aging, running-balance, and DR=CR validation helpers.
 * Uses integer-cent arithmetic where exact monetary equality is checked in the browser.
 */

export type AccountingPartyType = 'client' | 'subcontractor' | 'water_source';

export interface AgingBuckets {
  current: number;
  '1_30': number;
  '31_60': number;
  '61_90': number;
  '90_plus': number;
}

export interface StatementLedgerEntry {
  id?: string | number;
  entry_date: string;
  due_date?: string;
  journal_entry_id?: string;
  entry_no?: string;
  entry_type?: string;
  reference_type: string;
  reference_id?: string;
  reference_no: string;
  description: string;
  currency?: string;
  debit_usd: number;
  credit_usd: number;
  running_balance: number;
  status?: string;
}

export interface ManualJournalDraftLine {
  account_code: string;
  description?: string;
  party_type?: AccountingPartyType | '';
  party_id?: string;
  debit_usd: number | string;
  credit_usd: number | string;
}

export function toCents(val: number | string | null | undefined): number {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

export function formatUsd(val: number | string | null | undefined, locale: 'en' | 'ar' = 'en'): string {
  const num = Number(val ?? 0);
  const safe = Number.isFinite(num) ? num : 0;
  const neg = safe < -0.0001;
  const absFormatted = Math.abs(safe).toLocaleString(locale === 'ar' ? 'en-US' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return neg ? `-$${absFormatted}` : `$${absFormatted}`;
}

export function formatPct(val: number | string | null | undefined): string {
  const num = Number(val ?? 0);
  const safe = Number.isFinite(num) ? num : 0;
  return `${safe.toFixed(1)}%`;
}

export function summarizeAgingBuckets(aging: AgingBuckets | null | undefined): {
  current: number;
  overdueTotal: number;
  totalOpen: number;
  overdueRatioPct: number;
  severity: 'healthy' | 'warning' | 'critical';
} {
  const currentC = toCents(aging?.current ?? 0);
  const b1C = toCents(aging?.['1_30'] ?? 0);
  const b2C = toCents(aging?.['31_60'] ?? 0);
  const b3C = toCents(aging?.['61_90'] ?? 0);
  const b4C = toCents(aging?.['90_plus'] ?? 0);
  const overdueC = b1C + b2C + b3C + b4C;
  const totalC = currentC + overdueC;
  const overdueRatioPct = totalC > 0 ? Math.round((overdueC * 10000) / totalC) / 100 : 0;
  let severity: 'healthy' | 'warning' | 'critical' = 'healthy';
  if (b4C > 0 || b3C > 0 || overdueRatioPct >= 50) {
    severity = 'critical';
  } else if (overdueC > 0) {
    severity = 'warning';
  }
  return {
    current: fromCents(currentC),
    overdueTotal: fromCents(overdueC),
    totalOpen: fromCents(totalC),
    overdueRatioPct,
    severity,
  };
}

export function computeRunningBalances(
  entries: Array<{ debit_usd: number; credit_usd: number }>,
  openingBalance: number,
  normalBalance: 'debit' | 'credit',
): number[] {
  let runningC = toCents(openingBalance);
  return entries.map((e) => {
    const drC = toCents(e.debit_usd);
    const crC = toCents(e.credit_usd);
    runningC += normalBalance === 'debit' ? drC - crC : crC - drC;
    return fromCents(runningC);
  });
}

export function validateManualJournalBalance(lines: ManualJournalDraftLine[]): {
  totalDebit: number;
  totalCredit: number;
  difference: number;
  balanced: boolean;
  validLineCount: number;
  errors: string[];
} {
  let drC = 0;
  let crC = 0;
  let validLineCount = 0;
  const errors: string[] = [];

  lines.forEach((ln, idx) => {
    const dC = toCents(ln.debit_usd);
    const cC = toCents(ln.credit_usd);
    if (dC < 0 || cC < 0) {
      errors.push(`Line ${idx + 1}: negative amounts are not allowed`);
    }
    if (dC > 0 && cC > 0) {
      errors.push(`Line ${idx + 1}: enter either Debit or Credit, not both`);
    }
    if ((dC > 0 || cC > 0) && !ln.account_code.trim()) {
      errors.push(`Line ${idx + 1}: select a GL account`);
    }
    if (dC > 0 !== cC > 0 && ln.account_code.trim()) {
      validLineCount += 1;
    }
    drC += Math.max(0, dC);
    crC += Math.max(0, cC);
  });

  const diffC = drC - crC;
  const balanced = errors.length === 0 && validLineCount >= 2 && drC > 0 && diffC === 0;
  return {
    totalDebit: fromCents(drC),
    totalCredit: fromCents(crC),
    difference: fromCents(diffC),
    balanced,
    validLineCount,
    errors,
  };
}

export function buildStatementExportUrl(
  partyType: AccountingPartyType,
  partyId: string,
  format: 'pdf' | 'csv',
  lang: 'en' | 'ar',
  dateFrom?: string,
  dateTo?: string,
): string {
  const params = new URLSearchParams();
  params.set('lang', lang);
  if (dateFrom) params.set('date_from', dateFrom);
  if (dateTo) params.set('date_to', dateTo);
  return `/api/accounting/subledgers/${encodeURIComponent(partyType)}/${encodeURIComponent(partyId)}/statement/export-${format}?${params.toString()}`;
}

export function buildReportExportUrl(
  report: 'trial-balance' | 'income-statement' | 'balance-sheet',
  format: 'pdf' | 'csv',
  lang: 'en' | 'ar',
  opts?: { asOfDate?: string; periodStart?: string; periodEnd?: string },
): string {
  const params = new URLSearchParams();
  params.set('lang', lang);
  if (opts?.asOfDate) params.set('as_of_date', opts.asOfDate);
  if (opts?.periodStart) params.set('period_start', opts.periodStart);
  if (opts?.periodEnd) params.set('period_end', opts.periodEnd);
  return `/api/accounting/reports/${report}/export-${format}?${params.toString()}`;
}
