import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Building2,
  CheckCircle2,
  FileSpreadsheet,
  Landmark,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  TrendingUp,
} from 'lucide-react';
import { notifyWorkspaceMutated, subscribeWorkspaceSync } from '../utils/workspaceSync';

interface GLAccount {
  id: string;
  code: string;
  name: string;
  name_ar?: string | null;
  account_type: string;
  normal_balance: string;
  is_control: boolean;
  cash_flow_category: string;
}

interface GLJournalLine {
  line_no: number;
  account_code: string;
  description?: string | null;
  debit_usd: number;
  credit_usd: number;
}

interface GLJournalEntry {
  id: string;
  entry_no: string;
  entry_date: string;
  accounting_period: string;
  entry_type: string;
  description: string;
  total_debit_usd: number;
  total_credit_usd: number;
  status: string;
  lines?: GLJournalLine[];
}

interface TrialBalanceLine {
  account_code: string;
  account_name: string;
  account_type: string;
  period_debit_usd: number;
  period_credit_usd: number;
  closing_debit_usd: number;
  closing_credit_usd: number;
}

interface TrialBalanceReport {
  as_of_date: string;
  lines: TrialBalanceLine[];
  total_debit_usd: number;
  total_credit_usd: number;
  closing_debit_total_usd: number;
  closing_credit_total_usd: number;
  balanced: boolean;
}

interface IncomeStatementReport {
  period_start: string;
  period_end: string;
  total_revenue_usd: number;
  total_cost_of_services_usd: number;
  gross_profit_usd: number;
  total_operating_expenses_usd: number;
  net_income_usd: number;
  revenue: Array<{ account_code: string; account_name: string; amount_usd: number }>;
  cost_of_services: Array<{ account_code: string; account_name: string; amount_usd: number }>;
  operating_and_other_expenses: Array<{ account_code: string; account_name: string; amount_usd: number }>;
}

interface BalanceSheetReport {
  as_of_date: string;
  total_assets_usd: number;
  total_liabilities_usd: number;
  total_equity_usd: number;
  total_liabilities_and_equity_usd: number;
  balanced: boolean;
  assets: Array<{ account_code: string; account_name: string; balance_usd: number }>;
  liabilities: Array<{ account_code: string; account_name: string; balance_usd: number }>;
  equity: Array<{ account_code: string; account_name: string; balance_usd: number }>;
}

interface CashFlowReport {
  period_start: string;
  period_end: string;
  opening_cash_and_equivalents_usd: number;
  operating_cash_flow_usd: number;
  investing_cash_flow_usd: number;
  financing_cash_flow_usd: number;
  net_change_in_cash_usd: number;
  closing_cash_and_equivalents_usd: number;
}

interface TaxSummaryReport {
  input_vat_receivable_usd: number;
  output_vat_payable_usd: number;
  net_vat_payable_usd: number;
  withholding_tax_payable_usd: number;
  total_tax_liability_usd: number;
}

interface AgingSection {
  buckets: {
    current: number;
    days_1_30: number;
    days_31_60: number;
    days_61_90: number;
    days_90_plus: number;
  };
  total_open_usd: number;
}

interface AgingReport {
  as_of_date: string;
  accounts_receivable: AgingSection;
  accounts_payable: AgingSection;
}

interface AccountingHubProps {
  authToken?: string | null;
}

type SubTab = 'statements' | 'trial-balance' | 'journals' | 'coa' | 'controls';

function fmtUsd(val: number | undefined | null): string {
  const num = Number(val ?? 0);
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const AccountingHub: React.FC<AccountingHubProps> = ({ authToken }) => {
  const [subTab, setSubTab] = useState<SubTab>('statements');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [accounts, setAccounts] = useState<GLAccount[]>([]);
  const [journals, setJournals] = useState<GLJournalEntry[]>([]);
  const [tb, setTb] = useState<TrialBalanceReport | null>(null);
  const [income, setIncome] = useState<IncomeStatementReport | null>(null);
  const [bs, setBs] = useState<BalanceSheetReport | null>(null);
  const [cf, setCf] = useState<CashFlowReport | null>(null);
  const [tax, setTax] = useState<TaxSummaryReport | null>(null);
  const [aging, setAging] = useState<AgingReport | null>(null);

  // Manual Journal form state
  const [jeDate, setJeDate] = useState('2026-06-01');
  const [jeDesc, setJeDesc] = useState('');
  const [jeDebitAcct, setJeDebitAcct] = useState('1010');
  const [jeCreditAcct, setJeCreditAcct] = useState('4000');
  const [jeAmount, setJeAmount] = useState('');

  // FX Revaluation & Fiscal Close controls
  const [revalDate, setRevalDate] = useState('2026-12-31');
  const [revalRegime, setRevalRegime] = useState<'STANDARD' | 'SANAA' | 'ADEN'>('ADEN');
  const [closeYear, setCloseYear] = useState('2026');

  const apiFetch = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      };
      const res = await fetch(path, {
        ...init,
        credentials: 'include',
        headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const msg = typeof json.detail === 'string' ? json.detail : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return json as T;
    },
    [authToken],
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [coaRes, jeRes, tbRes, isRes, bsRes, cfRes, taxRes, agRes] = await Promise.all([
        apiFetch<{ accounts: GLAccount[] }>('/api/accounting/coa'),
        apiFetch<{ journals: GLJournalEntry[] }>('/api/accounting/journals?limit=50'),
        apiFetch<TrialBalanceReport>('/api/accounting/trial-balance?as_of_date=2026-12-31'),
        apiFetch<IncomeStatementReport>('/api/accounting/statements/income?period_start=2026-01-01&period_end=2026-12-31'),
        apiFetch<BalanceSheetReport>('/api/accounting/statements/balance-sheet?as_of_date=2026-12-31'),
        apiFetch<CashFlowReport>('/api/accounting/statements/cash-flow?period_start=2026-01-01&period_end=2026-12-31'),
        apiFetch<TaxSummaryReport>('/api/accounting/tax/summary?period_start=2026-01-01&period_end=2026-12-31'),
        apiFetch<AgingReport>('/api/accounting/aging'),
      ]);
      setAccounts(coaRes.accounts ?? []);
      setJournals(jeRes.journals ?? []);
      setTb(tbRes);
      setIncome(isRes);
      setBs(bsRes);
      setCf(cfRes);
      setTax(taxRes);
      setAging(agRes);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load General Ledger data.');
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const unsubscribe = subscribeWorkspaceSync((ev) => {
      if (
        ev.source === 'AccountingHub' ||
        (!ev.domains.includes('all') &&
          !ev.domains.includes('accounting_gl') &&
          !ev.domains.includes('invoices') &&
          !ev.domains.includes('deliveries'))
      ) {
        return;
      }
      void loadAll();
    });
    return unsubscribe;
  }, [loadAll]);

  const handlePostManualJournal = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const amt = Number(jeAmount);
    if (!jeDesc.trim() || !Number.isFinite(amt) || amt <= 0) {
      setError('Enter a valid description and positive USD amount.');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/accounting/journals', {
        method: 'POST',
        body: JSON.stringify({
          entry_date: jeDate,
          description: jeDesc.trim(),
          entry_type: 'manual',
          lines: [
            { account_code: jeDebitAcct, debit_usd: amt, credit_usd: 0 },
            { account_code: jeCreditAcct, debit_usd: 0, credit_usd: amt },
          ],
        }),
      });
      setJeDesc('');
      setJeAmount('');
      setNotice('Balanced double-entry journal posted to General Ledger.');
      notifyWorkspaceMutated(['accounting_gl', 'invoices'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to post journal entry.');
    }
  };

  const handleReverseJournal = async (journalId: string, entryNo: string) => {
    const reason = window.prompt(`Enter audit reason to reverse ${entryNo} (>= 5 chars):`);
    if (!reason || reason.trim().length < 5) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/accounting/journals/${encodeURIComponent(journalId)}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      setNotice(`Contra-entry reversal posted for ${entryNo}.`);
      notifyWorkspaceMutated(['accounting_gl', 'invoices'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to reverse journal.');
    }
  };

  const handleRunFxReval = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ net_fx_impact_usd: number }>('/api/accounting/fx/revalue', {
        method: 'POST',
        body: JSON.stringify({ as_of_date: revalDate, fx_regime: revalRegime }),
      });
      setNotice(`IAS 21 FX Revaluation completed (Net Impact: ${fmtUsd(res.net_fx_impact_usd)}).`);
      notifyWorkspaceMutated(['accounting_gl'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'FX Revaluation failed.');
    }
  };

  const handleCloseFiscalYear = async () => {
    if (!window.confirm(`Close Fiscal Year ${closeYear} and transfer P&L to Retained Earnings?`)) return;
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ retained_earnings_net_usd: number }>(
        `/api/accounting/fiscal-years/${encodeURIComponent(closeYear)}/close`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: `Audited FY${closeYear} year-end closing` }),
        },
      );
      setNotice(`FY${closeYear} closed cleanly. Net transferred to Retained Earnings: ${fmtUsd(res.retained_earnings_net_usd)}.`);
      notifyWorkspaceMutated(['accounting_gl', 'invoices'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Fiscal year close failed.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-700/60 bg-slate-900/70 p-5">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold text-white">
            <BookOpen className="h-5 w-5 text-sky-400" />
            General Ledger & Statutory Accounting (IFRS / IAS)
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Double-entry GL, Chart of Accounts, IAS 1 Balance Sheet & Income Statement, IAS 7 Cash Flows, VAT/WHT, IAS 21 FX Revaluation & Year-End Close.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh Ledger
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            ['statements', 'Statutory Statements (IAS 1 / IAS 7)', TrendingUp],
            ['trial-balance', 'Trial Balance', Scale],
            ['journals', 'Journal Entries & Reversals', FileSpreadsheet],
            ['coa', 'Chart of Accounts', Building2],
            ['controls', 'Tax, FX Revaluation & Year-End Close', Landmark],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setSubTab(id)}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
              subTab === id
                ? 'bg-sky-600 text-white shadow'
                : 'border border-slate-700/70 bg-slate-900/50 text-slate-300 hover:bg-slate-800/70'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </div>

      {subTab === 'statements' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-2">
            <h3 className="text-sm font-bold text-white">Income Statement (IAS 1)</h3>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Total Revenue</span>
              <span className="font-mono text-emerald-300">{fmtUsd(income?.total_revenue_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Cost of Services</span>
              <span className="font-mono text-amber-300">{fmtUsd(income?.total_cost_of_services_usd)}</span>
            </div>
            <div className="flex justify-between text-xs font-semibold text-white border-t border-slate-700/60 pt-2">
              <span>Gross Profit</span>
              <span className="font-mono">{fmtUsd(income?.gross_profit_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Operating & Other Expenses</span>
              <span className="font-mono text-rose-300">{fmtUsd(income?.total_operating_expenses_usd)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold text-sky-300 border-t border-slate-700/60 pt-2">
              <span>Net Income</span>
              <span className="font-mono">{fmtUsd(income?.net_income_usd)}</span>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white">Balance Sheet (IAS 1)</h3>
              {bs?.balanced && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" /> Balanced
                </span>
              )}
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Total Assets</span>
              <span className="font-mono text-sky-300">{fmtUsd(bs?.total_assets_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Total Liabilities</span>
              <span className="font-mono text-amber-300">{fmtUsd(bs?.total_liabilities_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Total Equity (incl. Current Year Net)</span>
              <span className="font-mono text-emerald-300">{fmtUsd(bs?.total_equity_usd)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold text-white border-t border-slate-700/60 pt-2">
              <span>Liabilities + Equity</span>
              <span className="font-mono">{fmtUsd(bs?.total_liabilities_and_equity_usd)}</span>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-2">
            <h3 className="text-sm font-bold text-white">Cash Flow Statement (IAS 7)</h3>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Opening Cash & Wallets</span>
              <span className="font-mono">{fmtUsd(cf?.opening_cash_and_equivalents_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Operating Activities</span>
              <span className="font-mono">{fmtUsd(cf?.operating_cash_flow_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Investing Activities</span>
              <span className="font-mono">{fmtUsd(cf?.investing_cash_flow_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Financing Activities</span>
              <span className="font-mono">{fmtUsd(cf?.financing_cash_flow_usd)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold text-emerald-300 border-t border-slate-700/60 pt-2">
              <span>Closing Cash & Equivalents</span>
              <span className="font-mono">{fmtUsd(cf?.closing_cash_and_equivalents_usd)}</span>
            </div>
          </div>

          {aging && (
            <div className="lg:col-span-3 rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4">
              <h3 className="mb-3 text-sm font-bold text-white">AR & AP Aging Schedule (As of {aging.as_of_date})</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2">Sub-Ledger</th>
                      <th className="py-2 text-right">Current</th>
                      <th className="py-2 text-right">1–30 Days</th>
                      <th className="py-2 text-right">31–60 Days</th>
                      <th className="py-2 text-right">61–90 Days</th>
                      <th className="py-2 text-right">90+ Days</th>
                      <th className="py-2 text-right">Total Open</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {[
                      ['Accounts Receivable (AR)', aging.accounts_receivable],
                      ['Accounts Payable (AP)', aging.accounts_payable],
                    ].map(([title, sec]) => {
                      const s = sec as AgingSection;
                      return (
                        <tr key={String(title)}>
                          <td className="py-2 font-semibold text-white">{String(title)}</td>
                          <td className="py-2 text-right font-mono">{fmtUsd(s.buckets.current)}</td>
                          <td className="py-2 text-right font-mono">{fmtUsd(s.buckets.days_1_30)}</td>
                          <td className="py-2 text-right font-mono">{fmtUsd(s.buckets.days_31_60)}</td>
                          <td className="py-2 text-right font-mono">{fmtUsd(s.buckets.days_61_90)}</td>
                          <td className="py-2 text-right font-mono text-rose-300">{fmtUsd(s.buckets.days_90_plus)}</td>
                          <td className="py-2 text-right font-mono font-bold text-sky-300">{fmtUsd(s.total_open_usd)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {subTab === 'trial-balance' && (
        <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-sm font-bold text-white">Trial Balance (As of {tb?.as_of_date ?? '2026-12-31'})</h3>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${tb?.balanced ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'}`}>
              {tb?.balanced ? 'BALANCED (Dr = Cr)' : 'OUT OF BALANCE'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-slate-300">
              <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2">Code</th>
                  <th className="py-2">Account</th>
                  <th className="py-2">Type</th>
                  <th className="py-2 text-right">Period Debit</th>
                  <th className="py-2 text-right">Period Credit</th>
                  <th className="py-2 text-right">Closing Debit</th>
                  <th className="py-2 text-right">Closing Credit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {(tb?.lines ?? []).map((ln) => (
                  <tr key={ln.account_code}>
                    <td className="py-2 font-mono text-sky-300">{ln.account_code}</td>
                    <td className="py-2 text-white">{ln.account_name}</td>
                    <td className="py-2 uppercase text-slate-400">{ln.account_type}</td>
                    <td className="py-2 text-right font-mono">{fmtUsd(ln.period_debit_usd)}</td>
                    <td className="py-2 text-right font-mono">{fmtUsd(ln.period_credit_usd)}</td>
                    <td className="py-2 text-right font-mono">{fmtUsd(ln.closing_debit_usd)}</td>
                    <td className="py-2 text-right font-mono">{fmtUsd(ln.closing_credit_usd)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-slate-600 font-bold text-white">
                <tr>
                  <td colSpan={3} className="py-2">TOTAL</td>
                  <td className="py-2 text-right font-mono">{fmtUsd(tb?.total_debit_usd)}</td>
                  <td className="py-2 text-right font-mono">{fmtUsd(tb?.total_credit_usd)}</td>
                  <td className="py-2 text-right font-mono">{fmtUsd(tb?.closing_debit_total_usd)}</td>
                  <td className="py-2 text-right font-mono">{fmtUsd(tb?.closing_credit_total_usd)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {subTab === 'journals' && (
        <div className="space-y-4">
          <form onSubmit={(e) => void handlePostManualJournal(e)} className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-3">
            <h3 className="flex items-center gap-1.5 text-sm font-bold text-white">
              <Plus className="h-4 w-4 text-sky-400" /> Post Balanced Manual Journal Entry
            </h3>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-5">
              <input type="date" value={jeDate} onChange={(e) => setJeDate(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white" />
              <select value={jeDebitAcct} onChange={(e) => setJeDebitAcct(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white">
                {accounts.map((a) => (
                  <option key={a.code} value={a.code}>Dr {a.code} — {a.name}</option>
                ))}
              </select>
              <select value={jeCreditAcct} onChange={(e) => setJeCreditAcct(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white">
                {accounts.map((a) => (
                  <option key={a.code} value={a.code}>Cr {a.code} — {a.name}</option>
                ))}
              </select>
              <input type="number" step="0.01" min="0.01" placeholder="Amount (USD)" value={jeAmount} onChange={(e) => setJeAmount(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white" />
              <button type="submit" className="rounded-xl bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500">
                Post Balanced Entry
              </button>
            </div>
            <input type="text" placeholder="Journal description / narration..." value={jeDesc} onChange={(e) => setJeDesc(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white" />
          </form>

          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 overflow-x-auto">
            <h3 className="mb-3 text-sm font-bold text-white">Posted General Ledger Journals ({journals.length})</h3>
            <table className="w-full text-left text-xs text-slate-300">
              <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2">Entry No</th>
                  <th className="py-2">Date</th>
                  <th className="py-2">Type</th>
                  <th className="py-2">Description</th>
                  <th className="py-2 text-right">Debit = Credit</th>
                  <th className="py-2">Status</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {journals.map((je) => (
                  <tr key={je.id}>
                    <td className="py-2 font-mono text-sky-300">{je.entry_no}</td>
                    <td className="py-2">{je.entry_date}</td>
                    <td className="py-2 uppercase text-slate-400">{je.entry_type}</td>
                    <td className="py-2 text-white">{je.description}</td>
                    <td className="py-2 text-right font-mono">{fmtUsd(je.total_debit_usd)}</td>
                    <td className="py-2">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${je.status === 'posted' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}`}>
                        {je.status}
                      </span>
                    </td>
                    <td className="py-2 text-right">
                      {je.status === 'posted' && (
                        <button
                          type="button"
                          onClick={() => void handleReverseJournal(je.id, je.entry_no)}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200 hover:bg-amber-500/20"
                        >
                          <RotateCcw className="h-3 w-3" /> Reverse
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subTab === 'coa' && (
        <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 overflow-x-auto">
          <h3 className="mb-3 text-sm font-bold text-white">Chart of Accounts ({accounts.length})</h3>
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
              <tr>
                <th className="py-2">Code</th>
                <th className="py-2">Name (EN)</th>
                <th className="py-2">Name (AR)</th>
                <th className="py-2">Type</th>
                <th className="py-2">Normal</th>
                <th className="py-2">Cash Flow</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {accounts.map((a) => (
                <tr key={a.code}>
                  <td className="py-2 font-mono text-sky-300">{a.code}</td>
                  <td className="py-2 text-white">{a.name}</td>
                  <td className="py-2 text-slate-400">{a.name_ar ?? '—'}</td>
                  <td className="py-2 uppercase">{a.account_type}</td>
                  <td className="py-2 uppercase">{a.normal_balance}</td>
                  <td className="py-2 uppercase text-slate-400">{a.cash_flow_category}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {subTab === 'controls' && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-2">
            <h3 className="text-sm font-bold text-white">VAT & Withholding Tax Summary</h3>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Output VAT Payable (2100)</span>
              <span className="font-mono">{fmtUsd(tax?.output_vat_payable_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Input VAT Receivable (1200)</span>
              <span className="font-mono">{fmtUsd(tax?.input_vat_receivable_usd)}</span>
            </div>
            <div className="flex justify-between text-xs text-slate-300">
              <span>Withholding Tax Payable (2110)</span>
              <span className="font-mono">{fmtUsd(tax?.withholding_tax_payable_usd)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold text-amber-300 border-t border-slate-700/60 pt-2">
              <span>Total Tax Liability</span>
              <span className="font-mono">{fmtUsd(tax?.total_tax_liability_usd)}</span>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-3">
            <h3 className="text-sm font-bold text-white">IAS 21 FX Revaluation</h3>
            <input type="date" value={revalDate} onChange={(e) => setRevalDate(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white" />
            <select value={revalRegime} onChange={(e) => setRevalRegime(e.target.value as 'STANDARD' | 'SANAA' | 'ADEN')} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white">
              <option value="ADEN">YER — ADEN Regime</option>
              <option value="SANAA">YER — SANAA Regime</option>
              <option value="STANDARD">STANDARD Regime</option>
            </select>
            <button type="button" onClick={() => void handleRunFxReval()} className="w-full rounded-xl bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500">
              Run IAS 21 Revaluation
            </button>
          </div>

          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-3">
            <h3 className="flex items-center gap-1.5 text-sm font-bold text-white">
              <Lock className="h-4 w-4 text-amber-400" /> Fiscal Year-End Close
            </h3>
            <input type="text" value={closeYear} onChange={(e) => setCloseYear(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white" />
            <button type="button" onClick={() => void handleCloseFiscalYear()} className="w-full rounded-xl bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-500">
              Close Fiscal Year & Roll P&amp;L to 3100
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
