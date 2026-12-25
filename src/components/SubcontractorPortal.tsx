import { FormEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  FileSpreadsheet,
  FlaskConical,
  Lock,
  Plus,
  Truck,
} from 'lucide-react';
import {
  BankAccount,
  DispatchTrip,
  FleetTanker,
  HealthFacility,
  SettlementLedgerEntry,
  Subcontractor,
  TankerF01Status,
  WaterSource,
} from '../types/erp';
import {
  CHLORINE_PRODUCTS,
  ChlorineProductKey,
  calculateChlorinationDosage,
  checkF05Gate,
  getBackupFleetStats,
  projectBankAccountForRole,
  projectSettlementForRole,
  projectTripForSubcontractor,
} from '../utils/wtsFivePortal';

import { WorkbookAdapterProfile } from '../utils/excelAdapters';
import { useI18n } from '../i18n/I18nContext';
import { AuthenticatedSession } from '../services/authService';
import { AttachmentChipBar } from './AttachmentChipBar';
import { PartnerStatementCard } from './PartnerStatementCard';
import { PortalAccountPanel } from './PortalAccountPanel';
import { FormulaTooltip, WorkbookFieldBadge } from './ui/FormulaTooltip';

interface SubcontractorPortalProps {
  subcontractor: Subcontractor | undefined;
  tankers: FleetTanker[];
  dispatchTrips: DispatchTrip[];
  sources: WaterSource[];
  facilities: HealthFacility[];
  bankAccounts: BankAccount[];
  settlementLedger: SettlementLedgerEntry[];
  isWriteBlocked: boolean;
  session?: AuthenticatedSession | null;
  onSessionPatched?: (patch: Partial<AuthenticatedSession>) => void;
  onOpenExcelAdapter?: (profile: WorkbookAdapterProfile) => void;
  onAddTanker: (payload: {
    subcontractorId: string;
    plateNo: string;
    internalCode: string;
    capacityM3: number;
    tankMaterial: string;
    isBackupFleet: boolean;
    quarterlyF01Status: TankerF01Status;
    quarterlyF01Due: string;
    nextSterilizationDue: string;
  }) => { ok: boolean; error?: string };
  onSubmitF04F05Proof: (payload: {
    tripId: string;
    f04Ok: boolean;
    volumeLoadedL: number;
    chlorineMethod: ChlorineProductKey;
    chlorineDosageG: number;
    contactTimeMinutes: number;
    sourceFrcMgL: number;
    sourceTurbidityNtu: number;
    topHatchSealId: string;
    dischargeValveSealId: string;
    submitDeliveryProof: boolean;
  }) => { ok: boolean; error?: string };
}

export function SubcontractorPortal({
  subcontractor,
  tankers,
  dispatchTrips,
  sources,
  facilities,
  bankAccounts,
  settlementLedger,
  isWriteBlocked,
  session = null,
  onSessionPatched,
  onOpenExcelAdapter,
  onAddTanker,
  onSubmitF04F05Proof,
}: SubcontractorPortalProps) {
  const { t } = useI18n();
  // SOP-01 Calculator state
  const [calcVolumeM3, setCalcVolumeM3] = useState('15');
  const [calcProduct, setCalcProduct] = useState<ChlorineProductKey>('65pct_calcium_hypochlorite');
  const [calcDoseMgL, setCalcDoseMgL] = useState('1.0');

  // Add tanker form state
  const [showAddTanker, setShowAddTanker] = useState(false);
  const [myV1RateLines, setMyV1RateLines] = useState<
    Array<{
      id: number;
      facility_name: string;
      governorate_area: string;
      assigned_monthly_liters: number;
      duration_months: number;
      total_rate_usd_m3: number;
      unit_rate_usd_liter: number;
      monthly_payable_usd: number;
      contracted_payable_usd: number;
      earned_usd: number;
      remaining_balance_usd: number;
    }>
  >([]);

  useEffect(() => {
    let active = true;
    fetch('/api/workbooks/v1/rate-lines', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data && Array.isArray(data.items)) {
          setMyV1RateLines(data.items);
        }
      })
      .catch(() => {
        // Offline/preview fallback
      });
    return () => {
      active = false;
    };
  }, [subcontractor?.subcontractorId]);
  const [plateNo, setPlateNo] = useState('');
  const [internalCode, setInternalCode] = useState('');
  const [capacityM3, setCapacityM3] = useState('15');
  const [tankMaterial, setTankMaterial] = useState('Food-grade Stainless Steel');
  const [isBackupFleet, setIsBackupFleet] = useState(true);
  const [f01Due, setF01Due] = useState('2027-06-30');
  const [sterilDue, setSterilDue] = useState('2027-05-30');

  // Active F-04/F-05/F-06 submission state
  const [activeTripId, setActiveTripId] = useState<string | null>(null);
  const [f04Ok, setF04Ok] = useState(true);
  const [volumeLoadedL, setVolumeLoadedL] = useState('15000');
  const [contactMinutes, setContactMinutes] = useState('35');
  const [sourceFrc, setSourceFrc] = useState('0.40');
  const [sourceTurbidity, setSourceTurbidity] = useState('1.3');
  const [topSeal, setTopSeal] = useState('SL-TOP-9901');
  const [valveSeal, setValveSeal] = useState('SL-VAL-9902');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const myTankers = useMemo(
    () => (subcontractor ? tankers.filter((t) => t.subcontractorId === subcontractor.subcontractorId) : []),
    [tankers, subcontractor],
  );
  const fleetStats = useMemo(() => getBackupFleetStats(myTankers), [myTankers]);

  // Zero-knowledge projection: strictly own jobs, drop-point codes only, zero client/LTA/margin
  const myJobs = useMemo(() => {
    if (!subcontractor) return [];
    return dispatchTrips
      .filter((t) => t.subcontractorId === subcontractor.subcontractorId)
      .map((t) =>
        projectTripForSubcontractor(
          t,
          sources.find((s) => s.id === t.sourceId),
          tankers.find((k) => k.id === t.tankerId),
          facilities.find((f) => f.id === t.beneficiaryId),
        ),
      );
  }, [dispatchTrips, subcontractor, sources, tankers, facilities]);

  const myPayouts = useMemo(() => {
    if (!subcontractor) return [];
    return settlementLedger
      .filter((s) => s.subcontractorId === subcontractor.subcontractorId)
      .map((s) => projectSettlementForRole(s, 'subcontractor_portal'));
  }, [settlementLedger, subcontractor]);

  const myBankAccounts = useMemo(() => {
    if (!subcontractor) return [];
    return bankAccounts
      .map((b) => projectBankAccountForRole(b, 'subcontractor_portal', subcontractor.subcontractorId))
      .filter((b): b is BankAccount => b !== null);
  }, [bankAccounts, subcontractor]);

  const chlorination = useMemo(() => {
    try {
      return calculateChlorinationDosage(
        Number(calcVolumeM3) || 10,
        calcProduct,
        Number(calcDoseMgL) || 1.0,
      );
    } catch {
      return null;
    }
  }, [calcVolumeM3, calcProduct, calcDoseMgL]);

  const selectedJob = useMemo(
    () => myJobs.find((j) => j.id === activeTripId) ?? myJobs.find((j) => j.status !== 'confirmed') ?? null,
    [myJobs, activeTripId],
  );

  if (!subcontractor) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-6 text-start space-y-2">
          <h3 className="text-sm font-semibold text-slate-100">{t('portalEmpty.subTitle')}</h3>
          <p className="text-xs text-slate-400">{t('portalEmpty.subBody')}</p>
        </div>
        <PortalAccountPanel
          session={session}
          activeRole="subcontractor_portal"
          orgName={session?.orgName ?? t('role.subcontractor_portal')}
          isWriteBlocked={isWriteBlocked}
          onSessionPatched={onSessionPatched}
          compact
        />
      </div>
    );
  }

  function handleRegisterTanker(e: FormEvent) {
    e.preventDefault();
    if (!subcontractor) return;
    setFeedback(null);
    if (isWriteBlocked) {
      setFeedback({ kind: 'err', text: 'Write actions are blocked while subscription is suspended.' });
      return;
    }
    const res = onAddTanker({
      subcontractorId: subcontractor.subcontractorId,
      plateNo: plateNo.trim().toUpperCase(),
      internalCode: internalCode.trim().toUpperCase(),
      capacityM3: Number(capacityM3),
      tankMaterial,
      isBackupFleet,
      quarterlyF01Status: 'pass',
      quarterlyF01Due: f01Due,
      nextSterilizationDue: sterilDue,
    });
    if (res.ok) {
      setPlateNo('');
      setInternalCode('');
      setShowAddTanker(false);
      setFeedback({ kind: 'ok', text: 'Tanker registered in fleet compliance registry.' });
    } else {
      setFeedback({ kind: 'err', text: res.error ?? 'Could not register tanker.' });
    }
  }

  function handleF04F05Submit(e: FormEvent, submitDeliveryProof: boolean) {
    e.preventDefault();
    if (!selectedJob) return;
    setFeedback(null);
    if (isWriteBlocked) {
      setFeedback({ kind: 'err', text: 'Write actions are blocked while subscription is suspended.' });
      return;
    }

    const gate = checkF05Gate({
      f04Ok,
      contactTimeMinutes: Number(contactMinutes),
      sourceFrcMgL: Number(sourceFrc),
      sourceTurbidityNtu: Number(sourceTurbidity),
      topHatchSealId: topSeal,
      dischargeValveSealId: valveSeal,
    });
    if (!gate.allowed) {
      setFeedback({ kind: 'err', text: gate.reasons.join(' ') });
      return;
    }

    const dosageG = chlorination?.calculation.requiredAmount ?? 23.08;
    const res = onSubmitF04F05Proof({
      tripId: selectedJob.id,
      f04Ok,
      volumeLoadedL: Number(volumeLoadedL),
      chlorineMethod: calcProduct,
      chlorineDosageG: dosageG,
      contactTimeMinutes: Number(contactMinutes),
      sourceFrcMgL: Number(sourceFrc),
      sourceTurbidityNtu: Number(sourceTurbidity),
      topHatchSealId: topSeal.trim(),
      dischargeValveSealId: valveSeal.trim(),
      submitDeliveryProof,
    });
    if (res.ok) {
      setFeedback({
        kind: 'ok',
        text: submitDeliveryProof
          ? `F-04/F-05 & F-06 delivery proof submitted for ${selectedJob.subJobRef ?? selectedJob.id}.`
          : `F-04/F-05 loading & seals saved for ${selectedJob.subJobRef ?? selectedJob.id}.`,
      });
    } else {
      setFeedback({ kind: 'err', text: res.error ?? 'Submission failed.' });
    }
  }

  const totalEarnedUsd = myPayouts.reduce((sum, p) => sum + (p.subcontractorAmountUsd ?? 0), 0);
  const v1Summary = useMemo(() => {
    const contractedPayable = myV1RateLines.reduce((s, r) => s + (r.contracted_payable_usd || 0), 0);
    const earnedV1 = myV1RateLines.reduce((s, r) => s + (r.earned_usd || 0), 0) || totalEarnedUsd;
    const remainingBalance = Math.max(0, contractedPayable - earnedV1);
    const utilPct = contractedPayable > 0 ? (earnedV1 / contractedPayable) * 100 : 0;
    const assignedLiters = myV1RateLines.reduce(
      (s, r) => s + (r.assigned_monthly_liters || 0) * (r.duration_months || 1),
      0,
    );
    const deliveredLiters = myJobs.reduce((s, j) => s + (j.volumeLoadedL || 0), 0);
    const remainingLiters = Math.max(0, assignedLiters - deliveredLiters);
    const completionPct = assignedLiters > 0 ? (deliveredLiters / assignedLiters) * 100 : 0;
    return {
      contractedPayable,
      earnedV1,
      remainingBalance,
      utilPct,
      assignedLiters,
      deliveredLiters,
      remainingLiters,
      completionPct,
    };
  }, [myV1RateLines, myJobs, totalEarnedUsd]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="text-start">
          <div className="text-xs font-mono text-slate-400">
            <span className="dir-ltr">{subcontractor.vendorCode}</span> · {t('subPortal.badge')}
          </div>
          <h2 className="text-2xl font-semibold text-slate-50">{subcontractor.vendorName}</h2>
          <p className="text-xs text-slate-400">
            Zero-knowledge haulage portal — client identities, LTA contracts, and margins are stripped
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <WorkbookFieldBadge kind="wac_input" extra="· Agreed Subcontractor Rates" />
            <WorkbookFieldBadge kind="auto_calculated" extra="· Subcontractor v1 External Copy" />
          </div>
          <div className="mt-2">
            <AttachmentChipBar
              entityType="subcontractor_invoice"
              entityId={subcontractor.subcontractorId}
              role="subcontractor_portal"
              defaultDocType="pod"
              requirePod
              requireFrc
              ownerSubcontractorId={subcontractor.subcontractorId}
              compact
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowAddTanker((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white rounded-md whitespace-nowrap"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            {t('subPortal.addTanker')}
          </button>
        </div>
      </div>

      {feedback && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-xs flex items-start gap-2 ${feedback.kind === 'ok'
            ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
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

      {/* Workbook-Exact Subcontractor v1 Dual KPI Ribbons (Client Rates Excluded) */}
      <section aria-label="Subcontractor workbook KPI ribbons" className="space-y-3">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-blue-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1B54B2] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.contractedPayable')}
            </div>
            <div className="p-3.5">
              <FormulaTooltip
                workbook="Subcontractor v1"
                cellRef="Executive Dashboard!A5"
                formula="=SUM('Subcontractor Rate Card'!Q7:Q25)"
                inputsSummary={`Sum of ${myV1RateLines.length} assigned rate card lines = $${v1Summary.contractedPayable.toFixed(2)}`}
              >
                <span className="text-xl font-semibold font-mono text-slate-50 tabular-nums" dir="ltr">
                  ${v1Summary.contractedPayable.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-cyan-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#1E8FBC] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.earnedToDate')}
            </div>
            <div className="p-3.5">
              <FormulaTooltip
                workbook="Subcontractor v1"
                cellRef="Executive Dashboard!D5"
                formula="=SUM('Daily Delivery Log'!G8:G26)"
                inputsSummary={`Logged deliveries × agreed subcontractor rate = $${v1Summary.earnedV1.toFixed(2)}`}
              >
                <span className="text-xl font-semibold font-mono text-emerald-300 tabular-nums" dir="ltr">
                  ${v1Summary.earnedV1.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-amber-700/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#B88B00] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.remainingBalance')}
            </div>
            <div className="p-3.5">
              <FormulaTooltip
                workbook="Subcontractor v1"
                cellRef="Executive Dashboard!G5"
                formula="=A5-D5"
                inputsSummary={`$${v1Summary.contractedPayable.toFixed(2)} − $${v1Summary.earnedV1.toFixed(2)} = $${v1Summary.remainingBalance.toFixed(2)}`}
              >
                <span className="text-xl font-semibold font-mono text-amber-200 tabular-nums" dir="ltr">
                  ${v1Summary.remainingBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </FormulaTooltip>
            </div>
          </div>

          <div className="rounded-lg border border-sky-800/60 bg-[#0F172A] overflow-hidden">
            <div className="bg-[#17698F] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-white">
              {t('wb.kpi.budgetUtilization')}
            </div>
            <div className="p-3.5">
              <FormulaTooltip
                workbook="Subcontractor v1"
                cellRef="Executive Dashboard!J5"
                formula="=IF(A5=0,0,D5/A5)"
                inputsSummary={`$${v1Summary.earnedV1.toFixed(2)} ÷ $${v1Summary.contractedPayable.toFixed(2)} = ${v1Summary.utilPct.toFixed(1)}%`}
              >
                <span className="text-xl font-semibold font-mono text-sky-300 tabular-nums" dir="ltr">
                  {v1Summary.utilPct.toFixed(1)}%
                </span>
              </FormulaTooltip>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">{t('wb.kpi.assignedVolume')}</div>
            <div className="mt-1 text-lg font-semibold font-mono text-slate-100 tabular-nums" dir="ltr">
              {v1Summary.assignedLiters.toLocaleString('en-US')} L
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">{t('wb.kpi.deliveredVolume')}</div>
            <div className="mt-1 text-lg font-semibold font-mono text-emerald-300 tabular-nums" dir="ltr">
              {v1Summary.deliveredLiters.toLocaleString('en-US')} L
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">{t('wb.kpi.remainingVolume')}</div>
            <div className="mt-1 text-lg font-semibold font-mono text-amber-200 tabular-nums" dir="ltr">
              {v1Summary.remainingLiters.toLocaleString('en-US')} L
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-3">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">{t('wb.kpi.deliveryCompletion')}</div>
            <div className="mt-1 text-lg font-semibold font-mono text-sky-300 tabular-nums" dir="ltr">
              <FormulaTooltip
                workbook="Subcontractor v1"
                cellRef="Executive Dashboard!J9"
                formula="=IF(A9=0,0,D9/A9)"
                inputsSummary={`${v1Summary.deliveredLiters.toLocaleString('en-US')} L ÷ ${v1Summary.assignedLiters.toLocaleString('en-US')} L = ${v1Summary.completionPct.toFixed(1)}%`}
              >
                <span>{v1Summary.completionPct.toFixed(1)}%</span>
              </FormulaTooltip>
            </div>
          </div>
        </div>
      </section>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <Truck className="w-4 h-4 text-sky-400" aria-hidden="true" /> Active Tankers
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">
            {fleetStats.active} / {fleetStats.total}
          </div>
          <div className="text-[11px] text-slate-500">
            Backup ratio: {fleetStats.backupRatioPct}% {fleetStats.meetsTarget ? '(≥25% OK)' : '(<25% target)'}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 text-amber-400" aria-hidden="true" /> F-01 Alerts
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">{fleetStats.expiredF01}</div>
          <div className="text-[11px] text-slate-500">Expired or failed inspections</div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" aria-hidden="true" /> Assigned Jobs
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">{myJobs.length}</div>
          <div className="text-[11px] text-slate-500">
            {myJobs.filter((j) => j.status === 'confirmed').length} confirmed
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            <Banknote className="w-4 h-4 text-amber-400" aria-hidden="true" /> Subcontractor Payouts
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">
            ${totalEarnedUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="text-[11px] text-slate-500">{myPayouts.length} ledger settlements</div>
        </div>
      </div>

      {/* Add Tanker Drawer */}
      {showAddTanker && (
        <form
          onSubmit={handleRegisterTanker}
          className="rounded-lg border border-slate-700 bg-[#0F172A] p-5 grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-4 gap-3 text-xs"
        >
          <input
            required
            placeholder="Plate No (e.g. ADN-9012)"
            value={plateNo}
            onChange={(e) => setPlateNo(e.target.value)}
            className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
          />
          <input
            placeholder="Internal Code (e.g. T05)"
            value={internalCode}
            onChange={(e) => setInternalCode(e.target.value)}
            className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
          />
          <input
            type="number"
            min="5"
            required
            placeholder="Capacity (m³)"
            value={capacityM3}
            onChange={(e) => setCapacityM3(e.target.value)}
            className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
          />
          <input
            value={tankMaterial}
            onChange={(e) => setTankMaterial(e.target.value)}
            className="px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
          />
          <label className="space-y-1">
            <span className="text-slate-400">F-01 Due</span>
            <input
              type="date"
              value={f01Due}
              onChange={(e) => setF01Due(e.target.value)}
              className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-400">Sterilization Due</span>
            <input
              type="date"
              value={sterilDue}
              onChange={(e) => setSterilDue(e.target.value)}
              className="w-full px-3 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
            />
          </label>
          <label className="flex items-center gap-2 text-slate-300 self-end pb-2">
            <input
              type="checkbox"
              checked={isBackupFleet}
              onChange={(e) => setIsBackupFleet(e.target.checked)}
            />
            Backup Fleet Tanker
          </label>
          <button
            type="submit"
            className="self-end py-2 px-4 rounded font-medium text-white"
            style={{ backgroundColor: 'var(--brand-primary)' }}
          >
            Save Tanker
          </button>
        </form>
      )}

      {/* SOP-01 Chlorination Calculator + Fleet Table */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-5 rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <FlaskConical className="w-4 h-4 text-sky-400" aria-hidden="true" />
              SOP-01 Chlorination Calculator
            </h3>
            <span className="text-[11px] font-mono text-slate-400">30-min contact</span>
          </div>

          <div className="space-y-3 text-xs">
            <label className="block space-y-1">
              <span className="text-slate-400">Disinfectant Product</span>
              <select
                aria-label="Chlorine product"
                value={calcProduct}
                onChange={(e) => setCalcProduct(e.target.value as ChlorineProductKey)}
                className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
              >
                {Object.values(CHLORINE_PRODUCTS).map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Tank Volume (m³)</span>
                <select
                  aria-label="Tank volume"
                  value={calcVolumeM3}
                  onChange={(e) => setCalcVolumeM3(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                >
                  <option value="10">10 m³ (10,000 L)</option>
                  <option value="15">15 m³ (15,000 L)</option>
                  <option value="20">20 m³ (20,000 L)</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Target Dose (mg/L)</span>
                <input
                  type="number"
                  step="0.1"
                  min="0.2"
                  max="10"
                  value={calcDoseMgL}
                  onChange={(e) => setCalcDoseMgL(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
            </div>

            {chlorination && (
              <div className="space-y-3">
                <div className="rounded-md border border-sky-800/70 bg-sky-950/30 p-3.5 flex items-center justify-between">
                  <div>
                    <div className="text-[11px] text-sky-300">Required Dose ({chlorination.calculation.volumeM3} m³)</div>
                    <div className="text-2xl font-semibold text-white tabular-nums">
                      {chlorination.calculation.requiredAmount} {chlorination.calculation.unit}
                    </div>
                  </div>
                  <div className="text-right text-[11px] text-slate-300">
                    <div>Active Cl₂: {chlorination.calculation.activeChlorineG} g</div>
                    <div>Post-contact FRC: 0.2–0.5 mg/L</div>
                  </div>
                </div>

                <table className="w-full text-left text-[11px] border border-slate-800 rounded overflow-hidden">
                  <thead className="bg-slate-900/70 text-slate-400">
                    <tr>
                      <th className="py-1.5 px-3 font-medium">Tanker</th>
                      <th className="py-1.5 px-3 font-medium">Active Cl₂</th>
                      <th className="py-1.5 px-3 font-medium text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {chlorination.referenceTable.map((row) => (
                      <tr key={row.volumeM3}>
                        <td className="py-1.5 px-3 tabular-nums text-slate-200">{row.volumeM3} m³</td>
                        <td className="py-1.5 px-3 tabular-nums text-slate-400">{row.activeChlorineG} g</td>
                        <td className="py-1.5 px-3 tabular-nums text-right text-slate-100 font-medium">
                          {row.requiredAmount} {row.unit}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        <section className="lg:col-span-7 rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800">
            <h3 className="text-sm font-semibold text-slate-100">Fleet Tankers &amp; F-01 Compliance</h3>
            <p className="text-xs text-slate-400">
              Expired F-01 or overdue sterilization automatically blocks tanker dispatch.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Plate</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Capacity</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Role</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">F-01 Status</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Steril. Due</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {myTankers.map((t) => (
                  <tr key={t.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="font-mono text-slate-100">{t.plateNo}</div>
                      <div className="text-[11px] text-slate-500">{t.tankMaterial ?? 'Standard'}</div>
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200">{t.capacityM3} m³</td>
                    <td className="py-2.5 px-4">
                      {t.isBackupFleet ? (
                        <span className="px-2 py-0.5 text-[10px] rounded border border-sky-800/70 bg-sky-950/40 text-sky-300">
                          Backup
                        </span>
                      ) : (
                        <span className="text-slate-400">Primary</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 text-[10px] rounded border uppercase ${t.quarterlyF01Status === 'pass'
                          ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                          : 'bg-red-950/60 text-red-300 border-red-800/70'
                          }`}
                      >
                        {t.quarterlyF01Status}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-300 whitespace-nowrap">
                      {t.nextSterilizationDue ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Dispatch Jobs + F-04/F-05/F-06 Submission */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800">
            <h3 className="text-sm font-semibold text-slate-100">Assigned Dispatch Jobs</h3>
            <p className="text-xs text-slate-400">Drop points shown as anonymous site codes only.</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Job Ref</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Pickup</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Drop Code</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Tanker</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Status</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Payout</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {myJobs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-500">
                      {t('sub.emptyJobs')}
                    </td>
                  </tr>
                ) : (
                  myJobs.map((job) => (
                    <tr
                      key={job.id}
                      onClick={() => {
                        setActiveTripId(job.id);
                        setVolumeLoadedL(String(job.volumeLoadedL ?? 15000));
                      }}
                      className={`cursor-pointer hover:bg-slate-800/40 ${selectedJob?.id === job.id ? 'bg-sky-950/20' : ''
                        }`}
                    >
                      <td className="py-2.5 px-4 font-mono text-slate-100 whitespace-nowrap">
                        {job.subJobRef ?? job.id}
                      </td>
                      <td className="py-2.5 px-4 text-slate-300 whitespace-nowrap">
                        {job.sourceCode}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-200 whitespace-nowrap">
                        {job.dropPointCode} ({job.dropGovernorate})
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-300 whitespace-nowrap">
                        {job.plateNo}
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px]">
                          {job.status.replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <span className="text-slate-300 capitalize">
                          {(job.subcontractorPayoutStatus ?? 'pending_proof').replace(/_/g, ' ')}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="lg:col-span-5 rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              F-04 / F-05 / F-06 Submission
            </h3>
            <p className="text-xs text-slate-400">
              {selectedJob
                ? `Selected job: ${selectedJob.subJobRef ?? selectedJob.id} → ${selectedJob.dropPointCode}`
                : 'Select a job row to submit loading or delivery proof.'}
            </p>
          </div>
          {selectedJob && (
            <form onSubmit={(e) => handleF04F05Submit(e, true)} className="space-y-3 text-xs">
              <label className="flex items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={f04Ok}
                  onChange={(e) => setF04Ok(e.target.checked)}
                />
                F-04 Pre-loading Tanker Hygiene Checklist Passed
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-slate-400">Loaded (L)</span>
                  <input
                    type="number"
                    value={volumeLoadedL}
                    onChange={(e) => setVolumeLoadedL(e.target.value)}
                    className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Contact (min ≥30)</span>
                  <input
                    type="number"
                    value={contactMinutes}
                    onChange={(e) => setContactMinutes(e.target.value)}
                    className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Source FRC (0.2–0.5)</span>
                  <input
                    type="number"
                    step="0.05"
                    value={sourceFrc}
                    onChange={(e) => setSourceFrc(e.target.value)}
                    className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Turbidity (&lt;5 NTU)</span>
                  <input
                    type="number"
                    step="0.1"
                    value={sourceTurbidity}
                    onChange={(e) => setSourceTurbidity(e.target.value)}
                    className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Top Hatch Seal ID</span>
                  <input
                    value={topSeal}
                    onChange={(e) => setTopSeal(e.target.value)}
                    className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Discharge Seal ID</span>
                  <input
                    value={valveSeal}
                    onChange={(e) => setValveSeal(e.target.value)}
                    className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isWriteBlocked}
                  onClick={(e) => handleF04F05Submit(e, false)}
                  className="py-2 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                >
                  Save F-04/F-05
                </button>
                <button
                  type="submit"
                  disabled={isWriteBlocked}
                  className="py-2 rounded font-medium text-white disabled:opacity-50"
                  style={{ backgroundColor: 'var(--brand-primary)' }}
                >
                  Submit F-06 Proof
                </button>
              </div>
            </form>
          )}
        </section>
      </div>

      {/* Scoped Read-Only Subcontractor Rate Card (v1 — Zero Client LTA Exposure) */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Lock className="w-4 h-4 text-amber-400" aria-hidden="true" />
            My Subcontractor Rate Card (Template v1 · Read-Only)
          </h3>
          <span className="text-[11px] font-mono text-slate-400">
            Scoped strictly to {subcontractor.vendorCode}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/60 text-slate-400 font-medium">
                <th className="py-2.5 px-4">Assigned Site / Area</th>
                <th className="py-2.5 px-3 text-right">Assigned Monthly (L)</th>
                <th className="py-2.5 px-3 text-right">Total Rate ($/m³ · $/L)</th>
                <th className="py-2.5 px-3 text-right">Monthly Payable</th>
                <th className="py-2.5 px-3 text-right">Earned USD</th>
                <th className="py-2.5 px-4 text-right">Remaining Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {myV1RateLines.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-slate-400">
                    {t('sub.emptyRateLines')}
                  </td>
                </tr>
              ) : (
                myV1RateLines.map((ln) => (
                  <tr key={ln.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 text-slate-100">
                      <div className="font-medium">{ln.facility_name}</div>
                      <div className="text-[10px] text-slate-400">{ln.governorate_area || 'Assigned Sector'}</div>
                    </td>
                    <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                      {Number(ln.assigned_monthly_liters).toLocaleString('en-US')} L ({ln.duration_months}m)
                    </td>
                    <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-300">
                      <div>${Number(ln.total_rate_usd_m3).toFixed(2)}/m³</div>
                      <div className="text-[10px] text-slate-400">${Number(ln.unit_rate_usd_liter).toFixed(5)}/L</div>
                    </td>
                    <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                      ${Number(ln.monthly_payable_usd).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                    <td dir="ltr" className="py-2.5 px-3 text-right font-mono tabular-nums text-sky-300">
                      ${Number(ln.earned_usd).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                    <td dir="ltr" className="py-2.5 px-4 text-right font-mono tabular-nums text-amber-300 font-medium">
                      ${Number(ln.remaining_balance_usd).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Own Bank Details & Payout Status */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-100">Own Bank Account &amp; Payout Status</h3>
          <span className="text-[11px] text-slate-500">Private to {subcontractor.vendorCode}</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {myBankAccounts.map((acct) => (
            <div key={acct.id} className="rounded-md border border-slate-800 bg-[#0B1120] p-4 space-y-1 text-xs">
              <div className="font-semibold text-slate-100">{acct.bankName}</div>
              <div className="text-slate-300">{acct.accountName}</div>
              <div className="font-mono text-slate-400">
                {acct.accountNumber} · {acct.ibanOrSwift ?? 'N/A'} · {acct.currency}
              </div>
            </div>
          ))}
          <div className="rounded-md border border-slate-800 bg-[#0B1120] p-4 text-xs space-y-2">
            <div className="text-slate-400 font-medium">Recent Settlements</div>
            {myPayouts.length === 0 ? (
              <div className="text-slate-500">{t('sub.emptyPayouts')}</div>
            ) : (
              myPayouts.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-2">
                  <span className="font-mono text-slate-300">{p.referenceNo ?? p.id}</span>
                  <span className="tabular-nums text-slate-100">
                    ${Number(p.subcontractorAmountUsd ?? 0).toFixed(2)}
                  </span>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-slate-800 text-slate-200 uppercase">
                    {p.subcontractorPayoutStatus}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Scoped Read-Only Statement of Account (Debit / Credit) */}
      <PartnerStatementCard
        partyType="subcontractor"
        partyId={subcontractor.subcontractorId}
        partyName={subcontractor.vendorName}
      />

      {myJobs.length === 0 && myTankers.length === 0 && (
        <div className="rounded-lg border border-sky-900/60 bg-sky-950/25 p-4 text-xs text-start space-y-1">
          <div className="font-semibold text-sky-200">{t('portalEmpty.subTitle')}</div>
          <p className="text-slate-300">{t('portalEmpty.subBody')}</p>
        </div>
      )}

      <PortalAccountPanel
        session={session}
        activeRole="subcontractor_portal"
        orgName={subcontractor.vendorName}
        isWriteBlocked={isWriteBlocked}
        onSessionPatched={onSessionPatched}
        compact
      />
    </div>
  );
}
