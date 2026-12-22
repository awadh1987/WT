import { FormEvent, useState } from 'react';
import { Check, CreditCard, Eye, FileText, X } from 'lucide-react';
import {
  ClientInvoice,
  InvoicePayment,
  PaymentMethodCode,
  PortalRole,
  SubcontractorInvoice,
  TenantWorkspaceData,
} from '../types/erp';
import { formatPaymentMethodLabel, formatUsd } from '../utils/erpLogic';
import { InvoicePreviewModal } from './InvoicePreviewModal';
import { PaymentModal } from './PaymentModal';

interface InvoicingModuleProps {
  mode: 'client' | 'subcontractor';
  role: PortalRole;
  workspace: TenantWorkspaceData;
  isWriteBlocked: boolean;
  onGenerateClientInvoice: (params: {
    periodStart: string;
    periodEnd: string;
    clientName: string;
    isCreditAdjustment: boolean;
    adjustmentReason?: string;
  }) => void;
  onUpdateClientInvoiceStatus: (invoiceId: string, status: 'issued' | 'void') => void;
  onSubmitSubInvoice: (params: {
    periodStart: string;
    periodEnd: string;
    waybillBundleRef?: string;
  }) => void;
  onReviewSubInvoice: (invoiceId: string, decision: 'approved' | 'rejected') => void;
  onRecordPayment: (params: {
    invoiceType: 'client' | 'subcontractor';
    invoiceId: string;
    invoiceNo: string;
    amountUsd: number;
    paymentMethod: PaymentMethodCode;
    paymentMethodOther?: string;
    referenceNo: string;
    receiptName?: string;
    notes?: string;
    autoConfirm: boolean;
  }) => void;
  onDecidePayment: (paymentId: string, decision: 'confirmed' | 'rejected') => void;
}

export function InvoicingModule({
  mode,
  role,
  workspace,
  isWriteBlocked,
  onGenerateClientInvoice,
  onUpdateClientInvoiceStatus,
  onSubmitSubInvoice,
  onReviewSubInvoice,
  onRecordPayment,
  onDecidePayment,
}: InvoicingModuleProps) {
  // Default to February 2026 so Verified deliveries generate immediately on first click
  const [periodStart, setPeriodStart] = useState('2026-02-01');
  const [periodEnd, setPeriodEnd] = useState('2026-02-28');
  const [clientName, setClientName] = useState('WHO Yemen — Aden Field Office');
  const [isCreditAdj, setIsCreditAdj] = useState(false);
  const [adjReason, setAdjReason] = useState('');
  const [waybillBundleRef, setWaybillBundleRef] = useState('BUNDLE-MAR-2026-SIGNED.pdf');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [previewInvoice, setPreviewInvoice] = useState<
    { type: 'client' | 'subcontractor'; invoice: ClientInvoice | SubcontractorInvoice } | null
  >(null);
  const [paymentTarget, setPaymentTarget] = useState<{
    type: 'client' | 'subcontractor';
    id: string;
    invoiceNo: string;
    remainingUsd: number;
  } | null>(null);

  function applyQuickPreset(preset: 'jan' | 'feb' | 'mar' | 'q1') {
    if (preset === 'jan') {
      setPeriodStart('2026-01-01');
      setPeriodEnd('2026-01-31');
    } else if (preset === 'feb') {
      setPeriodStart('2026-02-01');
      setPeriodEnd('2026-02-28');
    } else if (preset === 'mar') {
      setPeriodStart('2026-03-01');
      setPeriodEnd('2026-03-31');
    } else {
      setPeriodStart('2026-01-01');
      setPeriodEnd('2026-03-31');
    }
  }

  function handleGenerateSubmit(e: FormEvent) {
    e.preventDefault();
    setActionError(null);
    setActionSuccess(null);
    try {
      if (mode === 'client') {
        onGenerateClientInvoice({
          periodStart,
          periodEnd,
          clientName,
          isCreditAdjustment: isCreditAdj,
          adjustmentReason: adjReason,
        });
        setActionSuccess(`Generated Client Invoice from Verified deliveries (${periodStart} to ${periodEnd}).`);
        setIsCreditAdj(false);
        setAdjReason('');
      } else {
        onSubmitSubInvoice({
          periodStart,
          periodEnd,
          waybillBundleRef,
        });
        setActionSuccess(`Submitted Subcontractor Invoice for Admin approval (${periodStart} to ${periodEnd}).`);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to generate invoice.');
    }
  }

  const filteredPayments = workspace.payments.filter((p) => p.invoiceType === mode);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {mode === 'client' ? 'Client Invoicing (WHO Yemen LTA)' : 'Subcontractor Invoicing & Payouts'}
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            {mode === 'client'
              ? 'Compile invoices strictly from WHO-Verified deliveries with duplicate-period protection, white-label PDF preview, and receipt tracking.'
              : 'Submit fleet haulage invoices from delivered volume, review approvals, and track Al-Kuraimi / Bank / Wire / Other payouts.'}
          </p>
        </div>
      </div>

      {/* Generator Bar (Admin for Client mode; Subcontractor or Admin for Subcontractor mode) */}
      {((mode === 'client' && role === 'wac_admin') ||
        (mode === 'subcontractor' && (role === 'subcontractor' || role === 'wac_admin'))) && (
        <form
          onSubmit={handleGenerateSubmit}
          className="border border-slate-800 rounded-lg bg-[#0F172A] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-slate-100">
              {mode === 'client'
                ? 'Generate Client Invoice from Verified Deliveries'
                : 'Submit Subcontractor Invoice from Delivered Volume'}
            </h3>
            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-slate-500">Range preset:</span>
              {(['jan', 'feb', 'mar', 'q1'] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => applyQuickPreset(preset)}
                  className="px-2 py-1 font-mono uppercase text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
            <div className="space-y-1">
              <label htmlFor="inv-start" className="block text-xs text-slate-400">
                Period Start
              </label>
              <input
                id="inv-start"
                type="date"
                value={periodStart}
                onChange={(e) => setPeriodStart(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="inv-end" className="block text-xs text-slate-400">
                Period End
              </label>
              <input
                id="inv-end"
                type="date"
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
              />
            </div>

            {mode === 'client' ? (
              <div className="space-y-1">
                <label htmlFor="inv-client-name" className="block text-xs text-slate-400">
                  Client / Agency Name
                </label>
                <input
                  id="inv-client-name"
                  type="text"
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                />
              </div>
            ) : (
              <div className="space-y-1">
                <label htmlFor="inv-wb-bundle" className="block text-xs text-slate-400">
                  Signed Waybill Bundle Ref
                </label>
                <input
                  id="inv-wb-bundle"
                  type="text"
                  value={waybillBundleRef}
                  onChange={(e) => setWaybillBundleRef(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                />
              </div>
            )}

            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              {mode === 'client' ? 'Generate from Verified' : 'Submit Invoice'}
            </button>
          </div>

          {mode === 'client' && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-1">
              <label className="inline-flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={isCreditAdj}
                  onChange={(e) => setIsCreditAdj(e.target.checked)}
                />
                Credit / Adjustment Invoice (overrides duplicate-period guard)
              </label>
              {isCreditAdj && (
                <input
                  type="text"
                  aria-label="Adjustment reason"
                  value={adjReason}
                  onChange={(e) => setAdjReason(e.target.value)}
                  placeholder="Required adjustment reason..."
                  className="flex-1 px-3 py-1.5 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                />
              )}
            </div>
          )}

          {actionError && (
            <p role="alert" className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
              {actionError}
            </p>
          )}
          {actionSuccess && (
            <p role="status" className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2">
              {actionSuccess}
            </p>
          )}
        </form>
      )}

      {/* Invoices Table */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">
            {mode === 'client' ? 'Client Invoices' : 'Subcontractor Invoices'}
          </h3>
          <span className="text-xs font-mono text-slate-400">
            {mode === 'client' ? workspace.clientInvoices.length : workspace.subcontractorInvoices.length} total
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-4">Invoice No</th>
                <th className="py-2.5 px-4">{mode === 'client' ? 'Client' : 'Subcontractor'}</th>
                <th className="py-2.5 px-4">Period</th>
                <th className="py-2.5 px-4 text-right">Volume (m³)</th>
                <th className="py-2.5 px-4 text-right">Total (USD)</th>
                <th className="py-2.5 px-4 text-right">Paid (USD)</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {mode === 'client'
                ? workspace.clientInvoices.map((inv) => {
                    const remaining = Math.max(0, inv.totalUsd - inv.paidUsd);
                    return (
                      <tr key={inv.id} className="hover:bg-slate-800/30">
                        <td className="py-3 px-4 font-mono font-medium text-slate-100 whitespace-nowrap">
                          {inv.invoiceNo}
                        </td>
                        <td className="py-3 px-4 text-slate-300">{inv.clientName}</td>
                        <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                          {inv.periodStart} → {inv.periodEnd}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                          {inv.totalM3.toFixed(1)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
                          {formatUsd(inv.totalUsd)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-400">
                          {formatUsd(inv.paidUsd)}
                        </td>
                        <td className="py-3 px-4 capitalize font-medium text-slate-200 whitespace-nowrap">
                          {inv.status.replace('_', ' ')}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                          <button
                            type="button"
                            onClick={() => setPreviewInvoice({ type: 'client', invoice: inv })}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-slate-200 bg-slate-800 hover:bg-slate-700 rounded"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            PDF
                          </button>
                          {role === 'wac_admin' && inv.status === 'draft' && (
                            <button
                              type="button"
                              onClick={() => {
                                try {
                                  setActionError(null);
                                  onUpdateClientInvoiceStatus(inv.id, 'issued');
                                } catch (err) {
                                  setActionError(err instanceof Error ? err.message : 'Blocked');
                                }
                              }}
                              className="px-2.5 py-1 text-white rounded"
                              style={{ backgroundColor: 'var(--brand-primary)' }}
                            >
                              Issue
                            </button>
                          )}
                          {inv.status !== 'void' && remaining > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setPaymentTarget({
                                  type: 'client',
                                  id: inv.id,
                                  invoiceNo: inv.invoiceNo,
                                  remainingUsd: remaining,
                                })
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900/60 border border-emerald-800/70 rounded"
                            >
                              <CreditCard className="w-3.5 h-3.5" aria-hidden="true" />
                              {role === 'client_who' ? 'Submit Receipt' : 'Record Payment'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                : workspace.subcontractorInvoices.map((inv) => {
                    const remaining = Math.max(0, inv.totalUsd - inv.paidUsd);
                    return (
                      <tr key={inv.id} className="hover:bg-slate-800/30">
                        <td className="py-3 px-4 font-mono font-medium text-slate-100 whitespace-nowrap">
                          {inv.invoiceNo}
                        </td>
                        <td className="py-3 px-4 text-slate-300">{inv.subcontractorName}</td>
                        <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                          {inv.periodStart} → {inv.periodEnd}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-200">
                          {inv.totalM3.toFixed(1)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
                          {formatUsd(inv.totalUsd)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-400">
                          {formatUsd(inv.paidUsd)}
                        </td>
                        <td className="py-3 px-4 capitalize font-medium text-slate-200 whitespace-nowrap">
                          {inv.status.replace('_', ' ')}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap space-x-2">
                          <button
                            type="button"
                            onClick={() => setPreviewInvoice({ type: 'subcontractor', invoice: inv })}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-slate-200 bg-slate-800 hover:bg-slate-700 rounded"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            PDF
                          </button>
                          {role === 'wac_admin' && inv.status === 'submitted' && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  try {
                                    setActionError(null);
                                    onReviewSubInvoice(inv.id, 'approved');
                                  } catch (err) {
                                    setActionError(err instanceof Error ? err.message : 'Blocked');
                                  }
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-emerald-300 bg-emerald-950/60 border border-emerald-800/70 rounded"
                              >
                                <Check className="w-3 h-3" aria-hidden="true" />
                                Approve
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  try {
                                    setActionError(null);
                                    onReviewSubInvoice(inv.id, 'rejected');
                                  } catch (err) {
                                    setActionError(err instanceof Error ? err.message : 'Blocked');
                                  }
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-red-300 bg-red-950/50 border border-red-800/60 rounded"
                              >
                                <X className="w-3 h-3" aria-hidden="true" />
                                Reject
                              </button>
                            </>
                          )}
                          {role === 'wac_admin' &&
                            (inv.status === 'approved' || inv.status === 'partially_paid') &&
                            remaining > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPaymentTarget({
                                    type: 'subcontractor',
                                    id: inv.id,
                                    invoiceNo: inv.invoiceNo,
                                    remainingUsd: remaining,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-white rounded"
                                style={{ backgroundColor: 'var(--brand-primary)' }}
                              >
                                <CreditCard className="w-3.5 h-3.5" aria-hidden="true" />
                                Pay Fleet
                              </button>
                            )}
                        </td>
                      </tr>
                    );
                  })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Payments Ledger */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">
            {mode === 'client' ? 'Client Payment Receipts Ledger' : 'Subcontractor Payouts Ledger'}
          </h3>
          <span className="text-xs font-mono text-slate-400">{filteredPayments.length} records</span>
        </div>

        {filteredPayments.length === 0 ? (
          <div className="p-6 text-xs text-slate-400">No payments recorded yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Date</th>
                  <th className="py-2.5 px-4">Invoice</th>
                  <th className="py-2.5 px-4">Method</th>
                  <th className="py-2.5 px-4">Reference</th>
                  <th className="py-2.5 px-4 text-right">Amount (USD)</th>
                  <th className="py-2.5 px-4">Status</th>
                  {role === 'wac_admin' && <th className="py-2.5 px-4 text-right">Confirm</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredPayments.map((pay: InvoicePayment) => (
                  <tr key={pay.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-mono text-slate-400">{pay.paidAt}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-200">{pay.invoiceNo}</td>
                    <td className="py-2.5 px-4 text-slate-300">{formatPaymentMethodLabel(pay)}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-400">
                      {pay.referenceNo}
                      {pay.receiptName ? ` · ${pay.receiptName}` : ''}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
                      {formatUsd(pay.amountUsd)}
                    </td>
                    <td className="py-2.5 px-4 capitalize font-medium">
                      <span
                        className={
                          pay.status === 'confirmed'
                            ? 'text-emerald-400'
                            : pay.status === 'rejected'
                            ? 'text-red-400'
                            : 'text-amber-400'
                        }
                      >
                        {pay.status}
                      </span>
                    </td>
                    {role === 'wac_admin' && (
                      <td className="py-2.5 px-4 text-right space-x-2 whitespace-nowrap">
                        {pay.status === 'pending' && (
                          <>
                            <button
                              type="button"
                              onClick={() => onDecidePayment(pay.id, 'confirmed')}
                              className="px-2.5 py-1 text-emerald-300 bg-emerald-950/60 border border-emerald-800/70 rounded"
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              onClick={() => onDecidePayment(pay.id, 'rejected')}
                              className="px-2.5 py-1 text-red-300 bg-red-950/50 border border-red-800/60 rounded"
                            >
                              Reject
                            </button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* White-Label Invoice PDF Preview */}
      {previewInvoice && (
        <InvoicePreviewModal
          branding={workspace.branding}
          invoiceType={previewInvoice.type}
          invoice={previewInvoice.invoice}
          onClose={() => setPreviewInvoice(null)}
        />
      )}

      {/* Payment Recording Modal */}
      {paymentTarget && (
        <PaymentModal
          title={
            paymentTarget.type === 'client'
              ? role === 'client_who'
                ? 'Submit Client Payment Receipt'
                : 'Record Client Payment'
              : 'Record Subcontractor Payout'
          }
          subtitle={`Invoice ${paymentTarget.invoiceNo} · Remaining balance ${formatUsd(paymentTarget.remainingUsd)}`}
          defaultAmountUsd={paymentTarget.remainingUsd}
          allowAutoConfirm={role === 'wac_admin'}
          onClose={() => setPaymentTarget(null)}
          onSubmit={(data) => {
            try {
              setActionError(null);
              if (isWriteBlocked) {
                throw new Error(
                  'HTTP 402 Payment Required: Subscription is suspended. Settle your billing invoice to resume writes.',
                );
              }
              onRecordPayment({
                invoiceType: paymentTarget.type,
                invoiceId: paymentTarget.id,
                invoiceNo: paymentTarget.invoiceNo,
                ...data,
              });
              setPaymentTarget(null);
              setActionSuccess(
                `Recorded ${formatUsd(data.amountUsd)} payment on ${paymentTarget.invoiceNo}.`,
              );
            } catch (err) {
              setActionError(err instanceof Error ? err.message : 'Unable to record payment.');
              setPaymentTarget(null);
            }
          }}
        />
      )}
    </div>
  );
}
