import { Printer, X } from 'lucide-react';
import { ClientInvoice, SubcontractorInvoice, TenantBranding } from '../types/erp';
import { formatUsd } from '../utils/erpLogic';

interface InvoicePreviewModalProps {
  branding: TenantBranding;
  invoiceType: 'client' | 'subcontractor';
  invoice: ClientInvoice | SubcontractorInvoice;
  onClose: () => void;
}

export function InvoicePreviewModal({
  branding,
  invoiceType,
  invoice,
  onClose,
}: InvoicePreviewModalProps) {
  const isClient = invoiceType === 'client';
  const counterparty = isClient
    ? (invoice as ClientInvoice).clientName
    : (invoice as SubcontractorInvoice).subcontractorName;
  const subtotal = isClient ? (invoice as ClientInvoice).subtotalUsd : invoice.totalUsd;
  const tax = isClient ? (invoice as ClientInvoice).taxUsd : 0;
  const balanceDue = Math.max(0, invoice.totalUsd - invoice.paidUsd);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="invoice-pdf-title"
      className="fixed inset-0 z-50 bg-black/80 overflow-y-auto p-4 sm:p-8 flex items-start justify-center"
    >
      <div className="w-full max-w-3xl bg-white text-slate-900 rounded-lg shadow-2xl overflow-hidden my-auto">
        {/* Modal Toolbar (hidden in print) */}
        <div className="px-6 py-3 bg-slate-900 text-slate-100 flex items-center justify-between gap-4 print:hidden">
          <span id="invoice-pdf-title" className="text-xs font-mono">
            White-Label Invoice Preview · {invoice.invoiceNo}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-md"
              style={{ backgroundColor: branding.primaryColor }}
            >
              <Printer className="w-3.5 h-3.5" aria-hidden="true" />
              Print / Save PDF
            </button>
            <button
              type="button"
              aria-label="Close invoice preview"
              onClick={onClose}
              className="p-1.5 text-slate-300 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Printable White-Label Invoice Sheet */}
        <div className="p-8 sm:p-10 space-y-8">
          {/* Header with Dynamic Brand Bar */}
          <div
            className="flex flex-col sm:flex-row sm:items-start justify-between gap-6 pb-6 border-b-2"
            style={{ borderColor: branding.primaryColor }}
          >
            <div className="space-y-2">
              <img
                src={branding.logoUrl}
                alt={branding.displayName}
                referrerPolicy="no-referrer"
                className="h-12 w-auto object-contain"
              />
              <h2 className="text-lg font-bold text-slate-900">{branding.displayName}</h2>
              <p className="text-xs text-slate-600 font-mono flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="whitespace-nowrap">Tax ID: {branding.taxId}</span>
                <span aria-hidden="true">·</span>
                <span className="whitespace-nowrap">{branding.supportEmail}</span>
                <span aria-hidden="true">·</span>
                <span className="whitespace-nowrap">{branding.supportPhone}</span>
              </p>
            </div>

            <div className="sm:text-right space-y-1 shrink-0">
              <div
                className="text-xl font-bold tracking-tight whitespace-nowrap"
                style={{ color: branding.primaryColor }}
              >
                {isClient ? 'CLIENT TAX INVOICE' : 'SUBCONTRACTOR PAYABLE'}
              </div>
              <div className="text-sm font-mono font-semibold text-slate-900">
                {invoice.invoiceNo}
              </div>
              <div className="text-xs text-slate-600">
                Status:{' '}
                <strong className="uppercase text-slate-900">
                  {invoice.status.replace('_', ' ')}
                </strong>
              </div>
            </div>
          </div>

          {/* Parties & Period */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 text-xs">
            <div className="space-y-1">
              <div className="font-semibold text-slate-500">
                {isClient ? 'Bill To (Client)' : 'Payable To (Subcontractor)'}
              </div>
              <div className="text-sm font-semibold text-slate-900">{counterparty}</div>
              <div className="text-slate-600">
                {isClient ? 'Contract Reference: UNICEF / WHO LTA LRPS-9176019' : 'Fleet Haulage Subcontract'}
              </div>
            </div>

            <dl className="space-y-1 sm:text-right font-mono tabular-nums">
              <div className="flex sm:justify-end gap-3">
                <dt className="text-slate-500 font-sans">Billing Period:</dt>
                <dd className="text-slate-900">
                  {invoice.periodStart} to {invoice.periodEnd}
                </dd>
              </div>
              <div className="flex sm:justify-end gap-3">
                <dt className="text-slate-500 font-sans">Due Date:</dt>
                <dd className="text-slate-900">{invoice.dueDate}</dd>
              </div>
              <div className="flex sm:justify-end gap-3">
                <dt className="text-slate-500 font-sans">Total Volume:</dt>
                <dd className="text-slate-900">
                  {invoice.totalM3.toLocaleString('en-US')} m³ ({invoice.totalLiters.toLocaleString('en-US')} L)
                </dd>
              </div>
            </dl>
          </div>

          {/* Line Items */}
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr
                className="text-white"
                style={{ backgroundColor: branding.primaryColor }}
              >
                <th className="py-2.5 px-3 font-medium">Facility &amp; Service Description</th>
                <th className="py-2.5 px-3 text-right font-medium">Qty (m³)</th>
                <th className="py-2.5 px-3 text-right font-medium">Unit Rate ($/m³)</th>
                <th className="py-2.5 px-3 text-right font-medium">Line Total (USD)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {invoice.lines.map((line, idx) => (
                <tr key={`${line.facilityId}-${idx}`}>
                  <td className="py-3 px-3 text-slate-800">{line.description}</td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800">
                    {line.qtyM3.toFixed(2)}
                  </td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800">
                    ${line.unitRateM3.toFixed(4)}
                  </td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                    {formatUsd(line.lineTotalUsd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Totals & Bank Remittance */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-8 pt-2">
            <div className="bg-slate-50 border border-slate-200 rounded-md p-4 text-xs space-y-1">
              <div className="font-semibold text-slate-900">Remittance / Bank Details</div>
              <div className="text-slate-700">Bank: {branding.bankDetails.bankName}</div>
              <div className="text-slate-700">Account Name: {branding.bankDetails.accountName}</div>
              <div className="text-slate-700 font-mono">
                Account No: {branding.bankDetails.accountNumber}
              </div>
              <div className="text-slate-700 font-mono">
                SWIFT / IBAN: {branding.bankDetails.ibanOrSwift} ({branding.bankDetails.currency})
              </div>
            </div>

            <dl className="space-y-2 text-xs font-mono tabular-nums">
              <div className="flex justify-between text-slate-600">
                <dt className="font-sans">Subtotal</dt>
                <dd>{formatUsd(subtotal)}</dd>
              </div>
              {isClient && (
                <div className="flex justify-between text-slate-600">
                  <dt className="font-sans">Tax</dt>
                  <dd>{formatUsd(tax)}</dd>
                </div>
              )}
              <div className="flex justify-between text-sm font-bold text-slate-900 border-t border-slate-300 pt-2">
                <dt className="font-sans">Invoice Total</dt>
                <dd>{formatUsd(invoice.totalUsd)}</dd>
              </div>
              <div className="flex justify-between text-emerald-700">
                <dt className="font-sans">Confirmed Paid</dt>
                <dd>- {formatUsd(invoice.paidUsd)}</dd>
              </div>
              <div className="flex justify-between text-sm font-bold text-slate-900 border-t border-slate-300 pt-2">
                <dt className="font-sans">Balance Due</dt>
                <dd>{formatUsd(balanceDue)}</dd>
              </div>
            </dl>
          </div>

          {invoice.notes && (
            <div className="text-xs text-slate-600 border-t border-slate-200 pt-4">
              <strong className="text-slate-800">Notes:</strong> {invoice.notes}
            </div>
          )}

          <div className="text-[11px] text-slate-500 border-t border-slate-200 pt-4">
            {branding.footerText}
          </div>
        </div>
      </div>
    </div>
  );
}
