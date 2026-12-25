import { FormEvent, useMemo, useState } from 'react';
import { CalendarDays, Check, CreditCard, Eye, FileText, Printer, ShieldAlert, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import {
  Client,
  ClientInvoice,
  Contract,
  InvoicePayment,
  PortalRole,
  Subcontractor,
  SubcontractorInvoice,
  TenantWorkspaceData,
} from '../types/erp';
import {
  calculateSubcontractorGrossCost,
  calculateSubcontractorNetPayable,
  formatPaymentMethodLabel,
  formatUsd,
  getFacilitySubUnitRate,
  partitionDeliveriesByPodGate,
} from '../utils/erpLogic';
import { buildPrintableReceiptHtml, formatCurrencyAmount, getPaymentMethodDisplayLabel } from '../utils/fxAndWallets';
import { InvoicePreviewModal } from './InvoicePreviewModal';
import { AttachmentChipBar } from './AttachmentChipBar';
import { PaymentModal, PaymentSubmitPayload } from './PaymentModal';
import { GuidedEmptyState } from './ui/GuidedEmptyState';

interface InvoicingModuleProps {
  mode: 'client' | 'subcontractor';
  role: PortalRole;
  workspace: TenantWorkspaceData;
  selectedClientId: string;
  selectedSubcontractorId: string;
  onChangeMode: (nextMode: 'client' | 'subcontractor') => void;
  isWriteBlocked: boolean;
  onGenerateClientInvoice: (params: {
    periodStart: string;
    periodEnd: string;
    clientId?: string;
    contractId?: string;
    clientName: string;
    isCreditAdjustment: boolean;
    adjustmentReason?: string;
  }) => void;
  onUpdateClientInvoiceStatus: (invoiceId: string, status: 'issued' | 'void') => void;
  onSubmitSubInvoice: (params: {
    periodStart: string;
    periodEnd: string;
    subcontractorId?: string;
    clientId?: string;
    retentionUsd?: number;
    penaltiesUsd?: number;
    advancesUsd?: number;
    waybillBundleRef?: string;
  }) => SubcontractorInvoice;
  onReviewSubInvoice: (invoiceId: string, decision: 'approved' | 'rejected') => void;
  onRecordPayment: (
    params: PaymentSubmitPayload & {
      invoiceType: 'client' | 'subcontractor';
      invoiceId: string;
      invoiceNo: string;
    },
  ) => void;
  onDecidePayment: (paymentId: string, decision: 'confirmed' | 'rejected') => void;
  onNavigate?: (tab: string) => void;
}

export function InvoicingModule({
  mode,
  role,
  workspace,
  selectedClientId,
  selectedSubcontractorId,
  onChangeMode,
  isWriteBlocked,
  onGenerateClientInvoice,
  onUpdateClientInvoiceStatus,
  onSubmitSubInvoice,
  onReviewSubInvoice,
  onRecordPayment,
  onDecidePayment,
  onNavigate,
}: InvoicingModuleProps) {
  const { t } = useI18n();
  const clientMap = useMemo(() => {
    const m = new Map<string, Client>();
    for (const c of workspace.clients) m.set(c.clientId, c);
    return m;
  }, [workspace.clients]);

  const contractMap = useMemo(() => {
    const m = new Map<string, Contract>();
    for (const c of workspace.contracts) m.set(c.contractId, c);
    return m;
  }, [workspace.contracts]);

  const subMap = useMemo(() => {
    const m = new Map<string, Subcontractor>();
    for (const s of workspace.subcontractors) m.set(s.subcontractorId, s);
    return m;
  }, [workspace.subcontractors]);

  const activeClient = selectedClientId !== 'all' ? clientMap.get(selectedClientId) : undefined;
  const activeSub =
    selectedSubcontractorId !== 'all' ? subMap.get(selectedSubcontractorId) : undefined;

  // Default to February 2026 so seeded Verified & unsigned PoD deliveries are visible immediately
  const [periodStart, setPeriodStart] = useState('2026-02-01');
  const [periodEnd, setPeriodEnd] = useState('2026-02-28');
  const [formClientId, setFormClientId] = useState<string>(
    selectedClientId !== 'all' ? selectedClientId : workspace.clients[0]?.clientId ?? '',
  );
  const [formSubId, setFormSubId] = useState<string>(
    selectedSubcontractorId !== 'all'
      ? selectedSubcontractorId
      : workspace.subcontractors[0]?.subcontractorId ?? '',
  );
  const [clientNameOverride, setClientNameOverride] = useState('');
  const [isCreditAdj, setIsCreditAdj] = useState(false);
  const [adjReason, setAdjReason] = useState('');
  const [waybillBundleRef, setWaybillBundleRef] = useState('BUNDLE-2026-02-SIGNED.pdf');
  const [retentionInput, setRetentionInput] = useState('0');
  const [penaltiesInput, setPenaltiesInput] = useState('0');
  const [advancesInput, setAdvancesInput] = useState('0');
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
    counterpartyLabel: string;
    counterpartyName: string;
    netPayableBreakdown?: {
      grossAmountUsd: number;
      retentionUsd: number;
      penaltiesUsd: number;
      advancesUsd: number;
      netPayableUsd: number;
    };
  } | null>(null);

  // Resolved generator target IDs (keep synchronized with global selector when active)
  const effectiveFormClientId =
    selectedClientId !== 'all' ? selectedClientId : formClientId || workspace.clients[0]?.clientId || '';
  const effectiveFormSubId =
    selectedSubcontractorId !== 'all'
      ? selectedSubcontractorId
      : formSubId || workspace.subcontractors[0]?.subcontractorId || '';

  const formClientObj = clientMap.get(effectiveFormClientId);
  const formSubObj = subMap.get(effectiveFormSubId);
  const displayedClientName = clientNameOverride || formClientObj?.clientName || 'Client';

  // Live PoD Gate & Net Payable preview for Subcontractor Payment Certificate generator
  const podGatePreview = useMemo(() => {
    if (mode !== 'subcontractor') return null;
    const inPeriod = workspace.deliveries.filter((d) => {
      if (d.deliveryDate < periodStart || d.deliveryDate > periodEnd) return false;
      if (d.status === 'Rejected' || d.qtyLiters <= 0) return false;
      if (effectiveFormSubId && d.subcontractorId && d.subcontractorId !== effectiveFormSubId) {
        return false;
      }
      if (selectedClientId !== 'all') {
        const fac = workspace.facilities.find((f) => f.id === d.facilityId);
        if ((d.clientId ?? fac?.clientId) !== selectedClientId) return false;
      }
      return true;
    });
    const partitioned = partitionDeliveriesByPodGate(inPeriod, { strictBoolean: true });
    let grossUsd = 0;
    for (const d of partitioned.eligible) {
      const fac = workspace.facilities.find((f) => f.id === d.facilityId);
      if (!fac) continue;
      const rateRow = workspace.subcontractorRates.find(
        (r) =>
          r.facilityId === fac.id &&
          (!effectiveFormSubId || r.subcontractorId === effectiveFormSubId),
      );
      const rateType = rateRow?.rateType ?? 'per_m3';
      const costRateUsd =
        rateRow?.costRateUsd && rateRow.costRateUsd > 0
          ? rateRow.costRateUsd
          : getFacilitySubUnitRate(fac, workspace.subcontractorRates, effectiveFormSubId);
      grossUsd += calculateSubcontractorGrossCost({
        verifiedM3: d.deliveredM3 ?? d.qtyLiters / 1000,
        costRateUsd,
        rateType,
        tripCount: d.tripCount ?? 1,
      });
    }
    const retentionUsd = Math.max(0, Number(retentionInput) || 0);
    const penaltiesUsd = Math.max(0, Number(penaltiesInput) || 0);
    const advancesUsd = Math.max(0, Number(advancesInput) || 0);
    const netPayableUsd = calculateSubcontractorNetPayable({
      grossAmountUsd: grossUsd,
      retentionUsd,
      penaltiesUsd,
      advancesUsd,
    });
    return {
      eligibleCount: partitioned.eligible.length,
      quarantined: partitioned.quarantined,
      grossUsd,
      retentionUsd,
      penaltiesUsd,
      advancesUsd,
      netPayableUsd,
    };
  }, [
    mode,
    workspace.deliveries,
    workspace.facilities,
    workspace.subcontractorRates,
    periodStart,
    periodEnd,
    effectiveFormSubId,
    selectedClientId,
    retentionInput,
    penaltiesInput,
    advancesInput,
  ]);

  const visibleClientInvoices = useMemo(() => {
    if (selectedClientId === 'all') return workspace.clientInvoices;
    return workspace.clientInvoices.filter((inv) => inv.clientId === selectedClientId);
  }, [workspace.clientInvoices, selectedClientId]);

  const visibleSubInvoices = useMemo(() => {
    return workspace.subcontractorInvoices.filter((inv) => {
      if (selectedSubcontractorId !== 'all' && inv.subcontractorId !== selectedSubcontractorId) {
        return false;
      }
      if (selectedClientId !== 'all' && inv.clientId && inv.clientId !== selectedClientId) {
        return false;
      }
      return true;
    });
  }, [workspace.subcontractorInvoices, selectedClientId, selectedSubcontractorId]);

  const visibleInvoiceIds = useMemo(() => {
    return new Set(
      mode === 'client'
        ? visibleClientInvoices.map((i) => i.id)
        : visibleSubInvoices.map((i) => i.id),
    );
  }, [mode, visibleClientInvoices, visibleSubInvoices]);

  const filteredPayments = workspace.payments.filter(
    (p) => p.invoiceType === mode && visibleInvoiceIds.has(p.invoiceId),
  );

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
        const matchedContract = workspace.contracts.find(
          (c) => c.clientId === effectiveFormClientId,
        );
        onGenerateClientInvoice({
          periodStart,
          periodEnd,
          clientId: effectiveFormClientId || undefined,
          contractId: matchedContract?.contractId,
          clientName: displayedClientName,
          isCreditAdjustment: isCreditAdj,
          adjustmentReason: adjReason,
        });
        setActionSuccess(
          `Generated Client Invoice for ${formClientObj?.clientCode ?? 'client'} from verified deliveries (${periodStart} to ${periodEnd}).`,
        );
        setIsCreditAdj(false);
        setAdjReason('');
        setClientNameOverride('');
      } else {
        if (podGatePreview && podGatePreview.eligibleCount === 0) {
          throw new Error(
            'PoD Gate blocked certificate generation: no signed Waybill/PoD deliveries found in the selected period.',
          );
        }
        const created = onSubmitSubInvoice({
          periodStart,
          periodEnd,
          subcontractorId: effectiveFormSubId || undefined,
          clientId: selectedClientId !== 'all' ? selectedClientId : undefined,
          retentionUsd: Math.max(0, Number(retentionInput) || 0),
          penaltiesUsd: Math.max(0, Number(penaltiesInput) || 0),
          advancesUsd: Math.max(0, Number(advancesInput) || 0),
          waybillBundleRef,
        });
        setActionSuccess(
          `Submitted Payment Certificate ${created.invoiceNo} (Net Payable ${formatUsd(created.netPayableUsd ?? created.totalUsd)}). Unsigned PoD trips were excluded by the PoD Gate.`,
        );
        setRetentionInput('0');
        setPenaltiesInput('0');
        setAdvancesInput('0');
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to generate invoice.');
    }
  }

  const previewClientObj = previewInvoice
    ? clientMap.get(previewInvoice.invoice.clientId ?? '')
    : undefined;
  const previewContractObj = previewInvoice
    ? contractMap.get(previewInvoice.invoice.contractId ?? '')
    : undefined;
  const previewSubObj =
    previewInvoice && previewInvoice.type === 'subcontractor'
      ? subMap.get((previewInvoice.invoice as SubcontractorInvoice).subcontractorId)
      : undefined;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-50">
            {mode === 'client'
              ? `Client Invoicing${activeClient ? ` — ${activeClient.clientName} (${activeClient.clientCode})` : ''}`
              : `Subcontractor Payment Certificates${activeSub ? ` — ${activeSub.vendorName} (${activeSub.vendorCode})` : ''}`}
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            {mode === 'client'
              ? 'Compile invoices strictly from client-verified deliveries with duplicate-period protection, white-label PDF preview, and receipt tracking.'
              : 'Generate payment certificates strictly from PoD-signed trips, apply retention/penalties/advances, and track vendor payouts.'}
          </p>
        </div>

        {/* Explicit Tab Toggle for Admin between Client Invoices & Subcontractor Payment Certificates */}
        {role === 'wac_admin' && (
          <div
            role="tablist"
            aria-label="Switch invoicing ledger"
            className="inline-flex items-center p-1 bg-[#0F172A] border border-slate-800 rounded-lg shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'client'}
              onClick={() => onChangeMode('client')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                mode === 'client' ? 'text-white' : 'text-slate-300 hover:text-white'
              }`}
              style={mode === 'client' ? { backgroundColor: 'var(--brand-primary)' } : undefined}
            >
              Client Invoices
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'subcontractor'}
              onClick={() => onChangeMode('subcontractor')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md whitespace-nowrap ${
                mode === 'subcontractor' ? 'text-white' : 'text-slate-300 hover:text-white'
              }`}
              style={
                mode === 'subcontractor' ? { backgroundColor: 'var(--brand-primary)' } : undefined
              }
            >
              Subcontractor Payment Certificates
            </button>
          </div>
        )}
      </div>

      {/* Generator Bar */}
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
                : 'Generate Subcontractor Payment Certificate (PoD-Gated)'}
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
                <label htmlFor="inv-client-select" className="block text-xs text-slate-400">
                  Client / Agency
                </label>
                <select
                  id="inv-client-select"
                  value={effectiveFormClientId}
                  onChange={(e) => {
                    setFormClientId(e.target.value);
                    setClientNameOverride('');
                  }}
                  disabled={selectedClientId !== 'all'}
                  className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-70"
                >
                  {workspace.clients.map((c) => (
                    <option key={c.clientId} value={c.clientId}>
                      {c.clientCode} — {c.clientName}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="space-y-1">
                <label htmlFor="inv-sub-select" className="block text-xs text-slate-400">
                  Subcontractor / Vendor
                </label>
                <select
                  id="inv-sub-select"
                  value={effectiveFormSubId}
                  onChange={(e) => setFormSubId(e.target.value)}
                  disabled={selectedSubcontractorId !== 'all'}
                  className="w-full px-3 py-2 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100 disabled:opacity-70"
                >
                  {workspace.subcontractors.map((s) => (
                    <option key={s.subcontractorId} value={s.subcontractorId}>
                      {s.vendorCode} — {s.vendorName}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="submit"
              disabled={mode === 'subcontractor' && podGatePreview?.eligibleCount === 0}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              {mode === 'client' ? 'Generate from Verified' : 'Issue Payment Certificate'}
            </button>
          </div>

          {mode === 'client' ? (
            <div className="space-y-3 pt-1">
              <div className="space-y-1 max-w-md">
                <label htmlFor="inv-client-name" className="block text-xs text-slate-400">
                  Bill-To Display Label (Optional Override)
                </label>
                <input
                  id="inv-client-name"
                  type="text"
                  value={displayedClientName}
                  onChange={(e) => setClientNameOverride(e.target.value)}
                  className="w-full px-3 py-1.5 text-xs bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                />
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-3">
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
            </div>
          ) : (
            <div className="space-y-4 pt-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="space-y-1">
                  <label htmlFor="inv-wb-bundle" className="block text-xs text-slate-400">
                    Signed Waybill Bundle Ref
                  </label>
                  <input
                    id="inv-wb-bundle"
                    type="text"
                    value={waybillBundleRef}
                    onChange={(e) => setWaybillBundleRef(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="inv-retention" className="block text-xs text-slate-400">
                    Retention (USD)
                  </label>
                  <input
                    id="inv-retention"
                    type="number"
                    min="0"
                    step="0.01"
                    value={retentionInput}
                    onChange={(e) => setRetentionInput(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="inv-penalties" className="block text-xs text-slate-400">
                    Penalties (USD)
                  </label>
                  <input
                    id="inv-penalties"
                    type="number"
                    min="0"
                    step="0.01"
                    value={penaltiesInput}
                    onChange={(e) => setPenaltiesInput(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="inv-advances" className="block text-xs text-slate-400">
                    Advances (USD)
                  </label>
                  <input
                    id="inv-advances"
                    type="number"
                    min="0"
                    step="0.01"
                    value={advancesInput}
                    onChange={(e) => setAdvancesInput(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs font-mono bg-[#0B1120] border border-slate-700 rounded-md text-slate-100"
                  />
                </div>
              </div>

              {/* Live PoD Gate & Net Payable Preview */}
              {podGatePreview && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
                  <div
                    className={`rounded-md border px-3.5 py-2.5 flex items-start gap-2.5 ${
                      podGatePreview.quarantined.length > 0
                        ? 'border-amber-700/60 bg-amber-950/25 text-amber-200'
                        : 'border-emerald-800/60 bg-emerald-950/20 text-emerald-200'
                    }`}
                  >
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-0.5">
                      <div className="font-medium">
                        PoD Gate: {podGatePreview.eligibleCount} signed trip
                        {podGatePreview.eligibleCount === 1 ? '' : 's'} eligible ·{' '}
                        {podGatePreview.quarantined.length} unsigned trip
                        {podGatePreview.quarantined.length === 1 ? '' : 's'} blocked
                      </div>
                      {podGatePreview.quarantined.length > 0 && (
                        <div className="text-[11px] font-mono text-amber-300/90">
                          Blocked Waybills:{' '}
                          {podGatePreview.quarantined
                            .map((q) => q.waybillNo || `#${q.deliveryId}`)
                            .join(', ')}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="rounded-md border border-slate-800 bg-[#0B1120] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 font-mono tabular-nums">
                    <div>
                      <span className="font-sans text-slate-400">Gross: </span>
                      <span className="text-slate-100">{formatUsd(podGatePreview.grossUsd)}</span>
                    </div>
                    <div>
                      <span className="font-sans text-slate-400">Deductions: </span>
                      <span className="text-amber-300">
                        -{' '}
                        {formatUsd(
                          podGatePreview.retentionUsd +
                            podGatePreview.penaltiesUsd +
                            podGatePreview.advancesUsd,
                        )}
                      </span>
                    </div>
                    <div>
                      <span className="font-sans text-slate-400">Net Payable: </span>
                      <span className="text-emerald-300 font-semibold">
                        {formatUsd(podGatePreview.netPayableUsd)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {actionError && (
            <p
              role="alert"
              className="text-xs text-red-400 bg-red-950/40 border border-red-900/60 rounded-md px-3 py-2"
            >
              {actionError}
            </p>
          )}
          {actionSuccess && (
            <p
              role="status"
              className="text-xs text-emerald-300 bg-emerald-950/40 border border-emerald-900/60 rounded-md px-3 py-2"
            >
              {actionSuccess}
            </p>
          )}
        </form>
      )}

      {/* Invoices / Payment Certificates Table */}
      <div className="border border-slate-800 rounded-lg bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">
            {mode === 'client' ? 'Client Invoices' : 'Subcontractor Payment Certificates'}
          </h3>
          <span className="text-xs font-mono text-slate-400">
            {mode === 'client' ? visibleClientInvoices.length : visibleSubInvoices.length} total
          </span>
        </div>

        <div className="overflow-x-auto">
          {mode === 'client' ? (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Invoice No</th>
                  <th className="py-2.5 px-4">Client</th>
                  <th className="py-2.5 px-4">Period</th>
                  <th className="py-2.5 px-4 text-right">Volume (m³)</th>
                  <th className="py-2.5 px-4 text-right">Total (USD)</th>
                  <th className="py-2.5 px-4 text-right">Paid (USD)</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {visibleClientInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="p-6">
                      <GuidedEmptyState
                        icon={FileText}
                        title={t('empty.clientInvoicesTitle')}
                        description={t('empty.clientInvoicesDesc')}
                        prerequisiteHint={
                          workspace.deliveries.some((d) => !d.deletedAt && d.status === 'Verified')
                            ? undefined
                            : t('empty.clientInvoicesPrereq')
                        }
                        primaryAction={
                          onNavigate
                            ? {
                                label: t('empty.openDailyLog'),
                                onClick: () => onNavigate('matrix'),
                                icon: <CalendarDays className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        compact
                      />
                    </td>
                  </tr>
                ) : (
                  visibleClientInvoices.map((inv) => {
                    const remaining = Math.max(0, inv.totalUsd - inv.paidUsd);
                    const clObj = clientMap.get(inv.clientId ?? '');
                    const periodDels = workspace.deliveries.filter(
                      (d) =>
                        !d.deletedAt &&
                        d.deliveryDate >= inv.periodStart &&
                        d.deliveryDate <= inv.periodEnd &&
                        (!inv.clientId || d.clientId === inv.clientId),
                    );
                    const missingPodCount = periodDels.filter((d) => d.podSigned === false).length;
                    const frcBadCount = periodDels.filter((d) => {
                      const val = d.frcChlorinePpm ?? d.frcMgL;
                      return val !== null && val !== undefined && (val < 0.2 || val > 0.5);
                    }).length;
                    const vaultRole =
                      role === 'wac_admin'
                        ? 'vendor_admin'
                        : role === 'client_who'
                          ? 'client_portal'
                          : 'subcontractor_portal';
                    return (
                      <tr key={inv.id} className="hover:bg-slate-800/30">
                        <td className="py-3 px-4 font-mono font-medium text-slate-100">
                          <div className="whitespace-nowrap">{inv.invoiceNo}</div>
                          <div className="mt-1">
                            <AttachmentChipBar
                              entityType="client_invoice"
                              entityId={inv.id}
                              role={vaultRole}
                              defaultDocType="client_invoice"
                              requirePod
                              requireFrc
                              missingPodRecordCount={missingPodCount}
                              frcOutOfSpecCount={frcBadCount}
                              ownerClientId={inv.clientId}
                              compact
                            />
                          </div>
                        </td>
                        <td className="py-3 px-4 text-slate-300">
                          {inv.clientName}
                          {clObj && (
                            <span className="ml-1.5 font-mono text-[11px] text-slate-500">
                              ({clObj.clientCode})
                            </span>
                          )}
                        </td>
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
                                  counterpartyLabel: 'Client',
                                  counterpartyName: inv.clientName,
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
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-left border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-3">Cert No / Vendor</th>
                  <th className="py-2.5 px-2">Period</th>
                  <th className="py-2.5 px-2 text-right">m³</th>
                  <th className="py-2.5 px-2 text-right">Gross</th>
                  <th className="py-2.5 px-2 text-right">Retention</th>
                  <th className="py-2.5 px-2 text-right">Penalties</th>
                  <th className="py-2.5 px-2 text-right">Advances</th>
                  <th className="py-2.5 px-2 text-right">Net Payable</th>
                  <th className="py-2.5 px-2 text-right">Paid</th>
                  <th className="py-2.5 px-2">Status</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {visibleSubInvoices.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="p-6">
                      <GuidedEmptyState
                        icon={FileText}
                        title={t('empty.paymentCertsTitle')}
                        description={t('empty.paymentCertsDesc')}
                        prerequisiteHint={
                          workspace.deliveries.some((d) => !d.deletedAt && d.podSigned === true)
                            ? undefined
                            : t('empty.paymentCertsPrereq')
                        }
                        primaryAction={
                          onNavigate
                            ? {
                                label: t('empty.openDailyLog'),
                                onClick: () => onNavigate('matrix'),
                                icon: <CalendarDays className="w-3.5 h-3.5" aria-hidden="true" />,
                              }
                            : undefined
                        }
                        compact
                      />
                    </td>
                  </tr>
                ) : (
                  visibleSubInvoices.map((inv) => {
                    const gross = inv.grossAmountUsd ?? inv.totalUsd;
                    const retention = inv.retentionUsd ?? 0;
                    const penalties = inv.penaltiesUsd ?? 0;
                    const advances = inv.advancesUsd ?? 0;
                    const netPayable = inv.netPayableUsd ?? inv.totalUsd;
                    const remaining = Math.max(0, netPayable - inv.paidUsd);
                    const vendorDisplay = inv.vendorName ?? inv.subcontractorName;
                    const periodDels = workspace.deliveries.filter(
                      (d) =>
                        !d.deletedAt &&
                        d.deliveryDate >= inv.periodStart &&
                        d.deliveryDate <= inv.periodEnd &&
                        (!inv.subcontractorId || d.subcontractorId === inv.subcontractorId),
                    );
                    const missingPodCount = periodDels.filter((d) => d.podSigned === false).length;
                    const frcBadCount = periodDels.filter((d) => {
                      const val = d.frcChlorinePpm ?? d.frcMgL;
                      return val !== null && val !== undefined && (val < 0.2 || val > 0.5);
                    }).length;
                    const vaultRole =
                      role === 'wac_admin' ? 'vendor_admin' : 'subcontractor_portal';
                    return (
                      <tr key={inv.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-3 max-w-[260px]" title={vendorDisplay}>
                          <div className="font-mono font-medium text-slate-100 whitespace-nowrap">
                            {inv.invoiceNo}
                          </div>
                          <div className="text-[10px] text-slate-400 truncate">
                            {inv.vendorCode ? `${inv.vendorCode} · ` : ''}
                            {vendorDisplay}
                          </div>
                          <div className="mt-1">
                            <AttachmentChipBar
                              entityType="subcontractor_invoice"
                              entityId={inv.id}
                              role={vaultRole}
                              defaultDocType="payment_certificate"
                              requirePod
                              requireFrc
                              missingPodRecordCount={missingPodCount}
                              frcOutOfSpecCount={frcBadCount}
                              ownerSubcontractorId={inv.subcontractorId}
                              compact
                            />
                          </div>
                        </td>
                        <td className="py-2.5 px-2 font-mono text-[10px] text-slate-400 whitespace-nowrap leading-tight">
                          <div>{inv.periodStart}</div>
                          <div>→ {inv.periodEnd}</div>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                          {inv.totalM3.toFixed(1)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          {formatUsd(gross)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-amber-300/90 whitespace-nowrap">
                          {retention > 0 ? `-${formatUsd(retention)}` : '—'}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-amber-300/90 whitespace-nowrap">
                          {penalties > 0 ? `-${formatUsd(penalties)}` : '—'}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-amber-300/90 whitespace-nowrap">
                          {advances > 0 ? `-${formatUsd(advances)}` : '—'}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums font-semibold text-slate-100 whitespace-nowrap">
                          {formatUsd(netPayable)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-emerald-400 whitespace-nowrap">
                          {formatUsd(inv.paidUsd)}
                        </td>
                        <td className="py-2.5 px-2 capitalize font-medium text-slate-200 whitespace-nowrap">
                          {inv.status.replace('_', ' ')}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1">
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewInvoice({ type: 'subcontractor', invoice: inv })
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 text-slate-200 bg-slate-800 hover:bg-slate-700 rounded"
                          >
                            <Eye className="w-3 h-3" aria-hidden="true" />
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
                                className="inline-flex items-center gap-0.5 px-1.5 py-1 text-emerald-300 bg-emerald-950/60 border border-emerald-800/70 rounded"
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
                                className="inline-flex items-center gap-0.5 px-1.5 py-1 text-red-300 bg-red-950/50 border border-red-800/60 rounded"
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
                                    counterpartyLabel: 'Vendor / Subcontractor',
                                    counterpartyName: vendorDisplay,
                                    netPayableBreakdown: {
                                      grossAmountUsd: gross,
                                      retentionUsd: retention,
                                      penaltiesUsd: penalties,
                                      advancesUsd: advances,
                                      netPayableUsd: netPayable,
                                    },
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-1 text-white rounded"
                                style={{ backgroundColor: 'var(--brand-primary)' }}
                              >
                                <CreditCard className="w-3 h-3" aria-hidden="true" />
                                Pay
                              </button>
                            )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          )}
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
          <div className="p-6 text-xs text-slate-400">No payments recorded for the current filter.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Date</th>
                  <th className="py-2.5 px-4">Invoice / Cert</th>
                  <th className="py-2.5 px-4">Method &amp; Wallet</th>
                  <th className="py-2.5 px-4">Reference</th>
                  <th className="py-2.5 px-4 text-right">Amount (USD / FX)</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredPayments.map((pay: InvoicePayment) => (
                  <tr key={pay.id} className="hover:bg-slate-800/30">
                    <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-400">{pay.paidAt}</td>
                    <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-200">{pay.invoiceNo}</td>
                    <td className="py-2.5 px-4 text-slate-300">
                      <div>{formatPaymentMethodLabel(pay)}</div>
                      {(pay.senderName || pay.exchangeOffice) && (
                        <div className="text-[11px] text-slate-500">
                          {[pay.senderName, pay.senderPhoneOrWalletId, pay.exchangeOffice].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </td>
                    <td dir="ltr" className="py-2.5 px-4 font-mono text-slate-400">
                      {pay.transferRef || pay.referenceNo}
                      {pay.receiptName ? ` · ${pay.receiptName}` : ''}
                    </td>
                    <td dir="ltr" className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-100">
                      <div>{formatUsd(pay.amountUsd)}</div>
                      {pay.currency && pay.currency !== 'USD' && pay.amountOriginal && (
                        <div className="text-[10px] text-sky-300">
                          {formatCurrencyAmount(pay.amountOriginal, pay.currency)} ({pay.fxRegime || 'SANAA'})
                        </div>
                      )}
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
                    <td className="py-2.5 px-4 text-right space-x-2 whitespace-nowrap">
                      {role === 'wac_admin' && pay.status === 'pending' && (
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
                      <button
                        type="button"
                        onClick={() => {
                          const html = buildPrintableReceiptHtml({
                            orgName: workspace.branding.displayName,
                            brandColor: workspace.branding.primaryColor,
                            title: 'Invoice Payment Receipt',
                            receiptRef: pay.receiptRef || `IRCP-${pay.id.slice(0, 8).toUpperCase()}`,
                            status: pay.status,
                            counterparty: pay.invoiceNo,
                            paymentMethodLabel: getPaymentMethodDisplayLabel(pay.paymentMethod, 'en', pay.paymentMethodOther),
                            currency: pay.currency || 'USD',
                            amountOriginal: pay.amountOriginal ?? pay.amountUsd,
                            amountUsdEquivalent: pay.amountUsdEquivalent ?? pay.amountUsd,
                            fxRegime: pay.fxRegime || 'STANDARD',
                            fxRateToUsd: pay.fxRateToUsd ?? 1,
                            transferRef: pay.transferRef || pay.referenceNo,
                            walletProvider: pay.walletProvider,
                            senderName: pay.senderName,
                            senderPhoneOrWalletId: pay.senderPhoneOrWalletId,
                            exchangeOffice: pay.exchangeOffice,
                            postedAt: pay.paidAt,
                            notes: pay.notes,
                          });
                          const w = window.open('', '_blank', 'noopener,noreferrer');
                          if (w) {
                            w.document.write(html);
                            w.document.close();
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-700 bg-slate-900 text-slate-200 hover:text-white"
                      >
                        <Printer className="w-3 h-3" /> Receipt
                      </button>
                    </td>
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
          client={previewClientObj}
          contract={previewContractObj}
          subcontractor={previewSubObj}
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
          subtitle={`${paymentTarget.type === 'client' ? 'Invoice' : 'Certificate'} ${paymentTarget.invoiceNo} · Remaining ${formatUsd(paymentTarget.remainingUsd)}`}
          defaultAmountUsd={paymentTarget.remainingUsd}
          tenantSlug={workspace.info.slug || 'default'}
          draftKey={`invoice-payment:${paymentTarget.id}`}
          existingTransferRefs={workspace.payments.map((p) => p.transferRef || p.referenceNo)}
          counterpartyLabel={paymentTarget.counterpartyLabel}
          counterpartyName={paymentTarget.counterpartyName}
          netPayableBreakdown={paymentTarget.netPayableBreakdown}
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
                `Recorded ${formatCurrencyAmount(data.amountOriginal, data.currency)} (${formatUsd(data.amountUsd)} USD eq.) payment on ${paymentTarget.invoiceNo}.`,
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
