import { FormEvent, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Droplets,
  FileSpreadsheet,
  ShieldCheck,
  Truck,
  XCircle,
} from 'lucide-react';
import { DispatchTrip, HealthFacility, MonthlyPlan } from '../types/erp';
import { WorkbookAdapterProfile } from '../utils/excelAdapters';
import { projectTripForBeneficiary } from '../utils/wtsFivePortal';
import { useI18n } from '../i18n/I18nContext';
import { AuthenticatedSession } from '../services/authService';
import { AttachmentChipBar } from './AttachmentChipBar';
import { PortalAccountPanel } from './PortalAccountPanel';

interface BeneficiaryPortalProps {
  facility: HealthFacility | undefined;
  dispatchTrips: DispatchTrip[];
  monthlyPlans: MonthlyPlan[];
  isWriteBlocked: boolean;
  session?: AuthenticatedSession | null;
  onSessionPatched?: (patch: Partial<AuthenticatedSession>) => void;
  onOpenExcelAdapter?: (profile: WorkbookAdapterProfile) => void;
  onConfirmReceipt: (payload: {
    tripId: string;
    decision: 'confirmed' | 'rejected';
    sealsIntact: boolean;
    deliveryFrcMgL: number;
    deliveryTurbidityNtu: number;
    tasteOk: boolean;
    visualOk: boolean;
    smellOk: boolean;
    volumeReceivedL: number;
    notes: string;
  }) => { ok: boolean; error?: string; capaCreated?: number };
}

export function BeneficiaryPortal({
  facility,
  dispatchTrips,
  monthlyPlans,
  isWriteBlocked,
  session = null,
  onSessionPatched,
  onOpenExcelAdapter,
  onConfirmReceipt,
}: BeneficiaryPortalProps) {
  const { t } = useI18n();
  const [selectedTripId, setSelectedTripId] = useState<string | null>(null);
  const [sealsIntact, setSealsIntact] = useState(true);
  const [deliveryFrcMgL, setDeliveryFrcMgL] = useState('0.35');
  const [deliveryTurbidityNtu, setDeliveryTurbidityNtu] = useState('1.5');
  const [tasteOk, setTasteOk] = useState(true);
  const [visualOk, setVisualOk] = useState(true);
  const [smellOk, setSmellOk] = useState(true);
  const [volumeReceivedL, setVolumeReceivedL] = useState('20000');
  const [notes, setNotes] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(
    null,
  );

  // Zero-knowledge projection: strictly own facility, "Vendor Fleet" only, zero financials/sub/source/driver
  const myTrips = useMemo(() => {
    if (!facility) return [];
    return dispatchTrips
      .filter((t) => t.beneficiaryId === facility.id)
      .map((t) => projectTripForBeneficiary(t, facility));
  }, [dispatchTrips, facility]);

  const incomingTrips = useMemo(
    () => myTrips.filter((t) => t.beneficiaryStatus === 'pending'),
    [myTrips],
  );
  const completedTrips = useMemo(
    () => myTrips.filter((t) => t.beneficiaryStatus !== 'pending'),
    [myTrips],
  );

  const activePlan = useMemo(
    () => (facility ? monthlyPlans.find((p) => p.beneficiaryId === facility.id) : undefined),
    [monthlyPlans, facility],
  );

  const receivedTotalL = useMemo(
    () =>
      completedTrips
        .filter((t) => t.beneficiaryStatus === 'confirmed')
        .reduce((acc, t) => acc + (t.volumeReceivedL ?? 0), 0),
    [completedTrips],
  );

  const planTargetL = activePlan?.targetLiters ?? (facility?.monthlyLiters ?? 0);
  const fulfillmentPct = planTargetL > 0 ? Math.min(100, Math.round((receivedTotalL / planTargetL) * 100)) : 0;

  const selectedTrip = useMemo(
    () => incomingTrips.find((t) => t.id === selectedTripId) ?? incomingTrips[0] ?? null,
    [incomingTrips, selectedTripId],
  );

  if (!facility) {
    return (
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-6 text-start space-y-2">
          <h3 className="text-sm font-semibold text-slate-100">{t('portalEmpty.benTitle')}</h3>
          <p className="text-xs text-slate-400">{t('portalEmpty.benBody')}</p>
        </div>
        <PortalAccountPanel
          session={session}
          activeRole="beneficiary_portal"
          orgName={session?.orgName ?? t('role.beneficiary_portal')}
          isWriteBlocked={isWriteBlocked}
          onSessionPatched={onSessionPatched}
          compact
        />
      </div>
    );
  }

  function submitDecision(e: FormEvent, decision: 'confirmed' | 'rejected') {
    e.preventDefault();
    if (!selectedTrip) return;
    setFeedback(null);

    if (isWriteBlocked) {
      setFeedback({ kind: 'err', text: 'Write actions are blocked while subscription is suspended.' });
      return;
    }

    const res = onConfirmReceipt({
      tripId: selectedTrip.id,
      decision,
      sealsIntact,
      deliveryFrcMgL: Number(deliveryFrcMgL),
      deliveryTurbidityNtu: Number(deliveryTurbidityNtu),
      tasteOk,
      visualOk,
      smellOk,
      volumeReceivedL: Number(volumeReceivedL),
      notes: notes.trim(),
    });

    if (!res.ok) {
      setFeedback({ kind: 'err', text: res.error ?? 'Could not record receipt decision.' });
      return;
    }

    setNotes('');
    setSelectedTripId(null);
    if (res.capaCreated && res.capaCreated > 0) {
      setFeedback({
        kind: 'warn',
        text: `Receipt logged with ${res.capaCreated} quality/integrity flag(s). Auto-CAPA (48h SLA) opened and asset isolated for review.`,
      });
    } else {
      setFeedback({
        kind: 'ok',
        text: `Delivery ${selectedTrip.clientWaybillRef ?? selectedTrip.id} confirmed cleanly.`,
      });
    }
  }

  return (
    <div className="max-w-3xl mx-auto space-y-5">
      {/* Facility Header Card (Mobile-friendly) */}
      <section className="rounded-xl border border-slate-800 bg-[#0F172A] p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0 text-start">
            <span className="font-mono text-[11px] text-slate-400">
              <span className="dir-ltr">{facility.facilityCode}</span> · {t('benPortal.badge')}
            </span>
            <h2 className="text-xl font-semibold text-slate-50 leading-snug">{facility.name}</h2>
            <p className="text-xs text-slate-400">
              {facility.governorate} · {facility.district} · Carrier: <strong className="text-slate-200">Vendor Fleet</strong>
            </p>
          </div>
          <div
            className="w-10 h-10 rounded-lg flex items-center justify-center text-white shrink-0"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Droplets className="w-5 h-5" aria-hidden="true" />
          </div>
        </div>

        {/* Monthly Fulfillment Progress + Scoped Excel Receipt Log */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-400">Monthly Delivery Progress</span>
            <span className="tabular-nums font-medium text-slate-100 whitespace-nowrap dir-ltr">
              {receivedTotalL.toLocaleString()} / {planTargetL.toLocaleString()} L ({fulfillmentPct}%)
            </span>
          </div>
          <div className="h-2.5 rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${fulfillmentPct}%`, backgroundColor: 'var(--brand-secondary)' }}
            />
          </div>
          <div className="pt-2 border-t border-slate-800/80">
            <AttachmentChipBar
              entityType="beneficiary_receipt"
              entityId={String(facility.id)}
              role="beneficiary_portal"
              defaultDocType="pod"
              requirePod
              ownerBeneficiaryId={String(facility.id)}
              compact
            />
          </div>
        </div>
      </section>

      {feedback && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-xs flex items-start gap-2.5 ${
            feedback.kind === 'ok'
              ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
              : feedback.kind === 'warn'
                ? 'border-amber-800/70 bg-amber-950/40 text-amber-200'
                : 'border-red-800/70 bg-red-950/40 text-red-200'
          }`}
        >
          {feedback.kind === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Incoming Deliveries */}
      <section className="rounded-xl border border-slate-800 bg-[#0F172A] p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2 whitespace-nowrap">
            <Truck className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
            Incoming Deliveries ({incomingTrips.length})
          </h3>
          <span className="hidden sm:inline text-[11px] text-slate-500">Zero-knowledge carrier view</span>
        </div>

        {incomingTrips.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-700 p-6 text-center text-xs text-slate-400">
            No pending tanker deliveries waiting for receipt verification.
          </div>
        ) : (
          <div className="space-y-2">
            {incomingTrips.map((trip) => {
              const active = selectedTrip?.id === trip.id;
              return (
                <button
                  key={trip.id}
                  type="button"
                  onClick={() => {
                    setSelectedTripId(trip.id);
                    setVolumeReceivedL(String(trip.volumeReceivedL ?? 15000));
                  }}
                  className={`w-full text-left rounded-lg border p-3.5 transition-colors flex flex-wrap items-center justify-between gap-3 ${
                    active
                      ? 'border-sky-500 bg-sky-950/20'
                      : 'border-slate-800 bg-[#0B1120] hover:border-slate-600'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-100">
                        {trip.clientWaybillRef ?? trip.id}
                      </span>
                      <span className="px-2 py-0.5 text-[10px] rounded bg-slate-800 text-slate-300">
                        {trip.carrierLabel}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Seals: <span className="font-mono text-slate-200">{trip.topHatchSealId ?? 'Pending'}</span> /{' '}
                      <span className="font-mono text-slate-200">{trip.dischargeValveSealId ?? 'Pending'}</span>
                    </div>
                  </div>
                  <div className="text-right text-[11px] text-slate-400">
                    <div>{trip.status.replace(/_/g, ' ')}</div>
                    {trip.etaAt && <div className="font-mono text-slate-300">ETA {trip.etaAt.slice(11, 16)}</div>}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Mobile-friendly Verification Form */}
        {selectedTrip && (
          <form onSubmit={(e) => submitDecision(e, 'confirmed')} className="border-t border-slate-800 pt-4 space-y-4">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                Verify Receipt — {selectedTrip.clientWaybillRef ?? selectedTrip.id}
              </h4>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-400">Received Volume (L)</span>
                <input
                  type="number"
                  min="1"
                  required
                  value={volumeReceivedL}
                  onChange={(e) => setVolumeReceivedL(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-lg bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">FRC (0.2–0.5 mg/L)</span>
                <input
                  type="number"
                  step="0.05"
                  required
                  value={deliveryFrcMgL}
                  onChange={(e) => setDeliveryFrcMgL(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-lg bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Turbidity (&lt; 5 NTU)</span>
                <input
                  type="number"
                  step="0.1"
                  required
                  value={deliveryTurbidityNtu}
                  onChange={(e) => setDeliveryTurbidityNtu(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-lg bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              {[
                { label: 'Seals Intact', checked: sealsIntact, set: setSealsIntact },
                { label: 'Clear Visual', checked: visualOk, set: setVisualOk },
                { label: 'Clean Taste', checked: tasteOk, set: setTasteOk },
                { label: 'No Odor', checked: smellOk, set: setSmellOk },
              ].map((chk) => (
                <label
                  key={chk.label}
                  className={`flex items-center gap-2 px-3 py-2.5 rounded-lg border cursor-pointer ${
                    chk.checked
                      ? 'border-emerald-800/70 bg-emerald-950/30 text-emerald-200'
                      : 'border-red-800/70 bg-red-950/30 text-red-200'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={chk.checked}
                    onChange={(e) => chk.set(e.target.checked)}
                    className="accent-emerald-500"
                  />
                  <span>{chk.label}</span>
                </label>
              ))}
            </div>

            <label className="block space-y-1 text-xs">
              <span className="text-slate-400">Notes / Complaint (optional)</span>
              <textarea
                rows={2}
                placeholder="Note any seal tampering, odor, low chlorine, or volume shortage..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-[#0B1120] border border-slate-700 text-slate-100"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="submit"
                disabled={isWriteBlocked}
                className="py-3 rounded-lg font-medium text-sm text-white bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                Confirm Clean Receipt
              </button>
              <button
                type="button"
                disabled={isWriteBlocked}
                onClick={(e) => submitDecision(e, 'rejected')}
                className="py-3 rounded-lg font-medium text-sm text-red-200 border border-red-800/80 bg-red-950/40 hover:bg-red-900/50 disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                <XCircle className="w-4 h-4" aria-hidden="true" />
                Reject &amp; Open CAPA
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Receipt History */}
      <section className="rounded-xl border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800">
          <h3 className="text-sm font-semibold text-slate-100">Delivery History &amp; Complaints</h3>
        </div>
        <div className="divide-y divide-slate-800/80">
          {completedTrips.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">No verified deliveries yet.</div>
          ) : (
            completedTrips.map((t) => (
              <div key={t.id} className="p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-slate-100">{t.clientWaybillRef ?? t.id}</span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] border ${
                        t.beneficiaryStatus === 'confirmed'
                          ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                          : 'bg-red-950/60 text-red-300 border-red-800/70'
                      }`}
                    >
                      {t.beneficiaryStatus}
                    </span>
                  </div>
                  <div className="text-slate-400">
                    {(t.volumeReceivedL ?? 0).toLocaleString()} L · FRC {t.deliveryFrcMgL ?? '—'} mg/L · Turbidity{' '}
                    {t.deliveryTurbidityNtu ?? '—'} NTU
                  </div>
                  {t.beneficiaryNotes && <div className="text-slate-500">{t.beneficiaryNotes}</div>}
                </div>
                <div className="text-[11px] font-mono text-slate-500">
                  {t.beneficiaryConfirmedAt?.slice(0, 10) ?? '—'}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {myTrips.length === 0 && (
        <div className="rounded-lg border border-sky-900/60 bg-sky-950/25 p-4 text-xs text-start space-y-1">
          <div className="font-semibold text-sky-200">{t('portalEmpty.benTitle')}</div>
          <p className="text-slate-300">{t('portalEmpty.benBody')}</p>
        </div>
      )}

      <PortalAccountPanel
        session={session}
        activeRole="beneficiary_portal"
        orgName={facility.name}
        isWriteBlocked={isWriteBlocked}
        onSessionPatched={onSessionPatched}
        compact
      />
    </div>
  );
}
