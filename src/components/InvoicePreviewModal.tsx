import { CheckCircle2, Printer, X } from 'lucide-react';
import {
  Client,
  ClientInvoice,
  Contract,
  Subcontractor,
  SubcontractorInvoice,
  TenantBranding,
} from '../types/erp';
import { formatUsd } from '../utils/erpLogic';

interface InvoicePreviewModalProps {
  branding: TenantBranding;
  invoiceType: 'client' | 'subcontractor';
  invoice: ClientInvoice | SubcontractorInvoice;
  client?: Client;
  contract?: Contract;
  subcontractor?: Subcontractor;
  onClose: () => void;
}

export function InvoicePreviewModal({
  branding,
  invoiceType,
  invoice,
  client,
  contract,
  subcontractor,
  onClose,
}: InvoicePreviewModalProps) {
  const isClient = invoiceType === 'client';
  const clientInv = isClient ? (invoice as ClientInvoice) : null;
  const subInv = !isClient ? (invoice as SubcontractorInvoice) : null;

  const counterparty = isClient
    ? clientInv?.clientName || client?.clientName || 'Client'
    : subInv?.vendorName || subInv?.subcontractorName || subcontractor?.vendorName || 'Subcontractor';
  const counterpartyCode = isClient ? client?.clientCode : subInv?.vendorCode ?? subcontractor?.vendorCode;

  const currency = isClient ? clientInv?.currency || client?.currency || 'USD' : 'USD';
  const subtotal = isClient ? clientInv!.subtotalUsd : subInv!.grossAmountUsd ?? subInv!.totalUsd;
  const tax = isClient ? clientInv!.taxUsd : 0;
  const retention = subInv?.retentionUsd ?? 0;
  const penalties = subInv?.penaltiesUsd ?? 0;
  const advances = subInv?.advancesUsd ?? 0;
  const effectiveTotal = isClient ? clientInv!.totalUsd : subInv!.netPayableUsd ?? subInv!.totalUsd;
  const balanceDue = Math.max(0, effectiveTotal - invoice.paidUsd);

  const bankDetails = !isClient && subcontractor?.bankDetails
    ? subcontractor.bankDetails
    : branding.bankDetails;

  const contractReferenceText = isClient
    ? contract
      ? `Contract: ${contract.contractRef} · ${contract.contractName}`
      : client
        ? `Client Profile: ${client.clientName} (${client.clientCode})`
        : 'Client Service Contract'
    : `Payment Certificate${subInv?.waybillBundleRef ? ` · Waybill Bundle: ${subInv.waybillBundleRef}` : ''}`;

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
            {isClient ? 'Client Invoice' : 'Subcontractor Payment Certificate'} · {invoice.invoiceNo}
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
                {isClient ? 'CLIENT TAX INVOICE' : 'PAYMENT CERTIFICATE'}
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
              <div className="text-[11px] font-mono text-slate-500">Currency: {currency}</div>
            </div>
          </div>

          {/* Parties & Period */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 text-xs">
            <div className="space-y-1">
              <div className="font-semibold text-slate-500">
                {isClient ? 'Bill To (Client)' : 'Payable To (Subcontractor / Vendor)'}
              </div>
              <div className="text-sm font-semibold text-slate-900">
                {counterparty}
                {counterpartyCode ? (
                  <span className="ml-2 text-xs font-mono text-slate-500">({counterpartyCode})</span>
                ) : null}
              </div>
              <div className="text-slate-600">{contractReferenceText}</div>
              {!isClient && subcontractor?.contactPerson && (
                <div className="text-slate-500">
                  Attn: {subcontractor.contactPerson} · {subcontractor.phone}
                </div>
              )}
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
              <tr className="text-white" style={{ backgroundColor: branding.primaryColor }}>
                <th className="py-2.5 px-3 font-medium">Facility &amp; Service Description</th>
                {!isClient && <th className="py-2.5 px-3 font-medium text-center">PoD</th>}
                <th className="py-2.5 px-3 text-right font-medium">Qty (m³)</th>
                <th className="py-2.5 px-3 text-right font-medium">
                  Unit Rate ({isClient ? '$/m³' : 'Cost'})
                </th>
                <th className="py-2.5 px-3 text-right font-medium">Line Total (USD)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {invoice.lines.map((line, idx) => (
                <tr key={`${line.facilityId}-${idx}`}>
                  <td className="py-3 px-3 text-slate-800">
                    <div>{line.description}</div>
                    {(line.rateCode || line.truckPlate) && (
                      <div className="text-[10px] font-mono text-slate-500">
                        {line.rateCode ? `Rate: ${line.rateCode}` : ''}
                        {line.rateCode && line.truckPlate ? ' · ' : ''}
                        {line.truckPlate ? `Truck: ${line.truckPlate}` : ''}
                      </div>
                    )}
                  </td>
                  {!isClient && (
                    <td className="py-3 px-3 text-center whitespace-nowrap">
                      {line.podSigned === false ? (
                        <span className="text-[10px] font-semibold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded">
                          Unsigned
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-700">
                          <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                          Signed
                        </span>
                      )}
                    </td>
                  )}
                  <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800">
                    {line.qtyM3.toFixed(2)}
                    {line.rateType === 'per_trip' && line.tripCount ? (
                      <span className="block text-[10px] text-slate-500">
                        {line.tripCount} trip{line.tripCount === 1 ? '' : 's'}
                      </span>
                    ) : null}
                  </td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-800">
                    ${line.unitRateM3.toFixed(4)}
                    {line.rateType === 'per_trip' ? '/trip' : ''}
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
              <div className="font-semibold text-slate-900">
                {isClient ? 'Remittance / Bank Details' : 'Vendor Payout Bank Details'}
              </div>
              <div className="text-slate-700">Bank: {bankDetails.bankName}</div>
              <div className="text-slate-700">Account Name: {bankDetails.accountName}</div>
              <div className="text-slate-700 font-mono">
                Account No: {bankDetails.accountNumber}
              </div>
              <div className="text-slate-700 font-mono">
                SWIFT / IBAN: {bankDetails.ibanOrSwift} ({bankDetails.currency})
              </div>
            </div>

            <dl className="space-y-2 text-xs font-mono tabular-nums">
              <div className="flex justify-between text-slate-600">
                <dt className="font-sans">{isClient ? 'Subtotal' : 'Gross Cost'}</dt>
                <dd>{formatUsd(subtotal)}</dd>
              </div>
              {isClient ? (
                <div className="flex justify-between text-slate-600">
                  <dt className="font-sans">Tax</dt>
                  <dd>{formatUsd(tax)}</dd>
                </div>
              ) : (
                <>
                  <div className="flex justify-between text-amber-800">
                    <dt className="font-sans">Less: Retention</dt>
                    <dd>- {formatUsd(retention)}</dd>
                  </div>
                  <div className="flex justify-between text-amber-800">
                    <dt className="font-sans">Less: Penalties</dt>
                    <dd>- {formatUsd(penalties)}</dd>
                  </div>
                  <div className="flex justify-between text-amber-800">
                    <dt className="font-sans">Less: Advances</dt>
                    <dd>- {formatUsd(advances)}</dd>
                  </div>
                </>
              )}
              <div className="flex justify-between text-sm font-bold text-slate-900 border-t border-slate-300 pt-2">
                <dt className="font-sans">{isClient ? 'Invoice Total' : 'Net Payable'}</dt>
                <dd>{formatUsd(effectiveTotal)}</dd>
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
