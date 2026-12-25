import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  BookOpen,
  Building2,
  CheckCircle2,
  Download,
  Droplets,
  FileSpreadsheet,
  FileText,
  Landmark,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  ShieldCheck,
  Trash2,
  TrendingUp,
  Unlock,
  Users,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { notifyWorkspaceMutated, subscribeWorkspaceSync } from '../utils/workspaceSync';
import {
  AccountingPartyType,
  AgingBuckets,
  ManualJournalDraftLine,
  buildReportExportUrl,
  buildStatementExportUrl,
  formatPct,
  formatUsd,
  validateManualJournalBalance,
} from '../utils/accountingFormat';
import type { PartyStatementResponse } from './PartnerStatementCard';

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
  party_type?: string | null;
  party_id?: string | null;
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

interface SubledgerPartyRow {
  party_id: string;
  party_type: AccountingPartyType;
  party_code: string;
  party_name: string;
  currency: string;
  opening_balance: number;
  total_debit: number;
  total_credit: number;
  closing_balance: number;
  advances_balance: number;
  retentions_balance: number;
  overdue_amount: number;
  aging: AgingBuckets;
  entry_count: number;
}

interface SubledgerSummaryResponse {
  party_type: AccountingPartyType;
  control_account_code: string;
  normal_balance: 'debit' | 'credit';
  as_of_date: string;
  items: SubledgerPartyRow[];
  totals: {
    party_count: number;
    total_debit: number;
    total_credit: number;
    closing_balance: number;
    overdue_amount: number;
    advances_balance: number;
    gl_control_balance: number;
    reconciled: boolean;
  };
}

interface ControlCheckItem {
  control_account_code: string;
  party_type: string;
  gl_balance: number;
  subledger_total: number;
  variance: number;
  matched: boolean;
  active_party_count: number;
}

interface ReconciliationResponse {
  as_of_date: string;
  all_reconciled: boolean;
  client_ar: ControlCheckItem;
  subcontractor_ap: ControlCheckItem;
  water_source_ap: ControlCheckItem;
  subcontractor_advances: ControlCheckItem;
  trial_balance: {
    total_debit_usd: number;
    total_credit_usd: number;
    variance: number;
    balanced: boolean;
  };
  kpis: {
    total_ar_usd: number;
    total_ap_usd: number;
    subcontractor_ap_usd: number;
    water_source_ap_usd: number;
    subcontractor_advances_usd: number;
    net_cash_usd: number;
    total_revenue_usd: number;
    total_cogs_usd: number;
    gross_margin_usd: number;
    gross_margin_pct: number;
    net_income_usd: number;
  };
}

interface TrialBalanceReport {
  as_of_date: string;
  lines: Array<{
    account_code: string;
    account_name: string;
    account_name_ar?: string | null;
    account_type: string;
    period_debit_usd: number;
    period_credit_usd: number;
    closing_debit_usd: number;
    closing_credit_usd: number;
  }>;
  total_debit_usd: number;
  total_credit_usd: number;
  closing_debit_total_usd: number;
  closing_credit_total_usd: number;
  balanced: boolean;
}

interface ClientMarginRow {
  client_id: string;
  client_code: string;
  client_name: string;
  revenue_usd: number;
  direct_cost_usd: number;
  gross_margin_usd: number;
  gross_margin_pct: number;
}

interface IncomeStatementReport {
  period_start: string;
  period_end: string;
  total_revenue_usd: number;
  total_cost_of_services_usd: number;
  gross_profit_usd: number;
  gross_margin_pct?: number;
  total_operating_expenses_usd: number;
  net_income_usd: number;
  revenue: Array<{ account_code: string; account_name: string; account_name_ar?: string | null; amount_usd: number }>;
  cost_of_services: Array<{ account_code: string; account_name: string; account_name_ar?: string | null; amount_usd: number }>;
  operating_and_other_expenses: Array<{ account_code: string; account_name: string; account_name_ar?: string | null; amount_usd: number }>;
  client_margins?: ClientMarginRow[];
}

interface BalanceSheetReport {
  as_of_date: string;
  total_assets_usd: number;
  total_liabilities_usd: number;
  total_equity_usd: number;
  total_liabilities_and_equity_usd: number;
  balanced: boolean;
  assets: Array<{ account_code: string; account_name: string; account_name_ar?: string | null; balance_usd: number }>;
  liabilities: Array<{ account_code: string; account_name: string; account_name_ar?: string | null; balance_usd: number }>;
  equity: Array<{ account_code: string; account_name: string; account_name_ar?: string | null; balance_usd: number }>;
}

interface CashFlowReport {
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

interface PeriodLockRow {
  period_yyyy_mm: string;
  status: string;
  closed_by?: string | null;
  closed_at?: string | null;
  notes?: string | null;
}

interface AccountingHubProps {
  authToken?: string | null;
}

type HubTab = 'overview' | 'clients-ar' | 'payables-ap' | 'journals' | 'statements';
type ModalKind =
  | null
  | { kind: 'receipt'; partyId?: string }
  | { kind: 'payout'; partyType: 'subcontractor' | 'water_source'; partyId?: string; direction: 'payout' | 'advance' | 'advance_offset'; suggestedAmount?: number }
  | { kind: 'note'; partyType: AccountingPartyType; partyId?: string; noteType: 'credit_note' | 'debit_note' }
  | { kind: 'ws_charge'; sourceId?: string };

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export const AccountingHub: React.FC<AccountingHubProps> = ({ authToken }) => {
  const { t, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<HubTab>('overview');
  const [apSubView, setApSubView] = useState<'subcontractor' | 'water_source'>('subcontractor');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Core datasets
  const [accounts, setAccounts] = useState<GLAccount[]>([]);
  const [journals, setJournals] = useState<GLJournalEntry[]>([]);
  const [recon, setRecon] = useState<ReconciliationResponse | null>(null);
  const [clientsSub, setClientsSub] = useState<SubledgerSummaryResponse | null>(null);
  const [subsSub, setSubsSub] = useState<SubledgerSummaryResponse | null>(null);
  const [wsSub, setWsSub] = useState<SubledgerSummaryResponse | null>(null);
  const [tb, setTb] = useState<TrialBalanceReport | null>(null);
  const [income, setIncome] = useState<IncomeStatementReport | null>(null);
  const [bs, setBs] = useState<BalanceSheetReport | null>(null);
  const [cf, setCf] = useState<CashFlowReport | null>(null);
  const [tax, setTax] = useState<TaxSummaryReport | null>(null);
  const [periodLocks, setPeriodLocks] = useState<PeriodLockRow[]>([]);

  // Search & Journal filters
  const [arSearch, setArSearch] = useState('');
  const [apSearch, setApSearch] = useState('');
  const [jFilterAcct, setJFilterAcct] = useState('');
  const [jFilterPartyType, setJFilterPartyType] = useState('');
  const [jFilterDateFrom, setJFilterDateFrom] = useState('');
  const [jFilterDateTo, setJFilterDateTo] = useState('');
  const [expandedJeId, setExpandedJeId] = useState<string | null>(null);

  // Manual Journal Composer (multi-line with live DR == CR validation)
  const [jeDate, setJeDate] = useState(todayIso());
  const [jeDesc, setJeDesc] = useState('');
  const [jeLines, setJeLines] = useState<ManualJournalDraftLine[]>([
    { account_code: '1100', description: '', party_type: '', party_id: '', debit_usd: '', credit_usd: '' },
    { account_code: '4100', description: '', party_type: '', party_id: '', debit_usd: '', credit_usd: '' },
  ]);

  // Statement of Account Drawer
  const [stmtTarget, setStmtTarget] = useState<{ partyType: AccountingPartyType; partyId: string } | null>(null);
  const [stmtData, setStmtData] = useState<PartyStatementResponse | null>(null);
  const [stmtDateFrom, setStmtDateFrom] = useState('');
  const [stmtDateTo, setStmtDateTo] = useState('');
  const [stmtLoading, setStmtLoading] = useState(false);

  // Action Modals
  const [modal, setModal] = useState<ModalKind>(null);
  const [mPartyId, setMPartyId] = useState('');
  const [mPartyType, setMPartyType] = useState<AccountingPartyType>('client');
  const [mDirection, setMDirection] = useState<'receipt' | 'payout' | 'advance' | 'advance_offset'>('receipt');
  const [mNoteType, setMNoteType] = useState<'credit_note' | 'debit_note'>('credit_note');
  const [mAmount, setMAmount] = useState('');
  const [mDate, setMDate] = useState(todayIso());
  const [mMethod, setMMethod] = useState('BANK_TRANSFER');
  const [mBankRef, setMBankRef] = useState('');
  const [mReason, setMReason] = useState('');
  const [mVolM3, setMVolM3] = useState('');
  const [mRateM3, setMRateM3] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Period Close / FX / FY Close
  const [lockPeriodMonth, setLockPeriodMonth] = useState(todayIso().slice(0, 7));
  const [lockNotes, setLockNotes] = useState('');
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

  const loadJournals = useCallback(async () => {
    const qs = new URLSearchParams({ limit: '100' });
    if (jFilterAcct) qs.set('account_code', jFilterAcct);
    if (jFilterPartyType) qs.set('party_type', jFilterPartyType);
    if (jFilterDateFrom) qs.set('date_from', jFilterDateFrom);
    if (jFilterDateTo) qs.set('date_to', jFilterDateTo);
    const res = await apiFetch<{ journals: GLJournalEntry[] }>(`/api/accounting/journals?${qs.toString()}`);
    setJournals(res.journals ?? []);
  }, [apiFetch, jFilterAcct, jFilterPartyType, jFilterDateFrom, jFilterDateTo]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [coaRes, reconRes, clRes, subRes, wsRes, tbRes, isRes, bsRes, cfRes, taxRes, plRes] = await Promise.all([
        apiFetch<{ accounts: GLAccount[] }>('/api/accounting/coa'),
        apiFetch<ReconciliationResponse>('/api/accounting/reconciliation?as_of_date=2026-12-31'),
        apiFetch<SubledgerSummaryResponse>('/api/accounting/subledgers/client?as_of_date=2026-12-31'),
        apiFetch<SubledgerSummaryResponse>('/api/accounting/subledgers/subcontractor?as_of_date=2026-12-31'),
        apiFetch<SubledgerSummaryResponse>('/api/accounting/subledgers/water_source?as_of_date=2026-12-31'),
        apiFetch<TrialBalanceReport>('/api/accounting/reports/trial-balance?as_of_date=2026-12-31'),
        apiFetch<IncomeStatementReport>('/api/accounting/reports/income-statement?period_start=2026-01-01&period_end=2026-12-31'),
        apiFetch<BalanceSheetReport>('/api/accounting/reports/balance-sheet?as_of_date=2026-12-31'),
        apiFetch<CashFlowReport>('/api/accounting/statements/cash-flow?period_start=2026-01-01&period_end=2026-12-31'),
        apiFetch<TaxSummaryReport>('/api/accounting/tax/summary?period_start=2026-01-01&period_end=2026-12-31'),
        apiFetch<{ items?: PeriodLockRow[]; locks?: PeriodLockRow[] }>('/api/workbooks/period-locks').catch(
          (): { items?: PeriodLockRow[]; locks?: PeriodLockRow[] } => ({ items: [], locks: [] }),
        ),
      ]);
      setAccounts(coaRes.accounts ?? []);
      setRecon(reconRes);
      setClientsSub(clRes);
      setSubsSub(subRes);
      setWsSub(wsRes);
      setTb(tbRes);
      setIncome(isRes);
      setBs(bsRes);
      setCf(cfRes);
      setTax(taxRes);
      setPeriodLocks(plRes.items ?? plRes.locks ?? []);
      await loadJournals();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load General Ledger data.');
    } finally {
      setLoading(false);
    }
  }, [apiFetch, loadJournals]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    return subscribeWorkspaceSync((ev) => {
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
  }, [loadAll]);

  const loadStatementDrawer = useCallback(
    async (pt: AccountingPartyType, pid: string, df?: string, dt?: string) => {
      setStmtLoading(true);
      try {
        const qs = new URLSearchParams();
        if (df) qs.set('date_from', df);
        if (dt) qs.set('date_to', dt);
        const res = await apiFetch<PartyStatementResponse>(
          `/api/accounting/subledgers/${encodeURIComponent(pt)}/${encodeURIComponent(pid)}/statement${qs.toString() ? `?${qs.toString()}` : ''}`,
        );
        setStmtData(res);
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : 'Failed to load Statement of Account.');
      } finally {
        setStmtLoading(false);
      }
    },
    [apiFetch],
  );

  const openStatement = (partyType: AccountingPartyType, partyId: string) => {
    setStmtTarget({ partyType, partyId });
    setStmtDateFrom('');
    setStmtDateTo('');
    void loadStatementDrawer(partyType, partyId);
  };

  const openModal = (spec: NonNullable<ModalKind>) => {
    setError(null);
    setNotice(null);
    setMAmount('');
    setMDate(todayIso());
    setMMethod('BANK_TRANSFER');
    setMBankRef('');
    setMReason('');
    setMVolM3('');
    setMRateM3('');
    if (spec.kind === 'receipt') {
      setMPartyType('client');
      setMDirection('receipt');
      setMPartyId(spec.partyId ?? clientsSub?.items[0]?.party_id ?? '');
    } else if (spec.kind === 'payout') {
      setMPartyType(spec.partyType);
      setMDirection(spec.direction);
      const list = spec.partyType === 'subcontractor' ? subsSub?.items : wsSub?.items;
      setMPartyId(spec.partyId ?? list?.[0]?.party_id ?? '');
      if (spec.suggestedAmount && spec.suggestedAmount > 0) {
        setMAmount(spec.suggestedAmount.toFixed(2));
      }
    } else if (spec.kind === 'note') {
      setMPartyType(spec.partyType);
      setMNoteType(spec.noteType);
      const list =
        spec.partyType === 'client'
          ? clientsSub?.items
          : spec.partyType === 'subcontractor'
            ? subsSub?.items
            : wsSub?.items;
      setMPartyId(spec.partyId ?? list?.[0]?.party_id ?? '');
    } else if (spec.kind === 'ws_charge') {
      setMPartyType('water_source');
      setMPartyId(spec.sourceId ?? wsSub?.items[0]?.party_id ?? '');
    }
    setModal(spec);
  };

  const handleModalSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!modal) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const idemKey = `acct-${modal.kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (modal.kind === 'receipt' || modal.kind === 'payout') {
        const amt = Number(mAmount);
        if (!mPartyId || !Number.isFinite(amt) || amt <= 0) {
          throw new Error('Select a party and enter a positive USD amount.');
        }
        await apiFetch('/api/accounting/payments', {
          method: 'POST',
          headers: { 'Idempotency-Key': idemKey },
          body: JSON.stringify({
            direction: mDirection,
            party_type: mPartyType,
            party_id: mPartyId,
            amount_usd: amt,
            payment_date: mDate,
            payment_method: mMethod,
            bank_reference: mBankRef.trim() || undefined,
            notes: mReason.trim() || undefined,
          }),
        });
        setNotice(`Posted ${mDirection.replace('_', ' ')} (${formatUsd(amt, locale)}) to General Ledger & Sub-Ledger.`);
      } else if (modal.kind === 'note') {
        const amt = Number(mAmount);
        if (!mPartyId || !Number.isFinite(amt) || amt <= 0 || mReason.trim().length < 3) {
          throw new Error('Select a party, enter a positive USD amount, and provide an audit reason.');
        }
        await apiFetch('/api/accounting/credit-debit-notes', {
          method: 'POST',
          headers: { 'Idempotency-Key': idemKey },
          body: JSON.stringify({
            note_type: mNoteType,
            party_type: mPartyType,
            party_id: mPartyId,
            amount_usd: amt,
            reason: mReason.trim(),
            entry_date: mDate,
          }),
        });
        setNotice(`Posted ${mNoteType === 'credit_note' ? 'Credit Note' : 'Debit Note'} (${formatUsd(amt, locale)}) to GL.`);
      } else if (modal.kind === 'ws_charge') {
        const vol = Number(mVolM3);
        const rate = Number(mRateM3);
        const amt = Number(mAmount);
        if (!mPartyId || ((!Number.isFinite(amt) || amt <= 0) && (!Number.isFinite(vol) || vol <= 0))) {
          throw new Error('Select a Water Source and provide either USD amount or volume (m³) × rate.');
        }
        await apiFetch('/api/accounting/water-source-charges', {
          method: 'POST',
          headers: { 'Idempotency-Key': idemKey },
          body: JSON.stringify({
            source_id: mPartyId,
            entry_date: mDate,
            volume_m3: Number.isFinite(vol) && vol > 0 ? vol : undefined,
            rate_per_m3_usd: Number.isFinite(rate) && rate >= 0 ? rate : undefined,
            amount_usd: Number.isFinite(amt) && amt > 0 ? amt : undefined,
            description: mReason.trim() || undefined,
          }),
        });
        setNotice('Water Source m³ accrual posted (DR 5110 / CR 2110).');
      }
      setModal(null);
      notifyWorkspaceMutated(['accounting_gl', 'invoices', 'deliveries'], 'AccountingHub');
      await loadAll();
      if (stmtTarget) {
        void loadStatementDrawer(stmtTarget.partyType, stmtTarget.partyId, stmtDateFrom || undefined, stmtDateTo || undefined);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Accounting transaction failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const manualValidation = useMemo(() => validateManualJournalBalance(jeLines), [jeLines]);

  const handlePostManualJournal = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!jeDesc.trim() || !manualValidation.balanced) {
      setError('Manual journal must have a description and strictly balanced Debit = Credit lines.');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const payloadLines = jeLines
        .filter((l) => Number(l.debit_usd || 0) > 0 || Number(l.credit_usd || 0) > 0)
        .map((l) => ({
          account_code: l.account_code,
          description: l.description?.trim() || jeDesc.trim(),
          party_type: l.party_type || undefined,
          party_id: l.party_id?.trim() || undefined,
          debit_usd: Number(l.debit_usd || 0),
          credit_usd: Number(l.credit_usd || 0),
        }));
      await apiFetch('/api/accounting/journals', {
        method: 'POST',
        headers: { 'Idempotency-Key': `je-man-${Date.now()}` },
        body: JSON.stringify({
          entry_date: jeDate,
          description: jeDesc.trim(),
          entry_type: 'manual',
          lines: payloadLines,
        }),
      });
      setJeDesc('');
      setJeLines([
        { account_code: '1100', description: '', party_type: '', party_id: '', debit_usd: '', credit_usd: '' },
        { account_code: '4100', description: '', party_type: '', party_id: '', debit_usd: '', credit_usd: '' },
      ]);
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
        headers: { 'Idempotency-Key': `rev-${journalId}-${Date.now()}` },
        body: JSON.stringify({ reason: reason.trim() }),
      });
      setNotice(`Immutable contra-entry reversal posted for ${entryNo}.`);
      notifyWorkspaceMutated(['accounting_gl', 'invoices'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to reverse journal.');
    }
  };

  const handlePeriodLockToggle = async (period: string, action: 'close' | 'reopen') => {
    setError(null);
    setNotice(null);
    try {
      const reason =
        action === 'reopen'
          ? window.prompt(`Super-admin audit reason to reopen ${period}:`) ?? ''
          : lockNotes.trim() || `Month-end accounting close for ${period}`;
      if (action === 'reopen' && reason.trim().length < 5) return;
      await apiFetch(`/api/workbooks/period-locks/${encodeURIComponent(period)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ notes: reason, reason }),
      });
      setNotice(`Accounting period ${period} ${action === 'close' ? 'CLOSED (locked)' : 'REOPENED'}.`);
      notifyWorkspaceMutated(['accounting_gl'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : `Failed to ${action} period ${period}.`);
    }
  };

  const handleRunFxReval = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ net_fx_impact_usd: number }>('/api/accounting/fx/revalue', {
        method: 'POST',
        headers: { 'Idempotency-Key': `fx-${revalDate}-${revalRegime}-${Date.now()}` },
        body: JSON.stringify({ as_of_date: revalDate, fx_regime: revalRegime }),
      });
      setNotice(`IAS 21 FX Revaluation completed (Net Impact: ${formatUsd(res.net_fx_impact_usd, locale)}).`);
      notifyWorkspaceMutated(['accounting_gl'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'FX Revaluation failed.');
    }
  };

  const handleCloseFiscalYear = async () => {
    if (!window.confirm(`Close Fiscal Year ${closeYear} and roll P&L into Retained Earnings (3100)?`)) return;
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ retained_earnings_net_usd: number }>(
        `/api/accounting/fiscal-years/${encodeURIComponent(closeYear)}/close`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': `fy-close-${closeYear}-${Date.now()}` },
          body: JSON.stringify({ reason: `Audited FY${closeYear} year-end closing` }),
        },
      );
      setNotice(`FY${closeYear} closed cleanly. Net transferred to Retained Earnings: ${formatUsd(res.retained_earnings_net_usd, locale)}.`);
      notifyWorkspaceMutated(['accounting_gl', 'invoices'], 'AccountingHub');
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Fiscal year close failed.');
    }
  };

  const filteredClients = useMemo(() => {
    const q = arSearch.trim().toLowerCase();
    const list = clientsSub?.items ?? [];
    if (!q) return list;
    return list.filter((p) => p.party_name.toLowerCase().includes(q) || p.party_code.toLowerCase().includes(q));
  }, [clientsSub, arSearch]);

  const activeApList = useMemo(() => {
    const q = apSearch.trim().toLowerCase();
    const list = apSubView === 'subcontractor' ? subsSub?.items ?? [] : wsSub?.items ?? [];
    if (!q) return list;
    return list.filter((p) => p.party_name.toLowerCase().includes(q) || p.party_code.toLowerCase().includes(q));
  }, [apSubView, subsSub, wsSub, apSearch]);

  const modalPartyOptions = useMemo(() => {
    if (mPartyType === 'client') return clientsSub?.items ?? [];
    if (mPartyType === 'subcontractor') return subsSub?.items ?? [];
    return wsSub?.items ?? [];
  }, [mPartyType, clientsSub, subsSub, wsSub]);

  const accountLabel = (a: GLAccount) =>
    locale === 'ar' && a.name_ar ? `${a.code} — ${a.name_ar}` : `${a.code} — ${a.name}`;

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-700/60 bg-slate-900/70 p-5">
        <div className="text-start">
          <h2 className="flex items-center gap-2 text-lg font-bold text-white">
            <BookOpen className="h-5 w-5 text-sky-400" />
            {t('acct.title')}
          </h2>
          <p className="mt-1 text-xs text-slate-400">{t('acct.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {recon && (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold border ${
                recon.all_reconciled
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
              }`}
            >
              {recon.all_reconciled ? <ShieldCheck className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
              {recon.all_reconciled ? t('acct.recon.matched') : t('acct.recon.mismatch')}
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('acct.refresh')}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="text-rose-300 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200 flex items-center justify-between">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-emerald-300 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 5 Main EN/AR RTL Navigation Tabs */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            ['overview', t('acct.tab.overview'), ShieldCheck],
            ['clients-ar', t('acct.tab.clientsAr'), Users],
            ['payables-ap', t('acct.tab.payablesAp'), Building2],
            ['journals', t('acct.tab.journals'), FileSpreadsheet],
            ['statements', t('acct.tab.statements'), TrendingUp],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveTab(id)}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
              activeTab === id
                ? 'bg-sky-600 text-white shadow'
                : 'border border-slate-700/70 bg-slate-900/50 text-slate-300 hover:bg-slate-800/70'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </div>

      {/* TAB 1: OVERVIEW & RECONCILIATION */}
      {activeTab === 'overview' && (
        <div className="space-y-5">
          {/* Top Executive KPI Cards */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/70 p-4 text-start">
              <div className="text-xs text-slate-400">{t('acct.kpi.totalAr')}</div>
              <div dir="ltr" className="mt-1.5 text-2xl font-bold font-mono text-sky-300 tabular-nums">
                {formatUsd(recon?.kpis.total_ar_usd, locale)}
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                {clientsSub?.totals.party_count ?? 0} clients · {t('acct.col.overdue')}:{' '}
                <span dir="ltr" className="font-mono text-amber-300">{formatUsd(clientsSub?.totals.overdue_amount, locale)}</span>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/70 p-4 text-start">
              <div className="text-xs text-slate-400">{t('acct.kpi.totalAp')}</div>
              <div dir="ltr" className="mt-1.5 text-2xl font-bold font-mono text-amber-300 tabular-nums">
                {formatUsd(recon?.kpis.total_ap_usd, locale)}
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                2100: <span dir="ltr" className="font-mono">{formatUsd(recon?.kpis.subcontractor_ap_usd, locale)}</span> · 2110:{' '}
                <span dir="ltr" className="font-mono">{formatUsd(recon?.kpis.water_source_ap_usd, locale)}</span>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/70 p-4 text-start">
              <div className="text-xs text-slate-400">{t('acct.kpi.netCash')}</div>
              <div dir="ltr" className="mt-1.5 text-2xl font-bold font-mono text-emerald-300 tabular-nums">
                {formatUsd(recon?.kpis.net_cash_usd, locale)}
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                {t('acct.kpi.advances')}:{' '}
                <span dir="ltr" className="font-mono text-sky-300">{formatUsd(recon?.kpis.subcontractor_advances_usd, locale)}</span>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/70 p-4 text-start">
              <div className="text-xs text-slate-400">{t('acct.kpi.grossMargin')}</div>
              <div dir="ltr" className="mt-1.5 text-2xl font-bold font-mono text-white tabular-nums">
                {formatUsd(recon?.kpis.gross_margin_usd, locale)}
              </div>
              <div className="mt-1 text-[11px] text-emerald-300">
                {formatPct(recon?.kpis.gross_margin_pct)} · {t('acct.kpi.netIncome')}:{' '}
                <span dir="ltr" className="font-mono">{formatUsd(recon?.kpis.net_income_usd, locale)}</span>
              </div>
            </div>
          </div>

          {/* Live GL <-> Sub-Ledger Control Reconciliation Matrix */}
          {recon && (
            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <Scale className="h-4 w-4 text-sky-400" />
                  GL ↔ Sub-Ledger Control Account Reconciliation (As of {recon.as_of_date})
                </h3>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    recon.all_reconciled ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                  }`}
                >
                  Trial Balance: {formatUsd(recon.trial_balance.total_debit_usd, locale)} DR ={' '}
                  {formatUsd(recon.trial_balance.total_credit_usd, locale)} CR
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-slate-300">
                  <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2 text-start">Control Account</th>
                      <th className="py-2 text-end">GL Balance</th>
                      <th className="py-2 text-end">Sub-Ledger Sum</th>
                      <th className="py-2 text-end">Variance</th>
                      <th className="py-2 text-center">{t('acct.col.status')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {[
                      ['1200 — Accounts Receivable (Clients)', recon.client_ar],
                      ['2100 — Accounts Payable (Subcontractors)', recon.subcontractor_ap],
                      ['2110 — Accounts Payable (Water Sources)', recon.water_source_ap],
                      ['1250 — Subcontractor Advances Receivable', recon.subcontractor_advances],
                    ].map(([label, item]) => {
                      const chk = item as ControlCheckItem;
                      return (
                        <tr key={String(label)}>
                          <td className="py-2.5 font-medium text-white text-start">{String(label)}</td>
                          <td dir="ltr" className="py-2.5 text-end font-mono tabular-nums">{formatUsd(chk.gl_balance, locale)}</td>
                          <td dir="ltr" className="py-2.5 text-end font-mono tabular-nums">{formatUsd(chk.subledger_total, locale)}</td>
                          <td dir="ltr" className={`py-2.5 text-end font-mono tabular-nums ${chk.matched ? 'text-emerald-300' : 'text-rose-300'}`}>
                            {formatUsd(chk.variance, locale)}
                          </td>
                          <td className="py-2.5 text-center">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                chk.matched ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                              }`}
                            >
                              {chk.matched ? <CheckCircle2 className="h-3 w-3" /> : <AlertTriangle className="h-3 w-3" />}
                              {chk.matched ? 'MATCHED' : 'VARIANCE'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Quick Financial Snapshot (Cash Flow + Tax) */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-2">
              <h3 className="text-sm font-bold text-white text-start">{t('acct.reports.cashFlow')}</h3>
              <div className="flex justify-between text-xs text-slate-300">
                <span>Operating Cash Flow</span>
                <span dir="ltr" className="font-mono">{formatUsd(cf?.operating_cash_flow_usd, locale)}</span>
              </div>
              <div className="flex justify-between text-xs text-slate-300">
                <span>Investing / Financing Cash Flow</span>
                <span dir="ltr" className="font-mono">
                  {formatUsd((cf?.investing_cash_flow_usd ?? 0) + (cf?.financing_cash_flow_usd ?? 0), locale)}
                </span>
              </div>
              <div className="flex justify-between text-sm font-bold text-emerald-300 border-t border-slate-700/60 pt-2">
                <span>Closing Cash &amp; Bank</span>
                <span dir="ltr" className="font-mono">{formatUsd(cf?.closing_cash_and_equivalents_usd, locale)}</span>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-4 space-y-2">
              <h3 className="text-sm font-bold text-white text-start">VAT &amp; Withholding Tax (2200 / 2210)</h3>
              <div className="flex justify-between text-xs text-slate-300">
                <span>Net VAT Payable (2200 − 1220)</span>
                <span dir="ltr" className="font-mono">{formatUsd(tax?.net_vat_payable_usd, locale)}</span>
              </div>
              <div className="flex justify-between text-xs text-slate-300">
                <span>Withholding Tax Payable (2210)</span>
                <span dir="ltr" className="font-mono">{formatUsd(tax?.withholding_tax_payable_usd, locale)}</span>
              </div>
              <div className="flex justify-between text-sm font-bold text-amber-300 border-t border-slate-700/60 pt-2">
                <span>Total Tax Liability</span>
                <span dir="ltr" className="font-mono">{formatUsd(tax?.total_tax_liability_usd, locale)}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: CLIENT ACCOUNTS (AR 1200) */}
      {activeTab === 'clients-ar' && (
        <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[220px] max-w-sm">
              <Search className="h-4 w-4 text-slate-400 absolute top-2.5 start-3" />
              <input
                type="text"
                value={arSearch}
                onChange={(e) => setArSearch(e.target.value)}
                placeholder={t('acct.searchPlaceholder')}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 ps-9 pe-3 py-2 text-xs text-white"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => openModal({ kind: 'receipt' })}
                className="rounded-xl bg-emerald-600 hover:bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-white"
              >
                {t('acct.action.recordReceipt')}
              </button>
              <button
                type="button"
                onClick={() => openModal({ kind: 'note', partyType: 'client', noteType: 'credit_note' })}
                className="rounded-xl border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 px-3.5 py-2 text-xs font-semibold text-sky-200"
              >
                {t('acct.action.creditDebitNote')}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-slate-300">
              <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2 text-start">{t('acct.col.party')}</th>
                  <th className="py-2 text-end">{t('acct.col.debit')}</th>
                  <th className="py-2 text-end">{t('acct.col.credit')}</th>
                  <th className="py-2 text-end">{t('acct.col.balance')}</th>
                  <th className="py-2 text-end">{t('acct.col.current')}</th>
                  <th className="py-2 text-end">{t('acct.col.d1_30')}</th>
                  <th className="py-2 text-end">{t('acct.col.d31_60')}</th>
                  <th className="py-2 text-end">{t('acct.col.d61_90')}</th>
                  <th className="py-2 text-end">{t('acct.col.d90p')}</th>
                  <th className="py-2 text-end">{t('acct.col.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {filteredClients.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="py-6 text-center text-slate-500">
                      {t('acct.statement.empty')}
                    </td>
                  </tr>
                ) : (
                  filteredClients.map((p) => (
                    <tr key={p.party_id} className="hover:bg-slate-800/40">
                      <td className="py-2.5 text-start">
                        <div className="font-semibold text-white">{p.party_name}</div>
                        <div dir="ltr" className="text-[10px] font-mono text-slate-400">{p.party_code}</div>
                      </td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-sky-300">{formatUsd(p.total_debit, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-emerald-300">{formatUsd(p.total_credit, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono font-bold text-white">{formatUsd(p.closing_balance, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(p.aging.current, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(p.aging['1_30'], locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(p.aging['31_60'], locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-amber-300">{formatUsd(p.aging['61_90'], locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-rose-300">{formatUsd(p.aging['90_plus'], locale)}</td>
                      <td className="py-2.5 text-end whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openStatement('client', p.party_id)}
                            className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25"
                          >
                            {t('acct.action.statement')}
                          </button>
                          <button
                            type="button"
                            onClick={() => openModal({ kind: 'receipt', partyId: p.party_id })}
                            className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25"
                          >
                            + $
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {clientsSub && (
                <tfoot className="border-t border-slate-600 font-bold text-white">
                  <tr>
                    <td className="py-2.5 text-start">TOTAL AR (GL 1200)</td>
                    <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(clientsSub.totals.total_debit, locale)}</td>
                    <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(clientsSub.totals.total_credit, locale)}</td>
                    <td dir="ltr" className="py-2.5 text-end font-mono text-sky-300">{formatUsd(clientsSub.totals.closing_balance, locale)}</td>
                    <td colSpan={6} />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: SUBCONTRACTOR & WATER SOURCE ACCOUNTS (AP 2100 & 2110) */}
      {activeTab === 'payables-ap' && (
        <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setApSubView('subcontractor')}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold ${
                  apSubView === 'subcontractor'
                    ? 'bg-amber-600 text-white'
                    : 'border border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <Building2 className="h-3.5 w-3.5" />
                {t('acct.subtabs.subcontractors')} ({subsSub?.totals.party_count ?? 0})
              </button>
              <button
                type="button"
                onClick={() => setApSubView('water_source')}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold ${
                  apSubView === 'water_source'
                    ? 'bg-sky-600 text-white'
                    : 'border border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                }`}
              >
                <Droplets className="h-3.5 w-3.5" />
                {t('acct.subtabs.waterSources')} ({wsSub?.totals.party_count ?? 0})
              </button>
              <div className="relative min-w-[200px]">
                <Search className="h-4 w-4 text-slate-400 absolute top-2 start-3" />
                <input
                  type="text"
                  value={apSearch}
                  onChange={(e) => setApSearch(e.target.value)}
                  placeholder={t('acct.searchPlaceholder')}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 ps-9 pe-3 py-1.5 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => openModal({ kind: 'payout', partyType: apSubView, direction: 'payout' })}
                className="rounded-xl bg-amber-600 hover:bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white"
              >
                {t('acct.action.recordPayout')}
              </button>
              {apSubView === 'subcontractor' ? (
                <button
                  type="button"
                  onClick={() => openModal({ kind: 'payout', partyType: 'subcontractor', direction: 'advance_offset' })}
                  className="rounded-xl border border-purple-500/40 bg-purple-500/15 hover:bg-purple-500/25 px-3 py-1.5 text-xs font-semibold text-purple-200 inline-flex items-center gap-1"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5" />
                  {t('acct.action.offsetAdvance')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => openModal({ kind: 'ws_charge' })}
                  className="rounded-xl border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold text-emerald-200"
                >
                  {t('acct.action.waterCharge')}
                </button>
              )}
              <button
                type="button"
                onClick={() => openModal({ kind: 'note', partyType: apSubView, noteType: 'debit_note' })}
                className="rounded-xl border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 px-3 py-1.5 text-xs font-semibold text-sky-200"
              >
                {t('acct.action.creditDebitNote')}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-slate-300">
              <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2 text-start">{t('acct.col.party')}</th>
                  <th className="py-2 text-end">{t('acct.col.credit')}</th>
                  <th className="py-2 text-end">{t('acct.col.debit')}</th>
                  {apSubView === 'subcontractor' && <th className="py-2 text-end">{t('acct.col.advances')}</th>}
                  <th className="py-2 text-end">{t('acct.col.balance')}</th>
                  <th className="py-2 text-end">{t('acct.col.current')}</th>
                  <th className="py-2 text-end">{t('acct.col.d1_30')}</th>
                  <th className="py-2 text-end">{t('acct.col.d31_60')}</th>
                  <th className="py-2 text-end">{t('acct.col.d90p')}</th>
                  <th className="py-2 text-end">{t('acct.col.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {activeApList.length === 0 ? (
                  <tr>
                    <td colSpan={apSubView === 'subcontractor' ? 10 : 9} className="py-6 text-center text-slate-500">
                      {t('acct.statement.empty')}
                    </td>
                  </tr>
                ) : (
                  activeApList.map((p) => (
                    <tr key={p.party_id} className="hover:bg-slate-800/40">
                      <td className="py-2.5 text-start">
                        <div className="font-semibold text-white">{p.party_name}</div>
                        <div dir="ltr" className="text-[10px] font-mono text-slate-400">{p.party_code}</div>
                      </td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-amber-300">{formatUsd(p.total_credit, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-emerald-300">{formatUsd(p.total_debit, locale)}</td>
                      {apSubView === 'subcontractor' && (
                        <td dir="ltr" className="py-2.5 text-end font-mono text-purple-300">
                          {formatUsd(p.advances_balance, locale)}
                        </td>
                      )}
                      <td dir="ltr" className="py-2.5 text-end font-mono font-bold text-white">{formatUsd(p.closing_balance, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(p.aging.current, locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(p.aging['1_30'], locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono">{formatUsd(p.aging['31_60'], locale)}</td>
                      <td dir="ltr" className="py-2.5 text-end font-mono text-rose-300">{formatUsd(p.aging['90_plus'], locale)}</td>
                      <td className="py-2.5 text-end whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openStatement(apSubView, p.party_id)}
                            className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25"
                          >
                            {t('acct.action.statement')}
                          </button>
                          {apSubView === 'subcontractor' && p.advances_balance > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                openModal({
                                  kind: 'payout',
                                  partyType: 'subcontractor',
                                  partyId: p.party_id,
                                  direction: 'advance_offset',
                                  suggestedAmount: Math.min(p.advances_balance, Math.max(0, p.closing_balance)) || p.advances_balance,
                                })
                              }
                              className="rounded-lg border border-purple-500/40 bg-purple-500/15 px-2 py-1 text-[11px] font-medium text-purple-200 hover:bg-purple-500/25"
                            >
                              Offset
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: JOURNAL ENTRIES & MANUAL POSTING */}
      {activeTab === 'journals' && (
        <div className="space-y-5">
          {/* Multi-line Balanced Manual Journal Composer */}
          <form onSubmit={(e) => void handlePostManualJournal(e)} className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-bold text-white">
                <Plus className="h-4 w-4 text-sky-400" />
                {t('acct.journal.manualTitle')}
              </h3>
              <span
                className={`rounded-full px-3 py-1 text-xs font-semibold ${
                  manualValidation.balanced
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-amber-500/20 text-amber-300'
                }`}
              >
                {manualValidation.balanced
                  ? `${t('acct.journal.balanced')} — ${formatUsd(manualValidation.totalDebit, locale)}`
                  : t('acct.journal.unbalanced', { diff: formatUsd(Math.abs(manualValidation.difference), locale) })}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
              <input
                type="date"
                value={jeDate}
                onChange={(e) => setJeDate(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
              <input
                type="text"
                placeholder={t('acct.modal.reason')}
                value={jeDesc}
                onChange={(e) => setJeDesc(e.target.value)}
                className="md:col-span-3 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>

            <div className="space-y-2">
              {jeLines.map((ln, idx) => (
                <div key={idx} className="grid grid-cols-1 gap-2 md:grid-cols-12 items-center">
                  <select
                    value={ln.account_code}
                    onChange={(e) => {
                      const next = [...jeLines];
                      next[idx] = { ...ln, account_code: e.target.value };
                      setJeLines(next);
                    }}
                    className="md:col-span-4 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
                  >
                    {accounts.map((a) => (
                      <option key={a.code} value={a.code}>
                        {accountLabel(a)}
                      </option>
                    ))}
                  </select>
                  <select
                    value={ln.party_type ?? ''}
                    onChange={(e) => {
                      const next = [...jeLines];
                      next[idx] = { ...ln, party_type: e.target.value as AccountingPartyType | '', party_id: '' };
                      setJeLines(next);
                    }}
                    className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
                  >
                    <option value="">— No Party —</option>
                    <option value="client">Client</option>
                    <option value="subcontractor">Subcontractor</option>
                    <option value="water_source">Water Source</option>
                  </select>
                  <select
                    value={ln.party_id ?? ''}
                    disabled={!ln.party_type}
                    onChange={(e) => {
                      const next = [...jeLines];
                      next[idx] = { ...ln, party_id: e.target.value };
                      setJeLines(next);
                    }}
                    className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white disabled:opacity-40"
                  >
                    <option value="">Select Party</option>
                    {(ln.party_type === 'client'
                      ? clientsSub?.items ?? []
                      : ln.party_type === 'subcontractor'
                        ? subsSub?.items ?? []
                        : wsSub?.items ?? []
                    ).map((p) => (
                      <option key={p.party_id} value={p.party_id}>
                        {p.party_name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="Debit ($)"
                    value={ln.debit_usd}
                    onChange={(e) => {
                      const next = [...jeLines];
                      next[idx] = { ...ln, debit_usd: e.target.value, credit_usd: e.target.value ? '' : ln.credit_usd };
                      setJeLines(next);
                    }}
                    className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs font-mono text-sky-300"
                  />
                  <div className="md:col-span-2 flex items-center gap-1">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="Credit ($)"
                      value={ln.credit_usd}
                      onChange={(e) => {
                        const next = [...jeLines];
                        next[idx] = { ...ln, credit_usd: e.target.value, debit_usd: e.target.value ? '' : ln.debit_usd };
                        setJeLines(next);
                      }}
                      className="w-full rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs font-mono text-emerald-300"
                    />
                    {jeLines.length > 2 && (
                      <button
                        type="button"
                        onClick={() => setJeLines(jeLines.filter((_, i) => i !== idx))}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() =>
                  setJeLines([
                    ...jeLines,
                    { account_code: '5250', description: '', party_type: '', party_id: '', debit_usd: '', credit_usd: '' },
                  ])
                }
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
              >
                {t('acct.action.addLine')}
              </button>
              <button
                type="submit"
                disabled={!manualValidation.balanced || !jeDesc.trim()}
                className="rounded-xl bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
              >
                {t('acct.action.postJournal')}
              </button>
            </div>
          </form>

          {/* Filter & Posted Journals Table */}
          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={jFilterAcct}
                onChange={(e) => setJFilterAcct(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="">{t('acct.journal.filterAccount')}</option>
                {accounts.map((a) => (
                  <option key={a.code} value={a.code}>
                    {accountLabel(a)}
                  </option>
                ))}
              </select>
              <select
                value={jFilterPartyType}
                onChange={(e) => setJFilterPartyType(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              >
                <option value="">{t('acct.journal.filterParty')}</option>
                <option value="client">Client (AR)</option>
                <option value="subcontractor">Subcontractor (AP)</option>
                <option value="water_source">Water Source (AP)</option>
              </select>
              <input
                type="date"
                value={jFilterDateFrom}
                onChange={(e) => setJFilterDateFrom(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              />
              <input
                type="date"
                value={jFilterDateTo}
                onChange={(e) => setJFilterDateTo(e.target.value)}
                className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              />
              <button
                type="button"
                onClick={() => void loadJournals()}
                className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white"
              >
                Apply
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-slate-300">
                <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 text-start">Entry No</th>
                    <th className="py-2 text-start">{t('acct.col.date')}</th>
                    <th className="py-2 text-start">{t('acct.col.docType')}</th>
                    <th className="py-2 text-start">{t('acct.col.description')}</th>
                    <th className="py-2 text-end">DR = CR</th>
                    <th className="py-2 text-center">{t('acct.col.status')}</th>
                    <th className="py-2 text-end">{t('acct.col.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {journals.map((je) => (
                    <React.Fragment key={je.id}>
                      <tr
                        className="hover:bg-slate-800/40 cursor-pointer"
                        onClick={() => setExpandedJeId(expandedJeId === je.id ? null : je.id)}
                      >
                        <td dir="ltr" className="py-2.5 font-mono text-sky-300">{je.entry_no}</td>
                        <td dir="ltr" className="py-2.5 font-mono">{je.entry_date}</td>
                        <td className="py-2.5 uppercase text-slate-400">{je.entry_type}</td>
                        <td className="py-2.5 text-white">{je.description}</td>
                        <td dir="ltr" className="py-2.5 text-end font-mono font-semibold text-white">
                          {formatUsd(je.total_debit_usd, locale)}
                        </td>
                        <td className="py-2.5 text-center">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                              je.status === 'posted'
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : 'bg-amber-500/20 text-amber-300'
                            }`}
                          >
                            {je.status}
                          </span>
                        </td>
                        <td className="py-2.5 text-end" onClick={(e) => e.stopPropagation()}>
                          {je.status === 'posted' && je.entry_type !== 'reversal' && (
                            <button
                              type="button"
                              onClick={() => void handleReverseJournal(je.id, je.entry_no)}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20"
                            >
                              <RotateCcw className="h-3 w-3" />
                              {t('acct.action.reverse')}
                            </button>
                          )}
                        </td>
                      </tr>
                      {expandedJeId === je.id && je.lines && (
                        <tr className="bg-slate-950/70">
                          <td colSpan={7} className="p-3">
                            <table className="w-full text-[11px] text-slate-300">
                              <thead>
                                <tr className="text-slate-400 border-b border-slate-800">
                                  <th className="py-1 text-start">Account</th>
                                  <th className="py-1 text-start">Party</th>
                                  <th className="py-1 text-start">Narration</th>
                                  <th className="py-1 text-end">Debit</th>
                                  <th className="py-1 text-end">Credit</th>
                                </tr>
                              </thead>
                              <tbody>
                                {je.lines.map((l) => (
                                  <tr key={l.line_no}>
                                    <td dir="ltr" className="py-1 font-mono text-sky-300">{l.account_code}</td>
                                    <td className="py-1 text-slate-400">{l.party_type ? `${l.party_type}:${l.party_id?.slice(0, 8)}` : '—'}</td>
                                    <td className="py-1">{l.description}</td>
                                    <td dir="ltr" className="py-1 text-end font-mono text-sky-300">
                                      {l.debit_usd > 0 ? formatUsd(l.debit_usd, locale) : '—'}
                                    </td>
                                    <td dir="ltr" className="py-1 text-end font-mono text-emerald-300">
                                      {l.credit_usd > 0 ? formatUsd(l.credit_usd, locale) : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: IFRS FINANCIAL STATEMENTS & PERIOD LOCK MANAGER */}
      {activeTab === 'statements' && (
        <div className="space-y-6">
          {/* Trial Balance */}
          <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-white">{t('acct.reports.trialBalance')} ({tb?.as_of_date ?? '2026-12-31'})</h3>
                <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${tb?.balanced ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'}`}>
                  {tb?.balanced ? t('acct.journal.balanced') : 'OUT OF BALANCE'}
                </span>
              </div>
              <div className="flex gap-2">
                <a
                  href={buildReportExportUrl('trial-balance', 'pdf', locale, { asOfDate: '2026-12-31' })}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 text-xs font-medium text-white"
                >
                  <Download className="h-3.5 w-3.5" /> PDF
                </a>
                <a
                  href={buildReportExportUrl('trial-balance', 'csv', locale, { asOfDate: '2026-12-31' })}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-200"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> CSV
                </a>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-slate-300">
                <thead className="border-b border-slate-700/70 text-[11px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 text-start">Code</th>
                    <th className="py-2 text-start">Account</th>
                    <th className="py-2 text-end">Period Debit</th>
                    <th className="py-2 text-end">Period Credit</th>
                    <th className="py-2 text-end">Closing Debit</th>
                    <th className="py-2 text-end">Closing Credit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {(tb?.lines ?? []).map((ln) => (
                    <tr key={ln.account_code}>
                      <td dir="ltr" className="py-2 font-mono text-sky-300">{ln.account_code}</td>
                      <td className="py-2 text-white">{locale === 'ar' && ln.account_name_ar ? ln.account_name_ar : ln.account_name}</td>
                      <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(ln.period_debit_usd, locale)}</td>
                      <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(ln.period_credit_usd, locale)}</td>
                      <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(ln.closing_debit_usd, locale)}</td>
                      <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(ln.closing_credit_usd, locale)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-slate-600 font-bold text-white">
                  <tr>
                    <td colSpan={2} className="py-2 text-start">TOTAL</td>
                    <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(tb?.total_debit_usd, locale)}</td>
                    <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(tb?.total_credit_usd, locale)}</td>
                    <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(tb?.closing_debit_total_usd, locale)}</td>
                    <td dir="ltr" className="py-2 text-end font-mono">{formatUsd(tb?.closing_credit_total_usd, locale)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Income Statement + Balance Sheet Side-by-Side */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-white">{t('acct.reports.incomeStatement')}</h3>
                <div className="flex gap-1.5">
                  <a href={buildReportExportUrl('income-statement', 'pdf', locale, { periodStart: '2026-01-01', periodEnd: '2026-12-31' })} target="_blank" rel="noopener noreferrer" className="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white">PDF</a>
                  <a href={buildReportExportUrl('income-statement', 'csv', locale, { periodStart: '2026-01-01', periodEnd: '2026-12-31' })} target="_blank" rel="noopener noreferrer" className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200">CSV</a>
                </div>
              </div>
              <div className="space-y-1.5 text-xs">
                <div className="flex justify-between text-slate-300">
                  <span>Total Revenue</span>
                  <span dir="ltr" className="font-mono text-emerald-300">{formatUsd(income?.total_revenue_usd, locale)}</span>
                </div>
                <div className="flex justify-between text-slate-300">
                  <span>Cost of Services (5100 / 5110 / 5200)</span>
                  <span dir="ltr" className="font-mono text-amber-300">{formatUsd(income?.total_cost_of_services_usd, locale)}</span>
                </div>
                <div className="flex justify-between font-semibold text-white border-t border-slate-700/60 pt-1.5">
                  <span>Gross Profit ({formatPct(income?.gross_margin_pct)})</span>
                  <span dir="ltr" className="font-mono">{formatUsd(income?.gross_profit_usd, locale)}</span>
                </div>
                <div className="flex justify-between text-slate-300">
                  <span>Operating &amp; Other Expenses</span>
                  <span dir="ltr" className="font-mono text-rose-300">{formatUsd(income?.total_operating_expenses_usd, locale)}</span>
                </div>
                <div className="flex justify-between text-sm font-bold text-sky-300 border-t border-slate-700/60 pt-2">
                  <span>Net Income</span>
                  <span dir="ltr" className="font-mono">{formatUsd(income?.net_income_usd, locale)}</span>
                </div>
              </div>

              {/* Per-Client Gross Margin Breakdown */}
              {income?.client_margins && income.client_margins.length > 0 && (
                <div className="pt-3 border-t border-slate-800 space-y-2">
                  <div className="text-xs font-semibold text-slate-200 text-start">{t('acct.reports.clientMargins')}</div>
                  <table className="w-full text-[11px] text-slate-300">
                    <thead className="text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-1 text-start">Client</th>
                        <th className="py-1 text-end">Revenue</th>
                        <th className="py-1 text-end">Direct Cost</th>
                        <th className="py-1 text-end">Gross Margin</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {income.client_margins.map((cm) => (
                        <tr key={cm.client_id}>
                          <td className="py-1.5 text-white">{cm.client_name}</td>
                          <td dir="ltr" className="py-1.5 text-end font-mono text-emerald-300">{formatUsd(cm.revenue_usd, locale)}</td>
                          <td dir="ltr" className="py-1.5 text-end font-mono text-amber-300">{formatUsd(cm.direct_cost_usd, locale)}</td>
                          <td dir="ltr" className="py-1.5 text-end font-mono text-sky-300">
                            {formatUsd(cm.gross_margin_usd, locale)} ({formatPct(cm.gross_margin_pct)})
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-white">{t('acct.reports.balanceSheet')}</h3>
                  {bs?.balanced && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" /> Balanced
                    </span>
                  )}
                </div>
                <div className="flex gap-1.5">
                  <a href={buildReportExportUrl('balance-sheet', 'pdf', locale, { asOfDate: '2026-12-31' })} target="_blank" rel="noopener noreferrer" className="rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white">PDF</a>
                  <a href={buildReportExportUrl('balance-sheet', 'csv', locale, { asOfDate: '2026-12-31' })} target="_blank" rel="noopener noreferrer" className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200">CSV</a>
                </div>
              </div>
              <div className="space-y-1.5 text-xs">
                <div className="flex justify-between text-slate-300">
                  <span>Total Assets</span>
                  <span dir="ltr" className="font-mono text-sky-300">{formatUsd(bs?.total_assets_usd, locale)}</span>
                </div>
                <div className="flex justify-between text-slate-300">
                  <span>Total Liabilities</span>
                  <span dir="ltr" className="font-mono text-amber-300">{formatUsd(bs?.total_liabilities_usd, locale)}</span>
                </div>
                <div className="flex justify-between text-slate-300">
                  <span>Total Equity (incl. Unclosed Net)</span>
                  <span dir="ltr" className="font-mono text-emerald-300">{formatUsd(bs?.total_equity_usd, locale)}</span>
                </div>
                <div className="flex justify-between text-sm font-bold text-white border-t border-slate-700/60 pt-2">
                  <span>Liabilities + Equity</span>
                  <span dir="ltr" className="font-mono">{formatUsd(bs?.total_liabilities_and_equity_usd, locale)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Period Close / Lock Manager + FX Reval & FY Close */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-3">
              <h3 className="flex items-center gap-2 text-sm font-bold text-white">
                <Lock className="h-4 w-4 text-amber-400" />
                {t('acct.reports.periodLocks')}
              </h3>
              <div className="flex flex-wrap gap-2">
                <input
                  type="month"
                  value={lockPeriodMonth}
                  onChange={(e) => setLockPeriodMonth(e.target.value)}
                  className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                />
                <input
                  type="text"
                  placeholder="Close audit note..."
                  value={lockNotes}
                  onChange={(e) => setLockNotes(e.target.value)}
                  className="flex-1 min-w-[140px] rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                />
                <button
                  type="button"
                  onClick={() => void handlePeriodLockToggle(lockPeriodMonth, 'close')}
                  className="rounded-xl bg-amber-600 hover:bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  {t('acct.action.closePeriod')}
                </button>
              </div>
              {periodLocks.length === 0 ? (
                <p className="text-xs text-slate-400 text-start">{t('acct.reports.noPeriodLocks')}</p>
              ) : (
                <div className="divide-y divide-slate-800 text-xs">
                  {periodLocks.map((pl) => (
                    <div key={pl.period_yyyy_mm} className="py-2 flex items-center justify-between gap-2">
                      <div>
                        <span dir="ltr" className="font-mono font-semibold text-white">{pl.period_yyyy_mm}</span>
                        <span
                          className={`ms-2 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                            pl.status === 'closed' ? 'bg-rose-500/20 text-rose-300' : 'bg-emerald-500/20 text-emerald-300'
                          }`}
                        >
                          {pl.status === 'closed' ? t('acct.reports.periodClosed') : t('acct.reports.periodOpen')}
                        </span>
                      </div>
                      {pl.status === 'closed' ? (
                        <button
                          type="button"
                          onClick={() => void handlePeriodLockToggle(pl.period_yyyy_mm, 'reopen')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                        >
                          <Unlock className="h-3 w-3" /> {t('acct.action.reopenPeriod')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handlePeriodLockToggle(pl.period_yyyy_mm, 'close')}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200"
                        >
                          <Lock className="h-3 w-3" /> {t('acct.action.closePeriod')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-slate-700/60 bg-slate-900/60 p-5 space-y-4">
              <h3 className="flex items-center gap-2 text-sm font-bold text-white">
                <Landmark className="h-4 w-4 text-sky-400" />
                {t('acct.reports.fxAndClose')}
              </h3>
              <div className="flex flex-wrap gap-2 items-center">
                <input type="date" value={revalDate} onChange={(e) => setRevalDate(e.target.value)} className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white" />
                <select value={revalRegime} onChange={(e) => setRevalRegime(e.target.value as 'STANDARD' | 'SANAA' | 'ADEN')} className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white">
                  <option value="ADEN">YER — Aden</option>
                  <option value="SANAA">YER — Sana'a</option>
                  <option value="STANDARD">STANDARD</option>
                </select>
                <button type="button" onClick={() => void handleRunFxReval()} className="rounded-xl bg-sky-600 hover:bg-sky-500 px-3 py-1.5 text-xs font-semibold text-white">
                  Run IAS 21 FX Revaluation
                </button>
              </div>
              <div className="flex flex-wrap gap-2 items-center pt-3 border-t border-slate-800">
                <input type="text" value={closeYear} onChange={(e) => setCloseYear(e.target.value)} className="w-24 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-mono text-white" />
                <button type="button" onClick={() => void handleCloseFiscalYear()} className="rounded-xl border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 px-3 py-1.5 text-xs font-semibold text-rose-200">
                  Close Fiscal Year → Retained Earnings (3100)
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* STATEMENT OF ACCOUNT SLIDE-OVER DRAWER */}
      {stmtTarget && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-sm">
          <div className="h-full w-full max-w-4xl overflow-y-auto border-s border-slate-700 bg-[#0B1120] p-6 space-y-5 shadow-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
              <div className="text-start">
                <h3 className="flex items-center gap-2 text-base font-bold text-white">
                  <FileText className="h-5 w-5 text-sky-400" />
                  {t('acct.statement.title')} — {stmtData?.party.party_name ?? stmtTarget.partyId}
                </h3>
                <div dir="ltr" className="text-xs font-mono text-slate-400">
                  {stmtData?.party.party_code} · Control GL {stmtData?.control_account_code}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStmtTarget(null);
                  setStmtData(null);
                }}
                className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="date"
                  value={stmtDateFrom}
                  onChange={(e) => {
                    setStmtDateFrom(e.target.value);
                    void loadStatementDrawer(stmtTarget.partyType, stmtTarget.partyId, e.target.value || undefined, stmtDateTo || undefined);
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                />
                <input
                  type="date"
                  value={stmtDateTo}
                  onChange={(e) => {
                    setStmtDateTo(e.target.value);
                    void loadStatementDrawer(stmtTarget.partyType, stmtTarget.partyId, stmtDateFrom || undefined, e.target.value || undefined);
                  }}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <a
                  href={buildStatementExportUrl(stmtTarget.partyType, stmtTarget.partyId, 'pdf', locale, stmtDateFrom || undefined, stmtDateTo || undefined)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('acct.action.exportPdf')}
                </a>
                <a
                  href={buildStatementExportUrl(stmtTarget.partyType, stmtTarget.partyId, 'csv', locale, stmtDateFrom || undefined, stmtDateTo || undefined)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  {t('acct.action.exportCsv')}
                </a>
              </div>
            </div>

            {stmtLoading ? (
              <div className="py-12 text-center text-xs text-slate-400">Loading statement...</div>
            ) : stmtData ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                  {[
                    [t('acct.col.opening'), stmtData.opening_balance, 'text-slate-100'],
                    [t('acct.col.debit'), stmtData.total_debit, 'text-sky-300'],
                    [t('acct.col.credit'), stmtData.total_credit, 'text-emerald-300'],
                    [t('acct.col.balance'), stmtData.closing_balance, 'text-white font-bold'],
                    [t('acct.col.overdue'), stmtData.overdue_amount, 'text-amber-300'],
                  ].map(([lbl, val, cls]) => (
                    <div key={String(lbl)} className="rounded-xl border border-slate-800 bg-slate-900/80 p-3 text-start">
                      <div className="text-[11px] text-slate-400">{String(lbl)}</div>
                      <div dir="ltr" className={`mt-1 text-sm font-mono tabular-nums ${String(cls)}`}>
                        {formatUsd(Number(val), locale)}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="overflow-x-auto rounded-xl border border-slate-800">
                  <table className="w-full text-xs text-slate-300">
                    <thead className="bg-slate-950 border-b border-slate-800 text-[11px] uppercase text-slate-400">
                      <tr>
                        <th className="py-2 px-3 text-start">{t('acct.col.date')}</th>
                        <th className="py-2 px-3 text-start">{t('acct.col.docRef')}</th>
                        <th className="py-2 px-3 text-start">{t('acct.col.docType')}</th>
                        <th className="py-2 px-3 text-start">{t('acct.col.description')}</th>
                        <th className="py-2 px-3 text-end">{t('acct.col.debit')}</th>
                        <th className="py-2 px-3 text-end">{t('acct.col.credit')}</th>
                        <th className="py-2 px-3 text-end">{t('acct.col.runningBal')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800">
                      {stmtData.entries.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-6 text-center text-slate-500">
                            {t('acct.statement.empty')}
                          </td>
                        </tr>
                      ) : (
                        stmtData.entries.map((e, i) => (
                          <tr key={String(e.id ?? i)}>
                            <td dir="ltr" className="py-2 px-3 font-mono">{e.entry_date}</td>
                            <td dir="ltr" className="py-2 px-3 font-mono text-sky-300">{e.reference_no}</td>
                            <td className="py-2 px-3"><span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px]">{e.reference_type}</span></td>
                            <td className="py-2 px-3 text-white">{e.description}</td>
                            <td dir="ltr" className="py-2 px-3 text-end font-mono text-sky-300">{e.debit_usd > 0 ? formatUsd(e.debit_usd, locale) : '—'}</td>
                            <td dir="ltr" className="py-2 px-3 text-end font-mono text-emerald-300">{e.credit_usd > 0 ? formatUsd(e.credit_usd, locale) : '—'}</td>
                            <td dir="ltr" className="py-2 px-3 text-end font-mono font-semibold text-white">{formatUsd(e.running_balance, locale)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {stmtData.advances_entries && stmtData.advances_entries.length > 0 && (
                  <div className="rounded-xl border border-purple-500/30 bg-purple-950/15 p-4 space-y-2">
                    <div className="flex justify-between text-xs font-semibold text-purple-200">
                      <span>{t('acct.statement.advancesSchedule')}</span>
                      <span dir="ltr" className="font-mono">{formatUsd(stmtData.advances_balance ?? 0, locale)}</span>
                    </div>
                    <div className="space-y-1 text-[11px] text-slate-300">
                      {stmtData.advances_entries.map((ae, idx) => (
                        <div key={idx} className="flex justify-between gap-2">
                          <span>{ae.entry_date} · {ae.reference_no} · {ae.description}</span>
                          <span dir="ltr" className="font-mono">
                            {ae.debit_usd > 0 ? `+${formatUsd(ae.debit_usd, locale)}` : `-${formatUsd(ae.credit_usd, locale)}`} → {formatUsd(ae.running_balance, locale)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* TRANSACTION POSTING MODAL (RECEIPT / PAYOUT / ADVANCE / OFFSET / CREDIT-DEBIT NOTE / WATER CHARGE) */}
      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <form
            onSubmit={(e) => void handleModalSubmit(e)}
            className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#0F172A] p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white">
                {modal.kind === 'receipt'
                  ? t('acct.modal.receiptTitle')
                  : modal.kind === 'payout'
                    ? mDirection === 'advance_offset'
                      ? t('acct.modal.offsetTitle')
                      : t('acct.modal.payoutTitle')
                    : modal.kind === 'note'
                      ? t('acct.modal.noteTitle')
                      : t('acct.modal.wsChargeTitle')}
              </h3>
              <button type="button" onClick={() => setModal(null)} className="text-slate-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>

            {modal.kind === 'payout' && mPartyType === 'subcontractor' && (
              <label className="block space-y-1 text-xs">
                <span className="text-slate-400">{t('acct.modal.direction')}</span>
                <select
                  value={mDirection}
                  onChange={(e) => setMDirection(e.target.value as 'payout' | 'advance' | 'advance_offset')}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                >
                  <option value="payout">{t('acct.modal.dirPayout')}</option>
                  <option value="advance">{t('acct.modal.dirAdvance')}</option>
                  <option value="advance_offset">{t('acct.modal.dirOffset')}</option>
                </select>
              </label>
            )}

            {modal.kind === 'note' && (
              <label className="block space-y-1 text-xs">
                <span className="text-slate-400">{t('acct.modal.noteType')}</span>
                <select
                  value={mNoteType}
                  onChange={(e) => setMNoteType(e.target.value as 'credit_note' | 'debit_note')}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                >
                  <option value="credit_note">{t('acct.modal.creditNote')}</option>
                  <option value="debit_note">{t('acct.modal.debitNote')}</option>
                </select>
              </label>
            )}

            <label className="block space-y-1 text-xs">
              <span className="text-slate-400">{t('acct.col.party')}</span>
              <select
                value={mPartyId}
                onChange={(e) => setMPartyId(e.target.value)}
                required
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              >
                <option value="">-- Select --</option>
                {modalPartyOptions.map((p) => (
                  <option key={p.party_id} value={p.party_id}>
                    {p.party_name} ({p.party_code}) — Bal: {formatUsd(p.closing_balance, locale)}
                  </option>
                ))}
              </select>
            </label>

            {modal.kind === 'ws_charge' && (
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1 text-xs">
                  <span className="text-slate-400">{t('acct.modal.volumeM3')}</span>
                  <input type="number" step="0.01" min="0" value={mVolM3} onChange={(e) => setMVolM3(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono" />
                </label>
                <label className="block space-y-1 text-xs">
                  <span className="text-slate-400">{t('acct.modal.rateM3')}</span>
                  <input type="number" step="0.01" min="0" value={mRateM3} onChange={(e) => setMRateM3(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono" />
                </label>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1 text-xs">
                <span className="text-slate-400">{t('acct.modal.amount')}</span>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required={modal.kind !== 'ws_charge'}
                  value={mAmount}
                  onChange={(e) => setMAmount(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-slate-400">{t('acct.modal.date')}</span>
                <input
                  type="date"
                  required
                  value={mDate}
                  onChange={(e) => setMDate(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                />
              </label>
            </div>

            {(modal.kind === 'receipt' || (modal.kind === 'payout' && mDirection !== 'advance_offset')) && (
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1 text-xs">
                  <span className="text-slate-400">{t('acct.modal.method')}</span>
                  <select value={mMethod} onChange={(e) => setMMethod(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white">
                    <option value="BANK_TRANSFER">Bank Transfer</option>
                    <option value="AL_KURAIMI_MKURAIMI">Al-Kuraimi / mKuraimi</option>
                    <option value="EXCHANGE_HOUSE">Exchange House</option>
                    <option value="CASH_OFFICE">Cash Office</option>
                  </select>
                </label>
                <label className="block space-y-1 text-xs">
                  <span className="text-slate-400">{t('acct.modal.bankRef')}</span>
                  <input type="text" value={mBankRef} onChange={(e) => setMBankRef(e.target.value)} className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono" />
                </label>
              </div>
            )}

            <label className="block space-y-1 text-xs">
              <span className="text-slate-400">{t('acct.modal.reason')}</span>
              <input
                type="text"
                required={modal.kind === 'note'}
                value={mReason}
                onChange={(e) => setMReason(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button type="button" onClick={() => setModal(null)} className="rounded-xl border border-slate-700 px-4 py-2 text-xs text-slate-300 hover:bg-slate-800">
                {t('acct.modal.cancel')}
              </button>
              <button type="submit" disabled={submitting} className="rounded-xl bg-sky-600 hover:bg-sky-500 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">
                {t('acct.modal.submit')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
