import React, { useCallback, useEffect, useState } from 'react';
import { Download, FileSpreadsheet, FileText, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { subscribeWorkspaceSync } from '../utils/workspaceSync';
import {
  AccountingPartyType,
  AgingBuckets,
  StatementLedgerEntry,
  buildStatementExportUrl,
  formatUsd,
} from '../utils/accountingFormat';

export interface PartyStatementResponse {
  party: {
    party_id: string;
    party_type: AccountingPartyType;
    party_code: string;
    party_name: string;
    currency: string;
  };
  control_account_code: string;
  normal_balance: 'debit' | 'credit';
  date_from?: string | null;
  date_to?: string | null;
  as_of_date: string;
  opening_balance: number;
  total_debit: number;
  total_credit: number;
  closing_balance: number;
  advances_balance?: number;
  overdue_amount: number;
  aging: AgingBuckets;
  entries: StatementLedgerEntry[];
  advances_entries?: StatementLedgerEntry[];
}

interface PartnerStatementCardProps {
  partyType: AccountingPartyType;
  partyId: string;
  partyName?: string;
}

export const PartnerStatementCard: React.FC<PartnerStatementCardProps> = ({
  partyType,
  partyId,
  partyName,
}) => {
  const { t, locale } = useI18n();
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [statement, setStatement] = useState<PartyStatementResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatement = useCallback(async () => {
    if (!partyId) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (dateFrom) params.set('date_from', dateFrom);
      if (dateTo) params.set('date_to', dateTo);
      const qs = params.toString();
      const res = await fetch(
        `/api/accounting/subledgers/${encodeURIComponent(partyType)}/${encodeURIComponent(partyId)}/statement${qs ? `?${qs}` : ''}`,
        {
          credentials: 'include',
          headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        },
      );
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          setStatement(null);
          return;
        }
        const errJson = (await res.json().catch(() => ({}))) as { detail?: string };
        throw new Error(errJson.detail ?? `HTTP ${res.status}`);
      }
      const data = (await res.json()) as PartyStatementResponse;
      setStatement(data);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Unable to load statement of account.');
    } finally {
      setLoading(false);
    }
  }, [partyType, partyId, dateFrom, dateTo]);

  useEffect(() => {
    void loadStatement();
  }, [loadStatement]);

  useEffect(() => {
    return subscribeWorkspaceSync((ev) => {
      if (
        ev.domains.includes('all') ||
        ev.domains.includes('accounting_gl') ||
        ev.domains.includes('invoices')
      ) {
        void loadStatement();
      }
    });
  }, [loadStatement]);

  const pdfUrl = buildStatementExportUrl(partyType, partyId, 'pdf', locale, dateFrom || undefined, dateTo || undefined);
  const csvUrl = buildStatementExportUrl(partyType, partyId, 'csv', locale, dateFrom || undefined, dateTo || undefined);

  return (
    <section className="rounded-xl border border-slate-800 bg-[#0F172A] overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div className="text-start">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <FileText className="w-4 h-4 text-sky-400" aria-hidden="true" />
            {t('acct.statement.myTitle')}
            {partyName && (
              <span className="text-xs font-normal text-slate-400">— {partyName}</span>
            )}
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">{t('acct.statement.mySubtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="date"
            aria-label={t('acct.statement.dateFrom')}
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
          />
          <input
            type="date"
            aria-label={t('acct.statement.dateTo')}
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
          />
          <button
            type="button"
            onClick={() => void loadStatement()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('acct.refresh')}
          </button>
          <a
            href={pdfUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 hover:bg-sky-500 px-3 py-1.5 text-xs font-medium text-white"
          >
            <Download className="w-3.5 h-3.5" />
            {t('acct.action.exportPdf')}
          </a>
          <a
            href={csvUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-600/60 bg-emerald-600/15 hover:bg-emerald-600/25 px-3 py-1.5 text-xs font-medium text-emerald-200"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            {t('acct.action.exportCsv')}
          </a>
        </div>
      </div>

      {error && (
        <div className="mx-5 mt-4 rounded-md border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Summary KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 p-5 border-b border-slate-800/70">
        <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-3 text-start">
          <div className="text-[11px] text-slate-400">{t('acct.col.opening')}</div>
          <div dir="ltr" className="mt-1 text-sm font-mono font-semibold text-slate-100 tabular-nums">
            {formatUsd(statement?.opening_balance ?? 0, locale)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-3 text-start">
          <div className="text-[11px] text-slate-400">{t('acct.col.debit')}</div>
          <div dir="ltr" className="mt-1 text-sm font-mono font-semibold text-sky-300 tabular-nums">
            {formatUsd(statement?.total_debit ?? 0, locale)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-3 text-start">
          <div className="text-[11px] text-slate-400">{t('acct.col.credit')}</div>
          <div dir="ltr" className="mt-1 text-sm font-mono font-semibold text-emerald-300 tabular-nums">
            {formatUsd(statement?.total_credit ?? 0, locale)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-3 text-start">
          <div className="text-[11px] text-slate-400">{t('acct.col.balance')}</div>
          <div dir="ltr" className="mt-1 text-sm font-mono font-bold text-white tabular-nums">
            {formatUsd(statement?.closing_balance ?? 0, locale)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-3 text-start">
          <div className="text-[11px] text-slate-400">
            {partyType === 'subcontractor' && (statement?.advances_balance ?? 0) > 0
              ? t('acct.col.advances')
              : t('acct.col.overdue')}
          </div>
          <div dir="ltr" className="mt-1 text-sm font-mono font-semibold text-amber-300 tabular-nums">
            {partyType === 'subcontractor' && (statement?.advances_balance ?? 0) > 0
              ? formatUsd(statement?.advances_balance ?? 0, locale)
              : formatUsd(statement?.overdue_amount ?? 0, locale)}
          </div>
        </div>
      </div>

      {/* Chronological Debit / Credit Ledger Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-xs text-slate-300">
          <thead className="border-b border-slate-800 bg-slate-950/60 text-[11px] uppercase text-slate-400">
            <tr>
              <th className="py-2.5 px-4 text-start">{t('acct.col.date')}</th>
              <th className="py-2.5 px-3 text-start">{t('acct.col.docRef')}</th>
              <th className="py-2.5 px-3 text-start">{t('acct.col.docType')}</th>
              <th className="py-2.5 px-3 text-start">{t('acct.col.description')}</th>
              <th className="py-2.5 px-3 text-end">{t('acct.col.debit')}</th>
              <th className="py-2.5 px-3 text-end">{t('acct.col.credit')}</th>
              <th className="py-2.5 px-4 text-end">{t('acct.col.runningBal')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {!statement || statement.entries.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-6 px-4 text-center text-slate-500">
                  {t('acct.statement.empty')}
                </td>
              </tr>
            ) : (
              statement.entries.map((entry, idx) => (
                <tr key={String(entry.id ?? idx)} className="hover:bg-slate-800/30">
                  <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-300 whitespace-nowrap">
                    {entry.entry_date}
                  </td>
                  <td dir="ltr" className="py-2.5 px-3 font-mono text-sky-300 whitespace-nowrap">
                    {entry.reference_no}
                  </td>
                  <td className="py-2.5 px-3">
                    <span className="inline-block rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] uppercase text-slate-200">
                      {entry.reference_type}
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-slate-100">{entry.description}</td>
                  <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-sky-300">
                    {entry.debit_usd > 0 ? formatUsd(entry.debit_usd, locale) : '—'}
                  </td>
                  <td dir="ltr" className="py-2.5 px-3 text-end font-mono tabular-nums text-emerald-300">
                    {entry.credit_usd > 0 ? formatUsd(entry.credit_usd, locale) : '—'}
                  </td>
                  <td dir="ltr" className="py-2.5 px-4 text-end font-mono font-semibold tabular-nums text-white">
                    {formatUsd(entry.running_balance, locale)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
