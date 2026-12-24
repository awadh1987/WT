import { FormEvent, useState } from 'react';
import { Upload, X } from 'lucide-react';
import { PaymentMethodCode } from '../types/erp';
import { PAYMENT_METHODS, formatUsd, validatePaymentInput } from '../utils/erpLogic';
import { useAsyncLock, useUnsavedChangesGuard } from '../hooks/useAsyncLock';
import { ActionButton } from './ActionButton';

interface NetPayableBreakdown {
  grossAmountUsd: number;
  retentionUsd: number;
  penaltiesUsd: number;
  advancesUsd: number;
  netPayableUsd: number;
}

interface PaymentModalProps {
  title: string;
  subtitle: string;
  defaultAmountUsd: number;
  counterpartyLabel?: string;
  counterpartyName?: string;
  netPayableBreakdown?: NetPayableBreakdown;
  allowAutoConfirm?: boolean;
  onClose: () => void;
  onSubmit: (data: {
    amountUsd: number;
    paymentMethod: PaymentMethodCode;
    paymentMethodOther?: string;
    referenceNo: string;
    receiptName?: string;
    notes?: string;
    autoConfirm: boolean;
  }) => void | Promise<void>;
}

export function PaymentModal({
  title,
  subtitle,
  defaultAmountUsd,
  counterpartyLabel,
  counterpartyName,
  netPayableBreakdown,
  allowAutoConfirm = false,
  onClose,
  onSubmit,
}: PaymentModalProps) {
  const { isLocked, runLocked } = useAsyncLock();
  const [amount, setAmount] = useState(defaultAmountUsd > 0 ? defaultAmountUsd.toFixed(2) : '');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethodCode>('kuraimi');
  const [paymentMethodOther, setPaymentMethodOther] = useState('');
  const [referenceNo, setReferenceNo] = useState('');
  const [receiptName, setReceiptName] = useState('');
  const [notes, setNotes] = useState('');
  const [autoConfirm, setAutoConfirm] = useState(allowAutoConfirm);
  const [error, setError] = useState<string | null>(null);

  useUnsavedChangesGuard(Boolean(referenceNo.trim() || notes.trim() || receiptName));

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runLocked('record-payment', async () => {
      setError(null);
      const parsedAmount = Number(amount);
      try {
        validatePaymentInput({
          amountUsd: parsedAmount,
          paymentMethod,
          paymentMethodOther,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Invalid payment input.');
        return;
      }

      try {
        await onSubmit({
          amountUsd: parsedAmount,
          paymentMethod,
          paymentMethodOther: paymentMethod === 'other' ? paymentMethodOther.trim() : undefined,
          referenceNo: referenceNo.trim() || `REF-${Date.now().toString().slice(-6)}`,
          receiptName: receiptName || undefined,
          notes: notes.trim() || undefined,
          autoConfirm,
        });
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
      <div className="w-full max-w-md border border-slate-700 rounded-lg bg-[#0F172A] p-6 space-y-4 my-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 id="payment-modal-title" className="text-base font-semibold text-slate-50">
              {title}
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

        {(counterpartyName || netPayableBreakdown) && (
          <div className="rounded-md border border-slate-800 bg-[#0B1120] p-3 text-xs space-y-1.5">
            {counterpartyName && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">{counterpartyLabel ?? 'Counterparty'}</span>
                <span className="font-medium text-slate-100 text-right">{counterpartyName}</span>
              </div>
            )}
            {netPayableBreakdown && (
              <dl className="pt-1.5 mt-1.5 border-t border-slate-800/80 space-y-1 font-mono tabular-nums">
                <div className="flex justify-between text-slate-400">
                  <dt className="font-sans">Gross Cost</dt>
                  <dd>{formatUsd(netPayableBreakdown.grossAmountUsd)}</dd>
                </div>
                <div className="flex justify-between text-amber-300/90">
                  <dt className="font-sans">Retention</dt>
                  <dd>- {formatUsd(netPayableBreakdown.retentionUsd)}</dd>
                </div>
                <div className="flex justify-between text-amber-300/90">
                  <dt className="font-sans">Penalties</dt>
                  <dd>- {formatUsd(netPayableBreakdown.penaltiesUsd)}</dd>
                </div>
                <div className="flex justify-between text-amber-300/90">
                  <dt className="font-sans">Advances</dt>
                  <dd>- {formatUsd(netPayableBreakdown.advancesUsd)}</dd>
                </div>
                <div className="flex justify-between text-emerald-300 font-semibold border-t border-slate-800 pt-1">
                  <dt className="font-sans">Net Payable</dt>
                  <dd>{formatUsd(netPayableBreakdown.netPayableUsd)}</dd>
                </div>
              </dl>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="pay-amount" className="block text-xs font-medium text-slate-300">
              Amount (USD)
            </label>
            <input
              id="pay-amount"
              type="number"
              step="0.01"
              min="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder={formatUsd(defaultAmountUsd)}
              className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pay-method" className="block text-xs font-medium text-slate-300">
              Payment Method
            </label>
            <select
              id="pay-method"
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value as PaymentMethodCode)}
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 focus:outline-none focus:border-[#1E8FBC]"
            >
              {PAYMENT_METHODS.map((m) => (
                <option key={m.code} value={m.code}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          {paymentMethod === 'other' && (
            <div className="space-y-1.5">
              <label htmlFor="pay-method-other" className="block text-xs font-medium text-slate-300">
                Specify Custom Payment Method
              </label>
              <input
                id="pay-method-other"
                type="text"
                value={paymentMethodOther}
                onChange={(e) => setPaymentMethodOther(e.target.value)}
                placeholder="e.g. Regional Bank Escrow Transfer"
                className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="pay-ref" className="block text-xs font-medium text-slate-300">
              Transaction Reference / Voucher No.
            </label>
            <input
              id="pay-ref"
              type="text"
              value={referenceNo}
              onChange={(e) => setReferenceNo(e.target.value)}
              placeholder="e.g. KRM-88912 or SWIFT-MT103"
              className="w-full px-3 py-2 text-sm font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pay-receipt" className="block text-xs font-medium text-slate-300">
              Payment Receipt / Transfer Slip (PDF or Image)
            </label>
            <label
              htmlFor="pay-receipt"
              className="flex items-center justify-between gap-2 px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-300 hover:border-slate-500 cursor-pointer"
            >
              <span className="truncate font-mono">
                {receiptName || 'Attach receipt file (optional)...'}
              </span>
              <Upload className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
              <input
                id="pay-receipt"
                type="file"
                accept=".pdf,.png,.jpg,.jpeg"
                onChange={(e) => setReceiptName(e.target.files?.[0]?.name ?? '')}
                className="sr-only"
              />
            </label>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pay-notes" className="block text-xs font-medium text-slate-300">
              Notes
            </label>
            <input
              id="pay-notes"
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Optional remittance note"
              className="w-full px-3 py-2 text-sm bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#1E8FBC]"
            />
          </div>

          {allowAutoConfirm && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={autoConfirm}
                onChange={(e) => setAutoConfirm(e.target.checked)}
              />
              Mark payment as Confirmed immediately and update invoice balance
            </label>
          )}

          {error && (
            <p role="alert" className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-300 hover:text-white bg-slate-800 rounded-md"
            >
              Cancel
            </button>
            <ActionButton
              type="submit"
              loading={isLocked('record-payment')}
              loadingLabel="Submitting..."
              className="px-4 py-2 text-xs font-medium text-white rounded-md"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              Record Payment
            </ActionButton>
          </div>
        </form>
      </div>
    </div>
  );
}
