import { FormEvent, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Droplets,
  FlaskConical,
  MapPin,
  ShieldAlert,
} from 'lucide-react';
import {
  DispatchTrip,
  WaterQualityTest,
  WaterQualityTestType,
  WaterSource,
} from '../types/erp';
import {
  checkWaterQualityTestBounds,
  projectQualityTestForRole,
  projectTripForSource,
  projectWaterSourceForRole,
} from '../utils/wtsFivePortal';
import { useI18n } from '../i18n/I18nContext';
import { AuthenticatedSession } from '../services/authService';
import { AttachmentChipBar } from './AttachmentChipBar';
import { PartnerStatementCard } from './PartnerStatementCard';
import { PortalAccountPanel } from './PortalAccountPanel';

interface WaterSourcePortalProps {
  source: WaterSource | undefined;
  qualityTests: WaterQualityTest[];
  dispatchTrips: DispatchTrip[];
  isWriteBlocked: boolean;
  session?: AuthenticatedSession | null;
  onSessionPatched?: (patch: Partial<AuthenticatedSession>) => void;
  onSubmitLabTest: (payload: {
    sourceId: string;
    testType: WaterQualityTestType;
    ph: number;
    turbidityNtu: number;
    frcMgL: number;
    tds: number;
    fecalColiformCfu: number;
    labName: string;
    certificateRef: string;
    expiresAt: string;
  }) => { ok: boolean; error?: string };
}

const SOURCE_STATUS_STYLE: Record<WaterSource['approvalStatus'], string> = {
  approved: 'bg-emerald-950/60 text-emerald-300 border-emerald-800/80',
  pending_client_approval: 'bg-amber-950/60 text-amber-300 border-amber-800/80',
  pending_test: 'bg-slate-800/80 text-slate-300 border-slate-700',
  suspended: 'bg-red-950/60 text-red-300 border-red-800/80',
  rejected: 'bg-red-950/60 text-red-300 border-red-800/80',
};

export function WaterSourcePortal({
  source,
  qualityTests,
  dispatchTrips,
  isWriteBlocked,
  session = null,
  onSessionPatched,
  onSubmitLabTest,
}: WaterSourcePortalProps) {
  const { t } = useI18n();
  const [testType, setTestType] = useState<WaterQualityTestType>('periodic');
  const [ph, setPh] = useState('7.3');
  const [turbidityNtu, setTurbidityNtu] = useState('1.4');
  const [frcMgL, setFrcMgL] = useState('0.35');
  const [tds, setTds] = useState('420');
  const [fecalColiformCfu, setFecalColiformCfu] = useState('0');
  const [labName, setLabName] = useState('');
  const [certificateRef, setCertificateRef] = useState('');
  const [expiresAt, setExpiresAt] = useState('2027-09-30');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const projectedSource = useMemo(
    () => (source ? projectWaterSourceForRole(source, 'water_source_portal') : null),
    [source],
  );

  // Zero-knowledge projection: strictly own source's extraction logs, zero client/LTA fields
  const extractionLogs = useMemo(() => {
    if (!source) return [];
    return dispatchTrips
      .filter((t) => t.sourceId === source.id)
      .map((t) => projectTripForSource(t, source));
  }, [dispatchTrips, source]);

  const projectedTests = useMemo(() => {
    if (!source) return [];
    return qualityTests
      .filter((t) => t.sourceId === source.id)
      .map((t) => projectQualityTestForRole(t, 'water_source_portal'));
  }, [qualityTests, source]);

  const totalExtractedL = useMemo(
    () => extractionLogs.reduce((acc, row) => acc + (row.volumeLoadedL ?? 0), 0),
    [extractionLogs],
  );

  if (!source || !projectedSource) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-6 text-start space-y-2">
          <h3 className="text-sm font-semibold text-slate-100">{t('portalEmpty.sourceTitle')}</h3>
          <p className="text-xs text-slate-400">{t('portalEmpty.sourceBody')}</p>
        </div>
        <PortalAccountPanel
          session={session}
          activeRole="water_source_portal"
          orgName={session?.orgName ?? t('role.water_source_portal')}
          isWriteBlocked={isWriteBlocked}
          onSessionPatched={onSessionPatched}
          compact
        />
      </div>
    );
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!source) return;
    setFeedback(null);

    if (isWriteBlocked) {
      setFeedback({ kind: 'err', text: 'Write actions are blocked while subscription is suspended.' });
      return;
    }
    if (!labName.trim() || !certificateRef.trim()) {
      setFeedback({ kind: 'err', text: 'Laboratory name and certificate reference are required.' });
      return;
    }
    const parsedPh = Number(ph);
    const parsedTurb = Number(turbidityNtu);
    const parsedFrc = Number(frcMgL);
    const parsedTds = Number(tds);
    const parsedColi = Number(fecalColiformCfu);

    const bounds = checkWaterQualityTestBounds({
      ph: parsedPh,
      turbidityNtu: parsedTurb,
      frcMgL: parsedFrc,
      fecalColiformCfu: parsedColi,
    });

    const result = onSubmitLabTest({
      sourceId: source.id,
      testType,
      ph: parsedPh,
      turbidityNtu: parsedTurb,
      frcMgL: parsedFrc,
      tds: parsedTds,
      fecalColiformCfu: parsedColi,
      labName: labName.trim(),
      certificateRef: certificateRef.trim(),
      expiresAt,
    });

    if (result.ok) {
      setLabName('');
      setCertificateRef('');
      setFeedback({
        kind: bounds.allowed ? 'ok' : 'err',
        text: bounds.allowed
          ? 'Lab certificate submitted for Prime Vendor & Client review.'
          : `Certificate logged, but flagged out-of-spec: ${bounds.reasons.join(' ')}`,
      });
    } else {
      setFeedback({ kind: 'err', text: result.error ?? 'Failed to submit certificate.' });
    }
  }

  const isIsolated =
    projectedSource.approvalStatus === 'suspended' ||
    projectedSource.approvalStatus === 'rejected';

  return (
    <div className="space-y-6">
      {/* Status Banner */}
      {isIsolated ? (
        <div
          role="alert"
          className="rounded-lg border border-red-800/80 bg-red-950/40 p-4 flex items-start gap-3 text-sm text-red-200"
        >
          <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5 text-red-400" aria-hidden="true" />
          <div>
            <div className="font-semibold">Source Isolated — Dispatch Blocked</div>
            <p className="text-xs text-red-200/80 mt-1">
              This well is currently marked <strong>{projectedSource.approvalStatus}</strong>.
              Submit a passing incident retest lab certificate below to begin re-approval.
            </p>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-slate-400 dir-ltr">{projectedSource.code}</span>
              <span
                className={`px-2 py-0.5 text-[11px] font-medium rounded border uppercase tracking-wide ${
                  SOURCE_STATUS_STYLE[projectedSource.approvalStatus ?? 'pending_test']
                }`}
              >
                {(projectedSource.approvalStatus ?? 'pending_test').replace(/_/g, ' ')}
              </span>
              {projectedSource.isBackup && (
                <span className="px-2 py-0.5 text-[11px] font-medium rounded border border-sky-800/70 bg-sky-950/50 text-sky-300">
                  {t('srcPortal.badge')}
                </span>
              )}
            </div>
            <h2 className="text-xl font-semibold text-slate-50 truncate text-start">{projectedSource.name}</h2>
            <p className="text-xs text-slate-400 flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1">
                <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                {projectedSource.governorate} · {projectedSource.district ?? 'Central'}
              </span>
              <span className="font-mono dir-ltr">
                Permit: {projectedSource.authorityApprovalNo ?? 'Pending'}
              </span>
            </p>
            <div className="pt-1.5">
              <AttachmentChipBar
                entityType="water_source"
                entityId={source?.id ?? projectedSource.id ?? 'source'}
                role="water_source_portal"
                defaultDocType="frc_slip"
                requireFrc
                ownerSourceId={source?.id ?? projectedSource.id}
                compact
              />
            </div>
          </div>
          <div className="flex items-center gap-6 shrink-0">
            <div className="text-end">
              <div className="text-[11px] text-slate-400 uppercase tracking-wide">Daily Capacity</div>
              <div className="text-lg font-semibold text-slate-50 tabular-nums dir-ltr">
                {projectedSource.dailyCapacityM3} m³/day
              </div>
            </div>
            <div className="text-end">
              <div className="text-[11px] text-slate-400 uppercase tracking-wide">Wellhead Rate</div>
              <div className="text-lg font-semibold text-slate-50 tabular-nums dir-ltr">
                ${Number(projectedSource.costPerM3Usd ?? 0).toFixed(2)}/m³
              </div>
            </div>
          </div>
        </div>
      )}

      {/* KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-2">
            <Droplets className="w-4 h-4 text-sky-400" aria-hidden="true" />
            {t('srcPortal.extracted')}
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums dir-ltr text-start">
            {(totalExtractedL / 1000).toFixed(1)} m³
          </div>
          <div className="text-[11px] text-slate-500">
            {totalExtractedL.toLocaleString()} L across {extractionLogs.length} fillings
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-2">
            <FlaskConical className="w-4 h-4 text-emerald-400" aria-hidden="true" />
            Lab Certificates
          </div>
          <div className="text-2xl font-semibold text-slate-50 tabular-nums">
            {projectedTests.length}
          </div>
          <div className="text-[11px] text-slate-500">
            {projectedTests.filter((t) => t.clientApprovalStatus === 'approved').length} approved ·{' '}
            {projectedTests.filter((t) => t.clientApprovalStatus === 'pending').length} pending
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#0F172A] p-4 space-y-1">
          <div className="text-xs text-slate-400 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-amber-400" aria-hidden="true" />
            Zero-Knowledge Scope
          </div>
          <div className="text-sm font-semibold text-slate-100 mt-1">Well Operations Only</div>
          <div className="text-[11px] text-slate-500">
            Client identities, LTA pricing, and destinations are hidden by policy.
          </div>
        </div>
      </div>

      {/* Extraction / Filling Logs */}
      <section className="rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Filling &amp; Extraction Logs</h3>
            <p className="text-xs text-slate-400">
              Chronological tanker loadings recorded at {projectedSource.code}
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Job Ref</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Volume (L)</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Chlorine Dose</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Contact</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Source FRC</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Turbidity</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Tamper Seals</th>
                <th className="py-2.5 px-4 font-medium whitespace-nowrap">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {extractionLogs.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500">
                    No filling logs recorded for this water source yet.
                  </td>
                </tr>
              ) : (
                extractionLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-mono text-slate-200 whitespace-nowrap">
                      {log.subJobRef ?? log.id}
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-100 whitespace-nowrap">
                      {(log.volumeLoadedL ?? 0).toLocaleString()} L
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-300 whitespace-nowrap">
                      {log.chlorineDosageG ? `${log.chlorineDosageG} g` : '—'}
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-300 whitespace-nowrap">
                      {log.contactTimeMinutes ? `${log.contactTimeMinutes} min` : '—'}
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200 whitespace-nowrap">
                      {log.sourceFrcMgL !== undefined ? `${log.sourceFrcMgL} mg/L` : '—'}
                    </td>
                    <td className="py-2.5 px-4 tabular-nums text-slate-200 whitespace-nowrap">
                      {log.sourceTurbidityNtu !== undefined ? `${log.sourceTurbidityNtu} NTU` : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                      {log.topHatchSealId ?? '—'} / {log.dischargeValveSealId ?? '—'}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 text-[11px]">
                        {log.status.replace(/_/g, ' ')}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Lab Test History + Submission Form */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 rounded-lg border border-slate-800 bg-[#0F172A] overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800">
            <h3 className="text-sm font-semibold text-slate-100">Water Quality Lab Certificates</h3>
            <p className="text-xs text-slate-400">
              Bounds: pH 6.5–8.5 · Turbidity &lt; 5.0 NTU · FRC 0.2–0.5 mg/L · Coliform 0 CFU
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/70 text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">Certificate</th>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">Type</th>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">pH</th>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">Turbidity</th>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">FRC</th>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">Coliform</th>
                  <th className="py-2.5 px-3 font-medium whitespace-nowrap">Review</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {projectedTests.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No lab certificates uploaded yet.
                    </td>
                  </tr>
                ) : (
                  projectedTests.map((t) => (
                    <tr key={t.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-mono text-slate-100">{t.certificateRef}</div>
                        <div className="text-[11px] text-slate-500">{t.labName}</div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-300 capitalize whitespace-nowrap">
                        {t.testType?.replace(/_/g, ' ')}
                      </td>
                      <td className="py-2.5 px-3 tabular-nums text-slate-200">{t.ph}</td>
                      <td className="py-2.5 px-3 tabular-nums text-slate-200">
                        {t.turbidityNtu} NTU
                      </td>
                      <td className="py-2.5 px-3 tabular-nums text-slate-200">{t.frcMgL}</td>
                      <td className="py-2.5 px-3 tabular-nums text-slate-200">
                        {t.fecalColiformCfu} CFU
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] border ${
                            t.clientApprovalStatus === 'approved'
                              ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                              : t.clientApprovalStatus === 'rejected'
                                ? 'bg-red-950/60 text-red-300 border-red-800/70'
                                : 'bg-amber-950/60 text-amber-300 border-amber-800/70'
                          }`}
                        >
                          {t.clientApprovalStatus}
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
            <h3 className="text-sm font-semibold text-slate-100">Submit Lab Test Certificate</h3>
            <p className="text-xs text-slate-400">
              Submitted certificates route directly for quality review before dispatch.
            </p>
          </div>

          {feedback && (
            <div
              role="status"
              className={`rounded-md border px-3 py-2 text-xs flex items-start gap-2 ${
                feedback.kind === 'ok'
                  ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
                  : 'border-amber-800/70 bg-amber-950/40 text-amber-200'
              }`}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{feedback.text}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Test Type</span>
                <select
                  value={testType}
                  onChange={(e) => setTestType(e.target.value as WaterQualityTestType)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                >
                  <option value="baseline">Baseline</option>
                  <option value="periodic">Periodic</option>
                  <option value="incident_retest">Incident Retest</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Certificate Expiry</span>
                <input
                  type="date"
                  value={expiresAt}
                  onChange={(e) => setExpiresAt(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Lab Name</span>
                <input
                  type="text"
                  required
                  placeholder="Regional Public Health Lab"
                  value={labName}
                  onChange={(e) => setLabName(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Certificate Ref</span>
                <input
                  type="text"
                  required
                  placeholder="LAB-2026-205"
                  value={certificateRef}
                  onChange={(e) => setCertificateRef(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 font-mono"
                />
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <label className="space-y-1">
                <span className="text-slate-400">pH</span>
                <input
                  type="number"
                  step="0.1"
                  value={ph}
                  onChange={(e) => setPh(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Turbidity (NTU)</span>
                <input
                  type="number"
                  step="0.1"
                  value={turbidityNtu}
                  onChange={(e) => setTurbidityNtu(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">FRC (mg/L)</span>
                <input
                  type="number"
                  step="0.05"
                  value={frcMgL}
                  onChange={(e) => setFrcMgL(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">TDS (mg/L)</span>
                <input
                  type="number"
                  value={tds}
                  onChange={(e) => setTds(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Fecal Coliform (CFU)</span>
                <input
                  type="number"
                  min="0"
                  value={fecalColiformCfu}
                  onChange={(e) => setFecalColiformCfu(e.target.value)}
                  className="w-full px-2.5 py-2 rounded bg-[#0B1120] border border-slate-700 text-slate-100 tabular-nums"
                />
              </label>
            </div>

            <button
              type="submit"
              disabled={isWriteBlocked}
              className="w-full py-2.5 rounded-md font-medium text-white disabled:opacity-50"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            >
              Submit Lab Certificate
            </button>
          </form>
        </section>
      </div>

      {/* Scoped Read-Only Statement of Account (Debit / Credit) */}
      <PartnerStatementCard
        partyType="water_source"
        partyId={source.id}
        partyName={projectedSource.name ?? source.name}
      />

      {extractionLogs.length === 0 && projectedTests.length === 0 && (
        <div className="rounded-lg border border-sky-900/60 bg-sky-950/25 p-4 text-xs text-start space-y-1">
          <div className="font-semibold text-sky-200">{t('portalEmpty.sourceTitle')}</div>
          <p className="text-slate-300">{t('portalEmpty.sourceBody')}</p>
        </div>
      )}

      <PortalAccountPanel
        session={session}
        activeRole="water_source_portal"
        orgName={projectedSource.name ?? session?.orgName ?? t('role.water_source_portal')}
        isWriteBlocked={isWriteBlocked}
        onSessionPatched={onSessionPatched}
        compact
      />
    </div>
  );
}
