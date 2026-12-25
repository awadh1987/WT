import { FormEvent, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Coins,
  Database,
  Download,
  KeyRound,
  LogOut,
  Megaphone,
  Plus,
  Printer,
  Shield,
  ShieldCheck,
  Trash2,
  UserPlus,
  XCircle,
} from 'lucide-react';
import { CONTROL_PLANE_TABLES, DATA_PLANE_TABLES } from '../../data/phase1Schema';
import { useAsyncLock } from '../../hooks/useAsyncLock';
import { useProcessingFeedback } from '../../context/ProcessingFeedbackContext';
import { SchemaExplorer } from '../SchemaExplorer';
import { formatCurrencyAmount } from '../../utils/fxAndWallets';
import {
  PlatformAnnouncementRow,
  PlatformAuditLog,
  PlatformBackupRow,
  PlatformBillingPlan,
  PlatformDbStatus,
  PlatformFxRateRow,
  PlatformOperatorRow,
  PlatformPaymentRow,
  PlatformRole,
  PlatformTenantSummary,
  SuperAdminUser,
  formatBytes,
  formatDateTime,
  getPlatformApiBase,
  saFetch,
  statusBadgeClass,
} from './types';

// ---------------------------------------------------------------------------
// 1. Billing, Payments Verification & Plans Editor
// ---------------------------------------------------------------------------

export function BillingAndPlansPanel({
  platformRole,
  plans,
  onReloadGlobal,
}: {
  platformRole: PlatformRole;
  plans: PlatformBillingPlan[];
  onReloadGlobal: () => void;
}) {
  const canEdit = platformRole === 'owner' || platformRole === 'billing_ops';
  const { runLocked } = useAsyncLock();
  const { runWithFeedback } = useProcessingFeedback();
  const [subTab, setSubTab] = useState<'payments' | 'plans' | 'fx'>('payments');
  const [payments, setPayments] = useState<PlatformPaymentRow[]>([]);
  const [fxRates, setFxRates] = useState<PlatformFxRateRow[]>([]);
  const [fxQuote, setFxQuote] = useState<'YER' | 'SAR' | 'USD'>('YER');
  const [fxRegime, setFxRegime] = useState<'SANAA' | 'ADEN' | 'STANDARD'>('SANAA');
  const [fxRateInput, setFxRateInput] = useState('535.0000');
  const [fxSource, setFxSource] = useState('cby_market_update');
  const [fxNotes, setFxNotes] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [methodFilter, setMethodFilter] = useState('all');
  const [tenantFilter, setTenantFilter] = useState('');
  const [reviewNote, setReviewNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Plan editing drafts
  const [planDrafts, setPlanDrafts] = useState<Record<string, PlatformBillingPlan>>({});

  async function loadPayments() {
    const qs = new URLSearchParams();
    if (statusFilter !== 'all') qs.set('status', statusFilter);
    if (methodFilter !== 'all') qs.set('payment_method', methodFilter);
    if (tenantFilter.trim()) qs.set('tenant_slug', tenantFilter.trim());
    const res = await saFetch<{ payments: PlatformPaymentRow[] }>(`/api/platform/payments?${qs.toString()}`);
    if (res.ok) setPayments(res.data.payments);
  }

  async function loadFxRates() {
    const res = await saFetch<{ rates: PlatformFxRateRow[] }>('/api/platform/fx-rates');
    if (res.ok) setFxRates(res.data.rates || []);
  }

  useEffect(() => {
    void loadPayments();
    void loadFxRates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, methodFilter]);

  async function handleSaveFxRate(e: FormEvent) {
    e.preventDefault();
    await runLocked(`fx-save:${fxQuote}:${fxRegime}`, async ({ idempotencyKey }) => {
      setNotice(null);
      setError(null);
      try {
        const data = await runWithFeedback(
          async () => {
            const res = await saFetch<PlatformFxRateRow>('/api/platform/fx-rates', {
              method: 'POST',
              idempotencyKey,
              body: JSON.stringify({
                quote_currency: fxQuote,
                fx_regime: fxQuote === 'YER' ? fxRegime : 'STANDARD',
                rate_to_usd: Number(fxRateInput),
                source: fxSource.trim() || 'platform_admin',
                notes: fxNotes.trim() || undefined,
              }),
            });
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: `Publishing ${fxQuote}/${fxRegime} FX rate...`,
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: `Published FX rate 1 USD = ${fxRateInput} ${fxQuote}`,
          },
        );
        setNotice(
          `Updated active FX rate: 1 USD = ${data.rate_to_usd} ${data.quote_currency} (${data.fx_regime}). Historical posted totals remain untouched.`,
        );
        setFxNotes('');
        await loadFxRates();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to publish FX rate.');
      }
    });
  }

  useEffect(() => {
    const map: Record<string, PlatformBillingPlan> = {};
    for (const p of plans) map[p.code] = { ...p };
    setPlanDrafts(map);
  }, [plans]);

  async function handleReview(paymentId: string, decision: 'approve' | 'reject') {
    await runLocked(`pay-review:${paymentId}`, async ({ idempotencyKey }) => {
      setNotice(null);
      setError(null);
      setBusyId(paymentId);
      try {
        const data = await runWithFeedback(
          async () => {
            const res = await saFetch<{ receipt_ref: string | null; tenant_slug: string; tenant_status: string }>(
              `/api/platform/payments/${encodeURIComponent(paymentId)}/review`,
              {
                method: 'POST',
                idempotencyKey,
                body: JSON.stringify({
                  decision,
                  note: reviewNote.trim() || (decision === 'approve' ? 'Verified settlement' : ''),
                }),
              },
            );
            if (!res.ok) throw new Error(res.error);
            return res.data;
          },
          {
            label: decision === 'approve' ? 'Verifying payment & unlocking subscription...' : 'Recording payment rejection...',
            mode: 'blocking',
            delayShowMs: 0,
            successMessage: decision === 'approve' ? 'Payment approved & subscription extended' : 'Payment rejected',
          },
        );
        setReviewNote('');
        setNotice(
          decision === 'approve'
            ? `Approved payment (${data.receipt_ref ?? 'verified'}); tenant ${data.tenant_slug} is now '${data.tenant_status}'.`
            : `Payment ${paymentId} rejected.`,
        );
        await loadPayments();
        onReloadGlobal();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to review payment.');
      } finally {
        setBusyId(null);
      }
    });
  }

  async function handleSavePlan(code: string) {
    const draft = planDrafts[code];
    if (!draft) return;
    await runLocked(`save-plan:${code}`, async () => {
      setNotice(null);
      setError(null);
      setBusyId(code);
      const res = await saFetch<PlatformBillingPlan>(`/api/platform/plans/${encodeURIComponent(code)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: draft.name,
          monthly_price_usd: Number(draft.monthly_price_usd),
          annual_price_usd: Number(draft.annual_price_usd),
          max_facilities: Number(draft.max_facilities),
          max_subcontractors: Number(draft.max_subcontractors),
          max_users: Number(draft.max_users),
          max_storage_mb: Number(draft.max_storage_mb),
          is_active: draft.is_active,
          reason: `Updated plan ${code} pricing/quotas`,
        }),
      });
      setBusyId(null);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setNotice(`Saved billing plan '${code}' to PostgreSQL.`);
      onReloadGlobal();
    });
  }

  const csvUrl = `${getPlatformApiBase()}/api/platform/payments/export?${new URLSearchParams({
    ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
    ...(methodFilter !== 'all' ? { payment_method: methodFilter } : {}),
    ...(tenantFilter.trim() ? { tenant_slug: tenantFilter.trim() } : {}),
  }).toString()}`;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setSubTab('payments')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md ${
              subTab === 'payments' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
            }`}
          >
            Payments Queue &amp; Revenue Ledger
          </button>
          <button
            type="button"
            onClick={() => setSubTab('plans')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md ${
              subTab === 'plans' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
            }`}
          >
            Plans &amp; Pricing Catalog ({plans.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('fx')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md ${
              subTab === 'fx' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
            }`}
          >
            <Coins className="w-3.5 h-3.5" />
            FX Rates (USD / YER / SAR)
          </button>
        </div>

        {subTab === 'payments' && (
          <a
            href={csvUrl}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md border border-slate-700 bg-[#0F172A] text-slate-200 hover:text-white"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </a>
        )}
      </div>

      {notice && (
        <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-4 py-2.5">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-4 py-2.5">
          {error}
        </p>
      )}

      {subTab === 'payments' ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 bg-[#0F172A] border border-slate-800 rounded-lg p-3.5 text-xs">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            >
              <option value="all">All Statuses</option>
              <option value="pending">Pending Verification</option>
              <option value="verified">Verified</option>
              <option value="rejected">Rejected</option>
            </select>
            <select
              value={methodFilter}
              onChange={(e) => setMethodFilter(e.target.value)}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            >
              <option value="all">All Methods</option>
              <option value="AL_KURAIMI_MKURAIMI">Al-Kuraimi / mKuraimi</option>
              <option value="JAWALI">Jawali Wallet</option>
              <option value="FLOOSAK">Floosak Wallet</option>
              <option value="ONECASH">ONE Cash Wallet</option>
              <option value="EXCHANGE_HOUSE">Exchange House</option>
              <option value="CASH_OFFICE">Cash Office</option>
              <option value="BANK_TRANSFER">Local Bank Transfer</option>
              <option value="USD_BANK_WIRE">USD Bank Wire</option>
              <option value="kuraimi">Legacy: Al-Kuraimi</option>
              <option value="wire_usd">Legacy: Wire USD</option>
              <option value="bank_transfer">Legacy: Bank Transfer</option>
              <option value="cash">Legacy: Cash</option>
              <option value="other">Other</option>
            </select>
            <input
              type="text"
              value={tenantFilter}
              onChange={(e) => setTenantFilter(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void loadPayments()}
              placeholder="Filter tenant slug..."
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
            />
            {canEdit && (
              <input
                type="text"
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
                placeholder="Review note (required to reject)"
                className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            )}
          </div>

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-start border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                    <th className="py-3 px-4 text-start">Date</th>
                    <th className="py-3 px-4 text-start">Tenant</th>
                    <th className="py-3 px-4 text-start">Method, Wallet &amp; Ref</th>
                    <th className="py-3 px-4 text-end">Amount / FX Snapshot</th>
                    <th className="py-3 px-4 text-start">Status / Receipt</th>
                    {canEdit && <th className="py-3 px-4 text-start">Review</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {payments.map((p) => (
                    <tr key={p.id}>
                      <td dir="ltr" className="py-3 px-4 font-mono text-slate-400 text-start">
                        {formatDateTime(p.created_at)}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-100">{p.tenant_org_name}</div>
                        <div dir="ltr" className="font-mono text-[11px] text-slate-400 text-start">{p.tenant_slug}</div>
                      </td>
                      <td className="py-3 px-4 space-y-0.5">
                        <div className="text-slate-200 font-medium">{p.payment_method_other || p.payment_method}</div>
                        <div dir="ltr" className="font-mono text-[11px] text-sky-300 text-start">
                          Ref: {p.transfer_ref || p.payment_ref || '—'}
                        </div>
                        {(p.wallet_provider || p.exchange_office) && (
                          <div className="text-[11px] text-slate-400">
                            {p.wallet_provider || p.exchange_office}
                          </div>
                        )}
                        {(p.sender_name || p.sender_phone_or_wallet_id) && (
                          <div className="text-[11px] text-slate-400">
                            {p.sender_name || ''}{p.sender_phone_or_wallet_id ? ` · ${p.sender_phone_or_wallet_id}` : ''}
                          </div>
                        )}
                      </td>
                      <td dir="ltr" className="py-3 px-4 text-end font-mono tabular-nums">
                        <div className="font-semibold text-slate-100">${p.amount_usd.toFixed(2)} USD</div>
                        {p.currency && p.currency !== 'USD' && p.amount_original != null && (
                          <div className="text-[10px] text-sky-300">
                            {formatCurrencyAmount(p.amount_original, p.currency)} ({p.fx_regime || 'STANDARD'} @ {p.fx_rate_to_usd})
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 space-y-1">
                        <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${statusBadgeClass(p.status)}`}>
                          {p.status}
                        </span>
                        {p.receipt_ref && <div dir="ltr" className="font-mono text-[11px] text-emerald-300 text-start">{p.receipt_ref}</div>}
                        {p.rejection_reason && <div className="text-[11px] text-red-300">{p.rejection_reason}</div>}
                        <div>
                          <a
                            href={`${getPlatformApiBase()}/api/platform/payments/${encodeURIComponent(p.id)}/receipt`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] text-sky-300 hover:text-sky-200 underline"
                          >
                            <Printer className="w-3 h-3" /> Receipt
                          </a>
                        </div>
                      </td>
                      {canEdit && (
                        <td className="py-3 px-4">
                          {p.status === 'pending' ? (
                            <div className="flex gap-1.5">
                              <button
                                type="button"
                                disabled={busyId === p.id}
                                onClick={() => void handleReview(p.id, 'approve')}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white"
                              >
                                <CheckCircle2 className="w-3 h-3" /> Approve
                              </button>
                              <button
                                type="button"
                                disabled={busyId === p.id}
                                onClick={() => void handleReview(p.id, 'reject')}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-red-800 hover:bg-red-700 text-white"
                              >
                                <XCircle className="w-3 h-3" /> Reject
                              </button>
                            </div>
                          ) : (
                            <span className="text-[11px] text-slate-500">{p.verified_by_email || 'Reviewed'}</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                  {payments.length === 0 && (
                    <tr>
                      <td colSpan={canEdit ? 6 : 5} className="py-8 text-center text-slate-500">
                        No platform subscription payments match the current filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : subTab === 'fx' ? (
        <div className="space-y-5">
          {canEdit && (
            <form onSubmit={handleSaveFxRate} className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4 text-xs">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">Publish Platform FX Rate (Audited)</h3>
                <p className="text-slate-400 mt-0.5">
                  Updates the active conversion rate for new transactions only. Historical posted invoices, payments, settlements, and amendments retain their frozen posting-time FX snapshot.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
                <label className="space-y-1">
                  <span className="text-slate-400">Quote Currency</span>
                  <select value={fxQuote} onChange={(e) => setFxQuote(e.target.value as 'YER' | 'SAR' | 'USD')} className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                    <option value="YER">YER (Yemeni Rial)</option>
                    <option value="SAR">SAR (Saudi Riyal)</option>
                    <option value="USD">USD (Base)</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Regime</span>
                  <select value={fxQuote === 'YER' ? fxRegime : 'STANDARD'} disabled={fxQuote !== 'YER'} onChange={(e) => setFxRegime(e.target.value as 'SANAA' | 'ADEN' | 'STANDARD')} className="w-full px-3 py-2 font-mono bg-[#0B1120] border border-slate-700 rounded text-slate-100">
                    <option value="SANAA">SANAA</option>
                    <option value="ADEN">ADEN</option>
                    <option value="STANDARD">STANDARD</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Units per 1 USD</span>
                  <input type="number" dir="ltr" step="0.0001" min="0.0001" required value={fxRateInput} onChange={(e) => setFxRateInput(e.target.value)} className="w-full px-3 py-2 font-mono tabular-nums bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Source</span>
                  <input type="text" value={fxSource} onChange={(e) => setFxSource(e.target.value)} className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Audit Note</span>
                  <input type="text" value={fxNotes} onChange={(e) => setFxNotes(e.target.value)} placeholder="Market reference note" className="w-full px-3 py-2 bg-[#0B1120] border border-slate-700 rounded text-slate-100" />
                </label>
              </div>
              <button type="submit" className="px-4 py-2 rounded bg-sky-700 hover:bg-sky-600 text-white font-medium">
                Publish Active FX Rate
              </button>
            </form>
          )}

          <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-start border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                    <th className="py-2.5 px-4 text-start">Pair / Regime</th>
                    <th className="py-2.5 px-4 text-end">Rate (per 1 USD)</th>
                    <th className="py-2.5 px-4 text-start">Status</th>
                    <th className="py-2.5 px-4 text-start">Source &amp; Actor</th>
                    <th className="py-2.5 px-4 text-start">Effective At</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {fxRates.map((fx) => (
                    <tr key={fx.id}>
                      <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-100 font-semibold text-start">
                        USD/{fx.quote_currency} · <span className="text-sky-300">{fx.fx_regime}</span>
                      </td>
                      <td dir="ltr" className="py-2.5 px-4 text-end font-mono tabular-nums text-slate-100">
                        {fx.rate_to_usd.toFixed(4)} {fx.quote_currency}
                      </td>
                      <td className="py-2.5 px-4">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${fx.is_active ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800' : 'bg-slate-800 text-slate-400'}`}>
                          {fx.is_active ? 'active' : 'historical'}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-slate-300">
                        <div>{fx.source}</div>
                        <div className="text-[11px] text-slate-500">{fx.created_by}{fx.notes ? ` · ${fx.notes}` : ''}</div>
                      </td>
                      <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-400 text-start">
                        {formatDateTime(fx.effective_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {plans.map((p) => {
            const draft = planDrafts[p.code] ?? p;
            return (
              <div key={p.code} className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-3.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-mono uppercase text-sky-400 font-semibold">{p.code}</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono ${draft.is_active ? 'bg-emerald-950/70 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
                    {draft.is_active ? 'active' : 'inactive'}
                  </span>
                </div>
                <label className="block space-y-1">
                  <span className="text-slate-400">Display Name</span>
                  <input
                    type="text"
                    disabled={!canEdit}
                    value={draft.name}
                    onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, name: e.target.value } }))}
                    className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                  />
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-slate-400">Monthly (USD)</span>
                    <input
                      type="number"
                      step="0.01"
                      disabled={!canEdit}
                      value={draft.monthly_price_usd}
                      onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, monthly_price_usd: Number(e.target.value) } }))}
                      className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Annual (USD)</span>
                    <input
                      type="number"
                      step="0.01"
                      disabled={!canEdit}
                      value={draft.annual_price_usd}
                      onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, annual_price_usd: Number(e.target.value) } }))}
                      className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Max Facilities</span>
                    <input
                      type="number"
                      disabled={!canEdit}
                      value={draft.max_facilities}
                      onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, max_facilities: Number(e.target.value) } }))}
                      className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Max Subcontractors</span>
                    <input
                      type="number"
                      disabled={!canEdit}
                      value={draft.max_subcontractors}
                      onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, max_subcontractors: Number(e.target.value) } }))}
                      className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Max Users</span>
                    <input
                      type="number"
                      disabled={!canEdit}
                      value={draft.max_users}
                      onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, max_users: Number(e.target.value) } }))}
                      className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Storage (MB)</span>
                    <input
                      type="number"
                      disabled={!canEdit}
                      value={draft.max_storage_mb}
                      onChange={(e) => setPlanDrafts((prev) => ({ ...prev, [p.code]: { ...draft, max_storage_mb: Number(e.target.value) } }))}
                      className="w-full px-2.5 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                    />
                  </label>
                </div>
                {canEdit && (
                  <button
                    type="button"
                    disabled={busyId === p.code}
                    onClick={() => void handleSavePlan(p.code)}
                    className="w-full py-2 rounded-md bg-sky-700 hover:bg-sky-600 text-white font-medium disabled:opacity-60"
                  >
                    {busyId === p.code ? 'Saving...' : 'Save Plan Changes'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Platform Announcements Manager
// ---------------------------------------------------------------------------

export function AnnouncementsPanel({
  platformRole,
  tenants,
}: {
  platformRole: PlatformRole;
  tenants: PlatformTenantSummary[];
}) {
  const canEdit = platformRole === 'owner' || platformRole === 'billing_ops';
  const [items, setItems] = useState<PlatformAnnouncementRow[]>([]);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [severity, setSeverity] = useState<'info' | 'warning' | 'maintenance'>('info');
  const [scope, setScope] = useState<'global' | 'plan' | 'tenant'>('global');
  const [targetVal, setTargetVal] = useState('');
  const [dismissible, setDismissible] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    const res = await saFetch<{ announcements: PlatformAnnouncementRow[] }>('/api/platform/announcements');
    if (res.ok) setItems(res.data.announcements);
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setError(null);
    const res = await saFetch<PlatformAnnouncementRow>('/api/platform/announcements', {
      method: 'POST',
      body: JSON.stringify({
        title: title.trim(),
        message: message.trim(),
        severity,
        target_scope: scope,
        target_value: scope === 'global' ? null : targetVal.trim(),
        dismissible,
        is_active: true,
      }),
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setTitle('');
    setMessage('');
    setTargetVal('');
    setNotice('Published announcement banner.');
    await load();
  }

  async function handleToggle(item: PlatformAnnouncementRow) {
    const res = await saFetch(`/api/platform/announcements/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ is_active: !item.is_active }),
    });
    if (res.ok) await load();
  }

  async function handleDelete(id: string) {
    const res = await saFetch(`/api/platform/announcements/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) await load();
  }

  return (
    <div className="space-y-6">
      {canEdit && (
        <form onSubmit={handleCreate} className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4 text-xs">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Megaphone className="w-4 h-4 text-sky-400" />
            Publish Platform Announcement
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Banner title (e.g. Scheduled Maintenance Window)"
              className="md:col-span-2 px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            />
            <select
              value={severity}
              onChange={(e) => setSeverity(e.target.value as typeof severity)}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            >
              <option value="info">Info</option>
              <option value="warning">Warning</option>
              <option value="maintenance">Maintenance</option>
            </select>
          </div>
          <textarea
            rows={2}
            required
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Announcement message shown inside targeted tenant workspaces..."
            className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
          />
          <div className="flex flex-wrap items-center gap-3">
            <select
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as typeof scope);
                setTargetVal('');
              }}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            >
              <option value="global">All Tenants (Global)</option>
              <option value="plan">Specific Plan Tier</option>
              <option value="tenant">Specific Tenant Slug</option>
            </select>
            {scope === 'plan' && (
              <select
                required
                value={targetVal}
                onChange={(e) => setTargetVal(e.target.value)}
                className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                <option value="">Select plan...</option>
                <option value="starter">starter</option>
                <option value="pro">pro</option>
                <option value="enterprise">enterprise</option>
              </select>
            )}
            {scope === 'tenant' && (
              <select
                required
                value={targetVal}
                onChange={(e) => setTargetVal(e.target.value)}
                className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
              >
                <option value="">Select tenant...</option>
                {tenants.map((t) => (
                  <option key={t.slug} value={t.slug}>{t.slug} — {t.org_name}</option>
                ))}
              </select>
            )}
            <label className="inline-flex items-center gap-2 text-slate-300">
              <input type="checkbox" checked={dismissible} onChange={(e) => setDismissible(e.target.checked)} />
              Dismissible
            </label>
            <button
              type="submit"
              className="ms-auto inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-sky-700 hover:bg-sky-600 text-white font-medium"
            >
              <Plus className="w-3.5 h-3.5" /> Publish
            </button>
          </div>
          {notice && <p className="text-emerald-300">{notice}</p>}
          {error && <p className="text-red-300">{error}</p>}
        </form>
      )}

      <div className="space-y-3">
        {items.map((item) => (
          <div key={item.id} className="border border-slate-800 rounded-lg bg-[#0F172A] p-4 flex flex-wrap items-start justify-between gap-4 text-xs">
            <div className="space-y-1 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase ${statusBadgeClass(item.severity)}`}>
                  {item.severity}
                </span>
                <span className="font-mono text-[11px] text-slate-400">
                  {item.target_scope}{item.target_value ? `: ${item.target_value}` : ''}
                </span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono ${item.is_active ? 'bg-emerald-950/70 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
                  {item.is_active ? 'active' : 'paused'}
                </span>
              </div>
              <div className="text-sm font-semibold text-slate-100">{item.title}</div>
              <div className="text-slate-300">{item.message}</div>
              <div className="text-[11px] text-slate-500">By {item.created_by} · {formatDateTime(item.created_at)}</div>
            </div>
            {canEdit && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleToggle(item)}
                  className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                >
                  {item.is_active ? 'Pause' : 'Activate'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete(item.id)}
                  aria-label="Delete announcement"
                  className="p-1.5 rounded bg-red-950/60 hover:bg-red-900 text-red-300"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        ))}
        {items.length === 0 && (
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-8 text-center text-xs text-slate-500">
            No announcements published yet.
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Database Status, Backups & Read-Only Schema Explorer
// ---------------------------------------------------------------------------

export function DatabaseAndBackupsPanel({
  platformRole,
  tenants,
}: {
  platformRole: PlatformRole;
  tenants: PlatformTenantSummary[];
}) {
  const isOwner = platformRole === 'owner';
  const [dbStatus, setDbStatus] = useState<PlatformDbStatus | null>(null);
  const [backups, setBackups] = useState<PlatformBackupRow[]>([]);
  const [selectedSlug, setSelectedSlug] = useState('');
  const [backupNotes, setBackupNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [schemaPlane, setSchemaPlane] = useState<'control' | 'data'>('control');

  async function load() {
    const [sRes, bRes] = await Promise.all([
      saFetch<PlatformDbStatus>('/api/platform/db/status'),
      saFetch<{ backups: PlatformBackupRow[] }>('/api/platform/backups'),
    ]);
    if (sRes.ok) setDbStatus(sRes.data);
    if (bRes.ok) setBackups(bRes.data.backups);
  }

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (!selectedSlug && tenants.length > 0) setSelectedSlug(tenants[0].slug);
  }, [tenants, selectedSlug]);

  const { runWithFeedback: runBackupFeedback, setProgress: setBackupProgress } = useProcessingFeedback();

  async function handleRunBackup(e: FormEvent) {
    e.preventDefault();
    if (!selectedSlug) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const data = await runBackupFeedback(
        async () => {
          setBackupProgress(`Dumping tenant_${selectedSlug} via pg_dump...`, 35);
          const res = await saFetch<PlatformBackupRow>(
            `/api/platform/tenants/${encodeURIComponent(selectedSlug)}/backup`,
            { method: 'POST', body: JSON.stringify({ notes: backupNotes.trim() || undefined }) },
          );
          setBackupProgress('Computing SHA-256 integrity checksum...', 85);
          if (!res.ok) throw new Error(res.error);
          return res.data;
        },
        {
          label: `Running PostgreSQL backup for ${selectedSlug}...`,
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: `Backup completed for ${selectedSlug}`,
        },
      );
      setBackupNotes('');
      setNotice(`Backup created for ${data.db_name} (${formatBytes(data.file_size_bytes)}).`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {dbStatus && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-4 space-y-1">
            <div className="text-xs text-slate-400">Control Plane Database</div>
            <div dir="ltr" className="text-base font-mono font-semibold text-slate-100 text-start">
              {dbStatus.master_db.db_name}
            </div>
            <div className="text-xs text-slate-400">
              {dbStatus.master_db.table_count} tables · {formatBytes(dbStatus.master_db.size_bytes)} · v{dbStatus.master_db.migration_version}
            </div>
          </div>
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-4 space-y-1">
            <div className="text-xs text-slate-400">Isolated Tenant DBs</div>
            <div className="text-2xl font-mono font-semibold text-slate-100">
              {dbStatus.tenant_databases.length}
            </div>
            <div className="text-xs text-slate-400">Database-per-tenant PostgreSQL isolation</div>
          </div>
          <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-4 space-y-1">
            <div className="text-xs text-slate-400">Active PostgreSQL Connections</div>
            <div className="text-2xl font-mono font-semibold text-sky-400">
              {dbStatus.active_connections}
            </div>
            <div className="text-xs text-slate-400">Live from pg_stat_activity</div>
          </div>
        </div>
      )}

      {dbStatus && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800 text-xs font-semibold text-slate-200">
            Per-Tenant Database &amp; Migration Status
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-start border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                  <th className="py-2.5 px-4 text-start">Slug</th>
                  <th className="py-2.5 px-4 text-start">Database</th>
                  <th className="py-2.5 px-4 text-end">Tables</th>
                  <th className="py-2.5 px-4 text-end">Size</th>
                  <th className="py-2.5 px-4 text-start">Migration Version</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {dbStatus.tenant_databases.map((db) => (
                  <tr key={db.db_name}>
                    <td className="py-2.5 px-4 font-mono text-sky-300">{db.slug}</td>
                    <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-200 text-start">{db.db_name}</td>
                    <td className="py-2.5 px-4 text-end font-mono text-slate-300">{db.table_count}</td>
                    <td dir="ltr" className="py-2.5 px-4 text-end font-mono text-slate-300">{formatBytes(db.size_bytes)}</td>
                    <td className="py-2.5 px-4 font-mono">
                      <span className="text-emerald-300">{db.migration_version}</span>{' '}
                      <span className="text-slate-500">({db.migration_status})</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Backups Manifest + Trigger */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Encrypted-Host pg_dump Backups</h3>
            <p className="text-xs text-slate-400">Stored in <code className="font-mono">/var/backups/wts/</code> (mode 0700, outside web root).</p>
          </div>
          {isOwner && (
            <form onSubmit={handleRunBackup} className="flex flex-wrap items-center gap-2 text-xs">
              <select
                value={selectedSlug}
                onChange={(e) => setSelectedSlug(e.target.value)}
                className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
              >
                {tenants.map((t) => (
                  <option key={t.slug} value={t.slug}>{t.slug} ({t.db_name})</option>
                ))}
              </select>
              <input
                type="text"
                value={backupNotes}
                onChange={(e) => setBackupNotes(e.target.value)}
                placeholder="Optional note..."
                className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <button
                type="submit"
                disabled={busy || !selectedSlug}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-sky-700 hover:bg-sky-600 text-white font-medium disabled:opacity-60"
              >
                <Database className="w-3.5 h-3.5" />
                {busy ? 'Dumping...' : 'Run pg_dump'}
              </button>
            </form>
          )}
        </div>
        {notice && <p className="text-xs text-emerald-300">{notice}</p>}
        {error && <p className="text-xs text-red-300">{error}</p>}

        <div className="overflow-x-auto">
          <table className="w-full text-start border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2 px-3 text-start">Timestamp</th>
                <th className="py-2 px-3 text-start">Tenant / DB</th>
                <th className="py-2 px-3 text-end">Size</th>
                <th className="py-2 px-3 text-start">SHA-256</th>
                <th className="py-2 px-3 text-start">Triggered By</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {backups.map((b) => (
                <tr key={b.id}>
                  <td dir="ltr" className="py-2 px-3 font-mono text-slate-400 text-start">{formatDateTime(b.created_at)}</td>
                  <td className="py-2 px-3 font-mono text-slate-200">{b.tenant_slug} · {b.db_name}</td>
                  <td dir="ltr" className="py-2 px-3 text-end font-mono text-slate-300">{formatBytes(b.file_size_bytes)}</td>
                  <td dir="ltr" className="py-2 px-3 font-mono text-[11px] text-slate-400 text-start">{b.sha256 ? b.sha256.slice(0, 16) + '…' : '—'}</td>
                  <td className="py-2 px-3 text-slate-400">{b.created_by}</td>
                </tr>
              ))}
              {backups.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-500">No backups recorded yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Read-only Schema Explorer (code-split inside Super Admin) */}
      <div className="space-y-3 pt-2">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setSchemaPlane('control')}
            className={`px-3 py-1.5 text-xs rounded-md ${
              schemaPlane === 'control' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
            }`}
          >
            Control Plane Schema
          </button>
          <button
            type="button"
            onClick={() => setSchemaPlane('data')}
            className={`px-3 py-1.5 text-xs rounded-md ${
              schemaPlane === 'data' ? 'bg-sky-700 text-white' : 'bg-[#0F172A] border border-slate-800 text-slate-300'
            }`}
          >
            Tenant Data Plane Schema
          </button>
        </div>
        {schemaPlane === 'control' ? (
          <SchemaExplorer
            title="Platform Control Plane Schema"
            databaseName="wac_platform_master"
            schemaFile="backend/master_schema.sql"
            description="Root SaaS registry managing tenant subdomains, super_admins, billing plans, subscriptions, payments, backups, announcements, and immutable platform audit logs."
            tables={CONTROL_PLANE_TABLES}
            showBillingPlans
          />
        ) : (
          <SchemaExplorer
            title="Tenant Data Plane Schema"
            databaseName="tenant_<slug>"
            schemaFile="backend/tenant_schema.sql"
            description="Per-tenant isolated PostgreSQL schema storing facilities, contracts, deliveries, water sources, tankers, trips, CAPAs, invoices, and access audit logs."
            tables={DATA_PLANE_TABLES}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Immutable Audit Logs Viewer + JSON Diff Inspector
// ---------------------------------------------------------------------------

export function AuditLogsPanel() {
  const [logs, setLogs] = useState<PlatformAuditLog[]>([]);
  const [total, setTotal] = useState(0);
  const [actorFilter, setActorFilter] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [tenantFilter, setTenantFilter] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  async function load() {
    const qs = new URLSearchParams();
    if (actorFilter.trim()) qs.set('actor_email', actorFilter.trim());
    if (actionFilter.trim()) qs.set('action', actionFilter.trim());
    if (tenantFilter.trim()) qs.set('target_tenant', tenantFilter.trim());
    const res = await saFetch<{ logs: PlatformAuditLog[]; total: number }>(`/api/platform/audit-logs?${qs.toString()}`);
    if (res.ok) {
      setLogs(res.data.logs);
      setTotal(res.data.total);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const exportUrl = `${getPlatformApiBase()}/api/platform/audit-logs/export?${new URLSearchParams({
    ...(actorFilter.trim() ? { actor_email: actorFilter.trim() } : {}),
    ...(actionFilter.trim() ? { action: actionFilter.trim() } : {}),
    ...(tenantFilter.trim() ? { target_tenant: tenantFilter.trim() } : {}),
  }).toString()}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2.5 bg-[#0F172A] border border-slate-800 rounded-lg p-3.5 text-xs">
        <input
          type="text"
          value={actorFilter}
          onChange={(e) => setActorFilter(e.target.value)}
          placeholder="Actor email..."
          className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
        />
        <input
          type="text"
          value={actionFilter}
          onChange={(e) => setActionFilter(e.target.value)}
          placeholder="Action (e.g. payment.approved)..."
          className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
        />
        <input
          type="text"
          value={tenantFilter}
          onChange={(e) => setTenantFilter(e.target.value)}
          placeholder="Target tenant slug..."
          className="px-3 py-1.5 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
        />
        <button
          type="button"
          onClick={() => void load()}
          className="px-3.5 py-1.5 rounded bg-sky-700 hover:bg-sky-600 text-white font-medium"
        >
          Filter ({total})
        </button>
        <a
          href={exportUrl}
          className="ms-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-slate-700 text-slate-200 hover:text-white"
        >
          <Download className="w-3.5 h-3.5" /> Export CSV
        </a>
      </div>

      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-start border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400">
                <th className="py-3 px-4 text-start">Timestamp</th>
                <th className="py-3 px-4 text-start">Actor</th>
                <th className="py-3 px-4 text-start">Action</th>
                <th className="py-3 px-4 text-start">Tenant</th>
                <th className="py-3 px-4 text-start">Reason / IP</th>
                <th className="py-3 px-4 text-start">Diff</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {logs.map((log) => (
                <tr key={log.id} className="align-top">
                  <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-400 whitespace-nowrap text-start">
                    {formatDateTime(log.created_at)}
                  </td>
                  <td className="py-2.5 px-4">
                    <div dir="ltr" className="font-mono text-slate-200 text-start">{log.actor_email}</div>
                    <div className="text-[10px] font-mono uppercase text-slate-500">{log.actor_role}</div>
                  </td>
                  <td dir="ltr" className="py-2.5 px-4 font-mono text-sky-300 text-start">{log.action}</td>
                  <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-300 text-start">{log.target_tenant || '—'}</td>
                  <td className="py-2.5 px-4">
                    <div className="text-slate-200">{log.reason || '—'}</div>
                    {(log.ip_address || log.request_id) && (
                      <div dir="ltr" className="font-mono text-[10px] text-slate-500 text-start">
                        {log.ip_address || '—'}
                        {log.request_id ? ` · Ref: ${log.request_id}` : ''}
                      </div>
                    )}
                    {expandedId === log.id && (
                      <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-2">
                        <pre dir="ltr" className="p-2 rounded bg-[#0B1120] border border-slate-800 font-mono text-[11px] text-amber-200 overflow-x-auto text-start">
                          Before: {JSON.stringify(log.before_state, null, 2)}
                        </pre>
                        <pre dir="ltr" className="p-2 rounded bg-[#0B1120] border border-slate-800 font-mono text-[11px] text-emerald-200 overflow-x-auto text-start">
                          After: {JSON.stringify(log.after_state, null, 2)}
                        </pre>
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-4">
                    {(log.before_state || log.after_state) && (
                      <button
                        type="button"
                        onClick={() => setExpandedId(expandedId === log.id ? null : log.id)}
                        className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 font-mono text-[11px]"
                      >
                        {expandedId === log.id ? 'Hide' : 'JSON'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {logs.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">No audit log entries found.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Security, Password Rotation, TOTP 2FA & Platform Operators (Owner)
// ---------------------------------------------------------------------------

export function SecurityAndAccountPanel({
  user,
  onUserUpdated,
  onSignedOutAll,
}: {
  user: SuperAdminUser;
  onUserUpdated: (next: SuperAdminUser) => void;
  onSignedOutAll: () => void;
}) {
  const isOwner = user.platform_role === 'owner';

  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // TOTP
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [disablePw, setDisablePw] = useState('');

  // Operators (owner only)
  const [operators, setOperators] = useState<PlatformOperatorRow[]>([]);
  const [opEmail, setOpEmail] = useState('');
  const [opName, setOpName] = useState('');
  const [opRole, setOpRole] = useState<PlatformRole>('support_readonly');
  const [newOpSecret, setNewOpSecret] = useState<{ email: string; tempPassword: string } | null>(null);

  async function loadOperators() {
    if (!isOwner) return;
    const res = await saFetch<{ operators: PlatformOperatorRow[] }>('/api/platform/operators');
    if (res.ok) setOperators(res.data.operators);
  }

  useEffect(() => {
    void loadOperators();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner]);

  const { runWithFeedback: runSecFeedback } = useProcessingFeedback();

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setError(null);
    try {
      const data = await runSecFeedback(
        async () => {
          const res = await saFetch<{ user: SuperAdminUser; session_version: number }>(
            '/api/platform/auth/change-password',
            { method: 'POST', body: JSON.stringify({ current_password: curPw, new_password: newPw }) },
          );
          if (!res.ok) throw new Error(res.error);
          return res.data;
        },
        {
          label: 'Rotating password & refreshing secure session...',
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: 'Password updated successfully',
        },
      );
      setCurPw('');
      setNewPw('');
      onUserUpdated(data.user);
      setNotice(`Password rotated and session cookie refreshed (session v${data.session_version}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to rotate password.');
    }
  }

  async function handleLogoutAll() {
    setNotice(null);
    setError(null);
    const res = await saFetch('/api/platform/auth/logout-all', { method: 'POST' });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onSignedOutAll();
  }

  async function handleSetupTotp() {
    setNotice(null);
    setError(null);
    const res = await saFetch<{ secret: string; otpauth_uri: string }>('/api/platform/auth/totp/setup', {
      method: 'POST',
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setTotpSetup(res.data);
  }

  async function handleVerifyTotp(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setError(null);
    try {
      await runSecFeedback(
        async () => {
          const res = await saFetch<{ totp_enabled: boolean }>('/api/platform/auth/totp/verify', {
            method: 'POST',
            body: JSON.stringify({ code: totpCode.trim() }),
          });
          if (!res.ok) throw new Error(res.error);
        },
        {
          label: 'Verifying 2FA TOTP authenticator code...',
          mode: 'blocking',
          delayShowMs: 0,
          successMessage: 'TOTP Two-Factor Authentication enabled',
        },
      );
      setTotpSetup(null);
      setTotpCode('');
      onUserUpdated({ ...user, totp_enabled: true });
      setNotice('TOTP Two-Factor Authentication is now enabled on your account.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid TOTP code.');
    }
  }

  async function handleDisableTotp(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setError(null);
    const res = await saFetch<{ totp_enabled: boolean }>('/api/platform/auth/totp/disable', {
      method: 'POST',
      body: JSON.stringify({ current_password: disablePw }),
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setDisablePw('');
    onUserUpdated({ ...user, totp_enabled: false });
    setNotice('TOTP Two-Factor Authentication disabled.');
  }

  async function handleCreateOperator(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setError(null);
    const res = await saFetch<{ operator: PlatformOperatorRow; temporary_password: string }>(
      '/api/platform/operators',
      {
        method: 'POST',
        body: JSON.stringify({ email: opEmail.trim(), full_name: opName.trim(), platform_role: opRole }),
      },
    );
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setNewOpSecret({ email: res.data.operator.email, tempPassword: res.data.temporary_password });
    setOpEmail('');
    setOpName('');
    setNotice(`Created platform operator ${res.data.operator.email}.`);
    await loadOperators();
  }

  async function handleUpdateOperator(opId: string, patch: { platform_role?: PlatformRole; is_active?: boolean }) {
    const res = await saFetch(`/api/platform/operators/${encodeURIComponent(opId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    await loadOperators();
  }

  return (
    <div className="space-y-6">
      {notice && (
        <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/70 rounded-md px-4 py-2.5">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-300 bg-red-950/50 border border-red-900/70 rounded-md px-4 py-2.5">
          {error}
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Password Rotation & Sessions */}
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <KeyRound className="w-4 h-4 text-sky-400" />
            Password &amp; Active Sessions
          </div>
          <form onSubmit={handleChangePassword} className="space-y-3 text-xs">
            <label className="block space-y-1">
              <span className="text-slate-400">Current Password</span>
              <input
                type="password"
                dir="ltr"
                required
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-slate-400">New Strong Password (12+ chars, upper, lower, digit, symbol)</span>
              <input
                type="password"
                dir="ltr"
                required
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="submit"
                className="px-4 py-2 rounded-md bg-sky-700 hover:bg-sky-600 text-white font-medium"
              >
                Rotate Password
              </button>
              <button
                type="button"
                onClick={() => void handleLogoutAll()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-red-950/70 hover:bg-red-900 border border-red-800/70 text-red-200"
              >
                <LogOut className="w-3.5 h-3.5" />
                Sign Out All Devices
              </button>
            </div>
          </form>
        </div>

        {/* TOTP 2FA */}
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <ShieldCheck className="w-4 h-4 text-teal-400" />
              Two-Factor Authentication (TOTP)
            </div>
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono ${user.totp_enabled ? 'bg-emerald-950/70 text-emerald-300' : 'bg-slate-800 text-slate-400'}`}>
              {user.totp_enabled ? 'ENABLED' : 'OPTIONAL'}
            </span>
          </div>

          {user.totp_enabled ? (
            <form onSubmit={handleDisableTotp} className="space-y-3 text-xs">
              <p className="text-slate-400">Your super_admin account requires a 6-digit authenticator code on every sign-in.</p>
              <input
                type="password"
                dir="ltr"
                required
                value={disablePw}
                onChange={(e) => setDisablePw(e.target.value)}
                placeholder="Confirm current password to disable 2FA"
                className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              />
              <button
                type="submit"
                className="px-3.5 py-2 rounded-md bg-red-900 hover:bg-red-800 text-white"
              >
                Disable TOTP 2FA
              </button>
            </form>
          ) : totpSetup ? (
            <form onSubmit={handleVerifyTotp} className="space-y-3 text-xs">
              <p className="text-slate-300">Add this RFC 6238 secret to Google Authenticator / 1Password, then enter the 6-digit code:</p>
              <code dir="ltr" className="block px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-teal-300 select-all break-all">
                {totpSetup.secret}
              </code>
              <code dir="ltr" className="block px-3 py-1.5 rounded bg-[#0B1120] border border-slate-800 font-mono text-[10px] text-slate-400 break-all">
                {totpSetup.otpauth_uri}
              </code>
              <div className="flex gap-2">
                <input
                  type="text"
                  dir="ltr"
                  required
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="123456"
                  className="w-36 px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
                />
                <button
                  type="submit"
                  className="px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-600 text-white font-medium"
                >
                  Verify &amp; Enable
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-3 text-xs">
              <p className="text-slate-400 leading-relaxed">
                Protect platform control-plane access with RFC 6238 time-based one-time passwords (compatible with Google Authenticator, Authy, and 1Password).
              </p>
              <button
                type="button"
                onClick={() => void handleSetupTotp()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-teal-700 hover:bg-teal-600 text-white font-medium"
              >
                <Shield className="w-3.5 h-3.5" />
                Set Up Authenticator App
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Platform Operators Directory (Owner Only) */}
      {isOwner && (
        <div className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <UserPlus className="w-4 h-4 text-sky-400" />
            Platform Operators &amp; RBAC Roles (Owner Only)
          </div>

          <form onSubmit={handleCreateOperator} className="grid grid-cols-1 md:grid-cols-4 gap-2.5 text-xs">
            <input
              type="email"
              dir="ltr"
              required
              value={opEmail}
              onChange={(e) => setOpEmail(e.target.value)}
              placeholder="operator@wts-ye.online"
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
            />
            <input
              type="text"
              required
              value={opName}
              onChange={(e) => setOpName(e.target.value)}
              placeholder="Full Name"
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            />
            <select
              value={opRole}
              onChange={(e) => setOpRole(e.target.value as PlatformRole)}
              className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 font-mono text-slate-100"
            >
              <option value="support_readonly">support_readonly</option>
              <option value="billing_ops">billing_ops</option>
              <option value="owner">owner</option>
            </select>
            <button
              type="submit"
              className="px-4 py-2 rounded-md bg-sky-700 hover:bg-sky-600 text-white font-medium"
            >
              Add Operator
            </button>
          </form>

          {newOpSecret && (
            <div className="rounded-lg border border-amber-700/80 bg-amber-950/40 p-3.5 text-xs space-y-1">
              <div className="font-semibold text-amber-300">
                One-time initial password for {newOpSecret.email} (shown once):
              </div>
              <code dir="ltr" className="block px-3 py-1.5 rounded bg-[#0B1120] font-mono text-amber-200 select-all">
                {newOpSecret.tempPassword}
              </code>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-start border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 px-3 text-start">Operator</th>
                  <th className="py-2 px-3 text-start">Role</th>
                  <th className="py-2 px-3 text-start">2FA</th>
                  <th className="py-2 px-3 text-start">Last Login</th>
                  <th className="py-2 px-3 text-start">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {operators.map((op) => (
                  <tr key={op.id}>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-slate-100">{op.full_name}</div>
                      <div dir="ltr" className="font-mono text-[11px] text-slate-400 text-start">{op.email}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <select
                        disabled={op.id === user.id}
                        value={op.platform_role}
                        onChange={(e) => void handleUpdateOperator(op.id, { platform_role: e.target.value as PlatformRole })}
                        className="px-2 py-1 rounded bg-[#0B1120] border border-slate-700 font-mono text-[11px] text-slate-200"
                      >
                        <option value="owner">owner</option>
                        <option value="billing_ops">billing_ops</option>
                        <option value="support_readonly">support_readonly</option>
                      </select>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-300">{op.totp_enabled ? 'ON' : 'OFF'}</td>
                    <td dir="ltr" className="py-2.5 px-3 font-mono text-slate-400 text-start">{formatDateTime(op.last_login_at)}</td>
                    <td className="py-2.5 px-3">
                      <button
                        type="button"
                        disabled={op.id === user.id}
                        onClick={() => void handleUpdateOperator(op.id, { is_active: !op.is_active })}
                        className={`px-2.5 py-1 rounded font-mono text-[11px] disabled:opacity-50 ${
                          op.is_active ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/70' : 'bg-red-950/70 text-red-300 border border-red-800/70'
                        }`}
                      >
                        {op.is_active ? 'active' : 'disabled'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
